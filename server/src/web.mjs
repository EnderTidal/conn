// The owner's web app, in front of the core's HTTP door. Same code on self-host and hosted.
//   Sign in with username and password (form, then a signed HttpOnly cookie). Recovery: /sign-in/key,
//   the master key in a form. An Authorization header with the master key also works.
//   /setup/<token>  one-time setup link (15 minutes): set a username and password.
//   /account  change the username or password. POST /owner/setup-link and POST /owner/login: master key only.
//   /welcome  first run: "Here's your master API key", made once and shown once.
//   /start    the first steps: enter hours and prices, make one bot, change one, ask the bot. Ticked from real data.
//   /         the board (dials, tiles, gears, leaderboard, log). /board/live refreshes it.
//   /keys     the master key (generate a new one) and bot keys (make, new code, revoke).
//   /access   groups (roles): which facts their bots may see. A bot sees the union of its groups' facts.
//   /database everything Conn holds, by kind. A signed-in owner (password) approves or rejects
//             suggested facts there, and adds or edits a fact. A key session cannot approve or edit here; a commander key does it over HTTP or MCP.
//   /guide    the walkthrough, six short steps.
//   /task     recent tasks; /task/<id> one task with its result, table and files (download: owner session only).
//   /orgs     all organizations at once, scoreboard style. POST /org switches the current one.
//   /audit    the audit trail: who did what, when, where. Filters and /audit.csv. Read only.
// Signed out, a visitor sees only the sign-in page. Only /database approves, and only for a password sign-in.
import { boardInner, esc, ago } from "./board-view.mjs";
import { CSS, JS } from "./web-assets.mjs";
import { createLogin } from "./login.mjs";
import { auditCsv, tableCsv, mb, STAY_RUNNING, sha256, SILENT_SETTING, START_FACTS } from "./core.mjs";
import { spendCsv } from "./usage.mjs";
import { EMAIL_SETTING } from "./mailer.mjs";
import { pagePattern, FEEDBACK_STATUSES } from "./product.mjs";
import { DATA_KEY_RULE } from "./sources.mjs";
import { UPDATES_LABEL } from "./site.mjs";
import { botPrompt, ceoPastePrompt, orgPastePrompt, KEY_PLACEHOLDER, TEACH_CONN_TITLE, TEACH_CONN_BRIEF, SIGN_IN_STEPS } from "./ceo-guide.mjs";
import { createOAuthWeb } from "./oauth-web.mjs";
import { renderMarkdown, WIKI_LIMITS } from "./wiki.mjs";
import { LEGAL_PAGES, legalNote } from "./legal-copy.mjs";
import { CORPUS_LABEL, CORPUS_LIMITS, NO_TABLE_RIGHTS } from "./corpus.mjs";
// The admin's leads CSV. No formulas when opened in a spreadsheet.
const csvSafe = (v) => { const s = v == null ? "" : String(v); const t = /^[=+\-@\t\r]/.test(s) ? "'" + s : s; return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
const iso = (t) => (t ? new Date(t).toISOString() : "");
export const leadsCsv = (rows) => ["email,opted_in,first_asked,last_sent", ...rows.map((r) => [r.email, r.opted_in ? "yes" : "no", iso(r.created_at), iso(r.sent_at)].map(csvSafe).join(","))].join("\r\n") + "\r\n";

const SESSION_COOKIE = "conn_session";
const SESSION_SECONDS = 12 * 3600;
const PAGE_HEADERS = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY",
  // same-origin, not no-referrer: with no-referrer, browsers send "Origin: null" on our own forms.
  "referrer-policy": "same-origin", "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" };
const te = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

// ---------- sessions ----------
// The cookie is "<expiry>.<how>.<account>.<HMAC>", how = p (password) or k (key). It holds no key and no password.
// The HMAC is keyed by the fingerprints of the account's commander key and password in force, so a new
// master key or a new password signs out every older session at once. The account id is signed too:
// a cookie naming another account fails that account's check.
async function hmacKey(core, login) {
  const secret = await core.sessionSecret();
  if (!secret) return null;
  return crypto.subtle.importKey("raw", te.encode(`conn-session:${secret}:${await login.fingerprint()}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function makeSession(core, login, nowMs, how, account) {
  const exp = Math.floor(nowMs / 1000) + SESSION_SECONDS;
  return `${exp}.${how}.${account}.${hex(await crypto.subtle.sign("HMAC", await hmacKey(core, login), te.encode(`${exp}.${how}.${account}`)))}`;
}
export const sessionAccount = (value) => /^\d{1,12}\.[pk]\.([a-z0-9]{1,40})\.[0-9a-f]{64}$/.exec(value ?? "")?.[1] ?? null;
// "p" or "k" for a good session, null for anything else.
async function validSession(core, login, value, nowMs, account) {
  const m = /^(\d{1,12})\.([pk])\.([a-z0-9]{1,40})\.([0-9a-f]{64})$/.exec(value ?? "");
  if (!m || Number(m[1]) < nowMs / 1000 || m[3] !== account) return null;
  const key = await hmacKey(core, login);
  if (!key) return null;
  const ok = await crypto.subtle.verify("HMAC", key, new Uint8Array(m[4].match(/../g).map((h) => parseInt(h, 16))), te.encode(`${m[1]}.${m[2]}.${m[3]}`));
  return ok ? m[2] : null;
}
export const cookieOf = (request, name) => {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
};
const cookieAttrs = (request) => `Path=/; HttpOnly; SameSite=Lax${new URL(request.url).protocol === "https:" ? "; Secure" : ""}`;
// Forms only from our own pages: a browser sends Origin on a POST, and Sec-Fetch-Site when it can.
export function sameOrigin(request) {
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) return false;
  return request.headers.get("sec-fetch-site") !== "cross-site";
}
async function form(request) { try { return await request.formData(); } catch { return new FormData(); } }

// ---------- layout ----------
// The tab icon: the same helm, drawn in brass on its own (no page CSS reaches a favicon).
export const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none" stroke="#d4ae62" stroke-width="2.5"><circle cx="16" cy="16" r="9"/><circle cx="16" cy="16" r="3"/><path d="M16 2v8M16 22v8M2 16h8M22 16h8M6 6l5.5 5.5M20.5 20.5 26 26M26 6l-5.5 5.5M11.5 20.5 6 26"/></svg>`;
const HELM = `<svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="9"/><circle cx="16" cy="16" r="3"/><path d="M16 2v8M16 22v8M2 16h8M22 16h8M6 6l5.5 5.5M20.5 20.5 26 26M26 6l-5.5 5.5M11.5 20.5 6 26"/></svg>`;
// The organization switcher: every signed-in page shows which organization it is about.
// Only when the account has more than one organization: one org needs no switcher.
const orgSwitch = (w) => (w?.orgs?.length ?? 0) < 2 ? "" : `<form method="post" action="/org" class="orgswitch"><label><span class="dim small">Organization</span>
<select name="org" data-autosubmit aria-label="Organization">${w.orgs.map((o) => `<option value="${esc(o.id)}"${o.id === w.org ? " selected" : ""}>${esc(o.name)}</option>`).join("")}</select></label>
<button class="btn small" type="submit">Switch</button></form>`;
// The signed-in nav (GitHub's repository pattern): the top
// row holds only the brand, the org switcher, a "?" help menu (Guide, Roadmap, Feedback) and the account menu.
// Under it, one slim row of tabs: Board, Tasks, Bots, Business info, and Settings at the far end. Rules, Groups,
// Sources and Audit live under Settings (it opens /rules) with their own sub-tabs. Phones: both rows scroll
// sideways. Labels only: every URL stays the same.
export const NAV_TOP = [["/", "Board"], ["/task", "Tasks"], ["/keys", "Bots"], ["/database", CORPUS_LABEL], ["/wiki", "Wiki"]];
export const NAV_ADVANCED = [["/rules", "Rules"], ["/access", "Groups"], ["/sources", "Sources"], ["/audit", "Audit"]];
export const NAV_HELP = [["/guide", "Guide"], ["/roadmap", "Roadmap"], ["/feedback", "Feedback"]];
export const accountLinks = (isAdmin) => [["/account", "Account"], ["/orgs", "All orgs"], ...(isAdmin ? [["/admin", "Admin"], ["/feedback-admin", "Feedback admin"]] : [])];
const SIGN_OUT = `<form method="post" action="/sign-out"><button type="submit">Sign out</button></form>`;
const navLink = (here) => (href, text, cls = "") => `<a href="${href}"${cls ? ` class="${cls}"` : ""}${here === href ? ' aria-current="page"' : ""}>${text}</a>`;
const navLinks = (here) => (list) => list.map(([h, t]) => navLink(here)(h, t)).join("");
const inList = (list, here) => list.some(([h]) => h === here);
// Settings: one link in the main nav, marked while any of its pages is open. It opens the first sub-tab.
const settingsLink = (here, cls = "") => `<a href="/rules"${cls ? ` class="${cls}"` : ""}${inList(NAV_ADVANCED, here) ? ' aria-current="true"' : ""}>Settings</a>`;
// The Settings sub-tabs, at the top of each Settings page.
const settingsTabs = (here) => !inList(NAV_ADVANCED, here) ? "" : `<nav class="tabs sub" aria-label="Settings"><span class="sublabel">Settings</span>${navLinks(here)(NAV_ADVANCED)}</nav>`;
const helpMenu = (here) => `<details class="menu help${inList(NAV_HELP, here) ? " here" : ""}"><summary aria-label="Help">?</summary><div class="drop"><h2>Help</h2>${navLinks(here)(NAV_HELP)}</div></details>`;
function signedInNav(here, w) {
  const links = navLinks(here);
  const who = esc(w?.user || "Account");
  const mine = accountLinks(w?.isAdmin);
  const acct = `<details class="menu acct${inList(mine, here) ? " here" : ""}"><summary><span class="uname">${who}</span></summary><div class="drop">${links(mine)}<button id="theme" class="theme-toggle" type="button">Day</button>${SIGN_OUT}</div></details>`;
  return `<nav class="tools" aria-label="Help and account">${helpMenu(here)}${acct}</nav>
<nav class="tabs" aria-label="Main">${links(NAV_TOP)}${settingsLink(here, "end")}</nav>`;
}
const LEGAL_LINKS = `<a href="/terms">Terms</a><a href="/privacy">Privacy</a>`;
// ownNav: optional, in place of the signed-out links.
function layout({ title, body, signedIn, here = "", w, ownNav }) {
  const nav = ownNav ? ownNav : signedIn ? `${orgSwitch(w)}${signedInNav(here, w)}`
    : `<nav><a href="/sign-in">Sign in</a><a href="/sign-up">Join the beta</a><button id="theme" class="theme-toggle" type="button">Day</button></nav>`;
  const foot = signedIn ? `<footer class="foot"><a href="/feedback">Feedback</a><a href="/roadmap">Roadmap</a><a href="/product-data">What we collect</a>${LEGAL_LINKS}</footer>` : `<footer class="foot">${LEGAL_LINKS}</footer>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} · Conn</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/app.css"><script src="/app.js"></script></head><body>
<header class="top"><a class="brand" href="/">${HELM}CONN <small>conning tower</small></a>
${nav}</header>
<main>${signedIn ? settingsTabs(here) : ""}${body}</main>${foot}</body></html>`;
}

// The Terms and the Privacy Policy (legal-copy.mjs): the same page signed in or out. "##" in the text is an h2 here.
function legalPage(path, signedIn) {
  const p = LEGAL_PAGES[path];
  return layout({ title: p.title, ...(signedIn ? { ownNav: `<nav><a href="/">Back to Conn</a><button id="theme" class="theme-toggle" type="button">Day</button></nav>` } : {}),
    body: `<div class="page"><h1>${esc(p.title)}</h1><p class="lede">${esc(legalNote)}</p><div class="card wiki">${renderMarkdown(p.body.replace(/^## /gm, "# "))}</div></div>` });
}
const note = (message) => (message ? `<p class="bad">${esc(message)}</p>` : "");
function landing(message = "", reset = false) {
  return layout({ title: "Sign in", body: `<div class="page"><h1>Command your fleet of AI bots.</h1>
<p class="lede">One place to give your bots work, check what they did, and keep each one in its lane.</p>
<div class="card"><form method="post" action="/sign-in"><label>Username
<input name="username" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="64" required></label>
<label>Password<input type="password" name="password" autocomplete="current-password" maxlength="200" required></label>
<button class="btn primary" type="submit">Sign in</button></form>${note(message)}
<p class="dim small">${reset ? `<a href="/forgot">Forgot your password?</a> · ` : ""}<a href="/sign-in/key">Sign in with key instead</a></p></div></div>` });
}
function keyLanding(message = "") {
  return layout({ title: "Sign in with key", body: `<div class="page"><h1>Sign in with your key</h1>
<p class="lede">For recovery, or before you have a username and password.</p>
<div class="card"><form method="post" action="/sign-in"><label>Master key <small>(or your setup key, the first time)</small>
<input type="password" name="key" autocomplete="off" required></label>
<button class="btn primary" type="submit">Sign in</button></form>${note(message)}
<p class="dim small"><a href="/">Sign in with username and password</a></p></div></div>` });
}
const loginFields = ({ username = "", email = "" } = {}) => `<label>Username <small>for example first.last</small>
<input name="username" value="${esc(username)}" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="64" required></label>
<label>Email <small>optional</small><input type="email" name="email" value="${esc(email)}" autocomplete="email" maxlength="200"></label>
<label>New password <small>at least 8 characters</small><input type="password" name="password" autocomplete="new-password" minlength="8" maxlength="200" required></label>
<label>New password again<input type="password" name="password2" autocomplete="new-password" minlength="8" maxlength="200" required></label>`;
function setupPage(token, message = "", status = "ok") {
  const body = status === "dead"
    ? `<h1>This setup link has expired or was already used</h1><div class="card"><p>A setup link works once, for 15 minutes. Ask for a new one.</p><a class="btn" href="/">Sign in</a></div>`
    : `<h1>Set your login</h1><p class="lede">Pick a username and password. This link works once.</p>
<div class="card"><form method="post" action="/setup/${esc(token)}">${loginFields()}<button class="btn primary" type="submit">Save and sign in</button></form>${note(message)}</div>`;
  return layout({ title: "Set your login", body: `<div class="page">${body}</div>` });
}

const keyBox = (id, value) => `<div class="keybox"><code class="key" id="${id}">${esc(value)}</code><button class="btn" type="button" data-copy="#${id}">Copy</button></div>`;
const snippet = (id, text) => `<div class="keybox"><pre id="${id}">${esc(text)}</pre><button class="btn" type="button" data-copy="#${id}">Copy</button></div>`;
// "Paste this into your CEO bot". With the real key only where the key is shown;
// everywhere else with a placeholder the owner replaces with their key.
const ceoBox = (origin, key) => `<div class="card ceo" id="ceo-bot"><h2>Paste this into your CEO bot</h2>
<p>Most owners have a CEO or Chief of Staff bot. Paste this into its chat, in Grok, ChatGPT or Claude. It reads the playbook from Conn and starts running your fleet.</p>
${snippet("ceo-prompt", ceoPastePrompt(origin, key ?? KEY_PLACEHOLDER))}
<p class="dim small">${key ? "This box holds your real key. Paste it only into the one AI you put in charge, never a shared chat or a group." : `Paste your master key in place of <code>${esc(KEY_PLACEHOLDER)}</code>. Conn shows the key once, when you make it.`} If a key was ever pasted where others can see it, make a new one here.</p></div>`;
const bringLine = `<p class="small">Already have this bot in Grok? Paste the prompt into that same chat. <a href="/guide/bring-your-bots">Bring the bots you already have</a></p>`;
// /guide/bring-your-bots: open to everyone, signed in or not. No key, no account data.
function bringPage({ signedIn = false, w, origin = "" } = {}) {
  return layout({ title: "Bring the bots you already have", here: "/guide", signedIn, w, body: `<div class="page"><h1>Bring the bots you already have</h1>
<p class="lede">You don't need new bots. The Grok, ChatGPT or Claude chats you already use can join Conn and keep everything they know.</p>
<div class="card"><h2>1. Connect a bot you already run</h2><ol>
<li>In Conn, make a bot on the <a href="/keys">Bots</a> page. Name it after the bot you already have.</li>
<li>Conn gives you a connect prompt. Paste it into the chat you already use with that bot, in Grok, ChatGPT or Claude. Not a new chat: the same one.</li>
<li>That bot keeps its memory and history. From now on it takes tasks from Conn and reports back to Conn, with proof.</li></ol>
<p class="dim small">Do this for each bot. Keep each chat running (in Grok, a scheduled task) so it checks in. Each bot gets its own key, and you can cut any one off at any time.</p></div>
<div class="card"><h2>2. Let your bots teach Conn your business</h2>
<p>Your bots already know how your business works: prices, hours, processes, who does what. Ask each connected bot to suggest those facts to Conn.</p>
<p>They land as suggestions. You approve each one on the <a href="/database">${CORPUS_LABEL}</a> page, or your CEO bot does. Nothing is used until then. So Conn learns your business from the bots that already know it, and every bot then works from the same facts.</p>
<p class="small">After you make a bot, Conn offers a one-click "Queue a teach-Conn task". Or send this brief as a task yourself, or ask your CEO bot to:</p>
${snippet("teach-brief", `${TEACH_CONN_TITLE}\n\n${TEACH_CONN_BRIEF}`)}</div>
<div class="card"><h2>3. Put a CEO bot in charge</h2><p>Most owners also have a CEO or Chief of Staff bot. Give it your master key and it runs the fleet for you: it makes bots, hands out tasks, reads results and tells you what needs your OK. Conn hands it the full playbook. The paste-in prompt is on your <a href="/keys#ceo-bot">Keys</a> page.</p></div>
<div class="card" id="sign-in-connect"><h2>4. Or connect with sign-in: no key to copy</h2>
<p>Claude, ChatGPT and Grok can connect to Conn with sign-in. Add this address as a custom connector (an MCP server):</p>
${snippet("mcp-address", `${origin || "https://conningtower.app"}/mcp`)}
<p>Click Connect. Conn asks you to sign in, shows the app's name and where it sends you back, and you pick ONE organization for it (or all of them, if you have a master key). Approve, and it is connected.</p>
<ul>${SIGN_IN_STEPS.map(([who, how]) => `<li><b>${esc(who)}:</b> ${esc(how)}</li>`).join("")}</ul>
<p class="dim small">A connected app works only at /mcp. It can approve facts and business rows your bots suggest. It can never approve held results, make or change keys, or reach the admin. See and revoke each one on your <a href="/keys#connected-apps">Keys</a> page.</p></div>
<div class="row">${signedIn ? `<a class="btn primary" href="/keys">Make a bot</a><a class="btn" href="/">Go to the board</a>` : `<a class="btn primary" href="/sign-up">Join the hosted beta</a><a class="btn" href="/sign-in">Sign in</a>`}</div></div>` });
}
const commanderMcp = (origin) => JSON.stringify({ mcpServers: { conn: { type: "http", url: `${origin}/mcp`, headers: { Authorization: "Bearer YOUR_MASTER_KEY" } } } }, null, 2);
const botMcp = (origin) => JSON.stringify({ mcpServers: { conn: { type: "http", url: `${origin}/mcp`, headers: { Authorization: "Bearer YOUR_BRIDGE_KEY" } } } }, null, 2);
const botHttp = (origin, code = "ABCDE-FGHJK") => `# 1. Trade the one-time code for a bridge key (works once, 30 minutes)
curl -s -X POST ${origin}/enroll -H "content-type: application/json" -d '{"code":"${code}"}'
# 2. Keep the bridge_key it returned in CONN_BRIDGE_KEY (never in a file you share), then work
curl -s -X POST ${origin}/check-in -H "Authorization: Bearer $CONN_BRIDGE_KEY"
curl -s -X POST ${origin}/tasks/claim -H "Authorization: Bearer $CONN_BRIDGE_KEY"`;

const tags = (list, cls = "") => list.map((t) => `<span class="tag${cls ? " " + cls : ""}">${esc(t)}</span>`).join(" ");
const groupChecks = (groups, mine) => `<fieldset class="checks"><legend>Groups <small class="dim">its facts are every fact its groups hold</small></legend>
${groups.map((g) => `<label><input type="checkbox" name="groups" value="${esc(g.id)}"${mine.includes(g.id) ? " checked" : ""}><span><b>${esc(g.name)}</b><br><small class="dim">${g.facts.length ? esc(g.facts.join(", ")) : "no facts yet"}</small></span></label>`).join("") || `<p class="dim">No groups yet.</p>`}
</fieldset><p class="small"><a href="/access#new">Make a new group</a></p>`;
const factChecks = (names, mine) => `<fieldset class="checks"><legend>Facts its bots may see</legend>
${names.map((n) => `<label><input type="checkbox" name="facts" value="${esc(n)}"${mine.includes(n) ? " checked" : ""}><span>${esc(n)}</span></label>`).join("") || `<p class="dim">No facts yet. Approve some first.</p>`}</fieldset>`;
const everyLabel = (m) => (m === 60 ? "1 hour" : `${m} minute${m === 1 ? "" : "s"}`);
const everySelect = (cur = 5) => `<select name="check_in_every_minutes">${[1, 5, 15, 30, 60].map((m) => `<option value="${m}"${m === cur ? " selected" : ""}>Every ${everyLabel(m)}${m === 5 ? " (default)" : ""}</option>`).join("")}</select>`;
const preview = (v, n = 90) => (String(v).length > n ? String(v).slice(0, n - 1) + "…" : String(v));

// ---------- the web app ----------
// core: this business's core. store: its store. api: the core's HTTP door (bridge routes and MCP).
// canEmail: true on hosted when the send_email binding is there ("Email me files from bots").
// account: which account this web app is for. site: the site (site.mjs), for the admin pages. isAdmin: account #1.
export function createWeb({ core, store, api, now = () => Date.now(), canEmail = false, account = "owner", site = null, isAdmin = false }) {
  const C = core.commander;
  const login = createLogin({ store, now });
  const page = (html, status = 200, extra = {}) => new Response(html, { status, headers: { ...PAGE_HEADERS, ...extra } });
  const go = (location, extra = {}) => new Response(null, { status: 303, headers: { location, "cache-control": "no-store", ...extra } });
  const asset = (body, type) => new Response(body, { headers: { "content-type": type, "cache-control": "public, max-age=300", "x-content-type-options": "nosniff" } });
  const json = (data, status = 200) => new Response(JSON.stringify(data, null, 2) + "\n", { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
  const sessionCookie = async (request, how) => `${SESSION_COOKIE}=${await makeSession(core, login, now(), how, account)}; Max-Age=${SESSION_SECONDS}; ${cookieAttrs(request)}`;
  // Cloudflare sets cf-connecting-ip; the Node server sets x-conn-client-ip from the socket and drops any sent value.
  const clientIp = (request) => request.headers.get("cf-connecting-ip") ?? request.headers.get("x-conn-client-ip") ?? "unknown";
  // First run: the master key screen. Then, once, the product-data choice (default off).
  const afterSignIn = async () => ((await store.getSetting("onboarded")) !== "1" ? "/welcome" : (await core.product.choice()).state ? "/" : "/data-choice");
  const bearerCommander = async (request) => {
    const auth = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1]?.trim();
    if (!auth) return false;
    // The master key (or setup key) only: an org command key never opens the owner's pages or login.
    try { const w = await core.identify(auth); return w.role === "commander" && !w.orgKey; } catch { return false; }
  };

  // "p" or "k" for a browser session (password or key), "header" for an Authorization header, null for anyone else.
  async function signedIn(request) {
    if (request.headers.get("authorization")) return (await bearerCommander(request)) ? "header" : null;
    return validSession(core, login, cookieOf(request, SESSION_COOKIE), now(), account);
  }

  async function accountPage(W, request, via, message = "", done = "") {
    const info = await login.info();
    const needCurrent = info && via === "p";
    return layout({ title: "Account", here: "/account", signedIn: true, w: W, body: `<div class="page">
${await lockedBanner()}<h1>Your login</h1><p class="lede">${info ? `You sign in as <b>${esc(info.username)}</b>. Change your username or password here.` : "Set a username and password, so you can sign in without your key."}</p>
${done ? `<div class="card"><p class="ok">${esc(done)}</p></div>` : ""}
<div class="card"><form method="post" action="/account">${loginFields(info ?? {})}
${needCurrent ? `<label>Current password<input type="password" name="current" autocomplete="current-password" maxlength="200" required></label>` : ""}
<button class="btn primary" type="submit">${info ? "Save my login" : "Set my login"}</button></form>${note(message)}
${info ? `<div class="card"><h2>Just your email</h2><form method="post" action="/account/email"><label>Email<input type="email" name="email" value="${esc(info.email || "")}" autocomplete="email" maxlength="200"></label>
<button class="btn" type="submit">Save my email</button></form><p class="dim small">Your username and password stay as they are.</p>
${site?.canVerify && info.email ? `<p>Email status: ${(await site.emailStatus(account)) === "verified" ? `<span class="tag ok">verified</span>` : `<span class="tag wait">unverified</span></p>
<form method="post" action="/account/verify-email"><button class="btn" type="submit">Send me the link again</button></form><p class="dim small">The link works for 24 hours. Up to 3 an hour.`}</p>` : ""}</div>` : ""}
<div class="card"><h2>Email me files from bots</h2>
${canEmail ? `<form method="post" action="/account/email-files"><label class="row check"><input type="checkbox" name="on" value="1"${(await store.getSetting(EMAIL_SETTING)) === "1" ? " checked" : ""}${info?.email ? "" : " disabled"}>
<span>Email me files from bots (to your account email${info?.email ? `, ${esc(info.email)}` : ""})</span></label>
${info?.email ? "" : `<p class="dim small">Set your email above first.</p>`}<button class="btn" type="submit"${info?.email ? "" : " disabled"}>Save</button></form>
<p class="dim small">When a bot hands in files, Conn emails them to you, up to 4 MB. Bigger: the email has a link to the task page.</p>`
  : `<label class="row check"><input type="checkbox" disabled><span>Email me files from bots (to your account email)</span></label><p class="dim small">Hosted only. This copy of Conn has no mail sender.</p>`}</div>
${await alertsAndDelete(W, info)}<div class="card"><h2>Product data</h2><p>Anonymous usage counts are <b>${(await core.product.choice()).state === "on" ? "on" : "off"}</b>. Counts only, never your data, never sold.</p>
<form method="post" action="/account/product-data" class="row"><input type="hidden" name="next" value="/account"><button class="btn" type="submit" name="choice" value="${(await core.product.choice()).state === "on" ? "off" : "on"}">${(await core.product.choice()).state === "on" ? "Turn it off" : "Turn it on"}</button><a href="/product-data">See exactly what we collect</a></form></div>
<p class="dim small">Saving signs out every other screen. Your master key still works for your AI and for <a href="/sign-in/key">key sign-in</a>.</p></div></div>` });
  }

  async function boardPage(W, request) {
    const [board, keys, info] = await Promise.all([C.dashboard(W), C.keyInfo(W), login.info()]);
    const banner = (keys.mode !== "master" ? `<div class="banner"><b>${keys.mode === "setup" ? "You are on your setup key." : "No master key yet."}</b> Make your own master key. It takes one click.
<a class="btn primary" href="/welcome">Get my master key</a></div>` : "")
      + (info ? "" : `<div class="banner"><b>No username and password yet.</b> Set them so you can sign in without your key. <a class="btn" href="/account">Set my login</a></div>`);
    const fresh = !board.bots.length ? `<div class="banner"><b>New here?</b> Six short steps: keys, bots, tasks, and how Conn keeps them in line. <a class="btn" href="/guide">Start the walkthrough</a> <a class="btn" href="/guide/bring-your-bots">Bring the bots you already have</a></div>` : "";
    const start = await core.ownerAt(W.org).startState();
    const steps = start.done ? "" : `<div class="banner"><b>First steps: ${start.steps.filter(Boolean).length} of 4 done.</b> Change your hours or a price once in Conn, then ask a bot. <a class="btn" href="/start">Open the first steps</a></div>`;
    const survey = (await core.product.surveyDue()) ? surveyCard() : "";
    const asking = needsYouCard(await core.ownerAt(W.org).waitingQuestions(), "banner needs");
    return layout({ title: "Board", here: "/", signedIn: true, w: W, body: `${asking}${banner}${steps}${fresh}${survey}
<div class="boardhead"><h1>Bridge <small class="dim">${esc(W.orgName)}</small></h1><span class="dim small">Live. Refreshes every 20 seconds.</span><span id="stamp" class="dim small">Updated ${esc(new Date(board.at).toISOString().slice(11, 16))} UTC</span></div>
<div class="board" id="board" data-live="/board/live">${boardInner(board)}</div>
<div class="card"><h2>Build your board</h2><p class="dim">Your AI builds this board through MCP. Connect it with your master key, then ask in plain words:
"add a dial for results to review, alarm at 5", "rank the leaderboard by speed", "remove the ship's log". <a href="/guide/6">How</a>.</p>
<form method="post" action="/board/reset" data-confirm="Put the default board back? Your own widgets will be removed."><button class="btn" type="submit">Reset to the default board</button></form></div>` });
  }

  // ---------- the first steps: change your hours or a price once, then ask a bot ----------
  const TEST_QUESTION = "Check in with Conn now, then tell me our hours and prices.";
  const FACT_PASSWORD = "Sign in with your username and password to add or edit facts. A key session cannot.";
  const factBox = (f, value = "") => `<input type="hidden" name="name" value="${esc(f.name)}"><label>${f.label ? `${esc(f.label)} <small>${esc(f.name)}</small>` : esc(f.name)}<textarea name="value" rows="3" maxlength="5000" required>${esc(value)}</textarea></label>`;
  // mode: add or edit. from: "start" comes back to the Start page.
  const factForm = (mode, boxes, button, from = "") => `<form method="post" action="/database/facts"><input type="hidden" name="mode" value="${mode}">${from ? `<input type="hidden" name="from" value="${from}">` : ""}${boxes}<button class="btn${from ? " primary" : ""}" type="submit">${button}</button></form>`;
  const clock = (t) => `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  async function startPage(W, via, message = "") {
    const s = await core.ownerAt(W.org).startState();
    const card = (n, title, body) => `<div class="card" id="step-${n}"><h2>${n}. ${title} ${s.steps[n - 1] ? `<span class="tag ok">done</span>` : `<span class="tag wait">to do</span>`}</h2>${body}</div>`;
    const canEdit = via === "p", needPassword = `<p class="dim small">${FACT_PASSWORD}</p>`;
    const both = START_FACTS.map((f) => f.name);
    const one = s.missing.length ? `<p>Plain words are fine. You can change them any time.</p>${canEdit ? factForm("add", s.missing.map((f) => factBox(f)).join(""), "Save", "start") : needPassword}`
      : `<p>Your hours and prices are in Conn. See them on the <a href="/database#facts">${CORPUS_LABEL}</a> page.</p>`;
    const two = s.bots.length ? `<ul>${s.bots.slice(0, 20).map((b) => `<li><b>${esc(b.name)}</b>: ${b.status === "active" ? "connected" : `not connected yet. Need a new connect code? Make one on the <a href="/keys">Bots</a> page`}.${both.every((n) => b.scope.includes(n)) ? "" : ` It is not in a group that holds both your hours and prices. <a href="/access">Groups</a>`}</li>`).join("")}</ul>`
      : `<p>Give it a name. Conn then shows a prompt to paste into the bot's chat, in Grok, ChatGPT or Claude.</p>
<form method="post" action="/start/bot"><label>Bot name<input name="name" maxlength="80" placeholder="Front desk" required></label>
<label class="optin"><input type="checkbox" name="basics" value="1" checked><span>This bot may see your hours and prices<br><small class="dim">Puts the bot in a group named Basics that holds those two facts. Change it under <a href="/access">Groups</a>.</small></span></label>
<button class="btn primary" type="submit">Make the bot</button></form>`;
    const three = !s.facts.length || !s.bots.length ? `<p class="dim">Do steps 1 and 2 first.</p>`
      : `<p>Change your hours or a price here, once. Each bot that may see it gets the new value the next time it reads its facts from Conn.</p>${canEdit ? s.facts.map((f) => factForm("edit", factBox(f, f.value), `Save ${f.word}`, "start")).join("") : needPassword}`;
    // The receipt says what Conn sent. It never says the bot read it, or what the bot answered.
    const four = `<p>Paste this into your bot's chat:</p>${snippet("test-question", TEST_QUESTION)}
${s.receipts.length ? `<ul>${s.receipts.slice(0, 40).map((r) => r.sent_at ? `<li class="ok">Conn sent ${esc(r.bot)} the new ${esc(r.word)} ${esc(ago(r.sent_at, now()))} (${esc(clock(r.sent_at))}).</li>` : `<li class="dim">Conn has not sent ${esc(r.bot)} the new ${esc(r.word)} yet.</li>`).join("")}</ul>` : ""}
<p class="dim small">After step 3, this page shows when Conn sent your bot the new value. Reload it after you ask. It shows what Conn sent, not what the bot said: compare the bot's answer with your new value.</p>`;
    return layout({ title: "First steps", signedIn: true, w: W, body: `<div class="page">${note(message)}<h1>First steps</h1>
<p class="lede">Change your hours or a price once in Conn, then ask a bot.</p>
${s.done ? `<div class="card"><p class="ok">All four steps are done.</p></div>` : ""}
${card(1, "Enter your hours and prices", one)}${card(2, "Make one bot", two)}${card(3, "Change something", three)}${card(4, "Ask the bot", four)}
<div class="row"><a class="btn" href="/">Go to the board</a><a class="btn" href="/guide">Read the guide</a></div></div>` });
  }
  // NEEDS THE OWNER'S SEPARATE OK BEFORE IT SHIPS (build/patch-2027-01-07-plan.md, change 4): the ticked box on
  // the Start page gives a new bot the right to read two facts, by putting it in a group. How groups give rights is
  // unchanged. An existing Basics group is used only when it holds exactly those two facts and opens nothing else
  // (no table, wiki page or data source), so the box never gives more than it says and no other bot's rights change.
  async function basicsGroup(W) {
    const want = START_FACTS.map((f) => f.name).sort();
    const [groups, tables, pages, { sources }] = await Promise.all([C.listGroups(W), core.ownerAt(W.org).corpusTables(), C.wikiList(W), C.listSources(W)]);
    const opensMore = (id) => tables.some((t) => t.rights.groups[id]) || pages.some((p) => p.groups.includes(id)) || sources.some((x) => x.grants.some((g) => g.group === id));
    const same = groups.find((g) => g.name === "Basics" && g.facts.join() === want.join() && !opensMore(g.id));
    if (same) return same.id;
    let id = "basics";
    for (let n = 2; groups.some((g) => g.id === id); n++) id = `basics-${n}`;
    return (await C.createGroup(W, { id, name: "Basics", description: "May see your hours and prices.", facts: want })).id;
  }

  async function welcomePage(W, request, shown) {
    const keys = await C.keyInfo(W);
    let body;
    if (shown) {
      body = `<h1>Here's your master API key.</h1>
<div class="card warn"><p><b>Copy it now.</b> Conn shows it once and keeps only its fingerprint. Your old key stopped working, and every other signed-in screen was signed out.</p>
${keyBox("master-key", shown.master_key)}
<p class="dim small">Keep it like a password. Give it only to the AI you put in charge of your fleet. Lost it? Make a new one on the Bots page.</p></div>
${ceoBox(new URL(request.url).origin, shown.master_key)}
<div class="card"><p>Have bots already? <a href="/guide/bring-your-bots">Bring the bots you already have</a>: paste a connect prompt into the chat you already use.</p>
<form method="post" action="/welcome/done"><button class="btn primary" type="submit">I saved it. Take me to the board</button></form></div>`;
    } else if (keys.mode !== "master") {
      body = `<h1>Here's your master API key.</h1>
<p class="lede">${keys.mode === "setup" ? "You signed in with your setup key. Make your own master key now." : "Your account is ready. Make your master key now."} It is the one key that runs your fleet.</p>
<div class="card"><p><b>Before you connect a bot:</b> ${esc(STAY_RUNNING)}</p></div>
<div class="card"><p>Conn makes it and shows it once.${keys.mode === "setup" ? " Your setup key stops working the moment you do." : " Give it only to the AI you put in charge of your fleet."}</p>
<form method="post" action="/keys/master/rotate"><input type="hidden" name="next" value="welcome">
<button class="btn primary" type="submit">Show my master key</button></form>
<p class="dim small">You can generate a new one any time on the Bots page.</p></div>
<form method="post" action="/welcome/done"><button class="btn" type="submit">Not now, go to the board</button></form>`;
    } else {
      body = `<h1>Here's your master API key.</h1>
<div class="card"><p>Your master key ends in <code>${esc(keys.hint)}</code>. It was made ${esc(ago(keys.made_at, now()))}.</p>
<p>Lost it, or think someone saw it? Generate a new one. The old one stops working at once.</p>
<form method="post" action="/keys/master/rotate" data-confirm="Make a new master key? The old one stops working now, and every AI using it must get the new one.">
<input type="hidden" name="next" value="welcome"><button class="btn" type="submit">Generate a new one</button></form>
<div class="row"><form method="post" action="/welcome/done"><button class="btn primary" type="submit">Go to the board</button></form></div></div>`;
    }
    return layout({ title: "Your master key", signedIn: true, w: W, body: `<div class="page">${body}</div>` });
  }

  // Connected apps (OAuth sign-in, migration 0015): every app this account approved, with Revoke.
  async function connectedApps() {
    if (!site?.oauth) return "";
    const apps = await site.oauth.listGrants(account);
    const on = apps.filter((a) => !a.revoked_at), off = apps.filter((a) => a.revoked_at);
    const orgName = new Map((await store.listOrgs()).map((o) => [o.id, o.name]));
    const where = (a) => (a.org ? `${esc(orgName.get(a.org) ?? a.org)} <small class="dim">${esc(a.org)}</small>` : "All organizations");
    const row = (a) => `<tr><td><b>${esc(a.name)}</b><br><small class="dim">back to ${esc(a.redirect_host)} · connected ${esc(ago(a.created_at, now()))}</small></td><td>${where(a)}</td>
<td>${a.last_used_at ? esc(ago(a.last_used_at, now())) : `<span class="dim">not yet</span>`}</td><td>${a.revoked_at ? `<span class="dim">revoked ${esc(ago(a.revoked_at, now()))}</span>`
  : `<form method="post" action="/keys/apps/${a.id}/revoke" data-confirm="Revoke ${esc(a.name)}? Its access stops now. It must sign in again to come back."><button class="btn danger" type="submit">Revoke</button></form>`}</td></tr>`;
    return `<div class="card" id="connected-apps"><h2>Connected apps (${on.length})</h2>
<p class="small">Apps you signed in to from Claude, ChatGPT, Grok or another MCP client. Each works only at /mcp, in the organization you picked. Each can approve facts and business rows your bots suggest. None can approve held results, touch keys or reach the admin.</p>
<table><thead><tr><th>App</th><th>Organization</th><th>Last used</th><th></th></tr></thead><tbody>${on.map(row).join("") || `<tr><td colspan="4" class="dim">None yet. Add this Conn's /mcp address as a connector in your AI app and sign in.</td></tr>`}</tbody></table>
${off.length ? `<details class="inactive"><summary>Revoked (${off.length})</summary><table><tbody>${off.slice(0, 20).map(row).join("")}</tbody></table></details>` : ""}
<p class="dim small">How to connect: <a href="/guide/bring-your-bots#sign-in-connect">sign-in for Claude, ChatGPT and Grok</a>.</p></div>`;
  }

  async function keysPage(W, request, notice = "", shownKey = null) {
    const keys = await C.keyInfo(W);
    const bots = await C.listBots(W);
    // Spend the bots reported (their own numbers, labeled so): today, this week and this month, per bot.
    const spendOf = new Map((await C.spend(W)).bots.map((x) => [x.id, x]));
    const money = (n) => `$${Number(n ?? 0).toFixed(2)}`;
    const spendCell = (b) => {
      const s = spendOf.get(b.id), t = s?.today ?? { tasks: 0, spend_usd: 0, tokens: 0 };
      const capLine = b.capped ? `<span class="bad">capped today</span> <small class="dim">resets at midnight UTC</small><br>` : "";
      return `${capLine}<small>Today ${esc(t.tasks)} task${t.tasks === 1 ? "" : "s"} · ${money(t.spend_usd)} · ${esc(Number(t.tokens).toLocaleString("en-US"))} tokens</small>
<br><small class="dim">week ${money(s?.week?.spend_usd)} · month ${money(s?.month?.spend_usd)} · reported by the bot</small>
<form method="post" action="/keys/bots/${esc(b.id)}/caps" class="row">
<label><small>Tasks a day</small><input name="daily_task_cap" type="number" min="1" max="100000" step="1" value="${b.daily_task_cap ?? ""}" placeholder="no cap" aria-label="Tasks a day for ${esc(b.name)}"></label>
<label><small>Dollars a day</small><input name="daily_spend_usd" type="number" min="0.01" max="100000" step="0.01" value="${b.daily_spend_usd ?? ""}" placeholder="no cap" aria-label="Dollars a day for ${esc(b.name)}"></label>
<button class="btn" type="submit">Save caps</button></form>`;
    };
    const groups = await C.listGroups(W);
    const origin = new URL(request.url).origin;
    // Active: active, silent or waiting to connect. Inactive: revoked or archived, folded away.
    const inactive = (b) => b.status === "revoked" || b.status === "archived";
    const archiveForm = (b) => `<form method="post" action="/keys/bots/${esc(b.id)}/archive" data-confirm="Archive ${esc(b.name)}? Its key stops working, it leaves the board, and its tasks and history are kept."><button class="btn" type="submit">Archive</button></form>`;
    const row = (b) => {
      const state = b.status === "archived" ? `<span class="dim">archived</span>` : b.status === "revoked" ? `<span class="bad">revoked</span>` : b.status === "waiting" ? "waiting to connect" : b.silent ? `<span class="bad">silent</span>` : `<span class="ok">active</span>`;
      let actions;
      if (b.status === "archived") actions = `<form method="post" action="/keys/bots/${esc(b.id)}/restore"><button class="btn" type="submit">Restore</button></form>
<form method="post" action="/keys/bots/${esc(b.id)}/delete" class="row"><input name="confirm" maxlength="80" placeholder="Type ${esc(b.name)}" aria-label="Type ${esc(b.name)} to delete it" required><button class="btn danger" type="submit">Delete</button></form>`;
      else actions = `<form method="post" action="/keys/bots/${esc(b.id)}/code"><button class="btn" type="submit">${b.status === "revoked" ? "Re-issue" : "New code"}</button></form>${b.status === "revoked" ? "" :
        `<form method="post" action="/keys/bots/${esc(b.id)}/revoke" data-confirm="Revoke ${esc(b.name)}'s key now? It is cut off on its next request."><button class="btn danger" type="submit">Revoke</button></form>`}${archiveForm(b)}`;
      const others = (W.orgs ?? []).filter((o) => o.id !== W.org);
      if (others.length && b.status !== "archived") actions += `<form method="post" action="/keys/bots/${esc(b.id)}/move" class="row" data-confirm="Move ${esc(b.name)}? Its waiting tasks go with it; it leaves its groups here."><select name="org" aria-label="Move ${esc(b.name)} to">${others.map((o) => `<option value="${esc(o.id)}">${esc(o.name)}</option>`).join("")}</select><button class="btn" type="submit">Move to org</button></form>`;
      const seen = b.status === "archived" ? `archived ${esc(ago(b.archived_at, now()))}` : `seen ${esc(ago(b.last_seen, now()))}`;
      return `<tr><td><b>${esc(b.name)}</b><br><small class="dim">${esc(b.id)} · ${b.groups.length ? `groups ${tags(b.groups)}` : "in no group, sees no facts"}</small>${b.table_rights === NO_TABLE_RIGHTS && !inactive(b) ? `<br><a class="tag wait" href="/database">${NO_TABLE_RIGHTS}</a>` : ""}</td><td>${state}<br><small class="dim">${seen}</small>${inactive(b) ? "" : `<form method="post" action="/keys/bots/${esc(b.id)}/interval" class="row">${everySelect(b.check_in_every_minutes)}<button class="btn" type="submit">Save</button></form>`}</td><td>${inactive(b) ? "" : spendCell(b)}</td><td><div class="row">${actions}</div></td></tr>`;
    };
    const on = bots.filter((b) => !inactive(b)), off = bots.filter(inactive);
    const rows = on.map(row).join("") || `<tr><td colspan="4" class="dim">No active bots.</td></tr>`;
    const offTable = off.length ? `<details class="inactive"><summary>Inactive (${off.length})</summary>
<p class="dim small">Revoked and archived bots. Archive keeps a bot's tasks and history. Only an archived bot can be deleted: type its name to confirm. Its tasks and the audit trail stay.</p>
<table><thead><tr><th>Bot</th><th>State</th><th>Spend</th><th></th></tr></thead><tbody>${off.map(row).join("")}</tbody></table></details>` : `<p class="dim small">Inactive (0): revoked and archived bots show here.</p>`;
    return layout({ title: "Bots", here: "/keys", signedIn: true, w: W, body: `<div class="page">${notice}
<h1>Bots</h1><p class="lede">One master key runs the fleet. Each bot gets its own key, which you can cut off at any time.</p>
<div class="card"><h2>Your master key</h2>
${keys.mode === "master" ? `<p>Ends in <code>${esc(keys.hint)}</code>. Made ${esc(ago(keys.made_at, now()))}.</p>` : `<p class="bad">${keys.mode === "setup" ? "You are still on your setup key." : "No master key yet. Make one to connect your AI."}</p>`}
<form method="post" action="/keys/master/rotate" data-confirm="Make a new master key? The old one stops working now, and every AI using it must get the new one.">
<input type="hidden" name="next" value="keys"><button class="btn primary" type="submit">${keys.mode === "master" ? "Generate a new one" : "Make my master key"}</button></form>
<p class="dim small">The new key is shown once. The old key and every other signed-in screen stop working at once.</p>
<p class="dim small">Want a CEO bot for one organization only? Make an org command key on <a href="/orgs">All orgs</a>. It works in that organization and nowhere else.</p></div>
${ceoBox(origin, shownKey)}
<div class="card"><h2>Active bots (${on.length})</h2><table><thead><tr><th>Bot</th><th>State</th><th>Spend</th><th></th></tr></thead><tbody>${rows}</tbody></table>
<p class="dim small">Spend is what each bot reported, not what Conn measured. <a href="/spend.csv">Download the spend CSV</a>.</p></div>
<div class="card">${offTable}</div>
${await connectedApps()}
<div class="card"><h2>Make a bot key</h2><form method="post" action="/keys/bots">
<label>Name <small>for example Quote Bot</small><input name="name" maxlength="80" required></label>
<label>Instructions <small>what this bot does, in plain words</small><textarea name="instructions" rows="3" maxlength="20000"></textarea></label>
<label>Check for work <small>how often the bot checks in for instructions. Change it any time.</small>${everySelect(5)}</label>
${groupChecks(groups, [])}
<button class="btn primary" type="submit">Make the key</button></form>
${bringLine}
<p class="dim small">You get a one-time connect code. The bot trades it for its own key, which only the bot ever sees. Connect help: <a href="/guide/3">step 3</a>. Server address: <code>${esc(origin)}</code></p></div></div>` });
  }

  function codePage(W, request, { bot, enroll_code, expires_at }, fromStart = false) {
    const origin = new URL(request.url).origin;
    return layout({ title: "Connect a bot", here: "/keys", signedIn: true, w: W, body: `<div class="page">
<h1>Connect ${esc(bot.name)}</h1>
<div class="card warn"><p><b>Keep it running.</b> ${esc(STAY_RUNNING)} <a href="/guide/3">More</a> · <a href="/keep-running?every=${bot.check_in_every_minutes ?? 5}">Keep a bot running: copy-paste setups</a></p></div>
<div class="card warn"><p><b>One-time connect code.</b> It works once and dies ${esc(new Date(expires_at).toISOString().slice(11, 16))} UTC (30 minutes). Shown on this page only.</p>
${keyBox("code", enroll_code)}</div>
<div class="card"><h2>Easiest: paste this to the bot</h2>${snippet("prompt", botPrompt(origin, enroll_code, bot.name, bot.check_in_every_minutes ?? 5))}
${bringLine}
<h2>Or connect it over MCP</h2><p class="dim small">After it enrolls, its MCP settings look like this, with its own bridge key:</p>${snippet("mcp", botMcp(origin))}
<h2>Or over plain HTTP</h2>${snippet("http", botHttp(origin, enroll_code))}</div>
${bot.id ? `<div class="card"><h2>Then let it teach Conn your business</h2><p>Once it is connected, ask it to suggest facts it already knows: prices, hours, processes, who does what. You approve each one on the <a href="/database">${CORPUS_LABEL}</a> page, or your CEO bot does.</p>
<form method="post" action="/keys/bots/${esc(bot.id)}/teach"><button class="btn" type="submit">Queue a teach-Conn task</button></form>
<p class="dim small">It makes a normal task for ${esc(bot.name)} with the <a href="/guide/bring-your-bots">teach-Conn brief</a>. The bot picks it up when it connects.</p></div>` : ""}
${fromStart ? `<a class="btn primary" href="/start#step-3">Next: change something</a>` : `<a class="btn primary" href="/keys">Back to keys</a>`}</div>` });
  }

  // ---------- data sources: the keys the owner stores, and who may use each one ----------
  // The key is typed once and never shown again: the page shows its last 4 characters only.
  async function sourcesPage(W, request, message = "") {
    const data = await C.listSources(W);
    const groups = await C.listGroups(W);
    const off = data.keys !== "ok";
    const levelName = { none: "No access", read: "Read (GET only)", update: "Update (every method)" };
    const grantForm = (s, g) => {
      const cur = s.grants.find((x) => x.group === g.id)?.level ?? "none";
      return `<form method="post" action="/sources/${esc(s.name)}/grant" class="srcgrant"><span class="gname dim small">${esc(g.name)}</span><input type="hidden" name="group" value="${esc(g.id)}">
<select name="level" aria-label="${esc(g.name)} access to ${esc(s.name)}">${["none", "read", "update"].map((l) => `<option value="${l}"${l === cur ? " selected" : ""}>${levelName[l]}</option>`).join("")}</select><button class="btn small" type="submit">Save</button></form>`;
    };
    const rows = data.sources.map((s) => `<tr><td><b>${esc(s.name)}</b><br><small class="dim">${esc(s.host)} · ${esc(s.auth_style)}${s.auth_style === "bearer" ? "" : " " + esc(s.auth_name)}</small></td>
<td>key ends in <code>${esc(s.key_ends_in)}</code><br><small class="dim">${s.rate_per_minute} calls a minute</small></td>
<td>${groups.length ? groups.map((g) => grantForm(s, g)).join("") : `<span class="dim">No groups yet. <a href="/access">Make one</a> first.</span>`}</td>
<td><form method="post" action="/sources/${esc(s.name)}/rotate" class="srckey"><input type="password" name="secret" maxlength="2000" autocomplete="new-password" placeholder="New key" aria-label="New key for ${esc(s.name)}" required>
<button class="btn" type="submit"${off ? " disabled" : ""}>Replace key</button></form>
<form method="post" action="/sources/${esc(s.name)}/delete" data-confirm="Delete ${esc(s.name)} and its key? Bots that used it are refused from now on."><button class="btn danger" type="submit">Delete</button></form></td></tr>`).join("")
      || `<tr><td colspan="4" class="dim">No data sources yet. Store a key below.</td></tr>`;
    return layout({ title: "Data sources", here: "/sources", signedIn: true, w: W, body: `<div class="page wide">${note(message)}
<h1>Data sources</h1><p class="lede">Store an API key once. Bots in a group you allow call that API through Conn, and never see the key. Rotate the key here and every bot keeps working.</p>
${off ? `<div class="banner"><b>Off.</b> ${esc(data.note)}</div>` : `<p class="dim small">${esc(data.note)}</p>`}
<div class="card"><table><thead><tr><th>Source</th><th>Key</th><th>Groups and access</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
<div class="card" id="new"><h2>Store a key</h2><form method="post" action="/sources" autocomplete="off">
<label>Name <small>lower case, for example quotes-api</small><input name="name" maxlength="40" required></label>
<label>Base address <small>https, the API's base, for example https://api.example.com/v1</small><input name="base_url" maxlength="300" required></label>
<label>How the key is sent<select name="auth_style"><option value="bearer">Bearer token, in the Authorization header</option><option value="header">In a header with its own name</option><option value="query">In a query parameter</option></select></label>
<label>Header or parameter name <small>only for the last two</small><input name="auth_name" maxlength="64"></label>
<label>Key <small>stored encrypted; afterwards only its last 4 characters show</small><input type="password" name="secret" maxlength="2000" autocomplete="new-password" required></label>
<label>Calls a minute <small>across every bot, default 60</small><input name="rate_per_minute" type="number" min="1" max="600" placeholder="60"></label>
<button class="btn primary" type="submit"${off ? " disabled" : ""}>Store the key</button></form>
<p class="dim small">${esc(DATA_KEY_RULE)}</p>
<p class="dim small">Your AI can do the same over MCP: conn_sources_list, conn_source_create, conn_source_rotate, conn_source_grant, conn_source_delete. A bot calls with conn_source_call.</p></div></div>` });
  }

  // The copy-paste setups that keep a bot checking in. Linked from the connect code page.
  function keepRunningPage(W, request) {
    const url = new URL(request.url), origin = url.origin;
    // ?every=N (from the connect page: the bot's own check-in time). Default 5 minutes.
    const every = [1, 5, 15, 30, 60].includes(Number(url.searchParams.get("every"))) ? Number(url.searchParams.get("every")) : 5;
    const loopEvery = every === 60 ? "1h" : `${every}m`;
    const grokTask = `Every ${everyLabel(every)}, check in with Conn and work the queue.
Server: ${origin}
Send my bot key as the header Authorization: Bearer <bot key>. Never print the key or post it anywhere.
1. POST ${origin}/check-in. Note waiting_tasks in the answer.
2. If waiting_tasks is 0, stop until the next run.
3. Otherwise POST ${origin}/tasks/claim and keep the claim_id. Read the task, its brief and its playbook, then do the work.
4. For work that takes a while, POST ${origin}/tasks/<id>/progress with claim_id and a short note.
5. Report with POST ${origin}/tasks/<id>/result: claim_id, result, and proof (what you did and where to check it). A result with no proof waits for the owner.
6. Do one task per run, then stop.`;
    const loop = `/loop ${loopEvery} Check in with Conn at ${origin}. Use my bot key from the environment variable CONN_BOT_KEY, sent as Authorization: Bearer, and never print it. POST /check-in. If waiting_tasks is above 0, POST /tasks/claim, do the task following its brief and playbook, then POST /tasks/<id>/result with claim_id, result and proof.`;
    const script = `CONN_URL=${origin} CONN_BOT_KEY=<your bot key> CONN_TASK_COMMAND='["node","do-task.mjs"]' node scripts/keep-running.mjs`;
    return layout({ title: "Keep a bot running", here: "/keys", signedIn: true, w: W, body: `<div class="page">
<h1>Keep a bot running</h1>
<p class="lede">A bot does work only while something checks in for it. Pick one setup below. Each one checks in every few minutes, claims a waiting task and reports the result.</p>
<div class="card warn"><p><b>Stay running.</b> ${esc(STAY_RUNNING)}</p></div>
<div class="card"><h2>A Grok scheduled task</h2><p class="dim small">In Grok, create a scheduled task every ${everyLabel(every)} (the check-in time you chose for the bot), and paste this as its prompt. Grok's scheduler keeps the bot awake between runs.</p>${snippet("kr-grok", grokTask)}</div>
<div class="card"><h2>Claude Code with /loop</h2><p class="dim small">In a Claude Code session that stays open, paste this. Set CONN_BOT_KEY in that session's environment first.</p>${snippet("kr-loop", loop)}</div>
<div class="card"><h2>A small script on your machine</h2><p class="dim small">scripts/keep-running.mjs (in the Conn repo, server/scripts) checks in, claims a task, runs one local command for it and reports the result. The command gets the task as JSON on its input and prints the result. Exit code 0 means done; anything else means failed. The key is read from the environment and never printed.</p>${snippet("kr-script", script)}
<p class="dim small">CONN_TASK_COMMAND is a JSON list: the program, then its arguments. It runs without a shell.</p></div>
<a class="btn" href="/keys">Back to keys</a></div>` });
  }

  // ---------- groups (roles) ----------
  // Known facts: approved ones, plus any name a group already holds.
  async function knownFacts(W, groups) {
    const names = new Set((await store.forOrg(W.org).listFacts()).map((f) => f.name));
    for (const g of groups) for (const f of g.facts) names.add(f);
    return [...names].sort();
  }
  async function groupsPage(W, request, message = "") {
    const groups = await C.listGroups(W);
    const names = await knownFacts(W, groups);
    const rows = groups.map((g) => `<tr><td><b>${esc(g.name)}</b><br><small class="dim">${esc(g.id)}${g.description ? " · " + esc(g.description) : ""}</small></td>
<td>${g.facts.length ? tags(g.facts) : `<span class="dim">no facts</span>`}</td><td>${g.members.length ? tags(g.members) : `<span class="dim">no bots</span>`}</td>
<td><a class="btn" href="/access/${esc(g.id)}">Edit</a></td></tr>`).join("") || `<tr><td colspan="4" class="dim">No groups yet. Make one below.</td></tr>`;
    return layout({ title: "Groups", here: "/access", signedIn: true, w: W, body: `<div class="page wide">${note(message)}
<h1>Groups</h1><p class="lede">A group is a role, like Front desk or Bookkeeping. It holds the facts its bots may see. A bot can be in several groups and sees every fact any of them holds. Changes apply on each bot's next request.</p>
<div class="card"><table><thead><tr><th>Group</th><th>Facts</th><th>Bots</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
<div class="card" id="new"><h2>Make a group</h2><form method="post" action="/access">
<label>Name <small>for example Front desk</small><input name="name" maxlength="80" required></label>
<label>Description <small>optional, what this role is for</small><input name="description" maxlength="500"></label>
${factChecks(names, [])}<button class="btn primary" type="submit">Make the group</button></form>
<p class="dim small">Your AI can do the same over MCP: conn_group_create, conn_group_update, conn_bot_set_groups.</p></div></div>` });
  }
  async function groupEditPage(W, request, id, message = "") {
    const groups = await C.listGroups(W);
    const g = groups.find((x) => x.id === id);
    if (!g) return null;
    const bots = (await C.listBots(W)).filter((b) => b.status !== "revoked" && b.status !== "archived");
    const memberChecks = `<fieldset class="checks"><legend>Bots in this group</legend>${bots.map((b) => `<label><input type="checkbox" name="members" value="${esc(b.id)}"${g.members.includes(b.id) ? " checked" : ""}><span>${esc(b.name)}<br><small class="dim">${esc(b.id)}</small></span></label>`).join("") || `<p class="dim">No bots yet.</p>`}</fieldset>`;
    return layout({ title: `Group: ${g.name}`, here: "/access", signedIn: true, w: W, body: `<div class="page">${note(message)}
<h1>${esc(g.name)}</h1><p class="lede">Group <code>${esc(g.id)}</code>. Saving applies on each bot's next request.</p>
<div class="card"><form method="post" action="/access/${esc(g.id)}">
<label>Name<input name="name" value="${esc(g.name)}" maxlength="80" required></label>
<label>Description<input name="description" value="${esc(g.description)}" maxlength="500"></label>
${factChecks(await knownFacts(W, groups), g.facts)}${memberChecks}
<button class="btn primary" type="submit">Save the group</button></form></div>
<div class="card"><h2>Delete this group</h2>${g.members.length ? `<p>${g.members.length} bot${g.members.length === 1 ? " is" : "s are"} in it. They lose its facts on their next request.</p>` : ""}
<form method="post" action="/access/${esc(g.id)}/delete" data-confirm="Delete ${esc(g.name)}?">${g.members.length ? `<input type="hidden" name="force" value="1">` : ""}
<button class="btn danger" type="submit">Delete the group</button></form></div>
<a class="btn" href="/access">Back to groups</a></div>` });
  }

  // ---------- the database: everything Conn holds ----------
  async function databasePage(W, request, via, notice = "") {
    const u = new URL(request.url).searchParams;
    const qtext = (u.get("q") ?? "").trim().toLowerCase().slice(0, 100), group = u.get("group") ?? "", status = u.get("status") ?? "all";
    const { counts } = await C.dbSummary(W);
    let data;
    try { data = await core.ownerAt(W.org).factData({ group: group || undefined, status: ["all", "approved", "suggested"].includes(status) ? status : "all" }); }
    catch { data = await core.ownerAt(W.org).factData({}); }
    const hit = (x) => !qtext || [x.name, x.value, x.source ?? "", x.from ?? ""].some((v) => String(v).toLowerCase().includes(qtext));
    const facts = data.facts.filter(hit), suggested = data.suggested.filter(hit);
    const canApprove = via === "p";
    const tile = (n, label) => `<div class="tile"><b>${esc(n)}</b><span>${esc(label)}</span></div>`;
    const opt = (v, label, cur) => `<option value="${esc(v)}"${v === cur ? " selected" : ""}>${esc(label)}</option>`;
    const factRows = facts.map((f) => `<tr><td><b>${esc(f.name)}</b><br><span class="tag ok">approved</span> <small class="dim">${esc(f.sensitivity)}</small></td>
<td class="val">${esc(preview(f.value))}${canApprove ? `<details class="inactive"><summary>Edit</summary>${factForm("edit", factBox(f, f.value), "Save")}</details>` : ""}</td><td>${f.groups.length ? tags(f.groups) : `<span class="dim">no group</span>`}</td><td><small>${esc(f.source)}</small></td>
<td><small>${esc(ago(f.updated_at, now()))}<br>version ${esc(f.changed_in)}</small></td>
<td>${canApprove ? `<form method="post" action="/database/facts/${esc(f.name)}/delete" data-confirm="Delete ${esc(f.name)}? Bots stop seeing it on their next request."><button class="btn danger" type="submit">Delete</button></form>` : ""}</td></tr>`).join("")
      || `<tr><td colspan="6" class="dim">No facts match.</td></tr>`;
    const sugRows = suggested.map((s) => `<tr><td><b>${esc(s.name)}</b><br><span class="tag wait">suggested</span></td><td class="val">${esc(preview(s.value))}</td>
<td><small>${esc(s.source || "no source given")}<br>from ${esc(s.from)}</small></td><td><small>${esc(ago(s.created_at, now()))}</small></td>
<td>${canApprove ? `<div class="row"><form method="post" action="/database/suggestions/${esc(s.id)}/approve"><button class="btn primary" type="submit">Approve</button></form>
<form method="post" action="/database/suggestions/${esc(s.id)}/reject"><button class="btn" type="submit">Reject</button></form></div>` : ""}</td></tr>`).join("")
      || `<tr><td colspan="5" class="dim">Nothing waiting.</td></tr>`;
    // Add a fact, the two suggested ones first while they are missing. Password sign-in only, like approving.
    const suggest = (await core.ownerAt(W.org).startState()).missing;
    const addFacts = !canApprove ? `<p class="dim small">${FACT_PASSWORD}</p>` : `<h2>Add a fact</h2><p class="dim small">A bot sees a fact only when one of its <a href="/access">groups</a> holds it. No passwords, keys, card or bank numbers.</p>
${suggest.map((f) => factForm("add", factBox(f), `Save ${f.word}`)).join("")}
<details class="inactive"${suggest.length ? "" : " open"}><summary>${suggest.length ? "Add another fact" : "A new fact"}</summary>${factForm("add", `<label>Name <small>for example service area</small><input name="name" maxlength="64" required></label><label>Value<textarea name="value" rows="3" maxlength="5000" required></textarea></label>`, "Save")}</details>`;
    // Spend the bots reported: the organization and each bot, today, this week and this month, with the CSV.
    const sp = await C.spend(W), usd = (n) => `$${Number(n ?? 0).toFixed(2)}`;
    const spendRow = (name, x) => `<tr><td><b>${esc(name)}</b></td>${["today", "week", "month"].map((k) => `<td>${usd(x[k].spend_usd)}<br><small class="dim">${esc(x[k].tasks)} task${x[k].tasks === 1 ? "" : "s"} · ${esc(Number(x[k].tokens).toLocaleString("en-US"))} tokens</small></td>`).join("")}</tr>`;
    const spendCard = `<div class="card"><h2>Spend</h2><p class="dim small">What each bot reported spending, not what Conn measured. Days are UTC; the week starts on Monday.</p>
<table><thead><tr><th>Who</th><th>Today</th><th>This week</th><th>This month</th></tr></thead><tbody>${spendRow("All bots", sp.org)}${sp.bots.map((b) => spendRow(b.name, b)).join("")}</tbody></table>
<p><a class="btn" href="/spend.csv">Download the spend CSV</a></p></div>`;
    const own = core.ownerAt(W.org), list = await C.corpusList(W), waiting = await own.corpusWaiting();
    const names = new Map(data.groups.map((g) => [g.id, g.name]));
    const open = list.filter((t) => !t.hidden), hidden = list.filter((t) => t.hidden);
    const tableRows = open.map((t) => `<tr><td><a href="${tableHref(t)}"><b>${esc(t.name)}</b></a><br><small class="dim">${esc(t.description)}</small></td><td>${esc(t.rows)}</td><td>${t.waiting ? `<span class="tag wait">${esc(t.waiting)} waiting</span>` : ""}</td>
<td>${t.id === "facts" ? `<small class="dim">each fact, by its groups</small>` : tableReaders(t, names)}</td></tr>`).join("");
    return layout({ title: CORPUS_LABEL, here: "/database", signedIn: true, w: W, body: `<div class="page wide corpus">${notice}
<h1>${CORPUS_LABEL}</h1><p class="lede">Everything Conn holds for your business: your tables and your facts. You choose what bots may do in each table. A row or fact that needs your OK waits here, and no bot sees it until it is approved. Your CEO bot can also set up tables, add rows, and approve suggested rows and facts for you. Deleting a row, letting bots act straight in, and opening a personal table to bots always wait for you.</p>
<div class="card"><h2>Your tables</h2><table><thead><tr><th>Table</th><th>Rows</th><th></th><th>Bots that read it</th></tr></thead><tbody>${tableRows}</tbody></table>
<div class="row"><a class="btn" href="/database/tables/new">Add a table</a></div>
${hidden.length ? `<details class="inactive"><summary>Hidden tables (${hidden.length})</summary><ul>${hidden.map((t) => `<li><a href="${tableHref(t)}">${esc(t.name)}</a> <small class="dim">${esc(t.rows)} row${t.rows === 1 ? "" : "s"}, kept</small></li>`).join("")}</ul></details>` : ""}</div>
${requestsCard(await own.corpusWaitingRequests(), canApprove, names)}
${waiting.length ? waitingRowsCard(waiting, canApprove, await wikiTitles(W)) : ""}
<div class="tiles">${tile(counts.facts, "facts")}${tile(counts.suggestions_waiting, "waiting for you")}${tile(counts.bots, "bots")}${tile(counts.groups, "groups")}
${tile(counts.tasks, "tasks")}${tile(counts.playbooks, "playbooks")}${tile(counts.widgets, "board widgets")}${tile(counts.events, "log entries")}</div>
<div class="card"><form method="get" action="/database" class="filters">
<label>Search <small>name, value or source</small><input name="q" value="${esc(qtext)}" maxlength="100"></label>
<label>Group<select name="group">${opt("", "Any group", group)}${data.groups.map((g) => opt(g.id, g.name, group)).join("")}</select></label>
<label>Status<select name="status">${opt("all", "All", status)}${opt("approved", "Approved", status)}${opt("suggested", "Suggested", status)}</select></label>
<button class="btn" type="submit">Filter</button></form></div>
${status !== "approved" ? `<div class="card"><h2>Facts waiting for your review (${suggested.length})</h2>
${canApprove ? "" : `<p class="dim small">To approve or reject here, sign in with your username and password. Your CEO bot can also do it over MCP or HTTP.</p>`}
<table><thead><tr><th>Fact</th><th>Value</th><th>Source</th><th>Suggested</th><th></th></tr></thead><tbody>${sugRows}</tbody></table></div>` : ""}
${status !== "suggested" ? `<div class="card" id="facts"><h2>Facts (${facts.length})</h2>
<table><thead><tr><th>Fact</th><th>Value</th><th>Groups that see it</th><th>Source</th><th>Last changed</th><th></th></tr></thead><tbody>${factRows}</tbody></table>
${addFacts}</div>` : ""}
${spendCard}
<p class="dim small">Your AI reads this over MCP with conn_corpus_read, conn_facts_list, conn_db_summary and conn_spend_read. Your CEO bot sets up tables with conn_corpus_table_save and fills them with conn_corpus_row_save. Other bots go as far as the rights you set on each table, and suggest facts with conn_suggest_fact. Your CEO bot can approve what they suggest with conn_corpus_approve and conn_facts_approve.</p></div>` });
  }

  // ---------- the corpus (migration 0017): the business tables ----------
  // Reading is for any signed-in session. On the web every change, and every yes, needs the password sign-in (via "p").
  // A CEO bot changes tables and rows over HTTP and MCP instead (http.mjs, mcp.mjs), approving suggested rows included.
  const NEED_PASSWORD = "Sign in with your username and password to change tables or approve rows on this page.";
  const tableHref = (t) => (t.id === "facts" ? "/database#facts" : `/database/tables/${esc(t.id)}`);
  const wikiTitles = async (W) => new Map((await C.wikiList(W)).map((p) => [p.slug, p.title]));
  const wikiLinks = (slugs, titles) => slugs.filter((s) => titles.has(s)).map((s) => `<a href="/wiki/${esc(s)}">${esc(titles.get(s))}</a>`).join("<br>");
  const tableTabs = (list, here) => `<ul class="steps">${[{ id: "", name: "All tables" }, ...list.filter((t) => !t.hidden || t.id === here)].map((t) => `<li><a href="${t.id ? tableHref(t) : "/database"}"${t.id === here ? ' aria-current="page"' : ""}>${esc(t.name)}</a></li>`).join("")}</ul>`;
  // Suggested rows. A change shows the value now and the new one. from: the table page it is on, to come back to.
  // What the CEO bot asked for that only the owner allows (migration 0019): exactly what would happen, then yes or no.
  const RIGHT_NOW = (v) => (v === true ? "yes" : v === false || v === "no" ? "no" : v === "approval" ? "with an OK" : "yes, straight in");
  function requestsCard(list, canApprove, names, from = "") {
    if (!list.length) return "";
    const back = from ? `<input type="hidden" name="from" value="${esc(from)}">` : "";
    const what = (r) => r.kind === "delete_row"
      ? `<b>Delete this row for good</b><br>${r.now ? r.columns.filter((c) => r.now[c.id]).map((c) => `<b>${esc(c.name)}</b>: <s class="dim">${esc(r.now[c.id])}</s>`).join("<br>") : `<i class="dim">The row is already gone.</i>`}`
      : `<b>Change what bots may do</b><br>${r.changes.map((d) => `${esc(d.who === "all_bots" ? "All bots" : names.get(d.who) ?? d.who)}, ${esc(d.right)}: <s class="dim">${RIGHT_NOW(d.from)}</s> &rarr; <b>${RIGHT_NOW(d.to)}</b>`).join("<br>")}`;
    return `<div class="card warn" id="requests"><h2>Your CEO bot asks for your OK (${list.length})</h2>
<p class="dim small">Nothing here happens until you approve it. Only you can, signed in with your username and password. No key can.</p>
<table><thead><tr><th>Table</th><th>What would happen</th><th></th></tr></thead><tbody>${list.map((r) => `<tr><td><b>${esc(r.table_name)}</b>${r.personal ? `<br><span class="tag">personal</span>` : ""}</td>
<td class="val">${what(r)}${r.stale ? `<br><small class="bad">${r.kind === "delete_row" ? "This row" : "This table"} changed after it was asked, so it cannot be approved. Reject it.</small>` : ""}<br><small class="dim">${r.source ? `Why: ${esc(r.source)}<br>` : ""}Asked by ${esc(r.from)}, ${esc(ago(r.created_at, now()))}</small></td>
<td>${canApprove ? `<div class="row">${r.stale ? "" : `<form method="post" action="/database/requests/${esc(r.request_id)}/approve">${back}<button class="btn primary" type="submit">Approve</button></form>`}
<form method="post" action="/database/requests/${esc(r.request_id)}/reject">${back}<button class="btn" type="submit">Reject</button></form></div>` : ""}</td></tr>`).join("")}</tbody></table></div>`;
  }
  function waitingRowsCard(list, canApprove, titles, from = "") {
    const back = from ? `<input type="hidden" name="from" value="${esc(from)}">` : "";
    const what = (s) => s.columns.filter((c) => s.values[c.id] !== undefined).map((c) => {
      const was = s.now?.[c.id], v = s.values[c.id];
      return `<b>${esc(c.name)}</b>: ${s.change ? `${was ? `<s class="dim">${esc(was)}</s>` : `<i class="dim">empty</i>`} &rarr; ${v ? esc(v) : `<i>cleared</i>`}` : esc(v)}`;
    }).join("<br>") + (s.wiki.length ? `<br><b>Wiki</b>: ${wikiLinks(s.wiki, titles)}` : "");
    const goes = (s) => s.columns.filter((c) => s.now?.[c.id]).map((c) => `<b>${esc(c.name)}</b>: <s class="dim">${esc(s.now[c.id])}</s>`).join("<br>");
    const label = (s) => { const first = s.columns.find((c) => s.now?.[c.id]); return first ? s.now[first.id] : `row ${s.row_id}`; };
    return `<div class="card warn"><h2>Rows waiting for your review (${list.length})</h2>
${canApprove ? "" : `<p class="dim small">To approve or reject here, sign in with your username and password. Your CEO bot can also do it over MCP or HTTP.</p>`}
<table><thead><tr><th>Table</th><th>Suggested row</th><th>Source</th><th></th></tr></thead><tbody>${list.slice(0, 100).map((s) => `<tr><td><b>${esc(s.table_name)}</b>${s.table_hidden ? ` <span class="tag">hidden</span>` : ""}<br><span class="tag wait">${s.delete ? "delete" : s.change ? "change" : "new"}</span></td>
<td class="val">${s.delete ? `<small class="dim">Delete this row for good</small><br>${goes(s)}` : `${s.change ? `<small class="dim">Change to ${esc(preview(label(s), 60))}</small><br>` : ""}${what(s)}`}</td><td><small>${esc(s.source || "no source given")}<br>from ${esc(s.from)}, ${esc(ago(s.created_at, now()))}</small></td>
<td>${canApprove ? `<div class="row"><form method="post" action="/database/rows/${esc(s.id)}/approve">${back}<button class="btn primary" type="submit">Approve</button></form>
<form method="post" action="/database/rows/${esc(s.id)}/reject">${back}<button class="btn" type="submit">Reject</button></form></div>` : ""}</td></tr>`).join("")}</tbody></table>${list.length > 100 ? `<p class="dim small">The oldest 100 are shown.</p>` : ""}</div>`;
  }
  const cellField = (c, v = "") => `<label>${esc(c.name)}${/notes|description/.test(c.id) || /\n/.test(v) || v.length > 80
    ? `<textarea name="v_${esc(c.id)}" rows="3" maxlength="${CORPUS_LIMITS.cell}">${esc(v)}</textarea>` : `<input name="v_${esc(c.id)}" value="${esc(v)}" maxlength="${CORPUS_LIMITS.cell}">`}</label>`;
  const wikiPicks = (titles, mine) => !titles.size ? "" : `<fieldset><legend>Wiki pages to link <small class="dim">optional, up to ${CORPUS_LIMITS.wiki}</small></legend><div class="pick">${[...titles].map(([s, t]) => `<label class="check"><input type="checkbox" name="wiki" value="${esc(s)}"${mine.includes(s) ? " checked" : ""}> ${esc(t)}</label>`).join("")}</div></fieldset>`;
  // The rights grid: groups down, what they may do across. On a phone each group is a small block of its own.
  // Fields are read:<group>, add:<group>, change:<group> and delete:<group>; * stands for all bots.
  const RIGHT_WORDS = [["no", "No"], ["approval", "With my OK"], ["direct", "Yes"]];
  function rightsGrid(W, groups, rights) {
    const line = (id, name, r) => `<tr><th scope="row">${esc(name)}</th><td><label class="check"><input type="checkbox" name="read:${esc(id)}" value="1" aria-label="${esc(name)}: read"${r?.read ? " checked" : ""}> <span class="rl">Read</span></label></td>${["add", "change", "delete"].map((a) =>
      `<td><label><span class="rl">${a[0].toUpperCase()}${a.slice(1)}</span><select name="${a}:${esc(id)}" aria-label="${esc(name)}: ${a}">${RIGHT_WORDS.map(([v, l]) => `<option value="${v}"${(r?.[a] ?? "no") === v ? " selected" : ""}>${l}</option>`).join("")}</select></label></td>`).join("")}</tr>`;
    return `<fieldset><legend>What bots may do</legend><p class="dim small">With my OK: it waits on this page until you or your CEO bot approves it. Yes: it counts at once. A bot in more than one group gets the most any of them allows.</p>
<table class="rights"><thead><tr><th>Bots</th><th>Read</th><th>Add</th><th>Change</th><th>Delete</th></tr></thead><tbody>${line("*", `All bots in ${W.orgName}`, rights?.all_bots)}${groups.map((g) => line(g.id, g.name, rights?.groups?.[g.id])).join("")}</tbody></table>
${groups.length ? "" : `<p class="dim small">No groups yet. <a href="/access">Make one</a> to give some bots more than others.</p>`}</fieldset>`;
  }
  // The grid as sent. A group that was not on the form stays as it is.
  function rightsFrom(f) {
    const out = { groups: {} };
    for (const k of f.keys()) if (k.startsWith("add:")) {
      const id = k.slice(4), r = { read: f.get(`read:${id}`) === "1", ...Object.fromEntries(["add", "change", "delete"].map((a) => [a, String(f.get(`${a}:${id}`) ?? "no")])) };
      if (id === "*") out.all_bots = r; else out.groups[id] = r;
    }
    return out;
  }
  // Who reads a table, as tags. The rights grid holds the rest.
  const tableReaders = (t, names) => sharedWith({ all_bots: t.rights.all_bots.read, groups: Object.keys(t.rights.groups).filter((g) => t.rights.groups[g].read) }, names);
  const personalBox = (on) => `<input type="hidden" name="personal_sent" value="1"><label class="check"><input type="checkbox" name="personal" value="1"${on ? " checked" : ""}> Holds personal details <small class="dim">your CEO bot must ask you before any bot gets rights here</small></label>`;
  const NO_SECRETS = `<p class="dim small">Never put passwords, keys, card or bank numbers here.</p>`;

  async function corpusTablePage(W, request, via, id, message = "", v = null) {
    const u = new URL(request.url).searchParams, own = core.ownerAt(W.org), canEdit = via === "p";
    const q = (u.get("q") ?? "").trim().slice(0, 100), after = /^\d{1,15}$/.test(u.get("after") ?? "") ? u.get("after") : "";
    const [t, list, groups, titles] = await Promise.all([C.corpusRead(W, id, { q, after, limit: 100 }), C.corpusList(W), C.listGroups(W), wikiTitles(W)]);
    const names = new Map(groups.map((g) => [g.id, g.name])), columns = t.columns.filter((c) => !c.hidden);
    const waiting = t.waiting.length ? await own.corpusWaiting(t.id) : [];
    const rows = t.rows.map((r) => `<tr>${columns.map((c) => `<td class="val">${esc(preview(r.values[c.id] ?? "", 200))}</td>`).join("")}<td>${wikiLinks(r.wiki, titles)}</td>
<td>${canEdit ? `<a class="btn small" href="/database/tables/${esc(t.id)}/rows/${r.row_id}">Edit</a>` : ""}</td></tr>`).join("");
    const cv = (c) => v?.columns?.find((x) => x.id === c.id) ?? c;
    const more = t.next_after ? `<p><a class="btn" href="/database/tables/${esc(t.id)}?${esc(new URLSearchParams({ ...(q ? { q } : {}), after: String(t.next_after) }))}">Next rows</a></p>` : "";
    return layout({ title: t.name, here: "/database", signedIn: true, w: W, body: `<div class="page wide corpus">${note(message)}
${tableTabs(list, t.id)}
<h1>${esc(t.name)} <small class="dim">${esc(W.orgName)}</small></h1><p class="lede">${esc(t.description)}</p>
<p class="small dim">Read by: ${t.hidden ? `<span class="tag">hidden: no bots</span>` : tableReaders(t, names)}${t.personal ? ` <span class="tag">personal</span>` : ""}</p>
${t.hidden ? `<div class="card warn"><p>This table is hidden. Its rows are kept, and no bot reads it.</p>${canEdit ? `<form method="post" action="/database/tables/${esc(t.id)}/show"><button class="btn primary" type="submit">Show it again</button></form>` : ""}</div>` : ""}
${requestsCard(await own.corpusWaitingRequests(t.id), canEdit, names, t.id)}
${waiting.length ? waitingRowsCard(waiting, canEdit, titles, t.id) : ""}
<div class="card"><form method="get" action="/database/tables/${esc(t.id)}" class="filters"><label>Search<input name="q" value="${esc(q)}" maxlength="100"></label><button class="btn" type="submit">Search</button></form>
${rows ? `<table><thead><tr>${columns.map((c) => `<th>${esc(c.name)}</th>`).join("")}<th>Wiki</th><th></th></tr></thead><tbody>${rows}</tbody></table><p class="dim small">${esc(t.total)} row${t.total === 1 ? "" : "s"}${q ? " match" : ""}.</p>${more}`
  : `<p class="empty">${q ? "No rows match." : `No rows yet.${canEdit ? " Add one below, or let a bot add some: set its rights under Change this table." : ""}`}</p>`}</div>
${canEdit ? `<details class="card"${v?.row ? " open" : ""}><summary>Add a row</summary><form method="post" action="/database/tables/${esc(t.id)}/rows">
${columns.map((c) => cellField(c, v?.row?.[c.id] ?? "")).join("")}${wikiPicks(titles, v?.wiki ?? [])}${NO_SECRETS}<button class="btn primary" type="submit">Add the row</button></form></details>
<details class="card"${v?.columns ? " open" : ""}><summary>Change this table</summary><form method="post" action="/database/tables/${esc(t.id)}">
<input type="hidden" name="base_version" value="${esc(v?.base_version ?? t.version)}">
<label>Name<input name="name" required maxlength="${CORPUS_LIMITS.name}" value="${esc(v?.columns ? v.name : t.name)}"></label>
<label>What it is for <small>optional</small><input name="description" maxlength="${CORPUS_LIMITS.description}" value="${esc(v?.columns ? v.description : t.description)}"></label>
<fieldset><legend>Columns</legend><p class="dim small">Rename a column, or untick Show to hide it. Hiding keeps what is in it.</p>
${t.columns.map((c) => `<div class="colrow"><label><input name="c_${esc(c.id)}" aria-label="Column name" maxlength="${CORPUS_LIMITS.name}" value="${esc(cv(c).name)}"></label><label class="check"><input type="checkbox" name="s_${esc(c.id)}" value="1"${cv(c).hidden ? "" : " checked"}> Show</label></div>`).join("")}
<label>Add columns <small>one on each line</small><textarea name="add_columns" rows="2">${esc(v?.add ?? "")}</textarea></label></fieldset>
${personalBox(v?.columns ? v.personal : t.personal)}
${rightsGrid(W, groups, v?.columns ? v.rights : t.rights)}
<button class="btn primary" type="submit">Save the table</button></form>
${t.hidden ? "" : `<form method="post" action="/database/tables/${esc(t.id)}/hide" data-confirm="Hide ${esc(t.name)}? Its rows are kept, and bots stop seeing it."><div class="row"><button class="btn" type="submit">Hide this table</button></div></form>`}</details>`
  : `<p class="dim small">To add rows or change this table, sign in with your username and password.</p>`}
<p class="dim small">Bots read it at GET /corpus/${esc(t.id)} or with conn_corpus_read.</p></div>` });
  }
  async function corpusRowPage(W, id, rowId, message = "", v = null) {
    const own = core.ownerAt(W.org), t = (await own.corpusTables()).find((x) => x.id === id), r = await own.corpusRow(id, rowId), titles = await wikiTitles(W);
    const at = `/database/tables/${esc(t.id)}`;
    return layout({ title: `Edit a row in ${t.name}`, here: "/database", signedIn: true, w: W, body: `<div class="page corpus">
<p class="small"><a href="/database">${CORPUS_LABEL}</a> · <a href="${at}">${esc(t.name)}</a></p><h1>Edit row</h1>${note(message)}
<div class="card"><form method="post" action="${at}/rows/${r.id}"><input type="hidden" name="base_version" value="${esc(v?.base_version ?? r.version)}">
${t.columns.filter((c) => !c.hidden).map((c) => cellField(c, v ? v.row[c.id] ?? "" : r.vals[c.id] ?? "")).join("")}${wikiPicks(titles, v?.wiki ?? r.wiki)}${NO_SECRETS}
<button class="btn primary" type="submit">Save</button></form></div>
<form method="post" action="${at}/rows/${r.id}/delete" data-confirm="Delete this row for good? Bots stop seeing it."><button class="btn danger" type="submit">Delete this row</button></form>
<p class="dim small">Added by ${esc(r.created_by)} ${esc(when(r.created_at))}. Changed by ${esc(r.updated_by)} ${esc(when(r.updated_at))}.</p></div>` });
  }
  async function corpusNewPage(W, via, message = "", v = {}) {
    const groups = await C.listGroups(W);
    return layout({ title: "Add a table", here: "/database", signedIn: true, w: W, body: `<div class="page corpus"><p class="small"><a href="/database">${CORPUS_LABEL}</a></p>
<h1>Add a table</h1><p class="lede">For anything else you keep a list of, such as equipment, jobs or permits.</p>${note(message)}
${via === "p" ? `<div class="card"><form method="post" action="/database/tables/new"><label>Name<input name="name" required maxlength="${CORPUS_LIMITS.name}" value="${esc(v.name ?? "")}"></label>
<label>What it is for <small>optional</small><input name="description" maxlength="${CORPUS_LIMITS.description}" value="${esc(v.description ?? "")}"></label>
<label>Columns <small>one on each line</small><textarea name="add_columns" rows="5" required>${esc(v.add ?? "Name\nNotes")}</textarea></label>
${personalBox(v.personal)}${rightsGrid(W, groups, v.rights)}<button class="btn primary" type="submit">Add the table</button></form></div>` : `<p class="dim">${NEED_PASSWORD}</p>`}</div>` });
  }
  // Every form of the business tables. from: the table page to come back to.
  async function corpusPost(W, request, via, path, f) {
    const own = core.ownerAt(W.org), str = (k, max) => String(f.get(k) ?? "").slice(0, max).replace(/\r\n/g, "\n");
    const from = /^[a-z0-9-]{1,60}$/.test(str("from", 60)) ? str("from", 60) : "";
    const home = async (message, status) => page(await databasePage(W, request, via, note(message)), status);
    if (via !== "p") return home(NEED_PASSWORD, 403);
    const s = /^\/database\/(?:rows|requests)\/(\d+)\/(approve|reject)$/.exec(path), asked = path.startsWith("/database/requests/");
    const m = /^\/database\/tables\/([a-z0-9-]+)(?:\/(hide|show|rows)(?:\/(\d+)(\/delete)?)?)?$/.exec(path);
    const add = str("add_columns", 4000), lines = add.split("\n").map((x) => x.trim()).filter(Boolean);
    const table = { name: str("name", CORPUS_LIMITS.name), description: str("description", CORPUS_LIMITS.description), rights: rightsFrom(f), base_version: str("base_version", 20), ...(f.has("personal_sent") ? { personal: f.get("personal") === "1" } : {}) };
    const row = { row: Object.fromEntries([...f.entries()].filter(([k]) => k.startsWith("v_")).map(([k, x]) => [k.slice(2), String(x).slice(0, CORPUS_LIMITS.cell).replace(/\r\n/g, "\n")])), wiki: f.getAll("wiki").map(String), base_version: table.base_version };
    const columns = [...f.keys()].filter((k) => k.startsWith("c_")).map((k) => ({ id: k.slice(2), name: str(k, CORPUS_LIMITS.name), hidden: f.get(`s_${k.slice(2)}`) !== "1" }));
    try {
      if (s) {
        if (asked) await own[s[2] === "approve" ? "corpusRequestApprove" : "corpusRequestReject"](s[1], W.actor);
        else if (s[2] === "approve") await own.corpusApprove(s[1], W.actor); else await own.corpusReject(s[1], W.actor);
        return go(from ? `/database/tables/${from}` : "/database");
      }
      const at = `/database/tables/${m[1]}`;
      if (m[1] === "new" && !m[2]) { const t = await own.corpusCreateTable({ ...table, add_columns: lines }, W.actor); return go(`/database/tables/${t.id}`); }
      if (m[2] === "hide" || m[2] === "show") { await own.corpusSaveTable(m[1], { hidden: m[2] === "hide" }, W.actor); return go(m[2] === "hide" ? "/database" : at); }
      if (m[4]) { await own.corpusDeleteRow(m[1], m[3], W.actor); return go(at); }
      if (m[3]) { await own.corpusSaveRow(m[1], m[3], { values: row.row, wiki: row.wiki, base_version: row.base_version }, W.actor); return go(at); }
      if (m[2] === "rows") { await own.corpusAddRow(m[1], { values: row.row, wiki: row.wiki }, W.actor); return go(at); }
      await own.corpusSaveTable(m[1], { ...table, columns, add_columns: lines }, W.actor);
      return go(at);
    } catch (e) {
      if (!e?.status) throw e;
      if (s || e.status === 404) return home(e.message, e.status);
      // What was typed stays on the form.
      if (m[1] === "new") return page(await corpusNewPage(W, via, e.message, { ...table, add }), e.status);
      if (m[3] && !m[4]) return page(await corpusRowPage(W, m[1], m[3], e.message, row), e.status);
      return page(await corpusTablePage(W, request, via, m[1], e.message, m[2] === "rows" ? row : m[2] ? null : { ...table, columns, add }), e.status);
    }
  }

  // ---------- tasks: the list, and one task with its result, table and files ----------
  const STATUS_WORDS = { waiting_on_owner: "needs you", needs_review: "needs review" };
  const statusTag = (st) => `<span class="tag${st === "done" ? " ok" : st === "needs_review" || st === "claimed" || st === "waiting_on_owner" ? " wait" : ""}">${esc(STATUS_WORDS[st] ?? st.replace(/_/g, " "))}</span>`;
  // "Needs you" (migration 0016): the questions bots asked, at the top of the board and the Tasks page.
  const needsYouCard = (qs, cls = "card warn") => !qs.length ? "" : `<div class="${cls}" id="needs-you"><h2>${qs.length === 1 ? "A bot needs you" : `${qs.length} bots need you`}</h2>
<ul class="needs">${qs.slice(0, 20).map((t) => `<li><a href="/task/${t.id}">#${t.id} ${esc(t.title)}</a> <span class="dim small">${esc(t.to)}, ${esc(ago(t.asked_at, now()))}</span><br>${esc(preview(t.question, 200))}</li>`).join("")}</ul>
<p class="dim small">Open a task to answer. Your CEO bot can relay answers too.</p></div>`;
  // The new-task form. "Then hand to" makes a second step: when this task is accepted, that bot gets its own task.
  async function newTaskPage(W, message = "", v = {}) {
    const bots = (await C.listBots(W)).filter((b) => b.status !== "revoked" && b.status !== "archived");
    const opts = (sel, blank) => (blank ? `<option value="">${esc(blank)}</option>` : "") + bots.map((b) => `<option value="${esc(b.id)}"${b.id === sel ? " selected" : ""}>${esc(b.name)}</option>`).join("");
    const noBots = bots.length ? "" : `<p class="dim">No bots yet. <a href="/keys">Make a bot key</a> first.</p>`;
    return layout({ title: "New task", here: "/task", signedIn: true, w: W, body: `<div class="page">
<h1>New task <small class="dim">${esc(W.orgName)}</small></h1>
${message ? `<div class="card"><p class="bad">${esc(message)}</p></div>` : ""}${noBots}
<form method="post" action="/task/new" class="card">
<label>Bot <select name="to" required>${opts(v.to)}</select></label>
<label>Title <input name="title" maxlength="200" required value="${esc(v.title ?? "")}"></label>
<label>Brief <textarea name="brief" rows="6" maxlength="20000">${esc(v.brief ?? "")}</textarea></label>
<label>Kind <small>optional: money, customer, lead or your own word; <a href="/rules">rules</a> decide which kinds wait for your OK</small><input name="kind" list="task-kinds" maxlength="40" autocapitalize="none" spellcheck="false" value="${esc(v.kind ?? "")}"></label>
<datalist id="task-kinds"><option value="money"><option value="customer"><option value="lead"></datalist>
<label>Priority <select name="priority"><option value="normal"${v.priority !== "urgent" ? " selected" : ""}>Normal</option><option value="urgent"${v.priority === "urgent" ? " selected" : ""}>Urgent</option></select></label>
<div class="card"><h2>Then hand to <small class="dim">optional</small></h2>
<p class="dim small">When this task is accepted, the next bot gets its own task, with this result in its brief. Put {{result}} where the result goes; otherwise it is added at the end. Longer chains: ask your AI for conn_chain_create.</p>
<label>Bot <select name="then_to">${opts(v.then_to, "Nobody")}</select></label>
<label>Next task title <input name="then_title" maxlength="200" value="${esc(v.then_title ?? "")}"></label>
<label>Next task brief <textarea name="then_brief" rows="4" maxlength="20000">${esc(v.then_brief ?? "")}</textarea></label>
<label>Next task kind <small>optional</small><input name="then_kind" list="task-kinds" maxlength="40" autocapitalize="none" spellcheck="false" value="${esc(v.then_kind ?? "")}"></label></div>
<button class="btn primary" type="submit">Make task</button> <a class="btn" href="/task">Cancel</a>
</form></div>` });
  }
  async function tasksPage(W, request) {
    const list = await core.ownerAt(W.org).recentTasks(200);
    const qs = await core.ownerAt(W.org).waitingQuestions();
    const rows = list.map((t) => `<tr><td><a href="/task/${t.id}">#${t.id} ${esc(t.title)}</a>${t.question ? `<br><small class="dim">Asks: ${esc(preview(t.question, 120))}</small>` : ""}</td><td>${esc(t.to)}</td><td>${statusTag(t.status)}</td><td><small>${esc(ago(t.updated_at, now()))}</small></td></tr>`).join("")
      || `<tr><td colspan="4" class="dim">No tasks in ${esc(W.orgName)} yet.</td></tr>`;
    return layout({ title: "Tasks", here: "/task", signedIn: true, w: W, body: `<div class="page wide"><h1>Tasks <small class="dim">${esc(W.orgName)}</small></h1>
${needsYouCard(qs)}<p><a class="btn primary" href="/task/new">New task</a></p>
<div class="card"><table><thead><tr><th>Task</th><th>Bot</th><th>State</th><th>Updated</th></tr></thead><tbody>${rows}</tbody></table></div></div>` });
  }
  // Text kinds get a short preview as escaped text; images an <img> from our own address; nothing else renders.
  const TEXTY = ["text/csv", "application/json", "text/plain", "text/markdown"];
  const CHAIN_STOPPED = { failed: "chain stopped: this step failed", refused: "chain stopped: the next bot could not take the step", cancelled: "chain stopped: this step was cancelled" };
  const fromB64 = (b64) => { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
  async function taskPage(W, request, id, via, notice = "") {
    const own = core.ownerAt(W.org);
    let t;
    try { t = await own.taskView(id); } catch (e) { if (e?.status === 404) return null; throw e; }
    const files = await Promise.all(t.attachments.map(async (f) => {
      let pv = "";
      if (f.mime.startsWith("image/")) pv = `<img src="/task/${t.id}/files/${f.id}?inline=1" alt="${esc(f.name)}" class="preview">`;
      else if (TEXTY.includes(f.mime) && f.size <= 300_000) {
        const c = await own.fileContent(t.id, f.id, W.actor);
        const text = new TextDecoder().decode(fromB64(c.base64));
        pv = `<pre>${esc(text.slice(0, 4000))}${text.length > 4000 ? "\n…" : ""}</pre>`;
      } else pv = `<p class="dim small">No preview for this kind of file. Download it to open it.</p>`;
      return `<div class="card"><div class="row spread"><b>${esc(f.name)}</b><span class="dim small">${esc(f.mime)} · ${esc(mb(f.size))} · from the ${esc(f.part)}</span>
<a class="btn" href="/task/${t.id}/files/${f.id}">Download</a></div>${pv}</div>`;
    }));
    const tbl = t.table ? `<div class="card"><div class="row spread"><h2>Table</h2><span class="dim small">${t.table.columns.length} columns, ${t.table.rows.length} rows</span><a class="btn" href="/task/${t.id}/table.csv">Download CSV</a></div>
<div class="scroll"><table><thead><tr>${t.table.columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>
${t.table.rows.slice(0, 500).map((r) => `<tr>${r.map((v) => `<td>${esc(String(v))}</td>`).join("")}</tr>`).join("")}</tbody></table></div>${t.table.rows.length > 500 ? `<p class="dim small">First 500 rows shown. The CSV has all ${t.table.rows.length}.</p>` : ""}</div>` : "";
    const prog = t.progress.map((p) => `<li><small class="dim">${esc(ago(p.at, now()))}</small> ${esc(p.note)}</li>`).join("");
    const asks = t.questions ?? [];
    const open = t.status === "waiting_on_owner" ? asks.at(-1) : null;
    const needsYou = open ? `<div class="card warn" id="needs-you"><h2>Needs you</h2>
<p><b>${esc(t.to)}</b> paused this task ${esc(ago(open.asked_at, now()))} and asks:</p><pre>${esc(open.question)}</pre>
<form method="post" action="/task/${t.id}/answer"><label>Your answer <small>up to 5,000 characters</small><textarea name="answer" rows="4" maxlength="5000" required></textarea></label>
<button class="btn primary" type="submit">Send answer</button></form>
<p class="dim small">Your answer goes back to the bot, and it carries on. Never send a password here. If it hit a login, sign in on the bot's own computer, then answer that it is done.</p></div>` : "";
    const past = asks.filter((a) => a !== open);
    const qa = past.length ? `<div class="card"><h2>Questions and answers</h2><ul>${past.map((a) => `<li><small class="dim">${esc(ago(a.asked_at, now()))}</small> <b>Asked:</b> ${esc(a.question)}${a.answer ? `<br><b>Answer</b> <small class="dim">from ${esc(a.answered_by)}</small>: ${esc(a.answer)}` : ""}</li>`).join("")}</ul></div>` : "";
    return layout({ title: `Task ${t.id}`, here: "/task", signedIn: true, w: W, body: `<div class="page wide">
${notice}<h1>#${t.id} ${esc(t.title)}</h1><p class="lede">${statusTag(t.status)} for <b>${esc(t.to)}</b> in ${esc(W.orgName)}${t.kind ? ` · kind <code>${esc(t.kind)}</code>` : ""} · updated ${esc(ago(t.updated_at, now()))}</p>
${t.chain ? `<p class="lede">Step ${esc(t.chain.step)} of ${esc(t.chain.of)}${CHAIN_STOPPED[t.chain.flag] ? ` · <span class="bad">${CHAIN_STOPPED[t.chain.flag]}</span>` : ""}${t.next_step && !t.chain.flag ? ` · then ${esc(t.next_step.title)} for ${esc(t.next_step.to)}` : ""}</p>` : ""}
${t.status === "needs_review" ? `<div class="card"><h2>Waiting for your OK</h2>
<p class="dim small">${!String(t.proof ?? "").trim() ? "The bot sent no proof." : t.stale_facts ? "Facts changed while the bot worked." : "Your approval rules say this kind of work waits for you."} Read the result. Accept it to mark it done${t.next_step ? `; ${esc(t.next_step.to)} then gets the next step` : ""}.</p>
${via === "p" ? `<form method="post" action="/task/${t.id}/accept" class="row" data-confirm="Accept this result as done?"><button class="btn primary" type="submit">Accept the result</button></form>
<p class="dim small">Not right? Your AI can give it back to a bot, or cancel it.</p>` : `<p class="dim small">To accept it, sign in with your username and password. A key cannot accept work, not even the master key.</p>`}</div>` : ""}
${needsYou}${t.brief ? `<div class="card"><h2>Brief</h2><pre>${esc(t.brief)}</pre></div>` : ""}
${qa}${prog ? `<div class="card"><h2>Progress</h2><ul>${prog}</ul></div>` : ""}
${t.result ? `<div class="card"><h2>Result</h2><pre>${esc(t.result)}</pre>${t.proof ? `<h2>Proof</h2><pre>${esc(t.proof)}</pre>` : ""}</div>` : ""}
${tbl}${files.length ? `<h2>Files (${files.length})</h2>${files.join("")}` : ""}
<p class="dim small">Bots can send files up to 1.5 MB each and 5 MB for one result. Only you, signed in here, can download them.</p>
<a class="btn" href="/task">All tasks</a></div>` });
  }

  // ---------- all organizations, scoreboard style ----------
  // shown: a key just made (makeOrgKey), displayed once at the top with its CEO paste prompt.
  async function orgsPage(W, request, message = "", shown = null, done = "") {
    const r = await C.rollup(W);
    const keyOf = new Map((await C.orgKeys(W)).map((k) => [k.org, k]));
    const origin = new URL(request.url).origin;
    // Org command keys (migration 0014): one per organization, made, rotated and revoked here only.
    const keyCard = (o) => {
      const k = keyOf.get(o.id);
      const body = k?.hint
        ? `<p class="small">Ends in <code>${esc(k.hint)}</code>. Made ${esc(ago(k.made_at, now()))}.</p>
<div class="row"><form method="post" action="/orgs/${esc(o.id)}/key" data-confirm="Make a new org command key for ${esc(o.name)}? The old one stops working now."><button class="btn" type="submit">Rotate</button></form>
<form method="post" action="/orgs/${esc(o.id)}/key/revoke" data-confirm="Revoke the org command key for ${esc(o.name)}? It stops working now."><button class="btn danger" type="submit">Revoke</button></form></div>`
        : `<p class="small dim">None yet.</p><form method="post" action="/orgs/${esc(o.id)}/key"><button class="btn" type="submit">Make org command key</button></form>`;
      return `<div class="orgkey"><h3>Org command key</h3>${body}<p class="dim small">A CEO key for ${esc(o.name)} only. It runs this organization's bots, tasks and facts, and nothing else. It can approve facts and business rows bots suggest. It cannot approve held results, touch keys or reach another organization.</p></div>`;
    };
    const shownCard = shown ? `<div class="card warn" id="org-key-shown"><h2>Org command key for ${esc(shown.name)}</h2>
<p><b>Copy it now.</b> Conn shows it once and keeps only its fingerprint.${shown.rotated ? " The old org key for it stopped working." : ""} It works only in ${esc(shown.name)} (<code>${esc(shown.org)}</code>).</p>
${keyBox("org-key", shown.org_key)}
<h3>Paste this into that organization's CEO bot</h3>
${snippet("org-ceo-prompt", orgPastePrompt(origin, shown.org_key, { id: shown.org, name: shown.name }))}
<p class="dim small">This box holds the real key. Paste it only into the one AI you put in charge of ${esc(shown.name)}, never a shared chat or a group. Your master key still works everywhere.</p></div>` : "";
    const n = (v) => esc(String(v ?? 0));
    const cell = (v, label, cls = "") => `<div class="${cls}"><b>${n(v)}</b><span>${esc(label)}</span></div>`;
    const card = (o) => `<section class="orgcard${o.id === r.current ? " cur" : ""}"><h2>${esc(o.name)} <small class="dim">${o.id === r.current ? "current" : esc(o.id)}</small></h2>
<div class="score4">${cell(o.bots_active, "bots on")}${cell(o.bots_silent, "silent", o.bots_silent ? "alarm" : "")}${cell(o.tasks_queued + o.tasks_working, "in work")}${cell(o.tasks_to_review, "to review", o.tasks_to_review ? "watch" : "")}</div>
<div class="score4">${cell(o.done_today, "done 24h", o.done_today ? "good" : "")}${cell(o.tasks_failed, "failed", o.tasks_failed ? "alarm" : "")}${cell(o.facts, "facts")}${cell((o.suggestions_waiting ?? 0) + (o.tasks_asking ?? 0), "waiting you", o.suggestions_waiting || o.tasks_asking ? "watch" : "")}</div>
<p class="dim small">${o.last_activity ? "Last activity " + esc(ago(o.last_activity, now())) : "No activity yet."}${o.bots_waiting ? ` · ${n(o.bots_waiting)} bot${o.bots_waiting === 1 ? "" : "s"} waiting to connect` : ""}</p>
<div class="row"><form method="post" action="/org"><input type="hidden" name="org" value="${esc(o.id)}"><input type="hidden" name="next" value="/"><button class="btn primary" type="submit">Open board</button></form>
<form method="post" action="/orgs/${esc(o.id)}/rename" class="row"><input name="name" value="${esc(o.name)}" maxlength="60" aria-label="Rename ${esc(o.name)}" class="orgname"><button class="btn" type="submit">Rename</button></form></div>${keyCard(o)}</section>`;
    const t = r.total;
    return layout({ title: "All organizations", here: "/orgs", signedIn: true, w: W, body: `<div class="page wide">${note(message)}${done ? `<div class="card"><p class="ok">${esc(done)}</p></div>` : ""}${shownCard}
<div class="boardhead"><h1>All organizations</h1><span class="dim small">One owner, ${r.orgs.length} organizations. Each has its own bots, groups, facts, tasks, board and log.</span></div>
<div class="card totals"><h2>Fleet total</h2><div class="tiles">${[["bots on", t.bots_active], ["silent", t.bots_silent], ["in work", t.tasks_queued + t.tasks_working], ["to review", t.tasks_to_review], ["done 24h", t.done_today], ["failed", t.tasks_failed], ["facts", t.facts], ["waiting you", t.suggestions_waiting + (t.tasks_asking ?? 0)]].map(([l, v]) => `<div class="tile"><b>${n(v)}</b><span>${esc(l)}</span></div>`).join("")}</div></div>
<div class="orgs">${r.orgs.map(card).join("")}</div>
<div class="card" id="export"><h2>Export everything</h2><p class="dim small">One zip of plain files: facts, bots and their instructions, groups, rules, tasks with their briefs, results and files, and the audit trail. No keys or passwords, ever.</p>
<form method="post" action="/export" class="filters"><label>Organization<select name="org"><option value="all">All organizations</option>${r.orgs.map((o) => `<option value="${esc(o.id)}"${o.id === r.current ? " selected" : ""}>${esc(o.name)}</option>`).join("")}</select></label>
<label class="check"><input type="checkbox" name="include_sensitive" value="1"> Include restricted facts</label>
<label class="check"><input type="checkbox" name="confirmed" value="1"> Yes, put restricted facts in the file</label>
<button class="btn primary" type="submit">Download the zip</button></form>
<p class="dim small">Restricted facts stay out unless you tick both boxes, signed in with your password. Big files can be left out; the README in the zip lists them. Your master key can export too: GET /export.zip.</p></div>
<div class="card"><h2>Make an organization</h2><form method="post" action="/orgs" class="filters"><label>Name <small>for example Northwind Supply</small><input name="name" maxlength="60" required></label>
<button class="btn primary" type="submit">Make it</button></form><p class="dim small">It starts empty. Your AI can do the same over MCP: conn_org_create, conn_orgs_rollup.</p></div></div>` });
  }

  // ---------- the audit trail ----------
  const DAY = 86_400_000;
  const dayStart = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v ?? "") ? Date.parse(v + "T00:00:00Z") : undefined);
  function auditFiltersOf(request) {
    const u = new URL(request.url).searchParams, g = (k) => (u.get(k) ?? "").trim().slice(0, 80);
    const from = g("from"), to = g("to");
    return { org: g("org") || "all", actor: g("who"), action: g("kind"), from, to, before_id: g("before_id"),
      query: { org: g("org") || "all", actor: g("who") || undefined, action: g("kind") || undefined, since: dayStart(from), until: dayStart(to) !== undefined ? dayStart(to) + DAY : undefined, before_id: g("before_id") || undefined } };
  }
  const short = (v) => (v == null ? "" : esc(preview(JSON.stringify(v), 160)));
  async function auditPage(W, request) {
    const fl = auditFiltersOf(request);
    const [rows, opts] = await Promise.all([C.auditQuery(W, { ...fl.query, limit: 201 }), C.auditFilters(W)]);
    const more = rows.length > 200, list = rows.slice(0, 200);
    const orgName = new Map(opts.orgs.map((o) => [o.id, o.name]));
    const opt = (v, label, cur) => `<option value="${esc(v)}"${v === cur ? " selected" : ""}>${esc(label)}</option>`;
    const qs = (extra = {}) => new URLSearchParams(Object.entries({ org: fl.org, who: fl.actor, kind: fl.action, from: fl.from, to: fl.to, ...extra }).filter(([, v]) => v)).toString();
    const body = list.map((r) => `<tr><td><small>${esc(new Date(r.at).toISOString().replace("T", " ").slice(0, 19))} UTC</small></td>
<td>${r.org_id ? esc(orgName.get(r.org_id) ?? r.org_id) : `<span class="dim">owner</span>`}</td><td><b>${esc(r.actor)}</b>${r.via ? `<br><small class="dim">via ${esc(r.via)}</small>` : ""}</td>
<td><code>${esc(r.action)}</code>${r.target ? `<br><small class="dim">${esc(r.target)}</small>` : ""}${r.source ? `<br><small class="dim">source ${esc(r.source)}</small>` : ""}</td>
<td>${r.detail ? esc(preview(r.detail, 120)) : ""}${r.before != null ? `<span class="chg">before ${short(r.before)}</span>` : ""}${r.after != null ? `<span class="chg">after ${short(r.after)}</span>` : ""}</td></tr>`).join("")
      || `<tr><td colspan="5" class="dim">Nothing matches.</td></tr>`;
    return layout({ title: "Audit", here: "/audit", signedIn: true, w: W, body: `<div class="page wide">
<h1>Audit trail</h1><p class="lede">Every change, with who did it, when, and in which organization. Rows are never edited or deleted, and never hold a key or password.</p>
<div class="card"><form method="get" action="/audit" class="filters">
<label>Organization<select name="org">${opt("all", "All organizations", fl.org)}${opt("owner", "Owner-level (sign-ins, keys)", fl.org)}${opts.orgs.map((o) => opt(o.id, o.name, fl.org)).join("")}</select></label>
<label>Who<select name="who">${opt("", "Anyone", fl.actor)}${opts.actors.map((a) => opt(a, a, fl.actor)).join("")}</select></label>
<label>Kind<select name="kind">${opt("", "Any kind", fl.action)}${opts.actions.map((a) => opt(a, a.replace(/_/g, " "), fl.action)).join("")}</select></label>
<label>From <small>UTC day</small><input type="date" name="from" value="${esc(fl.from)}"></label>
<label>To <small>UTC day</small><input type="date" name="to" value="${esc(fl.to)}"></label>
<button class="btn" type="submit">Filter</button><a class="btn" href="/audit.csv?${qs()}">Download CSV</a></form></div>
<div class="card"><table class="audit"><thead><tr><th>When</th><th>Where</th><th>Who</th><th>What</th><th>Detail, before and after</th></tr></thead><tbody>${body}</tbody></table>
${more ? `<p><a class="btn" href="/audit?${qs({ before_id: list.at(-1).id })}">Older</a></p>` : ""}</div>
<p class="dim small">Your AI reads this over MCP with conn_audit_query (read only). The CSV holds the same rows, up to 5,000 at a time. The spend the bots reported is on the <a href="/database">${CORPUS_LABEL}</a> page, with <a href="/spend.csv">its own CSV</a>. To keep a copy of everything, <a href="/orgs#export">export a zip</a>.</p></div>` });
  }

  // ---------- the roadmap, feedback, product data and the survey ----------
  const P = core.product;
  async function roadmapPage(W, request) {
    const r = await P.roadmap(W);
    const item = (i, col) => `<div class="ritem"><h3>${esc(i.title)}</h3><p>${esc(i.body)}</p><div class="row">
${col === "live" || col === "built" ? "" : `<form method="post" action="/roadmap/${esc(i.id)}/vote"><button class="btn small${i.voted ? " on" : ""}" type="submit" aria-pressed="${i.voted}">${i.voted ? "Voted (undo)" : "Vote"}</button></form>`}
${col === "live" || col === "built" ? "" : `<span class="votes">${i.votes} vote${i.votes === 1 ? "" : "s"}</span>`}<a class="small" href="/feedback?item=${esc(i.id)}">Feedback on this</a></div></div>`;
    return layout({ title: "Roadmap", here: "/roadmap", signedIn: true, w: W, body: `<div class="page wide">
<h1>Roadmap</h1><p class="lede">What works today, what we are building, and what comes later. Vote for what you want next: one vote each, and you can take it back. Votes help us pick the order.</p>
<div class="cols">${r.columns.filter((c) => c.id !== "built" || c.items.length).map((c) => `<section class="col ${esc(c.id)}"><h2>${esc(c.title)}</h2><p class="dim small">${esc(c.blurb ?? "")}</p>${c.items.map((i) => item(i, c.id)).join("") || `<p class="dim">Nothing here yet.</p>`}</section>`).join("")}</div>
<p class="dim small">Something missing? <a href="/feedback">Send an idea</a>. Your AI can read this with conn_roadmap_read and send feedback with conn_feedback_submit.</p></div>` });
  }
  const KIND_LABEL = { idea: "Idea", bug: "Bug", praise: "Praise", other: "Other", survey: "Survey" };
  const STATUS_LABEL = { new: "new", seen: "seen", planned: "planned", done: "done", wont_do: "won't do" };
  async function feedbackPage(W, request, message = "", done = "") {
    const [list, r] = await Promise.all([P.myFeedback(W), P.roadmap(W)]);
    const want = new URL(request.url).searchParams.get("item") ?? "";
    const items = r.columns.flatMap((c) => c.items.map((i) => ({ ...i, col: c.title })));
    const opt = (v, label, cur) => `<option value="${esc(v)}"${v === cur ? " selected" : ""}>${esc(label)}</option>`;
    const rows = list.map((f) => `<tr><td><small>${esc(new Date(f.created_at).toISOString().slice(0, 10))}</small></td><td>${esc(KIND_LABEL[f.kind] ?? f.kind)}${f.rating ? `<br><small class="dim">${f.rating} of 5</small>` : ""}</td>
<td class="val">${esc(preview(f.text || "(rating only)", 160))}${f.roadmap_item ? `<br><small class="dim">on ${esc(items.find((i) => i.id === f.roadmap_item)?.title ?? f.roadmap_item)}</small>` : ""}${f.screenshot ? `<br><a class="small" href="/feedback/${f.id}/screenshot/${f.screenshot.id}">Screenshot (${esc(mb(f.screenshot.size))})</a>` : ""}</td>
<td><span class="tag${f.status === "done" ? " ok" : f.status === "planned" || f.status === "seen" ? " wait" : ""}">${esc(STATUS_LABEL[f.status] ?? f.status)}</span></td></tr>`).join("")
      || `<tr><td colspan="4" class="dim">Nothing sent yet.</td></tr>`;
    return layout({ title: "Feedback", here: "/feedback", signedIn: true, w: W, body: `<div class="page">
<h1>Feedback</h1><p class="lede">Tell us what to build, what broke, or what works. A person on the Conn team reads every one.</p>
${done ? `<div class="card"><p class="ok">${esc(done)}</p></div>` : ""}
<div class="card"><form method="post" action="/feedback" enctype="multipart/form-data">
<label>Kind<select name="kind">${["idea", "bug", "praise", "other"].map((k) => opt(k, KIND_LABEL[k], "idea")).join("")}</select></label>
<label>What's on your mind <small>up to 2,000 characters</small><textarea name="text" rows="5" maxlength="2000" required></textarea></label>
<label>Rating <small>optional, how is Conn for you?</small><select name="rating">${opt("", "No rating", "")}${[5, 4, 3, 2, 1].map((n) => opt(String(n), `${n} of 5`, "")).join("")}</select></label>
<label>About a roadmap item <small>optional</small><select name="roadmap_item">${opt("", "None", want)}${items.map((i) => opt(i.id, `${i.col}: ${i.title}`, want)).join("")}</select></label>
<label>Screenshot <small>optional, PNG or JPG, up to 1.5 MB</small><input type="file" name="screenshot" accept="image/png,image/jpeg"></label>
<button class="btn primary" type="submit">Send feedback</button></form>${note(message)}
<p class="dim small">Don't put keys, passwords or customer details in feedback.</p></div>
<div class="card"><h2>What you sent</h2><table><thead><tr><th>Sent</th><th>Kind</th><th>Feedback</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>
<p class="dim small">Status: new, seen, planned, done or won't do. The Conn team sets it.</p></div></div>` });
  }
  // ---------- approval rules: per organization, owner only ----------
  const RULE_ACTION_LABEL = { needs_owner: "Always wait for my OK", auto_ok: "Accept with proof, no review" };
  const adminOnly = (W) => page(layout({ title: "Admin only", here: "/feedback-admin", signedIn: true, w: W, body: `<div class="page"><h1>Admin only</h1>
<p class="lede">Only the site admin sees every account's feedback.</p></div>` }), 403);
  // ---------- the wiki (migration 0016): SOPs, checklists and how-tos, shared with all bots or chosen groups ----------
  const when = (t) => (t ? new Date(t).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "");
  const sharedWith = (p, names) => (p.all_bots ? `<span class="tag ok">all bots</span>` : p.groups.length ? p.groups.map((g) => `<span class="tag">${esc(names.get(g) ?? g)}</span>`).join(" ") : `<span class="tag">owner only</span>`);
  async function wikiListPage(W, message = "") {
    const [pages, groups] = await Promise.all([C.wikiList(W), C.listGroups(W)]);
    const names = new Map(groups.map((g) => [g.id, g.name]));
    const rows = pages.map((p) => `<tr><td><a href="/wiki/${esc(p.slug)}">${esc(p.title)}</a></td><td>${sharedWith(p, names)}</td><td><small>${esc(p.updated_by)}, ${esc(ago(p.updated_at, now()))}</small></td></tr>`).join("");
    return layout({ title: "Wiki", here: "/wiki", signedIn: true, w: W, body: `<div class="page wide">
<h1>Wiki <small class="dim">${esc(W.orgName)}</small></h1><p class="lede">How your business works, in your words: SOPs, checklists and how-tos. Bots read the pages you share with them. Your CEO bot can write pages too.</p>
${message ? `<p class="flash">${esc(message)}</p>` : ""}
<p><a class="btn primary" href="/wiki/new">New page</a></p>
${pages.length ? `<table><thead><tr><th>Page</th><th>Bots that read it</th><th>Last change</th></tr></thead><tbody>${rows}</tbody></table>`
  : `<p class="empty">No pages yet. Start with the job you explain most often, step by step.</p>`}</div>` });
  }
  async function wikiPage(W, slug, v = null, message = "") {
    const [p, groups] = await Promise.all([C.wikiGet(W, slug), C.listGroups(W)]);
    const names = new Map(groups.map((g) => [g.id, g.name]));
    const hist = await C.wikiHistory(W, slug);
    const old = v ? hist.versions.find((x) => x.version === Number(v)) : null;
    const shown = old ?? p;
    const list = hist.versions.map((x) => `<li>${x.version === p.version ? `<b>Version ${x.version}</b> (now)` : `<a href="/wiki/${esc(p.slug)}?v=${x.version}">Version ${x.version}</a>`} <small class="dim">${esc(x.saved_by)}, ${esc(when(x.saved_at))}</small></li>`).join("");
    return layout({ title: p.title, here: "/wiki", signedIn: true, w: W, body: `<div class="page">
<p class="small"><a href="/wiki">Wiki</a></p>
<h1>${esc(shown.title)}</h1>
${message ? `<p class="flash">${esc(message)}</p>` : ""}
${old ? `<div class="card warn"><p>This is version ${old.version}, saved by ${esc(old.saved_by)} on ${esc(when(old.saved_at))}. The page is now at version ${p.version}.</p>
<div class="row"><a class="btn" href="/wiki/${esc(p.slug)}">See the page now</a><form method="post" action="/wiki/${esc(p.slug)}/restore" data-confirm="Bring back version ${old.version}? It is saved as a new version."><input type="hidden" name="version" value="${old.version}"><button class="btn" type="submit">Bring this version back</button></form></div></div>` : ""}
<p class="small dim">Read by: ${sharedWith(p, names)} · version ${p.version} · made by ${esc(p.created_by)} ${esc(when(p.created_at))} · changed by ${esc(p.updated_by)} ${esc(when(p.updated_at))}</p>
<div class="card wiki">${renderMarkdown(shown.body) || '<p class="dim">This page is empty.</p>'}</div>
<div class="row"><a class="btn primary" href="/wiki/${esc(p.slug)}/edit">Edit</a>
<form method="post" action="/wiki/${esc(p.slug)}/delete" data-confirm="Delete this page and its history? Bots stop seeing it."><button class="btn danger" type="submit">Delete</button></form></div>
<details class="card"><summary>History (the newest ${WIKI_LIMITS.versions} versions are kept)</summary><ul>${list}</ul></details>
<p class="dim small">Bots read it at GET /wiki/${esc(p.slug)} or with conn_wiki_read.</p></div>` });
  }
  async function wikiEditPage(W, p = null, message = "", v = null) {
    const groups = await C.listGroups(W);
    const cur = v ?? p ?? { title: "", body: "", all_bots: true, groups: [] };
    const all = v ? v.all_bots === "1" : cur.all_bots;
    const picked = new Set(v ? v.groups : cur.groups);
    const boxes = groups.map((g) => `<label class="check"><input type="checkbox" name="groups" value="${esc(g.id)}"${picked.has(g.id) ? " checked" : ""}> ${esc(g.name)}</label>`).join("");
    const action = p ? `/wiki/${esc(p.slug)}/edit` : "/wiki/new";
    return layout({ title: p ? `Edit ${p.title}` : "New wiki page", here: "/wiki", signedIn: true, w: W, body: `<div class="page">
<p class="small"><a href="/wiki">Wiki</a>${p ? ` · <a href="/wiki/${esc(p.slug)}">${esc(p.title)}</a>` : ""}</p>
<h1>${p ? "Edit page" : "New page"}</h1>
${message ? `<p class="flash error">${esc(message)}</p>` : ""}
<form method="post" action="${action}" class="stack">
${p ? `<input type="hidden" name="base_version" value="${esc(v?.base_version ?? p.version)}">` : ""}
<label>Title<input name="title" required maxlength="${WIKI_LIMITS.title}" value="${esc(cur.title)}"></label>
${p ? "" : `<label>Link name <small class="dim">optional, made from the title: lowercase letters, numbers and dashes</small><input name="slug" maxlength="60" pattern="[a-z0-9][a-z0-9-]*" value="${esc(v?.slug ?? "")}"></label>`}
<label>Page <small class="dim">Markdown: # heading, - list, **bold**, [link](https://...)</small><textarea name="body" rows="18" maxlength="${WIKI_LIMITS.body}">${esc(cur.body)}</textarea></label>
<fieldset><legend>Which bots read it</legend>
<label class="check"><input type="radio" name="all_bots" value="1"${all ? " checked" : ""}> All bots in ${esc(W.orgName)}</label>
<label class="check"><input type="radio" name="all_bots" value="0"${all ? "" : " checked"}> Only bots in these groups:</label>
${boxes || '<p class="dim small">No groups yet. <a href="/access">Make one</a>.</p>'}</fieldset>
<p class="dim small">Never put passwords, keys or card numbers here.</p>
<button class="btn primary" type="submit">Save</button></form></div>` });
  }

  async function rulesPage(W, request, message = "") {
    const [rules, groups] = await Promise.all([C.listRules(W), C.listGroups(W)]);
    const opt = (v, label, cur) => `<option value="${esc(v)}"${v === cur ? " selected" : ""}>${esc(label)}</option>`;
    const groupName = new Map(groups.map((g) => [g.id, g.name]));
    const rows = rules.map((r) => `<tr><td>${esc(r.group === "any" ? "Any group" : groupName.get(r.group) ?? r.group)}</td><td><code>${esc(r.kind)}</code></td>
<td><span class="tag${r.action === "needs_owner" ? " wait" : " ok"}">${esc(RULE_ACTION_LABEL[r.action] ?? r.action)}</span></td>
<td><small>${esc(day(r.updated_at))}</small></td>
<td><form method="post" action="/rules/${r.id}/delete" data-confirm="Delete this rule? That work goes back to the default."><button class="btn danger" type="submit">Delete</button></form></td></tr>`).join("")
      || `<tr><td colspan="5" class="dim">No rules yet. Each result works as it does now: one with proof is done, one without waits for you.</td></tr>`;
    return layout({ title: "Rules", here: "/rules", signedIn: true, w: W, body: `<div class="page wide">
<h1>Approval rules <small class="dim">${esc(W.orgName)}</small></h1><p class="lede">Decide which kinds of work need your OK in this organization. Each organization has its own rules. A rule can say a kind of work always waits for you, even with proof, or that a result with proof is accepted with no review.</p>
<div class="card"><h2>Quick rules</h2><p class="dim small">Money and anything a customer sees should wait for you.</p>
<form method="post" action="/rules" class="row"><input type="hidden" name="kind" value="money"><input type="hidden" name="action" value="needs_owner"><button class="btn" type="submit">Money waits for my OK</button></form>
<form method="post" action="/rules" class="row"><input type="hidden" name="kind" value="customer"><input type="hidden" name="action" value="needs_owner"><button class="btn" type="submit">Anything a customer sees waits for my OK</button></form></div>
<div class="card"><h2>Set a rule</h2><form method="post" action="/rules" class="filters">
<label>Kind of work <small>a short name, or * for every kind</small><input name="kind" list="rule-kinds" maxlength="40" required placeholder="money"></label>
<datalist id="rule-kinds"><option value="money"></option><option value="customer"></option><option value="lead"></option><option value="*"></option></datalist>
<label>Group<select name="group">${opt("", "Any group", "")}${groups.map((g) => opt(g.id, g.name, "")).join("")}</select></label>
<label>What happens<select name="action">${opt("needs_owner", RULE_ACTION_LABEL.needs_owner, "")}${opt("auto_ok", RULE_ACTION_LABEL.auto_ok, "")}</select></label>
<button class="btn primary" type="submit">Save the rule</button></form>${note(message)}
<p class="dim small">Waiting for you always wins. If any rule says a kind of work waits for your OK, it waits, even when another rule, however specific, says accept it. "Accept with proof" only matters where no rule says wait. Work that waits is accepted on its task page. Facts are never a rule: you or your CEO bot approve each one. Your AI can do the same with conn_rule_set.</p></div>
<div class="card"><h2>Rules (${rules.length})</h2><table><thead><tr><th>Group</th><th>Kind</th><th>What happens</th><th>Set</th><th></th></tr></thead><tbody>${rows}</tbody></table></div></div>` });
  }

  // The site admin's list: every account's feedback, with a status picker. The owner sees the change on Feedback.
  async function feedbackAdminPage(W, request, message = "") {
    const list = await site.commander.adminFeedbackList(W);
    const rows = list.map((f) => `<tr><td><small>${esc(day(f.created_at))}</small></td><td>${esc(f.username ?? "(no username)")}<br><small class="dim">${esc(KIND_LABEL[f.kind] ?? f.kind)}${f.rating ? `, ${f.rating} of 5` : ""}</small></td>
<td class="val">${esc(preview(f.text || "(rating only)", 200))}${f.roadmap_item ? `<br><small class="dim">on ${esc(f.roadmap_item)}</small>` : ""}</td>
<td><form method="post" action="/feedback-admin/${f.id}/status" class="row"><select name="status" aria-label="Status">${FEEDBACK_STATUSES.map((st) => `<option value="${st}"${st === f.status ? " selected" : ""}>${esc(STATUS_LABEL[st])}</option>`).join("")}</select><button class="btn" type="submit">Save</button></form></td></tr>`).join("")
      || `<tr><td colspan="4" class="dim">No feedback yet.</td></tr>`;
    return layout({ title: "Feedback admin", here: "/feedback-admin", signedIn: true, w: W, body: `<div class="page wide">
<h1>Feedback admin</h1><p class="lede">Every account's feedback in one list. Set its status: the owner sees the change on their Feedback page.</p>
${note(message)}<div class="card"><table><thead><tr><th>Sent</th><th>From</th><th>Feedback</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>
<p class="dim small">Status: new, seen, planned, done or won't do. Changes are audited in account #1's trail.</p></div></div>` });
  }

  // On the Account page: the locked banner (with cancel), the silent-bot switch, and delete my account.
  async function lockedBanner() {
    const row = await store.getAccount(account);
    if (row?.status !== "locked") return "";
    return `<div class="banner"><b>This account is scheduled for deletion on ${esc(day(row.delete_at))}.</b> Every key and page is shut until then.
<form method="post" action="/account/delete/cancel" class="row"><button class="btn primary" type="submit">Cancel the deletion</button></form></div>`;
  }
  async function alertsAndDelete(W, info) {
    const row = await store.getAccount(account);
    const locked = row?.status === "locked";
    const alerts = (await store.getSetting(SILENT_SETTING)) !== "off";
    const alertsCard = `<div class="card"><h2>Bot quiet emails</h2><form method="post" action="/account/silent-alerts" class="row"><label class="row check"><input type="checkbox" name="on" value="1"${alerts ? " checked" : ""}><span>Email me when a bot goes quiet</span></label><button class="btn" type="submit">Save</button></form>
<p class="dim small">One email per silence, to your account email, with the last check-in time. ${canEmail ? "" : "Hosted only: this copy of Conn has no mail sender."}</p></div>`;
    const deleteCard = W.isAdmin ? `<div class="card"><h2>Delete account</h2><p class="dim small">The site admin's account cannot be deleted.</p></div>`
      : locked ? "" : `<div class="card"><h2>Delete my account</h2>
<p>This locks your account at once, and every bot key stops working. You have 7 days to cancel here. After that Conn deletes every row of your account: bots, tasks, facts, files, feedback and the audit trail. Nothing brings it back then.</p>
${info ? `<form method="post" action="/account/delete" data-confirm="Lock this account and delete it in 7 days?"><label>Type your username to confirm<input name="confirm" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="64" required placeholder="${esc(info.username)}"></label>
<button class="btn danger" type="submit">Lock and delete my account</button></form>` : `<p class="dim small">Set your username and password above first, so you can confirm by typing it.</p>`}</div>`;
    return alertsCard + deleteCard;
  }

  const PROMISE = `<ul class="promise">
<li><b>We never sell your data.</b></li>
<li><b>We never use sensitive data.</b> No facts, task text, names, keys or emails.</li>
<li><b>Identifiers are scrubbed first.</b> A page is counted by its pattern, like /task/:id, never which task.</li>
<li><b>We look only at how the app is used</b>: page views per page, how often each feature is used, and error counts. The goal is to make the app better.</li>
<li><b>You can change it any time</b> under Account. Turning it off deletes the counts kept so far.</li></ul>`;
  const choiceForm = (state, next = "/") => `<form method="post" action="/data-choice"><input type="hidden" name="next" value="${esc(next)}">
<fieldset class="radios"><legend class="dim small">Share anonymous usage counts with Conn?</legend>
<label><input type="radio" name="choice" value="off"${state !== "on" ? " checked" : ""}> No, keep it off</label>
<label><input type="radio" name="choice" value="on"${state === "on" ? " checked" : ""}> Yes, turn it on</label></fieldset>
<button class="btn primary" type="submit">Save my choice</button></form>`;
  function dataChoicePage(W) {
    return layout({ title: "Help make Conn better?", signedIn: true, w: W, body: `<div class="page">
<h1>Help make Conn better?</h1><p class="lede">One question, asked once. It's off unless you turn it on.</p>
<div class="card">${PROMISE}</div>
<div class="card">${choiceForm(null)}<p class="dim small"><a href="/product-data">See exactly what we collect</a></p></div></div>` });
  }
  async function productDataPage(W, request, done = "") {
    const [c, rows] = await Promise.all([P.choice(), P.collected()]);
    const body = rows.map((r) => `<tr><td>${esc(r.day)}</td><td>${esc(r.kind)}</td><td><code>${esc(r.name)}</code></td><td>${esc(String(r.n))}</td></tr>`).join("")
      || `<tr><td colspan="4" class="dim">${c.state === "on" ? "Nothing counted yet." : "Nothing. Product data is off, so Conn counts nothing."}</td></tr>`;
    return layout({ title: "What we collect", here: "/product-data", signedIn: true, w: W, body: `<div class="page">
<h1>What we collect</h1><p class="lede">Product data is <b>${c.state === "on" ? "on" : "off"}</b>${c.at ? `, set ${esc(ago(c.at, now()))}` : ""}. These are the exact rows Conn keeps, nothing more.</p>
${done ? `<div class="card"><p class="ok">${esc(done)}</p></div>` : ""}
<div class="card">${PROMISE}${choiceForm(c.state, "/product-data")}</div>
<div class="card"><h2>The rows (${rows.length})</h2><table><thead><tr><th>Day (UTC)</th><th>Kind</th><th>What</th><th>Count</th></tr></thead><tbody>${body}</tbody></table>
<p class="dim small">Nothing is sent anywhere yet: the counts stay in your Conn. If we ever send them, it will be these rows only, and we will tell you first.</p></div></div>` });
  }
  const surveyCard = () => `<div class="card" id="survey"><form method="post" action="/survey"><b>Quick question (skip any time).</b>
<fieldset class="radios"><legend>How is Conn working for you?</legend>${[1, 2, 3, 4, 5].map((n) => `<label><input type="radio" name="rating" value="${n}"> ${n}</label>`).join("")}<span class="dim small">1 is poor, 5 is great</span></fieldset>
<label>What would you like to see? <small>optional</small><textarea name="text" rows="2" maxlength="2000"></textarea></label>
<div class="row"><button class="btn primary" type="submit">Send</button></div></form>
<form method="post" action="/survey/skip"><button class="btn" type="submit">Skip</button></form><p class="dim small">We ask at most once every 30 days.</p></div>`;
  const toB64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };

  // ---------- admin: account #1 only (invite codes, the cap, accounts by count, visitor requests) ----------
  const day = (t) => (t ? new Date(t).toISOString().slice(0, 10) : "");
  async function adminPage(W, request, notice = "") {
    const [inv, reqs, leads] = await Promise.all([site.commander.inviteList(W), site.commander.requestsList(W), site.commander.leads(W)]);
    const stateTag = (st) => `<span class="tag${st === "active" ? " ok" : st === "used up" ? " wait" : ""}">${esc(st)}</span>`;
    const rows = inv.invites.map((i) => `<tr><td><code>…${esc(i.hint)}</code><br><small class="dim">${esc(i.note || "no note")}</small></td><td>${i.uses} of ${i.max_uses}</td>
<td><small>${esc(day(i.expires_at))}</small></td><td>${stateTag(i.state)}</td>
<td>${i.state === "revoked" ? "" : `<form method="post" action="/admin/invites/${i.id}/revoke" data-confirm="Revoke this invite? It stops working at once."><button class="btn danger" type="submit">Revoke</button></form>`}</td></tr>`).join("")
      || `<tr><td colspan="5" class="dim">No invites yet.</td></tr>`;
    const KIND = { invite_request: "Invite", report_request: "Report" };
    const reqRows = reqs.map((r) => `<tr><td><small>${esc(day(r.created_at))}</small></td><td>${esc(KIND[r.kind] ?? r.kind)}</td><td class="val"><pre>${esc(preview(r.text, 400))}</pre></td></tr>`).join("")
      || `<tr><td colspan="3" class="dim">No requests yet.</td></tr>`;
    return layout({ title: "Admin", here: "/admin", signedIn: true, w: W, body: `<div class="page wide">${notice}
<h1>Beta admin</h1><p class="lede">Invite codes and the account cap. Other accounts show here as counts only, never their data.</p>
<div class="card"><h2>Accounts: ${inv.accounts} of ${inv.max_accounts}${inv.full ? ` <span class="tag wait">beta full</span>` : ""}</h2>
<p class="dim small">When the cap is reached, the sign-up page says the beta is full and offers "Ask for an invite". Codes work only below the cap.</p>
<form method="post" action="/admin/cap" class="filters"><label>Most accounts <small>yours included</small><input type="number" name="max_accounts" min="1" max="1000" value="${inv.max_accounts}" required></label>
<button class="btn" type="submit">Save the cap</button></form><p class="small"><a href="/admin/accounts">See the accounts</a></p></div>
<div class="card" id="open-signup"><h2>Open sign-up: ${inv.open ? `<span class="tag ok">on</span>` : `<span class="tag">off</span>`}</h2>
<p>${inv.open ? `${inv.open_used} of ${inv.open_slots} open spots used. The pages show "${inv.spots_left} of ${inv.open_slots} beta spots left".` : "Off: sign-up needs an invite code."}</p>
<form method="post" action="/admin/open-signup" class="filters"><label class="optin"><input type="checkbox" name="open" value="1"${inv.open ? " checked" : ""}><span>Open sign-up: no code needed</span></label>
<label>Open spots <small>in this round</small><input type="number" name="slots" min="0" max="1000" value="${inv.open_slots || 20}" required></label>
<button class="btn" type="submit">Save open sign-up</button></form>
<p class="dim small">Each sign-up without a code takes one spot; invite codes keep working and take none. Turning it on starts a fresh round. The cap stays the hard limit: saving with it on raises the cap, if needed, so the accounts now, plus the uses left on live invite codes, plus the open spots left all fit. At most 3 open sign-ups a day from one address; throwaway emails are refused. Over the API: POST /admin/open-signup {"open": true, "slots": 20} with your master key.</p></div>
<div class="card"><h2>Make an invite code</h2><form method="post" action="/admin/invites" class="filters">
<label>Uses <small>1 for one person</small><input type="number" name="max_uses" min="1" max="100" value="1" required></label>
<label>Expires in <small>days</small><input type="number" name="expires_in_days" min="1" max="90" value="14" required></label>
<label>Note <small>who it is for</small><input name="note" maxlength="200"></label>
<button class="btn primary" type="submit">Make the code</button></form>
<p class="dim small">The code is shown once. Conn keeps its fingerprint and last 4 characters. Your AI can do the same over MCP: conn_invite_create, conn_invite_list, conn_invite_revoke.</p></div>
<div class="card"><h2>Invites (${inv.invites.length})</h2><table><thead><tr><th>Code</th><th>Used</th><th>Expires</th><th>State</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
<div class="card" id="leads"><h2>Leads: ${leads.leads}</h2><p>Report requests, one per email: <b>${leads.leads}</b>. Opted in to updates: <b>${leads.opted_in}</b>.</p>
<p><a class="btn" href="/admin/leads.csv">Download the leads CSV</a></p><p class="dim small">Email, opted in, first asked and last sent. Only opted-in leads may get updates. The visitor's hashed address stays out of the CSV: it is for abuse checks only.</p></div>
<div class="card"><h2>Asked from the landing page (${reqs.length})</h2><table><thead><tr><th>Sent</th><th>For</th><th>What they wrote</th></tr></thead><tbody>${reqRows}</tbody></table></div></div>` });
  }
  async function adminAccountsPage(W) {
    const list = await site.commander.accountsList(W);
    const rows = list.map((a) => `<tr><td><b>${esc(a.username ?? "(no login)")}</b>${a.admin ? ` <span class="tag ok">admin</span>` : ""}<br><small class="dim">${esc(a.email ?? "")}${a.email ? ` · ${esc(a.email_status === "owner" ? "owner" : a.email_status)}` : ""}</small></td>
<td><small>${esc(day(a.created_at))}</small></td><td>${a.bots}</td><td>${a.tasks}</td><td><small>${a.last_active_at ? esc(ago(a.last_active_at, now())) : "never"}</small></td></tr>`).join("");
    return layout({ title: "Accounts", here: "/admin", signedIn: true, w: W, body: `<div class="page wide">
<h1>Accounts <small class="dim">${list.length}</small></h1><p class="lede">Every account on this Conn, with counts. No account's bots, tasks, facts or files are ever shown here.</p>
<div class="card"><table><thead><tr><th>Account</th><th>Created</th><th>Bots</th><th>Tasks</th><th>Last active</th></tr></thead><tbody>${rows}</tbody></table></div>
<p class="dim small">Emails are unverified until Conn has a mail service that can reach any address. <a href="/admin">Back to invites</a></p></div>` });
  }

  // ---------- the walkthrough ----------
  const STEPS = [
    ["Your master key", () => `<p>Your master key is the commander key. Whoever holds it can make bots, give them work and read results. It can approve facts and business rows your bots suggest. It cannot approve held results: only you can.</p>
<ul><li>Give it to the one AI you put in charge, for example Claude or ChatGPT, or a lead Grok Bot.</li><li>Never give it to a worker bot. They get their own keys.</li>
<li>Think someone saw it? <a href="/keys">Generate a new one</a>. The old one stops working at once, and every signed-in screen is signed out.</li></ul>`],
    ["Make a bot key", () => `<p>One key per bot. On the <a href="/keys">Bots</a> page, give the bot a name, its instructions, how often it checks for work (every 5 minutes unless you pick another), and its groups. New here? The <a href="/start">first steps</a> page makes your first bot with you.</p>
<ul><li>Conn shows a one-time connect code. It works once and dies in 30 minutes.</li><li>The bot trades it for its own bridge key. Only the bot ever sees that key. Conn keeps a fingerprint.</li>
<li>Change a bot's instructions or groups any time. It applies on the bot's next request. No new key needed.</li></ul>`],
    ["Connect a bot", (o) => `<p>Paste the prompt from the connect page to the bot. Or set it up over MCP or HTTP:</p>${snippet("g-mcp", botMcp(o))}${snippet("g-http", botHttp(o))}
<p>The bot then loops: check in, claim its next task, post progress, report the result with proof.</p>
<h2>Your AI has to stay running</h2><p>Conn hands out tasks; it doesn't run your AI. Whatever receives the connect code must stay alive and check in on its schedule. A chat you close goes quiet, and Conn marks it silent.</p>
<ul><li><b>A Grok bot (what we recommend).</b> Grok's scheduled tasks wake it every few minutes on their own, so it keeps checking in.</li>
<li><b>Claude Code</b> with <code>/loop</code> or a scheduled task.</li><li><b>Claude Desktop</b> with Conn as an MCP server and a schedule.</li>
<li><b>A small script on a server</b> that checks in on a timer.</li></ul><p>Whichever you pick, give it a bot key, never your master key.</p>
<h2>Keep your bots cheap</h2><p>Each task costs what its bot spends. Three habits keep it down: start a fresh chat for each task, keep the brief short, and give the bot only the facts the task needs. A task can name its facts (for example <code>facts: ["price_list"]</code>); with none named, the bot gets every fact its groups grant. The Bots page shows each bot's spend.</p>
<h2>Daily caps and spend</h2><p>On the Bots page, set a bot's caps per day (UTC): tasks it may claim, and dollars of spend it may reach. At the cap, the bot's next claim is refused with <code>cap reached</code> and the time it can claim again, and the board shows it as capped. Spend is what each bot reports with its progress notes and results (<code>spend_usd</code> and <code>tokens</code>), so it is labeled as reported by the bot, not measured by Conn.</p>
<h2>Files and spreadsheets</h2><p>A bot can attach files to a result or a progress note: CSV, XLSX, JSON, PDF, PNG, JPG, TXT or MD, up to 1.5 MB a file and 5 MB for one result. Bigger work is split into parts, or sent as a link. A spreadsheet can also come as a table, which you see on the task page with a CSV download.</p>`],
    ["Give a task", (o) => `<p>Ask your commander AI in plain words, for example: "Give quote-bot a task: follow up on the Smith quote, urgent." It calls <code>conn_assign_task</code>.</p>
<p>Or over HTTP, with your master key in CONN_MASTER_KEY:</p>${snippet("g-task", `curl -s -X POST ${o}/tasks -H "Authorization: Bearer $CONN_MASTER_KEY" \\\n  -H "content-type: application/json" -d '{"to":"quote-bot","title":"Follow up on the Smith quote","priority":"urgent"}'`)}
<p>The task waits in that bot's queue. Only that bot can see it or claim it.</p>`],
    ["Keep them in line", () => `<p>Many bots, one set of rules. Conn holds each bot to them, and the board shows you where to look.</p>
<ul><li><b>Proof or review.</b> A result without proof is never marked done. It waits for your review. So does work done while facts changed.</li>
<li><b>Your facts.</b> Add or edit a fact, such as your hours or prices, on the <a href="/database#facts">${CORPUS_LABEL}</a> page, signed in with your username and password. Change it once, and each bot whose groups hold it gets the new value the next time it reads its facts from Conn.</li>
<li><b>Suggested facts.</b> A bot can suggest a fact. No bot uses it until you approve it on the <a href="/database">${CORPUS_LABEL}</a> page, signed in with your username and password, or at your machine (<code>npm run owner -- approve &lt;id&gt;</code>), or your CEO bot approves it. A bot's own key can never approve.</li>
<li><b>Silent-bot flags.</b> Each bot checks in on its own schedule: every 1, 5 (the default), 15 or 30 minutes, or every hour. Miss about 3 check-ins (never less than 15 minutes) and it is flagged silent. Its tasks go back to the queue. Its gear turns red.</li>
<li><b>Groups decide what a bot sees.</b> A group is a role, like Front desk or Bookkeeping, with the facts that role needs. Put a bot in one or more <a href="/access">groups</a> and it sees every fact they hold, and nothing else. Take it out of a group and it loses those facts on its next request. Your AI can manage groups over MCP too.</li>
<li><b>Own lane only.</b> A bot sees only its own tasks and its groups' facts. Asking for another fact is refused and shows in the ship's log.</li>
<li><b>Revoke at once.</b> On the <a href="/keys">Bots</a> page, Revoke cuts a bot off on its next request. Its tasks go back to the queue.</li>
<li><b>Rate limits.</b> At most 100 tasks waiting per bot and 60 new tasks a minute, so no AI can flood a bot.</li></ul>`],
    ["Build your board through MCP", (o) => `<p>Connect your commander AI to Conn with your master key. In Claude Code or another MCP app, the settings look like this:</p>${snippet("g-cmcp", commanderMcp(o))}
<p>Then ask in plain words. Your AI uses <code>conn_dashboard_list</code>, <code>conn_dashboard_add_widget</code>, <code>conn_dashboard_update_widget</code> and <code>conn_dashboard_remove_widget</code>.</p>
<ul><li>"Show me what is on my Conn board."</li><li>"Add a dial for results to review. Watch at 2, alarm at 5."</li><li>"Add a scoreboard tile for tasks done today, and make it wide."</li>
<li>"Rank the leaderboard by speed and show the top 3."</li><li>"Add gears for quote-bot and books-bot only."</li><li>"Remove the ship's log."</li></ul>
<p>Widget kinds: dial, counter (scoreboard tile), leaderboard, gear, feed and spend (what the bots reported spending today, this week or this month, for the organization or one bot). The board refreshes itself every 20 seconds.</p>`],
  ];
  function guidePage(W, request, n) {
    const origin = new URL(request.url).origin;
    const [title, body] = STEPS[n - 1];
    const pills = STEPS.map(([t], i) => `<li><a href="/guide/${i + 1}"${i + 1 === n ? ' aria-current="step"' : ""}>${i + 1}. ${esc(t)}</a></li>`).join("");
    const nav = `<div class="row">${n > 1 ? `<a class="btn" href="/guide/${n - 1}">Back</a>` : ""}${n < STEPS.length ? `<a class="btn primary" href="/guide/${n + 1}">Next: ${esc(STEPS[n][0])}</a>` : `<a class="btn primary" href="/">Go to the board</a>`}</div>`;
    return layout({ title: `Guide: ${title}`, here: "/guide", signedIn: true, w: W, body: `<div class="page"><ol class="steps">${pills}</ol>
<h1>Step ${n}. ${esc(title)}</h1><div class="card">${body(origin)}</div>${nav}</div>` });
  }

  return {
    signedIn, sessionCookie,
    async fetch(request) {
      const url = new URL(request.url), path = url.pathname, method = request.method;
      if (method === "GET" && path === "/app.css") return asset(CSS, "text/css; charset=utf-8");
      if (method === "GET" && path === "/app.js") return asset(JS, "text/javascript; charset=utf-8");
      if (method === "GET" && (path === "/favicon.svg" || path === "/favicon.ico")) return asset(FAVICON, "image/svg+xml");

      // Owner API, commander key by header only: a one-time setup link, or the login set directly.
      if (path === "/owner/setup-link" || path === "/owner/login") {
        if (method !== "POST") return json({ error: "Not found." }, 404);
        if (!(await bearerCommander(request))) return json({ error: "Refused: only the master key (or setup key) can do this." }, 401);
        try {
          if (path === "/owner/setup-link") {
            const { token, expires_at } = await login.mintSetupToken();
            return json({ url: `${url.origin}/setup/${token}`, expires_at, note: "Works once, for 15 minutes. Shown once." });
          }
          let b = {};
          try { b = JSON.parse(await request.text()); } catch {}
          // {email} alone changes only the email: username and password stay.
          if (b && typeof b === "object" && "email" in b && b.username === undefined && b.password === undefined)
            return json({ ...(await login.setEmail(b.email, "commander")), note: "Email saved. Username and password did not change." });
          return json({ ...(await login.set(b ?? {}, "commander")), note: "Login set. Every signed-in screen was signed out." });
        } catch (e) { if (e?.status) return json({ error: e.message }, e.status); throw e; }
      }

      if (method === "GET" && path === "/sign-in/key") return page(keyLanding());
      if (method === "POST" && path === "/sign-in") {
        if (!sameOrigin(request)) return page(landing("Sign in from this site's own page."), 403);
        const f = await form(request);
        if (f.has("key")) {
          const key = String(f.get("key") ?? "").trim();
          let ok = false;
          // The master key only. An org command key is for one organization's AI, never a sign-in.
          if (key) { try { const w = await core.identify(key); ok = w.role === "commander" && !w.orgKey; } catch {} }
          if (!ok) { await core.ownerLog({ actor: "unknown", via: "web" }, "sign_in_key_failed", `from ${clientIp(request)}`, { target: "login" }); return page(keyLanding("That key did not work."), 401); }
          await core.ownerLog({ actor: "master key", via: "web" }, "sign_in_key", `from ${clientIp(request)}`, { target: "login" });
          return go(await afterSignIn(), { "set-cookie": await sessionCookie(request, "k") });
        }
        const ok = await login.verify(String(f.get("username") ?? ""), String(f.get("password") ?? ""), clientIp(request));
        if (!ok) return page(landing("That username and password did not work. After 5 tries, wait 15 minutes.", !!site?.canVerify), 401);
        return go(await afterSignIn(), { "set-cookie": await sessionCookie(request, "p") });
      }
      if (method === "POST" && path === "/sign-out")
        return go("/", { "set-cookie": `${SESSION_COOKIE}=; Max-Age=0; ${cookieAttrs(request)}` });

      // The one-time setup link. Opening it does not use it up; saving does.
      const setup = /^\/setup\/(conn_s_[A-Za-z0-9_-]{20,80})$/.exec(path);
      if (setup) {
        const t = setup[1];
        if (method === "GET") return (await login.checkSetupToken(t)) ? page(setupPage(t)) : page(setupPage(t, "", "dead"), 410);
        if (method !== "POST") return json({ error: "Not found." }, 404);
        if (!sameOrigin(request)) return page(setupPage(t, "Refused: that form came from another site."), 403);
        const f = await form(request);
        if (f.get("password") !== f.get("password2")) return page(setupPage(t, "The two passwords do not match."), 400);
        try {
          await login.redeemSetupToken(t, { username: f.get("username"), email: f.get("email"), password: f.get("password") });
        } catch (e) {
          if (e?.status === 410) return page(setupPage(t, "", "dead"), 410);
          if (e?.status) return page(setupPage(t, e.message), e.status);
          throw e;
        }
        return go(await afterSignIn(), { "set-cookie": await sessionCookie(request, "p") });
      }

      const isPage = (method === "GET" && /^\/(board(\/live)?|start|welcome|keys|account|database|orgs|audit(\.csv)?|spend\.csv|task(\/new|\/\d+(\/(files\/\d+|table\.csv))?)?|access(\/[a-z0-9-]+)?|sources|keep-running|guide(\/\d|\/bring-your-bots)?|roadmap|rules|feedback-admin|feedback(\/\d+\/screenshot\/\d+)?|data-choice|product-data|wiki(\/[a-z0-9-]+(\/edit)?)?|database\/tables\/[a-z0-9-]+(\/rows\/\d+)?|admin(\/accounts|\/leads\.csv)?)?$/.test(path))
        || (method === "POST" && /^\/(welcome\/done|start\/bot|board\/reset|sources(\/[a-z][a-z0-9-]{1,39}\/(rotate|grant|delete))?|account(\/email(-files)?|\/verify-email|\/silent-alerts|\/delete(\/cancel)?)?|rules(\/\d+\/delete)?|task\/(new|\d+\/(accept|answer))|feedback-admin\/\d+\/status|org|orgs(\/[a-z0-9-]+\/(rename|key(\/revoke)?))?|keys\/master\/rotate|keys\/bots(\/[a-z0-9-]+\/(revoke|code|interval|archive|restore|delete|move|caps|teach))?|keys\/apps\/\d+\/revoke|roadmap\/[a-z0-9-]+\/vote|feedback|data-choice|export|wiki\/(new|[a-z0-9-]+\/(edit|delete|restore))|account\/product-data|survey(\/skip)?|admin\/(invites(\/\d+\/revoke)?|cap|open-signup)|access(\/[a-z0-9-]+(\/delete)?)?|database\/(suggestions\/\d+\/(approve|reject)|facts(\/[a-z][a-z0-9_]*\/delete)?|(?:rows|requests)\/\d+\/(approve|reject)|tables\/[a-z0-9-]+(\/(hide|show|rows(\/\d+(\/delete)?)?))?))$/.test(path));
      // /orgs and /audit are pages for a browser and API routes for a key in the Authorization header.
      const apiFirst = request.headers.get("authorization") && /^\/(orgs|wiki(\/[a-z0-9-]+)?|audit(\.csv)?|roadmap(\/[a-z0-9-]+\/vote)?|feedback|rules|admin\/(accounts|invites(\/\d+\/revoke)?|open-signup)|sources(\/[a-z][a-z0-9-]{1,39}\/(rotate|grant))?)$/.test(path);
      if (!isPage || apiFirst) return api.fetch(request);

      const via = await signedIn(request);
      if (!via) {
        if (path === "/board/live") return new Response("Signed out.", { status: 401, headers: { "cache-control": "no-store" } });
        if (method === "GET" && path === "/") return page(landing());
        if (method === "GET" && path === "/guide/bring-your-bots") return page(bringPage({ origin: url.origin }));
        return method === "GET" ? go("/") : page(landing("Sign in first."), 401);
      }
      if (method === "POST" && !sameOrigin(request)) return page(landing("Refused: that form came from another site."), 403);

      // Who this is, for the audit trail, and which organization the page is about (the current one).
      const info0 = via === "p" ? await login.info() : null;
      const orgs = await store.listOrgs();
      const org = await core.currentOrg();
      const W = { role: "commander", actor: info0 ? `owner:${info0.username}` : "master key", via: via === "header" ? "http" : "web",
        org, orgs, orgName: orgs.find((o) => o.id === org)?.name ?? org, account, isAdmin, user: info0?.username ?? "" };

      try {
        if (method === "GET") {
          // The one-time product-data choice, before any other page (not the first-run key screen, not downloads).
          if (via !== "header" && !(await core.product.choice()).state && (await store.getSetting("onboarded")) === "1"
            && !/^\/(data-choice|product-data|welcome|board\/live|account|feedback\/\d+\/screenshot\/\d+|task\/\d+\/(files\/\d+|table\.csv)|audit\.csv|spend\.csv)$/.test(path)) return go("/data-choice");
          // Opt-in product data: the page pattern only (never an id), and only while it is on. Not the 20-second board refresh.
          if (path !== "/board/live") await core.product.count("page", pagePattern(path));
          if (path === "/data-choice") return page(dataChoicePage(W));
          if (path === "/product-data") return page(await productDataPage(W, request));
          if (path === "/roadmap") return page(await roadmapPage(W, request));
          if (path === "/rules") return page(await rulesPage(W, request));
          if (path === "/feedback") return page(await feedbackPage(W, request));
          if (path === "/feedback-admin") return W.isAdmin ? page(await feedbackAdminPage(W, request)) : adminOnly(W);
          const fs = /^\/feedback\/(\d+)\/screenshot\/(\d+)$/.exec(path);
          if (fs) {
            if (via === "header") return json({ error: "Refused: screenshots open only for the owner, signed in on the page." }, 403);
            const shot = await core.product.screenshot(W, fs[1], fs[2]);
            return new Response(fromB64(shot.base64), { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox",
              "x-frame-options": "DENY", "content-type": shot.mime, "content-disposition": `inline; filename="${shot.name.replace(/"/g, "_")}"` } });
          }
          if (path === "/" || path === "/board") return page(await boardPage(W, request));
          if (path === "/board/live") return page(boardInner(await C.dashboard(W)));
          if (path === "/start") return page(await startPage(W, via));
          if (path === "/welcome") return page(await welcomePage(W, request));
          if (path === "/keys") {
            // The silent-bot email links here with its organization: switch to it first.
            const want = url.searchParams.get("org");
            if (want && want !== W.org && W.orgs.some((o) => o.id === want)) { await C.setCurrentOrg(W, want); return go(path); }
            return page(await keysPage(W, request));
          }
          if (path === "/access") return page(await groupsPage(W, request));
          if (path === "/sources") return page(await sourcesPage(W, request));
          if (path === "/keep-running") return page(keepRunningPage(W, request));
          if (path.startsWith("/access/")) { const html = await groupEditPage(W, request, path.slice(8)); return html ? page(html) : go("/access"); }
          if (path === "/database") return page(await databasePage(W, request, via));
          const ct = /^\/database\/tables\/([a-z0-9-]+)(?:\/rows\/(\d+))?$/.exec(path);
          if (ct) {
            if (ct[1] === "facts") return go("/database#facts");
            try { return page(ct[2] ? (via === "p" ? await corpusRowPage(W, ct[1], ct[2]) : await corpusTablePage(W, request, via, ct[1], NEED_PASSWORD)) : ct[1] === "new" ? await corpusNewPage(W, via) : await corpusTablePage(W, request, via, ct[1])); }
            catch (e) { if (e?.status === 404) return page(await databasePage(W, request, via, note("That is not in this organization.")), 404); throw e; }
          }
          if (path === "/orgs") return page(await orgsPage(W, request));
          if (path === "/task") return page(await tasksPage(W, request));
          if (path === "/wiki") return page(await wikiListPage(W));
          if (path === "/wiki/new") return page(await wikiEditPage(W));
          const wk = /^\/wiki\/([a-z0-9-]+)(\/edit)?$/.exec(path);
          if (wk) {
            try { return page(wk[2] ? await wikiEditPage(W, await C.wikiGet(W, wk[1])) : await wikiPage(W, wk[1], url.searchParams.get("v"))); }
            catch (e) { if (e?.status === 404) return page(await wikiListPage(W, "That page is not in this organization."), 404); throw e; }
          }
          if (path === "/task/new") return page(await newTaskPage(W));
          const tk = /^\/task\/(\d+)(?:\/(?:files\/(\d+)|(table\.csv)))?$/.exec(path);
          if (tk) {
            // A task link from an email names its organization: switch to it first.
            const want = url.searchParams.get("org");
            if (want && want !== W.org && W.orgs.some((o) => o.id === want)) { await C.setCurrentOrg(W, want); return go(path); }
            if (!tk[2] && !tk[3]) { const html = await taskPage(W, request, tk[1], via); return html ? page(html) : go("/task"); }
            // Downloads: the owner's browser session only. A key, even the master key, cannot download.
            if (via === "header") return json({ error: "Refused: files download only for the owner, signed in on the page." }, 403);
            const own = core.ownerAt(W.org);
            const t = await own.taskView(tk[1]);
            const safe = { "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox", "x-frame-options": "DENY" };
            if (tk[3]) {
              if (!t.table) return go(`/task/${t.id}`);
              return new Response(tableCsv(t.table), { headers: { ...safe, "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="task-${t.id}.csv"` } });
            }
            const file = await own.fileContent(t.id, tk[2], W.actor);
            const inline = url.searchParams.get("inline") === "1" && file.mime.startsWith("image/");
            return new Response(fromB64(file.base64), { headers: { ...safe, "content-type": inline ? file.mime : "application/octet-stream",
              "content-disposition": `${inline ? "inline" : "attachment"}; filename="${file.name.replace(/"/g, "_")}"` } });
          }
          if (path === "/audit") return page(await auditPage(W, request));
          if (path === "/spend.csv") {
            return new Response(spendCsv(await C.spend(W)), { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="conn-spend.csv"', "cache-control": "no-store", "x-content-type-options": "nosniff" } });
          }
          if (path === "/audit.csv") {
            const rows = await C.auditQuery(W, { ...auditFiltersOf(request).query, limit: 5000 });
            return new Response(auditCsv(rows), { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="conn-audit.csv"', "cache-control": "no-store", "x-content-type-options": "nosniff" } });
          }
          if (path === "/account") return page(await accountPage(W, request, via));
          if (path === "/admin/leads.csv") {
            if (!isAdmin || !site) return go("/");
            return new Response(leadsCsv((await site.commander.leads(W)).rows), { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="conn-report-leads.csv"', "cache-control": "no-store", "x-content-type-options": "nosniff" } });
          }
          if (path === "/admin" || path === "/admin/accounts") {
            if (!isAdmin || !site) return go("/");
            return page(path === "/admin" ? await adminPage(W, request) : await adminAccountsPage(W));
          }
          if (path === "/guide/bring-your-bots") return page(bringPage({ signedIn: true, w: W, origin: url.origin }));
          const n = path === "/guide" ? 1 : Number(path.slice(7));
          if (n >= 1 && n <= STEPS.length) return page(guidePage(W, request, n));
          return go("/guide");
        }
        const f = await form(request);
        if (path === "/welcome/done") { await store.setSetting("onboarded", "1"); return go((await core.product.choice()).state ? "/" : "/data-choice"); }
        if (path === "/data-choice" || path === "/account/product-data") {
          await core.product.setChoice(W, String(f.get("choice") ?? "off") === "on");
          const next = String(f.get("next") ?? "/");
          if (next === "/product-data") return page(await productDataPage(W, request, "Saved."));
          // The one-time question goes on to the first steps until they are done.
          if (path === "/data-choice" && next === "/" && !(await core.ownerAt(W.org).startState()).done) return go("/start");
          return go(/^\/[a-z-]*$/.test(next) ? next : "/");
        }
        if (path === "/survey") {
          try { await core.product.answerSurvey(W, { rating: f.get("rating") || undefined, text: String(f.get("text") ?? "") }); }
          catch (e) { if (e?.status) return page(await boardPage(W, request), 200); throw e; }
          return go("/");
        }
        if (path === "/survey/skip") { await core.product.skipSurvey(W); return go("/"); }
        // The wiki: make, change, delete and bring back a version, as the signed-in owner.
        const ww = /^\/wiki\/(new|[a-z0-9-]+)(?:\/(edit|delete|restore))?$/.exec(path);
        if (ww) {
          const vals = { title: String(f.get("title") ?? "").slice(0, WIKI_LIMITS.title), slug: String(f.get("slug") ?? "").trim().slice(0, 60), body: String(f.get("body") ?? "").slice(0, WIKI_LIMITS.body).replace(/\r\n/g, "\n"),
            all_bots: f.get("all_bots") === "0" ? "0" : "1", groups: f.getAll("groups").map(String), base_version: String(f.get("base_version") ?? "") };
          const args = { title: vals.title, body: vals.body, all_bots: vals.all_bots === "1", groups: vals.all_bots === "1" ? [] : vals.groups };
          try {
            if (ww[1] === "new") { const p = await C.wikiCreate(W, { ...args, ...(vals.slug ? { slug: vals.slug } : {}) }); return go(`/wiki/${p.slug}`); }
            if (ww[2] === "edit") { await C.wikiSave(W, ww[1], { ...args, base_version: vals.base_version }); return go(`/wiki/${ww[1]}`); }
            if (ww[2] === "delete") { await C.wikiDelete(W, ww[1]); return page(await wikiListPage(W, "Page deleted."), 200); }
            if (ww[2] === "restore") {
              const h = await C.wikiHistory(W, ww[1]);
              const v = h.versions.find((x) => x.version === Number(f.get("version")));
              if (!v) return page(await wikiPage(W, ww[1], null, "That version is no longer kept."), 404);
              await C.wikiSave(W, ww[1], { title: v.title, body: v.body, all_bots: v.all_bots, groups: v.groups });
              return go(`/wiki/${ww[1]}`);
            }
          } catch (e) {
            if (!e?.status) throw e;
            if (e.status === 404) return page(await wikiListPage(W, e.message), 404);
            if (ww[1] === "new") return page(await wikiEditPage(W, null, e.message, vals), e.status);
            if (ww[2] === "edit") return page(await wikiEditPage(W, await C.wikiGet(W, ww[1]), e.message, vals), e.status);
            return page(await wikiPage(W, ww[1], null, e.message), e.status);
          }
        }
        // A new task, with an optional "Then hand to" step. Made as the signed-in owner (never a key).
        if (path === "/task/new") {
          const str = (k, max) => String(f.get(k) ?? "").slice(0, max);
          const v = { to: str("to", 40), title: str("title", 200), brief: str("brief", 20_000), priority: str("priority", 10), kind: str("kind", 40),
            then_to: str("then_to", 40), then_title: str("then_title", 200), then_brief: str("then_brief", 20_000), then_kind: str("then_kind", 40) };
          try {
            const made = await C.assignTask(W, { to: v.to, title: v.title, brief: v.brief, priority: v.priority === "urgent" ? "urgent" : "normal", kind: v.kind || undefined,
              next: v.then_to ? { to: v.then_to, title: v.then_title, brief_template: v.then_brief, ...(v.then_kind ? { kind: v.then_kind } : {}) } : undefined });
            return go(`/task/${made.id}`);
          } catch (e) { if (e?.status) return page(await newTaskPage(W, e.message, v), e.status); throw e; }
        }
        const rv = /^\/roadmap\/([a-z0-9-]+)\/vote$/.exec(path);
        if (rv) { await core.product.vote(W, rv[1]); return go("/roadmap"); }
        if (path === "/rules") {
          try { await C.setRule(W, { kind: String(f.get("kind") ?? ""), action: String(f.get("action") ?? ""), group: String(f.get("group") ?? "") || undefined }); }
          catch (e) { if (e?.status) return page(await rulesPage(W, request, e.message), e.status); throw e; }
          return go("/rules");
        }
        // Export: the signed-in owner downloads the zip. Restricted facts only with both boxes ticked here.
        if (path === "/export") {
          if (via === "header") return json({ error: "Refused: use GET /export.zip with your master key." }, 403);
          // Restricted values: a person signed in with the password, like approvals. A key session gets the rest.
          if (f.get("include_sensitive") === "1" && via !== "p") return page(await orgsPage(W, request, "Sign in with your username and password to export restricted facts. A key session can export everything else."), 403);
          try {
            const out = await C.exportZip(W, { org: String(f.get("org") ?? "all"), include_sensitive: f.get("include_sensitive") === "1", confirmed: f.get("confirmed") === "1" });
            return new Response(out.bytes, { headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="${out.name}"`, "cache-control": "no-store", "x-content-type-options": "nosniff" } });
          } catch (e) { if (e?.status) return page(await orgsPage(W, request, e.message), e.status); throw e; }
        }
        const ta = /^\/task\/(\d+)\/accept$/.exec(path);
        if (ta) {
          // The owner, signed in with their password. No key accepts work, not even the master key.
          if (via !== "p") { const html = await taskPage(W, request, ta[1], via, note("Sign in with your username and password to accept a result. A key cannot.")); return html ? page(html, 403) : go("/task"); }
          try { await core.ownerAt(W.org).acceptResult(ta[1], W.actor); }
          catch (e) { if (e?.status) { const html = await taskPage(W, request, ta[1], via, note(e.message)); return html ? page(html, e.status) : go("/task"); } throw e; }
          return go(`/task/${ta[1]}`);
        }
        // The owner answers a bot's question on the task page. Any signed-in session: answering is not approving.
        const tw = /^\/task\/(\d+)\/answer$/.exec(path);
        if (tw) {
          try { await C.answerTask(W, tw[1], { answer: String(f.get("answer") ?? "") }); }
          catch (e) { if (e?.status) { const html = await taskPage(W, request, tw[1], via, note(e.message)); return html ? page(html, e.status) : go("/task"); } throw e; }
          return go(`/task/${tw[1]}`);
        }
        const rd = /^\/rules\/(\d+)\/delete$/.exec(path);
        if (rd) {
          try { await C.deleteRule(W, rd[1]); }
          catch (e) { if (e?.status) return page(await rulesPage(W, request, e.message), e.status); throw e; }
          return go("/rules");
        }
        const fa = /^\/feedback-admin\/(\d+)\/status$/.exec(path);
        if (fa) {
          if (!W.isAdmin) return adminOnly(W);
          try { await site.commander.adminFeedbackStatus(W, fa[1], String(f.get("status") ?? "")); }
          catch (e) { if (e?.status) return page(await feedbackAdminPage(W, request, e.message), e.status); throw e; }
          return go("/feedback-admin");
        }
        if (path === "/account/silent-alerts") { await C.setSilentAlerts(W, { on: f.get("on") === "1" }); return go("/account"); }
        if (path === "/account/delete") {
          // A person signed in with the password only: a key session (even the master key) cannot delete the account.
          if (via !== "p") return page(await accountPage(W, request, via, "Sign in with your username and password to delete your account. A key cannot."), 403);
          try { await site.requestAccountDelete(W, { confirm: String(f.get("confirm") ?? "") }); }
          catch (e) { if (e?.status) return page(await accountPage(W, request, via, e.message), e.status); throw e; }
          return go("/account");
        }
        if (path === "/account/delete/cancel") {
          try { await site.cancelAccountDelete(W); } catch (e) { if (e?.status) return page(await accountPage(W, request, via, e.message), e.status); throw e; }
          return go("/account");
        }
        if (path === "/feedback") {
          const shot = f.get("screenshot");
          let screenshot;
          if (shot && typeof shot === "object" && shot.size > 0) {
            if (shot.size > 1_500_000) return page(await feedbackPage(W, request, `That screenshot is ${mb(shot.size)}. The limit is 1.5 MB. Crop it or save it as a JPG.`), 413);
            screenshot = { name: shot.name || "screenshot.png", mime: shot.type || undefined, content_base64: toB64(new Uint8Array(await shot.arrayBuffer())) };
          }
          try {
            await core.product.submitFeedback(W, { kind: String(f.get("kind") ?? ""), text: String(f.get("text") ?? ""), rating: f.get("rating") || undefined,
              roadmap_item: f.get("roadmap_item") || undefined, screenshot });
          } catch (e) { if (e?.status) return page(await feedbackPage(W, request, e.message), e.status); throw e; }
          return page(await feedbackPage(W, request, "", "Thanks. We got it. Its status shows below."));
        }
        const ad = /^\/admin\/(?:invites(?:\/(\d+)\/revoke)?|cap|open-signup)$/.exec(path);
        if (ad) {
          if (!isAdmin || !site) return go("/");
          if (path === "/admin/cap") { await site.commander.setMaxAccounts(W, f.get("max_accounts")); return go("/admin"); }
          if (path === "/admin/open-signup") { await site.commander.setOpenSignup(W, { open: f.get("open") === "1", slots: f.get("slots") }); return go("/admin#open-signup"); }
          if (ad[1]) { await site.commander.inviteRevoke(W, ad[1]); return go("/admin"); }
          const made = await site.commander.inviteCreate(W, { max_uses: f.get("max_uses") ?? 1, expires_in_days: f.get("expires_in_days") ?? 14, note: String(f.get("note") ?? "") });
          const link = `${url.origin}/sign-up?code=${encodeURIComponent(made.code)}`;
          return page(await adminPage(W, request, `<div class="card warn"><h2>New invite code</h2><p><b>Copy it now.</b> Conn shows it once. ${made.max_uses} use${made.max_uses === 1 ? "" : "s"}, until ${esc(day(made.expires_at))}.</p>${keyBox("invite-code", made.code)}<p class="small">Or send this sign-up link:</p>${keyBox("invite-link", link)}</div>`));
        }
        const lc = /^\/keys\/bots\/([a-z0-9-]+)\/(archive|restore|delete)$/.exec(path);
        if (lc) {
          if (lc[2] === "archive") { await C.archiveBot(W, lc[1]); return go("/keys"); }
          if (lc[2] === "delete") {
            try { await C.deleteBot(W, lc[1], { confirm: String(f.get("confirm") ?? "") }); }
            catch (e) { if (e?.status) return page(await keysPage(W, request, note(e.message)), e.status); throw e; }
            return go("/keys");
          }
          return page(codePage(W, request, await C.restoreBot(W, lc[1])));
        }
        if (path === "/org") {
          await C.setCurrentOrg(W, String(f.get("org") ?? ""));
          const next = String(f.get("next") ?? "");
          const ref = request.headers.get("referer");
          let back = "/";
          try { if (ref && new URL(ref).origin === url.origin) back = new URL(ref).pathname; } catch {}
          return go(/^\/[a-z]*$/.test(next) ? next : back);
        }
        if (path === "/orgs") {
          try { await C.createOrg(W, { name: String(f.get("name") ?? "") }); }
          catch (e) { if (e?.status) return page(await orgsPage(W, request, e.message), e.status); throw e; }
          return go("/orgs");
        }
        // Connected apps: the signed-in owner revokes one on the Keys page. Its tokens stop at once.
        const ap = /^\/keys\/apps\/(\d+)\/revoke$/.exec(path);
        if (ap) {
          if (via === "header" || !site?.oauth) return json({ error: "Refused: revoke a connected app on the Bots page, signed in." }, 403);
          await site.oauth.revokeGrant(account, W, ap[1]);
          return go("/keys#connected-apps");
        }
        // Org command keys: the signed-in owner only (the core refuses a key in the Authorization header).
        const ok = /^\/orgs\/([a-z0-9-]+)\/key(\/revoke)?$/.exec(path);
        if (ok) {
          try {
            if (ok[2]) { const r = await C.revokeOrgKey(W, ok[1]); return page(await orgsPage(W, request, "", null, `The org command key for ${r.name} is revoked. It stopped working at once.`)); }
            return page(await orgsPage(W, request, "", await C.makeOrgKey(W, ok[1])));
          } catch (e) { if (e?.status) return page(await orgsPage(W, request, e.message), e.status); throw e; }
        }
        const rn = /^\/orgs\/([a-z0-9-]+)\/rename$/.exec(path);
        if (rn) {
          try { await C.renameOrg(W, rn[1], { name: String(f.get("name") ?? "") }); }
          catch (e) { if (e?.status) return page(await orgsPage(W, request, e.message), e.status); throw e; }
          return go("/orgs");
        }
        if (path === "/account/email-files") {
          if (!canEmail) return page(await accountPage(W, request, via, "Hosted only. This copy of Conn has no mail sender."), 400);
          const on = f.get("on") === "1";
          if (on && !(await login.info())?.email) return page(await accountPage(W, request, via, "Set your email first."), 400);
          const before = (await store.getSetting(EMAIL_SETTING)) === "1";
          await store.setSetting(EMAIL_SETTING, on ? "1" : "0");
          if (before !== on) await core.ownerLog(W, on ? "email_files_on" : "email_files_off", null, { target: "account", before: { email_files: before }, after: { email_files: on } });
          return page(await accountPage(W, request, via, "", on ? "Files from bots will be emailed to you." : "Files from bots will not be emailed."));
        }
        if (path === "/account/verify-email") {
          if (!site?.canVerify) return go("/account");
          try { const r = await site.sendVerify(account, { origin: url.origin }); return page(await accountPage(W, request, via, "", r.note)); }
          catch (e) { if (e?.status) return page(await accountPage(W, request, via, e.message), e.status); throw e; }
        }
        if (path === "/account/email") {
          try { await login.setEmail(String(f.get("email") ?? ""), via === "header" ? "commander" : "owner"); }
          catch (e) { if (e?.status) return page(await accountPage(W, request, via, e.message), e.status); throw e; }
          return page(await accountPage(W, request, via, "", "Email saved. Your username and password did not change."));
        }
        if (path === "/board/reset") { await C.dashboardReset(W); return go("/"); }
        if (path === "/account") {
          const info = await login.info();
          if (f.get("password") !== f.get("password2")) return page(await accountPage(W, request, via, "The two passwords do not match."), 400);
          if (info && via === "p") {
            const ok = await login.verify(info.username, String(f.get("current") ?? ""), clientIp(request));
            if (!ok) return page(await accountPage(W, request, via, "Your current password did not work. After 5 tries, wait 15 minutes."), 401);
          }
          try {
            await login.set({ username: f.get("username"), email: f.get("email"), password: f.get("password") }, via === "header" ? "commander" : "owner");
          } catch (e) { if (e?.status) return page(await accountPage(W, request, via, e.message), e.status); throw e; }
          // This browser stays signed in on the new password. Every other session is now invalid.
          return page(await accountPage(W, request, "p", "", "Saved. Sign in with your new username and password from now on."), 200,
            { "set-cookie": await sessionCookie(request, "p") });
        }
        if (path === "/keys/master/rotate") {
          const shown = await C.rotateMasterKey(W);
          // This browser stays signed in, on the new key. Every other session is now invalid.
          const extra = { "set-cookie": await sessionCookie(request, via === "header" ? "k" : via) };
          if (f.get("next") === "keys") {
            const notice = `<div class="card warn"><h2>Your new master key</h2><p><b>Copy it now.</b> Conn shows it once. The old key stopped working, and every other signed-in screen was signed out.</p>${keyBox("master-key", shown.master_key)}</div>`;
            return page(await keysPage(W, request, notice, shown.master_key), 200, extra);
          }
          return page(await welcomePage(W, request, shown), 200, extra);
        }
        if (path === "/keys/bots") {
          const groups = f.getAll("groups").map(String);
          const made = await C.createBot(W, { name: String(f.get("name") ?? "").trim(), instructions: String(f.get("instructions") ?? ""), groups,
            check_in_every_minutes: f.get("check_in_every_minutes") ?? 5 });
          return page(codePage(W, request, made));
        }
        // The Start page's bot: the first one only. Ticked, it may see hours and prices (basicsGroup: needs the owner's separate OK).
        if (path === "/start/bot") {
          if ((await core.ownerAt(W.org).startState()).bots.length) return page(await startPage(W, via, "You already have a bot. Make more on the Bots page."), 409);
          const name = String(f.get("name") ?? "").trim();
          if (!name) return page(await startPage(W, via, "Give the bot a name."), 400);
          try { return page(codePage(W, request, await C.createBot(W, { name, groups: f.get("basics") === "1" ? [await basicsGroup(W)] : [] }), true)); }
          catch (e) { if (e?.status) return page(await startPage(W, via, e.message), e.status); throw e; }
        }
        if (path === "/access") {
          try { await C.createGroup(W, { name: String(f.get("name") ?? "").trim(), description: String(f.get("description") ?? ""), facts: f.getAll("facts").map(String) }); }
          catch (e) { if (e?.status) return page(await groupsPage(W, request, e.message), e.status); throw e; }
          return go("/access");
        }
        const ga = /^\/access\/([a-z0-9-]+)(\/delete)?$/.exec(path);
        if (ga) {
          if (ga[2]) { await C.deleteGroup(W, ga[1], { force: f.get("force") === "1" }); return go("/access"); }
          await C.updateGroup(W, ga[1], { name: String(f.get("name") ?? "").trim(), description: String(f.get("description") ?? ""), facts: f.getAll("facts").map(String) });
          const want = new Set(f.getAll("members").map(String));
          for (const b of await C.listBots(W)) {
            if (b.status === "archived") continue; // not on the form, so its groups stay as they were
            const has = b.groups.includes(ga[1]);
            if (want.has(b.id) && !has) await C.setBotGroups(W, b.id, { groups: [...b.groups, ga[1]] });
            if (!want.has(b.id) && has) await C.setBotGroups(W, b.id, { groups: b.groups.filter((x) => x !== ga[1]) });
          }
          return go("/access");
        }
        if (/^\/database\/(rows|requests|tables)\//.test(path)) return await corpusPost(W, request, via, path, f);
        // The owner adds or edits facts, signed in with their password. A refused value is not echoed back: it may be a secret.
        if (path === "/database/facts") {
          const start = f.get("from") === "start";
          const again = async (message, status) => page(start ? await startPage(W, via, message) : await databasePage(W, request, via, note(message)), status);
          if (via !== "p") return again(FACT_PASSWORD, 403);
          const values = f.getAll("value").map(String), add = f.get("mode") !== "edit";
          // A typed name becomes a fact name: "Service area" is service_area.
          const list = f.getAll("name").map((n, i) => ({ name: String(n).trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, ""), value: values[i] ?? "" }));
          try { await core.ownerAt(W.org).saveFacts(list, { add }, W.actor); }
          catch (e) { if (e?.status) return again(e.message, e.status); throw e; }
          return go(start ? "/start" : "/database#facts");
        }
        const da = /^\/database\/(?:suggestions\/(\d+)\/(approve|reject)|facts\/([a-z][a-z0-9_]*)\/delete)$/.exec(path);
        if (da) {
          // The owner, signed in with their password. A key session cannot approve on the web.
          if (via !== "p") return page(await databasePage(W, request, via, note("Sign in with your username and password to do this. A key session cannot approve, reject or delete facts on this page.")), 403);
          const own = core.ownerAt(W.org);
          if (da[2] === "approve") await own.approve(da[1], W.actor);
          else if (da[2] === "reject") await own.reject(da[1], W.actor);
          else await own.deleteFact(da[3], W.actor);
          return go("/database");
        }
        if (path === "/sources") {
          // The key is typed once. It is never echoed back: a refusal shows the reason, never the key.
          try { await C.createSource(W, { name: String(f.get("name") ?? ""), base_url: String(f.get("base_url") ?? ""), auth_style: String(f.get("auth_style") ?? "bearer"),
            auth_name: String(f.get("auth_name") ?? ""), secret: String(f.get("secret") ?? ""), rate_per_minute: f.get("rate_per_minute") || undefined }); }
          catch (e) { if (e?.status) return page(await sourcesPage(W, request, e.message), e.status); throw e; }
          return go("/sources");
        }
        const so = /^\/sources\/([a-z][a-z0-9-]{1,39})\/(rotate|grant|delete)$/.exec(path);
        if (so) {
          try {
            if (so[2] === "rotate") await C.rotateSource(W, so[1], { secret: String(f.get("secret") ?? "") });
            else if (so[2] === "grant") await C.grantSource(W, so[1], { group: String(f.get("group") ?? ""), level: String(f.get("level") ?? "") });
            else await C.deleteSource(W, so[1]);
          } catch (e) { if (e?.status) return page(await sourcesPage(W, request, e.message), e.status); throw e; }
          return go("/sources");
        }
        const mv = /^\/keys\/bots\/([a-z0-9-]+)\/move$/.exec(path);
        if (mv) {
          const r = await C.moveBot(W, mv[1], { org: String(f.get("org") ?? "") });
          return page(await keysPage(W, request, `<div class="card"><p class="ok">${esc(r.note)}</p></div>`));
        }
        const cp = /^\/keys\/bots\/([a-z0-9-]+)\/caps$/.exec(path);
        if (cp) {
          // Blank means no cap. Whatever is not a number is refused by the core with a plain message.
          const num = (k) => { const v = String(f.get(k) ?? "").trim(); return v === "" ? null : Number(v); };
          try { await C.setBotCaps(W, cp[1], { daily_task_cap: num("daily_task_cap"), daily_spend_usd: num("daily_spend_usd") }); }
          catch (e) { if (e?.status) return page(await keysPage(W, request, `<div class="card"><p class="bad">${esc(e.message)}</p></div>`), e.status); throw e; }
          return go("/keys");
        }
        // One click after making a bot: a normal task with the teach-Conn brief.
        const tc = /^\/keys\/bots\/([a-z0-9-]+)\/teach$/.exec(path);
        if (tc) { const made = await C.assignTask(W, { to: tc[1], title: TEACH_CONN_TITLE, brief: TEACH_CONN_BRIEF }); return go(`/task/${made.id}`); }
        const iv = /^\/keys\/bots\/([a-z0-9-]+)\/interval$/.exec(path);
        if (iv) { await C.updateBot(W, iv[1], { check_in_every_minutes: f.get("check_in_every_minutes") }); return go("/keys"); }
        const m = /^\/keys\/bots\/([a-z0-9-]+)\/(revoke|code)$/.exec(path);
        if (m[2] === "revoke") { await C.revokeBot(W, m[1]); return go("/keys"); }
        const bot = (await C.listBots(W)).find((b) => b.id === m[1]);
        return page(codePage(W, request, { bot: bot ?? { name: m[1] }, ...(await C.newEnrollCode(W, m[1])) }));
      } catch (e) {
        await core.product.count("error", e?.status ? `page ${e.status}` : "page 500");
        if (e?.status) return page(layout({ title: "Refused", signedIn: true, w: W, body: `<div class="page"><h1>That did not work</h1><div class="card"><p class="bad">${esc(e.message)}</p><a class="btn" href="/keys">Keys</a> <a class="btn" href="/">Board</a></div></div>` }), e.status);
        throw e;
      }
    },
  };
}

// ---------- the public site: landing page, sign-up, requests ----------
// Signed out, a visitor sees the landing page at /, the sign-in page and the sign-up page. Nothing
// else answers without a session or a key. Signed in, / is that account's board.
const clientIpOf = (request) => request.headers.get("cf-connecting-ip") ?? request.headers.get("x-conn-client-ip") ?? "unknown";
const signInCard = (message = "", reset = false) => `<div class="card" id="sign-in"><h2>Already in the beta? Sign in</h2><form method="post" action="/sign-in"><label>Username
<input name="username" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="64" required></label>
<label>Password<input type="password" name="password" autocomplete="current-password" maxlength="200" required></label>
<button class="btn primary" type="submit">Sign in</button></form>${note(message)}
<p class="dim small">${reset ? `<a href="/forgot">Forgot your password?</a> · ` : ""}<a href="/sign-in/key">Sign in with key instead</a></p></div>`;
// The report form (lead gen): the email only, and one opt-in box, unticked.
const reportForm = (id) => `<form method="post" action="/request" id="${id}"><input type="hidden" name="kind" value="report_request">
<label>Your email<input type="email" name="email" autocomplete="email" maxlength="200" required></label>
<label class="optin"><input type="checkbox" name="updates" value="1"><span>${esc(UPDATES_LABEL)}</span></label>
<label class="hp" aria-hidden="true">Leave this empty<input name="website" tabindex="-1" autocomplete="off"></label>
<button class="btn" type="submit">Send me the report</button>
<p class="dim small">We email you the report once. No list unless you tick the box. Unsubscribe any time.</p></form>`;
const requestForm = (kind, button, id) => kind === "report_request" ? reportForm(id) : `<form method="post" action="/request" id="${id}"><input type="hidden" name="kind" value="${kind}">
<label>Your name<input name="name" autocomplete="name" maxlength="100" required></label>
<label>Your email<input type="email" name="email" autocomplete="email" maxlength="200" required></label>
<label>Note <small>optional${kind === "invite_request" ? ": what your bots do" : ""}</small><textarea name="note" rows="2" maxlength="1000"></textarea></label>
<label class="hp" aria-hidden="true">Leave this empty<input name="website" tabindex="-1" autocomplete="off"></label>
<button class="btn${kind === "invite_request" ? " primary" : ""}" type="submit">${esc(button)}</button></form>`;

export function publicLanding(copy, { cap, notice = "", bad = false, reset = false } = {}) {
  const L = copy;
  const join = openNow(cap)
    ? `<p><b>${spotsLine(cap)}</b> Free during the beta. No code needed. <a class="btn primary" href="/sign-up">Join the hosted beta</a></p>`
    : cap.full || cap.open
    ? `<p><b>The beta is full right now.</b> Ask for an invite below and we will write when a spot opens.${cap.full ? "" : ` Have a code? <a href="/sign-up">Use it here</a>.`}</p>`
    : `<p>Invite only for now, and free during the beta. Have a code? <a class="btn primary" href="/sign-up">Join the hosted beta</a></p>`;
  return layout({ title: L.title, body: `<div class="land">
${notice ? `<div class="card"><p class="${bad ? "bad" : "ok"}">${esc(notice)}</p></div>` : ""}
<section class="hero"><div><span class="pill">Hosted beta · free during the beta${openNow(cap) ? ` · ${esc(spotsLine(cap))}` : ""}</span><h1>${esc(L.headline)}</h1>
<p class="lede">${esc(L.sentence)}</p>
<div class="row"><a class="btn primary" href="#join">Join the hosted beta</a><a class="btn" href="${esc(L.repo)}">Free and open source: run it yourself</a></div></div>
${signInCard("", reset)}</section>
<h2>${esc(L.whyTitle)}</h2><div class="card">${L.why.map((p) => `<p>${esc(p)}</p>`).join("")}${L.signature ? `<p class="sig">${esc(L.signature)}</p>` : ""}</div>
<h2>What goes wrong, and what Conn does about it</h2>
<div class="pains">${L.pains.map((p) => `<div class="card"><h3>${esc(p.pain)}</h3><p class="dim">${esc(p.detail)}</p><p class="fix"><b>Conn:</b> ${esc(p.fix)}</p></div>`).join("")}</div>
<h2>How it works</h2><ol class="how">${L.steps.map((s) => `<li><b>${esc(s.title)}</b><p>${esc(s.body)}</p></li>`).join("")}</ol>
<div class="card"><p><b>Already run bots in Grok, ChatGPT or Claude?</b> You don't need new ones. Paste a connect prompt into the chat you already use, and that bot keeps its memory and starts reporting to Conn. <a href="/guide/bring-your-bots">Bring the bots you already have</a></p></div>
<div class="duo">
<div class="card"><h2>Free and open source</h2><p>Run it yourself: one command on your own computer, the same code as the hosted beta.</p><a class="btn" href="${esc(L.repo)}">Free and open source: run it yourself</a></div>
<div class="card" id="join"><h2>Join the hosted beta</h2>${join}<h3>Ask for an invite</h3>${requestForm("invite_request", "Ask for an invite", "ask")}</div></div>
<div class="card" id="report"><h2>${esc(L.report.title)}: ${esc(L.report.subtitle)}</h2><p>${esc(L.report.body)}</p>${requestForm("report_request", "Send me the report", "get-report")}</div>
<p class="dim small">Free during the beta. No card.</p></div>` });
}

// Open sign-up: spots left in this round, shown while it is open.
const openNow = (cap) => !!cap?.open && cap.spots_left > 0 && !cap.full;
const spotsLine = (cap) => `${cap.spots_left} of ${cap.open_slots} beta spot${cap.open_slots === 1 ? "" : "s"} left.`;
const signUpFields = (values) => `<label>Username <small>for example first.last</small><input name="username" value="${esc(values.username ?? "")}" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="64" required></label>
<label>Email <small>we use it to reach you about the beta; we send a link to confirm it</small><input type="email" name="email" value="${esc(values.email ?? "")}" autocomplete="email" maxlength="200" required></label>
<label>Password <small>at least 8 characters</small><input type="password" name="password" autocomplete="new-password" minlength="8" maxlength="200" required></label>
<label>Password again<input type="password" name="password2" autocomplete="new-password" minlength="8" maxlength="200" required></label>
<label class="hp" aria-hidden="true">Leave this empty<input name="website" tabindex="-1" autocomplete="off"></label>`;
const agreeLine = `<p class="dim small">By creating an account you agree to the <a href="/terms">Terms</a> and the <a href="/privacy">Privacy Policy</a>.</p>`;
export function signUpPage({ cap, code = "", message = "", values = {} } = {}) {
  const open = openNow(cap);
  // Open spots gone but room under the cap: the beta reads as full, and a code still works.
  if (cap.open && !open && !cap.full) return layout({ title: "Join the beta", body: `<div class="page"><h1>The beta is full</h1>
<p class="lede">The open spots are taken. Ask for an invite and we will write when a spot opens.</p>
${message ? note(message) : ""}<div class="card">${requestForm("invite_request", "Ask for an invite", "ask")}</div>
<div class="card"><h2>Have an invite code?</h2><form method="post" action="/sign-up">
<label>Beta invite code<input name="code" value="${esc(code)}" autocapitalize="characters" spellcheck="false" maxlength="40" required></label>
${signUpFields(values)}${agreeLine}<button class="btn primary" type="submit">Make my account</button></form></div>
<p class="dim small">Already in? <a href="/sign-in">Sign in</a></p></div>` });
  if (open) return layout({ title: "Join the beta", body: `<div class="page"><h1>Join the hosted beta</h1>
<p class="lede"><b>${esc(spotsLine(cap))}</b> Free during the beta. No card. No code needed.</p>
<div class="card"><form method="post" action="/sign-up">
${signUpFields(values)}
<label>Invite code <small>optional: only if someone gave you one</small><input name="code" value="${esc(code)}" autocapitalize="characters" spellcheck="false" maxlength="40"></label>
${agreeLine}<button class="btn primary" type="submit">Make my account</button></form>${note(message)}</div>
<div class="card"><p>Next, Conn shows your master key once, the key your AI uses to run your fleet.</p></div>
<p class="dim small">Already in? <a href="/sign-in">Sign in</a></p></div>` });
  if (cap.full) return layout({ title: "Join the beta", body: `<div class="page"><h1>The beta is full</h1>
<p class="lede">We are letting people in a few at a time. Ask for an invite and we will write when a spot opens.</p>
${message ? note(message) : ""}<div class="card">${requestForm("invite_request", "Ask for an invite", "ask")}</div>
<p class="dim small">Already in? <a href="/sign-in">Sign in</a></p></div>` });
  return layout({ title: "Join the beta", body: `<div class="page"><h1>Join the hosted beta</h1>
<p class="lede">Invite only for now. Free during the beta. No card.</p>
<div class="card"><form method="post" action="/sign-up">
<label>Beta invite code<input name="code" value="${esc(code)}" autocapitalize="characters" spellcheck="false" maxlength="40" required></label>
${signUpFields(values)}
${agreeLine}<button class="btn primary" type="submit">Make my account</button></form>${note(message)}</div>
<div class="card"><p>No code? <a href="/#join">Ask for an invite</a>. Next, Conn shows your master key once, the key your AI uses to run your fleet.</p></div>
<p class="dim small">Already in? <a href="/sign-in">Sign in</a></p></div>` });
}

// site: the site (site.mjs). store: the base store. api: the HTTP door for every account (http.mjs over the site).
// copy: the landing words (landing-copy.mjs).
export function createSiteWeb({ site, store, api, now = () => Date.now(), canEmail = false, copy }) {
  const webs = new Map();
  const webFor = (account) => {
    let w = webs.get(account);
    if (!w) { w = createWeb({ core: site.connFor(account), store: store.forAccount(account), api, now, canEmail, account, site, isAdmin: account === "owner" }); webs.set(account, w); }
    return w;
  };
  const page = (html, status = 200, extra = {}) => new Response(html, { status, headers: { ...PAGE_HEADERS, ...extra } });
  const go = (location, extra = {}) => new Response(null, { status: 303, headers: { location, "cache-control": "no-store", ...extra } });
  // OAuth sign-in for MCP (migration 0015): metadata, registration, the consent screen and tokens.
  const oauthWeb = site.oauth ? createOAuthWeb({ site, store, now, webFor, layout, headers: PAGE_HEADERS, sameOrigin, clientIp: clientIpOf, sessionAccount, cookieOf, sessionCookieName: SESSION_COOKIE }) : null;
  const again = (request, f) => new Request(request.url, { method: "POST", headers: { ...Object.fromEntries(request.headers), "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams([...f].filter(([, v]) => typeof v === "string")) });

  // Which account a request is about: a key in the Authorization header, or the account in the session cookie.
  async function accountOf(request) {
    const auth = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1]?.trim();
    if (auth) { try { return (await site.identify(auth)).account; } catch { return null; } }
    const a = sessionAccount(cookieOf(request, SESSION_COOKIE));
    return a && (await store.getAccount(a)) ? a : null;
  }

  return {
    async fetch(request) {
      const url = new URL(request.url), path = url.pathname, method = request.method;
      if (method === "GET" && (path === "/app.css" || path === "/app.js" || path === "/favicon.svg" || path === "/favicon.ico")) return webFor("owner").fetch(request);
      if (oauthWeb && (path.startsWith("/oauth/") || path.startsWith("/.well-known/oauth-"))) { const r = await oauthWeb(request); if (r) return r; }
      const account = await accountOf(request);
      const w = webFor(account ?? "owner");
      const via = account ? await w.signedIn(request) : null;
      if (via) await site.touch(account);
      // Public, for everyone: signed out, signed in, or locked.
      if (method === "GET" && Object.hasOwn(LEGAL_PAGES, path)) return page(legalPage(path, !!via));
      // A locked account (deletion asked) sees only its Account page, where the deletion can be cancelled.
      if (via && account && (await store.getAccount(account))?.status === "locked" && !/^\/(account|account\/delete\/cancel|sign-out)$/.test(path)) return go("/account");

      // The sign-in form: the username, or the key, says which account.
      if (method === "POST" && path === "/sign-in") {
        if (!sameOrigin(request)) return w.fetch(request);
        let f; try { f = await request.formData(); } catch { f = new FormData(); }
        let target = "owner";
        if (f.has("key")) { try { target = (await site.identify(String(f.get("key") ?? "").trim())).account; } catch {} }
        else { const row = await store.loginByUsername(String(f.get("username") ?? "").trim().toLowerCase()); if (row) target = row.id; }
        return webFor(target).fetch(again(request, f));
      }
      // A setup link belongs to one account.
      const setup = /^\/setup\/(conn_s_[A-Za-z0-9_-]{20,80})$/.exec(path);
      if (setup) return webFor((await store.accountOfSetupToken(await sha256(setup[1]))) ?? "owner").fetch(request);

      const reset = site.canVerify;
      const simple = (title, body, status = 200, extra = {}) => page(layout({ title, body: `<div class="page"><h1>${esc(title)}</h1>${body}</div>` }), status, extra);
      const readForm = async () => { try { return await request.formData(); } catch { return new FormData(); } };
      // The email check link. Opening it does not use it up (mail scanners open links); the button does.
      const vt = /^\/verify-email\/(conn_e_[A-Za-z0-9_-]{20,80})$/.exec(path);
      if (vt) {
        if (method === "GET") return (await site.peekToken(vt[1], "verify"))
          ? simple("Confirm your email", `<div class="card"><form method="post" action="/verify-email/${esc(vt[1])}"><button class="btn primary" type="submit">Confirm my email</button></form></div>`)
          : simple("This link has expired", `<div class="card"><p>Links work once, for 24 hours. Send a new one from your Account page.</p><a class="btn" href="/account">Account</a></div>`, 410);
        if (method !== "POST" || !sameOrigin(request)) return go("/");
        try { await site.verifyEmail(vt[1]); } catch (e) { if (e?.status) return simple("That did not work", `<div class="card"><p class="bad">${esc(e.message)}</p></div>`, e.status); throw e; }
        return simple("Email confirmed", `<div class="card"><p class="ok">Thanks. Your email is confirmed.</p><a class="btn primary" href="/">Go to Conn</a></div>`);
      }
      // The stop link in the report email. Opening it changes nothing (mail scanners open links); the button does.
      const ut = /^\/report\/unsubscribe\/(conn_u_[A-Za-z0-9_-]{40,60})$/.exec(path);
      if (ut) {
        const gone = () => simple("Nothing to stop", `<div class="card"><p>This link is used up, or you are not on the updates list. Either way, no updates will come.</p><a class="btn" href="/">Conn</a></div>`, 410);
        if (method === "GET") return (await site.peekUnsubscribe(ut[1]))
          ? simple("Stop Conn updates?", `<div class="card"><p>One click and you are off the list. You will not get Conn updates.</p><form method="post" action="/report/unsubscribe/${esc(ut[1])}"><button class="btn primary" type="submit">Stop the updates</button></form></div>`)
          : gone();
        if (method !== "POST" || !sameOrigin(request)) return go("/");
        return (await site.unsubscribe(ut[1])) ? simple("You are off the list", `<div class="card"><p class="ok">Done. No more Conn updates.</p><a class="btn" href="/">Conn</a></div>`) : gone();
      }
      if (path === "/forgot") {
        if (!reset) return go("/sign-in");
        const form = (msg = "", done = "") => simple("Reset your password", `${done ? `<div class="card"><p class="ok">${esc(done)}</p></div>` : ""}<div class="card"><form method="post" action="/forgot">
<label>Username or email<input name="who" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="200" required></label>
<button class="btn primary" type="submit">Email me a reset link</button></form>${note(msg)}</div><p class="dim small"><a href="/sign-in">Back to sign in</a></p>`);
        if (method === "GET") return form();
        if (method !== "POST" || !sameOrigin(request)) return go("/forgot");
        const f = await readForm();
        try { const r = await site.requestReset(String(f.get("who") ?? ""), { ip: clientIpOf(request), origin: url.origin }); return form("", r.note); }
        catch (e) { if (e?.status) return page(layout({ title: "Reset your password", body: `<div class="page"><h1>Reset your password</h1>${note(e.message)}<p><a href="/forgot">Try again</a></p></div>` }), e.status); throw e; }
      }
      const rt = /^\/reset\/(conn_e_[A-Za-z0-9_-]{20,80})$/.exec(path);
      if (rt) {
        const dead = () => simple("This reset link has expired", `<div class="card"><p>Reset links work once, for 1 hour.</p><a class="btn" href="/forgot">Ask for a new one</a></div>`, 410);
        const form = (msg = "", status = 200) => simple("Pick a new password", `<div class="card"><form method="post" action="/reset/${esc(rt[1])}">
<label>New password <small>at least 8 characters</small><input type="password" name="password" autocomplete="new-password" minlength="8" maxlength="200" required></label>
<label>New password again<input type="password" name="password2" autocomplete="new-password" minlength="8" maxlength="200" required></label>
<button class="btn primary" type="submit">Save and sign in</button></form>${note(msg)}</div>`, status);
        if (method === "GET") return (await site.peekToken(rt[1], "reset")) ? form() : dead();
        if (method !== "POST" || !sameOrigin(request)) return go("/");
        const f = await readForm();
        if (f.get("password") !== f.get("password2")) return form("The two passwords do not match.", 400);
        let r;
        try { r = await site.resetPassword(rt[1], String(f.get("password") ?? "")); }
        catch (e) { if (e?.status === 410) return dead(); if (e?.status) return form(e.message, e.status); throw e; }
        return go("/", { "set-cookie": await webFor(r.account).sessionCookie(request, "p") });
      }

      if (path === "/sign-in" && method === "GET") return via ? go("/") : page(layout({ title: "Sign in", body: `<div class="page"><h1>Sign in</h1>${signInCard("", reset)}<p class="dim small">Not in yet? <a href="/sign-up">Join the beta</a></p></div>` }));
      if (path === "/sign-up") {
        if (via) return go("/");
        const cap = await site.capInfo();
        if (method === "GET") return page(signUpPage({ cap, code: (url.searchParams.get("code") ?? "").slice(0, 40) }));
        if (method !== "POST") return page(signUpPage({ cap }), 405);
        if (!sameOrigin(request)) return page(signUpPage({ cap, message: "Sign up from this site's own page." }), 403);
        let f; try { f = await request.formData(); } catch { f = new FormData(); }
        const values = { username: String(f.get("username") ?? ""), email: String(f.get("email") ?? "") };
        const code = String(f.get("code") ?? "");
        if (f.get("password") !== f.get("password2")) return page(signUpPage({ cap, code, values, message: "The two passwords do not match." }), 400);
        let made;
        try { made = await site.signUp({ ...values, password: String(f.get("password") ?? ""), code, website: String(f.get("website") ?? "") }, { ip: clientIpOf(request), origin: url.origin }); }
        catch (e) { if (e?.status) return page(signUpPage({ cap: await site.capInfo(), code, values, message: e.message }), e.status); throw e; }
        return go("/welcome", { "set-cookie": await webFor(made.account).sessionCookie(request, "p") });
      }
      if (path === "/request") {
        if (method !== "POST") return go("/");
        const cap = await site.capInfo();
        if (!sameOrigin(request)) return page(publicLanding(copy, { cap, notice: "Send this from this site's own page.", bad: true }), 403);
        let f; try { f = await request.formData(); } catch { f = new FormData(); }
        if (String(f.get("website") ?? "")) return page(publicLanding(copy, { cap, notice: "Thanks. We got it." })); // a bot filled the hidden field
        try {
          const r = await site.request({ kind: String(f.get("kind") ?? ""), name: String(f.get("name") ?? ""), email: String(f.get("email") ?? ""), note: String(f.get("note") ?? ""), updates: f.get("updates") },
            { ip: clientIpOf(request), origin: url.origin });
          return page(publicLanding(copy, { cap, notice: r.note }));
        } catch (e) { if (e?.status) return page(publicLanding(copy, { cap, notice: e.message, bad: true }), e.status); throw e; }
      }
      if (!via && method === "GET" && path === "/" && !request.headers.get("authorization")) return page(publicLanding(copy, { cap: await site.capInfo(), reset: site.canVerify }));
      return w.fetch(request);
    },
  };
}
