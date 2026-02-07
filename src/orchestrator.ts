import path from "node:path";
import { config } from "./config.js";
import { QuoteRequest, QuoteResult, RunReport, VendorId } from "./types.js";
import { ensureDir, writeJson } from "./utils.js";
import { AllProColorAdapter } from "./vendors/allprocolor.js";
import { VendorAdapter } from "./vendors/base.js";
import { SinaliteAdapter } from "./vendors/sinalite.js";

const ADAPTERS: Record<VendorId, VendorAdapter> = {
  allprocolor: new AllProColorAdapter(),
  sinalite: new SinaliteAdapter()
};

export async function runQuoteRequest(request: QuoteRequest): Promise<RunReport> {
  const startedAtIso = new Date().toISOString();
  const runDir = path.join(config.artifactsRoot, request.runId);
  await ensureDir(runDir);

  await writeJson(path.join(runDir, "request.json"), request);

  const vendorTasks = request.vendors.map((vendorId) => async (): Promise<QuoteResult> => {
    const adapter = ADAPTERS[vendorId];
    return adapter.runQuote(request, runDir, config.retryPolicy);
  });

  const results = request.parallelizeVendors
    ? await Promise.all(vendorTasks.map((task) => task()))
    : await runSequential(vendorTasks);

  const report: RunReport = {
    runId: request.runId,
    request,
    startedAtIso,
    finishedAtIso: new Date().toISOString(),
    results
  };

  await writeJson(path.join(runDir, "report.json"), report);
  return report;
}

async function runSequential<T>(tasks: Array<() => Promise<T>>): Promise<T[]> {
  const output: T[] = [];
  for (const task of tasks) {
    output.push(await task());
  }
  return output;
}
