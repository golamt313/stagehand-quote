import path from "node:path";
import { inferBlockedReason, isAntiBotText } from "../antiBot.js";
import { createStagehandSession } from "../stagehand/client.js";
import type { StagehandSession } from "../stagehand/client.js";
import { QuoteRequest, QuoteResult, RetryPolicy, VendorQuoteRaw } from "../types.js";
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
  nextAction: string | null;
  reasoning: string;
}

interface RequestedConfigMatch {
  matchesRequestedConfig: boolean;
  reason: string;
  nextAction: string | null;
}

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

const transientLineState = {
  active: false,
  length: 0
};

export class AllProColorAdapter implements VendorAdapter {
  readonly vendorId = "allprocolor" as const;

  async runQuote(request: QuoteRequest, runDir: string, retryPolicy: RetryPolicy): Promise<QuoteResult> {
    const startedAtIso = new Date().toISOString();
    const vendorRunDir = path.join(runDir, this.vendorId);
    await ensureDir(vendorRunDir);
    const credentials = getAllProLoginCredentials();

    let lastError: string | undefined;
    let blockedReason: string | undefined;
    let attemptsMade = 0;

    for (let attempt = 1; attempt <= retryPolicy.maxAttempts; attempt += 1) {
      attemptsMade = attempt;
      let screenshotPath: string | undefined;
      let session: StagehandSession | undefined;
      let currentStep = "initialize_session";
      const progress = createProgressReporter(this.vendorId, attempt, retryPolicy.maxAttempts);
      progress.pending(0, `Starting attempt ${attempt}/${retryPolicy.maxAttempts}`);

      try {
        progress.loading(5, "Launching browser session");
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
        const activeSession: StagehandSession = session;
        progress.done(10, "Browser session ready");

        const productIntent = getProductIntent(request.productType);
        const navigationNotes: string[] = [];

        currentStep = "open_homepage";
        progress.loading(15, "Opening allprocolor homepage");
        await runWithRealtimeStatus({
          progress,
          percent: 15,
          label: "Opening allprocolor homepage",
          heartbeatDetail: "waiting for page load",
          task: async () => {
            await withTimeout(activeSession.page.goto("https://allprocolor.com/"), retryPolicy.stepTimeoutMs, "Open homepage");
            await dismissLoginPromptIfPresent(activeSession, retryPolicy.stepTimeoutMs, navigationNotes);
          }
        });
        progress.done(20, "Homepage loaded");

        currentStep = "navigate_to_product_configurator";
        progress.loading(30, `Navigating to ${productIntent.productName} configurator`);
        await runWithRealtimeStatus({
          progress,
          percent: 30,
          label: `Navigating to ${productIntent.productName} configurator`,
          heartbeatDetail: "awaiting AI navigation action and browser response",
          task: () =>
            navigateToConfiguratorWithRetries(
              activeSession,
              productIntent,
              credentials,
              retryPolicy.stepTimeoutMs,
              navigationNotes
            )
        });
        progress.done(45, "Reached target configurator surface");

        currentStep = "configure_product_options";
        currentStep = "extract_quote_details";
        const extractionNotes: string[] = [];
        progress.loading(55, "Configuring options and waiting for pricing");
        const extracted = await runWithRealtimeStatus({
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
                progress.loading(percent, `${message} (${step}/${total})`);
              }
            )
        });
        progress.done(86, "Quote extraction complete");

        progress.loading(90, "Validating extracted quote");
        const pageTitle = await runWithRealtimeStatus({
          progress,
          percent: 90,
          label: "Reading page title",
          heartbeatDetail: "waiting for browser response",
          task: () => activeSession.page.title()
        });
        const pageUrl = activeSession.page.url();
        const pageHtml = await runWithRealtimeStatus({
          progress,
          percent: 90,
          label: "Capturing page content",
          heartbeatDetail: "waiting for DOM snapshot",
          task: () => activeSession.page.content()
        });
        const productMatch = await runWithRealtimeStatus({
          progress,
          percent: 92,
          label: "Validating target product",
          heartbeatDetail: "awaiting AI validation",
          task: () => assessRequestedProductMatch(activeSession, productIntent)
        });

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
          result.artifacts.rawPath = rawPath;
          return result;
        }

        const priceText = normalizeExtractedText(extracted.priceText);
        const shippingText = normalizeExtractedText(extracted.shippingText);
        const turnaroundText = normalizeExtractedText(extracted.turnaroundText);
        const parsedPrice = parsePrice(priceText);
        const hasPricingSignal = parsedPrice !== undefined;
        const isTargetProduct = productMatch.matches;
        const confidence = clamp(hasPricingSignal && isTargetProduct ? 0.85 : 0.25, 0, 1);

        const notes = [
          "AI-first Stagehand flow executed against AllProColor.",
          ...navigationNotes,
          ...extractionNotes,
          isTargetProduct ? "Confirmed target product context." : `Detected different product context: ${productMatch.detectedProduct}.`
        ];

        const result: QuoteResult = {
          vendorId: this.vendorId,
          status: hasPricingSignal && isTargetProduct ? "success" : "failed",
          price: parsedPrice,
          priceText,
          currency: parsedPrice ? inferCurrency(`${priceText ?? ""} ${shippingText ?? ""}`) : undefined,
          turnaround: turnaroundText,
          shipping: shippingText,
          confidence,
          notes,
          startedAtIso,
          finishedAtIso: new Date().toISOString(),
          attemptCount: attempt,
          errorMessage:
            hasPricingSignal && isTargetProduct
              ? undefined
              : !isTargetProduct
                ? `Extracted quote from non-target product context: ${productMatch.detectedProduct}`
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
        progress.done(100, result.status === "success" ? "Quote succeeded" : "Quote failed");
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

function getProductIntent(productType: QuoteRequest["productType"]): {
  categoryName: string;
  productName: string;
} {
  switch (productType) {
    case "business-cards":
      return {
        categoryName: "Business Cards Category",
        productName: "Business Card"
      };
    case "postcards":
      return {
        categoryName: "POSTCARD Category",
        productName: "Postcard"
      };
    case "brochures":
      return {
        categoryName: "Brochure Category",
        productName: "Brochures"
      };
    case "flyers":
      return {
        categoryName: "Flyer Category",
        productName: "Club Flyers"
      };
    case "door-hanger":
      return {
        categoryName: "Door Hanger Category",
        productName: "Door Hanger"
      };
    case "calendar":
      return {
        categoryName: "Calendars",
        productName: "Calendars"
      };
    default:
      return {
        categoryName: "Business Cards Category",
        productName: "Business Card"
      };
  }
}

function buildNavigationInstruction(
  intent: { categoryName: string; productName: string },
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

function buildNavigationInstructionRetry(intent: { categoryName: string; productName: string }): string {
  return [
    "Navigation retry with explicit menu path:",
    "1) Open the top menu item `Buy Printing`.",
    `2) Click \\"${intent.categoryName}\\".`,
    `3) On the category page, click product \\"${intent.productName}\\".`,
    "4) Stop when you are on a product configurator page with option dropdowns and quote summary area.",
    "Avoid account, login, cart, quote-request pages, and any banner/sign products."
  ].join(" ");
}

function buildConfiguratorInstruction(
  intent: { categoryName: string; productName: string },
  request: QuoteRequest
): string {
  return [
    `You are on the ${intent.productName} configurator. Set options for this quote request:`,
    `quantity ${request.quantity}, size ${request.size}, stock ${request.paperStock}, color ${request.colorSpec}`,
    request.finish ? `, finish ${request.finish}` : "",
    request.turnaround ? `, turnaround ${request.turnaround}` : "",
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
  intent: { categoryName: string; productName: string },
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
  intent: { categoryName: string; productName: string },
  request: QuoteRequest,
  stepTimeoutMs: number,
  notes: string[],
  credentials: AllProLoginCredentials | undefined,
  onProgress?: (step: number, total: number, message: string) => void
): Promise<ExtractedQuote> {
  let lastExtracted: ExtractedQuote | undefined;
  const totalSteps = 12;

  for (let step = 1; step <= totalSteps; step += 1) {
    onProgress?.(step, totalSteps, "Analyzing current configurator state");
    await dismissLoginPromptIfPresent(session, stepTimeoutMs, notes);
    const state = await analyzeQuoteProgress(session, intent, request);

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
      onProgress?.(step, totalSteps, "Recovering back to target product");

      await recoverFromLoginIfNeeded(session, intent, credentials, stepTimeoutMs, notes);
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

      const configMatch = await assessRequestedConfigMatch(session, request, stateExtracted).catch(() => undefined);
      if (configMatch?.matchesRequestedConfig) {
        notes.push("Detected price for requested configuration.");
        return stateExtracted;
      }

      notes.push(`Price visible but configuration mismatch: ${configMatch?.reason ?? "unknown mismatch"}.`);
      if (configMatch?.nextAction) {
        await withTimeout(
          session.page.act(`${configMatch.nextAction} Perform exactly one action only and stay on current product page.`),
          stepTimeoutMs,
          `Adjust requested config step ${step}`
        ).catch((error) => {
          notes.push(`Adjust requested config step ${step} failed: ${asErrorMessage(error)}`);
        });
      }
      onProgress?.(step, totalSteps, "Adjusting options toward requested configuration");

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
      notes.push(`Configure progress step ${step} failed: ${asErrorMessage(error)}`);
      return undefined;
    });
    onProgress?.(step, totalSteps, "Applying next configurator action");

    if (actResult && readActSuccess(actResult) === false) {
      notes.push(`Configure progress step ${step} did not execute a browser action.`);
    }

    await recoverFromLoginIfNeeded(session, intent, credentials, stepTimeoutMs, notes);
    await dismissLoginPromptIfPresent(session, stepTimeoutMs, notes);
    await sleep(1200);

    const extracted = await extractQuoteWithRetries(session, request, stepTimeoutMs, notes);
    lastExtracted = extracted;
    onProgress?.(step, totalSteps, "Extracting pricing and shipping summary");
    if (hasPricingSignal(extracted)) {
      const configMatch = await assessRequestedConfigMatch(session, request, extracted).catch(() => undefined);
      if (configMatch?.matchesRequestedConfig) {
        notes.push("Detected price for requested configuration.");
        return extracted;
      }

      notes.push(`Price visible but configuration mismatch: ${configMatch?.reason ?? "unknown mismatch"}.`);
      if (configMatch?.nextAction) {
        await withTimeout(
          session.page.act(`${configMatch.nextAction} Perform exactly one action only and stay on current product page.`),
          stepTimeoutMs,
          `Adjust extracted config step ${step}`
        ).catch((error) => {
          notes.push(`Adjust extracted config step ${step} failed: ${asErrorMessage(error)}`);
        });
      }
    }
  }

  return lastExtracted ?? {};
}

async function recoverFromLoginIfNeeded(
  session: StagehandSession,
  intent: { categoryName: string; productName: string },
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

async function analyzeQuoteProgress(
  session: StagehandSession,
  intent: { categoryName: string; productName: string },
  request: QuoteRequest
): Promise<QuoteProgressState> {
  const pageUrl = session.page.url();
  const pageTitle = await session.page.title().catch(() => "");
  const snapshot = await session.page.evaluate(() => {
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

    const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
    return {
      bodyText: bodyText.slice(0, 14000),
      selectSummary
    };
  });

  return callNanoGptJsonSchema<QuoteProgressState>({
    prompt: [
      "You are controlling a print quote configurator workflow.",
      `Target category: ${intent.categoryName}`,
      `Target product: ${intent.productName}`,
      `Requested options: quantity=${request.quantity}, size=${request.size}, stock=${request.paperStock}, color=${request.colorSpec}${request.finish ? `, finish=${request.finish}` : ""}${request.turnaround ? `, turnaround=${request.turnaround}` : ""}.`,
      `Current URL: ${pageUrl}`,
      `Current title: ${pageTitle}`,
      "Determine whether current page is the requested target product configurator.",
      "If not on target, set onTargetProduct=false and propose a single next action to get to target product page via site navigation.",
      "If on target, check whether a numeric price is visible. If price is missing, propose one next action to move toward a visible numeric price while staying on this product page.",
      "Never propose actions that use account/login/cart/custom quote/global search unless explicitly required.",
      "Select summary:",
      JSON.stringify(snapshot.selectSummary),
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

  return callNanoGptJsonSchema<RequestedConfigMatch>({
    prompt: [
      "Determine whether the currently displayed priced configuration matches the requested quote configuration.",
      `Requested: productType=${request.productType}, quantity=${request.quantity}, size=${request.size}, stock=${request.paperStock}, color=${request.colorSpec}${request.finish ? `, finish=${request.finish}` : ""}${request.turnaround ? `, turnaround=${request.turnaround}` : ""}.`,
      `Current URL: ${pageUrl}`,
      `Current title: ${pageTitle}`,
      `Extracted summary: ${JSON.stringify(extracted)}`,
      "Match should be true only when quantity, size, and color/sides match requested values, and stock is either exact or closest available substitute when exact stock is not offered.",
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

  const assessment = await callNanoGptJsonSchema<{ isConfigurator: boolean }>({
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

  return callNanoGptJsonSchema<ExtractedQuote>({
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
  intent: { categoryName: string; productName: string }
): Promise<{ matches: boolean; detectedProduct: string; evidence: string }> {
  const pageUrl = session.page.url();
  const pageTitle = await session.page.title().catch(() => "");
  const pageText = await session.page.evaluate(() => (document.body?.innerText ?? "").replace(/\s+/g, " ").trim());

  return callNanoGptJsonSchema<{ matches: boolean; detectedProduct: string; evidence: string }>({
    prompt: [
      `Target product should be ${intent.productName} under ${intent.categoryName}.`,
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

async function callNanoGptJsonSchema<T>(args: {
  prompt: string;
  schema: Record<string, unknown>;
}): Promise<T> {
  const apiKey = process.env.NANO_GPT_API_KEY ?? process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("Missing NANO_GPT_API_KEY for external parsing fallback");
  }

  const baseUrl = process.env.NANO_GPT_BASE_URL ?? "https://nano-gpt.com/api/v1";
  const configuredModel = process.env.STAGEHAND_MODEL ?? "openai/moonshotai/kimi-k2-instruct";
  const model = stripOpenAiPrefix(configuredModel);

  const response = await fetch(`${baseUrl}/responses`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      input: args.prompt,
      text: {
        format: {
          type: "json_schema",
          name: "quote_extraction",
          schema: args.schema
        }
      }
    })
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Nano-gpt fallback request failed (${response.status}): ${body.slice(0, 400)}`);
  }

  const payload = (await response.json()) as {
    output?: Array<{
      content?: Array<{ type?: string; text?: string }>;
    }>;
  };

  const text = payload.output?.[0]?.content?.find((item) => item.type === "output_text")?.text ?? "";
  if (!text) {
    throw new Error("Nano-gpt fallback returned empty output_text");
  }

  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new Error(`Nano-gpt fallback returned non-JSON output: ${asErrorMessage(error)}`);
  }
}

function stripOpenAiPrefix(model: string): string {
  if (!model.startsWith("openai/")) {
    return model;
  }
  return model.slice("openai/".length);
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
