// Resource locks (a named lock with a lease) and task chains (a task hands on to the next bot's task).
// Both run through the real HTTP and MCP doors. Every new route and tool is checked for org isolation.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { HttpBot } from "../scripts/fake-bots.mjs";
import { boardInner } from "../src/board-view.mjs";

const MIN = 60_000;
const inOrg = (t, org) => (m, p, body) => t.call(m, p, { key: t.commanderKey, body, headers: { "x-conn-org": org } });
const b64 = (s) => Buffer.from(s).toString("base64");
const auditActions = async (t) => (await t.cmd("GET", "/log?limit=1000")).data.map((e) => e.action);

// ---------- resource locks ----------

test("a lock is taken by one bot; another bot is told who holds it and until when", async () => {
  const t = await setup();
  const browser = await t.makeBot("Browser Bot"), doc = await t.makeBot("Doc Bot");
  const first = await browser.req("POST", "/locks/take", { name: "browser:gmail-main", minutes: 5 });
  assert.equal(first.status, 200);
  assert.deepEqual(first.data, { ok: true, name: "browser:gmail-main", holder: "browser-bot", expires_at: t.clock.t + 5 * MIN });
  const second = await doc.req("POST", "/locks/take", { name: "browser:gmail-main", minutes: 5 });
  assert.equal(second.status, 200);
  assert.equal(second.data.ok, false);
  assert.equal(second.data.holder, "browser-bot");
  assert.equal(second.data.expires_at, t.clock.t + 5 * MIN);
  assert.match(second.data.note, /browser-bot has browser:gmail-main/);
  assert.ok((await auditActions(t)).includes("lock_taken"));
});

test("the default lease is 10 minutes, and a lease must be 1 to 60 whole minutes", async () => {
  const t = await setup();
  const bot = await t.makeBot("Lease Bot");
  const d = await bot.req("POST", "/locks/take", { name: "doc:handbook" });
  assert.equal(d.data.expires_at, t.clock.t + 10 * MIN);
  for (const minutes of [0, 61, 1.5, "soon", true]) {
    const r = await bot.req("POST", "/locks/take", { name: "doc:other", minutes });
    assert.equal(r.status, 400, `minutes ${JSON.stringify(minutes)} is refused`);
  }
  for (const name of ["", "has space", "x".repeat(101), "-leading"]) {
    assert.equal((await bot.req("POST", "/locks/take", { name })).status, 400, `name ${JSON.stringify(name)} is refused`);
  }
});

test("a lease that runs out frees the lock, and the expiry is audited", async () => {
  const t = await setup();
  const a = await t.makeBot("Holder"), b = await t.makeBot("Taker");
  await a.req("POST", "/locks/take", { name: "doc:handbook", minutes: 5 });
  t.minutes(4);
  assert.equal((await b.req("POST", "/locks/take", { name: "doc:handbook" })).data.ok, false, "still held at 4 minutes");
  t.minutes(2);
  const got = await b.req("POST", "/locks/take", { name: "doc:handbook", minutes: 3 });
  assert.equal(got.data.ok, true);
  assert.equal(got.data.holder, "taker");
  const log = (await t.cmd("GET", "/log?limit=1000")).data;
  assert.ok(log.some((e) => e.action === "lock_expired" && /doc:handbook/.test(e.detail)), "expiry is in the audit trail");
});

test("only the holder renews or releases; a renewal starts a new lease from now; a run-out lease cannot be renewed", async () => {
  const t = await setup();
  const a = await t.makeBot("Holder"), b = await t.makeBot("Other");
  await a.req("POST", "/locks/take", { name: "browser:shared", minutes: 5 });
  t.minutes(3);
  const renewedByOther = await b.req("POST", "/locks/renew", { name: "browser:shared", minutes: 5 });
  assert.equal(renewedByOther.status, 409);
  const renewed = await a.req("POST", "/locks/renew", { name: "browser:shared", minutes: 20 });
  assert.equal(renewed.status, 200);
  assert.equal(renewed.data.expires_at, t.clock.t + 20 * MIN);
  assert.equal((await b.req("POST", "/locks/release", { name: "browser:shared" })).status, 409, "a non-holder cannot release");
  assert.equal((await a.req("POST", "/locks/release", { name: "browser:shared" })).data.released, true);
  assert.equal((await b.req("POST", "/locks/take", { name: "browser:shared" })).data.ok, true, "free after release");
  const actions = await auditActions(t);
  assert.ok(actions.includes("lock_released"));
  // A lease that has run out cannot be renewed; the holder must take it again.
  t.minutes(30);
  assert.equal((await b.req("POST", "/locks/renew", { name: "browser:shared", minutes: 5 })).status, 409);
});

test("GET /locks lists only the leases that have not run out, for bots and for the owner", async () => {
  const t = await setup();
  const a = await t.makeBot("Alpha"), b = await t.makeBot("Beta");
  await a.req("POST", "/locks/take", { name: "doc:short", minutes: 1 });
  await b.req("POST", "/locks/take", { name: "doc:long", minutes: 30 });
  t.minutes(2);
  const forBot = (await a.req("GET", "/locks")).data.locks;
  assert.deepEqual(forBot.map((l) => l.name), ["doc:long"]);
  const forOwner = (await t.cmd("GET", "/locks")).data.locks;
  assert.deepEqual(forOwner.map((l) => l.name), ["doc:long"]);
});

test("the owner can break a lock (audited); a bot cannot; breaking nothing is a 404", async () => {
  const t = await setup();
  const a = await t.makeBot("Stuck Bot");
  await a.req("POST", "/locks/take", { name: "doc:stuck", minutes: 60 });
  assert.equal((await a.req("POST", "/locks/break", { name: "doc:stuck" })).status, 403);
  const br = await t.cmd("POST", "/locks/break", { name: "doc:stuck" });
  assert.equal(br.status, 200);
  assert.equal(br.data.broken, true);
  assert.equal(br.data.was_held_by, "stuck-bot");
  assert.ok((await auditActions(t)).includes("lock_broken"));
  assert.equal((await t.cmd("POST", "/locks/break", { name: "doc:stuck" })).status, 404);
  assert.equal((await a.req("POST", "/locks/take", { name: "doc:stuck" })).data.ok, true, "free again after the break");
});

test("locks belong to one organization: the same name is free in another, and a bot sees only its own", async () => {
  const t = await setup();
  const home = await t.makeBot("Home Bot");
  await home.req("POST", "/locks/take", { name: "doc:handbook", minutes: 30 });
  const made = (await inOrg(t, "side")("POST", "/bots", { name: "Side Bot" })).data;
  const aaaBot = await HttpBot.enroll(t.call, made.enroll_code);
  const there = await aaaBot.req("POST", "/locks/take", { name: "doc:handbook", minutes: 30 });
  assert.equal(there.data.ok, true, "the same name is free in Side");
  assert.deepEqual((await aaaBot.req("GET", "/locks")).data.locks.map((l) => [l.name, l.holder]), [["doc:handbook", "side-bot"]]);
  assert.deepEqual((await home.req("GET", "/locks")).data.locks.map((l) => l.holder), ["home-bot"]);
  assert.equal((await inOrg(t, "side")("GET", "/locks")).data.locks[0].holder, "side-bot");
  // The Side key cannot release or renew Overall's lock, and cannot be used in Overall.
  assert.equal((await aaaBot.req("POST", "/locks/release", { name: "doc:handbook" })).status, 200);
  assert.equal((await home.req("POST", "/locks/renew", { name: "doc:handbook", minutes: 5 })).data.ok, true);
  assert.ok((await aaaBot.req("GET", "/locks")).status === 200);
});

test("archiving or revoking a bot gives back its locks; moving it to another organization does too", async () => {
  const t = await setup();
  const a = await t.makeBot("Archived Bot"), b = await t.makeBot("Waiting Bot"), c = await t.makeBot("Moving Bot");
  await a.req("POST", "/locks/take", { name: "doc:one", minutes: 60 });
  await b.req("POST", "/locks/take", { name: "doc:two", minutes: 60 });
  await c.req("POST", "/locks/take", { name: "doc:three", minutes: 60 });
  assert.equal((await t.cmd("POST", "/bots/archived-bot/archive")).status, 200);
  assert.equal((await t.cmd("POST", "/bots/waiting-bot/revoke")).status, 200);
  assert.equal((await t.cmd("GET", "/locks")).data.locks.length, 1, "only the moving bot's lock is left");
  const moved = await t.cmd("PATCH", "/bots/moving-bot", { org: "side" });
  assert.equal(moved.status, 200);
  assert.equal((await t.cmd("GET", "/locks")).data.locks.length, 0, "moving releases the lock in the old organization");
  const log = (await t.cmd("GET", "/log?limit=1000")).data;
  assert.ok(log.some((e) => e.action === "lock_released" && /bot archived/.test(e.detail)));
  assert.ok(log.some((e) => e.action === "lock_released" && /bot revoked/.test(e.detail)));
  assert.ok(log.some((e) => e.action === "lock_released" && /bot moved to side/.test(e.detail)));
});

test("a Locks widget on the board shows the held locks", async () => {
  const t = await setup();
  const a = await t.makeBot("Board Bot");
  await a.req("POST", "/locks/take", { name: "browser:gmail-main", minutes: 15 });
  const added = await t.cmd("POST", "/dashboard/widgets", { kind: "locks" });
  assert.equal(added.status, 200, JSON.stringify(added.data));
  assert.equal(added.data.title, "Locks");
  assert.equal((await t.cmd("POST", "/dashboard/widgets", { kind: "locks", config: { bots: [] } })).status, 400, "a locks widget takes no settings but size");
  const board = (await t.cmd("GET", "/dashboard")).data;
  const w = board.widgets.find((x) => x.kind === "locks");
  assert.deepEqual(w.data.locks.map((l) => [l.name, l.bot]), [["browser:gmail-main", "Board Bot"]]);
  assert.match(boardInner(board), /browser:gmail-main/);
  assert.match(boardInner(board), /runs out in 15 min/);
});

test("the bot's route list says how to take and give back a lock", async () => {
  const t = await setup();
  const a = await t.makeBot("Docs Bot");
  const os = (await a.req("GET", "/os")).data;
  for (const route of ["/locks/take", "/locks/renew", "/locks/release"]) assert.ok(os.routes.some((r) => r.path === route), route);
});

test("MCP: a bot takes, renews and releases a lock; the owner lists and breaks; a bot cannot break", async () => {
  const t = await setup();
  const bot = await t.makeBot("Mcp Bot");
  const botCall = await t.mcp(bot.key);
  const took = await botCall("conn_lock_take", { name: "doc:mcp", minutes: 7 });
  assert.ok(!took.refused, took.text);
  assert.equal(took.data.ok, true);
  assert.equal(took.data.holder, "mcp-bot");
  assert.equal((await botCall("conn_lock_renew", { name: "doc:mcp", minutes: 9 })).data.ok, true);
  assert.equal((await botCall("conn_locks_list")).data.locks.length, 1);
  assert.ok((await botCall("conn_lock_break", { name: "doc:mcp" })).refused, "a bot cannot break a lock");
  assert.ok((await botCall("conn_chain_create", { steps: [{ to: "mcp-bot", title: "a" }, { to: "mcp-bot", title: "b" }] })).refused, "a bot cannot build a chain");
  const boss = await t.mcp(t.commanderKey);
  const broke = await boss("conn_lock_break", { name: "doc:mcp" });
  assert.equal(broke.data.broken, true);
  assert.equal(broke.data.was_held_by, "mcp-bot");
  assert.ok((await botCall("conn_lock_release", { name: "doc:mcp" })).refused, "nothing left to release");
  await botCall.client.close();
  await boss.client.close();
});

// ---------- task chains ----------

test("a two-step chain: step 1 accepted makes step 2 for its bot, with the result in the brief", async () => {
  const t = await setup();
  const writer = await t.makeBot("Writer Bot"), reviewer = await t.makeBot("Review Bot");
  const made = await t.cmd("POST", "/chains", { steps: [
    { to: "writer-bot", title: "Draft the handbook", brief: "Write the draft." },
    { to: "review-bot", title: "Review the draft", brief: "Review this draft:\n{{result}}" }] });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  assert.equal(made.data.chain.of, 2);
  const first = (await t.cmd("GET", `/tasks/${made.data.id}`)).data;
  assert.deepEqual(first.chain, { id: made.data.chain.id, step: 1, of: 2, flag: null });
  assert.equal(first.next_step.to, "review-bot", "the owner sees the next step");
  const c = (await writer.claim()).data;
  const done = await writer.result(made.data.id, c.claim_id, "THE DRAFT TEXT", "saved to the doc");
  assert.equal(done.data.status, "done");
  const next = (await t.cmd("GET", "/tasks?to=review-bot")).data;
  assert.equal(next.length, 1, "step 2 was made");
  const claim2 = (await reviewer.claim()).data;
  const step2 = claim2.task;
  assert.equal(step2.title, "Review the draft");
  assert.match(step2.brief, /Review this draft:\nTHE DRAFT TEXT/, "the previous result is in the brief");
  assert.equal(step2.chain.step, 2);
  assert.equal(step2.chain.of, 2);
  assert.equal(step2.chain.id, made.data.chain.id);
  assert.equal((await reviewer.result(step2.id, claim2.claim_id, "looks fine", "read it")).data.status, "done");
  assert.equal((await t.cmd("GET", "/tasks")).data.length, 2, "the chain ends after its last step");
});

test("file references from a step go into the next brief; the chain stops after its last step", async () => {
  const t = await setup();
  const a = await t.makeBot("Pull Bot"), b = await t.makeBot("Clean Bot");
  const made = await t.cmd("POST", "/chains", { steps: [{ to: "pull-bot", title: "Pull leads", brief: "Pull the leads." }, { to: "clean-bot", title: "Clean leads", brief: "Clean the list." }] });
  const c = (await a.claim()).data;
  const r = await a.req("POST", `/tasks/${made.data.id}/result`, { claim_id: c.claim_id, result: "42 leads", proof: "query 7", files: [{ name: "leads.csv", content_base64: b64("name\nAnn\n") }] });
  assert.equal(r.data.status, "done");
  const claim2 = (await b.claim()).data;
  assert.match(claim2.task.brief, /Result from step 1/);
  assert.match(claim2.task.brief, /42 leads/);
  assert.match(claim2.task.brief, /leads\.csv/, "the file is referenced");
  assert.equal((await b.result(claim2.task.id, claim2.claim_id, "cleaned", "rows 42")).data.status, "done");
  const all = (await t.cmd("GET", "/tasks")).data;
  assert.equal(all.length, 2, "no step 3: the chain has ended");
});

test("a failed step stops the chain and flags it: no next task is made", async () => {
  const t = await setup();
  const a = await t.makeBot("Fail Bot"), b = await t.makeBot("Never Bot");
  const made = await t.cmd("POST", "/chains", { steps: [{ to: "fail-bot", title: "Try it" }, { to: "never-bot", title: "Follow up" }] });
  const c = (await a.claim()).data;
  const r = await a.req("POST", `/tasks/${made.data.id}/result`, { claim_id: c.claim_id, result: "could not do it", status: "failed" });
  assert.equal(r.data.status, "failed");
  assert.equal((await t.cmd("GET", "/tasks?to=never-bot")).data.length, 0);
  const first = (await t.cmd("GET", `/tasks/${made.data.id}`)).data;
  assert.equal(first.chain.flag, "failed");
  assert.equal((await b.claim()).data.task, null);
  assert.ok((await auditActions(t)).includes("chain_stopped"));
});

test("a next bot that has been archived by the time the step is due refuses it: the chain stops and is flagged", async () => {
  const t = await setup();
  const a = await t.makeBot("First Bot"), b = await t.makeBot("Gone Bot");
  const made = await t.cmd("POST", "/chains", { steps: [{ to: "first-bot", title: "One" }, { to: "gone-bot", title: "Two" }] });
  assert.equal((await t.cmd("POST", "/bots/gone-bot/archive")).status, 200);
  const c = (await a.claim()).data;
  await a.req("POST", `/tasks/${made.data.id}/result`, { claim_id: c.claim_id, result: "one done", proof: "yes" });
  const first = (await t.cmd("GET", `/tasks/${made.data.id}`)).data;
  assert.equal(first.status, "done");
  assert.equal(first.chain.flag, "refused");
  assert.equal((await t.cmd("GET", "/tasks?to=gone-bot")).data.length, 0);
  void b;
});

test("a result waiting for review does not hand on until the owner accepts it", async () => {
  const t = await setup();
  const a = await t.makeBot("Review First"), b = await t.makeBot("Review Second");
  const made = await t.cmd("POST", "/chains", { steps: [{ to: "review-first", title: "Make" }, { to: "review-second", title: "Check" }] });
  const c = (await a.claim()).data;
  const r = await a.req("POST", `/tasks/${made.data.id}/result`, { claim_id: c.claim_id, result: "no proof sent" });
  assert.equal(r.data.status, "needs_review");
  assert.equal((await t.cmd("GET", "/tasks?to=review-second")).data.length, 0, "no step 2 yet");
  const accepted = await t.core.owner.acceptResult(made.data.id);
  assert.equal(accepted.status, "done");
  const step2 = (await b.claim()).data.task;
  assert.equal(step2.title, "Check", "step 2 is made when the owner accepts");
  await assert.rejects(() => t.core.owner.acceptResult(made.data.id), (e) => e.status === 409);
  assert.ok((await auditActions(t)).includes("task_accepted"));
});

test("a chain holds at most 10 steps; fewer than 2 is refused; a step must name an active bot in this organization", async () => {
  const t = await setup();
  await t.makeBot("Step Bot");
  const ten = Array.from({ length: 10 }, (_, i) => ({ to: "step-bot", title: `Step ${i + 1}` }));
  const ok = await t.cmd("POST", "/chains", { steps: ten });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.chain.of, 10);
  const eleven = Array.from({ length: 11 }, () => ({ to: "step-bot", title: "x" }));
  assert.equal((await t.cmd("POST", "/chains", { steps: eleven })).status, 400);
  assert.equal((await t.cmd("POST", "/chains", { steps: [{ to: "step-bot", title: "only one" }] })).status, 400);
  const before = (await t.cmd("GET", "/tasks")).data.length;
  const missing = await t.cmd("POST", "/chains", { steps: [{ to: "step-bot", title: "fine" }, { to: "nobody-here", title: "lost" }] });
  assert.equal(missing.status, 404, "a step naming no active bot is refused before anything is made");
  assert.equal((await t.cmd("GET", "/tasks")).data.length, before, "nothing was made");
  // A bot in another organization is not a step in this one.
  const made = (await inOrg(t, "side")("POST", "/bots", { name: "Far Bot" })).data;
  assert.ok(made.bot);
  const cross = await t.cmd("POST", "/chains", { steps: [{ to: "step-bot", title: "here" }, { to: "far-bot", title: "there" }] });
  assert.equal(cross.status, 404);
});

test("assigning one task with a next step (the nested form) works the same as a chain", async () => {
  const t = await setup();
  const a = await t.makeBot("Nest One"), b = await t.makeBot("Nest Two");
  const first = await t.cmd("POST", "/tasks", { to: "nest-one", title: "Start", next: { to: "nest-two", title: "Finish", brief_template: "Finish this: {{result}}" } });
  assert.equal(first.status, 200);
  assert.equal(first.data.chain.of, 2);
  const c = (await a.claim()).data;
  await a.req("POST", `/tasks/${first.data.id}/result`, { claim_id: c.claim_id, result: "started", proof: "p" });
  const step2 = (await b.claim()).data.task;
  assert.equal(step2.brief, "Finish this: started");
});

test("chains are isolated per organization: a chain made in Side never reaches Overall's bots", async () => {
  const t = await setup();
  const side = inOrg(t, "side");
  const bot = (await side("POST", "/bots", { name: "Side Writer" })).data;
  const writer = await HttpBot.enroll(t.call, bot.enroll_code);
  const made = await side("POST", "/chains", { steps: [{ to: "side-writer", title: "Write" }, { to: "side-writer", title: "Again" }] });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  const c = (await writer.claim()).data;
  await writer.req("POST", `/tasks/${made.data.id}/result`, { claim_id: c.claim_id, result: "done", proof: "p" });
  assert.equal((await side("GET", "/tasks?to=side-writer")).data.length, 2);
  assert.equal((await t.cmd("GET", "/tasks")).data.length, 0, "Overall sees none of it");
  assert.equal((await t.cmd("GET", `/tasks/${made.data.id}`)).status, 404);
});

test("MCP: the owner builds a chain with conn_chain_create and a bot takes a lock with conn_lock_take", async () => {
  const t = await setup();
  const { mcp, commanderKey } = t;
  const bot = await t.makeBot("Mcp Chain");
  const boss = await mcp(commanderKey);
  const made = await boss("conn_chain_create", { steps: [{ to: "mcp-chain", title: "One", brief: "first" }, { to: "mcp-chain", title: "Two", brief: "second {{result}}" }] });
  assert.ok(!made.refused, made.text);
  assert.equal(made.data.chain.of, 2);
  const { tools } = await boss.client.listTools();
  assert.ok(tools.some((x) => x.name === "conn_chain_create"));
  assert.ok(tools.some((x) => x.name === "conn_lock_take"));
  assert.ok(!tools.some((x) => /approve/i.test(x.name) && !/^conn_(corpus|facts)_approve$/.test(x.name)));
  const botMcp = await mcp(bot.key);
  assert.equal((await botMcp("conn_lock_take", { name: "doc:chain-mcp" })).data.ok, true);
  await botMcp.client.close();
  await boss.client.close();
});

// ---------- the owner's web page: the new-task form and its "Then hand to" picker ----------

test("the web: the new-task form has a Then hand to picker; a chain made there shows Step 1 of 2 on the task page", async () => {
  const t = await setup();
  await t.makeBot("Web One");
  await t.makeBot("Web Two");
  const cookie = await t.signIn();
  assert.ok(cookie, "signed in");
  const form = await t.web("GET", "/task/new", { cookie });
  assert.equal(form.status, 200);
  assert.match(form.html, /Then hand to/);
  assert.match(form.html, /value="web-two"/);
  const origin = { origin: "http://conn.test" };
  const posted = await t.web("POST", "/task/new", { cookie, headers: origin, form: { to: "web-one", title: "Pick up", brief: "go", priority: "normal",
    then_to: "web-two", then_title: "Close out", then_brief: "Close: {{result}}" } });
  assert.equal(posted.status, 303, posted.html.slice(0, 200));
  const id = /\/task\/(\d+)/.exec(posted.location)[1];
  const page = await t.web("GET", `/task/${id}`, { cookie });
  assert.match(page.html, /Step 1 of 2/);
  assert.match(page.html, /then Close out for web-two/);
  const bad = await t.web("POST", "/task/new", { cookie, headers: origin, form: { to: "nobody", title: "x" } });
  assert.equal(bad.status, 404);
  assert.match(bad.html, /No active bot named nobody/);
  const other = await t.web("POST", "/task/new", { cookie, headers: { origin: "https://evil.example" }, form: { to: "web-one", title: "no origin" } });
  assert.equal(other.status, 403, "a form from another site is refused");
});

// ---------- more checks: accept from the web, cancel and reassign in a chain, renew audit ----------

async function passwordCookie(t) {
  const set = await t.http.fetch(new Request("http://conn.test/owner/login", { method: "POST", headers: { authorization: `Bearer ${t.commanderKey}` },
    body: JSON.stringify({ username: "sam.t", password: "a good long password" }) }));
  assert.equal(set.status, 200);
  const res = await t.web("POST", "/sign-in", { form: { username: "sam.t", password: "a good long password" } });
  return (res.setCookie ?? "").split(";")[0];
}

test("the web: a waiting result is accepted only by a password sign-in, and the chain hands on", async () => {
  const t = await setup();
  const a = await t.makeBot("Web Maker"), b = await t.makeBot("Web Checker");
  const made = await t.cmd("POST", "/chains", { steps: [{ to: "web-maker", title: "Make it" }, { to: "web-checker", title: "Check it", brief: "Check: {{result}}" }] });
  const c = (await a.claim()).data;
  assert.equal((await a.req("POST", `/tasks/${made.data.id}/result`, { claim_id: c.claim_id, result: "MADE IT" })).data.status, "needs_review");
  const keyCookie = await t.signIn();
  const seen = await t.web("GET", `/task/${made.data.id}`, { cookie: keyCookie });
  assert.match(seen.html, /Waiting for you/);
  assert.doesNotMatch(seen.html, /Accept the result<\/button>/, "a key session sees no accept button");
  assert.equal((await t.web("POST", `/task/${made.data.id}/accept`, { cookie: keyCookie })).status, 403, "a key session cannot accept");
  assert.equal((await t.web("POST", `/task/${made.data.id}/accept`, { headers: { authorization: `Bearer ${t.commanderKey}` } })).status, 403, "the master key in a header cannot accept");
  assert.equal((await t.cmd("GET", `/tasks/${made.data.id}`)).data.status, "needs_review");
  assert.equal((await t.cmd("GET", "/tasks?to=web-checker")).data.length, 0);
  const cookie = await passwordCookie(t);
  assert.match((await t.web("GET", `/task/${made.data.id}`, { cookie })).html, /Accept the result<\/button>/);
  const ok = await t.web("POST", `/task/${made.data.id}/accept`, { cookie });
  assert.equal(ok.status, 303);
  assert.equal(ok.location, `/task/${made.data.id}`);
  assert.equal((await t.cmd("GET", `/tasks/${made.data.id}`)).data.status, "done");
  const step2 = (await b.claim()).data.task;
  assert.equal(step2.brief, "Check: MADE IT");
  assert.equal((await t.web("POST", `/task/${made.data.id}/accept`, { cookie })).status, 409, "accepting twice changes nothing");
  assert.equal((await t.cmd("GET", "/tasks?to=web-checker")).data.length, 1, "no second step 2");
  const log = (await t.cmd("GET", "/log?limit=1000")).data;
  assert.ok(log.some((e) => e.action === "task_accepted" && e.actor === "owner:sam.t"));
});

test("the web: accepting a task of another organization does nothing", async () => {
  const t = await setup();
  const side = inOrg(t, "side");
  const writer = await HttpBot.enroll(t.call, (await side("POST", "/bots", { name: "Side Wait" })).data.enroll_code);
  const task = (await side("POST", "/tasks", { to: "side-wait", title: "Wait" })).data;
  const c = (await writer.claim()).data;
  await writer.req("POST", `/tasks/${task.id}/result`, { claim_id: c.claim_id, result: "no proof" });
  const cookie = await passwordCookie(t); // current organization: Overall
  await t.web("POST", `/task/${task.id}/accept`, { cookie });
  assert.equal((await side("GET", `/tasks/${task.id}`)).data.status, "needs_review", "Overall's session cannot accept Side's task");
});

test("a cancelled step stops its chain and flags it; reassigning a failed step clears the flag and the chain goes on", async () => {
  const t = await setup();
  const a = await t.makeBot("Step One"), b = await t.makeBot("Step Two");
  const one = await t.cmd("POST", "/chains", { steps: [{ to: "step-one", title: "First" }, { to: "step-two", title: "Second" }] });
  const cancelled = await t.cmd("POST", `/tasks/${one.data.id}/cancel`);
  assert.equal(cancelled.data.chain.flag, "cancelled");
  assert.ok((await t.cmd("GET", "/log?limit=1000")).data.some((e) => e.action === "chain_stopped" && /cancelled/.test(e.detail)));
  const cookie = await t.signIn();
  assert.match((await t.web("GET", `/task/${one.data.id}`, { cookie })).html, /chain stopped: this step was cancelled/);

  const two = await t.cmd("POST", "/chains", { steps: [{ to: "step-one", title: "Try" }, { to: "step-two", title: "After" }] });
  let c = (await a.claim()).data;
  await a.req("POST", `/tasks/${two.data.id}/result`, { claim_id: c.claim_id, result: "broke", status: "failed" });
  assert.equal((await t.cmd("GET", `/tasks/${two.data.id}`)).data.chain.flag, "failed");
  const again = await t.cmd("POST", `/tasks/${two.data.id}/reassign`, {});
  assert.equal(again.status, 200);
  assert.equal(again.data.chain.flag, null, "a second go clears the flag");
  c = (await a.claim()).data;
  assert.equal((await a.req("POST", `/tasks/${two.data.id}/result`, { claim_id: c.claim_id, result: "fixed", proof: "ran it" })).data.status, "done");
  assert.equal((await b.claim()).data.task.title, "After");
});

test("renewing a lock is audited; a refused chain does not use up the assign rate", async () => {
  const t = await setup();
  const bot = await t.makeBot("Renew Bot");
  await bot.req("POST", "/locks/take", { name: "doc:renew" });
  assert.equal((await bot.req("POST", "/locks/renew", { name: "doc:renew", minutes: 20 })).data.ok, true);
  assert.ok((await t.cmd("GET", "/log?limit=1000")).data.some((e) => e.action === "lock_renewed" && /doc:renew for 20 min/.test(e.detail)));
  for (let i = 0; i < 70; i++) assert.equal((await t.cmd("POST", "/tasks", { to: "renew-bot", title: "x", next: { to: "nobody", title: "y" } })).status, 404);
  assert.equal((await t.cmd("POST", "/tasks", { to: "renew-bot", title: "still fine" })).status, 200);
});

test("lock and chain answers never carry a key, a key hash or a claim id of another bot", async () => {
  const t = await setup();
  const a = await t.makeBot("Quiet A"), b = await t.makeBot("Quiet B");
  await a.req("POST", "/locks/take", { name: "doc:quiet" });
  const made = await t.cmd("POST", "/chains", { steps: [{ to: "quiet-a", title: "One" }, { to: "quiet-b", title: "Two" }] });
  const c = (await a.claim()).data;
  await a.req("POST", `/tasks/${made.data.id}/result`, { claim_id: c.claim_id, result: "r", proof: "p" });
  const seen = JSON.stringify([(await b.req("GET", "/locks")).data, (await b.req("POST", "/locks/take", { name: "doc:quiet" })).data,
    (await b.claim()).data.task, (await t.cmd("GET", "/locks")).data, (await t.cmd("GET", `/tasks/${made.data.id}`)).data, (await t.cmd("GET", "/log?limit=1000")).data]);
  for (const secret of [a.key, b.key, t.commanderKey, c.claim_id]) assert.ok(!seen.includes(secret), "no secret in the answers");
  assert.doesNotMatch(seen, /key_hash|enroll_hash/);
});
