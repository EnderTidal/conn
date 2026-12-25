-- 0012: data sources.
-- An API key is stored once per organization and many bots use it through Conn. A bot never sees
-- the key: Conn makes the call for it. The secret is encrypted with AES-GCM using CONN_DATA_KEY
-- (a Worker secret, or an environment variable on self-host). Only the last 4 characters are kept
-- in the clear, as hint. Nothing else reads the secret: not a route, a page, a log or an audit row.
-- A source's base address is https and names one host; calls stay on that host and under its path.
-- Groups get a level on a source: read (GET only) or update (every method). A bot gets the highest
-- level any of its groups holds. Deleting a group drops its grants (core store code).
CREATE TABLE IF NOT EXISTS data_sources (
  org_id TEXT NOT NULL, name TEXT NOT NULL, base_url TEXT NOT NULL, allowed_host TEXT NOT NULL,
  auth_style TEXT NOT NULL DEFAULT 'bearer', auth_name TEXT NOT NULL DEFAULT 'Authorization',
  secret_ct TEXT NOT NULL, secret_iv TEXT NOT NULL, hint TEXT NOT NULL,
  rate_per_minute INTEGER NOT NULL DEFAULT 60, created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, rotated_at INTEGER,
  PRIMARY KEY (org_id, name));
CREATE TABLE IF NOT EXISTS source_grants (
  org_id TEXT NOT NULL, source_name TEXT NOT NULL, group_id TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('read', 'update')), created_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, source_name, group_id));
CREATE INDEX IF NOT EXISTS source_grants_group ON source_grants (org_id, group_id);
-- The rate limit counts a source's calls in the last minute from the audit trail; this keeps that count quick.
CREATE INDEX IF NOT EXISTS audit_org_target_at ON audit (org_id, target, at);
