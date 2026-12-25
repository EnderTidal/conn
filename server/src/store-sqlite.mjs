// SQLite storage for Conn, using Node's built-in node:sqlite.
//
// The store contract: the core (core.mjs) only talks to the methods below and awaits every call.
// A store may answer each one directly (this file: node:sqlite is synchronous) or with a promise
// (cloudflare/src/store-d1.mjs: D1 is async). Both stores have the same methods, names and results.
// Every method that must be atomic (claimNext, enroll) is a single SQL statement.
//
// Organizations (migration 0005): the store has two levels.
//   The base store: owner-level things (settings, the login, sign-in limits, organizations, the
//   audit trail, a bridge key lookup across all organizations, the all-organizations roll-up).
//   store.forOrg(id): the same method names as before organizations, every one held to that one
//   organization. The core for an organization only ever gets that scoped store, so a bot or a
//   page in Work has no method that can reach Side's rows.
// The schema is the D1 migrations themselves (cloudflare/migrations/*.sql), applied in order and
// recorded in conn_migrations, so self-host and hosted can never drift apart.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { auditWhere, orgSettingKey, ROLLUP_SQL, ORG_SETTINGS, accountSettingKey, siteSettingKey, ACCOUNT_SQL, INVITE_SQL, OPEN_SQL, EMAIL_SQL, SITE_OWNER, RULE_SQL, ACCOUNT_DELETE_SQL, ADMIN_FEEDBACK_SQL, purgeStatements, USAGE_SQL, LEAD_SQL, OAUTH_SQL, ORG_KEY_SQL, corpusTable, corpusRow, corpusSuggestion, corpusTableArgs, corpusSuggestionArgs, corpusRequest, corpusRequestArgs, CORPUS_SQL } from "./store-shared.mjs";
export { ORG_SETTINGS, orgSettingKey } from "./store-shared.mjs";

export const MIGRATIONS_DIR = new URL("../cloudflare/migrations/", import.meta.url);
export const migrationFiles = () => readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()
  .map((name) => ({ name, sql: readFileSync(new URL(name, MIGRATIONS_DIR), "utf8") }));

// The data step of 0004 (the same statements as the end of 0004_groups.sql). The worker test runs it on a pre-groups bot.
export const MIGRATE_0004 = `
INSERT OR IGNORE INTO access_groups (id, name, description, facts, created_at, updated_at)
  SELECT id, name, 'Made from this bot''s old fact list.', scope, created_at, created_at FROM bots WHERE scope != '[]';
INSERT OR IGNORE INTO group_members (group_id, bot_id) SELECT id, id FROM bots WHERE scope != '[]';
UPDATE bots SET scope = '[]' WHERE scope != '[]';
`;

// Applies every migration not yet recorded. A database made before this runner existed (by the old
// open code, which built everything through 0004) is recorded as through 0004 first.
export function migrate(db) {
  const has = (sql, ...a) => !!db.prepare(sql).get(...a);
  if (!has("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conn_migrations'")) {
    db.exec("CREATE TABLE conn_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
    if (has("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bots'")) {
      const files = migrationFiles();
      for (const f of files.filter((m) => m.name < "0004")) db.exec(f.sql); // all IF NOT EXISTS
      const m4 = files.find((m) => m.name.startsWith("0004"));
      const hasCol = has("SELECT 1 FROM pragma_table_info('bots') WHERE name = 'check_every'");
      db.exec(hasCol ? m4.sql.replace(/^ALTER TABLE bots ADD COLUMN check_every.*$/m, "") : m4.sql);
      for (const f of files.filter((m) => m.name < "0005")) db.prepare("INSERT INTO conn_migrations VALUES (?, ?)").run(f.name, Date.now());
    }
  }
  const done = new Set(db.prepare("SELECT name FROM conn_migrations").all().map((r) => r.name));
  for (const f of migrationFiles()) {
    if (done.has(f.name)) continue;
    db.exec("BEGIN");
    try { db.exec(f.sql); db.prepare("INSERT INTO conn_migrations VALUES (?, ?)").run(f.name, Date.now()); db.exec("COMMIT"); }
    catch (e) { db.exec("ROLLBACK"); throw e; }
  }
}

const json = (v) => JSON.stringify(v ?? null);
// bots.scope is retired (migration 0004): access comes from groups, so the store never hands it out.
const bot = (r) => { if (!r) return r; const { scope: _retired, ...b } = r; return { ...b, silent: !!b.silent }; };
const group = (r) => r && { ...r, facts: JSON.parse(r.facts) };
const widget = (r) => r && { ...r, config: JSON.parse(r.config) };
const wiki = (r) => { if (!r) return r; const { group_ids, ...rest } = r; return { ...rest, groups: JSON.parse(group_ids || "[]"), all_bots: !!r.all_bots }; };
const task = (r) => r && { ...r, files: JSON.parse(r.files), progress: JSON.parse(r.progress), facts: JSON.parse(r.facts || "[]"), stale: !!r.stale, result_table: r.result_table ? JSON.parse(r.result_table) : null, next_step: r.next_step ? JSON.parse(r.next_step) : null, asks: JSON.parse(r.asks || "[]"), answer_seen: r.answer_seen === undefined || r.answer_seen === null ? true : !!r.answer_seen };
const auditRow = (r) => r && { ...r, before: r.before ? JSON.parse(r.before) : null, after: r.after ? JSON.parse(r.after) : null };
const enc = (c, v) => (["facts", "files", "progress", "config", "result_table", "next_step", "asks"].includes(c) ? json(v) : typeof v === "boolean" ? Number(v) : v);

export function openSqliteStore(path = ":memory:") {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  migrate(db);
  const cache = new Map();
  const fix = (args) => args.map((a) => (a === undefined ? null : a));
  const q = (sql) => {
    if (!cache.has(sql)) {
      const s = db.prepare(sql);
      cache.set(sql, { run: (...a) => s.run(...fix(a)), get: (...a) => s.get(...fix(a)), all: (...a) => s.all(...fix(a)) });
    }
    return cache.get(sql);
  };
  const tx = (fn) => { db.exec("BEGIN"); try { fn(); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; } };
  const getSetting = (key) => q("SELECT value FROM settings WHERE key = ?").get(key)?.value ?? null;
  const setSetting = (key, value) => { q("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value)); };

  // ---------- site-level: accounts, invites, requests from visitors (migration 0008) ----------
  // Used by the site layer (site.mjs) only. Never hands one account's content to another.
  const site = {
    getAccount: (id) => q(ACCOUNT_SQL.get).get(id) ?? null,
    accountIds: () => q(ACCOUNT_SQL.ids).all().map((r) => r.id),
    countAccounts: () => q(ACCOUNT_SQL.count).get().n,
    accountByKeyHash: (h) => q(ACCOUNT_SQL.byKeyHash).get(h)?.id ?? null,
    accountOfBotKey: (h) => q(ACCOUNT_SQL.ofBotKey).get(h)?.account ?? null,
    accountOfOrgKey: (h) => q(ACCOUNT_SQL.ofOrgKey).get(h)?.account ?? null,
    accountOfEnrollCode: (h) => q(ACCOUNT_SQL.ofEnrollCode).get(h)?.account ?? null,
    accountOfSetupToken: (h) => q(ACCOUNT_SQL.ofSetupToken).get(h)?.account ?? null,
    loginByUsername: (lc) => q(ACCOUNT_SQL.loginByUsername).get(lc) ?? null,
    insertAccountIfRoom: (a, cap) => Number(q(ACCOUNT_SQL.insertIfRoom).run(a.id, a.invite_id ?? null, a.created_at, cap).changes) === 1,
    touchAccount: (id, at, olderThan) => { q(ACCOUNT_SQL.touch).run(at, id, olderThan); },
    listAccounts: () => q(ACCOUNT_SQL.list).all(),
    insertInvite: (i) => Number(q(INVITE_SQL.insert).run(i.code_hash, i.hint, i.note, i.max_uses, i.expires_at, i.created_by, i.created_at).lastInsertRowid),
    listInvites: () => q(INVITE_SQL.list).all(),
    getInvite: (id) => q(INVITE_SQL.get).get(id) ?? null,
    revokeInvite: (id, at) => !!q(INVITE_SQL.revoke).get(at, id),
    useInvite: (h, at) => q(INVITE_SQL.use).get(h, at) ?? null,
    refundInvite: (id) => { q(INVITE_SQL.refund).run(id); },
    insertEmailToken: (t) => { q(EMAIL_SQL.insert).run(t.token_hash, t.account, t.kind, t.email, t.expires_at, t.created_at); },
    peekEmailToken: (h, kind, at) => q(EMAIL_SQL.peek).get(h, kind, at) ?? null,
    useEmailToken: (h, kind, at) => q(EMAIL_SQL.use).get(at, h, kind) ?? null,
    countEmailTokens: (account, kind, since) => q(EMAIL_SQL.recent).get(account, kind, since).n,
    setEmailStatus: (account, status) => { q(EMAIL_SQL.setStatus).run(status, account); },
    loginByEmail: (lc) => q(EMAIL_SQL.loginByEmail).get(lc) ?? null,
    claimOpenSlot: () => q(OPEN_SQL.claim).get()?.used ?? null,
    refundOpenSlot: () => { q(OPEN_SQL.refund).run(); },
    pendingInviteUses: (at) => Number(q(OPEN_SQL.pendingInvites).get(at).n),
    getSiteSetting: (key) => getSetting(siteSettingKey(key)),
    setSiteSetting: (key, value) => setSetting(siteSettingKey(key), value),
    insertRequest: (f) => Number(q(`INSERT INTO feedback (owner, kind, body, status, via, created_at, updated_at) VALUES ('${SITE_OWNER}', ?, ?, 'new', 'web', ?, ?)`)
      .run(f.kind, f.body, f.created_at, f.created_at).lastInsertRowid),
    listRequests: () => q(`SELECT * FROM feedback WHERE owner = '${SITE_OWNER}' ORDER BY id DESC LIMIT 500`).all(),
    getRequest: (id) => q(`SELECT * FROM feedback WHERE owner = '${SITE_OWNER}' AND id = ?`).get(id) ?? null,
    // Report leads (migration 0013), site-level.
    upsertLead: (l) => ({ ...q(LEAD_SQL.upsert).get(l.email, l.opted_in ? 1 : 0, l.at, l.ip_hash ?? null) }),
    claimLeadSend: (email, at, unsubHash, before) => { const r = q(LEAD_SQL.claim).get(at, unsubHash, email, before); return r ? { ...r } : null; },
    unclaimLeadSend: (email, sentAt) => { q(LEAD_SQL.unclaim).run(sentAt ?? null, email); },
    peekLeadUnsub: (h) => { const r = q(LEAD_SQL.peekUnsub).get(h); return r ? { ...r } : null; },
    unsubscribeLead: (h, at) => !!q(LEAD_SQL.unsubscribe).get(at, h),
    leadCounts: () => { const r = q(LEAD_SQL.counts).get(); return { leads: Number(r.leads), opted_in: Number(r.opted_in) }; },
    listLeads: () => q(LEAD_SQL.list).all().map((r) => ({ ...r })),
    // Site-level audit rows (sign-ups refused, visitor requests) go to the admin account's trail.
    appendSiteAudit: (e) => accountLevel("owner").appendAudit(e),
    // Account delete and the admin's feedback view (migration 0009). Site-level: each names its account.
    setAccountDeletion: (id, status, deleteAt) => { q(ACCOUNT_DELETE_SQL.setDeletion).run(status, deleteAt ?? null, id); },
    dueDeletions: (at) => q(ACCOUNT_DELETE_SQL.due).all(at).map((r) => r.id),
    // One transaction: the audit mark, every row of the account, then one tombstone in account #1's trail.
    purgeAccount: (id, at) => tx(() => { for (const [sql, args] of purgeStatements(id, at)) q(sql).run(...args); }),
    listAllFeedback: () => q(ADMIN_FEEDBACK_SQL.list).all(),
    getAnyFeedback: (id) => q(ADMIN_FEEDBACK_SQL.get).get(id) ?? null,
    setAnyFeedbackStatus: (id, status, at) => q(ADMIN_FEEDBACK_SQL.setStatus).get(status, at, id) ?? null,
    // OAuth sign-in for MCP (migration 0015), site-level. Codes and tokens only by their SHA-256.
    oauthInsertClient: (c) => { q(OAUTH_SQL.insertClient).run(c.id, c.name, c.redirect_uris, c.auth_method, c.secret_hash ?? null, c.grant_types, c.created_at); },
    oauthGetClient: (id) => { const r = q(OAUTH_SQL.getClient).get(id); return r ? { ...r } : null; },
    oauthInsertCode: (c) => { q(OAUTH_SQL.insertCode).run(c.code_hash, c.client_id, c.account, c.org_id ?? null, c.redirect_uri, c.code_challenge, c.resource, c.scope, c.expires_at, c.created_at); },
    oauthUseCode: (h, at) => { const r = q(OAUTH_SQL.useCode).get(at, h); return r ? { ...r } : null; },
    oauthGetCode: (h) => { const r = q(OAUTH_SQL.getCode).get(h); return r ? { ...r } : null; },
    oauthSetCodeGrant: (h, grantId) => { q(OAUTH_SQL.setCodeGrant).run(grantId, h); },
    oauthInsertGrant: (g) => Number(q(OAUTH_SQL.insertGrant).run(g.account, g.client_id, g.client_name, g.redirect_host, g.org_id ?? null, g.resource, g.scope, g.created_at).lastInsertRowid),
    oauthGetGrant: (id) => { const r = q(OAUTH_SQL.getGrant).get(id); return r ? { ...r } : null; },
    oauthListGrants: (account) => q(OAUTH_SQL.listGrants).all(account).map((r) => ({ ...r })),
    oauthRevokeGrant: (id, at, why) => !!q(OAUTH_SQL.revokeGrant).get(at, why, id),
    oauthTouchGrant: (id, at, olderThan) => { q(OAUTH_SQL.touchGrant).run(at, id, olderThan); },
    oauthInsertToken: (t) => { q(OAUTH_SQL.insertToken).run(t.token_hash, t.grant_id, t.kind, t.expires_at, t.created_at); },
    oauthAccess: (h, at) => { const r = q(OAUTH_SQL.access).get(h, at); return r ? { ...r } : null; },
    oauthUseRefresh: (h, at) => { const r = q(OAUTH_SQL.useRefresh).get(at, h); return r ? { ...r } : null; },
    oauthGetToken: (h) => { const r = q(OAUTH_SQL.getToken).get(h); return r ? { ...r } : null; },
    oauthCleanup: (at) => { q(OAUTH_SQL.cleanCodes).run(at); q(OAUTH_SQL.cleanTokens).run(at); },
  };

  // ---------- one account: owner-level things ----------
  // account 'owner' is account #1 (all data from before 0008). Every method below is held to one account.
  const accounts = new Map();
  function accountLevel(account) {
    if (accounts.has(account)) return accounts.get(account);
    const akey = (key) => accountSettingKey(account, key);
    const getA = (key) => getSetting(akey(key));
    const setA = (key, value) => {
      setSetting(akey(key), value);
      // The key fingerprints are mirrored on the account row, so a key names its account in one lookup.
      if (key === "master_key_hash") q(ACCOUNT_SQL.setKey("master")).run(String(value ?? ""), account);
      if (key === "commander_key_hash") q(ACCOUNT_SQL.setKey("setup")).run(String(value ?? ""), account);
    };
    const base = {
      ...site,
      account,
      close: () => db.close(),
      getSetting: getA, setSetting: setA,

      // organizations: only this account's
      listOrgs: () => q(ORG_KEY_SQL.list).all(account),
      getOrg: (id) => q(ORG_KEY_SQL.get).get(id, account) ?? null,
      // org command keys (migration 0014): found by fingerprint; set, replaced or cleared in one statement
      orgByCommandKeyHash: (h) => q(ORG_KEY_SQL.byHash).get(h, account) ?? null,
      setOrgCommandKey: (id, hash, hint, made_at) => { q(ORG_KEY_SQL.set).run(hash, hint, made_at, id, account); },
      insertOrg: (o) => { q("INSERT INTO orgs (id, owner, name, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(o.id, account, o.name, o.position, o.created_at, o.created_at); },
      updateOrg: (id, fields) => {
        const cols = Object.keys(fields);
        if (cols.length) q(`UPDATE orgs SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ? AND owner = ?`).run(...cols.map((c) => fields[c]), id, account);
      },
      rollup: (dayStart) => q(ROLLUP_SQL).all(dayStart, account),

      // A bridge key or an enroll code works in exactly one organization of one account: the answer carries org_id.
      botByKeyHash: (h) => bot(q("SELECT b.* FROM bots b JOIN orgs o ON o.id = b.org_id WHERE b.key_hash = ? AND b.status = 'active' AND o.owner = ?").get(h, account)),
      // One statement: the code is used up the moment it works, so it can never work twice.
      enroll: (codeHash, keyHash, now) => bot(q(`UPDATE bots SET key_hash = ?, enroll_hash = NULL, enroll_expires = NULL,
          status = 'active', last_seen = ?, silent = 0
        WHERE enroll_hash = ? AND enroll_expires > ? AND status != 'revoked' AND org_id IN (SELECT id FROM orgs WHERE owner = ?) RETURNING *`).get(keyHash, now, codeHash, now, account)),

      // the audit trail: append-only. There is no update or delete here, and triggers refuse them in SQL.
      appendAudit: (e) => Number(q(`INSERT INTO audit (at, account_id, org_id, actor, via, action, target, task_id, source, detail, before, after)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(e.at, account, e.org_id ?? null, e.actor, e.via ?? null, e.action, e.target ?? null, e.task_id ?? null,
        e.source ?? null, e.detail ?? null, e.before == null ? null : json(e.before), e.after == null ? null : json(e.after)).lastInsertRowid),
      queryAudit: (filters = {}) => {
        const { sql, args } = auditWhere({ ...filters, account });
        return db.prepare(`SELECT * FROM audit ${sql} ORDER BY id DESC LIMIT ?`).all(...args, Math.min(Number(filters.limit) || 200, 5000)).map(auditRow);
      },
      auditActors: () => q("SELECT DISTINCT actor FROM audit WHERE account_id = ? ORDER BY actor").all(account).map((r) => r.actor),
      auditActions: () => q("SELECT DISTINCT action FROM audit WHERE account_id = ? ORDER BY action").all(account).map((r) => r.action),

      // this account's login (row id = the account id), setup links and failed sign-ins
      getLogin: () => q("SELECT * FROM logins WHERE id = ?").get(account) ?? null,
      putLogin: (l) => { q(`INSERT INTO logins (id, username, username_lc, email, pw_hash, pw_salt, pw_rounds, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET username = excluded.username, username_lc = excluded.username_lc,
          email = excluded.email, pw_hash = excluded.pw_hash, pw_salt = excluded.pw_salt, pw_rounds = excluded.pw_rounds, updated_at = excluded.updated_at`)
        .run(account, l.username, l.username_lc, l.email, l.pw_hash, l.pw_salt, l.pw_rounds, l.now, l.now); },
      insertSetupToken: (h, expires, now) => { q("INSERT INTO setup_tokens (token_hash, expires_at, created_at, account) VALUES (?, ?, ?, ?)").run(h, expires, now, account); },
      getSetupToken: (h, now) => q("SELECT * FROM setup_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? AND account = ?").get(h, now, account) ?? null,
      // One statement: the link is used up the moment it works, so it can never work twice.
      useSetupToken: (h, now) => q("UPDATE setup_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? AND account = ? RETURNING *").get(now, h, now, account) ?? null,
      addLoginFailure: (k, at) => { q("INSERT INTO login_failures (k, at) VALUES (?, ?)").run(k, at); q("DELETE FROM login_failures WHERE at < ?").run(at - 86_400_000); },
      countLoginFailures: (k, since) => q("SELECT COUNT(*) AS n FROM login_failures WHERE k = ? AND at > ?").get(k, since).n,
      // roadmap votes (totals count every account; "mine" is this one), feedback and its screenshot, opt-in usage counts.
      listVotes: () => q("SELECT item_id, COUNT(*) AS n, MAX(owner = ?) AS mine FROM roadmap_votes GROUP BY item_id").all(account),
      hasVote: (item) => !!q("SELECT 1 AS x FROM roadmap_votes WHERE owner = ? AND item_id = ?").get(account, item),
      addVote: (item, at) => { q("INSERT OR IGNORE INTO roadmap_votes (owner, item_id, at) VALUES (?, ?, ?)").run(account, item, at); },
      removeVote: (item) => { q("DELETE FROM roadmap_votes WHERE owner = ? AND item_id = ?").run(account, item); },
      insertFeedback: (f) => Number(q(`INSERT INTO feedback (owner, kind, body, rating, roadmap_item, status, via, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'new', ?, ?, ?)`).run(account, f.kind, f.body, f.rating, f.roadmap_item, f.via, f.created_at, f.created_at).lastInsertRowid),
      listFeedback: () => q("SELECT * FROM feedback WHERE owner = ? ORDER BY id DESC LIMIT 500").all(account),
      getFeedback: (id) => q("SELECT * FROM feedback WHERE owner = ? AND id = ?").get(account, id) ?? null,
      setFeedbackStatus: (id, status, at) => q("UPDATE feedback SET status = ?, updated_at = ? WHERE owner = ? AND id = ? RETURNING *").get(status, at, account, id) ?? null,
      insertFeedbackFile: (m, chunks) => {
        let id;
        tx(() => {
          id = Number(q("INSERT INTO feedback_files (feedback_id, name, mime, size, sha256, chunks, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
            .run(m.feedback_id, m.name, m.mime, m.size, m.sha256, chunks.length, m.created_at).lastInsertRowid);
          chunks.forEach((data, seq) => q("INSERT INTO feedback_file_chunks (file_id, seq, data) VALUES (?, ?, ?)").run(id, seq, data));
        });
        return id;
      },
      listFeedbackFiles: () => q("SELECT f.* FROM feedback_files f JOIN feedback b ON b.id = f.feedback_id WHERE b.owner = ? ORDER BY f.id").all(account),
      getFeedbackFile: (id) => q("SELECT f.* FROM feedback_files f JOIN feedback b ON b.id = f.feedback_id WHERE b.owner = ? AND f.id = ?").get(account, id) ?? null,
      feedbackFileData: (id) => q("SELECT c.data FROM feedback_file_chunks c JOIN feedback_files f ON f.id = c.file_id JOIN feedback b ON b.id = f.feedback_id WHERE b.owner = ? AND c.file_id = ? ORDER BY c.seq").all(account, id).map((r) => r.data).join(""),
      bumpUsage: (day, kind, name) => { q(`INSERT INTO usage_counts (owner, day, kind, name, n) VALUES (?, ?, ?, ?, 1)
        ON CONFLICT(owner, day, kind, name) DO UPDATE SET n = n + 1`).run(account, day, kind, name); },
      listUsage: () => q("SELECT day, kind, name, n FROM usage_counts WHERE owner = ? ORDER BY day DESC, kind, name LIMIT 2000").all(account),
      clearUsage: () => Number(q("DELETE FROM usage_counts WHERE owner = ?").run(account).changes),
      // for tests: run raw SQL (the append-only test uses it to try an UPDATE)
      rawExec: (sql) => db.exec(sql),
      rawAll: (sql) => db.prepare(sql).all(),
      forAccount: (id) => accountLevel(id),
      // Moves a bot and its queued tasks to another organization of this account, in one transaction.
      // Claimed tasks go back to the queue first. Group links are dropped (groups are per organization).
      // Done tasks, files and audit rows stay where they were.
      moveBot: (src, dst, id, at) => {
        let out;
        tx(() => {
          const own = q("SELECT COUNT(*) AS n FROM orgs WHERE owner = ? AND id IN (?, ?)").get(account, src, dst).n;
          if (own !== 2) throw new Error("both organizations must be this account's");
          const groups = q("DELETE FROM group_members WHERE org_id = ? AND bot_id = ? RETURNING group_id").all(src, id).map((r) => r.group_id);
          q("UPDATE tasks SET status = 'queued', claim_id = NULL, claimed_at = NULL, updated_at = ? WHERE org_id = ? AND to_bot = ? AND status = 'claimed'").run(at, src, id);
          const tasks = q("UPDATE tasks SET org_id = ?, updated_at = ? WHERE org_id = ? AND to_bot = ? AND status = 'queued' RETURNING id").all(dst, at, src, id).map((r) => r.id);
          q("UPDATE bots SET org_id = ? WHERE org_id = ? AND id = ?").run(dst, src, id);
          out = { groups, tasks };
        });
        return out;
      },
    };
    // ---------- one organization ----------
    const scoped = new Map();
    base.forOrg = (org) => {
      if (typeof org !== "string" || !org) throw new Error("forOrg needs an organization id");
      if (scoped.has(org)) return scoped.get(org);
      const s = {
        ...base,
        org,
        // org settings (profile_version, board_seeded) under org:<id>:; every other key is this account's.
        getSetting: (key) => (ORG_SETTINGS.includes(key) ? getSetting(orgSettingKey(org, key)) : getA(key)),
        setSetting: (key, value) => (ORG_SETTINGS.includes(key) ? setSetting(orgSettingKey(org, key), value) : setA(key, value)),
  
        // bots
        insertBot: (b) => { q("INSERT INTO bots (org_id, id, name, instructions, status, enroll_hash, enroll_expires, created_at, check_every) VALUES (?, ?, ?, ?, 'waiting', ?, ?, ?, ?)")
          .run(org, b.id, b.name, b.instructions, b.enroll_hash, b.enroll_expires, b.created_at, b.check_every ?? 5); },
        getBot: (id) => bot(q("SELECT * FROM bots WHERE org_id = ? AND id = ?").get(org, id)),
        // Only an archived bot is ever deleted (core.mjs checks too). Its tasks and audit rows stay.
        deleteBot: (id) => tx(() => { q("DELETE FROM group_members WHERE org_id = ? AND bot_id = ?").run(org, id); q("DELETE FROM bots WHERE org_id = ? AND id = ? AND status = 'archived'").run(org, id); }),
        // Only a key of this organization: a Work page asking about a Side key gets nothing.
        botByKeyHash: (h) => bot(q("SELECT * FROM bots WHERE org_id = ? AND key_hash = ? AND status = 'active'").get(org, h)),
        listBots: () => q("SELECT * FROM bots WHERE org_id = ? ORDER BY created_at, id").all(org).map(bot),
        updateBot: (id, fields) => {
          const cols = Object.keys(fields);
          if (!cols.length) return;
          q(`UPDATE bots SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE org_id = ? AND id = ?`).run(...cols.map((c) => enc(c, fields[c])), org, id);
        },
  
        // tasks
        insertTask: (t) => Number(q(`INSERT INTO tasks (org_id, to_bot, title, brief, priority, files, playbook, created_by, created_at, updated_at, kind, facts, next_step, chain_id, chain_step, chain_total)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(org, t.to_bot, t.title, t.brief, t.priority, json(t.files), t.playbook, t.created_by, t.created_at, t.created_at, t.kind ?? "", json(t.facts ?? []),
          t.next_step ? json(t.next_step) : null, t.chain_id ?? null, t.chain_step ?? null, t.chain_total ?? null).lastInsertRowid),
        getTask: (id) => task(q("SELECT * FROM tasks WHERE org_id = ? AND id = ?").get(org, id)),
        listTasks: ({ to_bot, status, limit = 200 } = {}) => {
          const where = ["org_id = ?"], args = [org];
          if (to_bot) { where.push("to_bot = ?"); args.push(to_bot); }
          if (status) { where.push("status = ?"); args.push(status); }
          return q(`SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`).all(...args, limit).map(task);
        },
        // One statement picks and claims the next task, so two callers can never get the same one.
        claimNext: (botId, claimId, now, _playbookVersionOf, profileVersion) => task(q(`UPDATE tasks SET status = 'claimed', claim_id = ?, claimed_at = ?,
            updated_at = ?, attempts = attempts + 1, profile_version = ?
          WHERE id = (SELECT id FROM tasks WHERE org_id = ? AND to_bot = ? AND status = 'queued'
            ORDER BY CASE priority WHEN 'urgent' THEN 0 ELSE 1 END, id LIMIT 1) AND status = 'queued'
          RETURNING *`).get(claimId, now, now, profileVersion, org, botId)),
        // Changes a task only if the caller still holds the claim it names.
        updateClaimed: (id, claimId, fields) => {
          const cols = Object.keys(fields);
          return task(q(`UPDATE tasks SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE org_id = ? AND id = ? AND claim_id = ? AND status = 'claimed' RETURNING *`)
            .get(...cols.map((c) => enc(c, fields[c])), org, id, claimId));
        },
        updateTask: (id, fields, onlyIfStatusIn) => {
          const cols = Object.keys(fields);
          const guard = onlyIfStatusIn ? ` AND status IN (${onlyIfStatusIn.map(() => "?").join(", ")})` : "";
          return task(q(`UPDATE tasks SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE org_id = ? AND id = ?${guard} RETURNING *`)
            .get(...cols.map((c) => enc(c, fields[c])), org, id, ...(onlyIfStatusIn ?? [])));
        },
        claimedBy: (botId) => q("SELECT * FROM tasks WHERE org_id = ? AND to_bot = ? AND status = 'claimed'").all(org, botId).map(task),

        // usage caps and reported spend (migration 0011). Counted per UTC day, held to this organization.
        reserveClaim: (botId, day, now, capTasks, capSpend) => !!q(USAGE_SQL.reserve).get(org, botId, day, now, capTasks, capSpend),
        releaseClaim: (botId, day) => { q(USAGE_SQL.release).run(org, botId, day); },
        reportUsage: (botId, day, spend, tokens, now) => { q(USAGE_SQL.report).run(org, botId, day, spend, tokens, now); },
        usageSince: (day) => q(USAGE_SQL.since).all(org, day).map((r) => ({ ...r })),
  
  
        // files a bot handed in with a result or progress note, in chunks (task_file_chunks)
        insertFile: (m, chunks) => {
          let id;
          tx(() => {
            id = Number(q(`INSERT INTO task_files (org_id, task_id, name, mime, size, sha256, part, chunks, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
              .run(org, m.task_id, m.name, m.mime, m.size, m.sha256, m.part, chunks.length, m.created_by, m.created_at).lastInsertRowid);
            chunks.forEach((data, seq) => q("INSERT INTO task_file_chunks (file_id, seq, data) VALUES (?, ?, ?)").run(id, seq, data));
          });
          return id;
        },
        listFiles: (taskId) => q("SELECT * FROM task_files WHERE org_id = ? AND task_id = ? ORDER BY id").all(org, taskId),
        getFile: (id) => q("SELECT * FROM task_files WHERE org_id = ? AND id = ?").get(org, id) ?? null,
        fileData: (id) => q("SELECT c.data FROM task_file_chunks c JOIN task_files f ON f.id = c.file_id WHERE f.org_id = ? AND f.id = ? ORDER BY c.seq").all(org, id).map((r) => r.data).join(""),
        // resource locks (migration 0010): one row per name, per organization. Expired rows count as free.
        getLock: (name) => q("SELECT * FROM locks WHERE org_id = ? AND name = ?").get(org, name) ?? null,
        // One statement: the row is taken only if it is free (expired) or already the caller's.
        takeLock: (l) => q(`INSERT INTO locks (org_id, name, holder, taken_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)
          ON CONFLICT (org_id, name) DO UPDATE SET holder = excluded.holder, taken_at = excluded.taken_at, expires_at = excluded.expires_at
          WHERE locks.expires_at <= ?4 OR locks.holder = excluded.holder
          RETURNING name, holder, taken_at, expires_at`).get(org, l.name, l.holder, l.now, l.expires_at) ?? null,
        renewLock: (name, holder, now, expires) => q("UPDATE locks SET expires_at = ? WHERE org_id = ? AND name = ? AND holder = ? AND expires_at > ? RETURNING name, holder, taken_at, expires_at")
          .get(expires, org, name, holder, now) ?? null,
        releaseLock: (name, holder) => q("DELETE FROM locks WHERE org_id = ? AND name = ? AND holder = ? RETURNING name, holder, taken_at, expires_at").get(org, name, holder) ?? null,
        breakLock: (name) => q("DELETE FROM locks WHERE org_id = ? AND name = ? RETURNING name, holder, taken_at, expires_at").get(org, name) ?? null,
        releaseBotLocks: (holder) => q("DELETE FROM locks WHERE org_id = ? AND holder = ? RETURNING name").all(org, holder).map((r) => r.name),
        listLocks: (now) => q("SELECT name, holder, taken_at, expires_at FROM locks WHERE org_id = ? AND expires_at > ? ORDER BY name").all(org, now),
        // Deletes the rows whose lease has run out, and returns them (so the sweep can audit each one).
        expireLocks: (now) => q("DELETE FROM locks WHERE org_id = ? AND expires_at <= ? RETURNING name, holder, expires_at").all(org, now),

        // groups (roles): a group holds facts; a bot sees the union of its groups' facts
        listGroups: () => q("SELECT * FROM access_groups WHERE org_id = ? ORDER BY name, id").all(org).map(group),
        getGroup: (id) => group(q("SELECT * FROM access_groups WHERE org_id = ? AND id = ?").get(org, id)),
        insertGroup: (g) => { q("INSERT INTO access_groups (org_id, id, name, description, facts, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(org, g.id, g.name, g.description, json(g.facts), g.created_at, g.created_at); },
        updateGroup: (id, fields) => {
          const cols = Object.keys(fields);
          if (!cols.length) return;
          q(`UPDATE access_groups SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE org_id = ? AND id = ?`).run(...cols.map((c) => enc(c, fields[c])), org, id);
        },
        deleteGroup: (id) => tx(() => { q("DELETE FROM group_members WHERE org_id = ? AND group_id = ?").run(org, id); q(RULE_SQL.deleteForGroup).run(org, id); q("DELETE FROM source_grants WHERE org_id = ? AND group_id = ?").run(org, id); q("DELETE FROM access_groups WHERE org_id = ? AND id = ?").run(org, id); }),
        listMembers: () => q("SELECT group_id, bot_id FROM group_members WHERE org_id = ? ORDER BY group_id, bot_id").all(org),
        groupsOfBot: (botId) => q("SELECT g.* FROM access_groups g JOIN group_members m ON m.org_id = g.org_id AND m.group_id = g.id WHERE g.org_id = ? AND m.bot_id = ? ORDER BY g.name, g.id").all(org, botId).map(group),
        setBotGroups: (botId, ids) => tx(() => {
          q("DELETE FROM group_members WHERE org_id = ? AND bot_id = ?").run(org, botId);
          for (const id of ids) q("INSERT OR IGNORE INTO group_members (org_id, group_id, bot_id) VALUES (?, ?, ?)").run(org, id, botId);
        }),
  
        // approval rules (migration 0009): one set per organization; group '' is any group, kind '*' is any kind
        listRules: () => q(RULE_SQL.list).all(org),
        getRule: (id) => q(RULE_SQL.get).get(org, id) ?? null,
        findRule: (groupId, kind) => q(RULE_SQL.find).get(org, groupId, kind) ?? null,
        insertRule: (r) => Number(q(RULE_SQL.insert).run(account, org, r.group_id, r.kind, r.action, r.created_by, r.created_at, r.created_at).lastInsertRowid),
        updateRule: (id, r) => { q(RULE_SQL.update).run(r.action, r.updated_at, r.created_by, org, id); },
        deleteRule: (id) => { q(RULE_SQL.delete).run(org, id); },
        // data sources: the secret is stored sealed, and only core.mjs seals or opens it
        listSources: () => q("SELECT * FROM data_sources WHERE org_id = ? ORDER BY name").all(org),
        getSource: (name) => q("SELECT * FROM data_sources WHERE org_id = ? AND name = ?").get(org, name) ?? null,
        insertSource: (s) => { q(`INSERT INTO data_sources (org_id, name, base_url, allowed_host, auth_style, auth_name, secret_ct, secret_iv, hint, rate_per_minute, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(org, s.name, s.base_url, s.allowed_host, s.auth_style, s.auth_name, s.secret_ct, s.secret_iv, s.hint,
          s.rate_per_minute, s.created_by, s.created_at, s.created_at); },
        updateSource: (name, fields) => {
          const cols = Object.keys(fields);
          if (!cols.length) return;
          q(`UPDATE data_sources SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE org_id = ? AND name = ?`).run(...cols.map((c) => fields[c]), org, name);
        },
        deleteSource: (name) => tx(() => { q("DELETE FROM source_grants WHERE org_id = ? AND source_name = ?").run(org, name); q("DELETE FROM data_sources WHERE org_id = ? AND name = ?").run(org, name); }),
        listSourceGrants: () => q("SELECT source_name, group_id, level, created_at FROM source_grants WHERE org_id = ? ORDER BY source_name, group_id").all(org),
        setSourceGrant: (source, group, level, at) => { q(`INSERT INTO source_grants (org_id, source_name, group_id, level, created_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(org_id, source_name, group_id) DO UPDATE SET level = excluded.level`).run(org, source, group, level, at); },
        deleteSourceGrant: (source, group) => { q("DELETE FROM source_grants WHERE org_id = ? AND source_name = ? AND group_id = ?").run(org, source, group); },
        // calls made in the last minute, from the audit trail (a durable count, so every process agrees)
        countSourceCalls: (name, since) => q("SELECT COUNT(*) AS n FROM audit WHERE org_id = ? AND action IN ('source_called', 'source_failed') AND target = ? AND at > ?").get(org, `source:${name}`, since).n,

        // counts for the Database page and conn_db_summary
        counts: () => {
          const n = (sql) => q(sql).get(org).n;
          return { facts: n("SELECT COUNT(*) AS n FROM facts WHERE org_id = ?"), suggestions_waiting: n("SELECT COUNT(*) AS n FROM suggestions WHERE org_id = ? AND status = 'suggested'") + n("SELECT COUNT(*) AS n FROM corpus_suggestions WHERE org_id = ? AND status = 'suggested'") + n("SELECT COUNT(*) AS n FROM corpus_requests WHERE org_id = ? AND status = 'waiting_on_owner'"),
            bots: n("SELECT COUNT(*) AS n FROM bots WHERE org_id = ?"), groups: n("SELECT COUNT(*) AS n FROM access_groups WHERE org_id = ?"), tasks: n("SELECT COUNT(*) AS n FROM tasks WHERE org_id = ?"),
            playbooks: n("SELECT COUNT(DISTINCT name) AS n FROM playbooks WHERE org_id = ?"), widgets: n("SELECT COUNT(*) AS n FROM widgets WHERE org_id = ?"), events: n("SELECT COUNT(*) AS n FROM audit WHERE org_id = ?") };
        },
  
        // facts and suggestions
        getFact: (name) => q("SELECT * FROM facts WHERE org_id = ? AND name = ?").get(org, name) ?? null,
        deleteFact: (name) => { q("DELETE FROM facts WHERE org_id = ? AND name = ?").run(org, name); },
        listFacts: () => q("SELECT * FROM facts WHERE org_id = ? ORDER BY name").all(org),
        putFact: (f) => { q(`INSERT INTO facts (org_id, name, value, sensitivity, changed_in, updated_at) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(org_id, name) DO UPDATE SET value = excluded.value, sensitivity = excluded.sensitivity,
            changed_in = excluded.changed_in, updated_at = excluded.updated_at`).run(org, f.name, f.value, f.sensitivity, f.changed_in, f.updated_at); },
        insertSuggestion: (s) => Number(q(`INSERT INTO suggestions (org_id, name, value, sensitivity, source, from_actor, question_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(org, s.name, s.value, s.sensitivity, s.source, s.from_actor, s.question_id, s.created_at).lastInsertRowid),
        getSuggestion: (id) => q("SELECT * FROM suggestions WHERE org_id = ? AND id = ?").get(org, id) ?? null,
        listSuggestions: (status) => (status ? q("SELECT * FROM suggestions WHERE org_id = ? AND status = ? ORDER BY id").all(org, status) : q("SELECT * FROM suggestions WHERE org_id = ? ORDER BY id").all(org)),
        decideSuggestion: (id, status, now) => q("UPDATE suggestions SET status = ?, decided_at = ? WHERE org_id = ? AND id = ? AND status = 'suggested' RETURNING *").get(status, now, org, id) ?? null,
  
        // playbooks
        latestPlaybook: (name) => q("SELECT * FROM playbooks WHERE org_id = ? AND name = ? ORDER BY version DESC LIMIT 1").get(org, name) ?? null,
        getPlaybook: (name, version) => q("SELECT * FROM playbooks WHERE org_id = ? AND name = ? AND version = ?").get(org, name, version) ?? null,
        insertPlaybook: (p) => { q("INSERT INTO playbooks (org_id, name, version, body, created_at) VALUES (?, ?, ?, ?, ?)").run(org, p.name, p.version, p.body, p.created_at); },
        listPlaybooks: () => q("SELECT name, MAX(version) AS version FROM playbooks WHERE org_id = ? GROUP BY name ORDER BY name").all(org),

        // the wiki (migration 0016): pages, and the newest versions of each
        listWiki: () => q("SELECT slug, title, group_ids, all_bots, version, created_by, created_at, updated_by, updated_at, length(body) AS size FROM wiki_pages WHERE org_id = ? ORDER BY title COLLATE NOCASE, slug").all(org).map(wiki),
        listWikiFull: () => q("SELECT * FROM wiki_pages WHERE org_id = ? ORDER BY slug").all(org).map(wiki),
        countWiki: () => q("SELECT COUNT(*) AS n FROM wiki_pages WHERE org_id = ?").get(org).n,
        getWiki: (slug) => wiki(q("SELECT * FROM wiki_pages WHERE org_id = ? AND slug = ?").get(org, slug)) ?? null,
        putWiki: (p) => {
          q(`INSERT INTO wiki_pages (org_id, slug, title, body, group_ids, all_bots, version, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(org_id, slug) DO UPDATE SET title = excluded.title, body = excluded.body, group_ids = excluded.group_ids, all_bots = excluded.all_bots,
              version = excluded.version, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
            .run(org, p.slug, p.title, p.body, json(p.groups ?? []), p.all_bots ? 1 : 0, p.version, p.created_by, p.created_at, p.updated_by, p.updated_at);
          q("INSERT INTO wiki_versions (org_id, slug, version, title, body, group_ids, all_bots, saved_by, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .run(org, p.slug, p.version, p.title, p.body, json(p.groups ?? []), p.all_bots ? 1 : 0, p.updated_by, p.updated_at);
          q("DELETE FROM wiki_versions WHERE org_id = ? AND slug = ? AND version <= ?").run(org, p.slug, p.version - p.keep);
        },
        listWikiVersions: (slug) => q("SELECT * FROM wiki_versions WHERE org_id = ? AND slug = ? ORDER BY version DESC").all(org, slug).map(wiki),
        deleteWiki: (slug) => { q("DELETE FROM wiki_pages WHERE org_id = ? AND slug = ?").run(org, slug); q("DELETE FROM wiki_versions WHERE org_id = ? AND slug = ?").run(org, slug); },
  
        // the corpus (migration 0017): the owner's changed and added tables, approved rows, suggested rows
        listCorpusTables: () => q(CORPUS_SQL.tables).all(org).map(corpusTable),
        putCorpusTable: (t) => !!q(CORPUS_SQL.putTable).get(...corpusTableArgs(org, t)),
        corpusRowCounts: () => Object.fromEntries(q(CORPUS_SQL.counts).all(org).map((r) => [r.table_id, r.n])),
        countCorpusRows: (table) => q(CORPUS_SQL.count).get(org, table).n,
        listCorpusRows: (table, after, limit) => q(CORPUS_SQL.rows).all(org, table, after, limit).map(corpusRow),
        getCorpusRow: (table, id) => corpusRow(q(CORPUS_SQL.row).get(org, table, id)),
        // suggestion: the one this row came from, so deleting the row deletes it too
        insertCorpusRow: (r, suggestion = null) => {
          let id;
          tx(() => { id = Number(q(CORPUS_SQL.insertRow).get(org, r.table_id, json(r.vals), json(r.wiki), r.by, r.at).id); if (suggestion) q(CORPUS_SQL.setSuggestionRow).run(id, org, suggestion); });
          return id;
        },
        updateCorpusRow: (r) => !!q(CORPUS_SQL.updateRow).get(json(r.vals), json(r.wiki), r.by, r.at, org, r.table_id, r.id, r.version),
        deleteCorpusRow: (table, id, at) => tx(() => { q(CORPUS_SQL.closeRowRequests).run(at, org, table, id); q(CORPUS_SQL.deleteRowSuggestions).run(org, table, id); q(CORPUS_SQL.deleteRow).run(org, table, id); }),
        insertCorpusSuggestion: (s) => Number(q(CORPUS_SQL.insertSuggestion).get(...corpusSuggestionArgs(org, s)).id),
        getCorpusSuggestion: (id) => corpusSuggestion(q(CORPUS_SQL.suggestion).get(org, id)),
        listCorpusSuggestions: (status) => (status ? q(CORPUS_SQL.suggestionsBy).all(org, status) : q(CORPUS_SQL.suggestions).all(org)).map(corpusSuggestion),
        decideCorpusSuggestion: (id, status, at) => corpusSuggestion(q(CORPUS_SQL.decide).get(status, at, org, id)),
        reopenCorpusSuggestion: (id) => { q(CORPUS_SQL.reopen).run(org, id); },
        insertCorpusRequest: (r) => Number(q(CORPUS_SQL.insertRequest).get(...corpusRequestArgs(org, r)).id),
        getCorpusRequest: (id) => corpusRequest(q(CORPUS_SQL.request).get(org, id)),
        listCorpusRequests: (status) => (status ? q(CORPUS_SQL.requestsBy).all(org, status) : q(CORPUS_SQL.requests).all(org)).map(corpusRequest),
        decideCorpusRequest: (id, status, at) => corpusRequest(q(CORPUS_SQL.decideRequest).get(status, at, org, id)),
        reopenCorpusRequest: (id) => { q(CORPUS_SQL.reopenRequest).run(org, id); },

        // board widgets: one board per organization
        listWidgets: () => q("SELECT * FROM widgets WHERE org_id = ? AND owner = 'owner' ORDER BY position, id").all(org).map(widget),
        getWidget: (id) => widget(q("SELECT * FROM widgets WHERE org_id = ? AND id = ? AND owner = 'owner'").get(org, id)),
        insertWidget: (w) => Number(q("INSERT INTO widgets (org_id, kind, title, config, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(org, w.kind, w.title, json(w.config), w.position, w.created_at, w.created_at).lastInsertRowid),
        updateWidget: (id, fields) => {
          const cols = Object.keys(fields);
          if (!cols.length) return;
          q(`UPDATE widgets SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE org_id = ? AND id = ? AND owner = 'owner'`).run(...cols.map((c) => enc(c, fields[c])), org, id);
        },
        deleteWidget: (id) => { q("DELETE FROM widgets WHERE org_id = ? AND id = ? AND owner = 'owner'").run(org, id); },
  
        // this organization's part of the audit trail, in the old activity-log shape (the ship's log reads it)
        appendAudit: (e) => base.appendAudit({ ...e, org_id: org }),
        listEvents: (limit = 200) => q("SELECT id, at, org_id, actor, action, task_id, detail FROM audit WHERE org_id = ? ORDER BY id DESC LIMIT ?").all(org, limit),
      };
      scoped.set(org, s);
      return s;
    };
    accounts.set(account, base);
    return base;
  }
  return accountLevel("owner");
}
