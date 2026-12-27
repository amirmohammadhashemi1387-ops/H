/**
 * Opportunistic stale-state cleanup. Runs on the existing every-minute cron
 * (once per minute is already a strong throttle), so no extra Wrangler cron
 * is needed. Both DELETEs are bounded by the indexes added in migration 0012.
 */
export const PROCESSED_UPDATE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface StaleStateCleanupResult {
  processedUpdatesDeleted: number;
  rateLimitBucketsDeleted: number;
}

export async function cleanupStaleState(
  db: D1Database,
  now = Date.now()
): Promise<StaleStateCleanupResult> {
  const staleBefore = now - PROCESSED_UPDATE_RETENTION_MS;
  const processed = await db.prepare(
    "DELETE FROM processed_chat_updates WHERE created_at < ? AND updated_at < ?"
  ).bind(staleBefore, staleBefore).run();
  const buckets = await db.prepare(
    "DELETE FROM user_rate_limits WHERE window_start + (window_seconds * 1000) <= ?"
  ).bind(now).run();
  return {
    processedUpdatesDeleted: Number(processed.meta?.changes ?? 0),
    rateLimitBucketsDeleted: Number(buckets.meta?.changes ?? 0)
  };
}
