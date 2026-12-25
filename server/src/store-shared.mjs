// Pieces both stores share (self-host SQLite and Cloudflare D1). Plain code, no imports.
// Settings that belong to one organization. Every other setting is owner-level.
export const ORG_SETTINGS = ["profile_version", "board_seeded"];
export const orgSettingKey = (org, key) => (ORG_SETTINGS.includes(key) ? `org:${org}:${key}` : key);

// The audit filters, shared by both stores. org "owner" means owner-level rows (org_id NULL).
// account: every query is held to one account (migration 0008). The store always sets it.
export function auditWhere({ account = "owner", org, actor, action, since, until, before_id } = {}) {
  const where = ["account_id = ?"], args = [account];
  if (org === "owner") where.push("org_id IS NULL");
  else if (org) { where.push("org_id = ?"); args.push(org); }
  if (actor) { where.push("actor = ?"); args.push(actor); }
  if (action) { where.push("action = ?"); args.push(action); }
  if (since) { where.push("at >= ?"); args.push(Number(since)); }
  if (until) { where.push("at < ?"); args.push(Number(until)); }
  if (before_id) { where.push("id < ?"); args.push(Number(before_id)); }
  return { sql: where.length ? "WHERE " + where.join(" AND ") : "", args };
}
export const ROLLUP_SQL = `SELECT o.id, o.name, o.position,
  (SELECT COUNT(*) FROM bots b WHERE b.org_id = o.id AND b.status = 'active') AS bots_active,
  (SELECT COUNT(*) FROM bots b WHERE b.org_id = o.id AND b.status = 'active' AND b.silent = 1) AS bots_silent,
  (SELECT COUNT(*) FROM bots b WHERE b.org_id = o.id AND b.status = 'waiting') AS bots_waiting,
  (SELECT COUNT(*) FROM tasks t WHERE t.org_id = o.id AND t.status = 'queued') AS tasks_queued,
  (SELECT COUNT(*) FROM tasks t WHERE t.org_id = o.id AND t.status = 'claimed') AS tasks_working,
  (SELECT COUNT(*) FROM tasks t WHERE t.org_id = o.id AND t.status = 'needs_review') AS tasks_to_review,
  (SELECT COUNT(*) FROM tasks t WHERE t.org_id = o.id AND t.status = 'waiting_on_owner') AS tasks_asking,
  (SELECT COUNT(*) FROM tasks t WHERE t.org_id = o.id AND t.status = 'done') AS tasks_done,
  (SELECT COUNT(*) FROM tasks t WHERE t.org_id = o.id AND t.status = 'failed') AS tasks_failed,
  (SELECT COUNT(*) FROM tasks t WHERE t.org_id = o.id AND t.status = 'done' AND t.updated_at >= ?) AS done_today,
  (SELECT COUNT(*) FROM facts f WHERE f.org_id = o.id) AS facts,
  (SELECT COUNT(*) FROM suggestions s WHERE s.org_id = o.id AND s.status = 'suggested')
    + (SELECT COUNT(*) FROM corpus_suggestions c WHERE c.org_id = o.id AND c.status = 'suggested')
    + (SELECT COUNT(*) FROM corpus_requests r WHERE r.org_id = o.id AND r.status = 'waiting_on_owner') AS suggestions_waiting,
  (SELECT MAX(at) FROM audit a WHERE a.org_id = o.id) AS last_activity
  FROM orgs o WHERE o.owner = ? ORDER BY o.position, o.id`;

// ---------- accounts (migration 0008) ----------
// Account #1 is 'owner': its settings keep their old keys. Any other account's live under acct:<id>:.
export const accountSettingKey = (account, key) => (account === "owner" ? key : `acct:${account}:${key}`);
export const siteSettingKey = (key) => `site:${key}`;
// Org command keys (migration 0014): an org row is always read without its key fingerprint.
export const ORG_COLS = "id, owner, name, position, created_at, updated_at, command_key_hint, command_key_made_at";
export const ORG_KEY_SQL = {
  list: `SELECT ${ORG_COLS} FROM orgs WHERE owner = ? ORDER BY position, id`,
  get: `SELECT ${ORG_COLS} FROM orgs WHERE id = ? AND owner = ?`,
  byHash: `SELECT ${ORG_COLS} FROM orgs WHERE command_key_hash = ? AND owner = ?`,
  // Overwrites the fingerprint, so the old key dies in the same statement. NULLs revoke.
  set: "UPDATE orgs SET command_key_hash = ?, command_key_hint = ?, command_key_made_at = ? WHERE id = ? AND owner = ?",
};
export const ACCOUNT_SQL = {
  get: "SELECT * FROM accounts WHERE id = ?",
  ids: "SELECT id FROM accounts ORDER BY created_at, id",
  count: "SELECT COUNT(*) AS n FROM accounts",
  // A master key, or the setup key while no master key exists, names one account.
  byKeyHash: "SELECT id FROM accounts WHERE master_key_hash = ?1 OR (setup_key_hash = ?1 AND (master_key_hash IS NULL OR master_key_hash = '')) LIMIT 1",
  ofOrgKey: "SELECT owner AS account FROM orgs WHERE command_key_hash = ?",
  ofBotKey: "SELECT o.owner AS account FROM bots b JOIN orgs o ON o.id = b.org_id WHERE b.key_hash = ? AND b.status = 'active'",
  ofEnrollCode: "SELECT o.owner AS account FROM bots b JOIN orgs o ON o.id = b.org_id WHERE b.enroll_hash = ?",
  ofSetupToken: "SELECT account FROM setup_tokens WHERE token_hash = ?",
  loginByUsername: "SELECT * FROM logins WHERE username_lc = ?",
  // One statement: the row goes in only while the site is under its cap, so two sign-ups cannot pass it together.
  insertIfRoom: "INSERT INTO accounts (id, invite_id, created_at, last_active_at) SELECT ?1, ?2, ?3, ?3 WHERE (SELECT COUNT(*) FROM accounts) < ?4",
  touch: "UPDATE accounts SET last_active_at = ?1 WHERE id = ?2 AND (last_active_at IS NULL OR last_active_at < ?3)",
  setKey: (col) => `UPDATE accounts SET ${col === "setup" ? "setup_key_hash" : "master_key_hash"} = NULLIF(?, '') WHERE id = ?`,
  // The admin's list: counts only, never another account's content.
  list: `SELECT a.id, a.is_admin, a.status, a.email_status, a.invite_id, a.created_at, a.last_active_at, l.username, l.email,
    (SELECT COUNT(*) FROM orgs o WHERE o.owner = a.id) AS orgs,
    (SELECT COUNT(*) FROM bots b JOIN orgs o ON o.id = b.org_id WHERE o.owner = a.id AND b.status != 'archived') AS bots,
    (SELECT COUNT(*) FROM tasks t JOIN orgs o ON o.id = t.org_id WHERE o.owner = a.id) AS tasks
    FROM accounts a LEFT JOIN logins l ON l.id = a.id ORDER BY a.created_at, a.id`,
};
export const INVITE_SQL = {
  insert: "INSERT INTO invites (code_hash, hint, note, max_uses, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  list: "SELECT id, hint, note, max_uses, uses, expires_at, revoked_at, created_by, created_at FROM invites ORDER BY id DESC LIMIT 500",
  get: "SELECT id, hint, note, max_uses, uses, expires_at, revoked_at, created_by, created_at FROM invites WHERE id = ?",
  revoke: "UPDATE invites SET revoked_at = ?1 WHERE id = ?2 AND revoked_at IS NULL RETURNING id",
  // One statement: a use counts only while the code is good, so a code can never be over-used.
  use: "UPDATE invites SET uses = uses + 1 WHERE code_hash = ?1 AND revoked_at IS NULL AND expires_at > ?2 AND uses < max_uses RETURNING id, hint, uses, max_uses",
  refund: "UPDATE invites SET uses = uses - 1 WHERE id = ? AND uses > 0",
};
// Open sign-up: a round of self-serve spots, kept in three site settings.
// claim: one statement, so two sign-ups can never take the same last spot. It counts only while open.
export const OPEN_SQL = {
  claim: `UPDATE settings SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'site:open_slots_used'
    AND CAST(value AS INTEGER) < COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'site:open_slots'), 0)
    AND (SELECT value FROM settings WHERE key = 'site:open_signup') = '1' RETURNING CAST(value AS INTEGER) AS used`,
  refund: "UPDATE settings SET value = CAST(CAST(value AS INTEGER) - 1 AS TEXT) WHERE key = 'site:open_slots_used' AND CAST(value AS INTEGER) > 0",
  // Uses still open on live invite codes: room the cap keeps for them.
  pendingInvites: "SELECT COALESCE(SUM(max_uses - uses), 0) AS n FROM invites WHERE revoked_at IS NULL AND expires_at > ? AND uses < max_uses",
};
// One-time email links: verify (24 hours) and reset (1 hour). The token is used up by one statement.
export const EMAIL_SQL = {
  insert: "INSERT INTO email_tokens (token_hash, account, kind, email, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  peek: "SELECT account, kind, email, expires_at FROM email_tokens WHERE token_hash = ?1 AND kind = ?2 AND used_at IS NULL AND expires_at > ?3",
  use: "UPDATE email_tokens SET used_at = ?1 WHERE token_hash = ?2 AND kind = ?3 AND used_at IS NULL AND expires_at > ?1 RETURNING account, email",
  recent: "SELECT COUNT(*) AS n FROM email_tokens WHERE account = ? AND kind = ? AND created_at > ?",
  setStatus: "UPDATE accounts SET email_status = ? WHERE id = ?",
  loginByEmail: "SELECT * FROM logins WHERE lower(email) = ? ORDER BY created_at LIMIT 1",
};
// Requests from signed-out visitors ("Ask for an invite", "Get the report"), kept as feedback of the site.
export const SITE_OWNER = "_site";
// Report leads (migration 0013): one row per address. opted_in only goes up here; the unsubscribe link takes it down.
// claim: one statement, so two quick submits can never both send: it marks the send only if the last one is over a day old.
export const LEAD_SQL = {
  upsert: `INSERT INTO report_leads (email, opted_in, created_at, ip_hash, updated_at) VALUES (?1, ?2, ?3, ?4, ?3)
    ON CONFLICT(email) DO UPDATE SET opted_in = MAX(opted_in, excluded.opted_in), ip_hash = excluded.ip_hash, updated_at = excluded.updated_at
    RETURNING id, email, opted_in, created_at, sent_at`,
  claim: "UPDATE report_leads SET sent_at = ?1, unsub_hash = ?2 WHERE email = ?3 AND (sent_at IS NULL OR sent_at <= ?4) RETURNING id, opted_in",
  unclaim: "UPDATE report_leads SET sent_at = ?1 WHERE email = ?2",
  peekUnsub: "SELECT id, opted_in FROM report_leads WHERE unsub_hash = ?",
  unsubscribe: "UPDATE report_leads SET opted_in = 0, unsub_hash = NULL, updated_at = ?1 WHERE unsub_hash = ?2 RETURNING id",
  counts: "SELECT COUNT(*) AS leads, COALESCE(SUM(opted_in), 0) AS opted_in FROM report_leads",
  list: "SELECT email, opted_in, created_at, sent_at FROM report_leads ORDER BY id DESC LIMIT 10000",
};


// ---------- approval rules, account delete, feedback admin (migration 0009) ----------
// Rules are one set per organization (the store is held to one org). group_id '' is any group.
export const RULE_SQL = {
  list: "SELECT * FROM approval_rules WHERE org_id = ? ORDER BY kind, group_id, id",
  get: "SELECT * FROM approval_rules WHERE org_id = ? AND id = ?",
  find: "SELECT * FROM approval_rules WHERE org_id = ? AND group_id = ? AND kind = ?",
  insert: "INSERT INTO approval_rules (account_id, org_id, group_id, kind, action, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  update: "UPDATE approval_rules SET action = ?, updated_at = ?, created_by = ? WHERE org_id = ? AND id = ?",
  delete: "DELETE FROM approval_rules WHERE org_id = ? AND id = ?",
  deleteForGroup: "DELETE FROM approval_rules WHERE org_id = ? AND group_id = ?",
};
// Account delete: the lock and its date. The purge is one list of statements, run in one transaction.
export const ACCOUNT_DELETE_SQL = {
  setDeletion: "UPDATE accounts SET status = ?, delete_at = ? WHERE id = ?",
  due: "SELECT id FROM accounts WHERE status = 'locked' AND delete_at IS NOT NULL AND delete_at <= ? AND is_admin = 0 ORDER BY delete_at, id",
};
// Admin's view of feedback across accounts. Site requests (owner '_site') are not feedback of an account.
export const ADMIN_FEEDBACK_SQL = {
  list: `SELECT f.*, l.username AS owner_username FROM feedback f LEFT JOIN logins l ON l.id = f.owner
    WHERE f.owner != '${SITE_OWNER}' ORDER BY f.id DESC LIMIT 500`,
  get: `SELECT * FROM feedback WHERE owner != '${SITE_OWNER}' AND id = ?`,
  setStatus: `UPDATE feedback SET status = ?, updated_at = ? WHERE owner != '${SITE_OWNER}' AND id = ? RETURNING *`,
};
// Every row of one account, in the order that keeps foreign-looking links valid. The account's audit rows go
// too (the trigger allows them only while the mark is in place), then one tombstone goes into account #1's trail.
export function purgeStatements(account, at) {
  const orgs = "SELECT id FROM orgs WHERE owner = ?";
  const feedback = "SELECT id FROM feedback WHERE owner = ?";
  const acctPrefix = `acct:${account}:`;
  return [
    ["INSERT INTO audit_purges (account_id, at) VALUES (?, ?)", [account, at]],
    [`DELETE FROM task_file_chunks WHERE file_id IN (SELECT f.id FROM task_files f WHERE f.org_id IN (${orgs}))`, [account]],
    [`DELETE FROM task_files WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM tasks WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM group_members WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM access_groups WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM bots WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM facts WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM suggestions WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM playbooks WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM wiki_pages WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM wiki_versions WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM corpus_tables WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM corpus_rows WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM corpus_suggestions WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM corpus_requests WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM widgets WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM approval_rules WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM locks WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM bot_usage WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM source_grants WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM data_sources WHERE org_id IN (${orgs})`, [account]],
    [`DELETE FROM feedback_file_chunks WHERE file_id IN (SELECT ff.id FROM feedback_files ff WHERE ff.feedback_id IN (${feedback}))`, [account]],
    [`DELETE FROM feedback_files WHERE feedback_id IN (${feedback})`, [account]],
    ["DELETE FROM feedback WHERE owner = ?", [account]],
    ["DELETE FROM roadmap_votes WHERE owner = ?", [account]],
    ["DELETE FROM usage_counts WHERE owner = ?", [account]],
    ["DELETE FROM email_tokens WHERE account = ?", [account]],
    ["DELETE FROM setup_tokens WHERE account = ?", [account]],
    // connected apps (migration 0015): the account's grants, their tokens and any code not yet traded
    ["DELETE FROM oauth_tokens WHERE grant_id IN (SELECT id FROM oauth_grants WHERE account = ?)", [account]],
    ["DELETE FROM oauth_grants WHERE account = ?", [account]],
    ["DELETE FROM oauth_codes WHERE account = ?", [account]],
    // sign-in failures are kept by username (user:<name>): this account's go with its login
    ["DELETE FROM login_failures WHERE k = 'user:' || (SELECT username_lc FROM logins WHERE id = ?)", [account]],
    ["DELETE FROM logins WHERE id = ?", [account]],
    [`DELETE FROM settings WHERE key IN (SELECT 'org:' || id || ':profile_version' FROM orgs WHERE owner = ?) OR key IN (SELECT 'org:' || id || ':board_seeded' FROM orgs WHERE owner = ?)`, [account, account]],
    ["DELETE FROM settings WHERE substr(key, 1, ?) = ?", [acctPrefix.length, acctPrefix]],
    ["DELETE FROM orgs WHERE owner = ?", [account]],
    ["DELETE FROM accounts WHERE id = ?", [account]],
    ["DELETE FROM audit WHERE account_id = ?", [account]],
    ["DELETE FROM audit_purges WHERE account_id = ?", [account]],
    ["INSERT INTO audit (at, account_id, org_id, actor, via, action, target, task_id, source, detail, before, after) VALUES (?, 'owner', NULL, 'system', NULL, 'account_purged', ?, NULL, NULL, ?, NULL, NULL)",
      [at, `account:${account}`, `account ${account} purged after its grace period; its rows are gone`]],
  ];
}
// ---------- the corpus: business tables, their approved rows, and suggested rows (migration 0017) ----------
// putTable: version is the new one. A row saved by someone else since (another version) is left alone: no row comes back.
export const CORPUS_SQL = {
  tables: "SELECT * FROM corpus_tables WHERE org_id = ? ORDER BY position, id",
  putTable: `INSERT INTO corpus_tables (org_id, id, name, description, cols, group_ids, all_bots, hidden, position, version, created_by, created_at, updated_by, updated_at, rights, personal)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(org_id, id) DO UPDATE SET name = excluded.name, rights = excluded.rights, personal = excluded.personal, description = excluded.description, cols = excluded.cols, group_ids = excluded.group_ids,
      all_bots = excluded.all_bots, hidden = excluded.hidden, position = excluded.position, version = excluded.version, updated_by = excluded.updated_by, updated_at = excluded.updated_at
    WHERE corpus_tables.version = excluded.version - 1 RETURNING version`,
  counts: "SELECT table_id, COUNT(*) AS n FROM corpus_rows WHERE org_id = ? GROUP BY table_id",
  count: "SELECT COUNT(*) AS n FROM corpus_rows WHERE org_id = ? AND table_id = ?",
  rows: "SELECT * FROM corpus_rows WHERE org_id = ? AND table_id = ? AND id > ? ORDER BY id LIMIT ?",
  row: "SELECT * FROM corpus_rows WHERE org_id = ? AND table_id = ? AND id = ?",
  insertRow: "INSERT INTO corpus_rows (org_id, table_id, vals, wiki, version, created_by, created_at, updated_by, updated_at) VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6, ?5, ?6) RETURNING id",
  updateRow: `UPDATE corpus_rows SET vals = ?1, wiki = ?2, version = version + 1, updated_by = ?3, updated_at = ?4
    WHERE org_id = ?5 AND table_id = ?6 AND id = ?7 AND version = ?8 RETURNING id`,
  deleteRow: "DELETE FROM corpus_rows WHERE org_id = ? AND table_id = ? AND id = ?",
  deleteRowSuggestions: "DELETE FROM corpus_suggestions WHERE org_id = ? AND table_id = ? AND row_id = ?",
  insertSuggestion: `INSERT INTO corpus_suggestions (org_id, table_id, row_id, is_change, is_delete, vals, wiki, source, from_actor, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  suggestion: "SELECT * FROM corpus_suggestions WHERE org_id = ? AND id = ?",
  suggestions: "SELECT * FROM corpus_suggestions WHERE org_id = ? ORDER BY id",
  suggestionsBy: "SELECT * FROM corpus_suggestions WHERE org_id = ? AND status = ? ORDER BY id",
  decide: "UPDATE corpus_suggestions SET status = ?, decided_at = ? WHERE org_id = ? AND id = ? AND status = 'suggested' RETURNING *",
  reopen: "UPDATE corpus_suggestions SET status = 'suggested', decided_at = NULL WHERE org_id = ? AND id = ?",
  setSuggestionRow: "UPDATE corpus_suggestions SET row_id = ? WHERE org_id = ? AND id = ?",
  // what waits for the owner's OK (migration 0019)
  insertRequest: "INSERT INTO corpus_requests (org_id, kind, table_id, row_id, detail, source, from_actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
  request: "SELECT * FROM corpus_requests WHERE org_id = ? AND id = ?",
  requests: "SELECT * FROM corpus_requests WHERE org_id = ? ORDER BY id",
  requestsBy: "SELECT * FROM corpus_requests WHERE org_id = ? AND status = ? ORDER BY id",
  decideRequest: "UPDATE corpus_requests SET status = ?, decided_at = ? WHERE org_id = ? AND id = ? AND status = 'waiting_on_owner' RETURNING *",
  reopenRequest: "UPDATE corpus_requests SET status = 'waiting_on_owner', decided_at = NULL WHERE org_id = ? AND id = ?",
  closeRowRequests: `UPDATE corpus_requests SET source = '', status = CASE WHEN status = 'waiting_on_owner' THEN 'closed' ELSE status END, decided_at = COALESCE(decided_at, ?)
    WHERE org_id = ? AND table_id = ? AND row_id = ?`,
};
// Rights (migration 0018). A table shared before it: whoever read it may suggest new rows, and nothing else.
export const NO_RIGHTS = Object.freeze({ read: false, add: "no", change: "no", delete: "no" });
const SHARED_BEFORE = { read: true, add: "approval", change: "no", delete: "no" };
export const sharesToRights = (groups, allBots) => ({ all_bots: { ...(allBots ? SHARED_BEFORE : NO_RIGHTS) }, groups: Object.fromEntries(groups.map((g) => [g, { ...SHARED_BEFORE }])) });
export const readersOf = (rights) => Object.keys(rights.groups).filter((g) => rights.groups[g].read);
// Tables that hold personal details unless the owner says otherwise (migration 0019).
export const PERSONAL_TABLES = ["people", "customers"];
export const corpusTable = (r) => r && { id: r.id, name: r.name, description: r.description, columns: JSON.parse(r.cols), rights: r.rights ? JSON.parse(r.rights) : sharesToRights(JSON.parse(r.group_ids), !!r.all_bots), hidden: !!r.hidden,
  personal: r.personal === null || r.personal === undefined ? PERSONAL_TABLES.includes(r.id) : !!r.personal, position: r.position, version: r.version, created_by: r.created_by, created_at: r.created_at, updated_by: r.updated_by, updated_at: r.updated_at };
export const corpusRow = (r) => (r ? { ...r, vals: JSON.parse(r.vals), wiki: JSON.parse(r.wiki) } : null);
export const corpusSuggestion = (r) => (r ? { ...r, vals: JSON.parse(r.vals), wiki: JSON.parse(r.wiki), is_change: !!r.is_change, is_delete: !!r.is_delete } : null);
export const corpusTableArgs = (org, t) => [org, t.id, t.name, t.description, JSON.stringify(t.columns), JSON.stringify(readersOf(t.rights)), t.rights.all_bots.read ? 1 : 0, t.hidden ? 1 : 0, t.position, t.version, t.created_by, t.created_at, t.updated_by, t.updated_at, JSON.stringify(t.rights), t.personal ? 1 : 0];
export const corpusRequest = (r) => (r ? { ...r, detail: JSON.parse(r.detail) } : null);
export const corpusRequestArgs = (org, r) => [org, r.kind, r.table_id, r.row_id ?? null, JSON.stringify(r.detail), r.source, r.from_actor, r.created_at];
export const corpusSuggestionArgs = (org, s) => [org, s.table_id, s.row_id, s.is_change ? 1 : 0, s.is_delete ? 1 : 0, JSON.stringify(s.vals), JSON.stringify(s.wiki), s.source, s.from_actor, s.created_at];
// ---------- usage caps and reported spend (migration 0011) ----------
// One row per bot per day (UTC). reserve: counts a claim against the day's task cap and spend cap in one
// statement, and returns no row when either cap is already reached, so two claims can never pass a cap
// together. A null cap means no cap. release: gives the slot back when the claim found no task.
export const USAGE_SQL = {
  reserve: `INSERT INTO bot_usage (org_id, bot_id, day, claims, spend_usd, tokens, updated_at) VALUES (?1, ?2, ?3, 1, 0, 0, ?4)
    ON CONFLICT(org_id, bot_id, day) DO UPDATE SET claims = claims + 1, updated_at = ?4
    WHERE (?5 IS NULL OR claims < ?5) AND (?6 IS NULL OR spend_usd < ?6) RETURNING claims`,
  release: "UPDATE bot_usage SET claims = claims - 1 WHERE org_id = ?1 AND bot_id = ?2 AND day = ?3 AND claims > 0",
  // What a bot reports adds to the day's spend and tokens (the amount since its last report).
  report: `INSERT INTO bot_usage (org_id, bot_id, day, claims, spend_usd, tokens, updated_at) VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6)
    ON CONFLICT(org_id, bot_id, day) DO UPDATE SET spend_usd = spend_usd + excluded.spend_usd, tokens = tokens + excluded.tokens, updated_at = excluded.updated_at`,
  since: "SELECT bot_id, day, claims, spend_usd, tokens FROM bot_usage WHERE org_id = ?1 AND day >= ?2 ORDER BY day, bot_id",
};

// ---------- OAuth sign-in for MCP (migration 0015) ----------
// Site-level tables. Codes and tokens are found by their SHA-256 only. Using a code or a refresh token is
// one statement each, so two requests can never both trade the same one.
export const OAUTH_SQL = {
  insertClient: "INSERT INTO oauth_clients (id, name, redirect_uris, auth_method, secret_hash, grant_types, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  getClient: "SELECT * FROM oauth_clients WHERE id = ?",
  insertCode: `INSERT INTO oauth_codes (code_hash, client_id, account, org_id, redirect_uri, code_challenge, resource, scope, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  useCode: "UPDATE oauth_codes SET used_at = ?1 WHERE code_hash = ?2 AND used_at IS NULL RETURNING *",
  getCode: "SELECT * FROM oauth_codes WHERE code_hash = ?",
  setCodeGrant: "UPDATE oauth_codes SET grant_id = ? WHERE code_hash = ?",
  insertGrant: `INSERT INTO oauth_grants (account, client_id, client_name, redirect_host, org_id, resource, scope, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  getGrant: "SELECT * FROM oauth_grants WHERE id = ?",
  listGrants: "SELECT * FROM oauth_grants WHERE account = ? ORDER BY (revoked_at IS NOT NULL), id DESC LIMIT 200",
  revokeGrant: "UPDATE oauth_grants SET revoked_at = ?1, revoked_why = ?2 WHERE id = ?3 AND revoked_at IS NULL RETURNING id",
  touchGrant: "UPDATE oauth_grants SET last_used_at = ?1 WHERE id = ?2 AND (last_used_at IS NULL OR last_used_at < ?3)",
  insertToken: "INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
  // A good access token: not expired, and its grant not revoked. Revoking the grant kills it at once.
  access: `SELECT g.*, t.expires_at AS token_expires_at FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id
    WHERE t.token_hash = ?1 AND t.kind = 'access' AND t.expires_at > ?2 AND g.revoked_at IS NULL`,
  useRefresh: "UPDATE oauth_tokens SET used_at = ?1 WHERE token_hash = ?2 AND kind = 'refresh' AND used_at IS NULL RETURNING *",
  getToken: "SELECT * FROM oauth_tokens WHERE token_hash = ?",
  cleanCodes: "DELETE FROM oauth_codes WHERE expires_at < ?",
  cleanTokens: "DELETE FROM oauth_tokens WHERE expires_at < ?",
};
