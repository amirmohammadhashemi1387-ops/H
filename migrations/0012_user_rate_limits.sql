-- Per-user fixed-window counters for chat rate limiting (short: per minute,
-- long: per hour). Each row is tiny; expired buckets are removed by the
-- existing every-minute cron (see src/cleanup.ts).
CREATE TABLE IF NOT EXISTS user_rate_limits (
  telegram_user_id TEXT NOT NULL,
  window_seconds INTEGER NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (telegram_user_id, window_seconds)
);
CREATE INDEX IF NOT EXISTS idx_user_rate_limits_window_start
  ON user_rate_limits(window_start);

-- Supports the 7-day retention cleanup of processed_chat_updates.
CREATE INDEX IF NOT EXISTS idx_processed_chat_updates_updated_at
  ON processed_chat_updates(updated_at);
