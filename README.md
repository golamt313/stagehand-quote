# stagehand-quote

`stagehand-quote` is a local-first TypeScript CLI for collecting print quotes from live vendor configurators using Stagehand + LLM reasoning.

It is designed for real quote operations where product options are messy, labels change, and strict matching matters.

## What this is

This project gives you a reproducible quote workflow that can run in guided mode or from natural language.

- It turns a quote intent (for example, quantity, size, stock, color, turnaround) into a structured request.
- It routes to the correct product configurator page and applies options.
- It extracts pricing and configuration details into structured JSON.
- It supports strict and permissive matching modes.
- It saves full run artifacts locally so every run is inspectable.

Current default vendor flow is `allprocolor`.

## Why it is useful

- Works from the terminal with local artifacts, not a black-box hosted dashboard.
- Handles ambiguity with interactive clarifications (including strict reruns when needed).
- Supports Stagehand first-class providers plus custom OpenAI-compatible routers (`openai`, `anthropic`/Claude, `google`/Gemini, `xai`/Grok, `deepseek`, `groq`, `mistral`, `togetherai`, `perplexity`, `cerebras`, `azure`, `ollama`, `openrouter`, `nano-gpt`, `synthetic.new`).
- Produces machine-readable outputs for QA, audits, and regression tracking.

## How to run

### 1) Prerequisites

- Node.js 20+
- npm
- API key for at least one supported provider

### 2) Install dependencies

```bash
npm install
```

### 3) Configure environment

Create a local `.env` from `.env.example` and fill in credentials.

macOS/Linux:

```bash
cp .env.example .env
```

PowerShell:

```powershell
Copy-Item .env.example .env
```

Core provider settings:

- `STAGEHAND_PROVIDER=nano-gpt|synthetic.new|openrouter|openai|anthropic|google|xai|deepseek|groq|mistral|togetherai|perplexity|cerebras|azure|ollama`
- `STAGEHAND_MODEL=...`
- `STAGEHAND_JSON_FALLBACK_MODEL=...` (optional, used if act/extract returns invalid JSON)

Aliases also work for convenience: `claude` -> `anthropic`, `gemini` -> `google`, `grok` -> `xai`.
Model IDs can be passed in `provider/model` form; the CLI normalizes them per provider endpoint where needed.

Provider credentials:

- `nano-gpt`: `NANO_GPT_API_KEY` (`NANO_GPT_BASE_URL` optional override)
- `synthetic.new`: `SYNTHETIC_NEW_API_KEY` + `SYNTHETIC_NEW_BASE_URL`
- `openrouter`: `OPENROUTER_API_KEY` (`OPENROUTER_BASE_URL` optional override)
- `openai`: `OPENAI_API_KEY` (`OPENAI_BASE_URL` optional override)
- `anthropic` (Claude): `ANTHROPIC_API_KEY` (`ANTHROPIC_BASE_URL` optional override)
- `google` (Gemini): `GOOGLE_GENERATIVE_AI_API_KEY` or `GEMINI_API_KEY` (`GOOGLE_BASE_URL` optional override)
- `xai` (Grok): `XAI_API_KEY` (`XAI_BASE_URL` optional override)
- `deepseek`: `DEEPSEEK_API_KEY` (`DEEPSEEK_BASE_URL` optional override)
- `groq`: `GROQ_API_KEY` (`GROQ_BASE_URL` optional override)
- `mistral`: `MISTRAL_API_KEY` (`MISTRAL_BASE_URL` optional override)
- `togetherai`: `TOGETHER_AI_API_KEY` (`TOGETHER_AI_BASE_URL` optional override)
- `perplexity`: `PERPLEXITY_API_KEY` (`PERPLEXITY_BASE_URL` optional override)
- `cerebras`: `CEREBRAS_API_KEY` (`CEREBRAS_BASE_URL` optional override)
- `azure`: `AZURE_API_KEY` (or `AZURE_OPENAI_API_KEY`) + `AZURE_BASE_URL`
- `ollama`: no key required (`OLLAMA_BASE_URL` optional override)

Optional AllProColor login recovery:

- `ALLPROCOLOR_EMAIL`
- `ALLPROCOLOR_PASSWORD`
- `ALLPROCOLOR_AI_MODAL_DISMISS=0|1`

### 4) Start the CLI

Interactive guided mode:

```bash
npm start
```

`npm start` runs build first (`prestart`), then executes the CLI.

### 5) Common run examples

Default non-interactive quote:

```bash
npm start -- --default
```

Natural-language quote:

```bash
npm start -- --query "2500 door hanger 4.25 x 11 14pt gloss 4/4"
```

Permissive mode (accept closest available options):

```bash
npm start -- --query "brochure 1000 tri-fold 8.5x11" --mode permissive
```

Override provider and model per run:

```bash
npm start -- --provider openai --model gpt-5-mini --default
```

```bash
npm start -- --provider anthropic --model claude-sonnet-4-5 --query "1000 business cards 3.5x2"
```

```bash
npm start -- --provider google --model gemini-2.5-flash --query "2500 postcards 4x6"
```

```bash
npm start -- --provider xai --model grok-4-fast-reasoning --query "door hanger 4.25x11"
```

```bash
npm start -- --provider ollama --model llama3.2 --query "1000 flyers 8.5x11"
```

```bash
npm start -- --provider cerebras --model llama-3.3-70b --default
```

```bash
npm start -- --provider openrouter --model openai/gpt-4o-mini --query "1000 postcards 4x6"
```

Show CLI help:

```bash
npm start -- --help
```

If your npm version prints `Unknown cli config "--query"` warnings, run the built file directly instead:

```bash
npm run build
node dist/index.js --query "1000 business cards 3.5 x 2 16pt both sides economy shipping"
```

## Sample terminal run

This is a real strict-mode run where the first pass detected ambiguity, asked clarifications, reran, and returned a valid quote.

```text
PS C:\dev\ai\stagehand-quote> npm start -- --query "Client is requesting 1000 business cards..."
[ ]   0% allprocolor attempt 1/2 - Starting attempt 1/2
[~]  55% allprocolor attempt 1/2 - Configuring options and waiting for pricing
[x] 100% allprocolor attempt 1/2 - Quote failed

Configuration ambiguity detected.
Clarification 1/2: coating preference
Clarification 2/2: shipping/turnaround preference

Applying 2 clarification answers and rerunning strict mode (1/3)...
[ ]   0% allprocolor attempt 1/2 - Starting attempt 1/2
[~]  60% allprocolor attempt 1/2 - Applying next configurator action (1/6)
[x] 100% allprocolor attempt 1/2 - Quote succeeded

Quote run complete
Run ID: run-20260210-013731399
Artifacts: C:\dev\ai\stagehand-quote\artifacts\run-20260210-013731399

allprocolor | SUCCESS | price: USD 46.95 | turnaround: Economy February 11-16 | confidence: 0.85
```

## CLI options

- `--default` run the built-in default quote request
- `--query <text>` parse and run a natural-language quote request
- `--provider <id>` `nano-gpt | synthetic.new | openrouter | openai | anthropic | google | xai | deepseek | groq | mistral | togetherai | perplexity | cerebras | azure | ollama`
- `--model <model-id>` override model for this run
- `--mode <mode>` `strict | permissive`
- `--strict` shorthand for strict mode
- `--permissive` shorthand for permissive mode

## Match behavior

- `strict` (default): requires exact requested configuration; can trigger clarification prompts and up to three strict reruns.
- `permissive`: allows closest available substitutions.

You can also set a default via `QUOTE_MATCH_MODE=strict|permissive`.

## Run artifacts

Each run writes to `artifacts/<run-id>/`, including:

- `request.json`
- `report.json`
- `allprocolor/raw.json`
- `allprocolor/result.json`
- `allprocolor/attempt-<n>.png` (when available)

## Coverage sweep

Run a reusable product coverage suite (18 natural-language queries):

```bash
npm run sweep:products
```

Useful overrides:

```bash
COVERAGE_PROVIDER=nano-gpt COVERAGE_MODEL=openai/gpt-oss-120b COVERAGE_MODE=strict COVERAGE_DELAY_MS=5000 npm run sweep:products
```

```bash
COVERAGE_LIMIT=6 npm run sweep:products
```

Sweep output is written under `artifacts/model-sweeps/`.

## Notes

- If anti-bot pages or challenge flows appear, vendor status is marked `blocked`.
- Verbose internal Stagehand logs are off by default (`STAGEHAND_INTERNAL_LOGS=1` to enable).
- Progress heartbeat can be tuned with `QUOTE_PROGRESS_HEARTBEAT_MS`.
