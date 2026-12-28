import type { ChatQueuePayload, Env, TelegramDocument, TelegramMediaFile, TelegramMessage, TelegramPhotoSize, TelegramUpdate, TelegramUser } from "./types.ts";
import type { TelegramApi } from "./telegram.ts";
import {
  buildRateLimitNotice,
  consumeChatRateLimit,
  consumeImageRateLimit,
  type ChatRateLimitDecision,
  type RateLimitKind
} from "./rate-limit.ts";
import { isImageModeActiveForTelegramId, isImageModePromptText } from "./image-mode.ts";

/** Cloudflare Queue used for heavy AI chat replies (see wrangler.toml). */
export const CHAT_QUEUE_NAME = "api-getaway-chat-queue";

/**
 * Safety ceiling for an enqueued chat payload. Cloudflare Queues accept up to
 * 128 KiB per message; Telegram text/photo metadata stays far below this, and
 * image bytes are never enqueued (they are downloaded inside the consumer).
 */
export const CHAT_QUEUE_MAX_PAYLOAD_BYTES = 100 * 1024;

export const CHAT_UPDATE_STATUS_QUEUED = "queued";
export const CHAT_UPDATE_STATUS_PROCESSING = "processing";
export const CHAT_UPDATE_STATUS_DONE = "done";
export const CHAT_UPDATE_STATUS_FAILED = "failed";
export const CHAT_UPDATE_STATUS_RATE_LIMITED = "rate_limited";

export const CHAT_QUEUE_RETRY_DELAY_SECONDS = 10;

/**
 * A `processing` row whose heartbeat is older than this belongs to an
 * invocation that was killed (e.g. exceededCpu) before it could mark the
 * update done/failed. Such a row may be reclaimed so the user's message is
 * processed instead of being acked as a duplicate and lost. Live processing
 * heartbeats well inside this window, so a genuinely running reply is never
 * reclaimed.
 */
export const CHAT_UPDATE_STALE_PROCESSING_MS = 120_000;
export const CHAT_UPDATE_HEARTBEAT_MS = 30_000;
/** Duplicate deliveries re-check a fresh `processing` row this many times. */
export const CHAT_QUEUE_DUPLICATE_MAX_ATTEMPTS = 8;
export const CHAT_QUEUE_DUPLICATE_RETRY_DELAY_SECONDS = 45;

/** Placeholder origin for continuation links; chat processing never depends on it. */
export const INTERNAL_QUEUE_ORIGIN = "https://api-getaway.internal";

const SYNCHRONOUS_ONLY_COMMANDS = new Set(["/start", "/admin", "/exit", "/stop", "/end"]);

/**
 * Commands and provider-setup flows that must stay synchronous:
 * they are fast and may contain secrets (API keys) that must never be written
 * into a queue message.
 */
export function isSynchronousOnlyText(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  if (!normalized) return false;
  return SYNCHRONOUS_ONLY_COMMANDS.has(normalized);
}

/** Longest /image prompt the handler accepts; longer prompts fail fast. */
export const IMAGE_PROMPT_MAX_LENGTH = 2000;

/** Whether the text is an /image command (same prefix rule as the handler). */
export function isImageCommandText(text: string): boolean {
  return text.trim().toLowerCase().startsWith("/image");
}

/** The prompt part of an /image command, extracted like the handler does. */
export function imagePromptFromText(text: string): string {
  return text.trim().replace(/^\/image(?:@\w+)?\s*/i, "");
}

/**
 * Whether an incoming private message belongs to an active conversation and
 * therefore invokes an AI model. Only these messages are enqueued on
 * CHAT_QUEUE; commands, setup flows and non-chat replies stay on the fast
 * synchronous (waitUntil) path.
 */
export async function shouldEnqueueChatMessage(
  env: Pick<Env, "DB">,
  message: TelegramMessage
): Promise<boolean> {
  if (!message.from || !Number.isSafeInteger(message.from.id)) return false;
  if (message.chat?.type !== "private" || !Number.isSafeInteger(message.chat?.id)) return false;
  const textValue = message.text ?? message.caption ?? "";
  if (!textValue && !messageHasMedia(message)) return false;
  if (isSynchronousOnlyText(textValue) || isImageCommandText(textValue)) return false;

  const telegramId = String(message.from.id);
  if (await isInSetupFlow(env, telegramId)) return false;
  if (message.text && !messageHasMedia(message) &&
      isImageModePromptText(textValue) &&
      await isImageModeActiveForTelegramId(env.DB, telegramId)) return false;

  const active = await env.DB.prepare(
    "SELECT 1 AS active FROM conversations c " +
    "INNER JOIN users u ON u.id=c.user_id " +
    "INNER JOIN user_api_keys k ON k.id=c.provider_key_id " +
    "WHERE u.telegram_id=? AND c.status='active' LIMIT 1"
  ).bind(telegramId).first<{ active: number }>();
  return !!active;
}

/**
 * Whether the user is mid provider-setup (entering a base URL or API key).
 * Such messages may contain secrets and must never be written into a queue
 * message; they stay on the synchronous path.
 */
async function isInSetupFlow(env: Pick<Env, "DB">, telegramId: string): Promise<boolean> {
  const session = await env.DB.prepare(
    "SELECT step FROM user_sessions WHERE telegram_id=?"
  ).bind(telegramId).first<{ step: string }>();
  return !!session && (session.step === "awaiting_key" || session.step === "awaiting_base_url");
}

/**
 * Whether an incoming private message is an /image generation request that
 * belongs on CHAT_QUEUE. Image generation can take far longer than the
 * 30-second waitUntil cap, so it needs the queue consumer's 15-minute budget
 * exactly like heavy chat replies. An empty or over-long prompt fails fast in
 * the handler, so it stays synchronous and consumes no image quota; setup
 * flows and groups also stay synchronous.
 */
export async function shouldEnqueueImageMessage(
  env: Pick<Env, "DB">,
  message: TelegramMessage
): Promise<boolean> {
  if (!message.from || !Number.isSafeInteger(message.from.id)) return false;
  if (message.chat?.type !== "private" || !Number.isSafeInteger(message.chat?.id)) return false;
  const textValue = message.text ?? message.caption ?? "";
  if (await isInSetupFlow(env, String(message.from.id))) return false;
  if (isImageCommandText(textValue)) {
    const prompt = imagePromptFromText(textValue).trim();
    return !!prompt && prompt.length <= IMAGE_PROMPT_MAX_LENGTH;
  }
  // Image mode (image model button tapped): a plain text message is an
  // image prompt and takes the same queue + image rate limit as /image.
  // Commands and setup-flow text (keys / base URLs) never reach here.
  if (!message.text || messageHasMedia(message)) return false;
  if (!isImageModePromptText(textValue)) return false;
  return isImageModeActiveForTelegramId(env.DB, String(message.from.id));
}

/** Any Telegram media attachment the chat handler can forward. */
export function messageHasMedia(message: TelegramMessage): boolean {
  return !!(message.photo?.length || message.document || message.video ||
    message.voice || message.audio || message.video_note || message.animation);
}

function sanitizeSender(from: TelegramUser): TelegramUser | null {
  if (!Number.isSafeInteger(from.id)) return null;
  return {
    id: from.id,
    ...(typeof from.first_name === "string" && from.first_name
      ? { first_name: from.first_name.slice(0, 128) }
      : {}),
    ...(typeof from.username === "string" && from.username
      ? { username: from.username.slice(0, 64) }
      : {}),
    ...(typeof from.language_code === "string" && from.language_code
      ? { language_code: from.language_code.slice(0, 16) }
      : {})
  };
}

function sanitizePhotoSizes(photo: TelegramPhotoSize[] | undefined): TelegramPhotoSize[] | undefined {
  if (!Array.isArray(photo) || !photo.length) return undefined;
  const sanitized = photo
    .filter((size) => typeof size?.file_id === "string" && size.file_id.length > 0)
    .map((size) => ({
      file_id: size.file_id,
      width: Number.isFinite(size.width) ? size.width : 0,
      height: Number.isFinite(size.height) ? size.height : 0,
      ...(typeof size.file_size === "number" && Number.isFinite(size.file_size)
        ? { file_size: size.file_size }
        : {})
    }));
  return sanitized.length ? sanitized : undefined;
}

function sanitizeDocument(document: TelegramDocument | undefined): TelegramDocument | undefined {
  if (!document || typeof document.file_id !== "string" || !document.file_id) return undefined;
  return {
    file_id: document.file_id,
    ...(typeof document.file_name === "string" && document.file_name
      ? { file_name: document.file_name.slice(0, 255) }
      : {}),
    ...(typeof document.mime_type === "string" && document.mime_type
      ? { mime_type: document.mime_type.slice(0, 128) }
      : {}),
    ...(typeof document.file_size === "number" && Number.isFinite(document.file_size)
      ? { file_size: document.file_size }
      : {})
  };
}

/**
 * Builds the small queue payload for a Telegram update. Only identifiers and
 * metadata are copied; image bytes are fetched from Telegram again inside the
 * queue consumer via file_id.
 */
export function buildChatQueuePayload(update: TelegramUpdate, now = Date.now()): ChatQueuePayload | null {
  const message = update?.message;
  if (!message || !Number.isSafeInteger(update.update_id)) return null;
  if (!message.from || !Number.isSafeInteger(message.from.id)) return null;
  if (!message.chat || !Number.isSafeInteger(message.chat.id)) return null;
  const sender = sanitizeSender(message.from);
  if (!sender) return null;

  const photo = sanitizePhotoSizes(message.photo);
  const document = sanitizeDocument(message.document);
  const media = (file: TelegramMediaFile | undefined) => sanitizeDocument(file);
  const sanitizedMessage: TelegramMessage = {
    message_id: message.message_id,
    from: sender,
    chat: { id: message.chat.id, type: message.chat.type },
    ...(typeof message.text === "string" ? { text: message.text } : {}),
    ...(typeof message.caption === "string" ? { caption: message.caption } : {}),
    ...(photo ? { photo } : {}),
    ...(document ? { document } : {}),
    ...(media(message.video) ? { video: media(message.video) } : {}),
    ...(media(message.voice) ? { voice: media(message.voice) } : {}),
    ...(media(message.audio) ? { audio: media(message.audio) } : {}),
    ...(media(message.video_note) ? { video_note: media(message.video_note) } : {}),
    ...(media(message.animation) ? { animation: media(message.animation) } : {})
  };

  return {
    updateId: update.update_id,
    chatId: message.chat.id,
    userId: message.from.id,
    message: sanitizedMessage,
    queuedAt: now
  };
}

export function chatQueuePayloadByteLength(payload: ChatQueuePayload): number {
  return new TextEncoder().encode(JSON.stringify(payload)).length;
}

export function isChatQueuePayloadWithinLimit(payload: ChatQueuePayload): boolean {
  return chatQueuePayloadByteLength(payload) < CHAT_QUEUE_MAX_PAYLOAD_BYTES;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Runtime validation for queue message bodies (Cloudflare delivers `unknown`). */
export function isValidChatQueuePayload(value: unknown): value is ChatQueuePayload {
  if (!isRecord(value)) return false;
  if (!Number.isSafeInteger(value.updateId) || !Number.isSafeInteger(value.chatId) ||
      !Number.isSafeInteger(value.userId)) {
    return false;
  }
  const message = value.message;
  if (!isRecord(message)) return false;
  if (!Number.isSafeInteger(message.message_id)) return false;
  if (!isRecord(message.chat) || message.chat.id !== value.chatId ||
      message.chat.type !== "private") {
    return false;
  }
  if (!isRecord(message.from) || message.from.id !== value.userId) return false;

  const hasText = typeof message.text === "string" || typeof message.caption === "string";
  const hasPhoto = Array.isArray(message.photo) &&
    message.photo.some((size) => isRecord(size) && typeof size.file_id === "string" && size.file_id.length > 0);
  const hasDocument = isRecord(message.document) &&
    typeof message.document.file_id === "string" && message.document.file_id.length > 0;
  const hasMedia = ["video", "voice", "audio", "video_note", "animation"].some((key) =>
    isRecord(message[key]) && typeof message[key].file_id === "string" &&
    message[key].file_id.length > 0);
  if (!hasText && !hasPhoto && !hasDocument && !hasMedia) return false;

  try {
    return new TextEncoder().encode(JSON.stringify(value)).length < 128 * 1024;
  } catch {
    return false;
  }
}

async function insertProcessedUpdate(
  db: D1Database,
  updateId: number,
  chatId: number,
  status: string,
  now: number
): Promise<boolean> {
  const inserted = await db.prepare(
    "INSERT OR IGNORE INTO processed_chat_updates (update_id, chat_id, status, created_at, updated_at) " +
    "VALUES (?, ?, ?, ?, ?)"
  ).bind(updateId, chatId, status, now, now).run();
  return Number(inserted.meta?.changes ?? 0) > 0;
}

/**
 * Atomically claims an update_id for the synchronous webhook paths (commands,
 * callbacks and setup flows). Returns true only for the delivery that owns
 * processing, so Telegram retries cannot execute a command or button twice.
 */
export async function claimWebhookUpdate(
  db: D1Database,
  updateId: number,
  chatId: number,
  now = Date.now()
): Promise<boolean> {
  return insertProcessedUpdate(db, updateId, chatId, CHAT_UPDATE_STATUS_PROCESSING, now);
}

/**
 * Reserves an update_id before enqueueing it on CHAT_QUEUE. The queue consumer
 * later promotes `queued` to `processing` atomically when it starts the model
 * call, so a duplicate webhook delivery can never enqueue the same message twice.
 */
export async function reserveQueuedChatUpdate(
  db: D1Database,
  updateId: number,
  chatId: number,
  now = Date.now()
): Promise<boolean> {
  return insertProcessedUpdate(db, updateId, chatId, CHAT_UPDATE_STATUS_QUEUED, now);
}

/**
 * Atomically claims a Telegram update_id before the AI model is called.
 * Returns true only for the delivery that owns processing. Duplicate deliveries
 * (already `processing` or `done`) return false; a `queued` row (reserved by the
 * webhook) or a previously `failed` row may be claimed for processing/retry.
 */
export async function claimChatUpdate(
  db: D1Database,
  updateId: number,
  chatId: number,
  now = Date.now()
): Promise<boolean> {
  const inserted = await insertProcessedUpdate(db, updateId, chatId, CHAT_UPDATE_STATUS_PROCESSING, now);
  if (inserted) return true;

  const retried = await db.prepare(
    "UPDATE processed_chat_updates SET status='processing', updated_at=? " +
    "WHERE update_id=? AND status IN ('queued','failed')"
  ).bind(now, updateId).run();
  if (Number(retried.meta?.changes ?? 0) > 0) return true;

  // Reclaim a stale `processing` row: the previous invocation was killed
  // (exceededCpu, eviction) before marking done/failed, and its heartbeat
  // stopped. Without this the queue redelivery is acked as a duplicate and
  // the user's message is silently lost behind a stuck progress message.
  const reclaimed = await db.prepare(
    "UPDATE processed_chat_updates SET status='processing', updated_at=? " +
    "WHERE update_id=? AND status='processing' AND updated_at<=?"
  ).bind(now, updateId, now - CHAT_UPDATE_STALE_PROCESSING_MS).run();
  if (Number(reclaimed.meta?.changes ?? 0) > 0) {
    console.error("Reclaimed stale processing chat update:", updateId);
    return true;
  }
  return false;
}

export async function markChatUpdateStatus(
  db: D1Database,
  updateId: number,
  status: string,
  now = Date.now()
): Promise<void> {
  await db.prepare(
    "UPDATE processed_chat_updates SET status=?, updated_at=? WHERE update_id=?"
  ).bind(status, now, updateId).run();
}

export interface RouteIncomingMessageOptions {
  now?: () => number;
  notify?: (chatId: number, text: string) => void | Promise<void>;
}

export type IncomingMessageRoute = "enqueued" | "synchronous" | "rate_limited" | "duplicate" | "queue_unavailable";

async function readUserLanguage(db: D1Database, telegramUserId: string): Promise<"fa" | "en"> {
  try {
    const row = await db.prepare(
      "SELECT COALESCE(p.language, u.language, 'fa') AS language FROM users u " +
      "LEFT JOIN user_language_preferences p ON p.user_id=u.id WHERE u.telegram_id=?"
    ).bind(telegramUserId).first<{ language: string }>();
    return row?.language === "en" ? "en" : "fa";
  } catch {
    return "fa";
  }
}

async function sendNotice(
  env: Env,
  message: TelegramMessage,
  buildText: (language: "fa" | "en") => string,
  options: RouteIncomingMessageOptions
): Promise<void> {
  const chatId = message.chat.id;
  const telegramUserId = message.from ? String(message.from.id) : "";
  const language = telegramUserId ? await readUserLanguage(env.DB, telegramUserId) : "fa";
  try {
    if (options.notify) {
      await options.notify(chatId, buildText(language));
    } else {
      console.warn("Notice skipped: no notifier configured");
    }
  } catch (error) {
    console.warn("Could not send notice:", error instanceof Error ? error.message : "unknown error");
  }
}

async function sendRateLimitNotice(
  env: Env,
  message: TelegramMessage,
  decision: ChatRateLimitDecision,
  kind: RateLimitKind,
  options: RouteIncomingMessageOptions
): Promise<void> {
  await sendNotice(
    env,
    message,
    (language) => buildRateLimitNotice(language, decision.retryAfterSeconds, kind),
    options
  );
}

/**
 * Routes an incoming webhook message. Heavy AI work — active-chat messages
 * and /image generation — is rate limited per Telegram user (separate chat
 * and image buckets), deduplicated by update_id, then sent to CHAT_QUEUE so
 * the worker can answer 200 OK immediately and the consumer gets the
 * 15-minute budget instead of the 30-second waitUntil cap. Commands,
 * settings, setup flows and other messages are deduplicated by update_id and
 * run on the synchronous waitUntil path. When CHAT_QUEUE is absent (tests /
 * local fallback) or the queue send fails, chat messages still consume a
 * rate-limit slot and run synchronously; /image never does — a generation
 * that outlives waitUntil would be killed mid-flight — so the user is told
 * the image queue is unavailable and can retry with a fresh message.
 */
export async function routeIncomingMessage(
  env: Env,
  update: TelegramUpdate,
  runSynchronously: (update: TelegramUpdate) => void | Promise<void>,
  options: RouteIncomingMessageOptions = {}
): Promise<IncomingMessageRoute> {
  const now = () => options.now?.() ?? Date.now();
  const message = update?.message;
  const updateIdValid = Number.isSafeInteger(update?.update_id);
  const chatId = message?.chat?.id;

  if (message && chatId !== undefined && Number.isSafeInteger(chatId)) {
    let kind: RateLimitKind | null = null;
    try {
      if (await shouldEnqueueImageMessage(env, message)) {
        kind = "image";
      } else if (await shouldEnqueueChatMessage(env, message)) {
        kind = "chat";
      }
    } catch (error) {
      console.error("Could not classify incoming message:", error instanceof Error ? error.message : "unknown error");
      // A classification storage error must not drop /image back onto the
      // synchronous waitUntil path; the consumer handler re-checks setup
      // sessions before generating anything.
      const textValue = message.text ?? message.caption ?? "";
      const prompt = imagePromptFromText(textValue).trim();
      if (message.chat?.type === "private" && isImageCommandText(textValue) &&
          prompt && prompt.length <= IMAGE_PROMPT_MAX_LENGTH) {
        kind = "image";
      }
    }

    if (kind) {
      // Claim/deduplicate before consuming quota or enqueueing so a Telegram
      // retry of the same update_id is a quiet no-op.
      let claimed = true;
      if (updateIdValid) {
        try {
          claimed = env.CHAT_QUEUE
            ? await reserveQueuedChatUpdate(env.DB, update.update_id, chatId, now())
            : await claimWebhookUpdate(env.DB, update.update_id, chatId, now());
        } catch (error) {
          console.error("Could not claim chat update:", error instanceof Error ? error.message : "unknown error");
        }
      }
      if (!claimed) {
        console.log("Skipping duplicate Telegram chat update:", update.update_id);
        return "duplicate";
      }

      let rateDecision: ChatRateLimitDecision | null = null;
      try {
        rateDecision = kind === "image"
          ? await consumeImageRateLimit(env.DB, message.from!.id, now())
          : await consumeChatRateLimit(env.DB, message.from!.id, now());
      } catch (error) {
        // Fail open: a rate-limiter storage error must not break normal use.
        console.error("Rate limit check failed; allowing message:", error instanceof Error ? error.message : "unknown error");
      }
      if (rateDecision && !rateDecision.allowed) {
        if (updateIdValid) {
          try {
            await markChatUpdateStatus(env.DB, update.update_id, CHAT_UPDATE_STATUS_RATE_LIMITED, now());
          } catch (error) {
            console.error("Could not mark rate-limited update:", error instanceof Error ? error.message : "unknown error");
          }
        }
        await sendRateLimitNotice(env, message, rateDecision, kind, options);
        return "rate_limited";
      }

      let enqueued = false;
      if (env.CHAT_QUEUE) {
        try {
          const payload = buildChatQueuePayload(update, now());
          if (payload && isChatQueuePayloadWithinLimit(payload)) {
            await env.CHAT_QUEUE.send(payload);
            enqueued = true;
          }
        } catch (error) {
          console.error(
            "Chat queue enqueue failed:",
            error instanceof Error ? error.message : "unknown error"
          );
        }
      }
      if (enqueued) {
        if (kind === "image") {
          // Instant acknowledgement; the handler sends its own progress
          // message when the consumer actually starts generating.
          await sendNotice(
            env,
            message,
            (language) => language === "fa"
              ? "🎨 درخواست ساخت تصویر در صف قرار گرفت..."
              : "🎨 Your image request is queued...",
            options
          );
        }
        return "enqueued";
      }

      if (kind === "image") {
        // Never generate synchronously: the 120-second generation timeout
        // does not fit the waitUntil window. Tell the user plainly instead
        // of leaving a stuck "generating" message behind.
        if (updateIdValid) {
          try {
            await markChatUpdateStatus(env.DB, update.update_id, CHAT_UPDATE_STATUS_FAILED, now());
          } catch (error) {
            console.error("Could not mark queue-unavailable update:", error instanceof Error ? error.message : "unknown error");
          }
        }
        await sendNotice(
          env,
          message,
          (language) => language === "fa"
            ? "❌ صف ساخت تصویر در دسترس نیست؛ تصویر ساخته نشد. لطفاً کمی بعد دوباره /image را بفرست."
            : "❌ The image queue is unavailable, so no image was generated. Please send /image again in a little while.",
          options
        );
        return "queue_unavailable";
      }

      if (env.CHAT_QUEUE) {
        // The queued reservation must be promoted to `processing` before the
        // synchronous fallback; if another delivery already claimed it, stop.
        if (updateIdValid) {
          try {
            const promoted = await claimChatUpdate(env.DB, update.update_id, chatId, now());
            if (!promoted) return "duplicate";
          } catch (error) {
            console.error("Could not promote queued chat update:", error instanceof Error ? error.message : "unknown error");
          }
        }
      }

      await runSynchronously(update);
      return "synchronous";
    }

    // Commands, setup flows, groups and other non-queued messages are still
    // deduplicated by update_id before running synchronously.
    if (updateIdValid) {
      let claimed = true;
      try {
        claimed = await claimWebhookUpdate(env.DB, update.update_id, chatId, now());
      } catch (error) {
        console.error("Could not claim webhook update:", error instanceof Error ? error.message : "unknown error");
      }
      if (!claimed) {
        console.log("Skipping duplicate Telegram update:", update.update_id);
        return "duplicate";
      }
    }
  }

  await runSynchronously(update);
  return "synchronous";
}

export interface ChatQueueMessageLike<T> {
  body: T;
  attempts?: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface ChatQueueBatchLike<T> {
  messages: ReadonlyArray<ChatQueueMessageLike<T>>;
}

export interface ChatQueueConsumerDeps {
  handleMessage: (
    update: TelegramUpdate,
    env: Env,
    tg: TelegramApi,
    ctx: ExecutionContext,
    origin: string
  ) => Promise<void>;
  createTelegram: (token: string) => TelegramApi;
  now?: () => number;
  origin?: string;
}

export interface ChatQueueBatchSummary {
  processed: number;
  duplicates: number;
  failed: number;
  dropped: number;
}

/**
 * Cloudflare Queue consumer: `max_batch_size = 1`, so each message gets the full
 * 15-minute consumer invocation budget. Each update_id is claimed once; a
 * duplicate delivery is acked without calling the LLM again. Permanent errors
 * are acked so Telegram users do not receive repeated replies.
 */
export async function processChatQueueBatch(
  batch: ChatQueueBatchLike<unknown>,
  env: Env,
  ctx: ExecutionContext,
  deps: ChatQueueConsumerDeps
): Promise<ChatQueueBatchSummary> {
  const summary: ChatQueueBatchSummary = { processed: 0, duplicates: 0, failed: 0, dropped: 0 };
  const now = () => deps.now?.() ?? Date.now();

  for (const item of batch.messages) {
    const payload = item.body;
    if (!isValidChatQueuePayload(payload)) {
      console.error("Dropping invalid chat queue message");
      item.ack();
      summary.dropped++;
      continue;
    }

    let claimed = false;
    try {
      claimed = await claimChatUpdate(env.DB, payload.updateId, payload.chatId, now());
    } catch (error) {
      console.error("Could not claim queued chat update:", error instanceof Error ? error.message : "unknown error");
      summary.failed++;
      if ((item.attempts ?? 1) <= 1) item.retry({ delaySeconds: CHAT_QUEUE_RETRY_DELAY_SECONDS });
      else item.ack();
      continue;
    }
    if (!claimed) {
      // The update is `processing` with a fresh heartbeat (a live invocation
      // owns it) or already `done`. Do not ack yet while retries remain: if
      // the owner was actually killed, its heartbeat goes stale and a later
      // redelivery reclaims and processes the message instead of losing it.
      let existingStatus: string | undefined;
      try {
        const row = await env.DB.prepare(
          "SELECT status FROM processed_chat_updates WHERE update_id=?"
        ).bind(payload.updateId).first<{ status: string }>();
        existingStatus = row?.status;
      } catch { /* fall through to the bounded re-check below */ }
      if (existingStatus === CHAT_UPDATE_STATUS_PROCESSING &&
          (item.attempts ?? 1) < CHAT_QUEUE_DUPLICATE_MAX_ATTEMPTS) {
        item.retry({ delaySeconds: CHAT_QUEUE_DUPLICATE_RETRY_DELAY_SECONDS });
        summary.duplicates++;
        continue;
      }
      console.log("Skipping duplicate chat update delivery:", payload.updateId);
      item.ack();
      summary.duplicates++;
      continue;
    }

    // Heartbeat: a live invocation keeps `updated_at` fresh so duplicate
    // deliveries never reclaim it; a killed invocation stops heartbeating
    // and its row becomes reclaimable after the stale window.
    const heartbeat = setInterval(() => {
      void markChatUpdateStatus(
        env.DB, payload.updateId, CHAT_UPDATE_STATUS_PROCESSING, now()
      ).catch(() => undefined);
    }, CHAT_UPDATE_HEARTBEAT_MS);
    try {
      const tg = deps.createTelegram(env.TELEGRAM_BOT_TOKEN);
      const update: TelegramUpdate = { update_id: payload.updateId, message: payload.message };
      await deps.handleMessage(update, env, tg, ctx, deps.origin ?? INTERNAL_QUEUE_ORIGIN);
      try {
        await markChatUpdateStatus(env.DB, payload.updateId, CHAT_UPDATE_STATUS_DONE, now());
      } catch (error) {
        console.error("Could not mark chat update done:", error instanceof Error ? error.message : "unknown error");
      }
      item.ack();
      summary.processed++;
    } catch (error) {
      console.error("Queued chat update failed:", error instanceof Error ? error.message : "unknown error");
      try {
        await markChatUpdateStatus(env.DB, payload.updateId, CHAT_UPDATE_STATUS_FAILED, now());
      } catch (markError) {
        console.error("Could not mark chat update failed:", markError instanceof Error ? markError.message : "unknown error");
      }
      summary.failed++;
      if ((item.attempts ?? 1) <= 1) item.retry({ delaySeconds: CHAT_QUEUE_RETRY_DELAY_SECONDS });
      else item.ack();
    } finally {
      clearInterval(heartbeat);
    }
  }

  return summary;
}
