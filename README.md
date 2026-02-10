# stagehand-quote

Local-first AI quote automation scaffold using Stagehand and TypeScript.

## What this includes

- Interactive CLI prompts for quote input, including natural-language normalization
- Canonical request/response contracts for vendor-neutral orchestration
- AllProColor adapter with AI-routed product resolution, AI-driven option application, and strict product-context validation
- Anti-bot default policy: mark vendor as blocked and continue
- Local artifacts for every run (`request.json`, per-vendor `raw.json`, `result.json`, and `report.json`)

## Quick start

1. Install dependencies:

```bash
npm install
```

2. Set environment variables (copy `.env.example` to `.env` and fill in provider credentials).

The app now auto-loads `.env` at startup.

If you prefer shell-only env vars in PowerShell, use:

```powershell
$env:NANO_GPT_API_KEY="your-key-here"
npm start
```

Optional AllProColor credentials can be set if you want automatic login recovery:

- `ALLPROCOLOR_EMAIL`
- `ALLPROCOLOR_PASSWORD`
- `ALLPROCOLOR_AI_MODAL_DISMISS=0` (default; set to `1` to let AI try closing unknown modals)

If these are not set, the bot continues without login and routes back to product pages.

Default LLM settings are preconfigured for nano-gpt (and can switch providers):

- `STAGEHAND_PROVIDER=nano-gpt`
- `NANO_GPT_API_KEY=...`
- `NANO_GPT_BASE_URL=https://nano-gpt.com/api/v1`
- `SYNTHETIC_NEW_API_KEY=...` (used when `STAGEHAND_PROVIDER=synthetic.new`)
- `SYNTHETIC_NEW_BASE_URL=...` (used when `STAGEHAND_PROVIDER=synthetic.new`)
- `CEREBRAS_API_KEY=...` (used when `STAGEHAND_PROVIDER=cerebras`)
- `CEREBRAS_BASE_URL=https://api.cerebras.ai/v1` (optional override when `STAGEHAND_PROVIDER=cerebras`)
- `OPENROUTER_API_KEY=...` (used when `STAGEHAND_PROVIDER=openrouter`)
- `OPENROUTER_BASE_URL=https://openrouter.ai/api/v1` (optional override when `STAGEHAND_PROVIDER=openrouter`)
- `STAGEHAND_MODEL=openai/moonshotai/kimi-k2-instruct-0711`
- `STAGEHAND_JSON_FALLBACK_MODEL=openai/moonshotai/kimi-k2-instruct-0711` (optional compatibility fallback for Stagehand act/extract)

Terminal logging behavior:

- Progress is shown as concise step lines with percent indicators.
- Verbose Stagehand JSON logs are hidden by default.
- Set `STAGEHAND_INTERNAL_LOGS=1` only if you want internal Stagehand logs for debugging.
- Configure heartbeat interval for in-progress lines with `QUOTE_PROGRESS_HEARTBEAT_MS` (default `4000`).
- Configure match policy with `QUOTE_MATCH_MODE` (`strict` by default, optional `permissive`).

Model IDs can be passed as plain IDs (for example `moonshotai/kimi-k2-instruct-0711` or `claude-haiku-4-5-20251001`) or with provider prefixes (for example `openai/...`, `anthropic/...`).

- For Stagehand transport compatibility, model IDs without a recognized provider prefix are normalized to `openai/<model-id>`.

Note: structured extraction/analysis uses strict JSON schema responses. If Stagehand `act`/`extract` receives invalid JSON from a model, we automatically retry with `STAGEHAND_JSON_FALLBACK_MODEL`.

3. Build and run:

```bash
npm run build
npm start
```

Run a non-interactive default quote (1000 business cards, 3.5 x 2, 16pt C2S, both sides, allprocolor only):

```bash
npm start -- --default
```

Run a natural-language quote request (auto-resolves product URL from product name/query):

```bash
npm start -- --query "2500 door hanger 4.25 x 11 14pt gloss 4/4"
```

Run in permissive mode (accept closest available options when exact option is unavailable):

```bash
npm start -- --query "brochure 1000 tri-fold 8.5x11" --mode permissive
```

In interactive terminals, strict-mode ambiguities can trigger AI-generated clarification questions and up to three automatic strict reruns after you answer them.

Override model per run by passing a model ID:

```bash
npm start -- --default --model moonshotai/kimi-k2-instruct-0711
```

Override provider per run:

```bash
npm start -- --provider synthetic.new --model my-model-id
```

```bash
npm start -- --provider cerebras --model llama-3.3-70b
```

```bash
npm start -- --provider openrouter --model openai/gpt-4o-mini
```

Equivalent order that also works:

```bash
npm start -- --model moonshotai/kimi-k2-instruct-0711 --default
```

You can also use npm shorthand without the extra `--` separator:

```bash
npm start --model minimax/minimax-m2.1
```

Note: some npm versions print a warning for this shorthand. The most stable form is still:

```bash
npm start -- --model minimax/minimax-m2.1
```

If you mix shorthand and script args (for example `npm start --model moonshotai/kimi-k2-instruct-0711 -- --default`), npm may not forward `--default` as a raw CLI arg. The app now also honors npm config flags like `npm_config_default=true` so default mode still applies.

You can also pass full provider-form model IDs:

```bash
npm start -- --default --model openai/moonshotai/kimi-k2-instruct-0711
```

Note: model IDs without a recognized provider prefix are normalized to `openai/<model-id>` for Stagehand transport compatibility.

Run product coverage sweeps (18 unique natural-language queries across popular print products):

```bash
npm run sweep:products
```

Useful sweep overrides:

```bash
COVERAGE_PROVIDER=nano-gpt COVERAGE_MODEL=openai/gpt-oss-120b COVERAGE_MODE=strict COVERAGE_DELAY_MS=5000 npm run sweep:products
```

```bash
COVERAGE_LIMIT=6 npm run sweep:products
```

Interactive guided mode (`npm start`) supports these product prompt flows on AllProColor:

- Business Cards
- Postcards
- Brochures
- Flyers
- Door Hanger
- Calendar

In guided mode, the CLI now discovers live configurator controls from selected vendors first, builds a union option schema, and then prompts you using those discovered options (instead of static hardcoded product option lists).

## Run output

Each run writes artifacts to:

`artifacts/<run-id>/`

Including:

- `request.json`
- `report.json`
- `allprocolor/raw.json`
- `allprocolor/result.json`
- `allprocolor/attempt-<n>.png` (when available)

## Notes

- Natural-language product requests are normalized, then routed by AI to the best AllProColor product URL from discovered menu/search candidates.
- Routing uses AI verification and hard-fails when no candidate can be confidently matched after two AI attempts.
- Category/listing URLs are automatically drilled down to a direct child product configurator when possible.
- After routing, configurator option selection is AI-driven (analyze -> act -> verify loops) with strict product-context checks.
- Interactive option prompting uses union-mode normalization across discovered vendor option controls.
- Match mode is user-selectable per run: `strict` fails on option mismatches, while `permissive` allows closest available substitutions.
- Quote extraction still uses deterministic DOM reads first, with AI parsing fallback when needed.
- If anti-bot or challenge pages appear, this v1 policy marks the vendor as `blocked`.
- Sinalite remains available in code but is not the default flow while login handling is deferred.
