import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { recommendSetup } from "../src/intake.mjs";
import { loadIntake } from "../src/node.mjs";

test("intake: the question file is well formed", () => {
  const q = loadIntake();
  assert.equal(typeof q.version, "number");
  assert.deepEqual(q.groups.map((g) => g.id), ["what", "who", "research", "setup"]);
  const ids = q.groups.flatMap((g) => g.questions.map((x) => x.id));
  assert.equal(new Set(ids).size, ids.length, "question ids are unique");
  for (const g of q.groups) for (const x of g.questions) {
    assert.match(x.fact, /^[a-z][a-z0-9_]*$/); assert.ok(["public", "internal", "restricted"].includes(x.sensitivity)); assert.ok(x.text.endsWith("?") || x.text.endsWith("."));
  }
  assert.ok(q.research_guide.where_to_look.length >= 4);
});

test("intake: questions are returned through MCP, and the interview prompt is listed", async () => {
  const { mcp, commanderKey } = await setup();
  const boss = await mcp(commanderKey);
  const r = await boss("conn_intake_questions");
  assert.ok(!r.refused);
  assert.equal(r.data.groups.length, 4); assert.ok(r.data.research_guide);
  const { prompts } = await boss.client.listPrompts();
  assert.ok(prompts.some((p) => p.name === "conn_intake_interview"));
  const p = await boss.client.getPrompt({ name: "conn_intake_interview" });
  assert.match(p.messages[0].content.text, /conn_intake_answer/);
});

test("intake: answers are saved as suggested, and no bot sees them until the owner approves", async () => {
  const { core, mcp, commanderKey, makeBot } = await setup();
  const bot = await makeBot("Quote Bot", ["business_hours", "services"]);
  const boss = await mcp(commanderKey);
  const r = await boss("conn_intake_answer", { answers: [
    { question_id: "hours", answer: "Mon-Sat 7am-6pm" },
    { question_id: "services", answer: "Water heaters, drain cleaning", source: "https://example.com/services" }] });
  assert.ok(!r.refused); assert.deepEqual(r.data.saved.map((s) => s.status), ["suggested", "suggested"]);
  assert.deepEqual((await bot.checkIn()).data.facts, {});
  assert.equal((await bot.req("GET", "/facts/business_hours")).status, 403);
  const waiting = await core.owner.suggestions();
  assert.equal(waiting.length, 2); assert.equal(waiting[1].source, "https://example.com/services");
  await core.owner.approve(waiting[0].id);
  assert.deepEqual((await bot.checkIn()).data.facts, { business_hours: "Mon-Sat 7am-6pm" });
});

test("intake: a bridge key cannot read or write intake", async () => {
  const { makeBot, mcp, core } = await setup();
  const bot = await makeBot("A", ["business_hours"]);
  assert.equal((await bot.req("GET", "/intake/questions")).status, 403);
  assert.equal((await bot.req("POST", "/intake/answers", { answers: [{ question_id: "hours", answer: "x" }] })).status, 403);
  assert.equal((await bot.req("GET", "/intake/recommendation")).status, 403);
  const viaMcp = await mcp(bot.key);
  for (const [name, args] of [["conn_intake_questions", {}], ["conn_intake_answer", { answers: [{ question_id: "hours", answer: "x" }] }], ["conn_recommend_setup", {}]])
    assert.ok((await viaMcp(name, args)).refused, name);
  assert.equal((await core.owner.suggestions()).length, 0);
});

test("intake: unknown questions and secrets are refused", async () => {
  const { cmd } = await setup();
  assert.equal((await cmd("POST", "/intake/answers", { answers: [{ question_id: "nope", answer: "x" }] })).status, 400);
  assert.equal((await cmd("POST", "/intake/answers", { answers: [{ question_id: "contact", answer: "card 4111111111111111" }] })).status, 400);
});

test("intake: the recommended setup follows the answers and starts at low trust", async () => {
  const { cmd } = await setup();
  await cmd("POST", "/intake/answers", { answers: [
    { question_id: "jobs_wanted", answer: "Following up on quotes, then replying to Google reviews, and maybe social posts and invoices" },
    { question_id: "comfort", answer: "Draft things for me to send" }] });
  const r = (await cmd("GET", "/intake/recommendation")).data;
  assert.deepEqual(r.bots.map((b) => b.name), ["Quote Bot", "Review Bot", "Content Bot"]);
  assert.ok(r.bots.every((b) => b.starting_trust === "Draft"));
  assert.equal(r.account_trust, "Low"); assert.match(r.spending, /Off/);
  assert.match(r.heuristic, /v1/);
});

test("intake: with no jobs named, the default is one lead follow-up bot at Watch", () => {
  const r = recommendSetup({});
  assert.equal(r.bots.length, 1); assert.equal(r.bots[0].first_playbook, "lead-and-quote-follow-up");
  assert.equal(r.bots[0].starting_trust, "Watch");
  assert.ok(r.missing_answers.includes("ai_jobs_wanted"));
});
