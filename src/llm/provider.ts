import type { StagehandProvider } from "../types.js";

export const DEFAULT_NANO_GPT_BASE_URL = "https://nano-gpt.com/api/v1";
export const DEFAULT_CEREBRAS_BASE_URL = "https://api.cerebras.ai/v1";
export const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";
export const DEFAULT_GOOGLE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
export const DEFAULT_XAI_BASE_URL = "https://api.x.ai/v1";
export const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com/v1";
export const DEFAULT_GROQ_BASE_URL = "https://api.groq.com/openai/v1";
export const DEFAULT_MISTRAL_BASE_URL = "https://api.mistral.ai/v1";
export const DEFAULT_TOGETHER_AI_BASE_URL = "https://api.together.xyz/v1";
export const DEFAULT_PERPLEXITY_BASE_URL = "https://api.perplexity.ai";
export const DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434/v1";
export const DEFAULT_STAGEHAND_MODEL = "openai/moonshotai/kimi-k2-instruct-0711";

export interface StagehandProviderConfig {
  provider: StagehandProvider;
  apiKey?: string;
  baseURL: string;
}

interface StagehandProviderDescriptor {
  id: StagehandProvider;
  aliases: readonly string[];
  apiKeyEnvNames: readonly string[];
  baseUrlEnvName?: string;
  defaultBaseURL?: string;
  modelPrefixesToStrip: readonly string[];
  requireBaseUrlFromEnv?: boolean;
  preserveModelPrefixForDirectApi?: boolean;
  ensureOpenAiPrefixForStagehand?: boolean;
}

const STAGEHAND_PROVIDER_DESCRIPTORS: readonly StagehandProviderDescriptor[] = [
  {
    id: "nano-gpt",
    aliases: ["nanogpt", "nano_gpt"],
    apiKeyEnvNames: ["NANO_GPT_API_KEY", "OPENAI_API_KEY"],
    baseUrlEnvName: "NANO_GPT_BASE_URL",
    defaultBaseURL: DEFAULT_NANO_GPT_BASE_URL,
    modelPrefixesToStrip: ["openai/"],
    ensureOpenAiPrefixForStagehand: true
  },
  {
    id: "synthetic.new",
    aliases: ["synthetic-new", "synthetic_new"],
    apiKeyEnvNames: ["SYNTHETIC_NEW_API_KEY"],
    baseUrlEnvName: "SYNTHETIC_NEW_BASE_URL",
    modelPrefixesToStrip: ["openai/"],
    requireBaseUrlFromEnv: true,
    ensureOpenAiPrefixForStagehand: true
  },
  {
    id: "openrouter",
    aliases: ["open-router", "open_router"],
    apiKeyEnvNames: ["OPENROUTER_API_KEY"],
    baseUrlEnvName: "OPENROUTER_BASE_URL",
    defaultBaseURL: DEFAULT_OPENROUTER_BASE_URL,
    modelPrefixesToStrip: [],
    preserveModelPrefixForDirectApi: true,
    ensureOpenAiPrefixForStagehand: true
  },
  {
    id: "openai",
    aliases: ["open-ai"],
    apiKeyEnvNames: ["OPENAI_API_KEY"],
    baseUrlEnvName: "OPENAI_BASE_URL",
    defaultBaseURL: DEFAULT_OPENAI_BASE_URL,
    modelPrefixesToStrip: ["openai/"]
  },
  {
    id: "anthropic",
    aliases: ["claude"],
    apiKeyEnvNames: ["ANTHROPIC_API_KEY"],
    baseUrlEnvName: "ANTHROPIC_BASE_URL",
    defaultBaseURL: DEFAULT_ANTHROPIC_BASE_URL,
    modelPrefixesToStrip: ["anthropic/", "claude/", "openai/"]
  },
  {
    id: "google",
    aliases: ["gemini", "google-ai-studio", "google_ai_studio"],
    apiKeyEnvNames: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY"],
    baseUrlEnvName: "GOOGLE_BASE_URL",
    defaultBaseURL: DEFAULT_GOOGLE_BASE_URL,
    modelPrefixesToStrip: ["google/", "gemini/", "openai/"]
  },
  {
    id: "xai",
    aliases: ["x.ai", "grok"],
    apiKeyEnvNames: ["XAI_API_KEY"],
    baseUrlEnvName: "XAI_BASE_URL",
    defaultBaseURL: DEFAULT_XAI_BASE_URL,
    modelPrefixesToStrip: ["xai/", "grok/", "openai/"]
  },
  {
    id: "deepseek",
    aliases: [],
    apiKeyEnvNames: ["DEEPSEEK_API_KEY"],
    baseUrlEnvName: "DEEPSEEK_BASE_URL",
    defaultBaseURL: DEFAULT_DEEPSEEK_BASE_URL,
    modelPrefixesToStrip: ["deepseek/", "openai/"]
  },
  {
    id: "groq",
    aliases: [],
    apiKeyEnvNames: ["GROQ_API_KEY"],
    baseUrlEnvName: "GROQ_BASE_URL",
    defaultBaseURL: DEFAULT_GROQ_BASE_URL,
    modelPrefixesToStrip: ["groq/", "openai/"]
  },
  {
    id: "mistral",
    aliases: [],
    apiKeyEnvNames: ["MISTRAL_API_KEY"],
    baseUrlEnvName: "MISTRAL_BASE_URL",
    defaultBaseURL: DEFAULT_MISTRAL_BASE_URL,
    modelPrefixesToStrip: ["mistral/", "openai/"]
  },
  {
    id: "togetherai",
    aliases: ["together", "together-ai", "together_ai"],
    apiKeyEnvNames: ["TOGETHER_AI_API_KEY"],
    baseUrlEnvName: "TOGETHER_AI_BASE_URL",
    defaultBaseURL: DEFAULT_TOGETHER_AI_BASE_URL,
    modelPrefixesToStrip: ["togetherai/", "together/", "openai/"]
  },
  {
    id: "perplexity",
    aliases: [],
    apiKeyEnvNames: ["PERPLEXITY_API_KEY"],
    baseUrlEnvName: "PERPLEXITY_BASE_URL",
    defaultBaseURL: DEFAULT_PERPLEXITY_BASE_URL,
    modelPrefixesToStrip: ["perplexity/", "openai/"]
  },
  {
    id: "cerebras",
    aliases: ["cerebras-ai", "cerebras_ai", "cerebrasai"],
    apiKeyEnvNames: ["CEREBRAS_API_KEY"],
    baseUrlEnvName: "CEREBRAS_BASE_URL",
    defaultBaseURL: DEFAULT_CEREBRAS_BASE_URL,
    modelPrefixesToStrip: ["cerebras/", "openai/"]
  },
  {
    id: "azure",
    aliases: ["azure-openai", "azure_openai"],
    apiKeyEnvNames: ["AZURE_API_KEY", "AZURE_OPENAI_API_KEY"],
    baseUrlEnvName: "AZURE_BASE_URL",
    modelPrefixesToStrip: ["azure/", "openai/"],
    requireBaseUrlFromEnv: true
  },
  {
    id: "ollama",
    aliases: [],
    apiKeyEnvNames: [],
    baseUrlEnvName: "OLLAMA_BASE_URL",
    defaultBaseURL: DEFAULT_OLLAMA_BASE_URL,
    modelPrefixesToStrip: ["ollama/", "openai/"]
  }
];

const SUPPORTED_STAGEHAND_PROVIDERS: readonly StagehandProvider[] = STAGEHAND_PROVIDER_DESCRIPTORS.map(
  (descriptor) => descriptor.id
);
const DEFAULT_MODEL_BY_PROVIDER: Record<StagehandProvider, string> = {
  "nano-gpt": DEFAULT_STAGEHAND_MODEL,
  "synthetic.new": DEFAULT_STAGEHAND_MODEL,
  openrouter: "openai/gpt-4o-mini",
  openai: "openai/gpt-4o-mini",
  anthropic: "anthropic/claude-sonnet-4-5",
  google: "google/gemini-2.5-flash",
  xai: "xai/grok-4-fast-reasoning",
  deepseek: "deepseek/deepseek-chat",
  groq: "groq/llama-3.1-8b-instant",
  mistral: "mistral/codestral-2508",
  togetherai: "togetherai/Qwen/Qwen3-235B-A22B-Instruct-2507-tput",
  perplexity: "perplexity/sonar-reasoning",
  cerebras: "cerebras/llama-4-scout",
  azure: "azure/gpt-5",
  ollama: "ollama/llama3.2"
};
const MODEL_PREFIX_TOKENS = new Set(
  [
    ...SUPPORTED_STAGEHAND_PROVIDERS,
    "claude",
    "gemini",
    "grok",
    "openai",
    "together"
  ].map((value) => value.toLowerCase())
);

export function listSupportedStagehandProviders(): readonly StagehandProvider[] {
  return SUPPORTED_STAGEHAND_PROVIDERS;
}

export function defaultModelForStagehandProvider(provider: StagehandProvider): string {
  return DEFAULT_MODEL_BY_PROVIDER[provider] ?? DEFAULT_STAGEHAND_MODEL;
}

export function resolveConfiguredStagehandModel(provider: StagehandProvider): string {
  const configured = process.env.STAGEHAND_MODEL?.trim();
  return configured || defaultModelForStagehandProvider(provider);
}

export function parseStagehandProvider(value: string | undefined): StagehandProvider | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }

  for (const descriptor of STAGEHAND_PROVIDER_DESCRIPTORS) {
    if (normalized === descriptor.id || descriptor.aliases.includes(normalized)) {
      return descriptor.id;
    }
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
      `Invalid STAGEHAND_PROVIDER value: ${raw}. Use ${formatProviderListForError()}.`
    );
  }

  return "nano-gpt";
}

export function resolveConfiguredStagehandProvider(): StagehandProvider {
  return resolveStagehandProvider(process.env.STAGEHAND_PROVIDER);
}

export function hasStagehandProviderCredentials(provider: StagehandProvider): boolean {
  const descriptor = getProviderDescriptor(provider);
  const hasApiKey =
    descriptor.apiKeyEnvNames.length === 0 ||
    descriptor.apiKeyEnvNames.some((envName) => Boolean(process.env[envName]?.trim()));
  if (!hasApiKey) {
    return false;
  }

  if (descriptor.requireBaseUrlFromEnv) {
    const envName = descriptor.baseUrlEnvName;
    return Boolean(envName && process.env[envName]?.trim());
  }

  return true;
}

export function resolveStagehandProviderConfig(provider: StagehandProvider): StagehandProviderConfig {
  const descriptor = getProviderDescriptor(provider);
  const apiKey = resolveApiKeyOrThrow(descriptor);
  const baseURL = resolveBaseUrlOrThrow(descriptor);

  return {
    provider,
    apiKey,
    baseURL
  };
}

export function normalizeModelForDirectApi(provider: StagehandProvider, modelName: string): string {
  const trimmed = modelName.trim();
  if (!trimmed) {
    return "";
  }

  const descriptor = getProviderDescriptor(provider);
  if (descriptor.preserveModelPrefixForDirectApi) {
    return trimmed;
  }

  return stripModelPrefix(trimmed, descriptor.modelPrefixesToStrip);
}

export function normalizeModelForStagehandTransport(provider: StagehandProvider, modelName: string): string {
  const trimmed = modelName.trim();
  if (!trimmed) {
    return DEFAULT_STAGEHAND_MODEL;
  }

  const descriptor = getProviderDescriptor(provider);
  if (descriptor.ensureOpenAiPrefixForStagehand) {
    return hasKnownModelPrefix(trimmed) ? trimmed : `openai/${trimmed}`;
  }

  return normalizeModelForDirectApi(provider, trimmed);
}

export function buildOpenAiCompatHeaders(apiKey: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json"
  };
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

export function isJsonSchemaUnsupportedError(statusCode: number, responseBody: string): boolean {
  if (statusCode < 400 || statusCode >= 500) {
    return false;
  }

  const normalized = responseBody.toLowerCase();
  return (
    normalized.includes("response_format") ||
    normalized.includes("json_schema") ||
    normalized.includes("structured output") ||
    normalized.includes("strict json") ||
    (normalized.includes("not support") && normalized.includes("json"))
  );
}

function getProviderDescriptor(provider: StagehandProvider): StagehandProviderDescriptor {
  const descriptor = STAGEHAND_PROVIDER_DESCRIPTORS.find((item) => item.id === provider);
  if (!descriptor) {
    throw new Error(`Unsupported provider: ${provider}`);
  }
  return descriptor;
}

function formatProviderListForError(): string {
  return STAGEHAND_PROVIDER_DESCRIPTORS.map((descriptor) => `"${descriptor.id}"`).join(", ");
}

function resolveApiKeyOrThrow(descriptor: StagehandProviderDescriptor): string | undefined {
  if (descriptor.apiKeyEnvNames.length === 0) {
    return undefined;
  }

  for (const envName of descriptor.apiKeyEnvNames) {
    const value = process.env[envName]?.trim();
    if (value) {
      return value;
    }
  }

  const envList = descriptor.apiKeyEnvNames.join(" or ");
  throw new Error(`Set ${envList} when STAGEHAND_PROVIDER is ${descriptor.id}`);
}

function resolveBaseUrlOrThrow(descriptor: StagehandProviderDescriptor): string {
  const configured = descriptor.baseUrlEnvName ? process.env[descriptor.baseUrlEnvName]?.trim() : undefined;
  if (configured) {
    return configured.replace(/\/+$/, "");
  }

  if (descriptor.defaultBaseURL) {
    return descriptor.defaultBaseURL;
  }

  if (descriptor.baseUrlEnvName) {
    throw new Error(`Set ${descriptor.baseUrlEnvName} when STAGEHAND_PROVIDER is ${descriptor.id}`);
  }

  throw new Error(`No base URL is configured for STAGEHAND_PROVIDER=${descriptor.id}`);
}

function stripModelPrefix(modelName: string, prefixes: readonly string[]): string {
  const lowered = modelName.toLowerCase();
  for (const prefix of prefixes) {
    if (lowered.startsWith(prefix)) {
      return modelName.slice(prefix.length);
    }
  }
  return modelName;
}

function hasKnownModelPrefix(modelName: string): boolean {
  const token = modelName.split("/")[0]?.toLowerCase();
  return Boolean(token && MODEL_PREFIX_TOKENS.has(token));
}
