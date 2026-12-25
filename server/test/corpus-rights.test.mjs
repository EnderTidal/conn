// Rights on the business tables (migration 0018) and scoping a new bot.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setup } from "./helpers.mjs";
import { migrationFiles } from "../src/store-sqlite.mjs";
import { corpusTable } from "../src/store-shared.mjs";
import { ceoGuide, MCP_INSTRUCTIONS, TEACH_CONN_BRIEF } from "../src/ceo-guide.mjs";
import { BOT_KINDS } from "../src/bot-scope.mjs";

const PASS = "a fine long password";
const own = (t, org = "overall") => t.core.ownerAt(org);
const NONE = { read: false, add: "no", change: "no", delete: "no" };
// Set by the owner: customers is personal, and a commander key's change there waits (owner-ok.test.mjs).
const rights = async (t, table, groups, all_bots) => {
  try { await own(t).corpusSaveTable(table, { rights: { groups, ...(all_bots === undefined ? {} : { all_bots }) } }); return await t.cmd("GET", `/corpus/${table}`); }
  catch (e) { return { status: e.status, data: { error: e.message } }; }
};
const audits = async (t, org = "overall") => (await t.cmd("GET", `/audit?org=${org}&limit=500`)).data.filter((r) => r.action.startsWith("corpus_"));
// A bot in the group sales, and one customer row.
async function start() {
  const t = await setup();
  await t.cmd("POST", "/groups", { name: "Sales" });
  const bot = await t.makeBot("Sales Bot");
  await t.cmd("PUT", `/bots/${bot.id}/groups`, { groups: ["sales"] });
  const row = (await t.cmd("POST", "/corpus/customers/rows", { values: { name: "Lee", phone: "555-0100" } })).data.row_id;
  const at = `/corpus/customers/rows/${row}`;
  const acts = {
    add: () => bot.req("POST", "/corpus/customers/rows", { values: { name: "Kim" }, source: "a call" }),
    change: () => bot.req("PATCH", at, { values: { phone: "555-0199" }, base_version: 1 }),
    delete: () => bot.req("DELETE", at, { source: "asked to be removed" }),
  };
  const rows = async () => (await t.cmd("GET", "/corpus/customers")).data;
  return { t, bot, row, at, acts, rows };
}
async function ownerCookie(t) {
  await t.cmd("POST", "/owner/login", { username: "sam.t", password: PASS });
  return ((await t.web("POST", "/sign-in", { form: { username: "sam.t", password: PASS } })).setCookie ?? "").split(";")[0];
}

test("each level for each action: no is refused, approval waits, direct counts at once and is audited", async () => {
  for (const action of ["add", "change", "delete"]) {
    // no
    let s = await start();
    await rights(s.t, "customers", { sales: { read: true } });
    let r = await s.acts[action]();
    assert.equal(r.status, 403, action); assert.equal(r.data.error, `Refused: Sales Bot may not ${action} rows in Customers. Ask the owner if you need to.`);
    let now = await s.rows();
    assert.deepEqual([now.total, now.waiting.length, now.rows[0].values.phone], [1, 0, "555-0100"]);
    // approval
    await rights(s.t, "customers", { sales: { [action]: "approval" } });
    r = await s.acts[action]();
    assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.status, "suggested");
    assert.equal((await s.acts[action]()).data.id, r.data.id, "asking twice is one suggestion");
    now = await s.rows();
    assert.deepEqual([now.total, now.waiting.length, now.rows[0].values.phone], [1, 1, "555-0100"], "nothing changes yet");
    assert.deepEqual([now.waiting[0].change, now.waiting[0].delete], [action === "change", action === "delete"]);
    assert.equal((await s.bot.req("POST", `/corpus/suggestions/${r.data.id}/approve`)).status, 403, "no bot approves it");
    await own(s.t).corpusApprove(r.data.id, "owner:sam");
    now = await s.rows();
    if (action === "add") assert.deepEqual(now.rows.map((x) => x.values.name), ["Lee", "Kim"]);
    if (action === "change") assert.equal(now.rows[0].values.phone, "555-0199");
    if (action === "delete") assert.equal(now.total, 0);
    assert.equal(now.waiting.length, 0);
    assert.ok((await audits(s.t)).some((x) => x.action === "corpus_row_approved" && x.actor === "owner:sam"));
    // direct
    s = await start();
    await rights(s.t, "customers", { sales: { read: true, [action]: "direct" } });
    r = await s.acts[action]();
    assert.equal(r.data.status, "applied", JSON.stringify(r.data));
    now = await s.rows();
    if (action === "add") assert.deepEqual(now.rows.map((x) => x.values.name), ["Lee", "Kim"]);
    if (action === "change") assert.equal(now.rows[0].values.phone, "555-0199");
    if (action === "delete") assert.equal(now.total, 0);
    assert.equal(now.waiting.length, 0);
    const log = (await audits(s.t)).filter((x) => x.actor === `bot:${s.bot.id}`);
    assert.deepEqual(log.map((x) => x.action), [{ add: "corpus_row_added", change: "corpus_row_updated", delete: "corpus_row_deleted" }[action]]);
    assert.equal(log[0].target, `corpus:customers/${r.data.row_id}`);
    assert.doesNotMatch(JSON.stringify(log), /Kim|Lee|555-/, "no values in the audit trail");
    assert.equal((await s.t.cmd("GET", "/corpus/customers")).data.rights.groups.sales[action], "direct");
  }
});

test("rejecting a delete keeps the row; the suggest path follows the same levels", async () => {
  const { t, bot, row, acts, rows } = await start();
  await rights(t, "customers", { sales: { read: true, add: "direct", change: "no", delete: "approval" } });
  const d = (await acts.delete()).data;
  await own(t).corpusReject(d.id);
  assert.equal((await rows()).total, 1);
  assert.equal((await bot.req("POST", "/corpus/customers/suggest", { values: { name: "Pat" } })).data.status, "applied");
  assert.equal((await bot.req("POST", "/corpus/customers/suggest", { row_id: row, values: { name: "Pat" } })).status, 403);
  assert.equal((await t.cmd("POST", "/corpus/customers/suggest", { values: { name: "Sam" } })).data.status, "suggested", "the CEO bot can still ask the owner");
  // A stale version is refused at every level, and so is a row of another table.
  await rights(t, "customers", { sales: { change: "direct" } });
  assert.equal((await acts.change()).status, 200);
  assert.equal((await acts.change()).status, 409);
  await rights(t, "customers", { sales: { change: "approval" } });
  assert.equal((await acts.change()).status, 409);
  await rights(t, "people", { sales: { read: true, change: "direct", delete: "direct" } });
  assert.equal((await bot.req("PATCH", `/corpus/people/rows/${row}`, { values: { name: "x" } })).status, 404);
  assert.equal((await bot.req("DELETE", `/corpus/people/rows/${row}`)).status, 404);
});

test("read is its own right: a bot may add without reading; hidden columns stay out of reach", async () => {
  const { t, bot, at } = await start();
  assert.equal((await rights(t, "customers", { sales: { change: "direct" } })).status, 400, "change needs read");
  assert.equal((await rights(t, "customers", { sales: { delete: "approval" } })).status, 400, "delete needs read");
  await rights(t, "customers", { sales: { add: "direct" } });
  const line = (await bot.req("GET", "/corpus")).data[0];
  assert.deepEqual([line.id, line.rows, line.you_may], ["customers", null, { ...NONE, add: "direct" }]);
  assert.equal((await bot.req("GET", "/corpus/customers")).status, 403);
  assert.equal((await bot.req("POST", "/corpus/customers/rows", { values: { name: "Walk in" } })).data.status, "applied");
  await rights(t, "customers", { sales: { read: true, change: "direct" } });
  await t.cmd("PATCH", "/corpus/customers", { columns: [{ id: "phone", hidden: true }] });
  assert.equal((await bot.req("PATCH", at, { values: { phone: "1" } })).status, 400);
  await bot.req("PATCH", at, { values: { name: "Lee Jr" } });
  assert.deepEqual((await t.cmd("GET", "/corpus/customers")).data.rows[0].values, { name: "Lee Jr", phone: "555-0100" });
  // A bot adds wiki links and never takes off one, even one it cannot see.
  await t.cmd("POST", "/wiki", { title: "Owner only", body: "x" }); await t.cmd("POST", "/wiki", { title: "For bots", body: "x", all_bots: true });
  await t.cmd("PATCH", at, { wiki: ["owner-only"] });
  assert.equal((await bot.req("PATCH", at, { wiki: ["owner-only"] })).status, 400);
  await bot.req("PATCH", at, { wiki: ["for-bots"] }); await bot.req("PATCH", at, { wiki: [] });
  assert.deepEqual((await t.cmd("GET", "/corpus/customers")).data.rows[0].wiki, ["owner-only", "for-bots"]);
});

test("a bot in several groups gets the most any of them allows, all bots included; setting one group leaves the others", async () => {
  const { t, bot } = await start();
  await t.cmd("POST", "/groups", { name: "Office" });
  await t.cmd("PUT", `/bots/${bot.id}/groups`, { groups: ["sales", "office"] });
  const may = async () => (await bot.req("GET", "/corpus")).data.find((x) => x.id === "customers")?.you_may;
  await rights(t, "customers", { sales: { read: true, add: "direct", change: "no" } });
  const both = await rights(t, "customers", { office: { read: true, add: "approval", change: "approval" } });
  assert.deepEqual(Object.keys(both.data.rights.groups), ["office", "sales"]);
  assert.deepEqual(await may(), { read: true, add: "direct", change: "approval", delete: "no" });
  await rights(t, "customers", {}, { read: true, delete: "approval" });
  assert.deepEqual(await may(), { read: true, add: "direct", change: "approval", delete: "approval" });
  await rights(t, "customers", { sales: null }, null);
  assert.deepEqual(await may(), { read: true, add: "approval", change: "approval", delete: "no" });
  await t.cmd("PUT", `/bots/${bot.id}/groups`, { groups: ["sales"] });
  assert.equal(await may(), undefined, "no rights left: the table looks missing");
  for (const bad of [{ groups: { sales: { add: "yes" } } }, { groups: { sales: { read: "true" } } }, { groups: { sales: { admin: true } } }, { groups: ["sales"] }, { everyone: {} }, null, "all"])
    assert.equal((await t.cmd("PATCH", "/corpus/customers", { rights: bad })).status, 400, JSON.stringify(bad));
});

test("rights stay inside one organization, and a bot key never sets them", async () => {
  const { t, bot } = await start();
  await t.call("PATCH", "/corpus/customers", { key: t.commanderKey, headers: { "x-conn-org": "work" }, body: { rights: { all_bots: { read: true, add: "direct", change: "direct", delete: "direct" } } } });
  const theirs = (await t.call("POST", "/corpus/customers/rows", { key: t.commanderKey, headers: { "x-conn-org": "work" }, body: { values: { name: "Work" } } })).data.row_id;
  assert.equal((await bot.req("POST", "/corpus/customers/rows", { values: { name: "x" } })).status, 404);
  assert.equal((await t.call("DELETE", `/corpus/customers/rows/${theirs}`, { key: bot.key, headers: { "x-conn-org": "work" } })).status, 403);
  await rights(t, "customers", { sales: { read: true, change: "direct", delete: "direct" } });
  assert.equal((await bot.req("PATCH", `/corpus/customers/rows/${theirs}`, { values: { name: "x" } })).status, 404);
  assert.equal((await bot.req("DELETE", `/corpus/customers/rows/${theirs}`)).status, 404);
  assert.equal((await bot.req("PATCH", "/corpus/customers", { rights: { groups: { sales: { add: "direct" } } } })).status, 403);
  const k = (await t.core.commander.makeOrgKey({ role: "commander", actor: "owner:sam", via: "web", account: "owner", org: "work" }, "work")).org_key;
  assert.equal((await t.call("PATCH", "/corpus/customers", { key: k, body: { rights: { groups: { sales: { add: "direct" } } } } })).status, 400, "sales is not a group there");
});

test("a rights change, or a move between groups, changes the rules version; the rules say what the bot may do", async () => {
  const { t, bot } = await start();
  const changed = async () => { const c = (await bot.checkIn()).data.rules_changed === true; await bot.req("GET", "/os"); return c; };
  await bot.req("GET", "/os");
  assert.equal(await changed(), false);
  await rights(t, "customers", { sales: { read: true, add: "approval" } });
  assert.equal(await changed(), true);
  await rights(t, "customers", { sales: { add: "direct" } });
  assert.equal(await changed(), true);
  const os = (await bot.req("GET", "/os")).data;
  assert.match(os.rules, /customers: Customers \(.*\)\. You may: read rows, add rows straight in, not change rows, not delete rows\./);
  assert.match(os.rules, /Never write card or bank numbers, passwords, keys or health details/);
  for (const m of ["POST /corpus/<table>/rows", "PATCH /corpus/<table>/rows/<row_id>", "DELETE /corpus/<table>/rows/<row_id>"]) assert.ok(os.routes.some((r) => `${r.method} ${r.path}` === m), m);
  await t.cmd("POST", "/groups", { name: "Office" });
  await rights(t, "customers", { office: { read: true } });
  await bot.req("GET", "/os");
  await t.cmd("PUT", `/bots/${bot.id}/groups`, { groups: ["office"] });
  assert.equal(await changed(), true, "same table version, other rights");
});

test("migration 0018: a table shared before reads as read, add with approval, no change, no delete; the first save keeps that", async () => {
  const db = new DatabaseSync(":memory:"), files = migrationFiles();
  for (const f of files.filter((x) => x.name < "0018")) db.exec(f.sql);
  const put = db.prepare("INSERT INTO corpus_tables (org_id, id, name, cols, group_ids, all_bots, created_by, created_at, updated_by, updated_at) VALUES ('overall', ?, ?, '[]', ?, ?, 'x', 1, 'x', 1)");
  put.run("customers", "Customers", '["sales"]', 0); put.run("places", "Places", "[]", 1); put.run("people", "People", "[]", 0);
  for (const f of files.filter((x) => x.name >= "0018")) db.exec(f.sql);
  put.run("late", "Late", '["sales"]', 0); // saved by the old code after the migration, before the new code
  const got = Object.fromEntries(db.prepare("SELECT * FROM corpus_tables").all().map(corpusTable).map((x) => [x.id, x.rights]));
  const was = { read: true, add: "approval", change: "no", delete: "no" };
  assert.deepEqual(got, { customers: { all_bots: NONE, groups: { sales: was } }, places: { all_bots: was, groups: {} }, people: { all_bots: NONE, groups: {} }, late: { all_bots: NONE, groups: { sales: was } } });
});

test("a new table and the default tables give no bot any right", async () => {
  const { t, bot } = await start();
  await t.cmd("POST", "/corpus", { name: "Trucks", add_columns: ["Name"] });
  for (const x of (await t.cmd("GET", "/corpus")).data.filter((x) => x.id !== "facts")) assert.deepEqual(x.rights, { all_bots: NONE, groups: {} }, x.id);
  assert.deepEqual((await bot.req("GET", "/corpus")).data.map((x) => x.id), ["facts"]);
});

test("MCP: a bot adds, changes and deletes as far as its rights go", async () => {
  const { t, bot, row } = await start();
  const m = await t.mcp(bot.key), ceo = await t.mcp(t.commanderKey);
  assert.equal((await rights(t, "customers", { sales: { read: true, add: "direct", change: "approval", delete: "no" } })).status, 200);
  assert.equal((await m("conn_corpus_row_save", { table: "customers", values: { name: "Kim" } })).data.status, "applied");
  assert.equal((await m("conn_corpus_row_save", { table: "customers", row_id: row, values: { name: "Lee Jr" } })).data.status, "suggested");
  assert.equal((await m("conn_corpus_row_delete", { table: "customers", row_id: row })).refused, true);
  await rights(t, "customers", { sales: { delete: "approval" } });
  assert.equal((await m("conn_corpus_row_delete", { table: "customers", row_id: row })).data.status, "suggested");
  await ceo("conn_corpus_table_save", { table: "customers", rights: { groups: { sales: null } } });
  assert.equal((await m("conn_corpus_read", { table: "customers" })).refused, true);
});

test("the web: the grid saves rights, a mistake keeps what was picked, and the page shows old and new values and deletes", async () => {
  const { t, acts, rows } = await start();
  const cookie = await ownerCookie(t), post = (path, form) => t.web("POST", path, { cookie, form }), page = async () => (await t.web("GET", "/database/tables/customers", { cookie })).html;
  const form = { name: "Customers", description: "", "read:*": "", "add:*": "no", "change:*": "no", "delete:*": "no" };
  const bad = await post("/database/tables/customers", { ...form, "add:sales": "no", "change:sales": "direct", "delete:sales": "no" });
  assert.equal(bad.status, 400); assert.match(bad.html, /only if it can read them/); assert.match(bad.html, /name="change:sales"[^>]*>.*?<option value="direct" selected>/);
  const ok = await post("/database/tables/customers", { ...form, "read:sales": "1", "add:sales": "direct", "change:sales": "approval", "delete:sales": "approval" });
  assert.equal(ok.status, 303, ok.html);
  assert.deepEqual((await rows()).rights, { all_bots: NONE, groups: { sales: { read: true, add: "direct", change: "approval", delete: "approval" } } });
  let html = await page();
  assert.match(html, /<th>Read<\/th><th>Add<\/th><th>Change<\/th><th>Delete<\/th>/);
  assert.match(html, /name="read:sales"[^>]* checked/); assert.doesNotMatch(html, / style=/);
  const c = (await acts.change()).data, d = (await acts.delete()).data;
  html = await page();
  assert.match(html, /<s class="dim">555-0100<\/s> &rarr; 555-0199/);
  assert.match(html, /Delete this row for good/);
  assert.equal((await post(`/database/rows/${c.id}/approve`, {})).status, 303);
  assert.equal((await rows()).rows[0].values.phone, "555-0199");
  assert.equal((await post(`/database/rows/${d.id}/approve`, {})).status, 303);
  assert.equal((await rows()).total, 0);
  // The key signed in on the web sees no grid and changes nothing.
  const key = await t.signIn();
  assert.equal((await t.web("POST", "/database/tables/customers", { cookie: key, form: { ...form, "read:sales": "1" } })).status, 403);
});

test("the teach brief lets contact details go only where a bot may add rows", () => {
  assert.doesNotMatch(TEACH_CONN_BRIEF, /or customers' personal details/);
  assert.match(TEACH_CONN_BRIEF, /health details/); assert.match(TEACH_CONN_BRIEF, /only to a business table where you may add rows/);
});

// ---------- scoping a new bot ----------
test("a new bot's answer carries the questions and a small suggestion, over HTTP and MCP; nothing is set by it", async () => {
  const t = await setup();
  await t.cmd("POST", "/groups", { name: "Sales" });
  const before = (await t.cmd("GET", "/corpus")).data;
  const made = (await t.cmd("POST", "/bots", { name: "Intake Bot", instructions: "Answers calls and writes down new leads." })).data;
  assert.match(made.next, /Now scope this bot with the owner/);
  assert.equal(made.bot.table_rights, "no table rights yet");
  const s = made.scope;
  assert.match(s.status, /Suggestion only/); assert.equal(s.rights_now, "no table rights yet");
  assert.deepEqual(s.suggestion.group, { id: "sales", name: "Sales", exists: true });
  assert.deepEqual(s.suggestion.rights.customers, { read: true, add: "approval", change: "no", delete: "no" });
  assert.deepEqual(s.suggestion.rights.people, NONE);
  assert.deepEqual(s.tables.map((x) => x.id), ["people", "customers", "offerings", "vendors", "places"]);
  assert.ok(s.ask_the_owner.some((q) => /Customers: may it read, add, change or delete/.test(q)));
  const ceo = await t.mcp(t.commanderKey);
  const r = (await ceo("conn_bot_scope_suggest", { name: "Scout", purpose: "Market research on competitors" })).data;
  assert.deepEqual([r.suggestion.rights.offerings, r.suggestion.rights.places, r.suggestion.rights.customers], [{ ...NONE, read: true }, { ...NONE, read: true }, NONE]);
  assert.deepEqual(r.suggestion.group, { id: null, name: "Research", exists: false });
  const viaMcp = (await ceo("conn_bot_create", { name: "Mystery" })).data;
  assert.match(viaMcp.next, /scope this bot/); assert.ok(viaMcp.connect_prompt);
  assert.ok(Object.values(viaMcp.scope.suggestion.rights).every((x) => !x.read && x.add === "no"), "no clue, no rights");
  assert.equal(viaMcp.scope.suggestion.group, null);
  assert.equal((await t.cmd("GET", "/bots/scope?name=Books&purpose=bookkeeping")).data.suggestion.rights.vendors.read, true);
  assert.equal((await t.cmd("GET", "/bots/scope?bot=nope")).status, 404);
  assert.deepEqual((await t.cmd("GET", "/corpus")).data, before, "suggesting sets nothing");
  assert.equal((await audits(t)).length, 0);
  assert.equal((await t.cmd("GET", "/groups")).data.length, 1, "nor makes a group");
  const bot = await t.makeBot("Plain Bot");
  assert.equal((await bot.req("GET", "/bots/scope?name=x")).status, 403);
  assert.equal((await (await t.mcp(bot.key))("conn_bot_scope_suggest", { name: "x" })).refused, true);
});

test("no suggestion goes past read and add with approval; a shared group is pointed out", async () => {
  for (const k of BOT_KINDS) for (const r of Object.values(k.rights)) {
    assert.deepEqual(Object.keys(r).filter((x) => x !== "read" && x !== "add"), [], k.kind); assert.ok(r.add === undefined || r.add === "approval", k.kind);
  }
  const { t, bot } = await start();
  const s = (await t.cmd("GET", "/bots/scope?name=Lead%20Bot")).data;
  assert.match(s.suggestion.careful, new RegExp(bot.id));
});

test("the bot list and the Bots page show the gap until rights are set; the descriptions tell the AI to scope", async () => {
  const { t, bot } = await start();
  const cookie = await t.signIn(), page = async () => (await t.web("GET", "/keys", { cookie })).html;
  const line = async () => (await t.cmd("GET", "/bots")).data.find((b) => b.id === bot.id).table_rights;
  assert.equal(await line(), "no table rights yet"); assert.match(await page(), /no table rights yet/);
  await rights(t, "customers", { sales: { read: true } });
  assert.deepEqual(await line(), { customers: { ...NONE, read: true } }); assert.doesNotMatch(await page(), /no table rights yet/);
  await t.cmd("PATCH", "/corpus/customers", { hidden: true });
  assert.equal(await line(), "no table rights yet");
  const { tools } = await (await t.mcp(t.commanderKey)).client.listTools();
  assert.match(tools.find((x) => x.name === "conn_bot_create").description, /ask the owner what the bot is for.*conn_bot_scope_suggest/);
  assert.equal(tools.find((x) => x.name === "conn_bot_scope_suggest").annotations.readOnlyHint, true);
  assert.match(MCP_INSTRUCTIONS, /conn_bot_scope_suggest/); assert.match(ceoGuide("https://conn.test"), /Scope it with the owner/);
  assert.doesNotMatch(JSON.stringify(tools) + MCP_INSTRUCTIONS, /\u2014/);
});
