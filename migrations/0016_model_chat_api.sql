-- Wire format a model proved it needs: NULL/'chat_completions' is the
-- default; 'responses' is stored when the provider refuses
-- /chat/completions and tells the client to use /v1/responses.
ALTER TABLE models ADD COLUMN chat_api TEXT;
