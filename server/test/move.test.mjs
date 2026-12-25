// Moving a bot between organizations of one account.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { HttpBot } from "../scripts/fake-bots.mjs";

async function seeded() {
  const t = await setup({ maxAccounts: 5 });
  await t.core.owner.setFact("business_hours", "OVERALL-ONLY 8-5");
  await t.cmd("POST", "/groups", { id: "front-desk", name: "Front desk", facts: ["business_hours"] });
  const made = (await t.cmd("POST", "/bots", { id: "quote-bot", name: "Quote Bot", groups: ["front-desk"] })).data;
  const bot = await HttpBot.enroll(t.call, made.enroll_code);
  const done = (await t.cmd("POST", "/tasks", { to: "quote-bot", title: "first" })).data;
  const c = (await bot.claim()).data;
  await bot.req("POST", `/tasks/${done.id}/result`, { claim_id: c.claim_id, result: "ok", proof: "rows",
    files: [{ name: "a.csv", content_base64: Buffer.from("a\n1\n").toString("base64") }] });
  const working = (await t.cmd("POST", "/tasks", { to: "quote-bot", title: "second" })).data;
  await bot.claim();
  const queued = (await t.cmd("POST", "/tasks", { to: "quote-bot", title: "third" })).data;
  return { t, bot, done, working, queued };
}
const inOrg = (t, org) => (m, p, body) => t.call(m, p, { key: t.commanderKey, body, headers: { "x-conn-org": org } });

test("PATCH /bots/<id> {org}: the bot and its open tasks move; its key works there; groups drop; done work stays; audited", async () => {
  const { t, bot, done, working, queued } = await seeded();
  assert.equal((await bot.req("GET", "/facts/business_hours")).status, 200, "before: it sees the fact");
  const r = await t.cmd("PATCH", "/bots/quote-bot", { org: "side" });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.from, "overall"); assert.equal(r.data.to, "side");
  assert.deepEqual(r.data.groups_dropped, ["front-desk"]); assert.match(r.data.note, /groups belong to one organization/);
  assert.deepEqual(r.data.tasks_moved.sort(), [working.id, queued.id].sort());
  const ov = inOrg(t, "overall"), side = inOrg(t, "side");
  assert.ok(!(await ov("GET", "/bots")).data.some((b) => b.id === "quote-bot"));
  const there = (await side("GET", "/bots")).data.find((b) => b.id === "quote-bot");
  assert.ok(there); assert.deepEqual(there.groups, []);
  assert.equal((await ov("GET", `/tasks/${done.id}`)).data.status, "done", "done tasks stay");
  assert.equal((await ov("GET", `/tasks/${done.id}`)).data.attachments.length, 1, "files stay");
  assert.equal((await side("GET", `/tasks/${working.id}`)).data.status, "queued", "a claimed task is put back in the queue");
  assert.equal((await side("GET", `/tasks/${queued.id}`)).data.status, "queued");
  assert.equal((await ov("GET", `/tasks/${queued.id}`)).status, 404);
  assert.deepEqual((await ov("GET", "/groups")).data[0].members, []);
  // The key still works, now bound to Side, and sees nothing of Overall.
  assert.equal((await bot.checkIn()).status, 200);
  const f = await bot.req("GET", "/facts/business_hours");
  assert.ok(f.status >= 400 && !JSON.stringify(f.data).includes("OVERALL-ONLY"), "a moved bot cannot see the old organization's facts");
  assert.ok(!JSON.stringify((await bot.req("GET", "/facts")).data).includes("OVERALL-ONLY"));
  assert.ok(!JSON.stringify((await bot.checkIn()).data).includes("OVERALL-ONLY"));
  assert.ok((await bot.req("GET", `/tasks/${done.id}`)).status >= 400, "nor the old organization's done tasks");
  const next = (await bot.claim()).data;
  assert.ok([working.id, queued.id].includes(next.task.id), "it picks up its moved work");
  // Audited once, with from and to.
  for (const call of [ov, side]) {
    const a = (await call("GET", "/audit?action=bot_moved")).data;
    assert.equal(a.length, 1); assert.equal(a[0].before.org, "overall"); assert.equal(a[0].after.org, "side"); assert.deepEqual(a[0].before.groups, ["front-desk"]);
  }
  // The old audit rows stay in Overall.
  assert.ok((await ov("GET", "/audit?action=bot_created")).data.some((x) => x.detail === "quote-bot"));
});

test("a move is refused to another account's organization, to the same one, on a name clash, mixed with other fields, and to a bot key", async () => {
  const { t, bot } = await seeded();
  assert.equal((await t.cmd("PATCH", "/bots/quote-bot", { org: "overall" })).status, 409);
  assert.equal((await t.cmd("PATCH", "/bots/quote-bot", { org: "nope" })).status, 404);
  assert.equal((await t.cmd("PATCH", "/bots/quote-bot", { org: "side", name: "x" })).status, 400);
  assert.equal((await bot.req("PATCH", "/bots/quote-bot", { org: "side" })).status, 403);
  await inOrg(t, "work")("POST", "/bots", { id: "quote-bot", name: "Quote Bot" });
  assert.equal((await t.cmd("PATCH", "/bots/quote-bot", { org: "work" })).status, 409);
  // A second account cannot move into account #1's organizations, nor move account #1's bots.
  const code = (await t.cmd("POST", "/admin/invites", {})).data.code;
  const su = await t.web("POST", "/sign-up", { form: { username: "b.user", email: "b@example.org", password: "a fine long password", password2: "a fine long password", code }, headers: { "x-conn-client-ip": "10.9.9.9" } });
  const cookie = su.setCookie.split(";")[0];
  const key = /id="master-key">(conn_c_[A-Za-z0-9_-]+)</.exec((await t.web("POST", "/keys/master/rotate", { cookie, form: { next: "welcome" } })).html)[1];
  await t.call("POST", "/bots", { key, body: { id: "b-bot", name: "B" } });
  assert.equal((await t.call("PATCH", "/bots/b-bot", { key, body: { org: "side" } })).status, 404);
  assert.ok((await t.call("PATCH", "/bots/quote-bot", { key, body: { org: "side" } })).status >= 400);
  assert.ok((await inOrg(t, "overall")("GET", "/bots")).data.some((b) => b.id === "quote-bot"), "account #1's bot did not move");
});

test("conn_bot_move in MCP and Move to org on the Keys page", async () => {
  const { t } = await seeded();
  const m = await t.mcp(t.commanderKey);
  const r = await m("conn_bot_move", { bot_id: "quote-bot", to_org: "work" });
  assert.ok(!r.refused, r.text); assert.equal(r.data.to, "work");
  const cookie = await t.signIn();
  await t.web("POST", "/org", { cookie, form: { org: "work" } });
  const keys = await t.web("GET", "/keys", { cookie });
  assert.match(keys.html, /action="\/keys\/bots\/quote-bot\/move"/); assert.match(keys.html, /Move to org/);
  const moved = await t.web("POST", "/keys/bots/quote-bot/move", { cookie, form: { org: "side" } });
  assert.equal(moved.status, 200, moved.html.slice(0, 300)); assert.match(moved.html, /Moved\. Its key still works, now in side/);
  assert.ok((await inOrg(t, "side")("GET", "/bots")).data.some((b) => b.id === "quote-bot"));
});
