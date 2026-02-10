import path from "node:path";
import { stdin as processInput, stdout as processOutput } from "node:process";
import { createInterface } from "node:readline/promises";
import { inferBlockedReason, isAntiBotText } from "../antiBot.js";
import {
  buildOpenAiCompatHeaders,
  isJsonSchemaUnsupportedError,
  normalizeModelForDirectApi,
  resolveConfiguredStagehandModel,
  resolveConfiguredStagehandProvider,
  resolveStagehandProviderConfig
} from "../llm/provider.js";
import { createStagehandSession } from "../stagehand/client.js";
import type { StagehandMetricsSnapshot, StagehandSession } from "../stagehand/client.js";
import {
  LlmPerformanceSummary,
  LlmStepMetrics,
  QuoteMatchMode,
  QuoteRequest,
  QuoteResult,
  RetryPolicy,
  VendorOptionDefinition,
  VendorOptionDiscoveryRequest,
  VendorOptionDiscoveryResult,
  VendorQuoteRaw
} from "../types.js";
import { asErrorMessage, clamp, ensureDir, sleep, withTimeout, writeJson } from "../utils.js";
import { VendorAdapter } from "./base.js";

interface ExtractedQuote {
  productName?: string | null;
  selectedConfiguration?: string | null;
  priceText?: string | null;
  shippingText?: string | null;
  turnaroundText?: string | null;
  additionalChargesText?: string | null;
  pageSignals?: string | null;
}

interface AllProLoginCredentials {
  email: string;
  password: string;
}

interface QuoteProgressState {
  onTargetProduct: boolean;
  detectedProduct: string;
  hasNumericPrice: boolean;
  priceText: string | null;
  shippingText: string | null;
  turnaroundText: string | null;
  selectedConfiguration: string | null;
  additionalChargesText: string | null;
  matchesRequestedConfig: boolean | null;
  configMatchReason: string | null;
  configNextAction: string | null;
  nextAction: string | null;
  reasoning: string;
}

interface RequestedConfigMatch {
  matchesRequestedConfig: boolean;
  reason: string;
  nextAction: string | null;
}

interface UnresolvedConfiguratorControl {
  key: string;
  label: string;
  selector: string;
  selectedText: string | null;
  options: string[];
  requiredLikely: boolean;
}

interface ConfiguratorValidationSnapshot {
  controls: UnresolvedConfiguratorControl[];
  errors: string[];
}

interface MidRunClarificationQuestion {
  key: string;
  controlKey?: string;
  prompt: string;
  reason: string;
  choices?: string[];
  suggestedAnswer?: string;
  required: boolean;
}

interface MidRunClarificationPlan {
  summary: string;
  questions: MidRunClarificationQuestion[];
}

interface MidRunClarificationAnswer {
  question: MidRunClarificationQuestion;
  value: string;
}

interface MidRunClarificationResult {
  updatedRequest: boolean;
  resolvedExtracted?: ExtractedQuote;
}

interface ProductIntent {
  productType: QuoteRequest["productType"];
  categoryName: string;
  productName: string;
  query: string;
}

interface ProductCandidate {
  label: string;
  url: string;
  source: "menu" | "search" | "category";
  pageKind: "configurator" | "category" | "listing" | "unknown";
}

interface AiRoutingChoice {
  index: number | null;
  confidence: number;
  reason: string;
}

interface AiRoutingVerification {
  matches: boolean;
  confidence: number;
  reason: string;
}

type ProgressContextMode = "compact" | "expanded";

interface ProgressReporter {
  loading(percent: number, message: string): void;
  pending(percent: number, message: string): void;
  heartbeat(percent: number, message: string): void;
  done(percent: number, message: string): void;
  warn(percent: number, message: string): void;
  fail(percent: number, message: string): void;
  clearTransientLine(): void;
}

interface ProgressLineOptions {
  transient?: boolean;
}

interface DirectApiUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens: number;
  cachedInputTokens: number;
}

interface DirectApiCallMetrics {
  label: string;
  wallMs: number;
  ttftMs?: number;
  usage: DirectApiUsage;
}

interface StagehandUsageDelta {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens: number;
  cachedInputTokens: number;
  inferenceMs: number;
}

interface StepCapture {
  startedAtMs: number;
  startedMetrics?: StagehandMetricsSnapshot;
}

const transientLineState = {
  active: false,
  length: 0
};

let activePerfCollector: VendorPerfCollector | undefined;

const MID_RUN_MAX_CLARIFICATION_QUESTIONS = 3;
const MID_RUN_MAX_CLARIFICATION_ROUNDS = 2;
let progressHeartbeatPauseDepth = 0;

class VendorPerfCollector {
  private readonly startedAtMs = Date.now();
  private readonly steps: LlmStepMetrics[] = [];

  startStep(metrics: StagehandMetricsSnapshot | undefined): StepCapture {
    return {
      startedAtMs: Date.now(),
      startedMetrics: metrics
    };
  }

  recordStagehandStep(label: string, capture: StepCapture, endedMetrics: StagehandMetricsSnapshot | undefined): void {
    const wallMs = Math.max(0, Date.now() - capture.startedAtMs);
    const delta = diffStagehandMetrics(capture.startedMetrics, endedMetrics);
    this.steps.push({
      step: label,
      source: "stagehand",
      wallMs,
      inferenceMs: delta.inferenceMs,
      promptTokens: delta.promptTokens,
      completionTokens: delta.completionTokens,
      totalTokens: delta.totalTokens,
      reasoningTokens: delta.reasoningTokens,
      cachedInputTokens: delta.cachedInputTokens,
      tokPerSec: computeTokPerSec(delta.completionTokens, delta.inferenceMs)
    });
  }

  recordDirectApiStep(args: DirectApiCallMetrics): void {
    this.steps.push({
      step: args.label,
      source: "direct_api",
      wallMs: args.wallMs,
      inferenceMs: args.wallMs,
      ttftMs: args.ttftMs,
      promptTokens: args.usage.promptTokens,
      completionTokens: args.usage.completionTokens,
      totalTokens: args.usage.totalTokens,
      reasoningTokens: args.usage.reasoningTokens,
      cachedInputTokens: args.usage.cachedInputTokens,
      tokPerSec: computeTokPerSec(args.usage.completionTokens, args.wallMs)
    });
  }

  formatLatestStepMetrics(): string {
    const latest = this.steps[this.steps.length - 1];
    if (!latest) {
      return "perf: tok/s n/a ttft n/a";
    }

    const tokPerSec = latest.tokPerSec !== undefined ? latest.tokPerSec.toFixed(1) : "n/a";
    const ttft = latest.ttftMs !== undefined ? `${Math.round(latest.ttftMs)}ms` : "n/a";
    return `perf: tok/s ${tokPerSec} ttft ${ttft}`;
  }

  buildSummary(): LlmPerformanceSummary {
    const totals = this.steps.reduce(
      (acc, step) => {
        acc.promptTokens += step.promptTokens;
        acc.completionTokens += step.completionTokens;
        acc.totalTokens += step.totalTokens;
        acc.reasoningTokens += step.reasoningTokens;
        acc.cachedInputTokens += step.cachedInputTokens;
        acc.inferenceMs += step.inferenceMs;
        if (step.ttftMs !== undefined) {
          acc.ttftSumMs += step.ttftMs;
          acc.ttftSamples += 1;
        }
        return acc;
      },
      {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        reasoningTokens: 0,
        cachedInputTokens: 0,
        inferenceMs: 0,
        ttftSumMs: 0,
        ttftSamples: 0
      }
    );

    const hasStagehand = this.steps.some((step) => step.source === "stagehand");
    const hasDirect = this.steps.some((step) => step.source === "direct_api");
    const source = hasStagehand && hasDirect ? "mixed" : hasDirect ? "direct_api" : "stagehand";

    return {
      source,
      wallMs: Math.max(0, Date.now() - this.startedAtMs),
      inferenceMs: totals.inferenceMs,
      ttftAvgMs: totals.ttftSamples > 0 ? totals.ttftSumMs / totals.ttftSamples : undefined,
      ttftSamples: totals.ttftSamples,
      promptTokens: totals.promptTokens,
      completionTokens: totals.completionTokens,
      totalTokens: totals.totalTokens,
      reasoningTokens: totals.reasoningTokens,
      cachedInputTokens: totals.cachedInputTokens,
      tokPerSec: computeTokPerSec(totals.completionTokens, totals.inferenceMs),
      stepCount: this.steps.length,
      steps: this.steps
    };
  }
}

export class AllProColorAdapter implements VendorAdapter {
  readonly vendorId = "allprocolor" as const;

  async discoverOptions(
    request: VendorOptionDiscoveryRequest,
    retryPolicy: RetryPolicy
  ): Promise<VendorOptionDiscoveryResult> {
    const notes: string[] = [];
    let session: StagehandSession | undefined;

    try {
      session = await createStagehandSession();
      await withTimeout(session.page.goto("https://allprocolor.com/"), retryPolicy.stepTimeoutMs, "Open homepage");
      await dismissLoginPromptIfPresent(session, retryPolicy.stepTimeoutMs, notes);

      const quoteRequest: QuoteRequest = {
        runId: "discovery",
        requestedAtIso: new Date().toISOString(),
        productType: request.productType,
        matchMode: request.matchMode,
        productQuery: request.productQuery,
        productUrl: request.productUrl,
        vendors: [this.vendorId],
        parallelizeVendors: false
      };

      const intent = getProductIntent(quoteRequest);
      await navigateToConfiguratorWithAiRouting(session, quoteRequest, intent, retryPolicy.stepTimeoutMs, notes);

      const options = await scrapeConfiguratorOptionDefinitions(session);
      return {
        vendorId: this.vendorId,
        productName: await session.page.title().catch(() => undefined),
        pageUrl: session.page.url(),
        options,
        notes
      };
    } catch (error) {
      return {
        vendorId: this.vendorId,
        productName: undefined,
        pageUrl: session?.page.url(),
        options: [],
        notes,
        errorMessage: asErrorMessage(error)
      };
    } finally {
      if (session) {
        await session.close().catch(() => undefined);
      }
    }
  }

  async runQuote(request: QuoteRequest, runDir: string, retryPolicy: RetryPolicy): Promise<QuoteResult> {
    const startedAtIso = new Date().toISOString();
    const vendorRunDir = path.join(runDir, this.vendorId);
    await ensureDir(vendorRunDir);
    const credentials = getAllProLoginCredentials();

    let lastError: string | undefined;
    let blockedReason: string | undefined;
    let attemptsMade = 0;
    let lastPerformance: LlmPerformanceSummary | undefined;

    for (let attempt = 1; attempt <= retryPolicy.maxAttempts; attempt += 1) {
      attemptsMade = attempt;
      let screenshotPath: string | undefined;
      let session: StagehandSession | undefined;
      let currentStep = "initialize_session";
      const progress = createProgressReporter(this.vendorId, attempt, retryPolicy.maxAttempts);
      const perfCollector = new VendorPerfCollector();
      activePerfCollector = perfCollector;
      progress.pending(0, `Starting attempt ${attempt}/${retryPolicy.maxAttempts}`);

      const runTrackedStagehandStep = async <T>(label: string, task: () => Promise<T>): Promise<T> => {
        const before = await readSessionMetrics(session);
        const capture = perfCollector.startStep(before);
        const result = await task();
        const after = await readSessionMetrics(session);
        perfCollector.recordStagehandStep(label, capture, after);
        return result;
      };

      const formatPerfSuffix = (): string => ` | ${perfCollector.formatLatestStepMetrics()}`;

      try {
        progress.loading(5, "Launching browser session");
        const launchCapture = perfCollector.startStep(undefined);
        session = await runWithRealtimeStatus({
          progress,
          percent: 5,
          label: "Launching browser session",
          heartbeatDetail: "waiting for local browser startup",
          task: () => createStagehandSession()
        });
        if (!session) {
          throw new Error("Failed to initialize browser session");
        }
        perfCollector.recordStagehandStep(
          "launch browser session",
          launchCapture,
          await readSessionMetrics(session)
        );
        const activeSession: StagehandSession = session;
        progress.done(10, `Browser session ready${formatPerfSuffix()}`);

        const productIntent = getProductIntent(request);
        const navigationNotes: string[] = [];

        currentStep = "open_homepage";
        progress.loading(15, "Opening allprocolor homepage");
        await runTrackedStagehandStep("open homepage", () =>
          runWithRealtimeStatus({
            progress,
            percent: 15,
            label: "Opening allprocolor homepage",
            heartbeatDetail: "waiting for page load",
            task: async () => {
              await withTimeout(activeSession.page.goto("https://allprocolor.com/"), retryPolicy.stepTimeoutMs, "Open homepage");
              await dismissLoginPromptIfPresent(activeSession, retryPolicy.stepTimeoutMs, navigationNotes);
            }
          })
        );
        progress.done(20, `Homepage loaded${formatPerfSuffix()}`);

        currentStep = "navigate_to_product_configurator";
        progress.loading(30, `Navigating to ${productIntent.productName} configurator`);
        await runTrackedStagehandStep(`navigate to ${productIntent.productName} configurator`, () =>
          runWithRealtimeStatus({
            progress,
            percent: 30,
            label: `Navigating to ${productIntent.productName} configurator`,
            heartbeatDetail: "awaiting AI route selection and browser navigation",
            task: () =>
              navigateToConfiguratorWithAiRouting(
                activeSession,
                request,
                productIntent,
                retryPolicy.stepTimeoutMs,
                navigationNotes
              )
          })
        );
        progress.done(45, `Reached target configurator surface${formatPerfSuffix()}`);

        currentStep = "configure_product_options";
        currentStep = "extract_quote_details";
        const extractionNotes: string[] = [];
        progress.loading(55, "Configuring options and waiting for pricing");
        const extracted = await runTrackedStagehandStep("configure product options", () =>
          runWithRealtimeStatus({
            progress,
            percent: 55,
            label: "Configuring options and waiting for pricing",
            heartbeatDetail: "awaiting AI option selection and price refresh",
            task: () =>
              configureAndExtractQuote(
                activeSession,
                productIntent,
                request,
                retryPolicy.stepTimeoutMs,
                extractionNotes,
                credentials,
                (step, total, message) => {
                  const base = 55;
                  const span = 30;
                  const percent = Math.min(85, base + Math.floor((step / total) * span));
                  progress.loading(percent, `${message} (${step}/${total})${formatPerfSuffix()}`);
                }
              )
          })
        );
        progress.done(86, `Quote extraction complete${formatPerfSuffix()}`);

        progress.loading(90, "Validating extracted quote");
        const pageTitle = await runTrackedStagehandStep("read page title", () =>
          runWithRealtimeStatus({
            progress,
            percent: 90,
            label: "Reading page title",
            heartbeatDetail: "waiting for browser response",
            task: () => activeSession.page.title()
          })
        );
        const pageUrl = activeSession.page.url();
        const pageHtml = await runTrackedStagehandStep("capture page content", () =>
          runWithRealtimeStatus({
            progress,
            percent: 90,
            label: "Capturing page content",
            heartbeatDetail: "waiting for DOM snapshot",
            task: () => activeSession.page.content()
          })
        );
        const heuristicProductMatch = await runTrackedStagehandStep("validate target product (heuristic)", () =>
          runWithRealtimeStatus({
            progress,
            percent: 92,
            label: "Validating target product",
            heartbeatDetail: "checking deterministic page signals",
            task: () => assessRequestedProductMatchHeuristic(activeSession, productIntent)
          })
        );

        let productMatch = heuristicProductMatch;
        if (!heuristicProductMatch.matches) {
          const aiMatch = await runTrackedStagehandStep("validate target product (AI)", () =>
            runWithRealtimeStatus({
              progress,
              percent: 93,
              label: "Validating target product with AI",
              heartbeatDetail: "awaiting AI validation",
              task: () => assessRequestedProductMatch(activeSession, productIntent)
            })
          ).catch((error) => {
            navigationNotes.push(`AI product validation failed: ${asErrorMessage(error)}`);
            return undefined;
          });

          if (aiMatch) {
            productMatch = aiMatch;
          }
        }

        const antiBotText = `${pageTitle}\n${stringOrEmpty(extracted.pageSignals)}\n${pageHtml.slice(0, 3000)}`;
        const inferred = inferBlockedReason(antiBotText);
        if (inferred) {
          blockedReason = inferred;
        }

        screenshotPath = path.join(vendorRunDir, `attempt-${attempt}.png`);
        await activeSession.page.screenshot({ path: screenshotPath, fullPage: true });

        const raw: VendorQuoteRaw = {
          vendorId: this.vendorId,
          capturedAtIso: new Date().toISOString(),
          pageUrl,
          pageTitle,
          extractedFields: {
            productName: nullishToNull(extracted.productName),
            selectedConfiguration: nullishToNull(extracted.selectedConfiguration),
            priceText: nullishToNull(extracted.priceText),
            shippingText: nullishToNull(extracted.shippingText),
            turnaroundText: nullishToNull(extracted.turnaroundText),
            additionalChargesText: nullishToNull(extracted.additionalChargesText),
            pageSignals: nullishToNull(extracted.pageSignals)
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
          result.performance = perfCollector.buildSummary();
          result.artifacts.rawPath = rawPath;
          return result;
        }

        const priceText = normalizeExtractedText(extracted.priceText);
        const shippingText = normalizeExtractedText(extracted.shippingText);
        const turnaroundText = normalizeExtractedText(extracted.turnaroundText);
        const parsedPrice = parsePrice(priceText);
        const hasNumericPricingSignal = parsedPrice !== undefined;
        const isTargetProduct = productMatch.matches;
        const matchMode = getQuoteMatchMode(request);
        const matchValidationNotes: string[] = [];

        let configMatch: RequestedConfigMatch | undefined;
        let matchesRequestedConfig = true;

        if (hasNumericPricingSignal && isTargetProduct) {
          configMatch = await assessRequestedConfigMatch(activeSession, request, extracted).catch((error) => {
            matchValidationNotes.push(`Configuration match validation failed: ${asErrorMessage(error)}`);
            return undefined;
          });

          if (configMatch) {
            matchesRequestedConfig = configMatch.matchesRequestedConfig;
          } else if (matchMode === "strict") {
            matchesRequestedConfig = false;
            matchValidationNotes.push("Strict mode: unable to verify whether selected options match requested options.");
          }
        }

        if (!matchesRequestedConfig && configMatch) {
          matchValidationNotes.push(`Configuration mismatch: ${configMatch.reason}`);
        }

        const canSucceed =
          hasNumericPricingSignal &&
          isTargetProduct &&
          (matchMode === "permissive" || matchesRequestedConfig);

        const confidence = clamp(
          canSucceed ? (matchMode === "permissive" && !matchesRequestedConfig ? 0.65 : 0.85) : 0.25,
          0,
          1
        );

        const notes = [
          "AI-routed Stagehand flow executed against AllProColor with AI-driven configurator selection.",
          `Match mode: ${matchMode}.`,
          ...navigationNotes,
          ...extractionNotes,
          ...matchValidationNotes,
          isTargetProduct ? "Confirmed target product context." : `Detected different product context: ${productMatch.detectedProduct}.`
        ];

        const result: QuoteResult = {
          vendorId: this.vendorId,
          status: canSucceed ? "success" : "failed",
          price: parsedPrice,
          priceText,
          currency: parsedPrice ? inferCurrency(`${priceText ?? ""} ${shippingText ?? ""}`) : undefined,
          turnaround: turnaroundText,
          shipping: shippingText,
          confidence,
          notes,
          performance: perfCollector.buildSummary(),
          startedAtIso,
          finishedAtIso: new Date().toISOString(),
          attemptCount: attempt,
          errorMessage:
            canSucceed
              ? undefined
              : !isTargetProduct
                ? `Extracted quote from non-target product context: ${productMatch.detectedProduct}`
                : matchMode === "strict" && !matchesRequestedConfig
                  ? `Strict mode requires exact requested configuration match.${configMatch?.reason ? ` ${configMatch.reason}` : ""}`
                : priceText
                  ? `Could not extract numeric pricing from current page (extracted: ${priceText}).`
                  : "Could not extract numeric pricing from current page.",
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
        progress.done(
          100,
          `${result.status === "success" ? "Quote succeeded" : "Quote failed"}${formatPerfSuffix()}`
        );
        return result;
      } catch (error) {
        const message = asErrorMessage(error);
        lastError = message;
        progress.fail(100, `Attempt failed at ${humanizeStep(currentStep)}: ${truncateForTerminal(message)}`);

        if (session) {
          try {
            const errorShotPath = path.join(vendorRunDir, `attempt-${attempt}-error.png`);
            await session.page.screenshot({ path: errorShotPath, fullPage: true });
            const debugPath = path.join(vendorRunDir, `attempt-${attempt}-error.json`);
            await writeJson(debugPath, {
              attempt,
              step: currentStep,
              errorMessage: message,
              pageUrl: session.page.url(),
              pageTitle: await session.page.title().catch(() => undefined),
              history: await session.history().catch(() => [])
            });
          } catch {
            // ignore debug capture failures
          }
        }

        if (isAntiBotText(message)) {
          blockedReason = "anti_bot_challenge";
          break;
        }

        if (attempt < retryPolicy.maxAttempts) {
          progress.pending(100, `Retrying in ${Math.round(retryPolicy.delayMs / 1000)}s`);
          await sleep(retryPolicy.delayMs);
        }
      } finally {
        lastPerformance = perfCollector.buildSummary();
        activePerfCollector = undefined;
        if (session) {
          await session.close().catch(() => undefined);
        }
      }
    }

    if (blockedReason) {
      emitProgressLine(this.vendorId, 100, "fail", `Blocked by anti-bot policy: ${blockedReason}`);
      const blocked = this.makeBlockedResult({
        attempt: attemptsMade || retryPolicy.maxAttempts,
        startedAtIso,
        runDir,
        blockedReason,
        screenshotPath: undefined,
        raw: undefined
      });
      const resultPath = path.join(vendorRunDir, "result.json");
      blocked.artifacts.resultPath = resultPath;
      blocked.performance = lastPerformance;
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
      attemptCount: attemptsMade || retryPolicy.maxAttempts,
      performance: lastPerformance,
      artifacts: {
        runDir
      }
    };

    const resultPath = path.join(vendorRunDir, "result.json");
    failed.artifacts.resultPath = resultPath;
    await writeJson(resultPath, failed);
    emitProgressLine(this.vendorId, 100, "fail", `Run failed: ${truncateForTerminal(lastError ?? "unknown error")}`);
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

async function runWithRealtimeStatus<T>(args: {
  progress: ProgressReporter;
  percent: number;
  label: string;
  heartbeatDetail: string;
  task: () => Promise<T>;
}): Promise<T> {
  const heartbeatMs = normalizeHeartbeatMs(process.env.QUOTE_PROGRESS_HEARTBEAT_MS);
  const startedAt = Date.now();

  const interval = setInterval(() => {
    if (progressHeartbeatPauseDepth > 0) {
      return;
    }
    const elapsedSec = Math.max(1, Math.floor((Date.now() - startedAt) / 1000));
    args.progress.heartbeat(
      args.percent,
      `${args.label} in progress (${elapsedSec}s) - ${args.heartbeatDetail}`
    );
  }, heartbeatMs);

  try {
    return await args.task();
  } finally {
    clearInterval(interval);
    args.progress.clearTransientLine();
  }
}

async function withPausedProgressHeartbeats<T>(task: () => Promise<T>): Promise<T> {
  progressHeartbeatPauseDepth += 1;
  clearTransientProgressLine();
  try {
    return await task();
  } finally {
    progressHeartbeatPauseDepth = Math.max(0, progressHeartbeatPauseDepth - 1);
    clearTransientProgressLine();
  }
}

async function readSessionMetrics(session: StagehandSession | undefined): Promise<StagehandMetricsSnapshot | undefined> {
  if (!session) {
    return undefined;
  }
  return session.metrics().catch(() => undefined);
}

function diffStagehandMetrics(
  before: StagehandMetricsSnapshot | undefined,
  after: StagehandMetricsSnapshot | undefined
): StagehandUsageDelta {
  if (!before || !after) {
    return {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      reasoningTokens: 0,
      cachedInputTokens: 0,
      inferenceMs: 0
    };
  }

  const promptTokens = clampDelta(after.totalPromptTokens - before.totalPromptTokens);
  const completionTokens = clampDelta(after.totalCompletionTokens - before.totalCompletionTokens);
  const reasoningTokens = clampDelta(after.totalReasoningTokens - before.totalReasoningTokens);
  const cachedInputTokens = clampDelta(after.totalCachedInputTokens - before.totalCachedInputTokens);
  const inferenceMs = clampDelta(after.totalInferenceTimeMs - before.totalInferenceTimeMs);

  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    reasoningTokens,
    cachedInputTokens,
    inferenceMs
  };
}

function computeTokPerSec(outputTokens: number, timeMs: number): number | undefined {
  if (outputTokens <= 0 || timeMs <= 0) {
    return undefined;
  }
  return outputTokens / (timeMs / 1000);
}

function clampDelta(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return value;
}

function normalizeHeartbeatMs(value: string | undefined): number {
  const parsed = Number.parseInt(value ?? "4000", 10);
  if (Number.isNaN(parsed) || parsed < 1000) {
    return 4000;
  }
  return parsed;
}

function createProgressReporter(vendorId: string, attempt: number, totalAttempts: number): ProgressReporter {
  const prefix = `${vendorId} attempt ${attempt}/${totalAttempts}`;
  return {
    loading: (percent: number, message: string) =>
      emitProgressLine(prefix, percent, "loading", message),
    pending: (percent: number, message: string) =>
      emitProgressLine(prefix, percent, "pending", message),
    heartbeat: (percent: number, message: string) =>
      emitProgressLine(prefix, percent, "pending", message, { transient: true }),
    done: (percent: number, message: string) =>
      emitProgressLine(prefix, percent, "done", message),
    warn: (percent: number, message: string) =>
      emitProgressLine(prefix, percent, "warn", message),
    fail: (percent: number, message: string) =>
      emitProgressLine(prefix, percent, "fail", message),
    clearTransientLine: () => clearTransientProgressLine()
  };
}

function emitProgressLine(
  prefix: string,
  percent: number,
  state: "pending" | "loading" | "done" | "warn" | "fail",
  message: string,
  options: ProgressLineOptions = {}
): void {
  const icon =
    state === "pending"
      ? "[ ]"
      : state === "loading"
        ? "[~]"
        : state === "done"
          ? "[x]"
          : state === "warn"
            ? "[!]"
            : "[x]";
  const safePercent = Math.max(0, Math.min(100, Math.round(percent)));
  const safeMessage = truncateForTerminal(message, 96);
  const line = fitToTerminalWidth(`${icon} ${String(safePercent).padStart(3)}% ${prefix} - ${safeMessage}`);

  if (options.transient && process.stdout.isTTY) {
    renderTransientProgressLine(line);
    return;
  }

  clearTransientProgressLine();
  process.stdout.write(`${line}\n`);
}

function renderTransientProgressLine(line: string): void {
  const trailingPadding = Math.max(0, transientLineState.length - line.length);
  const clearSuffix = trailingPadding ? " ".repeat(trailingPadding) : "";

  process.stdout.write(`\r${line}${clearSuffix}`);
  transientLineState.active = true;
  transientLineState.length = line.length;
}

function clearTransientProgressLine(): void {
  if (!transientLineState.active || !process.stdout.isTTY) {
    return;
  }

  const blankLine = transientLineState.length ? " ".repeat(transientLineState.length) : "";
  process.stdout.write(`\r${blankLine}\r`);
  transientLineState.active = false;
  transientLineState.length = 0;
}

function humanizeStep(step: string): string {
  return step.replace(/_/g, " ");
}

function truncateForTerminal(value: string, max = 180): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length <= max) {
    return clean;
  }
  return `${clean.slice(0, max - 3)}...`;
}

function fitToTerminalWidth(value: string): string {
  if (!process.stdout.isTTY) {
    return value;
  }

  const columns = process.stdout.columns ?? 0;
  if (columns <= 4) {
    return value;
  }

  const max = Math.max(4, columns - 1);
  if (value.length <= max) {
    return value;
  }

  return `${value.slice(0, max - 3)}...`;
}

async function scrapeConfiguratorOptionDefinitions(session: StagehandSession): Promise<VendorOptionDefinition[]> {
  const discovered = await session.page.evaluate(() => {
    const normalizeText = (value: string | null | undefined): string =>
      (value ?? "").replace(/\s+/g, " ").trim();

    const inferLabel = (element: Element, fallback: string): string => {
      const id = (element as HTMLElement).id;
      if (id) {
        const forLabel = document.querySelector(`label[for='${id}']`);
        const fromFor = normalizeText(forLabel?.textContent);
        if (fromFor) {
          return fromFor;
        }
      }

      const directLabel = element.closest("label");
      const fromDirect = normalizeText(directLabel?.textContent);
      if (fromDirect) {
        return fromDirect;
      }

      const row = element.closest("tr, .form-group, .option-row, .product-option");
      if (row) {
        const rowLabel = row.querySelector("th, td:first-child, .label, .option-title, .name");
        const fromRow = normalizeText(rowLabel?.textContent);
        if (fromRow) {
          return fromRow;
        }
      }

      return fallback;
    };

    const isVisible = (element: Element): boolean => {
      const html = element as HTMLElement;
      const style = window.getComputedStyle(html);
      return style.display !== "none" && style.visibility !== "hidden";
    };

    const shouldIgnoreControl = (key: string, label: string): boolean => {
      const combined = `${key} ${label}`.toLowerCase();
      return /\b(global[_\s-]?keyword\d*|search[a-z0-9_]*|coupon|promo|login|password|email|cart|checkout|sort|filter|newsletter)\b/.test(
        combined
      );
    };

    const options: Array<{
      key: string;
      label: string;
      controlType: "select" | "radio" | "checkbox" | "text" | "number" | "unknown";
      required: boolean;
      choices: Array<{ value: string; label: string }>;
    }> = [];

    const selects = Array.from(document.querySelectorAll("select"));
    selects.forEach((selectElement, index) => {
      if (!(selectElement instanceof HTMLSelectElement) || !isVisible(selectElement)) {
        return;
      }

      const key = selectElement.id || selectElement.name || `select_${index + 1}`;
      const label = inferLabel(selectElement, key);
      if (shouldIgnoreControl(key, label)) {
        return;
      }
      const choices = Array.from(selectElement.options)
        .map((option) => {
          const text = normalizeText(option.textContent) || normalizeText(option.value);
          return {
            value: normalizeText(option.value) || text,
            label: text
          };
        })
        .filter((choice) => choice.value.length > 0 && choice.label.length > 0)
        .filter((choice) => !/^--\s*select/i.test(choice.label));

      options.push({
        key,
        label,
        controlType: "select",
        required:
          selectElement.required ||
          selectElement.getAttribute("aria-required") === "true" ||
          selectElement.className.toLowerCase().includes("required"),
        choices
      });
    });

    const radioMap = new Map<string, HTMLInputElement[]>();
    const radios = Array.from(document.querySelectorAll("input[type='radio']"));
    radios.forEach((radio) => {
      if (!(radio instanceof HTMLInputElement) || !isVisible(radio)) {
        return;
      }
      const key = radio.name || radio.id;
      if (!key) {
        return;
      }
      const current = radioMap.get(key) ?? [];
      current.push(radio);
      radioMap.set(key, current);
    });

    for (const [key, group] of radioMap.entries()) {
      const label = inferLabel(group[0], key);
      if (shouldIgnoreControl(key, label)) {
        continue;
      }
      const choices = group
        .map((radio) => {
          const forLabel = radio.id ? document.querySelector(`label[for='${radio.id}']`) : null;
          const text = normalizeText(forLabel?.textContent) || normalizeText(radio.value);
          return {
            value: normalizeText(radio.value) || text,
            label: text
          };
        })
        .filter((choice) => choice.value.length > 0 && choice.label.length > 0);

      options.push({
        key,
        label,
        controlType: "radio",
        required: group.some((radio) => radio.required || radio.getAttribute("aria-required") === "true"),
        choices
      });
    }

    const checkboxes = Array.from(document.querySelectorAll("input[type='checkbox']"));
    checkboxes.forEach((checkbox, index) => {
      if (!(checkbox instanceof HTMLInputElement) || !isVisible(checkbox)) {
        return;
      }
      const key = checkbox.id || checkbox.name || `checkbox_${index + 1}`;
      const label = inferLabel(checkbox, key);
      if (shouldIgnoreControl(key, label)) {
        return;
      }
      options.push({
        key,
        label,
        controlType: "checkbox",
        required: checkbox.required || checkbox.getAttribute("aria-required") === "true",
        choices: [
          { value: "yes", label: "Yes" },
          { value: "no", label: "No" }
        ]
      });
    });

    const textLikeInputs = Array.from(
      document.querySelectorAll("input[type='text'], input[type='number'], textarea")
    );
    textLikeInputs.forEach((element, index) => {
      if (!(element instanceof HTMLElement) || !isVisible(element)) {
        return;
      }

      const input = element as HTMLInputElement | HTMLTextAreaElement;
      const type = input instanceof HTMLInputElement ? (input.type === "number" ? "number" : "text") : "text";
      const key =
        (input as HTMLInputElement).id ||
        (input as HTMLInputElement).name ||
        `${type}_${index + 1}`;
      const label = inferLabel(input, key);
      if (shouldIgnoreControl(key, label)) {
        return;
      }

      options.push({
        key,
        label,
        controlType: type,
        required: (input as HTMLInputElement).required || input.getAttribute("aria-required") === "true",
        choices: []
      });
    });

    const dedupe = new Map<string, typeof options[number]>();
    for (const option of options) {
      const dedupeKey = `${option.controlType}:${option.key}`.toLowerCase();
      const existing = dedupe.get(dedupeKey);
      if (!existing) {
        dedupe.set(dedupeKey, option);
        continue;
      }

      const mergedChoices = [...existing.choices, ...option.choices];
      const seen = new Set<string>();
      existing.choices = mergedChoices.filter((choice) => {
        const key = `${choice.value}|${choice.label}`.toLowerCase();
        if (seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      });
      existing.required = existing.required || option.required;
      if (existing.label.length < option.label.length) {
        existing.label = option.label;
      }
    }

    return [...dedupe.values()];
  });

  return discovered.map((option) => ({
    key: option.key,
    label: option.label,
    controlType: option.controlType,
    required: option.required,
    choices: option.choices
  }));
}

function getProductIntent(request: QuoteRequest): ProductIntent {
  const rawQuery = normalizeUserProductQuery(request.productQuery);
  const query = extractProductSearchPhrase(rawQuery);
  switch (request.productType) {
    case "business-cards":
      return {
        productType: request.productType,
        categoryName: "Business Cards Category",
        productName: "Business Card",
        query: query || "business cards"
      };
    case "postcards":
      return {
        productType: request.productType,
        categoryName: "POSTCARD Category",
        productName: "Postcard",
        query: query || "postcards"
      };
    case "brochures":
      return {
        productType: request.productType,
        categoryName: "Brochure Category",
        productName: "Brochures",
        query: query || "brochures"
      };
    case "flyers":
      return {
        productType: request.productType,
        categoryName: "Flyer Category",
        productName: "Club Flyers",
        query: query || "flyers"
      };
    case "door-hanger":
      return {
        productType: request.productType,
        categoryName: "Door Hanger Category",
        productName: "Door Hanger",
        query: query || "door hanger"
      };
    case "calendar":
      return {
        productType: request.productType,
        categoryName: "Calendars",
        productName: "Calendars",
        query: query || "calendar"
      };
    default:
      return {
        productType: request.productType,
        categoryName: "Buy Printing",
        productName: query || rawQuery || "custom product",
        query: query || rawQuery || "custom product"
      };
  }
}

function normalizeUserProductQuery(query: string | undefined): string {
  return (query ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractProductSearchPhrase(rawQuery: string): string {
  if (!rawQuery) {
    return "";
  }

  const cleaned = rawQuery
    .replace(/\b[0-9]+(?:,[0-9]{3})*\b/g, " ")
    .replace(/\b[0-9]+(?:\.[0-9]+)?\s*[xX]\s*[0-9]+(?:\.[0-9]+)?\b/g, " ")
    .replace(/\b[0-9]+(?:\.[0-9]+)?\s*(?:oz|pt|lb|gsm|mil)\b/g, " ")
    .replace(/\b[0-9]+\s*\/\s*[0-9]+\b/g, " ")
    .replace(
      /\b(qty|quantity|pcs|pieces|pt|lb|gsm|oz|gloss|matte|cardstock|stock|material|color|sides|side|single|double|sided|one|two|finish|turnaround|postal|shipping|economy|fast|faster|crazy|front|back|x)\b/g,
      " "
    )
    .replace(/\s+/g, " ")
    .trim();

  return cleaned || rawQuery;
}

async function navigateToConfiguratorWithAiRouting(
  session: StagehandSession,
  request: QuoteRequest,
  intent: ProductIntent,
  stepTimeoutMs: number,
  notes: string[]
): Promise<void> {
  const targetCandidate = await resolveProductUrlWithAiStrict(session, request, intent, stepTimeoutMs, notes);

  await withTimeout(session.page.goto(targetCandidate.url), stepTimeoutMs, "Open AI-routed product URL");
  await waitForNavigationSettled(session, Math.min(stepTimeoutMs, 3000));
  await maybeResolveCategoryIntoChildProductWithAiStrict(session, intent, stepTimeoutMs, notes);

  const dismissed = await dismissKnownAllProOverlays(session).catch(() => []);
  if (dismissed.length > 0) {
    notes.push(`AI-routed page overlay dismiss applied: ${dismissed.join(", ")}.`);
  }

  const profile = await detectConfiguratorProfile(session).catch(() => "unknown");
  if (profile === "unknown") {
    throw new Error(`AI-routed URL did not expose a known configurator profile: ${session.page.url()}`);
  }

  notes.push(`AI routing opened target configurator URL: ${session.page.url()} (${profile})`);
}

async function resolveProductUrlWithAiStrict(
  session: StagehandSession,
  request: QuoteRequest,
  intent: ProductIntent,
  stepTimeoutMs: number,
  notes: string[]
): Promise<ProductCandidate> {
  const vendorResolvedUrl = request.vendorProductUrls?.allprocolor;
  if (vendorResolvedUrl && /^https?:\/\//i.test(vendorResolvedUrl)) {
    notes.push(`Using vendor-specific product URL provided in request: ${vendorResolvedUrl}`);
    return {
      label: "Vendor-specific Request URL",
      url: vendorResolvedUrl,
      source: "search",
      pageKind: "configurator"
    };
  }

  if (request.productUrl && /^https?:\/\//i.test(request.productUrl)) {
    notes.push(`Using explicit product URL provided in request: ${request.productUrl}`);
    return {
      label: "Explicit Request URL",
      url: request.productUrl,
      source: "search",
      pageKind: "configurator"
    };
  }

  const candidates = await collectAiRoutingCandidates(session, intent, stepTimeoutMs, notes);
  if (candidates.length === 0) {
    throw new Error(`AI router found no candidates for query "${intent.query}".`);
  }

  const rejectedUrls = new Set<string>();
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const selected = await chooseBestProductCandidateWithAi(candidates, intent, rejectedUrls);
    if (!selected) {
      break;
    }

    const verification = await verifyRoutedProductCandidateWithAi(intent, selected.candidate);
    if (verification.matches && verification.confidence >= 0.6) {
      notes.push(
        `AI routing accepted ${selected.candidate.label} -> ${selected.candidate.url} (confidence ${verification.confidence.toFixed(2)}).`
      );
      return selected.candidate;
    }

    rejectedUrls.add(selected.candidate.url);
    notes.push(
      `AI routing rejected candidate ${selected.candidate.label} -> ${selected.candidate.url} (attempt ${attempt}/2): ${verification.reason}`
    );
  }

  throw new Error(`AI router could not confidently resolve a product URL for "${intent.query}".`);
}

async function collectAiRoutingCandidates(
  session: StagehandSession,
  intent: ProductIntent,
  stepTimeoutMs: number,
  notes: string[]
): Promise<ProductCandidate[]> {
  const candidates: ProductCandidate[] = [];

  const menuCandidates = await collectMenuProductCandidates(session).catch(() => []);
  candidates.push(...menuCandidates);

  const searchQueries = buildRoutingSearchQueries(intent);
  for (const searchQuery of searchQueries) {
    const searchUrl = `https://allprocolor.com/search?s=${encodeURIComponent(searchQuery)}`;
    await withTimeout(session.page.goto(searchUrl), stepTimeoutMs, `Search product URL (${searchQuery})`).catch(
      () => undefined
    );
    await waitForNavigationSettled(session, Math.min(stepTimeoutMs, 2200));
    const searchCandidates = await collectSearchProductCandidates(session).catch(() => []);
    candidates.push(...searchCandidates);
  }

  const deduped = dedupeProductCandidates(candidates);
  notes.push(`AI routing gathered ${deduped.length} candidate URLs.`);
  return deduped;
}

function buildRoutingSearchQueries(intent: ProductIntent): string[] {
  const values = [intent.query, intent.productName, extractProductSearchPhrase(intent.query), intent.productType]
    .map((value) => value.trim())
    .filter((value) => value.length > 0);

  const normalized = new Set<string>();
  for (const value of values) {
    const compact = value.replace(/\s+/g, " ").trim().toLowerCase();
    if (compact.length < 3) {
      continue;
    }
    normalized.add(compact);
    if (compact.endsWith("s") && compact.length > 4) {
      normalized.add(compact.slice(0, -1));
    }
  }

  return [...normalized].slice(0, 6);
}

async function chooseBestProductCandidateWithAi(
  candidates: ProductCandidate[],
  intent: ProductIntent,
  rejectedUrls: Set<string>
): Promise<{ candidate: ProductCandidate; reason: string; confidence: number } | undefined> {
  const available = candidates.filter((candidate) => !rejectedUrls.has(candidate.url));
  if (available.length === 0) {
    return undefined;
  }

  const decision = await callLlmJsonSchema<AiRoutingChoice>({
    metricLabel: "routing.choose_best_candidate",
    prompt: [
      "You are the product router for a print-quote automation system.",
      `Requested product type: ${intent.productType}`,
      `Requested product name: ${intent.productName}`,
      `User product query: ${intent.query}`,
      "Select the single best URL from candidates.",
      "Always prioritize exact product-family match over adjacent products.",
      "For postcards: if the user did NOT explicitly mention EDDM, Every Door Direct Mail, direct mail, or mailing service, avoid EDDM/direct-mail postcard products.",
      "Prefer direct configurator product pages over category/listing pages when both are available.",
      "Candidates:",
      ...available.map(
        (candidate, index) =>
          `${index}: label=${candidate.label} | url=${candidate.url} | source=${candidate.source} | kind=${candidate.pageKind}`
      )
    ].join("\n"),
    schema: {
      type: "object",
      properties: {
        index: { type: ["number", "null"] },
        confidence: { type: "number" },
        reason: { type: "string" }
      },
      required: ["index", "confidence", "reason"],
      additionalProperties: false
    }
  });

  if (!Number.isInteger(decision.index)) {
    return undefined;
  }

  const index = decision.index as number;
  if (index < 0 || index >= available.length) {
    return undefined;
  }

  return {
    candidate: available[index],
    reason: decision.reason,
    confidence: clamp(decision.confidence ?? 0, 0, 1)
  };
}

async function verifyRoutedProductCandidateWithAi(
  intent: ProductIntent,
  candidate: ProductCandidate
): Promise<AiRoutingVerification> {
  return callLlmJsonSchema<AiRoutingVerification>({
    metricLabel: "routing.verify_candidate",
    prompt: [
      "Validate whether this selected product URL matches the requested user intent.",
      `Requested product type: ${intent.productType}`,
      `Requested product name: ${intent.productName}`,
      `User product query: ${intent.query}`,
      `Selected candidate label: ${candidate.label}`,
      `Selected candidate url: ${candidate.url}`,
      "Return matches=true only when this candidate is clearly the same product family requested by the user.",
      "For postcards: if query does not explicitly mention EDDM/direct-mail, reject EDDM/direct-mail routes.",
      "Reject unrelated products (example: photo products for postcard requests)."
    ].join("\n"),
    schema: {
      type: "object",
      properties: {
        matches: { type: "boolean" },
        confidence: { type: "number" },
        reason: { type: "string" }
      },
      required: ["matches", "confidence", "reason"],
      additionalProperties: false
    }
  });
}

async function collectMenuProductCandidates(session: StagehandSession): Promise<ProductCandidate[]> {
  const links = await session.page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll(".getli a, #nav-accordion .getli a"));
    return anchors
      .map((anchor) => {
        if (!(anchor instanceof HTMLAnchorElement)) {
          return null;
        }
        const url = anchor.href?.trim();
        if (!url || !url.startsWith("http")) {
          return null;
        }
        const label = (anchor.textContent || "").replace(/\s+/g, " ").trim();
        if (!label) {
          return null;
        }
        return { label, url };
      })
      .filter((item): item is { label: string; url: string } => Boolean(item));
  });

  return dedupeProductCandidates(
    links.map((item) => ({
      ...item,
      source: "menu" as const,
      pageKind: inferPageKind(item.label, item.url)
    }))
  );
}

async function collectSearchProductCandidates(session: StagehandSession): Promise<ProductCandidate[]> {
  const links = await session.page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll(".allProductBlock ul.productSection li h3 a"));
    return anchors
      .map((anchor) => {
        if (!(anchor instanceof HTMLAnchorElement)) {
          return null;
        }
        const url = anchor.href?.trim();
        if (!url || !url.startsWith("http")) {
          return null;
        }
        const label = (anchor.textContent || "").replace(/\s+/g, " ").trim();
        if (!label) {
          return null;
        }
        return { label, url };
      })
      .filter((item): item is { label: string; url: string } => Boolean(item));
  });

  return dedupeProductCandidates(
    links.map((item) => ({
      ...item,
      source: "search" as const,
      pageKind: inferPageKind(item.label, item.url)
    }))
  );
}

function dedupeProductCandidates(candidates: ProductCandidate[]): ProductCandidate[] {
  const map = new Map<string, ProductCandidate>();
  for (const candidate of candidates) {
    if (!candidate.url.startsWith("https://allprocolor.com")) {
      continue;
    }
    if (/\/(Login|Register|ShoppingCart|MyHome|Profile|faq)/i.test(candidate.url)) {
      continue;
    }
    if (!map.has(candidate.url)) {
      map.set(candidate.url, candidate);
    }
  }
  return [...map.values()];
}

function inferPageKind(label: string, url: string): ProductCandidate["pageKind"] {
  const lowerLabel = label.toLowerCase();
  const lowerUrl = url.toLowerCase();
  if (lowerLabel.includes("category") || lowerUrl.includes("factorycategories?")) {
    return "category";
  }
  if (lowerUrl.includes("signslist?categoryid=") && !lowerUrl.includes("subcate=")) {
    return "listing";
  }
  return "configurator";
}

async function maybeResolveCategoryIntoChildProductWithAiStrict(
  session: StagehandSession,
  intent: ProductIntent,
  stepTimeoutMs: number,
  notes: string[]
): Promise<void> {
  const state = await session.page.evaluate(() => {
    const hasStandardControls = Boolean(document.querySelector("#Quantity, #ProductSizeId, #PaperStockId"));
    const hasBannerControls = Boolean(document.querySelector("#subCate, #productID, input[name='sizeType']"));
    const categoryLinks = Array.from(document.querySelectorAll(".allProductBlock ul.productSection li h3 a"))
      .map((anchor) => {
        if (!(anchor instanceof HTMLAnchorElement)) {
          return null;
        }
        const url = anchor.href?.trim();
        const label = (anchor.textContent || "").replace(/\s+/g, " ").trim();
        if (!url || !label) {
          return null;
        }
        return { url, label };
      })
      .filter((item): item is { url: string; label: string } => Boolean(item));

    return {
      hasStandardControls,
      hasBannerControls,
      categoryLinks
    };
  });

  if (state.hasStandardControls || state.hasBannerControls || state.categoryLinks.length === 0) {
    return;
  }

  const candidates: ProductCandidate[] = state.categoryLinks.map((link) => ({
    ...link,
    source: "category",
    pageKind: inferPageKind(link.label, link.url)
  }));

  const rejectedUrls = new Set<string>();
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const selected = await chooseBestProductCandidateWithAi(candidates, intent, rejectedUrls);
    if (!selected) {
      break;
    }

    const verification = await verifyRoutedProductCandidateWithAi(intent, selected.candidate);
    if (verification.matches && verification.confidence >= 0.6) {
      await withTimeout(session.page.goto(selected.candidate.url), stepTimeoutMs, "Open AI-routed child product URL");
      await waitForNavigationSettled(session, Math.min(stepTimeoutMs, 2800));
      notes.push(
        `AI routing resolved category page to child product: ${selected.candidate.label} -> ${selected.candidate.url}`
      );
      return;
    }

    rejectedUrls.add(selected.candidate.url);
    notes.push(
      `AI routing rejected category child candidate ${selected.candidate.label} -> ${selected.candidate.url} (attempt ${attempt}/2): ${verification.reason}`
    );
  }

  throw new Error(`AI router could not confidently resolve a child product from category page: ${session.page.url()}`);
}

async function detectConfiguratorProfile(session: StagehandSession): Promise<"standard" | "banner" | "unknown"> {
  return session.page.evaluate(() => {
    const hasStandard = Boolean(document.querySelector("#Quantity, #ProductSizeId, #PaperStockId"));
    const hasBanner = Boolean(
      document.querySelector("#subCate") &&
        (document.querySelector("#productID") || document.querySelector("input[name='sizeType']"))
    );

    if (hasBanner) {
      return "banner" as const;
    }
    if (hasStandard || document.querySelector("input.com_radio[name='turnaround']")) {
      return "standard" as const;
    }
    return "unknown" as const;
  });
}

async function configureAndExtractQuoteDeterministically(
  session: StagehandSession,
  request: QuoteRequest,
  stepTimeoutMs: number,
  notes: string[],
  onProgress?: (step: number, total: number, message: string) => void
): Promise<ExtractedQuote | undefined> {
  const profile = await detectConfiguratorProfile(session).catch(() => "unknown");
  if (profile === "banner") {
    return configureBannerQuoteDeterministically(session, request, stepTimeoutMs, notes, onProgress);
  }

  if (profile === "unknown") {
    notes.push("Deterministic option fallback skipped: unsupported configurator profile.");
    return undefined;
  }

  const totalSteps = 6;
  onProgress?.(1, totalSteps, "Applying deterministic quantity");
  if (typeof request.quantity === "number" && request.quantity > 0) {
    await selectConfiguratorOptionByPatterns(
      session,
      "#Quantity",
      buildQuantityPatterns(request.quantity),
      "quantity",
      notes
    );
  } else {
    notes.push("Deterministic quantity: no requested quantity provided; leaving default.");
  }
  await sleep(900);

  onProgress?.(2, totalSteps, "Applying deterministic size");
  if (request.size) {
    await selectConfiguratorOptionByPatterns(
      session,
      "#ProductSizeId",
      buildSizePatterns(request.size),
      "size",
      notes
    );
  } else {
    notes.push("Deterministic size: no requested size provided; leaving default.");
  }
  await sleep(900);

  onProgress?.(3, totalSteps, "Applying deterministic paper stock");
  if (request.paperStock) {
    await selectConfiguratorOptionByPatterns(
      session,
      "#PaperStockId",
      buildStockPatterns(request.paperStock),
      "stock",
      notes
    );
  } else {
    notes.push("Deterministic stock: no requested stock provided; leaving default.");
  }
  await sleep(1000);

  onProgress?.(4, totalSteps, "Applying deterministic coating and sides");
  await selectConfiguratorOptionByPatterns(
    session,
    "#CoatingId",
    buildCoatingPatterns(request),
    "coating",
    notes
  );

  if (request.colorSpec) {
    await selectAnyConfiguratorOptionByPatterns(
      session,
      [
        "#SidesId",
        "#Sides",
        "#ColorSpec",
        "#Color",
        "select[name='Color']",
        "select[name*='Color']",
        "select[id*='Color']",
        "select[name*='Side']",
        "select[id*='Side']"
      ],
      buildColorPatterns(request.colorSpec),
      "color",
      notes
    );
  } else {
    notes.push("Deterministic color: no requested color/sides provided; leaving default.");
  }
  await sleep(1100);

  onProgress?.(5, totalSteps, "Selecting deterministic turnaround");
  await waitForTurnaroundOptions(session, Math.min(stepTimeoutMs, 20000));
  await selectTurnaroundOption(session, request.turnaround, notes);
  await sleep(1100);

  onProgress?.(6, totalSteps, "Extracting deterministic quote summary");
  const extracted = await waitForDeterministicQuoteSummary(
    session,
    Math.min(stepTimeoutMs, 15000),
    notes
  );
  if (extracted && hasNumericPriceText(extracted.priceText)) {
    notes.push("Deterministic configurator extraction produced a numeric price.");
  }

  return extracted;
}

async function configureBannerQuoteDeterministically(
  session: StagehandSession,
  request: QuoteRequest,
  stepTimeoutMs: number,
  notes: string[],
  onProgress?: (step: number, total: number, message: string) => void
): Promise<ExtractedQuote | undefined> {
  const totalSteps = 6;

  onProgress?.(1, totalSteps, "Applying deterministic banner quantity");
  if (typeof request.quantity === "number" && request.quantity > 0) {
    const setQty = await session.page
      .evaluate((quantity) => {
        const quantityInputs = Array.from(
          document.querySelectorAll("input[name='image_quantity[]'], input#quantity, input[id^='image_quantity']")
        );
        if (quantityInputs.length === 0) {
          return false;
        }
        for (const element of quantityInputs) {
          if (!(element instanceof HTMLInputElement)) {
            continue;
          }
          element.focus();
          element.value = String(quantity);
          element.dispatchEvent(new Event("input", { bubbles: true }));
          element.dispatchEvent(new Event("change", { bubbles: true }));
        }
        return true;
      }, request.quantity)
      .catch(() => false);

    notes.push(
      setQty
        ? `Deterministic banner quantity: set to ${request.quantity}.`
        : "Deterministic banner quantity: control not found."
    );
  } else {
    notes.push("Deterministic banner quantity: no requested quantity provided; leaving default.");
  }
  await sleep(800);

  onProgress?.(2, totalSteps, "Applying deterministic banner size");
  if (request.size) {
    const selectedStandardSize = await selectConfiguratorOptionByPatterns(
      session,
      "#productID",
      buildSizePatterns(request.size),
      "banner size",
      notes
    );

    if (!selectedStandardSize) {
      const dims = parseSizeToDimensions(request.size);
      if (dims) {
        const appliedCustom = await session.page
          .evaluate(({ width, height }) => {
            const sizeTypeCustom = document.querySelector("#exampleRadios2") as HTMLInputElement | null;
            if (sizeTypeCustom) {
              sizeTypeCustom.click();
              sizeTypeCustom.dispatchEvent(new Event("change", { bubbles: true }));
            }

            const widthFeet = Math.floor(width);
            const widthInches = Math.round((width - widthFeet) * 12);
            const heightFeet = Math.floor(height);
            const heightInches = Math.round((height - heightFeet) * 12);

            const assign = (selector: string, value: number): boolean => {
              const input = document.querySelector(selector);
              if (!(input instanceof HTMLInputElement)) {
                return false;
              }
              input.value = String(value);
              input.dispatchEvent(new Event("input", { bubbles: true }));
              input.dispatchEvent(new Event("change", { bubbles: true }));
              return true;
            };

            return (
              assign("#customWidthFeet", widthFeet) &&
              assign("#customWidthInch", widthInches) &&
              assign("#customHeightFeet", heightFeet) &&
              assign("#customHeightInch", heightInches)
            );
          }, dims)
          .catch(() => false);

        notes.push(
          appliedCustom
            ? `Deterministic banner size: applied custom dimensions ${request.size}.`
            : "Deterministic banner size: could not apply custom dimensions."
        );
      }
    }
  } else {
    notes.push("Deterministic banner size: no requested size provided; leaving default.");
  }
  await sleep(900);

  onProgress?.(3, totalSteps, "Applying deterministic banner material");
  if (request.paperStock) {
    await selectConfiguratorOptionByPatterns(
      session,
      "#subCate",
      buildStockPatterns(request.paperStock),
      "banner material",
      notes
    );
  } else {
    notes.push("Deterministic banner material: no requested stock/material provided; leaving default.");
  }
  await sleep(900);

  onProgress?.(4, totalSteps, "Applying deterministic banner sides/finish");
  if (request.colorSpec) {
    await selectConfiguratorOptionByPatterns(
      session,
      "#sides",
      buildColorPatterns(request.colorSpec),
      "banner sides",
      notes
    );
  }
  if (request.finish) {
    await selectAnyConfiguratorOptionByPatterns(
      session,
      ["#welding", "#grommets", "#pole_pocket"],
      [request.finish],
      "banner finishing",
      notes
    );
  }
  await sleep(900);

  onProgress?.(5, totalSteps, "Selecting deterministic banner turnaround");
  await waitForAnyTurnaroundOptions(session, Math.min(stepTimeoutMs, 18000));
  await selectTurnaroundOptionByNames(session, ["turnaround", "custom_turnaround"], request.turnaround, notes);
  await sleep(1000);

  onProgress?.(6, totalSteps, "Extracting deterministic banner quote summary");
  const extracted = await waitForDeterministicQuoteSummary(
    session,
    Math.min(stepTimeoutMs, 15000),
    notes
  );
  if (extracted && hasNumericPriceText(extracted.priceText)) {
    notes.push("Deterministic banner extraction produced a numeric price.");
  }

  return extracted;
}

function parseSizeToDimensions(size: string): { width: number; height: number } | undefined {
  const match = size.match(/([0-9]+(?:\.[0-9]+)?)\s*[xX]\s*([0-9]+(?:\.[0-9]+)?)/);
  if (!match) {
    return undefined;
  }

  const width = Number.parseFloat(match[1]);
  const height = Number.parseFloat(match[2]);
  if (Number.isNaN(width) || Number.isNaN(height)) {
    return undefined;
  }
  return { width, height };
}

function buildQuantityPatterns(quantity: number): string[] {
  const base = String(quantity);
  const withComma = quantity.toLocaleString("en-US");
  return [base, withComma, withComma.replace(/,/g, " ")];
}

function buildSizePatterns(size: string): string[] {
  const compact = size.replace(/\s+/g, "");
  return [size, compact, compact.replace("x", " x "), compact.replace("x", "X")];
}

function buildStockPatterns(stock: string): string[] {
  const patterns = [stock];
  const normalized = stock.toLowerCase();
  if (normalized.includes("14pt") && normalized.includes("gloss")) {
    patterns.push("16pt c2s", "16pt c2s cardstock", "16 pt c2s");
  }
  return patterns;
}

function buildCoatingPatterns(request: QuoteRequest): string[] {
  const patterns: string[] = [];
  if (request.finish) {
    patterns.push(request.finish);
  }

  const stock = (request.paperStock ?? "").toLowerCase();
  if (stock.includes("gloss")) {
    patterns.push("gloss", "uv", "high gloss");
  }

  return patterns;
}

function buildColorPatterns(colorSpec: QuoteRequest["colorSpec"]): string[] {
  const normalized = (colorSpec ?? "").toLowerCase();
  if (normalized.includes("4/0") || normalized.includes("single") || normalized.includes("one side")) {
    return ["4/0", "one side", "single side", "single sided", "front only"];
  }
  if (normalized.includes("4/4") || normalized.includes("double") || normalized.includes("both")) {
    return ["4/4", "two side", "double side", "double sided", "both side", "full color both"];
  }
  return ["4/4", "two side", "double side", "double sided", "both side", "full color both"];
}

async function selectConfiguratorOptionByPatterns(
  session: StagehandSession,
  selector: string,
  patterns: string[],
  label: string,
  notes: string[]
): Promise<boolean> {
  if (patterns.length === 0) {
    return false;
  }

  const result = await session.page.evaluate(
    ({ selector: query, patterns: preferredPatterns }) => {
      const normalize = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      const targetPatterns = preferredPatterns.map((item) => normalize(item)).filter(Boolean);
      const select = document.querySelector(query);

      if (!(select instanceof HTMLSelectElement)) {
        return { applied: false, reason: "missing_control", selectedText: null };
      }

      const options = Array.from(select.options)
        .map((option) => ({
          value: option.value,
          text: (option.textContent || "").trim(),
          normalized: normalize(option.textContent || "")
        }))
        .filter((option) => option.value && option.normalized.length > 0);

      const chooseByExactPhrase = options.find((option) =>
        targetPatterns.some(
          (pattern) => option.normalized === pattern || option.normalized.includes(pattern)
        )
      );
      const chooseByAllTokens = options.find((option) =>
        targetPatterns.some((pattern) => {
          const tokens = pattern.split(" ").filter(Boolean);
          return tokens.length > 0 && tokens.every((token) => option.normalized.includes(token));
        })
      );
      const chooseByAnyToken = options.find((option) =>
        targetPatterns.some((pattern) => {
          const tokens = pattern.split(" ").filter(Boolean);
          return tokens.length > 0 && tokens.some((token) => option.normalized.includes(token));
        })
      );

      const selected = chooseByExactPhrase ?? chooseByAllTokens ?? chooseByAnyToken;
      if (!selected) {
        return {
          applied: false,
          reason: "no_match",
          selectedText: select.options[select.selectedIndex]?.textContent?.trim() ?? null
        };
      }

      select.value = selected.value;
      select.dispatchEvent(new Event("input", { bubbles: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));

      return {
        applied: true,
        selectedText: selected.text
      };
    },
    { selector, patterns }
  );

  if (result.applied) {
    notes.push(`Deterministic ${label}: selected ${result.selectedText ?? "(unknown)"}.`);
    return true;
  }

  notes.push(`Deterministic ${label}: ${result.reason}.`);
  return false;
}

async function selectAnyConfiguratorOptionByPatterns(
  session: StagehandSession,
  selectors: string[],
  patterns: string[],
  label: string,
  notes: string[]
): Promise<boolean> {
  for (const selector of selectors) {
    const selected = await selectConfiguratorOptionByPatterns(session, selector, patterns, label, notes).catch(
      () => false
    );
    if (selected) {
      return true;
    }
  }

  notes.push(`Deterministic ${label}: no compatible control found.`);
  return false;
}

async function waitForTurnaroundOptions(session: StagehandSession, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const count = await session.page.evaluate(
      () => document.querySelectorAll("input.com_radio[name='turnaround']").length
    );
    if (count > 0) {
      return;
    }
    await sleep(600);
  }
}

async function waitForAnyTurnaroundOptions(session: StagehandSession, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const count = await session.page.evaluate(
      () =>
        document.querySelectorAll("input.com_radio[name='turnaround'], input.com_radio[name='custom_turnaround']").length
    );
    if (count > 0) {
      return;
    }
    await sleep(600);
  }
}

async function selectTurnaroundOption(
  session: StagehandSession,
  requestedTurnaround: string | undefined,
  notes: string[]
): Promise<boolean> {
  return selectTurnaroundOptionByNames(session, ["turnaround"], requestedTurnaround, notes);
}

async function selectTurnaroundOptionByNames(
  session: StagehandSession,
  names: string[],
  requestedTurnaround: string | undefined,
  notes: string[]
): Promise<boolean> {
  const result = await session.page.evaluate(({ requested, turnaroundNames }) => {
    const normalize = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const selector = turnaroundNames.map((name) => `input.com_radio[name='${name}']`).join(",");
    const radios = Array.from(document.querySelectorAll(selector));
    if (radios.length === 0) {
      return { applied: false, reason: "missing_turnaround" as const, selectedText: null as string | null };
    }

    const rows = radios.map((radio, index) => {
      const row = radio.closest("tr");
      const text = (row?.textContent || (radio.parentElement?.textContent ?? "")).replace(/\s+/g, " ").trim();
      return {
        index,
        checked: (radio as HTMLInputElement).checked,
        text,
        normalized: normalize(text)
      };
    });

    const requestedTokens = normalize(requested ?? "")
      .split(" ")
      .filter(Boolean);

    const eligibleRows = rows.filter((row) => !row.normalized.includes("please call"));
    const byAllTokens = eligibleRows.find(
      (row) => requestedTokens.length > 0 && requestedTokens.every((token) => row.normalized.includes(token))
    );
    const byAnyTokens = eligibleRows.find(
      (row) => requestedTokens.length > 0 && requestedTokens.some((token) => row.normalized.includes(token))
    );
    const checkedEligible = eligibleRows.find((row) => row.checked);
    const firstEligible = eligibleRows[0];
    const alreadyChecked = rows.find((row) => row.checked);
    const target = byAllTokens ?? byAnyTokens ?? checkedEligible ?? firstEligible ?? alreadyChecked ?? rows[0];

    if (!target || target.normalized.includes("please call")) {
      return { applied: false, reason: "only_please_call_options" as const, selectedText: target?.text ?? null };
    }

    const radio = radios[target.index] as HTMLInputElement;
    radio.click();
    radio.dispatchEvent(new Event("input", { bubbles: true }));
    radio.dispatchEvent(new Event("change", { bubbles: true }));
    return { applied: true, reason: "ok" as const, selectedText: target.text || null };
  }, { requested: requestedTurnaround ?? "", turnaroundNames: names });

  if (!result.applied) {
    notes.push(`Deterministic turnaround: ${result.reason}.`);
    return false;
  }

  notes.push(`Deterministic turnaround: selected ${result.selectedText ?? "default option"}.`);
  return true;
}

async function waitForDeterministicQuoteSummary(
  session: StagehandSession,
  stepTimeoutMs: number,
  notes: string[]
): Promise<ExtractedQuote | undefined> {
  const startedAt = Date.now();
  let last: ExtractedQuote | undefined;

  while (Date.now() - startedAt < stepTimeoutMs) {
    const extracted = await extractQuoteFromDom(session).catch(() => undefined);
    if (extracted) {
      last = extracted;
      if (hasNumericPriceText(extracted.priceText)) {
        return extracted;
      }
    }
    await sleep(700);
  }

  if (!last) {
    notes.push("Deterministic quote summary extractor returned no data.");
    return undefined;
  }

  notes.push("Deterministic quote summary extractor did not detect numeric pricing before timeout.");
  return last;
}

async function maybeRunMidRunClarification(args: {
  session: StagehandSession;
  request: QuoteRequest;
  extracted: ExtractedQuote | undefined;
  notes: string[];
  stepTimeoutMs: number;
  onProgress?: (step: number, total: number, message: string) => void;
  round: number;
}): Promise<MidRunClarificationResult> {
  if (args.round >= MID_RUN_MAX_CLARIFICATION_ROUNDS) {
    args.notes.push("Mid-run clarification limit reached for this run.");
    return { updatedRequest: false };
  }

  if (!processInput.isTTY || !processOutput.isTTY) {
    args.notes.push("Mid-run clarification skipped: non-interactive terminal.");
    return { updatedRequest: false };
  }

  const snapshot = await collectConfiguratorValidationSnapshot(args.session).catch(() => ({
    controls: [],
    errors: []
  }));

  if (snapshot.controls.length === 0 && snapshot.errors.length === 0) {
    return { updatedRequest: false };
  }

  const aiPlan = await buildAiMidRunClarificationPlan(args.request, snapshot, args.extracted).catch(() => undefined);
  const plan =
    aiPlan && aiPlan.questions.length > 0
      ? aiPlan
      : buildFallbackMidRunClarificationPlan(args.request, snapshot, args.extracted);

  if (plan.questions.length === 0) {
    return { updatedRequest: false };
  }

  args.onProgress?.(1, 1, "Waiting for clarification on required configurator options");
  const answers = await withPausedProgressHeartbeats(async () => {
    processOutput.write("\nConfigurator requires additional required option details.\n");
    processOutput.write(`${plan.summary}\n`);

    const rl = createInterface({ input: processInput, output: processOutput });
    const collected: MidRunClarificationAnswer[] = [];
    try {
      for (let idx = 0; idx < plan.questions.length; idx += 1) {
        const question = plan.questions[idx];
        const answer = await askMidRunClarificationQuestion(rl, question, idx + 1, plan.questions.length);
        if (answer) {
          collected.push({ question, value: answer });
        }
      }
    } finally {
      rl.close();
    }

    return collected;
  });

  if (answers.length === 0) {
    args.notes.push("Mid-run clarification skipped: no answers provided.");
    return { updatedRequest: false };
  }

  const updated = await applyMidRunClarificationAnswers({
    session: args.session,
    request: args.request,
    snapshot,
    answers,
    notes: args.notes,
    stepTimeoutMs: args.stepTimeoutMs
  });

  if (!updated) {
    args.notes.push("Mid-run clarification produced no effective request or control updates.");
    return { updatedRequest: false };
  }

  const extractedAfter = await waitForDeterministicQuoteSummary(
    args.session,
    Math.min(args.stepTimeoutMs, 15000),
    args.notes
  ).catch(() => undefined);

  if (!extractedAfter) {
    return { updatedRequest: true };
  }

  if (hasPricingSignal(extractedAfter)) {
    const strictMode = getQuoteMatchMode(args.request) === "strict";
    if (!strictMode) {
      args.notes.push("Mid-run clarification produced a numeric price in permissive mode.");
      return { updatedRequest: true, resolvedExtracted: extractedAfter };
    }

    const match = await assessRequestedConfigMatch(args.session, args.request, extractedAfter).catch(() => undefined);
    if (match?.matchesRequestedConfig) {
      args.notes.push("Mid-run clarification resolved required options and matched requested configuration.");
      return { updatedRequest: true, resolvedExtracted: extractedAfter };
    }

    args.notes.push(`Mid-run clarification still mismatched: ${match?.reason ?? "unknown mismatch"}.`);
  }

  return { updatedRequest: true };
}

async function collectConfiguratorValidationSnapshot(
  session: StagehandSession
): Promise<ConfiguratorValidationSnapshot> {
  return session.page.evaluate(() => {
    const normalize = (value: string): string => value.replace(/\s+/g, " ").trim();
    const slug = (value: string): string =>
      value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "") || "option";

    const isVisible = (element: Element): boolean => {
      if (!(element instanceof HTMLElement)) {
        return false;
      }
      const style = window.getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden") {
        return false;
      }
      return element.offsetParent !== null || style.position === "fixed";
    };

    const selectControls = Array.from(document.querySelectorAll("select"))
      .map((select) => {
        if (!(select instanceof HTMLSelectElement) || select.disabled || !isVisible(select)) {
          return null;
        }

        const id = select.id?.trim();
        const name = (select.getAttribute("name") ?? "").trim();
        const selector = id
          ? `#${id}`
          : name
            ? `select[name='${name.replace(/'/g, "\\'")}']`
            : null;
        if (!selector) {
          return null;
        }

        const linkedLabel = id ? document.querySelector(`label[for='${id}']`) : null;
        const rowHeader = select.closest("tr")?.querySelector("th, td");
        const precedingLabel = select.closest("div")?.querySelector("label");
        const fallbackLabel = select.getAttribute("aria-label") || name || id || "option";
        const label = normalize(
          (linkedLabel?.textContent ?? rowHeader?.textContent ?? precedingLabel?.textContent ?? fallbackLabel) ||
            fallbackLabel
        );

        const options = Array.from(select.options)
          .map((option) => normalize(option.textContent ?? ""))
          .filter((value) => value.length > 0)
          .slice(0, 24);
        const selected = select.options[select.selectedIndex];
        const selectedText = normalize(selected?.textContent ?? "") || null;
        const selectedValue = normalize(selected?.value ?? "");

        const placeholder =
          !selectedValue ||
          /select one|choose|please select|--select/i.test(selectedText ?? "") ||
          /select one|choose|please select|--select/i.test(selectedValue);
        const requiredBySemantics = /quantity|qty|size|stock|paper|material|color|colour|side|coating|finish|turnaround|shipping|zip|postal/.test(
          `${id ?? ""} ${name} ${label}`.toLowerCase()
        );
        const requiredLikely =
          select.required ||
          select.getAttribute("aria-required") === "true" ||
          /\*/.test(label) ||
          /required/i.test(label) ||
          requiredBySemantics;

        if (!placeholder || !requiredLikely) {
          return null;
        }

        return {
          key: slug(`${id || name || label}`),
          label,
          selector,
          selectedText,
          options,
          requiredLikely: Boolean(requiredLikely)
        };
      })
      .filter((item) => item !== null)
      .slice(0, 12);

    const errorSelectors = [
      "#showError",
      ".error",
      ".text-danger",
      ".validation-error",
      ".field-validation-error",
      ".validation-summary-errors li"
    ];

    const errors = Array.from(
      new Set(
        errorSelectors.flatMap((selector) =>
          Array.from(document.querySelectorAll(selector))
            .filter((element) => isVisible(element))
            .map((element) => normalize(element.textContent ?? ""))
            .filter((text) => text.length > 0)
        )
      )
    ).slice(0, 10);

    return {
      controls: selectControls,
      errors
    };
  });
}

async function buildAiMidRunClarificationPlan(
  request: QuoteRequest,
  snapshot: ConfiguratorValidationSnapshot,
  extracted: ExtractedQuote | undefined
): Promise<MidRunClarificationPlan | undefined> {
  const controlKeys = new Set(snapshot.controls.map((control) => control.key));
  if (controlKeys.size === 0) {
    return undefined;
  }

  const aiResponse = await callLlmJsonSchema<{
    summary: string;
    questions: Array<{
      key: string;
      controlKey: string | null;
      prompt: string;
      reason: string;
      choices: string[] | null;
      suggestedAnswer: string | null;
      required: boolean;
    }>;
  }>({
    metricLabel: "clarify.mid_run_required_options",
    prompt: [
      "You are helping complete a print configurator in strict mode.",
      "Identify unresolved required options and ask at most 3 clarification questions.",
      "Use controlKey from provided unresolvedControls whenever possible.",
      "Questions must be specific and actionable for option selection, not generic confirmations.",
      "If page errors mention invalid coating/turnaround or Please Call pricing, ask clarifications to resolve required selections.",
      "Return only JSON matching schema.",
      `Request: ${formatRequestedOptionSummary(request)}`,
      `Extracted summary: ${JSON.stringify(extracted ?? {})}`,
      `Page validation errors: ${JSON.stringify(snapshot.errors)}`,
      `Unresolved controls: ${JSON.stringify(snapshot.controls)}`
    ].join("\n"),
    schema: {
      type: "object",
      properties: {
        summary: { type: "string" },
        questions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              key: { type: "string" },
              controlKey: { type: ["string", "null"] },
              prompt: { type: "string" },
              reason: { type: "string" },
              choices: {
                type: ["array", "null"],
                items: { type: "string" }
              },
              suggestedAnswer: { type: ["string", "null"] },
              required: { type: "boolean" }
            },
            required: ["key", "controlKey", "prompt", "reason", "choices", "suggestedAnswer", "required"],
            additionalProperties: false
          }
        }
      },
      required: ["summary", "questions"],
      additionalProperties: false
    }
  });

  return sanitizeMidRunClarificationPlan(aiResponse, controlKeys);
}

function sanitizeMidRunClarificationPlan(
  value: {
    summary: string;
    questions: Array<{
      key: string;
      controlKey: string | null;
      prompt: string;
      reason: string;
      choices: string[] | null;
      suggestedAnswer: string | null;
      required: boolean;
    }>;
  },
  controlKeys: Set<string>
): MidRunClarificationPlan | undefined {
  const summary = value.summary?.trim() || "Required configurator options are still unresolved.";
  const outputQuestions: MidRunClarificationQuestion[] = [];
  const seen = new Set<string>();

  for (const question of value.questions ?? []) {
    const sanitized = sanitizeMidRunClarificationQuestion(question, controlKeys);
    if (!sanitized) {
      continue;
    }
    const dedupe = `${sanitized.key}|${sanitized.controlKey ?? ""}|${sanitized.prompt.toLowerCase()}`;
    if (seen.has(dedupe)) {
      continue;
    }
    seen.add(dedupe);
    outputQuestions.push(sanitized);
    if (outputQuestions.length >= MID_RUN_MAX_CLARIFICATION_QUESTIONS) {
      break;
    }
  }

  if (outputQuestions.length === 0) {
    return undefined;
  }

  return {
    summary,
    questions: outputQuestions
  };
}

function sanitizeMidRunClarificationQuestion(
  question: {
    key: string;
    controlKey: string | null;
    prompt: string;
    reason: string;
    choices: string[] | null;
    suggestedAnswer: string | null;
    required: boolean;
  },
  controlKeys: Set<string>
): MidRunClarificationQuestion | undefined {
  const prompt = question.prompt?.trim();
  const reason = question.reason?.trim();
  if (!prompt || !reason) {
    return undefined;
  }

  const normalizedChoices = dedupeChoiceStrings(question.choices ?? []).slice(0, 6);
  const controlKey = question.controlKey && controlKeys.has(question.controlKey) ? question.controlKey : undefined;

  return {
    key: question.key?.trim() || "option",
    controlKey,
    prompt,
    reason,
    choices: normalizedChoices.length > 0 ? normalizedChoices : undefined,
    suggestedAnswer: question.suggestedAnswer?.trim() || undefined,
    required: question.required === true
  };
}

function buildFallbackMidRunClarificationPlan(
  request: QuoteRequest,
  snapshot: ConfiguratorValidationSnapshot,
  extracted: ExtractedQuote | undefined
): MidRunClarificationPlan {
  const questions: MidRunClarificationQuestion[] = [];

  for (const control of snapshot.controls) {
    const key = inferClarificationKeyFromControlLabel(control.label, control.key);
    const choices = dedupeChoiceStrings(control.options)
      .filter((choice) => !isPlaceholderChoice(choice))
      .slice(0, 6);

    questions.push({
      key,
      controlKey: control.key,
      prompt: `Required option \"${control.label}\" is not set. Which value should I choose?`,
      reason:
        snapshot.errors[0] ||
        "The configurator still has unresolved required selections and cannot produce a valid strict quote.",
      choices: choices.length > 0 ? choices : undefined,
      suggestedAnswer: suggestedAnswerForClarificationKey(key, request),
      required: true
    });

    if (questions.length >= MID_RUN_MAX_CLARIFICATION_QUESTIONS) {
      break;
    }
  }

  if (questions.length === 0 && extracted?.priceText && /please call/i.test(extracted.priceText)) {
    questions.push({
      key: "finish",
      prompt: "The quote shows 'Please Call'. Which coating/finish should be selected?",
      reason: "A required option appears unresolved and blocks instant numeric pricing.",
      choices: ["No UV", "High Gloss UV", "High Gloss UV on ONE SIDE"],
      suggestedAnswer: request.finish,
      required: true
    });
  }

  return {
    summary:
      "The configurator has unresolved required options. I need a few concrete choices to continue this run and get numeric pricing.",
    questions
  };
}

async function askMidRunClarificationQuestion(
  rl: ReturnType<typeof createInterface>,
  question: MidRunClarificationQuestion,
  index: number,
  total: number
): Promise<string | undefined> {
  processOutput.write(`\nClarification ${index}/${total}\n`);
  processOutput.write(`Why this matters: ${question.reason}\n`);

  if (question.choices && question.choices.length > 0) {
    processOutput.write(`${question.prompt}\n`);
    question.choices.forEach((choice, choiceIdx) => {
      const suggested =
        question.suggestedAnswer && choice.toLowerCase() === question.suggestedAnswer.toLowerCase();
      processOutput.write(`  ${choiceIdx + 1}) ${choice}${suggested ? " (recommended)" : ""}\n`);
    });

    while (true) {
      const answer = await rl.question("Choose option number, type custom text, or press Enter to skip: ");
      const trimmed = answer.trim();
      if (!trimmed) {
        return undefined;
      }

      if (isAffirmativeAnswer(trimmed) && question.suggestedAnswer) {
        return question.suggestedAnswer;
      }
      if (isNegativeAnswer(trimmed)) {
        return undefined;
      }

      const indexValue = Number.parseInt(trimmed, 10) - 1;
      if (!Number.isNaN(indexValue) && question.choices[indexValue]) {
        return question.choices[indexValue];
      }

      return trimmed;
    }
  }

  const suggested = question.suggestedAnswer ? ` [suggested: ${question.suggestedAnswer}]` : "";
  const answer = await rl.question(`${question.prompt}${suggested} (press Enter to skip): `);
  const trimmed = answer.trim();
  if (!trimmed) {
    return undefined;
  }
  if (isAffirmativeAnswer(trimmed) && question.suggestedAnswer) {
    return question.suggestedAnswer;
  }
  if (isNegativeAnswer(trimmed)) {
    return undefined;
  }
  return trimmed;
}

async function applyMidRunClarificationAnswers(args: {
  session: StagehandSession;
  request: QuoteRequest;
  snapshot: ConfiguratorValidationSnapshot;
  answers: MidRunClarificationAnswer[];
  notes: string[];
  stepTimeoutMs: number;
}): Promise<boolean> {
  const controlMap = new Map(args.snapshot.controls.map((control) => [control.key, control]));
  let updated = false;

  for (const answer of args.answers) {
    const value = answer.value.trim();
    if (!value) {
      continue;
    }

    const requestUpdated = applyAnswerToQuoteRequest(
      args.request,
      answer.question.key,
      value,
      answer.question.controlKey
    );
    updated = updated || requestUpdated;

    if (answer.question.controlKey) {
      const control = controlMap.get(answer.question.controlKey);
      if (control) {
        const applied = await selectConfiguratorOptionByPatterns(
          args.session,
          control.selector,
          [value],
          control.label,
          args.notes
        ).catch(() => false);
        if (applied) {
          updated = true;
          await waitForConfiguratorUpdate(args.session, Math.min(args.stepTimeoutMs, 3200));
        }
      }
    }
  }

  return updated;
}

function applyAnswerToQuoteRequest(
  request: QuoteRequest,
  key: string,
  value: string,
  controlKey: string | undefined
): boolean {
  const normalizedKey = key.trim();
  if (!normalizedKey) {
    return false;
  }

  switch (normalizedKey) {
    case "quantity": {
      const parsed = Number.parseInt(value.replace(/[^0-9]/g, ""), 10);
      if (!Number.isFinite(parsed) || parsed <= 0 || request.quantity === parsed) {
        return false;
      }
      request.quantity = parsed;
      return true;
    }
    case "size": {
      const nextValue = normalizeSizeValue(value);
      if (!nextValue || request.size === nextValue) {
        return false;
      }
      request.size = nextValue;
      return true;
    }
    case "paperStock":
      if (request.paperStock === value) {
        return false;
      }
      request.paperStock = value;
      return true;
    case "colorSpec": {
      const nextValue = normalizeColorSpecValue(value);
      if (!nextValue || request.colorSpec === nextValue) {
        return false;
      }
      request.colorSpec = nextValue;
      return true;
    }
    case "finish": {
      const nextValue = normalizeFinishValue(value);
      if (!nextValue || request.finish === nextValue) {
        return false;
      }
      request.finish = nextValue;
      return true;
    }
    case "turnaround":
      if (request.turnaround === value) {
        return false;
      }
      request.turnaround = value;
      return true;
    case "postalCode":
      if (request.postalCode === value) {
        return false;
      }
      request.postalCode = value;
      return true;
    case "shippingPreference": {
      const requestedOptions = {
        ...(request.requestedOptions ?? {})
      };
      const previous = requestedOptions.shippingPreference;
      requestedOptions.shippingPreference = value;
      request.requestedOptions = requestedOptions;
      const inferred = inferTurnaroundFromPreference(value);
      if (inferred) {
        request.turnaround = inferred;
      }
      return previous !== value;
    }
    default: {
      const requestedOptions = {
        ...(request.requestedOptions ?? {})
      };
      const optionKey = toOptionKeySlug(controlKey || normalizedKey);
      const previous = requestedOptions[optionKey];
      requestedOptions[optionKey] = value;
      request.requestedOptions = requestedOptions;
      return previous !== value;
    }
  }
}

function inferClarificationKeyFromControlLabel(label: string, fallbackKey: string): string {
  const normalized = `${label} ${fallbackKey}`.toLowerCase();
  if (/\bquantity|qty|copies|pieces\b/.test(normalized)) {
    return "quantity";
  }
  if (/\bsize|dimension|width|height\b/.test(normalized)) {
    return "size";
  }
  if (/\bpaper|stock|material\b/.test(normalized)) {
    return "paperStock";
  }
  if (/\bcolor|colour|side|sides\b/.test(normalized)) {
    return "colorSpec";
  }
  if (/\bfinish|coating|lamination|uv\b/.test(normalized)) {
    return "finish";
  }
  if (/\bturnaround|service|speed|rush\b/.test(normalized)) {
    return "turnaround";
  }
  if (/\bzip|postal\b/.test(normalized)) {
    return "postalCode";
  }
  return "requestedOptions";
}

function suggestedAnswerForClarificationKey(key: string, request: QuoteRequest): string | undefined {
  switch (key) {
    case "quantity":
      return typeof request.quantity === "number" ? String(request.quantity) : undefined;
    case "size":
      return request.size;
    case "paperStock":
      return request.paperStock;
    case "colorSpec":
      return request.colorSpec;
    case "finish":
      return request.finish;
    case "turnaround":
      return request.turnaround;
    case "postalCode":
      return request.postalCode;
    default:
      return undefined;
  }
}

function normalizeSizeValue(value: string): string | undefined {
  const compact = value.replace(/\s+/g, "").toLowerCase();
  const match = compact.match(/^([0-9]+(?:\.[0-9]+)?)x([0-9]+(?:\.[0-9]+)?)$/);
  if (!match) {
    return value;
  }
  return `${match[1]} x ${match[2]}`;
}

function normalizeColorSpecValue(value: string): string {
  const normalized = value.toLowerCase();
  if (normalized.includes("4/4") || normalized.includes("double") || normalized.includes("both")) {
    return "4/4";
  }
  if (normalized.includes("4/0") || normalized.includes("single") || normalized.includes("one side")) {
    return "4/0";
  }
  return value;
}

function normalizeFinishValue(value: string): string {
  const normalized = value.toLowerCase();
  if ((normalized.includes("both") || normalized.includes("all")) && normalized.includes("uv")) {
    return "High Gloss UV";
  }
  if (normalized.includes("one side") && normalized.includes("uv")) {
    return "High Gloss UV on ONE SIDE";
  }
  if (normalized.includes("no uv")) {
    return "No UV";
  }
  return value;
}

function inferTurnaroundFromPreference(value: string): string | undefined {
  const normalized = value.toLowerCase();
  if (normalized.includes("economy") || normalized.includes("cheapest") || normalized.includes("lowest")) {
    return "Economy";
  }
  if (normalized.includes("fast") || normalized.includes("rush") || normalized.includes("quick")) {
    return "Fast";
  }
  return undefined;
}

function dedupeChoiceStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    const normalized = value.replace(/\s+/g, " ").trim();
    if (!normalized) {
      continue;
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    output.push(normalized);
  }
  return output;
}

function isPlaceholderChoice(value: string): boolean {
  return /select one|choose|please select|--select/i.test(value);
}

function toOptionKeySlug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "option"
  );
}

function isAffirmativeAnswer(value: string): boolean {
  return ["y", "yes", "yeah", "yep", "correct", "confirm", "true"].includes(
    value.trim().toLowerCase()
  );
}

function isNegativeAnswer(value: string): boolean {
  return ["n", "no", "nope", "false"].includes(value.trim().toLowerCase());
}

async function extractQuoteFromDom(session: StagehandSession): Promise<ExtractedQuote> {
  return session.page.evaluate(() => {
    const readText = (selector: string): string | null => {
      const element = document.querySelector(selector);
      if (!element) {
        return null;
      }
      const text = element.textContent?.replace(/\s+/g, " ").trim();
      return text && text.length > 0 ? text : null;
    };

    const readInputValue = (selector: string): string | null => {
      const element = document.querySelector(selector);
      if (!(element instanceof HTMLInputElement)) {
        return null;
      }
      const value = element.value?.replace(/\s+/g, " ").trim();
      return value && value.length > 0 ? value : null;
    };

    const normalizeMoney = (value: string | null): string | null => {
      if (!value) {
        return null;
      }
      if (/\$\s*\d/.test(value)) {
        return value;
      }
      const numeric = Number.parseFloat(value.replace(/[^\d.]/g, ""));
      if (Number.isNaN(numeric) || numeric <= 0) {
        return null;
      }
      return `$${numeric.toFixed(2)}`;
    };

    const selectedOptions = Array.from(
      document.querySelectorAll(
        "select.widgetOptions, #subCate, #productID, #sides, #welding, #grommets, #pole_pocket"
      )
    )
      .map((select) => {
        if (!(select instanceof HTMLSelectElement)) {
          return null;
        }
        const selected = select.options[select.selectedIndex];
        const label = selected?.textContent?.replace(/\s+/g, " ").trim();
        return label && label.length > 0 ? label : null;
      })
      .filter((value): value is string => Boolean(value));

    const selectedTurnaround = (() => {
      const checked = document.querySelector(
        "input.com_radio[name='turnaround']:checked, input.com_radio[name='custom_turnaround']:checked"
      );
      if (!(checked instanceof HTMLInputElement)) {
        return null;
      }
      const row = checked.closest("tr");
      const text = row?.textContent?.replace(/\s+/g, " ").trim();
      return text && text.length > 0 ? text : null;
    })();

    const productName =
      readText("h1") ||
      readText(".prodetail_name h1") ||
      document.title.replace(/\s*\|.*$/, "").replace(/\s+/g, " ").trim() ||
      null;

    const printPrice = readText("#printPrice") || readText("#totalPriceDisplay");
    const totalPrice = readText("#totalPrintPrice") || readText("#totalPriceDisplay");
    const hiddenPrintPrice = normalizeMoney(readInputValue("#prodBasicPrice"));
    const hiddenTotalPrice = normalizeMoney(readInputValue("#prodFinalPrice"));
    const hiddenShippingPrice = normalizeMoney(readInputValue("#ship_price"));

    const shippingText = readText("#div_ups") || hiddenShippingPrice || readText("#ship_price") || readText("#shipping_price");
    const turnaroundText = readText("#shipdate") || readText("#shipping_date_html") || readText("#turnaround_name_html") || selectedTurnaround;

    const pageSignals = [
      readText("#printPrice"),
      readText("#totalPrintPrice"),
      readText("#totalPriceDisplay"),
      readText("#shipdate"),
      readText("#shipping_date_html"),
      readText("#turnaround_name_html"),
      readText("#tableTurnPrice")
    ]
      .filter((value): value is string => Boolean(value))
      .join(" | ");

    const selectedConfiguration = [...selectedOptions, selectedTurnaround]
      .filter((value): value is string => Boolean(value))
      .join(" | ");

    return {
      productName,
      selectedConfiguration: selectedConfiguration || null,
      priceText: totalPrice || printPrice || hiddenTotalPrice || hiddenPrintPrice,
      shippingText,
      turnaroundText,
      additionalChargesText: null,
      pageSignals: pageSignals || null
    };
  });
}

async function assessRequestedProductMatchHeuristic(
  session: StagehandSession,
  intent: ProductIntent
): Promise<{ matches: boolean; detectedProduct: string; evidence: string }> {
  const url = session.page.url();
  const title = await session.page.title().catch(() => "");
  const bodyText = await session.page
    .evaluate(() => (document.body?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 4000))
    .catch(() => "");

  const normalize = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const targetTokens = normalize(`${intent.productName} ${intent.query ?? ""}`)
    .split(" ")
    .filter((token) => token.length > 2 && !/\d/.test(token));
  const signal = normalize(`${url} ${title} ${bodyText}`);
  const matchedTokens = targetTokens.filter((token) => signal.includes(token));
  const hasTargetTokens =
    targetTokens.length > 0 &&
    matchedTokens.length >= Math.max(1, Math.ceil(targetTokens.length * 0.6));
  const businessCardShortcut = targetTokens.includes("business") && targetTokens.includes("card")
    ? signal.includes("business card")
    : false;
  const clearlyWrongSurface =
    url.toLowerCase().includes("/login") ||
    url === "https://allprocolor.com/" ||
    signal.includes("sign in") && signal.includes("my apc");

  const matches = (hasTargetTokens || businessCardShortcut) && !clearlyWrongSurface;
  const detectedProduct = title.trim() || (matches ? intent.productName : "unknown");
  const evidence = `url=${url} | title=${title}`;

  return { matches, detectedProduct, evidence };
}

async function dismissKnownAllProOverlays(session: StagehandSession): Promise<string[]> {
  return session.page.evaluate(() => {
    const dismissed: string[] = [];
    const clickIfVisible = (selector: string, label: string): void => {
      const element = document.querySelector(selector);
      if (!(element instanceof HTMLElement)) {
        return;
      }
      const style = window.getComputedStyle(element);
      const visible = style.display !== "none" && style.visibility !== "hidden";
      if (!visible) {
        return;
      }
      element.click();
      dismissed.push(label);
    };

    clickIfVisible("#signIn .close", "signIn modal");
    clickIfVisible("#fgotPass .close", "forgotPass modal");
    clickIfVisible("#designItNow .close", "design modal");
    clickIfVisible("#mySidenav .closebtn", "side nav");

    const overlay = document.querySelector("#myOverlay") as HTMLElement | null;
    if (overlay && window.getComputedStyle(overlay).display !== "none") {
      overlay.style.display = "none";
      dismissed.push("search overlay");
    }

    const backdrops = Array.from(document.querySelectorAll(".modal-backdrop"));
    if (backdrops.length > 0) {
      for (const backdrop of backdrops) {
        backdrop.remove();
      }
      dismissed.push("modal backdrop");
    }

    return dismissed;
  });
}

function buildNavigationInstruction(
  intent: ProductIntent,
  hasCredentials: boolean
): string {
  return [
    "From the homepage, use the top navigation menu to reach the target product configurator.",
    `First find and open the menu item named \"${intent.categoryName}\" (it is a category page).`,
    `On that category page, find products or sub-categories and open the product named \"${intent.productName}\" so you land on its configurator page.`,
    "Do not open cart, account, quick-order upload, custom quotes pages, or banner/sign products while navigating.",
    hasCredentials
      ? "If login becomes required to continue, you may proceed with login in a later step."
      : "If you are redirected to login, continue navigation as guest and return to product discovery instead of staying on login."
  ].join(" ");
}

function buildNavigationInstructionRetry(intent: ProductIntent): string {
  return [
    "Navigation retry with explicit menu path:",
    "1) Open the top menu item `Buy Printing`.",
    `2) Click \\"${intent.categoryName}\\".`,
    `3) On the category page, click product \\"${intent.productName}\\".`,
    "4) Stop when you are on a product configurator page with option dropdowns and quote summary area.",
    "Avoid account, login, cart, quote-request pages, and any banner/sign products."
  ].join(" ");
}

function formatRequestedOptionSummary(request: QuoteRequest): string {
  const parts: string[] = [];
  if (typeof request.quantity === "number" && request.quantity > 0) {
    parts.push(`quantity ${request.quantity}`);
  }
  if (request.size) {
    parts.push(`size ${request.size}`);
  }
  if (request.paperStock) {
    parts.push(`stock/material ${request.paperStock}`);
  }
  if (request.colorSpec) {
    parts.push(`color/sides ${request.colorSpec}`);
  }
  if (request.finish) {
    parts.push(`finish ${request.finish}`);
  }
  if (request.turnaround) {
    parts.push(`turnaround ${request.turnaround}`);
  }
  if (request.postalCode) {
    parts.push(`postal code ${request.postalCode}`);
  }

  const requestedOptions = request.requestedOptions ?? {};
  for (const [key, value] of Object.entries(requestedOptions)) {
    if (!value || isCoreRequestedOptionKey(key)) {
      continue;
    }
    parts.push(`${humanizeOptionKey(key)} ${value}`);
  }

  if (parts.length === 0) {
    return "Use the product defaults and extract the currently visible instant-quote pricing.";
  }

  return parts.join(", ");
}

function isCoreRequestedOptionKey(key: string): boolean {
  return ["quantity", "size", "paperStock", "colorSpec", "finish", "turnaround", "postalCode"].includes(key);
}

function humanizeOptionKey(key: string): string {
  return key
    .replace(/[_-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
}

function buildConfiguratorInstruction(
  intent: ProductIntent,
  request: QuoteRequest
): string {
  return [
    `You are on the ${intent.productName} configurator. Set options for this quote request:`,
    formatRequestedOptionSummary(request),
    ".",
    "Important: this configurator updates dynamically after option changes; options may appear/disappear and prices refresh asynchronously.",
    "After each option change, wait until the UI stabilizes before continuing.",
    "Work in this order: quantity -> size -> sides/color -> paper stock -> coating/finish -> turnaround.",
    "If exact stock is unavailable, choose the nearest visible stock and continue. For business cards, if 14pt Gloss is not present, choose 16pt C2S Cardstock and a gloss coating option.",
    "Use the closest visible option if an exact label does not exist, and keep track of what was selected.",
    "If the quote shows 'Please Call' or no numeric price, adjust to nearest standard available options on the same product page to get a visible instant price when possible.",
    "Do not interact with header navigation, search bars, account/login, cart, quick-order upload, or custom quote links."
  ].join(" ");
}

async function navigateToConfiguratorWithRetries(
  session: StagehandSession,
  intent: ProductIntent,
  credentials: AllProLoginCredentials | undefined,
  stepTimeoutMs: number,
  notes: string[]
): Promise<void> {
  for (let pass = 1; pass <= 2; pass += 1) {
    const scriptedSteps = [
      "Open the top menu item 'Buy Printing' and expose its submenu. Perform one action only.",
      `Click the submenu link named '${intent.categoryName}'. Perform one action only.`,
      `On that category page, click product link named '${intent.productName}'. Perform one action only.`
    ];

    for (let idx = 0; idx < scriptedSteps.length; idx += 1) {
      await dismissLoginPromptIfPresent(session, stepTimeoutMs, notes);
      const actResult = await withTimeout(
        session.page.act(scriptedSteps[idx]),
        stepTimeoutMs,
        `Navigate pass ${pass} scripted step ${idx + 1}`
      );

      if (readActSuccess(actResult) === false) {
        notes.push(`Navigation pass ${pass} scripted step ${idx + 1} did not execute a browser action.`);
      }

      await recoverFromLoginIfNeeded(session, intent, credentials, stepTimeoutMs, notes);

      if (await isLikelyOnConfiguratorSurface(session)) {
        const productMatch = await assessRequestedProductMatch(session, intent).catch(() => undefined);
        if (productMatch?.matches) {
          notes.push(`Navigation reached likely configurator surface on pass ${pass}, scripted step ${idx + 1}.`);
          return;
        }

        notes.push(
          `Navigation reached configurator-like page but wrong product (${productMatch?.detectedProduct ?? "unknown"}); continuing navigation.`
        );
      }
    }

    const fallbackInstruction =
      pass === 1
        ? buildNavigationInstruction(intent, credentials !== undefined)
        : buildNavigationInstructionRetry(intent);

    await withTimeout(
      session.page.act(
        `${fallbackInstruction} Do not stop at category page; continue until dropdown configurator for '${intent.productName}' is visible.`
      ),
      stepTimeoutMs,
      `Navigate pass ${pass} fallback`
    ).catch((error) => {
      notes.push(`Navigation pass ${pass} fallback failed: ${asErrorMessage(error)}`);
    });

    await recoverFromLoginIfNeeded(session, intent, credentials, stepTimeoutMs, notes);
    await dismissLoginPromptIfPresent(session, stepTimeoutMs, notes);
    if (await isLikelyOnConfiguratorSurface(session)) {
      const productMatch = await assessRequestedProductMatch(session, intent).catch(() => undefined);
      if (productMatch?.matches) {
        notes.push(`Navigation reached likely configurator surface on pass ${pass}, fallback.`);
        return;
      }

      notes.push(
        `Navigation fallback reached configurator-like page but wrong product (${productMatch?.detectedProduct ?? "unknown"}).`
      );
    }

    const searchSteps = [
      "Click the site search input in the header. Perform one action only.",
      `Type \"${intent.productName}\" in search and submit. Perform one action only.`,
      `Open search result that best matches \"${intent.productName}\" or \"Business Card Printing\". Avoid banner/sign results. Perform one action only.`
    ];

    for (let searchIdx = 0; searchIdx < searchSteps.length; searchIdx += 1) {
      await withTimeout(
        session.page.act(searchSteps[searchIdx]),
        stepTimeoutMs,
        `Search navigation pass ${pass} step ${searchIdx + 1}`
      ).catch((error) => {
        notes.push(`Search navigation pass ${pass} step ${searchIdx + 1} failed: ${asErrorMessage(error)}`);
      });

      await recoverFromLoginIfNeeded(session, intent, credentials, stepTimeoutMs, notes);
      await dismissLoginPromptIfPresent(session, stepTimeoutMs, notes);

      if (await isLikelyOnConfiguratorSurface(session)) {
        const productMatch = await assessRequestedProductMatch(session, intent).catch(() => undefined);
        if (productMatch?.matches) {
          notes.push(`Navigation reached target via search path on pass ${pass}, step ${searchIdx + 1}.`);
          return;
        }
      }
    }
  }

  notes.push("Navigation did not confidently reach configurator after AI steps; proceeding to configuration attempt anyway.");
}

async function configureAndExtractQuote(
  session: StagehandSession,
  intent: ProductIntent,
  request: QuoteRequest,
  stepTimeoutMs: number,
  notes: string[],
  credentials: AllProLoginCredentials | undefined,
  onProgress?: (step: number, total: number, message: string) => void
): Promise<ExtractedQuote> {
  let lastExtracted: ExtractedQuote | undefined;
  const minSteps = 6;
  const maxSteps = 12;
  let plannedSteps = minSteps;
  let step = 1;
  let previousStateFingerprint = "";
  let stallCount = 0;
  let bestProgressScore = -1;
  const strictMode = getQuoteMatchMode(request) === "strict";
  let notFoundActFailureCount = 0;
  let deterministicFallbackAttempted = false;
  let clarificationEscalationNeeded = false;
  let midRunClarificationCount = 0;

  const markNotFoundActionFailure = (): void => {
    notFoundActFailureCount += 1;
  };

  const maybeRunDeterministicFallback = async (): Promise<ExtractedQuote | undefined> => {
    if (deterministicFallbackAttempted || clarificationEscalationNeeded || notFoundActFailureCount < 2) {
      return undefined;
    }

    deterministicFallbackAttempted = true;
    notes.push(
      `Repeated AI action failures (Not Found x${notFoundActFailureCount}) detected; switching to deterministic option fallback before requesting clarification.`
    );
    onProgress?.(step, plannedSteps, "Applying deterministic fallback options");

    const deterministicExtracted = await configureAndExtractQuoteDeterministically(
      session,
      request,
      stepTimeoutMs,
      notes,
      onProgress
    ).catch((error: unknown) => {
      notes.push(`Deterministic option fallback failed: ${asErrorMessage(error)}`);
      return undefined;
    });

    if (!deterministicExtracted) {
      const midRunClarification = await maybeRunMidRunClarification({
        session,
        request,
        extracted: undefined,
        notes,
        stepTimeoutMs,
        onProgress,
        round: midRunClarificationCount
      });
      if (midRunClarification.updatedRequest) {
        midRunClarificationCount += 1;
        clarificationEscalationNeeded = false;
        deterministicFallbackAttempted = false;
        notFoundActFailureCount = 0;
        if (midRunClarification.resolvedExtracted) {
          return midRunClarification.resolvedExtracted;
        }
        notes.push("Applied mid-run clarifications and resuming AI configuration loop.");
        return undefined;
      }

      notes.push("Deterministic option fallback returned no extractable quote details; requesting clarification.");
      clarificationEscalationNeeded = true;
      return undefined;
    }

    lastExtracted = deterministicExtracted;
    if (!hasPricingSignal(deterministicExtracted)) {
      const midRunClarification = await maybeRunMidRunClarification({
        session,
        request,
        extracted: deterministicExtracted,
        notes,
        stepTimeoutMs,
        onProgress,
        round: midRunClarificationCount
      });
      if (midRunClarification.updatedRequest) {
        midRunClarificationCount += 1;
        clarificationEscalationNeeded = false;
        deterministicFallbackAttempted = false;
        notFoundActFailureCount = 0;
        if (midRunClarification.resolvedExtracted) {
          return midRunClarification.resolvedExtracted;
        }
        notes.push("Applied mid-run clarifications and resuming AI configuration loop.");
        return undefined;
      }

      notes.push("Deterministic option fallback did not produce numeric pricing; requesting clarification.");
      clarificationEscalationNeeded = true;
      return undefined;
    }

    const deterministicMatch = await assessRequestedConfigMatch(
      session,
      request,
      deterministicExtracted
    ).catch((error) => {
      notes.push(`Deterministic option fallback match check failed: ${asErrorMessage(error)}`);
      return undefined;
    });

    if (deterministicMatch?.matchesRequestedConfig) {
      notes.push("Deterministic option fallback matched requested configuration.");
      return deterministicExtracted;
    }

    notes.push(
      `Deterministic option fallback mismatch: ${deterministicMatch?.reason ?? "unknown mismatch"}.`
    );
    if (!strictMode) {
      notes.push("Permissive mode: accepting deterministic fallback closest configuration.");
      return deterministicExtracted;
    }

    const midRunClarification = await maybeRunMidRunClarification({
      session,
      request,
      extracted: deterministicExtracted,
      notes,
      stepTimeoutMs,
      onProgress,
      round: midRunClarificationCount
    });
    if (midRunClarification.updatedRequest) {
      midRunClarificationCount += 1;
      clarificationEscalationNeeded = false;
      deterministicFallbackAttempted = false;
      notFoundActFailureCount = 0;
      if (midRunClarification.resolvedExtracted) {
        return midRunClarification.resolvedExtracted;
      }
      notes.push("Applied mid-run clarifications and resuming AI configuration loop.");
      return undefined;
    }

    clarificationEscalationNeeded = true;
    notes.push("Requesting clarification after deterministic option fallback mismatch.");
    return undefined;
  };

  while (step <= plannedSteps) {
    const fallbackBeforeStep = await maybeRunDeterministicFallback();
    if (fallbackBeforeStep) {
      return fallbackBeforeStep;
    }

    if (clarificationEscalationNeeded) {
      notes.push("Stopping further option-setting actions until clarifications are provided.");
      break;
    }

    onProgress?.(step, plannedSteps, "Analyzing current configurator state");
    await dismissLoginPromptIfPresent(session, stepTimeoutMs, notes);
    const state = await analyzeQuoteProgress(
      session,
      intent,
      request,
      stallCount > 0 || step > minSteps ? "expanded" : "compact"
    );
    const stateFingerprint = buildQuoteProgressFingerprint(state);
    if (stateFingerprint === previousStateFingerprint) {
      stallCount += 1;
    } else {
      stallCount = 0;
    }
    previousStateFingerprint = stateFingerprint;

    const progressScore = scoreQuoteProgressState(state);
    if (progressScore > bestProgressScore) {
      bestProgressScore = progressScore;
      if (plannedSteps < maxSteps && step >= plannedSteps) {
        plannedSteps = Math.min(maxSteps, plannedSteps + 2);
      }
    }

    if (!state.onTargetProduct) {
      notes.push(`Step ${step}: detected non-target context (${state.detectedProduct}); recovering.`);
      const detected = state.detectedProduct.toLowerCase();
      const recoveryInstruction =
        detected.includes("banner") || detected.includes("sign")
          ? `You are on a banner/sign product page. Leave this page. Open Buy Printing -> ${intent.categoryName} -> ${intent.productName}. Explicitly avoid banner, sign, large-format, and obituary products. Perform exactly one action only.`
          : detected.includes("login")
            ? `Close login/sign-in and continue as guest. Then navigate via Buy Printing -> ${intent.categoryName} -> ${intent.productName}. Perform exactly one action only.`
            : `Recover toward target product. Prefer this order: (1) close login/sign-in popups if present, (2) open Buy Printing menu, (3) click ${intent.categoryName}, (4) click ${intent.productName}. Do not click account/login/cart/custom quote and do not open banner/sign products. Perform exactly one action only.`;

      await withTimeout(
        session.page.act(recoveryInstruction),
        stepTimeoutMs,
        `Recover target product step ${step}`
      ).catch((error) => {
        notes.push(`Recovery step ${step} failed: ${asErrorMessage(error)}`);
      });
      onProgress?.(step, plannedSteps, "Recovering back to target product");

      await recoverFromLoginIfNeeded(session, intent, credentials, stepTimeoutMs, notes);
      await waitForConfiguratorUpdate(session, Math.min(stepTimeoutMs, 3500));

      if (step >= minSteps && stallCount >= 2) {
        notes.push(`Stopping early after ${step} steps due to repeated non-improving recovery attempts.`);
        break;
      }

      step += 1;
      continue;
    }

    if (state.hasNumericPrice && hasNumericPriceText(state.priceText)) {
      const stateExtracted: ExtractedQuote = {
        productName: state.detectedProduct,
        selectedConfiguration: state.selectedConfiguration,
        priceText: state.priceText,
        shippingText: state.shippingText,
        turnaroundText: state.turnaroundText,
        additionalChargesText: state.additionalChargesText,
        pageSignals: state.reasoning
      };

      const inlineConfigMatch = mapProgressStateToConfigMatch(state);
      const configMatch =
        inlineConfigMatch ??
        (await assessRequestedConfigMatch(session, request, stateExtracted).catch(() => undefined));
      if (configMatch?.matchesRequestedConfig) {
        notes.push("Detected price for requested configuration.");
        return stateExtracted;
      }

      notes.push(`Price visible but configuration mismatch: ${configMatch?.reason ?? "unknown mismatch"}.`);
      if (!strictMode) {
        notes.push("Permissive mode: accepting closest available configuration.");
        return stateExtracted;
      }

      if (configMatch?.nextAction) {
        await withTimeout(
          session.page.act(`${configMatch.nextAction} Perform exactly one action only and stay on current product page.`),
          stepTimeoutMs,
          `Adjust requested config step ${step}`
        ).catch((error) => {
          const message = asErrorMessage(error);
          notes.push(`Adjust requested config step ${step} failed: ${message}`);
          if (isActNotFoundErrorMessage(message)) {
            markNotFoundActionFailure();
          }
        });
        await waitForConfiguratorUpdate(session, Math.min(stepTimeoutMs, 3500));
        const fallbackAfterRequestedAdjust = await maybeRunDeterministicFallback();
        if (fallbackAfterRequestedAdjust) {
          return fallbackAfterRequestedAdjust;
        }
        if (clarificationEscalationNeeded) {
          break;
        }
      }
      onProgress?.(step, plannedSteps, "Adjusting options toward requested configuration");

      if (step >= minSteps && stallCount >= 2) {
        notes.push(`Stopping early after ${step} steps due to repeated non-improving configuration adjustments.`);
        break;
      }

      step += 1;

      continue;
    }

    const nextAction = state.nextAction && state.nextAction.trim().length > 0
      ? state.nextAction
      : `${buildConfiguratorInstruction(intent, request)} Perform exactly one next action only.`;

    const actResult = await withTimeout(
      session.page.act(
        `${nextAction} Stay on the current product page and do not use global header navigation/search.`
      ),
      stepTimeoutMs,
      `Configure progress step ${step}`
    ).catch((error) => {
      const message = asErrorMessage(error);
      notes.push(`Configure progress step ${step} failed: ${message}`);
      if (isActNotFoundErrorMessage(message)) {
        markNotFoundActionFailure();
      }
      return undefined;
    });
    onProgress?.(step, plannedSteps, "Applying next configurator action");
    const fallbackAfterConfigureAct = await maybeRunDeterministicFallback();
    if (fallbackAfterConfigureAct) {
      return fallbackAfterConfigureAct;
    }
    if (clarificationEscalationNeeded) {
      break;
    }

    if (actResult && readActSuccess(actResult) === false) {
      notes.push(`Configure progress step ${step} did not execute a browser action.`);
    }

    await recoverFromLoginIfNeeded(session, intent, credentials, stepTimeoutMs, notes);
    await dismissLoginPromptIfPresent(session, stepTimeoutMs, notes);
    await waitForConfiguratorUpdate(session, Math.min(stepTimeoutMs, 4000));

    const extracted = await extractQuoteWithRetries(session, request, stepTimeoutMs, notes);
    lastExtracted = extracted;
    onProgress?.(step, plannedSteps, "Extracting pricing and shipping summary");
    if (hasPricingSignal(extracted)) {
      const configMatch = await assessRequestedConfigMatch(session, request, extracted).catch(() => undefined);
      if (configMatch?.matchesRequestedConfig) {
        notes.push("Detected price for requested configuration.");
        return extracted;
      }

      notes.push(`Price visible but configuration mismatch: ${configMatch?.reason ?? "unknown mismatch"}.`);
      if (!strictMode) {
        notes.push("Permissive mode: accepting closest available configuration.");
        return extracted;
      }

      if (configMatch?.nextAction) {
        await withTimeout(
          session.page.act(`${configMatch.nextAction} Perform exactly one action only and stay on current product page.`),
          stepTimeoutMs,
          `Adjust extracted config step ${step}`
        ).catch((error) => {
          const message = asErrorMessage(error);
          notes.push(`Adjust extracted config step ${step} failed: ${message}`);
          if (isActNotFoundErrorMessage(message)) {
            markNotFoundActionFailure();
          }
        });
        await waitForConfiguratorUpdate(session, Math.min(stepTimeoutMs, 3500));
        const fallbackAfterExtractedAdjust = await maybeRunDeterministicFallback();
        if (fallbackAfterExtractedAdjust) {
          return fallbackAfterExtractedAdjust;
        }
        if (clarificationEscalationNeeded) {
          break;
        }
      }
    }

    if (step >= minSteps && stallCount >= 2) {
      notes.push(`Stopping early after ${step} steps due to repeated non-improving configurator states.`);
      break;
    }

    step += 1;
  }

  return lastExtracted ?? {};
}

async function recoverFromLoginIfNeeded(
  session: StagehandSession,
  intent: ProductIntent,
  credentials: AllProLoginCredentials | undefined,
  stepTimeoutMs: number,
  notes: string[]
): Promise<void> {
  if (!(await isLikelyLoginPage(session))) {
    return;
  }

  if (credentials) {
    notes.push("Detected login page redirect; credentials found, attempting AI-driven login.");
    await withTimeout(
      session.page.act(
        `You are on login page. Log in with email \"${credentials.email}\" and password \"${credentials.password}\". After login, return to ${intent.categoryName}, then open ${intent.productName} configurator page.`
      ),
      stepTimeoutMs,
      "AI-driven login"
    );
    return;
  }

  notes.push("Detected login page redirect; no credentials configured, continuing as guest.");
  await withTimeout(
    session.page.act(
      `You are on login page. Do not log in. Return to homepage, then navigate via ${intent.categoryName} to ${intent.productName} configurator as guest.`
    ),
    stepTimeoutMs,
    "Recover from login redirect"
  );
}

async function dismissLoginPromptIfPresent(
  session: StagehandSession,
  stepTimeoutMs: number,
  notes: string[]
): Promise<void> {
  const dismissed = await dismissKnownAllProOverlays(session).catch(() => []);
  if (dismissed.length > 0) {
    notes.push(`Dismissed known overlays: ${dismissed.join(", ")}.`);
    return;
  }

  const allowAiDismiss = ["1", "true", "yes", "on"].includes(
    (process.env.ALLPROCOLOR_AI_MODAL_DISMISS ?? "0").trim().toLowerCase()
  );
  if (!allowAiDismiss) {
    return;
  }

  await withTimeout(
    session.page.act(
      "If a login/sign-in popup, modal, or overlay is visible, close it or choose continue-as-guest. If none is visible, do nothing. Perform one action at most."
    ),
    Math.min(stepTimeoutMs, 15000),
    "Dismiss login prompt"
  ).catch((error) => {
    notes.push(`Login prompt dismissal check failed: ${asErrorMessage(error)}`);
  });
}

function isActNotFoundErrorMessage(message: string): boolean {
  return /\bnot found\b/i.test(message);
}

function readActSuccess(result: unknown): boolean | undefined {
  if (!result || typeof result !== "object") {
    return undefined;
  }
  if (!("success" in result)) {
    return undefined;
  }
  return Boolean((result as { success?: unknown }).success);
}

function hasPricingSignal(extracted: ExtractedQuote): boolean {
  return hasNumericPriceText(extracted.priceText);
}

function hasNumericPriceText(value: string | null | undefined): boolean {
  return parsePrice(normalizeExtractedText(value)) !== undefined;
}

function getQuoteMatchMode(request: QuoteRequest): QuoteMatchMode {
  return request.matchMode === "permissive" ? "permissive" : "strict";
}

function buildQuoteProgressFingerprint(state: QuoteProgressState): string {
  return [
    state.onTargetProduct,
    state.detectedProduct,
    state.hasNumericPrice,
    state.priceText,
    state.shippingText,
    state.turnaroundText,
    state.selectedConfiguration,
    state.additionalChargesText,
    state.nextAction,
    state.matchesRequestedConfig,
    state.configMatchReason,
    state.configNextAction
  ]
    .map((item) => (item ?? "").toString().toLowerCase().trim())
    .join("|");
}

function scoreQuoteProgressState(state: QuoteProgressState): number {
  let score = 0;
  if (state.onTargetProduct) {
    score += 40;
  }
  if (state.hasNumericPrice && hasNumericPriceText(state.priceText)) {
    score += 35;
  }
  if (state.selectedConfiguration && state.selectedConfiguration.trim().length > 0) {
    score += 10;
  }
  if (state.turnaroundText && state.turnaroundText.trim().length > 0) {
    score += 8;
  }
  if (state.shippingText && state.shippingText.trim().length > 0) {
    score += 4;
  }
  if (state.matchesRequestedConfig === true) {
    score += 20;
  }
  return score;
}

function mapProgressStateToConfigMatch(state: QuoteProgressState): RequestedConfigMatch | undefined {
  if (state.matchesRequestedConfig === null) {
    return undefined;
  }

  return {
    matchesRequestedConfig: state.matchesRequestedConfig,
    reason: state.configMatchReason ?? "",
    nextAction: state.configNextAction ?? null
  };
}

async function waitForConfiguratorUpdate(session: StagehandSession, timeoutMs: number): Promise<void> {
  const safeTimeout = Math.max(600, Math.min(timeoutMs, 5000));
  const readState = async (): Promise<{ key: string; loadingVisible: boolean }> => {
    return session.page.evaluate(() => {
      const read = (selector: string): string =>
        (document.querySelector(selector)?.textContent ?? "").replace(/\s+/g, " ").trim();
      const loading = document.querySelector("#loading");
      const loadingVisible = (() => {
        if (!(loading instanceof HTMLElement)) {
          return false;
        }
        const style = window.getComputedStyle(loading);
        return style.display !== "none" && style.visibility !== "hidden";
      })();

      return {
        key: [
          read("#printPrice"),
          read("#totalPrintPrice"),
          read("#totalPriceDisplay"),
          read("#shipdate"),
          read("#turnaround_name_html"),
          read("#showError")
        ].join("|"),
        loadingVisible
      };
    });
  };

  const initialState = await readState().catch(() => ({ key: "", loadingVisible: false }));
  const startedAt = Date.now();

  while (Date.now() - startedAt < safeTimeout) {
    await sleep(220);
    const currentState = await readState().catch(() => initialState);
    if (!currentState.loadingVisible && currentState.key !== initialState.key) {
      return;
    }
    if (!currentState.loadingVisible && Date.now() - startedAt >= 700) {
      return;
    }
  }
}

async function waitForNavigationSettled(session: StagehandSession, timeoutMs: number): Promise<void> {
  const safeTimeout = Math.max(500, Math.min(timeoutMs, 4000));
  const startedAt = Date.now();

  while (Date.now() - startedAt < safeTimeout) {
    const settled = await session.page
      .evaluate(() => {
        const ready = document.readyState === "complete" || document.readyState === "interactive";
        const hasConfiguratorSignals = Boolean(
          document.querySelector(
            "#Quantity, #ProductSizeId, #PaperStockId, #subCate, #productID, input.com_radio[name='turnaround'], #totalPriceDisplay"
          )
        );
        const hasSearchResults = document.querySelectorAll(".allProductBlock ul.productSection li h3 a").length > 0;
        const bodyLength = (document.body?.innerText ?? "").replace(/\s+/g, " ").trim().length;
        return ready && (hasConfiguratorSignals || hasSearchResults || bodyLength > 1200);
      })
      .catch(() => false);

    if (settled) {
      return;
    }

    await sleep(180);
  }
}

async function analyzeQuoteProgress(
  session: StagehandSession,
  intent: ProductIntent,
  request: QuoteRequest,
  contextMode: ProgressContextMode
): Promise<QuoteProgressState> {
  const pageUrl = session.page.url();
  const pageTitle = await session.page.title().catch(() => "");
  const snapshot = await session.page.evaluate(({ mode }) => {
    const normalize = (value: string): string => value.replace(/\s+/g, " ").trim();

    const selectSummary = Array.from(document.querySelectorAll("select"))
      .slice(0, 20)
      .map((select) => {
        const element = select as HTMLSelectElement;
        const selectedOption = element.options[element.selectedIndex];
        return {
          id: element.id || null,
          name: element.getAttribute("name") || null,
          selected: selectedOption ? (selectedOption.textContent || "").trim() : null,
          sampleOptions: Array.from(element.options)
            .slice(0, 8)
            .map((option) => (option.textContent || "").trim())
            .filter(Boolean)
        };
      });

    const turnaroundSummary = Array.from(document.querySelectorAll("input.com_radio[name='turnaround']"))
      .slice(0, 8)
      .map((radio) => {
        const element = radio as HTMLInputElement;
        const rowText = normalize(element.closest("tr")?.textContent ?? element.value ?? "");
        return {
          checked: element.checked,
          value: element.value || null,
          label: rowText
        };
      });

    const quoteSignals = {
      printPrice: normalize((document.querySelector("#printPrice")?.textContent ?? "") || "") || null,
      totalPrice: normalize((document.querySelector("#totalPrintPrice")?.textContent ?? "") || "") || null,
      bannerTotalPrice: normalize((document.querySelector("#totalPriceDisplay")?.textContent ?? "") || "") || null,
      shipping: normalize((document.querySelector("#div_ups")?.textContent ?? "") || "") || null,
      shipDate: normalize((document.querySelector("#shipdate")?.textContent ?? "") || "") || null,
      turnaroundName: normalize((document.querySelector("#turnaround_name_html")?.textContent ?? "") || "") || null,
      error: normalize((document.querySelector("#showError")?.textContent ?? "") || "") || null
    };

    const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
    return {
      bodyText: bodyText.slice(0, mode === "expanded" ? 9000 : 4000),
      selectSummary,
      turnaroundSummary,
      quoteSignals
    };
  }, { mode: contextMode });

  return callLlmJsonSchema<QuoteProgressState>({
    metricLabel: "config.analyze_progress",
    prompt: [
      "You are controlling a print quote configurator workflow.",
      `Target category: ${intent.categoryName}`,
      `Target product: ${intent.productName}`,
      `Requested options: ${formatRequestedOptionSummary(request)}.`,
      `Context mode: ${contextMode}.`,
      `Current URL: ${pageUrl}`,
      `Current title: ${pageTitle}`,
      "Determine whether current page is the requested target product configurator.",
      "If not on target, set onTargetProduct=false and propose a single next action to get to target product page via site navigation.",
      "If on target, check whether a numeric price is visible. If price is missing, propose one next action to move toward a visible numeric price while staying on this product page.",
      "If on target and numeric price is visible, also determine whether requested options are matched. If uncertain, use null for match fields.",
      "Never propose actions that use account/login/cart/custom quote/global search unless explicitly required.",
      "Select summary:",
      JSON.stringify(snapshot.selectSummary),
      "Turnaround summary:",
      JSON.stringify(snapshot.turnaroundSummary),
      "Quote signals:",
      JSON.stringify(snapshot.quoteSignals),
      "Visible page text:",
      snapshot.bodyText
    ].join("\n"),
    schema: {
      type: "object",
      properties: {
        onTargetProduct: { type: "boolean" },
        detectedProduct: { type: "string" },
        hasNumericPrice: { type: "boolean" },
        priceText: { type: ["string", "null"] },
        shippingText: { type: ["string", "null"] },
        turnaroundText: { type: ["string", "null"] },
        selectedConfiguration: { type: ["string", "null"] },
        additionalChargesText: { type: ["string", "null"] },
        matchesRequestedConfig: { type: ["boolean", "null"] },
        configMatchReason: { type: ["string", "null"] },
        configNextAction: { type: ["string", "null"] },
        nextAction: { type: ["string", "null"] },
        reasoning: { type: "string" }
      },
      required: [
        "onTargetProduct",
        "detectedProduct",
        "hasNumericPrice",
        "priceText",
        "shippingText",
        "turnaroundText",
        "selectedConfiguration",
        "additionalChargesText",
        "matchesRequestedConfig",
        "configMatchReason",
        "configNextAction",
        "nextAction",
        "reasoning"
      ],
      additionalProperties: false
    }
  });
}

async function assessRequestedConfigMatch(
  session: StagehandSession,
  request: QuoteRequest,
  extracted: ExtractedQuote
): Promise<RequestedConfigMatch> {
  const pageUrl = session.page.url();
  const pageTitle = await session.page.title().catch(() => "");
  const pageText = await session.page.evaluate(() => (document.body?.innerText ?? "").replace(/\s+/g, " ").trim());

  return callLlmJsonSchema<RequestedConfigMatch>({
    metricLabel: "config.assess_match",
    prompt: [
      "Determine whether the currently displayed priced configuration matches the requested quote configuration.",
      `Requested: productType=${request.productType}, productQuery=${request.productQuery ?? "n/a"}, options=${formatRequestedOptionSummary(request)}.`,
      `Match mode: ${getQuoteMatchMode(request)}.`,
      `Current URL: ${pageUrl}`,
      `Current title: ${pageTitle}`,
      `Extracted summary: ${JSON.stringify(extracted)}`,
      "Match should be true when all explicitly requested fields match. Ignore fields that were not specified in the request.",
      "For stock/material, nearest visible substitute is acceptable when exact option does not exist.",
      "If mismatch, provide one concise nextAction to move dropdown selections toward requested config while staying on current product page.",
      "Visible page text sample:",
      pageText.slice(0, 9000)
    ].join("\n"),
    schema: {
      type: "object",
      properties: {
        matchesRequestedConfig: { type: "boolean" },
        reason: { type: "string" },
        nextAction: { type: ["string", "null"] }
      },
      required: ["matchesRequestedConfig", "reason", "nextAction"],
      additionalProperties: false
    }
  });
}

async function isLikelyOnConfiguratorSurface(session: StagehandSession): Promise<boolean> {
  const url = session.page.url();
  const title = await session.page.title().catch(() => "");
  const pageText = await session.page.evaluate(() => (document.body?.innerText ?? "").replace(/\s+/g, " ").trim());

  const assessment = await callLlmJsonSchema<{ isConfigurator: boolean }>({
    metricLabel: "surface.is_configurator",
    prompt: [
      "Decide whether current page looks like a product configurator page.",
      `URL: ${url}`,
      `Title: ${title}`,
      "A configurator page usually has option selectors/dropdowns and quote pricing or turnaround/shipping summary sections.",
      "Return true only when likely on such a configurator.",
      pageText.slice(0, 5000)
    ].join("\n"),
    schema: {
      type: "object",
      properties: {
        isConfigurator: { type: "boolean" }
      },
      required: ["isConfigurator"],
      additionalProperties: false
    }
  });

  return assessment.isConfigurator;
}

async function isLikelyLoginPage(session: StagehandSession): Promise<boolean> {
  const url = session.page.url().toLowerCase();
  if (url.includes("/login") || url.endsWith("/signin") || url.includes("/register")) {
    return true;
  }

  const title = (await session.page.title().catch(() => "")).toLowerCase();
  return title.includes("sign in") || title.includes("login");
}

async function extractQuoteWithRetries(
  session: StagehandSession,
  request: QuoteRequest,
  stepTimeoutMs: number,
  notes: string[]
): Promise<ExtractedQuote> {
  try {
    const extractedFromDom = await extractQuoteFromDom(session);
    if (hasPricingSignal(extractedFromDom)) {
      notes.push("Used deterministic DOM extractor for quote details.");
      return extractedFromDom;
    }
  } catch (error) {
    notes.push(`Deterministic DOM extractor failed: ${asErrorMessage(error)}`);
  }

  const instructions = [
    "Extract quote details from the currently visible product configurator and return ONLY valid JSON with keys: productName, selectedConfiguration, priceText, shippingText, turnaroundText, additionalChargesText, pageSignals. Use exact visible text. priceText must be a numeric money amount (example: $38.70). If no numeric money amount is visible, set priceText to null.",
    "Return ONLY valid JSON with keys: priceText, shippingText, turnaroundText, selectedConfiguration, pageSignals. Use exact text from visible quote summary area. priceText must be numeric money text (like $38.70) or null if not visible."
  ];

  let lastError: unknown;
  for (let idx = 0; idx < instructions.length; idx += 1) {
    try {
      return await extractJsonObject<ExtractedQuote>(session, instructions[idx], stepTimeoutMs, "Extract quote details");
    } catch (error) {
      lastError = error;
      notes.push(`Extract attempt ${idx + 1} failed: ${asErrorMessage(error)}`);
    }
  }

  try {
    const rawText = await extractFreeformQuoteText(session, stepTimeoutMs);
    const parsedFromText = parseQuoteTextLines(rawText);
    notes.push("Used freeform AI extraction fallback.");
    return parsedFromText;
  } catch (error) {
    lastError = error;
    notes.push(`Freeform extract fallback failed: ${asErrorMessage(error)}`);
  }

  try {
    const parsedFromPageText = await extractQuoteFromPageTextWithLlm(session, request);
    notes.push("Used external AI parsing fallback on visible page text.");
    return parsedFromPageText;
  } catch (error) {
    lastError = error;
    notes.push(`External AI parsing fallback failed: ${asErrorMessage(error)}`);
  }

  throw lastError instanceof Error ? lastError : new Error(asErrorMessage(lastError));
}

function getAllProLoginCredentials(): AllProLoginCredentials | undefined {
  const email = process.env.ALLPROCOLOR_EMAIL?.trim();
  const password = process.env.ALLPROCOLOR_PASSWORD?.trim();
  if (!email || !password) {
    return undefined;
  }
  return { email, password };
}

async function extractJsonObject<T>(
  session: StagehandSession,
  instruction: string,
  stepTimeoutMs: number,
  label: string
): Promise<T> {
  const rawResult = await withTimeout(session.page.extract<{ extraction?: string }>(instruction), stepTimeoutMs, label);
  const rawText = (rawResult.extraction ?? "").trim();

  const parsed = tryParseJson<T>(rawText) ?? tryParseJson<T>(extractFirstJsonObject(rawText));
  if (!parsed) {
    throw new Error(`Could not parse JSON from extraction response: ${rawText.slice(0, 220)}`);
  }

  return parsed;
}

function tryParseJson<T>(value: string): T | undefined {
  if (!value) {
    return undefined;
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

function extractFirstJsonObject(value: string): string {
  const start = value.indexOf("{");
  const end = value.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    return "";
  }
  return value.slice(start, end + 1);
}

async function extractFreeformQuoteText(session: StagehandSession, stepTimeoutMs: number): Promise<string> {
  const response = await withTimeout(
    session.page.extract<{ extraction?: string }>(
      "Extract visible quote details from the current configurator and return plain text with this exact format: PRICE: <value or null> SHIPPING: <value or null> TURNAROUND: <value or null> CONFIG: <value or null>."
      + " PRICE must be a numeric money amount (example: $38.70). If numeric amount is not visible, output PRICE: null."
    ),
    stepTimeoutMs,
    "Extract quote details (freeform)"
  );

  const text = (response.extraction ?? "").trim();
  if (!text) {
    throw new Error("Freeform extraction returned empty text");
  }

  return text;
}

function parseQuoteTextLines(text: string): ExtractedQuote {
  const read = (label: string): string | undefined => {
    const regex = new RegExp(`${label}\\s*:\\s*([^\\n]+)`, "i");
    const match = text.match(regex);
    if (!match) {
      return undefined;
    }
    const value = match[1].trim();
    return /^(null|none|n\/a)$/i.test(value) ? undefined : value;
  };

  return {
    priceText: read("PRICE"),
    shippingText: read("SHIPPING"),
    turnaroundText: read("TURNAROUND"),
    selectedConfiguration: read("CONFIG"),
    pageSignals: text.slice(0, 1000)
  };
}

async function extractQuoteFromPageTextWithLlm(
  session: StagehandSession,
  request: QuoteRequest
): Promise<ExtractedQuote> {
  const pageText = await session.page.evaluate(() => (document.body?.innerText ?? "").replace(/\s+/g, " ").trim());
  if (!pageText) {
    throw new Error("No page text available for AI parsing fallback");
  }

  const prompt = [
    "You are extracting quote details from a print configurator page.",
    `Requested productType=${request.productType}, quantity=${request.quantity}, size=${request.size}, stock=${request.paperStock}, color=${request.colorSpec}${request.finish ? `, finish=${request.finish}` : ""}${request.turnaround ? `, turnaround=${request.turnaround}` : ""}.`,
    "From the page text, identify the currently visible selected configuration and visible price/shipping/turnaround fields.",
    "Prefer explicit summary fields like Print Price, Shipping Price, Total Price when present.",
    "Set priceText to null unless it contains a numeric monetary amount (for example $38.70). Do not use words like Economy/Fast as priceText.",
    "If a value is not present, use null.",
    "Page text:",
    pageText.slice(0, 20000)
  ].join("\n");

  return callLlmJsonSchema<ExtractedQuote>({
    metricLabel: "extract.quote_from_text",
    prompt,
    schema: {
      type: "object",
      properties: {
        productName: { type: ["string", "null"] },
        selectedConfiguration: { type: ["string", "null"] },
        priceText: { type: ["string", "null"] },
        shippingText: { type: ["string", "null"] },
        turnaroundText: { type: ["string", "null"] },
        additionalChargesText: { type: ["string", "null"] },
        pageSignals: { type: ["string", "null"] }
      },
      required: [
        "productName",
        "selectedConfiguration",
        "priceText",
        "shippingText",
        "turnaroundText",
        "additionalChargesText",
        "pageSignals"
      ],
      additionalProperties: false
    }
  });
}

async function assessRequestedProductMatch(
  session: StagehandSession,
  intent: ProductIntent
): Promise<{ matches: boolean; detectedProduct: string; evidence: string }> {
  const pageUrl = session.page.url();
  const pageTitle = await session.page.title().catch(() => "");
  const pageText = await session.page.evaluate(() => (document.body?.innerText ?? "").replace(/\s+/g, " ").trim());

  return callLlmJsonSchema<{ matches: boolean; detectedProduct: string; evidence: string }>({
    metricLabel: "product.assess_match",
    prompt: [
      `Target product should be ${intent.productName} under ${intent.categoryName}.`,
      `User product query: ${intent.query}.`,
      `Current URL: ${pageUrl}`,
      `Current title: ${pageTitle}`,
      "Determine if the current page is actually the target product configurator.",
      "Return matches=true only if this page is clearly the requested product, not a different product.",
      "Page text sample:",
      pageText.slice(0, 7000)
    ].join("\n"),
    schema: {
      type: "object",
      properties: {
        matches: { type: "boolean" },
        detectedProduct: { type: "string" },
        evidence: { type: "string" }
      },
      required: ["matches", "detectedProduct", "evidence"],
      additionalProperties: false
    }
  });
}

async function callLlmJsonSchema<T>(args: {
  prompt: string;
  schema: Record<string, unknown>;
  metricLabel?: string;
}): Promise<T> {
  const stagehandProvider = resolveConfiguredStagehandProvider();
  const { apiKey, baseURL: baseUrl } = resolveStagehandProviderConfig(stagehandProvider);
  const configuredModel = resolveConfiguredStagehandModel(stagehandProvider);
  const model = normalizeModelForDirectApi(stagehandProvider, configuredModel);

  const startedAtMs = Date.now();
  const requestBody = {
    model,
    messages: [
      {
        role: "user",
        content: args.prompt
      }
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "quote_extraction",
        strict: true,
        schema: args.schema
      }
    }
  };

  let response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: buildOpenAiCompatHeaders(apiKey),
    body: JSON.stringify(requestBody)
  });
  let ttftMs = Date.now() - startedAtMs;

  if (!response.ok) {
    const body = await response.text();
    if (isJsonSchemaUnsupportedError(response.status, body)) {
      response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: buildOpenAiCompatHeaders(apiKey),
        body: JSON.stringify({
          model,
          messages: [
            {
              role: "user",
              content: [
                args.prompt,
                "Return only a valid JSON object. Do not include markdown fences, prose, or any extra keys."
              ].join("\n")
            }
          ]
        })
      });
      ttftMs = Date.now() - startedAtMs;
    } else {
      throw new Error(
        `${stagehandProvider} schema request failed (${response.status}): ${body.slice(0, 400)}`
      );
    }
  }

  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `${stagehandProvider} schema request failed (${response.status}): ${body.slice(0, 400)}`
    );
  }

  const payload = (await response.json()) as {
    choices?: Array<{
      message?: {
        content?: string | Array<{ type?: string; text?: string }>;
      };
    }>;
    usage?: Record<string, unknown>;
  };

  activePerfCollector?.recordDirectApiStep({
    label: args.metricLabel ?? "allprocolor.schema.json",
    wallMs: Math.max(0, Date.now() - startedAtMs),
    ttftMs,
    usage: parseDirectApiUsage(payload.usage)
  });

  const messageContent = payload.choices?.[0]?.message?.content;
  const text =
    typeof messageContent === "string"
      ? messageContent
      : Array.isArray(messageContent)
        ? messageContent.map((item) => item.text ?? "").join("\n")
        : "";

  if (!text) {
    throw new Error(`${stagehandProvider} schema request returned empty assistant content`);
  }

  try {
    return JSON.parse(text) as T;
  } catch (error) {
    const extractedJson = extractJsonFromResponseText(text);
    if (extractedJson) {
      try {
        return JSON.parse(extractedJson) as T;
      } catch {
        // Fall through to the final error.
      }
    }

    throw new Error(
      `${stagehandProvider} schema response returned non-JSON output: ${asErrorMessage(error)}`
    );
  }
}

function extractJsonFromResponseText(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
  if (candidate.startsWith("{") && candidate.endsWith("}")) {
    return candidate;
  }

  const objectMatch = candidate.match(/\{[\s\S]*\}/);
  return objectMatch ? objectMatch[0] : undefined;
}

function parseDirectApiUsage(usage: Record<string, unknown> | undefined): DirectApiUsage {
  const promptTokens =
    numberFromUnknown(usage?.prompt_tokens) ||
    numberFromUnknown(usage?.input_tokens) ||
    numberFromUnknown(usage?.promptTokens) ||
    numberFromUnknown(usage?.inputTokens);
  const completionTokens =
    numberFromUnknown(usage?.completion_tokens) ||
    numberFromUnknown(usage?.output_tokens) ||
    numberFromUnknown(usage?.completionTokens) ||
    numberFromUnknown(usage?.outputTokens);
  const totalTokens =
    numberFromUnknown(usage?.total_tokens) ||
    (promptTokens > 0 || completionTokens > 0 ? promptTokens + completionTokens : 0);

  const completionDetails =
    usage && typeof usage.completion_tokens_details === "object"
      ? (usage.completion_tokens_details as Record<string, unknown>)
      : undefined;
  const promptDetails =
    usage && typeof usage.prompt_tokens_details === "object"
      ? (usage.prompt_tokens_details as Record<string, unknown>)
      : undefined;

  const reasoningTokens = numberFromUnknown(completionDetails?.reasoning_tokens);
  const cachedInputTokens = numberFromUnknown(promptDetails?.cached_tokens);

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    reasoningTokens,
    cachedInputTokens
  };
}

function numberFromUnknown(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function normalizeExtractedText(value: string | null | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const cleaned = value.replace(/\s+/g, " ").trim();
  return cleaned || undefined;
}

function parsePrice(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }

  const numeric = value.replace(/[^\d.,]/g, "").replace(/,(?=\d{3}(\D|$))/g, "");
  const parsed = Number.parseFloat(numeric.replace(/,/g, ""));
  return Number.isNaN(parsed) ? undefined : parsed;
}

function inferCurrency(signal: string): string {
  if (/\bCAD\b|C\$/i.test(signal)) {
    return "CAD";
  }
  return "USD";
}

function nullishToNull(value: string | null | undefined): string | null {
  return value ?? null;
}

function stringOrEmpty(value: string | null | undefined): string {
  return value ?? "";
}
