// The owner's username and password. Same code on self-host (node:sqlite) and hosted (D1).
//   Passwords: PBKDF2-SHA256 through WebCrypto, a random salt per login, 100,000 rounds
//   (the most a Cloudflare Worker allows). Only the hash and salt are stored.
//   Setup links: a random token, single use, 15 minutes. Only its SHA-256 is stored.
//   Failed sign-ins: at most 5 per 15 minutes per username and per address, then refused.
// One login per account (row id = the account id; account #1 is "owner").
import { ConnError, sha256, auditEntry } from "./core.mjs";

export const PBKDF2_ROUNDS = 100_000;
export const SETUP_LINK_MS = 15 * 60_000;
export const FAIL_WINDOW_MS = 15 * 60_000;
export const MAX_FAILS = 5;
export const MIN_PASSWORD = 8;
const te = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const fail = (status, message) => { throw new ConnError(status, message); };
const token = () => {
  const a = crypto.getRandomValues(new Uint8Array(32));
  return "conn_s_" + btoa(String.fromCharCode(...a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export async function hashPassword(password, saltHex, rounds = PBKDF2_ROUNDS) {
  const key = await crypto.subtle.importKey("raw", te.encode(password), "PBKDF2", false, ["deriveBits"]);
  const salt = new Uint8Array(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: rounds }, key, 256));
}
// Constant-time compare of two hex strings of the same length.
const same = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};
const DUMMY_SALT = "00".repeat(16);

export function cleanLogin({ username, password, email } = {}) {
  if (typeof username !== "string" || !username.trim()) fail(400, "Pick a username.");
  username = username.trim();
  if (username.length > 64 || /[\s<>"']/.test(username)) fail(400, "A username is up to 64 characters, with no spaces or quote marks.");
  if (typeof password !== "string" || password.length < MIN_PASSWORD) fail(400, `The password needs at least ${MIN_PASSWORD} characters.`);
  if (password.length > 200) fail(400, "That password is too long (max 200).");
  email = typeof email === "string" ? email.trim() : "";
  if (email && (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) fail(400, "That email does not look right.");
  return { username, password, email };
}

export function createLogin({ store, now = () => Date.now() }) {
  // Owner-level audit rows (no organization). Never the password, its hash or a link token.
  const log = (action, detail = null, actor = "owner", extra = {}) => store.appendAudit(auditEntry({ at: now(), org_id: null, actor, via: "web", action, detail, target: "login", ...extra }));

  async function failures(keys) {
    const since = now() - FAIL_WINDOW_MS;
    for (const k of keys) if ((await store.countLoginFailures(k, since)) >= MAX_FAILS) return true;
    return false;
  }

  return {
    // { username, email } or null. Never the hash.
    async info() {
      const r = await store.getLogin();
      return r ? { username: r.username, email: r.email || "", updated_at: r.updated_at } : null;
    },
    // The fingerprint of the password in force, for the session secret: a new password signs out old sessions.
    async fingerprint() { return (await store.getLogin())?.pw_hash ?? ""; },

    async set(input, actor = "owner") {
      const { username, password, email } = cleanLogin(input);
      // Usernames are unique across every account (sign-in finds the account by its username).
      const other = store.loginByUsername ? await store.loginByUsername(username.toLowerCase()) : null;
      if (other && other.id !== (store.account ?? "owner")) fail(409, "That username is taken. Pick another.");
      const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
      const pw_hash = await hashPassword(password, salt);
      const old = await store.getLogin();
      await store.putLogin({ username, username_lc: username.toLowerCase(), email, pw_hash, pw_salt: salt, pw_rounds: PBKDF2_ROUNDS, now: now() });
      if (old && (old.email || "").toLowerCase() !== email.toLowerCase() && store.setEmailStatus) await store.setEmailStatus(store.account ?? "owner", "unverified");
      await log("login_set", `by ${actor}`, actor === "owner" ? `owner:${username}` : actor,
        { before: old ? { username: old.username, email: old.email || "" } : null, after: { username, email, password: "changed" } });
      return { username, email };
    },

    // The email alone: the username and password stay as they are.
    async setEmail(email, actor = "owner") {
      const row = await store.getLogin();
      if (!row) fail(404, "No login yet. Set a username and password first.");
      email = typeof email === "string" ? email.trim() : "";
      if (email && (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) fail(400, "That email does not look right.");
      await store.putLogin({ username: row.username, username_lc: row.username_lc, email, pw_hash: row.pw_hash, pw_salt: row.pw_salt, pw_rounds: row.pw_rounds, now: now() });
      // A changed email is unverified until its owner follows a new link.
      if ((row.email || "").toLowerCase() !== email.toLowerCase() && store.setEmailStatus) await store.setEmailStatus(store.account ?? "owner", "unverified");
      await log("login_email_set", `by ${actor}`, actor === "owner" ? `owner:${row.username}` : actor, { before: { email: row.email || "" }, after: { email } });
      return { username: row.username, email };
    },

    // true on a match. Refused (false) while too many recent failures, even with the right password.
    async verify(username, password, ip = "unknown") {
      const u = typeof username === "string" ? username.trim().toLowerCase() : "";
      const keys = [`user:${u}`, `ip:${ip}`];
      if (await failures(keys)) { await log("login_limited", `from ${ip}`, "unknown"); return false; }
      const row = u ? await store.getLogin() : null;
      const match = row && row.username_lc === u;
      const got = await hashPassword(typeof password === "string" ? password : "", match ? row.pw_salt : DUMMY_SALT, match ? row.pw_rounds : PBKDF2_ROUNDS);
      if (match && same(got, row.pw_hash)) { await log("login_ok", `from ${ip}`, `owner:${row.username}`); return true; }
      for (const k of keys) await store.addLoginFailure(k, now());
      await log("login_failed", `from ${ip}`, "unknown");
      return false;
    },

    // A one-time setup link token. Shown once, here only.
    async mintSetupToken(actor = "commander") {
      const t = token();
      const expires_at = now() + SETUP_LINK_MS;
      await store.insertSetupToken(await sha256(t), expires_at, now());
      await log("setup_link_made", `by ${actor}`, actor);
      return { token: t, expires_at };
    },
    // Is this token still good? Does not use it up (link previews must not burn it).
    async checkSetupToken(t) {
      if (typeof t !== "string" || !t.startsWith("conn_s_")) return false;
      return !!(await store.getSetupToken(await sha256(t), now()));
    },
    // Uses the token up (one statement) and sets the login. Refused if used, expired or unknown.
    async redeemSetupToken(t, input) {
      const clean = cleanLogin(input);
      if (typeof t !== "string" || !t.startsWith("conn_s_") || !(await store.useSetupToken(await sha256(t), now())))
        fail(410, "This setup link has expired or was already used. Ask for a new one.");
      return this.set(clean, "setup_link");
    },
  };
}
