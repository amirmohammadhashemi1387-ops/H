CREATE TABLE IF NOT EXISTS optimization_releases (
  release_id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  activated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  notes TEXT
);

-- This checkpoint starts a clean measurement window for the new optimization
-- analytics. Future optimization releases should add a new unique checkpoint.
INSERT OR IGNORE INTO optimization_releases (release_id, label, notes)
VALUES (
  'optimization-analytics-v2',
  'Optimization analytics v2',
  'Introduces comparable before/after usage and savings reporting.'
);
