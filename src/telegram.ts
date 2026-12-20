import { tr, type Language } from "./i18n";
import type { TelegramApiResult } from "./types";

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
    const data = await response.json() as TelegramApiResult<T>;
    if (!response.ok || !data.ok) {
      throw new Error("Telegram API error: " + (data.description ?? response.statusText));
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
    const data = await response.json() as TelegramApiResult<{ message_id: number }>;
    if (!response.ok || !data.ok) {
      throw new Error("Telegram photo upload failed: " + (data.description ?? response.statusText));
    }
    return data.result as { message_id: number };
  }

  sendMessage(
    chatId: number,
    text: string,
    replyMarkup?: unknown,
    parseMode?: "HTML" | "MarkdownV2"
  ) {
    const body: Record<string, unknown> = { chat_id: chatId, text };
    if (replyMarkup !== undefined) body.reply_markup = replyMarkup;
    if (parseMode) body.parse_mode = parseMode;
    return this.call<{ message_id: number }>("sendMessage", body);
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
    replyMarkup?: unknown
  ) {
    const body: Record<string, unknown> = {
      chat_id: chatId,
      message_id: messageId,
      rich_message: richMessage
    };
    if (replyMarkup !== undefined) body.reply_markup = replyMarkup;
    return this.call("editMessageText", body);
  }

  async editMessageText(chatId: number, messageId: number, text: string, replyMarkup?: unknown) {
    const body: Record<string, unknown> = { chat_id: chatId, message_id: messageId, text };
    if (replyMarkup !== undefined) body.reply_markup = replyMarkup;
    try {
      return await this.call("editMessageText", body);
    } catch (error) {
      // Telegram returns 400 when the requested text and keyboard are already identical.
      // Treat this idempotent edit as success so repeated button clicks don't show an error.
      if (error instanceof Error && error.message.toLowerCase().includes("message is not modified")) {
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
      [{ text: "🔀 LiteLLM Proxy", callback_data: "provider:litellm" }],
      [{ text: tr(language, "custom"), callback_data: "provider:custom" }],
      [{ text: tr(language, "back"), callback_data: "home" }]
    ]
  };
}
