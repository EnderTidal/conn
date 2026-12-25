// Export everything per organization: a zip of plain files, from the All orgs page
// signed in, or GET /export.zip with the master key. Never a key or a fingerprint; restricted facts only when the
// owner asks for them and confirms it on the page, signed in with the password.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { zipFiles, unzipFiles, crc32 } from "../src/zip.mjs";
import { csv, safeName } from "../src/export.mjs";

const td = new TextDecoder();
const text = (files, p) => { const b = files.get(p); assert.ok(b, `${p} is in the zip (have: ${[...files.keys()].slice(0, 40).join(", ")})`); return td.decode(b); };
const ANY_SECRET = /conn_[a-z]_[A-Za-z0-9_-]{10,}|"(key_hash|bridge_key_hash|secret_sealed|pw_hash|pw_salt|enroll_code_hash)"/;

async function raw(t, path, { key, cookie, method = "GET", form, headers = {} } = {}) {
  const res = await t.http.fetch(new Request("http://conn.test" + path, { method,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(cookie ? { cookie, origin: "http://conn.test" } : {}), ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}), ...headers },
    body: form ? new URLSearchParams(form) : undefined, redirect: "manual" }));
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { status: res.status, type: res.headers.get("content-type"), disposition: res.headers.get("content-disposition"), bytes, text: td.decode(bytes) };
}

async function stocked() {
  const t = await setup();
  await t.core.owner.setFact("business_hours", "Mon-Fri 8am-5pm");
  await t.core.owner.setFact("bank_note", "Ask the owner before any bank move", "restricted");
  await t.cmd("POST", "/groups", { name: "Sales", facts: ["business_hours", "bank_note"] });
  const bot = await t.makeBot("Quote Bot", [], "You follow up on quotes.");
  await t.cmd("PUT", `/bots/${bot.id}/groups`, { groups: ["sales"] });
  const made = (await t.cmd("POST", "/tasks", { to: bot.id, title: "Send the Smith quote", brief: "Quote for 2 doors." })).data;
  const claim = (await bot.claim()).data;
  await bot.req("POST", `/tasks/${made.id}/progress`, { claim_id: claim.claim_id, note: "Drafted it" });
  await bot.req("POST", `/tasks/${made.id}/result`, { claim_id: claim.claim_id, result: "Sent the quote.", proof: "email id 42",
    files: [{ name: "quote.txt", mime: "text/plain", content_base64: Buffer.from("Quote: $1,200").toString("base64") }] });
  return { t, bot, made };
}

test("the zip writer and reader: a round trip with UTF-8 names and the right checksums", () => {
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  const z = zipFiles([{ path: "a/README.md", data: "hello" }, { path: "b/caf\u00e9.bin", data: new Uint8Array([0, 1, 2, 255]) }], Date.UTC(2026, 11, 23));
  const out = unzipFiles(z);
  assert.deepEqual([...out.keys()], ["a/README.md", "b/caf\u00e9.bin"]);
  assert.equal(td.decode(out.get("a/README.md")), "hello");
  assert.deepEqual([...out.get("b/caf\u00e9.bin")], [0, 1, 2, 255]);
  assert.equal(safeName("../../etc/passwd"), "passwd");
  assert.equal(safeName("a b/c:d?.pdf"), "c_d_.pdf");
  assert.equal(csv(["a", "b"], [{ a: "=SUM(1)", b: 'say "hi", ok' }]), 'a,b\r\n\'=SUM(1),"say ""hi"", ok"\r\n');
});

test("GET /export.zip with the master key: every part is there, as plain files, with no key or fingerprint", async () => {
  const { t, bot, made } = await stocked();
  const r = await raw(t, "/export.zip?org=overall", { key: t.commanderKey });
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(r.type, "application/zip");
  assert.match(r.disposition, /attachment; filename="conn-export-overall-\d{4}-\d{2}-\d{2}\.zip"/);
  const files = unzipFiles(r.bytes);
  const readme = text(files, "README.md");
  assert.match(readme, /# Conn export/);
  assert.match(readme, /Restricted facts are not in this export/);
  const manifest = JSON.parse(text(files, "manifest.json"));
  assert.equal(manifest.format, "conn-export");
  assert.equal(manifest.version, 1);
  assert.deepEqual(manifest.orgs.map((o) => o.id), ["overall"]);
  assert.equal(manifest.counts.overall.tasks, 1);
  assert.equal(manifest.counts.overall.files, 1);

  const facts = JSON.parse(text(files, "overall/facts.json"));
  assert.equal(facts.facts.find((f) => f.name === "business_hours").value, "Mon-Fri 8am-5pm");
  const hidden = facts.facts.find((f) => f.name === "bank_note");
  assert.equal(hidden.value, null); assert.equal(hidden.value_withheld, true);
  assert.match(text(files, "overall/facts.md"), /## bank_note\n\(restricted: not exported\)/);

  const bots = JSON.parse(text(files, "overall/bots.json"));
  const qb = bots.find((b) => b.id === bot.id);
  assert.equal(qb.instructions, "You follow up on quotes.");
  assert.deepEqual(qb.groups, ["sales"]);
  assert.match(text(files, "overall/bots.md"), /You follow up on quotes\./);
  assert.ok(JSON.parse(text(files, "overall/groups.json")).some((g) => g.id === "sales" && g.members.includes(bot.id)));
  assert.ok(Array.isArray(JSON.parse(text(files, "overall/rules.json")).approval_rules));

  const task = JSON.parse(text(files, `overall/tasks/${made.id}.json`));
  assert.equal(task.brief, "Quote for 2 doors.");
  assert.equal(task.result, "Sent the quote.");
  assert.equal(task.progress[0].note, "Drafted it");
  const md = text(files, `overall/tasks/${made.id}.md`);
  assert.match(md, /## Brief\nQuote for 2 doors\./);
  assert.match(md, /## Result\nSent the quote\./);
  const fileEntry = task.attachments[0];
  assert.equal(text(files, `overall/${fileEntry.path}`), "Quote: $1,200");
  assert.match(text(files, "overall/tasks/index.csv"), new RegExp(`^${made.id},Send the Smith quote,`, "m"));

  const audit = text(files, "overall/audit.csv");
  assert.match(audit, /^id,at,/);
  assert.match(audit, /task_assigned/);

  for (const [p, b] of files) if (!/-files\//.test(p)) {
    const s = td.decode(b);
    assert.doesNotMatch(s, ANY_SECRET, p);
    assert.ok(!s.includes(t.commanderKey) && !s.includes(bot.key), `${p} holds no key`);
  }
  const rows = (await t.cmd("GET", "/audit?org=overall&action=export_made")).data;
  assert.equal(rows.length, 1);
});

test("all organizations in one zip; one org through X-Conn-Org; the other orgs stay out", async () => {
  const { t } = await stocked();
  await t.call("POST", "/bots", { key: t.commanderKey, body: { name: "Work Bot" }, headers: { "x-conn-org": "work" } });
  const all = unzipFiles((await raw(t, "/export.zip", { key: t.commanderKey })).bytes);
  const m = JSON.parse(text(all, "manifest.json"));
  assert.ok(m.orgs.length >= 2 && m.orgs.some((o) => o.id === "work"));
  assert.ok(all.has("overall/facts.json") && all.has("work/facts.json") && all.has("owner-audit.csv"));
  const one = unzipFiles((await raw(t, "/export.zip", { key: t.commanderKey, headers: { "x-conn-org": "work" } })).bytes);
  assert.ok(one.has("work/facts.json") && !one.has("overall/facts.json"));
  assert.match(text(one, "work/bots.json"), /Work Bot/);
  assert.equal((await raw(t, "/export.zip?org=nope", { key: t.commanderKey })).status, 404);
});

test("refused: a bridge key, an org command key, restricted facts over the API, and no key at all", async () => {
  const { t, bot } = await stocked();
  assert.equal((await raw(t, "/export.zip", { key: bot.key })).status, 403);
  assert.equal((await raw(t, "/export.zip")).status, 401);
  const cookie = await t.signIn();
  const ok = await t.web("POST", "/orgs/work/key", { cookie });
  const orgKey = /id="org-key">(conn_o_[A-Za-z0-9_-]+)</.exec(ok.html)[1];
  const r = await raw(t, "/export.zip?org=work", { key: orgKey });
  assert.equal(r.status, 403);
  const s = await raw(t, "/export.zip?org=overall&include_sensitive=1", { key: t.commanderKey });
  assert.equal(s.status, 403);
  assert.match(s.text, /only from the page/);
});

test("the All orgs page has the export card; restricted facts need both boxes and a password sign-in", async () => {
  const { t } = await stocked();
  const cookie = await t.signIn();
  const orgs = await t.web("GET", "/orgs", { cookie });
  assert.match(orgs.html, /<h2>Export everything<\/h2>/);
  assert.match(orgs.html, /action="\/export"/);
  assert.match(orgs.html, /Include restricted facts/);
  assert.match((await t.web("GET", "/audit", { cookie })).html, /href="\/orgs#export"/);

  const plain = await raw(t, "/export", { cookie, method: "POST", form: { org: "overall" } });
  assert.equal(plain.status, 200);
  assert.equal(plain.type, "application/zip");
  assert.equal(JSON.parse(text(unzipFiles(plain.bytes), "overall/facts.json")).facts.find((f) => f.name === "bank_note").value, null);

  // A key session (signed in with the master key) cannot take restricted facts.
  const keyOnly = await raw(t, "/export", { cookie, method: "POST", form: { org: "overall", include_sensitive: "1", confirmed: "1" } });
  assert.equal(keyOnly.status, 403);
  assert.match(keyOnly.text, /username and password/);

  await t.cmd("POST", "/owner/login", { username: "sam", password: "first password 1" });
  const pcookie = (await t.web("POST", "/sign-in", { form: { username: "sam", password: "first password 1" } })).setCookie.split(";")[0];
  const half = await raw(t, "/export", { cookie: pcookie, method: "POST", form: { org: "overall", include_sensitive: "1" } });
  assert.equal(half.status, 400);
  assert.match(half.text, /Tick the box to confirm/);
  const full = await raw(t, "/export", { cookie: pcookie, method: "POST", form: { org: "overall", include_sensitive: "1", confirmed: "1" } });
  assert.equal(full.status, 200);
  const files = unzipFiles(full.bytes);
  assert.equal(JSON.parse(text(files, "overall/facts.json")).facts.find((f) => f.name === "bank_note").value, "Ask the owner before any bank move");
  assert.match(text(files, "README.md"), /Restricted facts ARE in this export/);
  const rows = (await t.cmd("GET", "/audit?org=overall&action=export_made")).data;
  assert.ok(rows.some((r) => /with restricted facts/.test(r.detail)));
});
