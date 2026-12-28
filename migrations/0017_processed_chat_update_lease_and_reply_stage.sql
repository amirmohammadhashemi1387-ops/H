-- Lease ownership + reply progress for processed chat updates.
-- lease_token: unique token minted by every successful claim; only the
-- current token may heartbeat or record done/failed, so an owner that was
-- reclaimed after going stale cannot overwrite the new owner's result.
-- reply_stage: monotonic reply progress (generated -> sending -> sent) used
-- by the queue consumer to avoid retrying into a second user-visible reply.
ALTER TABLE processed_chat_updates ADD COLUMN lease_token TEXT;
ALTER TABLE processed_chat_updates ADD COLUMN reply_stage TEXT;
