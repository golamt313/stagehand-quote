import path from "node:path";
import { config } from "./config.js";
import {
  ProductType,
  QuoteMatchMode,
  QuoteRequest,
  QuoteResult,
  RunReport,
  UnifiedOptionDiscovery,
  UnifiedOptionField,
  VendorId,
  VendorOptionControl,
  VendorOptionDiscoveryRequest,
  VendorOptionDiscoveryResult
} from "./types.js";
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

export async function discoverUnifiedOptions(input: {
  productType: ProductType;
  productQuery: string;
  productUrl?: string;
  matchMode: QuoteMatchMode;
  vendors: VendorId[];
  parallelizeVendors: boolean;
}): Promise<UnifiedOptionDiscovery> {
  const discoveryRequest: VendorOptionDiscoveryRequest = {
    productType: input.productType,
    productQuery: input.productQuery,
    productUrl: input.productUrl,
    matchMode: input.matchMode
  };

  const vendorTasks = input.vendors.map((vendorId) => async (): Promise<VendorOptionDiscoveryResult> => {
    const adapter = ADAPTERS[vendorId];
    return adapter.discoverOptions(discoveryRequest, config.retryPolicy);
  });

  const vendorDiscoveries = input.parallelizeVendors
    ? await Promise.all(vendorTasks.map((task) => task()))
    : await runSequential(vendorTasks);

  return {
    mode: "union",
    fields: buildUnionOptionFields(vendorDiscoveries),
    vendorDiscoveries
  };
}

function buildUnionOptionFields(discoveries: VendorOptionDiscoveryResult[]): UnifiedOptionField[] {
  const fieldMap = new Map<string, UnifiedOptionField>();

  for (const discovery of discoveries) {
    for (const option of discovery.options) {
      const canonicalKey = canonicalizeOptionKey(option.label, option.key, option.controlType);
      const existing = fieldMap.get(canonicalKey);

      if (!existing) {
        fieldMap.set(canonicalKey, {
          key: canonicalKey,
          label: prettifyLabel(option.label, canonicalKey),
          required: option.required,
          controlType: normalizeControlType(option.controlType),
          choices: dedupeChoiceLabels(option.choices.map((choice) => choice.label || choice.value)),
          vendorIds: [discovery.vendorId]
        });
        continue;
      }

      existing.required = existing.required || option.required;
      existing.vendorIds = dedupeVendorIds([...existing.vendorIds, discovery.vendorId]);
      existing.choices = dedupeChoiceLabels([
        ...existing.choices,
        ...option.choices.map((choice) => choice.label || choice.value)
      ]);
      if (existing.controlType === "unknown" && option.controlType !== "unknown") {
        existing.controlType = option.controlType;
      }
    }
  }

  return [...fieldMap.values()].sort((a, b) => optionSortRank(a.key) - optionSortRank(b.key) || a.label.localeCompare(b.label));
}

function canonicalizeOptionKey(label: string, fallbackKey: string, controlType: VendorOptionControl): string {
  const normalized = `${label} ${fallbackKey}`.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!normalized) {
    return "option";
  }

  if (controlType !== "checkbox" && /\bquantity|qty|copies|pieces\b/.test(normalized)) {
    return "quantity";
  }
  if (controlType !== "checkbox" && /\bsize|dimension|width|height\b/.test(normalized)) {
    return "size";
  }
  if (controlType !== "checkbox" && /\bpaper|stock|material|substrate|media\b/.test(normalized)) {
    return "paperStock";
  }
  if (controlType !== "checkbox" && /\bcolor|colour|side|sides|face\b/.test(normalized)) {
    return "colorSpec";
  }
  if (controlType !== "checkbox" && /\bfinish|coating|lamination|uv\b/.test(normalized)) {
    return "finish";
  }
  if (controlType !== "checkbox" && /\bturnaround|production|rush|service speed\b/.test(normalized)) {
    return "turnaround";
  }
  if (/\bzip|postal|postcode|shipping code\b/.test(normalized)) {
    return "postalCode";
  }

  const slug = normalized
    .split(" ")
    .filter(Boolean)
    .slice(0, 8)
    .join("_");
  return slug || fallbackKey || "option";
}

function prettifyLabel(label: string, fallbackKey: string): string {
  const normalized = label.replace(/\s+/g, " ").trim();
  if (normalized) {
    return normalized;
  }

  return fallbackKey
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function normalizeControlType(controlType: VendorOptionControl): VendorOptionControl {
  if (["select", "radio", "checkbox", "text", "number"].includes(controlType)) {
    return controlType;
  }
  return "unknown";
}

function dedupeChoiceLabels(values: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const label = value.replace(/\s+/g, " ").trim();
    if (!label) {
      continue;
    }
    const key = label.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(label);
  }
  return result;
}

function dedupeVendorIds(vendors: VendorId[]): VendorId[] {
  return [...new Set(vendors)];
}

function optionSortRank(key: string): number {
  switch (key) {
    case "quantity":
      return 1;
    case "size":
      return 2;
    case "paperStock":
      return 3;
    case "colorSpec":
      return 4;
    case "finish":
      return 5;
    case "turnaround":
      return 6;
    case "postalCode":
      return 7;
    default:
      return 100;
  }
}

async function runSequential<T>(tasks: Array<() => Promise<T>>): Promise<T[]> {
  const output: T[] = [];
  for (const task of tasks) {
    output.push(await task());
  }
  return output;
}
