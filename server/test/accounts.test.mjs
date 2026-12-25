// Many accounts (migration 0008): invite-only sign-up, the beta cap, isolation on every route and
// every MCP tool, the admin, the landing page, visitor requests, and email links through Resend.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup, ADMIN_TOOLS, adminRefused } from "./helpers.mjs";
import { migrationFiles, openSqliteStore } from "../src/store-sqlite.mjs";
import { createResendSender, RESEND_URL } from "../src/mailer.mjs";
import { HttpBot } from "../scripts/fake-bots.mjs";

const MARK = "ALPHA-SECRET";
const cookieOf = (r) => (r.setCookie ?? "").split(";")[0];
let ipN = 0;
const ip = () => ({ "x-conn-client-ip": `10.0.0.${++ipN}` });

async function invite(t, body = {}) { const r = await t.cmd("POST", "/admin/invites", body); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data; }
async function signUp(t, { username = "pat.b", email = "pat@example.org", password = "a fine long password", code, headers = ip() } = {}) {
  return t.web("POST", "/sign-up", { form: { username, email, password, password2: password, code }, headers });
}
// A second account with its own master key, the way a beta user gets one: sign up, then /welcome.
async function second(t, opts = {}) {
  const code = opts.code ?? (await invite(t)).code;
  const r = await signUp(t, { ...opts, code });
  assert.equal(r.status, 303, r.html); assert.equal(r.location, "/welcome");
  const cookie = cookieOf(r);
  const shown = await t.web("POST", "/keys/master/rotate", { cookie, form: { next: "welcome" } });
  const key = /id="master-key">(conn_c_[A-Za-z0-9_-]+)</.exec(shown.html)?.[1];
  assert.ok(key, "the new account's master key is shown once");
  return { cookie: cookieOf(shown) || cookie, key, cmd: (m, p, body, headers) => t.call(m, p, { key, body, headers }) };
}
// Account #1 with data marked ALPHA-SECRET in every kind of row.
async function seedAlpha(t) {
  await t.core.owner.setFact("business_hours", `${MARK} hours`);
  await t.cmd("POST", "/groups", { id: "front-desk", name: `${MARK} desk`, facts: ["business_hours"] });
  const made = (await t.cmd("POST", "/bots", { id: "quote-bot", name: `${MARK} Quote`, instructions: `${MARK} rules`, groups: ["front-desk"] })).data;
  const bot = await HttpBot.enroll(t.call, made.enroll_code);
  const task = (await t.cmd("POST", "/tasks", { to: "quote-bot", title: `${MARK} task`, brief: `${MARK} brief` })).data;
  const claim = (await bot.req("POST", "/tasks/claim")).data;
  const csv = Buffer.from(`name\n${MARK}\n`).toString("base64");
  await bot.req("POST", `/tasks/${task.id}/result`, { claim_id: claim.claim_id, result: `${MARK} result`, proof: "rows", files: [{ name: "a.csv", content_base64: csv }] });
  const task2 = (await t.cmd("POST", "/tasks", { to: "quote-bot", title: `${MARK} queued` })).data;
  await t.cmd("POST", "/facts/suggest", { name: "alpha_hint", value: `${MARK} hint` });
  const widget = (await t.cmd("POST", "/dashboard/widgets", { kind: "counter", title: `${MARK} tile`, config: { metric: "tasks_done" } })).data;
  await t.cmd("POST", "/feedback", { kind: "idea", text: `${MARK} feedback` });
  const file = (await t.cmd("GET", `/tasks/${task.id}`)).data.attachments[0];
  return { bot, task, task2, widget, file };
}
// Account #1 holds a lock and has a chain step waiting for review (marked in the chain's titles).
async function seedLocksChains(t, A) {
  assert.equal((await A.bot.req("POST", "/locks/take", { name: "doc:alpha-only", minutes: 60 })).data.ok, true);
  const chainBot = await HttpBot.enroll(t.call, (await t.cmd("POST", "/bots", { id: "alpha-chain", name: "Alpha Chain" })).data.enroll_code);
  const ch = (await t.cmd("POST", "/chains", { steps: [{ to: "alpha-chain", title: `${MARK} step one` }, { to: "quote-bot", title: `${MARK} step two`, brief: `${MARK} {{result}}` }] })).data;
  const c = (await chainBot.req("POST", "/tasks/claim")).data;
  await chainBot.req("POST", `/tasks/${ch.id}/result`, { claim_id: c.claim_id, result: `${MARK} waiting` });
  assert.equal((await t.cmd("GET", `/tasks/${ch.id}`)).data.status, "needs_review");
  return { chainTask: ch.id };
}
// Everything account #1 can see, to prove nothing changed.
async function snapshot(t) {
  const out = {};
  for (const p of ["/orgs", "/orgs/rollup", "/bots", "/tasks", "/locks", "/groups", "/dashboard/widgets", "/data/facts", "/feedback", "/roadmap", "/audit?limit=5000", "/profile"]) out[p] = (await t.cmd("GET", p)).data;
  return JSON.stringify(out);
}

test("migration 0008 keeps every live row in account #1, and the old key and login still work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "conn-0008-"));
  try {
    const path = join(dir, "conn.db");
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE conn_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
    for (const f of migrationFiles().filter((m) => m.name < "0008")) { db.exec(f.sql); db.prepare("INSERT INTO conn_migrations VALUES (?, ?)").run(f.name, 1); }
    db.exec(`INSERT INTO bots (org_id, id, name, status, created_at) VALUES ('overall', 'demo-tester-1', 'Demo Tester 1', 'waiting', 1);
      INSERT INTO tasks (org_id, to_bot, title, status, created_at, updated_at) VALUES ('overall', 'demo-tester-1', 'Demo check', 'done', 1, 1);
      INSERT INTO audit (at, org_id, actor, action) VALUES (5, 'overall', 'master key', 'bot_created');
      INSERT INTO settings (key, value) VALUES ('master_key_hash', 'abc123'), ('onboarded', '1');
      INSERT INTO feedback (owner, kind, body, created_at, updated_at) VALUES ('owner', 'idea', 'old', 1, 1);`);
    db.close();
    const store = openSqliteStore(path);
    const acct = store.getAccount("owner");
    assert.equal(acct.is_admin, 1); assert.equal(acct.master_key_hash, "abc123", "the live master key now names account #1"); assert.equal(acct.created_at, 5);
    assert.deepEqual(store.listOrgs().map((o) => o.id), ["overall", "personal", "work", "side"]);
    assert.equal(store.forOrg("overall").listBots()[0].id, "demo-tester-1");
    assert.equal(store.forOrg("overall").listTasks().length, 1);
    assert.equal(store.queryAudit({}).length, 1, "the old audit row is account #1's");
    assert.equal(store.listFeedback().length, 1);
    assert.equal(store.getSetting("onboarded"), "1", "account #1's settings keep their keys");
    assert.equal(store.accountByKeyHash("abc123"), "owner");
    assert.equal(store.countAccounts(), 1);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("sign-up: a valid code makes an account; expired, used-up, revoked and wrong codes are refused", async () => {
  const t = await setup({ maxAccounts: 10 });
  const one = await invite(t, { max_uses: 1, note: "for Pat" });
  assert.match(one.code, /^BETA-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const ok = await signUp(t, { code: one.code.toLowerCase() });
  assert.equal(ok.status, 303); assert.equal(ok.location, "/welcome");
  assert.match(ok.setCookie, /HttpOnly/);
  const used = await signUp(t, { username: "second.user", code: one.code });
  assert.equal(used.status, 403); assert.match(used.html, /did not work/);
  const short = await invite(t, { expires_in_days: 1 });
  t.minutes(25 * 60);
  assert.equal((await signUp(t, { username: "late.user", code: short.code })).status, 403, "expired");
  const multi = await invite(t, { max_uses: 2 });
  assert.equal((await signUp(t, { username: "multi.one", code: multi.code })).status, 303);
  assert.equal((await t.cmd("POST", `/admin/invites/${multi.id}/revoke`)).status, 200);
  assert.equal((await signUp(t, { username: "multi.two", code: multi.code })).status, 403, "revoked");
  assert.equal((await signUp(t, { username: "nope.user", code: "BETA-AAAA-BBBB" })).status, 403, "wrong");
  assert.equal((await signUp(t, { username: "pat.b", code: (await invite(t)).code })).status, 409, "a username is unique across accounts");
  assert.equal((await signUp(t, { username: "no.email", email: "", code: (await invite(t)).code })).status, 400, "email is required");
  const list = (await t.cmd("GET", "/admin/invites")).data;
  assert.deepEqual(list.invites.map((i) => i.state).sort(), ["active", "active", "expired", "revoked", "used up"]);
  assert.ok(!JSON.stringify(list).includes(one.code), "the list never shows a whole code");
  assert.equal(list.accounts, 3);
  const accounts = (await t.cmd("GET", "/admin/accounts")).data;
  assert.equal(accounts.length, 3);
  const pat = accounts.find((a) => a.username === "pat.b");
  assert.equal(pat.email_status, "unverified"); assert.equal(pat.bots, 0); assert.equal(pat.tasks, 0); assert.equal(pat.admin, false);
});

test("the beta cap: default 2 (the admin plus one); full says so and offers an invite request; codes work only below it", async () => {
  const t = await setup();
  const a = await invite(t, { max_uses: 5 });
  assert.match((await t.web("GET", "/sign-up")).html, /name="code"/);
  assert.equal((await signUp(t, { code: a.code })).status, 303);
  const page = await t.web("GET", "/sign-up");
  assert.match(page.html, /The beta is full/); assert.match(page.html, /Ask for an invite/); assert.doesNotMatch(page.html, /name="code"/);
  const refused = await signUp(t, { username: "third.user", code: a.code });
  assert.equal(refused.status, 403); assert.match(refused.html, /beta is full/i);
  assert.equal((await t.cmd("GET", "/admin/invites")).data.invites[0].uses, 1, "a refused sign-up does not use the code");
  assert.match((await t.web("GET", "/")).html, /The beta is full right now/);
  // The admin raises the cap on the Admin page.
  const cookie = await t.signIn();
  assert.equal((await t.web("POST", "/admin/cap", { cookie, form: { max_accounts: "3" } })).status, 303);
  assert.equal((await signUp(t, { username: "third.user", code: a.code })).status, 303);
  const t2 = await setup({ maxAccounts: 1 });
  assert.equal((await signUp(t2, { code: (await invite(t2)).code })).status, 403, "CONN_MAX_ACCOUNTS=1: only the admin");
});

test("sign-ups, sign-ins and visitor requests are rate limited by address", async () => {
  const t = await setup({ maxAccounts: 10 });
  const h = { "x-conn-client-ip": "203.0.113.9" };
  for (let i = 0; i < 5; i++) assert.equal((await signUp(t, { username: `u${i}.x`, code: "BETA-WRON-GXXX", headers: h })).status, 403);
  assert.equal((await signUp(t, { username: "u9.x", code: (await invite(t)).code, headers: h })).status, 429, "the 6th try in an hour");
  t.minutes(61);
  assert.equal((await signUp(t, { username: "u9.x", code: (await invite(t)).code, headers: h })).status, 303, "an hour later it works");
  for (let i = 0; i < 5; i++) assert.equal((await t.web("POST", "/request", { form: { kind: "invite_request", name: "A", email: "a@example.org" }, headers: h })).status, 200);
  assert.equal((await t.web("POST", "/request", { form: { kind: "invite_request", name: "A", email: "a@example.org" }, headers: h })).status, 429);
  for (let i = 0; i < 5; i++) await t.web("POST", "/sign-in", { form: { username: "u9.x", password: "wrong wrong wrong" }, headers: h });
  assert.equal((await t.web("POST", "/sign-in", { form: { username: "u9.x", password: "a fine long password" }, headers: h })).status, 401, "sign-in keeps its 5 tries");
});

test("isolation over HTTP: account B's master key and bot key cannot read or change account #1, on any route", async () => {
  const t = await setup({ maxAccounts: 5 });
  const A = await seedAlpha(t);
  const B = await second(t);
  const L = await seedLocksChains(t, A);
  const before = await snapshot(t);
  const bMade = (await B.cmd("POST", "/bots", { id: "b-bot", name: "B Bot" })).data;
  const bBot = await HttpBot.enroll(t.call, bMade.enroll_code);
  const id = A.task.id, q = A.task2.id, w = A.widget.id;
  const routes = [
    ["GET", "/bots"], ["POST", "/bots", { id: "quote-bot", name: "x", groups: ["front-desk"] }], ["PATCH", "/bots/quote-bot", { name: "taken" }],
    ["POST", "/bots/quote-bot/enroll-code"], ["POST", "/bots/quote-bot/revoke"], ["PUT", "/bots/quote-bot/groups", { groups: [] }],
    ["POST", "/bots/quote-bot/archive"], ["POST", "/bots/quote-bot/restore"], ["POST", "/bots/quote-bot/delete", { confirm: `${MARK} Quote` }],
    ["GET", "/groups"], ["PATCH", "/groups/front-desk", { facts: [] }], ["DELETE", "/groups/front-desk?force=1"],
    ["GET", "/data/facts"], ["GET", "/data/facts?group=front-desk"], ["GET", "/data/summary"], ["GET", "/log"], ["GET", "/profile"],
    ["GET", "/intake/questions"], ["GET", "/intake/recommendation"], ["POST", "/intake/answers", { answers: [{ question_id: "nope", answer: "x" }] }],
    ["GET", "/orgs"], ["GET", "/orgs/rollup"], ["PATCH", "/orgs/work", { name: "taken" }], ["PATCH", "/orgs/overall", { name: "taken" }], ["POST", "/orgs/overall/current"],
    ["GET", "/audit"], ["GET", "/audit?org=overall"], ["GET", "/audit?org=owner"], ["GET", "/audit.csv"],
    ["GET", "/roadmap"], ["GET", "/feedback"],
    ["GET", "/tasks"], ["GET", `/tasks/${id}`], ["GET", `/tasks?to=quote-bot`], ["POST", "/tasks", { to: "quote-bot", title: "x" }],
    ["POST", `/tasks/${q}/reassign`, { to: "b-bot" }], ["POST", `/tasks/${q}/cancel`], ["POST", `/tasks/${id}/reassign`],
    ["GET", "/dashboard"], ["GET", "/dashboard/widgets"], ["PATCH", `/dashboard/widgets/${w}`, { title: "taken" }], ["DELETE", `/dashboard/widgets/${w}`],
    ["GET", "/heartbeat"], ["POST", "/facts/suggest", { name: "b_fact", value: "b" }],
    ["GET", "/admin/invites"], ["POST", "/admin/invites", {}], ["POST", "/admin/invites/1/revoke"], ["GET", "/admin/accounts"],
    ["GET", "/locks"], ["POST", "/locks/break", { name: "doc:alpha-only" }], ["POST", "/locks/take", { name: "doc:alpha-only" }],
    ["POST", "/chains", { steps: [{ to: "quote-bot", title: "x" }, { to: "quote-bot", title: "y" }] }],
    ["POST", "/tasks", { to: "quote-bot", title: "x", next: { to: "quote-bot", title: "y" } }], ["GET", `/tasks/${L.chainTask}`],
  ];
  for (const [m, p, body] of routes) {
    const r = await B.cmd(m, p, body);
    assert.ok(!JSON.stringify(r.data ?? "").includes(MARK), `${m} ${p} leaked account #1's data`);
    if (p.startsWith("/admin")) assert.equal(r.status, 403, `${m} ${p} is admin only`);
    // Naming one of account #1's organizations is refused outright.
    const o = await B.cmd(m, p, body, { "x-conn-org": "overall" });
    assert.ok(o.status >= 400 && !JSON.stringify(o.data ?? "").includes(MARK), `${m} ${p} with X-Conn-Org: overall`);
  }
  assert.equal((await B.cmd("GET", `/tasks/${id}`)).status, 404, "a task of account #1 looks missing");
  assert.ok(!(await B.cmd("GET", "/orgs")).data.some((o) => ["overall", "work", "side", "personal"].includes(o.id)));
  // B's bot key against account #1's tasks.
  const botRoutes = [["GET", "/os"], ["POST", "/check-in"], ["GET", "/tasks"], ["GET", `/tasks/${id}`], ["POST", "/tasks/claim"], ["GET", "/facts"], ["GET", "/facts/business_hours"],
    ["POST", `/tasks/${q}/progress`, { claim_id: "x", note: "n" }], ["POST", `/tasks/${q}/result`, { claim_id: "x", result: "r", proof: "p" }], ["POST", "/facts/suggest", { name: "b2", value: "v" }],
    ["GET", "/locks"], ["POST", "/locks/take", { name: "doc:alpha-only" }], ["POST", "/locks/renew", { name: "doc:alpha-only" }], ["POST", "/locks/release", { name: "doc:alpha-only" }],
    ["POST", "/locks/break", { name: "doc:alpha-only" }], ["POST", "/chains", { steps: [{ to: "quote-bot", title: "x" }, { to: "quote-bot", title: "y" }] }]];
  for (const [m, p, body] of botRoutes) {
    const r = await bBot.req(m, p, body);
    assert.ok(!JSON.stringify(r.data ?? "").includes(MARK), `bot ${m} ${p} leaked`);
    assert.ok((await bBot.req(m, p, body, { "x-conn-org": "overall" })).status >= 400, `bot ${m} ${p} naming overall`);
  }
  // Account #1's keys cannot reach B either.
  assert.ok(!(await t.cmd("GET", "/bots")).data.some((b) => b.id === "b-bot"));
  assert.equal((await A.bot.req("GET", "/tasks")).data.some((x) => x.to === "b-bot"), false);
  // Pages: B's session sees only B.
  // B's session cannot accept account #1's waiting chain step (the snapshot below proves nothing moved).
  await t.web("POST", `/task/${L.chainTask}/accept`, { cookie: B.cookie });
  for (const p of ["/task/new", `/task/${L.chainTask}`, "/", "/keys", "/task", `/task/${id}`, `/task/${id}/files/${A.file.id}`, `/task/${id}/table.csv`, "/audit", "/audit.csv", "/database", "/orgs", "/access", "/access/front-desk", "/feedback", "/roadmap", "/admin", "/admin/accounts", "/feedback/1/screenshot/1"]) {
    const r = await t.web("GET", p, { cookie: B.cookie });
    assert.ok(!r.html.includes(MARK), `page ${p} leaked`);
  }
  assert.equal((await t.web("GET", "/admin", { cookie: B.cookie })).location, "/", "the Admin page is account #1's only");
  // A forged cookie naming account #1 with B's signature fails.
  const forged = B.cookie.replace(/\.([a-z0-9]+)\.([0-9a-f]{64})$/, ".owner.$2");
  assert.ok(!(await t.web("GET", "/", { cookie: forged })).html.includes(MARK));
  assert.equal(await snapshot(t), before, "account #1's data, board and audit trail are exactly as they were");
  // B's audit trail is B's own.
  const bAudit = (await B.cmd("GET", "/audit?limit=5000")).data;
  assert.ok(bAudit.length > 0 && !bAudit.some((r) => r.actor.includes("quote-bot")));
});

test("isolation over MCP: every tool, with account B's master key and bot key, never reaches account #1", async () => {
  const t = await setup({ maxAccounts: 5 });
  const A = await seedAlpha(t);
  const B = await second(t);
  await seedLocksChains(t, A);
  const before = await snapshot(t);
  const bBotKey = (await t.call("POST", "/enroll", { body: { code: (await B.cmd("POST", "/bots", { id: "b-bot", name: "B Bot" })).data.enroll_code } })).data.bridge_key;
  const id = A.task.id;
  const ARGS = {
    conn_get_fact: { name: "business_hours" }, conn_report_progress: { task_id: A.task2.id, claim_id: "x", note: "n" },
    conn_report_result: { task_id: A.task2.id, claim_id: "x", result: "r", proof: "p" }, conn_suggest_fact: { name: "b_fact", value: "v" },
    conn_assign_task: { to: "quote-bot", title: "t" }, conn_get_task: { task_id: id }, conn_org_create: { name: "B two" },
    conn_org_rename: { org_id: "work", name: "taken" }, conn_audit_query: {}, conn_bot_archive: { bot_id: "quote-bot" }, conn_bot_restore: { bot_id: "quote-bot" },
    conn_bot_delete: { bot_id: "quote-bot", confirm_name: `${MARK} Quote` }, conn_feedback_submit: { kind: "idea", text: "b" },
    conn_group_create: { name: "B group" }, conn_group_update: { group_id: "front-desk", facts: [] }, conn_group_delete: { group_id: "front-desk", force: true },
    conn_bot_set_check_in: { bot_id: "quote-bot", minutes: 1 }, conn_bot_set_groups: { bot_id: "quote-bot", groups: [] },
    conn_dashboard_add_widget: { kind: "counter", config: { metric: "tasks_done" } }, conn_dashboard_update_widget: { widget_id: A.widget.id, title: "taken" },
    conn_dashboard_remove_widget: { widget_id: A.widget.id }, conn_intake_answer: { answers: [{ question_id: "nope", answer: "y" }] },
    conn_invite_revoke: { invite_id: 1 },
    conn_lock_take: { name: "doc:alpha-only" }, conn_lock_renew: { name: "doc:alpha-only" }, conn_lock_release: { name: "doc:alpha-only" },
    conn_lock_break: { name: "doc:alpha-only" }, conn_chain_create: { steps: [{ to: "quote-bot", title: "a" }, { to: "quote-bot", title: "b" }] },
  };
  const cmdMcp = await t.mcp(B.key), botMcp = await t.mcp(bBotKey);
  const tools = (await cmdMcp.client.listTools()).tools.map((x) => x.name);
  assert.ok(tools.length >= 40, String(tools.length));
  // A non-admin account's master key is not shown the admin tools; by name they are refused (both keys).
  assert.ok(!tools.some((x) => ADMIN_TOOLS.includes(x)), "a non-admin master key does not see the admin tools");
  for (const name of ADMIN_TOOLS) for (const call of [cmdMcp, botMcp]) assert.ok(await adminRefused(call, name, ARGS[name] ?? {}), `${name} is admin only`);
  for (const name of tools) {
    for (const call of [cmdMcp, botMcp]) {
      const r = await call(name, ARGS[name] ?? {});
      assert.ok(!r.text.includes(MARK), `${name} leaked account #1's data`);
      if (name.startsWith("conn_invite") || name === "conn_accounts_list") assert.ok(r.refused, `${name} is admin only`);
      const o = await call(name, { ...(ARGS[name] ?? {}), org: "overall" });
      assert.ok(o.refused && !o.text.includes(MARK), `${name} with org overall`);
    }
  }
  assert.equal(await snapshot(t), before);
  // Account #1's admin can use the tools.
  const admin = await t.mcp(t.commanderKey);
  const adminTools = (await admin.client.listTools()).tools.map((x) => x.name);
  for (const name of ADMIN_TOOLS) assert.ok(adminTools.includes(name), `the admin's master key sees ${name}`);
  assert.equal(adminTools.length, tools.length + ADMIN_TOOLS.length);
  const made = await admin("conn_invite_create", { max_uses: 2, note: "mcp" });
  assert.match(made.data.code, /^BETA-/);
  assert.equal((await admin("conn_invite_list")).data.invites.length, 2);
  assert.equal((await admin("conn_invite_revoke", { invite_id: made.data.id })).data.state, "revoked");
  assert.equal((await admin("conn_accounts_list")).data.length, 2);
});

test("the landing page: signed out it sells and offers sign-in; signed in, / is the board", async () => {
  const t = await setup();
  const out = await t.web("GET", "/");
  assert.equal(out.status, 200);
  assert.match(out.html, /Conn keeps your AI bots in line: one task board, a key per bot, proof before done, and you approve what matters\./);
  assert.match(out.html, /Why Conn exists/); assert.match(out.html, /Free during the beta/i);
  assert.match(out.html, /href="https:\/\/github.com\/EnderTidal\/conn">Free and open source: run it yourself/);
  assert.match(out.html, /Join the hosted beta/); assert.match(out.html, /Ask for an invite/); assert.match(out.html, /Get the report/);
  assert.match(out.html, /daily task cap and a daily spend cap/i); // live since the roadmap build (QA Dec 22)
  assert.doesNotMatch(out.html, /coming soon|not built yet/i, "no stale \"not built\" copy for live features");
  assert.match(out.html, /name="username"/); assert.match(out.html, /id="theme"/);
  assert.doesNotMatch(out.html, /\u2014/, "no em dashes"); assert.doesNotMatch(out.html, /testimonial|trusted by/i);
  assert.doesNotMatch(out.html, /Bridge|class="dial"/);
  const cookie = await t.signIn();
  const inside = await t.web("GET", "/", { cookie });
  assert.match(inside.html, /Bridge|master API key/); assert.doesNotMatch(inside.html, /Why Conn exists/);
  assert.equal((await t.web("GET", "/sign-up", { cookie })).location, "/", "signed in, sign-up goes to the board");
});

test("Ask for an invite and Get the report are stored as feedback of the site and emailed to the admin", async () => {
  const sent = [];
  const t = await setup({ mailSend: async (m) => { sent.push(m); }, feedbackTo: "team@example.com" });
  const r = await t.web("POST", "/request", { form: { kind: "invite_request", name: "Pat Lee", email: "pat@example.org", note: "3 Grok bots" }, headers: ip() });
  assert.equal(r.status, 200); assert.match(r.html, /We will write when a spot opens/);
  await t.web("POST", "/request", { form: { kind: "report_request", name: "Sam", email: "sam@example.org" }, headers: ip() });
  assert.equal((await t.web("POST", "/request", { form: { kind: "invite_request", name: "Bot", email: "b@example.org", website: "spam" }, headers: ip() })).status, 200);
  assert.equal((await t.web("POST", "/request", { form: { kind: "invite_request", name: "", email: "x" }, headers: ip() })).status, 400);
  const rows = t.store.listRequests();
  assert.deepEqual(rows.map((x) => x.kind), ["report_request", "invite_request"], "the honeypot is not stored");
  assert.match(rows[1].body, /Pat Lee/); assert.match(rows[1].body, /3 Grok bots/);
  assert.equal(t.store.listFeedback().length, 0, "not in account #1's own feedback list");
  assert.equal(sent.length, 2); assert.equal(sent[0].to, "team@example.com"); assert.match(sent[0].raw, /invite_request/); assert.match(sent[0].raw, /Pat Lee/);
  const cookie = await t.signIn();
  assert.match((await t.web("GET", "/admin", { cookie })).html, /Pat Lee/);
  const audit = (await t.cmd("GET", "/audit?action=request_received")).data;
  assert.equal(audit.length, 2); assert.ok(!JSON.stringify(audit).includes("Pat Lee"), "the audit never holds the words");
});

// Resend, with fetch stubbed: nothing leaves this machine. A made-up key, never a real one.
const FAKE_KEY = ["re", "test", "key", "never", "real"].join("_");
function resendStub() {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, headers: init.headers, body: JSON.parse(init.body) }); return new Response(JSON.stringify({ id: "x" }), { status: 200 }); };
  return { calls, send: createResendSender({ apiKey: FAKE_KEY, fetch }) };
}
const linkIn = (call, kind) => new RegExp(`http://conn.test(/${kind}/conn_e_[A-Za-z0-9_-]+)`).exec(call.body.text)?.[1];

test("Resend: sign-up sends a 24-hour email check; the account works before it; resend is 3 an hour; audits name the domain only", async () => {
  const r = resendStub();
  const t = await setup({ accountMail: r.send, maxAccounts: 5 });
  const B = await second(t);
  assert.equal(r.calls.length, 1);
  const c = r.calls[0];
  assert.equal(c.url, RESEND_URL); assert.equal(c.headers.authorization, `Bearer ${FAKE_KEY}`);
  assert.equal(c.body.from, "Conn <no-reply@mail.conningtower.app>"); assert.deepEqual(c.body.to, ["pat@example.org"]);
  const link = linkIn(c, "verify-email");
  assert.ok(link);
  let acct = await t.web("GET", "/account", { cookie: B.cookie });
  assert.match(acct.html, /unverified/); assert.match(acct.html, /Send me the link again/);
  assert.equal((await t.web("GET", link)).status, 200, "opening the link does not use it up");
  assert.equal((await t.web("GET", link)).status, 200);
  assert.match((await t.web("POST", link)).html, /Email confirmed/);
  assert.equal((await t.web("POST", link)).status, 410, "once only");
  acct = await t.web("GET", "/account", { cookie: B.cookie });
  assert.match(acct.html, /tag ok">verified/); assert.doesNotMatch(acct.html, /Send me the link again/);
  // A changed email is unverified again; the link can be sent 3 times an hour.
  await t.web("POST", "/account/email", { cookie: B.cookie, form: { email: "pat@new.example.net" } });
  t.minutes(61);
  for (let i = 0; i < 3; i++) assert.equal((await t.web("POST", "/account/verify-email", { cookie: B.cookie })).status, 200);
  assert.equal((await t.web("POST", "/account/verify-email", { cookie: B.cookie })).status, 429);
  t.minutes(24 * 60 + 1);
  assert.equal((await t.web("GET", linkIn(r.calls.at(-1), "verify-email"))).status, 410, "dead after 24 hours");
  const rows = (await B.cmd("GET", "/audit?limit=500")).data;
  const sends = JSON.stringify(rows.filter((x) => /sent|verified|email_failed/.test(x.action)));
  assert.match(sends, /email_verify_sent/); assert.match(sends, /@new\.example\.net/); assert.match(sends, /email_verified/);
  assert.ok(!sends.includes("pat@new.example.net") && !sends.includes("pat@example.org"), "every send is audited by domain only");
  const audit = JSON.stringify(rows);
  assert.ok(!audit.includes("re_test_key") && !JSON.stringify((await t.cmd("GET", "/audit?limit=5000")).data).includes("re_test_key"), "the key is never logged");
});

test("Resend: password reset by a 1-hour one-time link; no probing; without Resend it is hidden", async () => {
  const r = resendStub();
  const t = await setup({ accountMail: r.send, maxAccounts: 5 });
  await second(t);
  const n = r.calls.length;
  assert.match((await t.web("GET", "/sign-in")).html, /Forgot your password\?/);
  const nobody = await t.web("POST", "/forgot", { form: { who: "nobody.here" }, headers: ip() });
  const real = await t.web("POST", "/forgot", { form: { who: "pat@example.org" }, headers: ip() });
  assert.equal(nobody.status, 200); assert.equal(real.status, 200);
  assert.equal(nobody.html.match(/If that account has an email/)?.[0], real.html.match(/If that account has an email/)?.[0], "the same answer either way");
  assert.equal(r.calls.length, n + 1);
  const link = linkIn(r.calls.at(-1), "reset");
  assert.match((await t.web("GET", link)).html, /Pick a new password/);
  assert.equal((await t.web("POST", link, { form: { password: "short", password2: "short" } })).status, 400, "a bad password does not use the link");
  const done = await t.web("POST", link, { form: { password: "a brand new password", password2: "a brand new password" } });
  assert.equal(done.status, 303); assert.ok(cookieOf(done));
  assert.equal((await t.web("GET", link)).status, 410, "once only");
  assert.equal((await t.web("POST", "/sign-in", { form: { username: "pat.b", password: "a brand new password" }, headers: ip() })).status, 303);
  assert.equal((await t.web("POST", "/sign-in", { form: { username: "pat.b", password: "a fine long password" }, headers: ip() })).status, 401);
  await t.web("POST", "/forgot", { form: { who: "pat.b" }, headers: ip() });
  t.minutes(61);
  assert.equal((await t.web("GET", linkIn(r.calls.at(-1), "reset"))).status, 410, "dead after 1 hour");
  // No Resend key: no reset link, no email check, nothing sent.
  const plain = await setup({ maxAccounts: 5 });
  assert.doesNotMatch((await plain.web("GET", "/sign-in")).html, /Forgot your password/);
  assert.doesNotMatch((await plain.web("GET", "/")).html, /Forgot your password/);
  assert.equal((await plain.web("GET", "/forgot")).location, "/sign-in");
  const P = await second(plain);
  assert.doesNotMatch((await plain.web("GET", "/account", { cookie: P.cookie })).html, /Send me the link again|unverified/);
});
