import {
  QuoteRequest,
  QuoteResult,
  RetryPolicy,
  VendorId,
  VendorOptionDiscoveryRequest,
  VendorOptionDiscoveryResult
} from "../types.js";

export interface VendorAdapter {
  readonly vendorId: VendorId;
  runQuote(request: QuoteRequest, runDir: string, retryPolicy: RetryPolicy): Promise<QuoteResult>;
  discoverOptions(
    request: VendorOptionDiscoveryRequest,
    retryPolicy: RetryPolicy
  ): Promise<VendorOptionDiscoveryResult>;
}
