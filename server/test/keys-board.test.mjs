// Onboarding, the master key, bot keys from the web app, and the owner's board (HTTP and MCP).
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";

const keyIn = (html) => /<code class="key" id="master-key">([^<]+)<\/code>/.exec(html)?.[1];

test("first sign-in goes to the welcome screen, which offers the master key", async () => {
  const { web, signIn } = await setup();
  const other = await setup();
  assert.equal((await web("POST", "/sign-in", { form: { key: other.commanderKey } })).status, 401, "another server's key is refused");
  assert.equal((await web("POST", "/sign-in", { form: { key: "" } })).status, 401);
  const cookie = await signIn();
  const welcome = await web("GET", "/welcome", { cookie });
  assert.match(welcome.html, /Here's your master API key/);
  assert.match(welcome.html, /Show my master key/);
  assert.equal(keyIn(welcome.html), undefined, "no key on the page until the owner asks");
});

test("rotation: the new master key is shown once, the old key and old sessions die, the new key works", async () => {
  const { web, signIn, call, commanderKey, core } = await setup();
  const oldCookie = await signIn();
  const otherCookie = await signIn();
  const sign = await web("POST", "/sign-in", { form: { key: commanderKey } });
  assert.equal(sign.location, "/welcome", "first sign-in lands on the welcome screen");

  const shown = await web("POST", "/keys/master/rotate", { cookie: oldCookie, form: { next: "welcome" } });
  assert.equal(shown.status, 200);
  const master = keyIn(shown.html);
  assert.match(master, /^conn_c_[A-Za-z0-9_-]{40,}$/);
  const newCookie = shown.setCookie.split(";")[0];

  assert.equal((await call("GET", "/tasks", { key: commanderKey })).status, 401, "old key dead at once");
  assert.equal((await call("GET", "/tasks", { key: master })).status, 200, "new key works");
  assert.equal(await signIn(commanderKey), null, "old key cannot sign in");
  assert.ok(await signIn(master), "new key signs in");

  for (const c of [oldCookie, otherCookie]) {
    const r = await web("GET", "/keys", { cookie: c });
    assert.equal(r.status, 303, "a session made with the old key is signed out"); assert.equal(r.location, "/");
  }
  const keys = await web("GET", "/keys", { cookie: newCookie });
  assert.equal(keys.status, 200, "the browser that rotated stays signed in on the new key");
  assert.ok(!keys.html.includes(master), "shown once: the keys page never shows it again");
  assert.match(keys.html, new RegExp(`Ends in <code>${master.slice(-4)}</code>`));
  const welcome = await web("GET", "/welcome", { cookie: newCookie });
  assert.ok(!welcome.html.includes(master)); assert.match(welcome.html, /Generate a new one/);

  // Rotating again kills the first master key too.
  const again = keyIn((await web("POST", "/keys/master/rotate", { cookie: newCookie, form: { next: "keys" } })).html);
  assert.notEqual(again, master);
  assert.equal((await call("GET", "/tasks", { key: master })).status, 401);
  assert.equal((await call("GET", "/tasks", { key: again })).status, 200);

  const log = JSON.stringify((await call("GET", "/log?limit=500", { key: again })).data);
  assert.ok(!log.includes(master) && !log.includes(again) && !log.includes(commanderKey), "the log never holds a key");
  assert.ok(log.includes("master_key_rotated"));

  // Recovery: a new setup key (self-host: npm run setup -- --force; hosted: a new secret) clears the master key.
  await core.owner.setCommanderKey("conn_c_recovery_key_for_this_test_only_0000");
  assert.equal((await call("GET", "/tasks", { key: again })).status, 401);
  assert.equal((await call("GET", "/tasks", { key: "conn_c_recovery_key_for_this_test_only_0000" })).status, 200);
});

test("rotation needs a signed-in owner, and a form from another site is refused", async () => {
  const { web, signIn, call, commanderKey, makeBot } = await setup();
  const bot = await makeBot("A");
  assert.equal((await web("POST", "/keys/master/rotate", {})).status, 401);
  assert.equal((await web("POST", "/keys/master/rotate", { headers: { authorization: `Bearer ${bot.key}` } })).status, 401, "a bridge key cannot rotate");
  const cookie = await signIn();
  const cross = await web("POST", "/keys/master/rotate", { cookie, headers: { origin: "https://evil.example" } });
  assert.equal(cross.status, 403);
  assert.equal((await call("GET", "/tasks", { key: commanderKey })).status, 200, "the key did not change");
});

test("bot keys from the web app: make one, it connects, revoke cuts it off", async () => {
  const { web, signIn, call, cmd } = await setup();
  const cookie = await signIn();
  await cmd("POST", "/groups", { name: "Front desk", facts: ["business_hours", "price_list"] });
  const form = await web("GET", "/keys", { cookie });
  assert.match(form.html, /type="checkbox" name="groups" value="front-desk"/, "the bot form picks groups");
  assert.doesNotMatch(form.html, /separated by commas/, "the comma list is gone");
  assert.match(form.html, /Make a new group/);
  const made = await web("POST", "/keys/bots", { cookie, form: [["name", "Quote Bot"], ["instructions", "Follow up on quotes."], ["groups", "front-desk"]] });
  assert.equal(made.status, 200);
  const code = /<code class="key" id="code">([A-Z0-9-]+)<\/code>/.exec(made.html)?.[1];
  assert.match(code, /^[A-Z0-9]{5}-[A-Z0-9]{5}$/);
  assert.match(made.html, /mcpServers/); assert.match(made.html, /\/enroll/);

  const enrolled = (await call("POST", "/enroll", { body: { code } })).data;
  assert.equal(enrolled.bot_id, "quote-bot");
  const key = enrolled.bridge_key;
  assert.equal((await call("POST", "/check-in", { key })).status, 200);
  const keys = await web("GET", "/keys", { cookie });
  assert.match(keys.html, /Quote Bot/); assert.match(keys.html, /<span class="tag">front-desk<\/span>/);
  assert.deepEqual((await cmd("GET", "/bots")).data[0].scope, ["business_hours", "price_list"]);
  assert.ok(!keys.html.includes(key), "the bridge key never shows on the keys page");

  const revoked = await web("POST", "/keys/bots/quote-bot/revoke", { cookie });
  assert.equal(revoked.status, 303);
  assert.equal((await call("POST", "/check-in", { key })).status, 401, "revoked at once");
  assert.match((await web("GET", "/keys", { cookie })).html, /revoked/);

  const again = await web("POST", "/keys/bots/quote-bot/code", { cookie });
  const code2 = /<code class="key" id="code">([A-Z0-9-]+)<\/code>/.exec(again.html)?.[1];
  assert.ok(code2 && code2 !== code, "a revoked bot can be given a fresh code");
  assert.equal((await call("POST", "/enroll", { body: { code: code2 } })).status, 200);

  const bad = await web("POST", "/keys/bots", { cookie, form: { name: "" } });
  assert.equal(bad.status, 400);
  assert.equal((await web("POST", "/keys/bots", { form: { name: "Sneaky" } })).status, 401, "signed out cannot make a bot key");
});

test("the board without a key is refused; with the key it renders every widget kind", async () => {
  const { web, signIn, http, makeBot, cmd, commanderKey } = await setup();
  const a = await makeBot("Quote Bot");
  await cmd("POST", "/tasks", { to: a.id, title: "Smith quote" });
  await a.workOnce(async () => ({ result: "done", proof: "sent" }));

  const out = await web("GET", "/");
  assert.match(out.html, /Sign in/); assert.doesNotMatch(out.html, /Quote Bot|Engine room|class="dial"/);
  assert.equal((await web("GET", "/board")).status, 303);
  const live = await web("GET", "/board/live");
  assert.equal(live.status, 401); assert.doesNotMatch(live.html, /Quote Bot/);
  assert.equal((await web("GET", "/board/live", { headers: { authorization: `Bearer ${a.key}` } })).status, 401, "a bridge key cannot see the board");
  assert.equal((await web("GET", "/board/live", { headers: { authorization: "Bearer conn_c_wrong" } })).status, 401);
  assert.equal((await web("GET", "/dashboard", { headers: { authorization: `Bearer ${a.key}` } })).status, 403);

  const cookie = await signIn();
  const board = await web("GET", "/", { cookie });
  assert.equal(board.status, 200);
  for (const kind of ["dial", "counter", "leaderboard", "gear", "feed"]) assert.match(board.html, new RegExp(`w-${kind}`), kind);
  assert.match(board.html, /Quote Bot/); assert.match(board.html, /Engine room/); assert.match(board.html, /finished #1 Smith quote with proof/);
  assert.match(board.html, /You are on your setup key/);
  assert.match(board.headers.get("content-security-policy"), /script-src 'self'/);
  assert.ok(!board.html.includes(commanderKey) && !board.html.includes(a.key));
  const frag = await web("GET", "/board/live", { cookie });
  assert.equal(frag.status, 200); assert.match(frag.html, /data-widget=/); assert.doesNotMatch(frag.html, /<html/);
  assert.equal((await http.fetch(new Request("http://conn.test/app.css"))).status, 200, "assets need no key");
});

test("every page has the night/day toggle, and the stylesheet has both themes", async () => {
  const { web, signIn, http } = await setup();
  const cookie = await signIn();
  for (const path of ["/", "/welcome", "/keys", "/guide/1", "/guide/6"]) {
    const r = await web("GET", path, { cookie: path === "/" && !cookie ? undefined : cookie });
    assert.match(r.html, /id="theme"/, path); assert.match(r.html, /\/app\.js/, path);
  }
  assert.match((await web("GET", "/")).html, /id="theme"/, "the sign-in page too");
  const css = await (await http.fetch(new Request("http://conn.test/app.css"))).text();
  assert.match(css, /data-theme=day/); assert.match(css, /prefers-color-scheme:light/);
  const js = await (await http.fetch(new Request("http://conn.test/app.js"))).text();
  assert.match(js, /localStorage/);
});

test("the walkthrough has six steps with copyable setup", async () => {
  const { web, signIn } = await setup();
  const cookie = await signIn();
  const titles = [];
  for (let n = 1; n <= 6; n++) {
    const r = await web("GET", `/guide/${n}`, { cookie });
    assert.equal(r.status, 200);
    titles.push(/<h1>Step \d\. ([^<]+)<\/h1>/.exec(r.html)[1]);
  }
  assert.deepEqual(titles, ["Your master key", "Make a bot key", "Connect a bot", "Give a task", "Keep them in line", "Build your board through MCP"]);
  assert.match((await web("GET", "/guide/6", { cookie })).html, /conn_dashboard_add_widget/);
  assert.equal((await web("GET", "/guide/3")).status, 303, "signed out goes to sign-in");
});

test("MCP board tools: list the default board, add, update, remove; bad widgets are refused", async () => {
  const { mcp, commanderKey, makeBot } = await setup();
  const boss = await mcp(commanderKey);
  const list = (await boss("conn_dashboard_list")).data;
  assert.equal(list.widgets.length, 10, "a new owner starts with the default board");
  assert.deepEqual([...new Set(list.widgets.map((w) => w.kind))].sort(), ["counter", "dial", "feed", "gear", "leaderboard"]);
  assert.ok(list.metrics.results_to_review);

  const added = (await boss("conn_dashboard_add_widget", { kind: "dial", title: "Review pressure", config: { metric: "results_to_review", warn: 2, alarm: 5 } })).data;
  assert.equal(added.kind, "dial"); assert.equal(added.config.alarm, 5);
  const tile = (await boss("conn_dashboard_add_widget", { kind: "counter", config: { metric: "tasks_done_today", size: "wide" }, position: 0 })).data;
  assert.equal(tile.title, "Done today");
  const upd = (await boss("conn_dashboard_update_widget", { widget_id: added.id, config: { alarm: 8 } })).data;
  assert.equal(upd.config.alarm, 8); assert.equal(upd.config.warn, 2, "settings are merged");
  const after = (await boss("conn_dashboard_list")).data.widgets;
  assert.equal(after.length, 12); assert.equal(after[0].id, tile.id, "position 0 comes first");
  assert.ok((await boss("conn_dashboard_remove_widget", { widget_id: added.id })).data.removed);
  assert.equal((await boss("conn_dashboard_list")).data.widgets.length, 11);
  assert.ok((await boss("conn_dashboard_remove_widget", { widget_id: added.id })).refused, "removing twice is refused");

  for (const bad of [
    { kind: "pie", config: {} }, { kind: "dial", config: { metric: "bank_balance" } }, { kind: "dial", config: {} },
    { kind: "dial", config: { metric: "success_rate", warn: 50, alarm: 90 } }, { kind: "counter", config: { metric: "tasks_done", color: "red" } },
    { kind: "leaderboard", config: { rank_by: "loudest" } }, { kind: "feed", config: { limit: 500 } }, { kind: "gear", config: { bots: ["Bad Id!"] } },
    { kind: "counter", title: "x".repeat(61), config: { metric: "tasks_done" } }]) {
    const r = await boss("conn_dashboard_add_widget", bad);
    assert.ok(r.refused, JSON.stringify(bad));
  }
  assert.ok((await boss("conn_dashboard_update_widget", { widget_id: tile.id, config: { metric: "nope" } })).refused);
  assert.equal((await boss("conn_dashboard_list")).data.widgets.length, 11, "nothing bad was saved");

  const read = (await boss("conn_dashboard_read")).data;
  assert.ok(read.widgets.every((w) => w.data), "every widget comes with its numbers");

  const bot = await makeBot("Worker");
  const asBot = await mcp(bot.key);
  for (const name of ["conn_dashboard_list", "conn_dashboard_read"]) assert.ok((await asBot(name)).refused, name);
  assert.ok((await asBot("conn_dashboard_add_widget", { kind: "counter", config: { metric: "tasks_done" } })).refused);
  assert.ok((await asBot("conn_dashboard_remove_widget", { widget_id: tile.id })).refused);
  await boss.client.close(); await asBot.client.close();
});

test("board numbers: dials, leaderboard and gears follow the fleet", async () => {
  const { cmd, makeBot, core, minutes, mcp, commanderKey } = await setup();
  const a = await makeBot("Fast Bot"), b = await makeBot("Slow Bot");
  for (let i = 0; i < 3; i++) await cmd("POST", "/tasks", { to: a.id, title: `a${i}` });
  await cmd("POST", "/tasks", { to: b.id, title: "b0" }); await cmd("POST", "/tasks", { to: b.id, title: "b1" });
  for (let i = 0; i < 3; i++) await a.workOnce(async () => ({ result: "ok", proof: "p" }));
  const c = (await b.claim()).data; minutes(10);
  await b.result(c.task.id, c.claim_id, "no proof", "");
  await b.claim();
  const boss = await mcp(commanderKey);
  await boss("conn_dashboard_add_widget", { kind: "leaderboard", title: "Fastest", config: { rank_by: "speed" } });
  const board = (await boss("conn_dashboard_read")).data;
  assert.equal(board.values.tasks_done, 3); assert.equal(board.values.results_to_review, 1); assert.equal(board.values.success_rate, 75);
  assert.equal(board.values.tasks_working, 1);
  const lb = board.widgets.find((w) => w.title === "Leaderboard");
  const fastest = board.widgets.find((w) => w.title === "Fastest");
  assert.equal(fastest.data.rows.length, 1, "speed ranks only bots with finished tasks");
  assert.deepEqual(lb.data.rows.map((r) => r.name), ["Fast Bot", "Slow Bot"]);
  const gears = board.widgets.find((w) => w.kind === "gear").data.bots;
  assert.equal(gears.find((g) => g.id === b.id).state, "working"); assert.ok(gears.find((g) => g.id === b.id).flagged);
  minutes(20); // past the silent time with no calls
  const later = await core.commander.dashboard({ role: "commander", org: "overall" });
  assert.equal(later.values.bots_silent, 2);
  assert.equal(later.widgets.find((w) => w.kind === "gear").data.bots[0].state, "silent");
  assert.equal(later.widgets.find((w) => w.title === "Fleet alive").data.zone, "alarm");
  await boss.client.close();
});
