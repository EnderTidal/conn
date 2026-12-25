// Bots hand in files and table data with results, and the owner can have them emailed.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { HttpBot } from "../scripts/fake-bots.mjs";

const ORIGIN = { origin: "http://conn.test" };
const b64 = (buf) => Buffer.from(buf).toString("base64");
const PNG = b64(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)]));
const CSV = b64("name,phone\nSmith,555-0100\n=cmd,1\n");
const big = (bytes) => b64(Buffer.alloc(bytes, 65));

async function oneTask(t, org = "overall", name = "Sheet Bot") {
  const h = { "x-conn-org": org };
  const made = (await t.call("POST", "/bots", { key: t.commanderKey, headers: h, body: { name } })).data;
  const bot = await HttpBot.enroll(t.call, made.enroll_code);
  const task = (await t.call("POST", "/tasks", { key: t.commanderKey, headers: h, body: { to: made.bot.id, title: "Build the lead sheet" } })).data;
  const c = (await bot.claim()).data;
  return { bot, task, claim: c.claim_id, botId: made.bot.id };
}

test("a result carries files and a table; the commander sees the list, never the contents", async () => {
  const t = await setup();
  const { bot, task, claim } = await oneTask(t);
  const p = await bot.req("POST", `/tasks/${task.id}/progress`, { claim_id: claim, note: "Part 1", files: [{ name: "part1.txt", mime: "text/plain", content_base64: b64("first half") }] });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  const r = await bot.req("POST", `/tasks/${task.id}/result`, { claim_id: claim, result: "Sheet built", proof: "see leads.csv",
    files: [{ name: "leads.csv", mime: "text/csv", content_base64: CSV }, { name: "chart.png", mime: "image/png", content_base64: PNG }],
    table: { columns: ["Name", "Phone"], rows: [["Smith", "555-0100"], ["Jones", 5550101]] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.files.length, 2);
  assert.deepEqual(r.data.table, { columns: 2, rows: 2 });
  const back = (await t.cmd("GET", `/tasks/${task.id}`)).data;
  assert.deepEqual(back.attachments.map((f) => [f.name, f.mime, f.part]), [["part1.txt", "text/plain", "progress"], ["leads.csv", "text/csv", "result"], ["chart.png", "image/png", "result"]]);
  assert.ok(!JSON.stringify(back).includes(CSV) && !("base64" in back.attachments[0]));
  assert.equal(back.table.rows[1][1], 5550101);
  // The bot's own view of the task also lists them.
  assert.equal((await bot.req("GET", `/tasks/${task.id}`)).status, 200);
  // Audit: one row per upload with name, size and type, never the contents.
  const rows = (await t.cmd("GET", "/audit?action=file_uploaded")).data;
  assert.equal(rows.length, 3);
  assert.ok(rows.every((x) => x.actor === `bot:${"sheet-bot"}` && x.after.size > 0 && x.after.mime));
  assert.ok(!JSON.stringify(await t.store.queryAudit({ limit: 1000 })).includes(CSV));
  assert.equal((await t.cmd("GET", "/audit?action=table_uploaded")).data.length, 1);
});

test("size and type refusals say the limit and the file's size; nothing is stored", async () => {
  const t = await setup();
  const { bot, task, claim } = await oneTask(t);
  const one = await bot.req("POST", `/tasks/${task.id}/result`, { claim_id: claim, result: "x", files: [{ name: "huge.csv", content_base64: big(1_600_000) }] });
  assert.equal(one.status, 413);
  assert.match(one.data.error, /huge\.csv is 1\.6 MB\. The limit is 1\.5 MB a file and 5 MB for one result\./);
  assert.match(one.data.error, /Split it|link/);
  const four = Array.from({ length: 4 }, (_, i) => ({ name: `part${i}.csv`, content_base64: big(1_400_000) }));
  const tot = await bot.req("POST", `/tasks/${task.id}/result`, { claim_id: claim, result: "x", files: four });
  assert.equal(tot.status, 413);
  assert.match(tot.data.error, /more than 5\.0 MB/);
  assert.equal((await bot.req("POST", `/tasks/${task.id}/result`, { claim_id: claim, result: "x", files: [{ name: "run.exe", content_base64: b64("MZ") }] })).status, 415);
  assert.equal((await bot.req("POST", `/tasks/${task.id}/result`, { claim_id: claim, result: "x", files: [{ name: "fake.png", content_base64: b64("not a png at all") }] })).status, 415);
  assert.equal((await bot.req("POST", `/tasks/${task.id}/result`, { claim_id: claim, result: "x", files: [{ name: "a.csv", mime: "application/pdf", content_base64: CSV }] })).status, 415);
  // Still claimed, no files: the bot can try again with smaller parts.
  const after = (await t.cmd("GET", `/tasks/${task.id}`)).data;
  assert.equal(after.status, "claimed");
  assert.equal(after.attachments.length, 0);
  assert.equal((await bot.req("POST", `/tasks/${task.id}/result`, { claim_id: claim, result: "ok", proof: "p", files: [{ name: "ok.csv", content_base64: CSV }] })).status, 200);
});

test("wrong organization: a Work bot cannot hand files to a Side task, and the owner sees files only in their org", async () => {
  const t = await setup();
  const a = await oneTask(t, "side", "Bot");
  await a.bot.req("POST", `/tasks/${a.task.id}/result`, { claim_id: a.claim, result: "Side", proof: "p", files: [{ name: "side.csv", content_base64: CSV }] });
  const k = await oneTask(t, "work", "Bot");
  const cross = await k.bot.req("POST", `/tasks/${a.task.id}/result`, { claim_id: a.claim, result: "sneak", files: [{ name: "x.csv", content_base64: CSV }] });
  assert.equal(cross.status, 404);
  const fid = (await t.call("GET", `/tasks/${a.task.id}`, { key: t.commanderKey, headers: { "x-conn-org": "side" } })).data.attachments[0].id;
  const cookie = await t.signIn();
  await t.web("POST", "/org", { cookie, form: { org: "work", next: "/" }, headers: ORIGIN });
  const wrong = await t.web("GET", `/task/${a.task.id}/files/${fid}`, { cookie });
  assert.notEqual(wrong.status, 200);
  assert.ok(!wrong.html.includes("Smith"));
  await t.web("POST", "/org", { cookie, form: { org: "side", next: "/" }, headers: ORIGIN });
  assert.equal((await t.web("GET", `/task/${a.task.id}/files/${fid}`, { cookie })).status, 200);
});

test("downloads need the owner's signed-in session; the task page previews safely", async () => {
  const t = await setup();
  const { bot, task, claim } = await oneTask(t);
  await bot.req("POST", `/tasks/${task.id}/result`, { claim_id: claim, result: "<script>alert(1)</script>", proof: "p",
    files: [{ name: "leads.csv", content_base64: CSV }, { name: "chart.png", content_base64: PNG }, { name: "notes.md", content_base64: b64("<img src=x onerror=alert(1)>") }],
    table: { columns: ["<b>Name</b>"], rows: [["=HYPERLINK(1)"]] } });
  const files = (await t.cmd("GET", `/tasks/${task.id}`)).data.attachments;
  const path = `/task/${task.id}/files/${files[0].id}`;
  assert.equal((await t.web("GET", path)).status, 303); // signed out
  assert.equal((await t.web("GET", path, { headers: { authorization: `Bearer ${bot.key}` } })).status, 303); // a bridge key is not signed in
  assert.equal((await t.web("GET", path, { headers: { authorization: `Bearer ${t.commanderKey}` } })).status, 403); // even the master key
  const cookie = await t.signIn();
  const dl = await t.web("GET", path, { cookie });
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get("content-type"), "application/octet-stream");
  assert.match(dl.headers.get("content-disposition"), /attachment; filename="leads.csv"/);
  assert.match(dl.headers.get("content-security-policy"), /sandbox/);
  assert.equal(dl.html, "name,phone\nSmith,555-0100\n=cmd,1\n");
  const img = await t.web("GET", `/task/${task.id}/files/${files[1].id}?inline=1`, { cookie });
  assert.equal(img.headers.get("content-type"), "image/png");
  const pageHtml = (await t.web("GET", `/task/${task.id}`, { cookie })).html;
  assert.ok(pageHtml.includes("&lt;script&gt;") && !pageHtml.includes("<script>alert"));
  assert.ok(pageHtml.includes("&lt;img src=x") && !pageHtml.includes("<img src=x"));
  assert.ok(pageHtml.includes(`<img src="/task/${task.id}/files/${files[1].id}?inline=1"`));
  assert.ok(pageHtml.includes("&lt;b&gt;Name&lt;/b&gt;"));
  assert.match(pageHtml, /1\.5 MB each and 5 MB for one result/);
  const csv = await t.web("GET", `/task/${task.id}/table.csv`, { cookie });
  assert.equal(csv.html, "<b>Name</b>\r\n'=HYPERLINK(1)\r\n"); // no formulas
  assert.ok((await t.cmd("GET", "/audit?action=file_downloaded")).data.length >= 1);
});

test("MCP: conn_report_result takes files and a table; the rules page explains limits and staying running", async () => {
  const t = await setup();
  const { bot, task, claim } = await oneTask(t);
  const m = await t.mcp(bot.key);
  const r = await m("conn_report_result", { task_id: task.id, claim_id: claim, result: "done", proof: "p",
    files: [{ name: "leads.csv", content_base64: CSV }], table: { columns: ["A"], rows: [["1"]] } });
  assert.ok(!r.refused, r.text);
  assert.equal(r.data.files[0].name, "leads.csv");
  const rules = (await bot.req("GET", "/os")).data.rules;
  assert.match(rules, /1\.5 MB a file, 5 MB for one result/);
  assert.match(rules, /Split it/);
  assert.match(rules, /table: \{"columns"/);
  assert.match(rules, /Your AI has to stay running/);
  const cookie = await t.signIn();
  assert.match((await t.web("GET", "/guide/3", { cookie })).html, /Your AI has to stay running[^]*Grok bot/);
});

test("email me files: hosted sends one email with the files, audited; self-host says hosted only", async () => {
  const sent = [];
  const t = await setup({ mailSend: async (m) => { sent.push(m); } });
  await t.cmd("POST", "/owner/login", { username: "sam", password: "first password 1" });
  await t.cmd("POST", "/owner/login", { email: "owner@example.com" });
  const cookie = (await t.web("POST", "/sign-in", { form: { username: "sam", password: "first password 1" } })).setCookie.split(";")[0];
  const acct = await t.web("GET", "/account", { cookie });
  assert.match(acct.html, /Email me files from bots \(to your account email, owner@example.com\)/);
  // Off by default: nothing is sent.
  const one = await oneTask(t);
  await one.bot.req("POST", `/tasks/${one.task.id}/result`, { claim_id: one.claim, result: "r", proof: "p", files: [{ name: "a.csv", content_base64: CSV }] });
  assert.equal(sent.length, 0);
  await t.web("POST", "/account/email-files", { cookie, form: { on: "1" }, headers: ORIGIN });
  const task2 = (await t.cmd("POST", "/tasks", { to: "sheet-bot", title: "Second sheet" })).data;
  const c2 = (await one.bot.claim()).data;
  await one.bot.req("POST", `/tasks/${task2.id}/result`, { claim_id: c2.claim_id, result: "r", proof: "p", files: [{ name: "leads.csv", content_base64: CSV }] });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "owner@example.com");
  assert.equal(sent[0].from, "files@conningtower.app");
  assert.match(sent[0].raw, /Subject: Sheet Bot finished: Second sheet/);
  assert.match(sent[0].raw, /Content-Disposition: attachment; filename="leads.csv"/);
  assert.ok(sent[0].raw.includes(CSV.slice(0, 40)));
  assert.match(sent[0].raw, new RegExp(`/task/${task2.id}\\?org=overall`));
  const audit = (await t.cmd("GET", "/audit?action=email_sent")).data;
  assert.equal(audit.length, 1);
  assert.match(audit[0].detail, /to @example.com/); assert.ok(!JSON.stringify(audit).includes("owner@example.com"), "the audit names the domain only");
  assert.ok(!JSON.stringify(audit).includes(CSV));
  // Over the email cap: the link only.
  const task3 = (await t.cmd("POST", "/tasks", { to: "sheet-bot", title: "Big one" })).data;
  const c3 = (await one.bot.claim()).data;
  const parts = Array.from({ length: 3 }, (_, i) => ({ name: `p${i}.csv`, content_base64: big(1_400_000) }));
  await one.bot.req("POST", `/tasks/${task3.id}/result`, { claim_id: c3.claim_id, result: "r", proof: "p", files: parts });
  assert.equal(sent.length, 2);
  assert.ok(!/Content-Disposition: attachment/.test(sent[1].raw) && /Too big to attach/.test(sent[1].raw));
  // A failed send is audited and the result still stands.
  const failing = await setup({ mailSend: async () => { throw new Error("mail is down"); } });
  await failing.cmd("POST", "/owner/login", { username: "sam", password: "first password 1" });
  await failing.cmd("POST", "/owner/login", { email: "owner@example.com" });
  await failing.store.setSetting("email_files", "1");
  const f1 = await oneTask(failing);
  const res = await f1.bot.req("POST", `/tasks/${f1.task.id}/result`, { claim_id: f1.claim, result: "r", proof: "p", files: [{ name: "a.csv", content_base64: CSV }] });
  assert.equal(res.data.status, "done");
  assert.match((await failing.cmd("GET", "/audit?action=email_failed")).data[0].detail, /mail is down/);
  // Self-host: no mailer, the setting is shown disabled and says hosted only.
  const plain = await setup();
  const pc = await plain.signIn();
  assert.match((await plain.web("GET", "/account", { cookie: pc })).html, /Hosted only/);
});

test("GET /os gives a new bot its routes: method, path, body and limits, one per route", async () => {
  const t = await setup();
  const { bot } = await oneTask(t);
  const os = (await bot.req("GET", "/os")).data;
  assert.equal(typeof os.rules, "string");
  const has = (m, p) => os.routes.find((r) => r.method === m && r.path === p);
  for (const [m, p] of [["POST", "/check-in"], ["GET", "/tasks"], ["POST", "/tasks/claim"], ["POST", "/tasks/<id>/progress"], ["POST", "/tasks/<id>/result"], ["GET", "/facts"], ["POST", "/facts/suggest"], ["GET", "/os"]])
    assert.ok(has(m, p), `${m} ${p} listed`);
  assert.match(has("POST", "/tasks/<id>/result").body, /files\?, table\?/);
  assert.match(has("POST", "/tasks/<id>/result").limits, /1\.5 MB a file, 5 MB a result/);
  assert.ok(os.routes.every((r) => r.does && !/\n/.test(r.does)));
  assert.match(os.rules, /Routes \(send Authorization: Bearer <your bot key>[^]*POST \/check-in/);
  // Every listed route answers the bot (no 404 from the list).
  assert.notEqual((await bot.req("POST", "/check-in")).status, 404);
  assert.notEqual((await bot.req("GET", "/facts")).status, 404);
  assert.notEqual((await bot.req("GET", "/tasks")).status, 404);
});
