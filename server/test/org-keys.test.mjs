// Org command keys (migration 0014): a commander key bound to ONE organization.
// Made, rotated and revoked by the signed-in owner on the Orgs page, shown once. It acts only in its own
// organization, never approves held results, and cannot touch keys, other organizations, account settings or the admin.
import test from "node:test";
import assert from "node:assert/strict";
import { setup, ADMIN_TOOLS, adminRefused } from "./helpers.mjs";
import { sha256 } from "../src/core.mjs";
import { ceoGuide as ceoGuideFor } from "../src/ceo-guide.mjs";
import { HttpBot } from "../scripts/fake-bots.mjs";

const ORG_KEY = /id="org-key">(conn_o_[A-Za-z0-9_-]+)</;
const cookieOf = (r) => (r.setCookie ?? "").split(";")[0];

// Makes (or rotates) the org key for one organization through the Orgs page, as the signed-in owner.
async function makeKey(t, org, cookie) {
  cookie ??= await t.signIn();
  const r = await t.web("POST", `/orgs/${org}/key`, { cookie });
  assert.equal(r.status, 200, r.html.slice(0, 300));
  const key = ORG_KEY.exec(r.html)?.[1];
  assert.ok(key, "the new org key is shown once");
  return { key, html: r.html, cookie, as: (m, p, body, headers) => t.call(m, p, { key, body, headers }) };
}

test("the owner makes an org command key on the Orgs page: shown once with the CEO prompt for that org, then only its hint", async () => {
  const t = await setup();
  const cookie = await t.signIn();
  const before = await t.web("GET", "/orgs", { cookie });
  assert.match(before.html, /Make org command key/);
  const k = await makeKey(t, "work", cookie);
  assert.ok(k.key.startsWith("conn_o_"));
  // The paste prompt: the existing CEO prompt with the key, plus a line naming the organization.
  assert.match(k.html, /You are my CEO bot for Conn at http:\/\/conn\.test\. Your key: conn_o_/);
  assert.match(k.html, /This key is bound to the organization Work \(work\): it works only there\./);
  const after = await t.web("GET", "/orgs", { cookie });
  assert.ok(!after.html.includes(k.key), "the key is never shown again");
  assert.ok(!/conn_o_/.test(after.html));
  assert.ok(after.html.includes(`Ends in <code>${k.key.slice(-4)}</code>`));
  assert.match(after.html, /action="\/orgs\/work\/key"[^>]*data-confirm[^>]*>[\s\S]*?Rotate/);
  assert.match(after.html, /action="\/orgs\/work\/key\/revoke"/);
  // The other organizations still offer to make one.
  assert.equal((after.html.match(/Make org command key/g) ?? []).length, 3);
  // The master key screen stays.
  const keys = await t.web("GET", "/keys", { cookie });
  assert.match(keys.html, /Your master key/);
  assert.match(keys.html, /href="\/orgs">All orgs</);
});

test("an org key works in its own organization like the master key: bots, tasks, chains, facts, rules, locks, caps, spend, audit, board", async () => {
  const t = await setup();
  const k = await makeKey(t, "work");
  // No header needed: it is bound to Work, even though the account's current organization is Overall.
  const made = await k.as("POST", "/bots", { name: "Work Quote", instructions: "Quote Work jobs" });
  assert.equal(made.status, 200, JSON.stringify(made.data));
  assert.match(made.data.connect_prompt, /You are Work Quote/);
  const bot = await HttpBot.enroll(t.call, made.data.enroll_code);
  const two = await HttpBot.enroll(t.call, (await k.as("POST", "/bots", { name: "Work Two" })).data.enroll_code);
  const masterBots = (await t.call("GET", "/bots", { key: t.commanderKey, headers: { "x-conn-org": "work" } })).data;
  assert.deepEqual(masterBots.map((b) => b.id).sort(), ["work-quote", "work-two"]);
  const task = await k.as("POST", "/tasks", { to: "work-quote", title: "Quote the Smith job", kind: "lead" });
  assert.equal(task.status, 200);
  assert.equal((await k.as("GET", `/tasks/${task.data.id}`)).data.title, "Quote the Smith job");
  assert.equal((await k.as("GET", "/tasks")).data.length, 1);
  const chain = await k.as("POST", "/chains", { steps: [{ to: "work-quote", title: "Step one" }, { to: "work-two", title: "Step two" }] });
  assert.equal(chain.status, 200, JSON.stringify(chain.data));
  assert.equal((await k.as("POST", "/facts/suggest", { name: "work_hours", value: "8 to 5", source: "the owner" })).status, 200);
  assert.equal((await k.as("POST", "/rules", { kind: "money", action: "needs_owner" })).status, 200);
  assert.equal((await k.as("GET", "/rules")).data.length, 1);
  assert.equal((await bot.req("POST", "/locks/take", { name: "doc:work" })).data.ok, true);
  assert.equal((await k.as("GET", "/locks")).data.locks[0].name, "doc:work");
  assert.equal((await k.as("POST", "/locks/break", { name: "doc:work" })).status, 200);
  assert.equal((await k.as("PATCH", "/bots/work-quote/caps", { daily_task_cap: 5 })).data.daily_task_cap, 5);
  assert.equal((await k.as("GET", "/spend")).status, 200);
  assert.equal((await k.as("GET", "/dashboard")).status, 200);
  assert.equal((await k.as("GET", "/heartbeat")).status, 200);
  assert.equal((await k.as("GET", "/groups")).status, 200);
  assert.equal((await k.as("GET", "/data/facts")).status, 200);
  assert.equal((await k.as("POST", "/bots/work-two/archive")).status, 200);
  // The audit trail and created_by say which key did it.
  const rows = (await k.as("GET", "/audit")).data;
  assert.ok(rows.length > 5);
  assert.ok(rows.every((r) => r.org_id === "work"), "only its own organization's rows");
  const assigned = rows.find((r) => r.action === "task_assigned");
  assert.equal(assigned.actor, "org key for work");
  assert.equal(assigned.via, "http");
  assert.ok(rows.some((r) => r.action === "bot_created" && r.actor === "org key for work"));
  // The owner sees it the same way in the whole account's trail.
  const all = (await t.cmd("GET", "/audit?org=work")).data;
  assert.ok(all.some((r) => r.actor === "org key for work" && r.action === "rule_set"));
  // The guide says which org the key is bound to.
  const g = await t.http.fetch(new Request("http://conn.test/guide/ceo?format=json", { headers: { authorization: `Bearer ${k.key}` } }));
  const gj = await g.json();
  assert.equal(gj.for, "org command key for work");
  assert.equal(gj.org, "work");
  assert.match(gj.text, /## Your key: bound to Work \(work\)/);
  assert.match(gj.text, /CEO bot playbook/);
  assert.ok(!gj.text.includes(k.key));
  // The master key's playbook has no such section.
  const gm = await (await t.http.fetch(new Request("http://conn.test/guide/ceo", { headers: { authorization: `Bearer ${t.commanderKey}` } }))).text();
  assert.ok(!/bound to/.test(gm));
  assert.equal(gm, ceoGuideFor("http://conn.test"));
});

test("isolation: an org key cannot read or write another organization's bots, tasks, facts or audit", async () => {
  const t = await setup();
  // Overall (the current org) has its own bot, task, fact suggestion and audit rows, made with the master key.
  const ob = await t.makeBot("Overall Bot");
  const otask = (await t.cmd("POST", "/tasks", { to: ob.id, title: "Overall only" })).data;
  await t.cmd("POST", "/facts/suggest", { name: "overall_secret", value: "OVERALL-ONLY" });
  await t.core.owner.setFact("overall_fact", "OVERALL-FACT");
  const k = await makeKey(t, "work");
  const hdr = (org) => ({ "x-conn-org": org });
  // Naming another organization is refused on every kind of call.
  for (const [m, p, body] of [["GET", "/bots"], ["GET", "/tasks"], ["GET", `/tasks/${otask.id}`], ["POST", "/tasks", { to: ob.id, title: "x" }],
    ["GET", "/data/facts"], ["POST", "/facts/suggest", { name: "x_y", value: "z" }], ["GET", "/audit"], ["GET", "/dashboard"], ["GET", "/rules"]]) {
    const r = await k.as(m, p, body, hdr("overall"));
    assert.equal(r.status, 403, `${m} ${p}: ${JSON.stringify(r.data)}`);
    assert.match(r.data.error, /org command key for work/);
  }
  // In its own organization it sees none of Overall's things.
  assert.deepEqual((await k.as("GET", "/bots")).data, []);
  assert.deepEqual((await k.as("GET", "/tasks")).data, []);
  assert.equal((await k.as("GET", `/tasks/${otask.id}`)).status, 404);
  assert.equal((await k.as("POST", "/tasks", { to: ob.id, title: "steal" })).status, 404);
  assert.equal((await k.as("POST", `/tasks/${otask.id}/cancel`)).status, 409);
  assert.equal((await k.as("POST", `/bots/${ob.id}/revoke`)).status, 404);
  const facts = JSON.stringify((await k.as("GET", "/data/facts")).data);
  assert.ok(!facts.includes("OVERALL"), facts);
  // The audit trail: only Work rows, whatever filter it sends. Owner-level rows and "all" give Work only too.
  assert.equal((await k.as("GET", "/audit?org=overall")).status, 403);
  assert.equal((await k.as("GET", "/audit?org=owner")).status, 403);
  const rows = (await k.as("GET", "/audit?org=all")).data;
  assert.ok(rows.every((r) => r.org_id === "work"));
  assert.ok(!JSON.stringify(rows).includes("Overall Bot"));
  const csv = await t.http.fetch(new Request("http://conn.test/audit.csv", { headers: { authorization: `Bearer ${k.key}` } }));
  assert.equal(csv.status, 200);
  assert.ok(!(await csv.text()).includes("overall"));
  // Org listing and the rollup show its own organization only.
  const orgs = (await k.as("GET", "/orgs")).data;
  assert.deepEqual(orgs.map((o) => o.id), ["work"]);
  assert.equal(orgs[0].acting_on, true);
  const roll = (await k.as("GET", "/orgs/rollup")).data;
  assert.deepEqual(roll.orgs.map((o) => o.id), ["work"]);
  assert.equal(roll.current, "work");
  assert.equal(roll.total.tasks_queued, 0);
  // Overall's bot never sees Work either: its key still works only in Overall.
  assert.equal((await ob.req("POST", "/check-in")).status, 200);
});

test("isolation across accounts: an org key reaches no organization of another account", async () => {
  const t = await setup();
  // A second account, the way a beta user gets one: invite, sign up, then its master key and its own org key.
  const inv = (await t.cmd("POST", "/admin/invites", {})).data;
  const su = await t.web("POST", "/sign-up", { form: { username: "beta.two", email: "beta.two@example.org", password: "a fine long password", password2: "a fine long password", code: inv.code }, headers: { "x-conn-client-ip": "10.9.9.9" } });
  assert.equal(su.status, 303);
  const bCookie = cookieOf(su);
  const bOrg = (await t.web("GET", "/orgs", { cookie: bCookie })).html.match(/action="\/orgs\/([a-z0-9-]+)\/key"/)[1];
  assert.match(bOrg, /-main$/);
  const bk = await makeKey(t, bOrg, bCookie);
  await bk.as("POST", "/bots", { name: "Beta Bot" });
  const ak = await makeKey(t, "work");
  await ak.as("POST", "/bots", { name: "Alpha Bot" });
  // Each key names its own account and organization. Naming the other account's organization is refused.
  assert.equal((await ak.as("GET", "/bots", undefined, { "x-conn-org": bOrg })).status, 403);
  assert.equal((await bk.as("GET", "/bots", undefined, { "x-conn-org": "work" })).status, 403);
  assert.deepEqual((await ak.as("GET", "/bots")).data.map((b) => b.id), ["alpha-bot"]);
  assert.deepEqual((await bk.as("GET", "/bots")).data.map((b) => b.id), ["beta-bot"]);
  assert.deepEqual((await bk.as("GET", "/orgs")).data.map((o) => o.id), [bOrg]);
  assert.ok((await bk.as("GET", "/audit")).data.every((r) => r.org_id === bOrg));
  // The second account's org key is not an admin, even though account #1's would not be either.
  assert.equal((await bk.as("GET", "/admin/accounts")).status, 403);
  // Account #1's owner cannot make a key for the second account's organization.
  const cookie = await t.signIn();
  const cross = await t.web("POST", `/orgs/${bOrg}/key`, { cookie });
  assert.equal(cross.status, 404);
  assert.ok(!/conn_o_/.test(cross.html));
});

test("refusals: an org key cannot touch organizations, keys, account settings, the admin or the owner's pages", async () => {
  const t = await setup();
  const k = await makeKey(t, "work");
  const refused = async (m, p, body, status = 403) => {
    const r = await k.as(m, p, body);
    assert.equal(r.status, status, `${m} ${p}: ${JSON.stringify(r.data)}`);
    return r;
  };
  await t.call("POST", "/bots", { key: t.commanderKey, headers: { "x-conn-org": "work" }, body: { name: "Mover" } });
  await refused("POST", "/orgs", { name: "Sneaky" });
  await refused("PATCH", "/orgs/work", { name: "Renamed" });
  await refused("PATCH", "/orgs/overall", { name: "Renamed" });
  await refused("POST", "/orgs/work/current");
  await refused("POST", "/orgs/overall/current");
  await refused("PATCH", "/bots/mover", { org: "side" });
  await refused("POST", "/settings/silent-alerts", { on: false });
  await refused("GET", "/admin/invites");
  await refused("POST", "/admin/invites", {});
  await refused("GET", "/admin/accounts");
  await refused("POST", "/admin/open-signup", { open: true, slots: 5 });
  await refused("GET", "/roadmap");
  await refused("GET", "/feedback");
  await refused("POST", "/feedback", { kind: "idea", text: "hi" });
  // Nothing changed.
  assert.deepEqual((await t.cmd("GET", "/orgs")).data.map((o) => o.name), ["Overall", "Personal", "Work", "Side"]);
  assert.equal((await t.cmd("GET", "/orgs")).data.find((o) => o.current).id, "overall");
  // The owner API (login and setup links) and the owner's pages do not open for an org key.
  for (const p of ["/owner/setup-link", "/owner/login"]) {
    const r = await t.http.fetch(new Request("http://conn.test" + p, { method: "POST", headers: { authorization: `Bearer ${k.key}` }, body: "{}" }));
    assert.equal(r.status, 401, p);
  }
  assert.equal(await t.signIn(k.key), null, "an org key is never a sign-in");
  for (const p of ["/keys", "/account", "/database", "/welcome", "/admin"]) {
    const r = await t.web("GET", p, { headers: { authorization: `Bearer ${k.key}` } });
    assert.notEqual(r.status, 200, p);
    assert.ok(!/Your master key|Make my master key/.test(r.html), p);
  }
  const rot = await t.web("POST", "/keys/master/rotate", { headers: { authorization: `Bearer ${k.key}` } });
  assert.notEqual(rot.status, 200);
  assert.ok(!/conn_c_/.test(rot.html));
  // It cannot make, rotate or revoke org keys (its own included), nor can any key over the API, even the master key.
  for (const key of [k.key, t.commanderKey]) {
    for (const p of ["/orgs/work/key", "/orgs/side/key", "/orgs/work/key/revoke"]) {
      const r = await t.web("POST", p, { headers: { authorization: `Bearer ${key}` } });
      assert.notEqual(r.status, 200, p);
      assert.ok(!/conn_o_/.test(r.html), p);
    }
  }
  assert.equal((await k.as("GET", "/bots")).status, 200, "the key still works after all those refusals");
  // The core says the same: a session that is not the browser's cannot make one.
  await assert.rejects(t.core.commander.makeOrgKey({ role: "commander", actor: "master key", via: "http", account: "owner", org: "overall" }, "work"), /signed in on the Orgs page/);
  await assert.rejects(t.core.commander.makeOrgKey({ role: "commander", actor: "org key for work", via: "web", account: "owner", org: "work", orgKey: "work" }, "work"), /org command key for work/);
});

test("an org key never approves held results, and the web pages accept nothing from a key", async () => {
  const t = await setup();
  const k = await makeKey(t, "work");
  const made = (await k.as("POST", "/bots", { name: "Worker" })).data;
  const bot = await HttpBot.enroll(t.call, made.enroll_code);
  const task = (await k.as("POST", "/tasks", { to: "worker", title: "No proof" })).data;
  const c = (await bot.req("POST", "/tasks/claim")).data;
  await bot.req("POST", `/tasks/${task.id}/result`, { claim_id: c.claim_id, result: "done, no proof" });
  await bot.req("POST", "/facts/suggest", { name: "work_price", value: "$100", source: "chat" });
  const auth = { authorization: `Bearer ${k.key}` };
  assert.notEqual((await t.web("POST", `/task/${task.id}/accept`, { headers: auth })).status, 303);
  const sid = (await t.call("GET", "/data/facts?status=suggested", { key: k.key })).data.suggested[0].id;
  assert.notEqual((await t.web("POST", `/database/suggestions/${sid}/approve`, { headers: auth })).status, 303);
  assert.equal((await k.as("GET", `/tasks/${task.id}`)).data.status, "needs_review");
  assert.equal((await k.as("GET", "/data/facts?status=suggested")).data.suggested.length, 1);
});

test("rotation and revoke: a new org key kills the old one at once; revoke kills it; each is in the audit trail with no key", async () => {
  const t = await setup();
  const cookie = await t.signIn();
  const one = await makeKey(t, "work", cookie);
  assert.equal((await one.as("GET", "/bots")).status, 200);
  const two = await makeKey(t, "work", cookie);
  assert.notEqual(one.key, two.key);
  assert.match(two.html, /The old org key for it stopped working/);
  assert.equal((await one.as("GET", "/bots")).status, 401, "the old key died at once");
  assert.equal((await two.as("GET", "/bots")).status, 200);
  // One key per organization: Side's own key is separate and unaffected.
  const side = await makeKey(t, "side", cookie);
  const rv = await t.web("POST", "/orgs/work/key/revoke", { cookie });
  assert.equal(rv.status, 200);
  assert.match(rv.html, /The org command key for Work is revoked/);
  assert.equal((await two.as("GET", "/bots")).status, 401);
  assert.equal((await side.as("GET", "/bots")).status, 200);
  const again = await t.web("POST", "/orgs/work/key/revoke", { cookie });
  assert.equal(again.status, 409);
  const rows = (await t.cmd("GET", "/audit?org=work")).data.filter((r) => /^org_key_/.test(r.action));
  assert.deepEqual(rows.map((r) => r.action).sort(), ["org_key_made", "org_key_revoked", "org_key_rotated"]);
  assert.ok(rows.every((r) => r.actor === "master key" && r.via === "web" && r.target === "org key:work"));
  const text = JSON.stringify(rows);
  for (const key of [one.key, two.key]) { assert.ok(!text.includes(key)); assert.ok(!text.includes(await sha256(key))); }
  assert.ok(text.includes(two.key.slice(-4)), "the hint is kept, for the owner");
});

test("MCP with an org key in the header: its org only, the guide names it, org and key tools are refused", async () => {
  const t = await setup();
  await t.makeBot("Overall Bot");
  const k = await makeKey(t, "work");
  const m = await t.mcp(k.key);
  assert.match(m.client.getInstructions() ?? "", /org command key \(it starts conn_o_\)/);
  const orgs = await m("conn_orgs_list");
  assert.equal(orgs.refused, false, orgs.text);
  assert.deepEqual(orgs.data.map((o) => o.id), ["work"]);
  const made = await m("conn_bot_create", { name: "MCP Bot" });
  assert.equal(made.refused, false, made.text);
  assert.deepEqual((await m("conn_list_bots")).data.map((b) => b.id), ["mcp-bot"]);
  assert.equal((await m("conn_assign_task", { to: "mcp-bot", title: "From MCP" })).refused, false);
  assert.equal((await m("conn_suggest_fact", { name: "work_note", value: "hello", source: "test" })).refused, false);
  assert.equal((await m("conn_rule_set", { kind: "money", action: "needs_owner" })).refused, false);
  // Another organization, by argument: refused.
  const other = await m("conn_list_bots", { org: "overall" });
  assert.equal(other.refused, true);
  assert.match(other.text, /org command key for work/);
  for (const [name, args] of [["conn_org_create", { name: "X" }], ["conn_org_rename", { org_id: "work", name: "Y" }], ["conn_bot_move", { bot_id: "mcp-bot", to_org: "side" }],
    ["conn_audit_query", { filter_org: "overall" }], ["conn_roadmap_read", {}], ["conn_feedback_submit", { kind: "idea", text: "x" }]]) {
    const r = await m(name, args);
    assert.equal(r.refused, true, `${name}: ${r.text}`);
  }
  // The admin tools: not listed for an org key (even account #1's), and refused by name.
  assert.ok(!(await m.client.listTools()).tools.some((x) => ADMIN_TOOLS.includes(x.name)), "an org key is not shown the admin tools");
  for (const name of ADMIN_TOOLS) assert.ok(await adminRefused(m, name), `${name} by name`);
  const audit = await m("conn_audit_query", {});
  assert.equal(audit.refused, false);
  assert.ok(audit.data.every((r) => r.org_id === "work"));
  assert.ok(audit.data.some((r) => r.actor === "org key for work" && r.via === "mcp"));
  // The guide: the tool and the prompt are the same playbook, with the bound section.
  const g = await m("conn_guide");
  assert.match(g.text, /## Your key: bound to Work \(work\)/);
  const p = await m.client.getPrompt({ name: "conn_ceo_start", arguments: {} });
  assert.equal(p.messages[0].content.text, g.text);
  assert.ok(!g.text.includes(k.key));
  await m.client.close();
  // The same key passed as the key argument instead of the header works the same.
  const bare = await t.mcp();
  assert.deepEqual((await bare("conn_orgs_list", { key: k.key })).data.map((o) => o.id), ["work"]);
  await bare.client.close();
});

test("no key in any response except the one-time display: not the key, not its fingerprint", async () => {
  const t = await setup();
  const cookie = await t.signIn();
  const k = await makeKey(t, "work", cookie);
  const hash = await sha256(k.key);
  const seen = [];
  const grab = async (r) => { seen.push(typeof r === "string" ? r : JSON.stringify(r.data ?? r.html ?? r)); return r; };
  for (const p of ["/orgs", "/orgs/rollup", "/audit", "/bots", "/dashboard", "/heartbeat"]) { await grab(await k.as("GET", p)); await grab(await t.cmd("GET", p)); }
  await grab(await t.cmd("GET", "/audit?org=all"));
  await grab(await t.cmd("GET", "/audit?org=owner"));
  for (const p of ["/orgs", "/audit", "/keys", "/", "/audit.csv"]) await grab(await t.web("GET", p, { cookie }));
  const g = await t.http.fetch(new Request("http://conn.test/guide/ceo?format=json", { headers: { authorization: `Bearer ${k.key}` } }));
  await grab(await g.text());
  const m = await t.mcp(k.key);
  for (const name of ["conn_orgs_list", "conn_orgs_rollup", "conn_audit_query", "conn_fleet_status"]) await grab((await m(name)).text);
  await m.client.close();
  const all = seen.join("\n");
  assert.ok(!all.includes(k.key), "the key is never in a later answer");
  assert.ok(!all.includes(hash), "nor its fingerprint");
  assert.ok(!all.includes("command_key_hash"));
  // The store never hands out the fingerprint either.
  const rows = await t.store.listOrgs();
  assert.ok(rows.every((o) => !("command_key_hash" in o)));
  assert.ok(!("command_key_hash" in (await t.store.getOrg("work"))));
});
