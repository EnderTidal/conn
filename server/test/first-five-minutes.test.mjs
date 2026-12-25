// The first five minutes: enter hours and prices, make one bot, change one, and the bot gets the new value.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { HttpBot } from "../scripts/fake-bots.mjs";
import { botPrompt } from "../src/ceo-guide.mjs";

const cookieOf = (r) => (r.setCookie ?? "").split(";")[0];
const PASS = "a fine long password";
const RECEIPT = /Conn sent [^<]* the new (?:hours|prices) \d+[smhd] ago \((\d{4}-\d\d-\d\d \d\d:\d\d UTC)\)/;
const ADD = { mode: "add", from: "start" }, EDIT = { mode: "edit", from: "start" };
const pairs = (extra, list) => [...Object.entries(extra), ...list.flatMap(([n, v]) => [["name", n], ["value", v]])];
const both = (h = "Mon to Fri 8 to 5", p = "Drain clearing $149") => [["business_hours", h], ["services_and_prices", p]];
const doneSteps = (html) => [1, 2, 3, 4].filter((n) => new RegExp(`id="step-${n}"><h2>[^]*?</h2>`).exec(html)[0].includes(">done<"));

// The owner signed in with a password, past the first-run screens.
async function owner() {
  const t = await setup();
  await t.store.setSetting("onboarded", "1");
  await t.call("POST", "/owner/login", { key: t.commanderKey, body: { username: "sam", password: PASS } });
  const cookie = cookieOf(await t.web("POST", "/sign-in", { form: { username: "sam", password: PASS } }));
  await t.web("POST", "/data-choice", { cookie, form: { choice: "off" } });
  const post = (form, over = {}) => t.web("POST", "/database/facts", { cookie, form, ...over });
  const version = async () => (await t.cmd("GET", "/data/summary")).data.profile_version ?? (await t.core.ownerAt("overall").factData({})).profile_version;
  const facts = async () => Object.fromEntries((await t.core.ownerAt("overall").factData({})).facts.map((f) => [f.name, f]));
  const start = async () => (await t.web("GET", "/start", { cookie })).html;
  return { ...t, cookie, post, version, facts, start };
}
// Steps 1 and 2 through the pages. Returns the connected bot.
async function firstBot(t, name = "Front Desk", basics = true) {
  assert.equal((await t.post(pairs(ADD, both()))).location, "/start");
  const made = await t.web("POST", "/start/bot", { cookie: t.cookie, form: { name, ...(basics ? { basics: "1" } : {}) } });
  assert.equal(made.status, 200, made.html);
  return HttpBot.enroll(t.call, /id="code">([A-Z0-9-]+)</.exec(made.html)[1]);
}

test("the fact form: add and edit with the password; key sessions, the key header and cross-site posts are refused", async () => {
  const t = await owner();
  const page = (await t.web("GET", "/database", { cookie: t.cookie })).html;
  assert.match(page, /value="business_hours"/); assert.match(page, /value="services_and_prices"/);
  assert.equal((await t.post(pairs({ mode: "add" }, [["business_hours", "Mon 8 to 5"]]))).location, "/database#facts");
  assert.equal((await t.post(pairs({ mode: "add" }, [["Service area", "Springfield County"]]))).status, 303);
  assert.equal((await t.post(pairs({ mode: "add" }, [["services_and_prices", "Drain $149"]]))).status, 303);
  let f = await t.facts();
  assert.deepEqual([f.business_hours.sensitivity, f.services_and_prices.sensitivity, f.service_area.value], ["public", "internal", "Springfield County"]);
  assert.equal((await t.post(pairs({ mode: "add" }, [["business_hours", "Overwritten"]]))).status, 409, "adding does not overwrite");
  assert.equal((await t.post(pairs({ mode: "edit" }, [["not_there", "x"]]))).status, 404);
  assert.equal((await t.post(pairs({ mode: "edit" }, [["business_hours", "Mon 9 to 5"]]))).status, 303);

  const v = await t.version(), form = pairs({ mode: "edit" }, [["business_hours", "Hacked"]]);
  const keyCookie = await t.signIn();
  assert.equal((await t.post(form, { cookie: keyCookie })).status, 403, "a key session");
  assert.equal((await t.post(form, { cookie: undefined, headers: { authorization: `Bearer ${t.commanderKey}` } })).status, 403, "the master key in a header");
  assert.equal((await t.post(form, { headers: { origin: "https://evil.example" } })).status, 403, "another origin");
  assert.equal((await t.post(form, { headers: { "sec-fetch-site": "cross-site" } })).status, 403, "cross-site");
  assert.equal((await t.post(form, { cookie: undefined })).status, 401, "signed out");
  assert.equal((await t.web("POST", "/start/bot", { cookie: t.cookie, form: { name: "X" }, headers: { origin: "https://evil.example" } })).status, 403);
  f = await t.facts();
  assert.equal(f.business_hours.value, "Mon 9 to 5"); assert.equal(await t.version(), v);
  for (const p of ["/database", "/start"]) assert.doesNotMatch((await t.web("GET", p, { cookie: keyCookie })).html, /action="\/database\/facts"/, `${p}: no form for a key session`);
});

test("empty, too long and secret-looking values are refused, nothing is saved, and a refused value is not echoed", async () => {
  const t = await owner();
  const v = await t.version();
  const no = async (list, status = 400) => { const r = await t.post(pairs(ADD, list)); assert.equal(r.status, status, JSON.stringify(list).slice(0, 80)); return r.html; };
  await no([["business_hours", ""]]); await no([["business_hours", "  \r\n "]]); await no([["business_hours", "x".repeat(5001)]]); await no([["", "x"]]);
  assert.doesNotMatch(await no([["business_hours", "4111 1111 1111 1111"]]), /4111/);
  await no([["my_password", "hunter2"]]);
  await no([["business_hours", "Mon 8 to 5"], ["services_and_prices", ""]]);
  assert.equal(await t.version(), v); assert.deepEqual(await t.facts(), {}, "one bad fact saves none of them");
  assert.equal((await t.post(pairs(ADD, [["business_hours", "x".repeat(5000)]]))).status, 303, "5,000 is fine");
});

test("an unchanged save does not raise the version, line breaks from a browser included; an edit keeps the sensitivity", async () => {
  const t = await owner();
  await t.core.ownerAt("overall").setFact("business_hours", "Mon 8 to 5\nSat closed", "restricted");
  const v = await t.version();
  assert.equal((await t.post(pairs(EDIT, [["business_hours", "Mon 8 to 5\r\nSat closed\r\n"]]))).status, 303);
  assert.equal(await t.version(), v);
  await t.post(pairs(EDIT, [["business_hours", "Mon 9 to 5"]]));
  assert.equal(await t.version(), v + 1); assert.equal((await t.facts()).business_hours.sensitivity, "restricted");
});

test("a new account: welcome, the data choice, then /start; the four steps tick from real data and the board banner goes", async () => {
  const t = await setup();
  const code = (await t.cmd("POST", "/admin/invites", {})).data.code;
  const up = await t.web("POST", "/sign-up", { form: { username: "new.owner", email: "new@example.org", password: PASS, password2: PASS, code }, headers: { "x-conn-client-ip": "10.9.0.1" } });
  assert.equal(up.location, "/welcome", "welcome stays first");
  const cookie = cookieOf(up), get = async (p) => (await t.web("GET", p, { cookie })).html;
  assert.equal((await t.web("POST", "/welcome/done", { cookie, form: {} })).location, "/data-choice");
  assert.equal((await t.web("POST", "/data-choice", { cookie, form: { choice: "off", next: "/" } })).location, "/start");
  assert.deepEqual(doneSteps(await get("/start")), []);
  assert.match(await get("/"), /First steps: 0 of 4 done/);

  assert.equal((await t.web("POST", "/database/facts", { cookie, form: pairs(ADD, both()) })).location, "/start");
  assert.deepEqual(doneSteps(await get("/start")), [1]);
  assert.match(await get("/start"), /name="basics" value="1" checked/);
  t.minutes(1);
  const made = await t.web("POST", "/start/bot", { cookie, form: { name: "Front Desk", basics: "1" } });
  assert.match(made.html, /href="\/start#step-3"/);
  const bot = await HttpBot.enroll(t.call, /id="code">([A-Z0-9-]+)</.exec(made.html)[1]);
  assert.equal((await bot.req("POST", "/check-in")).data.facts.business_hours, "Mon to Fri 8 to 5");
  assert.deepEqual(doneSteps(await get("/start")), [1, 2], "the first values going out is not a change");
  assert.ok((await get("/start")).includes("Check in with Conn now, then tell me our hours and prices."));

  t.minutes(1);
  assert.equal((await t.web("POST", "/database/facts", { cookie, form: pairs(EDIT, [["business_hours", "Mon to Sat 7 to 6"]]) })).location, "/start");
  assert.deepEqual(doneSteps(await get("/start")), [1, 2, 3]);
  assert.match(await get("/start"), /Conn has not sent Front Desk the new hours yet/);
  t.minutes(1);
  assert.equal((await bot.req("POST", "/check-in")).data.facts.business_hours, "Mon to Sat 7 to 6");
  const end = await get("/start");
  assert.deepEqual(doneSteps(end), [1, 2, 3, 4]); assert.match(end, RECEIPT); assert.doesNotMatch(end, /bot read this/i);
  assert.doesNotMatch(await get("/"), /First steps/);
  // The next change: still done, no banner, and the receipt waits for the next read.
  t.minutes(1);
  await t.web("POST", "/database/facts", { cookie, form: pairs(EDIT, [["business_hours", "Closed"]]) });
  assert.doesNotMatch(await get("/start"), RECEIPT); assert.doesNotMatch(await get("/"), /First steps/);
  assert.equal((await t.web("POST", "/data-choice", { cookie, form: { choice: "off", next: "/" } })).location, "/");

  // Account #1 sees nothing of it.
  await t.store.setSetting("onboarded", "1");
  const one = await t.signIn();
  await t.web("POST", "/data-choice", { cookie: one, form: { choice: "off" } });
  const other = (await t.web("GET", "/start", { cookie: one })).html;
  assert.doesNotMatch(other, /Front Desk/); assert.deepEqual(doneSteps(other), []);
});

test("the receipt shows only after a read that included the new value: every place facts go out", async () => {
  const t = await owner();
  const bot = await firstBot(t);
  await bot.req("POST", "/check-in");
  const m = await t.mcp(bot.key);
  const ways = {
    "check-in": () => bot.req("POST", "/check-in"),
    "one fact": () => bot.req("GET", "/facts/business_hours"),
    "the facts table": () => bot.req("GET", "/corpus/facts"),
    "MCP check-in": () => m("conn_check_in"),
    "a claimed task": async () => {
      await t.cmd("POST", "/tasks", { to: bot.id ?? "front-desk", title: "Answer", facts: ["business_hours"] });
      const c = (await bot.req("POST", "/tasks/claim")).data;
      assert.deepEqual(Object.keys(c.facts), ["business_hours"]);
      await bot.req("POST", `/tasks/${c.task.id}/result`, { claim_id: c.claim_id, result: "ok", proof: "p" });
    },
  };
  let n = 0;
  for (const [name, read] of Object.entries(ways)) {
    t.minutes(1);
    await t.post(pairs(EDIT, [["business_hours", `Hours number ${++n}`]]));
    // Reads that leave the new value out do not count: another fact, a search that misses it, the rules.
    await bot.req("GET", "/facts/services_and_prices"); await bot.req("GET", "/corpus/facts?q=drain"); await bot.req("GET", "/os");
    assert.doesNotMatch(await t.start(), RECEIPT, `${name}: before`);
    await read();
    assert.match(await t.start(), RECEIPT, `${name}: after`);
  }
  await m.client.close();
  // Only when the version rises: a later read of the same value keeps the first time.
  const at = RECEIPT.exec(await t.start())[1];
  t.minutes(30); await bot.req("POST", "/check-in");
  assert.equal(RECEIPT.exec(await t.start())[1], at);
});

test("another organization never sees the receipt, and a bot made again under the same id starts without one", async () => {
  const t = await owner();
  const bot = await firstBot(t);
  t.minutes(1);
  await t.post(pairs(EDIT, [["business_hours", "Sat 9 to 1"]]));
  await bot.req("POST", "/check-in");
  assert.match(await t.start(), RECEIPT);
  const orgs = await t.store.listOrgs(), other = orgs.find((o) => o.id !== "overall").id;
  await t.web("POST", "/org", { cookie: t.cookie, form: { org: other, next: "/" } });
  const there = await t.start();
  assert.doesNotMatch(there, /Front Desk/); assert.deepEqual(doneSteps(there), []);
  // The same facts and the same bot id over there: still nothing sent.
  t.minutes(1);
  const twin = await firstBot(t);
  t.minutes(1);
  await t.post(pairs(EDIT, [["business_hours", "Sun only"]]));
  assert.doesNotMatch(await t.start(), RECEIPT);
  await twin.req("POST", "/check-in");
  assert.match(await t.start(), RECEIPT);
  await t.web("POST", "/keys/bots/front-desk/archive", { cookie: t.cookie, form: {} });
  await t.web("POST", "/keys/bots/front-desk/delete", { cookie: t.cookie, form: { confirm: "Front Desk" } });
  t.minutes(1);
  await t.web("POST", "/start/bot", { cookie: t.cookie, form: { name: "Front Desk", basics: "1" } });
  assert.doesNotMatch(await t.start(), RECEIPT);
});

test("the Basics box: exactly the two facts; unticked gives none; a Basics group that opens more is left alone", async () => {
  const t = await owner();
  const bot = await firstBot(t);
  await t.core.ownerAt("overall").setFact("tax_id_note", "private", "internal");
  assert.deepEqual(Object.keys((await bot.req("POST", "/check-in")).data.facts).sort(), ["business_hours", "services_and_prices"]);
  const groups = async () => (await t.cmd("GET", "/groups")).data;
  assert.deepEqual((await groups()).filter((g) => g.name === "Basics").map((g) => [g.id, g.facts, g.members]), [["basics", ["business_hours", "services_and_prices"], ["front-desk"]]]);
  assert.equal((await t.web("POST", "/start/bot", { cookie: t.cookie, form: { name: "Second", basics: "1" } })).status, 409, "the first bot only");
  const again = async (name, basics) => {
    for (const b of (await t.cmd("GET", "/bots")).data.filter((x) => x.status !== "archived")) await t.web("POST", `/keys/bots/${b.id}/archive`, { cookie: t.cookie, form: {} });
    assert.equal((await t.web("POST", "/start/bot", { cookie: t.cookie, form: { name, ...(basics ? { basics: "1" } : {}) } })).status, 200);
    return (await t.cmd("GET", "/bots")).data.find((b) => b.name === name).groups;
  };
  assert.deepEqual(await again("No Box", false), []);
  assert.deepEqual(await again("Reuse", true), ["basics"], "the same group is used again");
  await t.cmd("PATCH", "/corpus/customers", { rights: { groups: { basics: { read: true, add: "no", change: "no", delete: "no" } } } });
  const asked = (await t.cmd("GET", "/data/requests")).data;
  for (const r of asked.requests ?? []) await t.web("POST", `/database/requests/${r.request_id ?? r.id}/approve`, { cookie: t.cookie, form: {} });
  assert.ok((await t.core.ownerAt("overall").corpusTables()).find((x) => x.id === "customers").rights.groups.basics?.read, "Basics now opens a table");
  assert.deepEqual(await again("Careful", true), ["basics-2"]);
  await t.cmd("PATCH", "/groups/basics-2", { facts: ["business_hours", "services_and_prices", "tax_id_note"] });
  assert.deepEqual(await again("Careful Two", true), ["basics-3"]);
});

test("the connect prompt tells the bot to read its facts again before it answers about the business", async () => {
  assert.match(botPrompt("https://conn.test", "ABCDE-FGHJK", "Front Desk"), /Before you answer any question about my business, read your facts from Conn again/);
  assert.match(botPrompt("https://conn.test", "ABCDE-FGHJK", "Front Desk"), /bridge_key it returns \(your bot key\)/, "the rules page calls it the bot key");
  // The rules page says it too, for a bot that lost the pasted prompt.
  const { rules } = (await (await (await setup()).makeBot("Rules Bot")).req("GET", "/os")).data;
  assert.match(rules, /Before you answer any question about the business, read your facts from Conn again \(POST \/check-in, or conn_check_in over MCP\)/);
  assert.match(rules, /Say Conn has no fact for it\. Do not guess\./);
});
