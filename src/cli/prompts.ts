import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { config } from "../config.js";
import {
  buildOpenAiCompatHeaders,
  hasStagehandProviderCredentials,
  isJsonSchemaUnsupportedError,
  normalizeModelForDirectApi,
  resolveConfiguredStagehandModel,
  resolveConfiguredStagehandProvider,
  resolveStagehandProviderConfig
} from "../llm/provider.js";
import { discoverUnifiedOptions } from "../orchestrator.js";
import { ProductType, QuoteMatchMode, QuoteRequest, UnifiedOptionField, VendorId } from "../types.js";
import { makeRunId } from "../utils.js";

interface NormalizedNaturalQuote {
  productType: ProductType;
  productQuery: string;
  quantity?: number;
  size?: string;
  paperStock?: string;
  colorSpec?: string;
  finish?: string;
  turnaround?: string;
  postalCode?: string;
}

interface PromptOption<T> {
  label: string;
  value: T;
}

export async function collectQuoteRequest(forcedMatchMode?: QuoteMatchMode): Promise<QuoteRequest> {
  const rl = createInterface({ input, output });
  try {
    output.write("\nLocal-first quote run\n");
    output.write("---------------------\n");

    const naturalInput = await askOptionalText(
      rl,
      "Describe the quote in natural language (optional, press Enter for guided prompts)"
    );
    if (naturalInput) {
      const normalized = await normalizeNaturalLanguageQuote(naturalInput);
      const matchMode = forcedMatchMode ?? (await askQuoteMatchMode(rl, getDefaultMatchMode()));
      const parallelizeVendors = await askYesNo(rl, "Run vendors in parallel?", false);

      return {
        runId: makeRunId(),
        requestedAtIso: new Date().toISOString(),
        productType: normalized.productType,
        matchMode,
        productQuery: normalized.productQuery,
        quantity: normalized.quantity,
        size: normalized.size,
        paperStock: normalized.paperStock,
        colorSpec: normalized.colorSpec,
        finish: normalized.finish,
        turnaround: normalized.turnaround,
        postalCode: normalized.postalCode,
        vendors: config.defaultVendors,
        parallelizeVendors
      };
    }

    const productType = await askSelect(rl, "Product", [
      { label: "Business Cards", value: "business-cards" as const },
      { label: "Postcards", value: "postcards" as const },
      { label: "Brochures", value: "brochures" as const },
      { label: "Flyers", value: "flyers" as const },
      { label: "Door Hanger", value: "door-hanger" as const },
      { label: "Calendar", value: "calendar" as const }
    ]);
    const matchMode = forcedMatchMode ?? (await askQuoteMatchMode(rl, getDefaultMatchMode()));
    const parallelizeVendors = await askYesNo(rl, "Run vendors in parallel?", false);
    const productQuery = productTypeToDisplayName(productType);

    output.write("Discovering live configurator options across selected vendors...\n");
    const discovery = await discoverUnifiedOptions({
      productType,
      productQuery,
      matchMode,
      vendors: config.defaultVendors,
      parallelizeVendors: true
    });

    for (const vendorDiscovery of discovery.vendorDiscoveries) {
      if (vendorDiscovery.errorMessage) {
        output.write(
          `  - ${vendorDiscovery.vendorId}: discovery warning: ${vendorDiscovery.errorMessage}\n`
        );
      }
    }

    output.write(
      `Discovered ${discovery.fields.length} union option fields from ${discovery.vendorDiscoveries.length} vendor source(s).\n`
    );

    const selectedOptionMap = await collectDiscoveredOptionInputs(rl, discovery.fields);
    const optionAssignments = applySelectedOptionsToRequest(selectedOptionMap);
    const vendorProductUrls = discovery.vendorDiscoveries.reduce<Partial<Record<VendorId, string>>>(
      (acc, item) => {
        if (!item.errorMessage && item.pageUrl) {
          acc[item.vendorId] = item.pageUrl;
        }
        return acc;
      },
      {}
    );
    const discoveredProductUrl = discovery.vendorDiscoveries.find((item) => !item.errorMessage && item.pageUrl)?.pageUrl;

    return {
      runId: makeRunId(),
      requestedAtIso: new Date().toISOString(),
      productType,
      matchMode,
      productQuery,
      productUrl: discoveredProductUrl,
      vendorProductUrls,
      ...optionAssignments,
      vendors: config.defaultVendors,
      parallelizeVendors
    };
  } finally {
    rl.close();
  }
}

function normalizeMatchMode(value: string | undefined): QuoteMatchMode | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (normalized === "strict") {
    return "strict";
  }
  if (normalized === "permissive") {
    return "permissive";
  }
  return undefined;
}

function getDefaultMatchMode(): QuoteMatchMode {
  return normalizeMatchMode(process.env.QUOTE_MATCH_MODE) ?? "strict";
}

async function collectDiscoveredOptionInputs(
  rl: ReturnType<typeof createInterface>,
  fields: UnifiedOptionField[]
): Promise<Record<string, string>> {
  const selected: Record<string, string> = {};

  for (const field of fields) {
    const supportText = field.vendorIds.length > 0 ? ` [vendors: ${field.vendorIds.join(", ")}]` : "";
    const requiredText = field.required ? " (required)" : "";

    if (field.choices.length > 0 && field.choices.length <= 20) {
      const value = field.required
        ? await askSelect(
            rl,
            `${field.label}${requiredText}${supportText}`,
            field.choices.map((choice) => ({ label: choice, value: choice }))
          )
        : await askChoiceOrSkip(rl, `${field.label}${supportText}`, field.choices);
      if (value) {
        selected[field.key] = value;
      }
      continue;
    }

    const sample = field.choices.slice(0, 8).join(" | ");
    const sampleHint = sample ? ` [sample options: ${sample}]` : "";
    const prompt = `${field.label}${requiredText}${supportText}${sampleHint}`;
    const value = field.required
      ? await askRequiredText(rl, `${prompt}: `)
      : await askOptionalText(rl, prompt);
    if (value) {
      selected[field.key] = value;
    }
  }

  return selected;
}

async function askChoiceOrSkip(
  rl: ReturnType<typeof createInterface>,
  label: string,
  choices: string[]
): Promise<string | undefined> {
  output.write(`${label}:\n`);
  choices.forEach((choice, idx) => {
    output.write(`  ${idx + 1}) ${choice}\n`);
  });

  while (true) {
    const answer = await rl.question("Choose option number (Enter to skip): ");
    const trimmed = answer.trim();
    if (!trimmed) {
      return undefined;
    }

    const idx = Number.parseInt(trimmed, 10) - 1;
    if (!Number.isNaN(idx) && choices[idx]) {
      return choices[idx];
    }

    output.write("Invalid option. Try again or press Enter to skip.\n");
  }
}

function applySelectedOptionsToRequest(selected: Record<string, string>): {
  quantity?: number;
  size?: string;
  paperStock?: string;
  colorSpec?: string;
  finish?: string;
  turnaround?: string;
  postalCode?: string;
  requestedOptions?: Record<string, string>;
} {
  const requestedOptions: Record<string, string> = {};
  const output: {
    quantity?: number;
    size?: string;
    paperStock?: string;
    colorSpec?: string;
    finish?: string;
    turnaround?: string;
    postalCode?: string;
    requestedOptions?: Record<string, string>;
  } = {};

  for (const [key, value] of Object.entries(selected)) {
    if (!value) {
      continue;
    }

    switch (key) {
      case "quantity": {
        const parsed = Number.parseInt(value.replace(/[^\d]/g, ""), 10);
        if (!Number.isNaN(parsed) && parsed > 0) {
          output.quantity = parsed;
        }
        break;
      }
      case "size":
        output.size = value;
        break;
      case "paperStock":
        output.paperStock = value;
        break;
      case "colorSpec":
        output.colorSpec = value;
        break;
      case "finish":
        output.finish = value;
        break;
      case "turnaround":
        output.turnaround = value;
        break;
      case "postalCode":
        output.postalCode = value;
        break;
      default:
        requestedOptions[key] = value;
        break;
    }
  }

  if (Object.keys(requestedOptions).length > 0) {
    output.requestedOptions = requestedOptions;
  }

  return output;
}

async function askQuoteMatchMode(
  rl: ReturnType<typeof createInterface>,
  defaultMode: QuoteMatchMode
): Promise<QuoteMatchMode> {
  while (true) {
    const answer = await rl.question(
      `Match mode strict|permissive [${defaultMode}] (strict fails on mismatches): `
    );
    const trimmed = answer.trim();
    if (!trimmed) {
      return defaultMode;
    }

    const parsed = normalizeMatchMode(trimmed);
    if (parsed) {
      return parsed;
    }

    output.write("Invalid mode. Enter 'strict' or 'permissive'.\n");
  }
}

async function askRequiredText(rl: ReturnType<typeof createInterface>, prompt: string): Promise<string> {
  while (true) {
    const answer = await rl.question(prompt);
    const trimmed = answer.trim();
    if (trimmed) {
      return trimmed;
    }
    output.write("This field is required. Please enter a value.\n");
  }
}

export async function normalizeNaturalLanguageQuote(inputText: string): Promise<NormalizedNaturalQuote> {
  const llmResult = await parseNaturalLanguageQuoteWithLlm(inputText).catch(() => undefined);
  const regexResult = parseNaturalLanguageQuoteWithRegex(inputText);
  const llmProductQuery = isMeaningfulProductQuery(llmResult?.productQuery) ? llmResult?.productQuery : undefined;
  const merged = {
    ...regexResult,
    ...llmResult,
    productQuery: (llmProductQuery ?? regexResult.productQuery ?? inputText).trim()
  };

  const productType = mapProductType(merged.productType, merged.productQuery);
  return {
    productType,
    productQuery: merged.productQuery,
    quantity: merged.quantity,
    size: merged.size,
    paperStock: merged.paperStock,
    colorSpec: merged.colorSpec,
    finish: merged.finish,
    turnaround: merged.turnaround,
    postalCode: merged.postalCode
  };
}

function isMeaningfulProductQuery(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  const normalized = value.replace(/[^a-z0-9]+/gi, " ").trim();
  return normalized.length >= 3;
}

async function parseNaturalLanguageQuoteWithLlm(
  inputText: string
): Promise<Partial<NormalizedNaturalQuote> | undefined> {
  const stagehandProvider = resolveConfiguredStagehandProvider();
  if (!hasStagehandProviderCredentials(stagehandProvider)) {
    return undefined;
  }

  const { apiKey, baseURL: baseUrl } = resolveStagehandProviderConfig(stagehandProvider);

  const configuredModel = resolveConfiguredStagehandModel(stagehandProvider);
  const model = normalizeModelForDirectApi(stagehandProvider, configuredModel);

  const schema = {
    type: "object",
    properties: {
      productQuery: { type: "string" },
      productType: {
        type: "string",
        enum: ["business-cards", "postcards", "brochures", "flyers", "door-hanger", "calendar", "custom"]
      },
      quantity: { type: ["number", "null"] },
      size: { type: ["string", "null"] },
      paperStock: { type: ["string", "null"] },
      colorSpec: { type: ["string", "null"] },
      finish: { type: ["string", "null"] },
      turnaround: { type: ["string", "null"] },
      postalCode: { type: ["string", "null"] }
    },
    required: ["productQuery", "productType", "quantity", "size", "paperStock", "colorSpec", "finish", "turnaround", "postalCode"],
    additionalProperties: false
  };

  const promptLines = [
    "Normalize this print quote request into structured fields.",
    "Extract product name/type, quantity, size, stock, color spec, finish, turnaround, and postal code when present.",
    "If a field is not stated, return null.",
    `User input: ${inputText}`
  ];

  const requestBody = {
    model,
    messages: [
      {
        role: "user",
        content: promptLines.join("\n")
      }
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "normalized_quote",
        strict: true,
        schema
      }
    }
  };

  let response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: buildOpenAiCompatHeaders(apiKey),
    body: JSON.stringify(requestBody)
  });

  if (!response.ok) {
    const body = await response.text();
    if (isJsonSchemaUnsupportedError(response.status, body)) {
      response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: buildOpenAiCompatHeaders(apiKey),
        body: JSON.stringify({
          model,
          messages: [
            {
              role: "user",
              content: [
                ...promptLines,
                "Return only a valid JSON object that exactly matches the requested fields. Do not include markdown fences or explanation."
              ].join("\n")
            }
          ]
        })
      });
    }
  }

  if (!response.ok) {
    return undefined;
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

  const normalizedJsonText = extractJsonFromResponseText(text);
  if (!normalizedJsonText) {
    return undefined;
  }

  const parsed = JSON.parse(normalizedJsonText) as {
    productQuery?: string;
    productType?: ProductType;
    quantity?: number | null;
    size?: string | null;
    paperStock?: string | null;
    colorSpec?: string | null;
    finish?: string | null;
    turnaround?: string | null;
    postalCode?: string | null;
  };

  return {
    productType: parsed.productType,
    productQuery: parsed.productQuery,
    quantity: parsed.quantity ?? undefined,
    size: parsed.size ?? undefined,
    paperStock: parsed.paperStock ?? undefined,
    colorSpec: parsed.colorSpec ?? undefined,
    finish: parsed.finish ?? undefined,
    turnaround: parsed.turnaround ?? undefined,
    postalCode: parsed.postalCode ?? undefined
  };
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

function parseNaturalLanguageQuoteWithRegex(inputText: string): Partial<NormalizedNaturalQuote> {
  const text = inputText.replace(/\s+/g, " ").trim();
  const quantityMatch = text.match(/\b(?:qty|quantity|pieces|pcs)?\s*([0-9]{2,6}(?:,[0-9]{3})*)\b/i);
  const sizeMatch = text.match(/\b([0-9]+(?:\.[0-9]+)?)\s*[xX]\s*([0-9]+(?:\.[0-9]+)?)\b/);
  const colorMatch = text.match(/\b([0-9])\s*\/\s*([0-9])\b/);
  const postalMatch = text.match(/\b\d{5}(?:-\d{4})?\b/);

  return {
    productType: mapProductType(undefined, text),
    productQuery: text,
    quantity: quantityMatch ? Number.parseInt(quantityMatch[1].replace(/,/g, ""), 10) : undefined,
    size: sizeMatch ? `${sizeMatch[1]} x ${sizeMatch[2]}` : undefined,
    colorSpec: colorMatch ? `${colorMatch[1]}/${colorMatch[2]}` : undefined,
    postalCode: postalMatch ? postalMatch[0] : undefined
  };
}

function mapProductType(_rawType: ProductType | undefined, query: string): ProductType {
  const normalized = query.toLowerCase();
  if (normalized.includes("business card") || normalized.includes("biz card")) {
    return "business-cards";
  }
  if (normalized.includes("postcard")) {
    return "postcards";
  }
  if (normalized.includes("brochure")) {
    return "brochures";
  }
  if (normalized.includes("flyer")) {
    return "flyers";
  }
  if (normalized.includes("door hanger")) {
    return "door-hanger";
  }
  if (normalized.includes("calendar")) {
    return "calendar";
  }

  return "custom";
}

function productTypeToDisplayName(productType: ProductType): string {
  switch (productType) {
    case "business-cards":
      return "business cards";
    case "postcards":
      return "postcards";
    case "brochures":
      return "brochures";
    case "flyers":
      return "flyers";
    case "door-hanger":
      return "door hanger";
    case "calendar":
      return "calendar";
    default:
      return "custom product";
  }
}

async function collectProductOptions(
  rl: ReturnType<typeof createInterface>,
  productType: ProductType
): Promise<Pick<QuoteRequest, "quantity" | "size" | "paperStock" | "colorSpec">> {
  if (productType === "business-cards") {
    const quantity = await askNumber(rl, "Quantity", 500);
    const size = await askSelect(rl, "Size", [
      { label: "3.5 x 2", value: "3.5 x 2" },
      { label: "2 x 2", value: "2 x 2" }
    ]);
    const paperStock = await askSelect(rl, "Paper stock", [
      { label: "14pt Gloss", value: "14pt Gloss" },
      { label: "16pt C2S Cardstock", value: "16pt C2S Cardstock" },
      { label: "80 lb Cover (9pt)", value: "80 lb Cover (9pt)" }
    ]);
    const colorSpec = await askSelect(rl, "Color", [
      { label: "4/4", value: "4/4" as const },
      { label: "4/0", value: "4/0" as const }
    ]);
    return { quantity, size, paperStock, colorSpec };
  }

  if (productType === "postcards") {
    const quantity = await askNumber(rl, "Quantity", 1000);
    const size = await askSelect(rl, "Size", [
      { label: "4 x 6", value: "4 x 6" },
      { label: "5 x 7", value: "5 x 7" },
      { label: "6 x 9", value: "6 x 9" }
    ]);
    const paperStock = await askSelect(rl, "Paper stock", [
      { label: "14pt Gloss", value: "14pt Gloss" },
      { label: "16pt C2S Cardstock", value: "16pt C2S Cardstock" },
      { label: "80 lb Cover (9pt)", value: "80 lb Cover (9pt)" }
    ]);
    const colorSpec = await askSelect(rl, "Color", [
      { label: "4/4", value: "4/4" as const },
      { label: "4/0", value: "4/0" as const }
    ]);
    return { quantity, size, paperStock, colorSpec };
  }

  if (productType === "brochures") {
    const quantity = await askNumber(rl, "Quantity", 500);
    const size = await askSelect(rl, "Size", [
      { label: "8.5 x 11", value: "8.5 x 11" },
      { label: "8.5 x 14", value: "8.5 x 14" },
      { label: "11 x 17", value: "11 x 17" }
    ]);
    const paperStock = await askSelect(rl, "Paper stock", [
      { label: "100lb Gloss Text", value: "100lb Gloss Text" },
      { label: "100lb Matte Text", value: "100lb Matte Text" },
      { label: "80lb Gloss Text", value: "80lb Gloss Text" }
    ]);
    const colorSpec = await askSelect(rl, "Color", [
      { label: "4/4", value: "4/4" as const },
      { label: "4/0", value: "4/0" as const }
    ]);
    return { quantity, size, paperStock, colorSpec };
  }

  if (productType === "flyers") {
    const quantity = await askNumber(rl, "Quantity", 500);
    const size = await askSelect(rl, "Size", [
      { label: "8.5 x 11", value: "8.5 x 11" },
      { label: "5.5 x 8.5", value: "5.5 x 8.5" },
      { label: "11 x 17", value: "11 x 17" }
    ]);
    const paperStock = await askSelect(rl, "Paper stock", [
      { label: "100lb Gloss Text", value: "100lb Gloss Text" },
      { label: "100lb Matte Text", value: "100lb Matte Text" },
      { label: "80lb Gloss Text", value: "80lb Gloss Text" }
    ]);
    const colorSpec = await askSelect(rl, "Color", [
      { label: "4/4", value: "4/4" as const },
      { label: "4/0", value: "4/0" as const }
    ]);
    return { quantity, size, paperStock, colorSpec };
  }

  if (productType === "door-hanger") {
    const quantity = await askNumber(rl, "Quantity", 500);
    const size = await askSelect(rl, "Size", [
      { label: "4.25 x 11", value: "4.25 x 11" },
      { label: "3.5 x 8.5", value: "3.5 x 8.5" },
      { label: "4 x 9", value: "4 x 9" }
    ]);
    const paperStock = await askSelect(rl, "Paper stock", [
      { label: "14pt Gloss", value: "14pt Gloss" },
      { label: "16pt C2S Cardstock", value: "16pt C2S Cardstock" },
      { label: "100lb Cover", value: "100lb Cover" }
    ]);
    const colorSpec = await askSelect(rl, "Color", [
      { label: "4/4", value: "4/4" as const },
      { label: "4/0", value: "4/0" as const }
    ]);
    return { quantity, size, paperStock, colorSpec };
  }

  const quantity = await askNumber(rl, "Quantity", 100);
  const size = await askSelect(rl, "Size", [
    { label: "8.5 x 11", value: "8.5 x 11" },
    { label: "11 x 17", value: "11 x 17" },
    { label: "5.5 x 8.5", value: "5.5 x 8.5" }
  ]);
  const paperStock = await askSelect(rl, "Paper stock", [
    { label: "100lb Gloss Text", value: "100lb Gloss Text" },
    { label: "100lb Matte Text", value: "100lb Matte Text" },
    { label: "80lb Gloss Text", value: "80lb Gloss Text" }
  ]);
  const colorSpec = await askSelect(rl, "Color", [
    { label: "4/4", value: "4/4" as const },
    { label: "4/0", value: "4/0" as const }
  ]);
  return { quantity, size, paperStock, colorSpec };
}

async function askNumber(rl: ReturnType<typeof createInterface>, label: string, defaultValue: number): Promise<number> {
  while (true) {
    const answer = await rl.question(`${label} [${defaultValue}]: `);
    const value = answer.trim() === "" ? defaultValue : Number.parseInt(answer.trim(), 10);
    if (!Number.isNaN(value) && value > 0) {
      return value;
    }
    output.write("Please enter a positive whole number.\n");
  }
}

async function askSelect<T>(rl: ReturnType<typeof createInterface>, label: string, options: PromptOption<T>[]): Promise<T> {
  output.write(`${label}:\n`);
  options.forEach((option, idx) => {
    output.write(`  ${idx + 1}) ${option.label}\n`);
  });

  while (true) {
    const answer = await rl.question("Choose option number: ");
    const idx = Number.parseInt(answer.trim(), 10) - 1;
    if (!Number.isNaN(idx) && options[idx]) {
      return options[idx].value;
    }
    output.write("Invalid option. Try again.\n");
  }
}

async function askOptionalText(rl: ReturnType<typeof createInterface>, label: string): Promise<string | undefined> {
  const answer = await rl.question(`${label}: `);
  const trimmed = answer.trim();
  return trimmed ? trimmed : undefined;
}

async function askYesNo(rl: ReturnType<typeof createInterface>, label: string, defaultYes: boolean): Promise<boolean> {
  const defaultText = defaultYes ? "Y/n" : "y/N";
  const answer = await rl.question(`${label} [${defaultText}]: `);
  const trimmed = answer.trim().toLowerCase();
  if (!trimmed) {
    return defaultYes;
  }
  return trimmed === "y" || trimmed === "yes";
}
