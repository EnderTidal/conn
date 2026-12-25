-- Conn D1 schema, version 1. Same tables as SCHEMA in ../../src/store-sqlite.mjs (a test checks it).
-- Apply: npx wrangler d1 migrations apply conn --remote (only on the owner OK; see stages/09-hosted-deploy/CONTRACT.md).
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, instructions TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'waiting',
  key_hash TEXT UNIQUE, enroll_hash TEXT UNIQUE, enroll_expires INTEGER,
  last_seen INTEGER, silent INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, to_bot TEXT NOT NULL, title TEXT NOT NULL,
  brief TEXT NOT NULL DEFAULT '', priority TEXT NOT NULL DEFAULT 'normal', files TEXT NOT NULL DEFAULT '[]',
  playbook TEXT, playbook_version INTEGER, status TEXT NOT NULL DEFAULT 'queued',
  claim_id TEXT, claimed_at INTEGER, progress TEXT NOT NULL DEFAULT '[]',
  result TEXT, proof TEXT, profile_version INTEGER, stale INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL DEFAULT 'commander',
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS tasks_queue ON tasks (to_bot, status, priority, id);
CREATE TABLE IF NOT EXISTS facts (
  name TEXT PRIMARY KEY, value TEXT NOT NULL, sensitivity TEXT NOT NULL DEFAULT 'public',
  changed_in INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, value TEXT NOT NULL,
  sensitivity TEXT NOT NULL DEFAULT 'internal', source TEXT, from_actor TEXT NOT NULL,
  question_id TEXT, status TEXT NOT NULL DEFAULT 'suggested', created_at INTEGER NOT NULL, decided_at INTEGER);
CREATE TABLE IF NOT EXISTS playbooks (
  name TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (name, version));
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, task_id INTEGER, detail TEXT);
