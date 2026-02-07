import path from "node:path";
import { inferBlockedReason, isAntiBotText } from "../antiBot.js";
import { createStagehandSession } from "../stagehand/client.js";
import {
  QuoteRequest,
  QuoteResult,
  RetryPolicy,
  VendorQuoteRaw,
  VendorOptionDiscoveryRequest,
  VendorOptionDiscoveryResult
} from "../types.js";
import { asErrorMessage, clamp, ensureDir, sleep, withTimeout, writeJson } from "../utils.js";
import { VendorAdapter } from "./base.js";

interface ExtractedQuote {
  productName?: string;
  quantity?: string;
  priceText?: string;
  turnaround?: string;
  shipping?: string;
  pageSignals?: string;
}

export class SinaliteAdapter implements VendorAdapter {
  readonly vendorId = "sinalite" as const;

  async discoverOptions(
    request: VendorOptionDiscoveryRequest,
    _retryPolicy: RetryPolicy
  ): Promise<VendorOptionDiscoveryResult> {
    return {
      vendorId: this.vendorId,
      productName: request.productQuery,
      options: [],
      notes: ["Option discovery is not implemented for Sinalite yet."],
      errorMessage: "unsupported_discovery"
    };
  }

  async runQuote(request: QuoteRequest, runDir: string, retryPolicy: RetryPolicy): Promise<QuoteResult> {
    const startedAtIso = new Date().toISOString();
    const vendorRunDir = path.join(runDir, this.vendorId);
    await ensureDir(vendorRunDir);

    let lastError: string | undefined;
    let blockedReason: string | undefined;

    for (let attempt = 1; attempt <= retryPolicy.maxAttempts; attempt += 1) {
      let screenshotPath: string | undefined;
      try {
        const session = await createStagehandSession();

        try {
          await withTimeout(session.page.goto("https://sinalite.com/"), retryPolicy.stepTimeoutMs, "Initial navigation");
          await withTimeout(
            session.page.act("Navigate to the business cards online quote or pricing page."),
            retryPolicy.stepTimeoutMs,
            "Navigate to quote page"
          );
          await withTimeout(
            session.page.act(
            `Configure a quote with quantity ${request.quantity}, size ${request.size}, stock ${request.paperStock}, color ${request.colorSpec}${request.finish ? `, finish ${request.finish}` : ""}${request.turnaround ? `, turnaround ${request.turnaround}` : ""}.`
            ),
            retryPolicy.stepTimeoutMs,
            "Configure quote options"
          );

          if (request.postalCode) {
            await withTimeout(
              session.page.act(`If shipping postal code is requested, set it to ${request.postalCode}.`),
              retryPolicy.stepTimeoutMs,
              "Set shipping postal code"
            );
          }

          const extracted = await withTimeout(
            session.page.extract<ExtractedQuote>(
              "Extract current quote details as JSON with keys: productName, quantity, priceText, turnaround, shipping, pageSignals."
            ),
            retryPolicy.stepTimeoutMs,
            "Extract quote details"
          );
          const pageTitle = await session.page.title();
          const pageUrl = session.page.url();
          const pageHtml = await session.page.content();

          const antiBotText = `${pageTitle}\n${extracted.pageSignals ?? ""}\n${pageHtml.slice(0, 3000)}`;
          const inferred = inferBlockedReason(antiBotText);
          if (inferred) {
            blockedReason = inferred;
          }

          screenshotPath = path.join(vendorRunDir, `attempt-${attempt}.png`);
          await session.page.screenshot({ path: screenshotPath, fullPage: true });

          const raw: VendorQuoteRaw = {
            vendorId: this.vendorId,
            capturedAtIso: new Date().toISOString(),
            pageUrl,
            pageTitle,
            extractedFields: {
              productName: extracted.productName ?? null,
              quantity: extracted.quantity ?? null,
              priceText: extracted.priceText ?? null,
              turnaround: extracted.turnaround ?? null,
              shipping: extracted.shipping ?? null,
              pageSignals: extracted.pageSignals ?? null
            }
          };

          const rawPath = path.join(vendorRunDir, "raw.json");
          await writeJson(rawPath, raw);

          if (blockedReason) {
            const result = this.makeBlockedResult({
              attempt,
              startedAtIso,
              runDir,
              screenshotPath,
              raw,
              blockedReason
            });
            result.artifacts.rawPath = rawPath;
            return result;
          }

          const price = parsePrice(extracted.priceText);
          const confidence = clamp(price ? 0.9 : 0.45, 0, 1);
          const notes = [
            "AI-first Stagehand flow executed against Sinalite.",
            price ? "Price parsed successfully from extracted text." : "Price not confidently parsed from extracted text."
          ];

          const result: QuoteResult = {
            vendorId: this.vendorId,
            status: price ? "success" : "failed",
            price,
            currency: price ? "CAD" : undefined,
            turnaround: extracted.turnaround,
            shipping: extracted.shipping,
            confidence,
            notes,
            startedAtIso,
            finishedAtIso: new Date().toISOString(),
            attemptCount: attempt,
            errorMessage: price ? undefined : "Quote extracted but no parseable price was found.",
            raw,
            artifacts: {
              runDir,
              screenshotPath,
              rawPath
            }
          };

          const resultPath = path.join(vendorRunDir, "result.json");
          result.artifacts.resultPath = resultPath;
          await writeJson(resultPath, result);
          return result;
        } finally {
          await session.close();
        }
      } catch (error) {
        const message = asErrorMessage(error);
        lastError = message;

        if (isAntiBotText(message)) {
          blockedReason = "anti_bot_challenge";
          break;
        }

        if (attempt < retryPolicy.maxAttempts) {
          await sleep(retryPolicy.delayMs);
        }
      }
    }

    if (blockedReason) {
      const blocked = this.makeBlockedResult({
        attempt: retryPolicy.maxAttempts,
        startedAtIso,
        runDir,
        blockedReason,
        screenshotPath: undefined,
        raw: undefined
      });
      const resultPath = path.join(vendorRunDir, "result.json");
      blocked.artifacts.resultPath = resultPath;
      await writeJson(resultPath, blocked);
      return blocked;
    }

    const failed: QuoteResult = {
      vendorId: this.vendorId,
      status: "failed",
      confidence: 0,
      notes: ["Failed to retrieve quote after retries."],
      errorMessage: lastError,
      startedAtIso,
      finishedAtIso: new Date().toISOString(),
      attemptCount: retryPolicy.maxAttempts,
      artifacts: {
        runDir
      }
    };
    const resultPath = path.join(vendorRunDir, "result.json");
    failed.artifacts.resultPath = resultPath;
    await writeJson(resultPath, failed);
    return failed;
  }

  private makeBlockedResult(args: {
    attempt: number;
    startedAtIso: string;
    runDir: string;
    blockedReason: string;
    screenshotPath?: string;
    raw?: VendorQuoteRaw;
  }): QuoteResult {
    return {
      vendorId: this.vendorId,
      status: "blocked",
      confidence: 0.1,
      notes: ["Vendor skipped due to configured anti-bot policy."],
      blockedReason: args.blockedReason,
      startedAtIso: args.startedAtIso,
      finishedAtIso: new Date().toISOString(),
      attemptCount: args.attempt,
      raw: args.raw,
      artifacts: {
        runDir: args.runDir,
        screenshotPath: args.screenshotPath
      }
    };
  }
}

function parsePrice(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }

  const numeric = value.replace(/[^\d.,]/g, "").replace(/,(?=\d{3}(\D|$))/g, "");
  const parsed = Number.parseFloat(numeric.replace(/,/g, ""));

  if (Number.isNaN(parsed)) {
    return undefined;
  }

  return parsed;
}
