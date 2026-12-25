// "Needs you" (migration 0016): a bot pauses a claimed task with a question for
// the owner. The task waits as waiting_on_owner, shows on the board and the Tasks page, and the owner gets an
// email (never blocking). The owner answers on the task page, with a commander key, or through the CEO bot over
// MCP. The task goes back to the same bot as claimed, with the same claim_id, and the bot sees the answer.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { BOT_ROUTES } from "../src/core.mjs";
import { ceoGuide } from "../src/ceo-guide.mjs";

async function asked(opts = {}) {
  const t = await setup(opts);
  const bot = await t.makeBot("Quote Bot");
  const made = (await t.cmd("POST", "/tasks", { to: bot.id, title: "Send the Smith quote" })).data;
  const claim = (await bot.claim()).data;
  return { t, bot, made, claim };
}

test("a bot asks: the task waits on the owner, keeps its claim, and the audit trail has the question", async () => {
  const { t, bot, made, claim } = await asked();
  const r = await bot.req("POST", `/tasks/${made.id}/ask`, { claim_id: claim.claim_id, question: "The CRM shows a login page. Can you sign in on my computer?" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.status, "waiting_on_owner");
  const task = (await t.cmd("GET", `/tasks/${made.id}`)).data;
  assert.equal(task.status, "waiting_on_owner");
  assert.equal(task.waiting_on_owner, "The CRM shows a login page. Can you sign in on my computer?");
  assert.equal(task.questions.length, 1);
  const fleet = (await t.cmd("GET", "/heartbeat")).data;
  assert.equal(fleet.needs_your_ok.questions.length, 1);
  assert.equal(fleet.needs_your_ok.questions[0].question, task.waiting_on_owner);
  const rows = (await t.cmd("GET", "/audit?action=task_asked")).data;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actor, `bot:${bot.id}`);
  assert.match(rows[0].detail, /login page/);
  // While it waits, the silent sweep leaves it alone, and the bot can take other work.
  t.minutes(60);
  await t.core.sweep();
  assert.equal((await t.cmd("GET", `/tasks/${made.id}`)).data.status, "waiting_on_owner");
  const other = (await t.cmd("POST", "/tasks", { to: bot.id, title: "Another job" })).data;
  assert.equal((await bot.claim()).data.task.id, other.id);
});

test("the board and the Tasks page show the question; the task page has the answer form", async () => {
  const { t, bot, made, claim } = await asked();
  await bot.req("POST", `/tasks/${made.id}/ask`, { claim_id: claim.claim_id, question: "Which price list: 2025 or 2026?" });
  const cookie = await t.signIn();
  const board = await t.web("GET", "/", { cookie });
  assert.match(board.html, /A bot needs you/);
  assert.match(board.html, /Which price list: 2025 or 2026\?/);
  assert.match(board.html, new RegExp(`href="/task/${made.id}"`));
  const tasks = await t.web("GET", "/task", { cookie });
  assert.match(tasks.html, /needs you/);
  assert.match(tasks.html, /Asks: Which price list/);
  const page = await t.web("GET", `/task/${made.id}`, { cookie });
  assert.match(page.html, /<h2>Needs you<\/h2>/);
  assert.match(page.html, new RegExp(`action="/task/${made.id}/answer"`));
  assert.match(page.html, /Never send a password here/);
  const live = (await t.cmd("GET", "/dashboard")).data;
  assert.equal(live.values.questions_waiting, 1);
  assert.equal(live.values.waiting_on_you, 1);
  assert.ok(live.bots.find((b) => b.id === bot.id).flagged);
});

test("the owner answers on the task page; the same bot gets it back with the same claim and finishes", async () => {
  const { t, bot, made, claim } = await asked();
  await bot.req("POST", `/tasks/${made.id}/ask`, { claim_id: claim.claim_id, question: "Which price list: 2025 or 2026?" });
  const cookie = await t.signIn();
  const ans = await t.web("POST", `/task/${made.id}/answer`, { cookie, form: { answer: "Use the 2026 list." } });
  assert.equal(ans.status, 303);
  const task = (await t.cmd("GET", `/tasks/${made.id}`)).data;
  assert.equal(task.status, "claimed");
  assert.equal(task.questions[0].answer, "Use the 2026 list.");
  assert.equal(task.questions[0].answered_by, "master key");
  // The check-in lists the answer until the bot picks it up.
  const ci = (await bot.checkIn()).data;
  assert.equal(ci.answers.length, 1);
  assert.equal(ci.answers[0].answer, "Use the 2026 list.");
  assert.equal(ci.answers[0].claim_id, claim.claim_id);
  // A claim hands the same task back first, with the same claim_id, and counts no new claim.
  await t.cmd("POST", "/tasks", { to: bot.id, title: "Queued behind it" });
  const back = (await bot.claim()).data;
  assert.equal(back.resumed, true);
  assert.equal(back.task.id, made.id);
  assert.equal(back.claim_id, claim.claim_id);
  assert.equal(back.answer, "Use the 2026 list.");
  assert.equal((await bot.checkIn()).data.answers, undefined, "picked up: the check-in stops listing it");
  const done = await bot.result(made.id, claim.claim_id, "Sent the 2026 quote.", "email id 42");
  assert.equal(done.data.status, "done");
  const answered = (await t.cmd("GET", "/audit?action=task_answered")).data;
  assert.equal(answered.length, 1);
  assert.equal(answered[0].via, "web");
  assert.match(JSON.stringify(answered[0].after), /2026 list/);
  const after = await t.web("GET", `/task/${made.id}`, { cookie });
  assert.match(after.html, /Questions and answers/);
  assert.match(after.html, /Use the 2026 list\./);
});

test("the CEO bot relays the answer over HTTP and MCP; the bot asks over MCP", async () => {
  const { t, bot, made, claim } = await asked();
  const mb = await t.mcp(bot.key);
  const q = await mb("conn_ask_owner", { task_id: made.id, claim_id: claim.claim_id, question: "Should I email the customer now or wait for Monday?" });
  assert.equal(q.refused, false, q.text);
  const ceo = await t.mcp(t.commanderKey);
  const fleet = await ceo("conn_fleet_status");
  assert.equal(fleet.data.needs_your_ok.questions[0].id, made.id);
  const a = await ceo("conn_task_answer", { task_id: made.id, answer: "Wait for Monday." });
  assert.equal(a.refused, false, a.text);
  assert.equal(a.data.status, "claimed");
  const ci = await mb("conn_check_in");
  assert.equal(ci.data.answers[0].answer, "Wait for Monday.");
  const rows = (await t.cmd("GET", "/audit?action=task_answered")).data;
  assert.equal(rows[0].via, "mcp");
  await mb.client.close(); await ceo.client.close();

  // Over HTTP with the commander key, on a second question.
  const back = (await bot.claim()).data;
  await bot.req("POST", `/tasks/${made.id}/ask`, { claim_id: back.claim_id, question: "Monday came. Send it now?" });
  const r = await t.cmd("POST", `/tasks/${made.id}/answer`, { answer: "Yes, send it." });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.questions.length, 2);
});

test("refusals: no password asks or answers, only the holder asks, only the owner's side answers, only a waiting task", async () => {
  const { t, bot, made, claim } = await asked();
  const pw = await bot.req("POST", `/tasks/${made.id}/ask`, { claim_id: claim.claim_id, question: "What is the password for the CRM?" });
  assert.equal(pw.status, 400);
  assert.match(pw.data.error, /sign in on your own computer/);
  assert.equal((await bot.req("POST", `/tasks/${made.id}/ask`, { claim_id: "wrong", question: "Which list?" })).status, 409);
  assert.equal((await bot.req("POST", `/tasks/${made.id}/ask`, { claim_id: claim.claim_id, question: "" })).status, 400);
  const other = await t.makeBot("Other Bot");
  assert.equal((await other.req("POST", `/tasks/${made.id}/ask`, { claim_id: claim.claim_id, question: "Which list?" })).status, 404);
  // Not waiting yet: nothing to answer.
  assert.equal((await t.cmd("POST", `/tasks/${made.id}/answer`, { answer: "x" })).status, 409);
  await bot.req("POST", `/tasks/${made.id}/ask`, { claim_id: claim.claim_id, question: "Which list?" });
  // A bridge key never answers.
  assert.equal((await bot.req("POST", `/tasks/${made.id}/answer`, { answer: "2026" })).status, 403);
  // An answer never carries a password or key.
  const leak = await t.cmd("POST", `/tasks/${made.id}/answer`, { answer: "password: hunter2hunter2" });
  assert.equal(leak.status, 400);
  assert.match(leak.data.error, /Never send those to a bot/);
  assert.equal((await t.cmd("POST", `/tasks/${made.id}/answer`, { answer: `use ${t.commanderKey}` })).status, 400);
  // Another organization does not see the task at all.
  assert.equal((await t.call("POST", `/tasks/${made.id}/answer`, { key: t.commanderKey, body: { answer: "2026" }, headers: { "x-conn-org": "work" } })).status, 404);
  // Still waiting after all of that, and the owner can cancel it.
  assert.equal((await t.cmd("GET", `/tasks/${made.id}`)).data.status, "waiting_on_owner");
  assert.equal((await t.cmd("POST", `/tasks/${made.id}/cancel`)).data.status, "cancelled");
});

test("an answer for a bot that is no longer active puts the task back in the queue with the answer", async () => {
  const { t, bot, made, claim } = await asked();
  await bot.req("POST", `/tasks/${made.id}/ask`, { claim_id: claim.claim_id, question: "Which list?" });
  await t.cmd("POST", `/bots/${bot.id}/revoke`);
  const r = await t.cmd("POST", `/tasks/${made.id}/answer`, { answer: "2026" });
  assert.equal(r.data.status, "queued");
  assert.match(r.data.note, /back to the queue/);
});

test("the owner gets an email with the question and the link; a failed email never blocks the question", async () => {
  const sent = [];
  const { t, bot, made, claim } = await asked({ mailSend: async (m) => { sent.push(m); } });
  await t.cmd("POST", "/owner/login", { username: "sam", password: "first password 1" });
  await t.cmd("POST", "/owner/login", { email: "owner@example.com" });
  await bot.req("POST", `/tasks/${made.id}/ask`, { claim_id: claim.claim_id, question: "Which price list: 2025 or 2026?" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "owner@example.com");
  assert.equal(sent[0].subject, "Quote Bot needs you: Send the Smith quote");
  assert.match(sent[0].text, /Which price list: 2025 or 2026\?/);
  assert.match(sent[0].text, new RegExp(`/task/${made.id}\\?org=overall`));
  assert.match(sent[0].text, /Never send a password/);
  const ok = (await t.cmd("GET", "/audit?action=ask_alert_sent")).data;
  assert.equal(ok.length, 1);
  assert.doesNotMatch(JSON.stringify(ok), /owner@example\.com/);

  const f = await asked({ mailSend: async () => { throw new Error("mail is down"); } });
  await f.t.cmd("POST", "/owner/login", { username: "sam", password: "first password 1" });
  await f.t.cmd("POST", "/owner/login", { email: "owner@example.com" });
  const r = await f.bot.req("POST", `/tasks/${f.made.id}/ask`, { claim_id: f.claim.claim_id, question: "Which list?" });
  assert.equal(r.status, 200);
  assert.equal((await f.t.cmd("GET", `/tasks/${f.made.id}`)).data.status, "waiting_on_owner");
  assert.equal((await f.t.cmd("GET", "/audit?action=ask_alert_failed")).data.length, 1);
});

test("the bot rules, the route list and the CEO guide say how to use it", async () => {
  const route = BOT_ROUTES.find((r) => r.path === "/tasks/<id>/ask");
  assert.ok(route);
  assert.match(route.limits, /Never ask for a password/);
  const { bot } = await asked();
  const os = (await bot.req("GET", "/os")).data.rules;
  assert.match(os, /Need the owner\? Ask instead of failing/);
  assert.match(os, /A login wall/);
  assert.match(os, /An unclear brief/);
  assert.match(os, /A yes before you act/);
  assert.match(os, /Never ask for a password, code or key/);
  const g = ceoGuide("https://conn.test");
  assert.match(g, /## Questions from bots/);
  assert.match(g, /conn_task_answer/);
  assert.match(g, /needs_your_ok\.questions/);
  assert.ok(g.split(/\s+/).filter(Boolean).length <= 1500);
});
