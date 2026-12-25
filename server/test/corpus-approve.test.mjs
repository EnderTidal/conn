// The CEO bot (any commander key) approves or rejects the rows bots suggest, and suggested facts the
// same way. A bridge key never does. The connected app case is in oauth.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { ceoGuide, MCP_INSTRUCTIONS } from "../src/ceo-guide.mjs";
import { CORPUS_LIMITS } from "../src/corpus.mjs";

const ASK = { read: true, add: "approval", change: "approval", delete: "approval" };
// A bot that must ask for everything, and one customer row.
async function start() {
  const t = await setup();
  await t.cmd("POST", "/groups", { name: "Sales" });
  const bot = await t.makeBot("Sales Bot");
  await t.cmd("PUT", `/bots/${bot.id}/groups`, { groups: ["sales"] });
  await t.core.ownerAt("overall").corpusSaveTable("customers", { rights: { groups: { sales: ASK } } });
  const row = (await t.cmd("POST", "/corpus/customers/rows", { values: { name: "Lee", phone: "555-0100" } })).data.row_id;
  const at = `/corpus/customers/rows/${row}`;
  const ask = {
    add: async () => (await bot.req("POST", "/corpus/customers/rows", { values: { name: "Kim" }, source: "a call" })).data.id,
    change: async () => (await bot.req("PATCH", at, { values: { phone: "555-0199" } })).data.id,
    delete: async () => (await bot.req("DELETE", at, { source: "asked to be removed" })).data.id,
  };
  const rows = async () => (await t.cmd("GET", "/corpus/customers")).data;
  const waiting = async (q = "") => (await t.cmd("GET", `/corpus/suggestions${q}`)).data;
  const decided = async () => (await t.cmd("GET", "/audit?limit=500")).data.filter((r) => /^corpus_row_(approved|rejected)$/.test(r.action));
  return { t, bot, row, ask, rows, waiting, decided };
}

for (const door of ["HTTP", "MCP"]) test(`the master key lists and rejects any suggestion, and approves an add and a change but never a delete, over ${door}; the audit names it, never the values`, async () => {
  for (const action of ["add", "change", "delete"]) {
    const s = await start(), ceo = door === "MCP" ? await s.t.mcp(s.t.commanderKey) : null;
    const list = async () => (ceo ? (await ceo("conn_corpus_suggestions")).data : s.waiting());
    const decide = async (what, id, reason) => (ceo ? (await ceo(`conn_corpus_${what}`, { suggestion_id: id, ...(reason ? { reason } : {}) })).data
      : (await s.t.cmd("POST", `/corpus/suggestions/${id}/${what}`, reason ? { reason } : undefined)).data);
    // Reject: the table stays as it was.
    const no = await s.ask[action](), seen = (await list()).suggestions;
    assert.equal(seen.length, 1);
    assert.deepEqual([seen[0].id, seen[0].table, seen[0].table_name, seen[0].from, seen[0].change, seen[0].delete], [no, "customers", "Customers", `bot:${s.bot.id}`, action === "change", action === "delete"]);
    assert.deepEqual(seen[0].values, { add: { name: "Kim" }, change: { phone: "555-0199" }, delete: {} }[action]);
    assert.deepEqual(seen[0].now, action === "add" ? null : { name: "Lee", phone: "555-0100" }, "the row as it is now");
    assert.deepEqual(await decide("reject", no, "not needed"), { id: no, status: "rejected" });
    let now = await s.rows();
    assert.deepEqual([now.total, now.waiting.length, now.rows[0].values], [1, 0, { name: "Lee", phone: "555-0100" }]);
    // Approve: it counts at once.
    const yes = await s.ask[action]();
    let done = await decide("approve", yes);
    if (action === "delete") {
      if (ceo) assert.equal((await ceo("conn_corpus_approve", { suggestion_id: yes })).refused, true);
      else assert.equal((await s.t.cmd("POST", `/corpus/suggestions/${yes}/approve`)).status, 403);
      assert.deepEqual([(await s.rows()).total, (await list()).total], [1, 1], "it still waits for the owner");
      done = await s.t.core.ownerAt("overall").corpusApprove(yes, "owner:sam");
    }
    assert.equal(done.status, "approved", JSON.stringify(done));
    now = await s.rows();
    if (action === "add") assert.deepEqual(now.rows.map((r) => r.values.name), ["Lee", "Kim"]);
    if (action === "change") assert.deepEqual(now.rows[0].values, { name: "Lee", phone: "555-0199" });
    if (action === "delete") { assert.equal(now.total, 0); assert.equal(done.deleted, true); }
    assert.deepEqual(await list(), { total: 0, suggestions: [], next_after: null });
    // The bot sees the outcome where it always did: in the table.
    assert.equal((await s.bot.req("GET", "/corpus/customers")).data.total, { add: 2, change: 1, delete: 0 }[action]);
    const log = await s.decided(), by = (a) => log.find((r) => r.action === `corpus_row_${a}`);
    assert.equal(log.length, 2);
    assert.ok(log.every((r) => (action === "delete" && r.action === "corpus_row_approved" ? r.actor === "owner:sam" : r.actor === "master key" && r.via === door.toLowerCase())), JSON.stringify(log));
    assert.equal(by("approved").target, `corpus:customers/${done.row_id}`);
    assert.equal(by("rejected").target, action === "add" ? "corpus:customers" : `corpus:customers/${s.row}`);
    assert.match(JSON.stringify(by("rejected")), /not needed/);
    assert.doesNotMatch(JSON.stringify(log), /Kim|Lee|555-/);
    if (ceo) await ceo.client.close();
  }
});

test("a decided or unknown suggestion is a 404; a bad reason is refused and decides nothing", async () => {
  const s = await start(), id = await s.ask.change();
  const reject = (reason) => s.t.cmd("POST", `/corpus/suggestions/${id}/reject`, { reason });
  assert.equal((await reject("x".repeat(CORPUS_LIMITS.reason + 1))).status, 400);
  assert.equal((await reject({ a: 1 })).status, 400);
  assert.match((await reject("password: hunter2hunter2")).data.error, /password, key or card number/);
  assert.match((await reject("we already have LEE")).data.error, /repeats a value from the suggestion/);
  assert.match((await reject("wrong number, 555 0199")).data.error, /repeats a value from the suggestion/);
  assert.equal((await s.waiting()).total, 1);
  assert.equal((await s.decided()).length, 0);
  assert.equal((await reject()).status, 200, "a reason is optional");
  for (const what of ["approve", "reject"]) for (const x of [id, 9999]) assert.equal((await s.t.cmd("POST", `/corpus/suggestions/${x}/${what}`)).status, 404, `${what} ${x}`);
});

test("the list pages and filters by table; facts have their own list", async () => {
  const s = await start();
  for (const name of ["A one", "B two", "C three"]) await s.bot.req("POST", "/corpus/customers/rows", { values: { name } });
  await s.t.cmd("POST", "/corpus/people/suggest", { values: { name: "Pat" } });
  await s.bot.req("POST", "/facts/suggest", { name: "price", value: "$100", source: "chat" });
  const one = await s.waiting("?limit=2"), two = await s.waiting(`?limit=2&after=${one.next_after}`);
  assert.deepEqual([one.total, one.suggestions.length, two.suggestions.length, two.next_after], [4, 2, 2, null]);
  assert.equal(new Set([...one.suggestions, ...two.suggestions].map((x) => x.id)).size, 4);
  assert.deepEqual((await s.waiting("?table=people")).suggestions.map((x) => x.values.name), ["Pat"]);
  for (const [q, status] of [["?table=facts", 400], ["?table=nope", 404], ["?limit=0", 400], ["?limit=201", 400], ["?after=x", 400]])
    assert.equal((await s.t.cmd("GET", `/corpus/suggestions${q}`)).status, status, q);
});

test("a bridge key is refused on every new route and tool, its own suggestion included; no key is a 401", async () => {
  const s = await start(), id = await s.ask.change(), m = await s.t.mcp(s.bot.key);
  for (const [method, path] of [["GET", "/corpus/suggestions"], ["POST", `/corpus/suggestions/${id}/approve`], ["POST", `/corpus/suggestions/${id}/reject`]]) {
    const r = await s.bot.req(method, path);
    assert.equal(r.status, 403, path); assert.match(r.data.error, /commander key/);
    assert.equal((await s.t.call(method, path)).status, 401, `no key: ${path}`);
  }
  for (const [name, args] of [["conn_corpus_suggestions", {}], ["conn_corpus_approve", { suggestion_id: id }], ["conn_corpus_reject", { suggestion_id: id }]]) {
    const r = await m(name, args);
    assert.equal(r.refused, true, name); assert.match(r.text, /commander key/, name);
  }
  assert.equal((await s.waiting()).total, 1, "still waiting");
  assert.equal((await s.decided()).length, 0);
});

test("an org command key decides rows in its own organization only", async () => {
  const s = await start(), far = await s.ask.change(); // waits in overall
  const page = await s.t.web("POST", "/orgs/work/key", { cookie: await s.t.signIn() });
  const key = /id="org-key">(conn_o_[A-Za-z0-9_-]+)</.exec(page.html)[1];
  const as = (method, path, body, headers) => s.t.call(method, path, { key, body, headers });
  const mine = [];
  for (const name of ["Ann", "Bob"]) mine.push((await as("POST", "/corpus/customers/suggest", { values: { name } })).data.id);
  assert.deepEqual((await as("GET", "/corpus/suggestions")).data.suggestions.map((x) => x.id), mine);
  for (const what of ["approve", "reject"]) {
    assert.equal((await as("POST", `/corpus/suggestions/${far}/${what}`)).status, 404, what);
    assert.equal((await as("POST", `/corpus/suggestions/${far}/${what}`, {}, { "x-conn-org": "overall" })).status, 403, what);
  }
  assert.equal((await s.waiting()).total, 1, "the other organization's row still waits");
  assert.equal((await as("POST", `/corpus/suggestions/${mine[0]}/approve`)).data.status, "approved");
  assert.equal((await as("POST", `/corpus/suggestions/${mine[1]}/reject`)).data.status, "rejected");
  assert.deepEqual((await as("GET", "/corpus/customers")).data.rows.map((r) => r.values.name), ["Ann"]);
  assert.equal((await s.rows()).total, 1);
  const log = (await as("GET", "/audit?limit=200")).data.filter((r) => /^corpus_row_(approved|rejected)$/.test(r.action));
  assert.deepEqual(log.map((r) => [r.actor, r.org_id]), [["org key for work", "work"], ["org key for work", "work"]]);
});

// ---------- suggested facts ----------
const factLog = async (t) => (await t.cmd("GET", "/audit?limit=500")).data.filter((r) => /^fact_(approved|rejected|set)$/.test(r.action));
const factNow = async (t, name) => (await t.cmd("GET", "/data/facts?status=approved")).data.facts.find((f) => f.name === name);

for (const door of ["HTTP", "MCP"]) test(`suggested facts: the master key lists, approves and rejects over ${door}; the audit names it`, async () => {
  const { t, bot } = await start(), ceo = door === "MCP" ? await t.mcp(t.commanderKey) : null;
  await t.core.ownerAt("overall").setFact("price", "$90", "internal");
  await t.cmd("PATCH", "/groups/sales", { facts: ["price"] });
  const ask = async (name, value) => (await bot.req("POST", "/facts/suggest", { name, value, source: "chat" })).data.id;
  const list = async () => (ceo ? (await ceo("conn_facts_suggestions")).data : (await t.cmd("GET", "/data/facts/suggestions")).data);
  const decide = async (what, id, reason) => (ceo ? (await ceo(`conn_facts_${what}`, { suggestion_id: id, ...(reason ? { reason } : {}) })).data : (await t.cmd("POST", `/data/facts/suggestions/${id}/${what}`, { reason })).data);
  const yes = await ask("price", "$100"), no = await ask("hours", "9 to 5"), seen = await list();
  assert.deepEqual(seen.suggestions.map((s) => [s.id, s.name, s.change, s.value, s.now, s.from]), [[yes, "price", true, "$100", "$90", `bot:${bot.id}`], [no, "hours", false, "9 to 5", null, `bot:${bot.id}`]]);
  const done = await decide("approve", yes);
  assert.deepEqual([done.id, done.status, done.name], [yes, "approved", "price"]);
  assert.deepEqual(await decide("reject", no, "out of date"), { id: no, status: "rejected" });
  assert.deepEqual(await list(), { total: 0, suggestions: [], next_after: null });
  assert.equal((await factNow(t, "price")).value, "$100");
  assert.equal(await factNow(t, "hours"), undefined);
  assert.equal((await bot.req("GET", "/facts/price")).data.value, "$100", "its group's bot reads the new value");
  const log = (await factLog(t)).filter((r) => r.actor === "master key");
  assert.deepEqual(log.map((r) => r.action).sort(), ["fact_approved", "fact_rejected", "fact_set"]);
  assert.ok(log.every((r) => r.via === door.toLowerCase()));
  assert.match(JSON.stringify(log.find((r) => r.action === "fact_rejected")), /out of date/);
  if (ceo) await ceo.client.close();
});

test("suggested facts: decided or unknown is a 404, a reason may not repeat the value, the list pages", async () => {
  const { t, bot } = await start(), ids = [];
  for (const name of ["a_one", "b_two", "c_three"]) ids.push((await bot.req("POST", "/facts/suggest", { name, value: `value of ${name}` })).data.id);
  const at = (id, what) => `/data/facts/suggestions/${id}/${what}`;
  assert.match((await t.cmd("POST", at(ids[0], "reject"), { reason: "not the Value of A one" })).data.error, /repeats a value/);
  const one = (await t.cmd("GET", "/data/facts/suggestions?limit=2")).data, two = (await t.cmd("GET", `/data/facts/suggestions?limit=2&after=${one.next_after}`)).data;
  assert.deepEqual([one.total, ...one.suggestions.map((s) => s.id), ...two.suggestions.map((s) => s.id), two.next_after], [3, ...ids, null]);
  assert.equal((await t.cmd("GET", "/data/facts/suggestions?limit=0")).status, 400);
  assert.equal((await t.cmd("POST", at(ids[0], "reject"))).status, 200);
  for (const what of ["approve", "reject"]) for (const id of [ids[0], 9999]) assert.equal((await t.cmd("POST", at(id, what))).status, 404);
});

test("suggested facts: a restricted value is not shown in the list, the answer or the audit, and approving keeps the fact restricted", async () => {
  const { t, bot } = await start();
  await t.core.ownerAt("overall").setFact("tax_id", "OLD-TAX-1", "restricted");
  const id = (await bot.req("POST", "/facts/suggest", { name: "tax_id", value: "NEW-TAX-2" })).data.id;
  const list = (await t.cmd("GET", "/data/facts/suggestions")).data;
  assert.deepEqual([list.suggestions[0].value, list.suggestions[0].now, list.suggestions[0].value_withheld, list.suggestions[0].sensitivity], [null, null, true, "restricted"]);
  const done = (await t.cmd("POST", `/data/facts/suggestions/${id}/approve`)).data;
  assert.equal(done.status, "approved");
  assert.doesNotMatch(JSON.stringify([list, done, await factLog(t)]), /TAX-/);
  const f = await factNow(t, "tax_id");
  assert.deepEqual([f.value, f.sensitivity], ["NEW-TAX-2", "restricted"]);
});

test("suggested facts: a bridge key is refused everywhere, its own included; an org command key works in its own organization only", async () => {
  const { t, bot } = await start(), m = await t.mcp(bot.key);
  const far = (await bot.req("POST", "/facts/suggest", { name: "price", value: "$100" })).data.id;
  for (const [method, path] of [["GET", "/data/facts/suggestions"], ["POST", `/data/facts/suggestions/${far}/approve`], ["POST", `/data/facts/suggestions/${far}/reject`]]) {
    assert.equal((await bot.req(method, path)).status, 403, path);
    assert.equal((await t.call(method, path)).status, 401, path);
  }
  for (const [name, args] of [["conn_facts_suggestions", {}], ["conn_facts_approve", { suggestion_id: far }], ["conn_facts_reject", { suggestion_id: far }]]) {
    const r = await m(name, args);
    assert.equal(r.refused, true, name); assert.match(r.text, /commander key/, name);
  }
  const page = await t.web("POST", "/orgs/work/key", { cookie: await t.signIn() });
  const key = /id="org-key">(conn_o_[A-Za-z0-9_-]+)</.exec(page.html)[1];
  const as = (method, path, body, headers) => t.call(method, path, { key, body, headers });
  const mine = (await as("POST", "/facts/suggest", { name: "price", value: "$7" })).data.id;
  assert.deepEqual((await as("GET", "/data/facts/suggestions")).data.suggestions.map((s) => s.id), [mine]);
  for (const what of ["approve", "reject"]) {
    assert.equal((await as("POST", `/data/facts/suggestions/${far}/${what}`)).status, 404);
    assert.equal((await as("POST", `/data/facts/suggestions/${far}/${what}`, {}, { "x-conn-org": "overall" })).status, 403);
  }
  assert.equal((await as("POST", `/data/facts/suggestions/${mine}/approve`)).data.status, "approved");
  assert.equal(await factNow(t, "price"), undefined, "nothing changed in the other organization");
  assert.equal((await t.cmd("GET", "/data/facts/suggestions")).data.total, 1);
  const log = (await as("GET", "/audit?limit=200")).data.filter((r) => r.action === "fact_approved");
  assert.deepEqual(log.map((r) => [r.actor, r.org_id]), [["org key for work", "work"]]);
});

test("the guide, the instructions and the tools say the CEO bot may approve suggested rows and facts", async () => {
  const t = await setup(), ceo = await t.mcp(t.commanderKey), g = ceoGuide("https://conn.test");
  const tools = (await ceo.client.listTools()).tools;
  for (const text of [g, MCP_INSTRUCTIONS]) { assert.match(text, /conn_facts_approve/); assert.match(text, /conn_corpus_approve/); assert.doesNotMatch(text, /\u2014/); }
  assert.match(g, /GET \/corpus\/suggestions/); assert.match(g, /GET \/data\/facts\/suggestions/); assert.match(g, /Only the owner approves held results/);
  for (const n of ["conn_corpus_suggestions", "conn_facts_suggestions"]) assert.equal(tools.find((x) => x.name === n).annotations.readOnlyHint, true);
});
