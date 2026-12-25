// Cloudflare D1 storage for Conn. Same methods, names and results as ../../src/store-sqlite.mjs.
// D1 is async, so every method returns a promise; the core awaits every store call either way.
// Atomic steps stay single statements. D1 runs one statement at a time per database, so the
// claim below can never hand one task to two callers. The hand-out also goes through the
// TaskQueue Durable Object (task-queue.mjs), which runs claims for a business one at a time.
//
// Organizations: the base store is owner-level; store.forOrg(id) is held to one organization.
// See the header of ../../src/store-sqlite.mjs.
import { auditWhere, orgSettingKey, ROLLUP_SQL, ORG_SETTINGS, accountSettingKey, siteSettingKey, ACCOUNT_SQL, INVITE_SQL, OPEN_SQL, EMAIL_SQL, SITE_OWNER, RULE_SQL, ACCOUNT_DELETE_SQL, ADMIN_FEEDBACK_SQL, purgeStatements, USAGE_SQL, LEAD_SQL, ORG_KEY_SQL, OAUTH_SQL, corpusTable, corpusRow, corpusSuggestion, corpusTableArgs, corpusSuggestionArgs, corpusRequest, corpusRequestArgs, CORPUS_SQL } from "../../src/store-shared.mjs";

const json = (v) => JSON.stringify(v ?? null);
// bots.scope is retired (migration 0004): access comes from groups, so the store never hands it out.
const bot = (r) => { if (!r) return r; const { scope: _retired, ...b } = r; return { ...b, silent: !!b.silent }; };
const group = (r) => r && { ...r, facts: JSON.parse(r.facts) };
const widget = (r) => r && { ...r, config: JSON.parse(r.config) };
const wiki = (r) => { if (!r) return r; const { group_ids, ...rest } = r; return { ...rest, groups: JSON.parse(group_ids || "[]"), all_bots: !!r.all_bots }; };
const task = (r) => r && { ...r, files: JSON.parse(r.files), progress: JSON.parse(r.progress), facts: JSON.parse(r.facts || "[]"), stale: !!r.stale, result_table: r.result_table ? JSON.parse(r.result_table) : null, next_step: r.next_step ? JSON.parse(r.next_step) : null, asks: JSON.parse(r.asks || "[]"), answer_seen: r.answer_seen === undefined || r.answer_seen === null ? true : !!r.answer_seen };
const auditRow = (r) => r && { ...r, before: r.before ? JSON.parse(r.before) : null, after: r.after ? JSON.parse(r.after) : null };
const fix = (args) => args.map((a) => (a === undefined ? null : typeof a === "boolean" ? Number(a) : a));
const enc = (c, v) => (["facts", "files", "progress", "config", "result_table", "next_step", "asks"].includes(c) ? json(v) : v);

// The one claim statement. Used by the TaskQueue Durable Object, and directly when no queue is bound.
export const CLAIM_SQL = `UPDATE tasks SET status = 'claimed', claim_id = ?, claimed_at = ?,
    updated_at = ?, attempts = attempts + 1, profile_version = ?
  WHERE id = (SELECT id FROM tasks WHERE org_id = ? AND to_bot = ? AND status = 'queued'
    ORDER BY CASE priority WHEN 'urgent' THEN 0 ELSE 1 END, id LIMIT 1) AND status = 'queued'
  RETURNING *`;
export const claimRow = (db, org, botId, claimId, now, profileVersion) =>
  db.prepare(CLAIM_SQL).bind(claimId, now, now, profileVersion, org, botId).first();

// db: the D1 binding. queue: optional, () => Durable Object stub with claim(...).
export function openD1Store(db, { queue } = {}) {
  const q = (sql, ...args) => db.prepare(sql).bind(...fix(args));
  const first = async (sql, ...args) => (await q(sql, ...args).first()) ?? null;
  const all = async (sql, ...args) => (await q(sql, ...args).all()).results;
  const run = (sql, ...args) => q(sql, ...args).run();
  const getSetting = async (key) => (await first("SELECT value FROM settings WHERE key = ?", key))?.value ?? null;
  const setSetting = async (key, value) => { await run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, String(value)); };

  // ---------- site-level: accounts, invites, requests from visitors (migration 0008) ----------
  // Used by the site layer (site.mjs) only. Never hands one account's content to another.
  const site = {
    getAccount: (id) => first(ACCOUNT_SQL.get, id),
    accountIds: async () => (await all(ACCOUNT_SQL.ids)).map((r) => r.id),
    countAccounts: async () => (await first(ACCOUNT_SQL.count))?.n ?? 0,
    accountByKeyHash: async (h) => (await first(ACCOUNT_SQL.byKeyHash, h))?.id ?? null,
    accountOfBotKey: async (h) => (await first(ACCOUNT_SQL.ofBotKey, h))?.account ?? null,
    accountOfOrgKey: async (h) => (await first(ACCOUNT_SQL.ofOrgKey, h))?.account ?? null,
    accountOfEnrollCode: async (h) => (await first(ACCOUNT_SQL.ofEnrollCode, h))?.account ?? null,
    accountOfSetupToken: async (h) => (await first(ACCOUNT_SQL.ofSetupToken, h))?.account ?? null,
    loginByUsername: (lc) => first(ACCOUNT_SQL.loginByUsername, lc),
    insertAccountIfRoom: async (a, cap) => Number((await run(ACCOUNT_SQL.insertIfRoom, a.id, a.invite_id ?? null, a.created_at, cap)).meta?.changes ?? 0) === 1,
    touchAccount: async (id, at, olderThan) => { await run(ACCOUNT_SQL.touch, at, id, olderThan); },
    listAccounts: () => all(ACCOUNT_SQL.list),
    insertInvite: async (i) => Number((await run(INVITE_SQL.insert, i.code_hash, i.hint, i.note, i.max_uses, i.expires_at, i.created_by, i.created_at)).meta.last_row_id),
    listInvites: () => all(INVITE_SQL.list),
    getInvite: (id) => first(INVITE_SQL.get, id),
    revokeInvite: async (id, at) => !!(await first(INVITE_SQL.revoke, at, id)),
    useInvite: (h, at) => first(INVITE_SQL.use, h, at),
    refundInvite: async (id) => { await run(INVITE_SQL.refund, id); },
    insertEmailToken: async (t) => { await run(EMAIL_SQL.insert, t.token_hash, t.account, t.kind, t.email, t.expires_at, t.created_at); },
    peekEmailToken: (h, kind, at) => first(EMAIL_SQL.peek, h, kind, at),
    useEmailToken: (h, kind, at) => first(EMAIL_SQL.use, at, h, kind),
    countEmailTokens: async (account, kind, since) => (await first(EMAIL_SQL.recent, account, kind, since))?.n ?? 0,
    setEmailStatus: async (account, status) => { await run(EMAIL_SQL.setStatus, status, account); },
    loginByEmail: (lc) => first(EMAIL_SQL.loginByEmail, lc),
    claimOpenSlot: async () => (await first(OPEN_SQL.claim))?.used ?? null,
    refundOpenSlot: async () => { await run(OPEN_SQL.refund); },
    pendingInviteUses: async (at) => Number((await first(OPEN_SQL.pendingInvites, at))?.n ?? 0),
    getSiteSetting: (key) => getSetting(siteSettingKey(key)),
    setSiteSetting: (key, value) => setSetting(siteSettingKey(key), value),
    insertRequest: async (f) => Number((await run(`INSERT INTO feedback (owner, kind, body, status, via, created_at, updated_at) VALUES ('${SITE_OWNER}', ?, ?, 'new', 'web', ?, ?)`,
      f.kind, f.body, f.created_at, f.created_at)).meta.last_row_id),
    listRequests: () => all(`SELECT * FROM feedback WHERE owner = '${SITE_OWNER}' ORDER BY id DESC LIMIT 500`),
    getRequest: (id) => first(`SELECT * FROM feedback WHERE owner = '${SITE_OWNER}' AND id = ?`, id),
    // Report leads (migration 0013), site-level.
    upsertLead: (l) => first(LEAD_SQL.upsert, l.email, l.opted_in ? 1 : 0, l.at, l.ip_hash ?? null),
    claimLeadSend: (email, at, unsubHash, before) => first(LEAD_SQL.claim, at, unsubHash, email, before),
    unclaimLeadSend: async (email, sentAt) => { await run(LEAD_SQL.unclaim, sentAt ?? null, email); },
    peekLeadUnsub: (h) => first(LEAD_SQL.peekUnsub, h),
    unsubscribeLead: async (h, at) => !!(await first(LEAD_SQL.unsubscribe, at, h)),
    leadCounts: async () => { const r = await first(LEAD_SQL.counts); return { leads: Number(r?.leads ?? 0), opted_in: Number(r?.opted_in ?? 0) }; },
    listLeads: () => all(LEAD_SQL.list),
    // Site-level audit rows (sign-ups refused, visitor requests) go to the admin account's trail.
    appendSiteAudit: (e) => accountLevel("owner").appendAudit(e),
    // Account delete and the admin's feedback view (migration 0009). Site-level: each names its account.
    setAccountDeletion: async (id, status, deleteAt) => { await run(ACCOUNT_DELETE_SQL.setDeletion, status, deleteAt ?? null, id); },
    dueDeletions: async (at) => (await all(ACCOUNT_DELETE_SQL.due, at)).map((r) => r.id),
    // One batch: D1 runs a batch as one transaction. The audit mark, every row of the account, one tombstone.
    purgeAccount: async (id, at) => { await db.batch(purgeStatements(id, at).map(([sql, args]) => q(sql, ...args))); },
    listAllFeedback: () => all(ADMIN_FEEDBACK_SQL.list),
    getAnyFeedback: (id) => first(ADMIN_FEEDBACK_SQL.get, id),
    setAnyFeedbackStatus: (id, status, at) => first(ADMIN_FEEDBACK_SQL.setStatus, status, at, id),
    // OAuth sign-in for MCP (migration 0015), site-level. Codes and tokens only by their SHA-256.
    oauthInsertClient: async (c) => { await run(OAUTH_SQL.insertClient, c.id, c.name, c.redirect_uris, c.auth_method, c.secret_hash ?? null, c.grant_types, c.created_at); },
    oauthGetClient: (id) => first(OAUTH_SQL.getClient, id),
    oauthInsertCode: async (c) => { await run(OAUTH_SQL.insertCode, c.code_hash, c.client_id, c.account, c.org_id ?? null, c.redirect_uri, c.code_challenge, c.resource, c.scope, c.expires_at, c.created_at); },
    oauthUseCode: (h, at) => first(OAUTH_SQL.useCode, at, h),
    oauthGetCode: (h) => first(OAUTH_SQL.getCode, h),
    oauthSetCodeGrant: async (h, grantId) => { await run(OAUTH_SQL.setCodeGrant, grantId, h); },
    oauthInsertGrant: async (g) => Number((await run(OAUTH_SQL.insertGrant, g.account, g.client_id, g.client_name, g.redirect_host, g.org_id ?? null, g.resource, g.scope, g.created_at)).meta.last_row_id),
    oauthGetGrant: (id) => first(OAUTH_SQL.getGrant, id),
    oauthListGrants: (account) => all(OAUTH_SQL.listGrants, account),
    oauthRevokeGrant: async (id, at, why) => !!(await first(OAUTH_SQL.revokeGrant, at, why, id)),
    oauthTouchGrant: async (id, at, olderThan) => { await run(OAUTH_SQL.touchGrant, at, id, olderThan); },
    oauthInsertToken: async (t) => { await run(OAUTH_SQL.insertToken, t.token_hash, t.grant_id, t.kind, t.expires_at, t.created_at); },
    oauthAccess: (h, at) => first(OAUTH_SQL.access, h, at),
    oauthUseRefresh: (h, at) => first(OAUTH_SQL.useRefresh, at, h),
    oauthGetToken: (h) => first(OAUTH_SQL.getToken, h),
    oauthCleanup: async (at) => { await db.batch([q(OAUTH_SQL.cleanCodes, at), q(OAUTH_SQL.cleanTokens, at)]); },
  };

  // ---------- one account: owner-level things ----------
  // account 'owner' is account #1 (all data from before 0008). Every method below is held to one account.
  const accounts = new Map();
  function accountLevel(account) {
    if (accounts.has(account)) return accounts.get(account);
    const akey = (key) => accountSettingKey(account, key);
    const getA = (key) => getSetting(akey(key));
    const setA = async (key, value) => {
      await setSetting(akey(key), value);
      // The key fingerprints are mirrored on the account row, so a key names its account in one lookup.
      if (key === "master_key_hash") await run(ACCOUNT_SQL.setKey("master"), String(value ?? ""), account);
      if (key === "commander_key_hash") await run(ACCOUNT_SQL.setKey("setup"), String(value ?? ""), account);
    };
    const base = {
      ...site,
      account,
      close: () => {},
      getSetting: getA, setSetting: setA,

      // organizations: only this account's
      listOrgs: () => all(ORG_KEY_SQL.list, account),
      getOrg: (id) => first(ORG_KEY_SQL.get, id, account),
      // org command keys (migration 0014): found by fingerprint; set, replaced or cleared in one statement
      orgByCommandKeyHash: (h) => first(ORG_KEY_SQL.byHash, h, account),
      setOrgCommandKey: async (id, hash, hint, made_at) => { await run(ORG_KEY_SQL.set, hash, hint, made_at, id, account); },
      insertOrg: async (o) => { await run("INSERT INTO orgs (id, owner, name, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", o.id, account, o.name, o.position, o.created_at, o.created_at); },
      updateOrg: async (id, fields) => {
        const cols = Object.keys(fields);
        if (cols.length) await run(`UPDATE orgs SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ? AND owner = ?`, ...cols.map((c) => fields[c]), id, account);
      },
      rollup: (dayStart) => all(ROLLUP_SQL, dayStart, account),

      // A bridge key or an enroll code works in exactly one organization of one account: the answer carries org_id.
      botByKeyHash: async (h) => bot(await first("SELECT b.* FROM bots b JOIN orgs o ON o.id = b.org_id WHERE b.key_hash = ? AND b.status = 'active' AND o.owner = ?", h, account)),
      enroll: async (codeHash, keyHash, now) => bot(await first(`UPDATE bots SET key_hash = ?, enroll_hash = NULL, enroll_expires = NULL,
          status = 'active', last_seen = ?, silent = 0
        WHERE enroll_hash = ? AND enroll_expires > ? AND status != 'revoked' AND org_id IN (SELECT id FROM orgs WHERE owner = ?) RETURNING *`, keyHash, now, codeHash, now, account)),

      // the audit trail: append-only. There is no update or delete here, and triggers refuse them in SQL.
      appendAudit: async (e) => Number((await run(`INSERT INTO audit (at, account_id, org_id, actor, via, action, target, task_id, source, detail, before, after)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, e.at, account, e.org_id ?? null, e.actor, e.via ?? null, e.action, e.target ?? null, e.task_id ?? null,
        e.source ?? null, e.detail ?? null, e.before == null ? null : json(e.before), e.after == null ? null : json(e.after))).meta.last_row_id),
      queryAudit: async (filters = {}) => {
        const { sql, args } = auditWhere({ ...filters, account });
        return (await all(`SELECT * FROM audit ${sql} ORDER BY id DESC LIMIT ?`, ...args, Math.min(Number(filters.limit) || 200, 5000))).map(auditRow);
      },
      auditActors: async () => (await all("SELECT DISTINCT actor FROM audit WHERE account_id = ? ORDER BY actor", account)).map((r) => r.actor),
      auditActions: async () => (await all("SELECT DISTINCT action FROM audit WHERE account_id = ? ORDER BY action", account)).map((r) => r.action),

      // this account's login (row id = the account id), setup links and failed sign-ins
      getLogin: () => first("SELECT * FROM logins WHERE id = ?", account),
      putLogin: async (l) => { await run(`INSERT INTO logins (id, username, username_lc, email, pw_hash, pw_salt, pw_rounds, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET username = excluded.username, username_lc = excluded.username_lc,
          email = excluded.email, pw_hash = excluded.pw_hash, pw_salt = excluded.pw_salt, pw_rounds = excluded.pw_rounds, updated_at = excluded.updated_at`,
        account, l.username, l.username_lc, l.email, l.pw_hash, l.pw_salt, l.pw_rounds, l.now, l.now); },
      insertSetupToken: async (h, expires, now) => { await run("INSERT INTO setup_tokens (token_hash, expires_at, created_at, account) VALUES (?, ?, ?, ?)", h, expires, now, account); },
      getSetupToken: (h, now) => first("SELECT * FROM setup_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? AND account = ?", h, now, account),
      useSetupToken: (h, now) => first("UPDATE setup_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? AND account = ? RETURNING *", now, h, now, account),
      addLoginFailure: async (k, at) => { await run("INSERT INTO login_failures (k, at) VALUES (?, ?)", k, at); await run("DELETE FROM login_failures WHERE at < ?", at - 86_400_000); },
      countLoginFailures: async (k, since) => (await first("SELECT COUNT(*) AS n FROM login_failures WHERE k = ? AND at > ?", k, since))?.n ?? 0,

      // roadmap votes (totals count every account; "mine" is this one), feedback and its screenshot, opt-in usage counts.
      listVotes: () => all("SELECT item_id, COUNT(*) AS n, MAX(owner = ?) AS mine FROM roadmap_votes GROUP BY item_id", account),
      hasVote: async (item) => !!(await first("SELECT 1 AS x FROM roadmap_votes WHERE owner = ? AND item_id = ?", account, item)),
      addVote: async (item, at) => { await run("INSERT OR IGNORE INTO roadmap_votes (owner, item_id, at) VALUES (?, ?, ?)", account, item, at); },
      removeVote: async (item) => { await run("DELETE FROM roadmap_votes WHERE owner = ? AND item_id = ?", account, item); },
      insertFeedback: async (f) => Number((await run(`INSERT INTO feedback (owner, kind, body, rating, roadmap_item, status, via, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'new', ?, ?, ?)`, account, f.kind, f.body, f.rating, f.roadmap_item, f.via, f.created_at, f.created_at)).meta.last_row_id),
      listFeedback: () => all("SELECT * FROM feedback WHERE owner = ? ORDER BY id DESC LIMIT 500", account),
      getFeedback: (id) => first("SELECT * FROM feedback WHERE owner = ? AND id = ?", account, id),
      setFeedbackStatus: (id, status, at) => first("UPDATE feedback SET status = ?, updated_at = ? WHERE owner = ? AND id = ? RETURNING *", status, at, account, id),
      insertFeedbackFile: async (m, chunks) => {
        const id = Number((await run("INSERT INTO feedback_files (feedback_id, name, mime, size, sha256, chunks, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          m.feedback_id, m.name, m.mime, m.size, m.sha256, chunks.length, m.created_at)).meta.last_row_id);
        for (let i = 0; i < chunks.length; i++) await run("INSERT INTO feedback_file_chunks (file_id, seq, data) VALUES (?, ?, ?)", id, i, chunks[i]);
        return id;
      },
      listFeedbackFiles: () => all("SELECT f.* FROM feedback_files f JOIN feedback b ON b.id = f.feedback_id WHERE b.owner = ? ORDER BY f.id", account),
      getFeedbackFile: (id) => first("SELECT f.* FROM feedback_files f JOIN feedback b ON b.id = f.feedback_id WHERE b.owner = ? AND f.id = ?", account, id),
      feedbackFileData: async (id) => (await all("SELECT c.data FROM feedback_file_chunks c JOIN feedback_files f ON f.id = c.file_id JOIN feedback b ON b.id = f.feedback_id WHERE b.owner = ? AND c.file_id = ? ORDER BY c.seq", account, id)).map((r) => r.data).join(""),
      bumpUsage: async (day, kind, name) => { await run(`INSERT INTO usage_counts (owner, day, kind, name, n) VALUES (?, ?, ?, ?, 1)
        ON CONFLICT(owner, day, kind, name) DO UPDATE SET n = n + 1`, account, day, kind, name); },
      listUsage: () => all("SELECT day, kind, name, n FROM usage_counts WHERE owner = ? ORDER BY day DESC, kind, name LIMIT 2000", account),
      clearUsage: async () => Number((await run("DELETE FROM usage_counts WHERE owner = ?", account)).meta?.changes ?? 0),
      forAccount: (id) => accountLevel(id),
      // Moves a bot and its queued tasks to another organization of this account. batch() is one transaction.
      moveBot: async (src, dst, id, at) => {
        const own = (await first("SELECT COUNT(*) AS n FROM orgs WHERE owner = ? AND id IN (?, ?)", account, src, dst))?.n;
        if (own !== 2) throw new Error("both organizations must be this account's");
        const groups = (await all("SELECT group_id FROM group_members WHERE org_id = ? AND bot_id = ?", src, id)).map((r) => r.group_id);
        const tasks = (await all("SELECT id FROM tasks WHERE org_id = ? AND to_bot = ? AND status IN ('queued', 'claimed')", src, id)).map((r) => r.id);
        await db.batch([q("DELETE FROM group_members WHERE org_id = ? AND bot_id = ?", src, id),
          q("UPDATE tasks SET status = 'queued', claim_id = NULL, claimed_at = NULL, updated_at = ? WHERE org_id = ? AND to_bot = ? AND status = 'claimed'", at, src, id),
          q("UPDATE tasks SET org_id = ?, updated_at = ? WHERE org_id = ? AND to_bot = ? AND status = 'queued'", dst, at, src, id),
          q("UPDATE bots SET org_id = ? WHERE org_id = ? AND id = ?", dst, src, id)]);
        return { groups, tasks };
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
        insertBot: async (b) => { await run("INSERT INTO bots (org_id, id, name, instructions, status, enroll_hash, enroll_expires, created_at, check_every) VALUES (?, ?, ?, ?, 'waiting', ?, ?, ?, ?)",
          org, b.id, b.name, b.instructions, b.enroll_hash, b.enroll_expires, b.created_at, b.check_every ?? 5); },
        getBot: async (id) => bot(await first("SELECT * FROM bots WHERE org_id = ? AND id = ?", org, id)),
        // Only an archived bot is ever deleted (core.mjs checks too). Its tasks and audit rows stay. batch() is one transaction.
        deleteBot: async (id) => { await db.batch([q("DELETE FROM group_members WHERE org_id = ? AND bot_id = ?", org, id), q("DELETE FROM bots WHERE org_id = ? AND id = ? AND status = 'archived'", org, id)]); },
        botByKeyHash: async (h) => bot(await first("SELECT * FROM bots WHERE org_id = ? AND key_hash = ? AND status = 'active'", org, h)),
        listBots: async () => (await all("SELECT * FROM bots WHERE org_id = ? ORDER BY created_at, id", org)).map(bot),
        updateBot: async (id, fields) => {
          const cols = Object.keys(fields);
          if (!cols.length) return;
          await run(`UPDATE bots SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE org_id = ? AND id = ?`, ...cols.map((c) => enc(c, fields[c])), org, id);
        },
  
        // tasks
        insertTask: async (t) => Number((await run(`INSERT INTO tasks (org_id, to_bot, title, brief, priority, files, playbook, created_by, created_at, updated_at, kind, facts, next_step, chain_id, chain_step, chain_total)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, org, t.to_bot, t.title, t.brief, t.priority, json(t.files), t.playbook, t.created_by, t.created_at, t.created_at, t.kind ?? "", json(t.facts ?? []),
          t.next_step ? json(t.next_step) : null, t.chain_id ?? null, t.chain_step ?? null, t.chain_total ?? null)).meta.last_row_id),
        getTask: async (id) => task(await first("SELECT * FROM tasks WHERE org_id = ? AND id = ?", org, id)),
        listTasks: async ({ to_bot, status, limit = 200 } = {}) => {
          const where = ["org_id = ?"], args = [org];
          if (to_bot) { where.push("to_bot = ?"); args.push(to_bot); }
          if (status) { where.push("status = ?"); args.push(status); }
          return (await all(`SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`, ...args, limit)).map(task);
        },
        // Through the queue when one is bound, so claims for a business run one at a time.
        claimNext: async (botId, claimId, now, _playbookVersionOf, profileVersion) =>
          task(queue ? await queue().claim(org, botId, claimId, now, profileVersion) : await claimRow(db, org, botId, claimId, now, profileVersion)),
        updateClaimed: async (id, claimId, fields) => {
          const cols = Object.keys(fields);
          return task(await first(`UPDATE tasks SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE org_id = ? AND id = ? AND claim_id = ? AND status = 'claimed' RETURNING *`,
            ...cols.map((c) => enc(c, fields[c])), org, id, claimId));
        },
        updateTask: async (id, fields, onlyIfStatusIn) => {
          const cols = Object.keys(fields);
          const guard = onlyIfStatusIn ? ` AND status IN (${onlyIfStatusIn.map(() => "?").join(", ")})` : "";
          return task(await first(`UPDATE tasks SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE org_id = ? AND id = ?${guard} RETURNING *`,
            ...cols.map((c) => enc(c, fields[c])), org, id, ...(onlyIfStatusIn ?? [])));
        },
        claimedBy: async (botId) => (await all("SELECT * FROM tasks WHERE org_id = ? AND to_bot = ? AND status = 'claimed'", org, botId)).map(task),

        // usage caps and reported spend (migration 0011). Counted per UTC day, held to this organization.
        reserveClaim: async (botId, day, now, capTasks, capSpend) => !!(await first(USAGE_SQL.reserve, org, botId, day, now, capTasks, capSpend)),
        releaseClaim: async (botId, day) => { await run(USAGE_SQL.release, org, botId, day); },
        reportUsage: async (botId, day, spend, tokens, now) => { await run(USAGE_SQL.report, org, botId, day, spend, tokens, now); },
        usageSince: async (day) => (await all(USAGE_SQL.since, org, day)).map((r) => ({ ...r })),
  
  
        // files a bot handed in with a result or progress note, in chunks (task_file_chunks)
        insertFile: async (m, chunks) => {
          const id = Number((await run(`INSERT INTO task_files (org_id, task_id, name, mime, size, sha256, part, chunks, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            org, m.task_id, m.name, m.mime, m.size, m.sha256, m.part, chunks.length, m.created_by, m.created_at)).meta.last_row_id);
          for (let i = 0; i < chunks.length; i++) await run("INSERT INTO task_file_chunks (file_id, seq, data) VALUES (?, ?, ?)", id, i, chunks[i]);
          return id;
        },
        listFiles: (taskId) => all("SELECT * FROM task_files WHERE org_id = ? AND task_id = ? ORDER BY id", org, taskId),
        getFile: (id) => first("SELECT * FROM task_files WHERE org_id = ? AND id = ?", org, id),
        fileData: async (id) => (await all("SELECT c.data FROM task_file_chunks c JOIN task_files f ON f.id = c.file_id WHERE f.org_id = ? AND f.id = ? ORDER BY c.seq", org, id)).map((r) => r.data).join(""),
        // resource locks (migration 0010): one row per name, per organization. Expired rows count as free.
        getLock: (name) => first("SELECT * FROM locks WHERE org_id = ? AND name = ?", org, name),
        // One statement: the row is taken only if it is free (expired) or already the caller's.
        takeLock: (l) => first(`INSERT INTO locks (org_id, name, holder, taken_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)
          ON CONFLICT (org_id, name) DO UPDATE SET holder = excluded.holder, taken_at = excluded.taken_at, expires_at = excluded.expires_at
          WHERE locks.expires_at <= ?4 OR locks.holder = excluded.holder
          RETURNING name, holder, taken_at, expires_at`, org, l.name, l.holder, l.now, l.expires_at),
        renewLock: (name, holder, now, expires) => first("UPDATE locks SET expires_at = ? WHERE org_id = ? AND name = ? AND holder = ? AND expires_at > ? RETURNING name, holder, taken_at, expires_at",
          expires, org, name, holder, now),
        releaseLock: (name, holder) => first("DELETE FROM locks WHERE org_id = ? AND name = ? AND holder = ? RETURNING name, holder, taken_at, expires_at", org, name, holder),
        breakLock: (name) => first("DELETE FROM locks WHERE org_id = ? AND name = ? RETURNING name, holder, taken_at, expires_at", org, name),
        releaseBotLocks: async (holder) => (await all("DELETE FROM locks WHERE org_id = ? AND holder = ? RETURNING name", org, holder)).map((r) => r.name),
        listLocks: (now) => all("SELECT name, holder, taken_at, expires_at FROM locks WHERE org_id = ? AND expires_at > ? ORDER BY name", org, now),
        // Deletes the rows whose lease has run out, and returns them (so the sweep can audit each one).
        expireLocks: (now) => all("DELETE FROM locks WHERE org_id = ? AND expires_at <= ? RETURNING name, holder, expires_at", org, now),

        // groups (roles)
        listGroups: async () => (await all("SELECT * FROM access_groups WHERE org_id = ? ORDER BY name, id", org)).map(group),
        getGroup: async (id) => group(await first("SELECT * FROM access_groups WHERE org_id = ? AND id = ?", org, id)),
        insertGroup: async (g) => { await run("INSERT INTO access_groups (org_id, id, name, description, facts, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          org, g.id, g.name, g.description, json(g.facts), g.created_at, g.created_at); },
        updateGroup: async (id, fields) => {
          const cols = Object.keys(fields);
          if (!cols.length) return;
          await run(`UPDATE access_groups SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE org_id = ? AND id = ?`, ...cols.map((c) => enc(c, fields[c])), org, id);
        },
        // batch() runs as one transaction in D1.
        deleteGroup: async (id) => { await db.batch([q("DELETE FROM group_members WHERE org_id = ? AND group_id = ?", org, id), q(RULE_SQL.deleteForGroup, org, id), q("DELETE FROM source_grants WHERE org_id = ? AND group_id = ?", org, id), q("DELETE FROM access_groups WHERE org_id = ? AND id = ?", org, id)]); },
        listMembers: () => all("SELECT group_id, bot_id FROM group_members WHERE org_id = ? ORDER BY group_id, bot_id", org),
        groupsOfBot: async (botId) => (await all("SELECT g.* FROM access_groups g JOIN group_members m ON m.org_id = g.org_id AND m.group_id = g.id WHERE g.org_id = ? AND m.bot_id = ? ORDER BY g.name, g.id", org, botId)).map(group),
        setBotGroups: async (botId, ids) => {
          await db.batch([q("DELETE FROM group_members WHERE org_id = ? AND bot_id = ?", org, botId),
            ...ids.map((id) => q("INSERT OR IGNORE INTO group_members (org_id, group_id, bot_id) VALUES (?, ?, ?)", org, id, botId))]);
        },
  
        // approval rules (migration 0009): one set per organization; group '' is any group, kind '*' is any kind
        listRules: () => all(RULE_SQL.list, org),
        getRule: (id) => first(RULE_SQL.get, org, id),
        findRule: (groupId, kind) => first(RULE_SQL.find, org, groupId, kind),
        insertRule: async (r) => Number((await run(RULE_SQL.insert, account, org, r.group_id, r.kind, r.action, r.created_by, r.created_at, r.created_at)).meta.last_row_id),
        updateRule: async (id, r) => { await run(RULE_SQL.update, r.action, r.updated_at, r.created_by, org, id); },
        deleteRule: async (id) => { await run(RULE_SQL.delete, org, id); },
        // data sources: the secret is stored sealed, and only core.mjs seals or opens it
        listSources: () => all("SELECT * FROM data_sources WHERE org_id = ? ORDER BY name", org),
        getSource: (name) => first("SELECT * FROM data_sources WHERE org_id = ? AND name = ?", org, name),
        insertSource: async (x) => { await run(`INSERT INTO data_sources (org_id, name, base_url, allowed_host, auth_style, auth_name, secret_ct, secret_iv, hint, rate_per_minute, created_by, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, org, x.name, x.base_url, x.allowed_host, x.auth_style, x.auth_name, x.secret_ct, x.secret_iv, x.hint,
          x.rate_per_minute, x.created_by, x.created_at, x.created_at); },
        updateSource: async (name, fields) => {
          const cols = Object.keys(fields);
          if (!cols.length) return;
          await run(`UPDATE data_sources SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE org_id = ? AND name = ?`, ...cols.map((c) => fields[c]), org, name);
        },
        deleteSource: async (name) => { await db.batch([q("DELETE FROM source_grants WHERE org_id = ? AND source_name = ?", org, name), q("DELETE FROM data_sources WHERE org_id = ? AND name = ?", org, name)]); },
        listSourceGrants: () => all("SELECT source_name, group_id, level, created_at FROM source_grants WHERE org_id = ? ORDER BY source_name, group_id", org),
        setSourceGrant: async (source, group, level, at) => { await run(`INSERT INTO source_grants (org_id, source_name, group_id, level, created_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(org_id, source_name, group_id) DO UPDATE SET level = excluded.level`, org, source, group, level, at); },
        deleteSourceGrant: async (source, group) => { await run("DELETE FROM source_grants WHERE org_id = ? AND source_name = ? AND group_id = ?", org, source, group); },
        // calls made in the last minute, from the audit trail (a durable count, so every process agrees)
        countSourceCalls: async (name, since) => (await first("SELECT COUNT(*) AS n FROM audit WHERE org_id = ? AND action IN ('source_called', 'source_failed') AND target = ? AND at > ?", org, `source:${name}`, since))?.n ?? 0,

        counts: async () => {
          const r = await first(`SELECT (SELECT COUNT(*) FROM facts WHERE org_id = ?1) AS facts,
            (SELECT COUNT(*) FROM suggestions WHERE org_id = ?1 AND status = 'suggested') + (SELECT COUNT(*) FROM corpus_suggestions WHERE org_id = ?1 AND status = 'suggested') + (SELECT COUNT(*) FROM corpus_requests WHERE org_id = ?1 AND status = 'waiting_on_owner') AS suggestions_waiting, (SELECT COUNT(*) FROM bots WHERE org_id = ?1) AS bots,
            (SELECT COUNT(*) FROM access_groups WHERE org_id = ?1) AS group_count, (SELECT COUNT(*) FROM tasks WHERE org_id = ?1) AS tasks,
            (SELECT COUNT(DISTINCT name) FROM playbooks WHERE org_id = ?1) AS playbooks,
            (SELECT COUNT(*) FROM widgets WHERE org_id = ?1) AS widgets, (SELECT COUNT(*) FROM audit WHERE org_id = ?1) AS events`, org);
          return { facts: r.facts, suggestions_waiting: r.suggestions_waiting, bots: r.bots, groups: r.group_count, tasks: r.tasks,
            playbooks: r.playbooks, widgets: r.widgets, events: r.events };
        },
  
        // facts and suggestions
        getFact: (name) => first("SELECT * FROM facts WHERE org_id = ? AND name = ?", org, name),
        deleteFact: async (name) => { await run("DELETE FROM facts WHERE org_id = ? AND name = ?", org, name); },
        listFacts: () => all("SELECT * FROM facts WHERE org_id = ? ORDER BY name", org),
        putFact: async (f) => { await run(`INSERT INTO facts (org_id, name, value, sensitivity, changed_in, updated_at) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(org_id, name) DO UPDATE SET value = excluded.value, sensitivity = excluded.sensitivity,
            changed_in = excluded.changed_in, updated_at = excluded.updated_at`, org, f.name, f.value, f.sensitivity, f.changed_in, f.updated_at); },
        insertSuggestion: async (s) => Number((await run(`INSERT INTO suggestions (org_id, name, value, sensitivity, source, from_actor, question_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, org, s.name, s.value, s.sensitivity, s.source, s.from_actor, s.question_id, s.created_at)).meta.last_row_id),
        getSuggestion: (id) => first("SELECT * FROM suggestions WHERE org_id = ? AND id = ?", org, id),
        listSuggestions: (status) => (status ? all("SELECT * FROM suggestions WHERE org_id = ? AND status = ? ORDER BY id", org, status) : all("SELECT * FROM suggestions WHERE org_id = ? ORDER BY id", org)),
        decideSuggestion: (id, status, now) => first("UPDATE suggestions SET status = ?, decided_at = ? WHERE org_id = ? AND id = ? AND status = 'suggested' RETURNING *", status, now, org, id),
  
        // playbooks
        latestPlaybook: (name) => first("SELECT * FROM playbooks WHERE org_id = ? AND name = ? ORDER BY version DESC LIMIT 1", org, name),
        getPlaybook: (name, version) => first("SELECT * FROM playbooks WHERE org_id = ? AND name = ? AND version = ?", org, name, version),
        insertPlaybook: async (p) => { await run("INSERT INTO playbooks (org_id, name, version, body, created_at) VALUES (?, ?, ?, ?, ?)", org, p.name, p.version, p.body, p.created_at); },
        listPlaybooks: () => all("SELECT name, MAX(version) AS version FROM playbooks WHERE org_id = ? GROUP BY name ORDER BY name", org),

        // the wiki (migration 0016): pages, and the newest versions of each. The three writes go in one batch.
        listWiki: async () => (await all("SELECT slug, title, group_ids, all_bots, version, created_by, created_at, updated_by, updated_at, length(body) AS size FROM wiki_pages WHERE org_id = ? ORDER BY title COLLATE NOCASE, slug", org)).map(wiki),
        listWikiFull: async () => (await all("SELECT * FROM wiki_pages WHERE org_id = ? ORDER BY slug", org)).map(wiki),
        countWiki: async () => (await first("SELECT COUNT(*) AS n FROM wiki_pages WHERE org_id = ?", org)).n,
        getWiki: async (slug) => wiki(await first("SELECT * FROM wiki_pages WHERE org_id = ? AND slug = ?", org, slug)) ?? null,
        putWiki: async (p) => {
          await db.batch([
            db.prepare(`INSERT INTO wiki_pages (org_id, slug, title, body, group_ids, all_bots, version, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(org_id, slug) DO UPDATE SET title = excluded.title, body = excluded.body, group_ids = excluded.group_ids, all_bots = excluded.all_bots,
                version = excluded.version, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
              .bind(org, p.slug, p.title, p.body, json(p.groups ?? []), p.all_bots ? 1 : 0, p.version, p.created_by, p.created_at, p.updated_by, p.updated_at),
            db.prepare("INSERT INTO wiki_versions (org_id, slug, version, title, body, group_ids, all_bots, saved_by, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
              .bind(org, p.slug, p.version, p.title, p.body, json(p.groups ?? []), p.all_bots ? 1 : 0, p.updated_by, p.updated_at),
            db.prepare("DELETE FROM wiki_versions WHERE org_id = ? AND slug = ? AND version <= ?").bind(org, p.slug, p.version - p.keep),
          ]);
        },
        listWikiVersions: async (slug) => (await all("SELECT * FROM wiki_versions WHERE org_id = ? AND slug = ? ORDER BY version DESC", org, slug)).map(wiki),
        deleteWiki: async (slug) => { await db.batch([db.prepare("DELETE FROM wiki_pages WHERE org_id = ? AND slug = ?").bind(org, slug), db.prepare("DELETE FROM wiki_versions WHERE org_id = ? AND slug = ?").bind(org, slug)]); },
  
        // the corpus (migration 0017): the owner's changed and added tables, approved rows, suggested rows
        listCorpusTables: async () => (await all(CORPUS_SQL.tables, org)).map(corpusTable),
        putCorpusTable: async (t) => !!(await first(CORPUS_SQL.putTable, ...corpusTableArgs(org, t))),
        corpusRowCounts: async () => Object.fromEntries((await all(CORPUS_SQL.counts, org)).map((r) => [r.table_id, r.n])),
        countCorpusRows: async (table) => (await first(CORPUS_SQL.count, org, table)).n,
        listCorpusRows: async (table, after, limit) => (await all(CORPUS_SQL.rows, org, table, after, limit)).map(corpusRow),
        getCorpusRow: async (table, id) => corpusRow(await first(CORPUS_SQL.row, org, table, id)),
        // suggestion: the one this row came from, so deleting the row deletes it too
        insertCorpusRow: async (r, suggestion = null) => {
          const id = Number((await first(CORPUS_SQL.insertRow, org, r.table_id, json(r.vals), json(r.wiki), r.by, r.at)).id);
          if (suggestion) await run(CORPUS_SQL.setSuggestionRow, id, org, suggestion);
          return id;
        },
        updateCorpusRow: async (r) => !!(await first(CORPUS_SQL.updateRow, json(r.vals), json(r.wiki), r.by, r.at, org, r.table_id, r.id, r.version)),
        deleteCorpusRow: async (table, id, at) => { await db.batch([q(CORPUS_SQL.closeRowRequests, at, org, table, id), q(CORPUS_SQL.deleteRowSuggestions, org, table, id), q(CORPUS_SQL.deleteRow, org, table, id)]); },
        insertCorpusSuggestion: async (s) => Number((await first(CORPUS_SQL.insertSuggestion, ...corpusSuggestionArgs(org, s))).id),
        getCorpusSuggestion: async (id) => corpusSuggestion(await first(CORPUS_SQL.suggestion, org, id)),
        listCorpusSuggestions: async (status) => (await (status ? all(CORPUS_SQL.suggestionsBy, org, status) : all(CORPUS_SQL.suggestions, org))).map(corpusSuggestion),
        decideCorpusSuggestion: async (id, status, at) => corpusSuggestion(await first(CORPUS_SQL.decide, status, at, org, id)),
        reopenCorpusSuggestion: async (id) => { await run(CORPUS_SQL.reopen, org, id); },
        insertCorpusRequest: async (r) => Number((await first(CORPUS_SQL.insertRequest, ...corpusRequestArgs(org, r))).id),
        getCorpusRequest: async (id) => corpusRequest(await first(CORPUS_SQL.request, org, id)),
        listCorpusRequests: async (status) => (await (status ? all(CORPUS_SQL.requestsBy, org, status) : all(CORPUS_SQL.requests, org))).map(corpusRequest),
        decideCorpusRequest: async (id, status, at) => corpusRequest(await first(CORPUS_SQL.decideRequest, status, at, org, id)),
        reopenCorpusRequest: async (id) => { await run(CORPUS_SQL.reopenRequest, org, id); },

        // board widgets: one board per organization
        listWidgets: async () => (await all("SELECT * FROM widgets WHERE org_id = ? AND owner = 'owner' ORDER BY position, id", org)).map(widget),
        getWidget: async (id) => widget(await first("SELECT * FROM widgets WHERE org_id = ? AND id = ? AND owner = 'owner'", org, id)),
        insertWidget: async (w) => Number((await run("INSERT INTO widgets (org_id, kind, title, config, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          org, w.kind, w.title, json(w.config), w.position, w.created_at, w.created_at)).meta.last_row_id),
        updateWidget: async (id, fields) => {
          const cols = Object.keys(fields);
          if (!cols.length) return;
          await run(`UPDATE widgets SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE org_id = ? AND id = ? AND owner = 'owner'`, ...cols.map((c) => enc(c, fields[c])), org, id);
        },
        deleteWidget: async (id) => { await run("DELETE FROM widgets WHERE org_id = ? AND id = ? AND owner = 'owner'", org, id); },
  
        appendAudit: (e) => base.appendAudit({ ...e, org_id: org }),
        listEvents: (limit = 200) => all("SELECT id, at, org_id, actor, action, task_id, detail FROM audit WHERE org_id = ? ORDER BY id DESC LIMIT ?", org, limit),
      };
      scoped.set(org, s);
      return s;
    };
    accounts.set(account, base);
    return base;
  }
  return accountLevel("owner");
}
