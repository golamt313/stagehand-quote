import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  hasStagehandProviderCredentials,
  resolveConfiguredStagehandProvider,
  resolveStagehandProviderConfig
} from "../llm/provider.js";
import type { QuoteRequest, QuoteResult, RunReport } from "../types.js";
import { asErrorMessage } from "../utils.js";

const STRICT_MISMATCH_PATTERN = /strict mode requires exact requested configuration match/i;
const MAX_CLARIFICATION_QUESTIONS = 3;

const CLARIFICATION_KEYS = [
  "productQuery",
  "quantity",
  "size",
  "paperStock",
  "colorSpec",
  "finish",
  "turnaround",
  "postalCode",
  "shippingPreference"
] as const;

type ClarificationKey = (typeof CLARIFICATION_KEYS)[number];

interface ClarificationQuestion {
  key: ClarificationKey;
  prompt: string;
  reason: string;
  choices?: string[];
  suggestedAnswer?: string;
  required: boolean;
}

interface ClarificationPlan {
  summary: string;
  questions: ClarificationQuestion[];
}

interface ClarificationAnswer {
  key: ClarificationKey;
  value: string;
}

export interface StrictClarificationRetry {
  request: QuoteRequest;
  askedCount: number;
  answeredCount: number;
  summary: string;
  failingVendors: string[];
}

export async function collectStrictClarificationRetryRequest(
  request: QuoteRequest,
  report: RunReport
): Promise<StrictClarificationRetry | undefined> {
  if (request.matchMode !== "strict") {
    return undefined;
  }

  if (!input.isTTY || !output.isTTY) {
    return undefined;
  }

  const strictFailures = findStrictMismatchFailures(report.results);
  if (strictFailures.length === 0) {
    return undefined;
  }

  const aiPlan = await buildAiClarificationPlan(request, strictFailures).catch((error) => {
    output.write(`AI clarification planner unavailable: ${asErrorMessage(error)}\n`);
    return undefined;
  });
  const plan = aiPlan && aiPlan.questions.length > 0
    ? aiPlan
    : buildFallbackClarificationPlan(request, strictFailures);

  if (plan.questions.length === 0) {
    return undefined;
  }

  output.write("\nStrict mode mismatch detected.\n");
  output.write(`${plan.summary}\n`);
  output.write("Answer clarifications below and I will rerun once in strict mode.\n");

  const rl = createInterface({ input, output });
  const answers: ClarificationAnswer[] = [];

  try {
    for (let idx = 0; idx < plan.questions.length; idx += 1) {
      const question = plan.questions[idx];
      const answer = await askClarificationQuestion(rl, question, idx + 1, plan.questions.length);
      if (answer) {
        answers.push({
          key: question.key,
          value: answer
        });
      }
    }
  } finally {
    rl.close();
  }

  if (answers.length === 0) {
    output.write("No clarification answers provided; skipping strict retry.\n");
    return undefined;
  }

  const updatedRequest = applyClarificationAnswers(request, answers);
  return {
    request: updatedRequest,
    askedCount: plan.questions.length,
    answeredCount: answers.length,
    summary: plan.summary,
    failingVendors: strictFailures.map((result) => result.vendorId)
  };
}

function findStrictMismatchFailures(results: QuoteResult[]): QuoteResult[] {
  return results.filter((result) => {
    if (result.status !== "failed") {
      return false;
    }
    return STRICT_MISMATCH_PATTERN.test(result.errorMessage ?? "");
  });
}

async function buildAiClarificationPlan(
  request: QuoteRequest,
  strictFailures: QuoteResult[]
): Promise<ClarificationPlan | undefined> {
  const stagehandProvider = resolveConfiguredStagehandProvider();
  if (!hasStagehandProviderCredentials(stagehandProvider)) {
    return undefined;
  }

  const { apiKey, baseURL } = resolveStagehandProviderConfig(stagehandProvider);
  const configuredModel = process.env.STAGEHAND_MODEL ?? "openai/moonshotai/kimi-k2-instruct-0711";
  const model = stripOpenAiPrefix(configuredModel);

  const schema = {
    type: "object",
    properties: {
      summary: { type: "string" },
      questions: {
        type: "array",
        maxItems: MAX_CLARIFICATION_QUESTIONS,
        items: {
          type: "object",
          properties: {
            key: {
              type: "string",
              enum: [...CLARIFICATION_KEYS]
            },
            prompt: { type: "string" },
            reason: { type: "string" },
            choices: {
              type: ["array", "null"],
              items: { type: "string" },
              maxItems: 6
            },
            suggestedAnswer: { type: ["string", "null"] },
            required: { type: "boolean" }
          },
          required: ["key", "prompt", "reason", "choices", "suggestedAnswer", "required"],
          additionalProperties: false
        }
      }
    },
    required: ["summary", "questions"],
    additionalProperties: false
  };

  const response = await fetch(`${baseURL}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "user",
          content: [
            "You are helping recover a failed strict print quote run.",
            "Generate at most 3 clarification questions for the user.",
            "Only ask questions that resolve ambiguity or conflicting intent, not generic confirmation.",
            "Prefer multiple-choice questions with concrete wording.",
            "If mismatch includes one-side UV vs both-sides UV, ask that explicitly.",
            "If mismatch includes shipping intent ambiguity, ask about economy vs speed preference.",
            "If a field is already explicit and unambiguous, do not ask about it.",
            "Return JSON only using the schema.",
            "",
            `Current request: ${formatRequestSummary(request)}`,
            "",
            "Strict mismatch details:",
            strictFailures.map((result, idx) => formatStrictFailureContext(result, idx + 1)).join("\n\n")
          ].join("\n")
        }
      ],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "strict_clarification_questions",
          strict: true,
          schema
        }
      }
    })
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `${stagehandProvider} strict-clarification request failed (${response.status}): ${body.slice(0, 400)}`
    );
  }

  const payload = (await response.json()) as {
    choices?: Array<{
      message?: {
        content?: string | Array<{ type?: string; text?: string }>;
      };
    }>;
  };

  const messageContent = payload.choices?.[0]?.message?.content;
  const text =
    typeof messageContent === "string"
      ? messageContent
      : Array.isArray(messageContent)
        ? messageContent.map((item) => item.text ?? "").join("\n")
        : "";

  if (!text.trim()) {
    return undefined;
  }

  const jsonText = extractJsonFromResponseText(text);
  if (!jsonText) {
    return undefined;
  }

  const parsed = JSON.parse(jsonText) as unknown;
  return sanitizeAiClarificationPlan(parsed);
}

function sanitizeAiClarificationPlan(value: unknown): ClarificationPlan | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const record = value as {
    summary?: unknown;
    questions?: unknown;
  };

  const summary =
    typeof record.summary === "string" && record.summary.trim()
      ? record.summary.trim()
      : "Some strict-match details are ambiguous and need clarification.";

  const rawQuestions = Array.isArray(record.questions) ? record.questions : [];
  const questions: ClarificationQuestion[] = [];
  const seen = new Set<string>();

  for (const rawQuestion of rawQuestions) {
    const question = sanitizeAiQuestion(rawQuestion);
    if (!question) {
      continue;
    }

    const dedupeKey = `${question.key}:${question.prompt.toLowerCase()}`;
    if (seen.has(dedupeKey)) {
      continue;
    }

    seen.add(dedupeKey);
    questions.push(question);
    if (questions.length >= MAX_CLARIFICATION_QUESTIONS) {
      break;
    }
  }

  if (questions.length === 0) {
    return undefined;
  }

  return {
    summary,
    questions
  };
}

function sanitizeAiQuestion(value: unknown): ClarificationQuestion | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const record = value as {
    key?: unknown;
    prompt?: unknown;
    reason?: unknown;
    choices?: unknown;
    suggestedAnswer?: unknown;
    required?: unknown;
  };

  if (typeof record.key !== "string" || !isClarificationKey(record.key)) {
    return undefined;
  }

  const prompt = typeof record.prompt === "string" ? record.prompt.trim() : "";
  const reason = typeof record.reason === "string" ? record.reason.trim() : "";

  if (!prompt || !reason) {
    return undefined;
  }

  const choices = normalizeChoiceList(record.choices);
  const suggestedAnswer =
    typeof record.suggestedAnswer === "string" && record.suggestedAnswer.trim()
      ? record.suggestedAnswer.trim()
      : undefined;

  return {
    key: record.key,
    prompt,
    reason,
    choices: choices.length > 0 ? choices : undefined,
    suggestedAnswer,
    required: record.required === true
  };
}

function normalizeChoiceList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const seen = new Set<string>();
  const outputValues: string[] = [];
  for (const rawItem of value) {
    if (typeof rawItem !== "string") {
      continue;
    }
    const label = rawItem.replace(/\s+/g, " ").trim();
    if (!label) {
      continue;
    }
    const key = label.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    outputValues.push(label);
    if (outputValues.length >= 6) {
      break;
    }
  }

  return outputValues;
}

function isClarificationKey(value: string): value is ClarificationKey {
  return (CLARIFICATION_KEYS as readonly string[]).includes(value);
}

function buildFallbackClarificationPlan(request: QuoteRequest, failures: QuoteResult[]): ClarificationPlan {
  const failureText = failures
    .map((result) => `${result.errorMessage ?? ""}\n${result.notes.join("\n")}`)
    .join("\n")
    .toLowerCase();

  const questions: ClarificationQuestion[] = [];

  if (/(uv|coating|finish|one side|both side)/.test(failureText)) {
    questions.push({
      key: "finish",
      prompt: "For coating, what should strict mode enforce?",
      reason: "The failure indicates coating ambiguity (one-side UV vs both-side UV).",
      choices: [
        "Require High Gloss UV on both sides",
        "Allow High Gloss UV on ONE SIDE",
        "No UV gloss requirement"
      ],
      suggestedAnswer: "Require High Gloss UV on both sides",
      required: true
    });
  }

  if (/(size mismatch|\bsize\b|\b4x6\b|\b6x9\b)/.test(failureText)) {
    questions.push({
      key: "size",
      prompt: "Confirm the exact size required for strict matching.",
      reason: "At least one run showed a size mismatch.",
      choices: [request.size ?? "6 x 9", "4 x 6"],
      suggestedAnswer: request.size,
      required: true
    });
  }

  if (/(quantity|\b1,000\b|\b1000\b|\b2,500\b|\b2500\b)/.test(failureText)) {
    questions.push({
      key: "quantity",
      prompt: "Confirm the exact quantity required for strict matching.",
      reason: "At least one run showed a quantity mismatch.",
      choices: [String(request.quantity ?? 2500), "1000", "5000"],
      suggestedAnswer: typeof request.quantity === "number" ? String(request.quantity) : undefined,
      required: true
    });
  }

  if (/(shipping|cheapest|economy|turnaround)/.test(failureText)) {
    questions.push({
      key: "shippingPreference",
      prompt: "How should shipping/turnaround be interpreted in strict mode?",
      reason: "The run could not confidently verify your shipping intent.",
      choices: [
        "Cheapest available shipping and economy turnaround",
        "Fastest delivery even if more expensive",
        "Use my specified turnaround only"
      ],
      suggestedAnswer: "Cheapest available shipping and economy turnaround",
      required: false
    });
  }

  return {
    summary: "Strict mode needs a bit more intent detail to avoid ambiguous option mapping.",
    questions: questions.slice(0, MAX_CLARIFICATION_QUESTIONS)
  };
}

async function askClarificationQuestion(
  rl: ReturnType<typeof createInterface>,
  question: ClarificationQuestion,
  index: number,
  total: number
): Promise<string | undefined> {
  output.write(`\nClarification ${index}/${total}\n`);
  output.write(`Why this matters: ${question.reason}\n`);

  if (question.choices && question.choices.length > 0) {
    output.write(`${question.prompt}\n`);
    question.choices.forEach((choice, choiceIdx) => {
      const isSuggested =
        question.suggestedAnswer && choice.toLowerCase() === question.suggestedAnswer.toLowerCase();
      output.write(`  ${choiceIdx + 1}) ${choice}${isSuggested ? " (recommended)" : ""}\n`);
    });

    while (true) {
      const answer = await rl.question("Choose option number, type custom text, or press Enter to skip: ");
      const trimmed = answer.trim();
      if (!trimmed) {
        return undefined;
      }

      if (isAffirmativeAnswer(trimmed) && question.suggestedAnswer) {
        return question.suggestedAnswer;
      }

      if (isNegativeAnswer(trimmed)) {
        return undefined;
      }

      const idx = Number.parseInt(trimmed, 10) - 1;
      if (!Number.isNaN(idx) && question.choices[idx]) {
        return question.choices[idx];
      }

      return trimmed;
    }
  }

  const suggested = question.suggestedAnswer ? ` [suggested: ${question.suggestedAnswer}]` : "";
  while (true) {
    const answer = await rl.question(`${question.prompt}${suggested} (press Enter to skip): `);
    const trimmed = answer.trim();
    if (!trimmed) {
      return undefined;
    }

    if (isAffirmativeAnswer(trimmed) && question.suggestedAnswer) {
      return question.suggestedAnswer;
    }

    if (isNegativeAnswer(trimmed)) {
      return undefined;
    }

    return trimmed;
  }
}

function applyClarificationAnswers(request: QuoteRequest, answers: ClarificationAnswer[]): QuoteRequest {
  const requestedOptions: Record<string, string> = {
    ...(request.requestedOptions ?? {})
  };

  const nextRequest: QuoteRequest = {
    ...request,
    requestedOptions
  };

  for (const answer of answers) {
    const value = answer.value.trim();
    if (!value) {
      continue;
    }

    switch (answer.key) {
      case "productQuery":
        nextRequest.productQuery = value;
        break;
      case "quantity": {
        const parsed = parsePositiveInteger(value);
        if (parsed) {
          nextRequest.quantity = parsed;
        }
        break;
      }
      case "size":
        {
          const normalizedSize = normalizeSizeText(value);
          if (normalizedSize) {
            nextRequest.size = normalizedSize;
          }
        }
        break;
      case "paperStock":
        nextRequest.paperStock = value;
        break;
      case "colorSpec":
        {
          const normalizedColor = normalizeColorSpecText(value);
          if (normalizedColor) {
            nextRequest.colorSpec = normalizedColor;
          }
        }
        break;
      case "finish":
        {
          const normalizedFinish = normalizeFinishText(value);
          if (normalizedFinish) {
            nextRequest.finish = normalizedFinish;
          }
        }
        break;
      case "turnaround":
        nextRequest.turnaround = value;
        break;
      case "postalCode":
        nextRequest.postalCode = value;
        break;
      case "shippingPreference": {
        requestedOptions.shippingPreference = value;
        const inferredTurnaround = inferTurnaroundFromPreference(value);
        if (inferredTurnaround) {
          nextRequest.turnaround = inferredTurnaround;
        }
        break;
      }
    }
  }

  nextRequest.requestedOptions = Object.keys(requestedOptions).length > 0 ? requestedOptions : undefined;
  return nextRequest;
}

function parsePositiveInteger(value: string): number | undefined {
  const parsed = Number.parseInt(value.replace(/[^0-9]/g, ""), 10);
  if (Number.isNaN(parsed) || parsed <= 0) {
    return undefined;
  }
  return parsed;
}

function normalizeSizeText(value: string): string | undefined {
  if (isAffirmativeAnswer(value) || isNegativeAnswer(value)) {
    return undefined;
  }

  const compact = value.replace(/\s+/g, "").toLowerCase();
  const match = compact.match(/^([0-9]+(?:\.[0-9]+)?)x([0-9]+(?:\.[0-9]+)?)$/);
  if (!match) {
    return value;
  }

  return `${match[1]} x ${match[2]}`;
}

function normalizeColorSpecText(value: string): string | undefined {
  if (isAffirmativeAnswer(value) || isNegativeAnswer(value)) {
    return undefined;
  }

  const normalized = value.toLowerCase();
  if (normalized.includes("both") || normalized.includes("double") || normalized.includes("4/4")) {
    return "4/4";
  }
  if (normalized.includes("one side") || normalized.includes("single") || normalized.includes("4/0")) {
    return "4/0";
  }
  return value;
}

function normalizeFinishText(value: string): string | undefined {
  if (isAffirmativeAnswer(value) || isNegativeAnswer(value)) {
    return undefined;
  }

  const normalized = value.toLowerCase();
  if ((normalized.includes("both") || normalized.includes("all")) && !normalized.includes("no")) {
    return "High Gloss UV";
  }
  if (normalized.includes("both") && normalized.includes("uv")) {
    return "High Gloss UV";
  }
  if (normalized.includes("one side") && normalized.includes("uv")) {
    return "High Gloss UV on ONE SIDE";
  }
  if (normalized.includes("one side") && !normalized.includes("no")) {
    return "High Gloss UV on ONE SIDE";
  }
  if (normalized.includes("no uv")) {
    return "No UV";
  }
  return value;
}

function isAffirmativeAnswer(value: string): boolean {
  return ["y", "yes", "yeah", "yep", "correct", "confirm", "true"].includes(
    value.trim().toLowerCase()
  );
}

function isNegativeAnswer(value: string): boolean {
  return ["n", "no", "nope", "false"].includes(value.trim().toLowerCase());
}

function inferTurnaroundFromPreference(value: string): string | undefined {
  const normalized = value.toLowerCase();
  if (normalized.includes("economy") || normalized.includes("cheapest") || normalized.includes("lowest")) {
    return "Economy";
  }
  if (normalized.includes("fast") || normalized.includes("rush") || normalized.includes("quick")) {
    return "Fast";
  }
  return undefined;
}

function formatRequestSummary(request: QuoteRequest): string {
  const parts: string[] = [
    `productType=${request.productType}`,
    `productQuery=${request.productQuery ?? "n/a"}`,
    `quantity=${request.quantity ?? "n/a"}`,
    `size=${request.size ?? "n/a"}`,
    `paperStock=${request.paperStock ?? "n/a"}`,
    `colorSpec=${request.colorSpec ?? "n/a"}`,
    `finish=${request.finish ?? "n/a"}`,
    `turnaround=${request.turnaround ?? "n/a"}`,
    `postalCode=${request.postalCode ?? "n/a"}`
  ];

  if (request.requestedOptions && Object.keys(request.requestedOptions).length > 0) {
    parts.push(`requestedOptions=${JSON.stringify(request.requestedOptions)}`);
  }

  return parts.join(", ");
}

function formatStrictFailureContext(result: QuoteResult, index: number): string {
  const mismatchNotes = result.notes
    .filter((note) => /mismatch|strict|requested|current|one side|both side|shipping|turnaround/i.test(note))
    .slice(-5)
    .join(" | ");

  const selectedConfiguration = readRawField(result, "selectedConfiguration");
  const pageSignals = readRawField(result, "pageSignals");

  return [
    `Failure ${index}: vendor=${result.vendorId}`,
    `error=${result.errorMessage ?? "n/a"}`,
    selectedConfiguration ? `selectedConfiguration=${selectedConfiguration}` : "",
    mismatchNotes ? `mismatchNotes=${mismatchNotes}` : "",
    pageSignals ? `pageSignals=${truncate(pageSignals, 600)}` : ""
  ]
    .filter(Boolean)
    .join("\n");
}

function readRawField(result: QuoteResult, key: string): string | undefined {
  const value = result.raw?.extractedFields?.[key];
  if (typeof value === "string") {
    return value.replace(/\s+/g, " ").trim();
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  return `${value.slice(0, Math.max(0, maxLength - 3))}...`;
}

function stripOpenAiPrefix(modelName: string): string {
  const trimmed = modelName.trim();
  if (trimmed.startsWith("openai/")) {
    return trimmed.slice("openai/".length);
  }
  return trimmed;
}

function extractJsonFromResponseText(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  if (candidate.startsWith("{") && candidate.endsWith("}")) {
    return candidate;
  }

  const objectMatch = candidate.match(/\{[\s\S]*\}/);
  return objectMatch ? objectMatch[0] : undefined;
}
