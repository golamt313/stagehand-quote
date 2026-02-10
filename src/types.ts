export type ProductType =
  | "business-cards"
  | "postcards"
  | "brochures"
  | "flyers"
  | "door-hanger"
  | "calendar"
  | "custom";

export type QuoteMatchMode = "strict" | "permissive";

export type StagehandProvider =
  | "nano-gpt"
  | "synthetic.new"
  | "openrouter"
  | "openai"
  | "anthropic"
  | "google"
  | "xai"
  | "deepseek"
  | "groq"
  | "mistral"
  | "togetherai"
  | "perplexity"
  | "cerebras"
  | "azure"
  | "ollama";

export type VendorOptionControl = "select" | "radio" | "checkbox" | "text" | "number" | "unknown";

export interface VendorOptionChoice {
  value: string;
  label: string;
}

export interface VendorOptionDefinition {
  key: string;
  label: string;
  controlType: VendorOptionControl;
  required: boolean;
  choices: VendorOptionChoice[];
}

export interface VendorOptionDiscoveryRequest {
  productType: ProductType;
  productQuery: string;
  productUrl?: string;
  matchMode: QuoteMatchMode;
}

export interface VendorOptionDiscoveryResult {
  vendorId: VendorId;
  productName?: string;
  pageUrl?: string;
  options: VendorOptionDefinition[];
  notes: string[];
  errorMessage?: string;
}

export interface UnifiedOptionField {
  key: string;
  label: string;
  required: boolean;
  controlType: VendorOptionControl;
  choices: string[];
  vendorIds: VendorId[];
}

export interface UnifiedOptionDiscovery {
  mode: "union";
  fields: UnifiedOptionField[];
  vendorDiscoveries: VendorOptionDiscoveryResult[];
}

export interface QuoteRequest {
  runId: string;
  requestedAtIso: string;
  productType: ProductType;
  matchMode: QuoteMatchMode;
  stagehandProvider?: StagehandProvider;
  stagehandModel?: string;
  stagehandJsonFallbackModel?: string;
  productQuery?: string;
  productUrl?: string;
  vendorProductUrls?: Partial<Record<VendorId, string>>;
  quantity?: number;
  size?: string;
  paperStock?: string;
  colorSpec?: string;
  finish?: string;
  turnaround?: string;
  postalCode?: string;
  requestedOptions?: Record<string, string>;
  vendors: VendorId[];
  parallelizeVendors: boolean;
}

export type VendorId = "allprocolor" | "sinalite";

export type QuoteStatus = "success" | "failed" | "blocked";

export type LlmPerfSource = "stagehand" | "direct_api" | "mixed";

export interface LlmStepMetrics {
  step: string;
  source: LlmPerfSource;
  wallMs: number;
  inferenceMs: number;
  ttftMs?: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens: number;
  cachedInputTokens: number;
  tokPerSec?: number;
}

export interface LlmPerformanceSummary {
  source: LlmPerfSource;
  wallMs: number;
  inferenceMs: number;
  ttftAvgMs?: number;
  ttftSamples: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens: number;
  cachedInputTokens: number;
  tokPerSec?: number;
  stepCount: number;
  steps: LlmStepMetrics[];
}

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
  performance?: LlmPerformanceSummary;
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
