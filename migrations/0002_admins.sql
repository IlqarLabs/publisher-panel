-- Publisher Panel — D1 schema v2: workspace admins (owner adds their own admin).
-- An admin belongs to one owner's workspace: users.owner_id points at the
-- owner, users.role is 'owner' | 'admin'. Admins can publish posts and view
-- history/smart status in the owner's workspace, but CANNOT see tokens or
-- change channels/settings or manage users (enforced in src/index.ts).
-- Existing rows: role defaults to 'owner', owner_id stays NULL (the owner).
-- Apply: npx wrangler d1 execute ilqar --remote --file=./migrations/0002_admins.sql

ALTER TABLE users ADD COLUMN owner_id TEXT REFERENCES users(id);
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'owner';

CREATE INDEX IF NOT EXISTS idx_users_owner ON users(owner_id);
