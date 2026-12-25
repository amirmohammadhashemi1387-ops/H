-- Durable continuation state for model testing. Each connection test writes
-- one row; the every-minute Cron Trigger resumes rows that are paused (hop cap
-- reached, image batch awaiting the 15-minute cron budget, or a self-fetch hop
-- that could not be scheduled) or abandoned (active but untouched for 2+
-- minutes). This keeps every self-fetch chain at <= 8 hops, far below the
-- Cloudflare Workers 16-invocation loop limit (error 1019).
CREATE TABLE IF NOT EXISTS model_test_runs (
  key_id TEXT PRIMARY KEY REFERENCES user_api_keys(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  progress_message_id INTEGER NOT NULL,
  language TEXT NOT NULL DEFAULT 'fa',
  report_state_json TEXT,
  hop INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','paused')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_model_test_runs_resume ON model_test_runs(state, updated_at);
