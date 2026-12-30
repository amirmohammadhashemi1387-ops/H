export interface Env {
  DB: D1Database;
  SELF: Fetcher;
  /** Cloudflare Queue that runs heavy AI chat replies outside the 30 s waitUntil cap. */
  CHAT_QUEUE?: Queue<ChatQueuePayload>;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  ENCRYPTION_MASTER_KEY: string;
  LITELLM_BASE_URL?: string;
  LITELLM_MASTER_KEY?: string;
  /** Central LiteLLM routing is opt-in; set to "true" to re-enable it. */
  USE_CENTRAL_LITELLM?: string;
  ADMIN_TELEGRAM_IDS?: string;
  APP_NAME?: string;
  DEFAULT_LANGUAGE?: string;
}

export interface TelegramUser {
  id: number;
  first_name?: string;
  username?: string;
  language_code?: string;
}

export interface TelegramPhotoSize {
  file_id: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TelegramDocument {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramMediaFile {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
  duration?: number;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: { id: number; type: string };
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
  video?: TelegramMediaFile;
  voice?: TelegramMediaFile;
  audio?: TelegramMediaFile;
  video_note?: TelegramMediaFile;
  animation?: TelegramMediaFile;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: {
    id: string;
    from: TelegramUser;
    data?: string;
    message?: TelegramMessage;
  };
}

/**
 * Lightweight payload enqueued on CHAT_QUEUE. It deliberately carries only
 * Telegram identifiers and message metadata (never image bytes), keeping the
 * message far below Cloudflare Queues' 128 KB limit.
 */
export interface ChatQueuePayload {
  updateId: number;
  chatId: number;
  /** Telegram user id of the sender (message.from.id). */
  userId: number;
  message: TelegramMessage;
  queuedAt: number;
}

export interface TelegramApiResult<T = unknown> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number };
}
