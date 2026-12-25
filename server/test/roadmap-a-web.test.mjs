// Approval rules, the pages (migration 0009): Rules, the feedback admin (account #1 only), the
// Account page's silent-bot switch and delete, and the locked account that sees only its Account page.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";

const cookieOf = (r) => (r.setCookie ?? "").split(";")[0];
let ipN = 0;
const ip = () => ({ "x-conn-client-ip": `10.3.0.${++ipN}` });

// A second account signed in on the web (cookie) and with its master key (for the API).
async function second(t) {
  const code = (await t.cmd("POST", "/admin/invites", {})).data.code;
  const r = await t.web("POST", "/sign-up", { form: { username: "pat.b", email: "pat@example.org", password: "a fine long password", password2: "a fine long password", code }, headers: ip() });
  assert.equal(r.status, 303, r.html);
  const shown = await t.web("POST", "/keys/master/rotate", { cookie: cookieOf(r), form: { next: "welcome" } });
  const key = /id="master-key">(conn_c_[A-Za-z0-9_-]+)</.exec(shown.html)?.[1];
  return { cookie: cookieOf(shown) || cookieOf(r), key, account: t.store.accountIds().find((id) => id !== "owner"),
    cmd: (m, p, body) => t.call(m, p, { key, body }) };
}

test("the Rules page: the owner sets and deletes rules by form; the page shows only this account's rules", async () => {
  const t = await setup();
  const owner = await t.signIn();
  const page = await t.web("GET", "/rules", { cookie: owner });
  assert.equal(page.status, 200);
  assert.match(page.html, /Approval rules/);
  assert.match(page.html, /Money waits for my OK/);
  const made = await t.web("POST", "/rules", { cookie: owner, form: { kind: "money", action: "needs_owner", group: "" } });
  assert.equal(made.status, 303);
  assert.equal(made.location, "/rules");
  assert.match((await t.web("GET", "/rules", { cookie: owner })).html, /<code>money<\/code>/);
  // the other account's page does not show it
  const pat = await second(t);
  const patPage = await t.web("GET", "/rules", { cookie: pat.cookie });
  assert.equal(patPage.status, 200);
  assert.doesNotMatch(patPage.html, /<code>money<\/code>/);
  // a bad kind is refused on the page, not saved
  const bad = await t.web("POST", "/rules", { cookie: owner, form: { kind: "Money!!", action: "needs_owner" } });
  assert.equal(bad.status, 400);
  assert.match(bad.html, /kind is a short name/);
  // delete by form
  const id = (await t.cmd("GET", "/rules")).data[0].id;
  assert.equal((await t.web("POST", `/rules/${id}/delete`, { cookie: owner })).status, 303);
  assert.equal((await t.cmd("GET", "/rules")).data.length, 0);
});

test("the Rules page and the rule routes are for the owner only; a bot never reaches them", async () => {
  const t = await setup();
  const pat = await second(t);
  assert.equal((await t.web("GET", "/rules")).status, 303, "signed out: sent to the front page");
  const made = await pat.cmd("POST", "/rules", { kind: "lead", action: "auto_ok" });
  assert.equal(made.status, 200);
  assert.equal((await t.cmd("GET", "/rules")).data.length, 0, "the owner never sees the other account's rule");
});

test("the feedback admin: account #1 sees every account's feedback and sets the status; others are refused", async () => {
  const t = await setup();
  const pat = await second(t);
  const sent = (await pat.cmd("POST", "/feedback", { kind: "bug", text: "the board is slow" })).data;
  const owner = await t.signIn();
  const page = await t.web("GET", "/feedback-admin", { cookie: owner });
  assert.equal(page.status, 200);
  assert.match(page.html, /pat\.b/);
  assert.match(page.html, /the board is slow/);
  assert.match(page.html, /Feedback admin/);
  const set = await t.web("POST", `/feedback-admin/${sent.id}/status`, { cookie: owner, form: { status: "planned" } });
  assert.equal(set.status, 303);
  assert.equal((await pat.cmd("GET", "/feedback")).data.find((f) => f.id === sent.id).status, "planned");
  // the other account: refused on the page and on the save
  const patPage = await t.web("GET", "/feedback-admin", { cookie: pat.cookie });
  assert.equal(patPage.status, 403);
  assert.match(patPage.html, /Admin only/);
  assert.equal((await t.web("POST", `/feedback-admin/${sent.id}/status`, { cookie: pat.cookie, form: { status: "done" } })).status, 403);
  assert.equal((await pat.cmd("GET", "/feedback")).data.find((f) => f.id === sent.id).status, "planned", "not changed");
  // the admin's link appears in the navigation for account #1 only
  assert.match((await t.web("GET", "/rules", { cookie: owner })).html, /href="\/feedback-admin"/);
  assert.doesNotMatch((await t.web("GET", "/rules", { cookie: pat.cookie })).html, /href="\/feedback-admin"/);
});

test("the Account page: the silent-bot switch saves; account #1 is shown as undeletable", async () => {
  const t = await setup();
  const owner = await t.signIn();
  const page = await t.web("GET", "/account", { cookie: owner });
  assert.match(page.html, /Bot quiet emails/);
  assert.match(page.html, /cannot be deleted/);
  assert.equal((await t.web("POST", "/account/silent-alerts", { cookie: owner, form: {} })).status, 303, "the box unticked: off");
  assert.equal((await t.cmd("GET", "/audit?action=silent_alerts_off")).data.length, 1);
});

test("delete my account from the web: type the username, the account locks, the pages go to the Account page, cancel works", async () => {
  const t = await setup();
  const pat = await second(t);
  const wrong = await t.web("POST", "/account/delete", { cookie: pat.cookie, form: { confirm: "pat" } });
  assert.equal(wrong.status, 400);
  assert.match(wrong.html, /Type your username exactly/);
  assert.equal((await pat.cmd("GET", "/rules")).status, 200, "a refused delete locks nothing");
  const asked = await t.web("POST", "/account/delete", { cookie: pat.cookie, form: { confirm: "pat.b" } });
  assert.equal(asked.status, 303);
  assert.equal(asked.location, "/account");
  // the bot key and the API are shut
  assert.equal((await pat.cmd("GET", "/rules")).status, 423);
  // the signed-in pages go to the Account page; that page shows the deletion and the cancel
  const rules = await t.web("GET", "/rules", { cookie: pat.cookie });
  assert.equal(rules.status, 303);
  assert.equal(rules.location, "/account");
  const acct = await t.web("GET", "/account", { cookie: pat.cookie });
  assert.match(acct.html, /scheduled for deletion/);
  assert.match(acct.html, /Cancel the deletion/);
  assert.equal((await t.web("POST", "/account/delete/cancel", { cookie: pat.cookie })).status, 303);
  assert.equal((await t.web("GET", "/rules", { cookie: pat.cookie })).status, 200, "back to normal");
  assert.equal((await pat.cmd("GET", "/rules")).status, 200);
});
