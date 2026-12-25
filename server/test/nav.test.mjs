// The signed-in nav, option C: the top row holds the help and account menus; one row of tabs under it with
// Board, Tasks, Bots, Business info and Settings. Rules, Groups, Sources and Audit are Settings sub-tabs.
// Every old page is still linked, by its same URL. One nav for every screen size: no separate phone menu.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";

const OLD_LINKS = ["/orgs", "/", "/task", "/keys", "/access", "/sources", "/database", "/audit", "/rules", "/roadmap", "/feedback", "/guide", "/account", "/admin", "/feedback-admin"];
const header = (html) => /<header class="top">[^]*?<\/header>/.exec(html)?.[0] ?? "";
const hrefs = (html) => [...html.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]);
const cookieOf = (r) => (r.setCookie ?? "").split(";")[0];

test("the signed-in nav (option C): its tabs and menus, the current page, and every old link", async () => {
  const t = await setup();
  const cookie = await t.signIn();
  const page = await t.web("GET", "/", { cookie });
  assert.equal(page.status, 200);
  const head = header(page.html);
  assert.ok(head);
  assert.doesNotMatch(page.html, /mnav/, "no separate phone menu");
  const main = /<nav class="tabs" aria-label="Main">([^]*?)<\/nav>/.exec(head)?.[1] ?? "";
  assert.deepEqual([...main.matchAll(/<a href="([^"]+)"[^>]*>([^<]+)</g)].map((m) => [m[1], m[2]]),
    [["/", "Board"], ["/task", "Tasks"], ["/keys", "Bots"], ["/database", "Business info"], ["/wiki", "Wiki"], ["/rules", "Settings"]]);
  assert.doesNotMatch(main, /<details/, "no dropdown for the main sections");
  assert.match(main, /<a href="\/rules" class="end">Settings<\/a>/, "Settings sits at the far end");
  // The "?" help menu: Guide, Roadmap, Feedback. The account menu: Account, All orgs, Admin, Feedback admin.
  const help = /<details class="menu help[^"]*"><summary aria-label="Help">\?<\/summary>([^]*?)<\/details>/.exec(head)?.[1] ?? "";
  assert.deepEqual(hrefs(help), ["/guide", "/roadmap", "/feedback"]);
  const acct = /<details class="menu acct[^"]*">([^]*?)<\/details>/.exec(head)?.[1] ?? "";
  assert.deepEqual(hrefs(acct), ["/account", "/orgs", "/admin", "/feedback-admin"]);
  assert.doesNotMatch(page.html, /aria-label="Settings"/, "no Settings sub-tabs off the Settings pages");
  // Settings pages: Settings is marked, with its own sub-tabs.
  const rules = (await t.web("GET", "/rules", { cookie })).html;
  assert.match(header(rules), /<a href="\/rules"( class="end")? aria-current="true">Settings<\/a>/);
  const sub = /<nav class="tabs sub" aria-label="Settings">([^]*?)<\/nav>/.exec(rules)?.[1] ?? "";
  assert.deepEqual(hrefs(sub), ["/rules", "/access", "/sources", "/audit"]);
  assert.match(sub, /<a href="\/rules" aria-current="page">Rules<\/a>/);
  for (const p of ["/access", "/sources", "/audit"]) {
    const html = (await t.web("GET", p, { cookie })).html;
    assert.match(html, new RegExp(`<nav class="tabs sub" aria-label="Settings">[^]*?<a href="${p}" aria-current="page">`), p);
    assert.match(header(html), /aria-current="true">Settings</, p);
  }
  assert.ok(OLD_LINKS.every((h) => hrefs(head).includes(h) || hrefs(sub).includes(h)), "every old link is in the header or the Settings tabs");
  assert.match(header((await t.web("GET", "/keys", { cookie })).html), /<a href="\/keys" aria-current="page">Bots<\/a>/);
  assert.match(header((await t.web("GET", "/guide", { cookie })).html), /<details class="menu help here">/);
  // The account menu keeps the Day/Night toggle and Sign out (a POST form).
  assert.match(head, /id="theme"/);
  assert.match(head, /<form method="post" action="\/sign-out"><button type="submit">Sign out<\/button><\/form>/);
  assert.match((await t.web("GET", "/account", { cookie })).html, /<details class="menu acct here">/);
  // Labels only: the pages keep their URLs, with the new names as titles.
  assert.match((await t.web("GET", "/keys", { cookie })).html, /<title>Bots · Conn<\/title>/);
  assert.match((await t.web("GET", "/database", { cookie })).html, /<title>Business info · Conn<\/title>/);
});

test("the org switcher shows only with more than one organization; signed-out nav stays as it was", async () => {
  const t = await setup();
  const cookie = await t.signIn();
  assert.ok((await t.store.listOrgs()).length > 1);
  assert.match((await t.web("GET", "/", { cookie })).html, /class="orgswitch"/);
  const out = await t.web("GET", "/");
  assert.match(out.html, /<nav><a href="\/sign-in">Sign in<\/a><a href="\/sign-up">Join the beta<\/a><button id="theme"/);
  assert.doesNotMatch(out.html, /class="menu|class="tabs/);
});

test("a second account (not the admin, one organization): no Admin, no Feedback admin, no org switcher", async () => {
  const t = await setup();
  const code = (await t.cmd("POST", "/admin/invites", {})).data.code;
  const r = await t.web("POST", "/sign-up", { form: { username: "pat.b", email: "pat@example.org", password: "a fine long password", password2: "a fine long password", code }, headers: { "x-conn-client-ip": "10.9.0.1" } });
  assert.equal(r.status, 303, r.html);
  const page = await t.web("GET", "/account", { cookie: cookieOf(r) });
  const acct = /<details class="menu acct[^"]*">([^]*?)<\/details>/.exec(page.html)?.[1] ?? "";
  assert.match(acct, /<span class="uname">pat\.b<\/span>/);
  assert.deepEqual(hrefs(acct), ["/account", "/orgs"]);
  const id = t.store.accountIds().find((a) => a !== "owner");
  assert.equal((await t.store.forAccount(id).listOrgs()).length, 1);
  assert.doesNotMatch(page.html, /class="orgswitch"/);
});
