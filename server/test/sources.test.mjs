// Data sources: an API key stored once in Conn, used by bots through Conn, never shown to a bot.
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
import { refusedHost, parseBase, cleanPath, buildUrl, importDataKey } from "../src/sources.mjs";
import { parseCommand, runOnce } from "../scripts/keep-running.mjs";

const KEY = Buffer.alloc(32, 7).toString("base64");
const SECRET = ["sk", "test", "SECRET", "9876"].join("-"); // built in pieces: no key-shaped literal in the file
const BASE = "https://api.example.com/v1";

// A fake upstream service. Records every call; answers with what the test says (default: 200 JSON).
function upstream(answer = () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })) {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body }); return answer(String(url), init); };
  return { calls, fetchImpl };
}
async function fixture(opts = {}) {
  const up = upstream(opts.answer);
  const t = await setup({ dataKey: opts.dataKey ?? KEY, sourceFetch: up.fetchImpl, ...(opts.timeout ? { sourceTimeoutMs: opts.timeout } : {}) });
  const grp = await t.cmd("POST", "/groups", { name: "Quoting", facts: [] });
  const bot = await t.makeBot("Quote Bot");
  await t.cmd("PUT", `/bots/${bot.id}/groups`, { groups: [grp.data.id] });
  const make = (extra = {}) => t.cmd("POST", "/sources", { name: "quotes-api", base_url: BASE, auth_style: "bearer", secret: SECRET, ...extra });
  return { ...t, up, bot, group: grp.data.id, make };
}
const callBody = (extra = {}) => ({ method: "GET", path: "/quotes/42", query: { limit: 5 }, ...extra });

// ---------- the rules for addresses, paths and hosts ----------
test("a base address must be https, name no port, user or query, and a public host", () => {
  assert.equal(parseBase(BASE).host, "api.example.com");
  for (const bad of ["http://api.example.com", "https://user:pw@api.example.com", "https://api.example.com:8443", "https://api.example.com/v1?x=1",
    "https://127.0.0.1/", "https://10.0.0.5/", "https://192.168.1.9/", "https://172.16.0.4/", "https://169.254.169.254/latest", "https://localhost/",
    "https://intranet/", "https://[::1]/", "https://[fd00::5]/", "https://2130706433/", "https://0.0.0.0/", "not a url"])
    assert.throws(() => parseBase(bad), (e) => e.status === 400, bad);
  assert.equal(refusedHost("8.8.8.8"), null);
  assert.equal(refusedHost("100.64.0.1") !== null, true);
});

test("a path stays under the base: no scheme, no host, no query, no dot segments, no escapes", () => {
  const base = parseBase(BASE);
  assert.equal(cleanPath("/quotes/42"), "quotes/42");
  assert.equal(buildUrl(base, cleanPath("/quotes/42"), { limit: 5, tag: ["a", "b"] }).toString(), "https://api.example.com/v1/quotes/42?limit=5&tag=a&tag=b");
  for (const bad of ["https://evil.example.net/x", "//evil.example.net/x", "/../secret", "/a/../../b", "/./x", "/%2e%2e/x", "/x%2F..", "/x?y=1", "/x#frag",
    "javascript:alert(1)", "/a\\b", "/tab\there", "/a:b/c", 42])
    assert.throws(() => cleanPath(bad), (e) => e.status === 400, String(bad));
  assert.throws(() => buildUrl(base, "x", { "bad key": 1 }), (e) => e.status === 400);
  assert.throws(() => buildUrl(base, "x", { a: { nested: 1 } }), (e) => e.status === 400);
});

test("the data key must be 32 bytes; without it the sources are off with a clear message", async () => {
  assert.equal((await importDataKey(Buffer.alloc(16).toString("base64"))).state, "off");
  assert.equal((await importDataKey("not base64 at all!")).state, "off");
  assert.match((await importDataKey("")).reason, /CONN_DATA_KEY is not set/);
  assert.equal((await importDataKey(KEY)).state, "ok");
  const t = await setup({}); // no CONN_DATA_KEY
  assert.equal((await t.cmd("POST", "/sources", { name: "quotes-api", base_url: BASE, secret: SECRET })).status, 503);
  const list = (await t.cmd("GET", "/sources")).data;
  assert.equal(list.keys, "off");
  assert.match(list.note, /CONN_DATA_KEY is not set/);
  assert.deepEqual(list.sources, []);
});

// ---------- keys stay sealed ----------
test("the key is encrypted at rest, only its last 4 characters are ever shown, and it is never returned", async () => {
  const t = await fixture();
  const made = await t.make();
  assert.equal(made.status, 200);
  assert.equal(made.data.key_ends_in, "9876");
  const listed = (await t.cmd("GET", "/sources")).data;
  assert.equal(listed.sources[0].key_ends_in, "9876");
  const everything = JSON.stringify([made.data, listed, (await t.cmd("GET", "/log")).data, (await t.cmd("GET", "/audit")).data]);
  assert.ok(!everything.includes(SECRET), "the secret appears in no answer and no audit row");
  const row = t.store.forOrg("overall").listSources()[0];
  assert.ok(!row.secret_ct.includes("sk-test"), "stored encrypted");
  assert.ok(!JSON.stringify(row).includes(SECRET));
  // the same answer through MCP
  const owner = await t.mcp(t.commanderKey);
  assert.ok(!(await owner("conn_sources_list", {})).text.includes(SECRET));
});

test("rotating sets a new key: every bot keeps working, and the new key is the one sent", async () => {
  const t = await fixture();
  await t.make();
  await t.cmd("POST", "/sources/quotes-api/grant", { group: t.group, level: "read" });
  assert.equal((await t.bot.req("POST", "/sources/quotes-api/call", callBody())).status, 200);
  const rot = await t.cmd("POST", "/sources/quotes-api/rotate", { secret: "sk-new-SECRET-5555" });
  assert.equal(rot.status, 200);
  assert.equal(rot.data.key_ends_in, "5555");
  assert.equal((await t.bot.req("POST", "/sources/quotes-api/call", callBody())).status, 200, "the bot did nothing and still works");
  assert.equal(t.up.calls.at(-1).headers.authorization, "Bearer sk-new-SECRET-5555");
  const audit = JSON.stringify((await t.cmd("GET", "/audit")).data);
  assert.ok(!audit.includes(SECRET) && !audit.includes("sk-new-SECRET"), "no key in the audit trail");
});

// ---------- the call ----------
test("a bot in a granted group calls by name: Conn adds the key, the bot never sees it", async () => {
  const t = await fixture();
  await t.make();
  await t.cmd("POST", "/sources/quotes-api/grant", { group: t.group, level: "read" });
  const r = await t.bot.req("POST", "/sources/quotes-api/call", callBody());
  assert.equal(r.status, 200);
  assert.equal(r.data.status, 200);
  assert.equal(r.data.source, "quotes-api");
  const sent = t.up.calls[0];
  assert.equal(sent.url, "https://api.example.com/v1/quotes/42?limit=5");
  assert.equal(sent.headers.authorization, `Bearer ${SECRET}`);
  assert.ok(!JSON.stringify(r.data).includes(SECRET), "the answer never carries the key");
  assert.equal(sent.body, undefined, "GET sends no body");
});

test("read is GET only; update allows every method, with a JSON body", async () => {
  const t = await fixture();
  await t.make();
  await t.cmd("POST", "/sources/quotes-api/grant", { group: t.group, level: "read" });
  const refused = await t.bot.req("POST", "/sources/quotes-api/call", { method: "POST", path: "/quotes", body: { a: 1 } });
  assert.equal(refused.status, 403);
  assert.match(refused.data.error, /may only read/);
  assert.equal(t.up.calls.length, 0, "a refused write never leaves Conn");
  await t.cmd("POST", "/sources/quotes-api/grant", { group: t.group, level: "update" });
  const ok = await t.bot.req("POST", "/sources/quotes-api/call", { method: "POST", path: "/quotes", body: { a: 1 } });
  assert.equal(ok.status, 200);
  assert.equal(t.up.calls[0].method, "POST");
  assert.equal(t.up.calls[0].body, JSON.stringify({ a: 1 }));
  assert.equal(t.up.calls[0].headers["content-type"], "application/json");
});

test("a bot with no group, or a missing source, gets the same refusal shape: no probing", async () => {
  const t = await fixture();
  await t.make();
  await t.cmd("POST", "/sources/quotes-api/grant", { group: t.group, level: "update" });
  const stranger = await t.makeBot("Books Bot");
  const notGranted = await stranger.req("POST", "/sources/quotes-api/call", callBody());
  const missing = await stranger.req("POST", "/sources/nope-api/call", callBody());
  assert.equal(notGranted.status, 403);
  assert.equal(missing.status, 403, "a missing source answers like one the bot may not use");
  assert.equal(notGranted.data.error.replace("quotes-api", "X"), missing.data.error.replace("nope-api", "X"));
  assert.equal(t.up.calls.length, 0);
  assert.equal(missing.status, 403);
  assert.match(notGranted.data.error, /is not available to/);
  assert.match(missing.data.error, /is not available to/);
  assert.equal(t.up.calls.length, 0);
});

test("the path and the host are checked on the way out; a redirect off the host is refused", async () => {
  const t = await fixture({ answer: (url) => (url.includes("/redirect-away")
    ? new Response(null, { status: 302, headers: { location: "https://evil.example.net/steal" } })
    : url.includes("/redirect-here")
      ? new Response(null, { status: 302, headers: { location: "https://api.example.com/v1/landed" } })
      : new Response("{}", { status: 200, headers: { "content-type": "application/json" } })) });
  await t.make();
  await t.cmd("POST", "/sources/quotes-api/grant", { group: t.group, level: "update" });
  const bad = await t.bot.req("POST", "/sources/quotes-api/call", callBody({ path: "https://evil.example.net/x" }));
  assert.equal(bad.status, 400);
  assert.equal(t.up.calls.length, 0);
  const before = t.up.calls.length;
  const away = await t.bot.req("POST", "/sources/quotes-api/call", callBody({ path: "/redirect-away" }));
  assert.equal(away.status, 502);
  assert.match(away.data.error, /redirected to another address/);
  assert.equal(t.up.calls.length, before + 1, "one call out, and no follow");
  assert.ok(!t.up.calls.some((c) => c.url.includes("evil.example.net")), "the other host was never called, so no key went there");
  const here = await t.bot.req("POST", "/sources/quotes-api/call", callBody({ path: "/redirect-here" }));
  assert.equal(here.status, 200, "a redirect to the same host is followed");
  assert.equal(t.up.calls.at(-1).url, "https://api.example.com/v1/landed");
});

test("an answer over 1 MB is refused, and a service that echoes the key does not leak it", async () => {
  const big = await fixture({ answer: () => new Response("x".repeat(1_000_001), { status: 200 }) });
  await big.make();
  await big.cmd("POST", "/sources/quotes-api/grant", { group: big.group, level: "read" });
  const over = await big.bot.req("POST", "/sources/quotes-api/call", callBody());
  assert.equal(over.status, 413);
  const echo = await fixture({ answer: (_u, init) => new Response(`your key was ${init.headers.authorization}`, { status: 200 }) });
  await echo.make();
  await echo.cmd("POST", "/sources/quotes-api/grant", { group: echo.group, level: "read" });
  const r = await echo.bot.req("POST", "/sources/quotes-api/call", callBody());
  assert.equal(r.status, 200);
  assert.ok(!r.data.body.includes(SECRET));
  assert.match(r.data.body, /\[redacted\]/);
});

test("a call that takes longer than the limit stops with a clear refusal", async () => {
  const slow = await fixture({ timeout: 20, answer: (_u, init) => new Promise((_, reject) => {
    init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
  }) });
  await slow.make();
  await slow.cmd("POST", "/sources/quotes-api/grant", { group: slow.group, level: "read" });
  const r = await slow.bot.req("POST", "/sources/quotes-api/call", callBody());
  assert.equal(r.status, 504);
  assert.match(r.data.error, /did not answer within 20 seconds/);
});

test("the rate limit is per source (60 a minute by default), and it resets after a minute", async () => {
  const t = await fixture();
  await t.make({ rate_per_minute: 2 });
  await t.cmd("POST", "/sources/quotes-api/grant", { group: t.group, level: "read" });
  assert.equal((await t.bot.req("POST", "/sources/quotes-api/call", callBody())).status, 200);
  assert.equal((await t.bot.req("POST", "/sources/quotes-api/call", callBody())).status, 200);
  const third = await t.bot.req("POST", "/sources/quotes-api/call", callBody());
  assert.equal(third.status, 429);
  t.minutes(1);
  assert.equal((await t.bot.req("POST", "/sources/quotes-api/call", callBody())).status, 200);
  const dflt = await t.cmd("POST", "/sources", { name: "other-api", base_url: BASE, secret: SECRET });
  assert.equal(dflt.data.rate_per_minute, 60);
});

// ---------- audit ----------
test("every call is audited with bot, source, method, path, status and size, and never the body or the key", async () => {
  const t = await fixture();
  await t.make();
  await t.cmd("POST", "/sources/quotes-api/grant", { group: t.group, level: "update" });
  await t.bot.req("POST", "/sources/quotes-api/call", { method: "POST", path: "/quotes", body: { customer: "private-body-text" } });
  const rows = (await t.cmd("GET", "/audit?action=source_called")).data;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actor, `bot:${t.bot.id}`);
  assert.equal(rows[0].target, "source:quotes-api");
  assert.equal(rows[0].after.method, "POST");
  assert.equal(rows[0].after.path, "/quotes");
  assert.equal(rows[0].after.status, 200);
  assert.ok(rows[0].after.bytes > 0);
  const text = JSON.stringify(rows);
  assert.ok(!text.includes("private-body-text") && !text.includes(SECRET));
});

test("the owner's changes are audited too: created, granted, revoked, rotated, deleted", async () => {
  const t = await fixture();
  await t.make();
  await t.cmd("POST", "/sources/quotes-api/grant", { group: t.group, level: "read" });
  await t.cmd("POST", "/sources/quotes-api/grant", { group: t.group, level: "none" });
  await t.cmd("POST", "/sources/quotes-api/rotate", { secret: ["sk", "other", "SECRET", "1111"].join("-") });
  await t.cmd("DELETE", "/sources/quotes-api");
  const actions = (await t.cmd("GET", "/audit")).data.map((r) => r.action);
  for (const a of ["source_created", "source_granted", "source_revoked", "source_rotated", "source_deleted"]) assert.ok(actions.includes(a), a);
  assert.ok(!JSON.stringify((await t.cmd("GET", "/audit")).data).includes("sk-other-SECRET"));
});

// ---------- grants, delete, groups ----------
test("grant levels: read, update, none; a group that is deleted takes its grants with it", async () => {
  const t = await fixture();
  await t.make();
  assert.equal((await t.cmd("POST", "/sources/quotes-api/grant", { group: "nope", level: "read" })).status, 404);
  assert.equal((await t.cmd("POST", "/sources/quotes-api/grant", { group: t.group, level: "admin" })).status, 400);
  const g = (await t.cmd("POST", "/sources/quotes-api/grant", { group: t.group, level: "read" })).data;
  assert.deepEqual(g.grants, [{ group: t.group, level: "read" }]);
  await t.cmd("DELETE", `/groups/${t.group}?force=1`);
  assert.deepEqual((await t.cmd("GET", "/sources")).data.sources[0].grants, []);
});

test("deleting a source refuses every later call", async () => {
  const t = await fixture();
  await t.make();
  await t.cmd("POST", "/sources/quotes-api/grant", { group: t.group, level: "read" });
  assert.equal((await t.cmd("DELETE", "/sources/quotes-api")).status, 200);
  const r = await t.bot.req("POST", "/sources/quotes-api/call", callBody());
  assert.equal(r.status, 403);
  assert.equal(t.up.calls.length, 0);
});

// ---------- accounts and organizations stay apart ----------
test("another organization's bot cannot call this one's source, and its list shows none of them", async () => {
  const t = await fixture();
  await t.make();
  await t.cmd("POST", "/sources/quotes-api/grant", { group: t.group, level: "update" });
  await t.cmd("POST", "/orgs", { name: "Work" });
  const workHeaders = { "x-conn-org": "work" };
  const workGroup = await t.call("POST", "/groups", { key: t.commanderKey, headers: workHeaders, body: { name: "Quoting", facts: [] } });
  const workBot = await t.call("POST", "/bots", { key: t.commanderKey, headers: workHeaders, body: { name: "Work Bot", groups: [workGroup.data.id] } });
  const enrolled = await t.call("POST", "/enroll", { body: { code: workBot.data.enroll_code } });
  const workCall = await t.call("POST", "/sources/quotes-api/call", { key: enrolled.data.bridge_key, body: callBody() });
  assert.equal(workCall.status, 403);
  assert.equal(t.up.calls.length, 0);
  const workList = await t.call("GET", "/sources", { key: t.commanderKey, headers: workHeaders });
  assert.deepEqual(workList.data.sources, []);
  const ovList = await t.call("GET", "/sources", { key: t.commanderKey });
  assert.equal(ovList.data.sources.length, 1);
  // The same over MCP: the Work bot's call is refused, and Work's list (by its org argument) is empty.
  const workMcpBot = await t.mcp(enrolled.data.bridge_key);
  const viaMcp = await workMcpBot("conn_source_call", { name: "quotes-api", method: "GET", path: "/quotes/1" });
  assert.equal(viaMcp.refused, true);
  const workOwner = await t.mcp(t.commanderKey);
  const workSources = await workOwner("conn_sources_list", { org: "work" });
  assert.equal(workSources.refused, false);
  assert.deepEqual(workSources.data.sources, []);
  assert.equal(t.up.calls.length, 0);
});

// ---------- MCP ----------
test("the same rules over MCP: the owner stores and grants, a bot calls, and no tool shows the key", async () => {
  const t = await fixture();
  const owner = await t.mcp(t.commanderKey);
  const made = await owner("conn_source_create", { name: "quotes-api", base_url: BASE, auth_style: "header", auth_name: "X-Api-Key", secret: SECRET });
  assert.equal(made.refused, false, made.text);
  assert.ok(!made.text.includes(SECRET));
  assert.equal((await owner("conn_source_grant", { name: "quotes-api", group: t.group, level: "read" })).refused, false);
  const bot = await t.mcp(t.bot.key);
  const r = await bot("conn_source_call", { name: "quotes-api", method: "GET", path: "/quotes/7", query: { q: "x" } });
  assert.equal(r.refused, false, r.text);
  assert.equal(t.up.calls.at(-1).headers["X-Api-Key"], SECRET);
  assert.ok(!r.text.includes(SECRET));
  assert.ok(!(await owner("conn_sources_list", {})).text.includes(SECRET));
  const rotated = await owner("conn_source_rotate", { name: "quotes-api", secret: "sk-mcp-SECRET-2222" });
  assert.equal(rotated.refused, false);
  assert.ok(!rotated.text.includes("sk-mcp-SECRET"));
  assert.equal((await owner("conn_source_delete", { name: "quotes-api" })).refused, false);
});

test("a bot cannot use the owner's source tools, and the owner cannot use the bot's call", async () => {
  const t = await fixture();
  await t.make();
  const bot = await t.mcp(t.bot.key);
  const r = await bot("conn_source_create", { name: "evil-api", base_url: BASE, auth_style: "bearer", secret: SECRET });
  assert.equal(r.refused, true);
  assert.equal((await t.cmd("GET", "/sources")).data.sources.some((s) => s.name === "evil-api"), false);
  assert.equal((await t.call("POST", "/sources/quotes-api/call", { key: t.commanderKey, body: callBody() })).status, 403);
});

// ---------- the owner's page and the keep-running guide ----------
test("the Data sources page states the rule, shows the last 4 characters, and never the key", async () => {
  const t = await fixture();
  await t.make();
  const cookie = await t.signIn();
  const page = await t.web("GET", "/sources", { cookie });
  assert.equal(page.status, 200);
  assert.ok(page.html.includes("Each key you store here is yours to approve. Conn never shows it to a bot."));
  assert.ok(page.html.includes("9876"));
  assert.ok(!page.html.includes(SECRET));
  const form = await t.web("POST", "/sources", { cookie, form: { name: "books-api", base_url: BASE, auth_style: "query", auth_name: "api_key", secret: "sk-web-SECRET-3333" } });
  assert.equal(form.status, 303);
  assert.ok((await t.web("GET", "/sources", { cookie })).html.includes("books-api"));
  assert.ok(!(await t.web("GET", "/sources", { cookie })).html.includes("sk-web-SECRET"));
  const bad = await t.web("POST", "/sources", { cookie, form: { name: "books-api", base_url: BASE, auth_style: "query", auth_name: "api_key", secret: "sk-web-SECRET-4444" } });
  assert.equal(bad.status, 409);
  assert.ok(!bad.html.includes("sk-web-SECRET"));
  const granted = await t.web("POST", "/sources/books-api/grant", { cookie, form: { group: t.group, level: "update" } });
  assert.equal(granted.status, 303);
  const rotated = await t.web("POST", "/sources/books-api/rotate", { cookie, form: { secret: "sk-web-SECRET-5555" } });
  assert.equal(rotated.status, 303);
  assert.ok(!(await t.web("GET", "/sources", { cookie })).html.includes("sk-web-SECRET"));
  assert.equal((await t.web("POST", "/sources/books-api/delete", { cookie, form: {} })).status, 303);
});

test("the keep-running guide has the three copy-paste setups and is linked from the connect code", async () => {
  const t = await fixture();
  const cookie = await t.signIn();
  const guide = await t.web("GET", "/keep-running", { cookie });
  assert.equal(guide.status, 200);
  assert.ok(guide.html.includes("Every 5 minutes"), "Grok scheduled task prompt");
  assert.ok(guide.html.includes("/loop 5m"), "Claude Code loop");
  assert.ok(guide.html.includes("scripts/keep-running.mjs"), "node script");
  assert.ok(!guide.html.includes("—"), "no em dashes");
  const made = await t.web("POST", "/keys/bots", { cookie, form: { name: "Loop Bot", instructions: "", check_in_every_minutes: "5" } });
  assert.ok(made.html.includes('href="/keep-running?every=5"'), "linked from the connect code page");
});

// ---------- keep-running script ----------
test("keep-running checks in, claims a task, runs the command with the task on input, and reports the result", async () => {
  const t = await fixture();
  const task = (await t.cmd("POST", "/tasks", { to: t.bot.id, title: "Quote follow-up", brief: "Follow up" })).data;
  const seen = [];
  const fetchViaApp = (url, init) => t.http.fetch(new Request(url, init));
  const run = async (argv, input) => { seen.push({ argv, input: JSON.parse(input) }); return { ok: true, stdout: "Sent the follow-up.", stderr: "", code: 0 }; };
  const r = await runOnce({ baseUrl: "http://conn.test", key: t.bot.key, argv: ["node", "do-task.mjs"], fetchImpl: fetchViaApp, run });
  assert.equal(r.claimed, true);
  assert.equal(r.status, "done");
  assert.equal(r.reported, true);
  assert.equal(seen[0].input.task.id, task.id);
  assert.equal(seen[0].input.claim_id.length > 0, true);
  assert.equal((await t.cmd("GET", `/tasks/${task.id}`)).data.result, "Sent the follow-up.");
  assert.equal(JSON.stringify(seen).includes(t.bot.key), false, "the bot key never goes to the command");
});

test("keep-running reports a failed command as failed, with the end of its error output", async () => {
  const t = await fixture();
  const task = (await t.cmd("POST", "/tasks", { to: t.bot.id, title: "Broken", brief: "Fails" })).data;
  const run = async () => ({ ok: false, stdout: "", stderr: "boom: the file is missing", code: 3 });
  const r = await runOnce({ baseUrl: "http://conn.test", key: t.bot.key, argv: ["node", "x.mjs"], fetchImpl: (u, i) => t.http.fetch(new Request(u, i)), run });
  assert.equal(r.status, "failed");
  const got = (await t.cmd("GET", `/tasks/${task.id}`)).data;
  assert.equal(got.status, "failed");
  assert.match(got.result, /exited with code 3/);
});

test("keep-running with no work checks in and stops, and CONN_TASK_COMMAND must be a JSON list", async () => {
  const t = await fixture();
  const r = await runOnce({ baseUrl: "http://conn.test", key: t.bot.key, argv: ["node", "x.mjs"], fetchImpl: (u, i) => t.http.fetch(new Request(u, i)),
    run: async () => { throw new Error("should not run"); } });
  assert.equal(r.checked, true);
  assert.equal(r.claimed, false);
  assert.equal(r.every, 5);
  assert.deepEqual(parseCommand('["node","do-task.mjs"]'), ["node", "do-task.mjs"]);
  assert.throws(() => parseCommand("node do-task.mjs"), /JSON list/);
  assert.throws(() => parseCommand("[]"), /JSON list/);
});

test("the bot route list tells a bot how to call a source", async () => {
  const t = await fixture();
  const os = (await t.bot.req("GET", "/os")).data;
  assert.ok(os.routes.some((r) => r.path === "/sources/<name>/call"));
  assert.ok(!JSON.stringify(os).includes(SECRET));
});

// ---------- review: more isolation, the bot's own list, a changed data key, page errors ----------
const MARK = "ALPHA-SOURCE-MARK";
const cookieOf = (r) => (r.setCookie ?? "").split(";")[0];
// A second account, the way a beta user gets one: an invite, sign-up, then its own master key.
async function secondAccount(t) {
  const inv = await t.cmd("POST", "/admin/invites", {});
  assert.equal(inv.status, 200, JSON.stringify(inv.data));
  const r = await t.web("POST", "/sign-up", { form: { username: "beta.user", email: "beta@example.org", password: "a fine long password",
    password2: "a fine long password", code: inv.data.code }, headers: { "x-conn-client-ip": "10.9.9.9" } });
  assert.equal(r.status, 303, r.html);
  const shown = await t.web("POST", "/keys/master/rotate", { cookie: cookieOf(r), form: { next: "welcome" } });
  const key = /id="master-key">(conn_c_[A-Za-z0-9_-]+)</.exec(shown.html)?.[1];
  assert.ok(key);
  return { key, cookie: cookieOf(shown) || cookieOf(r), cmd: (m, p, body, headers) => t.call(m, p, { key, body, headers }) };
}

test("isolation across accounts: account B's keys never list, change or call account #1's sources, over HTTP or MCP", async () => {
  const up = upstream();
  const t = await setup({ dataKey: KEY, sourceFetch: up.fetchImpl, maxAccounts: 5 });
  const grp = (await t.cmd("POST", "/groups", { name: "Quoting", facts: [] })).data.id;
  assert.equal((await t.cmd("POST", "/sources", { name: "quotes-api", base_url: `https://${MARK.toLowerCase()}.example.com/v1`, secret: SECRET })).status, 200);
  await t.cmd("POST", "/sources/quotes-api/grant", { group: grp, level: "update" });
  const B = await secondAccount(t);
  const bGroup = (await B.cmd("POST", "/groups", { name: "Quoting", facts: [] })).data.id;
  const bMade = (await B.cmd("POST", "/bots", { id: "b-bot", name: "B Bot", groups: [bGroup] })).data;
  const bBotKey = (await t.call("POST", "/enroll", { body: { code: bMade.enroll_code } })).data.bridge_key;
  const routes = [["GET", "/sources"], ["POST", "/sources/quotes-api/rotate", { secret: "sk-b-SECRET-0000" }],
    ["POST", "/sources/quotes-api/grant", { group: grp, level: "update" }], ["POST", "/sources/quotes-api/grant", { group: bGroup, level: "update" }],
    ["DELETE", "/sources/quotes-api"]];
  for (const [m, p, body] of routes) {
    const r = await B.cmd(m, p, body);
    assert.ok(!JSON.stringify(r.data ?? "").toLowerCase().includes(MARK.toLowerCase()), `${m} ${p} leaked`);
    if (m !== "GET") assert.equal(r.status, 404, `${m} ${p}: account #1's source looks missing`);
    assert.ok((await B.cmd(m, p, body, { "x-conn-org": "overall" })).status >= 400, `${m} ${p} naming overall`);
  }
  assert.deepEqual((await B.cmd("GET", "/sources")).data.sources, []);
  const bCall = await t.call("POST", "/sources/quotes-api/call", { key: bBotKey, body: callBody() });
  assert.equal(bCall.status, 403);
  assert.equal((await t.call("POST", "/sources/quotes-api/call", { key: bBotKey, body: callBody(), headers: { "x-conn-org": "overall" } })).status, 403);
  // Over MCP, with B's master key and B's bot key, with and without org overall.
  const bOwner = await t.mcp(B.key), bBot = await t.mcp(bBotKey);
  const ARGS = { conn_sources_list: {}, conn_source_rotate: { name: "quotes-api", secret: "sk-b-SECRET-1111" }, conn_source_grant: { name: "quotes-api", group: grp, level: "update" },
    conn_source_delete: { name: "quotes-api" }, conn_source_call: { name: "quotes-api", method: "GET", path: "/quotes/1" } };
  for (const [name, args] of Object.entries(ARGS)) for (const call of [bOwner, bBot]) {
    const r = await call(name, args);
    assert.ok(!r.text.toLowerCase().includes(MARK.toLowerCase()), `${name} leaked`);
    if (name !== "conn_sources_list") assert.ok(r.refused, `${name} is refused for account B`);
    assert.ok((await call(name, { ...args, org: "overall" })).refused, `${name} with org overall`);
  }
  // B's page shows none of account #1's sources.
  const page = await t.web("GET", "/sources", { cookie: B.cookie });
  assert.equal(page.status, 200);
  assert.ok(!page.html.toLowerCase().includes(MARK.toLowerCase()));
  // B may use the same name in its own organization; each account's key opens only its own row.
  assert.equal((await B.cmd("POST", "/sources", { name: "quotes-api", base_url: BASE, secret: "sk-b-SECRET-2222" })).status, 200);
  await B.cmd("POST", "/sources/quotes-api/grant", { group: bGroup, level: "read" });
  assert.equal((await t.call("POST", "/sources/quotes-api/call", { key: bBotKey, body: callBody() })).status, 200);
  assert.equal(up.calls.at(-1).headers.authorization, "Bearer sk-b-SECRET-2222");
  assert.ok(up.calls.every((c) => !c.url.includes(MARK.toLowerCase())), "account #1's API was never called");
  const mine = (await t.cmd("GET", "/sources")).data.sources;
  assert.equal(mine.length, 1);
  assert.equal(mine[0].key_ends_in, "9876", "account #1's key is unchanged");
});

test("isolation across organizations: the owner acting in Work cannot change Overall's source, nor grant a group of another org", async () => {
  const t = await fixture();
  await t.make();
  const work = { "x-conn-org": "work" };
  const as = (m, p, body) => t.call(m, p, { key: t.commanderKey, headers: work, body });
  assert.equal((await as("POST", "/sources/quotes-api/rotate", { secret: "sk-work-SECRET-0000" })).status, 404);
  assert.equal((await as("POST", "/sources/quotes-api/grant", { group: t.group, level: "read" })).status, 404);
  assert.equal((await as("DELETE", "/sources/quotes-api")).status, 404);
  assert.equal((await t.cmd("GET", "/sources")).data.sources[0].key_ends_in, "9876");
  // Work's own source with the same name, and Overall's group cannot be granted on it.
  assert.equal((await as("POST", "/sources", { name: "quotes-api", base_url: BASE, secret: "sk-work-SECRET-3333" })).status, 200);
  assert.equal((await as("POST", "/sources/quotes-api/grant", { group: t.group, level: "read" })).status, 404, "a group of Overall is not Work's");
  assert.equal((await t.cmd("POST", "/sources/quotes-api/grant", { group: t.group, level: "read" })).status, 200);
  assert.equal((await t.bot.req("POST", "/sources/quotes-api/call", callBody())).status, 200);
  assert.equal(t.up.calls.at(-1).headers.authorization, `Bearer ${SECRET}`, "Overall's bot gets Overall's key, never Work's");
  // A sealed key copied to the other organization's row does not open (it is bound to its org and name).
  const ov = t.store.forOrg("overall").getSource("quotes-api");
  t.store.forOrg("work").updateSource("quotes-api", { secret_ct: ov.secret_ct, secret_iv: ov.secret_iv });
  const kg = (await as("POST", "/groups", { name: "Work Quoting", facts: [] })).data.id;
  const kb = (await as("POST", "/bots", { name: "Work Bot", groups: [kg] })).data;
  const kKey = (await t.call("POST", "/enroll", { body: { code: kb.enroll_code } })).data.bridge_key;
  await as("POST", "/sources/quotes-api/grant", { group: kg, level: "read" });
  const r = await t.call("POST", "/sources/quotes-api/call", { key: kKey, body: callBody() });
  assert.equal(r.status, 503);
  assert.match(r.data.error, /cannot be opened/);
});

test("a bot lists only the sources its groups allow, with its access, and never any part of a key", async () => {
  const t = await fixture();
  await t.make();
  await t.cmd("POST", "/sources", { name: "books-api", base_url: "https://books.example.com/api", secret: "sk-books-SECRET-7777" });
  assert.deepEqual((await t.bot.req("GET", "/sources")).data.sources, []);
  await t.cmd("POST", "/sources/quotes-api/grant", { group: t.group, level: "read" });
  const other = (await t.cmd("POST", "/groups", { name: "Writers", facts: [] })).data.id;
  await t.cmd("PUT", `/bots/${t.bot.id}/groups`, { groups: [t.group, other] });
  await t.cmd("POST", "/sources/quotes-api/grant", { group: other, level: "update" });
  const mine = await t.bot.req("GET", "/sources");
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.data.sources, [{ name: "quotes-api", host: "api.example.com", access: "update" }], "the highest level of its groups");
  assert.ok(!JSON.stringify(mine.data).includes("9876") && !JSON.stringify(mine.data).includes("books"));
  const os = (await t.bot.req("GET", "/os")).data;
  assert.match(os.rules, /quotes-api \(api\.example\.com\): read and update/);
  assert.ok(!os.rules.includes("books-api") && !os.rules.includes("9876"));
  const viaMcp = await (await t.mcp(t.bot.key))("conn_sources_list", {});
  assert.equal(viaMcp.refused, false);
  assert.equal(viaMcp.data.sources[0].name, "quotes-api");
});

test("when CONN_DATA_KEY changes, calls are refused with a clear reason, audited, and a new key fixes it", async () => {
  const up = upstream();
  const t = await setup({ dataKey: KEY, sourceFetch: up.fetchImpl });
  const grp = (await t.cmd("POST", "/groups", { name: "Quoting", facts: [] })).data.id;
  const bot = await t.makeBot("Quote Bot");
  await t.cmd("PUT", `/bots/${bot.id}/groups`, { groups: [grp] });
  await t.cmd("POST", "/sources", { name: "quotes-api", base_url: BASE, secret: SECRET });
  await t.cmd("POST", "/sources/quotes-api/grant", { group: grp, level: "read" });
  // The same database, opened with another data key: what a changed Worker secret looks like.
  const { createConn } = await import("../src/core.mjs");
  const other = createConn({ store: t.store, now: () => t.clock.t, dataKey: Buffer.alloc(32, 9).toString("base64"), sourceFetch: up.fetchImpl });
  const who = await other.identify(bot.key);
  await assert.rejects(other.bot.callSource(who, "quotes-api", callBody()), (e) => e.status === 503 && /CONN_DATA_KEY changed/.test(e.message) && !e.message.includes(SECRET));
  assert.equal(up.calls.length, 0);
  const rows = t.store.queryAudit({ action: "source_refused" });
  assert.ok(rows.some((r) => r.after?.reason === "key unreadable" || JSON.stringify(r).includes("key unreadable")));
  const cmd = await other.identify(t.commanderKey);
  await other.commander.rotateSource(cmd, "quotes-api", { secret: "sk-fresh-SECRET-4444" });
  assert.equal((await other.bot.callSource(who, "quotes-api", callBody())).status, 200);
});

test("more addresses Conn will not call: a trailing dot, reserved and multicast ranges", () => {
  for (const bad of ["https://localhost./", "https://127.0.0.1./", "https://198.18.0.1/", "https://192.0.2.10/", "https://[ff02::1]/", "https://[fec0::1]/",
    "https://[::ffff:127.0.0.1]/", "https://0x7f.1/", "https://017700000001/"])
    assert.throws(() => parseBase(bad), (e) => e.status === 400, bad);
  assert.equal(parseBase("https://api.example.com./v2").host, "api.example.com.");
});

test("a refused form on the Data sources page shows the reason on the page, never the key typed", async () => {
  const t = await fixture();
  const cookie = await t.signIn();
  const typed = "sk-typed-SECRET-8888";
  const bad = await t.web("POST", "/sources", { cookie, form: { name: "local-api", base_url: "https://10.0.0.5/v1", auth_style: "bearer", secret: typed } });
  assert.equal(bad.status, 400);
  assert.match(bad.html, /<h1>Data sources<\/h1>/);
  assert.match(bad.html, /private/);
  assert.ok(!bad.html.includes(typed));
  const missing = await t.web("POST", "/sources/nope-api/rotate", { cookie, form: { secret: typed } });
  assert.equal(missing.status, 404);
  assert.ok(!missing.html.includes(typed));
});

test("the keep-running guide uses the bot's own check-in time", async () => {
  const t = await fixture();
  const cookie = await t.signIn();
  const g = await t.web("GET", "/keep-running?every=15", { cookie });
  assert.ok(g.html.includes("Every 15 minutes, check in"));
  assert.ok(g.html.includes("/loop 15m"));
  const hour = await t.web("GET", "/keep-running?every=60", { cookie });
  assert.ok(hour.html.includes("/loop 1h") && hour.html.includes("Every 1 hour"));
  assert.ok((await t.web("GET", "/keep-running?every=abc", { cookie })).html.includes("/loop 5m"));
  const made = await t.web("POST", "/keys/bots", { cookie, form: { name: "Slow Bot", instructions: "", check_in_every_minutes: "30" } });
  assert.ok(made.html.includes('href="/keep-running?every=30"'));
});
