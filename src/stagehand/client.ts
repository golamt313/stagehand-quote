import { asErrorMessage } from "../utils.js";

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

export interface StagehandSession {
  page: StagehandPageLike;
  history(): Promise<unknown[]>;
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
    act(instruction: string, options?: { page?: StagehandPageLike; timeout?: number }): Promise<unknown>;
    extract(instruction: string, options?: { page?: StagehandPageLike; timeout?: number }): Promise<unknown>;
    history: Promise<readonly unknown[]>;
    close(): Promise<void>;
  };
}

export async function createStagehandSession(): Promise<StagehandSession> {
  const apiKey = process.env.NANO_GPT_API_KEY ?? process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("Set NANO_GPT_API_KEY (or OPENAI_API_KEY) for Stagehand AI actions");
  }

  let Stagehand: StagehandCtor;
  try {
    const mod = await import("@browserbasehq/stagehand");
    Stagehand = mod.Stagehand as unknown as StagehandCtor;
  } catch (error) {
    throw new Error(`Could not load Stagehand package: ${asErrorMessage(error)}`);
  }

  const requestedModelName = process.env.STAGEHAND_MODEL ?? "openai/moonshotai/kimi-k2-instruct";
  const baseURL = process.env.NANO_GPT_BASE_URL ?? "https://nano-gpt.com/api/v1";
  const modelName = normalizeModelNameForOpenAICompatible(requestedModelName);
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
        return stagehand.act(instruction, { page });
      },
      extract: async <T>(instruction: string) => {
        const page = await getPage();
        return (await stagehand.extract(instruction, { page })) as T;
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
    close: () => stagehand.close()
  };
}

function normalizeModelNameForOpenAICompatible(modelName: string): string {
  const trimmed = modelName.trim();
  if (!trimmed) {
    return "openai/moonshotai/kimi-k2-instruct";
  }

  if (trimmed.startsWith("openai/")) {
    return trimmed;
  }

  return `openai/${trimmed}`;
}

function normalizeVerboseLevel(value: string | undefined): 0 | 1 | 2 {
  const parsed = Number.parseInt(value ?? "0", 10);
  if (parsed === 1 || parsed === 2) {
    return parsed;
  }
  return 0;
}
