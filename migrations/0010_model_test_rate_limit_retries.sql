-- Bounded retry accounting for temporary provider HTTP 429 rate limits.
-- A rate-limited run is paused with its consecutive-retry count so the
-- every-minute cron tick can retry it a few times and then stop cleanly,
-- without confusing a provider rate limit with Cloudflare Workers AI's daily
-- neuron allocation (4006).
ALTER TABLE model_test_runs ADD COLUMN rate_limit_retries INTEGER NOT NULL DEFAULT 0;

-- Speeds up the idle cron check (active rows abandoned for 2+ minutes) so an
-- idle tick is a single tiny indexed read with zero external fetches.
CREATE INDEX IF NOT EXISTS idx_model_test_runs_updated ON model_test_runs(updated_at);
