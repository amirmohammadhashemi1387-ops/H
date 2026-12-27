/**
 * Lightweight D1-backed per-user rate limiting for AI chat messages.
 * Two fixed windows are tracked per Telegram user id (short: per minute,
 * long: per hour). Limits are intentionally generous for a personal bot but
 * stop one user from flooding the Cloudflare Queue and burning the free AI
 * quota. Change the named constants below to tune them.
 */
export const CHAT_RATE_LIMIT_SHORT_WINDOW_SECONDS = 60;
export const CHAT_RATE_LIMIT_SHORT_WINDOW_MAX = 12;
export const CHAT_RATE_LIMIT_LONG_WINDOW_SECONDS = 3600;
export const CHAT_RATE_LIMIT_LONG_WINDOW_MAX = 120;

interface ChatRateLimitWindow {
  windowSeconds: number;
  max: number;
}

const CHAT_RATE_LIMIT_WINDOWS: readonly ChatRateLimitWindow[] = [
  {
    windowSeconds: CHAT_RATE_LIMIT_SHORT_WINDOW_SECONDS,
    max: CHAT_RATE_LIMIT_SHORT_WINDOW_MAX
  },
  {
    windowSeconds: CHAT_RATE_LIMIT_LONG_WINDOW_SECONDS,
    max: CHAT_RATE_LIMIT_LONG_WINDOW_MAX
  }
];

export interface ChatRateLimitDecision {
  allowed: boolean;
  /** Seconds to wait before the next message would be allowed (0 when allowed). */
  retryAfterSeconds: number;
  /** Limit that was hit (0 when allowed). */
  limit: number;
  /** Window length in seconds that was hit (0 when allowed). */
  windowSeconds: number;
}

interface RateLimitRow {
  window_seconds: number;
  window_start: number;
  count: number;
}

/**
 * Consumes one chat message slot for the Telegram user. Returns
 * `{ allowed: false }` (without writing anything) when either window is full.
 * On a denial the user's counters are left untouched, so repeated attempts
 * cannot extend the block.
 */
export async function consumeChatRateLimit(
  db: D1Database,
  telegramUserId: string | number,
  now = Date.now()
): Promise<ChatRateLimitDecision> {
  const userId = String(telegramUserId);
  const stored = await db.prepare(
    "SELECT window_seconds, window_start, count FROM user_rate_limits WHERE telegram_user_id=?"
  ).bind(userId).all<RateLimitRow>();
  const byWindow = new Map<number, RateLimitRow>();
  for (const row of stored?.results ?? []) {
    byWindow.set(Number(row.window_seconds), row);
  }

  let retryAfterSeconds = 0;
  let blockedLimit = 0;
  let blockedWindow = 0;
  for (const spec of CHAT_RATE_LIMIT_WINDOWS) {
    const row = byWindow.get(spec.windowSeconds);
    if (!row) continue;
    const windowMs = spec.windowSeconds * 1000;
    const active = row.window_start <= now && now - row.window_start < windowMs;
    if (!active || row.count < spec.max) continue;
    const waitMs = row.window_start + windowMs - now;
    const waitSeconds = Math.max(1, Math.ceil(waitMs / 1000));
    if (waitSeconds > retryAfterSeconds) {
      retryAfterSeconds = waitSeconds;
      blockedLimit = spec.max;
      blockedWindow = spec.windowSeconds;
    }
  }

  if (retryAfterSeconds > 0) {
    return {
      allowed: false,
      retryAfterSeconds,
      limit: blockedLimit,
      windowSeconds: blockedWindow
    };
  }

  for (const spec of CHAT_RATE_LIMIT_WINDOWS) {
    const row = byWindow.get(spec.windowSeconds);
    const windowMs = spec.windowSeconds * 1000;
    const active = !!row && row.window_start <= now && now - row.window_start < windowMs;
    const nextCount = active && row ? row.count + 1 : 1;
    const nextStart = active && row ? row.window_start : now;
    await db.prepare(
      "INSERT INTO user_rate_limits " +
      "(telegram_user_id, window_seconds, window_start, count, updated_at) " +
      "VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT(telegram_user_id, window_seconds) DO UPDATE SET " +
      "window_start=excluded.window_start, count=excluded.count, updated_at=excluded.updated_at"
    ).bind(userId, spec.windowSeconds, nextStart, nextCount, now).run();
  }

  return { allowed: true, retryAfterSeconds: 0, limit: 0, windowSeconds: 0 };
}

export function buildRateLimitNotice(language: string, retryAfterSeconds: number): string {
  const wait = Math.max(1, Math.ceil(retryAfterSeconds));
  if (language === "fa") {
    return "پیام‌ها خیلی سریع رسیدند. لطفاً " + wait + " ثانیه دیگر دوباره امتحان کن.";
  }
  return "Too many messages at once. Please try again in " + wait + " seconds.";
}
