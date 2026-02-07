import path from "node:path";
import { AppConfig } from "./types.js";

export const config: AppConfig = {
  artifactsRoot: path.resolve(process.cwd(), "artifacts"),
  retryPolicy: {
    maxAttempts: Number(process.env.QUOTE_MAX_ATTEMPTS ?? 2),
    delayMs: Number(process.env.QUOTE_RETRY_DELAY_MS ?? 2500),
    stepTimeoutMs: Number(process.env.QUOTE_STEP_TIMEOUT_MS ?? 45000)
  },
  defaultVendors: ["allprocolor"]
};
