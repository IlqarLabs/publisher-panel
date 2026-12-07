-- Publisher Panel — D1 schema v1 (single-owner now, per-user shaped for SaaS later)
-- Every row that holds a token/channel belongs to a user_id. v1 has exactly
-- one user (the owner); later, signup just inserts more users rows.
-- Apply: npx wrangler d1 execute DB --remote --file=./migrations/0001_init.sql

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,               -- uuid
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,       -- argon2/scrypt via WebCrypto PBKDF2; see src/lib/crypto.ts
  password_salt TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'owner',-- owner | trial | pro (billing later, not in v1)
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  platform TEXT NOT NULL,            -- telegram | bale | rubika | eitaa
  name TEXT NOT NULL,                -- display name, e.g. spiritual_mind
  address TEXT NOT NULL,             -- @handle / GUID (Rubika) / numeric id (Eitaa)
  token_enc TEXT,                    -- AES-GCM encrypted bot/API token (NULL until entered)
  token_hint TEXT,                   -- last 4 chars, for display only
  link_finder_url TEXT,              -- per-channel index-post URL (link-finder button)
  channel_link TEXT,                 -- footer link appended to every post
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, platform)
);

CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  source TEXT NOT NULL DEFAULT 'panel', -- panel | telegram (smart)
  telegram_message_id INTEGER,       -- source message id, for dedupe
  text TEXT NOT NULL DEFAULT '',
  kind TEXT,                         -- text | photo | audio | video | document | album
  file_key TEXT,                     -- R2 key of original file
  file_name TEXT,                    -- canonical name, e.g. "علی مقدم - مناجات ....mp3"
  file_size INTEGER,
  status TEXT NOT NULL DEFAULT 'draft', -- draft | published | scheduled
  scheduled_at INTEGER,
  missing_files TEXT NOT NULL DEFAULT '[]', -- JSON [{name,size,reason}] when Telegram download failed
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS post_files (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES posts(id),
  r2_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  file_name TEXT NOT NULL,
  size INTEGER NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES posts(id),
  platform TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | sent | failed
  external_id TEXT,                  -- message id on that platform (for edit/delete)
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  UNIQUE(post_id, platform)
);

CREATE TABLE IF NOT EXISTS settings (
  user_id TEXT NOT NULL REFERENCES users(id),
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);
-- settings keys (per user): smart_source_channel, smart_enabled,
-- compress_enabled, compress_target_mb (12|19|32|48, default 19),
-- telegram_link_finder_url, bale_link_finder_url, signature, header_template

CREATE TABLE IF NOT EXISTS smart_state (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  telegram_offset INTEGER NOT NULL DEFAULT 0, -- getUpdates offset, monotonic, never rewinds
  forwarded_ids TEXT NOT NULL DEFAULT '[]',   -- JSON array of forwarded telegram_message_id (dedupe)
  last_run_at INTEGER,
  last_note TEXT,
  poll_lock_until INTEGER NOT NULL DEFAULT 0, -- one poll at a time (see smart.ts)
  webhook_active INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS templates (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_posts_user_created ON posts(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_deliveries_post ON deliveries(post_id);
CREATE INDEX IF NOT EXISTS idx_posts_tg_msg ON posts(telegram_message_id);
