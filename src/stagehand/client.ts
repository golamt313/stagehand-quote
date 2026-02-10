import { asErrorMessage } from "../utils.js";
import {
  resolveConfiguredStagehandProvider,
  resolveStagehandProviderConfig
} from "../llm/provider.js";

export interface StagehandPageLike {
  goto(url: string): Promise<void>;
  act(instruction: string): Promise<unknown>;
  extract<T>(instruction: string): Promise<T>;
  title(): Promise<string>;
  url(): string;
  screenshot(options: { path: string; fullPage?: boolean }): Promise<void>;
  evaluate<R, Arg = unknown>(pageFunction: (arg: Arg) => R, arg?: Arg): Promise<R>;
  content(): Promise<string>;
}

export interface StagehandMetricsSnapshot {
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalReasoningTokens: number;
  totalCachedInputTokens: number;
  totalInferenceTimeMs: number;
}

export interface StagehandSession {
  page: StagehandPageLike;
  history(): Promise<unknown[]>;
  metrics(): Promise<StagehandMetricsSnapshot>;
  close(): Promise<void>;
}

interface StagehandCtor {
  new (options: Record<string, unknown>): {
    init(): Promise<void>;
    context: {
      activePage(): StagehandPageLike | undefined;
      awaitActivePage(timeoutMs?: number): Promise<StagehandPageLike>;
      newPage(url?: string): Promise<StagehandPageLike>;
    };
    act(instruction: string, options?: StagehandCallOptions): Promise<unknown>;
    extract(instruction: string, options?: StagehandCallOptions): Promise<unknown>;
    history: Promise<readonly unknown[]>;
    metrics: Promise<unknown>;
    close(): Promise<void>;
  };
}

interface StagehandModelConfiguration {
  provider?: string;
  modelName: string;
  apiKey?: string;
  baseURL?: string;
}

interface StagehandCallOptions {
  page?: StagehandPageLike;
  timeout?: number;
  model?: string | StagehandModelConfiguration;
}

export async function createStagehandSession(): Promise<StagehandSession> {
  const stagehandProvider = resolveConfiguredStagehandProvider();
  const { apiKey, baseURL } = resolveStagehandProviderConfig(stagehandProvider);

  let Stagehand: StagehandCtor;
  try {
    const mod = await import("@browserbasehq/stagehand");
    Stagehand = mod.Stagehand as unknown as StagehandCtor;
  } catch (error) {
    throw new Error(`Could not load Stagehand package: ${asErrorMessage(error)}`);
  }

  const requestedModelName = process.env.STAGEHAND_MODEL ?? "openai/moonshotai/kimi-k2-instruct-0711";
  const fallbackRequestedModelName =
    process.env.STAGEHAND_JSON_FALLBACK_MODEL ?? requestedModelName;
  const modelName = normalizeModelNameForOpenAICompatible(requestedModelName);
  const fallbackModelName = normalizeModelNameForOpenAICompatible(fallbackRequestedModelName);
  const verbose = normalizeVerboseLevel(process.env.STAGEHAND_VERBOSE);
  const internalLogsEnabled = Number(process.env.STAGEHAND_INTERNAL_LOGS ?? 0) > 0;
  const stagehandLogger = internalLogsEnabled
    ? (line: { level?: number; message: string }) => {
        const level = line.level ?? 1;
        if (level <= 1) {
          process.stderr.write(`[stagehand] ${line.message}\n`);
        }
      }
    : () => undefined;

  const stagehand = new Stagehand({
    env: "LOCAL",
    model: {
      provider: "openai",
      modelName,
      apiKey,
      baseURL
    },
    verbose,
    disablePino: true,
    logger: stagehandLogger,
    localBrowserLaunchOptions: {
      headless: Number(process.env.STAGEHAND_HEADLESS ?? 0) > 0
    }
  });

  await stagehand.init();

  const jsonFallbackModel =
    fallbackModelName !== modelName
      ? {
          provider: "openai",
          modelName: fallbackModelName,
          apiKey,
          baseURL
        }
      : undefined;
  let loggedJsonFallback = false;

  const runWithJsonFallback = async <T>(
    actionLabel: "act" | "extract",
    run: (options?: StagehandCallOptions) => Promise<T>,
    baseOptions: StagehandCallOptions
  ): Promise<T> => {
    try {
      return await run(baseOptions);
    } catch (error) {
      if (!jsonFallbackModel || !isInvalidJsonResponseError(error)) {
        throw error;
      }

      if (!loggedJsonFallback) {
        process.stderr.write(
          `[stagehand] ${actionLabel} received invalid JSON from ${modelName}; retrying with ${fallbackModelName}\n`
        );
        loggedJsonFallback = true;
      }

      return run({
        ...baseOptions,
        model: jsonFallbackModel
      });
    }
  };

  const getPage = async (): Promise<StagehandPageLike> => {
    return (
      stagehand.context.activePage() ??
      (await stagehand.context.awaitActivePage(5000).catch(async () => stagehand.context.newPage()))
    );
  };

  return {
    page: {
      goto: async (url: string) => {
        const page = await getPage();
        await page.goto(url);
      },
      act: async (instruction: string) => {
        const page = await getPage();
        return runWithJsonFallback("act", (options) => stagehand.act(instruction, options), { page });
      },
      extract: async <T>(instruction: string) => {
        const page = await getPage();
        return (await runWithJsonFallback(
          "extract",
          (options) => stagehand.extract(instruction, options),
          { page }
        )) as T;
      },
      title: async () => {
        const page = await getPage();
        return page.title();
      },
      url: () => {
        const page = stagehand.context.activePage();
        return page ? page.url() : "";
      },
      screenshot: async (options: { path: string; fullPage?: boolean }) => {
        const page = await getPage();
        await page.screenshot(options);
      },
      evaluate: async <R, Arg = unknown>(pageFunction: (arg: Arg) => R, arg?: Arg) => {
        const page = await getPage();
        return page.evaluate(pageFunction, arg);
      },
      content: async () => {
        const page = await getPage();
        return page.evaluate(() => document.documentElement.outerHTML);
      }
    },
    history: async () => Array.from(await stagehand.history),
    metrics: async () => normalizeStagehandMetrics(await stagehand.metrics),
    close: () => stagehand.close()
  };
}

function normalizeStagehandMetrics(value: unknown): StagehandMetricsSnapshot {
  const metrics = value as Partial<Record<string, unknown>>;

  return {
    totalPromptTokens: toNumber(metrics.totalPromptTokens),
    totalCompletionTokens: toNumber(metrics.totalCompletionTokens),
    totalReasoningTokens: toNumber(metrics.totalReasoningTokens),
    totalCachedInputTokens: toNumber(metrics.totalCachedInputTokens),
    totalInferenceTimeMs: toNumber(metrics.totalInferenceTimeMs)
  };
}

function toNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function normalizeModelNameForOpenAICompatible(modelName: string): string {
  const trimmed = modelName.trim();
  if (!trimmed) {
    return "openai/moonshotai/kimi-k2-instruct-0711";
  }

  if (trimmed.startsWith("openai/")) {
    return trimmed;
  }

  if (isAiSdkProviderPrefixed(trimmed)) {
    return trimmed;
  }

  return `openai/${trimmed}`;
}

function isAiSdkProviderPrefixed(modelName: string): boolean {
  const provider = modelName.split("/")[0]?.toLowerCase();
  if (!provider) {
    return false;
  }

  return new Set([
    "openai",
    "anthropic",
    "cerebras",
    "google",
    "mistral",
    "groq",
    "openrouter",
    "together",
    "deepseek",
    "xai",
    "fireworks",
    "azure"
  ]).has(provider);
}

function normalizeVerboseLevel(value: string | undefined): 0 | 1 | 2 {
  const parsed = Number.parseInt(value ?? "0", 10);
  if (parsed === 1 || parsed === 2) {
    return parsed;
  }
  return 0;
}

function isInvalidJsonResponseError(error: unknown): boolean {
  const message = asErrorMessage(error).toLowerCase();
  return (
    message.includes("invalid json response") ||
    message.includes("non-json") ||
    message.includes("json parse")
  );
}
