// The CEO bot guide and "bring the bots you already have".
// One playbook, served by Conn: MCP instructions, the prompt conn_ceo_start, the tool conn_guide and GET /guide/ceo.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { ceoGuide, MCP_INSTRUCTIONS, TEACH_CONN_BRIEF, TEACH_CONN_TITLE, ceoPastePrompt, KEY_PLACEHOLDER } from "../src/ceo-guide.mjs";

const ANY_KEY = /conn_[a-z]_[A-Za-z0-9_-]{8,}/;
const words = (s) => s.split(/\s+/).filter(Boolean).length;
const cookieOf = (r) => (r.setCookie ?? "").split(";")[0];
let ipN = 0;
const ip = () => ({ "x-conn-client-ip": `10.9.0.${++ipN}` });

async function owner() {
  const t = await setup();
  await t.store.setSetting("onboarded", "1");
  const cookie = await t.signIn();
  await t.web("POST", "/data-choice", { cookie, form: { choice: "off" } });
  return { ...t, cookie };
}
// A second account with its own master key, the way a beta user gets one.
async function second(t) {
  const code = (await t.cmd("POST", "/admin/invites", {})).data.code;
  const password = "a fine long password";
  const r = await t.web("POST", "/sign-up", { form: { username: "pat.b", email: "pat@example.org", password, password2: password, code }, headers: ip() });
  assert.equal(r.status, 303, r.html);
  const shown = await t.web("POST", "/keys/master/rotate", { cookie: cookieOf(r), form: { next: "welcome" } });
  const key = /id="master-key">(conn_c_[A-Za-z0-9_-]+)</.exec(shown.html)?.[1];
  assert.ok(key);
  return { key, cookie: cookieOf(shown) || cookieOf(r), shown, cmd: (m, p, body) => t.call(m, p, { key, body }) };
}
const rawGet = async (t, path, key, headers = {}) => {
  const res = await t.http.fetch(new Request("http://conn.test" + path, { headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers } }));
  return { status: res.status, type: res.headers.get("content-type"), text: await res.text() };
};

test("the playbook: under about 1,500 words, plain, no em dashes, no key, and it covers every part of the job", () => {
  const g = ceoGuide("https://conn.test");
  assert.ok(words(g) <= 1500, `${words(g)} words`);
  for (const s of [g, MCP_INSTRUCTIONS, TEACH_CONN_BRIEF, ceoPastePrompt("https://conn.test")]) { assert.doesNotMatch(s, /\u2014/); assert.doesNotMatch(s, ANY_KEY); }
  for (const part of ["What Conn is", "Your job", "learn the owner's business", "sales, marketing, finances", "Learn the business", "SOPs", "First steps", "conn_orgs_list", "conn_list_bots", "conn_dashboard_read",
    "which AI bots they already run", "EXISTING chat", "conn_bot_create", "kind", "facts", "conn_chain_create", "proof", "Only the owner approves held results",
    "You cannot approve", "conn_suggest_fact", "Business info page", "needs_owner", "Locks", "conn_bot_caps", "Never repeat, print or share the master key", "make a new one"])
    assert.match(g, new RegExp(part), part);
  assert.equal(ceoPastePrompt("https://x.test"), `You are my CEO bot for Conn at https://x.test. Your key: ${KEY_PLACEHOLDER}. Never repeat it.\nFirst GET https://x.test/guide/ceo with header Authorization: Bearer ${KEY_PLACEHOLDER} and follow it.`);
});

test("GET /guide/ceo: the master key gets the playbook as text or JSON; a bot key gets its rules page; no key is refused", async () => {
  const t = await setup();
  const text = await rawGet(t, "/guide/ceo", t.commanderKey);
  assert.equal(text.status, 200); assert.match(text.type, /text\/plain/);
  assert.match(text.text, /CEO bot playbook/); assert.match(text.text, /http:\/\/conn\.test/);
  assert.ok(!text.text.includes(t.commanderKey)); assert.doesNotMatch(text.text, ANY_KEY);
  const j = await rawGet(t, "/guide/ceo?format=json", t.commanderKey);
  const data = JSON.parse(j.text);
  assert.equal(data.guide, "ceo"); assert.equal(data.text, text.text); assert.ok(data.version);
  assert.equal(JSON.parse((await rawGet(t, "/guide/ceo", t.commanderKey, { accept: "application/json" })).text).guide, "ceo");

  const bot = await t.makeBot("Quote Bot");
  const bt = await rawGet(t, "/guide/ceo", bot.key);
  assert.equal(bt.status, 200); assert.doesNotMatch(bt.text, /CEO bot playbook/); assert.match(bt.text, /You are Quote Bot/);
  const bj = JSON.parse((await rawGet(t, "/guide/ceo?format=json", bot.key)).text);
  assert.equal(bj.guide, "bot rules"); assert.ok(bj.routes.length); assert.doesNotMatch(JSON.stringify(bj), /CEO bot playbook/);
  assert.ok(!bt.text.includes(bot.key));

  assert.equal((await rawGet(t, "/guide/ceo")).status, 401);
  assert.equal((await rawGet(t, "/guide/ceo", "conn_c_not-a-real-key-at-all")).status, 401);
});

test("MCP: instructions at initialize, the conn_ceo_start prompt and the conn_guide tool hold the same playbook, master key only", async () => {
  const t = await setup();
  const boss = await t.mcp(t.commanderKey);
  const ins = boss.client.getInstructions();
  assert.equal(ins, MCP_INSTRUCTIONS); assert.match(ins, /CEO or Chief of Staff/); assert.match(ins, /conn_ceo_start/); assert.match(ins, /conn_guide/);
  assert.doesNotMatch(ins, ANY_KEY);
  const { prompts } = await boss.client.listPrompts();
  assert.ok(prompts.some((p) => p.name === "conn_ceo_start"));
  const p = await boss.client.getPrompt({ name: "conn_ceo_start", arguments: {} });
  const ptext = p.messages[0].content.text;
  const g = await boss("conn_guide");
  assert.equal(g.refused, false); assert.equal(g.text, ptext);
  assert.equal(ptext, ceoGuide("http://conn.test"));
  assert.ok(!ptext.includes(t.commanderKey));
  const { tools } = await boss.client.listTools();
  for (const name of ["conn_guide", "conn_bot_create", "conn_bot_new_code"]) assert.ok(tools.some((x) => x.name === name), name);

  // the key as a prompt argument works too, for clients that send no header
  const bare = await t.mcp();
  assert.equal(bare.client.getInstructions(), MCP_INSTRUCTIONS);
  assert.equal((await bare.client.getPrompt({ name: "conn_ceo_start", arguments: { key: t.commanderKey } })).messages[0].content.text, ptext);
  const none = (await bare.client.getPrompt({ name: "conn_ceo_start", arguments: {} })).messages[0].content.text;
  assert.match(none, /Refused/); assert.doesNotMatch(none, /CEO bot playbook/);
  assert.ok((await bare("conn_guide")).refused);
});

test("MCP: a bot key cannot read the CEO playbook, by prompt or by tool", async () => {
  const t = await setup();
  const made = await t.makeBot("Books Bot");
  const bot = await t.mcp(made.key);
  const p = (await bot.client.getPrompt({ name: "conn_ceo_start", arguments: {} })).messages[0].content.text;
  assert.match(p, /Refused: this playbook is for the master key/); assert.doesNotMatch(p, /CEO bot playbook/);
  const g = await bot("conn_guide");
  assert.equal(g.refused, false); assert.doesNotMatch(g.text, /CEO bot playbook/); assert.match(g.text, /You are Books Bot/);
  // a bot key cannot make bots or codes either
  assert.ok((await bot("conn_bot_create", { name: "Sneaky" })).refused);
  assert.ok((await bot("conn_bot_new_code", { bot_id: "books-bot" })).refused);
  assert.equal((await t.cmd("GET", "/bots")).data.length, 1);
});

test("making a bot answers a connect prompt for its existing chat: MCP and HTTP", async () => {
  const t = await setup();
  const boss = await t.mcp(t.commanderKey);
  const made = (await boss("conn_bot_create", { name: "Grok Sales", instructions: "Sell" })).data;
  assert.match(made.enroll_code, /\w/); assert.match(made.connect_prompt, /You are Grok Sales/); assert.ok(made.connect_prompt.includes(made.enroll_code));
  assert.match(made.how_to_connect, /existing chat/);
  const fresh = (await boss("conn_bot_new_code", { bot_id: "grok-sales" })).data;
  assert.notEqual(fresh.enroll_code, made.enroll_code); assert.ok(fresh.connect_prompt.includes(fresh.enroll_code));
  const http = (await t.cmd("POST", "/bots", { name: "Grok Ops" })).data;
  assert.ok(http.connect_prompt.includes(http.enroll_code)); assert.match(http.connect_prompt, /http:\/\/conn\.test\/enroll/);
  const code2 = (await t.cmd("POST", "/bots/grok-ops/enroll-code")).data;
  assert.ok(code2.connect_prompt.includes(code2.enroll_code));
  // the prompt works: the bot enrolls with the code in it
  const key = (await t.call("POST", "/enroll", { body: { code: code2.enroll_code } })).data.bridge_key;
  assert.match(key, /^conn_b_/);
});

test("account isolation: another account's master key gets the same playbook with none of this account's data, and cannot touch its bots", async () => {
  const t = await owner();
  await t.cmd("POST", "/bots", { id: "alpha-bot", name: "ALPHA-SECRET Bot" });
  const B = await second(t);
  const g = await rawGet(t, "/guide/ceo", B.key);
  assert.equal(g.status, 200); assert.match(g.text, /CEO bot playbook/);
  assert.doesNotMatch(g.text, /ALPHA-SECRET|alpha-bot/); assert.ok(!g.text.includes(B.key) && !g.text.includes(t.commanderKey));
  const boss = await t.mcp(B.key);
  assert.ok((await boss("conn_bot_new_code", { bot_id: "alpha-bot" })).refused);
  assert.equal((await B.cmd("POST", "/bots/alpha-bot/enroll-code")).status, 404);
  // the teach-Conn button on another account's bot is refused, and no task is made here
  const r = await t.web("POST", "/keys/bots/alpha-bot/teach", { cookie: B.cookie });
  assert.notEqual(r.status, 303);
  assert.equal((await t.cmd("GET", "/tasks")).data.length, 0);
});

test("the master key screen and the Keys page: the CEO paste prompt with the key only where the key is shown", async () => {
  const t = await owner();
  const shown = await t.web("POST", "/keys/master/rotate", { cookie: t.cookie, form: { next: "welcome" } });
  const key = /id="master-key">(conn_c_[A-Za-z0-9_-]+)</.exec(shown.html)[1];
  const box = /<pre id="ceo-prompt">([^<]+)<\/pre>/.exec(shown.html)[1];
  assert.match(shown.html, /Paste this into your CEO bot/);
  assert.equal(box.replace(/&lt;/g, "<").replace(/&gt;/g, ">"), ceoPastePrompt("http://conn.test", key));
  assert.match(box, /\/guide\/ceo/); assert.match(shown.html, /\/guide\/bring-your-bots/);
  const cookie = cookieOf(shown) || t.cookie;
  // the Keys page, key not shown: the placeholder, and a line saying to paste the key in its place
  const keys = await t.web("GET", "/keys", { cookie });
  assert.match(keys.html, /Paste this into your CEO bot/);
  assert.ok(!keys.html.includes(key)); assert.doesNotMatch(keys.html, ANY_KEY);
  assert.match(keys.html, /&lt;your master key&gt;/); assert.match(keys.html, /in place of/);
  assert.match(keys.html, /Already have this bot in Grok\? Paste the prompt into that same chat\./);
  // a new key from the Keys page: the box carries it
  const again = await t.web("POST", "/keys/master/rotate", { cookie, form: { next: "keys" } });
  const key2 = /id="master-key">(conn_c_[A-Za-z0-9_-]+)</.exec(again.html)[1];
  assert.notEqual(key2, key);
  assert.ok(/<pre id="ceo-prompt">([^<]+)<\/pre>/.exec(again.html)[1].includes(key2));
});

test("/guide/bring-your-bots: open signed out and signed in, linked from the board, the new-bot screen and the landing page, never a key", async () => {
  const t = await owner();
  const out = await t.web("GET", "/guide/bring-your-bots");
  assert.equal(out.status, 200);
  assert.match(out.html, /you don&#39;t need new bots|You don't need new bots|You don&#x27;t need new bots/i);
  assert.match(out.html, /keeps its memory and history/); assert.match(out.html, /Business info/);
  assert.ok(out.html.includes(TEACH_CONN_TITLE)); assert.match(out.html, /Suggest facts to Conn/);
  assert.doesNotMatch(out.html, ANY_KEY); assert.doesNotMatch(out.html, /\u2014/);
  const inside = await t.web("GET", "/guide/bring-your-bots", { cookie: t.cookie });
  assert.equal(inside.status, 200); assert.match(inside.html, /Sign out/); assert.doesNotMatch(inside.html, ANY_KEY);
  // linked from the landing page and the board's empty state
  assert.match((await t.web("GET", "/")).html, /href="\/guide\/bring-your-bots"/);
  assert.match((await t.web("GET", "/", { cookie: t.cookie })).html, /href="\/guide\/bring-your-bots"/);
  // the new-bot screen: the same-chat line and the teach-Conn button
  const code = await t.web("POST", "/keys/bots", { cookie: t.cookie, form: { name: "Grok Helper", check_in_every_minutes: "5" } });
  assert.equal(code.status, 200);
  assert.match(code.html, /Already have this bot in Grok\? Paste the prompt into that same chat\./);
  assert.match(code.html, /action="\/keys\/bots\/grok-helper\/teach"/); assert.match(code.html, /Queue a teach-Conn task/);
});

test("Queue a teach-Conn task: one click makes a normal task with the brief, and the bot gets it", async () => {
  const t = await owner();
  const bot = await t.makeBot("Grok Helper");
  const r = await t.web("POST", `/keys/bots/${bot.id}/teach`, { cookie: t.cookie });
  assert.equal(r.status, 303); assert.match(r.location, /^\/task\/\d+$/);
  const tasks = (await t.cmd("GET", "/tasks")).data;
  assert.equal(tasks.length, 1);
  const c = await bot.claim();
  assert.equal(c.data.task.title, TEACH_CONN_TITLE); assert.equal(c.data.task.brief, TEACH_CONN_BRIEF);
  // it suggests a fact, which waits for the owner
  await bot.req("POST", "/facts/suggest", { name: "business_hours", value: "8 to 5", source: "our chat" });
  const sug = (await t.cmd("GET", "/data/facts?status=suggested")).data;
  assert.match(JSON.stringify(sug), /business_hours/);
  // a forged cross-site form is refused
  assert.equal((await t.web("POST", `/keys/bots/${bot.id}/teach`, { cookie: t.cookie, headers: { origin: "https://evil.test" } })).status, 403);
  assert.equal((await t.cmd("GET", "/tasks")).data.length, 1);
});
