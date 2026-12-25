// Groups (roles) decide which facts a bot may see, and the Database page shows what Conn holds.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setup } from "./helpers.mjs";
import { MIGRATE_0004 } from "../src/store-sqlite.mjs";

async function facts(core) {
  await core.owner.setFact("business_hours", "8-5");
  await core.owner.setFact("price_list", "P-1", "internal");
  await core.owner.setFact("tax_code", "TAX-1", "restricted");
}

test("a bot sees the union of its groups' facts, and nothing outside them", async () => {
  const { core, cmd, makeBot } = await setup();
  await facts(core);
  assert.equal((await cmd("POST", "/groups", { name: "Front desk", facts: ["business_hours"] })).status, 200);
  await cmd("POST", "/groups", { name: "Sales", description: "Quotes and prices", facts: ["price_list", "business_hours"] });
  const a = await makeBot("A");
  assert.deepEqual((await a.checkIn()).data.facts, {}, "in no group, sees no facts");
  const set = await cmd("PUT", "/bots/a/groups", { groups: ["front-desk", "sales"] });
  assert.deepEqual(set.data.groups, ["front-desk", "sales"]);
  assert.deepEqual(set.data.scope, ["business_hours", "price_list"]);
  assert.deepEqual((await a.checkIn()).data.facts, { business_hours: "8-5", price_list: "P-1" });
  const r = await a.req("GET", "/facts/tax_code");
  assert.equal(r.status, 403); assert.doesNotMatch(JSON.stringify(r.data), /TAX-1/);
  assert.equal((await cmd("PUT", "/bots/a/groups", { groups: ["no-such"] })).status, 404);
});

test("removing a bot from a group, or a fact from a group, drops access on its next request", async () => {
  const { core, cmd, makeBot } = await setup();
  await facts(core);
  await cmd("POST", "/groups", { name: "Front desk", facts: ["business_hours"] });
  await cmd("POST", "/groups", { name: "Sales", facts: ["price_list"] });
  const a = await makeBot("A");
  await cmd("PUT", "/bots/a/groups", { groups: ["front-desk", "sales"] });
  assert.equal((await a.req("GET", "/facts/price_list")).data.value, "P-1");
  await cmd("PUT", "/bots/a/groups", { groups: ["front-desk"] });
  assert.equal((await a.req("GET", "/facts/price_list")).status, 403, "out of Sales: price list gone");
  assert.equal((await a.req("GET", "/facts/business_hours")).data.value, "8-5");
  await cmd("PATCH", "/groups/front-desk", { facts: [] });
  assert.equal((await a.req("GET", "/facts/business_hours")).status, 403, "the group lost the fact");
});

test("a group with bots in it is not deleted unless forced", async () => {
  const { core, cmd, makeBot } = await setup();
  await facts(core);
  await cmd("POST", "/groups", { name: "Sales", facts: ["price_list"] });
  const a = await makeBot("A");
  await cmd("PUT", "/bots/a/groups", { groups: ["sales"] });
  const refused = await cmd("DELETE", "/groups/sales");
  assert.equal(refused.status, 409); assert.match(refused.data.error, /still has 1 bot \(a\)/);
  assert.equal((await a.req("GET", "/facts/price_list")).data.value, "P-1", "still there");
  const forced = await cmd("DELETE", "/groups/sales?force=1");
  assert.deepEqual(forced.data.removed_from, ["a"]);
  assert.equal((await a.req("GET", "/facts/price_list")).status, 403);
  assert.deepEqual((await cmd("GET", "/groups")).data, []);
  await cmd("POST", "/groups", { name: "Empty" });
  assert.equal((await cmd("DELETE", "/groups/empty")).status, 200, "an empty group deletes without force");
});

test("a bridge key cannot manage groups or read the database", async () => {
  const { cmd, makeBot } = await setup();
  await cmd("POST", "/groups", { name: "Sales" });
  const a = await makeBot("A");
  for (const [m, p, b] of [["GET", "/groups"], ["POST", "/groups", { name: "Mine" }], ["PATCH", "/groups/sales", { facts: ["tax_code"] }],
    ["PUT", "/bots/a/groups", { groups: ["sales"] }], ["DELETE", "/groups/sales"], ["GET", "/data/facts"], ["GET", "/data/summary"]])
    assert.equal((await a.req(m, p, b)).status, 403, `${m} ${p}`);
});

test("migration 0004 turns each bot's old fact list into its own group, so access does not change", () => {
  const dir = new URL("../cloudflare/migrations/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const sql = (f) => readFileSync(new URL(f, dir), "utf8").replace(/\r\n/g, "\n"); // a Windows checkout may hold CRLF
  const db = new DatabaseSync(":memory:");
  for (const f of files.filter((f) => f < "0004")) db.exec(sql(f));
  db.exec(`INSERT INTO bots (id, name, scope, status, created_at) VALUES ('quote-bot', 'Quote Bot', '["business_hours","price_list"]', 'active', 1),
    ('books-bot', 'Books Bot', '["tax_code"]', 'active', 2), ('idle-bot', 'Idle Bot', '[]', 'active', 3)`);
  db.exec(sql(files.find((f) => f.startsWith("0004"))));
  const groups = db.prepare("SELECT id, name, facts FROM access_groups ORDER BY id").all().map((r) => ({ ...r }));
  assert.deepEqual(groups, [{ id: "books-bot", name: "Books Bot", facts: '["tax_code"]' }, { id: "quote-bot", name: "Quote Bot", facts: '["business_hours","price_list"]' }]);
  assert.deepEqual(db.prepare("SELECT group_id, bot_id FROM group_members ORDER BY bot_id").all().map((r) => ({ ...r })),
    [{ group_id: "books-bot", bot_id: "books-bot" }, { group_id: "quote-bot", bot_id: "quote-bot" }]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM bots WHERE scope != '[]'").get().n, 0, "the old lists are emptied");
  // The self-host store runs the same statements on open; running them again changes nothing.
  db.exec(MIGRATE_0004);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM access_groups").get().n, 2);
  // Line endings aside (a Windows checkout turns the .sql file into CRLF), the text must match.
  const lf = (s) => s.replace(/\r\n/g, "\n");
  assert.ok(lf(sql(files.find((f) => f.startsWith("0004")))).includes(lf(MIGRATE_0004.trim())), "D1 and self-host run the same migration");
  db.close();
});

test("the old scope shorthand still works: it sets the bot's own group", async () => {
  const { core, cmd, makeBot } = await setup();
  await facts(core);
  const a = await makeBot("A", ["business_hours"]);
  assert.deepEqual((await cmd("GET", "/groups")).data.map((g) => [g.id, g.facts, g.members]), [["a", ["business_hours"], ["a"]]]);
  await cmd("PATCH", "/bots/a", { scope: ["business_hours", "price_list"] });
  assert.equal((await a.req("GET", "/facts/price_list")).data.value, "P-1");
});

test("MCP group and data tools work for the commander", async () => {
  const { core, mcp, commanderKey, makeBot } = await setup();
  await facts(core);
  const a = await makeBot("A");
  const boss = await mcp(commanderKey);
  const g = (await boss("conn_group_create", { name: "Front desk", description: "Answers the phone", facts: ["business_hours"] })).data;
  assert.equal(g.id, "front-desk");
  assert.equal((await boss("conn_bot_set_groups", { bot_id: "a", groups: ["front-desk"] })).data.scope[0], "business_hours");
  assert.equal((await a.req("GET", "/facts/business_hours")).data.value, "8-5");
  await boss("conn_group_update", { group_id: "front-desk", facts: ["business_hours", "price_list"] });
  const list = (await boss("conn_groups_list")).data;
  assert.deepEqual(list[0].facts, ["business_hours", "price_list"]); assert.deepEqual(list[0].members, ["a"]);
  assert.ok((await boss("conn_group_delete", { group_id: "front-desk" })).refused, "has members");
  await boss("conn_suggest_fact", { name: "service_area", value: "Springfield County", source: "website" });
  const data = (await boss("conn_facts_list", { group: "front-desk" })).data;
  assert.deepEqual(data.facts.map((f) => [f.name, f.groups]), [["business_hours", ["front-desk"]], ["price_list", ["front-desk"]]]);
  assert.equal((await boss("conn_facts_list", { status: "suggested" })).data.suggested[0].name, "service_area");
  const sum = (await boss("conn_db_summary")).data.counts;
  assert.equal(sum.facts, 3); assert.equal(sum.suggestions_waiting, 1); assert.equal(sum.groups, 1); assert.equal(sum.bots, 1);
  assert.ok(!(await boss("conn_group_delete", { group_id: "front-desk", force: true })).refused);
  const bot = await mcp(a.key);
  assert.ok((await bot("conn_groups_list")).refused); assert.ok((await bot("conn_facts_list")).refused);
  const { tools } = await boss.client.listTools();
  assert.ok(!tools.some((x) => /approve|reject|fact_set|fact_delete/i.test(x.name) && !/^conn_(corpus|facts)_(approve|reject)$/.test(x.name)), "no key can set or delete a fact");
});

async function passwordCookie(t) {
  const set = await t.http.fetch(new Request("http://conn.test/owner/login", { method: "POST", headers: { authorization: `Bearer ${t.commanderKey}` },
    body: JSON.stringify({ username: "sam.t", password: "a good long password" }) }));
  assert.equal(set.status, 200);
  const res = await t.web("POST", "/sign-in", { form: { username: "sam.t", password: "a good long password" } });
  return (res.setCookie ?? "").split(";")[0];
}

test("the Groups page makes and edits a group with checklists, and membership applies on the next request", async () => {
  const t = await setup();
  await facts(t.core);
  const a = await t.makeBot("A");
  const cookie = await t.signIn();
  const page = await t.web("GET", "/access", { cookie });
  assert.match(page.html, /<h1>Groups<\/h1>/); assert.match(page.html, /type="checkbox" name="facts" value="price_list"/);
  const made = await t.web("POST", "/access", { cookie, form: [["name", "Sales"], ["description", "Quotes"], ["facts", "price_list"]] });
  assert.equal(made.status, 303);
  const edit = await t.web("GET", "/access/sales", { cookie });
  assert.match(edit.html, /value="price_list" checked/); assert.match(edit.html, /name="members" value="a"/);
  await t.web("POST", "/access/sales", { cookie, form: [["name", "Sales"], ["facts", "price_list"], ["facts", "business_hours"], ["members", "a"]] });
  assert.deepEqual((await a.checkIn()).data.facts, { business_hours: "8-5", price_list: "P-1" });
  await t.web("POST", "/access/sales", { cookie, form: [["name", "Sales"], ["facts", "price_list"]] });
  assert.deepEqual((await a.checkIn()).data.facts, {}, "unticked: out of the group");
  assert.match((await t.web("GET", "/", { cookie })).html, /Engine room/);
});

test("the Database page shows what Conn holds; only a password sign-in can approve or reject", async () => {
  const t = await setup();
  await facts(t.core);
  await t.cmd("POST", "/groups", { name: "Sales", facts: ["price_list"] });
  const s1 = (await t.cmd("POST", "/facts/suggest", { name: "service_area", value: "Springfield County", source: "website" })).data;
  const s2 = (await t.cmd("POST", "/facts/suggest", { name: "slogan", value: "We fix it" })).data;
  const keyCookie = await t.signIn();
  const db = await t.web("GET", "/database", { cookie: keyCookie });
  assert.match(db.html, /<h1>Business info<\/h1>/); assert.match(db.html, /service_area/); assert.match(db.html, /<span class="tag">sales<\/span>/);
  assert.match(db.html, /waiting for you/); assert.doesNotMatch(db.html, /Approve<\/button>/, "a key session sees no approve button");
  assert.equal((await t.web("POST", `/database/suggestions/${s1.id}/approve`, { cookie: keyCookie })).status, 403, "a key session cannot approve");
  const searched = await t.web("GET", "/database?q=springfield", { cookie: keyCookie });
  assert.match(searched.html, /service_area/); assert.doesNotMatch(searched.html, /<b>slogan<\/b>/);
  assert.doesNotMatch((await t.web("GET", "/database?group=sales&status=approved", { cookie: keyCookie })).html, /<b>business_hours<\/b>/);

  const cookie = await passwordCookie(t);
  assert.match((await t.web("GET", "/database", { cookie })).html, /Approve<\/button>/);
  assert.equal((await t.web("POST", `/database/suggestions/${s1.id}/approve`, { cookie })).status, 303);
  assert.equal((await t.web("POST", `/database/suggestions/${s2.id}/reject`, { cookie })).status, 303);
  const after = (await t.cmd("GET", "/data/facts")).data;
  assert.equal(after.facts.find((f) => f.name === "service_area").source, "website");
  assert.equal(after.suggested.length, 0);
  assert.equal((await t.web("POST", "/database/facts/slogan/delete", { cookie })).status, 404, "a rejected fact was never stored");
  assert.equal((await t.web("POST", "/database/facts/tax_code/delete", { cookie })).status, 303);
  assert.equal((await t.cmd("GET", "/data/summary")).data.counts.facts, 3);
});
