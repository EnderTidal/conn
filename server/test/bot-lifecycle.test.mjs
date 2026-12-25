// Archive, restore and delete bots; the Keys page splits active and inactive.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { HttpBot } from "../scripts/fake-bots.mjs";

test("archive revokes the key, hides the bot from the board, keeps its tasks and history, and releases claimed work", async () => {
  const c = await setup();
  await c.cmd("POST", "/groups", { name: "Desk", facts: [] });
  const bot = await c.makeBot("Quote Bot");
  await c.cmd("PUT", "/bots/quote-bot/groups", { groups: ["desk"] });
  const t = (await c.cmd("POST", "/tasks", { to: "quote-bot", title: "Follow up" })).data;
  await bot.claim();
  const a = await c.cmd("POST", "/bots/quote-bot/archive");
  assert.equal(a.status, 200); assert.equal(a.data.status, "archived");
  assert.equal((await bot.checkIn()).status, 401, "its key is dead");
  assert.equal((await c.cmd("GET", `/tasks/${t.id}`)).data.status, "queued", "claimed work goes back to the queue");
  assert.equal((await c.cmd("GET", `/tasks/${t.id}`)).data.to, "quote-bot", "the task is kept");
  const board = (await c.cmd("GET", "/dashboard")).data;
  assert.ok(!board.bots.some((b) => b.id === "quote-bot"), "not on the board");
  assert.equal((await c.cmd("POST", "/tasks", { to: "quote-bot", title: "x" })).status, 404, "no new work for it");
  assert.equal((await c.cmd("POST", "/bots/quote-bot/archive")).status, 409);
  assert.equal((await c.cmd("POST", "/bots/quote-bot/enroll-code")).status, 409, "restore first");
  assert.equal((await c.cmd("GET", "/bots")).data.find((b) => b.id === "quote-bot").status, "archived");
  const audit = (await c.cmd("GET", "/audit?action=bot_archived")).data;
  assert.equal(audit[0].before.status, "active"); assert.equal(audit[0].after.status, "archived");
});

test("restore gives a fresh connect code; the old key never comes back", async () => {
  const c = await setup();
  const bot = await c.makeBot("Quote Bot");
  await c.cmd("POST", "/bots/quote-bot/archive");
  assert.equal((await c.cmd("POST", "/bots/quote-bot/restore")).status, 200);
  assert.equal((await c.cmd("POST", "/bots/quote-bot/restore")).status, 409, "only an archived bot is restored");
  const c2 = await c.cmd("POST", "/bots/quote-bot/enroll-code");
  const again = await HttpBot.enroll(c.call, c2.data.enroll_code);
  assert.equal((await again.checkIn()).status, 200);
  assert.equal((await bot.checkIn()).status, 401);
  assert.ok((await c.cmd("GET", "/audit?action=bot_restored")).data.length === 1);
});

test("delete: only an archived bot, only with its name typed; tasks and the audit trail stay", async () => {
  const c = await setup();
  await c.cmd("POST", "/groups", { name: "Desk", facts: [] });
  await c.makeBot("Quote Bot");
  await c.cmd("PUT", "/bots/quote-bot/groups", { groups: ["desk"] });
  const t = (await c.cmd("POST", "/tasks", { to: "quote-bot", title: "Follow up" })).data;
  assert.equal((await c.cmd("POST", "/bots/quote-bot/delete", { confirm: "Quote Bot" })).status, 409, "archive first");
  await c.cmd("POST", "/bots/quote-bot/archive");
  assert.equal((await c.cmd("POST", "/bots/quote-bot/delete", { confirm: "quote bot" })).status, 400, "the name exactly");
  assert.equal((await c.cmd("POST", "/bots/quote-bot/delete", {})).status, 400);
  const del = await c.cmd("POST", "/bots/quote-bot/delete", { confirm: "Quote Bot" });
  assert.equal(del.status, 200); assert.equal(del.data.tasks_kept, 1);
  assert.ok(!(await c.cmd("GET", "/bots")).data.some((b) => b.id === "quote-bot"));
  assert.ok(!(await c.cmd("GET", "/groups")).data.find((g) => g.id === "desk").members.includes("quote-bot"), "group links gone");
  assert.equal((await c.cmd("GET", `/tasks/${t.id}`)).data.to, "quote-bot", "the task keeps the bot id as text");
  const audit = (await c.cmd("GET", "/audit")).data;
  assert.ok(audit.some((r) => r.action === "bot_created" && r.detail === "quote-bot"), "older audit rows are untouched");
  const d = audit.find((r) => r.action === "bot_deleted");
  assert.equal(d.before.name, "Quote Bot"); assert.deepEqual(d.before.groups, ["desk"]);
});

test("MCP: conn_bot_archive, conn_bot_restore and conn_bot_delete; a bridge key is refused", async () => {
  const c = await setup();
  const bot = await c.makeBot("Quote Bot");
  const worker = await c.mcp(bot.key);
  assert.ok((await worker("conn_bot_archive", { bot_id: "quote-bot" })).refused);
  await worker.client.close();
  const boss = await c.mcp(c.commanderKey);
  assert.equal((await boss("conn_bot_archive", { bot_id: "quote-bot" })).data.status, "archived");
  assert.ok((await boss("conn_bot_restore", { bot_id: "quote-bot" })).data.enroll_code);
  await boss("conn_bot_archive", { bot_id: "quote-bot" });
  assert.ok((await boss("conn_bot_delete", { bot_id: "quote-bot", confirm_name: "Nope" })).refused);
  assert.equal((await boss("conn_bot_delete", { bot_id: "quote-bot", confirm_name: "Quote Bot" })).data.deleted, true);
  await boss.client.close();
  const via = (await c.cmd("GET", "/audit?action=bot_deleted")).data[0].via;
  assert.equal(via, "mcp");
});

test("the Keys page: active bots, and inactive (revoked and archived) folded away with a count; archive, restore and delete from the page", async () => {
  const c = await setup();
  await c.store.setSetting("onboarded", "1");
  await c.store.setSetting("product_data", "off");
  const cookie = await c.signIn();
  await c.makeBot("Quote Bot"); await c.makeBot("Books Bot"); await c.makeBot("Old Bot");
  await c.cmd("POST", "/bots/old-bot/revoke");
  assert.equal((await c.web("POST", "/keys/bots/books-bot/archive", { cookie })).status, 303);
  const page = (await c.web("GET", "/keys", { cookie })).html;
  assert.ok(page.includes("Active bots (1)"));
  assert.ok(page.includes('<details class="inactive"><summary>Inactive (2)</summary>'));
  const [active, inactive] = page.split("Inactive (2)");
  assert.ok(active.includes("Quote Bot") && !active.includes("Books Bot") && !active.includes("Old Bot"));
  assert.ok(inactive.includes("Books Bot") && inactive.includes("Old Bot") && inactive.includes("/keys/bots/books-bot/delete"));
  const wrong = await c.web("POST", "/keys/bots/books-bot/delete", { cookie, form: { confirm: "Books" } });
  assert.equal(wrong.status, 400); assert.ok(wrong.html.includes("type the bot&#39;s name") || wrong.html.includes("type the bot"));
  assert.equal((await c.web("POST", "/keys/bots/books-bot/delete", { cookie, form: { confirm: "Books Bot" } })).status, 303);
  assert.ok(!(await c.web("GET", "/keys", { cookie })).html.includes("Books Bot"));
  await c.web("POST", "/keys/bots/old-bot/archive", { cookie });
  const restored = await c.web("POST", "/keys/bots/old-bot/restore", { cookie });
  assert.equal(restored.status, 200); assert.ok(restored.html.includes("One-time connect code"));
  const board = (await c.web("GET", "/", { cookie })).html;
  assert.ok(board.includes("Quote Bot"));
});
