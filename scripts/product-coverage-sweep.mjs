import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

const querySuite = [
  {
    id: "business-cards-01",
    productType: "business-cards",
    query:
      "I need 1000 business cards, 3.5 x 2, 16pt C2S cardstock, full color both sides, and economy shipping to Hamtramck."
  },
  {
    id: "business-cards-02",
    productType: "business-cards",
    query:
      "Quote 2500 business cards, 3.5 x 2, 14pt gloss, 4/0 front only, cheapest shipping to 48212."
  },
  {
    id: "business-cards-03",
    productType: "business-cards",
    query:
      "Need 500 business cards, 2 x 2 square, premium stock, double-sided color, UV gloss, lowest shipping cost."
  },
  {
    id: "postcards-01",
    productType: "postcards",
    query:
      "I need 2500 postcards pritned on both sides with uv gloss on all of them. I need them shipping to Hamtramck but the cheapest shipping possible. 6x9 size btw."
  },
  {
    id: "postcards-02",
    productType: "postcards",
    query:
      "Quote 1000 postcards, 4 x 6, full color on one side, matte look, and cheapest shipping to 48212."
  },
  {
    id: "postcards-03",
    productType: "postcards",
    query:
      "Need 5000 postcards, 5 x 7, double-sided 4/4, high gloss UV, economy turnaround to Hamtramck."
  },
  {
    id: "flyers-01",
    productType: "flyers",
    query:
      "I need 2500 flyers, 8.5 x 11, 100lb gloss text, 4/4 full color, cheapest shipping."
  },
  {
    id: "flyers-02",
    productType: "flyers",
    query:
      "Quote 1000 flyers, 5.5 x 8.5, 4/0 front only, matte stock, economy delivery to 48212."
  },
  {
    id: "flyers-03",
    productType: "flyers",
    query:
      "Need 500 flyers, 11 x 17, full color both sides, low-cost shipping to Hamtramck."
  },
  {
    id: "brochures-01",
    productType: "brochures",
    query:
      "I need 1000 brochures, 8.5 x 11 tri-fold, full color both sides, gloss text, and cheapest shipping."
  },
  {
    id: "brochures-02",
    productType: "brochures",
    query:
      "Quote 500 brochures, 8.5 x 14 bi-fold, 4/4 color, matte text, economy shipping to 48212."
  },
  {
    id: "brochures-03",
    productType: "brochures",
    query:
      "Need 250 brochures, 11 x 17 folded, double-sided color, lowest shipping price."
  },
  {
    id: "door-hanger-01",
    productType: "door-hanger",
    query:
      "I need 1000 door hangers, 4.25 x 11, full color both sides, and cheapest shipping to Hamtramck."
  },
  {
    id: "door-hanger-02",
    productType: "door-hanger",
    query:
      "Quote 2500 door hangers, 3.5 x 8.5, 4/0 one side only, economy turnaround to 48212."
  },
  {
    id: "door-hanger-03",
    productType: "door-hanger",
    query:
      "Need 500 door hanger prints, 4 x 9, UV gloss, double-sided color, lowest shipping cost."
  },
  {
    id: "calendar-01",
    productType: "calendar",
    query:
      "I need 250 wall calendars, full color, premium paper, and cheapest shipping to Hamtramck."
  },
  {
    id: "calendar-02",
    productType: "calendar",
    query:
      "Quote 500 calendars, full color throughout, economy turnaround, lowest shipping to 48212."
  },
  {
    id: "calendar-03",
    productType: "calendar",
    query:
      "Need 100 custom calendars, full color, clean professional finish, and cheapest shipping option."
  }
];

const mode = normalizeMode(process.env.COVERAGE_MODE ?? "strict");
const provider = (process.env.COVERAGE_PROVIDER ?? "nano-gpt").trim();
const model = (process.env.COVERAGE_MODEL ?? "openai/gpt-oss-120b").trim();
const delayMs = normalizeInteger(process.env.COVERAGE_DELAY_MS, 5000);
const limit = normalizeOptionalInteger(process.env.COVERAGE_LIMIT);

const selectedQueries = limit ? querySuite.slice(0, Math.max(0, limit)) : querySuite;

const outputDir = path.resolve("artifacts", "model-sweeps");
await fs.mkdir(outputDir, { recursive: true });

const outputFile = process.env.COVERAGE_FILE ?? path.join(outputDir, "product-coverage-latest.json");
const suiteKey = `${provider}|${model}|${mode}`;

let state = {
  generatedAt: new Date().toISOString(),
  suiteKey,
  mode,
  provider,
  model,
  delayMs,
  queryCount: selectedQueries.length,
  runs: [],
  summary: {}
};

try {
  const existingRaw = await fs.readFile(outputFile, "utf8");
  const existingState = JSON.parse(existingRaw);
  if (existingState && typeof existingState === "object" && Array.isArray(existingState.runs)) {
    state = {
      ...state,
      ...existingState,
      suiteKey,
      mode,
      provider,
      model,
      delayMs,
      queryCount: selectedQueries.length,
      runs: existingState.runs
    };
  }
} catch {
  // no prior state
}

const completedRunKeys = new Set(
  state.runs
    .filter((run) => run?.runKey && run.suiteKey === suiteKey)
    .map((run) => run.runKey)
);

for (let idx = 0; idx < selectedQueries.length; idx += 1) {
  const item = selectedQueries[idx];
  const runKey = `${suiteKey}|${item.id}`;
  if (completedRunKeys.has(runKey)) {
    process.stdout.write(`SKIP ${idx + 1}/${selectedQueries.length} ${item.id} (already completed)\n`);
    continue;
  }

  process.stdout.write(`\nRUN ${idx + 1}/${selectedQueries.length} ${item.id}\n`);
  const args = [
    "dist/index.js",
    `--mode=${mode}`,
    `--query=${item.query}`,
    `--provider=${provider}`,
    `--model=${model}`
  ];

  const startedAt = Date.now();
  const startedAtIso = new Date().toISOString();
  const commandResult = await runNodeCommand(args);
  const durationSec = Math.round((Date.now() - startedAt) / 1000);
  const runId = findRunId(commandResult.stdout) ?? findRunId(commandResult.stderr);

  let report;
  if (runId) {
    report = await readReportJson(runId);
  }

  const vendorResult = report?.results?.[0];
  const failureMessage =
    vendorResult?.errorMessage ??
    vendorResult?.blockedReason ??
    (commandResult.exitCode === 0 ? undefined : `process exited with code ${commandResult.exitCode}`);

  const row = {
    runKey,
    suiteKey,
    id: item.id,
    productType: item.productType,
    query: item.query,
    startedAtIso,
    finishedAtIso: new Date().toISOString(),
    durationSec,
    exitCode: commandResult.exitCode,
    runId: runId ?? null,
    status: vendorResult?.status ?? (commandResult.exitCode === 0 ? "unknown" : "exception"),
    confidence: vendorResult?.confidence ?? 0,
    price: vendorResult?.price ?? null,
    priceText: vendorResult?.priceText ?? null,
    turnaround: vendorResult?.turnaround ?? null,
    shipping: vendorResult?.shipping ?? null,
    errorMessage: failureMessage ?? null,
    failureCategory: categorizeFailure(failureMessage),
    reportPath: runId ? path.join("artifacts", runId, "report.json") : null,
    outputTail: tailLines(commandResult.stdout, 30),
    errorTail: tailLines(commandResult.stderr, 20)
  };

  state.runs.push(row);
  completedRunKeys.add(runKey);
  state.summary = buildSummary(state.runs.filter((run) => run.suiteKey === suiteKey));
  state.generatedAt = new Date().toISOString();

  await fs.writeFile(outputFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");

  process.stdout.write(
    `DONE ${idx + 1}/${selectedQueries.length} ${item.id} => ${row.status}${row.errorMessage ? ` (${row.failureCategory ?? "error"})` : ""}\n`
  );

  if (idx < selectedQueries.length - 1 && delayMs > 0) {
    process.stdout.write(`Waiting ${delayMs}ms before next query...\n`);
    await sleep(delayMs);
  }
}

state.summary = buildSummary(state.runs.filter((run) => run.suiteKey === suiteKey));
state.generatedAt = new Date().toISOString();
await fs.writeFile(outputFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");

process.stdout.write(`\nSWEEP_FILE ${outputFile}\n`);
printSummary(state.summary);

async function runNodeCommand(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      stdout += text;
      process.stdout.write(text);
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      stderr += text;
      process.stderr.write(text);
    });

    child.on("error", (error) => reject(error));
    child.on("close", (exitCode) => {
      resolve({
        exitCode: typeof exitCode === "number" ? exitCode : 1,
        stdout,
        stderr
      });
    });
  });
}

async function readReportJson(runId) {
  try {
    const filePath = path.resolve("artifacts", runId, "report.json");
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function findRunId(text) {
  const match = text.match(/Run ID:\s*([^\s]+)/i);
  return match ? match[1] : undefined;
}

function buildSummary(rows) {
  const summary = {
    total: rows.length,
    success: 0,
    failed: 0,
    blocked: 0,
    exception: 0,
    unknown: 0,
    byProductType: {},
    byFailureCategory: {}
  };

  for (const row of rows) {
    if (row.status === "success") {
      summary.success += 1;
    } else if (row.status === "failed") {
      summary.failed += 1;
    } else if (row.status === "blocked") {
      summary.blocked += 1;
    } else if (row.status === "exception") {
      summary.exception += 1;
    } else {
      summary.unknown += 1;
    }

    const productBucket =
      summary.byProductType[row.productType] ??
      (summary.byProductType[row.productType] = {
        total: 0,
        success: 0,
        failed: 0,
        blocked: 0,
        exception: 0,
        unknown: 0
      });

    productBucket.total += 1;
    if (row.status === "success") {
      productBucket.success += 1;
    } else if (row.status === "failed") {
      productBucket.failed += 1;
    } else if (row.status === "blocked") {
      productBucket.blocked += 1;
    } else if (row.status === "exception") {
      productBucket.exception += 1;
    } else {
      productBucket.unknown += 1;
    }

    const failureCategory = row.failureCategory;
    if (failureCategory) {
      summary.byFailureCategory[failureCategory] =
        (summary.byFailureCategory[failureCategory] ?? 0) + 1;
    }
  }

  return summary;
}

function categorizeFailure(message) {
  if (!message) {
    return undefined;
  }

  const normalized = message.toLowerCase();
  if (normalized.includes("model not supported")) {
    return "model_not_supported";
  }
  if (normalized.includes("router could not confidently")) {
    return "routing_confidence";
  }
  if (normalized.includes("strict mode requires exact requested configuration match")) {
    return "strict_mismatch";
  }
  if (normalized.includes("blocked") || normalized.includes("captcha") || normalized.includes("challenge")) {
    return "anti_bot_or_blocked";
  }
  if (normalized.includes("not found")) {
    return "action_not_found";
  }
  if (normalized.includes("timed out") || normalized.includes("timeout")) {
    return "timeout";
  }
  return "other_error";
}

function printSummary(summary) {
  process.stdout.write("\nCoverage Summary\n");
  process.stdout.write("----------------\n");
  process.stdout.write(
    `total=${summary.total} success=${summary.success} failed=${summary.failed} blocked=${summary.blocked} exception=${summary.exception} unknown=${summary.unknown}\n`
  );

  const productEntries = Object.entries(summary.byProductType);
  if (productEntries.length > 0) {
    process.stdout.write("byProductType:\n");
    for (const [productType, counts] of productEntries) {
      process.stdout.write(
        `  ${productType}: total=${counts.total} success=${counts.success} failed=${counts.failed} blocked=${counts.blocked} exception=${counts.exception} unknown=${counts.unknown}\n`
      );
    }
  }

  const failureEntries = Object.entries(summary.byFailureCategory).sort((a, b) => b[1] - a[1]);
  if (failureEntries.length > 0) {
    process.stdout.write("failureCategories:\n");
    for (const [category, count] of failureEntries) {
      process.stdout.write(`  ${category}: ${count}\n`);
    }
  }
}

function tailLines(value, maxLines) {
  const lines = value.split(/\r?\n/).filter(Boolean);
  return lines.slice(-Math.max(1, maxLines));
}

function normalizeMode(value) {
  const normalized = value.trim().toLowerCase();
  if (normalized === "strict" || normalized === "permissive") {
    return normalized;
  }
  return "strict";
}

function normalizeInteger(raw, fallbackValue) {
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallbackValue;
  }
  return parsed;
}

function normalizeOptionalInteger(raw) {
  if (!raw || !raw.trim()) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return undefined;
  }
  return parsed;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
