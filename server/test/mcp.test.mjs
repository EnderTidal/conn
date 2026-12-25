import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";

// The MCP door and the HTTP door share one core, so the same rules hold through either.
for (const [label, viaHeader] of [["connection header", true], ["tool argument", false]]) {
  test(`MCP, key in ${label}: full round trip and own facts only`, async () => {
    const { core, cmd, call, mcp } = await setup();
    await core.owner.setFact("business_hours", "8-5"); await core.owner.setFact("price_list_code", "PRICE-1", "internal");
    await core.owner.setFact("fake_tax_code", "TAX-1", "restricted");
    const code = (await cmd("POST", "/bots", { name: "Books Bot", scope: ["business_hours", "fake_tax_code"] })).data.enroll_code;
    const key = (await call("POST", "/enroll", { body: { code } })).data.bridge_key;
    const bot = await mcp(viaHeader ? key : undefined);
    const k = viaHeader ? {} : { key };
    const ci = await bot("conn_check_in", k);
    assert.equal(ci.data.you_are, "Books Bot"); assert.match(ci.text, /TAX-1/); assert.doesNotMatch(ci.text, /PRICE/);
    assert.ok((await bot("conn_get_fact", { name: "price_list_code", ...k })).refused);
    const t = (await cmd("POST", "/tasks", { to: "books-bot", title: "count invoices" })).data;
    const c = (await bot("conn_get_next_task", k)).data;
    assert.equal(c.task.id, t.id);
    assert.ok(!(await bot("conn_report_progress", { task_id: t.id, claim_id: c.claim_id, note: "half way", ...k })).refused);
    const r = (await bot("conn_report_result", { task_id: t.id, claim_id: c.claim_id, result: "3", proof: "ledger rows 4-6", ...k })).data;
    assert.equal(r.status, "done");
    assert.equal((await cmd("GET", `/tasks/${t.id}`)).data.progress[0].note, "half way");
    await bot.client.close();
  });
}

test("MCP: no key, wrong key and two different keys are refused", async () => {
  const { cmd, call, mcp, commanderKey } = await setup();
  const code = (await cmd("POST", "/bots", { name: "A" })).data.enroll_code;
  const key = (await call("POST", "/enroll", { body: { code } })).data.bridge_key;
  assert.ok((await (await mcp())("conn_check_in")).refused);
  assert.ok((await (await mcp("conn_b_wrong"))("conn_check_in")).refused);
  assert.ok((await (await mcp(key))("conn_check_in", { key: commanderKey })).refused);
});

test("MCP: a bridge key cannot assign tasks or see the fleet", async () => {
  const { cmd, call, mcp } = await setup();
  const code = (await cmd("POST", "/bots", { name: "A" })).data.enroll_code;
  const bot = await mcp((await call("POST", "/enroll", { body: { code } })).data.bridge_key);
  const r = await bot("conn_assign_task", { to: "a", title: "self-assigned" });
  assert.ok(r.refused); assert.match(r.text, /only the commander key/);
  assert.ok((await bot("conn_list_bots")).refused);
  assert.ok((await bot("conn_fleet_status")).refused);
  assert.equal((await cmd("GET", "/tasks")).data.length, 0);
});

test("MCP: the commander can assign and read, and has no approve tool but the two for suggested facts and rows", async () => {
  const { mcp, commanderKey, makeBot } = await setup();
  const bot = await makeBot("A");
  const boss = await mcp(commanderKey);
  const t = (await boss("conn_assign_task", { to: "a", title: "from an MCP commander" })).data;
  await bot.workOnce(async () => ({ result: "ok", proof: "p" }));
  assert.equal((await boss("conn_get_task", { task_id: t.id })).data.status, "done");
  assert.equal((await boss("conn_list_bots")).data[0].id, "a");
  const { tools } = await boss.client.listTools();
  assert.ok(!tools.some((x) => /approve/i.test(x.name) && !/^conn_(corpus|facts)_approve$/.test(x.name)), "nothing approves a result");
  assert.ok(tools.every((x) => x.inputSchema.properties.key), "every tool takes a key");
});

test("the same task works from an HTTP commander and an MCP commander", async () => {
  const { cmd, mcp, commanderKey, makeBot } = await setup();
  const bot = await makeBot("A");
  const boss = await mcp(commanderKey);
  await cmd("POST", "/tasks", { to: "a", title: "same job" });
  await boss("conn_assign_task", { to: "a", title: "same job" });
  const done = [await bot.workOnce(async () => ({ result: "r", proof: "p" })), await bot.workOnce(async () => ({ result: "r", proof: "p" }))];
  assert.deepEqual(done.map((d) => d.status), ["done", "done"]);
});
