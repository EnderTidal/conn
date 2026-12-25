// From a test with a real bot: a bot that could not do a task reported
// "Blocked, not completed" with proof and no status, so Conn marked it done. The bot was never told
// about status "failed". The rules page, the route list and the MCP tool now say how to report it.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { HttpBot } from "../scripts/fake-bots.mjs";
import { BOT_ROUTES } from "../src/core.mjs";

test("the bot's rules and route list say how to report a task it could not do", async () => {
  const route = BOT_ROUTES.find((r) => r.path === "/tasks/<id>/result");
  assert.match(route.body, /status\?/);
  assert.match(route.does, /"failed"/);
  const t = await setup();
  const r = await t.cmd("POST", "/bots", { name: "Blocked Bot", instructions: "" });
  const bot = await HttpBot.enroll(t.call, r.data.enroll_code);
  const os = (await bot.req("GET", "/os")).data;
  assert.match(os.rules, /status "failed"/);
  assert.match(os.rules, /Never invent a result/);
});

test("a result sent with status failed is failed, not done, even with proof", async () => {
  const t = await setup();
  const r = await t.cmd("POST", "/bots", { name: "Blocked Bot", instructions: "" });
  const bot = await HttpBot.enroll(t.call, r.data.enroll_code);
  const made = await t.cmd("POST", "/tasks", { to: r.data.bot.id, title: "read a private file" });
  const claim = (await bot.req("POST", "/tasks/claim")).data;
  const out = await bot.req("POST", `/tasks/${made.data.id}/result`, { claim_id: claim.claim_id, result: "Blocked: I have no access to that file.", proof: "no such file in my facts", status: "failed" });
  assert.equal(out.status, 200, JSON.stringify(out.data));
  assert.equal((await t.cmd("GET", `/tasks/${made.data.id}`)).data.status, "failed");
});
