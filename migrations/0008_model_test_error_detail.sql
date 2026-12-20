-- Sanitized provider failure reason for the latest model test, so reports can
-- show WHY tests failed (e.g. token lacks Workers AI permission) instead of
-- a bare "failed". Never contains keys: messages are truncated provider text.
ALTER TABLE model_tests ADD COLUMN error_detail TEXT;
