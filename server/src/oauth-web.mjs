// The OAuth endpoints and the consent screen (migration 0015). The rules are in oauth.mjs.
//   GET  /.well-known/oauth-protected-resource[/mcp]  RFC 9728: this Conn's /mcp and who signs for it
//   GET  /.well-known/oauth-authorization-server      RFC 8414: the endpoints, PKCE S256, registration
//   POST /oauth/register   RFC 7591: an app registers itself (rate-limited, sizes capped)
//   GET  /oauth/authorize  sign in (username and password, or the session already open), then consent:
//                          the app's name, where it sends you back, and ONE organization (or all, with a
//                          master key). Approve or Deny. The page refuses framing.
//   POST /oauth/authorize  the sign-in or the decision. Same-origin forms only.
//   POST /oauth/token      authorization_code (PKCE) and refresh_token (rotating)
//   POST /oauth/revoke     RFC 7009: an app gives a token back
// The JSON endpoints answer any origin (no cookies are read there), so browser-based MCP clients work too.
import { esc } from "./board-view.mjs";
import { createLogin } from "./login.mjs";
import { OAuthError, resourceOf, SCOPE, hostOf, isLocal, OAUTH_LIMITS } from "./oauth.mjs";

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version", "access-control-max-age": "600" };
const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data, null, 2) + "\n",
  { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", pragma: "no-cache", ...CORS, ...extra } });
const oauthError = (e) => json({ error: e.error, error_description: e.message }, e.status,
  e.status === 401 ? { "www-authenticate": `Basic realm="conn", error="${e.error}"` } : {});
const PARAMS = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "scope", "resource"];

export function serverMetadata(origin) {
  return { issuer: origin, authorization_endpoint: `${origin}/oauth/authorize`, token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`, revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ["code"], response_modes_supported: ["query"], grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [SCOPE], authorization_response_iss_parameter_supported: true, service_documentation: `${origin}/guide/bring-your-bots` };
}
export const resourceMetadata = (origin) => ({ resource: resourceOf(origin), authorization_servers: [origin], bearer_methods_supported: ["header"],
  scopes_supported: [SCOPE], resource_name: "Conn", resource_documentation: `${origin}/guide/bring-your-bots` });

// site: every account (site.mjs, with site.oauth). webFor(account): that account's web (signedIn, sessionCookie).
// layout and headers: the page frame and page headers from web.mjs. sameOrigin, clientIp: as in web.mjs.
export function createOAuthWeb({ site, store, now = () => Date.now(), webFor, layout, headers, sameOrigin, clientIp, sessionAccount, cookieOf, sessionCookieName }) {
  const O = site.oauth;
  // The consent page refuses framing (frame-ancestors 'none', X-Frame-Options DENY) and may only post to
  // this Conn, plus the one address the app registered, which the approve or deny redirect goes to.
  const page = (html, status = 200, redirectUri = null, extra = {}) => {
    let csp = headers["content-security-policy"];
    if (redirectUri) { try { csp = csp.replace("form-action 'self'", `form-action 'self' ${new URL(redirectUri).origin}`); } catch {} }
    return new Response(html, { status, headers: { ...headers, "content-security-policy": csp, ...extra } });
  };
  const go = (location, extra = {}) => new Response(null, { status: 303, headers: { location, "cache-control": "no-store", ...extra } });
  const errorPage = (message, status = 400) => page(layout({ title: "Sign-in stopped", body: `<div class="page"><h1>This sign-in stopped</h1>
<div class="card"><p class="bad">${esc(message)}</p><p class="dim small">Nothing was shared. Go back to the app and connect again. If it keeps happening, the app may not be set up for Conn.</p><a class="btn" href="/">Conn</a></div></div>` }), status);
  const hidden = (params) => PARAMS.map((k) => (params.get(k) ? `<input type="hidden" name="${k}" value="${esc(params.get(k))}">` : "")).join("");
  const appLine = (req) => `<p><b>${esc(req.client.name)}</b> <small class="dim">(the name the app gave itself)</small> wants to connect to your Conn.</p>
<p>After you choose, Conn sends you back to <code>${esc(hostOf(req.redirect_uri))}</code>.</p>${isLocal(req.redirect_uri)
    ? `<p class="bad small">That address is on this computer (localhost). Approve only if you just started this app yourself.</p>` : ""}`;

  function signInPage(req, params, message = "") {
    return layout({ title: "Sign in to connect", body: `<div class="page"><h1>Sign in to connect an app</h1>
<div class="card consent">${appLine(req)}
<form method="post" action="/oauth/authorize">${hidden(params)}<input type="hidden" name="step" value="sign-in">
<label>Username<input name="username" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="64" required></label>
<label>Password<input type="password" name="password" autocomplete="current-password" maxlength="200" required></label>
<button class="btn primary" type="submit">Sign in</button></form>${message ? `<p class="bad">${esc(message)}</p>` : ""}
<p class="dim small">Your normal Conn username and password. Conn never shows them, or any key, to the app.</p></div></div>` });
  }
  async function consentPage(req, params, account, username) {
    const ch = await O.choices(account);
    const radio = (id, label, sub, checked) => `<label class="check"><input type="radio" name="org" value="${esc(id)}"${checked ? " checked" : ""} required><span><b>${esc(label)}</b>${sub ? `<br><small class="dim">${esc(sub)}</small>` : ""}</span></label>`;
    const orgs = ch.orgs.map((o) => radio(o.id, o.name, `only ${o.id}: like an org command key`, o.id === ch.current)).join("")
      + (ch.all ? radio("*", "All organizations", "like your master key, on MCP only. No keys, no admin.", false) : "");
    return layout({ title: "Connect an app", body: `<div class="page"><h1>Connect an app to Conn</h1>
<div class="card consent" id="consent">${appLine(req)}
<p class="small">Signed in as <b>${esc(username)}</b>.</p>
<form method="post" action="/oauth/authorize">${hidden(params)}<input type="hidden" name="step" value="decide">
<fieldset class="checks"><legend>Which organization may it run?</legend>${orgs}</fieldset>
<p class="small">It can run that organization's bots, tasks, facts, wiki, business tables, rules and board, as your CEO bot would, and approve the facts and table rows your bots suggest. It can never approve held results, make or change keys, or reach the admin.${ch.all ? "" : " All organizations at once needs a master key: make one on the Keys page."}</p>
<div class="row"><button class="btn primary" type="submit" name="decision" value="approve">Approve</button><button class="btn" type="submit" name="decision" value="deny">Deny</button></div></form>
<p class="dim small">Change your mind any time: Keys, Connected apps, Revoke. Its access stops at once.</p></div></div>` });
  }

  // The account of the browser's own session cookie. An Authorization header never counts here.
  async function sessionOf(request) {
    const account = sessionAccount(cookieOf(request, sessionCookieName));
    if (!account || !(await store.getAccount(account))) return null;
    const bare = new Request(request.url, { headers: { cookie: request.headers.get("cookie") ?? "" } });
    const via = await webFor(account).signedIn(bare);
    if (via !== "p" && via !== "k") return null;
    const login = await store.forAccount(account).getLogin();
    return { account, username: login?.username ?? "owner" };
  }
  async function readForm(request) {
    const type = request.headers.get("content-type") ?? "";
    const text = await request.text();
    if (text.length > OAUTH_LIMITS.body) throw new OAuthError(413, "invalid_request", "The request is too large.");
    if (/application\/json/i.test(type)) { let v = {}; try { v = JSON.parse(text); } catch {} return new URLSearchParams(Object.entries(v && typeof v === "object" ? v : {}).map(([k, x]) => [k, String(x)])); }
    return new URLSearchParams(text);
  }

  return async function handle(request) {
    const url = new URL(request.url), path = url.pathname, method = request.method, origin = url.origin;
    const isApi = /^\/\.well-known\/oauth-(protected-resource(\/mcp)?|authorization-server)$/.test(path) || /^\/oauth\/(register|token|revoke)$/.test(path);
    if (method === "OPTIONS" && isApi) return new Response(null, { status: 204, headers: CORS });
    if (method === "GET" && /^\/\.well-known\/oauth-protected-resource(\/mcp)?$/.test(path)) return json(resourceMetadata(origin), 200, { "cache-control": "public, max-age=300" });
    if (method === "GET" && path === "/.well-known/oauth-authorization-server") return json(serverMetadata(origin), 200, { "cache-control": "public, max-age=300" });
    try {
      if (path === "/oauth/register") {
        if (method !== "POST") return json({ error: "invalid_request", error_description: "POST the app's details as JSON." }, 405);
        const text = await request.text();
        if (text.length > OAUTH_LIMITS.body) throw new OAuthError(413, "invalid_client_metadata", "The request is too large.");
        let body = null; try { body = JSON.parse(text); } catch {}
        return json(await O.register(body, { ip: clientIp(request) }), 201);
      }
      if (path === "/oauth/token") {
        if (method !== "POST") return json({ error: "invalid_request", error_description: "POST the token request." }, 405);
        return json(await O.token(await readForm(request), { authHeader: request.headers.get("authorization"), origin }));
      }
      if (path === "/oauth/revoke") {
        if (method !== "POST") return json({ error: "invalid_request", error_description: "POST the token to revoke." }, 405);
        return json(await O.revokeToken(await readForm(request), { authHeader: request.headers.get("authorization") }));
      }
    } catch (e) { if (e instanceof OAuthError) return oauthError(e); throw e; }

    if (path !== "/oauth/authorize") return null;
    if (method !== "GET" && method !== "POST") return errorPage("Open this page from your app.", 405);
    if (method === "POST" && !sameOrigin(request)) return errorPage("Refused: that form came from another site.", 403);
    const params = method === "GET" ? url.searchParams : await readForm(request).catch(() => new URLSearchParams());
    let req;
    try { req = await O.authorizeRequest(params, origin); }
    catch (e) {
      if (!(e instanceof OAuthError)) throw e;
      // Until the app and its redirect address are known good, nothing is sent anywhere.
      if (!e.redirect) return errorPage(e.message, e.status);
      return go(O.errorBack({ redirect_uri: params.get("redirect_uri"), state: params.get("state") ?? "" }, e, origin));
    }
    let who = await sessionOf(request);
    let cookie = null;
    if (method === "POST" && params.get("step") === "sign-in") {
      const username = String(params.get("username") ?? "").trim();
      const row = username ? await store.loginByUsername(username.toLowerCase()) : null;
      const account = row?.id ?? "owner";
      const ok = await createLogin({ store: store.forAccount(account), now }).verify(username, String(params.get("password") ?? ""), clientIp(request));
      if (!ok) return page(signInPage(req, params, "That username and password did not work. After 5 tries, wait 15 minutes."), 401, req.redirect_uri);
      if ((await store.getAccount(account))?.status === "locked") return errorPage("This account is scheduled for deletion. Sign in on the site to cancel it first.", 423);
      cookie = await webFor(account).sessionCookie(request, "p");
      return page(await consentPage(req, params, account, row?.username ?? username), 200, req.redirect_uri, { "set-cookie": cookie });
    }
    if (!who) return page(signInPage(req, params, method === "POST" ? "Sign in first." : ""), method === "POST" ? 401 : 200, req.redirect_uri);
    if ((await store.getAccount(who.account))?.status === "locked") return errorPage("This account is scheduled for deletion. Sign in on the site to cancel it first.", 423);
    if (method === "GET" || params.get("step") !== "decide") return page(await consentPage(req, params, who.account, who.username), 200, req.redirect_uri);
    try {
      if (params.get("decision") === "approve") return go(await O.approve({ account: who.account, username: who.username, req, org: String(params.get("org") ?? ""), origin }));
      if (params.get("decision") === "deny") return go(await O.deny({ account: who.account, username: who.username, req, origin }));
      return page(await consentPage(req, params, who.account, who.username), 400, req.redirect_uri);
    } catch (e) {
      if (!(e instanceof OAuthError)) throw e;
      if (e.redirect) return go(O.errorBack(req, e, origin));
      return page(await consentPage(req, params, who.account, who.username), e.status, req.redirect_uri);
    }
  };
}
