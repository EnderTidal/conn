// Approval rules and task kinds: the owner sets, per organization,
// which kind of work (or every kind) in which group (or any) is auto_ok or needs_owner. Owner only; a bot
// never sets one; facts are never a rule. Covers the core, HTTP, MCP, the audit rows and isolation.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { HttpBot } from "../scripts/fake-bots.mjs";
import { ruleFor } from "../src/core.mjs";

// A second account with its own master key, the way a beta user gets one (as in accounts.test.mjs).
const cookieOf = (r) => (r.setCookie ?? "").split(";")[0];
let ipN = 0;
const ip = () => ({ "x-conn-client-ip": `10.1.0.${++ipN}` });
async function invite(t) { const r = await t.cmd("POST", "/admin/invites", {}); assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data.code; }
async function second(t, code) {
  const r = await t.web("POST", "/sign-up", { form: { username: "pat.b", email: "pat@example.org", password: "a fine long password", password2: "a fine long password", code }, headers: ip() });
  assert.equal(r.status, 303, r.html);
  const shown = await t.web("POST", "/keys/master/rotate", { cookie: cookieOf(r), form: { next: "welcome" } });
  const key = /id="master-key">(conn_c_[A-Za-z0-9_-]+)</.exec(shown.html)?.[1];
  assert.ok(key, "the new account master key is shown once");
  return { key, cmd: (m, p, body) => t.call(m, p, { key, body }) };
}

// A bot in a group, with a claimed task of the given kind.
async function botIn(t, name, groups = []) {
  const r = await t.cmd("POST", "/bots", { name, instructions: "" });
  const bot = await HttpBot.enroll(t.call, r.data.enroll_code);
  bot.id = r.data.bot.id;
  if (groups.length) await t.cmd("PUT", `/bots/${bot.id}/groups`, { groups });
  return bot;
}
async function task(t, to, kind, title = "a job") {
  const r = await t.cmd("POST", "/tasks", { to, title, kind });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}
async function finish(t, bot, taskId, body = {}) {
  const claim = (await bot.req("POST", "/tasks/claim")).data;
  assert.equal(claim.task?.id, taskId, JSON.stringify(claim));
  return bot.req("POST", `/tasks/${taskId}/result`, { claim_id: claim.claim_id, result: "done it", ...body });
}

test("with no rules, a result keeps today's rule: proof is done, no proof waits for review", async () => {
  const t = await setup();
  await t.cmd("POST", "/groups", { id: "desk", name: "Desk", facts: [] });
  const bot = await botIn(t, "Quote Bot", ["desk"]);
  const a = await task(t, bot.id, "money");
  assert.equal((await finish(t, bot, a.id, { proof: "checked" })).data.status, "done");
  const b = await task(t, bot.id, "money");
  const r = await finish(t, bot, b.id, { proof: "" });
  assert.equal(r.data.status, "needs_review");
  assert.equal((await t.cmd("GET", `/tasks/${a.id}`)).data.kind, "money", "the kind is kept on the task");
});

test("needs_owner always waits, even with proof; the audit names the rule; the bot is told", async () => {
  const t = await setup();
  await t.cmd("POST", "/groups", { id: "desk", name: "Desk", facts: [] });
  const bot = await botIn(t, "Quote Bot", ["desk"]);
  const set = await t.cmd("POST", "/rules", { kind: "money", action: "needs_owner" });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  assert.equal(set.data.group, "any");
  const a = await task(t, bot.id, "money");
  const r = await finish(t, bot, a.id, { proof: "invoice checked" });
  assert.equal(r.data.status, "needs_review");
  assert.match(r.data.note, /needs the owner's OK/);
  const row = (await t.cmd("GET", "/audit?action=task_needs_review")).data.find((x) => x.task_id === a.id);
  assert.match(row.detail, new RegExp(`held for the owner by approval rule ${set.data.id}`));
});

test("auto_ok accepts a result with proof where no needs_owner matches; any matching needs_owner holds it (needs_owner wins)", async () => {
  const t = await setup();
  await t.cmd("POST", "/groups", { id: "desk", name: "Desk", facts: [] });
  await t.cmd("POST", "/groups", { id: "shop", name: "Shop", facts: [] });
  const desk = await botIn(t, "Desk Bot", ["desk"]);
  const shop = await botIn(t, "Shop Bot", ["shop"]);
  await t.cmd("POST", "/rules", { kind: "lead", action: "auto_ok", group: "desk" });
  const a = await task(t, desk.id, "lead");
  const r = await finish(t, desk, a.id, { proof: "crm row 4" });
  assert.equal(r.data.status, "done");
  const row = (await t.cmd("GET", "/audit?action=task_done")).data.find((x) => x.task_id === a.id);
  assert.match(row.detail, /accepted by approval rule/);
  // the shop bot is not in the group, so the rule does not reach it
  const s = await task(t, shop.id, "lead");
  assert.equal((await finish(t, shop, s.id, { proof: "x" })).data.status, "done", "default: proof is done anyway");
  // leads wait in any group: that beats the desk group's own, more specific auto_ok
  const any = await t.cmd("POST", "/rules", { kind: "lead", action: "needs_owner" });
  const b = await task(t, desk.id, "lead");
  assert.equal((await finish(t, desk, b.id, { proof: "crm row 5" })).data.status, "needs_review", "needs_owner beats a closer auto_ok");
  const held = (await t.cmd("GET", "/audit?action=task_needs_review")).data.find((x) => x.task_id === b.id);
  assert.match(held.detail, new RegExp(`approval rule ${any.data.id}\\b`));
  const s2 = await task(t, shop.id, "lead");
  assert.equal((await finish(t, shop, s2.id, { proof: "crm row 6" })).data.status, "needs_review", "the shop bot gets the any-group rule");
  // found with a real bot: "* needs_owner" with "research auto_ok" now waits
  await t.cmd("POST", "/rules", { kind: "*", action: "needs_owner" });
  await t.cmd("POST", "/rules", { kind: "research", action: "auto_ok" });
  const c = await task(t, shop.id, "research");
  assert.equal((await finish(t, shop, c.id, { proof: "example.gov" })).data.status, "needs_review");
});

test("end to end: needs_owner wins in either creation order, for a kind or *, in a group or any group", async () => {
  const shapes = [
    [{ kind: "research", action: "auto_ok" }, { kind: "*", action: "needs_owner" }],
    [{ kind: "research", action: "auto_ok", group: "desk" }, { kind: "research", action: "needs_owner" }],
    [{ kind: "research", action: "auto_ok", group: "desk" }, { kind: "*", action: "needs_owner" }],
    [{ kind: "*", action: "auto_ok", group: "desk" }, { kind: "research", action: "needs_owner" }],
    [{ kind: "research", action: "auto_ok" }, { kind: "*", action: "needs_owner", group: "desk" }],
  ];
  for (const pair of shapes) for (const order of [pair, [...pair].reverse()]) {
    const t = await setup();
    await t.cmd("POST", "/groups", { id: "desk", name: "Desk", facts: [] });
    const bot = await botIn(t, "Desk Bot", ["desk"]);
    for (const rule of order) assert.equal((await t.cmd("POST", "/rules", rule)).status, 200);
    const a = await task(t, bot.id, "research");
    assert.equal((await finish(t, bot, a.id, { proof: "a source" })).data.status, "needs_review", JSON.stringify(order));
  }
});

test("auto_ok never accepts a result without proof, and a failed report is not changed by a rule", async () => {
  const t = await setup();
  const bot = await botIn(t, "Lead Bot");
  await t.cmd("POST", "/rules", { kind: "*", action: "auto_ok" });
  const a = await task(t, bot.id, "lead");
  assert.equal((await finish(t, bot, a.id, { proof: "" })).data.status, "needs_review");
  await t.cmd("POST", "/rules", { kind: "*", action: "needs_owner" });
  const b = await task(t, bot.id, "lead");
  const f = await finish(t, bot, b.id, { status: "failed", proof: "" });
  assert.equal(f.data.status, "failed");
});

test("rules are set and changed by the owner only; bad input is refused; a group must exist", async () => {
  const t = await setup();
  const bot = await botIn(t, "Quote Bot");
  assert.equal((await bot.req("POST", "/rules", { kind: "money", action: "auto_ok" })).status, 403, "a bot cannot set a rule");
  assert.equal((await bot.req("GET", "/rules")).status, 403);
  assert.equal((await t.cmd("POST", "/rules", { kind: "Money!", action: "auto_ok" })).status, 400);
  assert.equal((await t.cmd("POST", "/rules", { kind: "money", action: "approve_facts" })).status, 400, "facts are never a rule");
  assert.equal((await t.cmd("POST", "/rules", { kind: "money", action: "auto_ok", group: "nope" })).status, 404);
  const one = await t.cmd("POST", "/rules", { kind: "money", action: "auto_ok" });
  const same = await t.cmd("POST", "/rules", { kind: "money", action: "auto_ok" });
  assert.equal(same.data.note, "Already set that way.");
  const changed = await t.cmd("POST", "/rules", { kind: "money", action: "needs_owner" });
  assert.equal(changed.data.id, one.data.id, "one rule per group and kind: setting it again changes it");
  const list = (await t.cmd("GET", "/rules")).data;
  assert.equal(list.length, 1);
  assert.equal((await t.cmd("DELETE", `/rules/${one.data.id}`)).data.deleted, true);
  assert.equal((await t.cmd("DELETE", `/rules/${one.data.id}`)).status, 404);
  const log = (await t.cmd("GET", "/log?limit=500")).data.map((x) => x.action);
  assert.ok(log.includes("rule_set") && log.includes("rule_deleted"), "each change is audited");
});

test("the MCP tools list, set and delete rules, and the kind goes with a task", async () => {
  const t = await setup();
  const call = await t.mcp(t.commanderKey);
  const m = { call: (name, args) => call(name, args) };
  const set = await m.call("conn_rule_set", { kind: "customer", action: "needs_owner" });
  assert.match(set.text, /"action": "needs_owner"/);
  const list = await m.call("conn_rules_list", {});
  assert.match(list.text, /customer/);
  const bot = await botIn(t, "Support Bot");
  const made = await m.call("conn_assign_task", { to: bot.id, title: "Reply to Ana", kind: "customer" });
  assert.match(made.text, /"kind": "customer"/);
  const id = /"id": (\d+)/.exec(made.text)[1];
  const del = await m.call("conn_rule_delete", { rule_id: Number(/"id": (\d+)/.exec(set.text)[1]) });
  assert.match(del.text, /"deleted": true/);
  assert.equal((await t.cmd("GET", `/tasks/${id}`)).data.kind, "customer");
  const bad = await m.call("conn_assign_task", { to: bot.id, title: "x", kind: "not valid!" });
  assert.equal(bad.refused, true);
});

test("ruleFor: needs_owner always beats auto_ok, whatever the order or how specific; a group rule needs the bot in it", () => {
  const rules = [{ id: 1, group_id: "", kind: "*", action: "auto_ok" }, { id: 2, group_id: "desk", kind: "money", action: "auto_ok" },
    { id: 3, group_id: "", kind: "money", action: "needs_owner" }];
  assert.equal(ruleFor(rules, "money", ["desk"]).id, 3, "money waits, even against this kind in the bot's own group");
  assert.equal(ruleFor(rules, "money", ["shop"]).id, 3, "money waits outside the desk group");
  assert.equal(ruleFor([{ id: 5, group_id: "desk", kind: "*", action: "auto_ok" }, { id: 3, group_id: "", kind: "money", action: "needs_owner" }], "money", ["desk"]).id, 3);
  // every kind waits: a narrower auto_ok no longer lifts it
  const some = [{ id: 6, group_id: "", kind: "*", action: "needs_owner" }, { id: 7, group_id: "", kind: "research", action: "auto_ok" }];
  assert.equal(ruleFor(some, "research", []).id, 6);
  assert.equal(ruleFor(some, "money", []).id, 6);
  assert.equal(ruleFor([{ id: 8, group_id: "a", kind: "lead", action: "auto_ok" }, { id: 9, group_id: "b", kind: "lead", action: "needs_owner" }], "lead", ["a", "b"]).id, 9);
  // with no needs_owner matching, the closest auto_ok decides
  assert.equal(ruleFor(rules.slice(0, 2), "money", ["desk"]).id, 2);
  assert.equal(ruleFor(rules.slice(0, 2), "money", ["shop"]).id, 1);
  // a needs_owner in a group the bot is not in does not hold it
  assert.equal(ruleFor([{ id: 10, group_id: "shop", kind: "*", action: "needs_owner" }, { id: 11, group_id: "", kind: "lead", action: "auto_ok" }], "lead", ["desk"]).id, 11);
  assert.equal(ruleFor([{ id: 2, group_id: "desk", kind: "money", action: "auto_ok" }], "money", ["shop"]), null);
  assert.equal(ruleFor([], "lead", []), null);
});

test("ruleFor: every ordering of every mix of rules gives needs_owner whenever one matches", () => {
  const groups = ["", "desk"], kinds = ["*", "money"], actions = ["auto_ok", "needs_owner"];
  const all = [];
  let id = 1;
  for (const group_id of groups) for (const kind of kinds) for (const action of actions) all.push({ id: id++, group_id, kind, action });
  const perms = (xs) => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
  let checked = 0;
  for (let mask = 1; mask < 1 << all.length; mask++) {
    const set = all.filter((_, i) => mask & (1 << i));
    if (set.length > 4) continue; // up to 4 rules: every order of each, 24 at most
    for (const order of perms(set)) for (const bg of [[], ["desk"]]) {
      const hit = order.filter((r) => (r.group_id === "" || bg.includes(r.group_id)) && (r.kind === "*" || r.kind === "money"));
      const got = ruleFor(order, "money", bg);
      if (!hit.length) { assert.equal(got, null); continue; }
      const want = hit.some((r) => r.action === "needs_owner") ? "needs_owner" : "auto_ok";
      assert.equal(got.action, want, JSON.stringify({ order, bg }));
      checked++;
    }
  }
  assert.ok(checked > 1000, `${checked} orderings`);
});

test("isolation: another account's master key never sees or changes these rules", async () => {
  const t = await setup();
  const made = await t.cmd("POST", "/rules", { kind: "money", action: "needs_owner" });
  const ruleId = made.data.id;
  // a second account, made the way a beta user gets one: its own organization and key
  const other = await second(t, await invite(t));
  assert.deepEqual((await other.cmd("GET", "/rules")).data, [], "the other account sees no rules");
  assert.equal((await other.cmd("DELETE", `/rules/${ruleId}`)).status, 404, "nor deletes them");
  assert.equal((await other.cmd("POST", "/rules", { kind: "money", action: "auto_ok" })).status, 200);
  assert.equal((await t.cmd("GET", "/rules")).data.length, 1, "and the owner's list is unchanged");
  assert.equal((await t.cmd("GET", "/rules")).data[0].action, "needs_owner");
  // the same through MCP: the other account's key lists and deletes nothing of the owner's
  const otherMcp = await t.mcp(other.key);
  const otherList = (await otherMcp("conn_rules_list", {})).text;
  assert.match(otherList, /auto_ok/);
  assert.doesNotMatch(otherList, /needs_owner/, "only its own rule");
  assert.equal((await otherMcp("conn_rule_delete", { rule_id: ruleId })).refused, true);
  assert.equal((await t.cmd("GET", "/rules")).data.length, 1);
});
