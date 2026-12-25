// Open sign-up with a slot count.
// The admin turns it on with a number of spots; a sign-up with no code takes one; codes keep working and
// take none; the cap stays the hard limit; 3 open sign-ups a day per address; the honeypot; throwaway emails.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { emailProblem } from "../src/site.mjs";
import { createResendSender } from "../src/mailer.mjs";
import { HttpBot } from "../scripts/fake-bots.mjs";

const cookieOf = (r) => (r.setCookie ?? "").split(";")[0];
let ipN = 0;
const ip = () => ({ "x-conn-client-ip": `10.7.0.${++ipN}` });
const PW = "a fine long password";
const MARK = "ALPHA-SECRET";
async function signUp(t, { username, email = `${username}@example.org`, code, headers = ip(), website } = {}) {
  const form = { username, email, password: PW, password2: PW };
  if (code !== undefined) form.code = code;
  if (website !== undefined) form.website = website;
  return t.web("POST", "/sign-up", { form, headers });
}
const open = (t, slots, on = true) => t.cmd("POST", "/admin/open-signup", { open: on, slots });
const siteAudit = (t) => t.store.queryAudit({ limit: 5000 });

test("off by default: no code, no account; the page asks for a code", async () => {
  const t = await setup({ maxAccounts: 10 });
  const page = (await t.web("GET", "/sign-up")).html;
  assert.match(page, /name="code"[^>]*required/); assert.doesNotMatch(page, /beta spots left/);
  const r = await signUp(t, { username: "no.code", code: "" });
  assert.equal(r.status, 400); assert.match(r.html, /Enter your beta invite code/);
  const info = (await t.cmd("GET", "/admin/invites")).data;
  assert.equal(info.open, false); assert.equal(info.spots_left, 0);
});

test("open on: sign up with no code, the count goes down on both pages, the spot after the last is refused, an invite still works", async () => {
  const t = await setup(); // the default cap: 2
  const inv = (await t.cmd("POST", "/admin/invites", { max_uses: 1, note: "for Lee" })).data;
  // The admin page form: on, 3 spots. The cap goes up so the 1 account + 1 invite use + 3 spots fit.
  const cookie = await t.signIn();
  assert.equal((await t.web("POST", "/admin/open-signup", { cookie, form: { open: "1", slots: "3" } })).status, 303);
  let info = (await t.cmd("GET", "/admin/invites")).data;
  assert.equal(info.open, true); assert.equal(info.open_slots, 3); assert.equal(info.open_used, 0);
  assert.equal(info.max_accounts, 5, "1 account + 1 invite use left + 3 open spots");
  const admin = (await t.web("GET", "/admin", { cookie })).html;
  assert.match(admin, /Open sign-up: <span class="tag ok">on/); assert.match(admin, /0 of 3 open spots used/);

  let page = (await t.web("GET", "/sign-up")).html;
  assert.match(page, /3 of 3 beta spots left/); assert.doesNotMatch(page, /name="code"[^>]*required/); assert.match(page, /name="website"/);
  assert.match((await t.web("GET", "/")).html, /3 of 3 beta spots left/);

  const a = await signUp(t, { username: "open.one" });
  assert.equal(a.status, 303, a.html); assert.equal(a.location, "/welcome");
  assert.match((await t.web("GET", "/sign-up")).html, /2 of 3 beta spots left/);
  assert.match((await t.web("GET", "/")).html, /2 of 3 beta spots left/);
  assert.equal((await signUp(t, { username: "open.two", code: "" })).status, 303, "an empty code field is no code");
  assert.equal((await signUp(t, { username: "open.three" })).status, 303);
  info = (await t.cmd("GET", "/admin/invites")).data;
  assert.equal(info.open_used, 3); assert.equal(info.spots_left, 0); assert.equal(info.accounts, 4);

  // The spot after the last: refused, and the page says the beta is full and offers an invite request.
  const late = await signUp(t, { username: "open.four" });
  assert.equal(late.status, 403); assert.match(late.html, /beta is full/i);
  page = (await t.web("GET", "/sign-up")).html;
  assert.match(page, /The beta is full/); assert.match(page, /Ask for an invite/); assert.doesNotMatch(page, /beta spots left/);
  assert.match(page, /Have an invite code\?/, "a code still has a way in");
  assert.match((await t.web("GET", "/")).html, /The beta is full right now/);

  // The invite still works and uses no open spot.
  const z = await signUp(t, { username: "zee.code", code: inv.code });
  assert.equal(z.status, 303, z.html);
  info = (await t.cmd("GET", "/admin/invites")).data;
  assert.equal(info.open_used, 3); assert.equal(info.accounts, 5); assert.equal(info.full, true);

  // Audit rows: each open sign-up, the setting change, the cap change.
  const site = siteAudit(t);
  const opens = site.filter((r) => r.action === "account_signed_up_open");
  assert.equal(opens.length, 3); assert.match(opens.map((r) => r.detail).join(" "), /open spot 3 of 3/);
  assert.equal(site.filter((r) => r.action === "account_signed_up").length, 1, "the invite sign-up is logged as before");
  const set = site.find((r) => r.action === "open_signup_set");
  assert.ok(set); assert.match(set.detail, /on, 3 spots \(0 used\), cap 2 -> 5/);
  assert.ok(site.some((r) => r.action === "beta_cap_set" && /2 -> 5/.test(r.detail)));
  assert.ok(site.some((r) => r.action === "sign_up_full"));
});

test("invites keep working while open, and never take an open spot", async () => {
  const t = await setup({ maxAccounts: 10 });
  assert.equal((await open(t, 2)).status, 200);
  const inv = (await t.cmd("POST", "/admin/invites", { max_uses: 2 })).data;
  assert.equal((await signUp(t, { username: "inv.one", code: inv.code })).status, 303);
  let info = (await t.cmd("GET", "/admin/invites")).data;
  assert.equal(info.open_used, 0); assert.equal(info.spots_left, 2);
  assert.equal((await signUp(t, { username: "bad.code", code: "BETA-AAAA-BBBB" })).status, 403, "a wrong code is refused, not turned into an open spot");
  info = (await t.cmd("GET", "/admin/invites")).data;
  assert.equal(info.open_used, 0);
});

test("the cap stays the hard limit: open spots never pass it, and turning it off stops no-code sign-ups", async () => {
  const t = await setup({ maxAccounts: 10 });
  await open(t, 5);
  const cookie = await t.signIn();
  // The admin lowers the cap under the round: the pages show only the room left.
  await t.web("POST", "/admin/cap", { cookie, form: { max_accounts: "2" } });
  assert.match((await t.web("GET", "/sign-up")).html, /1 of 5 beta spots left/);
  assert.equal((await signUp(t, { username: "fits.one" })).status, 303);
  assert.equal((await signUp(t, { username: "over.cap" })).status, 403);
  assert.equal((await t.cmd("GET", "/admin/invites")).data.open_used, 1, "a refused sign-up keeps its spot");
  // Off: back to codes only. On again: a fresh round, and the cap rises to fit it.
  await open(t, 5, false);
  assert.equal((await signUp(t, { username: "off.one" })).status, 400);
  const again = (await open(t, 4)).data;
  assert.equal(again.open_used, 0); assert.equal(again.open_slots, 4); assert.equal(again.max_accounts, 6, "2 accounts + 0 invite uses + 4 spots");
  // Saving while on keeps the used count; the cap is never lowered by it.
  assert.equal((await signUp(t, { username: "round.two" })).status, 303);
  const kept = (await open(t, 10)).data;
  assert.equal(kept.open_used, 1); assert.equal(kept.max_accounts, 12, "3 accounts + 9 spots left");
  assert.equal((await open(t, 2)).data.max_accounts, 12, "never lowered");
});

test("per-address limit: at most 3 open sign-ups a day from one address", async () => {
  const t = await setup({ maxAccounts: 50 });
  await open(t, 20);
  const h = { "x-conn-client-ip": "198.51.100.44" };
  for (let i = 0; i < 3; i++) assert.equal((await signUp(t, { username: `same.ip${i}`, headers: h })).status, 303);
  const fourth = await signUp(t, { username: "same.ip3", headers: h });
  assert.equal(fourth.status, 429); assert.match(fourth.html, /At most 3 sign-ups a day/);
  assert.equal((await signUp(t, { username: "other.ip" })).status, 303, "another address is fine");
  t.minutes(24 * 60 + 1);
  assert.equal((await signUp(t, { username: "same.ip4", headers: h })).status, 303, "a day later it works");
  assert.ok(siteAudit(t).some((r) => r.action === "sign_up_ip_daily"));
});

test("the honeypot, and invalid or throwaway emails, are refused with no account and no spot used", async () => {
  const t = await setup({ maxAccounts: 10 });
  await open(t, 5);
  const bot = await signUp(t, { username: "a.bot", website: "http://spam.example" });
  assert.equal(bot.status, 400);
  for (const email of ["x@mailinator.com", "x@mx.yopmail.com", "x@guerrillamail.com"]) {
    const r = await signUp(t, { username: "throw.away", email });
    assert.equal(r.status, 400, email); assert.match(r.html, /Throwaway addresses cannot sign up/);
  }
  for (const email of ["x@localhost", "x@example.c0m", "x..y@example.org", "x@-bad.example.org"]) assert.equal((await signUp(t, { username: "bad.email", email })).status, 400, email);
  const info = (await t.cmd("GET", "/admin/invites")).data;
  assert.equal(info.accounts, 1); assert.equal(info.open_used, 0);
  const site = siteAudit(t);
  assert.ok(site.some((r) => r.action === "sign_up_honeypot"));
  const refused = site.filter((r) => r.action === "sign_up_email_refused");
  assert.ok(refused.length >= 3); assert.ok(!JSON.stringify(refused).includes("x@mailinator.com"), "the audit names the domain only");
  assert.equal(emailProblem("pat@example.org"), null); assert.equal(emailProblem("a.b+tag@sub.example.co.uk"), null);
  assert.equal(emailProblem("a@b"), "invalid"); assert.equal(emailProblem("z@10minutemail.com"), "disposable");
});

test("admin only: another account, a bot key and a visitor cannot change open sign-up", async () => {
  const t = await setup({ maxAccounts: 10 });
  await open(t, 3);
  const r = await signUp(t, { username: "self.serve" });
  const cookie = cookieOf(r);
  const shown = await t.web("POST", "/keys/master/rotate", { cookie, form: { next: "welcome" } });
  const key = /id="master-key">(conn_c_[A-Za-z0-9_-]+)</.exec(shown.html)?.[1];
  assert.ok(key);
  assert.equal((await t.call("POST", "/admin/open-signup", { key, body: { open: true, slots: 500 } })).status, 403);
  assert.equal((await t.call("GET", "/admin/invites", { key })).status, 403);
  const bot = await t.makeBot("Helper");
  assert.equal((await t.call("POST", "/admin/open-signup", { key: bot.key, body: { open: false } })).status, 403, "a bridge key cannot");
  assert.equal((await t.call("POST", "/admin/open-signup", { body: { open: false } })).status, 401, "no key");
  const form = await t.web("POST", "/admin/open-signup", { cookie: cookieOf(shown) || cookie, form: { open: "", slots: "0" } });
  assert.equal(form.location, "/", "a signed-in non-admin is sent away");
  const info = (await t.cmd("GET", "/admin/invites")).data;
  assert.equal(info.open, true); assert.equal(info.open_slots, 3, "nothing changed");
});

test("a self-serve account sees nothing of account #1", async () => {
  const t = await setup({ maxAccounts: 10 });
  await t.core.owner.setFact("business_hours", `${MARK} hours`);
  const made = (await t.cmd("POST", "/bots", { id: "quote-bot", name: `${MARK} Quote`, instructions: `${MARK} rules` })).data;
  const qb = await HttpBot.enroll(t.call, made.enroll_code);
  const task = (await t.cmd("POST", "/tasks", { to: "quote-bot", title: `${MARK} task`, brief: `${MARK} brief` })).data;
  await open(t, 3);
  const r = await signUp(t, { username: "self.serve" });
  assert.equal(r.status, 303);
  const shown = await t.web("POST", "/keys/master/rotate", { cookie: cookieOf(r), form: { next: "welcome" } });
  const key = /id="master-key">(conn_c_[A-Za-z0-9_-]+)</.exec(shown.html)?.[1];
  const cookie = cookieOf(shown) || cookieOf(r);
  const B = (m, p, body) => t.call(m, p, { key, body });
  for (const p of ["/orgs", "/bots", "/tasks", "/groups", "/data/facts", "/feedback", "/audit?limit=5000", "/profile", "/dashboard/widgets"]) {
    const res = await B("GET", p);
    assert.ok(!JSON.stringify(res.data).includes(MARK), `${p} shows nothing of account #1`);
  }
  assert.equal((await B("GET", `/tasks/${task.id}`)).status, 404);
  assert.equal((await B("GET", "/orgs/overall")).status === 200, false);
  for (const p of ["/", "/keys", "/database", "/audit", "/admin"]) {
    const page = await t.web("GET", p, { cookie });
    assert.ok(!page.html.includes(MARK), `the ${p} page shows nothing of account #1`);
  }
  assert.ok(qb);
});

test("email features wait for the email check on a self-serve account; the account works at once", async () => {
  const calls = [];
  const fetch = async (url, init) => { calls.push(JSON.parse(init.body)); return new Response(JSON.stringify({ id: "x" }), { status: 200 }); };
  const sent = [];
  const t = await setup({ maxAccounts: 10, accountMail: createResendSender({ apiKey: ["re", "test", "never", "real"].join("_"), fetch }), mailSend: async (m) => { sent.push(m); } });
  await open(t, 3);
  const r = await signUp(t, { username: "self.mail", email: "self@example.org" });
  assert.equal(r.status, 303);
  const shown = await t.web("POST", "/keys/master/rotate", { cookie: cookieOf(r), form: { next: "welcome" } });
  const key = /id="master-key">(conn_c_[A-Za-z0-9_-]+)</.exec(shown.html)?.[1];
  const cookie = cookieOf(shown) || cookieOf(r);
  const B = (m, p, body) => t.call(m, p, { key, body });
  await t.web("POST", "/account/email-files", { cookie, form: { on: "1" }, headers: { origin: "http://conn.test" } });
  const bot = await HttpBot.enroll(t.call, (await B("POST", "/bots", { id: "sheet-bot", name: "Sheet Bot" })).data.enroll_code);
  const csv = Buffer.from("name\nA\n").toString("base64");
  const run = async (title) => {
    const task = (await B("POST", "/tasks", { to: "sheet-bot", title })).data;
    const c = (await bot.claim()).data;
    return bot.req("POST", `/tasks/${task.id}/result`, { claim_id: c.claim_id, result: "r", proof: "p", files: [{ name: "a.csv", content_base64: csv }] });
  };
  assert.equal((await run("Before")).status, 200, "the account works before the check");
  assert.equal(sent.length, 0, "no file email before the email is confirmed");
  assert.ok((await B("GET", "/audit?limit=500")).data.some((x) => x.action === "email_skipped" && /not confirmed/.test(x.detail)));
  const link = /http:\/\/conn\.test(\/verify-email\/conn_e_[A-Za-z0-9_-]+)/.exec(calls[0].text)?.[1];
  assert.ok(link, "the sign-up sent the email check");
  assert.match((await t.web("POST", link)).html, /Email confirmed/);
  await run("After");
  assert.equal(sent.length, 1, "after the check, files are emailed");
  assert.equal(sent[0].to, "self@example.org");
});
