import { QuoteRequest, QuoteResult, RetryPolicy, VendorId } from "../types.js";

export interface VendorAdapter {
  readonly vendorId: VendorId;
  runQuote(request: QuoteRequest, runDir: string, retryPolicy: RetryPolicy): Promise<QuoteResult>;
}
