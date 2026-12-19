import type { TelegramApiResult } from "./types";

export class TelegramApi {
  private readonly base: string;

  constructor(token: string) {
    this.base = "https://api.telegram.org/bot" + token;
  }

  async call<T = unknown>(method: string, body: Record<string, unknown>): Promise<T> {
    const response = await fetch(this.base + "/" + method, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    const data = await response.json() as TelegramApiResult<T>;
    if (!response.ok || !data.ok) {
      throw new Error("Telegram API error: " + (data.description ?? response.statusText));
    }
    return data.result as T;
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

  editMessageText(chatId: number, messageId: number, text: string, replyMarkup?: unknown) {
    const body: Record<string, unknown> = { chat_id: chatId, message_id: messageId, text };
    if (replyMarkup !== undefined) body.reply_markup = replyMarkup;
    return this.call("editMessageText", body);
  }

  answerCallbackQuery(callbackId: string) {
    return this.call("answerCallbackQuery", { callback_query_id: callbackId });
  }

  deleteMessage(chatId: number, messageId: number) {
    return this.call("deleteMessage", { chat_id: chatId, message_id: messageId });
  }
}

export function mainKeyboard(language: "fa" | "en", admin: boolean) {
  const fa = language === "fa";
  const rows = [
    [
      { text: fa ? "🔌 اتصال ارائه‌دهنده" : "🔌 Connect provider", callback_data: "provider:add" },
      { text: fa ? "🔐 APIهای من" : "🔐 My API keys", callback_data: "keys:list" }
    ],
    [
      { text: fa ? "🧠 مدل‌های من" : "🧠 My models", callback_data: "models:list" },
      { text: fa ? "💬 شروع گفتگو" : "💬 Start chat", callback_data: "chat:start" }
    ],
    [
      { text: fa ? "🌐 تغییر زبان" : "🌐 Change language", callback_data: "language:toggle" },
      { text: fa ? "ℹ️ راهنما" : "ℹ️ Help", callback_data: "help" }
    ]
  ];
  if (admin) rows.push([{ text: fa ? "🛠 پنل مدیریت" : "🛠 Admin panel", callback_data: "admin:panel" }]);
  return { inline_keyboard: rows };
}

export function providerKeyboard(language: "fa" | "en") {
  const fa = language === "fa";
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
      [{ text: fa ? "🌍 ارائه‌دهنده سفارشی" : "🌍 Custom provider", callback_data: "provider:custom" }],
      [{ text: fa ? "↩️ بازگشت" : "↩️ Back", callback_data: "home" }]
    ]
  };
}
