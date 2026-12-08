-- Publisher Panel — D1 schema v3: album pending queue.
-- Telegram albums arrive as separate channel_post updates sharing a
-- media_group_id, sometimes split across getUpdates polls. The old code
-- forwarded only the first item and skipped the rest, so a 6-photo album
-- reached the other platforms as one single photo. Now incomplete albums
-- are buffered in smart_state.pending_queue (JSON array of PendingEntry:
-- singles and groups, in Telegram order) until the album is complete —
-- no new item for that group in a whole poll, or 10 items, or 10 min old
-- — and then forwarded as ONE grouped post. Singles after an incomplete
-- album wait behind it in the same queue, so order is preserved.
-- Apply: npx wrangler d1 execute ilqar --remote --file=./migrations/0003_pending_albums.sql

ALTER TABLE smart_state ADD COLUMN pending_queue TEXT NOT NULL DEFAULT '[]';
