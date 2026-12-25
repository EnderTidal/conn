// The roadmap features together (approval rules, locks and chains, usage caps, data sources):
// where one feature meets another. Each feature has its own tests; these cover the seams.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setup } from "./helpers.mjs";
import { HttpBot } from "../scripts/fake-bots.mjs";
import { createLogin, cleanLogin } from "../src/login.mjs";
import { DELETE_GRACE_MS } from "../src/site.mjs";

const KEY = randomBytes(32).toString("base64"); // a test CONN_DATA_KEY, never printed
const cookieOf = (r) => (r.setCookie ?? "").split(";")[0];
let ipN = 0;
const ip = () => ({ "x-conn-client-ip": `10.9.0.${++ipN}` });
// A made-up key for tests (not a real one), built at run time.
const fake = (end) => ["sk", "test", "SECRET", end].join("-");
const offline = async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } });

async function passwordCookie(t) {
  await createLogin({ store: t.store.forAccount("owner"), now: () => t.clock.t }).set(cleanLogin({ username: "sam.t", password: "a good long password" }), "test");
  return cookieOf(await t.web("POST", "/sign-in", { form: { username: "sam.t", password: "a good long password" } }));
}
async function second(t) {
  const code = (await t.cmd("POST", "/admin/invites", {})).data.code;
  const r = await t.web("POST", "/sign-up", { form: { username: "pat.b", email: "pat@example.org", password: "a fine long password", password2: "a fine long password", code }, headers: ip() });
  assert.equal(r.status, 303, r.html);
  const shown = await t.web("POST", "/keys/master/rotate", { cookie: cookieOf(r), form: { next: "welcome" } });
  const key = /id="master-key">(conn_c_[A-Za-z0-9_-]+)</.exec(shown.html)?.[1];
  assert.ok(key);
  const account = t.store.accountIds().find((id) => id !== "owner");
  return { account, cmd: (m, p, body) => t.call(m, p, { key, body }) };
}
async function bot(t, cmd, name) {
  const made = (await cmd("POST", "/bots", { name, instructions: "" })).data;
  const b = await HttpBot.enroll(t.call, made.enroll_code);
  b.id = made.bot.id;
  return b;
}

test("a chain step carries its kind: a money step waits for the owner under a needs_owner rule, and accepting it hands on", async () => {
  const t = await setup();
  const maker = await t.makeBot("Maker"), payer = await t.makeBot("Payer"), filer = await t.makeBot("Filer");
  await t.cmd("POST", "/rules", { kind: "money", action: "needs_owner" });
  const ch = await t.cmd("POST", "/chains", { steps: [{ to: "maker", title: "Draft the invoice" }, { to: "payer", title: "Send it", kind: "money" }, { to: "filer", title: "File it" }] });
  assert.equal(ch.status, 200, JSON.stringify(ch.data));
  const c1 = (await maker.claim()).data;
  assert.equal((await maker.req("POST", `/tasks/${ch.data.id}/result`, { claim_id: c1.claim_id, result: "INV-1", proof: "draft" })).data.status, "done", "no rule on step 1");
  const c2 = (await payer.claim()).data;
  assert.equal(c2.task.kind, "money", "step 2 keeps its kind");
  const r2 = (await payer.req("POST", `/tasks/${c2.task.id}/result`, { claim_id: c2.claim_id, result: "sent", proof: "receipt" })).data;
  assert.equal(r2.status, "needs_review", "the money rule holds it even with proof");
  assert.equal((await t.cmd("GET", "/tasks?to=filer")).data.length, 0, "the chain waits for the owner");
  // no key accepts it; the owner signed in with a password does, and the chain goes on
  assert.equal((await t.web("POST", `/task/${c2.task.id}/accept`, { cookie: await t.signIn() })).status, 403);
  const ok = await t.web("POST", `/task/${c2.task.id}/accept`, { cookie: await passwordCookie(t) });
  assert.equal(ok.status, 303);
  const c3 = (await filer.claim()).data;
  assert.equal(c3.task.title, "File it");
  assert.equal(c3.task.chain.step, 3);
  assert.match(c3.task.brief, /sent/);
  // a bad kind on a step is refused before anything is made
  assert.equal((await t.cmd("POST", "/chains", { steps: [{ to: "maker", title: "a" }, { to: "payer", title: "b", kind: "no spaces allowed" }] })).status, 400);
});

test("granting a data source to a bot's group changes its rules version, and the check-in says so", async () => {
  const t = await setup({ dataKey: KEY, sourceFetch: offline });
  const b = await t.makeBot("Quoter");
  const g = (await t.cmd("POST", "/groups", { name: "Quoting", facts: [] })).data;
  await t.cmd("PUT", "/bots/quoter/groups", { groups: [g.id] });
  const v1 = (await b.req("GET", "/os")).data.rules_version;
  assert.match(v1, /^[0-9a-f]{16}$/);
  assert.equal((await t.cmd("POST", "/sources", { name: "quotes-api", base_url: "https://quotes.example.com/v1", auth_style: "bearer", secret: fake("4321") })).status, 200);
  await t.cmd("POST", "/sources/quotes-api/grant", { group: g.id, level: "read" });
  const ci = (await b.checkIn()).data;
  assert.match(JSON.stringify(ci), /your rules changed/);
  const os = (await b.req("GET", "/os")).data;
  assert.notEqual(os.rules_version, v1);
  assert.match(os.rules, /quotes-api/);
  assert.doesNotMatch(JSON.stringify(os), /SECRET|4321/, "never a key, not even its end");
});

test("the purge removes an account's rows in every table that has an organization, the new roadmap tables too", async () => {
  const t = await setup({ dataKey: KEY, sourceFetch: offline });
  const pat = await second(t);
  const b = await bot(t, pat.cmd, "Leaving Bot");
  assert.equal((await b.req("POST", "/locks/take", { name: "doc:handbook", minutes: 5 })).data.ok, true);
  await pat.cmd("POST", "/tasks", { to: b.id, title: "Once", kind: "money" });
  const c = (await b.claim()).data;
  await b.req("POST", `/tasks/${c.task.id}/result`, { claim_id: c.claim_id, result: "ok", proof: "p", spend_usd: 0.5, tokens: 10 });
  await pat.cmd("POST", "/rules", { kind: "money", action: "needs_owner" });
  await pat.cmd("PATCH", `/bots/${b.id}/caps`, { daily_task_cap: 3 });
  const g = (await pat.cmd("POST", "/groups", { name: "Leaving", facts: [] })).data;
  assert.equal((await pat.cmd("POST", "/sources", { name: "leaving-api", base_url: "https://leaving.example.com", auth_style: "bearer", secret: fake("1111") })).status, 200);
  await pat.cmd("POST", "/sources/leaving-api/grant", { group: g.id, level: "read" });
  // account #1 has the same kinds of rows, and keeps them
  const mine = await t.makeBot("Staying Bot");
  await mine.req("POST", "/locks/take", { name: "doc:handbook", minutes: 5 });
  const orgs = t.store.rawAll("SELECT id FROM orgs WHERE owner = '" + pat.account + "'").map((r) => r.id);
  assert.ok(orgs.length >= 1);
  const tables = t.store.rawAll("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name)
    .filter((n) => t.store.rawAll(`PRAGMA table_info(${n})`).some((col) => col.name === "org_id"));
  for (const n of ["locks", "bot_usage", "data_sources", "source_grants", "approval_rules", "tasks", "bots"]) assert.ok(tables.includes(n), `${n} has org_id`);
  const count = () => Object.fromEntries(tables.map((n) => [n, t.store.rawAll(`SELECT COUNT(*) AS n FROM ${n} WHERE org_id IN (${orgs.map((o) => `'${o}'`).join(", ")})`)[0].n]));
  const before = count();
  for (const n of ["locks", "bot_usage", "data_sources", "source_grants", "approval_rules"]) assert.ok(before[n] > 0, `the test made a row in ${n}`);
  await t.core.requestAccountDelete({ role: "commander", account: pat.account, actor: "owner:pat.b", via: "web" }, { confirm: "pat.b" });
  t.clock.t += DELETE_GRACE_MS + 1000;
  assert.deepEqual(await t.core.purgeDue(), [pat.account]);
  const left = Object.entries(count()).filter(([n, k]) => k > 0 && n !== "audit");
  assert.deepEqual(left, [], "no row of the purged account is left in any table with an org_id");
  assert.equal(t.store.rawAll("SELECT COUNT(*) AS n FROM audit WHERE account_id = '" + pat.account + "'")[0].n, 0);
  assert.ok((await t.cmd("GET", "/bots")).data.some((x) => x.id === mine.id), "account #1 is untouched");
});

test("the signed-in nav shows Settings, its sub-tabs show Sources and Rules, and every new page answers a signed-in owner", async () => {
  const t = await setup({ dataKey: KEY, sourceFetch: offline });
  const cookie = await t.signIn();
  const board = await t.web("GET", "/board", { cookie });
  assert.match(board.html, /href="\/rules"[^>]*>Settings</);
  const settings = await t.web("GET", "/rules", { cookie });
  for (const [href, label] of [["/sources", "Sources"], ["/rules", "Rules"]]) assert.match(settings.html, new RegExp(`href="${href}"[^>]*>${label}<`));
  for (const p of ["/sources", "/rules", "/task/new", "/keep-running", "/spend.csv", "/keys", "/database"]) {
    const r = await t.web("GET", p, { cookie });
    assert.equal(r.status, 200, `${p}: ${r.status}`);
  }
});
