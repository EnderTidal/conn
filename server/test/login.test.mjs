// The owner's username and password: setup links, sign-in, the rate limit, the account page, key sign-in.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";

const cookieOf = (r) => (r.setCookie ?? "").split(";")[0];
async function mintLink(t) {
  const res = await t.http.fetch(new Request("http://conn.test/owner/setup-link", { method: "POST", headers: { authorization: `Bearer ${t.commanderKey}` } }));
  assert.equal(res.status, 200);
  const { url } = await res.json();
  return new URL(url).pathname;
}
const pw = (t, username, password, headers = {}) => t.web("POST", "/sign-in", { form: { username, password }, headers });
const login = { username: "sam.t", email: "", password: "a good long password", password2: "a good long password" };

test("a setup link sets the login, works once, and a password sign-in then works", async () => {
  const t = await setup();
  const path = await mintLink(t);
  assert.match(path, /^\/setup\/conn_s_[A-Za-z0-9_-]{40,}$/);
  const open = await t.web("GET", path);
  assert.equal(open.status, 200); assert.match(open.html, /Set your login/); assert.match(open.html, /name="username"/);
  assert.equal((await t.web("POST", path, { form: { ...login, password: "short", password2: "short" } })).status, 400, "8 characters at least");
  assert.equal((await t.web("POST", path, { form: { ...login, password2: "different password" } })).status, 400);
  const saved = await t.web("POST", path, { form: login });
  assert.equal(saved.status, 303); assert.equal(saved.location, "/welcome", "first sign-in goes to the master key screen");
  assert.match(saved.setCookie, /HttpOnly/); assert.match(saved.setCookie, /SameSite=Lax/);
  const welcome = await t.web("GET", "/welcome", { cookie: cookieOf(saved) });
  assert.match(welcome.html, /Here's your master API key/);

  const again = await t.web("POST", path, { form: { ...login, username: "someone.else" } });
  assert.equal(again.status, 410, "a used link is refused");
  assert.equal((await t.web("GET", path)).status, 410);

  const good = await pw(t, "Sam.T", "a good long password");
  assert.equal(good.status, 303, "usernames ignore case"); assert.ok(cookieOf(good));
  assert.equal((await t.web("GET", "/", { cookie: cookieOf(good) })).status, 200);
  assert.match((await t.web("GET", "/", { cookie: cookieOf(good) })).html, /Bridge/);
  const bad = await pw(t, "sam.t", "the wrong password");
  assert.equal(bad.status, 401); assert.equal(bad.setCookie, null);
  assert.match(bad.html, /did not work/);
  assert.equal((await pw(t, "nobody", "a good long password")).status, 401, "unknown username, same answer");
  const log = JSON.stringify((await t.cmd("GET", "/log?limit=500")).data);
  assert.ok(!log.includes("a good long password") && !log.includes(path.slice(7)), "the log never holds a password or a link");
});

test("a setup link dies after 15 minutes and a made-up one is refused", async () => {
  const t = await setup();
  const path = await mintLink(t);
  t.minutes(16);
  assert.equal((await t.web("GET", path)).status, 410);
  assert.equal((await t.web("POST", path, { form: login })).status, 410);
  assert.equal((await t.web("POST", "/setup/conn_s_" + "x".repeat(43), { form: login })).status, 410);
  assert.equal((await pw(t, "sam.t", "a good long password")).status, 401, "no login was set");
});

test("only the master key can mint a setup link or set the login over the API", async () => {
  const t = await setup();
  const bot = await t.makeBot("A");
  const post = (path, key, body) => t.http.fetch(new Request("http://conn.test" + path, { method: "POST",
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }));
  for (const key of [null, bot.key, "conn_c_wrong"]) {
    assert.equal((await post("/owner/setup-link", key)).status, 401);
    assert.equal((await post("/owner/login", key, { username: "x.y", password: "12345678" })).status, 401);
  }
  const cookie = await t.signIn();
  const viaCookie = await t.web("POST", "/owner/setup-link", { cookie });
  assert.equal(viaCookie.status, 401, "a browser session cannot mint a link");
  assert.equal((await post("/owner/login", t.commanderKey, { username: "sam.t", password: "short" })).status, 400);
  const set = await post("/owner/login", t.commanderKey, { username: "sam.t", password: "set over the api" });
  assert.equal(set.status, 200);
  const body = await set.json();
  assert.equal(body.username, "sam.t"); assert.ok(!JSON.stringify(body).includes("set over the api"));
  assert.equal((await pw(t, "sam.t", "set over the api")).status, 303);
  assert.equal((await t.web("GET", "/keys", { cookie })).status, 303, "setting the login signs out older sessions");
});

test("failed sign-ins are rate limited per username and per address", async () => {
  const t = await setup();
  await t.web("POST", await mintLink(t), { form: login });
  const ip = { "cf-connecting-ip": "203.0.113.5" };
  for (let i = 0; i < 5; i++) assert.equal((await pw(t, "sam.t", "wrong " + i, ip)).status, 401);
  const blocked = await pw(t, "sam.t", "a good long password", { "cf-connecting-ip": "198.51.100.9" });
  assert.equal(blocked.status, 401, "the right password is refused while the username is limited");
  assert.equal(blocked.setCookie, null);
  assert.equal((await pw(t, "other.name", "anything at all", ip)).status, 401, "the address is limited too");
  t.minutes(16);
  assert.equal((await pw(t, "sam.t", "a good long password", ip)).status, 303, "after 15 minutes it works again");
});

test("the account page changes the password, needs the current one, and signs out other screens", async () => {
  const t = await setup();
  const first = await t.web("POST", await mintLink(t), { form: login });
  const cookie = cookieOf(first), other = cookieOf(await pw(t, "sam.t", "a good long password"));
  const page = await t.web("GET", "/account", { cookie });
  assert.match(page.html, /You sign in as <b>sam\.t<\/b>/); assert.match(page.html, /name="current"/);
  const next = { username: "sam.t", email: "sam@example.com", password: "a brand new password", password2: "a brand new password" };
  assert.equal((await t.web("POST", "/account", { cookie, form: { ...next, current: "wrong" } })).status, 401);
  const saved = await t.web("POST", "/account", { cookie, form: { ...next, current: "a good long password" } });
  assert.equal(saved.status, 200); assert.match(saved.html, /Saved/);
  assert.equal((await t.web("GET", "/keys", { cookie: cookieOf(saved) })).status, 200, "this browser stays in");
  assert.equal((await t.web("GET", "/keys", { cookie: other })).status, 303, "other screens are signed out");
  assert.equal((await pw(t, "sam.t", "a good long password")).status, 401);
  assert.equal((await pw(t, "sam.t", "a brand new password")).status, 303);
  assert.equal((await t.web("POST", "/account", { cookie: cookieOf(saved), form: next, headers: { origin: "https://evil.example" } })).status, 403);
});

test("signed in with the key, the owner can set a login with no current password", async () => {
  const t = await setup();
  const cookie = await t.signIn();
  const board = await t.web("GET", "/", { cookie });
  assert.match(board.html, /Set my login/);
  const page = await t.web("GET", "/account", { cookie });
  assert.doesNotMatch(page.html, /name="current"/);
  const r = await t.web("POST", "/account", { cookie, form: login });
  assert.equal(r.status, 200);
  assert.equal((await pw(t, "sam.t", "a good long password")).status, 303);
});

test("signed out: the board answers 401, the page offers username and password, and key sign-in still works", async () => {
  const t = await setup();
  assert.equal((await t.web("GET", "/board/live")).status, 401);
  assert.equal((await t.web("POST", "/account", { form: login })).status, 401);
  const landing = await t.web("GET", "/");
  assert.match(landing.html, /name="username"/); assert.match(landing.html, /name="password"/);
  assert.match(landing.html, /Sign in with key instead/); assert.doesNotMatch(landing.html, /name="key"/);
  assert.match((await t.web("GET", "/sign-in/key")).html, /name="key"/);
  assert.ok(await t.signIn(), "key sign-in still works");
  assert.equal((await t.web("POST", "/sign-in", { form: { key: "conn_c_wrong" } })).status, 401);
});
