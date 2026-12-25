// The Roadmap with votes, Feedback, opt-in product data and the survey.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { pagePattern } from "../src/product.mjs";
import { loadRoadmap } from "../src/node.mjs";

const DAY = 86_400_000;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString("base64");

async function signedIn(c) {
  await c.store.setSetting("onboarded", "1");
  return c.signIn();
}

test("the roadmap comes from roadmap.json: Live, Next and Later, seeded truthfully, with no business or person named", () => {
  const r = loadRoadmap();
  assert.deepEqual(r.columns.map((c) => c.id), ["live", "built", "next", "later"]);
  assert.equal(r.columns.find((c) => c.id === "built").title, "Built, deploying soon");
  const ids = (col) => r.items.filter((i) => i.column === col).map((i) => i.id);
  // The roadmap build is live (QA Dec 22): its items moved from "Built, deploying soon" to Live, and that column is empty.
  for (const id of ["approval-rules", "resource-locks", "task-chains", "owner-alerts", "usage-caps", "spend", "data-sources", "persistent-bot", "beta-accounts"]) assert.ok(ids("live").includes(id), id);
  assert.deepEqual(ids("built"), []);
  assert.ok(ids("next").includes("task-chat-logs"), "task chat logs are still proposed");
  assert.match(r.items.find((i) => i.id === "task-chat-logs").title, /proposed/);
  for (const id of ["connector-sign-in", "bigger-files"]) assert.ok(ids("later").includes(id), id);
  assert.ok(ids("live").includes("organizations") && ids("live").includes("audit-trail") && ids("live").includes("files-tables"));
  assert.equal(new Set(r.items.map((i) => i.id)).size, r.items.length);
  assert.doesNotMatch(JSON.stringify(r), /DM \d/i);
  assert.doesNotMatch(JSON.stringify(r), /\u2014/); // no em dashes
});

test("roadmap votes: one per owner, can be taken back, audited, and refused to a bridge key", async () => {
  const c = await setup();
  const bot = await c.makeBot("Quote Bot");
  const v1 = await c.cmd("POST", "/roadmap/usage-caps/vote", {});
  const v2 = await c.cmd("POST", "/roadmap/usage-caps/vote", { vote: true });
  assert.equal(v1.data.voted, true); assert.equal(v1.data.votes, 1);
  assert.equal(v2.data.votes, 1, "a second vote does not count twice");
  const r = (await c.cmd("GET", "/roadmap")).data;
  const item = r.columns.flatMap((x) => x.items).find((i) => i.id === "usage-caps");
  assert.equal(item.votes, 1); assert.equal(item.voted, true);
  assert.equal((await c.cmd("POST", "/roadmap/usage-caps/vote", {})).data.votes, 0, "flips back");
  assert.equal((await c.cmd("POST", "/roadmap/nope/vote", {})).status, 404);
  assert.equal((await bot.req("POST", "/roadmap/usage-caps/vote", {})).status, 403);
  const audit = (await c.cmd("GET", "/audit?org=owner")).data;
  assert.ok(audit.some((a) => a.action === "roadmap_voted" && a.target === "roadmap:usage-caps"));
  assert.ok(audit.some((a) => a.action === "roadmap_unvoted"));
});

test("the Roadmap page shows four columns and votes from the page", async () => {
  const c = await setup();
  const cookie = await signedIn(c);
  await c.web("POST", "/data-choice", { cookie, form: { choice: "off" } });
  const page = await c.web("GET", "/roadmap", { cookie });
  assert.equal(page.status, 200);
  for (const t of ["Live", "Next", "Later", "Per-bot usage caps"]) assert.ok(page.html.includes(t), t);
  assert.ok(!page.html.includes("Built, deploying soon"), "an empty Built column is not shown");
  assert.ok(page.html.includes('href="/roadmap"') && page.html.includes('class="foot"') && page.html.includes('href="/feedback"'), "nav and footer links");
  const voted = await c.web("POST", "/roadmap/task-chat-logs/vote", { cookie });
  assert.equal(voted.status, 303);
  assert.ok((await c.web("GET", "/roadmap", { cookie })).html.includes("Voted (undo)"));
});

test("feedback: kinds, 2,000 characters, rating 1 to 5, roadmap link, stored with status new, audited without the words", async () => {
  const c = await setup();
  const ok = await c.cmd("POST", "/feedback", { kind: "idea", text: "A weekly email summary, please.", rating: 4, roadmap_item: "usage-caps" });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.status, "new"); assert.equal(ok.data.rating, 4); assert.equal(ok.data.roadmap_item, "usage-caps");
  assert.equal((await c.cmd("POST", "/feedback", { kind: "rant", text: "x" })).status, 400);
  assert.equal((await c.cmd("POST", "/feedback", { kind: "bug", text: "x".repeat(2001) })).status, 400);
  assert.equal((await c.cmd("POST", "/feedback", { kind: "bug", text: "ok", rating: 6 })).status, 400);
  assert.equal((await c.cmd("POST", "/feedback", { kind: "bug", text: "" })).status, 400);
  assert.equal((await c.cmd("POST", "/feedback", { kind: "bug", text: "ok", roadmap_item: "nope" })).status, 404);
  assert.equal((await c.cmd("POST", "/feedback", { kind: "bug", text: "x".repeat(2000) })).status, 200);
  const mine = (await c.cmd("GET", "/feedback")).data;
  assert.equal(mine.length, 2);
  const audit = (await c.cmd("GET", "/audit?org=owner&action=feedback_submitted")).data;
  assert.equal(audit.length, 2);
  assert.doesNotMatch(JSON.stringify(audit), /weekly email/, "the audit row never holds the words");
  // The Conn team sets the status; the owner sees it.
  const set = await c.core.product.setFeedbackStatus(ok.data.id, "planned");
  assert.equal(set.status, "planned");
  await assert.rejects(c.core.product.setFeedbackStatus(ok.data.id, "maybe"), /status must be/);
  assert.ok((await c.cmd("GET", "/feedback")).data.some((f) => f.id === ok.data.id && f.status === "planned"));
  assert.ok((await c.cmd("GET", "/audit?org=owner&action=feedback_status_set")).data.length === 1);
});

test("feedback from the page with a screenshot, which only the signed-in owner can open; too big or not an image is refused", async () => {
  const c = await setup();
  const cookie = await signedIn(c);
  await c.web("POST", "/data-choice", { cookie, form: { choice: "off" } });
  const send = async (file, name = "shot.png", type = "image/png") => {
    const fd = new FormData();
    fd.set("kind", "bug"); fd.set("text", "The board froze."); fd.set("rating", "2");
    if (file) fd.set("screenshot", new File([file], name, { type }));
    const res = await c.http.fetch(new Request("http://conn.test/feedback", { method: "POST", headers: { cookie }, body: fd }));
    return { status: res.status, html: await res.text() };
  };
  const good = await send(Buffer.from(PNG, "base64"));
  assert.equal(good.status, 200); assert.ok(good.html.includes("Thanks. We got it."));
  const [fb] = (await c.cmd("GET", "/feedback")).data;
  assert.equal(fb.screenshot.mime, "image/png");
  const view = await c.web("GET", `/feedback/${fb.id}/screenshot/${fb.screenshot.id}`, { cookie });
  assert.equal(view.status, 200); assert.equal(view.headers.get("content-type"), "image/png");
  const byKey = await c.web("GET", `/feedback/${fb.id}/screenshot/${fb.screenshot.id}`, { headers: { authorization: `Bearer ${c.commanderKey}` } });
  assert.equal(byKey.status, 403, "no key opens a screenshot");
  assert.equal((await c.web("GET", `/feedback/${fb.id}/screenshot/${fb.screenshot.id}`)).status, 303, "signed out goes to sign-in");
  const big = await send(Buffer.concat([Buffer.from(PNG, "base64"), Buffer.alloc(1_600_000)]));
  assert.equal(big.status, 413); assert.match(big.html, /1\.6 MB.*1\.5 MB/);
  const txt = await send(Buffer.from("hello"), "notes.txt", "text/plain");
  assert.equal(txt.status, 415);
  const page = await c.web("GET", "/feedback", { cookie });
  assert.ok(page.html.includes("The board froze.") && page.html.includes("Screenshot") && page.html.includes(">new<"));
});

test("feedback is emailed to CONN_FEEDBACK_TO when a mailer is there, and the send is audited", async () => {
  const sent = [];
  const c = await setup({ mailSend: async (m) => { sent.push(m); }, feedbackTo: "team@example.test" });
  await c.cmd("POST", "/feedback", { kind: "praise", text: "Love the gears.", rating: 5 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "team@example.test");
  assert.match(sent[0].raw, /Love the gears\./); assert.match(sent[0].raw, /rating 5 of 5/);
  assert.ok((await c.cmd("GET", "/audit?org=owner&action=feedback_emailed")).data.length === 1);
  const none = [];
  const c2 = await setup({ mailSend: async (m) => { none.push(m); } }); // no feedback address: stored only
  assert.equal((await c2.cmd("POST", "/feedback", { kind: "idea", text: "x" })).status, 200);
  assert.equal(none.length, 0);
});

test("MCP: conn_feedback_submit and conn_roadmap_read for the owner's AI; a bridge key is refused", async () => {
  const c = await setup();
  const bot = await c.makeBot("Quote Bot");
  const boss = await c.mcp(c.commanderKey);
  const r = (await boss("conn_roadmap_read")).data;
  assert.equal(r.columns.length, 4);
  const f = (await boss("conn_feedback_submit", { kind: "idea", text: "Usage caps soon please.", rating: 5, roadmap_item: "usage-caps" })).data;
  assert.equal(f.status, "new");
  await boss.client.close();
  const worker = await c.mcp(bot.key);
  assert.ok((await worker("conn_feedback_submit", { kind: "idea", text: "sneaky" })).refused);
  await worker.client.close();
  const row = (await c.cmd("GET", "/audit?org=owner&action=feedback_submitted")).data[0];
  assert.equal(row.via, "mcp");
});

test("product data: the one-time choice screen after sign-in, default off, nothing counted while off", async () => {
  const c = await setup();
  const cookie = await signedIn(c);
  const toChoice = await c.web("GET", "/", { cookie });
  assert.equal(toChoice.status, 303); assert.equal(toChoice.location, "/data-choice");
  const screen = await c.web("GET", "/data-choice", { cookie });
  for (const words of ["We never sell your data.", "We never use sensitive data.", "Identifiers are scrubbed first.", "how the app is used", "under Account"]) assert.ok(screen.html.includes(words), words);
  assert.match(screen.html, /value="off" checked/, "off is the default");
  await c.web("POST", "/data-choice", { cookie, form: { choice: "off" } });
  assert.equal((await c.web("GET", "/", { cookie })).status, 200, "asked once");
  await c.web("GET", "/keys", { cookie });
  assert.equal((await c.core.product.collected()).length, 0, "nothing counted while off");
  const audit = (await c.cmd("GET", "/audit?org=owner&action=product_data_kept_off")).data;
  assert.equal(audit.length, 1);
});

test("product data on: counts only (page patterns, action names, errors), shown row for row; off deletes them", async () => {
  const c = await setup();
  const cookie = await signedIn(c);
  await c.web("POST", "/data-choice", { cookie, form: { choice: "on" } });
  const bot = await c.makeBot("Quote Bot");
  const t = (await c.cmd("POST", "/tasks", { to: "quote-bot", title: "Call Mrs Smith at 555-0100", brief: "secret brief text" })).data;
  await c.web("GET", `/task/${t.id}`, { cookie });
  await c.web("GET", "/keys", { cookie });
  await c.cmd("GET", "/tasks/99999"); // an error: api 404
  await bot.req("GET", "/facts/not_mine"); // api 403
  const rows = await c.core.product.collected();
  const has = (kind, name) => rows.some((r) => r.kind === kind && r.name === name);
  assert.ok(has("page", "/task/:id"), JSON.stringify(rows));
  assert.ok(has("page", "/keys"));
  assert.ok(has("feature", "task_assigned") && has("feature", "bot_created"));
  assert.ok(has("error", "api 404") && has("error", "api 403"));
  const all = JSON.stringify(rows);
  for (const leak of ["Smith", "555", "secret brief", "quote-bot", "Quote Bot", c.commanderKey, String(t.id) + '"']) assert.ok(!all.includes(leak), `no ${leak}`);
  assert.deepEqual(Object.keys(rows[0]).sort(), ["day", "kind", "n", "name"]);
  const view = await c.web("GET", "/product-data", { cookie });
  assert.ok(view.html.includes("/task/:id") && view.html.includes("task_assigned") && view.html.includes("Product data is <b>on</b>"));
  await c.web("POST", "/account/product-data", { cookie, form: { choice: "off", next: "/account" } });
  assert.equal((await c.core.product.collected()).length, 0, "turning it off deletes the counts");
  const audit = (await c.cmd("GET", "/audit?org=owner")).data.map((a) => a.action);
  assert.ok(audit.includes("product_data_on") && audit.includes("product_data_off"));
});

test("page patterns scrub ids and names", () => {
  assert.equal(pagePattern("/task/42"), "/task/:id");
  assert.equal(pagePattern("/task/42/files/7"), "/task/:id");
  assert.equal(pagePattern("/access/front-desk"), "/access/:group");
  assert.equal(pagePattern("/guide/3"), "/guide/:n");
  assert.equal(pagePattern("/setup/conn_s_abcdefghijklmnopqrstuv"), "other");
  assert.equal(pagePattern("/"), "/");
});

test("the survey: due 30 days after the choice, skippable, at most once every 30 days, saved as feedback of kind survey", async () => {
  const c = await setup();
  let cookie = await signedIn(c);
  await c.web("POST", "/data-choice", { cookie, form: { choice: "off" } });
  assert.ok(!(await c.web("GET", "/", { cookie })).html.includes('id="survey"'), "not on day one");
  const later = async (days) => { c.minutes(days * 24 * 60); cookie = await c.signIn(); }; // a session lasts 12 hours
  await later(30);
  const board = await c.web("GET", "/", { cookie });
  assert.ok(board.html.includes('id="survey"') && board.html.includes("What would you like to see?"));
  await c.web("POST", "/survey/skip", { cookie });
  assert.ok(!(await c.web("GET", "/", { cookie })).html.includes('id="survey"'), "skipped: gone");
  await later(29);
  assert.ok(!(await c.web("GET", "/", { cookie })).html.includes('id="survey"'), "not before 30 days");
  await later(1);
  assert.ok((await c.web("GET", "/", { cookie })).html.includes('id="survey"'), "back after 30 days");
  const ans = await c.web("POST", "/survey", { cookie, form: { rating: "4", text: "Usage caps." } });
  assert.equal(ans.status, 303);
  const [fb] = (await c.cmd("GET", "/feedback")).data;
  assert.equal(fb.kind, "survey"); assert.equal(fb.rating, 4); assert.equal(fb.text, "Usage caps.");
  assert.ok(!(await c.web("GET", "/", { cookie })).html.includes('id="survey"'));
  const audit = (await c.cmd("GET", "/audit?org=owner")).data.map((a) => a.action);
  assert.ok(audit.includes("survey_skipped") && audit.includes("survey_answered"));
});
