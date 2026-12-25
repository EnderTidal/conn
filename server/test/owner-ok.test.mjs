// Three things a commander key only asks for, and the owner allows on the web, signed in with the password (migration 0019): deleting a row, a right to act straight in, and any right in a personal table.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setup } from "./helpers.mjs";
import { migrationFiles } from "../src/store-sqlite.mjs";
import { corpusTable } from "../src/store-shared.mjs";
import { CORPUS_LIMITS } from "../src/corpus.mjs";
import { ceoGuide, MCP_INSTRUCTIONS } from "../src/ceo-guide.mjs";

const PASS = "a fine long password";
const NONE = { read: false, add: "no", change: "no", delete: "no" };
const NOTE = /waits for the owner's OK on the Business info page/;
const cookieOf = (r) => (r.setCookie ?? "").split(";")[0];

// The same tests run with the master key and an org command key. A connected app: oauth.test.mjs.
async function start(kind = "master key", opts = {}) {
  const t = await setup(opts), org = kind === "master key" ? "overall" : "work";
  let key = t.commanderKey;
  if (org === "work") key = /id="org-key">(conn_o_[A-Za-z0-9_-]+)</.exec((await t.web("POST", "/orgs/work/key", { cookie: await t.signIn() })).html)[1];
  const cmd = (method, path, body) => t.call(method, path, { key, body });
  await cmd("POST", "/groups", { name: "Sales" });
  await cmd("POST", "/corpus", { name: "Trucks", add_columns: ["Plate"] });
  const row = async (table = "trucks", values = { plate: "ABC123" }) => (await cmd("POST", `/corpus/${table}/rows`, { values })).data.row_id;
  const read = async (table) => (await cmd("GET", `/corpus/${table}`)).data;
  const requests = async (q = "") => (await cmd("GET", `/data/requests${q}`)).data;
  const audits = async () => (await t.cmd("GET", `/audit?org=${org}&limit=500`)).data.filter((r) => r.action.startsWith("corpus_"));
  return { t, org, key, cmd, row, read, requests, audits, own: t.core.ownerAt(org), actor: kind === "master key" ? "master key" : "org key for work" };
}
const status = async (p, code, re) => assert.rejects(p, (e) => { assert.equal(e.status, code, e.message); if (re) assert.match(e.message, re); return true; });

for (const kind of ["master key", "org command key"]) {
  test(`${kind}: deleting a row waits; the owner approves and it goes, or rejects and it stays`, async () => {
    const s = await start(kind), id = await s.row(), at = `/corpus/trucks/rows/${id}`;
    const ask = await s.cmd("DELETE", at, { source: "Sold in May" });
    assert.equal(ask.status, 200);
    assert.deepEqual([ask.data.status, ask.data.table, ask.data.row_id, ask.data.deleted], ["waiting_on_owner", "trucks", id, undefined]);
    assert.match(ask.data.note, NOTE);
    assert.equal((await s.cmd("DELETE", at, { source: "again" })).data.request_id, ask.data.request_id, "asking twice is one request");
    assert.equal((await s.read("trucks")).total, 1, "nothing is deleted yet");
    await s.own.corpusRequestReject(ask.data.request_id, "owner:sam");
    assert.equal((await s.read("trucks")).total, 1);
    const two = (await s.cmd("DELETE", at, { source: "Sold in June" })).data.request_id;
    assert.notEqual(two, ask.data.request_id);
    await s.own.corpusRequestApprove(two, "owner:sam");
    assert.equal((await s.read("trucks")).total, 0);
    const list = await s.requests();
    assert.deepEqual(list.requests.map((r) => [r.request_id, r.kind, r.status]), [[two, "delete_row", "approved"], [ask.data.request_id, "delete_row", "rejected"]]);
    assert.doesNotMatch(JSON.stringify(list), /Sold in/, "the reason goes with the row");
    const log = await s.audits(), of = (a) => log.filter((r) => r.action === a);
    assert.deepEqual(of("corpus_request_made").map((r) => r.actor), [s.actor, s.actor]);
    for (const a of ["corpus_request_approved", "corpus_request_rejected", "corpus_row_deleted"]) assert.deepEqual(of(a).map((r) => [r.actor, r.target]), [["owner:sam", `corpus:trucks/${id}`]], a);
    assert.doesNotMatch(JSON.stringify(log), /ABC123|Sold in/, "no values in the audit trail");
  });

  test(`${kind}: a direct right waits, for a group and for all bots; the rest of the same save counts at once`, async () => {
    const s = await start(kind);
    for (const right of ["add", "change", "delete"]) for (const who of ["sales", "all_bots"]) {
      const R = { read: true, [right]: "direct" }, rights = who === "sales" ? { groups: { sales: R } } : { all_bots: R };
      const r = (await s.cmd("PATCH", "/corpus/trucks", { rights })).data;
      assert.equal(r.status, "waiting_on_owner", `${right} ${who}`); assert.match(r.note, NOTE);
      assert.deepEqual((await s.read("trucks")).rights, { all_bots: NONE, groups: {} });
      await s.own.corpusRequestReject(r.request_id);
      assert.deepEqual((await s.read("trucks")).rights, { all_bots: NONE, groups: {} }, "a reject changes nothing");
    }
    const mixed = (await s.cmd("PATCH", "/corpus/trucks", { add_columns: ["Driver"], rights: { groups: { sales: { read: true, add: "direct" } } } })).data;
    assert.deepEqual([mixed.status, mixed.columns.map((c) => c.id), mixed.rights.groups], ["waiting_on_owner", ["plate", "driver"], {}]);
    assert.match(mixed.note, /Everything else you sent is saved/);
    assert.deepEqual((await s.requests("?status=waiting_on_owner")).requests[0].changes, [{ who: "sales", right: "read", from: false, to: true }, { who: "sales", right: "add", from: "no", to: "direct" }]);
    await s.own.corpusRequestApprove(mixed.request_id, "owner:sam");
    assert.deepEqual((await s.read("trucks")).rights.groups, { sales: { read: true, add: "direct", change: "no", delete: "no" } });
    // Once it is direct, a save that keeps it or takes it away is not held.
    assert.equal((await s.cmd("PATCH", "/corpus/trucks", { rights: { groups: { sales: { change: "approval" } } } })).data.request_id, undefined);
    assert.equal((await s.cmd("PATCH", "/corpus/trucks", { rights: { groups: { sales: null } } })).data.request_id, undefined);
    assert.deepEqual((await s.read("trucks")).rights.groups, {});
    // A new table made with direct rights: the table is made, the rights wait.
    const made = (await s.cmd("POST", "/corpus", { name: "Jobs", add_columns: ["Name"], rights: { all_bots: { read: true, add: "direct" } } })).data;
    assert.deepEqual([made.id, made.status, made.rights], ["jobs", "waiting_on_owner", { all_bots: NONE, groups: {} }]);
    await s.own.corpusRequestApprove(made.request_id);
    assert.equal((await s.read("jobs")).rights.all_bots.add, "direct");
  });

  test(`${kind}: any new right in a personal table waits; only the owner sets the personal flag`, async () => {
    const s = await start(kind);
    assert.deepEqual((await s.cmd("GET", "/corpus")).data.filter((x) => x.personal).map((x) => x.id), ["people", "customers"]);
    for (const R of [{ read: true }, { add: "approval" }, { read: true, add: "approval" }]) for (const id of ["people", "customers"]) {
      const r = (await s.cmd("PATCH", `/corpus/${id}`, { rights: { groups: { sales: R } } })).data;
      assert.equal(r.status, "waiting_on_owner", id);
      await s.own.corpusRequestReject(r.request_id);
      assert.deepEqual((await s.read(id)).rights.groups, {});
    }
    for (const personal of [false, true, null]) for (const id of ["customers", "trucks"]) {
      const r = await s.cmd("PATCH", `/corpus/${id}`, { personal });
      assert.equal(r.status, 403); assert.match(r.data.error, /Only the owner/);
    }
    assert.equal((await s.cmd("POST", "/corpus", { name: "Leads", add_columns: ["Name"], personal: false })).status, 403);
    const ask = (await s.cmd("PATCH", "/corpus/customers", { rights: { groups: { sales: { read: true } } } })).data;
    await s.own.corpusRequestApprove(ask.request_id, "owner:sam");
    assert.equal((await s.read("customers")).rights.groups.sales.read, true);
    assert.equal((await s.cmd("PATCH", "/corpus/customers", { rights: { groups: { sales: { add: "approval" } } } })).data.status, "waiting_on_owner", "more than it had waits too");
    assert.equal((await s.cmd("PATCH", "/corpus/customers", { rights: { groups: { sales: null } } })).data.request_id, undefined, "taking rights away does not");
    // The owner turns the flag off and on.
    await s.own.corpusSaveTable("customers", { personal: false });
    assert.equal((await s.cmd("PATCH", "/corpus/customers", { rights: { groups: { sales: { read: true } } } })).data.request_id, undefined);
    await s.own.corpusSaveTable("trucks", { personal: true });
    assert.equal((await s.cmd("PATCH", "/corpus/trucks", { rights: { groups: { sales: { read: true } } } })).data.status, "waiting_on_owner");
    assert.equal((await s.cmd("PATCH", "/corpus/trucks", { name: "Vans" })).data.personal, true, "a commander's save keeps the flag");
  });
}

test("a commander key cannot approve or reject what waits, by any route, tool or web page", async () => {
  const s = await start(), t = s.t, id = await s.row(), ask = (await s.cmd("DELETE", `/corpus/trucks/rows/${id}`)).data.request_id;
  for (const what of ["approve", "reject"]) {
    for (const p of [`/data/requests/${ask}/${what}`, `/corpus/requests/${ask}/${what}`, `/corpus/suggestions/${ask}/${what}`]) assert.equal((await s.cmd("POST", p)).status, 404, p);
    assert.equal((await t.web("POST", `/database/requests/${ask}/${what}`, { cookie: await t.signIn() })).status, 403, "a key session");
    assert.notEqual((await t.web("POST", `/database/requests/${ask}/${what}`, { headers: { authorization: `Bearer ${t.commanderKey}` } })).status, 303, "the key in a header");
    assert.notEqual((await t.web("POST", `/database/requests/${ask}/${what}`)).status, 200, "signed out");
  }
  const page = (await t.web("GET", "/database", { cookie: await t.signIn() })).html;
  assert.match(page, /asks for your OK \(1\)/); assert.doesNotMatch(page, /action="\/database\/requests/);
  const ceo = await t.mcp(t.commanderKey), names = (await ceo.client.listTools()).tools.map((x) => x.name);
  assert.deepEqual(names.filter((n) => /request/.test(n)), ["conn_corpus_requests"]);
  assert.equal((await ceo("conn_corpus_table_save", { table: "customers", personal: false })).refused, true);
  assert.equal((await ceo("conn_corpus_requests")).data.requests[0].status, "waiting_on_owner");
  const bot = await t.makeBot("Nosy");
  assert.equal((await bot.req("GET", "/data/requests")).status, 403);
  assert.equal((await (await t.mcp(bot.key))("conn_corpus_requests")).refused, true);
  assert.equal((await s.read("trucks")).total, 1);
});

test("a row or table that changed meanwhile: approving fails safely and the request still waits", async () => {
  const s = await start(), id = await s.row(), at = `/corpus/trucks/rows/${id}`;
  const del = (await s.cmd("DELETE", at)).data.request_id;
  await s.cmd("PATCH", at, { values: { plate: "XYZ789" } });
  await status(s.own.corpusRequestApprove(del), 409, /changed after your CEO bot asked/);
  assert.equal((await s.read("trucks")).total, 1);
  assert.equal((await s.own.corpusWaitingRequests())[0].stale, true);
  const rights = (await s.cmd("PATCH", "/corpus/trucks", { rights: { groups: { sales: { read: true, add: "direct" } } } })).data.request_id;
  await s.cmd("PATCH", "/corpus/trucks", { rights: { all_bots: { read: true } } });
  await status(s.own.corpusRequestApprove(rights), 409, /rights in Trucks changed/);
  assert.deepEqual((await s.read("trucks")).rights.groups, {});
  assert.equal((await s.requests("?status=waiting_on_owner")).total, 2);
  // Deleted by the owner another way: the request closes by itself.
  await s.own.corpusDeleteRow("trucks", id);
  await status(s.own.corpusRequestApprove(del), 404);
  assert.equal((await s.requests("?status=closed")).requests[0].request_id, del);
  // A name change does not get in the way.
  const row = await s.row(), ask = (await s.cmd("DELETE", `/corpus/trucks/rows/${row}`)).data.request_id;
  await s.cmd("PATCH", "/corpus/trucks", { name: "Vans" });
  await s.own.corpusRequestApprove(ask);
  assert.equal((await s.read("trucks")).total, 0);
});

test("everything else a commander key does still counts at once, and the owner is never locked", async () => {
  const s = await start(), id = await s.row();
  const now = async (method, path, body) => { const r = await s.cmd(method, path, body); assert.equal(r.status, 200, JSON.stringify(r.data)); assert.notEqual(r.data.status, "waiting_on_owner", path); return r.data; };
  await now("PATCH", `/corpus/trucks/rows/${id}`, { values: { plate: "NEW1" } });
  await now("POST", "/corpus/customers/rows", { values: { name: "Lee" } });
  await now("PATCH", "/corpus/customers", { add_columns: ["Since"], columns: [{ id: "notes", hidden: true }] });
  assert.equal((await now("PATCH", "/corpus/trucks", { rights: { all_bots: { read: true }, groups: { sales: { read: true, add: "approval", change: "approval", delete: "approval" } } } })).rights.groups.sales.delete, "approval");
  await now("PATCH", "/corpus/trucks", { hidden: true }); await now("PATCH", "/corpus/trucks", { hidden: false });
  assert.equal((await s.requests()).total, 0);
  await s.own.corpusSaveTable("customers", { rights: { all_bots: { read: true, add: "direct", change: "direct", delete: "direct" } } });
  await s.own.corpusDeleteRow("trucks", id);
  assert.deepEqual([(await s.read("customers")).rights.all_bots.delete, (await s.read("trucks")).total, (await s.requests()).total], ["direct", 0, 0]);
});

test("the owner sees each request on the Business info page with what would happen, and approves or rejects it there; the board counts it", async () => {
  const s = await start(), t = s.t, id = await s.row();
  await t.cmd("POST", "/owner/login", { username: "sam.t", password: PASS });
  const cookie = cookieOf(await t.web("POST", "/sign-in", { form: { username: "sam.t", password: PASS } }));
  const del = (await s.cmd("DELETE", `/corpus/trucks/rows/${id}`, { source: "sold <b>it</b>" })).data.request_id;
  const right = (await s.cmd("PATCH", "/corpus/customers", { rights: { groups: { sales: { read: true } } } })).data.request_id;
  assert.equal((await t.cmd("GET", "/heartbeat")).data.needs_your_ok.owner_requests, 2);
  assert.equal((await t.cmd("GET", "/data/summary")).data.counts.suggestions_waiting, 2);
  assert.equal((await t.cmd("GET", "/orgs/rollup")).data.total.suggestions_waiting, 2);
  await t.cmd("POST", "/dashboard/widgets", { kind: "stat", metric: "suggested_facts", title: "Info to approve" });
  assert.match(JSON.stringify((await t.cmd("GET", "/dashboard")).data), /"value":2/);
  const html = (await t.web("GET", "/database", { cookie })).html;
  assert.match(html, /asks for your OK \(2\)/); assert.match(html, /Delete this row for good/); assert.match(html, /ABC123/);
  assert.match(html, /Sales, read: <s class="dim">no<\/s> &rarr; <b>yes<\/b>/); assert.match(html, /sold &lt;b&gt;it/); assert.doesNotMatch(html, / style="/);
  assert.match((await t.web("GET", "/database/tables/trucks", { cookie })).html, /asks for your OK \(1\)/);
  const post = (path, form = {}) => t.web("POST", path, { cookie, form });
  const back = await post(`/database/requests/${del}/approve`, { from: "trucks" });
  assert.deepEqual([back.status, back.location], [303, "/database/tables/trucks"]);
  assert.equal((await post(`/database/requests/${right}/reject`)).status, 303);
  assert.equal((await post(`/database/requests/${right}/approve`)).status, 404);
  assert.equal((await s.read("trucks")).total, 0); assert.deepEqual((await s.read("customers")).rights.groups, {});
  assert.doesNotMatch((await t.web("GET", "/database", { cookie })).html, /asks for your OK/);
  // The flag is on the table's form; a form without it leaves the flag alone.
  const table = (await t.web("GET", "/database/tables/customers", { cookie })).html;
  assert.match(table, /name="personal" value="1" checked/);
  const cols = Object.fromEntries((await s.read("customers")).columns.flatMap((c) => [[`c_${c.id}`, c.name], [`s_${c.id}`, "1"]]));
  assert.equal((await post("/database/tables/customers", { name: "Customers", ...cols })).status, 303);
  assert.equal((await s.read("customers")).personal, true);
  assert.equal((await post("/database/tables/customers", { name: "Customers", ...cols, personal_sent: "1" })).status, 303);
  assert.equal((await s.read("customers")).personal, false);
  assert.equal((await post("/database/tables/new", { name: "Leads", add_columns: "Name", personal_sent: "1", personal: "1" })).status, 303);
  assert.equal((await s.read("leads")).personal, true);
});

test("one email per request, by the needs-you road: the table and what was asked, no row values; a failed email never blocks", async () => {
  const sent = [];
  let broken = false;
  const s = await start("master key", { mailSend: async (m) => { if (broken) throw new Error("mail is down"); sent.push(m); } }), t = s.t;
  await t.cmd("POST", "/owner/login", { username: "sam.t", password: PASS, email: "sam@example.org" });
  const id = await s.row();
  await s.cmd("DELETE", `/corpus/trucks/rows/${id}`, { source: "Sold" }); await s.cmd("DELETE", `/corpus/trucks/rows/${id}`);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, "Your OK is needed: delete a row in Trucks");
  assert.match(sent[0].text, /\/database\/tables\/trucks\?org=overall/); assert.doesNotMatch(sent[0].text, /ABC123|Sold|\u2014/);
  broken = true;
  assert.equal((await s.cmd("PATCH", "/corpus/customers", { rights: { groups: { sales: { read: true } } } })).data.status, "waiting_on_owner");
});

test("limits: how many can wait, and a bad reason or status is refused", async () => {
  const s = await start(), id = await s.row(), at = `/corpus/trucks/rows/${id}`;
  assert.equal((await s.cmd("DELETE", at, { source: "x".repeat(CORPUS_LIMITS.source + 1) })).status, 400);
  assert.equal((await s.cmd("DELETE", at, { source: "password: hunter2hunter2" })).status, 400);
  assert.equal((await s.cmd("DELETE", at, { base_version: 9 })).status, 409);
  assert.equal((await s.cmd("GET", "/data/requests?status=nope")).status, 400);
  assert.equal((await s.cmd("GET", "/data/requests?limit=0")).status, 400);
  const store = s.t.store.forOrg("overall");
  for (let n = 0; n < CORPUS_LIMITS.requests; n++) store.insertCorpusRequest({ kind: "delete_row", table_id: "trucks", row_id: 1000 + n, detail: { version: 1 }, source: "", from_actor: "x", created_at: 1 });
  assert.equal((await s.cmd("DELETE", at)).status, 429);
  const one = await s.requests("?limit=60"), two = await s.requests(`?limit=60&before=${one.next_before}`);
  assert.deepEqual([one.total, one.requests.length, two.requests.length, two.next_before], [100, 60, 40, null]);
});

test("migration 0019: tables saved before it keep the default flag until the owner sets it", async () => {
  const db = new DatabaseSync(":memory:"), files = migrationFiles();
  for (const f of files.filter((x) => x.name < "0019")) db.exec(f.sql);
  const put = db.prepare("INSERT INTO corpus_tables (org_id, id, name, cols, created_by, created_at, updated_by, updated_at) VALUES ('overall', ?, ?, '[]', 'x', 1, 'x', 1)");
  put.run("customers", "Clients"); put.run("trucks", "Trucks");
  for (const f of files.filter((x) => x.name >= "0019")) db.exec(f.sql);
  put.run("people", "People"); // saved by the old code after the migration
  assert.deepEqual(Object.fromEntries(db.prepare("SELECT * FROM corpus_tables").all().map(corpusTable).map((x) => [x.id, x.personal])), { customers: true, trucks: false, people: true });
});

test("the guide, the instructions and the tools say Conn holds the three things for the owner", async () => {
  const t = await setup(), ceo = await t.mcp(t.commanderKey), tools = (await ceo.client.listTools()).tools, said = (n) => tools.find((x) => x.name === n).description;
  for (const text of [ceoGuide("https://conn.test"), MCP_INSTRUCTIONS, said("conn_corpus_table_save"), said("conn_corpus_row_delete")]) { assert.match(text, /waiting_on_owner/); assert.doesNotMatch(text, /\u2014/); }
  assert.match(said("conn_corpus_approve"), /suggested delete is refused/);
  assert.match(ceoGuide(), /conn_corpus_requests \(GET \/data\/requests\)/);
});
