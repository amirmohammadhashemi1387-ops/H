import { tr, type Language } from "./i18n.ts";
import type { TelegramApiResult } from "./types.ts";
import { telegramHtmlToPlainText } from "./telegram-format.ts";

export class TelegramApiError extends Error {
  readonly method: string;
  readonly statusCode: number;
  readonly description: string;
  readonly retryAfter?: number;

  constructor(method: string, description: string, statusCode: number, retryAfter?: number) {
    super("Telegram API error: " + description);
    this.name = "TelegramApiError";
    this.method = method;
    this.description = description;
    this.statusCode = statusCode;
    this.retryAfter = retryAfter;
  }
}

export function isMessageNotModifiedError(error: unknown): boolean {
  return error instanceof Error && error.message.toLowerCase().includes("message is not modified");
}

export function isExpiredCallbackQueryError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return message.includes("query is too old") ||
    message.includes("query id is invalid") ||
    message.includes("response timeout expired");
}

export function isTelegramRateLimitError(error: unknown): boolean {
  if (error instanceof TelegramApiError) {
    return error.statusCode === 429 || error.retryAfter !== undefined ||
      error.description.toLowerCase().includes("too many requests");
  }
  return error instanceof Error && /too many requests: retry after/i.test(error.message);
}

/** Whether Telegram rejected HTML/Markdown markup (HTTP 400 parse error). */
export function isTelegramParseError(error: unknown): boolean {
  if (!(error instanceof TelegramApiError) || error.statusCode !== 400) return false;
  const description = error.description.toLowerCase();
  return description.includes("can't parse entities") ||
    description.includes("can't find end of the entity") ||
    description.includes("unsupported start tag") ||
    description.includes("unexpected end tag") ||
    description.includes("entity text is empty") ||
    description.includes("can't parse");
}

export interface TelegramEditOptions {
  /** Skip a progress edit when the previous edit to this message happened less than this many milliseconds ago. */
  minIntervalMs?: number;
  /** Wait out an active rate-limit cooldown (up to maxCooldownWaitMs) instead of skipping this edit. */
  waitForCooldown?: boolean;
  /** When Telegram answers 429, wait retry_after milliseconds and retry the edit once. */
  retryOnceAfterRateLimit?: boolean;
  maxCooldownWaitMs?: number;
  /** Send this edit as formatted Telegram HTML. Parse errors retry automatically as plain text. */
  parseMode?: "HTML";
}

export interface TelegramEditState {
  fingerprint: string;
  at: number;
}

const EDIT_STATE_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_COOLDOWN_WAIT_MS = 12000;
const editStates = new Map<string, TelegramEditState>();
const chatCooldowns = new Map<string, number>();

function editStateKey(chatId: number, messageId: number): string {
  return chatId + ":" + messageId;
}

export function getTelegramEditState(chatId: number, messageId: number): TelegramEditState | undefined {
  const key = editStateKey(chatId, messageId);
  const state = editStates.get(key);
  if (!state) return undefined;
  if (Date.now() - state.at > EDIT_STATE_TTL_MS) {
    editStates.delete(key);
    return undefined;
  }
  return state;
}

export function seedTelegramEditState(
  chatId: number,
  messageId: number,
  state: TelegramEditState | undefined
): void {
  if (!state || typeof state.fingerprint !== "string" || !Number.isFinite(state.at)) return;
  editStates.set(editStateKey(chatId, messageId), {
    fingerprint: state.fingerprint,
    at: state.at
  });
}

function rememberEditState(chatId: number, messageId: number, fingerprint: string): void {
  editStates.set(editStateKey(chatId, messageId), { fingerprint, at: Date.now() });
  if (editStates.size > 500) {
    const cutoff = Date.now() - EDIT_STATE_TTL_MS;
    for (const [key, state] of editStates) {
      if (state.at < cutoff) editStates.delete(key);
    }
  }
}

function fingerprintPayload(method: string, body: Record<string, unknown>): string {
  const serialized = method + "\n" + JSON.stringify(body);
  let hashA = 0x811c9dc5;
  let hashB = 0x9e3779b9;
  for (let index = 0; index < serialized.length; index++) {
    const code = serialized.charCodeAt(index);
    hashA = Math.imul(hashA ^ code, 16777619) >>> 0;
    hashB = (Math.imul(hashB ^ code, 2246822519) + 0x9e3779b9) >>> 0;
  }
  return serialized.length.toString(36) + ":" + hashA.toString(36) + ":" + hashB.toString(36);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export class TelegramApi {
  private readonly base: string;
  private readonly token: string;

  constructor(token: string) {
    this.token = token;
    this.base = "https://api.telegram.org/bot" + token;
  }

  async call<T = unknown>(method: string, body: Record<string, unknown>): Promise<T> {
    const response = await fetch(this.base + "/" + method, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      // Telegram calls must not hold up background model testing indefinitely.
      signal: AbortSignal.timeout(8000)
    });
    let data: TelegramApiResult<T>;
    try {
      data = await response.json() as TelegramApiResult<T>;
    } catch {
      throw new TelegramApiError(method, response.statusText || "Invalid Telegram response", response.status);
    }
    if (!response.ok || !data.ok) {
      const description = data.description ?? response.statusText ?? "Telegram request failed.";
      const statusCode = typeof data.error_code === "number" ? data.error_code : response.status;
      const retryAfter = typeof data.parameters?.retry_after === "number"
        ? data.parameters.retry_after
        : undefined;
      throw new TelegramApiError(method, description, statusCode, retryAfter);
    }
    return data.result as T;
  }

  async downloadFileAsBase64(
    fileId: string,
    maximumBytes = 19 * 1024 * 1024
  ): Promise<{ dataBase64: string; size: number }> {
    const file = await this.call<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId });
    if (!file.file_path) throw new Error("Telegram did not return a file path.");
    if (typeof file.file_size === "number" && file.file_size > maximumBytes) {
      throw new Error("The image is larger than the supported upload limit.");
    }

    const response = await fetch("https://api.telegram.org/file/bot" + this.token + "/" + file.file_path, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(20000)
    });
    if (!response.ok) throw new Error("Could not download the image from Telegram.");
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maximumBytes) {
      throw new Error("The image is larger than the supported upload limit.");
    }

    const bytes = new Uint8Array(buffer);
    // Native base64 (V8/Workers) avoids building a multi-MB binary string
    // chunk by chunk, which is pure CPU on large attachments.
    const native = (bytes as { toBase64?: () => string }).toBase64;
    if (typeof native === "function") {
      return { dataBase64: native.call(bytes), size: bytes.byteLength };
    }
    const chunks: string[] = [];
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      chunks.push(String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length))));
    }
    return { dataBase64: btoa(chunks.join("")), size: bytes.byteLength };
  }

  async sendPhoto(chatId: number, bytes: Uint8Array, contentType = "image/png", caption?: string) {
    const extension = contentType === "image/jpeg" ? "jpg" : contentType === "image/webp" ? "webp" : "png";
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("photo", new Blob([bytes], { type: contentType }), "generated-image." + extension);
    if (caption) form.set("caption", caption.slice(0, 900));
    const response = await fetch(this.base + "/sendPhoto", {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(30000)
    });
    let data: TelegramApiResult<{ message_id: number }>;
    try {
      data = await response.json() as TelegramApiResult<{ message_id: number }>;
    } catch {
      throw new TelegramApiError("sendPhoto", response.statusText || "Invalid Telegram response", response.status);
    }
    if (!response.ok || !data.ok) {
      const retryAfter = typeof data.parameters?.retry_after === "number"
        ? data.parameters.retry_after
        : undefined;
      throw new TelegramApiError(
        "sendPhoto",
        data.description ?? response.statusText ?? "Telegram photo upload failed",
        typeof data.error_code === "number" ? data.error_code : response.status,
        retryAfter
      );
    }
    return data.result as { message_id: number };
  }

  async sendMessage(
    chatId: number,
    text: string,
    replyMarkup?: unknown,
    parseMode?: "HTML" | "MarkdownV2"
  ): Promise<{ message_id: number }> {
    const body: Record<string, unknown> = { chat_id: chatId, text };
    if (replyMarkup !== undefined) body.reply_markup = replyMarkup;
    if (parseMode) body.parse_mode = parseMode;
    try {
      return await this.call<{ message_id: number }>("sendMessage", body);
    } catch (error) {
      if (parseMode !== "HTML" || !isTelegramParseError(error)) throw error;
      // Telegram could not parse the HTML entities: resend safely as plain text.
      const fallback: Record<string, unknown> = {
        chat_id: chatId,
        text: telegramHtmlToPlainText(text)
      };
      if (replyMarkup !== undefined) fallback.reply_markup = replyMarkup;
      return this.call<{ message_id: number }>("sendMessage", fallback);
    }
  }

  sendRichMessage(chatId: number, richMessage: Record<string, unknown>, replyMarkup?: unknown) {
    const body: Record<string, unknown> = {
      chat_id: chatId,
      rich_message: richMessage
    };
    if (replyMarkup !== undefined) body.reply_markup = replyMarkup;
    return this.call<{ message_id: number }>("sendRichMessage", body);
  }

  editRichMessage(
    chatId: number,
    messageId: number,
    richMessage: Record<string, unknown>,
    replyMarkup?: unknown,
    options?: TelegramEditOptions
  ) {
    const body: Record<string, unknown> = {
      chat_id: chatId,
      message_id: messageId,
      rich_message: richMessage
    };
    if (replyMarkup !== undefined) body.reply_markup = replyMarkup;
    return this.performEdit("editMessageText", body, options);
  }

  async editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    replyMarkup?: unknown,
    options?: TelegramEditOptions
  ) {
    const body: Record<string, unknown> = { chat_id: chatId, message_id: messageId, text };
    if (replyMarkup !== undefined) body.reply_markup = replyMarkup;
    if (options?.parseMode) body.parse_mode = options.parseMode;
    return this.performEdit("editMessageText", body, options);
  }

  /**
   * Calls an edit method with HTML, retrying once as plain text when Telegram
   * answers 400 for markup it could not parse (for example an edge-case model
   * output that still slipped through the formatter).
   */
  private async callEditWithHtmlFallback(method: string, body: Record<string, unknown>): Promise<unknown> {
    try {
      return await this.call(method, body);
    } catch (error) {
      if (body.parse_mode !== "HTML" || !isTelegramParseError(error)) throw error;
      const fallback: Record<string, unknown> = { ...body };
      delete fallback.parse_mode;
      if (typeof fallback.text === "string") {
        fallback.text = telegramHtmlToPlainText(fallback.text);
      }
      return this.call(method, fallback);
    }
  }

  private async performEdit(
    method: string,
    body: Record<string, unknown>,
    options: TelegramEditOptions = {}
  ): Promise<unknown> {
    const chatId = typeof body.chat_id === "number" ? body.chat_id : 0;
    const messageId = typeof body.message_id === "number" ? body.message_id : 0;
    const fingerprint = fingerprintPayload(method, body);
    const previous = getTelegramEditState(chatId, messageId);
    // The same content and keyboard are already shown on this message: skip the API call.
    if (previous && previous.fingerprint === fingerprint) return undefined;
    const minIntervalMs = options.minIntervalMs ?? 0;
    if (previous && minIntervalMs > 0 && Date.now() - previous.at < minIntervalMs) {
      return undefined;
    }

    const maxCooldownWaitMs = options.maxCooldownWaitMs ?? DEFAULT_MAX_COOLDOWN_WAIT_MS;
    const cooldownKey = String(chatId);
    const cooldownUntil = chatCooldowns.get(cooldownKey) ?? 0;
    if (cooldownUntil > Date.now()) {
      const remaining = cooldownUntil - Date.now();
      if (options.waitForCooldown && remaining <= maxCooldownWaitMs) {
        await sleep(remaining);
      } else {
        return undefined;
      }
    }

    try {
      const result = await this.callEditWithHtmlFallback(method, body);
      rememberEditState(chatId, messageId, fingerprint);
      chatCooldowns.delete(cooldownKey);
      return result;
    } catch (error) {
      if (isMessageNotModifiedError(error)) {
        rememberEditState(chatId, messageId, fingerprint);
        return undefined;
      }
      if (isTelegramRateLimitError(error)) {
        const retryAfterSeconds = error instanceof TelegramApiError &&
          typeof error.retryAfter === "number" && error.retryAfter > 0
          ? error.retryAfter
          : 5;
        chatCooldowns.set(cooldownKey, Date.now() + retryAfterSeconds * 1000);
        if (options.retryOnceAfterRateLimit && retryAfterSeconds * 1000 <= maxCooldownWaitMs) {
          await sleep(retryAfterSeconds * 1000);
          try {
            const result = await this.callEditWithHtmlFallback(method, body);
            rememberEditState(chatId, messageId, fingerprint);
            chatCooldowns.delete(cooldownKey);
            return result;
          } catch (retryError) {
            if (isMessageNotModifiedError(retryError)) {
              rememberEditState(chatId, messageId, fingerprint);
              return undefined;
            }
            if (isTelegramRateLimitError(retryError)) {
              const nextRetryAfter = retryError instanceof TelegramApiError &&
                typeof retryError.retryAfter === "number" && retryError.retryAfter > 0
                ? retryError.retryAfter
                : retryAfterSeconds;
              chatCooldowns.set(cooldownKey, Date.now() + nextRetryAfter * 1000);
              return undefined;
            }
            throw retryError;
          }
        }
        return undefined;
      }
      throw error;
    }
  }

  answerCallbackQuery(callbackId: string) {
    return this.call("answerCallbackQuery", { callback_query_id: callbackId });
  }

  deleteMessage(chatId: number, messageId: number) {
    return this.call("deleteMessage", { chat_id: chatId, message_id: messageId });
  }
}

export function mainKeyboard(language: Language, admin: boolean) {
  const rows = [
    [
      { text: tr(language, "connect"), callback_data: "provider:add" },
      { text: tr(language, "keys"), callback_data: "keys:list" }
    ],
    [
      { text: tr(language, "models"), callback_data: "models:list" },
      { text: tr(language, "chat"), callback_data: "chat:start" }
    ],
    [
      { text: tr(language, "language"), callback_data: "language:toggle" },
      { text: tr(language, "help"), callback_data: "help" }
    ]
  ];
  if (admin) rows.push([{ text: tr(language, "admin"), callback_data: "admin:panel" }]);
  return { inline_keyboard: rows };
}

export function providerKeyboard(language: Language) {
  return {
    inline_keyboard: [
      [
        { text: "OpenAI", callback_data: "provider:openai" },
        { text: "Gemini", callback_data: "provider:gemini" }
      ],
      [
        { text: "Anthropic", callback_data: "provider:anthropic" },
        { text: "DeepSeek", callback_data: "provider:deepseek" }
      ],
      [
        { text: "OpenRouter", callback_data: "provider:openrouter" },
        { text: "Groq", callback_data: "provider:groq" }
      ],
      [{ text: "☁️ Cloudflare Workers AI", callback_data: "provider:cloudflare" }],
      [{ text: tr(language, "custom"), callback_data: "provider:custom" }],
      [{ text: tr(language, "back"), callback_data: "home" }]
    ]
  };
}
