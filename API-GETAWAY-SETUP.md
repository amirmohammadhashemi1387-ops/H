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
- Optional LiteLLM Proxy connection using a LiteLLM virtual key.

## Requirements

- Node.js 20+
- Cloudflare account with Workers and D1
- Telegram bot created through BotFather
- A public HTTPS endpoint for any custom provider or LiteLLM Proxy

## 1. Create a D1 database

Run:

    npx wrangler d1 create api-getaway-db

Copy the returned `database_id` into `wrangler.toml`.

## 2. Install dependencies and apply migrations

    npm install
    npm run db:local

For the production database, after binding the D1 database in Cloudflare:

    npm run db:remote

Whenever a new migration is added, run `npm run db:remote` again before deploying code that uses its columns. This repository now includes migration `0004_usage_metrics.sql`.

## 3. Configure local secrets

Copy `.dev.vars.example` to `.dev.vars`. Generate a 32-byte encryption key and Base64-encode it:

    openssl rand -base64 32

Set these variables in `.dev.vars`:

- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_WEBHOOK_SECRET`
- `ENCRYPTION_MASTER_KEY`
- `ADMIN_TELEGRAM_IDS`

Never commit `.dev.vars`.

## 4. Configure production secrets

In Cloudflare Workers, add the following as encrypted secrets:

    npx wrangler secret put TELEGRAM_BOT_TOKEN
    npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
    npx wrangler secret put ENCRYPTION_MASTER_KEY
    npx wrangler secret put ADMIN_TELEGRAM_IDS

`ADMIN_TELEGRAM_IDS` is a comma-separated list of numeric Telegram IDs.

## 5. Connect LiteLLM Proxy (optional)

LiteLLM Proxy is a separate service. Cloudflare Workers do not run the Python LiteLLM server themselves. You can host LiteLLM on a VPS or another server, then connect it from the Telegram bot.

1. Configure and start your LiteLLM Proxy using the official LiteLLM deployment guide.
2. In the bot, choose **Connect provider → LiteLLM Proxy**.
3. Send the public HTTPS Proxy Base URL. For example: `https://gateway.example.com/v1`. Include `/v1` when that is the API base path exposed by your deployment.
4. Send a LiteLLM **Virtual Key** that is allowed to call the model aliases you want to use.
5. The bot checks `/models`, discovers the model names visible to that key and stores the key encrypted.

Do not enter or share the LiteLLM master/admin key with the bot. Use a scoped Virtual Key instead. LiteLLM itself handles the upstream provider credentials configured on its server.

Official references:
- LiteLLM Proxy quickstart: https://docs.litellm.ai/docs/proxy/docker_quick_start
- LiteLLM client setup: https://docs.litellm.ai/docs/proxy/client_setup/overview
- LiteLLM routing: https://docs.litellm.ai/docs/routing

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
