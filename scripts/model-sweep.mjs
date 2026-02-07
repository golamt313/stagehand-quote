import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";

const { runQuoteRequest } = await import("../dist/orchestrator.js");
const { makeRunId } = await import("../dist/utils.js");

process.env.QUOTE_MAX_ATTEMPTS = process.env.QUOTE_MAX_ATTEMPTS ?? "1";

const models = [
  "moonshotai/kimi-k2-thinking",
  "moonshotai/kimi-k2.5",
  "moonshotai/kimi-k2.5:thinking",
  "moonshotai/kimi-k2-instruct",
  "moonshotai/kimi-k2-instruct-0711",
  "zai-org/glm-4.7-original",
  "zai-org/glm-4.7-original:thinking",
  "zai-org/glm-4.7-flash-original",
  "zai-org/glm-4.7-flash-original:thinking",
  "zai-org/glm-4.7-flash",
  "zai-org/glm-4.7-flash:thinking",
  "zai-org/glm-4.7",
  "zai-org/glm-4.7:thinking"
];

const outputDir = path.resolve("artifacts", "model-sweeps");
await fs.mkdir(outputDir, { recursive: true });

const outputFile = process.env.SWEEP_FILE ?? path.join(outputDir, "full13-latest.json");

let state = {
  generatedAt: new Date().toISOString(),
  modelsTested: models.length,
  results: []
};

try {
  const existing = await fs.readFile(outputFile, "utf8");
  const parsed = JSON.parse(existing);
  if (Array.isArray(parsed.results)) {
    state = parsed;
  }
} catch {
  // no prior state
}

const completed = new Set(state.results.map((entry) => entry.model));

for (let index = 0; index < models.length; index += 1) {
  const model = models[index];
  if (completed.has(model)) {
    console.log(`SKIP ${index + 1}/${models.length} ${model} (already completed)`);
    continue;
  }

  process.env.STAGEHAND_MODEL = model.startsWith("openai/") ? model : `openai/${model}`;

  const request = {
    runId: `${makeRunId()}-${String(index + 1).padStart(2, "0")}`,
    requestedAtIso: new Date().toISOString(),
    productType: "business-cards",
    quantity: 500,
    size: "3.5 x 2",
    paperStock: "14pt Gloss",
    colorSpec: "4/4",
    vendors: ["allprocolor"],
    parallelizeVendors: false
  };

  const startedAt = Date.now();
  try {
    const report = await runQuoteRequest(request);
    const result = report.results[0];

    const row = {
      model,
      configuredModel: process.env.STAGEHAND_MODEL,
      runId: report.runId,
      durationSec: Math.round((Date.now() - startedAt) / 1000),
      status: result.status,
      price: result.price ?? null,
      priceText: result.priceText ?? null,
      shipping: result.shipping ?? null,
      turnaround: result.turnaround ?? null,
      confidence: result.confidence,
      errorMessage: result.errorMessage ?? null,
      pageUrl: result.raw?.pageUrl ?? null,
      pageTitle: result.raw?.pageTitle ?? null,
      notes: result.notes ?? []
    };

    state.results.push(row);
    console.log(
      `DONE ${index + 1}/${models.length} ${model} => ${row.status} (${row.price ?? row.priceText ?? "-"})`
    );
  } catch (error) {
    state.results.push({
      model,
      configuredModel: process.env.STAGEHAND_MODEL,
      runId: request.runId,
      durationSec: Math.round((Date.now() - startedAt) / 1000),
      status: "exception",
      price: null,
      priceText: null,
      shipping: null,
      turnaround: null,
      confidence: 0,
      errorMessage: error instanceof Error ? error.message : String(error),
      pageUrl: null,
      pageTitle: null,
      notes: []
    });
    console.log(`DONE ${index + 1}/${models.length} ${model} => exception`);
  }

  state.generatedAt = new Date().toISOString();
  await fs.writeFile(outputFile, JSON.stringify(state, null, 2), "utf8");
}

console.log(`SWEEP_FILE ${outputFile}`);
