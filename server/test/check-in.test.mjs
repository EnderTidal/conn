// Each bot's own check-in interval: set in the form, over HTTP or MCP; it drives the silent check.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";

const bot = async (t, name, body = {}) => {
  const r = await t.cmd("POST", "/bots", { name, ...body });
  assert.equal(r.status, 200, r.data.error);
  const key = (await t.call("POST", "/enroll", { body: { code: r.data.enroll_code } })).data.bridge_key;
  return { id: r.data.bot.id, key, every: r.data.bot.check_in_every_minutes, req: (m, p, b) => t.call(m, p, { key, body: b }) };
};

test("the default is 5 minutes; the bot gets its interval in check-in and in its rules", async () => {
  const t = await setup();
  const a = await bot(t, "A");
  assert.equal(a.every, 5);
  assert.equal((await a.req("POST", "/check-in")).data.check_in_every_minutes, 5);
  assert.match((await a.req("GET", "/os")).data.rules, /Check in every 5 minutes/);
  const b = await bot(t, "B", { check_in_every_minutes: 60 });
  assert.equal((await b.req("POST", "/check-in")).data.check_in_every_minutes, 60);
  assert.equal((await t.cmd("POST", "/bots", { name: "C", check_in_every_minutes: 7 })).status, 400, "only 1, 5, 15, 30 or 60");
});

test("the interval can be changed later over HTTP and MCP, and the bot sees it on its next request", async () => {
  const t = await setup();
  const a = await bot(t, "A");
  assert.equal((await t.cmd("PATCH", "/bots/a", { check_in_every_minutes: 15 })).data.check_in_every_minutes, 15);
  assert.equal((await a.req("POST", "/check-in")).data.check_in_every_minutes, 15);
  const boss = await t.mcp(t.commanderKey);
  assert.equal((await boss("conn_bot_set_check_in", { bot_id: "a", minutes: 1 })).data.check_in_every_minutes, 1);
  assert.equal((await a.req("POST", "/check-in")).data.check_in_every_minutes, 1);
  assert.ok((await boss("conn_bot_set_check_in", { bot_id: "a", minutes: 2 })).refused);
  assert.ok((await (await t.mcp(a.key))("conn_bot_set_check_in", { bot_id: "a", minutes: 60 })).refused, "a bridge key cannot change it");
});

test("silent after about 3 missed check-ins, never sooner than the global floor", async () => {
  const t = await setup(); // floor: 15 minutes
  const fast = await bot(t, "Fast", { check_in_every_minutes: 1 });
  const hourly = await bot(t, "Hourly", { check_in_every_minutes: 60 });
  const half = await bot(t, "Half", { check_in_every_minutes: 30 });
  const silent = async () => Object.fromEntries((await t.cmd("GET", "/bots")).data.map((b) => [b.id, b.silent]));
  t.minutes(14);
  assert.deepEqual(await silent(), { fast: false, hourly: false, half: false }, "1-minute bot waits for the 15-minute floor");
  t.minutes(2);
  assert.deepEqual(await silent(), { fast: true, hourly: false, half: false });
  t.minutes(75); // 91 minutes in: past 3 x 30
  assert.deepEqual(await silent(), { fast: true, hourly: false, half: true });
  await hourly.req("POST", "/check-in");
  t.minutes(179);
  assert.equal((await silent()).hourly, false);
  t.minutes(2);
  assert.equal((await silent()).hourly, true, "3 missed hourly check-ins");
  void fast; void half;
});

test("the bot form picks an interval, the keys page changes it, and the gear shows it", async () => {
  const t = await setup();
  const cookie = await t.signIn();
  const form = await t.web("GET", "/keys", { cookie });
  assert.match(form.html, /<option value="5" selected>Every 5 minutes \(default\)<\/option>/);
  assert.match(form.html, /Every 1 hour/);
  const made = await t.web("POST", "/keys/bots", { cookie, form: [["name", "Quote Bot"], ["check_in_every_minutes", "30"]] });
  assert.match(made.html, /Check in every 30 minutes/, "the connect prompt says how often");
  assert.equal((await t.cmd("GET", "/bots")).data[0].check_in_every_minutes, 30);
  assert.equal((await t.web("POST", "/keys/bots/quote-bot/interval", { cookie, form: { check_in_every_minutes: "15" } })).status, 303);
  assert.equal((await t.cmd("GET", "/bots")).data[0].check_in_every_minutes, 15);
  assert.match((await t.web("GET", "/", { cookie })).html, /checks every 15 min/);
});
