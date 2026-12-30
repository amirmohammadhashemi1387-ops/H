# API Getaway — setup and deployment

This repository contains a Telegram-based model manager and chat gateway built on Cloudflare Workers and D1.

## Implemented capabilities

- Telegram webhook with private-chat API-key submission.
- Encrypted provider-key storage using AES-256-GCM.
- Provider connection checks, model discovery and model smoke tests.
- Text chat with supported OpenAI-compatible and native provider endpoints.
- Cloudflare Workers AI image generation.
- Per-model prompt-history compaction with a hard input budget that reserves context for output and provider overhead; oversized text is trimmed and oversized image-only requests are rejected rather than sent un-compacted.
- Short-lived exact-response cache isolated by user, provider credential, provider, model, language and prompt history.
- Smart model selection using observed reliability, latency, declared capabilities and catalogue pricing when available.
- Automatic fallback to up to three other verified chat models after retryable provider failures.
- Per-request token, latency, status and estimated-cost telemetry.
- Direct provider routing: every non-Cloudflare provider is called with the user's stored API key, `base_url` and raw model ID. Central LiteLLM Proxy routing is opt-in via `USE_CENTRAL_LITELLM="true"`: the Worker then creates a per-connection team, registers model aliases and issues a scoped 30-day virtual key.

## Requirements

- Node.js 20+
- Cloudflare account with Workers and D1
- Telegram bot created through BotFather
- A running LiteLLM Proxy reachable over public HTTPS (only when `USE_CENTRAL_LITELLM="true"`)
- A public HTTPS endpoint for any custom provider

## 1. Create a D1 database

Run:

    npx wrangler d1 create api-getaway-db

Copy the returned `database_id` into `wrangler.toml`.

## 2. Install dependencies and apply migrations

    npm install
    npm run db:local

For the production database, after binding the D1 database in Cloudflare:

    npm run db:remote

Whenever a new migration is added, run `npm run db:remote` again before deploying code that uses its columns. The current migrations include `0004_usage_metrics.sql`, `0005_litellm_routing.sql` and `0006_optimization_release_checkpoints.sql`.

## 3. Configure local secrets

Copy `.dev.vars.example` to `.dev.vars`. Generate a 32-byte encryption key and Base64-encode it:

    openssl rand -base64 32

Set these variables in `.dev.vars`:

- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_WEBHOOK_SECRET`
- `ENCRYPTION_MASTER_KEY`
- `ADMIN_TELEGRAM_IDS`
- `LITELLM_BASE_URL` — optional, public HTTPS URL of your LiteLLM Proxy, for example `https://gateway.example.com` (a trailing `/v1` is also accepted); used only when `USE_CENTRAL_LITELLM="true"`
- `LITELLM_MASTER_KEY` — optional, the LiteLLM Proxy master/admin key, kept only on the Worker; used only when `USE_CENTRAL_LITELLM="true"`
- `USE_CENTRAL_LITELLM` — set to `true` to route non-Cloudflare providers through the central LiteLLM Proxy; omitted or any other value calls providers directly (default)

Never commit `.dev.vars` or real keys.

## 4. Configure production secrets

In Cloudflare Workers, add the following as encrypted secrets:

    npx wrangler secret put TELEGRAM_BOT_TOKEN
    npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
    npx wrangler secret put ENCRYPTION_MASTER_KEY
    npx wrangler secret put ADMIN_TELEGRAM_IDS
    npx wrangler secret put LITELLM_BASE_URL
    npx wrangler secret put LITELLM_MASTER_KEY

`ADMIN_TELEGRAM_IDS` is a comma-separated list of numeric Telegram IDs.

## 5. Configure the central LiteLLM Proxy (optional, opt-in)

By default the Worker calls each non-Cloudflare provider directly with the stored API key, `base_url` and raw model ID, so no LiteLLM Proxy is needed. To route through a central LiteLLM Proxy instead, set `USE_CENTRAL_LITELLM="true"` and configure LiteLLM Proxy as a separate service. Cloudflare Workers do not run the Python LiteLLM server themselves. Host LiteLLM on a VPS or another server, then give the Worker its URL and master key through `LITELLM_BASE_URL` and `LITELLM_MASTER_KEY`.

1. Configure and start your LiteLLM Proxy using the official LiteLLM deployment guide (a database and a master key are required for virtual keys and teams).
2. Set `LITELLM_BASE_URL` to the public HTTPS base URL of the proxy, for example `https://gateway.example.com` or `https://gateway.example.com/v1`.
3. Set `LITELLM_MASTER_KEY` to the proxy master key. It stays only in the Worker's encrypted secrets; users never send it to the bot.
4. When a user connects OpenAI, Gemini, Anthropic, DeepSeek, OpenRouter, Groq or a custom HTTPS endpoint, the bot verifies the provider key, registers the discovered chat models in LiteLLM, creates a per-connection team and issues a 30-day scoped virtual key. Model aliases and the virtual key are reused on later verifications instead of being recreated.
5. When a user deletes a saved API key, the bot makes a best-effort attempt to revoke its LiteLLM virtual key and team.

Cloudflare Workers AI is the exception: users connect it directly with their 32-character Cloudflare Account ID and Workers AI API token, and chat/image calls go to the Cloudflare REST API. No Workers AI (`AI`) binding is required for the `/image` command. The LiteLLM-routing database columns (`litellm_team_id`, `litellm_key_ciphertext`, `litellm_key_iv`, `litellm_model_alias`) are kept for backward compatibility and are only written when central LiteLLM is enabled.

Official references:
- LiteLLM Proxy quickstart: https://docs.litellm.ai/docs/proxy/docker_quick_start
- LiteLLM client setup: https://docs.litellm.ai/docs/proxy/client_setup/overview
- LiteLLM routing: https://docs.litellm.ai/docs/routing
- LiteLLM management API: https://docs.litellm.ai/docs/proxy/configuration/api

## 6. Deploy

    npm run deploy

## 7. Set the Telegram webhook

Replace placeholders locally. Do not publish the bot token or webhook secret.

    curl -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
      -d "url=https://<WORKER_SUBDOMAIN>.workers.dev/telegram/webhook" \
      -d "secret_token=<TELEGRAM_WEBHOOK_SECRET>"

## Smart selection, fallback and spend reporting

- The **Smart model selection** button ranks tested chat models connected to the user's account. It uses recorded response latency and success rate, model capability metadata, and pricing when the provider catalogue supplies it.
- This is a practical routing heuristic, not a standardized intelligence benchmark. It cannot know a model's actual answer quality without a separate evaluation dataset.
- During an active chat, transient failures such as rate limits, timeouts, network failures and provider 5xx responses can trigger up to three other verified chat models. Authentication failures (401/403) do not trigger fallback.
- Input/output token counts are taken from the provider response usage fields where supplied.
- Cost is recorded as an estimate only when the model catalogue provides parseable input and output prices. Unknown prices remain `NULL`; they are not guessed. Provider billing can differ because of cached tokens, discounts, tiers, taxes or catalogue changes.
- Requests served from the local response cache do not create a provider usage charge or latency sample.

## Security notes

- Send API keys only to the bot's private chat.
- The bot attempts to delete the message carrying the key, but Telegram may reject deletion. This does not guarantee that the original message was never retained or seen.
- Keep `ENCRYPTION_MASTER_KEY` backed up securely. Losing it makes stored provider keys unrecoverable.
- Rotating the encryption key requires a re-encryption migration.
- Custom URLs, including LiteLLM Proxy URLs, must use HTTPS. Hostname checks alone are not a complete SSRF defense; before allowing arbitrary custom endpoints in a public launch, add DNS/IP resolution protections and outbound network controls.
- Add per-user rate limits and abuse controls before a public launch.
