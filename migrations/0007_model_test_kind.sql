-- Distinguish chat smoke tests from image-generation probes so an image
-- model is only shown/selectable after a successful image probe.
ALTER TABLE model_tests ADD COLUMN test_kind TEXT NOT NULL DEFAULT 'chat';
CREATE INDEX IF NOT EXISTS idx_model_tests_model_kind ON model_tests(model_id, test_kind, id);
