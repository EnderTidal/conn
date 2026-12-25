// OAuth sign-in for the MCP server (migration 0015). A fake app goes through the
// whole flow: register, authorize, sign in, consent, token, MCP call, refresh, rotation, reuse, revoke.
import test from "node:test";
import assert from "node:assert/strict";
import { setup, ADMIN_TOOLS, adminRefused } from "./helpers.mjs";
import { mcpClient } from "../scripts/fake-bots.mjs";
import { s256 } from "../src/oauth.mjs";

const BASE = "http://conn.test";
const REDIRECT = "https://app.example/callback";
const b64url = (a) => Buffer.from(a).toString("base64url");
const pkce = async () => { const verifier = b64url(crypto.getRandomValues(new Uint8Array(32))); return { verifier, challenge: await s256(verifier) }; };
const cookieOf = (r) => (r.setCookie ?? "").split(";")[0];

async function oauthSetup() {
  const t = await setup();
  const seen = []; // every secret this test sees, to prove none of them lands in the audit trail or the logs
  const logs = [];
  const raw = async (method, path, { body, form, headers = {}, cookie } = {}) => {
    const h = { ...headers, ...(cookie ? { cookie } : {}) };
    let payload;
    if (body !== undefined) { h["content-type"] = "application/json"; payload = JSON.stringify(body); }
    if (form) { h["content-type"] = "application/x-www-form-urlencoded"; payload = new URLSearchParams(form).toString(); }
    const res = await t.http.fetch(new Request(BASE + path, { method, headers: h, body: payload, redirect: "manual" }));
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, headers: res.headers, location: res.headers.get("location"), setCookie: res.headers.get("set-cookie"), text, data };
  };
  // The owner's username and password (account #1), set with the setup key.
  await raw("POST", "/owner/login", { body: { username: "sam", password: "correct horse battery" }, headers: { authorization: `Bearer ${t.commanderKey}` } });
  const register = async (extra = {}, ip = "10.0.0.1") => {
    const r = await raw("POST", "/oauth/register", { body: { client_name: "Fake App", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", ...extra }, headers: { "x-conn-client-ip": ip } });
    if (r.data?.client_secret) seen.push(r.data.client_secret);
    return r;
  };
  const authQuery = (client_id, p, extra = {}) => new URLSearchParams({ response_type: "code", client_id, redirect_uri: REDIRECT, code_challenge: p.challenge,
    code_challenge_method: "S256", state: "st-123", scope: "conn", resource: `${BASE}/mcp`, ...extra });
  // Sign in on the consent page with username and password, then approve one organization. Returns the code.
  async function consent(client_id, p, { org = "work", decision = "approve", extra = {}, cookie } = {}) {
    const q = authQuery(client_id, p, extra);
    let ck = cookie;
    if (!ck) {
      const signIn = await raw("POST", "/oauth/authorize", { form: { ...Object.fromEntries(q), step: "sign-in", username: "sam", password: "correct horse battery" }, headers: { origin: BASE } });
      assert.equal(signIn.status, 200, signIn.text.slice(0, 400));
      ck = cookieOf(signIn);
    }
    const r = await raw("POST", "/oauth/authorize", { form: { ...Object.fromEntries(q), step: "decide", decision, org }, headers: { origin: BASE }, cookie: ck });
    assert.equal(r.status, 303, r.text.slice(0, 300));
    const back = new URL(r.location);
    const code = back.searchParams.get("code");
    if (code) seen.push(code);
    return { back, code, cookie: ck };
  }
  const token = async (form, headers = {}) => {
    const r = await raw("POST", "/oauth/token", { form, headers });
    for (const k of ["access_token", "refresh_token"]) if (r.data?.[k]) seen.push(r.data[k]);
    return r;
  };
  async function connect(opts = {}) {
    const client = (await register()).data;
    const p = await pkce(); seen.push(p.verifier);
    const c = await consent(client.client_id, p, opts);
    const tok = await token({ grant_type: "authorization_code", code: c.code, redirect_uri: REDIRECT, code_verifier: p.verifier, client_id: client.client_id, resource: `${BASE}/mcp` });
    assert.equal(tok.status, 200, JSON.stringify(tok.data));
    return { client, p, cookie: c.cookie, ...tok.data };
  }
  const mcp = (accessToken) => mcpClient(`${BASE}/mcp`, (req) => t.http.fetch(req), accessToken);
  // A raw initialize to /mcp, to read the status and the challenge.
  const mcpRaw = (auth, path = "/mcp") => raw("POST", path, { body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } },
    headers: { accept: "application/json, text/event-stream", ...(auth ? { authorization: `Bearer ${auth}` } : {}) } });
  const audit = async () => (await t.cmd("GET", "/audit?org=all&limit=1000")).data;
  return { ...t, raw, register, authQuery, consent, token, connect, mcp, mcpRaw, audit, seen, logs };
}

test("metadata: protected resource (RFC 9728) and authorization server (RFC 8414); /mcp with no header asks for sign-in", async () => {
  const t = await oauthSetup();
  for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const r = await t.raw("GET", p);
    assert.equal(r.status, 200);
    assert.equal(r.data.resource, `${BASE}/mcp`);
    assert.deepEqual(r.data.authorization_servers, [BASE]);
    assert.equal(r.headers.get("access-control-allow-origin"), "*");
  }
  const as = (await t.raw("GET", "/.well-known/oauth-authorization-server")).data;
  assert.equal(as.issuer, BASE);
  assert.equal(as.authorization_endpoint, `${BASE}/oauth/authorize`);
  assert.equal(as.token_endpoint, `${BASE}/oauth/token`);
  assert.equal(as.registration_endpoint, `${BASE}/oauth/register`);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(as.grant_types_supported, ["authorization_code", "refresh_token"]);
  assert.equal(as.authorization_response_iss_parameter_supported, true);
  const bare = await t.mcpRaw(null);
  assert.equal(bare.status, 401);
  assert.equal(bare.headers.get("www-authenticate"), `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource", scope="conn"`);
  // The header-key flow is unchanged: the master key in the header still connects at /mcp.
  const boss = await t.mcp(t.commanderKey);
  assert.ok(!(await boss("conn_orgs_list")).refused);
  await boss.client.close();
  // Preflight for browser-based clients.
  assert.equal((await t.raw("OPTIONS", "/oauth/token")).status, 204);
});

test("the full flow with a fake app: register, sign in, consent, token, MCP call, refresh rotates, reuse revokes the family", async () => {
  const t = await oauthSetup();
  const reg = await t.register();
  assert.equal(reg.status, 201, JSON.stringify(reg.data));
  assert.match(reg.data.client_id, /^conn_ci_/);
  assert.equal(reg.data.token_endpoint_auth_method, "none");
  assert.equal(reg.data.client_secret, undefined);
  const p = await pkce(); t.seen.push(p.verifier);
  const q = t.authQuery(reg.data.client_id, p);

  // Signed out: the sign-in form, on a page that refuses framing and may post only here and to the app.
  const first = await t.raw("GET", `/oauth/authorize?${q}`);
  assert.equal(first.status, 200);
  assert.match(first.text, /Sign in to connect an app/);
  assert.match(first.text, /<b>Fake App<\/b>/);
  assert.match(first.text, /<code>app\.example<\/code>/);
  const csp = first.headers.get("content-security-policy");
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /form-action 'self' https:\/\/app\.example(;|$)/);
  assert.equal(first.headers.get("x-frame-options"), "DENY");

  // A wrong password stays on the sign-in form.
  const bad = await t.raw("POST", "/oauth/authorize", { form: { ...Object.fromEntries(q), step: "sign-in", username: "sam", password: "nope nope nope" }, headers: { origin: BASE } });
  assert.equal(bad.status, 401);
  assert.match(bad.text, /did not work/);
  // The right one: the consent screen, with one organization picked (the current) and all of them offered (the account has a full key).
  const signIn = await t.raw("POST", "/oauth/authorize", { form: { ...Object.fromEntries(q), step: "sign-in", username: "sam", password: "correct horse battery" }, headers: { origin: BASE } });
  assert.equal(signIn.status, 200);
  assert.match(signIn.text, /Connect an app to Conn/);
  assert.match(signIn.text, /type="radio" name="org" value="overall" checked/);
  assert.match(signIn.text, /value="work"/);
  assert.match(signIn.text, /value="\*"/);
  assert.match(signIn.text, /name="decision" value="approve"/);
  assert.match(signIn.text, /name="decision" value="deny"/);
  assert.match(signIn.text, /name="state" value="st-123"/);
  const cookie = cookieOf(signIn);
  assert.match(cookie, /^conn_session=/);
  // The same session opens the consent screen directly next time (GET).
  assert.match((await t.raw("GET", `/oauth/authorize?${q}`, { cookie })).text, /Connect an app to Conn/);

  const approve = await t.raw("POST", "/oauth/authorize", { form: { ...Object.fromEntries(q), step: "decide", decision: "approve", org: "work" }, headers: { origin: BASE }, cookie });
  assert.equal(approve.status, 303);
  const back = new URL(approve.location);
  assert.equal(`${back.origin}${back.pathname}`, REDIRECT);
  assert.equal(back.searchParams.get("state"), "st-123");
  assert.equal(back.searchParams.get("iss"), BASE);
  const code = back.searchParams.get("code");
  assert.match(code, /^conn_ac_/); t.seen.push(code);

  const tok = await t.token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: p.verifier, client_id: reg.data.client_id, resource: `${BASE}/mcp` });
  assert.equal(tok.status, 200, JSON.stringify(tok.data));
  assert.match(tok.data.access_token, /^conn_at_/);
  assert.match(tok.data.refresh_token, /^conn_rt_/);
  assert.equal(tok.data.token_type, "Bearer");
  assert.equal(tok.data.expires_in, 3600);
  assert.equal(tok.headers.get("cache-control"), "no-store");

  // The MCP call: org-bound to Work, it acts like an org command key there.
  const m = await t.mcp(tok.data.access_token);
  assert.deepEqual((await m("conn_orgs_list")).data.map((o) => o.id), ["work"]);
  const made = await m("conn_bot_create", { name: "App Bot" });
  assert.equal(made.refused, false, made.text);
  assert.match((await m("conn_guide")).text, /connected by sign-in/);
  await m.client.close();
  const workBots = (await t.call("GET", "/bots", { key: t.commanderKey, headers: { "x-conn-org": "work" } })).data;
  assert.ok(workBots.some((b) => b.id === "app-bot"));

  // Refresh: new tokens, and the old refresh token is used up.
  const r1 = await t.token({ grant_type: "refresh_token", refresh_token: tok.data.refresh_token, client_id: reg.data.client_id });
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  assert.notEqual(r1.data.refresh_token, tok.data.refresh_token);
  assert.notEqual(r1.data.access_token, tok.data.access_token);
  const m2 = await t.mcp(r1.data.access_token);
  assert.ok(!(await m2("conn_list_bots")).refused);
  await m2.client.close();
  // The used refresh token comes back: refused, and the whole family is revoked at once.
  const reuse = await t.token({ grant_type: "refresh_token", refresh_token: tok.data.refresh_token, client_id: reg.data.client_id });
  assert.equal(reuse.status, 400);
  assert.equal(reuse.data.error, "invalid_grant");
  assert.equal((await t.mcpRaw(r1.data.access_token)).status, 401);
  assert.equal((await t.token({ grant_type: "refresh_token", refresh_token: r1.data.refresh_token, client_id: reg.data.client_id })).status, 400);

  // The audit trail: register, consent, token issue, refresh, revoke, the refusal; via shows the app.
  const rows = await t.audit();
  const site = (await t.cmd("GET", "/audit?org=owner&limit=1000")).data;
  for (const a of ["oauth_consent", "oauth_token_issued", "oauth_token_refreshed", "oauth_revoked"]) assert.ok(rows.some((r) => r.action === a), a);
  assert.ok(site.some((r) => r.action === "oauth_client_registered" && r.via === "oauth:Fake App"));
  assert.ok(rows.some((r) => r.action === "bot_created" && r.actor === "app:Fake App" && r.via === "oauth:Fake App" && r.org_id === "work"));
  assert.ok(rows.some((r) => r.action === "oauth_revoked" && /used twice/.test(r.detail)));
  assert.ok(rows.filter((r) => /^oauth_/.test(r.action)).every((r) => r.via === "oauth:Fake App"));
  const text = JSON.stringify(rows);
  for (const s of t.seen) assert.ok(!text.includes(s), "no code, token or verifier in the audit trail");
});

test("Connected apps on the Keys page: name, org, last used; Revoke kills its tokens at once", async () => {
  const t = await oauthSetup();
  const c = await t.connect({ org: "work" });
  const m = await t.mcp(c.access_token);
  await m("conn_list_bots"); await m.client.close();
  const keys = await t.web("GET", "/keys", { cookie: c.cookie });
  assert.match(keys.html, /Connected apps \(1\)/);
  assert.match(keys.html, /<b>Fake App<\/b>/);
  assert.match(keys.html, /back to app\.example/);
  assert.match(keys.html, /Work <small class="dim">work<\/small>/);
  const id = /action="\/keys\/apps\/(\d+)\/revoke"/.exec(keys.html)?.[1];
  assert.ok(id);
  for (const s of t.seen) assert.ok(!keys.html.includes(s));
  // Revoke needs the signed-in owner on our own page.
  assert.equal((await t.web("POST", `/keys/apps/${id}/revoke`, { cookie: c.cookie, headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await t.mcpRaw(c.access_token)).status, 200);
  const rv = await t.web("POST", `/keys/apps/${id}/revoke`, { cookie: c.cookie, headers: { origin: BASE } });
  assert.equal(rv.status, 303);
  assert.equal(rv.location, "/keys#connected-apps");
  const dead = await t.mcpRaw(c.access_token);
  assert.equal(dead.status, 401);
  assert.match(dead.headers.get("www-authenticate"), /error="invalid_token"/);
  assert.equal((await t.token({ grant_type: "refresh_token", refresh_token: c.refresh_token, client_id: c.client.client_id })).status, 400);
  const after = await t.web("GET", "/keys", { cookie: c.cookie });
  assert.match(after.html, /Connected apps \(0\)/);
  assert.match(after.html, /Revoked \(1\)/);
  const rows = await t.audit();
  assert.ok(rows.some((r) => r.action === "oauth_revoked" && /Keys page/.test(r.detail) && r.actor === "owner:sam"));
});

test("a wrong redirect address is refused, and so is every open-redirect attempt: nothing is sent anywhere", async () => {
  const t = await oauthSetup();
  // At registration: https only, or http on this computer. No fragments, no other schemes.
  for (const u of ["http://evil.example/cb", "javascript:alert(1)", "https://app.example/cb#x", "ftp://app.example/cb", "https://user:pw@app.example/cb", "x".repeat(10)]) {
    const r = await t.register({ redirect_uris: [u] });
    assert.equal(r.status, 400, u);
    assert.equal(r.data.error, "invalid_redirect_uri", u);
  }
  assert.equal((await t.register({ redirect_uris: ["http://localhost:3000/cb", "http://127.0.0.1:9/cb"] })).status, 201);
  assert.equal((await t.register({ redirect_uris: [`https://app.example/${"a".repeat(600)}`] })).status, 400);
  const client = (await t.register()).data;
  const p = await pkce();
  const cookie = await t.signIn();
  for (const evil of ["https://evil.example/callback", `${REDIRECT}/../x`, `${REDIRECT}?next=https://evil.example`, "https://app.example.evil.example/callback", REDIRECT.toUpperCase()]) {
    const r = await t.raw("GET", `/oauth/authorize?${t.authQuery(client.client_id, p, { redirect_uri: evil })}`, { cookie });
    assert.equal(r.status, 400, evil);
    assert.equal(r.location, null, evil);
    assert.match(r.text, /did not register/);
    assert.ok(!r.text.includes("evil.example"), "the bad address is not even shown as a link");
  }
  // An unknown app with an evil address: Conn's own error page, no redirect.
  const unknown = await t.raw("GET", `/oauth/authorize?${t.authQuery("conn_ci_nope", p, { redirect_uri: "https://evil.example/cb" })}`, { cookie });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.location, null);
  // A consent post naming another address is refused too.
  const post = await t.raw("POST", "/oauth/authorize", { form: { ...Object.fromEntries(t.authQuery(client.client_id, p, { redirect_uri: "https://evil.example/callback" })), step: "decide", decision: "approve", org: "work" }, headers: { origin: BASE }, cookie });
  assert.equal(post.status, 400); assert.equal(post.location, null);
  // A form posted from another site is refused.
  const cross = await t.raw("POST", "/oauth/authorize", { form: { ...Object.fromEntries(t.authQuery(client.client_id, p)), step: "decide", decision: "approve", org: "work" }, headers: { origin: "https://evil.example" }, cookie });
  assert.equal(cross.status, 403); assert.equal(cross.location, null);
  // The token endpoint wants the same address as the sign-in.
  const c = await t.consent(client.client_id, p, { cookie });
  const tok = await t.token({ grant_type: "authorization_code", code: c.code, redirect_uri: "https://evil.example/callback", code_verifier: p.verifier, client_id: client.client_id });
  assert.equal(tok.status, 400); assert.equal(tok.data.error, "invalid_grant");
  // Deny: back to the registered address, with access_denied and the state.
  const d = await t.consent(client.client_id, p, { cookie, decision: "deny" });
  assert.equal(d.back.searchParams.get("error"), "access_denied");
  assert.equal(d.back.searchParams.get("state"), "st-123");
  assert.equal(d.code, null);
});

test("PKCE: S256 only; a missing or wrong verifier is refused, and the code is used up either way", async () => {
  const t = await oauthSetup();
  const client = (await t.register()).data;
  const p = await pkce();
  const cookie = await t.signIn();
  // No challenge, or the plain method: back to the app with invalid_request (the app and address are good).
  for (const extra of [{ code_challenge: "" }, { code_challenge_method: "plain" }, { code_challenge_method: "" }]) {
    const q = t.authQuery(client.client_id, p, extra);
    if (extra.code_challenge === "") q.delete("code_challenge");
    const r = await t.raw("GET", `/oauth/authorize?${q}`, { cookie });
    assert.equal(r.status, 303, JSON.stringify(extra));
    const back = new URL(r.location);
    assert.equal(back.origin + back.pathname, REDIRECT);
    assert.equal(back.searchParams.get("error"), "invalid_request");
    assert.equal(back.searchParams.get("state"), "st-123");
  }
  const tokenWith = async (code, verifier) => t.token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, ...(verifier === undefined ? {} : { code_verifier: verifier }) });
  const c1 = await t.consent(client.client_id, p, { cookie });
  const missing = await tokenWith(c1.code, undefined);
  assert.equal(missing.status, 400); assert.equal(missing.data.error, "invalid_grant");
  assert.equal((await tokenWith(c1.code, p.verifier)).status, 400, "the code was used up by the failed try");
  const c2 = await t.consent(client.client_id, p, { cookie });
  const wrong = await tokenWith(c2.code, (await pkce()).verifier);
  assert.equal(wrong.status, 400); assert.equal(wrong.data.error, "invalid_grant");
  const c3 = await t.consent(client.client_id, p, { cookie });
  assert.equal((await tokenWith(c3.code, p.verifier)).status, 200);
  const rows = await t.audit();
  assert.ok(rows.some((r) => r.action === "oauth_refused" && /code_verifier was missing/.test(r.detail)));
  assert.ok(rows.some((r) => r.action === "oauth_refused" && /code_verifier did not match/.test(r.detail)));
});

test("a code used twice: refused, and the tokens the first use got are revoked", async () => {
  const t = await oauthSetup();
  const client = (await t.register()).data;
  const p = await pkce();
  const c = await t.consent(client.client_id, p);
  const form = { grant_type: "authorization_code", code: c.code, redirect_uri: REDIRECT, code_verifier: p.verifier, client_id: client.client_id };
  const ok = await t.token(form);
  assert.equal(ok.status, 200);
  assert.equal((await t.mcpRaw(ok.data.access_token)).status, 200);
  const again = await t.token(form);
  assert.equal(again.status, 400); assert.equal(again.data.error, "invalid_grant");
  assert.equal((await t.mcpRaw(ok.data.access_token)).status, 401);
});

test("a connected app sets up and fills the business tables in its own organization; the audit names the app", async () => {
  const t = await oauthSetup();
  const m = await t.mcp((await t.connect({ org: "work" })).access_token);
  assert.equal((await m("conn_corpus_table_save", { name: "Crews", add_columns: ["Name"] })).refused, false);
  const row = await m("conn_corpus_row_save", { table: "crews", values: { name: "Crew A" } });
  assert.equal(row.refused, false, row.text);
  assert.equal((await m("conn_corpus_row_save", { table: "crews", row_id: row.data.row_id, values: { name: "Crew B" } })).refused, false);
  assert.equal((await m("conn_corpus_row_delete", { table: "crews", row_id: row.data.row_id })).data.status, "waiting_on_owner");
  // The three locked things wait for the owner with an app too.
  assert.equal((await m("conn_corpus_table_save", { table: "crews", rights: { all_bots: { read: true, add: "direct" } } })).data.status, "waiting_on_owner");
  assert.equal((await m("conn_corpus_table_save", { table: "customers", rights: { all_bots: { read: true } } })).data.status, "waiting_on_owner");
  assert.equal((await m("conn_corpus_table_save", { table: "customers", personal: false })).refused, true);
  assert.deepEqual((await m("conn_corpus_requests")).data.requests.map((r) => [r.kind, r.table, r.status]), [["rights", "customers", "waiting_on_owner"], ["rights", "crews", "waiting_on_owner"], ["delete_row", "crews", "waiting_on_owner"]]);
  for (const id of ["crews", "customers"]) assert.equal((await m("conn_corpus_read", { table: id })).data.visible_to, "no bots yet");
  // It approves suggested facts and rows too, in its own organization only.
  const fact = async (org) => (await t.call("POST", "/facts/suggest", { key: t.commanderKey, headers: { "x-conn-org": org }, body: { name: "crew_size", value: "4" } })).data.id;
  const here = await fact("work"), there = await fact("overall");
  assert.equal((await m("conn_facts_approve", { suggestion_id: here })).data.status, "approved");
  assert.equal((await m("conn_facts_approve", { suggestion_id: there })).refused, true);
  assert.equal((await m("conn_facts_reject", { suggestion_id: there })).refused, true);
  assert.ok((await t.audit()).some((r) => r.action === "fact_approved" && r.actor === "app:Fake App" && r.org_id === "work"));
  const sug = async (org, name) => (await t.call("POST", "/corpus/people/suggest", { key: t.commanderKey, headers: { "x-conn-org": org }, body: { values: { name } } })).data.id;
  const yes = await sug("work", "Crew C"), no = await sug("work", "Crew D"), far = await sug("overall", "Crew E");
  assert.deepEqual((await m("conn_corpus_suggestions")).data.suggestions.map((s) => s.id), [yes, no]);
  assert.equal((await m("conn_corpus_approve", { suggestion_id: yes })).data.status, "approved");
  assert.equal((await m("conn_corpus_reject", { suggestion_id: no })).data.status, "rejected");
  for (const name of ["conn_corpus_approve", "conn_corpus_reject"]) for (const org of [undefined, "overall"])
    assert.equal((await m(name, { suggestion_id: far, ...(org ? { org } : {}) })).refused, true, name);
  for (const [name, args] of [["conn_corpus_table_save", { name: "Nope", add_columns: ["Name"] }], ["conn_corpus_row_save", { table: "people", values: { name: "x" } }], ["conn_corpus_row_delete", { table: "people", row_id: 1 }]])
    assert.equal((await m(name, { ...args, org: "overall" })).refused, true, name);
  await m.client.close();
  const log = (await t.audit()).filter((r) => r.action.startsWith("corpus_") && r.action !== "corpus_row_suggested" && !(r.action === "corpus_request_made" && /rights/.test(r.detail)));
  assert.deepEqual(log.map((r) => r.action).sort(), ["corpus_request_made", "corpus_row_added", "corpus_row_approved", "corpus_row_rejected", "corpus_row_updated", "corpus_table_created"]);
  assert.ok(log.every((r) => r.actor === "app:Fake App" && r.org_id === "work"), JSON.stringify(log.map((r) => [r.actor, r.org_id])));
  assert.doesNotMatch(JSON.stringify(log), /Crew [A-E]/);
});

test("an org-bound token cannot reach another organization or another account, nor any route but /mcp", async () => {
  const t = await oauthSetup();
  // A second account, by invite.
  const inv = (await t.cmd("POST", "/admin/invites", { max_uses: 1 })).data.code;
  const su = await t.web("POST", "/sign-up", { form: { username: "other", email: "other@example.com", password: "another password", password2: "another password", code: inv }, headers: { origin: BASE } });
  assert.equal(su.status, 303, su.html.slice(0, 300));
  const otherOrg = (await t.store.listAccounts()).find((a) => a.username === "other").id + "-main";
  const c = await t.connect({ org: "work" });
  const m = await t.mcp(c.access_token);
  for (const org of ["overall", otherOrg]) {
    const r = await m("conn_list_bots", { org });
    assert.ok(r.refused, org);
  }
  assert.ok((await m("conn_org_create", { name: "Nope" })).refused);
  assert.ok((await m("conn_audit_query", { filter_org: "overall" })).refused);
  assert.ok(!(await m.client.listTools()).tools.some((x) => ADMIN_TOOLS.includes(x.name)), "an org-bound token is not shown the admin tools");
  assert.ok(await adminRefused(m, "conn_invite_create"));
  assert.ok(await adminRefused(m, "conn_accounts_list"));
  // A key passed next to the token is a second key: refused.
  assert.ok((await m("conn_list_bots", { key: t.commanderKey })).refused);
  await m.client.close();
  // The token is refused everywhere but /mcp: the HTTP routes, the key door, the owner pages and the key sign-in.
  assert.equal((await t.call("GET", "/bots", { key: c.access_token })).status, 401);
  assert.equal((await t.call("GET", "/orgs", { key: c.access_token })).status, 401);
  assert.equal((await t.mcpRaw(c.access_token, "/mcp/key")).status, 401);
  const page = await t.web("GET", "/keys", { headers: { authorization: `Bearer ${c.access_token}` } });
  assert.notEqual(page.status, 200);
  assert.equal(await t.signIn(c.access_token), null);
  // A refresh token is never an access token.
  assert.equal((await t.mcpRaw(c.refresh_token)).status, 401);
  // A token for another server's address (another origin) is refused.
  const res = await t.http.fetch(new Request("http://other.test/mcp", { method: "POST", headers: { authorization: `Bearer ${c.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }) }));
  assert.equal(res.status, 401);
});

test("all organizations: master-key powers on MCP, minus keys and the admin; offered only with a master key", async () => {
  const t = await oauthSetup();
  const c = await t.connect({ org: "*" });
  const m = await t.mcp(c.access_token);
  assert.ok((await m("conn_orgs_list")).data.length >= 3);
  assert.ok(!(await m("conn_list_bots", { org: "overall" })).refused);
  assert.ok(!(await m("conn_org_create", { name: "Northwind" })).refused);
  assert.ok(!(await m.client.listTools()).tools.some((x) => ADMIN_TOOLS.includes(x.name)), "an all-organizations token is not shown the admin tools");
  assert.ok(await adminRefused(m, "conn_invite_create"), "never the admin");
  assert.ok(await adminRefused(m, "conn_accounts_list"), "never the admin");
  assert.doesNotMatch((await m("conn_guide")).text, /bound to/);
  await m.client.close();
  // An account with no master key (a fresh sign-up before its first key) is offered one organization at a time.
  const inv = (await t.cmd("POST", "/admin/invites", { max_uses: 1 })).data.code;
  const su = await t.web("POST", "/sign-up", { form: { username: "fresh", email: "fresh@example.com", password: "fresh password", password2: "fresh password", code: inv }, headers: { origin: BASE } });
  const client = (await t.register()).data;
  const p = await pkce();
  const page = await t.raw("GET", `/oauth/authorize?${t.authQuery(client.client_id, p)}`, { cookie: cookieOf(su) });
  assert.match(page.text, /Connect an app to Conn/);
  assert.doesNotMatch(page.text, /value="\*"/);
  const q = t.authQuery(client.client_id, p);
  const sneak = await t.raw("POST", "/oauth/authorize", { form: { ...Object.fromEntries(q), step: "decide", decision: "approve", org: "*" }, headers: { origin: BASE }, cookie: cookieOf(su) });
  assert.equal(sneak.status, 400);
  assert.equal(sneak.location, null);
});

test("expired codes and tokens are refused", async () => {
  const t = await oauthSetup();
  const client = (await t.register()).data;
  const p = await pkce();
  const c = await t.consent(client.client_id, p);
  t.minutes(1.1);
  const late = await t.token({ grant_type: "authorization_code", code: c.code, redirect_uri: REDIRECT, code_verifier: p.verifier, client_id: client.client_id });
  assert.equal(late.status, 400); assert.equal(late.data.error, "invalid_grant");
  assert.match(late.data.error_description, /expired/);
  const tok = await t.connect();
  assert.equal((await t.mcpRaw(tok.access_token)).status, 200);
  t.minutes(61);
  const dead = await t.mcpRaw(tok.access_token);
  assert.equal(dead.status, 401);
  assert.match(dead.headers.get("www-authenticate"), /error="invalid_token"/);
  // The refresh token still works after the hour, and rotates.
  const r = await t.token({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: tok.client.client_id });
  assert.equal(r.status, 200);
  t.minutes(31 * 24 * 60);
  assert.equal((await t.token({ grant_type: "refresh_token", refresh_token: r.data.refresh_token, client_id: tok.client.client_id })).status, 400);
  // The sweep clears expired rows a day later; nothing breaks.
  t.minutes(2 * 24 * 60);
  await t.core.sweep();
});

test("registration is rate-limited and capped; a confidential app must send its secret", async () => {
  const t = await oauthSetup();
  assert.equal((await t.register({ client_name: "x".repeat(101) })).status, 400);
  assert.equal((await t.register({ redirect_uris: Array.from({ length: 6 }, (_, i) => `https://app.example/${i}`) })).status, 400);
  assert.equal((await t.register({ redirect_uris: [] })).status, 400);
  assert.equal((await t.register({ grant_types: ["client_credentials"] })).status, 400);
  assert.equal((await t.register({ token_endpoint_auth_method: "private_key_jwt" })).status, 400);
  const named = await t.register({ client_name: "Bad\u0000\u202eName  <script>" });
  assert.equal(named.data.client_name, "Bad Name <script>");
  let last;
  for (let i = 0; i < 12; i++) last = await t.register({}, "10.9.9.9");
  assert.equal(last.status, 429);
  assert.equal((await t.register({}, "10.9.9.10")).status, 201, "another address still can");
  // A confidential app (client_secret_post): the secret is shown once at registration and needed at the token endpoint.
  const conf = (await t.register({ token_endpoint_auth_method: "client_secret_post" }, "10.1.1.1")).data;
  assert.match(conf.client_secret, /^conn_cs_/);
  const p = await pkce();
  const c = await t.consent(conf.client_id, p);
  const form = { grant_type: "authorization_code", code: c.code, redirect_uri: REDIRECT, code_verifier: p.verifier, client_id: conf.client_id };
  const wrong = await t.token({ ...form, client_secret: "conn_cs_wrong" });
  assert.equal(wrong.status, 401); assert.equal(wrong.data.error, "invalid_client");
  const basic = await t.token(form, { authorization: `Basic ${Buffer.from(`${conf.client_id}:${conf.client_secret}`).toString("base64")}` });
  assert.equal(basic.status, 200, JSON.stringify(basic.data));
  // The consent screen escapes the app's name.
  const cookie = await t.signIn();
  const evil = (await t.register({ client_name: `<img src=x onerror=alert(1)>` }, "10.2.2.2")).data;
  const page = await t.raw("GET", `/oauth/authorize?${t.authQuery(evil.client_id, p)}`, { cookie });
  assert.ok(!page.text.includes("<img src=x"));
  assert.match(page.text, /&lt;img src=x/);
});

test("RFC 7009: the app can give its token back, and the connection goes with it", async () => {
  const t = await oauthSetup();
  const c = await t.connect();
  const r = await t.raw("POST", "/oauth/revoke", { form: { token: c.refresh_token, client_id: c.client.client_id } });
  assert.equal(r.status, 200);
  assert.equal((await t.mcpRaw(c.access_token)).status, 401);
});

test("no code, token, secret or verifier is ever logged or put in the audit trail", async () => {
  const lines = [];
  const orig = { log: console.log, error: console.error, warn: console.warn };
  for (const k of Object.keys(orig)) console[k] = (...a) => { lines.push(a.map(String).join(" ")); };
  try {
    const t = await oauthSetup();
    const c = await t.connect({ org: "*" });
    const r = await t.token({ grant_type: "refresh_token", refresh_token: c.refresh_token, client_id: c.client.client_id });
    await t.token({ grant_type: "refresh_token", refresh_token: c.refresh_token, client_id: c.client.client_id }); // reuse
    await t.mcpRaw(r.data.access_token); await t.mcpRaw("conn_at_" + "x".repeat(43));
    const conf = (await t.register({ token_endpoint_auth_method: "client_secret_basic" }, "10.3.3.3")).data;
    await t.token({ grant_type: "refresh_token", refresh_token: "conn_rt_" + "y".repeat(43), client_id: conf.client_id, client_secret: "conn_cs_" + "z".repeat(43) });
    const rows = JSON.stringify([...(await t.audit()), ...(await t.cmd("GET", "/audit?org=owner&limit=1000")).data]);
    const csv = await (await t.http.fetch(new Request(BASE + "/audit.csv?org=all", { headers: { authorization: `Bearer ${t.commanderKey}` } }))).text();
    for (const s of [...t.seen, conf.client_secret]) {
      assert.ok(!rows.includes(s), "not in the audit rows");
      assert.ok(!csv.includes(s), "not in the audit CSV");
      assert.ok(!lines.some((l) => l.includes(s)), "not in the logs");
    }
    assert.ok(t.seen.length >= 6);
  } finally { Object.assign(console, orig); }
});
