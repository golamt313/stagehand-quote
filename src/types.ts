export type ProductType =
  | "business-cards"
  | "postcards"
  | "brochures"
  | "flyers"
  | "door-hanger"
  | "calendar"
  | "custom";

export type QuoteMatchMode = "strict" | "permissive";

export interface QuoteRequest {
  runId: string;
  requestedAtIso: string;
  productType: ProductType;
  matchMode: QuoteMatchMode;
  productQuery?: string;
  productUrl?: string;
  quantity?: number;
  size?: string;
  paperStock?: string;
  colorSpec?: string;
  finish?: string;
  turnaround?: string;
  postalCode?: string;
  vendors: VendorId[];
  parallelizeVendors: boolean;
}

export type VendorId = "allprocolor" | "sinalite";

export type QuoteStatus = "success" | "failed" | "blocked";

export interface VendorQuoteRaw {
  vendorId: VendorId;
  capturedAtIso: string;
  pageUrl?: string;
  pageTitle?: string;
  extractedFields: Record<string, string | number | boolean | null>;
}

export interface QuoteResult {
  vendorId: VendorId;
  status: QuoteStatus;
  price?: number;
  priceText?: string;
  currency?: string;
  turnaround?: string;
  shipping?: string;
  confidence: number;
  notes: string[];
  blockedReason?: string;
  errorMessage?: string;
  startedAtIso: string;
  finishedAtIso: string;
  attemptCount: number;
  raw?: VendorQuoteRaw;
  artifacts: {
    runDir: string;
    screenshotPath?: string;
    rawPath?: string;
    resultPath?: string;
  };
}

export interface RunReport {
  runId: string;
  request: QuoteRequest;
  startedAtIso: string;
  finishedAtIso: string;
  results: QuoteResult[];
}

export interface RetryPolicy {
  maxAttempts: number;
  delayMs: number;
  stepTimeoutMs: number;
}

export interface AppConfig {
  artifactsRoot: string;
  retryPolicy: RetryPolicy;
  defaultVendors: VendorId[];
}
