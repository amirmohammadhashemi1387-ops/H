-- Record why a model attempt failed (including the primary error that
-- triggered a fallback) so fallback causes are visible in D1, not lost.
ALTER TABLE usage_logs ADD COLUMN error_message TEXT;
