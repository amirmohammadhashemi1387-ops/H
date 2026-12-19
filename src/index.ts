import type { Env, TelegramUpdate, TelegramUser } from "./types";
import { TelegramApi, mainKeyboard, providerKeyboard } from "./telegram";
import { encryptSecret, validateBaseUrl } from "./security";

const PROVIDERS: Record<string, { label: string; baseUrl: string }> = {
  openai: { label: "OpenAI", baseUrl: "https://api.openai.com/v1" },
  gemini: { label: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
  anthropic: { label: "Anthropic", baseUrl: "https://api.anthropic.com/v1" },
  deepseek: { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1" },
  openrouter: { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
  groq: { label: "Groq", baseUrl: "https://api.groq.com/openai/v1" }
};

function isAdmin(env: Env, telegramId: number): boolean {
  return (env.ADMIN_TELEGRAM_IDS ?? "").split(",").map((id) => id.trim()).includes(String(telegramId));
}

async function ensureUser(env: Env, from: TelegramUser) {
  const language = from.language_code?.startsWith("en") ? "en" : "fa";
  const role = isAdmin(env, from.id) ? "admin" : "user";
  await env.DB.prepare(
    "INSERT INTO users (telegram_id, username, first_name, language, role) VALUES (?, ?, ?, ?, ?) " +
    "ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username, first_name=excluded.first_name, " +
    "role=excluded.role, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')"
  ).bind(String(from.id), from.username ?? null, from.first_name ?? null, language, role).run();
  return env.DB.prepare("SELECT id, language, role FROM users WHERE telegram_id = ?")
    .bind(String(from.id)).first<{ id: number; language: "fa" | "en"; role: string }>();
}

async function getUser(env: Env, telegramId: number) {
  return env.DB.prepare("SELECT id, language, role FROM users WHERE telegram_id = ?")
    .bind(String(telegramId)).first<{ id: number; language: "fa" | "en"; role: string }>();
}

async function replyHome(tg: TelegramApi, env: Env, chatId: number, telegramId: number) {
  const user = await getUser(env, telegramId);
  const lang = user?.language ?? "fa";
  await tg.sendMessage(chatId, lang === "en" ? "Choose an action:" : "یک گزینه انتخاب کن:", mainKeyboard(lang, user?.role === "admin"));
}

async function handleCallback(update: TelegramUpdate, env: Env, tg: TelegramApi): Promise<void> {
  const callback = update.callback_query;
  if (!callback) return;
  await tg.answerCallbackQuery(callback.id);
  const chatId = callback.message?.chat.id;
  if (!chatId) return;

  const data = callback.data ?? "";
  const user = await getUser(env, callback.from.id);
  const lang = user?.language ?? "fa";
  const fa = lang === "fa";

  if (data === "home") {
    await replyHome(tg, env, chatId, callback.from.id);
  } else if (data === "provider:add") {
    await tg.sendMessage(chatId, fa ? "ارائه‌دهنده را انتخاب کن:" : "Choose a provider:", providerKeyboard(lang));
  } else if (data.startsWith("provider:")) {
    const provider = data.split(":")[1] ?? "";
    if (provider === "custom") {
      await env.DB.prepare(
        "INSERT INTO user_sessions (telegram_id, step, provider, base_url) VALUES (?, 'awaiting_base_url', 'custom', NULL) " +
        "ON CONFLICT(telegram_id) DO UPDATE SET step='awaiting_base_url', provider='custom', base_url=NULL, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')"
      ).bind(String(callback.from.id)).run();
      await tg.sendMessage(chatId, fa
        ? "Base URL را با https:// ارسال کن. آدرس‌های داخلی و localhost پذیرفته نمی‌شوند."
        : "Send the HTTPS Base URL. Local and private network hosts are blocked.");
    } else if (PROVIDERS[provider]) {
      await env.DB.prepare(
        "INSERT INTO user_sessions (telegram_id, step, provider, base_url) VALUES (?, 'awaiting_key', ?, ?) " +
        "ON CONFLICT(telegram_id) DO UPDATE SET step='awaiting_key', provider=excluded.provider, base_url=excluded.base_url, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')"
      ).bind(String(callback.from.id), provider, PROVIDERS[provider].baseUrl).run();
      await tg.sendMessage(chatId, fa
        ? "API Key مربوط به " + PROVIDERS[provider].label + " را در همین گفت‌وگوی خصوصی بفرست."
        : "Send your " + PROVIDERS[provider].label + " API key in this private chat.");
    }
  } else if (data === "language:toggle" && user) {
    const next = user.language === "fa" ? "en" : "fa";
    await env.DB.prepare("UPDATE users SET language=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?")
      .bind(next, user.id).run();
    await tg.sendMessage(chatId, next === "fa" ? "زبان فارسی فعال شد." : "English enabled.", mainKeyboard(next, user.role === "admin"));
  } else if (data === "keys:list" && user) {
    const result = await env.DB.prepare(
      "SELECT id, provider_name, base_url, status FROM user_api_keys WHERE user_id=? ORDER BY created_at DESC"
    ).bind(user.id).all<{ id: string; provider_name: string; base_url: string; status: string }>();
    if (!result.results.length) {
      await tg.sendMessage(chatId, fa ? "هنوز API ثبت نکرده‌ای." : "You have not saved an API key yet.");
    } else {
      for (const item of result.results) {
        const label = item.provider_name + " — " + item.status + "\n" + item.base_url;
        await tg.sendMessage(chatId, label, { inline_keyboard: [[
          { text: fa ? "حذف این API" : "Delete this API", callback_data: "key:delete:" + item.id }
        ]] });
      }
    }
  } else if (data.startsWith("key:delete:") && user) {
    const id = data.slice("key:delete:".length);
    await env.DB.prepare("DELETE FROM user_api_keys WHERE id=? AND user_id=?").bind(id, user.id).run();
    await tg.sendMessage(chatId, fa ? "در صورت تعلق API به حساب تو، حذف شد." : "The API key was deleted if it belonged to your account.");
  } else if (data === "admin:panel") {
    if (!isAdmin(env, callback.from.id)) return;
    await tg.sendMessage(chatId, fa
      ? "پنل مدیریت فعال است. ابزارهای آمار و مدیریت کاربران در مرحله بعد اضافه می‌شوند."
      : "Admin access confirmed. User and usage management tools will be added in a later phase.");
  } else if (data === "models:list" || data === "chat:start") {
    await tg.sendMessage(chatId, fa
      ? "این قابلیت در مرحله بعدی توسعه فعال می‌شود. ذخیره API به معنی تأیید یا تست موفق آن نیست."
      : "This feature is scheduled for the next development phase. Saving an API key does not verify it.");
  } else if (data === "help") {
    await tg.sendMessage(chatId, "API getaway\n" + (fa
      ? "برای شروع، ابتدا یک ارائه‌دهنده را متصل کن. کلید API فقط در گفت‌وگوی خصوصی ارسال شود."
      : "Connect a provider to begin. Send API keys only in a private chat."));
  }
}

async function handleMessage(update: TelegramUpdate, env: Env, tg: TelegramApi): Promise<void> {
  const message = update.message;
  if (!message?.from || !message.text) return;

  if (message.chat.type !== "private") {
    await tg.sendMessage(message.chat.id, "Please use this bot in a private chat.");
    return;
  }

  const user = await ensureUser(env, message.from);
  const lang = user?.language ?? "fa";
  const sessionKey = String(message.from.id);

  if (message.text === "/start") {
    await tg.sendMessage(message.chat.id,
      lang === "en" ? "Welcome to API getaway. Choose an action:" : "به API getaway خوش آمدی. یک گزینه انتخاب کن:",
      mainKeyboard(lang, user?.role === "admin"));
    return;
  }

  if (message.text === "/admin") {
    if (!isAdmin(env, message.from.id)) return;
    await tg.sendMessage(message.chat.id, "Admin access confirmed.");
    return;
  }

  const session = await env.DB.prepare(
    "SELECT step, provider, base_url AS baseUrl FROM user_sessions WHERE telegram_id=?"
  ).bind(sessionKey).first<{ step: "awaiting_key" | "awaiting_base_url"; provider: string; baseUrl: string | null }>();

  if (session?.step === "awaiting_base_url") {
    try {
      const baseUrl = validateBaseUrl(message.text.trim());
      await env.DB.prepare(
        "UPDATE user_sessions SET step='awaiting_key', base_url=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE telegram_id=?"
      ).bind(baseUrl, sessionKey).run();
      await tg.sendMessage(message.chat.id, lang === "en" ? "Base URL accepted. Now send the API key." : "Base URL پذیرفته شد. حالا API Key را ارسال کن.");
    } catch (error) {
      await tg.sendMessage(message.chat.id, error instanceof Error ? error.message : "Invalid Base URL.");
    }
    return;
  }

  if (session?.step === "awaiting_key") {
    const apiKey = message.text.trim();
    if (apiKey.length < 8 || apiKey.length > 4096) {
      await tg.sendMessage(message.chat.id, lang === "en" ? "The API key format looks invalid." : "فرمت API Key معتبر به نظر نمی‌رسد.");
      return;
    }
    try {
      const baseUrl = session.baseUrl ?? PROVIDERS[session.provider]?.baseUrl;
      if (!baseUrl) throw new Error("Provider Base URL missing.");
      const encrypted = await encryptSecret(apiKey, env.ENCRYPTION_MASTER_KEY);
      const id = crypto.randomUUID();
      await env.DB.prepare(
        "INSERT INTO user_api_keys (id, user_id, provider_name, base_url, api_key_ciphertext, api_key_iv) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind(id, user!.id, session.provider, baseUrl, encrypted.ciphertext, encrypted.iv).run();
      await env.DB.prepare("DELETE FROM user_sessions WHERE telegram_id=?").bind(sessionKey).run();
      try { await tg.deleteMessage(message.chat.id, message.message_id); } catch { /* Best effort only. */ }
      await tg.sendMessage(message.chat.id, lang === "en"
        ? "The API key was encrypted and saved. Provider verification and model discovery are not implemented yet."
        : "API Key رمزنگاری و ذخیره شد. اعتبارسنجی ارائه‌دهنده و شناسایی مدل‌ها هنوز پیاده‌سازی نشده‌اند.");
    } catch {
      await tg.sendMessage(message.chat.id, lang === "en"
        ? "Could not securely save the key. Check server configuration."
        : "ذخیره امن کلید انجام نشد. تنظیمات سرور را بررسی کن.");
    }
    return;
  }

  await tg.sendMessage(message.chat.id, lang === "en" ? "Send /start to open the menu." : "برای نمایش منو /start را بفرست.");
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/") {
      return new Response("API getaway is running.", { status: 200 });
    }
    if (request.method !== "POST" || url.pathname !== "/telegram/webhook") {
      return new Response("Not found", { status: 404 });
    }

    const supplied = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
    if (!safeEqual(supplied, env.TELEGRAM_WEBHOOK_SECRET)) {
      return new Response("Unauthorized", { status: 401 });
    }

    let update: TelegramUpdate;
    try {
      update = await request.json() as TelegramUpdate;
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    try {
      const telegram = new TelegramApi(env.TELEGRAM_BOT_TOKEN);
      if (update.callback_query) await handleCallback(update, env, telegram);
      else await handleMessage(update, env, telegram);
      return new Response("OK");
    } catch (error) {
      console.error("Webhook processing failed:", error instanceof Error ? error.message : "unknown error");
      return new Response("Internal error", { status: 500 });
    }
  }
} satisfies ExportedHandler<Env>;
