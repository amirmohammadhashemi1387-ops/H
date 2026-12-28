/**
 * Image mode: tapping an image-model button selects the model AND turns
 * image mode on, so the user's next plain text messages are image prompts
 * (no /image prefix needed) until they go back to chat models / main menu.
 * The flag lives on the saved image-model preference row.
 */

/** Longest prompt the image handler accepts; longer text fails fast there. */
export const IMAGE_MODE_PROMPT_MAX_LENGTH = 2000;

/**
 * Whether a plain text message may be consumed as an image prompt while
 * image mode is on. Commands (anything starting with "/") are never image
 * prompts, and empty/over-long text stays on the synchronous path.
 */
export function isImageModePromptText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > IMAGE_MODE_PROMPT_MAX_LENGTH) return false;
  if (trimmed.startsWith("/")) return false;
  return true;
}

/** Turn image mode on for the just-selected image model. */
export async function enableImageMode(db: D1Database, userId: number, modelRowId: number): Promise<void> {
  await db.prepare(
    "INSERT INTO user_image_model_preferences (user_id, model_id, image_mode, updated_at) " +
    "VALUES (?, ?, 1, strftime('%Y-%m-%dT%H:%M:%fZ','now')) " +
    "ON CONFLICT(user_id) DO UPDATE SET model_id=excluded.model_id, image_mode=1, " +
    "updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')"
  ).bind(userId, modelRowId).run();
}

/** Turn image mode off (chat model chosen, Chat models / Main menu, /start...). */
export async function disableImageMode(db: D1Database, userId: number): Promise<void> {
  await db.prepare(
    "UPDATE user_image_model_preferences SET image_mode=0, " +
    "updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id=? AND image_mode=1"
  ).bind(userId).run().catch(() => undefined);
}

/** Whether image mode is on for an internal user id (message handler). */
export async function isImageModeActiveForUser(db: D1Database, userId: number): Promise<boolean> {
  try {
    const row = await db.prepare(
      "SELECT image_mode FROM user_image_model_preferences WHERE user_id=? LIMIT 1"
    ).bind(userId).first<{ image_mode: number }>();
    return row?.image_mode === 1;
  } catch {
    return false;
  }
}

/** Whether image mode is on for a Telegram id (queue classification). */
export async function isImageModeActiveForTelegramId(db: D1Database, telegramId: string): Promise<boolean> {
  try {
    const row = await db.prepare(
      "SELECT pref.image_mode AS image_mode FROM user_image_model_preferences pref " +
      "INNER JOIN users u ON u.id=pref.user_id WHERE u.telegram_id=? LIMIT 1"
    ).bind(telegramId).first<{ image_mode: number }>();
    return row?.image_mode === 1;
  } catch {
    return false;
  }
}
