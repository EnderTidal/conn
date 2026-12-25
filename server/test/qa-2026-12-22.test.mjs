// QA pass, Dec 22, 2026: regressions for what the top-to-bottom browser pass found.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";

async function owner() {
  const t = await setup();
  await t.store.setSetting("onboarded", "1");
  const cookie = await t.signIn();
  await t.web("POST", "/data-choice", { cookie, form: { choice: "off" } });
  return { ...t, cookie };
}

test("no page carries a style attribute: the page CSP (style-src 'self') blocks them, so they never applied", async () => {
  const t = await owner();
  const bot = await t.makeBot("Quote Bot");
  await t.cmd("POST", "/tasks", { to: bot.id, title: "With a table", brief: "x" });
  const c = await bot.claim();
  await bot.req("POST", `/tasks/${c.data.task.id}/result`, { claim_id: c.data.claim_id, result: "ok", proof: "p",
    files: [{ name: "dot.png", mime: "image/png", content_base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" }],
    table: { columns: ["a", "b"], rows: [["1", "2"]] } });
  const pages = ["/", "/start", "/task", "/task/new", `/task/${c.data.task.id}`, "/keys", "/access", "/sources", "/database", "/audit", "/rules", "/roadmap",
    "/feedback", "/guide", "/account", "/orgs", "/keep-running", "/product-data", "/admin", "/feedback-admin"];
  for (const path of pages) {
    const r = await t.web("GET", path, { cookie: t.cookie });
    assert.equal(r.status, 200, path);
    assert.doesNotMatch(r.html, /\sstyle="/, `${path} has a style attribute`);
  }
  for (const path of ["/sign-in", "/sign-up", "/sign-in/key"]) assert.doesNotMatch((await t.web("GET", path)).html, /\sstyle="/, path);
  // the classes that replaced them are in the stylesheet
  const css = await (await t.http.fetch(new Request("http://conn.test/app.css"))).text();
  for (const sel of ["label.check", "img.preview", ".row.spread", ".scroll", "input.orgname"]) assert.ok(css.includes(sel), sel);
  // phones: wide tables (Sources, Database, Audit) scroll inside their card, not the whole page
  assert.ok(css.includes("@media (max-width:760px){.card{overflow-x:auto}}"));
  const task = await t.web("GET", `/task/${c.data.task.id}`, { cookie: t.cookie });
  assert.match(task.html, /<img [^>]*class="preview"/); assert.match(task.html, /<div class="scroll"><table>/);
});

test("the tab icon answers at /favicon.svg and /favicon.ico, and every page links it", async () => {
  const t = await setup();
  for (const path of ["/favicon.svg", "/favicon.ico"]) {
    const r = await t.http.fetch(new Request("http://conn.test" + path));
    assert.equal(r.status, 200, path);
    assert.equal(r.headers.get("content-type"), "image/svg+xml");
    assert.match(await r.text(), /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
  }
  assert.match((await t.web("GET", "/")).html, /<link rel="icon" href="\/favicon.svg" type="image\/svg\+xml">/);
});

test("the New task page sets a kind, so an approval rule holds web-made work too; a next step keeps its own kind", async () => {
  const t = await owner();
  const a = await t.makeBot("Quote Bot"), b = await t.makeBot("Books Bot");
  const form = await t.web("GET", "/task/new", { cookie: t.cookie });
  assert.match(form.html, /name="kind" list="task-kinds"/); assert.match(form.html, /name="then_kind"/);
  assert.match(form.html, /<option value="money">/);
  assert.equal((await t.cmd("POST", "/rules", { kind: "money", action: "needs_owner" })).status, 200);
  const made = await t.web("POST", "/task/new", { cookie: t.cookie, form: { to: a.id, title: "Find the lead", brief: "find it", priority: "normal", kind: "Lead",
    then_to: b.id, then_title: "Refund", then_brief: "{{result}}", then_kind: "money" } });
  assert.equal(made.status, 303);
  const id = Number(made.location.split("/").pop());
  assert.equal((await t.cmd("GET", `/tasks/${id}`)).data.kind, "lead");
  const c = await a.claim();
  assert.equal((await a.req("POST", `/tasks/${id}/result`, { claim_id: c.data.claim_id, result: "lead 7", proof: "crm row 7" })).data.status, "done");
  const n = await b.claim();
  assert.equal((await t.cmd("GET", `/tasks/${n.data.task.id}`)).data.kind, "money", "the next step keeps its own kind");
  const r = await b.req("POST", `/tasks/${n.data.task.id}/result`, { claim_id: n.data.claim_id, result: "fine", proof: "ledger row 12" });
  assert.notEqual(r.data.status, "done", "money waits for the owner even with proof");
  // a bad kind is refused with the plain message, and the form keeps what was typed
  const bad = await t.web("POST", "/task/new", { cookie: t.cookie, form: { to: a.id, title: "Keep me", kind: "no spaces allowed" } });
  assert.equal(bad.status, 400); assert.match(bad.html, /kind is a short name/); assert.match(bad.html, /value="Keep me"/);
});
