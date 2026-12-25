-- 0005: organizations and the audit trail.
-- One owner holds several organizations. Every bot, task, fact, group, playbook, widget and log
-- row belongs to one. All data that exists now moves into the first one, "Overall".
-- "Personal", "Work" and "Side" are made as empty shells: nothing moves into them.
-- Tables whose key must include the organization are rebuilt (bots, facts, playbooks, groups,
-- members); the others gain an org_id column. The old events table becomes the audit table,
-- and "events" is now a view over it, so there is one source of truth.
-- Audit rows are append-only: two triggers refuse any UPDATE or DELETE on them.
-- Matches the self-host store, which applies these same files in order (src/store-sqlite.mjs).
CREATE TABLE IF NOT EXISTS orgs (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL DEFAULT 'owner', name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
INSERT OR IGNORE INTO orgs (id, owner, name, position, created_at, updated_at) VALUES
  ('overall', 'owner', 'Overall', 1, CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
  ('personal', 'owner', 'Personal', 2, CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
  ('work', 'owner', 'Work', 3, CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000),
  ('side', 'owner', 'Side', 4, CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000);

-- bots: key (org_id, id). bridge keys and enroll codes stay unique across all organizations.
CREATE TABLE bots_new (
  org_id TEXT NOT NULL DEFAULT 'overall', id TEXT NOT NULL, name TEXT NOT NULL, instructions TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'waiting',
  key_hash TEXT UNIQUE, enroll_hash TEXT UNIQUE, enroll_expires INTEGER,
  last_seen INTEGER, silent INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  check_every INTEGER NOT NULL DEFAULT 5, PRIMARY KEY (org_id, id));
INSERT INTO bots_new (org_id, id, name, instructions, scope, status, key_hash, enroll_hash, enroll_expires, last_seen, silent, created_at, check_every)
  SELECT 'overall', id, name, instructions, scope, status, key_hash, enroll_hash, enroll_expires, last_seen, silent, created_at, check_every FROM bots;
DROP TABLE bots;
ALTER TABLE bots_new RENAME TO bots;

-- tasks: ids stay global; each task belongs to one organization.
ALTER TABLE tasks ADD COLUMN org_id TEXT NOT NULL DEFAULT 'overall';
DROP INDEX IF EXISTS tasks_queue;
CREATE INDEX IF NOT EXISTS tasks_org_queue ON tasks (org_id, to_bot, status, priority, id);

-- facts: key (org_id, name), so Work and Side can each have business_hours.
CREATE TABLE facts_new (
  org_id TEXT NOT NULL DEFAULT 'overall', name TEXT NOT NULL, value TEXT NOT NULL, sensitivity TEXT NOT NULL DEFAULT 'public',
  changed_in INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (org_id, name));
INSERT INTO facts_new (org_id, name, value, sensitivity, changed_in, updated_at)
  SELECT 'overall', name, value, sensitivity, changed_in, updated_at FROM facts;
DROP TABLE facts;
ALTER TABLE facts_new RENAME TO facts;

ALTER TABLE suggestions ADD COLUMN org_id TEXT NOT NULL DEFAULT 'overall';

CREATE TABLE playbooks_new (
  org_id TEXT NOT NULL DEFAULT 'overall', name TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, name, version));
INSERT INTO playbooks_new (org_id, name, version, body, created_at) SELECT 'overall', name, version, body, created_at FROM playbooks;
DROP TABLE playbooks;
ALTER TABLE playbooks_new RENAME TO playbooks;

ALTER TABLE widgets ADD COLUMN org_id TEXT NOT NULL DEFAULT 'overall';

CREATE TABLE access_groups_new (
  org_id TEXT NOT NULL DEFAULT 'overall', id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  facts TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (org_id, id));
INSERT INTO access_groups_new (org_id, id, name, description, facts, created_at, updated_at)
  SELECT 'overall', id, name, description, facts, created_at, updated_at FROM access_groups;
DROP TABLE access_groups;
ALTER TABLE access_groups_new RENAME TO access_groups;

CREATE TABLE group_members_new (
  org_id TEXT NOT NULL DEFAULT 'overall', group_id TEXT NOT NULL, bot_id TEXT NOT NULL, PRIMARY KEY (org_id, group_id, bot_id));
INSERT INTO group_members_new (org_id, group_id, bot_id) SELECT 'overall', group_id, bot_id FROM group_members;
DROP TABLE group_members;
ALTER TABLE group_members_new RENAME TO group_members;
CREATE INDEX IF NOT EXISTS group_members_bot ON group_members (org_id, bot_id);

-- The audit trail. who: actor (owner:<username>, master key, bot:<id>, system) and via (web, http, mcp).
-- org_id is NULL for owner-level rows (sign-ins, the master key, organizations list).
-- source: the data source a call went through (none yet; see stage 10, "Data sources").
-- before and after: JSON, redacted. Never a key, password, token or code.
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, org_id TEXT, actor TEXT NOT NULL, via TEXT,
  action TEXT NOT NULL, target TEXT, task_id INTEGER, source TEXT, detail TEXT, before TEXT, after TEXT);
INSERT INTO audit (id, at, org_id, actor, via, action, task_id, detail)
  SELECT id, at, 'overall', actor, 'before-audit', action, task_id, detail FROM events;
DROP TABLE events;
CREATE INDEX IF NOT EXISTS audit_org_at ON audit (org_id, at);
CREATE INDEX IF NOT EXISTS audit_actor ON audit (actor, at);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit rows are append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit rows are append-only'); END;
CREATE VIEW IF NOT EXISTS events AS SELECT id, at, org_id, actor, action, task_id, detail FROM audit;

-- Per-organization settings move under org:<id>:. Owner-level settings (keys, onboarded) stay as they are.
INSERT OR IGNORE INTO settings (key, value) SELECT 'org:overall:' || key, value FROM settings WHERE key IN ('profile_version', 'board_seeded');
INSERT OR IGNORE INTO settings (key, value) VALUES ('current_org', 'overall');
