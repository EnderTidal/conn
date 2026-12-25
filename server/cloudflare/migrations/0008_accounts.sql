-- 0008: many accounts, invite-only beta sign-up.
-- An account is one tenant: its own login, master key, organizations (and through them its bots,
-- groups, facts, tasks, files, board), audit trail, feedback, votes and product-data choice.
-- Everything that exists today belongs to account #1, id 'owner': nothing moves, no row changes.
--   orgs.owner, feedback.owner, usage_counts.owner and roadmap_votes.owner already say 'owner'.
--   audit and setup_tokens gain an account column whose default, 'owner', fills every old row.
--   Settings of account #1 keep their keys; a new account's settings live under acct:<id>:.
-- Account #1 is the only admin. Admin means invite codes and the accounts list (counts only),
-- never another account's data.
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, is_admin INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active',
  email_status TEXT NOT NULL DEFAULT 'unverified', invite_id INTEGER,
  master_key_hash TEXT, setup_key_hash TEXT,
  created_at INTEGER NOT NULL, last_active_at INTEGER);
CREATE INDEX IF NOT EXISTS accounts_master_key ON accounts (master_key_hash);
CREATE INDEX IF NOT EXISTS accounts_setup_key ON accounts (setup_key_hash);
INSERT OR IGNORE INTO accounts (id, is_admin, email_status, master_key_hash, setup_key_hash, created_at, last_active_at) VALUES ('owner', 1, 'owner',
  (SELECT NULLIF(value, '') FROM settings WHERE key = 'master_key_hash'),
  (SELECT NULLIF(value, '') FROM settings WHERE key = 'commander_key_hash'),
  COALESCE((SELECT MIN(at) FROM audit), CAST(strftime('%s', 'now') AS INTEGER) * 1000),
  (SELECT MAX(at) FROM audit));

-- The audit trail is per account. Old rows are account #1's. Adding a column is not an UPDATE,
-- so the append-only triggers stay as they are.
ALTER TABLE audit ADD COLUMN account_id TEXT NOT NULL DEFAULT 'owner';
CREATE INDEX IF NOT EXISTS audit_account ON audit (account_id, id);

-- A setup link sets the login of one account.
ALTER TABLE setup_tokens ADD COLUMN account TEXT NOT NULL DEFAULT 'owner';

-- Beta invite codes, made by the admin. Only the code's SHA-256 is kept, and its last 4 characters
-- as a hint. A code works while uses < max_uses, before expires_at, and until it is revoked.
CREATE TABLE IF NOT EXISTS invites (
  id INTEGER PRIMARY KEY AUTOINCREMENT, code_hash TEXT NOT NULL UNIQUE, hint TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
  max_uses INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL,
  revoked_at INTEGER, created_by TEXT NOT NULL, created_at INTEGER NOT NULL);

-- One-time email links, sent through Resend: check the sign-up email (24 hours) and
-- reset a password (1 hour). Only the link token's SHA-256 is kept. Used once, then dead.
CREATE TABLE IF NOT EXISTS email_tokens (
  token_hash TEXT PRIMARY KEY, account TEXT NOT NULL, kind TEXT NOT NULL, email TEXT NOT NULL,
  expires_at INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS email_tokens_account ON email_tokens (account, kind, created_at);
