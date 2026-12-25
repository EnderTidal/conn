-- 0013: report leads.
-- A visitor leaves an email on the landing page and Conn emails them the free report, once.
-- One row per address (lowercased). opted_in: 1 only if they ticked "Also send me Conn updates";
-- a later visit can tick it, never untick it (the unsubscribe link does that). sent_at: the last
-- time the report went to this address; Conn sends at most once per address per 24 hours.
-- ip_hash: SHA-256 of a fixed prefix and the visitor's address, for abuse checks only. Never shown or exported.
-- unsub_hash: SHA-256 of the one unsubscribe token in the last email; the token itself is never stored.
-- Site-level, like invites: no account owns a lead. Only account #1 (the admin) sees them.
CREATE TABLE IF NOT EXISTS report_leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  opted_in INTEGER NOT NULL DEFAULT 0 CHECK (opted_in IN (0, 1)),
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  ip_hash TEXT,
  unsub_hash TEXT,
  updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS report_leads_unsub ON report_leads (unsub_hash);
