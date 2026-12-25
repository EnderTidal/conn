-- 0015: OAuth sign-in for the MCP server.
-- In ChatGPT, Claude.ai, Grok and other MCP connector screens the owner adds <this Conn>/mcp and clicks
-- sign in: no key to copy. Built to the MCP authorization spec (OAuth 2.1, PKCE S256 only, RFC 9728
-- protected resource metadata, RFC 8414 server metadata, RFC 7591 dynamic client registration, RFC 8707
-- resource binding). Every secret here is an opaque random token kept only as its SHA-256: no signing key,
-- so no new Worker secret.
--
-- oauth_clients: one row per registered app (site-level: an app is no account's until the owner approves it).
--   redirect_uris: JSON array, matched exactly. auth_method: none (PKCE only) or client_secret_post/basic.
-- oauth_codes: an authorization code, single use, about 60 seconds. grant_id is set when it is traded,
--   so a second try with the same code revokes what the first one got.
-- oauth_grants: one row per consent: a "connected app" on the Keys page. org_id NULL means every
--   organization (offered only to an account with a master key). Revoking it kills all its tokens at once.
-- oauth_tokens: access tokens (about 1 hour) and refresh tokens (rotate on use; a used one coming back
--   revokes the whole grant, the token family).
CREATE TABLE IF NOT EXISTS oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,
  auth_method TEXT NOT NULL DEFAULT 'none' CHECK (auth_method IN ('none', 'client_secret_post', 'client_secret_basic')),
  secret_hash TEXT,
  grant_types TEXT NOT NULL,
  created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  account TEXT NOT NULL,
  org_id TEXT,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  grant_id INTEGER,
  created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS oauth_codes_expires ON oauth_codes (expires_at);
CREATE TABLE IF NOT EXISTS oauth_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  redirect_host TEXT NOT NULL,
  org_id TEXT,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER,
  revoked_why TEXT);
CREATE INDEX IF NOT EXISTS oauth_grants_account ON oauth_grants (account);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  grant_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS oauth_tokens_grant ON oauth_tokens (grant_id);
CREATE INDEX IF NOT EXISTS oauth_tokens_expires ON oauth_tokens (expires_at);
