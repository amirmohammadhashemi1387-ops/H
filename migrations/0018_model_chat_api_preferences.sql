-- Responses-API preference per exact route/endpoint, not per model alone.
-- A provider that proved Responses directly is different from the central
-- LiteLLM hop proving it: neither may force the other route.
CREATE TABLE IF NOT EXISTS model_chat_api_preferences (
  provider_key_id TEXT NOT NULL REFERENCES user_api_keys(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL,
  route TEXT NOT NULL CHECK (route IN ('direct', 'litellm')),
  endpoint TEXT NOT NULL,
  api_format TEXT NOT NULL CHECK (api_format IN ('responses')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider_key_id, model_id, route, endpoint)
);

-- Legacy models.chat_api='responses' was learned on the direct provider
-- endpoint (model tests call the provider directly), so carry it over as a
-- direct-route preference for that exact base URL only.
INSERT OR IGNORE INTO model_chat_api_preferences
  (provider_key_id, model_id, route, endpoint, api_format, updated_at)
SELECT m.provider_key_id, m.model_id, 'direct', rtrim(k.base_url, '/'),
       'responses', CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM models m
INNER JOIN user_api_keys k ON k.id = m.provider_key_id
WHERE m.chat_api = 'responses';
