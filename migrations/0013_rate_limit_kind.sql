-- Separate per-user rate-limit buckets by kind ('chat' vs 'image') so /image
-- generation has its own caps and cannot consume (or be blocked by) the chat
-- bucket. Existing rows are chat counters and are carried over unchanged.
CREATE TABLE IF NOT EXISTS user_rate_limits_new (
  telegram_user_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'chat',
  window_seconds INTEGER NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (telegram_user_id, kind, window_seconds)
);

INSERT OR IGNORE INTO user_rate_limits_new
  (telegram_user_id, kind, window_seconds, window_start, count, updated_at)
SELECT telegram_user_id, 'chat', window_seconds, window_start, count, updated_at
FROM user_rate_limits;

DROP TABLE user_rate_limits;

ALTER TABLE user_rate_limits_new RENAME TO user_rate_limits;

CREATE INDEX IF NOT EXISTS idx_user_rate_limits_window_start
  ON user_rate_limits(window_start);
