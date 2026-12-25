// The site: many accounts behind one door. Plain code, no HTTP.
//
// An account is one tenant. It has its own login, master key, organizations (and in them its bots,
// groups, facts, tasks, files and board), audit trail, feedback, votes and product-data choice.
// Each account runs on its own createConn over its own account store (store.forAccount(id)), so the
// rules in core.mjs never see another account's rows. Account #1, id "owner", holds every row made
// before accounts (migration 0008) and is the only admin.
//
// Who belongs to which account comes only from what is stored, never from what a caller says:
//   a master key or setup key: the account row with that fingerprint;
//   a bridge key or an enroll code: the account that owns the bot's organization;
//   a browser session: the account named in the signed cookie, checked against that account's secret.
//
// Admin (account #1 only) means: invite codes, the account cap, the accounts list with counts, and
// requests from visitors. Never another account's bots, tasks, facts, files, feedback or audit rows.
//
// Sign-up is by invite code, or, while the admin has open sign-up on, with no
// code: each such sign-up takes one of the round's open spots, at most 3 a day per visitor address,
// and never a throwaway email. The account cap stays the hard limit over both.
// Sign-up needs a username, password and email (and a code unless open). The email starts
// "unverified". With Resend set up (accountMail), Conn sends a one-time link that works
// for 24 hours; following it marks the email "verified". The account works either way. The owner can
// send the link again, at most 3 times an hour. Password reset by email: a one-time link, 1 hour.
// With no Resend key, both are hidden: Cloudflare's send_email reaches verified addresses only.
import { createConn, ConnError, sha256, auditEntry, actorOf, needFullKey } from "./core.mjs";
import { domainOf } from "./mailer.mjs";
import { FEEDBACK_STATUSES } from "./product.mjs";
import { createLogin, cleanLogin } from "./login.mjs";
import { REPORT_PDF } from "./report-pdf.mjs";
import { createOAuth, isOAuthToken } from "./oauth.mjs";

const fail = (status, message) => { throw new ConnError(status, message); };
const DAY = 86_400_000;
// Account delete: the owner asks, the account locks, and the purge runs after this grace.
export const DELETE_GRACE_MS = 7 * DAY;
export const DEFAULT_MAX_ACCOUNTS = 2; // the admin plus one
export const SIGNUP_LIMIT = { max: 5, windowMs: 3600_000 }; // sign-up tries per address per hour
export const REQUEST_LIMIT = { max: 5, windowMs: 3600_000 }; // invite and report requests per address per hour
export const BETA_FULL = "The beta is full for now. Ask for an invite and we will write when a spot opens.";
export const REQUEST_KINDS = ["invite_request", "report_request"];
export const VERIFY_MS = 24 * 3600_000, RESET_MS = 3600_000;
// The free report as lead gen. With a mailer, Conn emails the PDF to the visitor:
// at most once per address per 24 hours, and at most REPORT_IP_LIMIT report requests per visitor address a day.
export const REPORT_REPEAT_MS = DAY;
export const REPORT_IP_LIMIT = { max: 10, windowMs: DAY };
export const REPORT_SUBJECT = "Your report: what bot owners say breaks";
export const REPORT_SENT_NOTE = "Sent. Check your inbox for the report (and the spam folder, just in case).";
export const REPORT_LATER_NOTE = "Thanks. We will email the report.";
export const UPDATES_LABEL = "Also send me Conn updates, a few times a year.";
const UNSUB_TOKEN = /^conn_u_[A-Za-z0-9_-]{40,60}$/;
const unsubToken = () => "conn_u_" + btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const ticked = (v) => v === true || ["1", "on", "yes", "true"].includes(String(v ?? "").toLowerCase());
// The email. Running your own copy? Put your own words here. unsub: the stop link, only when they ticked the updates box.
export function reportEmailText({ origin, repo, unsub }) {
  return ["Hi,", "",
    "Here's the report you asked for: what bot owners say breaks, counted and grouped. The PDF is attached.", "",
    `Conn is built to fix those problems. It's free and open source: ${repo}`,
    `Or try the hosted beta, free while it's in beta: ${origin}/#join`, "",
    "The Conn team", "", "--",
    unsub ? `You asked for Conn updates, a few times a year. To stop them: ${unsub}`
      : "You get this one email because you asked for the report. You're not on any list."].join("\n");
}
export const VERIFY_PER_HOUR = 3, RESET_PER_HOUR = 3;
export const RESET_LIMIT = { max: 5, windowMs: 3600_000 }; // reset requests per address per hour
const linkToken = () => "conn_e_" + btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const pick = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
export const newInviteCode = () => `BETA-${pick(4)}-${pick(4)}`;
const ID_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";
const newAccountId = () => "a" + [...crypto.getRandomValues(new Uint8Array(9))].map((b) => ID_ALPHABET[b % ID_ALPHABET.length]).join("");
const randomHex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
const intIn = (v, name, lo, hi) => { const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) fail(400, `${name} must be a whole number from ${lo} to ${hi}.`); return n; };
const text = (v, name, max, required = false) => {
  const s = typeof v === "string" ? v.trim() : v == null ? "" : fail(400, `${name} must be text.`);
  if (required && !s) fail(400, `${name} is required.`);
  if (s.length > max) fail(400, `${name} is too long (max ${max}).`);
  return s;
};
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Open sign-up guards: at most 3 open sign-ups a day per visitor address,
// and a plain email check: the shape, and no well-known throwaway domain. No outside call.
export const OPEN_IP_LIMIT = { max: 3, windowMs: DAY };
export const DISPOSABLE_DOMAINS = new Set(["mailinator.com", "guerrillamail.com", "guerrillamail.net", "guerrillamail.org", "guerrillamailblock.com", "sharklasers.com",
  "grr.la", "10minutemail.com", "10minutemail.net", "temp-mail.org", "temp-mail.io", "tempmail.com", "tempmail.net", "tempmailo.com", "tempail.com", "tempr.email",
  "yopmail.com", "yopmail.net", "trashmail.com", "trashmail.de", "getnada.com", "nada.email", "dispostable.com", "maildrop.cc", "throwawaymail.com", "fakeinbox.com",
  "mailnesia.com", "mintemail.com", "emailondeck.com", "mohmal.com", "burnermail.io", "discard.email", "spamgourmet.com", "mytemp.email", "moakt.com",
  "tmpmail.org", "tmpmail.net", "tmail.ws", "mailcatch.com", "spam4.me", "getairmail.com", "inboxkitten.com", "mail.tm", "emailfake.com", "fakemail.net",
  "throwam.com", "33mailbox.com", "mailpoof.com", "dropmail.me", "minuteinbox.com", "tempinbox.com", "mail-temp.com", "luxusmail.org", "byom.de", "trbvm.com"]);
// null when the email looks fine, else "invalid" or "disposable".
export function emailProblem(email) {
  const e = String(email ?? "").trim().toLowerCase();
  const at = e.lastIndexOf("@");
  if (at < 1 || at > 64 || e.length > 200) return "invalid";
  const local = e.slice(0, at), domain = e.slice(at + 1);
  if (/[\s<>()[\]\\,;:"]/.test(local) || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return "invalid";
  const labels = domain.split(".");
  if (labels.length < 2 || labels.some((l) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) || !/^[a-z]{2,24}$/.test(labels.at(-1))) return "invalid";
  for (let i = 0; i < labels.length - 1; i++) if (DISPOSABLE_DOMAINS.has(labels.slice(i).join("."))) return "disposable";
  return null;
}

// store: the base store (account #1's, with forAccount and the site-level methods).
// maxAccounts: the cap from the environment (CONN_MAX_ACCOUNTS); the admin's setting wins over it.
// notifyFor(accountStore): optional, makes the "Email me files" hook for one account.
// mailFeedback: optional, emails feedback and visitor requests to the Conn team.
// accountMail: optional, send({ to, subject, text }) through Resend, for the email check and resets.
// alertFor(accountStore): optional, makes the silent-bot email hook for one account (mailer.mjs createSilentAlerter).
// askFor(accountStore): optional, makes the "a bot needs you" email hook for one account (mailer.mjs createAskAlerter).
// reportMail: optional, send({ to, subject, text, attachments }) for the free report (default: accountMail, i.e. Resend).
//   Unset (self-host): the report request is stored and the team is told, as before, and the visitor reads "We will email the report."
// repo: the free repo's address, for the report email.
export function createSite({ store, now = () => Date.now(), maxAccounts, notifyFor, mailFeedback, accountMail, alertFor, askFor, reportMail = accountMail, repo = "https://github.com/EnderTidal/conn", ...opts } = {}) {
  if (!store?.forAccount) throw new Error("createSite needs a store with forAccount");
  const conns = new Map();
  function connFor(account) {
    let c = conns.get(account);
    if (!c) {
      const s = store.forAccount(account);
      // Email features wait for the email check (open sign-up): with Resend set up, an
      // account made by open sign-up (no invite) gets files and silent alerts by email only once its email
      // is confirmed. The account itself works at once. Invited accounts and account #1 are as before.
      // Without Resend no check exists, and nothing changes.
      const gate = (hook) => async (arg) => {
        const row = accountMail && account !== "owner" ? await store.getAccount(account) : null;
        if (row && row.invite_id == null && row.email_status !== "verified") {
          await arg?.log?.("email_skipped", "the account email is not confirmed yet", null); return;
        }
        return hook(arg);
      };
      c = createConn({ store: s, account, now, mailFeedback, ...(notifyFor ? { notify: gate(notifyFor(s)) } : {}), ...(alertFor ? { silentAlert: gate(alertFor(s)) } : {}), ...(askFor ? { askAlert: gate(askFor(s)) } : {}), ...opts });
      conns.set(account, c);
    }
    return c;
  }
  const root = connFor("owner");
  const acctOf = (who) => who?.account ?? "owner";
  const touch = async (account) => { try { await store.touchAccount(account, now(), now() - 10 * 60_000); } catch {} };
  const siteLog = (action, detail = null, extra = {}) => store.appendSiteAudit(auditEntry({ at: now(), org_id: null, actor: "visitor", via: "web", action, detail, ...extra }));

  // OAuth sign-in for MCP (migration 0015): connected apps. Its rows name their account.
  const oauth = createOAuth({ store, now, connFor, siteLog });

  // ---------- keys: which account a key belongs to ----------
  // o.oauthResource: only the MCP door sends it (its own address). A sign-in token from a connected app
  // works there and nowhere else: every other route, page and sign-in form refuses it.
  async function identify(key, o = {}) {
    if (!key || typeof key !== "string") fail(401, "Refused: no key was sent.");
    if (isOAuthToken(key)) {
      if (!o.oauthResource) fail(401, "Refused: a sign-in token from a connected app works only at /mcp. Use a key here.");
      const g = await oauth.access(key, o.oauthResource);
      if ((await store.getAccount(g.account))?.status === "locked") fail(423, "This account is scheduled for deletion. Sign in and cancel it on the Account page to get it back.");
      const who = await connFor(g.account).identifyApp(g, o);
      await touch(g.account);
      return { ...who, account: g.account };
    }
    const h = await sha256(key);
    // An unknown key goes to account #1's check, which refuses it the same way as always.
    // A master key, an org command key (migration 0014) or a bridge key: each names exactly one account.
    const account = (await store.accountByKeyHash(h)) ?? (await store.accountOfOrgKey(h)) ?? (await store.accountOfBotKey(h)) ?? "owner";
    const row = await store.getAccount(account);
    if (row?.status === "locked") fail(423, "This account is scheduled for deletion. Sign in and cancel it on the Account page to get it back.");
    const who = await connFor(account).identify(key, o);
    await touch(account);
    return { ...who, account };
  }

  // Every call goes to the core of the caller's own account.
  const dispatch = (part, names = Object.keys(root[part])) => Object.fromEntries(names.map((n) => [n, (who, ...a) => connFor(acctOf(who))[part][n](who, ...a)]));

  // ---------- admin: account #1 only ----------
  async function isAdmin(account) { return Number((await store.getAccount(account))?.is_admin ?? 0) === 1; }
  async function needAdmin(who) {
    if (who?.role !== "commander") fail(403, "Refused: only the site admin can do this. A bridge key cannot.");
    needFullKey(who); // an org command key is never the admin, even in account #1
    if (who.oauth) fail(403, "Refused: a connected app never reaches the admin. Sign in on the site.");
    if (!(await isAdmin(acctOf(who)))) fail(403, "Refused: only the site admin can do this.");
  }
  const adminLog = (who, action, detail, extra = {}) => connFor(acctOf(who)).ownerLog(who, action, detail, extra);

  async function maxAccountsNow() {
    const set = Number(await store.getSiteSetting("max_accounts"));
    if (Number.isInteger(set) && set > 0) return set;
    const env = Number(maxAccounts);
    return Number.isInteger(env) && env > 0 ? env : DEFAULT_MAX_ACCOUNTS;
  }
  // Open sign-up: on or off, the round's spots, and how many are used.
  // spots_left is what the pages show: the round's spots left, never more than the cap has room for.
  async function openInfo() {
    const on = (await store.getSiteSetting("open_signup")) === "1";
    const slots = Math.max(0, Number(await store.getSiteSetting("open_slots")) || 0);
    const used = Math.max(0, Number(await store.getSiteSetting("open_slots_used")) || 0);
    return { open: on, open_slots: slots, open_used: used, open_left: Math.max(0, slots - used) };
  }
  async function capInfo() {
    const accounts = Number(await store.countAccounts()), max = await maxAccountsNow();
    const o = await openInfo();
    const spots_left = o.open ? Math.min(o.open_left, Math.max(0, max - accounts)) : 0;
    return { accounts, max_accounts: max, full: accounts >= max, ...o, spots_left };
  }
  const inviteState = (i) => (i.revoked_at ? "revoked" : i.expires_at <= now() ? "expired" : i.uses >= i.max_uses ? "used up" : "active");
  const inviteLine = (i) => ({ id: i.id, hint: i.hint, note: i.note, uses: i.uses, max_uses: i.max_uses, expires_at: i.expires_at,
    revoked_at: i.revoked_at ?? null, state: inviteState(i), created_at: i.created_at });

  const admin = {
    async inviteCreate(who, { max_uses = 1, expires_in_days = 14, note = "" } = {}) {
      await needAdmin(who);
      const uses = intIn(max_uses, "max_uses", 1, 100), days = intIn(expires_in_days, "expires_in_days", 1, 90);
      note = text(note, "note", 200);
      const code = newInviteCode();
      const expires_at = now() + days * DAY;
      const id = await store.insertInvite({ code_hash: await sha256(code), hint: code.slice(-4), note, max_uses: uses, expires_at, created_by: actorOf(who).actor, created_at: now() });
      await adminLog(who, "invite_created", `invite ${id}: ${uses} use${uses === 1 ? "" : "s"}, ${days} days`, { target: `invite:${id}`, after: { max_uses: uses, expires_at, note } });
      return { id, code, max_uses: uses, expires_at, note: note || null, shown_once: "Shown once. Conn keeps only its fingerprint and the last 4 characters." };
    },
    async inviteList(who) {
      await needAdmin(who);
      return { ...(await capInfo()), invites: (await store.listInvites()).map(inviteLine) };
    },
    async inviteRevoke(who, id) {
      await needAdmin(who);
      const i = await store.getInvite(Number(id)); if (!i) fail(404, "No such invite.");
      if (!(await store.revokeInvite(i.id, now()))) fail(409, "That invite is already revoked.");
      await adminLog(who, "invite_revoked", `invite ${i.id}`, { target: `invite:${i.id}`, before: { state: inviteState(i) }, after: { state: "revoked" } });
      return inviteLine(await store.getInvite(i.id));
    },
    async setMaxAccounts(who, n) {
      await needAdmin(who);
      const v = intIn(n, "max_accounts", 1, 1000);
      const before = await maxAccountsNow();
      await store.setSiteSetting("max_accounts", v);
      await adminLog(who, "beta_cap_set", `${before} -> ${v}`, { target: "beta cap", before: { max_accounts: before }, after: { max_accounts: v } });
      return capInfo();
    },
    // Open sign-up. open: on or off. slots: the spots in this round.
    // Turning it on starts a fresh round (used goes to 0); saving while on keeps the used count.
    // The cap stays the hard limit, and it is raised (never lowered) so that the accounts now,
    // plus the uses left on live invite codes, plus this round's spots left all fit.
    async setOpenSignup(who, { open, slots } = {}) {
      await needAdmin(who);
      const on = ticked(open);
      const before = await capInfo();
      const n = slots == null || slots === "" ? before.open_slots : intIn(slots, "slots", 0, 1000);
      const used = on && !before.open ? 0 : before.open_used;
      await store.setSiteSetting("open_slots", n);
      await store.setSiteSetting("open_slots_used", used);
      await store.setSiteSetting("open_signup", on ? "1" : "0");
      let capNote = "";
      if (on) {
        const pending = Number(await store.pendingInviteUses(now()));
        const need = before.accounts + pending + Math.max(0, n - used);
        if (need > before.max_accounts) {
          await store.setSiteSetting("max_accounts", need);
          await adminLog(who, "beta_cap_set", `${before.max_accounts} -> ${need} (open sign-up: ${before.accounts} accounts + ${pending} invite uses + ${Math.max(0, n - used)} open spots)`,
            { target: "beta cap", before: { max_accounts: before.max_accounts }, after: { max_accounts: need } });
          capNote = `, cap ${before.max_accounts} -> ${need}`;
        }
      }
      await adminLog(who, "open_signup_set", `${on ? "on" : "off"}, ${n} spots (${used} used)${capNote}`,
        { target: "open sign-up", before: { open: before.open, slots: before.open_slots, used: before.open_used }, after: { open: on, slots: n, used } });
      return capInfo();
    },
    // Counts only: never another account's bots, tasks, facts or words.
    async accountsList(who) {
      await needAdmin(who);
      return (await store.listAccounts()).map((a) => ({ id: a.id, username: a.username ?? null, email: a.email || null, email_status: a.email_status,
        admin: Number(a.is_admin) === 1, created_at: a.created_at, last_active_at: a.last_active_at ?? null,
        orgs: Number(a.orgs), bots: Number(a.bots), tasks: Number(a.tasks) }));
    },
    // Report leads (migration 0013): counts and the rows for the CSV. Never the hashed visitor address.
    async leads(who) {
      await needAdmin(who);
      const [counts, rows] = await Promise.all([store.leadCounts(), store.listLeads()]);
      return { ...counts, rows: rows.map((r) => ({ email: r.email, opted_in: Number(r.opted_in) === 1, created_at: r.created_at, sent_at: r.sent_at ?? null })) };
    },
    async requestsList(who) {
      await needAdmin(who);
      return (await store.listRequests()).map((r) => ({ id: r.id, kind: r.kind, text: r.body, status: r.status, created_at: r.created_at }));
    },
  };

  // ---------- sign-up, invite-only ----------
  async function limited(key, { max, windowMs }) {
    if ((await store.countLoginFailures(key, now() - windowMs)) >= max) return true;
    await store.addLoginFailure(key, now());
    return false;
  }
  // With open sign-up on, no code is needed: a sign-up without one takes one open spot.
  // A code still works, open or not, and never uses an open spot. website: the hidden honeypot field.
  async function signUp({ username, password, email, code, website } = {}, o = {}) {
    const ip = o.ip ?? "unknown";
    if (typeof website === "string" && website) { await siteLog("sign_up_honeypot", null, { target: "sign-up" }); fail(400, "That did not work. Try again from this site's own page."); }
    if (await limited(`signup:ip:${ip}`, SIGNUP_LIMIT)) { await siteLog("sign_up_limited", `from ${ip}`, { target: "sign-up" }); fail(429, "Too many sign-ups from here. Wait an hour and try again."); }
    const clean = cleanLogin({ username, password, email });
    if (!clean.email) fail(400, "Your email is needed, so we can reach you about the beta.");
    const bad = emailProblem(clean.email);
    if (bad) { await siteLog("sign_up_email_refused", `${bad}: ${domainOf(clean.email)}`, { target: "sign-up" }); fail(400, bad === "disposable" ? "Use an email you keep. Throwaway addresses cannot sign up." : "That email does not look right."); }
    const c = typeof code === "string" ? code.trim().toUpperCase() : "";
    const cap = await capInfo();
    if (!c && !cap.open) fail(400, "Enter your beta invite code.");
    const ipDay = `signup:open:ip:${ip}`;
    if (!c && (await store.countLoginFailures(ipDay, now() - OPEN_IP_LIMIT.windowMs)) >= OPEN_IP_LIMIT.max) {
      await siteLog("sign_up_ip_daily", `from ${ip}`, { target: "sign-up" });
      fail(429, `At most ${OPEN_IP_LIMIT.max} sign-ups a day from one address. Try again tomorrow.`);
    }
    if (cap.full || (!c && cap.spots_left < 1)) { await siteLog("sign_up_full", `${cap.accounts} of ${cap.max_accounts}${c ? "" : `, open spots ${cap.open_used} of ${cap.open_slots}`}`, { target: "sign-up" }); fail(403, BETA_FULL); }
    if (await store.loginByUsername(clean.username.toLowerCase())) fail(409, "That username is taken. Pick another.");
    let inv = null, spot = null;
    if (c) {
      inv = await store.useInvite(await sha256(c), now());
      if (!inv) { await siteLog("sign_up_refused", `bad invite code from ${ip}`, { target: "sign-up" }); fail(403, "That invite code did not work. It may be mistyped, expired, used up or revoked."); }
    } else {
      spot = await store.claimOpenSlot();
      if (spot == null) { await siteLog("sign_up_full", `open spots gone (${cap.open_slots})`, { target: "sign-up" }); fail(403, BETA_FULL); }
    }
    const id = newAccountId();
    if (!(await store.insertAccountIfRoom({ id, invite_id: inv?.id ?? null, created_at: now() }, cap.max_accounts))) {
      if (inv) await store.refundInvite(inv.id); else await store.refundOpenSlot();
      fail(403, BETA_FULL);
    }
    if (!inv) await store.addLoginFailure(ipDay, now()); // counts the day's open sign-ups from this address
    const s = store.forAccount(id);
    await s.setSetting("session_salt", randomHex(32));
    await createLogin({ store: s, now }).set(clean, "sign_up");
    const org = `${id}-main`;
    await s.insertOrg({ id: org, name: "Main", position: 1, created_at: now() });
    await s.setSetting("current_org", org);
    const how = inv ? `invite ${inv.id}` : `open sign-up, spot ${spot} of ${cap.open_slots}`;
    await connFor(id).ownerLog({ actor: `owner:${clean.username}`, via: "web" }, "account_created", how, { target: `account:${id}`, after: { email_status: "unverified" } });
    if (inv) await siteLog("account_signed_up", `account ${id}, invite ${inv.id} (${inv.uses} of ${inv.max_uses} used)`, { target: `account:${id}` });
    else await siteLog("account_signed_up_open", `account ${id}, open spot ${spot} of ${cap.open_slots}`, { target: `account:${id}` });
    // The email check: sent now when Resend is set up. A failed send never stops the sign-up.
    if (canVerify && o.origin) { try { await sendVerify(id, { origin: o.origin }); } catch {} }
    return { account: id, username: clean.username, email: clean.email, email_status: "unverified" };
  }

  // ---------- email links through Resend: the sign-up email check and password reset ----------
  const canVerify = !!accountMail;
  const acctLog = (account, action, detail, extra = {}) => store.forAccount(account).appendAudit(auditEntry({ at: now(), org_id: null, actor: "system", via: "email", action, detail, ...extra }));
  async function mailLink(account, kind, email, subject, lines) {
    const t = linkToken();
    await store.insertEmailToken({ token_hash: await sha256(t), account, kind, email, expires_at: now() + (kind === "verify" ? VERIFY_MS : RESET_MS), created_at: now() });
    try { await accountMail({ to: email, subject, text: lines(t).join("\n") }); }
    catch (e) { await acctLog(account, "email_failed", `${kind} link to ${domainOf(email)}: ${String(e?.message ?? e).slice(0, 160)}`, { target: "email" }); fail(502, "The email did not send. Try again in a few minutes."); }
    await acctLog(account, kind === "verify" ? "email_verify_sent" : "password_reset_sent", `to ${domainOf(email)}`, { target: "email" }); // the domain only
  }
  async function emailStatus(account) { return (await store.getAccount(account))?.email_status === "verified" ? "verified" : "unverified"; }
  async function sendVerify(account, { origin }) {
    if (!canVerify) fail(404, "Email checks are not set up on this Conn.");
    const login = await store.forAccount(account).getLogin();
    if (!login?.email) fail(400, "Set your email first.");
    if ((await emailStatus(account)) === "verified") return { status: "verified", note: "Your email is already confirmed." };
    if ((await store.countEmailTokens(account, "verify", now() - 3600_000)) >= VERIFY_PER_HOUR) fail(429, `You can send ${VERIFY_PER_HOUR} links an hour. Try again later.`);
    await mailLink(account, "verify", login.email, "Confirm your email for Conn", (t) => [`Hi ${login.username},`, "", "Confirm this email for your Conn account:",
      `${origin}/verify-email/${t}`, "", "The link works once, for 24 hours. If you did not sign up for Conn, ignore this email."]);
    return { status: "unverified", note: "Sent. Check your inbox for the link. It works for 24 hours." };
  }
  const peekToken = async (t, kind) => (typeof t === "string" && t.startsWith("conn_e_") ? store.peekEmailToken(await sha256(t), kind, now()) : null);
  async function verifyEmail(t) {
    const row = typeof t === "string" && t.startsWith("conn_e_") ? await store.useEmailToken(await sha256(t), "verify", now()) : null;
    if (!row) fail(410, "This link has expired or was already used. Send a new one from your Account page.");
    const login = await store.forAccount(row.account).getLogin();
    if (!login || String(login.email).toLowerCase() !== String(row.email).toLowerCase()) fail(410, "This link is for an email that is no longer on the account.");
    await store.setEmailStatus(row.account, "verified");
    await acctLog(row.account, "email_verified", domainOf(row.email), { target: "email", after: { email_status: "verified" } });
    return { account: row.account };
  }
  // The same answer whether or not the account exists, so nobody can probe for usernames or emails.
  async function requestReset(name, { ip = "unknown", origin }) {
    if (!canVerify) fail(404, "Password reset by email is not set up on this Conn.");
    const answer = { note: "If that account has an email, we sent a reset link. It works once, for 1 hour." };
    if (await limited(`reset:ip:${ip}`, RESET_LIMIT)) fail(429, "Too many tries from here. Wait an hour and try again.");
    const lc = typeof name === "string" ? name.trim().toLowerCase().slice(0, 200) : "";
    if (!lc) fail(400, "Enter your username or email.");
    const login = (await store.loginByUsername(lc)) ?? (lc.includes("@") ? await store.loginByEmail(lc) : null);
    if (!login?.email || (await store.countEmailTokens(login.id, "reset", now() - 3600_000)) >= RESET_PER_HOUR) return answer;
    await mailLink(login.id, "reset", login.email, "Reset your Conn password", (t) => [`Hi ${login.username},`, "", "Someone asked to reset the password of your Conn account. To pick a new one:",
      `${origin}/reset/${t}`, "", "The link works once, for 1 hour. If it wasn't you, ignore this email: your password stays as it is."]);
    return answer;
  }
  async function resetPassword(t, password) {
    const peek = await peekToken(t, "reset");
    if (!peek) fail(410, "This reset link has expired or was already used. Ask for a new one.");
    const s = store.forAccount(peek.account);
    const login = await s.getLogin();
    if (!login) fail(410, "This reset link has expired or was already used. Ask for a new one.");
    cleanLogin({ username: login.username, password, email: login.email }); // the password is checked before the link is used up
    if (!(await store.useEmailToken(await sha256(t), "reset", now()))) fail(410, "This reset link has expired or was already used. Ask for a new one.");
    await createLogin({ store: s, now }).set({ username: login.username, email: login.email, password }, "password_reset");
    await acctLog(peek.account, "password_reset", `by link to ${domainOf(peek.email)}`, { target: "login" });
    return { account: peek.account };
  }

  // ---------- "Ask for an invite" and "Get the report", from signed-out visitors ----------
  // Stored as feedback of the site (kind invite_request or report_request) and emailed to the Conn team.
  // A report request also stores the lead (report_leads) and, with a mailer, emails the PDF to the visitor.
  // updates: the opt-in box ("Also send me Conn updates"), off unless ticked. origin: this site's address, for the links.
  async function request({ kind, name, email, note, updates } = {}, { ip = "unknown", origin = "https://conningtower.app" } = {}) {
    if (!REQUEST_KINDS.includes(kind)) fail(400, "Pick what you are asking for.");
    if (await limited(`request:ip:${ip}`, REQUEST_LIMIT)) { await siteLog("request_limited", `from ${ip}`, { target: "requests" }); fail(429, "Too many requests from here. Wait an hour and try again."); }
    const report = kind === "report_request";
    name = text(name, "Your name", 100, !report);
    email = text(email, "Your email", 200, true);
    if (!EMAIL.test(email)) fail(400, "That email does not look right.");
    note = text(note, "Note", 1000);
    const optedIn = report && ticked(updates);
    let sent = null; // with a mailer: "sent", "repeat" (sent in the last 24 hours) or "failed"
    if (report) {
      if (await limited(`report:ip:${ip}`, REPORT_IP_LIMIT)) { await siteLog("report_limited", `from ${ip}`, { target: "report_leads" }); fail(429, "Too many report requests from here today. Try again tomorrow."); }
      const lc = email.toLowerCase();
      const lead = await store.upsertLead({ email: lc, opted_in: optedIn, at: now(), ip_hash: await sha256(`conn-lead-ip:${ip}`) });
      if (reportMail) sent = await sendReport(lc, lead?.sent_at ?? null, origin);
    }
    const reportLine = !report ? "" : `\nConn updates: ${optedIn ? "yes, opted in" : "no"}\nReport: ${sent === "sent" ? "emailed to them" : sent === "repeat" ? "already emailed in the last 24 hours, not sent again" : sent === "failed" ? "the email failed: send it by hand" : "no mailer here: send it by hand"}`;
    const body = `Name: ${name || "(not given)"}\nEmail: ${email}${reportLine}${note ? `\n\n${note}` : ""}`;
    const id = await store.insertRequest({ kind, body, created_at: now() });
    await siteLog("request_received", `${kind} ${id}`, { target: `feedback:${id}` }); // never the words
    if (mailFeedback) {
      try { await mailFeedback({ feedback: await store.getRequest(id), item: null, file: null, fileData: null }); await siteLog("feedback_emailed", `feedback ${id}`, { target: `feedback:${id}` }); }
      catch (e) { await siteLog("email_failed", `feedback ${id}: ${String(e?.message ?? e).slice(0, 200)}`, { target: `feedback:${id}` }); }
    }
    // "repeat" reads the same as "sent", so the form never says whether an address asked before.
    return { id, kind, ...(report ? { sent: sent ?? "later", opted_in: optedIn } : {}),
      note: report ? (sent === "sent" || sent === "repeat" ? REPORT_SENT_NOTE : REPORT_LATER_NOTE) : "Thanks. We will write when a spot opens." };
  }
  // One send per address per 24 hours: the claim is one statement, so two quick submits cannot both send.
  // A failed send gives the claim back, so the visitor can try again.
  async function sendReport(lc, priorSentAt, origin) {
    const token = unsubToken();
    const claim = await store.claimLeadSend(lc, now(), await sha256(token), now() - REPORT_REPEAT_MS);
    if (!claim) { await siteLog("report_repeat", `to ${domainOf(lc)}`, { target: "report_leads" }); return "repeat"; }
    const textBody = reportEmailText({ origin, repo, unsub: Number(claim.opted_in) === 1 ? `${origin}/report/unsubscribe/${token}` : null });
    try {
      await reportMail({ to: lc, subject: REPORT_SUBJECT, text: textBody, attachments: [{ name: REPORT_PDF.name, mime: REPORT_PDF.mime, b64: REPORT_PDF.b64 }] });
      await siteLog("report_sent", `to ${domainOf(lc)}`, { target: `report_lead:${claim.id}` }); // the domain only
      return "sent";
    } catch (e) {
      await store.unclaimLeadSend(lc, priorSentAt);
      await siteLog("report_failed", `to ${domainOf(lc)}: ${String(e?.message ?? e).slice(0, 160)}`, { target: `report_lead:${claim.id}` });
      return "failed";
    }
  }
  // The stop link in the report email: GET shows a button (so a mail scanner opening the link changes nothing), POST stops the updates.
  async function peekUnsubscribe(token) {
    if (typeof token !== "string" || !UNSUB_TOKEN.test(token)) return null;
    return store.peekLeadUnsub(await sha256(token));
  }
  async function unsubscribe(token) {
    if (typeof token !== "string" || !UNSUB_TOKEN.test(token)) return false;
    const ok = await store.unsubscribeLead(await sha256(token), now());
    if (ok) await siteLog("report_unsubscribed", null, { target: "report_leads" });
    return ok;
  }

  // ---------- account delete ----------
  // Only the owner, signed in, can ask. The username must be typed exactly. Account #1 (the admin) is never deleted.
  async function requestAccountDelete(who, { confirm } = {}) {
    const account = acctOf(who);
    if (who?.role !== "commander") fail(403, "Refused: sign in to delete your account.");
    needFullKey(who);
    if (who.oauth) fail(403, "Refused: sign in on the site to delete your account.");
    if (await isAdmin(account)) fail(403, "The site admin's account cannot be deleted.");
    const row = await store.getAccount(account); if (!row) fail(404, "No such account.");
    if (row.status === "locked") fail(409, "This account is already scheduled for deletion.");
    const login = await store.forAccount(account).getLogin();
    const typed = typeof confirm === "string" ? confirm.trim() : "";
    if (!login || typed !== login.username) fail(400, "Type your username exactly to confirm.");
    const deleteAt = now() + DELETE_GRACE_MS;
    await store.setAccountDeletion(account, "locked", deleteAt);
    await connFor(account).ownerLog(who, "account_delete_requested", `purged after ${new Date(deleteAt).toISOString().slice(0, 10)} unless cancelled`,
      { target: "account", after: { status: "locked", delete_at: deleteAt } });
    return { status: "locked", delete_at: deleteAt, note: "Your account is locked. Everything stops working now. It is deleted in 7 days unless you cancel here first." };
  }
  async function cancelAccountDelete(who) {
    const account = acctOf(who);
    if (who?.role !== "commander") fail(403, "Refused: sign in to cancel.");
    needFullKey(who);
    if (who.oauth) fail(403, "Refused: sign in on the site to cancel.");
    const row = await store.getAccount(account); if (!row) fail(404, "No such account.");
    if (row.status !== "locked") fail(409, "Nothing to cancel: this account is not scheduled for deletion.");
    await store.setAccountDeletion(account, "active", null);
    await connFor(account).ownerLog(who, "account_delete_cancelled", null, { target: "account", before: { status: "locked", delete_at: row.delete_at ?? null }, after: { status: "active" } });
    return { status: "active", note: "Deletion cancelled. Your account works again." };
  }
  // The cron's step: purge every locked account whose grace has run out. Each purge is one transaction.
  async function purgeDue(at = now()) {
    const purged = [];
    for (const id of await store.dueDeletions(at)) {
      if (await isAdmin(id)) continue;
      await store.purgeAccount(id, at);
      conns.delete(id);
      purged.push(id);
    }
    return purged;
  }

  // ---------- the admin's feedback page: every account's feedback, with a status picker (account #1 only) ----------
  const feedbackLine = (f) => ({ id: f.id, account: f.owner, username: f.owner_username ?? null, kind: f.kind, text: f.body, rating: f.rating ?? null,
    roadmap_item: f.roadmap_item ?? null, status: f.status, created_at: f.created_at, updated_at: f.updated_at });
  async function adminFeedbackList(who) { await needAdmin(who); return (await store.listAllFeedback()).map(feedbackLine); }
  async function adminFeedbackStatus(who, id, status) {
    await needAdmin(who);
    if (!FEEDBACK_STATUSES.includes(status)) fail(400, `status must be ${FEEDBACK_STATUSES.join(", ")}.`);
    const old = await store.getAnyFeedback(Number(id)); if (!old) fail(404, "No such feedback.");
    const f = await store.setAnyFeedbackStatus(old.id, status, now());
    await adminLog(who, "feedback_status_set", `feedback ${old.id} (account ${old.owner}): ${status}`, { target: `feedback:${old.id}`, before: { status: old.status }, after: { status } });
    return feedbackLine({ ...f, owner_username: old.owner_username });
  }

  const P = root.product;
  const product = {
    ...dispatch("product", ["roadmap", "vote", "submitFeedback", "answerSurvey", "myFeedback", "screenshot", "setChoice", "skipSurvey"]),
    // Without a caller these act for account #1 (the machine: npm run owner).
    choice: P.choice, count: P.count, collected: P.collected, usageExport: P.usageExport, setFeedbackStatus: P.setFeedbackStatus, surveyDue: P.surveyDue,
    // An error counted for the caller's own account, and only if it has product data on.
    countFor: (who, kind, name) => (who ? connFor(acctOf(who)).product.count(kind, name) : undefined),
  };

  const bot = {
    ...dispatch("bot"),
    // The code's own row says which account (and organization) it belongs to.
    async enroll(code, o = {}) {
      const c = typeof code === "string" ? code.trim().toUpperCase() : "";
      const account = (c && (await store.accountOfEnrollCode(await sha256(c)))) || "owner";
      return connFor(account).bot.enroll(code, o);
    },
  };

  // The cron's sweep: silent bots (every account), then the purge of accounts whose deletion grace ran out.
  async function sweep() {
    const out = { flagged: [], released: [], purged: [] };
    // A locked account (deletion asked) is skipped: its keys are shut, so its bots would all look silent.
    for (const a of await store.accountIds()) { if ((await store.getAccount(a))?.status === "locked") continue; const r = await connFor(a).sweep(); out.flagged.push(...r.flagged); out.released.push(...r.released); }
    out.purged = await purgeDue();
    try { await oauth.cleanup(); } catch {} // expired codes and tokens, a day after they ran out
    return out;
  }

  return {
    identify, connFor, isAdmin, oauth, capInfo, openInfo, signUp, request, touch, sweep, peekUnsubscribe, unsubscribe, canSendReport: !!reportMail,
    requestAccountDelete, cancelAccountDelete, purgeDue,
    canVerify, emailStatus, sendVerify, verifyEmail, requestReset, resetPassword, peekToken,
    commander: { ...dispatch("commander"), ...admin, adminFeedbackList, adminFeedbackStatus },
    bot, product,
    // Account #1 at the machine (npm run owner, setup scripts, tests).
    owner: root.owner, ownerAt: root.ownerAt, at: root.at, currentOrg: root.currentOrg, ownerLog: root.ownerLog, sessionSecret: root.sessionSecret,
  };
}
