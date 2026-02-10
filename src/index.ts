import "dotenv/config";
import path from "node:path";
import { collectStrictClarificationRetryRequest } from "./cli/clarifications.js";
import { config } from "./config.js";
import { collectQuoteRequest, normalizeNaturalLanguageQuote } from "./cli/prompts.js";
import {
  defaultModelForStagehandProvider,
  listSupportedStagehandProviders,
  resolveConfiguredStagehandModel,
  parseStagehandProvider,
  resolveConfiguredStagehandProvider
} from "./llm/provider.js";
import { runQuoteRequest } from "./orchestrator.js";
import type { QuoteMatchMode, QuoteRequest, QuoteResult, StagehandProvider } from "./types.js";
import { makeRunId } from "./utils.js";

async function main(): Promise<void> {
  const options = parseCliOptions(process.argv.slice(2));

  if (options.help) {
    printHelp();
    return;
  }

  const providerOverride = resolveProviderOverride(options);
  if (providerOverride) {
    process.env.STAGEHAND_PROVIDER = providerOverride;
    process.stdout.write(`Using provider override: ${providerOverride}\n`);
  }

  const modelOverride = resolveModelOverride(options);
  if (modelOverride) {
    process.env.STAGEHAND_MODEL = modelOverride;
    process.env.STAGEHAND_JSON_FALLBACK_MODEL = modelOverride;
    process.stdout.write(`Using model override: ${modelOverride}\n`);
  }

  const modeOverride = resolveMatchModeOverride(options);
  const defaultMatchMode = getDefaultMatchMode();

  const request = options.query
    ? await buildQueryQuoteRequest(options.query, modeOverride ?? defaultMatchMode)
    : options.defaultQuote
      ? buildDefaultQuoteRequest(modeOverride ?? defaultMatchMode)
      : await collectQuoteRequest(modeOverride);

  const modelMetadata = resolveEffectiveModels();
  request.stagehandProvider = modelMetadata.stagehandProvider;
  request.stagehandModel = modelMetadata.stagehandModel;
  request.stagehandJsonFallbackModel = modelMetadata.stagehandJsonFallbackModel;

  let report = await runQuoteRequest(request);
  let activeRequest = request;
  const maxClarificationRounds = 3;
  let clarificationRound = 0;
  let previousRequestFingerprint = buildRequestFingerprint(activeRequest);
  const seenFailureFingerprints = new Set<string>();
  seenFailureFingerprints.add(buildFailureFingerprint(report));

  while (clarificationRound < maxClarificationRounds) {
    const clarificationRetry = await collectStrictClarificationRetryRequest(activeRequest, report);
    if (!clarificationRetry) {
      break;
    }

    clarificationRound += 1;
    const retryRequest: QuoteRequest = {
      ...clarificationRetry.request,
      runId: makeRunId(),
      requestedAtIso: new Date().toISOString()
    };

    const retryModelMetadata = resolveEffectiveModels();
    retryRequest.stagehandProvider = retryModelMetadata.stagehandProvider;
    retryRequest.stagehandModel = retryModelMetadata.stagehandModel;
    retryRequest.stagehandJsonFallbackModel = retryModelMetadata.stagehandJsonFallbackModel;

    const nextRequestFingerprint = buildRequestFingerprint(retryRequest);
    if (nextRequestFingerprint === previousRequestFingerprint) {
      process.stdout.write(
        "Clarification answers did not materially change the request; stopping retries to avoid a loop.\n"
      );
      break;
    }

    const previousRunId = report.runId;
    process.stdout.write(
      `\nApplying ${clarificationRetry.answeredCount} clarification answer${clarificationRetry.answeredCount === 1 ? "" : "s"} and rerunning strict mode (${clarificationRound}/${maxClarificationRounds})...\n`
    );
    report = await runQuoteRequest(retryRequest);
    activeRequest = retryRequest;
    previousRequestFingerprint = nextRequestFingerprint;
    process.stdout.write(
      `Clarification retry complete (${previousRunId} -> ${report.runId}; vendors: ${clarificationRetry.failingVendors.join(", ")}).\n`
    );

    if (report.results.every((result) => result.status === "success")) {
      break;
    }

    const failureFingerprint = buildFailureFingerprint(report);
    if (seenFailureFingerprints.has(failureFingerprint)) {
      process.stdout.write(
        "Outcome fingerprint repeated after clarification; stopping retries to avoid repeated prompts.\n"
      );
      break;
    }
    seenFailureFingerprints.add(failureFingerprint);
  }

  process.stdout.write("\nQuote run complete\n");
  process.stdout.write(`Run ID: ${report.runId}\n`);
  process.stdout.write(`Artifacts: ${path.join(config.artifactsRoot, report.runId)}\n\n`);

  for (const result of report.results) {
    const status = result.status.toUpperCase();
    const price = result.price
      ? `${result.currency ?? ""} ${result.price.toFixed(2)}`.trim()
      : (result.priceText ?? "-");
    const turn = result.turnaround ?? "-";
    const conf = result.confidence.toFixed(2);
    const reason = truncateForTerminal(result.blockedReason ?? result.errorMessage ?? "", 120);
    const perf = formatPerfSummary(result);

    process.stdout.write(
      `${result.vendorId.padEnd(10)} | ${status.padEnd(7)} | price: ${truncateForTerminal(price, 20).padEnd(20)} | turnaround: ${truncateForTerminal(turn, 24).padEnd(24)} | confidence: ${conf}${perf ? ` | ${perf}` : ""}${reason ? ` | reason: ${reason}` : ""}\n`
    );
  }

  process.stdout.write("\n");
}

interface CliOptions {
  defaultQuote: boolean;
  provider?: StagehandProvider;
  model?: string;
  matchMode?: QuoteMatchMode;
  query?: string;
  help: boolean;
}

function resolveEffectiveModels(): {
  stagehandProvider: StagehandProvider;
  stagehandModel: string;
  stagehandJsonFallbackModel: string;
} {
  const stagehandProvider = resolveConfiguredStagehandProvider();
  const stagehandModel = resolveConfiguredStagehandModel(stagehandProvider);
  const stagehandJsonFallbackModel =
    process.env.STAGEHAND_JSON_FALLBACK_MODEL?.trim() || stagehandModel;

  return {
    stagehandProvider,
    stagehandModel,
    stagehandJsonFallbackModel
  };
}

function parseProviderOrThrow(rawProvider: string, sourceFlag: string): StagehandProvider {
  const parsed = parseStagehandProvider(rawProvider);
  if (parsed) {
    return parsed;
  }
  const supportedProviders = listSupportedStagehandProviders().map((provider) => `'${provider}'`).join(", ");
  throw new Error(
    `Invalid ${sourceFlag} value: ${rawProvider}. Use ${supportedProviders}.`
  );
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

function resolveMatchModeOverride(options: CliOptions): QuoteMatchMode | undefined {
  if (options.matchMode) {
    return options.matchMode;
  }

  const npmConfigMode = normalizeMatchMode(process.env.npm_config_mode);
  if (npmConfigMode) {
    return npmConfigMode;
  }

  if (readNpmBooleanConfig("npm_config_strict")) {
    return "strict";
  }

  if (readNpmBooleanConfig("npm_config_permissive")) {
    return "permissive";
  }

  return undefined;
}

function resolveProviderOverride(options: CliOptions): StagehandProvider | undefined {
  if (options.provider) {
    return options.provider;
  }

  const npmConfigProvider = process.env.npm_config_provider?.trim();
  if (npmConfigProvider && npmConfigProvider !== "true" && npmConfigProvider !== "false") {
    return parseProviderOrThrow(npmConfigProvider, "npm_config_provider");
  }

  return undefined;
}

function resolveModelOverride(options: CliOptions): string | undefined {
  const cliModel = options.model?.trim();
  if (cliModel) {
    return cliModel;
  }

  const npmConfigModel = process.env.npm_config_model?.trim();
  if (npmConfigModel && npmConfigModel !== "true" && npmConfigModel !== "false") {
    return npmConfigModel;
  }

  return undefined;
}

function looksLikeModelId(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }
  return trimmed.includes("/");
}

function parseCliOptions(args: string[]): CliOptions {
  const npmQueryFlag = readNpmBooleanConfig("npm_config_query");
  const npmQueryValue = readNpmStringConfig("npm_config_query");
  const npmModelFlag = readNpmBooleanConfig("npm_config_model");
  const npmProviderFlag = readNpmBooleanConfig("npm_config_provider");
  const npmModeFlag = readNpmBooleanConfig("npm_config_mode");
  const npmStrictFlag = readNpmBooleanConfig("npm_config_strict");
  const npmPermissiveFlag = readNpmBooleanConfig("npm_config_permissive");

  const options: CliOptions = {
    defaultQuote: readNpmBooleanConfig("npm_config_default"),
    matchMode: npmStrictFlag ? "strict" : npmPermissiveFlag ? "permissive" : undefined,
    query: npmQueryValue,
    help: false
  };

  for (let idx = 0; idx < args.length; idx += 1) {
    const arg = args[idx];

    if (arg === "--default") {
      options.defaultQuote = true;
      continue;
    }

    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }

    if (arg === "--provider" && args[idx + 1]) {
      options.provider = parseProviderOrThrow(args[idx + 1], "--provider");
      idx += 1;
      continue;
    }

    if (arg.startsWith("--provider=")) {
      options.provider = parseProviderOrThrow(arg.slice("--provider=".length), "--provider");
      continue;
    }

    if (arg === "--model" && args[idx + 1]) {
      options.model = args[idx + 1];
      idx += 1;
      continue;
    }

    if (arg.startsWith("--model=")) {
      options.model = arg.slice("--model=".length);
      continue;
    }

    if (arg === "--query" && args[idx + 1]) {
      options.query = args[idx + 1];
      idx += 1;
      continue;
    }

    if (arg === "--mode" && args[idx + 1]) {
      const mode = normalizeMatchMode(args[idx + 1]);
      if (!mode) {
        throw new Error(`Invalid --mode value: ${args[idx + 1]}. Use 'strict' or 'permissive'.`);
      }
      options.matchMode = mode;
      idx += 1;
      continue;
    }

    if (arg.startsWith("--mode=")) {
      const rawMode = arg.slice("--mode=".length);
      const mode = normalizeMatchMode(rawMode);
      if (!mode) {
        throw new Error(`Invalid --mode value: ${rawMode}. Use 'strict' or 'permissive'.`);
      }
      options.matchMode = mode;
      continue;
    }

    if (arg === "--strict") {
      options.matchMode = "strict";
      continue;
    }

    if (arg === "--permissive") {
      options.matchMode = "permissive";
      continue;
    }

    if (!arg.startsWith("-") && !options.matchMode && npmModeFlag) {
      const positionalMode = normalizeMatchMode(arg);
      if (positionalMode) {
        options.matchMode = positionalMode;
        continue;
      }
    }

    if (arg.startsWith("--query=")) {
      options.query = arg.slice("--query=".length);
      continue;
    }

    if (!arg.startsWith("-") && !options.query && npmQueryFlag) {
      options.query = arg;
      continue;
    }

    if (!arg.startsWith("-") && !options.provider && npmProviderFlag) {
      options.provider = parseProviderOrThrow(arg, "--provider");
      continue;
    }

    if (
      !arg.startsWith("-") &&
      !options.model &&
      (looksLikeModelId(arg) || npmModelFlag)
    ) {
      options.model = arg;
      continue;
    }
  }

  return options;
}

function readNpmBooleanConfig(name: string): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  return raw === "true" || raw === "1";
}

function readNpmStringConfig(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return undefined;
  }

  const lower = raw.toLowerCase();
  if (lower === "true" || lower === "false") {
    return undefined;
  }

  return raw;
}

function buildDefaultQuoteRequest(matchMode: QuoteMatchMode): QuoteRequest {
  return {
    runId: makeRunId(),
    requestedAtIso: new Date().toISOString(),
    productType: "business-cards",
    matchMode,
    productQuery: "business cards",
    quantity: 1000,
    size: "3.5 x 2",
    paperStock: "16pt C2S Cardstock",
    colorSpec: "4/4",
    vendors: ["allprocolor"],
    parallelizeVendors: false
  };
}

async function buildQueryQuoteRequest(query: string, matchMode: QuoteMatchMode): Promise<QuoteRequest> {
  const normalized = await normalizeNaturalLanguageQuote(query);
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
    vendors: ["allprocolor"],
    parallelizeVendors: false
  };
}

function printHelp(): void {
  const providerList = listSupportedStagehandProviders().join(" | ");
  process.stdout.write("stagehand-quote options:\n");
  process.stdout.write("  --default            Run default quote without prompts\n");
  process.stdout.write("  --query <text>       Run a natural-language quote query\n");
  process.stdout.write(`  --provider <id>      ${providerList} (default: nano-gpt)\n`);
  process.stdout.write("  --mode <mode>        strict | permissive (default: strict)\n");
  process.stdout.write("  --strict             Shortcut for --mode strict\n");
  process.stdout.write("  --permissive         Shortcut for --mode permissive\n");
  process.stdout.write("  --model <model-id>   Override STAGEHAND_MODEL for this run\n");
  process.stdout.write("  --help, -h           Show this help\n\n");
  process.stdout.write("Example:\n");
  process.stdout.write(
    `  npm start -- --default --model ${defaultModelForStagehandProvider("nano-gpt")}\n`
  );
  process.stdout.write("  npm start -- --provider openai --model gpt-5-mini\n");
  process.stdout.write("  npm start -- --provider anthropic --model claude-sonnet-4-5\n");
  process.stdout.write("  npm start -- --provider google --model gemini-2.5-flash\n");
  process.stdout.write("  npm start -- --provider xai --model grok-4-fast-reasoning\n");
  process.stdout.write("  npm start -- --provider synthetic.new --model my-model\n");
  process.stdout.write("  npm start -- --provider cerebras --model llama-3.3-70b\n");
  process.stdout.write("  npm start -- --provider openrouter --model openai/gpt-4o-mini\n");
  process.stdout.write("  npm start --model minimax/minimax-m2.1\n");
}

function truncateForTerminal(value: string, max: number): string {
  if (value.length <= max) {
    return value;
  }
  return `${value.slice(0, max - 3)}...`;
}

function formatPerfSummary(result: QuoteResult): string | undefined {
  const perf = result.performance;
  if (!perf) {
    return undefined;
  }

  const tokPerSec = typeof perf.tokPerSec === "number" && Number.isFinite(perf.tokPerSec)
    ? perf.tokPerSec.toFixed(1)
    : "n/a";
  const ttft = typeof perf.ttftAvgMs === "number" && Number.isFinite(perf.ttftAvgMs)
    ? `${Math.round(perf.ttftAvgMs)}ms`
    : "n/a";
  const inOut = `${Number(perf.promptTokens ?? 0).toLocaleString("en-US")}/${Number(perf.completionTokens ?? 0).toLocaleString("en-US")}`;
  const wallMs = Number(perf.wallMs ?? 0);
  const infMs = Number(perf.inferenceMs ?? 0);

  return `perf: tok/s ${tokPerSec} | ttft ${ttft} | in/out ${inOut} | inf ${Math.round(infMs)}ms | wall ${Math.round(wallMs)}ms`;
}

function buildRequestFingerprint(request: QuoteRequest): string {
  const options = request.requestedOptions
    ? Object.entries(request.requestedOptions)
        .filter(([, value]) => Boolean(value))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => `${key}:${value}`)
        .join("|")
    : "";

  return [
    request.productType,
    request.matchMode,
    request.productQuery ?? "",
    request.quantity ?? "",
    request.size ?? "",
    request.paperStock ?? "",
    request.colorSpec ?? "",
    request.finish ?? "",
    request.turnaround ?? "",
    request.postalCode ?? "",
    options
  ]
    .map((item) => String(item).trim().toLowerCase())
    .join("||");
}

function buildFailureFingerprint(report: { results: QuoteResult[] }): string {
  return report.results
    .map((result) => {
      const config = result.raw?.extractedFields?.selectedConfiguration;
      return [
        result.vendorId,
        result.status,
        (result.errorMessage ?? result.blockedReason ?? "").toLowerCase(),
        String(config ?? "").toLowerCase()
      ].join("::");
    })
    .join("||");
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Fatal error: ${message}\n`);
  process.exitCode = 1;
});
