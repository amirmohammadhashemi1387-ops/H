# API getaway — Cloudflare setup

This repository now contains the first deployment foundation for API getaway.

## Included now
- Cloudflare Worker webhook for Telegram
- D1 schema for users, API credentials, model inventory, capability records, conversations and usage
- AES-256-GCM encryption of stored API keys
- Private-chat-only key submission and best-effort deletion of the message containing the key
- Persian/English menu selection
- User-owned API key listing and deletion
- Initial provider list and custom HTTPS Base URL input
- Admin role assignment using ADMIN_TELEGRAM_IDS

## Not included yet
The current foundation does not call provider APIs. It does not yet verify API keys, discover models, run model tests, infer model capabilities, perform AI chat, process media or stream responses. A saved key is not a verified key.

## Requirements
- Node.js 20+
- Cloudflare account
- Telegram bot created through BotFather

## 1. Create a D1 database
Run:

    npx wrangler d1 create api-getaway-db

Copy the returned database_id into wrangler.toml, replacing REPLACE_WITH_D1_DATABASE_ID.

## 2. Install and apply the database migration

    npm install
    npm run db:local

For the production database, after binding the D1 database in Cloudflare:

    npm run db:remote

## 3. Configure local secrets
Copy .dev.vars.example to .dev.vars. Generate a 32-byte encryption key and Base64-encode it:

    openssl rand -base64 32

Set these variables in .dev.vars:
- TELEGRAM_BOT_TOKEN
- TELEGRAM_WEBHOOK_SECRET
- ENCRYPTION_MASTER_KEY
- ADMIN_TELEGRAM_IDS

Never commit .dev.vars.

## 4. Configure production secrets
In Cloudflare Workers, add these as encrypted secrets, or use Wrangler:

    npx wrangler secret put TELEGRAM_BOT_TOKEN
    npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
    npx wrangler secret put ENCRYPTION_MASTER_KEY
    npx wrangler secret put ADMIN_TELEGRAM_IDS

ADMIN_TELEGRAM_IDS is a comma-separated list of numeric Telegram IDs. Only those IDs receive the admin role.

## 5. Deploy

    npm run deploy

## 6. Set the Telegram webhook
Replace placeholders locally. Do not publish the bot token or webhook secret.

    curl -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
      -d "url=https://<WORKER_SUBDOMAIN>.workers.dev/telegram/webhook" \
      -d "secret_token=<TELEGRAM_WEBHOOK_SECRET>"

## Security notes
- Send API keys only to the bot's private chat.
- The bot attempts to delete the message carrying the key, but Telegram may reject deletion. This is not a guarantee that the original message was never retained or seen.
- Keep ENCRYPTION_MASTER_KEY backed up securely. Losing it makes stored provider keys unrecoverable.
- Rotating the encryption key requires a re-encryption migration.
- Custom URLs are HTTPS-only and block common local/private hosts. Before making outbound requests to custom hosts, add DNS/IP resolution protections and outbound network controls. URL string validation alone is not a complete SSRF defense.
- Apply per-user rate limits and abuse controls before a public launch.
