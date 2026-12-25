-- 0009: approval rules, silent-bot owner alerts, feedback admin and account delete.
-- Runs the same on self-host (SQLite) and hosted (D1): both read these files in order.

-- Tasks carry a free kind (money, customer, lead...). '' means no kind. Approval rules match on it.
ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS tasks_kind ON tasks (org_id, kind);

-- Approval rules, one set per organization. group_id '' means any group; kind '*' means any kind.
-- action: auto_ok (a result with proof is accepted with no review) or needs_owner (always waits for the owner,
-- even with proof). Approving facts is not a rule: it is the owner's, always.
CREATE TABLE IF NOT EXISTS approval_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL DEFAULT 'owner',
  org_id TEXT NOT NULL,
  group_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('auto_ok', 'needs_owner')),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (org_id, group_id, kind));
CREATE INDEX IF NOT EXISTS approval_rules_org ON approval_rules (org_id);

-- Account delete (the grace rule): delete_at is when a locked account is purged (7 days after the request).
-- status 'locked' means every key and page of the account is shut until the owner cancels.
ALTER TABLE accounts ADD COLUMN delete_at INTEGER;

-- The audit trail is append-only. A purge is the one exception: it marks the account here, in the same
-- transaction, and the delete trigger lets rows of a marked account go. The mark is removed in that
-- transaction too, so the trail is closed again the moment the purge ends.
CREATE TABLE IF NOT EXISTS audit_purges (account_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
DROP TRIGGER IF EXISTS audit_no_delete;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit
  WHEN NOT EXISTS (SELECT 1 FROM audit_purges p WHERE p.account_id = OLD.account_id)
  BEGIN SELECT RAISE(ABORT, 'audit rows are append-only'); END;
