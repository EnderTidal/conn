import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";

test("a fake bot can check in, get a task and report back", async () => {
  const { cmd, makeBot } = await setup();
  const bot = await makeBot("Quote Bot");
  const t = (await cmd("POST", "/tasks", { to: bot.id, title: "Call back Ann" })).data;
  const out = await bot.workOnce(async ({ task }) => ({ result: `did ${task.title}`, proof: "note in CRM" }));
  assert.equal(out.status, "done");
  const back = (await cmd("GET", `/tasks/${t.id}`)).data;
  assert.equal(back.status, "done"); assert.equal(back.result, "did Call back Ann"); assert.equal(back.progress[0].note, "Started.");
});

test("enroll code works once and expires after 30 minutes", async () => {
  const { cmd, call, minutes } = await setup();
  const a = (await cmd("POST", "/bots", { name: "A" })).data;
  assert.equal((await call("POST", "/enroll", { body: { code: a.enroll_code } })).status, 200);
  assert.equal((await call("POST", "/enroll", { body: { code: a.enroll_code } })).status, 401);
  const b = (await cmd("POST", "/bots", { name: "B" })).data;
  minutes(31);
  assert.equal((await call("POST", "/enroll", { body: { code: b.enroll_code } })).status, 401);
  const fresh = (await cmd("POST", "/bots/b/enroll-code")).data;
  assert.equal((await call("POST", "/enroll", { body: { code: fresh.enroll_code } })).status, 200);
});

test("a bot with the wrong secret is refused", async () => {
  const { call, makeBot } = await setup();
  await makeBot("A");
  assert.equal((await call("POST", "/check-in", { key: "conn_b_not_a_real_key" })).status, 401);
  assert.equal((await call("POST", "/check-in")).status, 401);
  assert.equal((await call("GET", "/tasks", { key: "nope" })).status, 401);
});

test("a bridge key cannot assign tasks or use commander routes", async () => {
  const { makeBot } = await setup();
  const bot = await makeBot("A");
  for (const [m, p, body] of [["POST", "/tasks", { to: "a", title: "x" }], ["GET", "/bots"], ["POST", "/bots", { name: "Evil" }],
    ["GET", "/log"], ["GET", "/profile"], ["POST", "/bots/a/revoke"], ["POST", "/bots/a/enroll-code"]]) {
    assert.equal((await bot.req(m, p, body)).status, 403, `${m} ${p}`);
  }
});

test("a cancelled key stops working immediately", async () => {
  const { cmd, makeBot } = await setup();
  const bot = await makeBot("A");
  assert.equal((await bot.checkIn()).status, 200);
  await cmd("POST", "/bots/a/revoke");
  assert.equal((await bot.checkIn()).status, 401);
  assert.equal((await bot.claim()).status, 401);
});

test("re-enrolling with a new code retires the old key", async () => {
  const { cmd, call, makeBot } = await setup();
  const old = await makeBot("A");
  const code = (await cmd("POST", "/bots/a/enroll-code")).data.enroll_code;
  assert.equal((await old.checkIn()).status, 200); // old key works until the new code is used
  const fresh = (await call("POST", "/enroll", { body: { code } })).data.bridge_key;
  assert.equal((await old.checkIn()).status, 401);
  assert.equal((await call("POST", "/check-in", { key: fresh })).status, 200);
});

test("each bot sees only its own tasks", async () => {
  const { cmd, makeBot } = await setup();
  const a = await makeBot("A"), b = await makeBot("B");
  const ta = (await cmd("POST", "/tasks", { to: "a", title: "for a" })).data;
  assert.equal((await b.req("GET", `/tasks/${ta.id}`)).status, 404);
  assert.deepEqual((await b.req("GET", "/tasks")).data, []);
  assert.equal((await b.claim()).data.task, null);
  const c = (await a.claim()).data;
  assert.equal(c.task.id, ta.id);
  assert.equal((await b.result(ta.id, c.claim_id, "mine now", "x")).status, 404);
});

test("two bots asking at once never get the same task", async () => {
  const { cmd, makeBot } = await setup();
  const a = await makeBot("A"), b = await makeBot("B");
  for (let i = 0; i < 20; i++) await cmd("POST", "/tasks", { to: i % 2 ? "a" : "b", title: `t${i}` });
  // 30 claims at once from each bot (more than there are tasks).
  const claims = await Promise.all(Array.from({ length: 60 }, (_, i) => (i % 2 ? a : b).claim()));
  const got = claims.map((c) => c.data.task?.id).filter(Boolean);
  assert.equal(got.length, 20);
  assert.equal(new Set(got).size, 20);
});

test("a bot that goes silent is flagged, and its task is safely reassigned", async () => {
  const { cmd, makeBot, minutes } = await setup();
  const a = await makeBot("A"), b = await makeBot("B");
  const t = (await cmd("POST", "/tasks", { to: "a", title: "important" })).data;
  const held = (await a.claim()).data;
  minutes(16);
  await b.checkIn(); // b keeps checking in, a does not
  const fleet = (await cmd("GET", "/heartbeat")).data;
  assert.equal(fleet.bots.find((x) => x.id === "a").silent, true);
  assert.equal(fleet.bots.find((x) => x.id === "b").silent, false);
  assert.equal((await cmd("GET", `/tasks/${t.id}`)).data.status, "queued");
  await cmd("POST", `/tasks/${t.id}/reassign`, { to: "b" });
  const c = (await b.claim()).data;
  assert.equal(c.task.id, t.id);
  // The silent bot comes back late: its old claim no longer counts.
  assert.equal((await a.result(t.id, held.claim_id, "late", "x")).status, 404);
  assert.equal((await b.result(t.id, c.claim_id, "done by b", "proof")).data.status, "done");
  assert.equal((await cmd("GET", `/tasks/${t.id}`)).data.result, "done by b");
  // A bot that checks in again is no longer silent.
  await a.checkIn();
  assert.equal((await cmd("GET", "/bots")).data.find((x) => x.id === "a").silent, false);
});

test("a released task cannot be reported on with the old claim by the same bot", async () => {
  const { cmd, makeBot, minutes } = await setup();
  const a = await makeBot("A");
  const t = (await cmd("POST", "/tasks", { to: "a", title: "x" })).data;
  const held = (await a.claim()).data;
  minutes(16); await cmd("GET", "/heartbeat");
  assert.equal((await a.result(t.id, held.claim_id, "late", "x")).status, 409);
});

test("a result without proof is not marked done", async () => {
  const { cmd, makeBot } = await setup();
  const a = await makeBot("A");
  const t = (await cmd("POST", "/tasks", { to: "a", title: "x" })).data;
  const c = (await a.claim()).data;
  assert.equal((await a.result(t.id, c.claim_id, "trust me", "")).data.status, "needs_review");
  const fleet = (await cmd("GET", "/heartbeat")).data;
  assert.equal(fleet.needs_your_ok.results_to_review[0].id, t.id);
});

test("after a playbook changes, the next task uses the new version", async () => {
  const { core, cmd, makeBot } = await setup();
  const a = await makeBot("A");
  await core.owner.putPlaybook("follow-up", "v1 steps");
  await cmd("POST", "/tasks", { to: "a", title: "one", playbook: "follow-up" });
  await cmd("POST", "/tasks", { to: "a", title: "two", playbook: "follow-up" });
  const first = (await a.claim()).data;
  assert.equal(first.playbook.version, 1);
  await core.owner.putPlaybook("follow-up", "v2 steps");
  const second = (await a.claim()).data;
  assert.equal(second.playbook.version, 2); assert.equal(second.playbook.body, "v2 steps");
  assert.equal(second.task.playbook_version, 2);
});

test("a bridge key cannot read any fact outside its scope, even if the bot asks directly", async () => {
  const { core, makeBot } = await setup();
  await core.owner.setFact("business_hours", "8-5");
  await core.owner.setFact("tax_id_code", "TAX-1", "restricted");
  const a = await makeBot("A", ["business_hours"]);
  const ci = (await a.checkIn()).data;
  assert.deepEqual(ci.facts, { business_hours: "8-5" });
  const r = await a.req("GET", "/facts/tax_id_code");
  assert.equal(r.status, 403); assert.doesNotMatch(JSON.stringify(r.data), /TAX-1/);
  // Hidden and missing look the same.
  const missing = await a.req("GET", "/facts/no_such_fact");
  assert.equal(missing.data.error.replace("no_such_fact", "X"), r.data.error.replace("tax_id_code", "X"));
});

test("changing a key's scope takes effect on the bot's next request", async () => {
  const { core, cmd, makeBot } = await setup();
  await core.owner.setFact("business_hours", "8-5"); await core.owner.setFact("price_list", "P-1", "internal");
  const a = await makeBot("A", ["business_hours"]);
  assert.equal((await a.req("GET", "/facts/price_list")).status, 403);
  await cmd("PATCH", "/bots/a", { scope: ["business_hours", "price_list"] });
  assert.equal((await a.req("GET", "/facts/price_list")).data.value, "P-1");
  await cmd("PATCH", "/bots/a", { scope: [] });
  assert.equal((await a.req("GET", "/facts/business_hours")).status, 403);
});

test("a changed fact, such as new hours, reaches the next task", async () => {
  const { core, cmd, makeBot } = await setup();
  await core.owner.setFact("business_hours", "8-5");
  const a = await makeBot("A", ["business_hours"]);
  await cmd("POST", "/tasks", { to: "a", title: "one" }); await cmd("POST", "/tasks", { to: "a", title: "two" });
  assert.equal((await a.claim()).data.facts.business_hours, "8-5");
  await core.owner.setFact("business_hours", "9-6");
  assert.equal((await a.claim()).data.facts.business_hours, "9-6");
});

test("work done with outdated facts is flagged", async () => {
  const { core, cmd, makeBot } = await setup();
  await core.owner.setFact("business_hours", "8-5");
  const a = await makeBot("A", ["business_hours"]);
  const t = (await cmd("POST", "/tasks", { to: "a", title: "x" })).data;
  const c = (await a.claim()).data;
  await core.owner.setFact("business_hours", "9-6"); // changes while the bot works
  const r = (await a.result(t.id, c.claim_id, "told customer 8-5", "sent")).data;
  assert.equal(r.stale_facts, true); assert.equal(r.status, "needs_review");
});

test("a suggested fact is not used until the owner approves it", async () => {
  const { core, makeBot } = await setup();
  const a = await makeBot("A", ["business_hours"]);
  const s = (await a.req("POST", "/facts/suggest", { name: "business_hours", value: "7-7", source: "website footer" })).data;
  assert.equal(s.status, "suggested");
  assert.deepEqual((await a.checkIn()).data.facts, {});
  await core.owner.approve(s.id);
  assert.deepEqual((await a.checkIn()).data.facts, { business_hours: "7-7" });
});

test("no key, including the commander key, can approve over HTTP", async () => {
  const { cmd, call, makeBot } = await setup();
  const a = await makeBot("A");
  const s = (await cmd("POST", "/facts/suggest", { name: "business_hours", value: "7-7" })).data;
  for (const path of [`/suggestions/${s.id}/approve`, `/facts/${s.id}/approve`, "/approve", "/profile/approve"]) {
    assert.equal((await cmd("POST", path, { id: s.id })).status, 404, path);
    assert.notEqual((await a.req("POST", path, { id: s.id })).status, 200, path);
  }
  assert.equal((await call("GET", "/profile")).status, 401);
  assert.equal((await cmd("GET", "/profile")).data.facts.length, 0);
});

test("passwords and card numbers are refused", async () => {
  const { cmd } = await setup();
  assert.equal((await cmd("POST", "/facts/suggest", { name: "admin_password", value: "x" })).status, 400);
  assert.equal((await cmd("POST", "/facts/suggest", { name: "card", value: "4111 1111 1111 1111" })).status, 400);
  assert.equal((await cmd("POST", "/facts/suggest", { name: "phone", value: "(360) 555-0100" })).status, 200);
});

test("a commander cannot assign work in an endless loop", async () => {
  const { cmd, makeBot, minutes } = await setup();
  await makeBot("A");
  let last;
  for (let i = 0; i < 61; i++) last = await cmd("POST", "/tasks", { to: "a", title: `loop ${i}` });
  assert.equal(last.status, 429, "per-minute cap");
  for (let m = 0; m < 2; m++) { minutes(1.1); for (let i = 0; i < 60; i++) last = await cmd("POST", "/tasks", { to: "a", title: "more" }); }
  assert.equal(last.status, 429, "open-task cap");
  assert.match(last.data.error, /already has 100 tasks waiting/);
});

test("the activity log says who did what and never holds a key", async () => {
  const { cmd, commanderKey, makeBot } = await setup();
  const a = await makeBot("A");
  await cmd("POST", "/tasks", { to: "a", title: "x" }); await a.claim();
  const log = (await cmd("GET", "/log")).data;
  assert.ok(log.some((e) => e.actor === "bot:a" && e.action === "task_claimed"));
  assert.ok(log.some((e) => e.actor === "master key" && e.action === "task_assigned"));
  const all = JSON.stringify(log);
  assert.ok(!all.includes(commanderKey) && !all.includes(a.key));
});

test("bad input gets a clear refusal, not a crash", async () => {
  const { cmd, call } = await setup();
  assert.equal((await cmd("POST", "/tasks", { to: "nobody", title: "x" })).status, 404);
  assert.equal((await cmd("POST", "/bots", { name: "" })).status, 400);
  assert.equal((await call("POST", "/enroll", { body: {} })).status, 400);
  assert.equal((await call("POST", "/tasks")).status, 401);
});

test("the board works at phone width and shows no secrets or briefs", async () => {
  const { http, cmd, makeBot, commanderKey, signIn } = await setup();
  const a = await makeBot("Quote Bot");
  const t = (await cmd("POST", "/tasks", { to: a.id, title: "<script>x</script> follow up", brief: "SECRET-BRIEF" })).data;
  await a.workOnce(async () => ({ result: "SECRET-RESULT", proof: "p" }));
  const signedOut = await (await http.fetch(new Request("http://conn.test/"))).text();
  assert.match(signedOut, /Sign in/); assert.doesNotMatch(signedOut, /Quote Bot/);
  const res = await http.fetch(new Request("http://conn.test/", { headers: { cookie: await signIn() } }));
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.match(html, /name="viewport" content="width=device-width/);
  assert.match(html, /Quote Bot/); assert.match(html, /&lt;script&gt;x/); assert.ok(html.includes(`#${t.id}`));
  assert.doesNotMatch(html, /SECRET-BRIEF|SECRET-RESULT|<script>x/);
  assert.ok(!html.includes(commanderKey) && !html.includes(a.key));
  assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
});
