-- Idempotency ledger for chat updates processed through the Cloudflare Queue.
-- A Telegram update_id is claimed atomically before the AI model is called so
-- duplicate queue deliveries can never run the same (paid/slow) request twice.
CREATE TABLE IF NOT EXISTS processed_chat_updates (
  update_id INTEGER PRIMARY KEY,
  chat_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_processed_chat_updates_status
  ON processed_chat_updates(status, updated_at);
