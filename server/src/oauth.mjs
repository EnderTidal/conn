// OAuth sign-in for Conn's MCP server. Plain code, no HTTP.
// The pages and endpoints are in oauth-web.mjs. Migration 0015 holds the tables.
//
// The goal: in ChatGPT, Claude.ai, Grok or any MCP connector screen, the owner adds <this Conn>/mcp and
// clicks sign in. No key to copy. Built to the MCP authorization spec (revision 2025-06-18, checked against
// the current 2026-07-28 revision):
//   OAuth 2.1, authorization code with PKCE, S256 only. Public clients (PKCE alone) or a client secret.
//   RFC 9728 protected resource metadata, RFC 8414 server metadata, RFC 7591 dynamic client registration
//   (rate-limited, names and redirect addresses capped), RFC 8707 resource binding, RFC 9207 iss.
//
// Every code and token is an opaque random string, kept only as its SHA-256: no signing key, no new secret.
//   Codes: single use, 60 seconds. A second try with a used code revokes what the first try got.
//   Access tokens: 1 hour, bound to this Conn's /mcp (the resource). Refused at every other route.
//   Refresh tokens: rotate on every use; a used one coming back revokes the grant (the token family).
//
// What a token can do: exactly what the matching commander key could, on MCP only.
//   Bound to one organization: the same limits as an org command key (conn_o_).
//   All organizations (offered only when the account has a master key): master-key powers on MCP, minus
//   keys and the admin. Approves suggested facts and business rows, never held results, never makes or rotates a commander key,
//   never reaches an admin tool. A grant is a "connected app" on the Keys page, where Revoke kills it at once.
import { ConnError, sha256 } from "./core.mjs";

const DAY = 86_400_000;
export const CODE_MS = 60_000;
export const ACCESS_MS = 3600_000;
export const REFRESH_MS = 30 * DAY;
export const SCOPE = "conn";
export const REGISTER_LIMIT = { perIp: { max: 10, windowMs: 3600_000 }, all: { max: 200, windowMs: 3600_000 } };
export const OAUTH_LIMITS = { clientName: 100, redirectUri: 500, redirectUris: 5, clientId: 100, state: 1000, scope: 200, resource: 500, body: 20_000 };
// An access or refresh token. A key lookup that sees one of these never treats it as a key.
export const OAUTH_TOKEN = /^conn_(at|rt)_[A-Za-z0-9_-]{20,80}$/;
export const isOAuthToken = (v) => typeof v === "string" && /^conn_(at|rt)_/.test(v);
export const AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"];
const GRANT_TYPES = ["authorization_code", "refresh_token"];

// error: the OAuth error code. redirect: true when the error goes back to the app's redirect address
// (only once the app and the address are known good); false shows Conn's own error page instead.
export class OAuthError extends Error {
  constructor(status, error, description, { redirect = false } = {}) { super(description); this.status = status; this.error = error; this.redirect = redirect; }
}
const oops = (status, error, description, o) => { throw new OAuthError(status, error, description, o); };

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = (prefix, n = 32) => prefix + b64url(crypto.getRandomValues(new Uint8Array(n)));
export async function s256(verifier) { return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))); }
const same = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};

// This Conn's MCP address: the one resource its tokens are for.
export const resourceOf = (origin) => `${origin}/mcp`;
// The resource an app names, made canonical. Only this Conn (with or without /mcp) is accepted.
export function canonicalResource(value, origin) {
  if (value === undefined || value === null || value === "") return resourceOf(origin);
  if (typeof value !== "string" || value.length > OAUTH_LIMITS.resource) return null;
  let u; try { u = new URL(value); } catch { return null; }
  if (u.hash || u.search || u.username || u.password) return null;
  if (`${u.protocol}//${u.host}`.toLowerCase() !== origin.toLowerCase()) return null;
  return ["", "/", "/mcp", "/mcp/"].includes(u.pathname) ? resourceOf(origin) : null;
}

// A redirect address an app may register: https, or http on this computer (localhost, 127.0.0.1, [::1]).
// No fragment, no user name or password. Matched later as the exact string.
export function cleanRedirect(v) {
  if (typeof v !== "string" || !v || v.length > OAUTH_LIMITS.redirectUri || /[\s<>"'`]/.test(v) || v.includes("#")) return null;
  let u; try { u = new URL(v); } catch { return null; }
  if (u.username || u.password) return null;
  if (u.protocol === "https:" && u.hostname) return v;
  if (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return v;
  return null;
}
export const isLocal = (uri) => { try { return new URL(uri).protocol === "http:"; } catch { return false; } };
export const hostOf = (uri) => { try { return new URL(uri).host; } catch { return ""; } };
// The name an app gives itself, as text: no control characters, spaces collapsed. Escaped when shown.
export function cleanName(v) {
  if (v === undefined || v === null || v === "") return "Unnamed app";
  if (typeof v !== "string") return null;
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
  if (s.length > OAUTH_LIMITS.clientName) return null;
  return s || "Unnamed app";
}

// store: the base store (site-level oauth* methods). connFor(account): that account's core, for its audit trail.
// siteLog(action, detail, extra): the site's own trail (account #1), for rows no account owns yet.
export function createOAuth({ store, now = () => Date.now(), connFor, siteLog }) {
  const via = (name) => `oauth:${name}`;
  const acctLog = (account, w, action, detail, extra = {}) => connFor(account).ownerLog(w, action, detail, extra);
  const appActor = (g) => ({ actor: `app:${g.client_name}`, via: via(g.client_name) });
  async function limited(key, { max, windowMs }) {
    if ((await store.countLoginFailures(key, now() - windowMs)) >= max) return true;
    await store.addLoginFailure(key, now());
    return false;
  }
  async function locked(account) { return (await store.getAccount(account))?.status === "locked"; }

  // ---------- RFC 7591: an app registers itself ----------
  async function register(body, { ip = "unknown" } = {}) {
    if (!body || typeof body !== "object" || Array.isArray(body)) oops(400, "invalid_client_metadata", "Send the app's details as a JSON object.");
    if ((await store.countLoginFailures("oauth:register:all", now() - REGISTER_LIMIT.all.windowMs)) >= REGISTER_LIMIT.all.max
      || (await limited(`oauth:register:ip:${ip}`, REGISTER_LIMIT.perIp))) {
      await siteLog("oauth_register_limited", `from ${ip}`, { target: "oauth" });
      oops(429, "too_many_requests", "Too many apps registered from here. Wait an hour and try again.");
    }
    const name = cleanName(body.client_name);
    if (name === null) oops(400, "invalid_client_metadata", `client_name is up to ${OAUTH_LIMITS.clientName} characters of text.`);
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > OAUTH_LIMITS.redirectUris) oops(400, "invalid_redirect_uri", `redirect_uris is a list of 1 to ${OAUTH_LIMITS.redirectUris} addresses.`);
    const clean = uris.map(cleanRedirect);
    if (clean.some((u) => !u)) oops(400, "invalid_redirect_uri", `Each redirect address must be https (or http on localhost or 127.0.0.1), up to ${OAUTH_LIMITS.redirectUri} characters, with no fragment.`);
    const method = body.token_endpoint_auth_method ?? "none";
    if (!AUTH_METHODS.includes(method)) oops(400, "invalid_client_metadata", `token_endpoint_auth_method must be one of ${AUTH_METHODS.join(", ")}.`);
    const grants = body.grant_types ?? GRANT_TYPES;
    if (!Array.isArray(grants) || !grants.length || grants.some((g) => !GRANT_TYPES.includes(g)) || !grants.includes("authorization_code"))
      oops(400, "invalid_client_metadata", "grant_types may be authorization_code and refresh_token only.");
    const responses = body.response_types ?? ["code"];
    if (!Array.isArray(responses) || responses.some((r) => r !== "code")) oops(400, "invalid_client_metadata", "response_types may be code only.");
    const id = random("conn_ci_", 18);
    const secret = method === "none" ? null : random("conn_cs_");
    await store.oauthInsertClient({ id, name, redirect_uris: JSON.stringify([...new Set(clean)]), auth_method: method, secret_hash: secret ? await sha256(secret) : null,
      grant_types: JSON.stringify([...new Set(grants)]), created_at: now() });
    await store.addLoginFailure("oauth:register:all", now());
    await siteLog("oauth_client_registered", `${name}, back to ${[...new Set(clean.map(hostOf))].join(", ")}`, { actor: "visitor", via: via(name), target: "oauth" });
    return { client_id: id, client_id_issued_at: Math.floor(now() / 1000), client_name: name, redirect_uris: [...new Set(clean)],
      grant_types: [...new Set(grants)], response_types: ["code"], token_endpoint_auth_method: method,
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}) };
  }
  async function client(id) {
    if (typeof id !== "string" || !id || id.length > OAUTH_LIMITS.clientId) return null;
    const c = await store.oauthGetClient(id);
    return c ? { ...c, redirect_uris: JSON.parse(c.redirect_uris), grant_types: JSON.parse(c.grant_types) } : null;
  }

  // ---------- the authorization request ----------
  // params: URLSearchParams (the query, or the consent form). The app and its redirect address are checked
  // first; until both are good every error is shown on Conn's own page and never sent anywhere (no open redirect).
  async function authorizeRequest(params, origin) {
    const one = (k) => { const all = params.getAll(k); if (all.length > 1) oops(400, "invalid_request", `Send ${k} once.`); return all[0] ?? ""; };
    const c = await client(one("client_id"));
    if (!c) oops(400, "invalid_client", "This app is not registered with this Conn. Go back to the app and add the connector again.");
    const redirect_uri = one("redirect_uri");
    if (!redirect_uri || !c.redirect_uris.includes(redirect_uri)) oops(400, "invalid_request", "This app asked to send you to an address it did not register. Conn will not send you there.");
    const state = one("state");
    const r = { redirect: true };
    const req = { client: c, redirect_uri, state };
    if (state.length > OAUTH_LIMITS.state) oops(400, "invalid_request", "state is too long.", r);
    if (one("response_type") !== "code") oops(400, "unsupported_response_type", "Only response_type=code is supported.", r);
    const challenge = one("code_challenge"), method = one("code_challenge_method");
    if (!challenge) oops(400, "invalid_request", "PKCE is required: send code_challenge with code_challenge_method=S256.", r);
    if (method !== "S256") oops(400, "invalid_request", "Only code_challenge_method=S256 is supported.", r);
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) oops(400, "invalid_request", "code_challenge must be a base64url SHA-256 (43 to 128 characters).", r);
    const scope = one("scope");
    if (scope.length > OAUTH_LIMITS.scope) oops(400, "invalid_scope", "scope is too long.", r);
    const resource = canonicalResource(one("resource"), origin);
    if (!resource) oops(400, "invalid_target", `This Conn's tokens are only for ${resourceOf(origin)}.`, r);
    return { ...req, code_challenge: challenge, scope: SCOPE, resource };
  }
  // The address the app gets back, with ?code= or ?error=, the state and the issuer (RFC 9207).
  function backTo(req, fields, origin) {
    const u = new URL(req.redirect_uri);
    for (const [k, v] of Object.entries(fields)) u.searchParams.set(k, v);
    if (req.state) u.searchParams.set("state", req.state);
    u.searchParams.set("iss", origin);
    return u.toString();
  }
  const errorBack = (req, e, origin) => backTo(req, { error: e.error, error_description: e.message }, origin);

  // Which organizations the consent screen offers. All of them at once only with a master key (or the setup key).
  async function choices(account) {
    const s = store.forAccount(account);
    const orgs = await s.listOrgs();
    const all = !!((await s.getSetting("master_key_hash")) || (await s.getSetting("commander_key_hash")));
    let current = await s.getSetting("current_org");
    if (!orgs.some((o) => o.id === current)) current = orgs[0]?.id ?? null;
    return { orgs: orgs.map((o) => ({ id: o.id, name: o.name })), all, current };
  }

  async function approve({ account, username, req, org, origin }) {
    if (await locked(account)) oops(403, "access_denied", "This account is scheduled for deletion.", { redirect: true });
    const ch = await choices(account);
    const all = org === "*";
    if (all ? !ch.all : !ch.orgs.some((o) => o.id === org)) oops(400, "invalid_request", "Pick one of your organizations.");
    const code = random("conn_ac_");
    await store.oauthInsertCode({ code_hash: await sha256(code), client_id: req.client.id, account, org_id: all ? null : org, redirect_uri: req.redirect_uri,
      code_challenge: req.code_challenge, resource: req.resource, scope: req.scope, expires_at: now() + CODE_MS, created_at: now() });
    await acctLog(account, { actor: `owner:${username}`, via: via(req.client.name) }, "oauth_consent",
      `${req.client.name} connected to ${all ? "all organizations" : org}, back to ${hostOf(req.redirect_uri)}`, { org_id: all ? null : org, target: `app:${req.client.name}` });
    return backTo(req, { code }, origin);
  }
  async function deny({ account, username, req, origin }) {
    await acctLog(account, { actor: `owner:${username}`, via: via(req.client.name) }, "oauth_denied", `${req.client.name}, back to ${hostOf(req.redirect_uri)}`, { target: `app:${req.client.name}` });
    return backTo(req, { error: "access_denied", error_description: "The owner said no." }, origin);
  }

  // ---------- the token endpoint ----------
  // A refusal the owner can see: in the account's trail when the grant is known, else the site's.
  async function refused(g, reason, clientName) {
    if (g) await acctLog(g.account, appActor(g), "oauth_refused", reason, { org_id: g.org_id ?? null, target: `app:${g.client_name}` });
    else await siteLog("oauth_refused", reason, { actor: "visitor", via: clientName ? via(clientName) : "oauth", target: "oauth" });
  }
  async function revokeFamily(grantId, why) {
    const g = grantId ? await store.oauthGetGrant(grantId) : null;
    if (g && (await store.oauthRevokeGrant(g.id, now(), why))) await acctLog(g.account, appActor(g), "oauth_revoked", `${g.client_name}: ${why}`, { org_id: g.org_id ?? null, target: `app:${g.client_name}` });
    return g;
  }
  async function issue(g) {
    const access = random("conn_at_"), refresh = random("conn_rt_");
    await store.oauthInsertToken({ token_hash: await sha256(access), grant_id: g.id, kind: "access", expires_at: now() + ACCESS_MS, created_at: now() });
    await store.oauthInsertToken({ token_hash: await sha256(refresh), grant_id: g.id, kind: "refresh", expires_at: now() + REFRESH_MS, created_at: now() });
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope: g.scope };
  }
  // The app proves who it is: a client secret (basic header or form) when it registered with one, else its id alone (PKCE does the rest).
  async function authClient(form, authHeader) {
    let id = form.get("client_id") ?? "", secret = form.get("client_secret") ?? "";
    const basic = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(authHeader ?? "")?.[1];
    if (basic) {
      let pair = ""; try { pair = atob(basic); } catch {}
      const i = pair.indexOf(":");
      if (i < 0) oops(401, "invalid_client", "The client credentials could not be read.");
      const bid = decodeURIComponent(pair.slice(0, i)), bsecret = decodeURIComponent(pair.slice(i + 1));
      if (id && id !== bid) oops(401, "invalid_client", "Two different client ids were sent.");
      id = bid; secret = bsecret;
    }
    const c = await client(String(id));
    if (!c) oops(401, "invalid_client", "Unknown client.");
    if (c.auth_method !== "none" && !(secret && same(await sha256(String(secret)), c.secret_hash ?? ""))) {
      await refused(null, `${c.name}: wrong or missing client secret`, c.name);
      oops(401, "invalid_client", "The client secret did not match.");
    }
    return c;
  }
  async function token(form, { authHeader, origin } = {}) {
    const c = await authClient(form, authHeader);
    const grantType = form.get("grant_type");
    if (!c.grant_types.includes(grantType ?? "")) oops(400, "unsupported_grant_type", "grant_type must be authorization_code or refresh_token.");
    const resourceParam = form.get("resource");
    if (resourceParam !== null && canonicalResource(resourceParam, origin) === null) oops(400, "invalid_target", `This Conn's tokens are only for ${resourceOf(origin)}.`);

    if (grantType === "authorization_code") {
      const code = String(form.get("code") ?? "");
      if (!/^conn_ac_[A-Za-z0-9_-]{20,80}$/.test(code)) oops(400, "invalid_grant", "That code is not valid.");
      const h = await sha256(code);
      const row = await store.oauthUseCode(h, now());
      if (!row) {
        const old = await store.oauthGetCode(h);
        if (old?.used_at) {
          // A code used twice: whoever traded it first may not be the app. Revoke what it got.
          const g = await revokeFamily(old.grant_id, "the same sign-in code was used twice");
          if (!g) await refused(null, `${c.name}: a sign-in code was used twice`, c.name);
        }
        oops(400, "invalid_grant", "That code was already used, or is not valid.");
      }
      const fail = async (reason, msg = "That code is not valid.") => { await acctLog(row.account, { actor: `app:${c.name}`, via: via(c.name) }, "oauth_refused", `${c.name}: ${reason}`, { org_id: row.org_id ?? null, target: `app:${c.name}` }); oops(400, "invalid_grant", msg); };
      if (row.expires_at <= now()) await fail("the sign-in code had expired", "That code has expired. Sign in again.");
      if (row.client_id !== c.id) await fail("the sign-in code belongs to another app");
      if (form.get("redirect_uri") !== row.redirect_uri) await fail("redirect_uri did not match the sign-in");
      const verifier = String(form.get("code_verifier") ?? "");
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) await fail("the PKCE code_verifier was missing or malformed", "code_verifier is missing or malformed.");
      if (!same(await s256(verifier), row.code_challenge)) await fail("the PKCE code_verifier did not match", "code_verifier did not match.");
      if (resourceParam !== null && canonicalResource(resourceParam, origin) !== row.resource) await fail("the resource did not match the sign-in");
      if (await locked(row.account)) await fail("the account is scheduled for deletion");
      const g = { account: row.account, client_id: c.id, client_name: c.name, redirect_host: hostOf(row.redirect_uri), org_id: row.org_id ?? null, resource: row.resource, scope: row.scope, created_at: now() };
      g.id = await store.oauthInsertGrant(g);
      await store.oauthSetCodeGrant(h, g.id);
      const out = await issue(g);
      await acctLog(g.account, appActor(g), "oauth_token_issued", `${c.name}: access for ${g.org_id ?? "all organizations"}, 1 hour`, { org_id: g.org_id, target: `app:${c.name}` });
      return out;
    }

    // refresh_token: rotates. A used refresh token coming back revokes the whole grant.
    const rt = String(form.get("refresh_token") ?? "");
    if (!/^conn_rt_[A-Za-z0-9_-]{20,80}$/.test(rt)) oops(400, "invalid_grant", "That refresh token is not valid.");
    const h = await sha256(rt);
    const row = await store.oauthUseRefresh(h, now());
    if (!row) {
      const old = await store.oauthGetToken(h);
      if (old?.kind === "refresh" && old.used_at) await revokeFamily(old.grant_id, "a refresh token was used twice");
      else if (old) await refused(await store.oauthGetGrant(old.grant_id), `${c.name}: a refresh token that is not valid`);
      oops(400, "invalid_grant", "That refresh token was already used, or is not valid. Sign in again.");
    }
    const g = await store.oauthGetGrant(row.grant_id);
    if (!g || g.revoked_at) { await refused(g, `${c.name}: refresh on a revoked connection`); oops(400, "invalid_grant", "This connection was revoked. Sign in again."); }
    if (row.expires_at <= now()) { await refused(g, `${c.name}: the refresh token had expired`); oops(400, "invalid_grant", "That refresh token has expired. Sign in again."); }
    if (g.client_id !== c.id) { await refused(g, `${c.name}: a refresh token of another app`); oops(400, "invalid_grant", "That refresh token belongs to another app."); }
    if (resourceParam !== null && canonicalResource(resourceParam, origin) !== g.resource) { await refused(g, `${c.name}: the resource did not match`); oops(400, "invalid_target", "That refresh token is for another resource."); }
    if (await locked(g.account)) oops(400, "invalid_grant", "This account is scheduled for deletion.");
    const out = await issue(g);
    await acctLog(g.account, appActor(g), "oauth_token_refreshed", `${g.client_name}: access for ${g.org_id ?? "all organizations"}, 1 hour`, { org_id: g.org_id ?? null, target: `app:${g.client_name}` });
    return out;
  }

  // RFC 7009: an app gives back a token. The whole connection goes with it. Always 200, as the RFC says.
  async function revokeToken(form, { authHeader } = {}) {
    const c = await authClient(form, authHeader);
    const t = String(form.get("token") ?? "");
    if (!isOAuthToken(t)) return {};
    const row = await store.oauthGetToken(await sha256(t));
    const g = row ? await store.oauthGetGrant(row.grant_id) : null;
    if (g && g.client_id === c.id) await revokeFamily(g.id, "the app signed out");
    return {};
  }

  // ---------- at /mcp: which grant a token is ----------
  // resource: the address the request came to. A token for anywhere else is refused.
  async function access(t, resource) {
    const h = await sha256(t);
    const g = t.startsWith("conn_at_") ? await store.oauthAccess(h, now()) : null;
    if (!g) {
      const row = await store.oauthGetToken(h);
      if (row) await refused(await store.oauthGetGrant(row.grant_id), `a ${row.kind} token that is expired, revoked or used in the wrong place`);
      throw new ConnError(401, "Refused: this sign-in has expired or was revoked. Sign in again from your app.");
    }
    if (g.resource !== resource) { await refused(g, `${g.client_name}: a token used at another address`); throw new ConnError(401, "Refused: this sign-in token is for another address."); }
    await store.oauthTouchGrant(g.id, now(), now() - 60_000);
    return g;
  }

  // ---------- the Keys page: connected apps ----------
  async function listGrants(account) {
    return (await store.oauthListGrants(account)).map((g) => ({ id: Number(g.id), name: g.client_name, org: g.org_id ?? null, redirect_host: g.redirect_host,
      created_at: g.created_at, last_used_at: g.last_used_at ?? null, revoked_at: g.revoked_at ?? null, revoked_why: g.revoked_why ?? null }));
  }
  async function revokeGrant(account, who, id) {
    const g = await store.oauthGetGrant(Number(id));
    if (!g || g.account !== account) throw new ConnError(404, "No such connected app.");
    if (!(await store.oauthRevokeGrant(g.id, now(), `revoked by ${who.actor}`))) throw new ConnError(409, "That app is already revoked.");
    await acctLog(account, { actor: who.actor, via: via(g.client_name) }, "oauth_revoked", `${g.client_name} (${g.org_id ?? "all organizations"}): revoked on the Keys page`, { org_id: g.org_id ?? null, target: `app:${g.client_name}` });
    return { id: g.id, revoked: true };
  }

  const cleanup = () => store.oauthCleanup(now() - DAY);
  return { register, client, authorizeRequest, errorBack, choices, approve, deny, token, revokeToken, access, listGrants, revokeGrant, cleanup };
}
