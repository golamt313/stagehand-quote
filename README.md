# stagehand-quote

Local-first AI quote automation scaffold using Stagehand and TypeScript.

## What this includes

- Interactive CLI prompts for quote job input (product first, then product-specific options)
- Canonical request/response contracts for vendor-neutral orchestration
- AllProColor adapter scaffold with AI-first Stagehand navigation
- Anti-bot default policy: mark vendor as blocked and continue
- Local artifacts for every run (`request.json`, per-vendor `raw.json`, `result.json`, and `report.json`)

## Quick start

1. Install dependencies:

```bash
npm install
```

2. Set environment variables (copy `.env.example` to `.env` and fill in `NANO_GPT_API_KEY`).

The app now auto-loads `.env` at startup.

If you prefer shell-only env vars in PowerShell, use:

```powershell
$env:NANO_GPT_API_KEY="your-key-here"
npm start
```

Optional AllProColor credentials can be set if you want automatic login recovery:

- `ALLPROCOLOR_EMAIL`
- `ALLPROCOLOR_PASSWORD`

If these are not set, the bot continues without login and routes back to product pages.

Default LLM settings are preconfigured for nano-gpt OpenAI-compatible routing:

- `NANO_GPT_BASE_URL=https://nano-gpt.com/api/v1`
- `STAGEHAND_MODEL=openai/moonshotai/kimi-k2-instruct`
- `STAGEHAND_JSON_FALLBACK_MODEL=openai/moonshotai/kimi-k2-instruct` (optional compatibility fallback for Stagehand act/extract)

Terminal logging behavior:

- Progress is shown as concise step lines with percent indicators.
- Verbose Stagehand JSON logs are hidden by default.
- Set `STAGEHAND_INTERNAL_LOGS=1` only if you want internal Stagehand logs for debugging.
- Configure heartbeat interval for in-progress lines with `QUOTE_PROGRESS_HEARTBEAT_MS` (default `4000`).

Why the `openai/` prefix matters: Stagehand parses `provider/model` for aiSDK routing. Even though nano-gpt routes to Moonshot behind the scenes, the transport is OpenAI-compatible, so Stagehand must see provider `openai`.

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

Override model per run by passing a nano-gpt model ID:

```bash
npm start -- --default --model moonshotai/kimi-k2-instruct-0711
```

You can also pass full provider-form model IDs:

```bash
npm start -- --default --model openai/moonshotai/kimi-k2-instruct-0711
```

Note: the CLI auto-prefixes `openai/` for model IDs you pass without a provider prefix.

Interactive mode (`npm start`) now supports these product prompt flows on AllProColor:

- Business Cards
- Postcards
- Brochures
- Flyers
- Door Hanger
- Calendar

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

- The AllProColor adapter currently runs in strict AI mode for navigation, configuration, and extraction.
- Navigation intent tells the agent to start from home, use top menu categories, then open the target product configurator.
- If anti-bot or challenge pages appear, this v1 policy marks the vendor as `blocked`.
- Sinalite remains available in code but is not the default flow while login handling is deferred.
