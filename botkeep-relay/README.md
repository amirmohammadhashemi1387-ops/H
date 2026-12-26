# botkeep-relay

A minimal, zero-dependency Node.js 22 HTTP streaming relay for Botkeep. It accepts authenticated jobs from the Cloudflare Worker, returns `202 Accepted` immediately, and streams an OpenAI-compatible model response into an existing Telegram message in the background. This removes the Cloudflare 30-second request limit for heavy reasoning models.

## Requirements

- Node.js 22.18+ (pure ESM)
- No npm dependencies (`npm install` is not needed)
- Two environment variables in Botkeep:

| Variable | Required | Description |
| --- | --- | --- |
| `PORT` | No (default `3000`) | HTTP port to bind on `0.0.0.0`. Botkeep usually supplies this. |
| `RELAY_SECRET` | **Yes** | Shared secret used for `Authorization: Bearer <RELAY_SECRET>` and for signing completion callbacks. Use a long random value (32+ bytes recommended). |

Start the service:

```bash
PORT=3000 RELAY_SECRET='replace-with-a-long-random-secret' node server.mjs
# or: npm start
```

The server logs only safe job metadata (job id, model, duration, status, sanitized error). It never logs API keys, Telegram bot tokens, or full job payloads.

## Endpoints

### `GET /health`

No authentication. Returns:

```json
{ "ok": true, "activeJobs": 0, "uptimeSec": 42 }
```

### `POST /jobs`

Requires `Authorization: Bearer <RELAY_SECRET>` (constant-time comparison with `crypto.timingSafeEqual`). On success it immediately returns:

```json
{ "ok": true, "jobId": "1b0c7c4e-58f2-4d8e-9e58-6d3a3f3e1a02" }
```

with HTTP `202 Accepted`. The model call and Telegram streaming run asynchronously in-process.

#### Request body

| Field | Required | Type / default | Notes |
| --- | --- | --- | --- |
| `telegramBotToken` | Yes | string | Valid Telegram bot token format (`123456:ABC...`). Never logged. |
| `chatId` | Yes | number or string | Telegram chat id. |
| `messageId` | Yes | positive integer | Existing placeholder message to edit. |
| `placeholderText` | No | string, default `""` | Text already present in that Telegram message; avoids a redundant identical first edit. |
| `endpoint` | Yes | URL string | OpenAI-compatible endpoint. May be the full `.../chat/completions` URL or a base URL such as `https://host/v1` (the relay appends `/chat/completions`). Must use HTTPS in production. |
| `apiKey` | Yes | string | Provider key; sent only as `Authorization: Bearer ...` to `endpoint`. Never logged. |
| `model` | Yes | string | Primary model id. |
| `messages` | Yes | array | Non-empty OpenAI chat messages (`role` + `content` string/array). Forwarded as received. |
| `maxTokens` | No | integer, default `4096` | Sent as `max_tokens` (or `max_completion_tokens` for `gpt-5*`/`gpt-6*`/`o1*`/`o3*`/`o4*` models). |
| `reasoningEffort` | No | `"low"` / `"medium"` / `"high"` | Sent as `reasoning_effort` when provided. |
| `fallbackModels` | No | array, default `[]` | Up to 10 entries. Each is a model string (uses the primary endpoint/key) or `{ "model": "...", "endpoint"?: "...", "apiKey"?: "..." }`. |
| `language` | No | `"fa"` or `"en"`, default `"en"` | Controls thinking/error text in Telegram. |
| `streamIdleTimeoutMs` | No | integer, default `120000` | Inactivity timeout, reset on every received stream chunk (including reasoning chunks). |
| `totalTimeoutMs` | No | integer, default `420000` | Hard wall-clock cap for each model attempt (7 minutes). |
| `callbackUrl` | No | URL string | Optional HTTPS webhook notified when the job finishes. Signed with `RELAY_SECRET`. |

#### Error responses

- `400` invalid JSON or invalid/missing field
- `401` missing or wrong Bearer secret
- `405` wrong method
- `413` body larger than 2 MB
- `429` more than 10 concurrent jobs (`Retry-After: 5`)
- `503` server is shutting down

## Job behavior

1. Calls the provider with `stream: true` and `stream_options: { include_usage: true }`.
2. Parses OpenAI-compatible SSE incrementally with a streaming UTF-8 decoder, so multi-byte Persian characters split across network chunks are handled correctly. If the provider ignores `stream: true` and replies with plain JSON, that response is handled as a normal completion.
3. Separates `delta.reasoning_content`, `delta.reasoning`, and `delta.thinking` from `delta.content`. While only reasoning arrives, Telegram shows `⏳ Thinking...` (`⏳ در حال فکر کردن...` for `language: "fa"`). Reasoning text is never included in the answer or sent to Telegram.
4. Edits the Telegram message with throttling of at least `1200ms` between live edits. `message is not modified` is ignored; `429` responses wait `retry_after` and retry (up to 2 times), with a per-chat cooldown for subsequent edits.
5. **Fallback safety:** if an attempt fails, times out, or ends with only hidden reasoning / no visible text, the next entry in `fallbackModels` is tried automatically. The final successful reply gets this header:
   ```text
   ✅ Replied using a fallback model.

   <answer>
   ```
   If visible text already started streaming, no fallback overwrites it: the partial text is preserved with a short interruption note such as `⚠️ پاسخ کامل نشد: ...`.
6. Splits final text longer than 3800 characters without breaking UTF-16 surrogate pairs (emoji). The first chunk is written with `editMessageText`; remaining chunks use follow-up `sendMessage` calls.
7. Caps in-flight jobs at `10` (`MAX_CONCURRENT_JOBS`). Request bodies are capped at 2 MB.
8. On `SIGTERM` / `SIGINT`, stops accepting jobs, aborts active streams, attempts to write the interruption/failure text, and exits after a bounded grace period.

Timeouts (`streamIdleTimeoutMs`, `totalTimeoutMs`) apply per model attempt. A fallback attempt gets its own timeout budget.

## Completion callback

When `callbackUrl` is configured, the relay sends a `POST` with `content-type: application/json`:

```json
{
  "jobId": "1b0c7c4e-58f2-4d8e-9e58-6d3a3f3e1a02",
  "chatId": 777,
  "messageId": 42,
  "ok": true,
  "model": "fallback-model",
  "requestedModel": "primary-model",
  "fallbackUsed": true,
  "attemptCount": 2,
  "usage": { "inputTokens": 11, "outputTokens": 7, "reasoningTokens": 3 },
  "durationMs": 41230,
  "partial": false,
  "error": null,
  "finishedAt": "2026-12-27T01:00:00.000Z"
}
```

`usage` fields are `null` when the provider did not report them. `partial: true` means visible text was preserved after an interruption and `ok` is `false`.

The signature header is HMAC-SHA256 of the exact raw request body using `RELAY_SECRET`:

```text
X-Relay-Signature: sha256=<hex digest>
```

Verify it in the Worker with the raw body (before JSON parsing):

```js
const expected = "sha256=" + [...new Uint8Array(
  await crypto.subtle.sign(
    "HMAC",
    await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(env.RELAY_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    ),
    new TextEncoder().encode(rawBody)
  )
)].map((b) => b.toString(16).padStart(2, "0")).join("");

if (signatureHeader !== expected) return new Response("Invalid signature", { status: 401 });
```

The callback is retried once after a short delay on failure and is always best-effort; job completion does not depend on the Worker being reachable.

## Resource expectations

- Zero external npm dependencies; pure Node.js ESM.
- Typical steady-state memory in a 512 MB Botkeep container: roughly 35–50 MB RSS for idle + a handful of streams.
- Max 10 concurrent jobs and a 2 MB request-body cap bound memory spikes.

## Tests

Run the full unit/integration test suite:

```bash
/workspace/tools/node-v22.18.0-linux-x64/bin/node --test test/relay.test.mjs
# or inside botkeep-relay: npm test
```

Coverage includes `/health`, Bearer rejection, immediate `202` while a slow model streams, split UTF-8 Persian SSE chunks, reasoning separation, throttled Telegram edit mocking, 429 `retry_after` / `message is not modified`, fallback before visible text (HTTP error and reasoning-only exhaustion), partial-text preservation after visible output, plain JSON fallback when streaming is ignored, signed completion callbacks, >3800-character message splitting, idle-timeout reset on chunks, and the concurrency cap.

## Not yet wired

This folder is standalone and self-contained. The Cloudflare Worker in this repository has not been changed to call it yet, and nothing has been pushed, merged, or deployed to Botkeep.
