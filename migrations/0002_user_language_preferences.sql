CREATE TABLE IF NOT EXISTS user_language_preferences (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  language TEXT NOT NULL DEFAULT 'fa'
    CHECK (language IN ('fa','en','ar','de','fr','es','ru','tr')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

INSERT OR IGNORE INTO user_language_preferences (user_id, language)
SELECT id, language FROM users;
