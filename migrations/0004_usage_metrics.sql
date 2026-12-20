ALTER TABLE usage_logs ADD COLUMN latency_ms INTEGER;
ALTER TABLE usage_logs ADD COLUMN request_status TEXT NOT NULL DEFAULT 'success'
  CHECK (request_status IN ('success', 'failed'));
ALTER TABLE usage_logs ADD COLUMN cost_source TEXT;
ALTER TABLE usage_logs ADD COLUMN used_fallback INTEGER NOT NULL DEFAULT 0
  CHECK (used_fallback IN (0, 1));

CREATE INDEX IF NOT EXISTS idx_usage_logs_model_metrics
  ON usage_logs(provider_key_id, model_id, created_at);
