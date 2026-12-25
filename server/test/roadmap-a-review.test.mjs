// Approval rules, the review pass (migration 0009): the owner accepts a result that waits
// (signed in with a password only, never a key), the task kind shows in lists, a locked account's bots are
// not swept or emailed, a key session cannot delete an account, and the silent email's link opens its org.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { HttpBot } from "../scripts/fake-bots.mjs";
import { createLogin, cleanLogin } from "../src/login.mjs";

const cookieOf = (r) => (r.setCookie ?? "").split(";")[0];
let ipN = 0;
const ip = () => ({ "x-conn-client-ip": `10.4.0.${++ipN}` });
function mailbox() {
  const sent = [];
  return { sent, send: async (m) => { sent.push({ to: m.to, subject: m.subject, text: m.text }); return true; } };
}
// Account #1 gets a password login; returns a password session cookie.
async function ownerPassword(t) {
  await createLogin({ store: t.store.forAccount("owner"), now: () => t.clock.t })
    .set(cleanLogin({ username: "sam", password: "a fine long password", email: "sam@example.org" }), "test");
  const r = await t.web("POST", "/sign-in", { form: { username: "sam", password: "a fine long password" }, headers: ip() });
  assert.equal(r.status, 303, r.html);
  return cookieOf(r);
}
async function second(t) {
  const code = (await t.cmd("POST", "/admin/invites", {})).data.code;
  const r = await t.web("POST", "/sign-up", { form: { username: "pat.b", email: "pat@example.org", password: "a fine long password", password2: "a fine long password", code }, headers: ip() });
  assert.equal(r.status, 303, r.html);
  const shown = await t.web("POST", "/keys/master/rotate", { cookie: cookieOf(r), form: { next: "welcome" } });
  const key = /id="master-key">(conn_c_[A-Za-z0-9_-]+)</.exec(shown.html)?.[1];
  assert.ok(key);
  const account = t.store.accountIds().find((id) => id !== "owner");
  return { account, key, cookie: cookieOf(shown) || cookieOf(r), cmd: (m, p, body) => t.call(m, p, { key, body }) };
}
async function bot(t, cmd, name) {
  const made = (await cmd("POST", "/bots", { name, instructions: "" })).data;
  const b = await HttpBot.enroll(t.call, made.enroll_code);
  b.id = made.bot.id;
  return b;
}
async function heldTask(t, cmd, b, kind = "money") {
  await cmd("POST", "/rules", { kind, action: "needs_owner" });
  const task = (await cmd("POST", "/tasks", { to: b.id, title: "Pay the invoice", kind })).data;
  const claim = (await b.req("POST", "/tasks/claim")).data;
  const r = await b.req("POST", `/tasks/${task.id}/result`, { claim_id: claim.claim_id, result: "paid", proof: "receipt 12" });
  assert.equal(r.data.status, "needs_review");
  return task;
}

test("a held result is accepted by the owner signed in with a password; a key session cannot; audited", async () => {
  const t = await setup();
  const b = await bot(t, t.cmd, "Pay Bot");
  const task = await heldTask(t, t.cmd, b);
  // the task page says it waits; with a key session there is no button and the form is refused
  const keyCookie = await t.signIn();
  const keyPage = await t.web("GET", `/task/${task.id}`, { cookie: keyCookie });
  assert.match(keyPage.html, /Waiting for your OK/);
  assert.doesNotMatch(keyPage.html, /Accept the result/);
  assert.match(keyPage.html, /kind <code>money<\/code>/);
  assert.equal((await t.web("POST", `/task/${task.id}/accept`, { cookie: keyCookie })).status, 403);
  assert.equal((await t.cmd("GET", `/tasks/${task.id}`)).data.status, "needs_review");
  // the HTTP API has no accept route for any key
  assert.equal((await t.cmd("POST", `/tasks/${task.id}/accept`, {})).status, 404);
  // signed in with the password: the button is there and it works
  const pw = await ownerPassword(t);
  assert.match((await t.web("GET", `/task/${task.id}`, { cookie: pw })).html, /Accept the result/);
  const ok = await t.web("POST", `/task/${task.id}/accept`, { cookie: pw });
  assert.equal(ok.status, 303);
  assert.equal((await t.cmd("GET", `/tasks/${task.id}`)).data.status, "done");
  const row = (await t.cmd("GET", "/audit?action=task_accepted")).data[0];
  assert.equal(row.task_id, task.id);
  assert.match(row.actor, /owner/);
  // only a result that waits can be accepted
  assert.equal((await t.web("POST", `/task/${task.id}/accept`, { cookie: pw })).status, 409);
});

test("isolation: another account cannot accept the owner's held result, nor see it", async () => {
  const t = await setup();
  const b = await bot(t, t.cmd, "Pay Bot");
  const task = await heldTask(t, t.cmd, b);
  const pat = await second(t);
  // pat's session is a password session (from sign-up): the task id is not in his organizations
  const r = await t.web("POST", `/task/${task.id}/accept`, { cookie: pat.cookie });
  assert.notEqual(r.location, `/task/${task.id}`, "not accepted: the id is not in his organizations");
  assert.equal((await pat.cmd("GET", `/tasks/${task.id}`)).status, 404);
  assert.equal((await t.cmd("GET", `/tasks/${task.id}`)).data.status, "needs_review", "unchanged");
});

test("the task kind shows in the task list", async () => {
  const t = await setup();
  const b = await bot(t, t.cmd, "Lead Bot");
  await t.cmd("POST", "/tasks", { to: b.id, title: "Find leads", kind: "lead" });
  await t.cmd("POST", "/tasks", { to: b.id, title: "No kind" });
  const list = (await t.cmd("GET", "/tasks")).data;
  assert.equal(list.find((x) => x.title === "Find leads").kind, "lead");
  assert.equal(list.find((x) => x.title === "No kind").kind, "");
});

test("a locked account's bots are not swept, flagged or emailed while it waits for the purge", async () => {
  const box = mailbox();
  const t = await setup({ mailSend: box.send });
  const pat = await second(t);
  const b = await bot(t, pat.cmd, "Pat Bot");
  await b.req("POST", "/check-in");
  const asked = await t.web("POST", "/account/delete", { cookie: pat.cookie, form: { confirm: "pat.b" } });
  assert.equal(asked.status, 303, asked.html);
  t.minutes(60);
  const out = await t.core.sweep();
  assert.deepEqual(out.flagged.filter((x) => x === b.id), [], "not flagged");
  assert.equal(box.sent.filter((m) => /went quiet/.test(m.subject)).length, 0, "no quiet email to someone leaving");
  // cancel: the account works again and its sweep runs again
  assert.equal((await t.web("POST", "/account/delete/cancel", { cookie: pat.cookie })).status, 303);
  const again = await t.core.sweep();
  assert.ok(again.flagged.includes(b.id), "swept again once cancelled");
});

test("a key session cannot delete an account; the password session can", async () => {
  const t = await setup();
  const pat = await second(t);
  const keyCookie = await t.signIn(pat.key);
  assert.ok(keyCookie);
  const r = await t.web("POST", "/account/delete", { cookie: keyCookie, form: { confirm: "pat.b" } });
  assert.equal(r.status, 403);
  assert.match(r.html, /Sign in with your username and password/);
  assert.equal((await t.store.getAccount(pat.account)).status, "active");
  assert.equal((await pat.cmd("GET", "/bots")).status, 200, "the account still works");
});

test("the silent email's link opens the bots page in that organization", async () => {
  const t = await setup();
  await t.cmd("POST", "/orgs", { name: "Work" });
  const cookie = await t.signIn();
  const orgs = (await t.cmd("GET", "/orgs")).data;
  const work = (orgs.orgs ?? orgs).find((o) => o.name === "Work");
  assert.ok(work, JSON.stringify(orgs));
  const r = await t.web("GET", `/keys?org=${work.id}`, { cookie });
  assert.equal(r.status, 303);
  assert.equal(r.location, "/keys");
  const page = await t.web("GET", "/keys", { cookie });
  assert.equal(page.status, 200);
  assert.match(page.html, /Work/);
  // an org id that is not this account's is ignored
  const other = await t.web("GET", "/keys?org=not-mine", { cookie });
  assert.equal(other.status, 200);
});
