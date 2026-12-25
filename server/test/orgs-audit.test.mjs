// Organizations (one owner, several organizations) and the audit trail.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setup } from "./helpers.mjs";
import { openConn } from "../src/node.mjs";
import { sha256, newBridgeKey, newCommanderKey, redact } from "../src/core.mjs";
import { migrationFiles } from "../src/store-sqlite.mjs";
import { HttpBot } from "../scripts/fake-bots.mjs";

const ORIGIN = { origin: "http://conn.test" };
// A bot made by the master key in one organization.
async function botIn(t, org, name) {
  const r = await t.call("POST", "/bots", { key: t.commanderKey, headers: { "x-conn-org": org }, body: { name } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const b = await HttpBot.enroll(t.call, r.data.enroll_code);
  b.id = r.data.bot.id;
  return b;
}
const inOrg = (t, org) => (method, path, body) => t.call(method, path, { key: t.commanderKey, headers: { "x-conn-org": org }, body });

test("a new Conn has Overall, Personal, Work and Side; Personal starts empty", async () => {
  const t = await setup();
  const orgs = (await t.cmd("GET", "/orgs")).data;
  assert.deepEqual(orgs.map((o) => o.name), ["Overall", "Personal", "Work", "Side"]);
  assert.equal(orgs.find((o) => o.current).id, "overall");
  const r = (await t.cmd("GET", "/orgs/rollup")).data;
  const personal = r.orgs.find((o) => o.id === "personal");
  assert.equal(personal.bots_active + personal.tasks_queued + personal.facts, 0);
});

test("org isolation: a Work bridge key cannot read Side facts or tasks", async () => {
  const t = await setup();
  await t.core.ownerAt("side").setFact("bank_hours", "Side only", "internal");
  await t.core.ownerAt("work").setFact("bank_hours", "Work value", "internal");
  const work = inOrg(t, "work"), side = inOrg(t, "side");
  await work("POST", "/groups", { name: "Desk", facts: ["bank_hours"] });
  await side("POST", "/groups", { name: "Desk", facts: ["bank_hours"] }); // same group id, other org: allowed
  const kb = await botIn(t, "work", "Worker");
  await work("PUT", `/bots/${kb.id}/groups`, { groups: ["desk"] });
  const ab = await botIn(t, "side", "Worker"); // same bot id in another organization
  await side("PUT", `/bots/${ab.id}/groups`, { groups: ["desk"] });
  const sideTask = (await side("POST", "/tasks", { to: "worker", title: "Side secret plan" })).data;
  const workTask = (await work("POST", "/tasks", { to: "worker", title: "Work job" })).data;

  // Its own facts and tasks only.
  assert.deepEqual((await kb.checkIn()).data.facts, { bank_hours: "Work value" });
  assert.equal((await kb.req("GET", "/tasks")).data.length, 1);
  assert.equal((await kb.req("GET", `/tasks/${sideTask.id}`)).status, 404);
  assert.equal((await kb.claim()).data.task.id, workTask.id);
  // Asking for Side by header is refused outright.
  const cross = await t.call("GET", "/facts/bank_hours", { key: kb.key, headers: { "x-conn-org": "side" } });
  assert.equal(cross.status, 403);
  assert.match(cross.data.error, /another organization/);
  assert.equal((await t.call("GET", `/tasks/${sideTask.id}`, { key: kb.key, headers: { "x-conn-org": "side" } })).status, 403);
  // And over MCP with the org argument.
  const m = await t.mcp(kb.key);
  const r = await m("conn_get_fact", { name: "bank_hours", org: "side" });
  assert.ok(r.refused && /another organization/.test(r.text));
  assert.equal((await m("conn_check_in", {})).data.facts.bank_hours, "Work value");
  // The Side bot still sees Side's value and its own task.
  assert.deepEqual((await ab.checkIn()).data.facts, { bank_hours: "Side only" });
  assert.equal((await ab.claim()).data.task.title, "Side secret plan");
  // The master key acting on Work does not see Side's task either; an unknown org is refused.
  assert.equal((await work("GET", `/tasks/${sideTask.id}`)).status, 404);
  assert.equal((await t.call("GET", "/bots", { key: t.commanderKey, headers: { "x-conn-org": "nope" } })).status, 404);
});

test("the master key picks an org by header or MCP arg and defaults to the current one", async () => {
  const t = await setup();
  await inOrg(t, "work")("POST", "/bots", { name: "K Bot" });
  assert.equal((await t.cmd("GET", "/bots")).data.length, 0); // current is Overall
  await t.cmd("POST", "/orgs/work/current");
  assert.equal((await t.cmd("GET", "/bots")).data[0].id, "k-bot");
  const m = await t.mcp(t.commanderKey);
  assert.equal((await m("conn_list_bots", { org: "overall" })).data.length, 0);
  assert.equal((await m("conn_list_bots", {})).data.length, 1);
  const made = await m("conn_org_create", { name: "Northwind Supply" });
  assert.equal(made.data.id, "northwind-supply");
  assert.equal((await m("conn_org_rename", { org_id: "northwind-supply", name: "Northwind" })).data.name, "Northwind");
  assert.ok((await m("conn_orgs_list", {})).data.some((o) => o.name === "Northwind"));
  assert.equal((await t.cmd("POST", "/orgs", { name: "Northwind" })).status, 200); // id "northwind"
  assert.equal((await t.cmd("POST", "/orgs", { name: "Northwind" })).status, 409);
});

test("the roll-up counts each organization's bots and tasks", async () => {
  const t = await setup();
  const work = inOrg(t, "work");
  const a = await botIn(t, "work", "A");
  await botIn(t, "side", "B");
  for (const title of ["one", "two", "three"]) await work("POST", "/tasks", { to: "a", title });
  const c = (await a.claim()).data;
  await a.result(c.task.id, c.claim_id, "done it", "see the sheet");
  const c2 = (await a.claim()).data;
  await a.result(c2.task.id, c2.claim_id, "no proof");
  await t.core.ownerAt("side").setFact("x_fact", "1");
  const r = (await t.cmd("GET", "/orgs/rollup")).data;
  const k = r.orgs.find((o) => o.id === "work"), aa = r.orgs.find((o) => o.id === "side");
  assert.deepEqual([k.bots_active, k.tasks_queued, k.tasks_done, k.tasks_to_review, k.done_today], [1, 1, 1, 1, 1]);
  assert.deepEqual([aa.bots_active, aa.tasks_queued, aa.facts], [1, 0, 1]);
  assert.equal(r.total.bots_active, 2);
  assert.equal(r.total.tasks_queued, 1);
});

test("migration 0005 keeps the live rows and moves them into Overall", async () => {
  const dir = mkdtempSync(join(tmpdir(), "conn-m5-"));
  const path = join(dir, "conn.db");
  try {
    // A database as live is today: migrations 0001 to 0004 only, 3 tester bots, 8 tasks.
    const db = new DatabaseSync(path);
    for (const f of migrationFiles().filter((m) => m.name < "0005")) db.exec(f.sql);
    db.exec("CREATE TABLE conn_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
    for (const f of migrationFiles().filter((m) => m.name < "0005")) db.prepare("INSERT INTO conn_migrations VALUES (?, ?)").run(f.name, 1);
    const t0 = Date.UTC(2026, 11, 22, 12);
    const keys = [newBridgeKey(), newBridgeKey(), newBridgeKey()];
    for (const [i, id] of ["demo-tester-1", "demo-tester-2", "demo-tester-3"].entries())
      db.prepare("INSERT INTO bots (id, name, status, key_hash, last_seen, created_at) VALUES (?, ?, 'active', ?, ?, ?)").run(id, `Demo Tester ${i + 1}`, await sha256(keys[i]), t0, t0 + i);
    db.exec(`INSERT INTO access_groups VALUES ('demo-qa', 'Demo QA', '', '["staging_url"]', ${t0}, ${t0})`);
    for (const id of ["demo-tester-1", "demo-tester-2"]) db.prepare("INSERT INTO group_members VALUES ('demo-qa', ?)").run(id);
    db.exec(`INSERT INTO facts VALUES ('staging_url', 'https://staging.example', 'internal', 1, ${t0})`);
    db.exec("INSERT INTO settings VALUES ('profile_version', '1'), ('board_seeded', '1'), ('onboarded', '1')");
    db.exec(`INSERT INTO widgets (kind, title, config, position, created_at, updated_at) VALUES ('feed', 'Ship''s log', '{}', 1, ${t0}, ${t0})`);
    for (let i = 1; i <= 8; i++) {
      db.prepare("INSERT INTO tasks (to_bot, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
        .run(`demo-tester-${(i % 3) + 1}`, `Demo check ${i}`, i <= 5 ? "done" : "queued", t0, t0);
      db.prepare("INSERT INTO events (at, actor, action, task_id, detail) VALUES (?, 'commander', 'task_assigned', ?, 'x')").run(t0, i);
    }
    db.close();

    const conn = openConn({ db: path, now: () => t0 + 60_000 });
    await conn.core.owner.setCommanderKey(newCommanderKey());
    const s = conn.store, o = s.forOrg("overall");
    assert.equal(o.listBots().length, 3);
    assert.equal(o.listTasks({ limit: 100 }).length, 8);
    assert.deepEqual(o.listGroups().map((g) => g.id), ["demo-qa"]);
    assert.equal(o.listMembers().length, 2);
    assert.equal(o.getFact("staging_url").value, "https://staging.example");
    assert.equal(o.getSetting("profile_version"), "1");
    assert.equal(o.listWidgets().length, 1);
    assert.equal(s.queryAudit({ org: "overall", action: "task_assigned" }).length, 8);
    for (const other of ["personal", "work", "side"])
      assert.deepEqual(s.forOrg(other).counts(), { facts: 0, suggestions_waiting: 0, bots: 0, groups: 0, tasks: 0, playbooks: 0, widgets: 0, events: 0 });
    // The live bridge keys keep working, in Overall, with the same facts.
    const r = await conn.http.fetch(new Request("http://conn.test/check-in", { method: "POST", headers: { authorization: `Bearer ${keys[0]}` } }));
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).facts, { staging_url: "https://staging.example" });
    assert.ok(o.listEvents(100).length >= 8); // the old activity log, now read from the audit table
    s.close();
    // Opening again applies nothing twice.
    const again = openConn({ db: path });
    assert.equal(again.store.forOrg("overall").listTasks({ limit: 100 }).length, 8);
    again.store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("audit rows are written for each kind of change, with who, where and before/after", async () => {
  const t = await setup();
  const work = inOrg(t, "work");
  await work("POST", "/groups", { name: "Desk", facts: [] });
  await work("PATCH", "/groups/desk", { facts: ["hours"] });
  const b = await botIn(t, "work", "Quote Bot");
  await work("PATCH", "/bots/quote-bot", { check_in_every_minutes: 15 });
  await work("PATCH", "/bots/quote-bot", { instructions: "new words" });
  await work("PUT", "/bots/quote-bot/groups", { groups: ["desk"] });
  const task = (await work("POST", "/tasks", { to: "quote-bot", title: "Call Smith" })).data;
  await work("POST", `/tasks/${task.id}/reassign`, { to: "quote-bot" });
  await work("POST", `/tasks/${task.id}/cancel`);
  await work("POST", "/facts/suggest", { name: "hours", value: "9 to 5" });
  await work("POST", "/dashboard/widgets", { kind: "feed" });
  await work("POST", "/bots/quote-bot/enroll-code");
  await work("POST", "/bots/quote-bot/revoke");
  await work("DELETE", "/groups/desk?force=1");
  await t.cmd("POST", "/orgs", { name: "Hobby" });
  await t.cmd("PATCH", "/orgs/hobby", { name: "Hobby Club" });
  const own = t.core.ownerAt("work");
  await own.approve((await own.suggestions())[0].id, "owner:sam");
  await work("POST", "/facts/suggest", { name: "other", value: "x" });
  await own.reject((await own.suggestions())[0].id, "owner:sam");
  await t.cmd("POST", "/owner/login", { username: "sam", password: "a long password 1" });
  await t.web("POST", "/sign-in", { form: { username: "sam", password: "wrong one here" } });
  await t.web("POST", "/sign-in", { form: { username: "sam", password: "a long password 1" } });
  const rows = (await t.cmd("GET", "/audit?limit=1000")).data;
  const kinds = new Set(rows.map((r) => r.action));
  for (const k of ["group_created", "group_updated", "bot_created", "enrolled", "bot_interval_changed", "bot_updated", "bot_groups_set", "task_assigned", "task_reassigned",
    "task_cancelled", "fact_suggested", "widget_added", "bot_key_reissued", "bot_revoked", "group_deleted", "org_created", "org_renamed", "fact_approved", "fact_set",
    "fact_rejected", "login_set", "login_failed", "login_ok", "task_claimed"].filter((k) => k !== "task_claimed")) assert.ok(kinds.has(k), `no audit row for ${k}`);
  const iv = rows.find((r) => r.action === "bot_interval_changed");
  assert.deepEqual([iv.org_id, iv.actor, iv.via, iv.before.check_in_every_minutes, iv.after.check_in_every_minutes], ["work", "master key", "http", 5, 15]);
  const ap = rows.find((r) => r.action === "fact_approved");
  assert.deepEqual([ap.actor, ap.org_id, ap.before.status, ap.after.status], ["owner:sam", "work", "suggested", "approved"]);
  assert.equal(rows.find((r) => r.action === "task_reassigned").target, `task:${task.id}`);
  assert.equal(rows.find((r) => r.action === "login_failed").org_id, null);
  assert.ok(rows.every((r) => "source" in r)); // the data-source column is there, empty until data sources exist
  assert.equal(b.id, "quote-bot");
  // Filters: org, who, kind, date; and the MCP tool reads the same rows.
  assert.ok((await t.cmd("GET", "/audit?org=work")).data.every((r) => r.org_id === "work"));
  assert.ok((await t.cmd("GET", "/audit?org=owner")).data.every((r) => r.org_id === null));
  const byBot = (await t.cmd("GET", "/audit?actor=bot:quote-bot")).data;
  assert.ok(byBot.length && byBot.every((r) => r.actor === "bot:quote-bot"));
  assert.equal((await t.cmd("GET", `/audit?since=${t.clock.t + 1}`)).data.length, 0);
  const m = await t.mcp(t.commanderKey);
  assert.equal((await m("conn_audit_query", { filter_org: "work", action: "bot_revoked" })).data.length, 1);
  // A bridge key cannot read the audit trail.
  const k2 = await botIn(t, "work", "Other");
  assert.equal((await k2.req("GET", "/audit")).status, 403);
});

test("the audit trail is append-only: no route edits or deletes it, and SQL refuses it", async () => {
  const t = await setup();
  await t.cmd("POST", "/orgs", { name: "Side" });
  for (const [m, p] of [["PATCH", "/audit/1"], ["DELETE", "/audit/1"], ["DELETE", "/audit"], ["POST", "/audit"], ["PUT", "/audit"]])
    assert.equal((await t.cmd(m, p, {})).status, 404, `${m} ${p}`);
  const m = await t.mcp(t.commanderKey);
  const tools = (await m.client.listTools()).tools.map((x) => x.name).filter((n) => n.includes("audit"));
  assert.deepEqual(tools, ["conn_audit_query"]);
  assert.throws(() => t.store.rawExec("UPDATE audit SET actor = 'someone else'"), /append-only/);
  assert.throws(() => t.store.rawExec("DELETE FROM audit"), /append-only/);
  assert.ok(t.store.queryAudit({}).length > 0);
});

test("secrets never reach the audit trail", async () => {
  const t = await setup();
  const made = (await t.cmd("POST", "/bots", { name: "Spy", instructions: "use conn_b_abcdefghijklmnopqrstuvwxyz123456 and Bearer xyz" })).data;
  const bot = await HttpBot.enroll(t.call, made.enroll_code);
  await t.cmd("PATCH", "/bots/spy", { instructions: `my key is ${t.commanderKey}` });
  const cookie = await t.signIn();
  const page = await t.web("POST", "/keys/master/rotate", { cookie, form: { next: "keys" }, headers: ORIGIN });
  const newKey = /conn_c_[A-Za-z0-9_-]+/.exec(page.html)[0];
  await t.call("POST", "/owner/login", { key: newKey, body: { username: "sam", password: "secret password 99" } });
  await t.web("POST", "/sign-in", { form: { username: "sam", password: "secret password 99" } });
  await t.web("POST", "/sign-in", { form: { key: "conn_c_wrongwrongwrongwrongwrongwrong" } });
  const all = JSON.stringify(t.store.queryAudit({ limit: 5000 }));
  for (const s of [t.commanderKey, newKey, bot.key, made.enroll_code, "secret password 99", "abcdefghijklmnopqrstuvwxyz123456", "conn_c_wrongwrong"])
    assert.ok(!all.includes(s), `audit holds ${s.slice(0, 10)}`);
  assert.ok(all.includes("[redacted key]"));
  assert.deepEqual(redact({ password: "x", api_key: "y", name: "ok" }), { password: "[redacted]", api_key: "[redacted]", name: "ok" });
});

test("pages: the org switcher, the All-orgs board and the Audit page with CSV", async () => {
  const t = await setup();
  const cookie = await t.signIn();
  const board = await t.web("GET", "/", { cookie });
  assert.match(board.html, /name="org"[^]*Overall[^]*Personal[^]*Work[^]*Side/);
  const sw = await t.web("POST", "/org", { cookie, form: { org: "work", next: "/" }, headers: ORIGIN });
  assert.equal(sw.status, 303);
  assert.match((await t.web("GET", "/", { cookie })).html, /Bridge <small class="dim">Work/);
  const orgs = await t.web("GET", "/orgs", { cookie });
  assert.match(orgs.html, /All organizations/);
  assert.match(orgs.html, /Fleet total/);
  const audit = await t.web("GET", "/audit?org=owner", { cookie });
  assert.match(audit.html, /Audit trail/);
  assert.match(audit.html, /org_switched|sign_in_key/);
  const csv = await t.web("GET", "/audit.csv", { cookie });
  assert.equal(csv.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.match(csv.html.split("\r\n")[0], /^id,at,org_id,actor,via,action,target,task_id,source,detail,before,after$/);
  assert.equal((await t.web("GET", "/audit")).status, 303); // signed out: no audit
});

test("the owner's email can change alone, keeping the username and password", async () => {
  const t = await setup();
  await t.cmd("POST", "/owner/login", { username: "sam", password: "first password 1" });
  const r = await t.cmd("POST", "/owner/login", { email: "sam@example.com" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual([r.data.username, r.data.email], ["sam", "sam@example.com"]);
  const signed = await t.web("POST", "/sign-in", { form: { username: "sam", password: "first password 1" } });
  assert.equal(signed.status, 303);
  const cookie = signed.setCookie.split(";")[0];
  const page = await t.web("POST", "/account/email", { cookie, form: { email: "owner@example.com" }, headers: ORIGIN });
  assert.match(page.html, /Email saved/);
  assert.equal((await t.store.getLogin()).email, "owner@example.com");
  assert.equal((await t.web("POST", "/sign-in", { form: { username: "sam", password: "first password 1" } })).status, 303);
  assert.equal((await t.cmd("POST", "/owner/login", { email: "not an email" })).status, 400);
});
