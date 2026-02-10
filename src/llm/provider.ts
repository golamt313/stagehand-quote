import type { StagehandProvider } from "../types.js";

export const DEFAULT_NANO_GPT_BASE_URL = "https://nano-gpt.com/api/v1";
export const DEFAULT_CEREBRAS_BASE_URL = "https://api.cerebras.ai/v1";
export const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export interface StagehandProviderConfig {
  provider: StagehandProvider;
  apiKey: string;
  baseURL: string;
}

export function parseStagehandProvider(value: string | undefined): StagehandProvider | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }

  if (normalized === "nano-gpt" || normalized === "nanogpt" || normalized === "nano_gpt") {
    return "nano-gpt";
  }

  if (
    normalized === "synthetic.new" ||
    normalized === "synthetic-new" ||
    normalized === "synthetic_new"
  ) {
    return "synthetic.new";
  }

  if (
    normalized === "cerebras" ||
    normalized === "cerebras-ai" ||
    normalized === "cerebras_ai" ||
    normalized === "cerebrasai"
  ) {
    return "cerebras";
  }

  if (
    normalized === "openrouter" ||
    normalized === "open-router" ||
    normalized === "open_router"
  ) {
    return "openrouter";
  }

  return undefined;
}

export function resolveStagehandProvider(value: string | undefined): StagehandProvider {
  const parsed = parseStagehandProvider(value);
  if (parsed) {
    return parsed;
  }

  const raw = value?.trim();
  if (raw) {
    throw new Error(
      `Invalid STAGEHAND_PROVIDER value: ${raw}. Use \"nano-gpt\", \"synthetic.new\", \"cerebras\", or \"openrouter\".`
    );
  }

  return "nano-gpt";
}

export function resolveConfiguredStagehandProvider(): StagehandProvider {
  return resolveStagehandProvider(process.env.STAGEHAND_PROVIDER);
}

export function hasStagehandProviderCredentials(provider: StagehandProvider): boolean {
  if (provider === "nano-gpt") {
    return Boolean((process.env.NANO_GPT_API_KEY ?? process.env.OPENAI_API_KEY)?.trim());
  }

  if (provider === "synthetic.new") {
    return Boolean(process.env.SYNTHETIC_NEW_API_KEY?.trim() && process.env.SYNTHETIC_NEW_BASE_URL?.trim());
  }

  if (provider === "cerebras") {
    return Boolean(process.env.CEREBRAS_API_KEY?.trim());
  }

  return Boolean(process.env.OPENROUTER_API_KEY?.trim());
}

export function resolveStagehandProviderConfig(provider: StagehandProvider): StagehandProviderConfig {
  if (provider === "nano-gpt") {
    const apiKey = (process.env.NANO_GPT_API_KEY ?? process.env.OPENAI_API_KEY)?.trim();
    if (!apiKey) {
      throw new Error(
        "Set NANO_GPT_API_KEY (or OPENAI_API_KEY) when STAGEHAND_PROVIDER is nano-gpt"
      );
    }

    const baseURL = process.env.NANO_GPT_BASE_URL?.trim() || DEFAULT_NANO_GPT_BASE_URL;
    return {
      provider,
      apiKey,
      baseURL
    };
  }

  if (provider === "synthetic.new") {
    const apiKey = process.env.SYNTHETIC_NEW_API_KEY?.trim();
    if (!apiKey) {
      throw new Error("Set SYNTHETIC_NEW_API_KEY when STAGEHAND_PROVIDER is synthetic.new");
    }

    const baseURL = process.env.SYNTHETIC_NEW_BASE_URL?.trim();
    if (!baseURL) {
      throw new Error("Set SYNTHETIC_NEW_BASE_URL when STAGEHAND_PROVIDER is synthetic.new");
    }

    return {
      provider,
      apiKey,
      baseURL
    };
  }

  if (provider === "cerebras") {
    const apiKey = process.env.CEREBRAS_API_KEY?.trim();
    if (!apiKey) {
      throw new Error("Set CEREBRAS_API_KEY when STAGEHAND_PROVIDER is cerebras");
    }

    const baseURL = process.env.CEREBRAS_BASE_URL?.trim() || DEFAULT_CEREBRAS_BASE_URL;

    return {
      provider,
      apiKey,
      baseURL
    };
  }

  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("Set OPENROUTER_API_KEY when STAGEHAND_PROVIDER is openrouter");
  }

  const baseURL = process.env.OPENROUTER_BASE_URL?.trim() || DEFAULT_OPENROUTER_BASE_URL;

  return {
    provider,
    apiKey,
    baseURL
  };
}
