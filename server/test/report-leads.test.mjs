// The free report as lead gen: the visitor leaves an email, Conn emails them the PDF,
// and the lead is stored (migration 0013). One send per email per 24 hours, a per-address limit, the opt-in box,
// the stop link, the team note, and the Leads view that only account #1 sees. Resend is stubbed: nothing leaves this machine.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { createResendSender } from "../src/mailer.mjs";
import { REPORT_PDF } from "../src/report-pdf.mjs";
import { REPORT_SUBJECT, REPORT_SENT_NOTE, REPORT_LATER_NOTE, REPORT_IP_LIMIT, UPDATES_LABEL } from "../src/site.mjs";
import { publicLanding, leadsCsv } from "../src/web.mjs";
import { LANDING } from "../src/landing-copy.mjs";
import { migrationFiles } from "../src/store-sqlite.mjs";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_KEY = ["re", "test", "key", "never", "real"].join("_"); // made up, never a real key
let ipN = 0;
const ip = () => ({ "x-conn-client-ip": `10.9.0.${++ipN}` });
const cookieOf = (r) => (r.setCookie ?? "").split(";")[0];
function resendStub({ fail = false } = {}) {
  const calls = [];
  const state = { fail };
  const fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return state.fail ? new Response(JSON.stringify({ message: "down" }), { status: 500 }) : new Response(JSON.stringify({ id: "x" }), { status: 200 });
  };
  return { calls, state, send: createResendSender({ apiKey: FAKE_KEY, fetch }), reports: () => calls.filter((c) => c.body.subject === REPORT_SUBJECT) };
}
const ask = (t, form, headers = ip()) => t.web("POST", "/request", { form: { kind: "report_request", ...form }, headers });
const unsubOf = (call) => /http:\/\/conn\.test(\/report\/unsubscribe\/conn_u_[A-Za-z0-9_-]+)/.exec(call.body.text)?.[1] ?? null;

test("migration 0013 makes report_leads, the same on self-host as on D1", () => {
  const f = migrationFiles().find((m) => m.name.startsWith("0013"));
  assert.ok(f, "0013 exists"); assert.match(f.sql, /CREATE TABLE IF NOT EXISTS report_leads/);
  for (const col of ["email", "opted_in", "created_at", "sent_at", "ip_hash"]) assert.match(f.sql, new RegExp(`\\b${col}\\b`));
});

test("the form: email only, one opt-in box unticked by default, and the plain promise under the button", () => {
  const html = publicLanding(LANDING, { cap: { full: false } });
  const form = /<form[^>]*id="get-report"[\s\S]*?<\/form>/.exec(html)?.[0];
  assert.ok(form);
  assert.match(form, /type="email" name="email"[^>]*required/);
  assert.doesNotMatch(form, /name="name"/, "no name field: the email is enough");
  const box = /<input type="checkbox" name="updates"[^>]*>/.exec(form)?.[0];
  assert.ok(box); assert.doesNotMatch(box, /checked/, "unticked by default");
  assert.ok(form.includes(UPDATES_LABEL)); assert.equal(UPDATES_LABEL, "Also send me Conn updates, a few times a year.");
  assert.match(form, /Send me the report<\/button>\s*<p class="dim small">We email you the report once\. No list unless you tick the box\. Unsubscribe any time\.<\/p>/);
  assert.match(form, /name="website"/, "the honeypot stays");
});

test("with Resend: the visitor gets the report by email, the PDF attached, links to the repo and the beta; the lead is stored", async () => {
  const r = resendStub(); const team = [];
  const dir = mkdtempSync(join(tmpdir(), "conn-leads-")), dbFile = join(dir, "conn.db");
  const t = await setup({ db: dbFile, accountMail: r.send, mailSend: async (m) => { team.push(m); }, feedbackTo: "team@example.com" });
  const res = await ask(t, { email: "Pat@Example.org", updates: "1" }, { "x-conn-client-ip": "198.51.100.20" });
  assert.equal(res.status, 200); assert.ok(res.html.includes(REPORT_SENT_NOTE), res.html.slice(0, 300));
  const sent = r.reports();
  assert.equal(sent.length, 1);
  const c = sent[0].body;
  assert.deepEqual(c.to, ["pat@example.org"]);
  assert.equal(c.from, "Conn <no-reply@mail.conningtower.app>", "the Resend sender (CONN_MAIL_FROM when set)");
  assert.equal(c.attachments.length, 1);
  assert.equal(c.attachments[0].filename, REPORT_PDF.name);
  assert.equal(c.attachments[0].content, REPORT_PDF.b64);
  const pdf = Buffer.from(c.attachments[0].content, "base64");
  assert.equal(pdf.length, REPORT_PDF.bytes); assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.match(c.text, /https:\/\/github\.com\/EnderTidal\/conn/); assert.match(c.text, /http:\/\/conn\.test\/#join/);
  assert.match(c.text, /The Conn team/); assert.ok(c.text.split("\n").length < 16, "short and plain");
  assert.ok(unsubOf(sent[0]), "opted in: the email carries a stop link");
  const leads = t.store.listLeads();
  assert.equal(leads.length, 1); assert.equal(leads[0].email, "pat@example.org"); assert.equal(leads[0].opted_in, 1); assert.equal(leads[0].sent_at, t.clock.t);
  const peek = new DatabaseSync(dbFile, { readOnly: true });
  const raw = peek.prepare("SELECT ip_hash FROM report_leads").get().ip_hash; peek.close();
  assert.match(raw, /^[0-9a-f]{64}$/, "a hash, never the address"); assert.ok(!raw.includes("198.51.100"));
  // The team note: kept, and it says whether they opted in.
  assert.equal(team.length, 1); assert.equal(team[0].to, "team@example.com");
  assert.match(team[0].raw, /Conn updates: yes, opted in/); assert.match(team[0].raw, /Report: emailed to them/);
  // The audit names the domain only.
  const audit = JSON.stringify((await t.cmd("GET", "/audit?action=report_sent")).data);
  assert.match(audit, /@example\.org/); assert.ok(!audit.includes("pat@"));
  t.store.close(); rmSync(dir, { recursive: true, force: true });
});

test("unticked: no list, no stop link, and the team note says no", async () => {
  const r = resendStub(); const team = [];
  const t = await setup({ accountMail: r.send, mailSend: async (m) => { team.push(m); }, feedbackTo: "team@example.com" });
  await ask(t, { email: "sam@example.org" });
  assert.equal(r.reports().length, 1);
  assert.equal(unsubOf(r.reports()[0]), null); assert.match(r.reports()[0].body.text, /not on any list/);
  assert.equal(t.store.listLeads()[0].opted_in, 0);
  assert.match(team[0].raw, /Conn updates: no/);
});

test("one send per email per 24 hours, whatever the case or the address it comes from; the answer never says it asked before", async () => {
  const r = resendStub();
  const t = await setup({ accountMail: r.send });
  assert.equal((await ask(t, { email: "lee@example.org" })).status, 200);
  const again = await ask(t, { email: "LEE@example.org", updates: "1" });
  assert.equal(again.status, 200); assert.ok(again.html.includes("Sent. Check your inbox"), "the same words as a real send");
  assert.equal(r.reports().length, 1, "not sent twice");
  assert.equal(t.store.listLeads().length, 1, "one row per address");
  assert.equal(t.store.listLeads()[0].opted_in, 1, "a later visit can tick the box");
  await ask(t, { email: "lee@example.org" });
  assert.equal(t.store.listLeads()[0].opted_in, 1, "an unticked box never takes it away; the stop link does");
  assert.equal((await t.cmd("GET", "/audit?action=report_repeat")).data.length, 2);
  t.minutes(23 * 60);
  await ask(t, { email: "lee@example.org" });
  assert.equal(r.reports().length, 1, "still within the day");
  t.minutes(61);
  await ask(t, { email: "lee@example.org" });
  assert.equal(r.reports().length, 2, "a day later it can go again");
});

test("per visitor address: the request limit holds, and at most 10 report requests a day", async () => {
  const r = resendStub();
  const t = await setup({ accountMail: r.send });
  const h = { "x-conn-client-ip": "203.0.113.77" };
  for (let i = 0; i < 5; i++) assert.equal((await ask(t, { email: `a${i}@example.org` }, h)).status, 200);
  assert.equal((await ask(t, { email: "a5@example.org" }, h)).status, 429, "the hourly limit on every request");
  t.minutes(61);
  for (let i = 5; i < REPORT_IP_LIMIT.max; i++) assert.equal((await ask(t, { email: `a${i}@example.org` }, h)).status, 200);
  t.minutes(61);
  const over = await ask(t, { email: "a99@example.org" }, h);
  assert.equal(over.status, 429); assert.match(over.html, /Too many report requests from here today/);
  assert.equal(r.reports().length, REPORT_IP_LIMIT.max);
  assert.ok(!t.store.listLeads().some((l) => l.email === "a99@example.org"), "a refused request stores nothing");
  assert.equal((await ask(t, { email: "a99@example.org" }, { "x-conn-client-ip": "203.0.113.78" })).status, 200, "another address is fine");
  t.minutes(24 * 60);
  assert.equal((await ask(t, { email: "a100@example.org" }, h)).status, 200, "the next day it works again");
});

test("a bad email, a filled honeypot and a cross-site post store nothing and send nothing", async () => {
  const r = resendStub();
  const t = await setup({ accountMail: r.send });
  assert.equal((await ask(t, { email: "not-an-email" })).status, 400);
  assert.equal((await ask(t, { email: "" })).status, 400);
  assert.equal((await ask(t, { email: "bot@example.org", website: "spam" })).status, 200);
  assert.equal((await ask(t, { email: "x@example.org" }, { ...ip(), origin: "https://evil.example" })).status, 403);
  assert.equal(r.calls.length, 0); assert.equal(t.store.listLeads().length, 0); assert.equal(t.store.listRequests().length, 0);
});

test("no mailer (self-host): today's behavior, the lead is still kept, and the team note says to send it by hand", async () => {
  const team = [];
  const t = await setup({ mailSend: async (m) => { team.push(m); }, feedbackTo: "team@example.com" });
  const res = await ask(t, { email: "kim@example.org", updates: "1" });
  assert.equal(res.status, 200); assert.ok(res.html.includes(REPORT_LATER_NOTE)); assert.equal(REPORT_LATER_NOTE, "Thanks. We will email the report.");
  const l = t.store.listLeads()[0];
  assert.equal(l.email, "kim@example.org"); assert.equal(l.opted_in, 1); assert.equal(l.sent_at, null);
  assert.match(team[0].raw, /no mailer here: send it by hand/);
  assert.equal(t.store.listRequests()[0].kind, "report_request");
});

test("a failed send says we will email it, gives the 24-hour claim back, and a retry sends", async () => {
  const r = resendStub({ fail: true });
  const t = await setup({ accountMail: r.send });
  const res = await ask(t, { email: "jo@example.org" });
  assert.equal(res.status, 200); assert.ok(res.html.includes(REPORT_LATER_NOTE));
  assert.equal(t.store.listLeads()[0].sent_at, null);
  assert.equal((await t.cmd("GET", "/audit?action=report_failed")).data.length, 1);
  r.state.fail = false;
  await ask(t, { email: "jo@example.org" });
  assert.equal(r.reports().length, 2); assert.equal(t.store.listLeads()[0].sent_at, t.clock.t);
});

test("the stop link: opening it changes nothing, the button stops the updates, and it works once", async () => {
  const r = resendStub();
  const t = await setup({ accountMail: r.send });
  await ask(t, { email: "max@example.org", updates: "1" });
  const link = unsubOf(r.reports()[0]);
  const look = await t.web("GET", link);
  assert.equal(look.status, 200); assert.match(look.html, /Stop the updates/);
  assert.equal(t.store.listLeads()[0].opted_in, 1, "a mail scanner opening the link changes nothing");
  assert.equal((await t.web("POST", link, { headers: { origin: "https://evil.example" } })).status, 303, "cross-site: refused");
  assert.equal(t.store.listLeads()[0].opted_in, 1);
  const done = await t.web("POST", link);
  assert.equal(done.status, 200); assert.match(done.html, /off the list/);
  assert.equal(t.store.listLeads()[0].opted_in, 0);
  assert.equal((await t.web("GET", link)).status, 410, "used up");
  assert.equal((await t.web("POST", link)).status, 410);
  assert.equal((await t.web("GET", "/report/unsubscribe/conn_u_" + "A".repeat(43))).status, 410, "a made-up token finds nothing");
});

test("Leads on the admin page: counts and a CSV, for account #1 only", async () => {
  const r = resendStub();
  const t = await setup({ accountMail: r.send, maxAccounts: 5 });
  await ask(t, { email: "one@example.org", updates: "1" });
  await ask(t, { email: "two@example.org" });
  await ask(t, { email: "=cmd|calc@example.org" });
  const cookie = await t.signIn();
  const admin = await t.web("GET", "/admin", { cookie });
  assert.equal(admin.status, 200);
  assert.match(admin.html, /Leads: 3/); assert.match(admin.html, /Opted in to updates: <b>1<\/b>/); assert.match(admin.html, /href="\/admin\/leads\.csv"/);
  const csv = await t.web("GET", "/admin/leads.csv", { cookie });
  assert.equal(csv.status, 200); assert.match(csv.headers.get("content-type"), /text\/csv/);
  const lines = csv.html.trim().split("\r\n");
  assert.equal(lines[0], "email,opted_in,first_asked,last_sent"); assert.equal(lines.length, 4);
  assert.ok(lines.some((l) => l.startsWith("one@example.org,yes,")));
  assert.ok(lines.some((l) => l.startsWith("'=cmd|calc@example.org,no,")), "no formulas in a spreadsheet");
  assert.ok(!/[0-9a-f]{64}/.test(csv.html), "the hashed address is not exported");
  assert.equal(leadsCsv([]), "email,opted_in,first_asked,last_sent\r\n");
  // Signed out: nothing.
  const out = await t.web("GET", "/admin/leads.csv");
  assert.equal(out.status, 303); assert.doesNotMatch(out.html, /example\.org/);
  // A second account: no Leads card, no CSV, and the site call refuses.
  const inv = (await t.cmd("POST", "/admin/invites", {})).data;
  const su = await t.web("POST", "/sign-up", { form: { username: "beta.two", email: "b2@example.org", password: "a fine long password", password2: "a fine long password", code: inv.code }, headers: ip() });
  assert.equal(su.status, 303);
  const bCookie = cookieOf(su);
  await t.web("POST", "/data-choice", { cookie: bCookie, form: { choice: "off" } });
  const bAdmin = await t.web("GET", "/admin", { cookie: bCookie });
  assert.equal(bAdmin.status, 303); assert.doesNotMatch(bAdmin.html, /Leads/);
  const bCsv = await t.web("GET", "/admin/leads.csv", { cookie: bCookie });
  assert.equal(bCsv.status, 303); assert.doesNotMatch(bCsv.html, /example\.org/);
  const bAccount = (await t.store.listAccounts()).find((a) => a.username === "beta.two").id;
  await assert.rejects(t.core.commander.leads({ role: "commander", account: bAccount }), /only the site admin/);
  await assert.rejects(t.core.commander.leads({ role: "bot", account: "owner" }), /only the site admin/);
  assert.equal((await t.core.commander.leads({ role: "commander", account: "owner" })).leads, 3);
});
