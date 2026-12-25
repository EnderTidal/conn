-- 0010: resource locks and task chains.
-- Locks: a bot takes a named lock (browser:gmail-main, doc:handbook) for a lease of 1 to 60 minutes.
-- Per organization: one row per (org, name). A row whose expires_at has passed counts as free.
-- Audit rows (taken, released, expired, broken) go to the audit trail, not here.
CREATE TABLE IF NOT EXISTS locks (
  org_id TEXT NOT NULL, name TEXT NOT NULL, holder TEXT NOT NULL,
  taken_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, name));
CREATE INDEX IF NOT EXISTS locks_holder ON locks (org_id, holder);

-- Task chains. A task may carry the next step: next_step is JSON {to, title, brief_template, next},
-- nested for the steps after it. chain_id ties the steps together; chain_step is 1-based and
-- chain_total is the number of steps (at most 10). chain_flag is set when a step stops the chain:
-- 'failed' (the step reported failure) or 'refused' (the next bot could not take the step).
ALTER TABLE tasks ADD COLUMN next_step TEXT;
ALTER TABLE tasks ADD COLUMN chain_id TEXT;
ALTER TABLE tasks ADD COLUMN chain_step INTEGER;
ALTER TABLE tasks ADD COLUMN chain_total INTEGER;
ALTER TABLE tasks ADD COLUMN chain_flag TEXT;
