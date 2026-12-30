# API getaway

API getaway is a Telegram bot and AI gateway that runs on Cloudflare Workers with a D1 database. It lets a user connect their own AI-provider API keys, verify them, discover and test the provider's models, and chat with those models from Telegram.

## What it does

- Saves provider API keys encrypted with AES-256-GCM in D1.
- Checks provider credentials and discovers up to 150 models per provider.
- Smoke-tests every discovered model (free models first) in bounded batches of up to 10 checks with at most 5 simultaneous requests. Each batch self-continues through the `SELF` service binding for at most 8 hops, then the every-minute Cron Trigger (`* * * * *`) resumes from D1 (`model_test_runs`) with a fresh chain, so Cloudflare's 16-invocation loop limit (error 1019) is never reached and image probes get the 15-minute cron budget. A quota or payment/credit refusal stops the run early and leaves the remaining models pending.
- Calls every non-Cloudflare provider directly with the user's stored API key, `base_url` and raw model ID. Central **LiteLLM Proxy** routing is opt-in: set `USE_CENTRAL_LITELLM="true"` (with `LITELLM_BASE_URL` and `LITELLM_MASTER_KEY`) to enable per-connection teams, scoped model aliases and virtual keys again.
- Offers Telegram chat with image input, prompt-history compaction, a short-lived exact-response cache, thinking-level controls and automatic fallback to up to three other verified chat models.
- Generates images with Cloudflare Workers AI via `/image`.
- Gives admins usage, cost and optimization reports from the Telegram admin panel.

## Requirements

- Node.js >=22.18
- Cloudflare Workers and D1
- A Telegram bot created with BotFather
- Optional: a reachable LiteLLM Proxy with its master key configured in the Worker secrets (only when `USE_CENTRAL_LITELLM="true"`)

## Setup

See [API-GETAWAY-SETUP.md](API-GETAWAY-SETUP.md) for the full deployment guide, required environment variables and LiteLLM configuration. Local secret placeholders are listed in `.dev.vars.example`.

## Project layout

- `src/index.ts` — Worker entry point, Telegram handlers, model discovery/testing, chat flow, image command and admin reports
- `src/litellm.ts` — opt-in central LiteLLM Proxy provisioning, key revocation and chat-route decisions
- `src/telegram.ts` — Telegram Bot API client, callback acknowledgement and edit throttling/deduplication
- `src/providers.ts` — provider endpoints, model catalog discovery and Cloudflare Workers AI image generation
- `src/chat.ts` — provider request builders and response parsing
- `src/optimization.ts` — history compaction and response cache
- `src/security.ts` — AES-GCM encryption and HTTPS endpoint validation
- `migrations/` — D1 schema migrations

## License

MIT — see [LICENSE](LICENSE).
