// The wiki (migration 0016): pages per organization with a title, a slug and a
// Markdown body, a history of the newest 20 versions, edited by the owner on the web and by the CEO bot over
// HTTP and MCP, read by bots through their groups (or all bots), and in the export.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { renderMarkdown, slugify } from "../src/wiki.mjs";
import { unzipFiles } from "../src/zip.mjs";
import { ceoGuide } from "../src/ceo-guide.mjs";

const SOP = "# Quote follow-up\n\n1. Read the quote.\n2. Call within **2 days**.\n\n- Be kind\n- Log it in the CRM\n\nSee [the price list](https://example.com/prices).";

test("the Markdown renderer: headings, lists, bold, links and code; never raw HTML or a script link", () => {
  const h = renderMarkdown(SOP);
  assert.match(h, /<h2>Quote follow-up<\/h2>/);
  assert.match(h, /<ol><li>Read the quote\.<\/li><li>Call within <b>2 days<\/b>\.<\/li><\/ol>/);
  assert.match(h, /<ul><li>Be kind<\/li><li>Log it in the CRM<\/li><\/ul>/);
  assert.match(h, /<a href="https:\/\/example\.com\/prices" rel="noopener noreferrer">the price list<\/a>/);
  const bad = renderMarkdown('<script>alert(1)</script>\n[x](javascript:alert(1)) <img src=x onerror=alert(1)>\n```\n<b>raw</b>\n```\n`<i>`');
  assert.doesNotMatch(bad, /<script|<img|href="javascript/);
  assert.match(bad, /&lt;script&gt;/);
  assert.match(bad, /<pre><code>&lt;b&gt;raw&lt;\/b&gt;<\/code><\/pre>/);
  assert.match(bad, /<code>&lt;i&gt;<\/code>/);
  assert.equal(slugify("Quote follow-up SOP!"), "quote-follow-up-sop");
  assert.equal(slugify("Café hours"), "cafe-hours");
});

test("the CEO bot makes and edits pages over HTTP; history keeps the newest 20; a stale save is refused", async () => {
  const t = await setup();
  const made = await t.cmd("POST", "/wiki", { title: "Quote follow-up", body: SOP, all_bots: true });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  assert.equal(made.data.slug, "quote-follow-up");
  assert.equal(made.data.version, 1);
  assert.equal(made.data.created_by, "master key");
  assert.equal((await t.cmd("POST", "/wiki", { title: "Quote follow-up" })).status, 409, "same slug twice");
  const ed = await t.cmd("PUT", "/wiki/quote-follow-up", { body: SOP + "\n\nNew step.", base_version: 1 });
  assert.equal(ed.data.version, 2);
  assert.equal(ed.data.title, "Quote follow-up");
  const stale = await t.cmd("PUT", "/wiki/quote-follow-up", { body: "old copy", base_version: 1 });
  assert.equal(stale.status, 409);
  assert.match(stale.data.error, /Someone saved this page/);
  for (let i = 3; i <= 25; i++) await t.cmd("PUT", "/wiki/quote-follow-up", { body: `v${i}` });
  const h = (await t.cmd("GET", "/wiki/quote-follow-up/history")).data;
  assert.equal(h.version, 25);
  assert.equal(h.versions.length, 20);
  assert.equal(h.versions[0].version, 25);
  assert.equal(h.versions.at(-1).version, 6);
  assert.equal((await t.cmd("GET", "/wiki")).data[0].slug, "quote-follow-up");
  // PUT to a new slug makes the page.
  const put = await t.cmd("PUT", "/wiki/hours", { title: "Hours", body: "Mon-Fri" });
  assert.equal(put.data.slug, "hours");
  // Refusals: a secret, a bad slug, a group that does not exist, an empty title.
  assert.equal((await t.cmd("POST", "/wiki", { title: "Logins", body: "password: hunter2hunter2" })).status, 400);
  assert.equal((await t.cmd("POST", "/wiki", { title: "x", slug: "Bad Slug" })).status, 400);
  assert.equal((await t.cmd("POST", "/wiki", { title: "x", slug: "new" })).status, 400);
  assert.equal((await t.cmd("POST", "/wiki", { title: "x", groups: ["nope"] })).status, 400);
  assert.equal((await t.cmd("POST", "/wiki", { title: "  " })).status, 400);
  const audit = (await t.cmd("GET", "/audit?action=wiki_created")).data;
  assert.equal(audit.length, 2);
  assert.equal((await t.cmd("GET", "/audit?action=wiki_updated")).data.length, 24);
  assert.equal((await t.cmd("DELETE", "/wiki/hours")).data.deleted, "hours");
  assert.equal((await t.cmd("GET", "/wiki/hours")).status, 404);
  assert.equal((await t.cmd("GET", "/audit?action=wiki_deleted")).data.length, 1);
});

test("bots read pages through their groups or all bots; other pages look missing; bots cannot write", async () => {
  const t = await setup();
  await t.cmd("POST", "/groups", { name: "Sales" });
  const sales = await t.makeBot("Sales Bot");
  await t.cmd("PUT", `/bots/${sales.id}/groups`, { groups: ["sales"] });
  const other = await t.makeBot("Books Bot");
  await t.cmd("POST", "/wiki", { title: "Everyone", body: "For all", all_bots: true });
  await t.cmd("POST", "/wiki", { title: "Sales SOP", body: "Call back in 2 days", groups: ["sales"] });
  await t.cmd("POST", "/wiki", { title: "Owner notes", body: "Just me" });
  const mine = (await sales.req("GET", "/wiki")).data.map((p) => p.slug).sort();
  assert.deepEqual(mine, ["everyone", "sales-sop"]);
  assert.deepEqual((await other.req("GET", "/wiki")).data.map((p) => p.slug), ["everyone"]);
  assert.equal((await sales.req("GET", "/wiki/sales-sop")).data.body, "Call back in 2 days");
  assert.equal((await other.req("GET", "/wiki/sales-sop")).status, 404);
  assert.equal((await sales.req("GET", "/wiki/owner-notes")).status, 404);
  assert.equal((await sales.req("POST", "/wiki", { title: "Mine" })).status, 403);
  assert.equal((await sales.req("PUT", "/wiki/everyone", { body: "changed" })).status, 403);
  assert.equal((await sales.req("GET", "/wiki/everyone/history")).status, 403);
  // The rules page lists the pages, and a new page shared with the bot changes its rules version.
  const os1 = (await sales.req("GET", "/os")).data;
  assert.match(os1.rules, /Wiki \(the owner's SOPs/);
  assert.match(os1.rules, /sales-sop: Sales SOP/);
  assert.doesNotMatch(os1.rules, /owner-notes/);
  await t.cmd("PUT", "/wiki/owner-notes", { groups: ["sales"] });
  const ci = (await sales.checkIn()).data;
  assert.equal(ci.rules_changed, true);
  assert.notEqual(ci.rules_version, os1.rules_version);
  assert.equal((await t.cmd("GET", "/audit?action=wiki_read")).data.length, 1);
});

test("MCP: the CEO bot saves and reads pages; a bot reads only its own; org scoping holds", async () => {
  const t = await setup();
  const ceo = await t.mcp(t.commanderKey);
  const s = await ceo("conn_wiki_save", { title: "Onboarding", body: "Step 1", all_bots: true });
  assert.equal(s.refused, false, s.text);
  const s2 = await ceo("conn_wiki_save", { slug: "onboarding", body: "Step 1\nStep 2", base_version: 1 });
  assert.equal(s2.data.version, 2);
  assert.equal((await ceo("conn_wiki_history", { slug: "onboarding" })).data.versions.length, 2);
  const bot = await t.makeBot("Helper");
  const mb = await t.mcp(bot.key);
  assert.equal((await mb("conn_wiki_list")).data[0].slug, "onboarding");
  assert.equal((await mb("conn_wiki_read", { slug: "onboarding" })).data.body, "Step 1\nStep 2");
  assert.equal((await mb("conn_wiki_save", { title: "x" })).refused, true);
  // Another organization does not see it.
  const work = await t.call("GET", "/wiki/onboarding", { key: t.commanderKey, headers: { "x-conn-org": "work" } });
  assert.equal(work.status, 404);
  assert.deepEqual((await t.call("GET", "/wiki", { key: t.commanderKey, headers: { "x-conn-org": "work" } })).data, []);
  assert.equal((await ceo("conn_wiki_delete", { slug: "onboarding" })).refused, false);
  await ceo.client.close(); await mb.client.close();
});

test("the owner's web pages: the Wiki tab, a new page, edit, history, bring a version back, delete", async () => {
  const t = await setup();
  await t.cmd("POST", "/groups", { name: "Sales" });
  const cookie = await t.signIn();
  const list = await t.web("GET", "/wiki", { cookie });
  assert.equal(list.status, 200);
  assert.match(list.html, /<a href="\/wiki" aria-current="page">Wiki<\/a>/);
  assert.match(list.html, /No pages yet/);
  assert.match((await t.web("GET", "/wiki/new", { cookie })).html, /Which bots read it/);
  const made = await t.web("POST", "/wiki/new", { cookie, form: { title: "Quote follow-up", body: SOP, all_bots: "0", groups: "sales" } });
  assert.equal(made.status, 303);
  assert.equal(made.location, "/wiki/quote-follow-up");
  const pg = await t.web("GET", "/wiki/quote-follow-up", { cookie });
  assert.match(pg.html, /<h2>Quote follow-up<\/h2>/);
  assert.match(pg.html, /<span class="tag">Sales<\/span>/);
  assert.match(pg.html, /made by master key/);
  const ed = await t.web("GET", "/wiki/quote-follow-up/edit", { cookie });
  assert.match(ed.html, /name="base_version" value="1"/);
  assert.equal((await t.web("POST", "/wiki/quote-follow-up/edit", { cookie, form: { title: "Quote follow-up", body: "Shorter", all_bots: "1", base_version: "1" } })).status, 303);
  const stale = await t.web("POST", "/wiki/quote-follow-up/edit", { cookie, form: { title: "Quote follow-up", body: "Lost?", all_bots: "1", base_version: "1" } });
  assert.equal(stale.status, 409);
  assert.match(stale.html, /Someone saved this page/);
  assert.match(stale.html, /Lost\?/, "the typed text is kept on the form");
  const v1 = await t.web("GET", "/wiki/quote-follow-up?v=1", { cookie });
  assert.match(v1.html, /This is version 1/);
  assert.match(v1.html, /Call within <b>2 days<\/b>/);
  assert.equal((await t.web("POST", "/wiki/quote-follow-up/restore", { cookie, form: { version: "1" } })).status, 303);
  const now = (await t.cmd("GET", "/wiki/quote-follow-up")).data;
  assert.equal(now.version, 3);
  assert.equal(now.body, SOP);
  const bad = await t.web("POST", "/wiki/new", { cookie, form: { title: "Keys", body: ["sk", "live", "abcdefghijklmnop1234"].join("_") } });
  assert.equal(bad.status, 400);
  assert.match(bad.html, /Keep those out of the wiki/);
  const del = await t.web("POST", "/wiki/quote-follow-up/delete", { cookie });
  assert.match(del.html, /Page deleted/);
  assert.equal((await t.web("GET", "/wiki/quote-follow-up", { cookie })).status, 404);
});

test("the export has the wiki pages and their history; the CEO guide points bots at the wiki for SOPs", async () => {
  const t = await setup();
  await t.cmd("POST", "/wiki", { title: "Quote follow-up", body: SOP, all_bots: true });
  await t.cmd("PUT", "/wiki/quote-follow-up", { body: SOP + "\nMore." });
  const res = await t.http.fetch(new Request("http://conn.test/export.zip?org=overall", { headers: { authorization: `Bearer ${t.commanderKey}` } }));
  const files = unzipFiles(new Uint8Array(await res.arrayBuffer()));
  const td = new TextDecoder();
  assert.match(td.decode(files.get("overall/wiki/quote-follow-up.md")), /^# Quote follow-up\n\n# Quote follow-up/);
  assert.equal(JSON.parse(td.decode(files.get("overall/wiki/quote-follow-up.history.json"))).length, 2);
  assert.equal(JSON.parse(td.decode(files.get("overall/wiki/index.json")))[0].version, 2);
  assert.equal(JSON.parse(td.decode(files.get("manifest.json"))).counts.overall.wiki_pages, 1);
  assert.match(td.decode(files.get("README.md")), /wiki\//);
  const g = ceoGuide("https://conn.test");
  assert.match(g.split("## Learn the business")[1], /SOPs, checklists and how-tos in the wiki: conn_wiki_save/);
});
