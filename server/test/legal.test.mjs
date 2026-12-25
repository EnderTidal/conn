// The Terms and Privacy pages: public, the right headings, linked from the landing and sign-up pages.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { DELETE_GRACE_MS } from "../src/site.mjs";
import { FILE_LIMITS } from "../src/core.mjs";
import { LEGAL_PAGES, LEGAL_ENTITY, LEGAL_CONTACT_EMAIL, GOVERNING_LAW } from "../src/legal-copy.mjs";
import { esc } from "../src/board-view.mjs";

const HEADINGS = {
  "/terms": ["Who we are", "Conn is in beta", "Your account and your keys", "You are in charge of your bots", "What you may not do", "Your content stays yours",
    "Other services you connect", "Ending your account", "No promises", "Limit on what we owe", "Changes to these terms", "Which law applies", "Contact"],
  "/privacy": ["What we collect, and why", "Product data is your choice", "Cookies", "Who else handles your data", "Where it is stored", "Emails we send",
    "How long we keep it", "How we protect it", "Your choices and rights", "Children", "Changes to this policy", "Contact"],
};
const linksBoth = (html) => html.includes('href="/terms"') && html.includes('href="/privacy"');

test("/terms and /privacy answer signed out, with their headings, the date and the page rules", async () => {
  const t = await setup();
  for (const [path, page] of Object.entries(LEGAL_PAGES)) {
    const r = await t.web("GET", path);
    assert.equal(r.status, 200, path);
    assert.ok(r.html.includes(`<h1>${page.title}</h1>`), path);
    for (const h of HEADINGS[path]) assert.ok(r.html.includes(`<h2>${esc(h)}</h2>`), `${path}: ${h}`);
    assert.match(r.html, /Last updated December 24, 2026\. This is a beta-period document\./);
    assert.ok(r.html.includes(LEGAL_ENTITY) && r.html.includes(`href="mailto:${LEGAL_CONTACT_EMAIL}"`));
    assert.match(r.headers.get("content-security-policy"), /style-src 'self'/);
    assert.doesNotMatch(r.html, /\sstyle=|\u2014|\*\*/, "no inline styles, em dashes or raw Markdown");
    assert.doesNotMatch(r.html, /gmail\.com/i, "no personal address");
    assert.match(r.html, /id="theme"/); assert.match(r.html, /href="\/sign-up"/);
    assert.ok(linksBoth(r.html));
  }
  assert.ok((await t.web("GET", "/terms")).html.includes(GOVERNING_LAW));
});

test("the landing and sign-up pages link to both, and the sign-up form says what you agree to", async () => {
  const t = await setup();
  assert.ok(linksBoth((await t.web("GET", "/")).html), "landing");
  const agree = /<form method="post" action="\/sign-up">(?:(?!<\/form>)[\s\S])*By creating an account you agree to the <a href="\/terms">Terms<\/a> and the <a href="\/privacy">Privacy Policy<\/a>/;
  const cookie = await t.signIn();
  assert.ok(cookie);
  assert.match((await t.web("GET", "/sign-up")).html, agree, "by invite");
  assert.equal((await t.cmd("POST", "/admin/open-signup", { open: true, slots: 1 })).status, 200);
  assert.match((await t.web("GET", "/sign-up")).html, agree, "open");
  const made = await t.web("POST", "/sign-up", { headers: { "x-conn-client-ip": "10.8.0.1" },
    form: { username: "legal.one", email: "legal@example.org", password: "a-long-password", password2: "a-long-password" } });
  assert.equal(made.status, 303);
  assert.equal((await t.web("POST", "/admin/cap", { cookie, form: { max_accounts: "5" } })).status, 303);
  assert.match((await t.web("GET", "/sign-up")).html, agree, "open spots gone, a code still works");

  // Signed in, the pages still answer, without the "Sign in" links; so do they while the account is locked.
  const own = made.setCookie.split(";")[0];
  const inside = await t.web("GET", "/terms", { cookie: own });
  assert.equal(inside.status, 200); assert.doesNotMatch(inside.html, /href="\/sign-in"/);
  assert.equal((await t.web("POST", "/account/delete", { cookie: own, form: { confirm: "legal.one" } })).status, 303);
  assert.equal((await t.web("GET", "/", { cookie: own })).location, "/account", "locked");
  assert.equal((await t.web("GET", "/privacy", { cookie: own })).status, 200);
});

test("the numbers on the pages match the code", () => {
  assert.equal(DELETE_GRACE_MS, 7 * 86_400_000); assert.match(LEGAL_PAGES["/terms"].body, /You have 7 days/);
  assert.match(LEGAL_PAGES["/privacy"].body, /you have 7 days to cancel/);
  assert.equal(FILE_LIMITS.perFile, 1_500_000); assert.equal(FILE_LIMITS.perResult, 5_000_000);
  assert.match(LEGAL_PAGES["/privacy"].body, /1\.5 MB each and 5 MB for one result/);
});
