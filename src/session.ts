/**
 * TTL for the API-key onboarding state stored in D1 `user_sessions`.
 * An abandoned awaiting_base_url / awaiting_key flow expires after 15 minutes
 * so it cannot block the user's chat forever.
 */
export const API_KEY_SESSION_TTL_MS = 15 * 60 * 1000;

export interface UserSetupSession {
  step: "awaiting_key" | "awaiting_base_url";
  provider: string;
  baseUrl: string | null;
  updatedAt: string | null;
}

export type SetupSessionResolution =
  | { status: "none" }
  | { status: "active"; session: UserSetupSession }
  | { status: "expired" };

export function isUserSessionExpired(
  updatedAt: string | null | undefined,
  now = Date.now(),
  ttlMs = API_KEY_SESSION_TTL_MS
): boolean {
  if (!updatedAt) return false;
  const updatedMs = Date.parse(updatedAt);
  if (!Number.isFinite(updatedMs)) return true;
  return now - updatedMs > ttlMs;
}

/**
 * Reads the user's API-key setup session. An expired session is deleted on
 * read and reported as `expired` so the caller can politely notify the user
 * and stop treating their next message as an API key.
 */
export async function resolveUserSetupSession(
  db: D1Database,
  telegramId: string | number,
  now = Date.now()
): Promise<SetupSessionResolution> {
  const sessionKey = String(telegramId);
  const row = await db.prepare(
    "SELECT step, provider, base_url AS baseUrl, updated_at AS updatedAt FROM user_sessions WHERE telegram_id=?"
  ).bind(sessionKey).first<UserSetupSession>();
  if (!row) return { status: "none" };
  if (isUserSessionExpired(row.updatedAt, now)) {
    await db.prepare("DELETE FROM user_sessions WHERE telegram_id=?").bind(sessionKey).run();
    return { status: "expired" };
  }
  return { status: "active", session: row };
}
