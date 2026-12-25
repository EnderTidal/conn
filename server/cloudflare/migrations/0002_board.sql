-- Conn D1 schema, version 2: the owner's board (dashboard widgets). Matches SCHEMA in ../../src/store-sqlite.mjs.
-- Safe on the live database: it only adds a table. The master key lives in the settings table, which already exists.
-- Apply: npx wrangler d1 migrations apply conn --remote (only on the owner OK; see stages/09-hosted-deploy/CONTRACT.md).
CREATE TABLE IF NOT EXISTS widgets (
  id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL DEFAULT 'owner', kind TEXT NOT NULL,
  title TEXT NOT NULL, config TEXT NOT NULL DEFAULT '{}', position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
