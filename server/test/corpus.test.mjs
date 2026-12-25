// The corpus (migration 0017): business tables per organization behind the
// Business info page. Defaults for every organization, adjustable by the owner, rows suggested by bots and approved
// by the signed-in owner, read by bots through their groups, linked to wiki pages, and in the export.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { unzipFiles } from "../src/zip.mjs";
import { ceoGuide } from "../src/ceo-guide.mjs";
import { CORPUS_LABEL, CORPUS_LIMITS, DEFAULT_TABLES } from "../src/corpus.mjs";
import { NAV_TOP } from "../src/web.mjs";
import { pagePattern } from "../src/product.mjs";

const PASS = "a fine long password";
// The owner signed in with a password. The CEO bot approving rows: corpus-approve.test.mjs.
async function withLogin(t) {
  const r = await t.cmd("POST", "/owner/login", { username: "sam.t", password: PASS });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const s = await t.web("POST", "/sign-in", { form: { username: "sam.t", password: PASS } });
  assert.equal(s.status, 303, s.html);
  return (s.setCookie ?? "").split(";")[0];
}
// Reads, and adds and changes with the owner's yes. Every level is in corpus-rights.test.mjs.
const ASK = { read: true, add: "approval", change: "approval" };
const own = (t, org = "overall") => t.core.ownerAt(org);
const refused = async (p, status, re) => { await assert.rejects(p, (e) => { assert.equal(e.status, status, e.message); if (re) assert.match(e.message, re); return true; }); };
// A bot in the group sales, and one in no group.
async function twoBots(t) {
  await t.cmd("POST", "/groups", { name: "Sales" });
  const sales = await t.makeBot("Sales Bot"), other = await t.makeBot("Books Bot");
  await t.cmd("PUT", `/bots/${sales.id}/groups`, { groups: ["sales"] });
  return { sales, other };
}

test("every organization has the default tables at once, with plain columns, and Facts as the sixth", async () => {
  const t = await setup();
  const want = { people: ["Name", "Role", "Phone", "Email", "Notes"], customers: ["Name", "Phone", "Email", "Address", "Notes"], offerings: ["Name", "Description", "Price", "Notes"],
    vendors: ["Name", "What they supply", "Contact", "Phone", "Email", "Notes"], places: ["Name", "Type", "Address or area", "Hours", "Notes"], facts: ["Name", "Value"] };
  for (const org of ["overall", "work"]) {
    const list = (await t.call("GET", "/corpus", { key: t.commanderKey, headers: { "x-conn-org": org } })).data;
    assert.deepEqual(Object.fromEntries(list.map((x) => [x.id, x.columns.map((c) => c.name)])), want, org);
    assert.ok(list.slice(0, 5).every((x) => x.visible_to === "no bots yet" && x.is_default && x.rows === 0), "shared with nobody until the owner says so");
  }
  // A new organization gets them too, and nothing was written to get them.
  await t.cmd("POST", "/orgs", { name: "Testing" });
  assert.equal((await t.call("GET", "/corpus", { key: t.commanderKey, headers: { "x-conn-org": "testing" } })).data.length, 6);
  assert.equal(t.store.forOrg("testing").listCorpusTables().length, 0);
  assert.equal(DEFAULT_TABLES.length, 5);
});

test("a bot suggests a row, the owner approves it, then bots in the group read it; others see nothing", async () => {
  const t = await setup();
  const { sales, other } = await twoBots(t);
  assert.equal((await sales.req("POST", "/corpus/customers/suggest", { values: { name: "Smith" } })).status, 404, "not shared yet");
  await own(t).corpusSaveTable("customers", { rights: { groups: { sales: ASK } } });
  assert.deepEqual((await sales.req("GET", "/corpus")).data.map((x) => x.id), ["customers", "facts"]);
  assert.deepEqual((await other.req("GET", "/corpus")).data.map((x) => x.id), ["facts"]);
  // Column ids or names both work.
  const s = await sales.req("POST", "/corpus/customers/suggest", { values: { name: "Smith Roofing", Phone: "360-555-0100" }, source: "call on Dec 3" });
  assert.equal(s.status, 200, JSON.stringify(s.data));
  assert.equal(s.data.status, "suggested");
  assert.equal((await sales.req("POST", "/corpus/customers/suggest", { values: { name: "Smith Roofing", phone: "360-555-0100" } })).data.id, s.data.id, "the same suggestion twice is one");
  assert.equal((await sales.req("GET", "/corpus/customers")).data.rows.length, 0, "a suggested row reaches no bot");
  const boss = (await t.cmd("GET", "/corpus/customers")).data;
  assert.equal(boss.waiting.length, 1);
  assert.equal(boss.waiting[0].from, `bot:${sales.id}`);
  assert.equal((await t.cmd("GET", "/data/summary")).data.counts.suggestions_waiting, 1);
  assert.equal((await t.cmd("GET", "/heartbeat")).data.needs_your_ok.suggested_rows, 1);
  assert.equal((await t.cmd("GET", "/orgs/rollup")).data.total.suggestions_waiting, 1);

  const ok = await own(t).corpusApprove(s.data.id, "owner:sam");
  const read = (await sales.req("GET", "/corpus/customers")).data;
  assert.deepEqual(read.rows[0].values, { name: "Smith Roofing", phone: "360-555-0100" });
  assert.equal(read.rows[0].row_id, ok.row_id);
  assert.equal(read.waiting, undefined, "a bot is not shown what waits");
  assert.equal((await other.req("GET", "/corpus/customers")).status, 404);
  await refused(own(t).corpusApprove(s.data.id), 404);

  // A change to that row: only the columns it names change, and only after the yes.
  const c = (await sales.req("POST", "/corpus/customers/suggest", { row_id: ok.row_id, values: { phone: "360-555-0199" } })).data;
  assert.equal((await sales.req("GET", "/corpus/customers")).data.rows[0].values.phone, "360-555-0100");
  await own(t).corpusApprove(c.id);
  assert.deepEqual((await sales.req("GET", "/corpus/customers")).data.rows[0].values, { name: "Smith Roofing", phone: "360-555-0199" });
  assert.equal((await sales.req("POST", "/corpus/customers/suggest", { row_id: ok.row_id, values: { phone: "360-555-0199" } })).status, 400, "nothing to change");
  assert.equal((await sales.req("POST", "/corpus/customers/suggest", { row_id: 9999, values: { phone: "1" } })).status, 404);
  // Rejected: it never shows.
  const no = (await sales.req("POST", "/corpus/customers/suggest", { values: { name: "Wrong Co" } })).data;
  await own(t).corpusReject(no.id);
  assert.equal((await sales.req("GET", "/corpus/customers")).data.total, 1);

  const acts = (await t.cmd("GET", "/audit?limit=500")).data.filter((r) => r.action.startsWith("corpus_"));
  for (const a of ["corpus_table_updated", "corpus_row_suggested", "corpus_row_approved", "corpus_row_rejected", "corpus_read"]) assert.ok(acts.some((r) => r.action === a), a);
  assert.doesNotMatch(JSON.stringify(acts), /Smith Roofing|555-01/, "the audit trail names rows, not what is in them");
  // Deleting the row takes its suggestions along: nothing of the customer is left in the tables.
  await own(t).corpusDeleteRow("customers", ok.row_id);
  assert.doesNotMatch(JSON.stringify(t.store.forOrg("overall").listCorpusSuggestions()), /Smith Roofing/);
});

test("a key signed in on the web changes nothing; bad rows are refused; a table has no delete or approve route of its own", async () => {
  const t = await setup();
  for (const [m, p] of [["POST", "/corpus/customers/suggestions/1/approve"], ["DELETE", "/corpus/customers"]])
    assert.equal((await t.cmd(m, p, { name: "x" })).status, 404, `${m} ${p}`);
  const sug = (values, extra = {}) => t.cmd("POST", "/corpus/customers/suggest", { values, ...extra });
  assert.equal((await sug({ name: "Jones" })).status, 200, "the CEO key suggests too");
  assert.match((await sug({ shoe_size: "9" })).data.error, /no column shoe_size.*name, phone, email, address, notes/i);
  assert.match((await sug({ name: "J", notes: "password: hunter2hunter2" })).data.error, /password, key or card number/);
  assert.equal((await sug({ name: "J", notes: "4111 1111 1111 1111" })).status, 400);
  assert.equal((await sug({ name: "  " })).status, 400);
  assert.equal((await sug({ name: { a: 1 } })).status, 400);
  assert.equal((await sug("x")).status, 400);
  assert.equal((await sug({ notes: "x".repeat(CORPUS_LIMITS.cell + 1) })).status, 400);
  assert.equal((await sug({ name: "J" }, { wiki: ["nope"] })).status, 400);
  assert.equal((await t.cmd("POST", "/corpus/nope/suggest", { values: { name: "J" } })).status, 404);
  // The master key signed in on the web (no password) reads the page and changes nothing.
  const cookie = await t.signIn();
  const id = (await t.cmd("GET", "/corpus/customers")).data.waiting[0].id;
  for (const p of [`/database/rows/${id}/approve`, `/database/rows/${id}/reject`, "/database/tables/new", "/database/tables/customers", "/database/tables/customers/hide", "/database/tables/customers/rows"])
    assert.equal((await t.web("POST", p, { cookie, form: { name: "Jobs", add_columns: "Name", v_name: "x" } })).status, 403, p);
  assert.equal((await t.web("POST", `/database/rows/${id}/approve`, { headers: { authorization: `Bearer ${t.commanderKey}` } })).status, 403, "nor with the key in a header");
  assert.equal((await t.cmd("GET", "/corpus/customers")).data.total, 0);
  const html = (await t.web("GET", "/database/tables/customers", { cookie })).html;
  assert.match(html, /Jones/);
  assert.doesNotMatch(html, /Add a row|Change this table|>Approve</);
});

test("the owner adjusts tables: add a table, add and rename a column, hide and show; nothing is lost", async () => {
  const t = await setup();
  const { sales } = await twoBots(t);
  const made = await own(t).corpusCreateTable({ name: "Work Trucks", description: "Our trucks", add_columns: ["Plate", "Driver"], rights: { groups: { sales: ASK } } });
  assert.equal(made.id, "work-trucks");
  const { row_id } = await own(t).corpusAddRow("work-trucks", { values: { plate: "ABC123", driver: "Sam" } });
  // Add a column and rename one: the row keeps its value under the same column id.
  const t2 = await own(t).corpusSaveTable("work-trucks", { base_version: 1, columns: [{ id: "plate", name: "License plate" }], add_columns: ["Next service"] });
  assert.deepEqual(t2.columns.map((c) => [c.id, c.name]), [["plate", "License plate"], ["driver", "Driver"], ["next_service", "Next service"]]);
  await refused(own(t).corpusSaveTable("work-trucks", { base_version: 1, name: "Vans" }), 409, /changed this table/);
  let r = (await sales.req("GET", "/corpus/work-trucks")).data;
  assert.deepEqual(r.rows[0].values, { plate: "ABC123", driver: "Sam" });
  // Hide a column: a bot cannot read it, search it or fill it. The value stays.
  await own(t).corpusSaveTable("work-trucks", { columns: [{ id: "driver", hidden: true }] });
  r = (await sales.req("GET", "/corpus/work-trucks")).data;
  assert.deepEqual(r.columns.map((c) => c.id), ["plate", "next_service"]);
  assert.deepEqual(r.rows[0].values, { plate: "ABC123" });
  assert.equal((await sales.req("GET", "/corpus/work-trucks?q=sam")).data.total, 0, "a search does not reveal a hidden column");
  assert.equal((await sales.req("GET", "/corpus/work-trucks?q=abc")).data.total, 1);
  assert.equal((await sales.req("POST", "/corpus/work-trucks/suggest", { values: { driver: "Pat" } })).status, 400);
  await own(t).corpusSaveRow("work-trucks", row_id, { values: { plate: "XYZ789" } });
  await own(t).corpusSaveTable("work-trucks", { columns: [{ id: "driver", hidden: false }] });
  assert.deepEqual((await sales.req("GET", "/corpus/work-trucks")).data.rows[0].values, { plate: "XYZ789", driver: "Sam" });
  // Hide the table: it looks missing to the bot; shown again, the rows are there.
  await own(t).corpusSaveTable("work-trucks", { hidden: true });
  assert.equal((await sales.req("GET", "/corpus/work-trucks")).status, 404);
  assert.equal((await sales.req("GET", "/corpus")).data.length, 1);
  await refused(own(t).corpusCreateTable({ name: "work trucks", add_columns: ["Name"] }), 409, /hidden: show it again/);
  await own(t).corpusSaveTable("work-trucks", { hidden: false });
  assert.equal((await sales.req("GET", "/corpus/work-trucks")).data.total, 1);
  // A default table adjusts the same way.
  await own(t).corpusSaveTable("offerings", { name: "Services", add_columns: ["Season"] });
  assert.equal((await t.cmd("GET", "/corpus")).data.find((x) => x.id === "offerings").name, "Services");
  // Refusals.
  await refused(own(t).corpusSaveTable("offerings", { add_columns: ["price"] }), 409, /already has a column/);
  await refused(own(t).corpusSaveTable("offerings", { add_columns: ["Card number"] }), 400);
  await refused(own(t).corpusSaveTable("offerings", { columns: [{ id: "nope", name: "x" }] }), 400);
  await refused(own(t).corpusCreateTable({ name: "Facts", add_columns: ["Name"] }), 409);
  await refused(own(t).corpusCreateTable({ name: "Empty" }), 400, /at least one column/);
  await refused(own(t).corpusSaveTable("offerings", { rights: { groups: { nope: ASK } } }), 400);
  await refused(own(t).corpusSaveTable("facts", { hidden: true }), 404);
  assert.equal((await own(t).corpusCreateTable({ name: "New", add_columns: ["Name"] })).id, "new-table");
});

test("organizations never meet: tables, rows, suggestions, bots, org keys and accounts", async () => {
  const t = await setup();
  await own(t, "work").corpusCreateTable({ name: "Crews", add_columns: ["Name"], rights: { all_bots: ASK } });
  const { row_id } = await own(t, "work").corpusAddRow("crews", { values: { name: "Crew A" } });
  await own(t, "work").corpusSaveTable("customers", { rights: { all_bots: ASK } });
  await own(t, "work").corpusAddRow("customers", { values: { name: "Work customer" } });
  const wait = (await t.call("POST", "/corpus/customers/suggest", { key: t.commanderKey, headers: { "x-conn-org": "work" }, body: { values: { name: "Work lead" } } })).data;
  const bot = await t.makeBot("Overall Bot");
  assert.deepEqual((await bot.req("GET", "/corpus")).data.map((x) => x.id), ["facts"], "all bots means all bots of that organization");
  assert.equal((await bot.req("GET", "/corpus/crews")).status, 404);
  assert.equal((await bot.req("GET", "/corpus/customers")).status, 404);
  assert.equal((await t.call("GET", "/corpus", { key: bot.key, headers: { "x-conn-org": "work" } })).status, 403);
  const mine = (await t.cmd("GET", "/corpus/customers")).data;
  assert.equal(mine.total, 0); assert.equal(mine.waiting.length, 0);
  assert.equal((await t.cmd("GET", "/corpus/crews")).status, 404);
  await refused(own(t).corpusApprove(wait.id), 404);
  await refused(own(t).corpusReject(wait.id), 404);
  await refused(own(t).corpusDeleteRow("customers", row_id), 404);
  await refused(own(t).corpusSaveRow("customers", row_id, { values: { name: "x" } }), 404);
  // An org command key works in its own organization only.
  const k = await t.core.commander.makeOrgKey({ role: "commander", actor: "owner:sam", via: "web", account: "owner", org: "side" }, "side");
  assert.equal((await t.call("GET", "/corpus/crews", { key: k.org_key })).status, 404);
  assert.equal((await t.call("GET", "/corpus", { key: k.org_key, headers: { "x-conn-org": "work" } })).status, 403);
  // A row id of another table of the same organization is not a way in either.
  await refused(own(t, "work").corpusRow("people", row_id), 404);
});

test("a deleted group loses its tables for good; sharing changes the bot's rules version", async () => {
  const t = await setup();
  const { sales } = await twoBots(t);
  const before = (await sales.req("GET", "/os")).data;
  assert.match(before.rules, /Business tables/);
  await own(t).corpusSaveTable("vendors", { rights: { groups: { sales: ASK } } });
  const ci = (await sales.checkIn()).data;
  assert.equal(ci.rules_changed, true);
  const os = (await sales.req("GET", "/os")).data;
  assert.match(os.rules, /vendors: Vendors \(name, what_they_supply, contact, phone, email, notes\)/);
  assert.ok(os.routes.some((r) => r.path === "/corpus/<table>/suggest"));
  await own(t).corpusAddRow("vendors", { values: { name: "Lumber Co" } });
  assert.equal((await sales.checkIn()).data.rules_changed, undefined, "a new row is not a rules change");
  await t.cmd("DELETE", "/groups/sales?force=1");
  assert.equal((await sales.req("GET", "/corpus/vendors")).status, 404);
  await t.cmd("POST", "/groups", { name: "Sales" });
  await t.cmd("PUT", `/bots/${sales.id}/groups`, { groups: ["sales"] });
  assert.equal((await sales.req("GET", "/corpus/vendors")).status, 404, "a new group with the old name starts with nothing");
});

test("rows link to wiki pages; a bot sees and suggests only pages it can read", async () => {
  const t = await setup();
  const { sales } = await twoBots(t);
  await t.cmd("POST", "/wiki", { title: "Roof SOP", body: "x", groups: ["sales"] });
  await t.cmd("POST", "/wiki", { title: "Owner notes", body: "x" });
  await own(t).corpusSaveTable("offerings", { rights: { groups: { sales: ASK } } });
  const { row_id } = await own(t).corpusAddRow("offerings", { values: { name: "Roof repair", price: "$450" }, wiki: ["owner-notes"] });
  assert.deepEqual((await sales.req("GET", "/corpus/offerings")).data.rows[0].wiki, [], "a page it cannot read is not named");
  assert.equal((await sales.req("POST", "/corpus/offerings/suggest", { row_id, wiki: ["owner-notes"] })).status, 400);
  const s = (await sales.req("POST", "/corpus/offerings/suggest", { row_id, wiki: ["roof-sop"] })).data;
  await own(t).corpusApprove(s.id);
  assert.deepEqual((await t.cmd("GET", "/corpus/offerings")).data.rows[0].wiki, ["owner-notes", "roof-sop"], "a suggestion adds links, it never takes one off");
  assert.deepEqual((await sales.req("GET", "/corpus/offerings")).data.rows[0].wiki, ["roof-sop"]);
});

test("paging and search", async () => {
  const t = await setup();
  for (let i = 1; i <= 7; i++) await own(t).corpusAddRow("people", { values: { name: `Person ${i}`, role: i % 2 ? "Crew" : "Office" } });
  const a = (await t.cmd("GET", "/corpus/people?limit=3")).data;
  assert.deepEqual([a.total, a.rows.length], [7, 3]);
  const b = (await t.cmd("GET", `/corpus/people?limit=3&after=${a.next_after}`)).data;
  const c = (await t.cmd("GET", `/corpus/people?limit=3&after=${b.next_after}`)).data;
  assert.deepEqual([...a.rows, ...b.rows, ...c.rows].map((r) => r.values.name), [1, 2, 3, 4, 5, 6, 7].map((i) => `Person ${i}`));
  assert.equal(c.next_after, null);
  const q = (await t.cmd("GET", "/corpus/people?q=CREW&limit=3")).data;
  assert.deepEqual([q.total, q.rows.length, q.next_after !== null], [4, 3, true]);
  assert.equal((await t.cmd("GET", "/corpus/people?limit=501")).status, 400);
  assert.equal((await t.cmd("GET", "/corpus/people?after=x")).status, 400);
});

test("Facts is one of the tables and still works exactly as before", async () => {
  const t = await setup();
  await own(t).setFact("business_hours", "8 to 5", "internal");
  await own(t).setFact("margin", "40%", "internal");
  const bot = await t.makeBot("Helper", ["business_hours"]);
  const f = (await bot.req("GET", "/corpus/facts")).data;
  assert.deepEqual(f.rows, [{ values: { name: "business_hours", value: "8 to 5" } }], "a bot sees the facts its groups hold");
  const s = (await bot.req("POST", "/corpus/facts/suggest", { values: { name: "service_area", value: "Springfield" }, source: "chat" })).data;
  assert.equal(s.status, "suggested");
  assert.equal((await t.cmd("GET", "/data/facts?status=suggested")).data.suggested[0].name, "service_area");
  await own(t).approve(s.id);
  assert.equal((await t.cmd("GET", "/corpus/facts")).data.total, 3);
  assert.equal((await bot.req("POST", "/corpus/facts/suggest", { values: { name: "a", value: "b", c: "d" } })).status, 400);
});

test("MCP: list, read and suggest; a bot gets only its tables", async () => {
  const t = await setup();
  const { sales, other } = await twoBots(t);
  await own(t).corpusSaveTable("customers", { rights: { groups: { sales: ASK } } });
  const ceo = await t.mcp(t.commanderKey), m = await t.mcp(sales.key), x = await t.mcp(other.key);
  assert.equal((await ceo("conn_corpus_list")).data.length, 6);
  const s = await m("conn_corpus_suggest", { table: "customers", values: { name: "Lee", phone: "555-0101" } });
  assert.equal(s.refused, false, s.text);
  assert.equal((await ceo("conn_corpus_read", { table: "customers" })).data.waiting.length, 1);
  await own(t).corpusApprove(s.data.id);
  assert.equal((await m("conn_corpus_read", { table: "customers", q: "lee" })).data.rows[0].values.phone, "555-0101");
  assert.equal((await x("conn_corpus_read", { table: "customers" })).refused, true);
  assert.equal((await x("conn_corpus_suggest", { table: "customers", values: { name: "x" } })).refused, true);
  const names = (await ceo.client.listTools()).tools.map((k) => k.name).filter((n) => n.includes("corpus")).sort();
  assert.deepEqual(names, ["conn_corpus_approve", "conn_corpus_list", "conn_corpus_read", "conn_corpus_reject", "conn_corpus_requests", "conn_corpus_row_delete", "conn_corpus_row_save", "conn_corpus_suggest", "conn_corpus_suggestions", "conn_corpus_table_save"]);
  assert.match(ceoGuide("https://conn.test"), /conn_corpus_suggest/);
});

// ---------- the CEO bot sets up and fills the tables ----------
const audits = async (t, org = "overall") => (await t.cmd("GET", `/audit?org=${org}&limit=500`)).data.filter((r) => r.action.startsWith("corpus_"));

test("the master key sets up tables and rows over HTTP; every change is audited by name, with no row values", async () => {
  const t = await setup();
  const { sales, other } = await twoBots(t);
  await t.cmd("POST", "/wiki", { title: "Permit SOP", body: "x", all_bots: true });
  // Add a table: shared with nobody until told.
  const made = await t.cmd("POST", "/corpus", { name: "Permits", description: "What we hold", add_columns: ["Name", "Expires", "Fee"] });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  assert.deepEqual([made.data.id, made.data.visible_to, made.data.version], ["permits", "no bots yet", 1]);
  const patch = async (body, status = 200) => { const r = await t.cmd("PATCH", "/corpus/permits", body); assert.equal(r.status, status, JSON.stringify(r.data)); return r.data; };
  // Add a row, linked to a wiki page.
  const row = (await t.cmd("POST", "/corpus/permits/rows", { values: { name: "County permit", Expires: "March", fee: 90 }, wiki: ["permit-sop"] })).data;
  assert.equal(row.version, 1);
  assert.equal((await sales.req("GET", "/corpus/permits")).status, 404);
  // Share with a group, with all bots, with none. The bot learns its rules changed.
  await sales.req("GET", "/os");
  assert.equal((await sales.checkIn()).data.rules_changed, undefined);
  assert.deepEqual((await patch({ rights: { groups: { sales: ASK } } })).visible_to, ["sales"]);
  assert.equal((await sales.checkIn()).data.rules_changed, true);
  const first = (await sales.req("GET", "/corpus/permits")).data.rows[0];
  assert.deepEqual([first.values, first.wiki], [{ name: "County permit", expires: "March", fee: "90" }, ["permit-sop"]]);
  assert.equal((await other.req("GET", "/corpus/permits")).status, 404);
  assert.equal((await patch({ rights: { all_bots: ASK } })).visible_to, "all bots");
  assert.equal((await other.req("GET", "/corpus/permits")).status, 200);
  assert.equal((await patch({ rights: { groups: { sales: null }, all_bots: null } })).visible_to, "no bots yet");
  assert.equal((await sales.req("GET", "/corpus/permits")).status, 404);
  await patch({ rights: { groups: { sales: ASK } } });
  // Columns: add, rename, hide, unhide. The value under a renamed or hidden column is kept.
  await patch({ add_columns: ["Office"], columns: [{ id: "name", name: "Permit" }, { id: "fee", hidden: true }] });
  let seen = (await sales.req("GET", "/corpus/permits")).data;
  assert.deepEqual(seen.columns.map((c) => c.name), ["Permit", "Expires", "Office"]);
  assert.deepEqual(seen.rows[0].values, { name: "County permit", expires: "March" });
  await patch({ columns: [{ id: "fee", hidden: false }] });
  assert.equal((await sales.req("GET", "/corpus/permits")).data.rows[0].values.fee, "90");
  // The table: hide, unhide, rename. A default table changes the same way.
  assert.equal((await patch({ hidden: true })).visible_to, "no bots: hidden");
  assert.equal((await sales.req("GET", "/corpus/permits")).status, 404);
  const now = await patch({ hidden: false, name: "Licenses" });
  assert.equal((await sales.req("GET", "/corpus/permits")).data.name, "Licenses");
  assert.equal((await t.cmd("PATCH", "/corpus/offerings", { add_columns: ["Season"] })).data.columns.at(-1).id, "season");
  // Rows: edit (safely), then delete.
  const at = `/corpus/permits/rows/${row.row_id}`;
  assert.equal((await t.cmd("PATCH", at, { values: { expires: "April" }, base_version: 1 })).data.version, 2);
  assert.equal((await t.cmd("PATCH", at, { values: { expires: "May" }, base_version: 1 })).status, 409);
  assert.equal((await t.cmd("PATCH", at, { wiki: [] })).data.version, 3);
  seen = (await t.cmd("GET", "/corpus/permits")).data.rows[0];
  assert.deepEqual([seen.values, seen.wiki], [{ name: "County permit", expires: "April", fee: "90" }, []]);
  assert.equal(t.store.forOrg("overall").getCorpusRow("permits", row.row_id).updated_by, "master key", "the row names who wrote it");
  const held = (await t.cmd("DELETE", at)).data; // a delete waits for the owner (owner-ok.test.mjs)
  assert.equal(held.status, "waiting_on_owner");
  await own(t).corpusRequestApprove(held.request_id, "owner:sam");
  assert.equal((await t.cmd("DELETE", at)).status, 404);
  // Refusals.
  await patch({ base_version: now.version - 1, name: "Old" }, 409);
  await patch({ hidden: "true" }, 400); await patch({ rights: { all_bots: "yes" } }, 400); await patch({ all_bots: true }, 400); await patch({ groups: ["sales"] }, 400); await patch({ columns: [{ id: "fee", hidden: 1 }] }, 400);
  await patch({ rights: { groups: { nope: ASK } } }, 400); await patch({ add_columns: ["Password"] }, 400);
  assert.equal((await t.cmd("POST", "/corpus/permits/rows", { values: { name: "4111 1111 1111 1111" } })).status, 400);
  assert.equal((await t.cmd("POST", "/corpus/permits/rows", {})).status, 400);
  assert.equal((await t.cmd("POST", "/corpus/nope/rows", { values: { name: "x" } })).status, 404);
  for (const [m, p] of [["PATCH", "/corpus/facts"], ["POST", "/corpus/facts/rows"], ["PATCH", "/corpus/facts/rows/1"], ["DELETE", "/corpus/facts/rows/1"]])
    assert.match((await t.cmd(m, p, { values: { name: "a" } })).data.error, /Suggest a fact instead/, `${m} ${p}`);
  // The audit trail.
  const log = await audits(t);
  for (const a of ["corpus_table_created", "corpus_table_updated", "corpus_row_added", "corpus_row_updated", "corpus_request_made"]) {
    const mine = log.filter((r) => r.action === a);
    assert.ok(mine.length && mine.every((r) => r.actor === "master key" && r.via === "http"), `${a}: ${JSON.stringify(mine.map((r) => [r.actor, r.via]))}`);
  }
  assert.doesNotMatch(JSON.stringify(log), /County permit|March|April/);
});

test("an org command key sets up its own organization's tables only; the audit names the key", async () => {
  const t = await setup();
  const k = (await t.core.commander.makeOrgKey({ role: "commander", actor: "owner:sam", via: "web", account: "owner", org: "work" }, "work")).org_key;
  const req = (m, p, body, org) => t.call(m, p, { key: k, body, ...(org ? { headers: { "x-conn-org": org } } : {}) });
  await t.cmd("POST", "/corpus", { name: "Trucks", add_columns: ["Name"] });
  const theirs = (await t.cmd("POST", "/corpus/trucks/rows", { values: { name: "Truck 1" } })).data.row_id;
  assert.equal((await req("POST", "/corpus", { name: "Crews", add_columns: ["Name"], rights: { all_bots: ASK } })).status, 200);
  const mine = (await req("POST", "/corpus/crews/rows", { values: { name: "Crew A" } })).data.row_id;
  assert.equal((await req("PATCH", `/corpus/crews/rows/${mine}`, { values: { name: "Crew B" } })).status, 200);
  // Another organization: refused when named, missing when not.
  for (const [m, p, b] of [["POST", "/corpus", { name: "X", add_columns: ["Name"] }], ["PATCH", "/corpus/trucks", { hidden: true }], ["POST", "/corpus/trucks/rows", { values: { name: "x" } }],
    ["PATCH", `/corpus/trucks/rows/${theirs}`, { values: { name: "x" } }], ["DELETE", `/corpus/trucks/rows/${theirs}`]]) {
    assert.equal((await req(m, p, b, "overall")).status, 403, `${m} ${p}`);
    if (p !== "/corpus") assert.equal((await req(m, p, b)).status, 404, `${m} ${p}`);
  }
  assert.equal((await req("DELETE", `/corpus/customers/rows/${theirs}`)).status, 404);
  assert.deepEqual((await t.cmd("GET", "/corpus/trucks")).data.rows.map((r) => r.values.name), ["Truck 1"]);
  assert.equal((await t.cmd("GET", "/corpus/crews")).status, 404);
  const m = await t.mcp(k);
  assert.equal((await m("conn_corpus_table_save", { table: "crews", add_columns: ["Lead"], org: "overall" })).refused, true);
  assert.equal((await m("conn_corpus_table_save", { table: "crews", add_columns: ["Lead"] })).refused, false);
  assert.equal((await m("conn_corpus_row_delete", { table: "crews", row_id: mine })).refused, false);
  const log = await audits(t, "work");
  assert.deepEqual([...new Set(log.map((r) => r.actor))], ["org key for work"]);
  assert.deepEqual([...new Set(log.map((r) => r.via))].sort(), ["http", "mcp"]);
});

test("a bridge key never sets up a table or its rights, and with no rights beyond read and add with approval changes nothing itself", async () => {
  const t = await setup();
  const { sales } = await twoBots(t);
  await own(t).corpusSaveTable("customers", { rights: { groups: { sales: { read: true, add: "approval" } } } });
  const id = (await t.cmd("POST", "/corpus/customers/rows", { values: { name: "Lee" } })).data.row_id;
  const before = (await audits(t)).length;
  for (const [m, p] of [["POST", "/corpus"], ["PATCH", "/corpus/customers"], ["PATCH", `/corpus/customers/rows/${id}`], ["DELETE", `/corpus/customers/rows/${id}`]]) {
    assert.equal((await sales.req(m, p, { name: "Mine", add_columns: ["Name"], values: { name: "x" } })).status, 403, `${m} ${p}`);
    assert.equal((await t.call(m, p, { body: { name: "Mine" } })).status, 401, `no key: ${m} ${p}`);
  }
  const m = await t.mcp(sales.key);
  for (const [name, args] of [["conn_corpus_table_save", { name: "Mine", add_columns: ["Name"] }], ["conn_corpus_table_save", { table: "customers", rights: { all_bots: ASK } }],
    ["conn_corpus_row_save", { table: "customers", row_id: id, values: { name: "x" } }], ["conn_corpus_row_delete", { table: "customers", row_id: id }]]) {
    const r = await m(name, args);
    assert.equal(r.refused, true, name); assert.match(r.text, name.includes("table") ? /commander key/ : /Refused: Sales Bot may not (change|delete) rows in Customers/, name);
  }
  assert.equal((await audits(t)).length, before, "nothing changed");
  assert.deepEqual((await sales.req("GET", "/corpus/customers")).data.rows.map((r) => r.values.name), ["Lee"], "it still reads");
  assert.equal((await sales.req("POST", "/corpus/customers/suggest", { values: { name: "Kim" } })).status, 200, "and suggests");
});

test("MCP: the CEO bot adds and changes a table, shares it, and adds, edits and deletes rows", async () => {
  const t = await setup();
  const { sales } = await twoBots(t);
  await t.cmd("POST", "/wiki", { title: "Truck SOP", body: "x", all_bots: true });
  const ceo = await t.mcp(t.commanderKey), bot = await t.mcp(sales.key);
  const ok = async (name, args) => { const r = await ceo(name, args); assert.equal(r.refused, false, r.text); return r.data; };
  assert.equal((await ok("conn_corpus_table_save", { name: "Trucks", add_columns: ["Plate", "Driver"], rights: { groups: { sales: ASK } } })).id, "trucks");
  const { row_id } = await ok("conn_corpus_row_save", { table: "trucks", values: { plate: "ABC123" }, wiki: ["truck-sop"] });
  assert.deepEqual((await bot("conn_corpus_read", { table: "trucks" })).data.rows[0].wiki, ["truck-sop"]);
  await ok("conn_corpus_row_save", { table: "trucks", row_id, values: { driver: "Sam" }, base_version: 1 });
  await ok("conn_corpus_table_save", { table: "trucks", columns: [{ id: "plate", name: "License plate" }, { id: "driver", hidden: true }], base_version: 1 });
  assert.deepEqual((await bot("conn_corpus_read", { table: "trucks" })).data.rows[0].values, { plate: "ABC123" });
  assert.equal((await ceo("conn_corpus_table_save", { table: "trucks", name: "Vans", base_version: 1 })).refused, true, "a stale save is refused");
  await ok("conn_corpus_table_save", { table: "trucks", hidden: true });
  assert.equal((await bot("conn_corpus_read", { table: "trucks" })).refused, true);
  await ok("conn_corpus_table_save", { table: "trucks", hidden: false, columns: [{ id: "driver", hidden: false }] });
  assert.equal((await bot("conn_corpus_read", { table: "trucks" })).data.rows[0].values.driver, "Sam");
  await own(t).corpusRequestApprove((await ok("conn_corpus_row_delete", { table: "trucks", row_id })).request_id);
  assert.equal((await ok("conn_corpus_read", { table: "trucks" })).total, 0);
  const g = ceoGuide("https://conn.test");
  for (const x of ["conn_corpus_table_save", "conn_corpus_row_save", "conn_corpus_row_delete", "you may approve rows bots suggest", "conn_corpus_approve"]) assert.ok(g.includes(x), x);
});

test("the web pages: approve, add a table, change it, add, edit and delete rows, hide and show", async () => {
  const t = await setup();
  await t.cmd("POST", "/groups", { name: "Sales" });
  await t.cmd("POST", "/wiki", { title: "Roof SOP", body: "x", all_bots: true });
  const cookie = await withLogin(t);
  const post = (path, form = {}) => t.web("POST", path, { cookie, form }), get = (path) => t.web("GET", path, { cookie });
  const id = (await t.cmd("POST", "/corpus/customers/suggest", { values: { name: "<b>Smith</b>" }, source: "a call" })).data.id;
  const home = (await get("/database")).html;
  assert.equal(CORPUS_LABEL, "Business info");
  assert.equal(NAV_TOP.length, 5, "no new nav item");
  assert.match(home, /<h1>Business info<\/h1>/);
  for (const n of ["People", "Customers", "Offerings", "Vendors", "Places", "Facts"]) assert.match(home, new RegExp(`<b>${n}</b>`));
  assert.match(home, /Rows waiting for your review \(1\)/);
  assert.match(home, /&lt;b&gt;Smith&lt;\/b&gt;/);
  assert.doesNotMatch(home, /<b>Smith<\/b>| style=/);
  const ok = await post(`/database/rows/${id}/approve`, { from: "customers" });
  assert.deepEqual([ok.status, ok.location], [303, "/database/tables/customers"]);
  assert.equal((await post(`/database/rows/${id}/approve`, { from: "//evil.example" })).status, 404);
  // Add a table, then a row with a wiki link.
  const made = await post("/database/tables/new", { name: "Permits", add_columns: "Name\r\nExpires\r\n\r\n", "add:*": "no", "read:sales": "1", "add:sales": "approval", "change:sales": "no", "delete:sales": "no" });
  assert.equal(made.location, "/database/tables/permits", made.html);
  assert.equal((await post("/database/tables/permits/rows", { v_name: "County permit", v_expires: "March", wiki: "roof-sop" })).status, 303);
  let pg = (await get("/database/tables/permits")).html;
  assert.match(pg, /County permit/); assert.match(pg, /<a href="\/wiki\/roof-sop">Roof SOP<\/a>/); assert.match(pg, /<span class="tag">Sales<\/span>/);
  assert.doesNotMatch(pg, / style=/);
  const rowId = /\/rows\/(\d+)"/.exec(pg)[1];
  // Rename a column, hide one, add one.
  assert.equal((await post("/database/tables/permits", { base_version: "1", name: "Permits", c_name: "Permit", s_name: "1", c_expires: "Expires", add_columns: "Cost", "read:*": "1", "add:*": "no" })).status, 303);
  pg = (await get("/database/tables/permits")).html;
  assert.match(pg, /<th>Permit<\/th><th>Cost<\/th>/);
  assert.doesNotMatch(pg, /<td class="val">March/);
  const stale = await post("/database/tables/permits", { base_version: "1", name: "Lost name", c_name: "Permit", s_name: "1" });
  assert.equal(stale.status, 409); assert.match(stale.html, /Someone changed this table/); assert.match(stale.html, /value="Lost name"/, "the typed text is kept");
  // Edit the row: the hidden value stays. A refused edit keeps what was typed.
  assert.match((await get(`/database/tables/permits/rows/${rowId}`)).html, /value="County permit"/);
  const bad = await post(`/database/tables/permits/rows/${rowId}`, { base_version: "1", v_name: "typed", v_cost: "password: abc12345" });
  assert.equal(bad.status, 400); assert.match(bad.html, /value="typed"/);
  assert.equal((await post(`/database/tables/permits/rows/${rowId}`, { base_version: "1", v_name: "City permit", v_cost: "$90" })).status, 303);
  const row = (await t.cmd("GET", "/corpus/permits")).data.rows[0];
  assert.deepEqual(row.values, { name: "City permit", expires: "March", cost: "$90" });
  assert.deepEqual(row.wiki, [], "unticked");
  assert.equal((await post("/database/tables/permits/hide")).location, "/database");
  assert.match((await get("/database")).html, /Hidden tables \(1\)[^]*Permits/);
  assert.match((await get("/database/tables/permits")).html, /This table is hidden/);
  assert.equal((await post("/database/tables/permits/show")).status, 303);
  assert.equal((await post(`/database/tables/permits/rows/${rowId}/delete`)).status, 303);
  assert.equal((await t.cmd("GET", "/corpus/permits")).data.total, 0);
  assert.equal((await get("/database/tables/nope")).status, 404);
  assert.equal((await get("/database/tables/facts")).location, "/database#facts");
  assert.equal((await t.web("GET", "/database/tables/customers")).status, 303, "signed out: back to the start");
  const cross = await t.web("POST", "/database/tables/permits/hide", { cookie, headers: { origin: "https://evil.example" } });
  assert.equal(cross.status, 403, "a form from another site is refused");
  assert.equal(pagePattern("/database/tables/permits/rows/3"), "/database/tables/:table", "product data never holds a table's name");
});

test("the export has every table, hidden ones and hidden columns too, and the suggestions", async () => {
  const t = await setup();
  await own(t).corpusAddRow("customers", { values: { name: "=SUM(1)", phone: "555-0100", email: "a@example.com" } });
  await own(t).corpusSaveTable("customers", { columns: [{ id: "phone", hidden: true }, { id: "name", name: "Who, exactly" }], hidden: true });
  await t.cmd("POST", "/corpus/people/suggest", { values: { name: "Sam" } });
  await own(t, "work").corpusAddRow("customers", { values: { name: "Work only" } });
  const res = await t.http.fetch(new Request("http://conn.test/export.zip?org=overall", { headers: { authorization: `Bearer ${t.commanderKey}` } }));
  const files = unzipFiles(new Uint8Array(await res.arrayBuffer())), td = new TextDecoder(), text = (p) => td.decode(files.get(p));
  const tables = JSON.parse(text("overall/corpus/tables.json"));
  assert.equal(tables.length, 5);
  assert.equal(tables.find((x) => x.id === "customers").hidden, true);
  const lines = text("overall/corpus/customers.csv").trim().split("\r\n");
  assert.equal(lines[0], 'row_id,"Who, exactly",Phone,Email,Address,Notes,wiki,updated_at');
  assert.match(lines[1], /^\d+,'=SUM\(1\),555-0100,a@example\.com,,,,2026-/);
  assert.equal(JSON.parse(text("overall/corpus/customers.json"))[0].values.phone, "555-0100");
  assert.equal(JSON.parse(text("overall/corpus/suggestions.json"))[0].values.name, "Sam");
  assert.equal(JSON.parse(text("manifest.json")).counts.overall.corpus_rows, 1);
  assert.match(text("README.md"), /corpus\//);
  assert.ok(files.has("overall/facts.json"), "facts keep their own file");
  assert.ok(![...files.keys()].some((k) => k.startsWith("work/")));
  assert.doesNotMatch(td.decode(new Uint8Array(Buffer.concat([...files.values()].map((v) => Buffer.from(v))))), /Work only/);
});

test("deleting an account clears its tables, rows and suggestions, and no other account's", async () => {
  const t = await setup();
  const code = (await t.cmd("POST", "/admin/invites", {})).data.code;
  await t.web("POST", "/sign-up", { form: { username: "pat.b", email: "pat@example.org", password: PASS, password2: PASS, code }, headers: { "x-conn-client-ip": "10.9.0.1" } });
  const acct = t.store.accountIds().find((a) => a !== "owner"), org = t.store.forAccount(acct).listOrgs()[0].id;
  const put = (o) => { const s = t.store.forOrg(o);
    s.putCorpusTable({ ...DEFAULT_TABLES[0], version: 1, created_by: "x", created_at: 1, updated_by: "x", updated_at: 1 });
    s.insertCorpusRow({ table_id: "people", vals: { name: "A" }, wiki: [], by: "x", at: 1 });
    s.insertCorpusSuggestion({ table_id: "people", row_id: null, is_change: false, vals: { name: "B" }, wiki: [], source: "", from_actor: "x", created_at: 1 }); };
  put(org); put("overall");
  t.store.purgeAccount(acct, 2);
  const left = (o) => { const s = t.store.forOrg(o); return [s.listCorpusTables().length, s.countCorpusRows("people"), s.listCorpusSuggestions().length]; };
  assert.deepEqual(left(org), [0, 0, 0]);
  assert.deepEqual(left("overall"), [1, 1, 1]);
});
