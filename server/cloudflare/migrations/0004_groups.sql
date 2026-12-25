-- 0004: role-based groups. A group holds the facts its members may see.
-- A bot sees the union of its groups' facts. The per-bot fact list (bots.scope) is retired:
-- each bot's old list becomes a group named after the bot, so live bots keep the same access.
-- bots.scope stays as an empty, unused column (D1 and SQLite keep the table as it is).
-- Also: each bot has its own check-in interval in minutes, default 5.
ALTER TABLE bots ADD COLUMN check_every INTEGER NOT NULL DEFAULT 5;
CREATE TABLE IF NOT EXISTS access_groups (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  facts TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS group_members (
  group_id TEXT NOT NULL, bot_id TEXT NOT NULL, PRIMARY KEY (group_id, bot_id));
CREATE INDEX IF NOT EXISTS group_members_bot ON group_members (bot_id);
INSERT OR IGNORE INTO access_groups (id, name, description, facts, created_at, updated_at)
  SELECT id, name, 'Made from this bot''s old fact list.', scope, created_at, created_at FROM bots WHERE scope != '[]';
INSERT OR IGNORE INTO group_members (group_id, bot_id) SELECT id, id FROM bots WHERE scope != '[]';
UPDATE bots SET scope = '[]' WHERE scope != '[]';
