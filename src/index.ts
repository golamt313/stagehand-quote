import "dotenv/config";
import path from "node:path";
import { config } from "./config.js";
import { collectQuoteRequest } from "./cli/prompts.js";
import { runQuoteRequest } from "./orchestrator.js";
import type { QuoteRequest } from "./types.js";
import { makeRunId } from "./utils.js";

async function main(): Promise<void> {
  const options = parseCliOptions(process.argv.slice(2));

  if (options.help) {
    printHelp();
    return;
  }

  if (options.model) {
    process.env.STAGEHAND_MODEL = options.model;
    process.env.STAGEHAND_JSON_FALLBACK_MODEL = options.model;
    process.stdout.write(`Using model override: ${options.model}\n`);
  }

  const request = options.defaultQuote ? buildDefaultQuoteRequest() : await collectQuoteRequest();
  const report = await runQuoteRequest(request);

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

    process.stdout.write(
      `${result.vendorId.padEnd(10)} | ${status.padEnd(7)} | price: ${truncateForTerminal(price, 20).padEnd(20)} | turnaround: ${truncateForTerminal(turn, 24).padEnd(24)} | confidence: ${conf}${reason ? ` | reason: ${reason}` : ""}\n`
    );
  }

  process.stdout.write("\n");
}

interface CliOptions {
  defaultQuote: boolean;
  model?: string;
  help: boolean;
}

function parseCliOptions(args: string[]): CliOptions {
  const options: CliOptions = {
    defaultQuote: false,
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

    if (arg === "--model" && args[idx + 1]) {
      options.model = args[idx + 1];
      idx += 1;
      continue;
    }

    if (arg.startsWith("--model=")) {
      options.model = arg.slice("--model=".length);
      continue;
    }
  }

  return options;
}

function buildDefaultQuoteRequest(): QuoteRequest {
  return {
    runId: makeRunId(),
    requestedAtIso: new Date().toISOString(),
    productType: "business-cards",
    quantity: 1000,
    size: "3.5 x 2",
    paperStock: "16pt C2S Cardstock",
    colorSpec: "4/4",
    vendors: ["allprocolor"],
    parallelizeVendors: false
  };
}

function printHelp(): void {
  process.stdout.write("stagehand-quote options:\n");
  process.stdout.write("  --default            Run default quote without prompts\n");
  process.stdout.write("  --model <model-id>   Override STAGEHAND_MODEL for this run\n");
  process.stdout.write("  --help, -h           Show this help\n\n");
  process.stdout.write("Example:\n");
  process.stdout.write("  npm start -- --default --model moonshotai/kimi-k2-instruct-0711\n");
}

function truncateForTerminal(value: string, max: number): string {
  if (value.length <= max) {
    return value;
  }
  return `${value.slice(0, max - 3)}...`;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Fatal error: ${message}\n`);
  process.exitCode = 1;
});
