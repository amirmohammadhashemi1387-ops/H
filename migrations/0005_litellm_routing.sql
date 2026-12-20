ALTER TABLE user_api_keys ADD COLUMN litellm_team_id TEXT;
ALTER TABLE user_api_keys ADD COLUMN litellm_key_ciphertext TEXT;
ALTER TABLE user_api_keys ADD COLUMN litellm_key_iv TEXT;
ALTER TABLE models ADD COLUMN litellm_model_alias TEXT;

CREATE INDEX IF NOT EXISTS idx_models_litellm_alias
  ON models(provider_key_id, litellm_model_alias);
