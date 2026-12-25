// Usage caps, reported spend, the rules version and slim briefs.
// Every route and MCP tool is checked for isolation: a bot, a key or an organization never reaches
// another one's caps, spend or facts.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { cleanCaps, cleanReport, capState, periods, spendByBot, spendTotal, slimFacts, spendCsv, dayOf, resetsAt } from "../src/usage.mjs";
import { HttpBot } from "../scripts/fake-bots.mjs";

// A second account, the way a beta user gets one: an invite code from account #1, then sign-up and its own master key.
let ipN = 0;
async function otherAccount(t) {
  const inv = await t.cmd("POST", "/admin/invites", {});
  assert.equal(inv.status, 200, JSON.stringify(inv.data));
  const password = "a fine long password";
  const r = await t.web("POST", "/sign-up", { form: { username: "pat.b", email: "pat@example.org", password, password2: password, code: inv.data.code },
    headers: { "x-conn-client-ip": `10.7.7.${++ipN}` } });
  assert.equal(r.status, 303, r.html);
  const cookie = (r.setCookie ?? "").split(";")[0];
  const shown = await t.web("POST", "/keys/master/rotate", { cookie, form: { next: "welcome" } });
  const key = /id="master-key">(conn_c_[A-Za-z0-9_-]+)</.exec(shown.html)?.[1];
  assert.ok(key, "the new account's master key is shown once");
  return { cmd: (m, p, body, headers) => t.call(m, p, { key, body, headers }) };
}

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
// Clock in setup(): 2026-12-22 17:00 UTC (a Tuesday). The next UTC midnight is 2026-12-23 00:00.
const MIDNIGHT = "2026-12-23T00:00:00.000Z";

// One full loop for a bot: assign a task, claim it, finish it with proof. Returns the claim and the result.
async function runTask(t, bot, title) {
  await t.cmd("POST", "/tasks", { to: bot.id, title, brief: title + " brief" });
  const c = await bot.claim();
  if (c.status !== 200) return { claim: c };
  return { claim: c, result: await bot.result(c.data.task.id, c.data.claim_id, "done", "proof") };
}
// The commander key, acting on another organization by header.
const at = (t, org) => (m, p, body) => t.call(m, p, { key: t.commanderKey, body, headers: { "x-conn-org": org } });

test("caps: set per bot over HTTP, read back on the bot list, cleared with null, and refused when wrong", async () => {
  const t = await setup();
  await t.makeBot("Quote Bot", [], "");
  const set = await t.cmd("PATCH", "/bots/quote-bot/caps", { daily_task_cap: 3, daily_spend_usd: 2.5 });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  assert.equal(set.data.daily_task_cap, 3); assert.equal(set.data.daily_spend_usd, 2.5);
  const listed = (await t.cmd("GET", "/bots")).data[0];
  assert.equal(listed.daily_task_cap, 3); assert.equal(listed.capped, false);
  assert.equal((await t.cmd("PATCH", "/bots/quote-bot/caps", { daily_task_cap: null })).data.daily_task_cap, null, "null clears a cap");
  assert.equal((await t.cmd("PATCH", "/bots/quote-bot/caps", { daily_spend_usd: null })).data.daily_spend_usd, null);
  for (const bad of [{ daily_task_cap: 0 }, { daily_task_cap: 1.5 }, { daily_task_cap: "3" }, { daily_spend_usd: -1 }, { daily_spend_usd: "x" }, {}]) {
    const r = await t.cmd("PATCH", "/bots/quote-bot/caps", bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  assert.equal((await t.cmd("PATCH", "/bots/no-such/caps", { daily_task_cap: 2 })).status, 404);
  const bot = await t.makeBot("Books Bot");
  assert.equal((await bot.req("PATCH", "/bots/books-bot/caps", { daily_task_cap: 1 })).status, 403, "a bot key cannot set caps");
  assert.equal((await bot.req("GET", "/spend")).status, 403, "a bot key cannot read spend");
});

test("a task cap stops the claim at the cap with 'cap reached' and the reset time, and the next day it works again", async () => {
  const t = await setup();
  const bot = await t.makeBot("Quote Bot");
  await t.cmd("PATCH", "/bots/quote-bot/caps", { daily_task_cap: 2 });
  assert.equal((await runTask(t, bot, "one")).result.status, 200);
  assert.equal((await runTask(t, bot, "two")).result.status, 200);
  await t.cmd("POST", "/tasks", { to: "quote-bot", title: "three", brief: "b" });
  const refused = await bot.claim();
  assert.equal(refused.status, 429, JSON.stringify(refused.data));
  assert.match(refused.data.error, /cap reached/);
  assert.equal(refused.data.resets_at, MIDNIGHT, "the answer says when it can claim again");
  const shown = (await t.cmd("GET", "/bots")).data[0];
  assert.equal(shown.capped, true); assert.equal(shown.capped_reason, "tasks"); assert.equal(shown.resets_at, MIDNIGHT);
  t.minutes(8 * 60); // 01:00 UTC on the 23rd
  const next = await bot.claim();
  assert.equal(next.status, 200, "the new day starts a new count");
  assert.equal(next.data.task.title, "three");
});

test("a claim that finds no task gives its slot back, so an empty queue never uses up the cap", async () => {
  const t = await setup();
  const bot = await t.makeBot("Quote Bot");
  await t.cmd("PATCH", "/bots/quote-bot/caps", { daily_task_cap: 1 });
  assert.deepEqual((await bot.claim()).data, { task: null });
  assert.deepEqual((await bot.claim()).data, { task: null });
  await t.cmd("POST", "/tasks", { to: "quote-bot", title: "only", brief: "b" });
  const got = await bot.claim();
  assert.equal(got.status, 200, "the empty claims did not count");
  assert.equal(got.data.task.title, "only");
  assert.equal((await t.cmd("GET", "/bots")).data[0].today.tasks, 1);
});

test("spend the bot reports counts against the spend cap, labeled as reported by the bot", async () => {
  const t = await setup();
  const bot = await t.makeBot("Quote Bot");
  await t.cmd("PATCH", "/bots/quote-bot/caps", { daily_spend_usd: 1 });
  await t.cmd("POST", "/tasks", { to: "quote-bot", title: "a", brief: "b" });
  const c = await bot.claim();
  const p = await bot.req("POST", `/tasks/${c.data.task.id}/progress`, { claim_id: c.data.claim_id, note: "half", spend_usd: 0.6, tokens: 1200 });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  const r = await bot.req("POST", `/tasks/${c.data.task.id}/result`, { claim_id: c.data.claim_id, result: "done", proof: "checked", spend_usd: 0.5, tokens: 800 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const spend = (await t.cmd("GET", "/spend")).data;
  assert.equal(spend.reported_by, "reported by the bot");
  assert.equal(spend.org.today.spend_usd, 1.1); assert.equal(spend.org.today.tokens, 2000); assert.equal(spend.org.today.tasks, 1);
  assert.equal(spend.bots[0].today.spend_usd, 1.1);
  assert.equal(spend.bots[0].week.spend_usd, 1.1); assert.equal(spend.bots[0].month.spend_usd, 1.1);
  await t.cmd("POST", "/tasks", { to: "quote-bot", title: "b", brief: "b" });
  const refused = await bot.claim();
  assert.equal(refused.status, 429);
  assert.equal(refused.data.resets_at, MIDNIGHT);
  const csv = await t.web("GET", "/spend.csv", { cookie: await t.signIn() });
  assert.equal(csv.status, 200);
  assert.match(csv.html, /^bot_id,bot_name,status,period,tasks_claimed,spend_usd,tokens,reported_by/);
  assert.match(csv.html, /quote-bot,Quote Bot,active,today,1,1.1,2000,reported by the bot/);
  assert.match(csv.html, /organization,All bots,,month,1,1.1,2000/);
});

test("a bad spend or token report is refused, and a refused result records nothing", async () => {
  const t = await setup();
  const bot = await t.makeBot("Quote Bot");
  await t.cmd("POST", "/tasks", { to: "quote-bot", title: "a", brief: "b" });
  const c = await bot.claim();
  const bad = await bot.req("POST", `/tasks/${c.data.task.id}/progress`, { claim_id: c.data.claim_id, note: "x", spend_usd: -3 });
  assert.equal(bad.status, 400);
  assert.equal((await bot.req("POST", `/tasks/${c.data.task.id}/result`, { claim_id: c.data.claim_id, result: "x", proof: "y", tokens: 1.5 })).status, 400);
  assert.equal((await t.cmd("GET", "/spend")).data.org.today.spend_usd, 0, "nothing recorded");
  const wrongClaim = await bot.req("POST", `/tasks/${c.data.task.id}/result`, { claim_id: "nope", result: "x", proof: "y", spend_usd: 4 });
  assert.equal(wrongClaim.status, 409);
  assert.equal((await t.cmd("GET", "/spend")).data.org.today.spend_usd, 0, "a refused report is not counted");
});

test("the board shows a capped bot as capped, and the spend widget reads the reported numbers", async () => {
  const t = await setup();
  const bot = await t.makeBot("Quote Bot");
  await t.cmd("PATCH", "/bots/quote-bot/caps", { daily_task_cap: 1 });
  await t.cmd("POST", "/tasks", { to: "quote-bot", title: "a", brief: "b" });
  const c = await bot.claim();
  await bot.req("POST", `/tasks/${c.data.task.id}/result`, { claim_id: c.data.claim_id, result: "x", proof: "y", spend_usd: 0.25 });
  const added = await t.cmd("POST", "/dashboard/widgets", { kind: "spend", config: { period: "week" } });
  assert.equal(added.status, 200, JSON.stringify(added.data));
  assert.equal(added.data.title, "Spend");
  const board = (await t.cmd("GET", "/dashboard")).data;
  assert.equal(board.bots[0].state, "capped", "capped for the day");
  assert.equal(board.bots[0].capped_reason, "tasks");
  const widget = board.widgets.find((w) => w.kind === "spend");
  assert.deepEqual(widget.data, { period: "week", bot: null, tasks: 1, spend_usd: 0.25, tokens: 0, reported_by: "reported by the bot" });
  assert.equal((await t.cmd("POST", "/dashboard/widgets", { kind: "spend", config: { period: "year" } })).status, 400);
  assert.equal((await t.cmd("POST", "/dashboard/widgets", { kind: "spend", config: { metric: "tasks_done" } })).status, 400);
});

test("rules version: the check-in carries it, says 'your rules changed' after a change, and GET /os acknowledges it", async () => {
  const t = await setup();
  await t.core.owner.setFact("business_hours", "8-5");
  await t.cmd("POST", "/groups", { name: "Front desk", facts: ["business_hours"] });
  const bot = await t.makeBot("Quote Bot", [], "Quote politely.");
  await t.cmd("PUT", "/bots/quote-bot/groups", { groups: ["front-desk"] });
  const first = (await bot.checkIn()).data;
  assert.match(first.rules_version, /^[0-9a-f]{16}$/);
  assert.equal(first.notice, undefined, "the first check-in sets the baseline");
  assert.equal((await bot.checkIn()).data.rules_version, first.rules_version, "same rules, same version");
  await t.cmd("PATCH", "/bots/quote-bot", { instructions: "Quote firmly." });
  const changed = (await bot.checkIn()).data;
  assert.notEqual(changed.rules_version, first.rules_version);
  assert.equal(changed.rules_changed, true);
  assert.equal(changed.notice, "your rules changed: GET /os");
  const os = (await bot.req("GET", "/os")).data;
  assert.equal(os.rules_version, changed.rules_version);
  assert.match(os.rules, /Rules version /);
  assert.match(os.rules, /cheap/);
  assert.equal((await bot.checkIn()).data.notice, undefined, "read it, so the notice stops");
  await t.core.owner.setFact("business_hours", "9-4");
  const byFact = (await bot.checkIn()).data;
  assert.equal(byFact.facts.business_hours, "9-4", "the same check-in carries the new value");
  assert.equal(byFact.rules_version, os.rules_version, "a new value is not a rules change");
  assert.equal(byFact.rules_changed, undefined); assert.equal(byFact.notice, undefined);
  assert.equal((await bot.req("GET", "/os")).data.rules, os.rules, "nothing on the rules page moved");
  await t.core.owner.setFact("unrelated", "x");
  assert.equal((await bot.checkIn()).data.notice, undefined, "a fact the bot does not get changes nothing");
  await t.cmd("PATCH", "/groups/front-desk", { facts: ["business_hours", "unrelated"] });
  const granted = (await bot.checkIn()).data;
  assert.equal(granted.facts.unrelated, "x");
  assert.equal(granted.rules_changed, true, "a newly granted fact still is a rules change");
  await bot.req("GET", "/os");
  await t.cmd("PATCH", "/groups/front-desk", { facts: ["unrelated"] });
  assert.equal((await bot.checkIn()).data.rules_changed, true, "so is one taken away");
});

test("the rules version moves when the org's playbook changes", async () => {
  const t = await setup();
  const bot = await t.makeBot("Quote Bot", [], "Quote.");
  const v1 = (await bot.checkIn()).data.rules_version;
  await t.core.owner.putPlaybook("lead-follow-up", "Follow up in two days.");
  const v2 = (await bot.checkIn()).data;
  assert.notEqual(v2.rules_version, v1);
  assert.equal(v2.notice, "your rules changed: GET /os");
});

test("slim briefs: a task that names its facts gets only those, and a task that names none gets all its granted facts", async () => {
  const t = await setup();
  await t.core.owner.setFact("business_hours", "8-5");
  await t.core.owner.setFact("price_list", "P-1");
  await t.core.owner.setFact("tax_code", "TAX-1", "restricted");
  await t.cmd("POST", "/groups", { name: "Sales", facts: ["price_list", "business_hours"] });
  const bot = await t.makeBot("Quote Bot");
  await t.cmd("PUT", "/bots/quote-bot/groups", { groups: ["sales"] });
  await t.cmd("POST", "/tasks", { to: "quote-bot", title: "named", brief: "b", facts: ["price_list", "tax_code"] });
  const slim = await bot.claim();
  assert.deepEqual(slim.data.facts, { price_list: "P-1" }, "only the named fact it may see; tax_code is not granted and is left out without a word");
  assert.equal(slim.data.task.facts.length, 2, "the task keeps the names it asked for");
  await bot.result(slim.data.task.id, slim.data.claim_id, "done", "proof");
  await t.cmd("POST", "/tasks", { to: "quote-bot", title: "plain", brief: "b" });
  const all = await bot.claim();
  assert.deepEqual(Object.keys(all.data.facts), ["business_hours", "price_list"], "no names: every granted fact, as before");
  assert.equal((await t.cmd("POST", "/tasks", { to: "quote-bot", title: "bad", brief: "b", facts: ["Not Valid!"] })).status, 400);
  const told = (await t.cmd("GET", `/tasks/${slim.data.task.id}`)).data;
  assert.deepEqual(told.facts, ["price_list", "tax_code"]);
});

test("MCP: conn_bot_caps, conn_spend_read, conn_assign_task facts and the claim cap all work the same", async () => {
  const t = await setup();
  const bot = await t.makeBot("Quote Bot");
  const mcp = await t.mcp(t.commanderKey);
  const caps = await mcp("conn_bot_caps", { bot_id: "quote-bot", daily_task_cap: 1, daily_spend_usd: 5 });
  assert.equal(caps.refused, false, caps.text);
  assert.equal(caps.data.daily_task_cap, 1); assert.equal(caps.data.daily_spend_usd, 5);
  const named = await mcp("conn_assign_task", { to: "quote-bot", title: "m", facts: [] });
  assert.equal(named.refused, false, named.text);
  const claim = await bot.claim();
  assert.equal(claim.status, 200);
  await bot.req("POST", `/tasks/${claim.data.task.id}/result`, { claim_id: claim.data.claim_id, result: "x", proof: "y", spend_usd: 2, tokens: 40 });
  const spend = await mcp("conn_spend_read", {});
  assert.equal(spend.data.org.today.spend_usd, 2);
  assert.equal(spend.data.reported_by, "reported by the bot");
  await mcp("conn_assign_task", { to: "quote-bot", title: "next" });
  const blocked = await bot.claim();
  assert.equal(blocked.status, 429);
  const badCap = await mcp("conn_bot_caps", { bot_id: "quote-bot", daily_task_cap: 0 });
  assert.equal(badCap.refused, true, "zod refuses 0");
  const bridge = await t.mcp(bot.key);
  assert.equal((await bridge("conn_spend_read", {})).refused, true, "a bridge key cannot read spend over MCP");
  assert.equal((await bridge("conn_bot_caps", { bot_id: "quote-bot", daily_task_cap: 9 })).refused, true);
});

test("isolation: another organization's bot, caps and spend are invisible here", async () => {
  const t = await setup();
  const home = await t.makeBot("Quote Bot");
  // side is one of the organizations migration 0005 makes (Overall, Personal, Work, Side).
  const h = { "x-conn-org": "side" };
  const made = await at(t, "side")("POST", "/bots", { name: "Books Bot", instructions: "books" });
  assert.equal(made.status, 200);
  const aaaBot = await HttpBot.enroll(t.call, made.data.enroll_code);
  await at(t, "side")("PATCH", "/bots/books-bot/caps", { daily_task_cap: 1, daily_spend_usd: 9 });
  assert.equal((await at(t, "side")("PATCH", "/bots/quote-bot/caps", { daily_task_cap: 1 })).status, 404, "Quote Bot is not in side");
  assert.equal((await t.cmd("PATCH", "/bots/books-bot/caps", { daily_task_cap: 1 })).status, 404, "Books Bot is not in overall");
  await at(t, "side")("POST", "/tasks", { to: "books-bot", title: "books job", brief: "b" });
  const c = await aaaBot.claim();
  await aaaBot.req("POST", `/tasks/${c.data.task.id}/result`, { claim_id: c.data.claim_id, result: "x", proof: "y", spend_usd: 3.5, tokens: 10 });
  const home_spend = (await t.cmd("GET", "/spend")).data;
  assert.equal(home_spend.org.today.spend_usd, 0, "overall sees none of side's spend");
  assert.equal(home_spend.bots.some((b) => b.id === "books-bot"), false);
  const aaa_spend = (await at(t, "side")("GET", "/spend")).data;
  assert.equal(aaa_spend.org.today.spend_usd, 3.5);
  assert.equal((await home.req("GET", "/spend")).status, 403);
  assert.equal((await aaaBot.req("PATCH", "/bots/books-bot/caps", { daily_task_cap: 5 })).status, 403);
  // A bridge key cannot claim in another organization by naming it.
  assert.equal((await home.req("POST", "/tasks/claim", undefined, { "x-conn-org": "side" })).status, 403);
  const aaaCaps = (await at(t, "side")("GET", "/bots")).data.find((b) => b.id === "books-bot");
  assert.equal(aaaCaps.daily_task_cap, 1);
  const homeBots = (await t.cmd("GET", "/bots")).data;
  assert.equal(homeBots.find((b) => b.id === "quote-bot").daily_task_cap, null, "the other org's caps never leak");
  const mcp = await t.mcp(t.commanderKey);
  const viaMcp = await mcp("conn_spend_read", { org: "side" });
  assert.equal(viaMcp.data.org.today.spend_usd, 3.5);
  assert.equal((await mcp("conn_bot_caps", { bot_id: "books-bot", daily_task_cap: 3 })).refused, true, "overall cannot cap side's bot");
});

test("isolation: a different account's master key sees and changes none of this account's caps or spend", async () => {
  const t = await setup();
  await t.makeBot("Quote Bot");
  await t.cmd("PATCH", "/bots/quote-bot/caps", { daily_task_cap: 2, daily_spend_usd: 4 });
  const other = await otherAccount(t);
  assert.equal((await other.cmd("GET", "/spend")).data.bots.length, 0, "the second account has no bots");
  assert.equal((await other.cmd("PATCH", "/bots/quote-bot/caps", { daily_task_cap: 1 })).status, 404);
  assert.equal((await other.cmd("GET", "/bots")).data.length, 0);
  assert.equal((await t.cmd("GET", "/bots")).data[0].daily_task_cap, 2, "account #1 keeps its caps");
});

test("the pure helpers: periods, caps, reports, slim facts and the CSV", () => {
  const p = periods(Date.UTC(2026, 11, 22, 17)); // a Tuesday
  assert.deepEqual(p, { today: "2026-12-22", week: "2026-12-21", month: "2026-12-01", from: "2026-12-01" });
  assert.equal(periods(Date.UTC(2026, 11, 1, 12)).week, "2026-11-30", "a week can start in the month before");
  assert.equal(periods(Date.UTC(2026, 11, 1, 12)).from, "2026-11-30");
  assert.equal(dayOf(Date.UTC(2026, 11, 31, 23, 59)), "2026-12-31");
  assert.equal(resetsAt(Date.UTC(2026, 11, 31, 23)), "2027-01-01T00:00:00.000Z");
  assert.deepEqual(cleanCaps({ daily_task_cap: 4 }, fail), { daily_task_cap: 4 }, "only the key sent");
  assert.deepEqual(cleanCaps({ daily_spend_usd: 1.23456 }, fail), { daily_spend_usd: 1.2346 });
  assert.deepEqual(cleanCaps({ daily_task_cap: null, daily_spend_usd: null }, fail), { daily_task_cap: null, daily_spend_usd: null });
  assert.throws(() => cleanCaps({ daily_task_cap: 1e9 }, fail), /whole number/);
  assert.throws(() => cleanCaps({ daily_spend_usd: 0 }, fail), /above 0/);
  assert.deepEqual(cleanReport({}, fail), { spend_usd: 0, tokens: 0 });
  assert.throws(() => cleanReport({ spend_usd: NaN }, fail), /spend_usd/);
  assert.throws(() => cleanReport({ spend_usd: 20000 }, fail), /spend_usd/);
  assert.deepEqual(capState({ daily_task_cap: 2 }, { claims: 2 }), { capped: true, reason: "tasks" });
  assert.deepEqual(capState({ daily_spend_usd: 1 }, { claims: 9, spend_usd: 1 }), { capped: true, reason: "spend" });
  assert.deepEqual(capState({}, { claims: 9, spend_usd: 9 }), { capped: false, reason: null }, "no caps, never capped");
  const rows = [{ bot_id: "a", day: "2026-12-22", claims: 1, spend_usd: 0.5, tokens: 10 }, { bot_id: "a", day: "2026-12-02", claims: 2, spend_usd: 0.25, tokens: 5 },
    { bot_id: "a", day: "2026-11-30", claims: 9, spend_usd: 9, tokens: 9 }];
  assert.deepEqual(spendByBot(rows, p).a.month, { tasks: 3, spend_usd: 0.75, tokens: 15 });
  assert.deepEqual(spendByBot(rows, p).a.week, { tasks: 1, spend_usd: 0.5, tokens: 10 });
  assert.equal(spendTotal(rows, p).today.spend_usd, 0.5);
  assert.deepEqual(slimFacts({ a: "1", b: "2" }, ["b", "c"]), { b: "2" });
  assert.deepEqual(slimFacts({ a: "1", b: "2" }, []), { a: "1", b: "2" });
  const csv = spendCsv({ org: spendTotal(rows, p), bots: [{ id: "a", name: "=evil, Bot", status: "active", ...spendByBot(rows, p).a }] });
  assert.match(csv, /"'=evil, Bot"/, "formulas are neutralized and commas quoted");
});

test("the Keys page: a Spend column, the caps form, a signed-in owner saves caps from it, and the guide says how to keep bots cheap", async () => {
  const t = await setup();
  await t.makeBot("Quote Bot");
  const cookie = await t.signIn();
  const keys = await t.web("GET", "/keys", { cookie });
  assert.equal(keys.status, 200);
  assert.match(keys.html, /<th>Spend<\/th>/);
  assert.match(keys.html, /action="\/keys\/bots\/quote-bot\/caps"/);
  assert.match(keys.html, /reported by the bot/);
  const saved = await t.web("POST", "/keys/bots/quote-bot/caps", { cookie, form: { daily_task_cap: "4", daily_spend_usd: "" } });
  assert.ok([302, 303].includes(saved.status), `saved, then back to Keys (${saved.status})`);
  assert.equal((await t.cmd("GET", "/bots")).data[0].daily_task_cap, 4);
  assert.equal((await t.cmd("GET", "/bots")).data[0].daily_spend_usd, null, "blank means no cap");
  const bad = await t.web("POST", "/keys/bots/quote-bot/caps", { cookie, form: { daily_task_cap: "2.5" } });
  assert.equal(bad.status, 400);
  assert.match(bad.html, /whole number/);
  const csv = await t.web("GET", "/spend.csv", { cookie });
  assert.match(csv.html, /^bot_id,bot_name,status,period/);
  const signedOut = await t.web("GET", "/spend.csv");
  assert.doesNotMatch(signedOut.html, /bot_id,bot_name/, "signed out: no spend");
  let found = false;
  for (let n = 1; n <= 8; n++) if (/Keep your bots cheap/.test((await t.web("GET", `/guide/${n}`, { cookie })).html)) found = true;
  assert.ok(found, "the guide has the section");
});

test("MCP: conn_read_rules is GET /os for a bot, and reading it stops the 'your rules changed' notice", async () => {
  const t = await setup();
  const bot = await t.makeBot("Quote Bot", [], "Quote.");
  const mcp = await t.mcp(bot.key);
  const first = await mcp("conn_check_in", {});
  assert.match(first.data.rules_version, /^[0-9a-f]{16}$/);
  await t.cmd("PATCH", "/bots/quote-bot", { instructions: "Quote firmly." });
  assert.equal((await mcp("conn_check_in", {})).data.notice, "your rules changed: GET /os");
  const rules = await mcp("conn_read_rules", {});
  assert.equal(rules.refused, false, rules.text);
  assert.match(rules.data.rules, /Quote firmly\./);
  assert.match(rules.data.rules, /conn_read_rules/);
  assert.equal((await mcp("conn_check_in", {})).data.notice, undefined, "acknowledged over MCP");
  const boss = await t.mcp(t.commanderKey);
  assert.equal((await boss("conn_read_rules", {})).refused, true, "the master key has no rules page");
});

test("the Database page shows the spend the bots reported, with the CSV, held to this organization", async () => {
  const t = await setup();
  const home = await t.makeBot("Quote Bot");
  await runTask(t, home, "one");
  const c0 = await t.cmd("POST", "/tasks", { to: "quote-bot", title: "two" });
  assert.equal(c0.status, 200);
  const c = await home.claim();
  await home.req("POST", `/tasks/${c.data.task.id}/result`, { claim_id: c.data.claim_id, result: "x", proof: "y", spend_usd: 1.25, tokens: 900 });
  const made = await at(t, "side")("POST", "/bots", { name: "Secret Books", instructions: "books" });
  const aaaBot = await HttpBot.enroll(t.call, made.data.enroll_code);
  await at(t, "side")("POST", "/tasks", { to: "secret-books", title: "books job" });
  const a = await aaaBot.claim();
  await aaaBot.req("POST", `/tasks/${a.data.task.id}/result`, { claim_id: a.data.claim_id, result: "x", proof: "y", spend_usd: 7.75 });
  const cookie = await t.signIn();
  const db = await t.web("GET", "/database", { cookie });
  assert.equal(db.status, 200);
  assert.match(db.html, /<h2>Spend<\/h2>/);
  assert.match(db.html, /\$1\.25/);
  assert.match(db.html, /href="\/spend\.csv"/);
  assert.match(db.html, /not what Conn measured/);
  assert.doesNotMatch(db.html, /Secret Books|\$7\.75/, "side's bot and spend stay in side");
  const audit = await t.web("GET", "/audit", { cookie });
  assert.match(audit.html, /href="\/spend\.csv"/, "the audit page points at the spend CSV");
  const csv = await t.cmd("GET", "/spend.csv");
  assert.equal(csv.status, 200);
  assert.match(csv.data, /quote-bot/);
  assert.doesNotMatch(csv.data, /secret-books/);
  const other = await otherAccount(t);
  const otherCsv = await other.cmd("GET", "/spend.csv");
  assert.doesNotMatch(String(otherCsv.text ?? JSON.stringify(otherCsv.data) ?? ""), /quote-bot|1\.25/, "another account's CSV holds none of this account");
});
