// Owner alerts, account delete and feedback admin (migration 0009): the silent-bot email to the owner (one per silence,
// Account switch, audited), account delete with a 7-day grace and the purge, and the admin's feedback page.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { HttpBot } from "../scripts/fake-bots.mjs";
import { createLogin, cleanLogin } from "../src/login.mjs";
import { ConnError } from "../src/core.mjs";
import { DELETE_GRACE_MS } from "../src/site.mjs";

const DAY = 86_400_000;
const cookieOf = (r) => (r.setCookie ?? "").split(";")[0];
let ipN = 0;
const ip = () => ({ "x-conn-client-ip": `10.2.0.${++ipN}` });

// A mail stub that keeps what it was asked to send (the transport the file and silent mailers use).
function mailbox() {
  const sent = [];
  return { sent, send: async (m) => { sent.push({ to: m.to, subject: m.subject, text: m.text }); return true; } };
}
// Account #1's login with an email, so the silent alert has somewhere to go.
async function ownerLogin(t, email = "sam@example.org") {
  await createLogin({ store: t.store.forAccount("owner"), now: () => t.clock.t })
    .set(cleanLogin({ username: "sam", password: "a fine long password", email }), "test");
}
// A second account, made the way a beta user gets one: invite, sign-up, its own master key.
async function second(t, { username = "pat.b", email = "pat@example.org" } = {}) {
  const code = (await t.cmd("POST", "/admin/invites", {})).data.code;
  const r = await t.web("POST", "/sign-up", { form: { username, email, password: "a fine long password", password2: "a fine long password", code }, headers: ip() });
  assert.equal(r.status, 303, r.html);
  const shown = await t.web("POST", "/keys/master/rotate", { cookie: cookieOf(r), form: { next: "welcome" } });
  const key = /id="master-key">(conn_c_[A-Za-z0-9_-]+)</.exec(shown.html)?.[1];
  assert.ok(key, "the new account's master key is shown once");
  const account = t.store.accountIds().find((id) => id !== "owner");
  return { account, cookie: cookieOf(shown) || cookieOf(r), cmd: (m, p, body) => t.call(m, p, { key, body }), key };
}
async function bot(t, cmd, name) {
  const made = (await cmd("POST", "/bots", { name, instructions: "" })).data;
  const b = await HttpBot.enroll(t.call, made.enroll_code);
  b.id = made.bot.id;
  return b;
}
const silentOf = async (cmd, id) => (await cmd("GET", "/bots")).data.find((b) => b.id === id)?.silent;

// ---------- the silent-bot email ----------
test("a bot that goes silent emails the owner once per silence, with the last check-in and a link", async () => {
  const box = mailbox();
  const t = await setup({ mailSend: box.send });
  await ownerLogin(t);
  const quiet = await bot(t, t.cmd, "Quote Bot");
  await quiet.req("POST", "/check-in");
  t.minutes(16);
  await t.cmd("GET", "/bots"); // the check runs when the fleet is read (and every minute on the server)
  assert.equal(await silentOf(t.cmd, "quote-bot"), true);
  assert.equal(box.sent.length, 1, "one email for the silence");
  assert.equal(box.sent[0].to, "sam@example.org");
  assert.equal(box.sent[0].subject, "Quote Bot went quiet");
  assert.match(box.sent[0].text, /Last check-in: /);
  assert.match(box.sent[0].text, /\/keys\?org=overall/);
  t.minutes(30);
  await t.cmd("GET", "/bots");
  assert.equal(box.sent.length, 1, "still silent: no second email");
  await quiet.req("POST", "/check-in");
  t.minutes(16);
  await t.cmd("GET", "/bots");
  assert.equal(box.sent.length, 2, "a new silence after it checked in: a new email");
  const audit = (await t.cmd("GET", "/audit?action=silent_alert_sent")).data;
  assert.equal(audit.length, 2, "every send is audited");
  assert.equal(audit[0].detail.includes("@example.org"), true);
  assert.equal(audit[0].detail.includes("sam@"), false, "the audit row holds the domain, not the address");
});

test("the Account switch turns the silent email off, and that change is audited", async () => {
  const box = mailbox();
  const t = await setup({ mailSend: box.send });
  await ownerLogin(t);
  const quiet = await bot(t, t.cmd, "Quote Bot");
  await quiet.req("POST", "/check-in");
  const off = await t.cmd("POST", "/settings/silent-alerts", { on: false });
  assert.equal(off.data.silent_alerts, "off");
  t.minutes(16);
  await t.cmd("GET", "/bots");
  assert.equal(box.sent.length, 0, "off: no email");
  assert.equal((await t.cmd("GET", "/audit?action=silent_alert_off")).data.length, 1, "the skip is audited");
  assert.equal((await t.cmd("GET", "/audit?action=silent_alerts_off")).data.length, 1, "and the switch");
  await t.cmd("POST", "/settings/silent-alerts", { on: true });
  await quiet.req("POST", "/check-in");
  t.minutes(16);
  await t.cmd("GET", "/bots");
  assert.equal(box.sent.length, 1, "back on: the next silence is emailed");
});

test("with no mail set up (self-host), a silent bot is only flagged; nothing breaks", async () => {
  const t = await setup();
  const quiet = await bot(t, t.cmd, "Quote Bot");
  await quiet.req("POST", "/check-in");
  t.minutes(16);
  assert.equal(await silentOf(t.cmd, "quote-bot"), true);
});

test("the silent-bot switch is per account: another account's switch leaves the owner's emails as they are", async () => {
  const box = mailbox();
  const t = await setup({ mailSend: box.send });
  await ownerLogin(t);
  const pat = await second(t);
  assert.equal((await pat.cmd("POST", "/settings/silent-alerts", { on: false })).data.silent_alerts, "off");
  const quiet = await bot(t, t.cmd, "Quote Bot");
  await quiet.req("POST", "/check-in");
  t.minutes(16);
  await t.cmd("GET", "/bots");
  assert.equal(box.sent.length, 1, "the owner still gets the email");
});

test("a second account's silent bot emails that account's address only", async () => {
  const box = mailbox();
  const t = await setup({ mailSend: box.send });
  await ownerLogin(t);
  const pat = await second(t);
  const b = await bot(t, pat.cmd, "Lead Bot");
  await b.req("POST", "/check-in");
  t.minutes(16);
  await pat.cmd("GET", "/bots");
  assert.equal(box.sent.length, 1);
  assert.equal(box.sent[0].to, "pat@example.org");
  assert.equal(box.sent[0].subject, "Lead Bot went quiet");
});

// ---------- account delete ----------
test("account delete: the owner types the username; the account locks for 7 days; cancel brings it back", async () => {
  const t = await setup();
  const pat = await second(t);
  const who = { role: "commander", account: pat.account, actor: "owner:pat.b", via: "web" };
  await assert.rejects(t.core.requestAccountDelete(who, { confirm: "pat" }), (e) => e instanceof ConnError && e.status === 400, "a wrong name is refused");
  const asked = await t.core.requestAccountDelete(who, { confirm: "pat.b" });
  assert.equal(asked.status, "locked");
  assert.equal(asked.delete_at, t.clock.t + DELETE_GRACE_MS);
  // locked: every key is shut, bots included
  assert.equal((await pat.cmd("GET", "/rules")).status, 423);
  assert.equal((await pat.cmd("GET", "/bots")).status, 423);
  assert.equal((await t.cmd("GET", "/bots")).status, 200, "the owner's account is not touched");
  // the locked account can cancel from its own signed-in page
  const cancelled = await t.core.cancelAccountDelete(who);
  assert.equal(cancelled.status, "active");
  assert.equal((await pat.cmd("GET", "/rules")).status, 200, "back: the key works again");
  await assert.rejects(t.core.cancelAccountDelete(who), (e) => e.status === 409, "nothing to cancel twice");
  assert.equal((await t.cmd("GET", "/audit?action=account_delete_cancelled")).status, 200);
});

test("account delete: after 7 days the purge removes the account's rows and leaves one audit tombstone", async () => {
  const t = await setup();
  const pat = await second(t);
  const b = await bot(t, pat.cmd, "Lead Bot");
  await pat.cmd("POST", "/tasks", { to: b.id, title: "Call Ana", kind: "customer" });
  await pat.cmd("POST", "/feedback", { kind: "idea", text: "more of this" });
  await pat.cmd("POST", "/rules", { kind: "money", action: "needs_owner" });
  const who = { role: "commander", account: pat.account, actor: "owner:pat.b", via: "web" };
  await t.core.requestAccountDelete(who, { confirm: "pat.b" });
  t.clock.t += DELETE_GRACE_MS - 1000;
  assert.deepEqual(await t.core.purgeDue(), [], "not yet: the grace has not run out");
  t.clock.t += 2000;
  assert.deepEqual(await t.core.purgeDue(), [pat.account]);
  // every row of the account is gone
  const s = t.store.forAccount(pat.account);
  assert.deepEqual(await s.listOrgs(), []);
  assert.equal(await t.store.getAccount(pat.account), null);
  assert.equal(await s.getSetting("session_salt"), null, "its settings are gone");
  assert.equal((await s.queryAudit({ limit: 5000 })).length, 0, "its audit rows are gone");
  const tomb = (await t.store.queryAudit({ limit: 5000 })).filter((r) => r.action === "account_purged");
  assert.equal(tomb.length, 1, "exactly one tombstone, in account #1's trail");
  assert.equal(tomb[0].target, `account:${pat.account}`);
  assert.equal(tomb[0].org_id, null);
  assert.equal(JSON.stringify(tomb[0]).includes("pat"), false, "the tombstone names no username or email");
  // the purged key no longer works, and account #1 is untouched
  assert.equal((await pat.cmd("GET", "/rules")).status, 401);
  assert.equal((await t.cmd("GET", "/bots")).status, 200);
  // the audit trail is still closed: an ordinary delete of an audit row fails
  assert.throws(() => t.store.rawExec(`DELETE FROM audit WHERE action = 'account_purged'`), /append-only/);
});

test("account #1, the admin, can never be deleted or purged", async () => {
  const t = await setup();
  const admin = { role: "commander", account: "owner", actor: "owner:sam", via: "web" };
  await assert.rejects(t.core.requestAccountDelete(admin, { confirm: "sam" }), (e) => e.status === 403);
  t.store.setAccountDeletion("owner", "locked", t.clock.t - 1);
  assert.deepEqual(await t.core.purgeDue(), [], "even a locked admin row is never purged");
  assert.ok(await t.store.getAccount("owner"), "account #1 still exists");
});

test("the sweep (the cron) purges due accounts as well as flagging silent bots", async () => {
  const t = await setup();
  const pat = await second(t);
  await t.core.requestAccountDelete({ role: "commander", account: pat.account }, { confirm: "pat.b" });
  t.clock.t += DELETE_GRACE_MS + 1;
  const out = await t.core.sweep();
  assert.deepEqual(out.purged, [pat.account]);
});

// ---------- the admin's feedback page ----------
test("the admin lists every account's feedback and sets its status; the owner sees the change", async () => {
  const t = await setup();
  const pat = await second(t);
  const sent = (await pat.cmd("POST", "/feedback", { kind: "bug", text: "the board is slow" })).data;
  const admin = { role: "commander", account: "owner", actor: "owner:sam", via: "web" };
  const all = await t.core.commander.adminFeedbackList(admin);
  const row = all.find((f) => f.id === sent.id);
  assert.ok(row, "the admin sees the account's feedback");
  assert.equal(row.username, "pat.b");
  assert.equal(row.status, "new");
  const set = await t.core.commander.adminFeedbackStatus(admin, sent.id, "planned");
  assert.equal(set.status, "planned");
  assert.equal((await pat.cmd("GET", "/feedback")).data.find((f) => f.id === sent.id).status, "planned", "the owner sees it");
  await t.core.commander.adminFeedbackStatus(admin, sent.id, "wont_do");
  assert.equal((await pat.cmd("GET", "/feedback")).data.find((f) => f.id === sent.id).status, "wont_do");
  assert.equal((await t.cmd("GET", "/audit?action=feedback_status_set")).data.length, 2, "each change is audited in the admin's trail");
});

test("only the admin reaches the feedback admin; another account is refused; a bad status is refused", async () => {
  const t = await setup();
  const pat = await second(t);
  const sent = (await pat.cmd("POST", "/feedback", { kind: "idea", text: "x" })).data;
  const patWho = { role: "commander", account: pat.account, actor: "owner:pat.b", via: "web" };
  await assert.rejects(t.core.commander.adminFeedbackList(patWho), (e) => e.status === 403);
  await assert.rejects(t.core.commander.adminFeedbackStatus(patWho, sent.id, "done"), (e) => e.status === 403, "an owner cannot change status");
  const admin = { role: "commander", account: "owner", actor: "owner:sam", via: "web" };
  await assert.rejects(t.core.commander.adminFeedbackStatus(admin, sent.id, "closed"), (e) => e.status === 400);
  await assert.rejects(t.core.commander.adminFeedbackStatus(admin, 999999, "done"), (e) => e.status === 404);
});
