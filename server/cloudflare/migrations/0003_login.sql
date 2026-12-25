-- Conn D1 schema, version 3: the owner's username and password, setup links, failed sign-ins.
-- Matches SCHEMA in ../../src/store-sqlite.mjs. Safe on the live database: it only adds tables.
-- Apply: npx wrangler d1 migrations apply conn --remote (only on the owner OK; see stages/09-hosted-deploy/CONTRACT.md).
CREATE TABLE IF NOT EXISTS logins (
  id TEXT PRIMARY KEY, username TEXT NOT NULL, username_lc TEXT NOT NULL UNIQUE, email TEXT NOT NULL DEFAULT '',
  pw_hash TEXT NOT NULL, pw_salt TEXT NOT NULL, pw_rounds INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS setup_tokens (
  token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS login_failures (
  id INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS login_failures_k ON login_failures (k, at);
