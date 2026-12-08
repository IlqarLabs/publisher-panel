-- Publisher Panel — D1 schema v4: per-platform captions on posts.
-- Parity with the old Muse panel: a post can carry a separate caption per
-- channel (JSON {telegram, bale, rubika, eitaa}); empty entries fall back
-- to the main text. Stored on the post row so scheduled posts and retries
-- keep them.
-- Apply: npx wrangler d1 execute ilqar --remote --file=./migrations/0004_platform_texts.sql

ALTER TABLE posts ADD COLUMN platform_texts TEXT NOT NULL DEFAULT '{}';
