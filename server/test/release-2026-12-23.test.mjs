// From a test with a real bot:
// GET /os names the bot's concrete limits instead of an undefined "trust level", and a claim refused at a
// cap writes an audit row (bot, cap, count) so the owner can see it happened.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";

test("GET /os: no 'trust level'; it says what the bot may do, what needs the owner, and its caps", async () => {
  const t = await setup();
  await t.cmd("POST", "/groups", { id: "desk", name: "Desk", facts: [] });
  const bot = await t.makeBot("Quote Bot");
  await t.cmd("PUT", "/bots/quote-bot/groups", { groups: ["desk"] });
  let os = (await bot.req("GET", "/os")).data.rules;
  assert.doesNotMatch(os, /trust level/i);
  assert.match(os, /Your limits:/);
  assert.match(os, /You may: work the tasks assigned to you/);
  assert.match(os, /spends money, reaches a person outside the business, or needs access you were not given/);
  assert.match(os, /Needs the owner: no approval rule holds your work\./);
  assert.match(os, /Caps: none set\./);
  const v1 = (await bot.req("GET", "/os")).data.rules_version;

  await t.cmd("POST", "/rules", { kind: "money", action: "needs_owner" });
  await t.cmd("POST", "/rules", { kind: "customer", action: "needs_owner", group: "desk" });
  await t.cmd("PATCH", "/bots/quote-bot/caps", { daily_task_cap: 10, daily_spend_usd: 2.5 });
  const after = (await bot.req("GET", "/os")).data;
  os = after.rules;
  assert.match(os, /Needs the owner: results of kind customer, money wait for the owner's OK, even with proof\./);
  assert.match(os, /Caps: 10 tasks a day and \$2\.5 of reported spend a day\./);
  assert.notEqual(after.rules_version, v1, "new limits change the rules version, so the check-in tells the bot");

  await t.cmd("POST", "/rules", { kind: "*", action: "needs_owner" });
  assert.match((await bot.req("GET", "/os")).data.rules, /Needs the owner: every result waits for the owner's OK/);
});

test("GET /os: a group rule shows only to bots in that group", async () => {
  const t = await setup();
  await t.cmd("POST", "/groups", { id: "desk", name: "Desk", facts: [] });
  await t.makeBot("Desk Bot");
  await t.cmd("PUT", "/bots/desk-bot/groups", { groups: ["desk"] });
  const out = await t.makeBot("Shop Bot");
  await t.cmd("POST", "/rules", { kind: "money", action: "needs_owner", group: "desk" });
  assert.match((await out.req("GET", "/os")).data.rules, /Needs the owner: no approval rule holds your work/);
});

test("a claim refused at a cap writes an audit row: the bot, the cap and today's count", async () => {
  const t = await setup();
  const bot = await t.makeBot("Quote Bot");
  await t.cmd("PATCH", "/bots/quote-bot/caps", { daily_task_cap: 1 });
  await t.cmd("POST", "/tasks", { to: "quote-bot", title: "one", brief: "b" });
  await t.cmd("POST", "/tasks", { to: "quote-bot", title: "two", brief: "b" });
  const c = await bot.claim();
  assert.equal(c.status, 200);
  assert.equal((await bot.claim()).status, 429);
  const rows = (await t.cmd("GET", "/audit?action=claim_refused_cap")).data;
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.match(r.actor, /quote-bot/);
  assert.equal(r.target, "bot:quote-bot");
  assert.match(r.detail, /tasks cap 1 tasks; today 1 claimed/);
  assert.equal(r.after.cap, "tasks"); assert.equal(r.after.limit, 1); assert.equal(r.after.count, 1);
  assert.ok(r.after.resets_at);
  // the dashboard shows it in plain words
  const dash = (await t.cmd("GET", "/dashboard")).data;
  assert.match(JSON.stringify(dash), /was refused a task: daily cap reached/);
});

test("a claim refused at the spend cap names the spend cap and the reported amount", async () => {
  const t = await setup();
  const bot = await t.makeBot("Quote Bot");
  await t.cmd("PATCH", "/bots/quote-bot/caps", { daily_spend_usd: 1 });
  await t.cmd("POST", "/tasks", { to: "quote-bot", title: "a", brief: "b" });
  await t.cmd("POST", "/tasks", { to: "quote-bot", title: "b", brief: "b" });
  const c = await bot.claim();
  await bot.req("POST", `/tasks/${c.data.task.id}/result`, { claim_id: c.data.claim_id, result: "done", proof: "checked", spend_usd: 1.2 });
  assert.equal((await bot.claim()).status, 429);
  const r = (await t.cmd("GET", "/audit?action=claim_refused_cap")).data[0];
  assert.equal(r.after.cap, "spend"); assert.equal(r.after.limit, 1); assert.equal(r.after.count, 1.2);
  assert.match(r.detail, /spend cap \$1 of reported spend; today \$1\.2 reported/);
});
