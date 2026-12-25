// Conn core rules. Plain code with no HTTP, no MCP and no host-specific parts.
// HTTP (http.mjs) and MCP (mcp.mjs) both call these same functions, so the rules live in one place.
//
// Three kinds of caller:
//   commander: holds the commander key. Assigns and checks work. Approves the facts and business rows bots suggest, never held results.
//   bot:       holds its own bridge key. Sees only its own tasks and the facts its groups allow.
//              A group (role) holds a list of facts. A bot's scope is the union of its groups' facts.
//   owner:     the person at the machine. Owner functions are NOT reachable over HTTP or MCP;
//              only local scripts (scripts/owner.mjs) call them. That is how approvals stay human.
import { recommendSetup, findQuestion } from "./intake.mjs";
import { DEFAULT_BOARD, cleanWidget, computeBoard, catalog, MAX_WIDGETS } from "./dashboard.mjs";
import { periods, dayOf, resetsAt, cleanCaps, cleanReport, capState, spendByBot, spendTotal, slimFacts, REPORTED_BY } from "./usage.mjs";
import { createProduct } from "./product.mjs";
import { csv, orgEntries, readme, EXPORT_FORMAT, EXPORT_LIMITS } from "./export.mjs";
import { zipFiles } from "./zip.mjs";
import { WIKI_LIMITS, WIKI_SLUG, slugify } from "./wiki.mjs";
import { createCorpus, pageOfWaiting, rejectReason, rightsWords } from "./corpus.mjs";
import { scopeFor } from "./bot-scope.mjs";
import { SOURCE_NAME, SOURCE_LEVELS, SOURCE_METHODS, SOURCE_LIMITS, DATA_KEY_OFF, DATA_KEY_RULE, SourceRefusal, cleanSourceSettings, cleanSecret,
  hintOf, importDataKey, aadOf, sealSecret, openSecret, executeCall, parseBase } from "./sources.mjs";

// detail: optional extra fields for the answer (a cap's reset time, for one).
export class ConnError extends Error {
  constructor(status, message, detail = null) { super(message); this.status = status; this.detail = detail; }
}
const fail = (status, message) => { throw new ConnError(status, message); };

const MINUTE = 60_000;
// Locks and chains (migration 0010).
export const CHAIN_MAX = 10;
const LOCK_NAME = /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,99}$/;
const lockName = (v) => {
  if (typeof v !== "string" || !LOCK_NAME.test(v)) fail(400, "name must be 1 to 100 characters: letters, numbers, and : . / _ - (for example browser:gmail-main or doc:handbook).");
  return v;
};
const leaseMinutes = (v) => {
  if (v === undefined || v === null) return 10;
  const n = Number(v);
  if (typeof v === "boolean" || !Number.isInteger(n) || n < 1 || n > 60) fail(400, "minutes must be a whole number from 1 to 60.");
  return n;
};
const lockLine = (l) => ({ name: l.name, holder: l.holder, taken_at: l.taken_at, expires_at: l.expires_at });
const LIMITS = { title: 200, brief: 20_000, note: 2_000, result: 50_000, proof: 20_000, files: 10, fileBytes: 1_500_000,
  factValue: 5_000, openTasksPerBot: 100, assignsPerMinute: 60, question: 2_000, answer: 5_000, asksPerTask: 20 };

// ---------- "needs you": a bot pauses a task with a question for the owner (migration 0016) ----------
// The owner logs in on the bot's own computer. A question never asks for a password, code or key, and an
// answer never carries one: the bot would see it, and so would the audit trail and the email.
const ASKS_FOR_SECRET = /\b(send|give|share|tell|type|enter|provide|paste|reply with|what(?:'s| is| are))\b[^.?!\n]{0,40}\b(passwords?|passcodes?|passphrases?|pins?|2fa|mfa|otp|one[- ]time codes?|verification codes?|security codes?|login codes?|api keys?|secret keys?|access tokens?)\b/i;
export const NO_SECRET_ASK = "Refused: never ask the owner for a password, code or key. Ask them to sign in on your own computer, then tell you when it is done.";
export function looksSecret(text) {
  const t = String(text ?? "");
  if (/conn_[a-z]{1,2}_[A-Za-z0-9_-]{8,}/.test(t) || /\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{8,}/.test(t) || /\bBearer\s+[A-Za-z0-9._-]{12,}/i.test(t)) return "key";
  if (/\b(password|passcode|passwd|pwd|pin)\s*(is|:|=)\s*\S+/i.test(t)) return "password";
  if (/\d{13,19}/.test(t.replace(/[ -]/g, ""))) return "number";
  return null;
}
export const NO_SECRET_ANSWER = "Refused: that looks like a password, key or card number. Never send those to a bot. Sign in on the bot's own computer instead, then answer that it is done.";

export async function sha256(text) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const randomToken = (bytes) => {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O or 1/I/L
const enrollCode = () => {
  const a = crypto.getRandomValues(new Uint8Array(10));
  const s = [...a].map((n) => CODE_ALPHABET[n % CODE_ALPHABET.length]).join("");
  return `${s.slice(0, 5)}-${s.slice(5)}`;
};
export const newBridgeKey = () => "conn_b_" + randomToken(32);
export const newCommanderKey = () => "conn_c_" + randomToken(32);
// An org command key (migration 0014): a commander key bound to one organization. Its own prefix, so the
// AI holding it, the owner and a leak scanner can all tell it from the master key (DECISIONS.md).
export const newOrgKey = () => "conn_o_" + randomToken(32);
// An org command key works only inside its organization. Keys, organizations, account settings and the
// admin are the master key's (or the signed-in owner's). who.orgKey: the organization it is bound to.
export const orgKeyRefusal = (who) => `Refused: this is the org command key for ${who.orgKey}. It works only inside that organization. Keys, other organizations, account settings and the admin need the master key or the signed-in owner.`;
export const needFullKey = (who) => { if (who?.orgKey) throw new ConnError(403, orgKeyRefusal(who)); };

const str = (v, name, max, { required = false } = {}) => {
  if (v === undefined || v === null || v === "") { if (required) fail(400, `${name} is required.`); return ""; }
  if (typeof v !== "string") fail(400, `${name} must be text.`);
  if (v.length > max) fail(400, `${name} is too long (max ${max}).`);
  return v;
};
const BOT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const FACT_NAME = /^[a-z][a-z0-9_]{0,63}$/;
// The two facts the Start page asks for first. Names and sensitivity as in intake/questions.json.
export const START_FACTS = [{ name: "business_hours", label: "Hours", word: "hours", sensitivity: "public" }, { name: "services_and_prices", label: "Prices", word: "prices", sensitivity: "internal" }];
const SENSITIVITY = ["public", "internal", "restricted"];
// How often a bot checks in for work, in minutes. Default 5.
export const CHECK_CHOICES = [1, 5, 15, 30, 60];
const checkEvery = (v) => {
  const n = Number(v);
  if (!CHECK_CHOICES.includes(n)) fail(400, `check_in_every_minutes must be one of ${CHECK_CHOICES.join(", ")}.`);
  return n;
};
// A bot is silent after about 3 missed check-ins, never sooner than the global floor (CONN_SILENT_MINUTES).
export const silentAfterMs = (b, floorMs) => Math.max(floorMs, 3 * (b.check_every ?? 5) * 60_000);

// Version 1 never stores passwords, bank or card numbers (product/business-profile.md).
export function refuseSecrets(name, value) {
  if (/pass(word|code)|secret|api_?key|token|card_?number|cvv|routing|account_?number|ssn/i.test(name))
    fail(400, `Conn does not store "${name}". Passwords, keys, bank and card numbers stay out of Conn.`);
  if (/\d{13,19}/.test(String(value).replace(/[ -]/g, "")))
    fail(400, "That looks like a card or bank number. Conn does not store those.");
}

// ---------- files and tables a bot hands in ----------
// Stored in the database (D1 on hosted, no R2), split into chunks. Plain words for every limit.
export const FILE_LIMITS = { perFile: 1_500_000, perResult: 5_000_000, files: 10, chunkChars: 700_000,
  tableColumns: 50, tableRows: 5000, tableCell: 2000, tableBytes: 1_000_000 };
export const FILE_TYPES = { csv: "text/csv", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", json: "application/json",
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", txt: "text/plain", md: "text/markdown" };
const MAGIC = { png: [0x89, 0x50, 0x4e, 0x47], jpg: [0xff, 0xd8, 0xff], jpeg: [0xff, 0xd8, 0xff], pdf: [0x25, 0x50, 0x44, 0x46], xlsx: [0x50, 0x4b, 0x03, 0x04] };
export const mb = (n) => (n < 1_000_000 ? `${Math.max(1, Math.round(n / 1000))} KB` : `${(n / 1_000_000).toFixed(1)} MB`);
export const SIZE_HELP = "Bigger than that? Split it into smaller files across progress notes and the result, or put it somewhere you can share and send the link in the result.";
const b64bytes = (b64) => { const s = b64.replace(/\s/g, ""); return Math.floor((s.length * 3) / 4) - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0); };
const b64head = (b64, n) => { try { return [...atob(b64.replace(/\s/g, "").slice(0, 16))].slice(0, n).map((c) => c.charCodeAt(0)); } catch { return []; } };
// Checks every file before anything is stored. Returns clean entries: { name, ext, mime, size, b64 }.
export function cleanFiles(files) {
  if (files === undefined || files === null) return [];
  if (!Array.isArray(files)) fail(400, "files must be a list of {name, mime, content_base64}.");
  if (files.length > FILE_LIMITS.files) fail(413, `At most ${FILE_LIMITS.files} files with one report. You sent ${files.length}. ${SIZE_HELP}`);
  let total = 0;
  const out = files.map((f, i) => {
    if (!f || typeof f !== "object") fail(400, `file ${i + 1} must be {name, mime, content_base64}.`);
    const raw = String(f.name ?? "").split(/[\\/]/).pop().trim();
    const name = raw.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^\.+/, "").slice(0, 120);
    if (!name) fail(400, `file ${i + 1} needs a name, such as leads.csv.`);
    const ext = (/\.([A-Za-z0-9]+)$/.exec(name)?.[1] ?? "").toLowerCase();
    if (!Object.hasOwn(FILE_TYPES, ext)) fail(415, `${name}: Conn takes CSV, XLSX, JSON, PDF, PNG, JPG, TXT and MD files. Nothing that runs.`);
    const mime = FILE_TYPES[ext];
    if (f.mime !== undefined && f.mime !== null && f.mime !== "" && String(f.mime).toLowerCase().split(";")[0].trim() !== mime
      && !(ext === "csv" && /^(application\/vnd\.ms-excel|text\/plain)$/i.test(String(f.mime))) && !(ext === "md" && /^text\/(plain|x-markdown)$/i.test(String(f.mime))))
      fail(415, `${name}: its type ${String(f.mime).slice(0, 80)} does not match a .${ext} file (${mime}).`);
    const b64 = f.content_base64 ?? f.content;
    if (typeof b64 !== "string" || !/^[A-Za-z0-9+/=\s]*$/.test(b64)) fail(400, `${name}: content_base64 must be base64 text.`);
    const size = b64bytes(b64);
    if (size > FILE_LIMITS.perFile) fail(413, `${name} is ${mb(size)}. The limit is 1.5 MB a file and 5 MB for one result. ${SIZE_HELP}`);
    total += size;
    if (total > FILE_LIMITS.perResult) fail(413, `These files come to more than ${mb(FILE_LIMITS.perResult)} (${mb(total)} so far, at ${name}). The limit is 1.5 MB a file and 5 MB for one result. ${SIZE_HELP}`);
    const magic = MAGIC[ext];
    if (magic && size && !magic.every((b, j) => b64head(b64, magic.length)[j] === b)) fail(415, `${name} does not look like a real .${ext} file.`);
    return { name, ext, mime, size, b64: b64.replace(/\s/g, "") };
  });
  return out;
}
// A table for spreadsheet-like data: { columns: [text], rows: [[cell, ...]] }. Cells are text, numbers, true/false or empty.
export function cleanTable(t) {
  if (t === undefined || t === null) return null;
  if (typeof t !== "object" || !Array.isArray(t.columns) || !Array.isArray(t.rows)) fail(400, "table must be {columns: [names], rows: [[cells]]}.");
  if (!t.columns.length || t.columns.length > FILE_LIMITS.tableColumns) fail(400, `table needs 1 to ${FILE_LIMITS.tableColumns} columns.`);
  if (t.rows.length > FILE_LIMITS.tableRows) fail(413, `table has ${t.rows.length} rows. The limit is ${FILE_LIMITS.tableRows}. Send the rest as a CSV file.`);
  const cell = (v) => (v === null || v === undefined ? "" : typeof v === "number" || typeof v === "boolean" ? v : String(v).slice(0, FILE_LIMITS.tableCell));
  const columns = t.columns.map((c) => String(c ?? "").slice(0, 200));
  const rows = t.rows.map((r, i) => { if (!Array.isArray(r)) fail(400, `table row ${i + 1} must be a list.`); return columns.map((_, j) => cell(r[j])); });
  const out = { columns, rows };
  if (JSON.stringify(out).length > FILE_LIMITS.tableBytes) fail(413, `table is over ${mb(FILE_LIMITS.tableBytes)}. Send it as a CSV or XLSX file instead.`);
  return out;
}
export const tableCsv = (t) => [t.columns, ...t.rows].map((r) => r.map((v) => {
  const s = String(v ?? ""); const safe = /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe; }).join(",")).join("\r\n") + "\r\n";

// What every bot and owner must know: Conn hands out work, it does not run your AI.
export const STAY_RUNNING = "Your AI has to stay running to do work. Conn hands out tasks; it doesn't run your AI. Whatever receives the connect code must stay alive and check in on its schedule. A chat you close goes quiet, and Conn marks it silent. That's why we recommend a Grok bot: Grok's scheduled tasks wake it every few minutes on their own. Other options: Claude Code with /loop or a scheduled task, Claude Desktop with Conn as an MCP server and a schedule, or a small script on a server. Use a bot key, never your master key.";

// ---------- the audit trail ----------
// Every change writes one row: who (actor and via), what (action, target, detail), when, where (the
// organization) and, where it helps, before and after. Rows are append-only (no route edits or
// deletes them; SQL triggers refuse it too). Never a place for secrets: everything is redacted first.
const SECRET_FIELD = /key|password|passwd|secret|token|hash|salt|code|bearer|cookie|session/i;
const SECRET_TEXT = [
  [/conn_[a-z]{1,2}_[A-Za-z0-9_-]{8,}/g, "[redacted key]"],
  [/Bearer\s+\S+/gi, "Bearer [redacted]"],
  [/\b[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}\b/g, "[redacted code]"],
  [/\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{8,}/g, "[redacted key]"],
  [/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, "[redacted]"],
];
export function redact(v, depth = 0) {
  if (v === null || v === undefined) return v;
  if (typeof v === "string") { let t = v; for (const [re, to] of SECRET_TEXT) t = t.replace(re, to); return t.length > 2000 ? t.slice(0, 1999) + "…" : t; }
  if (typeof v !== "object") return v;
  if (depth > 4) return "[...]";
  if (Array.isArray(v)) return v.slice(0, 100).map((x) => redact(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = SECRET_FIELD.test(k) ? "[redacted]" : redact(x, depth + 1);
  return out;
}
export const actorOf = (w) => (typeof w === "string" ? { actor: w, via: null } : { actor: w?.actor ?? "system", via: w?.via ?? null });
export const auditEntry = (e) => ({ ...e, detail: e.detail == null ? null : redact(String(e.detail)), before: redact(e.before ?? null), after: redact(e.after ?? null),
  target: e.target == null ? null : redact(String(e.target)) });
const clip = (v, n = 300) => (typeof v === "string" && v.length > n ? v.slice(0, n - 1) + "…" : v);

// The bot's routes, one line each, for GET /os (a newly enrolled bot reads this first).
// Send "Authorization: Bearer <your bot key>" on every call. Bodies are JSON.
export const BOT_ROUTES = [
  { method: "GET", path: "/os", body: null, does: "Your instructions, your check-in time and this route list.", limits: null },
  { method: "POST", path: "/check-in", body: null, does: "Say you are alive. Answers your facts, check_in_every_minutes and whether work is waiting.", limits: "Every check_in_every_minutes minutes, even with no work. About 3 missed and you are marked silent." },
  { method: "GET", path: "/tasks", body: null, does: "Your tasks: queued, claimed and recently finished.", limits: null },
  { method: "POST", path: "/tasks/claim", body: null, does: "Claim your next queued task. Answers the task, a claim_id and the facts it names, or no task.", limits: "One task at a time. Keep the claim_id for progress and result. Over your daily cap: 429 \"cap reached\", with resets_at." },
  { method: "GET", path: "/tasks/<id>", body: null, does: "One of your tasks with its brief and playbook.", limits: null },
  { method: "POST", path: "/tasks/<id>/progress", body: "{claim_id, note, files?, spend_usd?, tokens?}", does: "A progress note while you work, with optional files and the spend and tokens since your last report.", limits: "Files: CSV, XLSX, JSON, PDF, PNG, JPG, TXT, MD; 1.5 MB a file, 5 MB a report, 10 files." },
  { method: "POST", path: "/tasks/<id>/result", body: "{claim_id, result, proof, status?, files?, table?, spend_usd?, tokens?}", does: "Hand in the result with proof. No proof sends it to the owner for review. status: \"done\" (the default) or \"failed\": send \"failed\" when you could not do the task (blocked, impossible, not allowed), with the reason in result. Stuck on something a person can fix? Ask first (POST /tasks/<id>/ask). spend_usd and tokens: what you used since your last report.", limits: "files: [{name, mime, content_base64}], 1.5 MB a file, 5 MB a result, 10 files. table: {columns, rows}, up to 50 columns and 5,000 rows." },
  { method: "POST", path: "/tasks/<id>/ask", body: "{claim_id, question}", does: "Pause a task you hold with a question for the owner: a login wall, an unclear brief, or a yes you need before you act. The task waits as waiting_on_owner and the owner is told. When they answer, your check-in lists the answer and POST /tasks/claim hands the task back with the same claim_id.", limits: "Up to 2,000 characters. Never ask for a password, code or key: ask the owner to sign in on your computer. 20 questions a task." },
  { method: "GET", path: "/facts", body: null, does: "Every fact your groups let you see.", limits: null },
  { method: "GET", path: "/facts/<name>", body: null, does: "One fact by name.", limits: "Only facts your groups grant; others are refused." },
  { method: "POST", path: "/facts/suggest", body: "{name, value, source}", does: "Suggest a new or changed fact. The owner or their CEO bot approves or rejects it.", limits: "No keys, passwords or tokens in a fact." },
  { method: "GET", path: "/wiki", body: null, does: "The wiki pages shared with you (SOPs, checklists, how-tos): slug, title and version.", limits: null },
  { method: "GET", path: "/wiki/<slug>", body: null, does: "One wiki page with its Markdown body. Follow the SOP it gives for the work it covers.", limits: "Only pages shared with all bots or with one of your groups." },
  { method: "GET", path: "/corpus", body: null, does: "The business tables you may use (people, customers, offerings, vendors, places and the owner's own), with their columns, row counts and what you may do in each (you_may). Facts are listed as a table too.", limits: null },
  { method: "GET", path: "/corpus/<table>", body: null, does: "Read a table's approved rows. ?q= searches, ?limit= and ?after=<row_id> page through.", limits: "Only tables where you may read. 200 rows a page, 500 at most." },
  { method: "POST", path: "/corpus/<table>/rows", body: "{values: {column: text}, wiki?, source?}", does: "Add a row. wiki links wiki pages by slug. It counts at once (status applied) or waits for the owner (status suggested), by your rights on the table.", limits: "Only the table's own columns. No keys, passwords, bank or card numbers, or health details." },
  { method: "PATCH", path: "/corpus/<table>/rows/<row_id>", body: "{values: {column: text}, wiki?, source?, base_version?}", does: "Change the columns you name in one row; empty text clears one. It counts at once or waits for the owner, by your rights.", limits: "base_version (the row's version) stops you overwriting a newer change." },
  { method: "DELETE", path: "/corpus/<table>/rows/<row_id>", body: "{source?, base_version?} (optional)", does: "Delete one row for good, at once or after the owner's yes, by your rights. source says why.", limits: null },
  { method: "POST", path: "/corpus/<table>/suggest", body: "{values: {column: text}, row_id?, wiki?, source?}", does: "The same as adding a row or, with row_id, changing one. For the facts table it suggests a fact.", limits: "The same rights as above." },
  { method: "POST", path: "/locks/take", body: "{name, minutes?}", does: "Take a named lock (for example browser:gmail-main or doc:handbook) for a lease. Nobody else in your organization gets it until you release it or the lease runs out.", limits: "minutes: 1 to 60, default 10. Answers {ok, holder, expires_at}." },
  { method: "POST", path: "/locks/renew", body: "{name, minutes?}", does: "Renew a lock you hold for a new lease from now.", limits: "Only the holder, and only before the lease runs out." },
  { method: "POST", path: "/locks/release", body: "{name}", does: "Give back a lock you hold.", limits: null },
  { method: "GET", path: "/locks", body: null, does: "The locks held right now in your organization: name, holder and expiry.", limits: null },
  { method: "GET", path: "/sources", body: null, does: "The data sources you may call: name, host and access (read or update). Never a key.", limits: null },
  { method: "POST", path: "/sources/<name>/call", body: "{method, path, query?, body?}", does: "Call an API the owner stored in Conn with its key. Conn adds the key; you never see it. path is relative to the API's base address.", limits: "GET needs read access, other methods need update. 60 calls a minute per source, 20 seconds a call, answers up to 1 MB. No scheme or host in the path." },
];
const routeLine = (r) => `  ${r.method} ${r.path}${r.body ? " " + r.body : ""}: ${r.does}${r.limits ? " " + r.limits : ""}`;

// ---------- approval rules and task kinds (migration 0009) ----------
// A task has a free kind (money, customer, lead). An approval rule names a group (or any) and a kind (or *),
// and says what happens to its results: auto_ok (accepted with proof, no review) or needs_owner (always waits,
// even with proof, until the owner accepts it signed in). needs_owner always beats auto_ok:
// any needs_owner rule that matches the bot and the kind holds the result, whatever order the rules
// were made in and however specific the auto_ok rule is. So "* needs_owner" with "research auto_ok" still waits,
// and "money waits" is never undone by a group's "money auto_ok". auto_ok decides only when no needs_owner matches.
// No rule means the default, as before. A result whose facts changed while it was worked on still waits.
// Approving facts is not a rule: the owner or a commander key decides each one (approveFact).
export const RULE_ACTIONS = ["auto_ok", "needs_owner"];
export const KIND_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const SILENT_SETTING = "silent_alerts"; // account setting: "off" turns the owner's silent-bot email off; default on
export function ruleFor(rules, kind, groupIds) {
  const tier = (r) => (r.kind === "*" ? 2 : 0) + (r.group_id ? 0 : 1); // 0 is closest: this kind, in a group of the bot
  const hits = rules.filter((r) => (r.group_id === "" || groupIds.includes(r.group_id)) && (r.kind === "*" || r.kind === kind));
  if (!hits.length) return null;
  // needs_owner first, always. Within one action, the closest rule (then the oldest) is the one the audit names.
  const order = (r) => (r.action === "needs_owner" ? 0 : 10) + tier(r);
  return [...hits].sort((a, b) => order(a) - order(b) || (a.id ?? 0) - (b.id ?? 0))[0];
}

// One organization's rules. store: that organization's scoped store (store.forOrg(org)).
// createConn (below) makes one per organization and routes each caller to its own.
// notify: optional, called after a result with files or a table (hosted: emails the owner). Never blocks the result.
const taskKind = (v) => {
  if (v === undefined || v === null || v === "") return "";
  const k = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (!KIND_NAME.test(k)) fail(400, "kind is a short name such as money, customer or lead.");
  return k;
};
const ruleKind = (v) => {
  const k = typeof v === "string" ? v.trim().toLowerCase() : "";
  if (k !== "*" && !KIND_NAME.test(k)) fail(400, "kind is a short name such as money, customer or lead, or * for every kind.");
  return k;
};
const ruleLine = (r) => ({ id: r.id, group: r.group_id || "any", kind: r.kind === "*" ? "every kind" : r.kind, kind_name: r.kind, action: r.action,
  set_by: r.created_by, updated_at: r.updated_at });
const ruleText = (r) => `${r.group_id ? "group " + r.group_id : "any group"}, ${r.kind === "*" ? "every kind" : "kind " + r.kind}: ${r.action}`;

// dataKey: CONN_DATA_KEY (base64, 32 bytes). Off when missing or wrong: the data sources say so, nothing else stops.
// sourceFetch: the fetch used for data source calls (tests pass a stub).
export function createCore({ store, org = store?.org ?? "overall", now = () => Date.now(), silentMs = 15 * MINUTE, enrollMs = 30 * MINUTE, intake, notify, onAction, silentAlert,
  dataKey, sourceFetch, sourceTimeoutMs, askAlert } = {}) {
  if (!store) throw new Error("createCore needs a store");
  const keyState = dataKey ? importDataKey(dataKey) : Promise.resolve({ state: "off", reason: DATA_KEY_OFF });
  const dataKeyOrFail = async () => { const k = await keyState; if (k.state !== "ok") fail(503, k.reason); return k.key; };
  // Settings and secrets are checked by sources.mjs, which throws SourceRefusal; the HTTP and MCP doors want a ConnError.
  const sourceOk = (fn) => { try { return fn(); } catch (e) { if (e instanceof SourceRefusal) fail(e.status, e.message); throw e; } };
  const sourceAsync = async (fn) => { try { return await fn(); } catch (e) { if (e instanceof SourceRefusal) fail(e.status, e.message); throw e; } };
  // w: the caller (who) or a plain actor name. extra: { target, before, after, source }.
  // onAction: optional, told the action name after each row (opt-in product data counts it; never the row).
  const log = async (w, action, task_id, detail, extra = {}) => {
    const id = await store.appendAudit(auditEntry({ at: now(), org_id: org, ...actorOf(w), action, task_id: task_id ?? null, detail: detail ?? null, ...extra }));
    if (onAction) { try { await onAction(action); } catch {} }
    return id;
  };
  const profileVersion = async () => Number((await store.getSetting("profile_version")) ?? 0);
  // Spend the bots reported, per bot and for the whole organization: today, this week (from Monday) and this month. UTC.
  async function spendReport() {
    const t = now(), p = periods(t);
    const rows = await store.usageSince(p.from), by = spendByBot(rows, p), zero = { tasks: 0, spend_usd: 0, tokens: 0 };
    const bots = (await store.listBots()).map((b) => ({ id: b.id, name: b.name, status: b.status,
      daily_task_cap: b.daily_task_cap ?? null, daily_spend_usd: b.daily_spend_usd ?? null,
      today: by[b.id]?.today ?? zero, week: by[b.id]?.week ?? zero, month: by[b.id]?.month ?? zero }));
    return { at: t, reported_by: REPORTED_BY, org: spendTotal(rows, p), bots, periods: { today: p.today, week_from: p.week, month_from: p.month, resets_at: resetsAt(t) } };
  }
  // A hash of the bot's instructions, the names of the facts its groups grant (not the values: every check-in
  // carries those, and GET /os shows none), the org's playbooks (newest bodies)
  // and the data sources it may call (name, host, access; never a key).
  // It changes when any of them does. Short: 16 hex characters.
  // The bot's limits, in concrete words for GET /os:
  // what it may do, which kinds of work need the owner (its approval rules), and its caps.
  async function limitsOf(b) {
    const groupIds = (await store.groupsOfBot(b.id)).map((g) => g.id);
    const mine = (await store.listRules()).filter((r) => r.group_id === "" || groupIds.includes(r.group_id));
    const held = [...new Set(mine.filter((r) => r.action === "needs_owner").map((r) => r.kind))].sort();
    const needs = held.includes("*") ? "every result waits for the owner's OK, even with proof."
      : held.length ? `results of kind ${held.join(", ")} wait for the owner's OK, even with proof.`
      : "no approval rule holds your work.";
    const caps = [b.daily_task_cap != null ? `${b.daily_task_cap} task${b.daily_task_cap === 1 ? "" : "s"} a day` : null,
      b.daily_spend_usd != null ? `$${b.daily_spend_usd} of reported spend a day` : null].filter(Boolean);
    return ["Your limits:",
      "- You may: work the tasks assigned to you, using only the facts Conn gives you and the data sources listed below.",
      "- Stop for anything that spends money, reaches a person outside the business, or needs access you were not given. If a person can unblock you, ask the owner (POST /tasks/<id>/ask). If not, report status \"failed\" with what you need.",
      `- Needs the owner: ${needs} A result with no proof, or whose facts changed while you worked, waits too. Ask the owner when unsure.`,
      `- Caps: ${caps.length ? caps.join(" and ") : "none set"}. Days are UTC. At a cap, a claim is refused (429) until resets_at.`];
  }
  async function rulesVersionOf(b, facts) {
    const playbooks = [];
    for (const p of await store.listPlaybooks()) playbooks.push([p.name, p.version, (await store.latestPlaybook(p.name))?.body ?? ""]);
    const sources = (await sourcesForBot(b)).map((x) => [x.name, x.host, x.access]);
    const wiki = (await wikiFor(b)).map((p) => [p.slug, p.version]);
    const tables = (await corpus.tablesFor(b)).map((t) => [t.id, t.version, t.can]); // the tables, their columns and this bot's rights, not the rows
    return (await sha256(JSON.stringify({ instructions: b.instructions ?? "", fact_names: Object.keys(facts).sort(), playbooks, sources, limits: await limitsOf(b), ...(wiki.length ? { wiki } : {}), ...(tables.length ? { tables } : {}) }))).slice(0, 16);
  }
  // ---------- the wiki (migration 0016) ----------
  // A page reaches a bot when it is shared with all bots, or with a group the bot is in: the same way facts do.
  async function wikiFor(b) {
    const mine = new Set((await store.groupsOfBot(b.id)).map((g) => g.id));
    return (await store.listWiki()).filter((p) => p.all_bots || p.groups.some((g) => mine.has(g)));
  }
  const wikiLine = (p) => ({ slug: p.slug, title: p.title, version: p.version, visible_to: p.all_bots ? "all bots" : p.groups.length ? p.groups : "no bots yet",
    all_bots: p.all_bots, groups: p.groups, created_by: p.created_by, created_at: p.created_at, updated_by: p.updated_by, updated_at: p.updated_at,
    ...(p.size !== undefined ? { size: p.size } : {}) });
  const wikiFull = (p) => ({ ...wikiLine(p), body: p.body });
  async function wikiOrFail(slug) {
    const p = typeof slug === "string" && WIKI_SLUG.test(slug) ? await store.getWiki(slug) : null;
    if (!p) fail(404, `No wiki page named ${String(slug).slice(0, 60)}.`);
    return p;
  }
  // Create (no slug yet, or a new one) or change a page. base_version, when given, must be the current version,
  // so two editors never overwrite each other quietly.
  async function wikiSave(w, slug, args = {}) {
    const old = slug ? await store.getWiki(slug) : null;
    if (slug && !old && args.create !== true) fail(404, `No wiki page named ${String(slug).slice(0, 60)}.`);
    const title = str(args.title ?? old?.title, "title", WIKI_LIMITS.title, { required: true }).trim();
    if (!title) fail(400, "A page needs a title.");
    const body = str(args.body ?? old?.body ?? "", "body", WIKI_LIMITS.body);
    if (looksSecret(title) || looksSecret(body)) fail(400, "That looks like a password, key or card number. Keep those out of the wiki.");
    const s = old?.slug ?? slug ?? (args.slug ? String(args.slug) : slugify(title));
    if (!WIKI_SLUG.test(s) || s === "new") fail(400, "The link name must be lowercase letters, numbers and dashes, up to 60, and not \"new\".");
    if (!old && (await store.getWiki(s))) fail(409, `A page named ${s} already exists. Pick another title or slug.`);
    if (!old && (await store.countWiki()) >= WIKI_LIMITS.pages) fail(400, `An organization can have up to ${WIKI_LIMITS.pages} wiki pages.`);
    if (old && args.base_version != null && args.base_version !== "" && Number(args.base_version) !== old.version)
      fail(409, `Someone saved this page since you opened it (now version ${old.version}). Reload it and make your change again.`);
    let groups = old?.groups ?? [];
    if (args.groups !== undefined) {
      if (!Array.isArray(args.groups) || args.groups.some((g) => typeof g !== "string")) fail(400, "groups must be a list of group ids.");
      const known = new Set((await store.listGroups()).map((g) => g.id));
      const bad = args.groups.filter((g) => !known.has(g));
      if (bad.length) fail(400, `No group named ${bad.slice(0, 3).join(", ")}.`);
      groups = [...new Set(args.groups)].sort();
    }
    const all_bots = args.all_bots !== undefined ? args.all_bots === true || args.all_bots === "1" || args.all_bots === "on" : old?.all_bots ?? false;
    if (old && old.title === title && old.body === body && old.all_bots === all_bots && JSON.stringify(old.groups) === JSON.stringify(groups)) return { ...wikiFull(old), note: "No change." };
    const t = now(), by = actorOf(w).actor;
    const p = { slug: s, title, body, groups, all_bots, version: (old?.version ?? 0) + 1, created_by: old?.created_by ?? by, created_at: old?.created_at ?? t,
      updated_by: by, updated_at: t, keep: WIKI_LIMITS.versions };
    await store.putWiki(p);
    const shown = (x) => x && { title: x.title, version: x.version, size: x.body.length, all_bots: x.all_bots, groups: x.groups };
    await log(w, old ? "wiki_updated" : "wiki_created", null, `${s}: ${clip(title, 80)}`, { target: `wiki:${s}`, before: shown(old), after: shown(p) });
    return { ...wikiFull(await store.getWiki(s)), note: old ? `Saved as version ${p.version}.` : "Page made." };
  }
  const assignTimes = [];

  // ---------- resource locks (migration 0010) ----------
  // A lock is per organization and per name. A lease that has run out counts as free: its row is
  // removed by the sweep (or by the next take), and each one is audited as lock_expired.
  const releaseLocks = async (botId, why) => {
    const names = await store.releaseBotLocks(botId);
    for (const name of names) await log("system", "lock_released", null, `${name}: ${why}`, { target: `lock:${name}`, before: { holder: botId } });
    return names;
  };
  async function expiredSweep() {
    for (const r of await store.expireLocks(now())) await log("system", "lock_expired", null, `${r.name} (held by ${r.holder})`, { target: `lock:${r.name}`, before: { holder: r.holder, expires_at: r.expires_at } });
  }
  const lockView = async () => ({ now: now(), locks: (await store.listLocks(now())).map(lockLine) });

  // ---------- task chains (migration 0010) ----------
  // The next step's task is made when this one is accepted: done with proof, auto-ok, or approved by the owner.
  // A failed result stops the chain and flags it; so does a next bot that can no longer take the step.
  function nextBrief(template, t, files) {
    const result = String(t.result ?? "").slice(0, 10_000);
    let brief = String(template ?? "");
    if (brief.includes("{{result}}")) brief = brief.split("{{result}}").join(result);
    else brief = [brief, `Result from step ${t.chain_step ?? 1} (task ${t.id}):`, result].filter(Boolean).join("\n\n");
    if (files.length) brief += `\n\nFiles from task ${t.id} (ask the owner for their contents if you need them):\n` + files.map((f) => `- file ${f.id}: ${f.name}`).join("\n");
    return brief.slice(0, LIMITS.brief);
  }
  async function advanceChain(t) {
    if (!t.next_step) return null;
    const step = t.next_step, n = (t.chain_step ?? 1) + 1, total = t.chain_total ?? n;
    const b = await store.getBot(step.to);
    if (!b || b.status === "revoked" || b.status === "archived") {
      await store.updateTask(t.id, { chain_flag: "refused", updated_at: now() }, null);
      await log("system", "chain_stopped", t.id, `step ${n} of ${total}: ${step.to} cannot take it`, { target: `task:${t.id}`, after: { flag: "refused" } });
      return { stopped: "refused" };
    }
    const files = (await store.listFiles(t.id)).filter((f) => f.part === "result").map((f) => ({ id: f.id, name: f.name }));
    const id = await store.insertTask({ to_bot: step.to, title: step.title, brief: nextBrief(step.brief_template, t, files), priority: t.priority ?? "normal", files: [],
      playbook: null, kind: step.kind ?? "", created_by: `chain:${t.chain_id}`, created_at: now(), next_step: step.next ?? null, chain_id: t.chain_id, chain_step: n, chain_total: total });
    await log("system", "chain_step_made", id, `step ${n} of ${total} for ${step.to}`, { target: `task:${id}`, after: { from_task: t.id, to: step.to, step: n, of: total } });
    return { id, step: n, of: total };
  }
  // Checks the steps after a task (nested: {to, title, brief_template?, next?}) and returns them nested again.
  async function checkNext(next) {
    const steps = [];
    let node = next;
    while (node) {
      if (typeof node !== "object" || Array.isArray(node)) fail(400, "next must be a step: {to, title, brief_template, next}.");
      const to = String(node.to ?? "");
      if (!BOT_ID.test(to)) fail(400, "Each step needs a bot id in to.");
      const title = str(node.title, "step title", LIMITS.title, { required: true });
      const brief_template = str(node.brief_template ?? "", "brief_template", LIMITS.brief);
      const b = await store.getBot(to);
      if (!b || b.status === "revoked" || b.status === "archived") fail(404, `No active bot named ${to} for a step of the chain.`);
      const kind = taskKind(node.kind);
      steps.push({ to, title, brief_template, ...(kind ? { kind } : {}) });
      node = node.next;
      if (node && steps.length >= CHAIN_MAX - 1) fail(400, `A chain holds at most ${CHAIN_MAX} steps.`);
    }
    return { nested: steps.reduceRight((acc, s) => ({ ...s, next: acc }), null), count: steps.length };
  }

  // ---------- the master key ----------
  // Two settings. commander_key_hash: the setup key (self-host: data/commander.key; hosted: the
  // CONN_COMMANDER_KEY secret). master_key_hash: the key Conn made itself (rotateMasterKey).
  // Once a master key exists, only it is the commander key and the setup key is dead.
  // Setting a new setup key (owner.setCommanderKey) is the recovery door: it clears the master key.
  const activeCommanderHash = async () => (await store.getSetting("master_key_hash")) || (await store.getSetting("commander_key_hash")) || null;

  const needCommander = (who) => {
    if (who?.role !== "commander") fail(403, "Refused: only the commander key can do this. A bridge key cannot.");
    if (who.org && who.org !== org) fail(403, "Refused: wrong organization.");
  };
  async function needBot(who) {
    if (who?.role !== "bot") fail(403, "Refused: this needs a bridge key.");
    if (who.org !== org) fail(401, "Refused: this key is not valid."); // a bridge key works in its own organization only
    // Read fresh on every call, so a scope change or a revoke applies on the bot's next request.
    const bot = await store.getBot(who.botId);
    if (!bot || bot.status !== "active") fail(401, "Refused: this key is not valid.");
    await store.updateBot(bot.id, { last_seen: now(), silent: false });
    return bot;
  }

  // ---------- groups (roles) ----------
  // A bot's scope: every fact any of its groups holds. Read fresh on every request.
  async function scopeOf(bot) {
    const names = new Set();
    for (const g of await store.groupsOfBot(bot.id)) for (const f of g.facts) names.add(f);
    return [...names].sort();
  }
  // Every bot's groups and scope at once, for lists.
  async function accessMap() {
    const groups = new Map((await store.listGroups()).map((g) => [g.id, g]));
    const map = new Map();
    for (const m of await store.listMembers()) {
      const g = groups.get(m.group_id); if (!g) continue;
      const a = map.get(m.bot_id) ?? { groups: [], facts: new Set() };
      a.groups.push(g.id); for (const f of g.facts) a.facts.add(f);
      map.set(m.bot_id, a);
    }
    return (botId) => { const a = map.get(botId); return { groups: a?.groups ?? [], scope: a ? [...a.facts].sort() : [] }; };
  }
  const factList = (v, name = "facts") => {
    if (!Array.isArray(v) || v.length > 200 || v.some((s) => typeof s !== "string" || !FACT_NAME.test(s))) fail(400, `${name} must be a list of fact names.`);
    return [...new Set(v)].sort();
  };
  async function groupIds(v) {
    if (!Array.isArray(v) || v.length > 50 || v.some((s) => typeof s !== "string")) fail(400, "groups must be a list of group ids.");
    for (const id of v) if (!(await store.getGroup(id))) fail(404, `No group named ${id}.`);
    return [...new Set(v)];
  }
  // The old per-bot fact list still works as a shorthand: it sets the facts of the bot's own group
  // (id = the bot id), the same group migration 0004 makes, and puts the bot in it.
  async function ownGroup(b, scope) {
    const facts = factList(scope, "scope");
    const g = await store.getGroup(b.id);
    if (g) await store.updateGroup(b.id, { facts, updated_at: now() });
    else await store.insertGroup({ id: b.id, name: b.name, description: `${b.name}'s own facts.`, facts, created_at: now() });
    return b.id;
  }
  const groupLine = (g, members) => ({ id: g.id, name: g.name, description: g.description, facts: g.facts,
    members: members.filter((m) => m.group_id === g.id).map((m) => m.bot_id), updated_at: g.updated_at });

  // Only facts the owner approved, and only those the bot's groups allow.
  async function factsFor(bot) {
    const out = {};
    for (const name of await scopeOf(bot)) { const f = await store.getFact(name); if (f) out[name] = f.value; }
    return out;
  }
  // ---------- receipts: when Conn last sent a bot a newer version of a fact (the Start page) ----------
  // One setting per organization and bot: { fact: { v: the version sent, at } }. Names and versions, never a value.
  // The store keeps settings per account, so another account never reads it. It says what Conn SENT, not what a bot did with it.
  const sentKey = (botId) => `facts_sent:${org}:${botId}`;
  async function factsSent(b) {
    let all = {};
    try { all = JSON.parse((await store.getSetting(sentKey(b.id))) || "{}"); } catch {}
    // A bot deleted and made again under the same id starts with no receipts.
    return Object.fromEntries(Object.entries(all).filter(([, x]) => x?.at >= b.created_at));
  }
  // sent: the facts in this answer, name to value. Saved only when a version rose. A side note: it never stops a bot's read.
  async function noteSent(b, sent) {
    if (!Object.keys(sent).length) return;
    try {
      const had = await factsSent(b), rose = {};
      // The value must match too: a fact changed since it was read for this answer was not sent in its new version.
      for (const f of await store.listFacts())
        if (Object.hasOwn(sent, f.name) && sent[f.name] === f.value && f.changed_in > (had[f.name]?.v ?? 0)) rose[f.name] = { v: f.changed_in, at: now() };
      if (Object.keys(rose).length) await store.setSetting(sentKey(b.id), JSON.stringify({ ...had, ...rose }));
    } catch {}
  }
  const publicTask = (t) => ({ id: t.id, to: t.to_bot, title: t.title, brief: t.brief, priority: t.priority, kind: t.kind ?? "", files: t.files,
    playbook: t.playbook, playbook_version: t.playbook_version, status: t.status, progress: t.progress, result: t.result,
    proof: t.proof, profile_version: t.profile_version, stale_facts: t.stale, attempts: t.attempts, facts: t.facts ?? [],
    chain: t.chain_id ? { id: t.chain_id, step: t.chain_step, of: t.chain_total, flag: t.chain_flag ?? null } : null,
    questions: (t.asks ?? []).map(askLine), ...(t.status === "waiting_on_owner" ? { waiting_on_owner: lastAsk(t)?.question ?? "" } : {}),
    created_at: t.created_at, updated_at: t.updated_at });
  const fileLine = (f) => ({ id: f.id, name: f.name, mime: f.mime, size: f.size, part: f.part, created_at: f.created_at });
  async function saveFiles(who, t, files, part) {
    const saved = [];
    for (const f of files) {
      const chunks = [];
      for (let i = 0; i < f.b64.length; i += FILE_LIMITS.chunkChars) chunks.push(f.b64.slice(i, i + FILE_LIMITS.chunkChars));
      const id = await store.insertFile({ task_id: t.id, name: f.name, mime: f.mime, size: f.size, sha256: await sha256(f.b64), part, created_by: actorOf(who).actor, created_at: now() }, chunks);
      await log(who, "file_uploaded", t.id, `${f.name} (${mb(f.size)}, ${f.mime})`, { target: `file:${id}`, after: { name: f.name, size: f.size, mime: f.mime, part } });
      saved.push({ id, name: f.name, mime: f.mime, size: f.size, part });
    }
    return saved;
  }
  // The owner's and commander's view: also the steps still to come (next_step), which bots never see.
  const withFiles = async (t) => ({ ...publicTask(t), table: t.result_table ?? null, next_step: t.next_step ?? null, attachments: (await store.listFiles(t.id)).map(fileLine) });
  const taskLine = (t) => ({ id: t.id, to: t.to_bot, title: t.title, priority: t.priority, kind: t.kind ?? "", status: t.status, updated_at: t.updated_at,
    ...(t.status === "waiting_on_owner" ? { question: lastAsk(t)?.question ?? "", asked_at: lastAsk(t)?.at ?? null } : {}) });
  // A question and its answer, as the owner and the bot see them.
  const askLine = (a) => ({ asked_at: a.at, asked_by: a.by, question: a.question, answer: a.answer ?? null, answered_by: a.answered_by ?? null, answered_at: a.answered_at ?? null });
  const lastAsk = (t) => (t.asks ?? []).at(-1) ?? null;
  // Tasks this bot holds again with an answer it has not picked up yet.
  const answersFor = async (b) => (await store.listTasks({ to_bot: b.id, status: "claimed" })).filter((t) => t.answer_seen === false && lastAsk(t)?.answer)
    .map((t) => ({ task_id: t.id, title: t.title, question: lastAsk(t).question, answer: lastAsk(t).answer, answered_at: lastAsk(t).answered_at, claim_id: t.claim_id }));
  // The owner (signed in, a commander key or the CEO bot) answers a question. The task goes back to the same
  // bot as claimed, with the same claim_id; a bot that is gone or off puts it back in the queue instead.
  async function answerTask(w, id, { answer } = {}) {
    answer = str(answer, "answer", LIMITS.answer, { required: true }).trim();
    if (!answer) fail(400, "answer is required.");
    if (looksSecret(answer)) fail(400, NO_SECRET_ANSWER);
    const t = await store.getTask(Number(id)); if (!t) fail(404, "No such task.");
    if (t.status !== "waiting_on_owner") fail(409, `Task ${t.id} is ${t.status}: only a task waiting on you can be answered.`);
    const b = await store.getBot(t.to_bot);
    const back = !!(b && b.status === "active" && t.claim_id);
    const asks = [...(t.asks ?? [])];
    const last = { ...(asks.pop() ?? { at: now(), by: t.to_bot, question: "" }), answer, answered_by: actorOf(w).actor, answered_at: now() };
    const r = await store.updateTask(t.id, { status: back ? "claimed" : "queued", asks: [...asks, last], answer_seen: back ? 0 : 1, updated_at: now(),
      ...(back ? {} : { claim_id: null, claimed_at: null }) }, ["waiting_on_owner"]);
    if (!r) fail(409, `Task ${t.id} is no longer waiting on you.`);
    await log(w, "task_answered", t.id, clip(answer, 200), { target: `task:${t.id}`, before: { status: "waiting_on_owner", question: clip(last.question, 200) },
      after: { status: r.status, answer: clip(answer, 200) } });
    return { ...publicTask(r), note: back ? `${b.name} gets the answer on its next check-in and carries on with the same claim.` : "The bot is not active, so the task went back to the queue with the answer in it." };
  }
  // scope: the facts the bot may see now (the union of its groups). groups: the group ids it is in.
  // Today's usage per bot (claims, reported spend and tokens), read once for a list of bots.
  const usageToday = async () => new Map((await store.usageSince(periods(now()).today)).map((r) => [r.bot_id, r]));
  const usageRow = async (botId, day) => (await store.usageSince(day)).find((r) => r.bot_id === botId) ?? null;
  // today: what the bot has used today, reported spend labeled as the bot's own. capped: over a cap right now.
  // table_rights: what it may do in each business table, or "no table rights yet".
  const botLine = (b, access, usage, rights) => {
    const u = usage.get(b.id) ?? null, cap = capState(b, u), mine = access(b.id);
    return { id: b.id, name: b.name, status: b.status, ...mine, table_rights: rights(mine.groups), check_in_every_minutes: b.check_every ?? 5,
      last_seen: b.last_seen, silent: b.silent, archived_at: b.archived_at ?? null,
      daily_task_cap: b.daily_task_cap ?? null, daily_spend_usd: b.daily_spend_usd ?? null,
      today: { tasks: u?.claims ?? 0, spend_usd: u?.spend_usd ?? 0, tokens: u?.tokens ?? 0, reported_by: REPORTED_BY },
      capped: cap.capped, capped_reason: cap.reason, resets_at: cap.capped ? resetsAt(now()) : null };
  };
  const botLines = async (bots) => { const access = await accessMap(); const usage = await usageToday(), rights = await corpus.rightsLookup(); return bots.map((b) => botLine(b, access, usage, rights)); };
  const oneBot = async (id) => (await botLines([await store.getBot(id)]))[0];

  async function issueCode(botId) {
    const code = enrollCode();
    const expires = now() + enrollMs;
    await store.updateBot(botId, { enroll_hash: await sha256(code), enroll_expires: expires });
    return { enroll_code: code, expires_at: expires };
  }

  // ---------- board storage ----------
  // A new owner gets the default board. It is written to the database the first time it is read,
  // so every widget has an id the owner (or their AI, over MCP) can change or remove.
  async function seedBoard() {
    if ((await store.getSetting("board_seeded")) === "1") return;
    await store.setSetting("board_seeded", "1");
    let position = 1;
    for (const w of DEFAULT_BOARD) await store.insertWidget({ ...cleanWidget(w, fail), position: position++, created_at: now() });
  }
  const widgets = async () => { await seedBoard(); return store.listWidgets(); };
  const widgetLine = (w) => ({ id: w.id, kind: w.kind, title: w.title, config: w.config, position: w.position });
  const intIn = (v, name, lo, hi) => { const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) fail(400, `${name} must be a whole number from ${lo} to ${hi}.`); return n; };

  // ---------- silent bots ----------
  async function sweep() {
    const flagged = [], released = [];
    await expiredSweep();
    for (const b of await store.listBots()) {
      if (b.status !== "active" || b.silent || b.last_seen == null || now() - b.last_seen < silentAfterMs(b, silentMs)) continue;
      await store.updateBot(b.id, { silent: true });
      flagged.push(b.id);
      await log("system", "bot_silent", null, b.id);
      if (silentAlert) {
        try { await silentAlert({ org, bot: b, log: (action, detail, extra) => log("system", action, null, detail, extra) }); }
        catch (e) { await log("system", "silent_alert_failed", null, String(e?.message ?? e).slice(0, 200)); }
      }
      for (const t of await store.claimedBy(b.id)) {
        // Back to the queue with no claim: any late report from the old claim is refused.
        const r = await store.updateTask(t.id, { status: "queued", claim_id: null, claimed_at: null, updated_at: now() }, ["claimed"]);
        if (r) { released.push(t.id); await log("system", "task_released", t.id, `bot ${b.id} went silent`); }
      }
    }
    return { flagged, released };
  }

  // ---------- commander ----------
  const commander = {
    async createBot(who, { id, name, instructions = "", scope, groups = [], check_in_every_minutes = 5 }) {
      needCommander(who);
      name = str(name, "name", 80, { required: true });
      id = id ?? name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
      if (!BOT_ID.test(id)) fail(400, "Bot id must be lower case letters, numbers and dashes.");
      if (await store.getBot(id)) fail(409, `A bot named ${id} already exists.`);
      const ids = await groupIds(groups);
      if (scope !== undefined) { factList(scope, "scope"); if (scope.length && (await store.getGroup(id))) fail(409, `A group named ${id} already exists. Pass groups instead of scope.`); }
      const every = checkEvery(check_in_every_minutes);
      await store.insertBot({ id, name, instructions: str(instructions, "instructions", LIMITS.brief), check_every: every, created_at: now() });
      if (scope?.length) ids.push(await ownGroup({ id, name }, scope));
      if (ids.length) await store.setBotGroups(id, ids);
      const code = await issueCode(id);
      await log(who, "bot_created", null, id, { target: `bot:${id}`, after: { name, check_in_every_minutes: every, groups: ids } });
      return { bot: await oneBot(id), ...code };
    },
    async listBots(who) { needCommander(who); await sweep(); return botLines(await store.listBots()); },
    // Read only: the questions to ask the owner about a bot, and a small set of rights to suggest.
    // bot_id: one that exists; or name and purpose, before it is made. Setting rights is corpusTableSave, never this.
    async botScope(who, { bot_id, name = "", purpose = "" } = {}) {
      needCommander(who);
      const b = bot_id ? await store.getBot(String(bot_id)) : null;
      if (bot_id && !b) fail(404, "No such bot.");
      const access = await accessMap(), members = (await store.listBots()).filter((x) => x.status !== "revoked" && x.status !== "archived").map((x) => ({ id: x.id, groups: access(x.id).groups }));
      const groups = (await store.listGroups()).map((g) => ({ id: g.id, name: g.name, members: members.filter((m) => m.groups.includes(g.id)).map((m) => m.id) }));
      const out = scopeFor({ bot: b, name: str(name, "name", 80), purpose: str(purpose, "purpose", LIMITS.brief), tables: await corpus.tables(), groups });
      return b ? { bot: b.id, rights_now: (await corpus.rightsLookup())(access(b.id).groups), ...out } : out;
    },
    async updateBot(who, id, { name, instructions, scope, groups, check_in_every_minutes }) {
      needCommander(who);
      const b = await store.getBot(id); if (!b) fail(404, "No such bot.");
      const fields = {};
      if (name !== undefined) fields.name = str(name, "name", 80, { required: true });
      if (instructions !== undefined) fields.instructions = str(instructions, "instructions", LIMITS.brief);
      if (check_in_every_minutes !== undefined) fields.check_every = checkEvery(check_in_every_minutes);
      const changed = Object.keys(fields);
      const beforeGroups = (await store.groupsOfBot(id)).map((g) => g.id);
      const snap = (x, gs) => ({ name: x.name, instructions: clip(x.instructions), check_in_every_minutes: x.check_every ?? 5, groups: gs });
      const before = snap(b, beforeGroups);
      if (groups !== undefined) { await store.setBotGroups(id, await groupIds(groups)); changed.push("groups"); }
      if (scope !== undefined) {
        const gid = await ownGroup(b, scope);
        const mine = (await store.groupsOfBot(id)).map((g) => g.id);
        if (!mine.includes(gid)) await store.setBotGroups(id, [...mine, gid]);
        changed.push("scope");
      }
      await store.updateBot(id, fields);
      const after = snap(await store.getBot(id), (await store.groupsOfBot(id)).map((g) => g.id));
      const kind = changed.length === 1 && changed[0] === "check_every" ? "bot_interval_changed" : "bot_updated";
      await log(who, kind, null, `${id}: ${changed.join(", ")}`, { target: `bot:${id}`, before, after });
      return oneBot(id);
    },

    // ---------- groups (roles): which facts their members may see ----------
    async listGroups(who) {
      needCommander(who);
      const members = await store.listMembers();
      return (await store.listGroups()).map((g) => groupLine(g, members));
    },
    async createGroup(who, { id, name, description = "", facts = [] } = {}) {
      needCommander(who);
      name = str(name, "name", 80, { required: true });
      id = id ?? name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
      if (!BOT_ID.test(id)) fail(400, "Group id must be lower case letters, numbers and dashes.");
      if (await store.getGroup(id)) fail(409, `A group named ${id} already exists.`);
      await store.insertGroup({ id, name, description: str(description, "description", 500), facts: factList(facts), created_at: now() });
      await log(who, "group_created", null, id, { target: `group:${id}`, after: { name, facts: factList(facts) } });
      return groupLine(await store.getGroup(id), []);
    },
    // Changes apply on each member's next request.
    async updateGroup(who, id, { name, description, facts } = {}) {
      needCommander(who);
      const g = await store.getGroup(id); if (!g) fail(404, "No such group.");
      const fields = { updated_at: now() };
      if (name !== undefined) fields.name = str(name, "name", 80, { required: true });
      if (description !== undefined) fields.description = str(description, "description", 500);
      if (facts !== undefined) fields.facts = factList(facts);
      await store.updateGroup(id, fields);
      const g2 = await store.getGroup(id);
      await log(who, "group_updated", null, `${id}: ${Object.keys(fields).filter((k) => k !== "updated_at").join(", ")}`,
        { target: `group:${id}`, before: { name: g.name, description: g.description, facts: g.facts }, after: { name: g2.name, description: g2.description, facts: g2.facts } });
      return groupLine(await store.getGroup(id), await store.listMembers());
    },
    // Refused while bots are in it, unless force: then they lose its facts on their next request.
    async deleteGroup(who, id, { force = false } = {}) {
      needCommander(who);
      const g = await store.getGroup(id); if (!g) fail(404, "No such group.");
      const members = (await store.listMembers()).filter((m) => m.group_id === id).map((m) => m.bot_id);
      if (members.length && force !== true && force !== "true" && force !== "1")
        fail(409, `Refused: ${g.name} still has ${members.length} bot${members.length === 1 ? "" : "s"} (${members.join(", ")}). Take them out first, or delete with force.`);
      await corpus.dropGroup(who, id); // first, so a group made later under the same id never inherits its tables
      await store.deleteGroup(id);
      await log(who, "group_deleted", null, members.length ? `${id} (had ${members.join(", ")})` : id, { target: `group:${id}`, before: { name: g.name, facts: g.facts, members } });
      return { id, deleted: true, removed_from: members };
    },
    // Replaces the bot's groups with exactly this list. Applies on its next request.
    async setBotGroups(who, botId, { groups } = {}) {
      needCommander(who);
      const b = await store.getBot(botId); if (!b) fail(404, "No such bot.");
      const ids = await groupIds(groups);
      const before = (await store.groupsOfBot(b.id)).map((g) => g.id);
      await store.setBotGroups(b.id, ids);
      await log(who, "bot_groups_set", null, `${b.id}: ${ids.join(", ") || "none"}`, { target: `bot:${b.id}`, before: { groups: before }, after: { groups: ids } });
      return oneBot(b.id);
    },

    // ---------- usage caps and spend: caps per bot per UTC day; spend is what the bots report ----------
    // Null clears a cap. Only the keys sent change.
    async setBotCaps(who, id, args = {}) {
      needCommander(who);
      const b = await store.getBot(id); if (!b) fail(404, "No such bot.");
      const fields = cleanCaps(args, fail);
      if (!Object.keys(fields).length) fail(400, "Send daily_task_cap and/or daily_spend_usd (null clears one).");
      await store.updateBot(id, fields);
      const shown = (x) => ({ daily_task_cap: x.daily_task_cap ?? null, daily_spend_usd: x.daily_spend_usd ?? null });
      await log(who, "bot_caps_set", null, `${id}: ${Object.keys(fields).join(", ")}`, { target: `bot:${id}`, before: shown(b), after: shown({ ...b, ...fields }) });
      return oneBot(id);
    },
    async spend(who) { needCommander(who); return spendReport(); },
    // ---------- data sources: one API key stored once, used by many bots, never shown to a bot ----------
    // The owner's view: the last 4 characters of each key, never the key. keys: "ok" or "off" (CONN_DATA_KEY).
    async listSources(who) {
      needCommander(who);
      const grants = await store.listSourceGrants();
      const k = await keyState;
      return { keys: k.state, note: k.state === "ok" ? DATA_KEY_RULE : k.reason, sources: (await store.listSources()).map((s) => sourceLine(s, grants)) };
    },
    async createSource(who, args = {}) {
      needCommander(who);
      const key = await dataKeyOrFail();
      const name = String(args.name ?? "").trim().toLowerCase();
      if (!SOURCE_NAME.test(name)) fail(400, "Source names are lower case letters, numbers and dashes, 2 to 40 characters, starting with a letter, such as quotes-api.");
      if (await store.getSource(name)) fail(409, `A data source named ${name} already exists.`);
      const settings = sourceOk(() => cleanSourceSettings(args));
      const secret = sourceOk(() => cleanSecret(args.secret));
      const sealed = await sealSecret(key, secret, aadOf(org, name));
      await store.insertSource({ name, base_url: settings.base_url, allowed_host: settings.allowed_host, auth_style: settings.auth_style, auth_name: settings.auth_name,
        ...sealed, hint: hintOf(secret), rate_per_minute: settings.rate_per_minute, created_by: actorOf(who).actor, created_at: now() });
      await log(who, "source_created", null, name, { target: `source:${name}`, after: { host: settings.allowed_host, auth_style: settings.auth_style,
        rate_per_minute: settings.rate_per_minute, ends_in: hintOf(secret) } });
      return sourceLine(await store.getSource(name), await store.listSourceGrants());
    },
    // The new key takes effect on the next call. Every bot keeps working; none of them needs a change.
    async rotateSource(who, name, { secret } = {}) {
      needCommander(who);
      const key = await dataKeyOrFail();
      const s = await store.getSource(String(name));
      if (!s) fail(404, "No such data source.");
      const clean = sourceOk(() => cleanSecret(secret));
      const sealed = await sealSecret(key, clean, aadOf(org, s.name));
      const at = now();
      await store.updateSource(s.name, { ...sealed, hint: hintOf(clean), rotated_at: at, updated_at: at });
      await log(who, "source_rotated", null, s.name, { target: `source:${s.name}`, before: { ends_in: s.hint }, after: { ends_in: hintOf(clean) } });
      return sourceLine(await store.getSource(s.name), await store.listSourceGrants());
    },
    // level: read (GET only), update (every method) or none (take the grant away). Applies on each bot's next call.
    async grantSource(who, name, { group, level } = {}) {
      needCommander(who);
      const s = await store.getSource(String(name));
      if (!s) fail(404, "No such data source.");
      if (typeof group !== "string" || !(await store.getGroup(group))) fail(404, `No group named ${String(group ?? "").slice(0, 40)}.`);
      if (level !== "none" && !SOURCE_LEVELS.includes(level)) fail(400, "level must be read, update or none.");
      const grants = await store.listSourceGrants();
      const before = grants.find((g) => g.source_name === s.name && g.group_id === group)?.level ?? "none";
      if (level === "none") await store.deleteSourceGrant(s.name, group);
      else await store.setSourceGrant(s.name, group, level, now());
      await log(who, level === "none" ? "source_revoked" : "source_granted", null, `${s.name} for ${group}: ${level}`,
        { target: `source:${s.name}`, before: { group, level: before }, after: { group, level } });
      return sourceLine(await store.getSource(s.name), await store.listSourceGrants());
    },
    async deleteSource(who, name) {
      needCommander(who);
      const s = await store.getSource(String(name));
      if (!s) fail(404, "No such data source.");
      const grants = (await store.listSourceGrants()).filter((g) => g.source_name === s.name).map((g) => ({ group: g.group_id, level: g.level }));
      await store.deleteSource(s.name);
      await log(who, "source_deleted", null, s.name, { target: `source:${s.name}`, before: { host: s.allowed_host, ends_in: s.hint, grants } });
      return { name: s.name, deleted: true, note: "Its key is gone from Conn. Bots that used it get a refusal from now on." };
    },

    // ---------- data: what Conn holds (read only for keys; approvals stay the owner's) ----------
    async listFactData(who, { group, status = "all" } = {}) {
      needCommander(who);
      return factData({ group, status });
    },
    async dbSummary(who) {
      needCommander(who);
      return { profile_version: await profileVersion(), counts: await store.counts() };
    },
    // A fresh code. When the bot enrolls with it, its old key stops working.
    async newEnrollCode(who, id) {
      needCommander(who);
      const b = await store.getBot(id); if (!b) fail(404, "No such bot.");
      if (b.status === "archived") fail(409, `${b.name} is archived. Restore it first.`);
      if (b.status === "revoked") await store.updateBot(id, { status: "waiting" });
      await log(who, "bot_key_reissued", null, id, { target: `bot:${id}`, before: { status: b.status }, after: { status: b.status === "revoked" ? "waiting" : b.status } });
      return issueCode(id);
    },
    async revokeBot(who, id) {
      needCommander(who);
      const b = await store.getBot(id); if (!b) fail(404, "No such bot.");
      await store.updateBot(id, { status: "revoked", key_hash: null, enroll_hash: null, enroll_expires: null });
      for (const t of await store.claimedBy(id)) await store.updateTask(t.id, { status: "queued", claim_id: null, claimed_at: null, updated_at: now() }, ["claimed"]);
      await releaseLocks(id, "bot revoked");
      await log(who, "bot_revoked", null, id, { target: `bot:${id}`, before: { status: b.status }, after: { status: "revoked" } });
      return { id, status: "revoked" };
    },
    // ---------- archive, restore, delete ----------
    // Archive: the key is revoked, the bot leaves the board and the pickers, its tasks and history stay.
    async archiveBot(who, id) {
      needCommander(who);
      const b = await store.getBot(id); if (!b) fail(404, "No such bot.");
      if (b.status === "archived") fail(409, `${b.name} is already archived.`);
      await store.updateBot(id, { status: "archived", key_hash: null, enroll_hash: null, enroll_expires: null, archived_at: now() });
      const released = [];
      for (const t of await store.claimedBy(id)) if (await store.updateTask(t.id, { status: "queued", claim_id: null, claimed_at: null, updated_at: now() }, ["claimed"])) released.push(t.id);
      await releaseLocks(id, "bot archived");
      await log(who, "bot_archived", null, id, { target: `bot:${id}`, before: { status: b.status }, after: { status: "archived", tasks_released: released.length } });
      return { id, status: "archived", note: "Its key is revoked. Its tasks and history are kept. Restore it any time; it then needs a new connect code." };
    },
    // Restore: back to waiting, with a fresh one-time code. The old key never works again.
    async restoreBot(who, id) {
      needCommander(who);
      const b = await store.getBot(id); if (!b) fail(404, "No such bot.");
      if (b.status !== "archived") fail(409, `${b.name} is not archived.`);
      await store.updateBot(id, { status: "waiting", archived_at: null });
      await log(who, "bot_restored", null, id, { target: `bot:${id}`, before: { status: "archived" }, after: { status: "waiting" } });
      return { bot: await oneBot(id), ...(await issueCode(id)) };
    },
    // Delete: only an archived bot, and only with its name typed. The bot row and its group links go.
    // Its tasks keep the bot id as plain text, and the audit trail is never touched.
    async deleteBot(who, id, { confirm } = {}) {
      needCommander(who);
      const b = await store.getBot(id); if (!b) fail(404, "No such bot.");
      if (b.status !== "archived") fail(409, `Refused: archive ${b.name} first. Only an archived bot can be deleted.`);
      if (typeof confirm !== "string" || confirm.trim() !== b.name) fail(400, `Refused: type the bot's name, ${b.name}, to delete it.`);
      const groups = (await store.groupsOfBot(id)).map((g) => g.id);
      const tasks = (await store.listTasks({ to_bot: id, limit: 100_000 })).length;
      await store.deleteBot(id);
      await log(who, "bot_deleted", null, id, { target: `bot:${id}`, before: { name: b.name, status: b.status, groups, tasks } });
      return { id, deleted: true, tasks_kept: tasks, note: "The bot and its group links are gone. Its tasks and the audit trail are kept." };
    },
    // next: the step after this one, {to, title, brief_template?, kind?, next?}. Up to 10 steps in all (a chain).
    async assignTask(who, { to, title, brief = "", priority = "normal", files = [], playbook, kind, next, facts = [] } = {}) {
      needCommander(who);
      const k = taskKind(kind);
      const b = await store.getBot(String(to ?? "")); if (!b || b.status === "revoked" || b.status === "archived") fail(404, `No active bot named ${to}.`);
      title = str(title, "title", LIMITS.title, { required: true });
      brief = str(brief, "brief", LIMITS.brief);
      if (!["normal", "urgent"].includes(priority)) fail(400, "priority must be normal or urgent.");
      if (!Array.isArray(files) || files.length > LIMITS.files) fail(400, `files must be a list of at most ${LIMITS.files}.`);
      let bytes = 0;
      for (const f of files) {
        str(f?.name, "file name", 200, { required: true });
        if (typeof f.content !== "string" || !/^[A-Za-z0-9+/=\s]*$/.test(f.content)) fail(400, "file content must be base64.");
        bytes += f.content.length;
      }
      if (bytes > LIMITS.fileBytes) fail(413, "files are too large.");
      const taskFacts = factList(facts, "facts");
      if (playbook !== undefined && playbook !== null) {
        playbook = str(playbook, "playbook", 100);
        if (!(await store.latestPlaybook(playbook))) fail(404, `No playbook named ${playbook}.`);
      }
      // Loop guard: a commander (human or bot) cannot flood a bot with work.
      const open = (await store.listTasks({ to_bot: b.id, status: "queued", limit: LIMITS.openTasksPerBot + 1 })).length;
      if (open >= LIMITS.openTasksPerBot) fail(429, `Refused: ${b.id} already has ${open} tasks waiting.`);
      // The steps after this one are checked first, so a refused chain does not count against the minute.
      const chain = next === undefined || next === null ? null : await checkNext(next);
      const t0 = now(); while (assignTimes.length && t0 - assignTimes[0] > MINUTE) assignTimes.shift();
      if (assignTimes.length >= LIMITS.assignsPerMinute) fail(429, "Refused: too many tasks assigned this minute.");
      assignTimes.push(t0);
      const chainId = chain?.count ? randomToken(8) : null;
      const id = await store.insertTask({ to_bot: b.id, title, brief, priority, files, playbook: playbook || null, kind: k, facts: taskFacts, created_by: actorOf(who).actor, created_at: now(),
        next_step: chain?.count ? chain.nested : null, chain_id: chainId, chain_step: chainId ? 1 : null, chain_total: chainId ? chain.count + 1 : null });
      await log(who, "task_assigned", id, b.id, { target: `task:${id}`, after: { to: b.id, title, priority, playbook: playbook || null, files: files.length, facts: taskFacts, ...(k ? { kind: k } : {}), ...(chainId ? { chain: chainId, steps: chain.count + 1 } : {}) } });
      return publicTask(await store.getTask(id));
    },
    // ----- approval rules (migration 0009): one set per organization. Owner only; a bridge key never sets one. -----
    async listRules(who) { needCommander(who); return (await store.listRules()).map(ruleLine); },
    async setRule(who, { kind, action, group } = {}) {
      needCommander(who);
      const k = ruleKind(kind);
      if (!RULE_ACTIONS.includes(action)) fail(400, "action must be auto_ok (accepted with proof, no review) or needs_owner (always waits for you).");
      const groupId = group === undefined || group === null || group === "" || group === "any" ? "" : String(group);
      if (groupId && !(await store.getGroup(groupId))) fail(404, `No group named ${groupId}.`);
      const old = await store.findRule(groupId, k);
      if (old) {
        if (old.action === action) return { ...ruleLine(old), note: "Already set that way." };
        await store.updateRule(old.id, { action, updated_at: now(), created_by: actorOf(who).actor });
        await log(who, "rule_set", null, ruleText({ ...old, action }), { target: `rule:${old.id}`, before: { action: old.action }, after: { action } });
        return ruleLine(await store.getRule(old.id));
      }
      const id = await store.insertRule({ group_id: groupId, kind: k, action, created_by: actorOf(who).actor, created_at: now() });
      const r = await store.getRule(id);
      await log(who, "rule_set", null, ruleText(r), { target: `rule:${id}`, after: { group: groupId || "any", kind: k, action } });
      return ruleLine(r);
    },
    async deleteRule(who, id) {
      needCommander(who);
      const r = await store.getRule(Number(id)); if (!r) fail(404, "No such rule.");
      await store.deleteRule(r.id);
      await log(who, "rule_deleted", null, ruleText(r), { target: `rule:${r.id}`, before: { group: r.group_id || "any", kind: r.kind, action: r.action } });
      return { id: r.id, deleted: true };
    },
    // The owner's switch for the silent-bot email (account setting, on by default). Audited.
    async setSilentAlerts(who, { on } = {}) {
      needCommander(who);
      needFullKey(who); // an account setting
      const want = on === true || on === "on" || on === "1" || on === 1 || on === "true" ? "on" : "off";
      const before = (await store.getSetting(SILENT_SETTING)) === "off" ? "off" : "on";
      await store.setSetting(SILENT_SETTING, want);
      if (before !== want) await log(who, want === "on" ? "silent_alerts_on" : "silent_alerts_off", null, "email when a bot goes quiet",
        { target: "account setting", before: { silent_alerts: before }, after: { silent_alerts: want } });
      return { silent_alerts: want };
    },
    // A chain of 2 to 10 steps: steps[0] is assigned now, the rest follow as each one is accepted.
    async createChain(who, { steps, priority = "normal" } = {}) {
      needCommander(who);
      if (!Array.isArray(steps) || steps.length < 2 || steps.length > CHAIN_MAX) fail(400, `A chain needs 2 to ${CHAIN_MAX} steps.`);
      let next;
      for (let i = steps.length - 1; i >= 1; i--) next = { to: steps[i]?.to, title: steps[i]?.title, brief_template: steps[i]?.brief ?? "", ...(steps[i]?.kind ? { kind: steps[i].kind } : {}), ...(next ? { next } : {}) };
      const first = steps[0] ?? {};
      const made = await commander.assignTask(who, { to: first.to, title: first.title, brief: first.brief ?? "", priority, kind: first.kind, next });
      await log(who, "chain_created", made.id, `${steps.length} steps`, { target: `task:${made.id}`, after: { chain: made.chain?.id, steps: steps.map((s) => s?.to) } });
      return { ...made, chain: { id: made.chain?.id ?? null, step: 1, of: steps.length } };
    },
    // Resource locks, for the owner's side. Names of held locks are shown to any key of the organization.
    async lockList(who) { needCommander(who); await expiredSweep(); return lockView(); },
    async lockBreak(who, name) {
      needCommander(who);
      name = lockName(name);
      const l = await store.breakLock(name);
      if (!l) fail(404, `Nobody holds ${name}.`);
      const expired = l.expires_at <= now();
      await log(who, expired ? "lock_expired" : "lock_broken", null, `${name} (held by ${l.holder})`, { target: `lock:${name}`, before: { holder: l.holder, expires_at: l.expires_at } });
      return { name, broken: !expired, was_held_by: l.holder, note: expired ? "That lease had already run out." : undefined };
    },
    async listTasks(who, { to, status } = {}) { needCommander(who); return (await store.listTasks({ to_bot: to, status })).map(taskLine); },
    // Attachments are listed (name, type, size), never their contents: only the signed-in owner downloads.
    async getTask(who, id) { needCommander(who); const t = await store.getTask(Number(id)); if (!t) fail(404, "No such task."); return withFiles(t); },
    // The owner's answer to a bot's question: on the task page, with a commander key, or relayed by the CEO bot. Audited.
    async answerTask(who, id, args = {}) { needCommander(who); return answerTask(who, id, args); },
    async reassignTask(who, id, { to } = {}) {
      needCommander(who);
      const t = await store.getTask(Number(id)); if (!t) fail(404, "No such task.");
      const target = to ?? t.to_bot;
      const b = await store.getBot(target); if (!b || b.status === "revoked" || b.status === "archived") fail(404, `No active bot named ${target}.`);
      // A failed chain step that is given another go is no longer a stopped chain.
      const r = await store.updateTask(t.id, { to_bot: b.id, status: "queued", claim_id: null, claimed_at: null, updated_at: now(), ...(t.chain_flag === "failed" ? { chain_flag: null } : {}) },
        ["queued", "claimed", "needs_review", "failed", "waiting_on_owner"]);
      if (!r) fail(409, `Task ${t.id} is ${t.status} and cannot be reassigned.`);
      await log(who, "task_reassigned", t.id, `${t.to_bot} -> ${b.id}`, { target: `task:${t.id}`, before: { to: t.to_bot, status: t.status }, after: { to: b.id, status: "queued" } });
      return publicTask(r);
    },
    async cancelTask(who, id) {
      needCommander(who);
      const old = await store.getTask(Number(id));
      const r = await store.updateTask(Number(id), { status: "cancelled", claim_id: null, updated_at: now() }, ["queued", "claimed", "needs_review", "waiting_on_owner"]);
      if (!r) fail(409, "Task not found or already finished.");
      await log(who, "task_cancelled", r.id, null, { target: `task:${r.id}`, before: { status: old?.status }, after: { status: "cancelled" } });
      // A cancelled step stops its chain: the steps after it are never made. Flagged and audited.
      if (r.chain_id && r.next_step) {
        const f = await store.updateTask(r.id, { chain_flag: "cancelled", updated_at: now() }, null);
        await log(who, "chain_stopped", r.id, `step ${r.chain_step} of ${r.chain_total} cancelled`, { target: `task:${r.id}`, after: { flag: "cancelled" } });
        return publicTask(f ?? r);
      }
      return publicTask(r);
    },
    async fleetStatus(who) {
      needCommander(who);
      const swept = await sweep();
      const tasks = await store.listTasks({ limit: 1000 });
      const counts = {};
      for (const t of tasks) counts[t.status] = (counts[t.status] ?? 0) + 1;
      return {
        bots: await botLines(await store.listBots()), tasks_by_status: counts,
        needs_your_ok: {
          results_to_review: tasks.filter((t) => t.status === "needs_review").map(taskLine),
          // Questions bots asked the owner (waiting_on_owner). Relay each one; answer with POST /tasks/<id>/answer.
          questions: tasks.filter((t) => t.status === "waiting_on_owner").map(taskLine),
          suggested_facts: (await store.listSuggestions("suggested")).length,
          suggested_rows: (await store.listCorpusSuggestions("suggested")).length,
          owner_requests: (await store.listCorpusRequests("waiting_on_owner")).length, // only the owner approves these, on the web
        },
        just_flagged_silent: swept.flagged,
      };
    },
    async log(who, limit = 200) { needCommander(who); return store.listEvents(Math.min(Number(limit) || 200, 1000)); },
    async profile(who) {
      needCommander(who);
      return { profile_version: await profileVersion(), facts: await store.listFacts(),
        suggested: await store.listSuggestions("suggested"), playbooks: await store.listPlaybooks() };
    },
    async suggestFact(who, args) { needCommander(who); return suggest(who, args); },

    // ---------- keys ----------
    // A new master key. Shown once, in this answer only. The old commander key dies at once,
    // and so does every sign-in session made with it (the session secret is the key's fingerprint).
    async rotateMasterKey(who) {
      needCommander(who);
      needFullKey(who);
      if (who.oauth) fail(403, "Refused: a connected app never makes or rotates a key.");
      const key = newCommanderKey();
      const made_at = now();
      await store.setSetting("master_key_hash", await sha256(key));
      await store.setSetting("master_key_hint", key.slice(-4));
      await store.setSetting("master_key_made_at", made_at);
      await log(who, "master_key_rotated", null, `new key ends in ${key.slice(-4)}`, { target: "master key" });
      return { master_key: key, hint: key.slice(-4), made_at, note: "Shown once. Conn keeps only its fingerprint. The old key stopped working." };
    },
    async keyInfo(who) {
      needCommander(who);
      if (who.orgKey) return { mode: "org", org, hint: null, made_at: null }; // createConn adds the hint
      return (await store.getSetting("master_key_hash"))
        ? { mode: "master", hint: await store.getSetting("master_key_hint"), made_at: Number(await store.getSetting("master_key_made_at")) }
        : (await store.getSetting("commander_key_hash")) ? { mode: "setup", hint: null, made_at: null } : { mode: "none", hint: null, made_at: null };
    },

    // ---------- the board: a whiteboard of dials, tiles, gears, a leaderboard and a log ----------
    async dashboardList(who) {
      needCommander(who);
      return { widgets: (await widgets()).map(widgetLine), ...catalog() };
    },
    async dashboardAdd(who, args = {}) {
      needCommander(who);
      const list = await widgets();
      if (list.length >= MAX_WIDGETS) fail(400, `The board holds at most ${MAX_WIDGETS} widgets. Remove one first.`);
      const w = cleanWidget(args, fail);
      const position = args.position === undefined || args.position === null ? (list.at(-1)?.position ?? 0) + 1 : intIn(args.position, "position", 0, 1000);
      const id = await store.insertWidget({ ...w, position, created_at: now() });
      await log(who, "widget_added", null, `${w.kind} ${id}`, { target: `widget:${id}`, after: { kind: w.kind, title: w.title, config: w.config, position } });
      return widgetLine(await store.getWidget(id));
    },
    async dashboardUpdate(who, id, args = {}) {
      needCommander(who);
      await seedBoard();
      const old = await store.getWidget(Number(id)); if (!old) fail(404, "No such widget.");
      if (args.kind !== undefined && args.kind !== old.kind) fail(400, "A widget cannot change its kind. Remove it and add a new one.");
      if (args.config !== undefined && (typeof args.config !== "object" || args.config === null || Array.isArray(args.config))) fail(400, "config must be an object.");
      const w = cleanWidget({ kind: old.kind, title: args.title ?? old.title, config: { ...old.config, ...(args.config ?? {}) } }, fail);
      const fields = { title: w.title, config: w.config, updated_at: now() };
      if (args.position !== undefined && args.position !== null) fields.position = intIn(args.position, "position", 0, 1000);
      await store.updateWidget(old.id, fields);
      await log(who, "widget_updated", null, `${old.kind} ${old.id}`, { target: `widget:${old.id}`, before: { title: old.title, config: old.config, position: old.position }, after: { title: fields.title, config: fields.config, position: fields.position ?? old.position } });
      return widgetLine(await store.getWidget(old.id));
    },
    async dashboardRemove(who, id) {
      needCommander(who);
      await seedBoard();
      const old = await store.getWidget(Number(id)); if (!old) fail(404, "No such widget.");
      await store.deleteWidget(old.id);
      await log(who, "widget_removed", null, `${old.kind} ${old.id}`, { target: `widget:${old.id}`, before: { kind: old.kind, title: old.title, config: old.config } });
      return { id: old.id, removed: true };
    },
    async dashboardReset(who) {
      needCommander(who);
      for (const w of await widgets()) await store.deleteWidget(w.id);
      await store.setSetting("board_seeded", "0");
      await log(who, "board_reset");
      return { widgets: (await widgets()).map(widgetLine) };
    },
    // Read only: every widget with its live numbers. Names, titles, counts and states; never briefs or results.
    async dashboard(who) {
      needCommander(who);
      await sweep();
      const access = await accessMap();
      // Archived bots leave the board (their tasks still count in the task numbers).
      return computeBoard({ widgets: await widgets(), bots: (await store.listBots()).filter((b) => b.status !== "archived").map((b) => ({ ...b, groups: access(b.id).groups })), tasks: await store.listTasks({ limit: 1000 }),
        suggestions: [...(await store.listSuggestions("suggested")), ...(await store.listCorpusSuggestions("suggested")), ...(await store.listCorpusRequests("waiting_on_owner"))], events: await store.listEvents(60), locks: await store.listLocks(now()), now: now(), usage: await store.usageSince(periods(now()).from) });
    },

    // ---------- the wiki: the owner on the web and the CEO bot (any commander key) read and edit pages ----------
    async wikiList(who) { needCommander(who); return (await store.listWiki()).map(wikiLine); },
    async wikiGet(who, slug) { needCommander(who); return wikiFull(await wikiOrFail(slug)); },
    async wikiCreate(who, args = {}) { needCommander(who); if (args.slug && (await store.getWiki(String(args.slug)))) fail(409, `A page named ${args.slug} already exists.`); return wikiSave(who, null, args); },
    async wikiSave(who, slug, args = {}) { needCommander(who); if (!WIKI_SLUG.test(String(slug))) fail(404, "No such wiki page."); return wikiSave(who, String(slug), args); },
    async wikiHistory(who, slug) {
      needCommander(who);
      const p = await wikiOrFail(slug);
      return { slug: p.slug, title: p.title, version: p.version, kept: WIKI_LIMITS.versions,
        versions: (await store.listWikiVersions(p.slug)).map((v) => ({ version: v.version, title: v.title, body: v.body, all_bots: v.all_bots, groups: v.groups, saved_by: v.saved_by, saved_at: v.saved_at })) };
    },
    async wikiDelete(who, slug) {
      needCommander(who);
      const p = await wikiOrFail(slug);
      await store.deleteWiki(p.slug);
      await log(who, "wiki_deleted", null, `${p.slug}: ${clip(p.title, 80)}`, { target: `wiki:${p.slug}`, before: { title: p.title, version: p.version, size: p.body.length } });
      return { deleted: p.slug };
    },

    // ---------- the corpus: business tables. The CEO bot (any commander key) sets up tables and writes rows,
    // and approves or rejects the rows bots suggest ----------
    async corpusList(who) { needCommander(who); return corpus.commander.corpusList(who); },
    async corpusRead(who, table, args) { needCommander(who); return corpus.commander.corpusRead(who, table, args); },
    async corpusSuggest(who, table, args) { needCommander(who); return corpus.commander.corpusSuggest(who, table, args); },
    async corpusTableCreate(who, args) { needCommander(who); return corpus.commander.corpusTableCreate(who, args); },
    async corpusTableSave(who, table, args) { needCommander(who); return corpus.commander.corpusTableSave(who, table, args); },
    async corpusRowAdd(who, table, args) { needCommander(who); return corpus.commander.corpusRowAdd(who, table, args); },
    async corpusRowSave(who, table, row, args) { needCommander(who); return corpus.commander.corpusRowSave(who, table, row, args); },
    async corpusRowDelete(who, table, row, args) { needCommander(who); return corpus.commander.corpusRowDelete(who, table, row, args); },
    async corpusSuggestions(who, args) { needCommander(who); return corpus.commander.corpusSuggestions(who, args); },
    // Deleting a row, a right to act straight in, and any right in a personal table wait for the owner.
    async corpusRequests(who, args) { needCommander(who); return corpus.commander.corpusRequests(who, args); },
    async corpusApprove(who, id) { needCommander(who); return corpus.commander.corpusApprove(who, id); },
    async corpusReject(who, id, args) { needCommander(who); return corpus.commander.corpusReject(who, id, args); },
    // The same three for suggested facts.
    async factSuggestions(who, args) { needCommander(who); return waitingFacts(args); },
    async factApprove(who, id) { needCommander(who); return approveFact(who, id, true); },
    async factReject(who, id, args) { needCommander(who); return rejectFact(who, id, args); },

    // ---------- export: this organization as plain files ----------
    // createConn (exportZip) calls this for each organization and zips the lot. budget: attachment bytes left.
    async exportOrg(who, { includeSensitive = false, budget, orgRow }) {
      needCommander(who);
      const tasks = await store.listTasks({ limit: EXPORT_LIMITS.tasks + 1 });
      const full = [];
      for (const t of tasks.slice(0, EXPORT_LIMITS.tasks).reverse()) full.push({ ...(await withFiles(t)), created_by: t.created_by });
      const rows = [];
      let before;
      while (rows.length < EXPORT_LIMITS.auditRows) {
        const page = await store.queryAudit({ org, before_id: before, limit: 5000 });
        rows.push(...page);
        if (page.length < 5000) break;
        before = page.at(-1).id;
      }
      const playbooks = [];
      for (const pb of await store.listPlaybooks()) { const l = await store.latestPlaybook(pb.name); if (l) playbooks.push({ name: l.name, version: l.version, body: l.body }); }
      const d = { org: orgRow ?? { id: org, name: org }, profileVersion: await profileVersion(), facts: await store.listFacts(), suggestions: await store.listSuggestions(),
        groups: await store.listGroups(), members: await store.listMembers(), bots: await store.listBots(), rules: await store.listRules(), playbooks,
        sources: await store.listSources(), grants: await store.listSourceGrants(), widgets: await store.listWidgets(),
        tasks: full, tasksCut: tasks.length > EXPORT_LIMITS.tasks, auditCsv: auditCsv(rows.slice(0, EXPORT_LIMITS.auditRows).reverse()),
        auditRows: Math.min(rows.length, EXPORT_LIMITS.auditRows), auditCut: rows.length > EXPORT_LIMITS.auditRows };
      const pages = await store.listWikiFull();
      d.extra = [];
      for (const p of pages) {
        d.extra.push({ path: `wiki/${p.slug}.md`, data: `# ${p.title}\n\n${p.body.replace(/\s+$/, "")}\n` });
        d.extra.push({ path: `wiki/${p.slug}.history.json`, data: JSON.stringify((await store.listWikiVersions(p.slug)).map((v) => ({ version: v.version, title: v.title, body: v.body, saved_by: v.saved_by, saved_at: new Date(v.saved_at).toISOString() })), null, 2) + "\n" });
      }
      d.extra.push({ path: "wiki/index.json", data: JSON.stringify(pages.map((p) => ({ slug: p.slug, title: p.title, version: p.version, all_bots: p.all_bots, groups: p.groups,
        created_by: p.created_by, created_at: new Date(p.created_at).toISOString(), updated_by: p.updated_by, updated_at: new Date(p.updated_at).toISOString() })), null, 2) + "\n" });
      const business = await corpus.exportFiles(csv);
      d.extra.push(...business.files);
      d.extraCounts = { wiki_pages: pages.length, ...business.counts };
      return orgEntries(d, { includeSensitive, budget, fileData: (id) => store.fileData(id) });
    },

    // ---------- intake: questions, answers saved as suggestions, a suggested setup ----------
    async intakeQuestions(who) { needCommander(who); return intake; },
    async intakeAnswer(who, { answers }) {
      needCommander(who);
      if (!Array.isArray(answers) || !answers.length || answers.length > 50) fail(400, "answers must be a list of 1 to 50.");
      const saved = [];
      for (const a of answers) {
        const q = findQuestion(intake, a?.question_id);
        if (!q) fail(400, `No intake question ${a?.question_id}.`);
        saved.push(await suggest("intake", { name: q.fact, value: a.answer, source: a.source ?? "owner interview", sensitivity: q.sensitivity, question_id: q.id }));
      }
      return { saved, note: "Saved as suggested. No bot sees these until they are approved." };
    },
    async recommendSetup(who) {
      needCommander(who);
      const answers = {};
      for (const f of await store.listFacts()) answers[f.name] = f.value;
      for (const s of await store.listSuggestions("suggested")) answers[s.name] = s.value; // newest suggestion wins
      return recommendSetup(answers);
    },
  };

  // Every fact, with which groups see it, where it came from, and the suggestions waiting.
  async function factData({ group, status = "all" } = {}) {
    if (!["all", "approved", "suggested"].includes(status)) fail(400, "status must be all, approved or suggested.");
    const groups = await store.listGroups();
    if (group !== undefined && group !== null && group !== "" && !groups.some((g) => g.id === group)) fail(404, `No group named ${group}.`);
    const inGroup = (name) => !group || groups.find((g) => g.id === group).facts.includes(name);
    const all = await store.listSuggestions();
    const sourceOf = (name) => all.filter((s) => s.name === name && s.status === "approved").at(-1);
    const facts = status === "suggested" ? [] : (await store.listFacts()).filter((f) => inGroup(f.name)).map((f) => {
      const s = sourceOf(f.name);
      return { name: f.name, value: f.value, sensitivity: f.sensitivity, status: "approved", groups: groups.filter((g) => g.facts.includes(f.name)).map((g) => g.id),
        source: s ? s.source || s.from_actor : "set by the owner", changed_in: f.changed_in, updated_at: f.updated_at };
    });
    const suggested = status === "approved" ? [] : all.filter((s) => s.status === "suggested" && inGroup(s.name)).map((s) => ({
      id: s.id, name: s.name, value: s.value, sensitivity: s.sensitivity, status: "suggested", source: s.source || "", from: s.from_actor, created_at: s.created_at }));
    return { profile_version: await profileVersion(), facts, suggested, groups: groups.map((g) => ({ id: g.id, name: g.name })) };
  }

  // Suggested facts as a commander key sees them: the new value and the fact as it is now.
  // A restricted value is left out here: approve it by id, or let the owner look on the page.
  async function waitingFacts(args) {
    const { total, page, next_after } = pageOfWaiting(await store.listSuggestions("suggested"), args), suggestions = [];
    for (const s of page) {
      const old = await store.getFact(s.name), hide = s.sensitivity === "restricted" || old?.sensitivity === "restricted";
      suggestions.push({ id: s.id, name: s.name, change: !!old, value: hide ? null : s.value, now: hide ? null : old?.value ?? null, ...(hide ? { value_withheld: true } : {}),
        sensitivity: hide ? "restricted" : s.sensitivity, source: s.source || "", from: s.from_actor, created_at: s.created_at });
    }
    return { total, suggestions, next_after };
  }
  // w: the owner on the web (a name) or a commander key (the caller). Never a bridge key: needCommander checks.
  // keepRestricted: with a key, a restricted fact stays restricted whatever the suggestion says (a bot's says internal).
  async function approveFact(w, id, keepRestricted = false) {
    const s = await store.decideSuggestion(Number(id), "approved", now());
    if (!s) fail(404, "No such suggestion waiting.");
    const restricted = keepRestricted && (await store.getFact(s.name))?.sensitivity === "restricted";
    await log(w, "fact_approved", null, s.name, { target: `suggestion:${s.id}`, before: { status: "suggested", from: s.from_actor }, after: { status: "approved" } });
    return { id: s.id, status: "approved", ...(await owner.setFact(s.name, s.value, restricted ? "restricted" : s.sensitivity, w)) };
  }
  async function rejectFact(w, id, { reason } = {}) {
    const s = await store.getSuggestion(Number(id));
    if (!s || s.status !== "suggested") fail(404, "No such suggestion waiting.");
    const why = rejectReason(reason, [s.value, (await store.getFact(s.name))?.value]);
    if (!(await store.decideSuggestion(s.id, "rejected", now()))) fail(404, "No such suggestion waiting.");
    await log(w, "fact_rejected", null, s.name, { target: `suggestion:${s.id}`, before: { status: "suggested", from: s.from_actor }, after: { status: "rejected", ...(why ? { reason: why } : {}) } });
    return { id: s.id, status: "rejected" };
  }

  async function suggest(w, { name, value, source = "", sensitivity = "internal", question_id = null }) {
    name = str(name, "name", 64, { required: true });
    if (!FACT_NAME.test(name)) fail(400, "Fact names are lower case letters, numbers and underscores.");
    value = str(value, "value", LIMITS.factValue, { required: true });
    if (!SENSITIVITY.includes(sensitivity)) fail(400, "sensitivity must be public, internal or restricted.");
    refuseSecrets(name, value);
    const id = await store.insertSuggestion({ name, value, sensitivity, source: str(source, "source", 500), from_actor: actorOf(w).actor, question_id, created_at: now() });
    await log(w, "fact_suggested", null, name, { target: `fact:${name}`, after: { value: sensitivity === "restricted" ? "(restricted)" : clip(value), sensitivity, source } });
    return { id, name, status: "suggested" };
  }

  const corpus = createCorpus({ store, now, log, actorOf, wikiFor, factsFor, noteSent, factData, suggestFact: suggest,
    tellOwner: askAlert && (async (what) => {
      try { await askAlert({ org, ...what, log: (action, detail, extra) => log("system", action, null, detail, extra) }); }
      catch (e) { await log("system", "ask_alert_failed", null, String(e?.message ?? e).slice(0, 200)); }
    }) });

  // ---------- data sources: helpers ----------
  // The highest level any of the bot's groups gives on this source: "update", "read", or null (no access).
  async function sourceLevelFor(bot, name) {
    const mine = new Set((await store.groupsOfBot(bot.id)).map((g) => g.id));
    let level = null;
    for (const g of await store.listSourceGrants()) {
      if (g.source_name !== name || !mine.has(g.group_id)) continue;
      if (g.level === "update") return "update";
      level = "read";
    }
    return level;
  }
  // The sources a bot may call, with its highest level on each (sorted by name).
  async function sourcesForBot(bot) {
    const mine = new Set((await store.groupsOfBot(bot.id)).map((g) => g.id));
    const best = new Map();
    for (const g of await store.listSourceGrants()) {
      if (!mine.has(g.group_id)) continue;
      if (g.level === "update" || !best.has(g.source_name)) best.set(g.source_name, g.level);
    }
    if (!best.size) return [];
    return (await store.listSources()).filter((s) => best.has(s.name)).map((s) => ({ name: s.name, host: s.allowed_host, access: best.get(s.name) }));
  }
  // What the owner sees of a source. Never the key: only its last 4 characters.
  const sourceLine = (s, grants) => ({ name: s.name, base_url: s.base_url, host: s.allowed_host, auth_style: s.auth_style, auth_name: s.auth_name,
    key_ends_in: s.hint, rate_per_minute: s.rate_per_minute, created_at: s.created_at, rotated_at: s.rotated_at ?? null,
    grants: grants.filter((g) => g.source_name === s.name).map((g) => ({ group: g.group_id, level: g.level })) });

  // ---------- bots ----------
  const bot = {
    async checkIn(who) {
      const b = await needBot(who);
      const facts = await factsFor(b);
      const rv = await rulesVersionOf(b, facts);
      // The first check-in sets the baseline. After that, a change shows on each check-in until the bot reads GET /os.
      if (b.rules_seen == null) await store.updateBot(b.id, { rules_seen: rv });
      const changed = b.rules_seen != null && b.rules_seen !== rv;
      const answers = await answersFor(b);
      await noteSent(b, facts);
      return { you_are: b.name, bot_id: b.id, instructions: b.instructions, check_in_every_minutes: b.check_every ?? 5, profile_version: await profileVersion(), facts,
        rules_version: rv, ...(changed ? { rules_changed: true, notice: "your rules changed: GET /os" } : {}),
        waiting_tasks: (await store.listTasks({ to_bot: b.id, status: "queued" })).length,
        ...(answers.length ? { answers, answer_notice: "The owner answered you. Carry on with that task: POST /tasks/claim hands it back with its claim_id." } : {}),
        rule: "Load your facts fresh at the start of every task. Report proof with every result." };
    },
    async getFact(who, name) {
      const b = await needBot(who);
      // Same answer whether the fact is hidden or missing, so a bot cannot probe for names.
      const f = typeof name === "string" && (await scopeOf(b)).includes(name) ? await store.getFact(name) : null;
      await log(who, f ? "fact_read" : "fact_refused", null, String(name).slice(0, 64));
      if (!f) fail(403, `Refused: "${String(name).slice(0, 64)}" is not available to ${b.name}.`);
      await noteSent(b, { [name]: f.value });
      return { name, value: f.value, profile_version: await profileVersion() };
    },
    async myTasks(who) { const b = await needBot(who); return (await store.listTasks({ to_bot: b.id })).map(taskLine); },
    // The wiki pages shared with this bot: all bots, or a group it is in. Another page looks missing.
    async wikiList(who) { const b = await needBot(who); return (await wikiFor(b)).map((p) => ({ slug: p.slug, title: p.title, version: p.version, updated_at: p.updated_at })); },
    async wikiGet(who, slug) {
      const b = await needBot(who);
      const p = typeof slug === "string" && WIKI_SLUG.test(slug) ? (await wikiFor(b)).find((x) => x.slug === slug) : null;
      if (!p) fail(404, `No wiki page named ${String(slug).slice(0, 60)} for ${b.name}.`);
      const full = await store.getWiki(p.slug);
      await log(who, "wiki_read", null, p.slug, { target: `wiki:${p.slug}` });
      return { slug: full.slug, title: full.title, version: full.version, updated_at: full.updated_at, body: full.body };
    },
    async myTask(who, id) {
      const b = await needBot(who);
      const t = await store.getTask(Number(id));
      if (!t || t.to_bot !== b.id) fail(404, "No such task."); // another bot's task looks missing
      return publicTask(t);
    },
    async claimNext(who) {
      const b = await needBot(who);
      // An answered question comes first: the task the bot asked about, with the same claim_id. No new claim, no cap.
      const resumed = (await store.listTasks({ to_bot: b.id, status: "claimed" })).find((t) => t.answer_seen === false && lastAsk(t)?.answer);
      if (resumed) {
        const r = (await store.updateClaimed(resumed.id, resumed.claim_id, { answer_seen: 1, updated_at: now() })) ?? resumed;
        const p = r.playbook ? await store.getPlaybook(r.playbook, r.playbook_version) : null;
        await log(who, "task_resumed", r.id, "picked up the owner's answer");
        const facts = slimFacts(await factsFor(b), r.facts);
        await noteSent(b, facts);
        return { task: publicTask(r), claim_id: r.claim_id, resumed: true, question: lastAsk(r).question, answer: lastAsk(r).answer,
          playbook: p ? { name: p.name, version: p.version, body: p.body } : null, facts, profile_version: r.profile_version };
      }
      const claimId = randomToken(12);
      const t0 = now(), day = dayOf(t0);
      // The claim counts against today's caps first, in one statement. Over a cap, no task is handed out.
      if (!(await store.reserveClaim(b.id, day, t0, b.daily_task_cap ?? null, b.daily_spend_usd ?? null))) {
        const row = await usageRow(b.id, day), cap = capState(b, row), spend = cap.reason === "spend";
        const limit = spend ? `$${b.daily_spend_usd} of reported spend` : `${b.daily_task_cap} tasks`;
        // The owner sees each refused claim: which bot, which cap, and today's count.
        const count = spend ? (row?.spend_usd ?? 0) : (row?.claims ?? 0);
        await log(who, "claim_refused_cap", null, `${spend ? "spend" : "tasks"} cap ${limit}; today ${spend ? "$" + count + " reported" : count + " claimed"}`,
          { target: `bot:${b.id}`, after: { cap: spend ? "spend" : "tasks", limit: spend ? b.daily_spend_usd : b.daily_task_cap, count, resets_at: resetsAt(t0) } });
        throw new ConnError(429, `Refused: cap reached. ${b.name} has used its daily limit (${limit}). It can claim again at ${resetsAt(t0)}.`,
          { resets_at: resetsAt(t0), reason: cap.reason ?? "tasks" });
      }
      let t;
      try { t = await store.claimNext(b.id, claimId, t0, null, await profileVersion()); }
      catch (e) { await store.releaseClaim(b.id, day); throw e; }
      if (!t) { await store.releaseClaim(b.id, day); return { task: null }; }
      // A task that went back to the queue with an answer in it: the answer is in its questions now.
      if (t.answer_seen === false) await store.updateClaimed(t.id, claimId, { answer_seen: 1 });
      let playbook = null;
      if (t.playbook) {
        const p = await store.latestPlaybook(t.playbook); // the newest version at claim time
        if (p) { playbook = { name: p.name, version: p.version, body: p.body }; await store.updateClaimed(t.id, claimId, { playbook_version: p.version }); }
      }
      await log(who, "task_claimed", t.id);
      // Slim brief: the task's brief, and only the facts it names (all its granted facts when it names none).
      const facts = slimFacts(await factsFor(b), t.facts);
      await noteSent(b, facts);
      return { task: publicTask(await store.getTask(t.id)), claim_id: claimId, playbook, facts, profile_version: t.profile_version };
    },
    async progress(who, id, { claim_id, note, files, spend_usd, tokens }) {
      const b = await needBot(who);
      note = str(note, "note", LIMITS.note, { required: true });
      const clean = cleanFiles(files), report = cleanReport({ spend_usd, tokens }, fail);
      const t = await store.getTask(Number(id));
      if (!t || t.to_bot !== b.id) fail(404, "No such task.");
      const r = await store.updateClaimed(t.id, String(claim_id ?? ""), { progress: [...t.progress, { at: now(), note }], answer_seen: 1, updated_at: now() });
      if (!r) fail(409, "Refused: you do not hold this task any more. Claim again.");
      await recordReport(b, report);
      await log(who, "task_progress", t.id);
      const saved = await saveFiles(who, t, clean, "progress");
      return saved.length ? { ok: true, files: saved } : { ok: true };
    },
    // "Needs you" (migration 0016): pause a task you hold with a question for the owner. The task keeps your
    // claim and waits as waiting_on_owner. The owner is told (hosted: an email). When they answer, the task is
    // yours again as claimed, with the same claim_id: your check-in lists the answer and a claim hands it back.
    async ask(who, id, { claim_id, question } = {}) {
      const b = await needBot(who);
      question = str(question, "question", LIMITS.question, { required: true }).trim();
      if (!question) fail(400, "question is required.");
      if (ASKS_FOR_SECRET.test(question) || looksSecret(question)) fail(400, NO_SECRET_ASK);
      const t = await store.getTask(Number(id));
      if (!t || t.to_bot !== b.id) fail(404, "No such task.");
      if ((t.asks ?? []).length >= LIMITS.asksPerTask) fail(429, `Refused: task ${t.id} already has ${LIMITS.asksPerTask} questions. Report what you have, or status "failed" with what you need.`);
      const r = await store.updateClaimed(t.id, String(claim_id ?? ""), { status: "waiting_on_owner", asks: [...(t.asks ?? []), { at: now(), by: b.id, question }], answer_seen: 1, updated_at: now() });
      if (!r) fail(409, "Refused: you do not hold this task any more. Claim again.");
      await log(who, "task_asked", t.id, clip(question, 200), { target: `task:${t.id}`, before: { status: "claimed" }, after: { status: "waiting_on_owner", question: clip(question, 200) } });
      // The owner is told. A failed email never blocks the question: it is audited and the task still waits.
      if (askAlert) {
        try { await askAlert({ org, task: r, bot: b, question, log: (action, detail, extra) => log("system", action, t.id, detail, extra) }); }
        catch (e) { await log("system", "ask_alert_failed", t.id, String(e?.message ?? e).slice(0, 200)); }
      }
      return { id: t.id, status: "waiting_on_owner", note: "The owner was told. Keep checking in, and work other tasks meanwhile. When they answer, your check-in lists it and POST /tasks/claim hands this task back with the same claim_id." };
    },
    async result(who, id, { claim_id, result, proof, status = "done", files, table, spend_usd, tokens }) {
      const b = await needBot(who);
      result = str(result, "result", LIMITS.result, { required: true });
      proof = str(proof, "proof", LIMITS.proof);
      const clean = cleanFiles(files), tbl = cleanTable(table), report = cleanReport({ spend_usd, tokens }, fail);
      if (!["done", "failed"].includes(status)) fail(400, "status must be done or failed.");
      const t = await store.getTask(Number(id));
      if (!t || t.to_bot !== b.id) fail(404, "No such task.");
      // Work done with facts that changed after the claim is flagged.
      let stale = false;
      for (const name of await scopeOf(b)) { const f = await store.getFact(name); if (f && f.changed_in > (t.profile_version ?? 0)) stale = true; }
      // A result without proof is never marked done: it waits for review. The owner's approval rules can
      // change that for a kind of work: needs_owner always waits; auto_ok accepts a result with proof.
      // Facts changed while the work was done still wait (stale), whatever the rule says.
      const rule = status === "failed" ? null : ruleFor(await store.listRules(), t.kind ?? "", (await store.groupsOfBot(b.id)).map((g) => g.id));
      const final = status === "failed" ? "failed" : rule?.action === "needs_owner" ? "needs_review" : proof.trim() && !stale ? "done" : "needs_review";
      const r = await store.updateClaimed(t.id, String(claim_id ?? ""), { status: final, result, proof, stale, claim_id: null, answer_seen: 1, updated_at: now(), ...(tbl ? { result_table: tbl } : {}) });
      if (!r) fail(409, "Refused: you do not hold this task any more.");
      await recordReport(b, report);
      await log(who, "task_" + final, t.id, rule ? `${final === "done" ? "accepted" : "held for the owner"} by approval rule ${rule.id}` : null);
      const saved = await saveFiles(who, t, clean, "result");
      if (tbl) await log(who, "table_uploaded", t.id, `${tbl.columns.length} columns, ${tbl.rows.length} rows`, { target: `task:${t.id}`, after: { columns: tbl.columns.length, rows: tbl.rows.length } });
      // Chains: accepted (done with proof, auto-ok) hands on to the next step; failed stops and flags the chain.
      if (r.chain_id && final === "done") await advanceChain(r);
      else if (r.chain_id && final === "failed") {
        await store.updateTask(r.id, { chain_flag: "failed", updated_at: now() }, null);
        await log("system", "chain_stopped", r.id, `step ${r.chain_step} of ${r.chain_total} failed`, { target: `task:${r.id}`, after: { flag: "failed" } });
      }
      if (notify && (saved.length || tbl)) {
        try { await notify({ org, task: r, bot: b, files: saved, table: tbl, fileData: (fid) => store.fileData(fid), log: (action, detail, extra) => log("system", action, t.id, detail, extra) }); }
        catch (e) { await log("system", "email_failed", t.id, String(e?.message ?? e).slice(0, 200)); }
      }
      return { id: t.id, status: final, stale_facts: stale, ...(saved.length ? { files: saved } : {}), ...(tbl ? { table: { columns: tbl.columns.length, rows: tbl.rows.length } } : {}),
        note: final === "needs_review" ? (rule?.action === "needs_owner" ? "This kind of work needs the owner's OK. The owner will review." : stale ? "Facts changed while you worked. The owner will review." : "No proof was sent. The owner will review.") : undefined };
    },
    // ---------- resource locks: a named lock with a lease of 1 to 60 minutes (migration 0010) ----------
    async lockTake(who, { name, minutes } = {}) {
      const b = await needBot(who);
      name = lockName(name);
      const mins = leaseMinutes(minutes), t = now();
      const before = await store.getLock(name);
      if (before && before.expires_at <= t) await log("system", "lock_expired", null, `${name} (held by ${before.holder})`, { target: `lock:${name}`, before: { holder: before.holder, expires_at: before.expires_at } });
      const got = await store.takeLock({ name, holder: b.id, now: t, expires_at: t + mins * MINUTE });
      if (!got) {
        const h = await store.getLock(name);
        return { ok: false, name, holder: h?.holder ?? null, expires_at: h?.expires_at ?? null,
          note: `${h?.holder ?? "Another bot"} has ${name} until its lease runs out. Try again then, or ask the owner to break it.` };
      }
      await log(who, "lock_taken", null, `${name} for ${mins} min`, { target: `lock:${name}`, after: { holder: b.id, expires_at: got.expires_at } });
      return { ok: true, name, holder: got.holder, expires_at: got.expires_at };
    },
    // Renewing starts a new lease from now. Only the holder, and only before the lease has run out.
    async lockRenew(who, { name, minutes } = {}) {
      const b = await needBot(who);
      name = lockName(name);
      const mins = leaseMinutes(minutes), t = now();
      const r = await store.renewLock(name, b.id, t, t + mins * MINUTE);
      if (!r) fail(409, `You do not hold ${name}. It may have run out: take it again.`);
      await log(who, "lock_renewed", null, `${name} for ${mins} min`, { target: `lock:${name}`, after: { holder: b.id, expires_at: r.expires_at } });
      return { ok: true, name, holder: r.holder, expires_at: r.expires_at };
    },
    async lockRelease(who, { name } = {}) {
      const b = await needBot(who);
      name = lockName(name);
      const r = await store.releaseLock(name, b.id);
      if (!r) fail(409, `You do not hold ${name}.`);
      if (r.expires_at <= now()) {
        await log("system", "lock_expired", null, `${name} (held by ${b.id})`, { target: `lock:${name}`, before: { holder: b.id, expires_at: r.expires_at } });
        fail(409, `Your lease on ${name} had already run out.`);
      }
      await log(who, "lock_released", null, name, { target: `lock:${name}`, before: { holder: b.id } });
      return { ok: true, name, released: true };
    },
    async lockList(who) { await needBot(who); await expiredSweep(); return lockView(); },

    async suggestFact(who, args) { await needBot(who); return suggest(who, args); },
    // The business tables this bot has rights on: read, add, change and delete as far as they go. Another table looks missing.
    async corpusList(who) { return corpus.bot.corpusList(who, await needBot(who)); },
    async corpusRead(who, table, args) { return corpus.bot.corpusRead(who, await needBot(who), table, args); },
    async corpusSuggest(who, table, args) { return corpus.bot.corpusSuggest(who, await needBot(who), table, args); },
    async corpusRowAdd(who, table, args) { return corpus.bot.corpusRowAdd(who, await needBot(who), table, args); },
    async corpusRowSave(who, table, row, args) { return corpus.bot.corpusRowSave(who, await needBot(who), table, row, args); },
    async corpusRowDelete(who, table, row, args) { return corpus.bot.corpusRowDelete(who, await needBot(who), table, row, args); },
    // A bot calls a data source by name. Conn checks the bot's group grant and the rate, builds the address, adds
    // the key, makes the call and writes one audit row (no body, no key). The key never leaves Conn.
    async callSource(who, name, { method = "GET", path = "", query, body } = {}) {
      const b = await needBot(who);
      const wanted = String(name ?? "").slice(0, 40);
      const m = String(method ?? "GET").toUpperCase();
      const s = SOURCE_NAME.test(wanted) ? await store.getSource(wanted) : null;
      const level = s ? await sourceLevelFor(b, s.name) : null;
      const refused = async (why, status, message) => {
        await log(who, "source_refused", null, `${wanted}: ${why}`, { target: `source:${wanted}`, after: { method: m, reason: why } });
        fail(status, message);
      };
      if (!s || !level) await refused("not available", 403, `Refused: "${wanted}" is not available to ${b.name}.`);
      if (!SOURCE_METHODS.includes(m)) fail(400, `method must be one of ${SOURCE_METHODS.join(", ")}.`);
      if (m !== "GET" && level !== "update") await refused("read only", 403, `Refused: ${b.name} may only read ${s.name}. Writes need update access.`);
      if ((await keyState).state !== "ok") await refused("data sources off", 503, (await keyState).reason);
      if ((await store.countSourceCalls(s.name, now() - MINUTE)) >= s.rate_per_minute)
        await refused("rate limit", 429, `Refused: ${s.name} is at ${s.rate_per_minute} calls a minute. Wait a minute and try again.`);
      const key = await dataKeyOrFail();
      // A stored key that will not open means CONN_DATA_KEY changed since it was stored. Say so; never guess.
      let secret;
      try { secret = await openSecret(key, s, aadOf(org, s.name)); }
      catch { await refused("key unreadable", 503, `Refused: the stored key for ${s.name} cannot be opened. CONN_DATA_KEY changed since it was stored. The owner must replace the key.`); }
      const shownPath = typeof path === "string" ? path.slice(0, 300) : "";
      let out;
      try {
        out = await executeCall({ base: sourceOk(() => parseBase(s.base_url)), method: m, path, query, body, secret,
          auth: { style: s.auth_style, name: s.auth_name }, fetchImpl: sourceFetch ?? globalThis.fetch, timeoutMs: sourceTimeoutMs });
      } catch (e) {
        if (e instanceof SourceRefusal) {
          await log(who, "source_failed", null, `${s.name}: ${e.message}`, { target: `source:${s.name}`, after: { method: m, path: shownPath, status: e.status } });
          fail(e.status, e.message);
        }
        throw e;
      }
      await log(who, "source_called", null, `${m} ${shownPath} -> ${out.status}, ${out.bytes} bytes`,
        { target: `source:${s.name}`, after: { method: m, path: shownPath, status: out.status, bytes: out.bytes } });
      return { source: s.name, status: out.status, bytes: out.bytes, content_type: out.content_type, body: out.body };
    },
    // The data sources this bot may call: name, host and access. Never the key, not even its last 4 characters.
    async listSources(who) {
      const b = await needBot(who);
      return { sources: await sourcesForBot(b), note: "Call one with POST /sources/<name>/call. Conn adds the key; you never see it." };
    },
    // GET /os: the rules text, the rules version (reading it acknowledges the version) and the route list.
    async os(who) {
      const b = await needBot(who);
      const mySources = await sourcesForBot(b);
      const myWiki = (await wikiFor(b)).slice(0, 50);
      const myTables = await corpus.tablesFor(b);
      const rv = await rulesVersionOf(b, await factsFor(b));
      await store.updateBot(b.id, { rules_seen: rv });
      const rules = [`You are ${b.name} (${b.id}).`, "", "Instructions:", b.instructions || "(none yet)", "",
        "Loop: check in, claim your next task, follow its playbook, post progress, report the result with proof.",
        `Check in every ${b.check_every ?? 5} minute${(b.check_every ?? 5) === 1 ? "" : "s"}, even when you have no work. Miss about 3 check-ins and you are flagged silent.`,
        ...(await limitsOf(b)),
        "Before you answer any question about the business, read your facts from Conn again (POST /check-in, or conn_check_in over MCP). They may have changed since you last read them.",
        "Asked for something Conn has no fact for? Say Conn has no fact for it. Do not guess.",
        "Could not do a task (blocked, impossible, not allowed, or it needs the owner)? Never invent a result. Report it with status \"failed\" and the reason in result. A result sent as done with proof is accepted as done.", "",
        "Need the owner? Ask instead of failing when a person can unblock you (POST /tasks/<id>/ask {claim_id, question}, or conn_ask_owner over MCP). Typical reasons:",
        "  - A login wall: ask the owner to sign in on your own computer, then tell you when it is done. Never ask for a password, code or key.",
        "  - An unclear brief: ask one short question with the choices you see.",
        "  - A yes before you act: say what you will do, then wait for the answer.",
        "The task waits as waiting_on_owner and the owner is told. Keep checking in and work other tasks meanwhile. When they answer, your check-in lists it under answers, and POST /tasks/claim hands the task back with the same claim_id. Read the answer, then carry on.", "",
        `Rules version ${rv}. When it changes, your check-in says "your rules changed: GET /os". Read GET /os again then (over MCP: conn_read_rules).`, "",
        "Keep it cheap: a fresh chat for each task, a short brief, and only the facts the task needs. A task can name its facts; with none named you get all your facts.",
        "Report spend_usd (dollars) and tokens with progress notes and results when you know them: what you used since your last report. Your owner sees it as reported by you.", "",
        "Stay running:", STAY_RUNNING, "",
        "Sending files and spreadsheets:",
        "Attach files to a result (POST /tasks/<id>/result) or a progress note (POST /tasks/<id>/progress) as",
        "  files: [{\"name\": \"leads.csv\", \"mime\": \"text/csv\", \"content_base64\": \"...\"}]",
        "Allowed: CSV, XLSX, JSON, PDF, PNG, JPG, TXT and MD. Nothing that runs.",
        "Limits: 1.5 MB a file, 5 MB for one result, 10 files a report. Conn tells you the size if a file is too big.",
        "Bigger than that? Split it into smaller files across progress notes and the result, or put it somewhere the owner can open and send the link in the result.",
        "A spreadsheet can also go as a table, which the owner sees on the task page with a CSV download:",
        "  table: {\"columns\": [\"Name\", \"Phone\"], \"rows\": [[\"Smith\", \"555-0100\"]]}  (up to 50 columns and 5,000 rows)",
        "Over MCP, conn_report_result takes the same files and table.", "",
        "Wiki (the owner's SOPs, checklists and how-tos). Read a page before work it covers, with GET /wiki/<slug> (over MCP: conn_wiki_read):",
        ...myWiki.map((p) => `  ${p.slug}: ${p.title}`),
        ...(myWiki.length ? [] : ["  (none shared with you yet)"]), "",
        "Business tables. Read with GET /corpus/<table>; add with POST /corpus/<table>/rows; change with PATCH and delete with DELETE /corpus/<table>/rows/<row_id> (over MCP: conn_corpus_read, conn_corpus_row_save, conn_corpus_row_delete).",
        "What you may do is set for each table. Straight in counts at once; with the owner's approval waits for their yes; anything else is refused.",
        "Customer contact details go only in a table where you may add or change rows, never in a fact. Never write card or bank numbers, passwords, keys or health details anywhere in Conn.",
        "Your tables:",
        ...myTables.map((t) => `  ${t.id}: ${t.name} (${t.columns.filter((c) => !c.hidden).map((c) => c.id).join(", ")}). You may: ${rightsWords(t.can)}.`),
        ...(myTables.length ? [] : ["  (none yet: the owner sets your rights)"]), "",
        "Data sources (APIs the owner stored in Conn; Conn adds the key, you never see it):",
        ...mySources.map((x) => `  ${x.name} (${x.host}): ${x.access === "update" ? "read and update" : "read only (GET)"}`),
        ...(mySources.length ? [] : ["  (none yet: the owner grants them to your groups)"]),
        "Call one with POST /sources/<name>/call {method, path, query, body}, or conn_source_call over MCP. GET /sources lists yours.", "",
        "Routes (send Authorization: Bearer <your bot key>; bodies are JSON):", ...BOT_ROUTES.map(routeLine)].join("\n");
      return { rules, rules_version: rv, routes: BOT_ROUTES };
    },
  };

  // Records what a bot reported (spend and tokens) for today, once a report was accepted.
  async function recordReport(b, r) {
    if (r.spend_usd || r.tokens) await store.reportUsage(b.id, dayOf(now()), r.spend_usd, r.tokens, now());
  }

  // ---------- owner (the person: signed in with a password, or at the machine) ----------
  // Never reachable with a key over HTTP or MCP. by: who did it, for the audit trail (owner:<username>).
  const owner = {
    async setFact(name, value, sensitivity = "public", by = "owner") {
      if (!FACT_NAME.test(name)) fail(400, "Bad fact name.");
      if (!SENSITIVITY.includes(sensitivity)) fail(400, "Bad sensitivity.");
      refuseSecrets(name, value);
      const old = await store.getFact(name);
      const v = (await profileVersion()) + 1;
      await store.setSetting("profile_version", v);
      await store.putFact({ name, value: String(value), sensitivity, changed_in: v, updated_at: now() });
      const shown = (f) => f && { value: f.sensitivity === "restricted" ? "(restricted)" : clip(f.value), sensitivity: f.sensitivity };
      await log(by, "fact_set", null, name, { target: `fact:${name}`, before: shown(old), after: shown({ value: String(value), sensitivity }) });
      return { name, profile_version: v };
    },
    // The fact form on the web: list is [{ name, value }]. Every one is checked before any is saved.
    // add: true makes new facts, false changes existing ones. An unchanged value is left alone, so the version stays.
    async saveFacts(list, { add = false } = {}, by = "owner") {
      if (!list.length || list.length > 10) fail(400, "Send 1 to 10 facts.");
      const todo = [];
      for (const { name, value } of list) {
        if (!FACT_NAME.test(name)) fail(400, "Give the fact a name: up to 64 letters, numbers and underscores, starting with a letter.");
        const tidy = (v) => String(v ?? "").replace(/\r\n/g, "\n").trim(); // a browser sends line breaks as CRLF
        const text = str(tidy(value), name, LIMITS.factValue, { required: true });
        refuseSecrets(name, text);
        const old = await store.getFact(name);
        if (add && old) fail(409, `There is already a fact named ${name}. Edit that one.`);
        if (!add && !old) fail(404, "No such fact.");
        if (!old || tidy(old.value) !== text) todo.push([name, text, old?.sensitivity ?? START_FACTS.find((s) => s.name === name)?.sensitivity ?? "internal"]);
      }
      for (const [name, text, sensitivity] of todo) await owner.setFact(name, text, sensitivity, by);
      return { saved: todo.map(([name]) => name) };
    },
    // The Start page's four steps, from real data. Once all four were done it stays done for this organization,
    // so the next change of hours does not bring the banner back.
    async startState() {
      const doneKey = `start_done:${org}`, was = (await store.getSetting(doneKey)) === "1";
      const have = (await store.listFacts()).filter((f) => START_FACTS.some((s) => s.name === f.name));
      const facts = START_FACTS.flatMap((s) => { const f = have.find((x) => x.name === s.name); return f ? [{ ...s, value: f.value, changed_in: f.changed_in }] : []; });
      const missing = START_FACTS.filter((s) => !have.some((f) => f.name === s.name));
      const access = await accessMap();
      const bots = (await store.listBots()).filter((b) => b.status !== "revoked" && b.status !== "archived")
        .map((b) => ({ id: b.id, name: b.name, status: b.status, created_at: b.created_at, scope: access(b.id).scope }));
      // Changes, not first saves: the audit row of a change holds the value before it.
      const changes = bots.length && facts.length ? (await store.queryAudit({ org, action: "fact_set", since: Math.min(...bots.map((b) => b.created_at)), limit: 1000 }))
        .filter((r) => r.before && facts.some((f) => r.target === `fact:${f.name}`)) : [];
      // One line per bot and changed fact it may see. sent_at: when Conn sent it the value as it is now, or null.
      const receipts = [];
      if (changes.length) for (const b of bots) {
        const mine = facts.filter((f) => b.scope.includes(f.name) && changes.some((r) => r.target === `fact:${f.name}` && r.at >= b.created_at));
        if (!mine.length) continue;
        const sent = await factsSent(b);
        for (const f of mine) receipts.push({ bot: b.name, word: f.word, sent_at: sent[f.name]?.v >= f.changed_in ? sent[f.name].at : null });
      }
      const live = [!missing.length, bots.length > 0, changes.length > 0, receipts.some((r) => r.sent_at)];
      const done = was || live.every(Boolean);
      if (done && !was) await store.setSetting(doneKey, "1");
      return { done, steps: live.map((x) => x || done), facts, missing, bots, receipts };
    },
    approve: (id, by = "owner") => approveFact(by, id),
    reject: (id, by = "owner") => rejectFact(by, id),
    async putPlaybook(name, body, by = "owner") {
      str(name, "name", 100, { required: true }); str(body, "body", 100_000, { required: true });
      const version = ((await store.latestPlaybook(name))?.version ?? 0) + 1;
      await store.insertPlaybook({ name, version, body, created_at: now() });
      await log(by, "playbook_saved", null, `${name} v${version}`, { target: `playbook:${name}`, after: { version } });
      return { name, version };
    },
    async deleteFact(name, by = "owner") {
      const old = await store.getFact(name);
      if (!old) fail(404, "No such fact.");
      const v = (await profileVersion()) + 1;
      await store.setSetting("profile_version", v);
      await store.deleteFact(name);
      await log(by, "fact_deleted", null, name, { target: `fact:${name}`, before: { value: old.sensitivity === "restricted" ? "(restricted)" : clip(old.value), sensitivity: old.sensitivity } });
      return { name, deleted: true, profile_version: v };
    },
    ...corpus.owner,
    factData,
    suggestions: () => store.listSuggestions("suggested"),
    // The task page and downloads: the signed-in owner only (web.mjs), never a key.
    async taskView(id) { const t = await store.getTask(Number(id)); if (!t) fail(404, "No such task."); return withFiles(t); },
    // The owner accepts a result that waits for review (no proof, facts changed, or a needs_owner rule).
    // A person only, signed in with a password or at the machine: no key accepts work (CONTEXT.md).
    // Once done, a chain hands on to its next step.
    async acceptResult(id, by = "owner") {
      const old = await store.getTask(Number(id)); if (!old) fail(404, "No such task.");
      const r = await store.updateTask(old.id, { status: "done", claim_id: null, updated_at: now() }, ["needs_review"]);
      if (!r) fail(409, `Task ${old.id} is ${old.status}: only a result waiting for review can be accepted.`);
      await log(by, "task_accepted", old.id, old.kind ? `kind ${old.kind}` : null, { target: `task:${old.id}`, before: { status: "needs_review" }, after: { status: "done" } });
      if (r.chain_id) await advanceChain(r);
      return publicTask(r);
    },
    async recentTasks(limit = 100) { return (await store.listTasks({ limit })).map(taskLine); },
    // Questions bots asked the owner, oldest first, for the board and the Tasks page.
    async waitingQuestions() { return (await store.listTasks({ status: "waiting_on_owner", limit: 200 })).map(taskLine).reverse(); },
    async fileContent(taskId, fileId, by = "owner") {
      const f = await store.getFile(Number(fileId));
      if (!f || f.task_id !== Number(taskId)) fail(404, "No such file.");
      await log(by, "file_downloaded", f.task_id, `${f.name} (${mb(f.size)})`, { target: `file:${f.id}` });
      return { ...fileLine(f), base64: await store.fileData(f.id) };
    },
  };

  return { org, commander, bot, owner, sweep, log };
}

// ---------- organizations: one owner holds several, each with its own core ----------
// Owner > organizations > everything else (bots, groups, facts, tasks, playbooks, board, log).
// A bridge key belongs to one organization, read from its row, never from what the caller asks.
// The master key acts on any organization: by the X-Conn-Org header, the MCP org argument, or
// (left out) the current one, which the owner picks in the header of every page.
// Stage 10 (many owners) puts a login in front of this: owner > orgs stays the same shape.
export const MAX_ORGS = 25;
const ACCOUNT_PRODUCT = ["setChoice", "roadmap", "vote", "submitFeedback", "answerSurvey", "myFeedback", "screenshot", "skipSurvey"];
const guardProduct = (p) => ({ ...p, ...Object.fromEntries(ACCOUNT_PRODUCT.filter((n) => p[n]).map((n) => [n, (who, ...a) => { needFullKey(who); return p[n](who, ...a); }])) });
const ORG_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const AUDIT_COLUMNS = ["id", "at", "org_id", "actor", "via", "action", "target", "task_id", "source", "detail", "before", "after"];
const csvCell = (v) => {
  const s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) ? "'" + s : s; // no formulas when opened in a spreadsheet
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
export const auditCsv = (rows) => [AUDIT_COLUMNS.join(","), ...rows.map((r) => AUDIT_COLUMNS.map((c) => csvCell(c === "at" ? new Date(r.at).toISOString() : r[c])).join(","))].join("\r\n") + "\r\n";

// store: the base store (owner-level, with forOrg). Returns the same shape the HTTP, MCP and web
// doors used before organizations: identify, commander, bot, owner, sweep, sessionSecret.
// roadmap: the parsed roadmap.json. mailFeedback: optional, emails each feedback to the Conn team (hosted).
// account: which account this is (migration 0008). "owner" is account #1, all data from before accounts.
// orgPrefix: the start of every new organization id in this account, so ids never meet across accounts.
export function createConn({ store, now = () => Date.now(), roadmap, mailFeedback, account = store?.account ?? "owner", orgPrefix = account === "owner" ? "" : `${account}-`, ...opts } = {}) {
  if (!store?.forOrg) throw new Error("createConn needs a base store with forOrg");
  const cores = new Map();
  // Opt-in product data: each audit action is counted by name only, and only while the owner has it on.
  const onAction = (action) => product.count("feature", action);
  const at = (org) => {
    let c = cores.get(org);
    if (!c) { c = createCore({ store: store.forOrg(org), org, now, onAction, ...opts }); cores.set(org, c); }
    return c;
  };
  const ownerLog = async (w, action, detail = null, extra = {}) => {
    const id = await store.appendAudit(auditEntry({ at: now(), org_id: null, ...actorOf(w), action, detail, ...extra }));
    await onAction(action);
    return id;
  };
  // The roadmap, feedback and the product-data choice are the account's: an org command key is refused.
  const product = guardProduct(createProduct({ store, now, roadmap, ownerLog, mailFeedback }));
  const activeCommanderHash = async () => (await store.getSetting("master_key_hash")) || (await store.getSetting("commander_key_hash")) || null;
  async function orgOrFail(id) {
    const o = typeof id === "string" && ORG_ID.test(id) ? await store.getOrg(id) : null;
    if (!o) fail(404, `No organization named ${String(id).slice(0, 40)}.`);
    return o;
  }
  async function currentOrg() {
    const id = await store.getSetting("current_org");
    if (id && (await store.getOrg(id))) return id;
    const first = (await store.listOrgs())[0]?.id;
    if (first) return first;
    if (account === "owner") return "overall";
    fail(404, "This account has no organization yet.");
  }
  const needCommander = (who) => { if (who?.role !== "commander") fail(403, "Refused: only the commander key can do this. A bridge key cannot."); };
  // Org command keys are made on the Orgs page by the signed-in owner (a browser session), never over the API.
  const needOwnerWeb = (who) => {
    needCommander(who);
    needFullKey(who);
    if (who.oauth) fail(403, "Refused: a connected app never makes or rotates a key.");
    if (who.via !== "web") fail(403, "Refused: org command keys are made, rotated and revoked by the owner, signed in on the Orgs page. No API call or AI can make one.");
  };

  // who: { role, actor, via, org, botId? }. via: web, http or mcp, for the audit trail.
  async function identify(key, { org, via = null } = {}) {
    if (!key || typeof key !== "string") fail(401, "Refused: no key was sent.");
    const hash = await sha256(key);
    const active = await activeCommanderHash();
    if (active && hash === active) return { role: "commander", actor: "master key", via, account, org: org ? (await orgOrFail(org)).id : await currentOrg() };
    // An org command key (migration 0014): a commander in its own organization only, read from its row.
    const bound = await store.orgByCommandKeyHash(hash);
    if (bound) {
      if (org && org !== bound.id) fail(403, `Refused: this is the org command key for ${bound.id}. It works only in that organization.`);
      return { role: "commander", actor: `org key for ${bound.id}`, via, account, org: bound.id, orgKey: bound.id, orgName: bound.name };
    }
    const b = await store.botByKeyHash(hash);
    if (!b) fail(401, "Refused: this key is not valid.");
    if (org && org !== b.org_id) fail(403, "Refused: this bridge key belongs to another organization. A bot never sees another organization's data.");
    return { role: "bot", actor: `bot:${b.id}`, via, account, botId: b.id, org: b.org_id };
  }

  // A connected app (OAuth, migration 0015): g is its grant, already checked (oauth.mjs access).
  // Bound to one organization: the same limits as an org command key. All organizations: master-key powers
  // on MCP, minus keys and the admin. who.oauth marks it everywhere a key or the admin is refused.
  async function identifyApp(g, { org } = {}) {
    const name = g.client_name;
    const base = { role: "commander", actor: `app:${name}`, via: `oauth:${name}`, account, oauth: { grant: Number(g.id), client: g.client_id, name } };
    if (g.org_id) {
      const o = await store.getOrg(g.org_id);
      if (!o) fail(401, "Refused: the organization this app was connected to is gone. Connect it again.");
      if (org && org !== o.id) fail(403, `Refused: this app is connected to ${o.id} only. It works only in that organization.`);
      return { ...base, org: o.id, orgKey: o.id, orgName: o.name };
    }
    return { ...base, org: org ? (await orgOrFail(org)).id : await currentOrg() };
  }

  // Every commander and bot call goes to the core of the caller's organization.
  // The organization must be one of this account's: a caller of another account is refused, whatever it names.
  const routeTo = (part) => Object.fromEntries(Object.keys(at("overall")[part]).map((name) => [name, async (who, ...args) => {
    if (!who?.org) fail(400, "No organization.");
    if ((who.account ?? "owner") !== account || !(await store.getOrg(who.org))) fail(403, "Refused: wrong organization.");
    if (who.orgKey && who.org !== who.orgKey) fail(403, orgKeyRefusal(who)); // belt and braces: identify already binds it
    return at(who.org)[part][name](who, ...args);
  }]));
  const routed = routeTo("commander");
  // Move a bot to another organization of this account. Its key keeps working, bound to
  // the new organization. Its queued tasks go with it (claimed ones are put back in the queue first).
  // It leaves its groups: groups belong to one organization. Done tasks, files and audit rows stay.
  async function moveBot(who, id, { org: to } = {}) {
    needCommander(who);
    needFullKey(who); // a move writes into another organization
    const src = who.org;
    if (!src || !(await store.getOrg(src))) fail(403, "Refused: wrong organization.");
    const dst = (await orgOrFail(to)).id; // only this account's organizations
    const b = await store.forOrg(src).getBot(String(id ?? ""));
    if (!b) fail(404, "No such bot.");
    if (dst === src) fail(409, `${b.name} is already in that organization.`);
    if (await store.forOrg(dst).getBot(b.id)) fail(409, `The other organization already has a bot named ${b.id}.`);
    // Locks belong to one organization: the bot's locks there are given back before it moves.
    for (const name of await store.forOrg(src).releaseBotLocks(b.id)) await at(src).log(who, "lock_released", null, `${name}: bot moved to ${dst}`, { target: `lock:${name}`, before: { holder: b.id } });
    const moved = await store.moveBot(src, dst, b.id, now());
    const detail = `${b.id}: ${src} -> ${dst}`;
    const extra = { target: `bot:${b.id}`, before: { org: src, groups: moved.groups }, after: { org: dst, groups: [], tasks_moved: moved.tasks.length } };
    await at(dst).log(who, "bot_moved", null, detail, extra); // one row, with from and to
    return { id: b.id, name: b.name, from: src, to: dst, tasks_moved: moved.tasks, groups_dropped: moved.groups,
      note: `Moved. Its key still works, now in ${dst}. ${moved.groups.length ? `It left ${moved.groups.length} group${moved.groups.length === 1 ? "" : "s"} (${moved.groups.join(", ")}): groups belong to one organization, so put it in groups there.` : "It was in no group."} Done tasks, files and the audit trail stay in ${src}.` };
  }
  const commander = {
    ...routed,
    moveBot,
    // PATCH /bots/<id> with {org}: a move. Anything else is the usual update.
    async updateBot(who, id, args = {}) {
      if (args && args.org !== undefined) {
        const { org, ...rest } = args;
        if (Object.keys(rest).length) fail(400, "Move a bot on its own: send only org.");
        return moveBot(who, id, { org });
      }
      return routed.updateBot(who, id, args);
    },
    // An org command key sees only its own organization.
    async listOrgs(who) {
      needCommander(who);
      const cur = await currentOrg();
      return (await store.listOrgs()).filter((o) => !who.orgKey || o.id === who.orgKey).map((o) => ({ id: o.id, name: o.name, position: o.position, current: o.id === cur, acting_on: o.id === who.org }));
    },
    async createOrg(who, { name, id } = {}) {
      needCommander(who);
      needFullKey(who);
      name = str(name, "name", 60, { required: true }).trim();
      if (!name) fail(400, "name is required.");
      id = id ?? name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
      if (orgPrefix && !String(id).startsWith(orgPrefix)) id = orgPrefix + id;
      id = String(id).slice(0, 40).replace(/-+$/, "");
      if (!ORG_ID.test(id)) fail(400, "Organization id must be lower case letters, numbers and dashes.");
      const list = await store.listOrgs();
      if (list.length >= MAX_ORGS) fail(400, `At most ${MAX_ORGS} organizations.`);
      if (await store.getOrg(id)) fail(409, `An organization named ${id} already exists.`);
      await store.insertOrg({ id, name, position: (list.at(-1)?.position ?? 0) + 1, created_at: now() });
      await ownerLog(who, "org_created", name, { org_id: id, target: `org:${id}`, after: { name } });
      return { id, name, note: "Empty: no bots, groups, facts or tasks until you add them." };
    },
    async renameOrg(who, id, { name } = {}) {
      needCommander(who);
      needFullKey(who);
      const o = await orgOrFail(id);
      name = str(name, "name", 60, { required: true }).trim();
      if (!name) fail(400, "name is required.");
      await store.updateOrg(o.id, { name, updated_at: now() });
      await ownerLog(who, "org_renamed", `${o.name} -> ${name}`, { org_id: o.id, target: `org:${o.id}`, before: { name: o.name }, after: { name } });
      return { id: o.id, name };
    },
    // The current organization: what the pages show, and what the master key acts on by default.
    async setCurrentOrg(who, id) {
      needCommander(who);
      needFullKey(who); // the current organization is an account setting
      const o = await orgOrFail(id);
      const before = await currentOrg();
      if (before !== o.id) {
        await store.setSetting("current_org", o.id);
        await ownerLog(who, "org_switched", o.name, { org_id: o.id, target: `org:${o.id}`, before: { org: before }, after: { org: o.id } });
      }
      return { id: o.id, name: o.name, current: true };
    },
    // Scoreboard numbers for every organization, plus a total row. Counts only, never content.
    // An org command key gets its own organization's row only, and a total of that one row.
    async rollup(who) {
      needCommander(who);
      const mine = (o) => !who.orgKey || o.id === who.orgKey;
      for (const o of (await store.listOrgs()).filter(mine)) await at(o.id).sweep();
      const rows = (await store.rollup(now() - 24 * 3600_000)).filter(mine).map((r) => ({ ...r, last_activity: r.last_activity ?? null }));
      const sum = (k) => rows.reduce((n, r) => n + (Number(r[k]) || 0), 0);
      const keys = ["bots_active", "bots_silent", "bots_waiting", "tasks_queued", "tasks_working", "tasks_to_review", "tasks_asking", "tasks_done", "tasks_failed", "done_today", "facts", "suggestions_waiting"];
      return { at: now(), current: who.orgKey ?? (await currentOrg()), orgs: rows, total: Object.fromEntries(keys.map((k) => [k, sum(k)])), note: "done_today counts the last 24 hours." };
    },
    // Read only. The master key reads every organization's rows; org "owner" is owner-level rows.
    // An org command key reads its own organization's rows only: naming another (or owner-level rows) is refused.
    async auditQuery(who, { org, actor, action, kind, since, until, before_id, limit } = {}) {
      needCommander(who);
      if (who.orgKey) {
        if (org && org !== "all" && org !== who.orgKey) fail(403, orgKeyRefusal(who));
        org = who.orgKey;
      }
      if (org && org !== "owner" && org !== "all") await orgOrFail(org);
      const t = (v) => (v === undefined || v === null || v === "" ? undefined : Number.isFinite(Number(v)) ? Number(v) : Date.parse(v) || fail(400, "since and until are times."));
      const rows = await store.queryAudit({ org: org === "all" ? undefined : org, actor: actor || undefined, action: action || kind || undefined,
        since: t(since), until: t(until), before_id, limit: Math.min(Number(limit) || 200, 5000) });
      return rows;
    },
    async auditFilters(who) {
      needCommander(who);
      const orgs = (await store.listOrgs()).map((o) => ({ id: o.id, name: o.name, position: o.position }));
      if (!who.orgKey) return { orgs, actors: await store.auditActors(), actions: await store.auditActions() };
      const rows = await store.queryAudit({ org: who.orgKey, limit: 5000 });
      const distinct = (k) => [...new Set(rows.map((r) => r[k]).filter(Boolean))].sort();
      return { orgs: orgs.filter((o) => o.id === who.orgKey), actors: distinct("actor"), actions: distinct("action") };
    },
    // Export everything: one organization or all of them, as a zip of plain files.
    // The signed-in owner (the Settings and All orgs pages) or the master key over HTTP. Not an org command key
    // and not a connected app: an export holds every organization's whole history. Restricted fact values only
    // when the owner asks and confirms it on the page, signed in (who.via "web"); a key over the API never gets them.
    async exportZip(who, { org, include_sensitive = false, confirmed = false } = {}) {
      needCommander(who);
      needFullKey(who);
      if (who.oauth) fail(403, "Refused: a connected app cannot export. Export on the All orgs page, signed in.");
      const sensitive = include_sensitive === true || include_sensitive === "1" || include_sensitive === "on";
      if (sensitive && who.via !== "web") fail(403, "Refused: restricted facts are exported only from the page, signed in, after you confirm it there.");
      if (sensitive && !(confirmed === true || confirmed === "1" || confirmed === "on")) fail(400, "Tick the box to confirm you want restricted facts in the file.");
      const all = await store.listOrgs();
      const pick = !org || org === "all" ? all : [await orgOrFail(org)];
      const budget = { left: EXPORT_LIMITS.fileBytes };
      const entries = [], counts = {}, skipped = [];
      for (const o of pick) {
        const r = await at(o.id).commander.exportOrg({ ...who, org: o.id }, { includeSensitive: sensitive, budget, orgRow: { id: o.id, name: o.name } });
        entries.push(...r.entries); counts[o.id] = r.counts; skipped.push(...r.skipped);
      }
      if (pick.length > 1) {
        const rows = await store.queryAudit({ org: "owner", limit: 5000 });
        entries.push({ path: "owner-audit.csv", data: auditCsv(rows.reverse()) });
      }
      const t = now();
      entries.unshift({ path: "README.md", data: readme({ at: t, account, orgs: pick, includeSensitive: sensitive, skipped }) },
        { path: "manifest.json", data: JSON.stringify({ format: EXPORT_FORMAT.name, version: EXPORT_FORMAT.version, exported_at: new Date(t).toISOString(), account,
          orgs: pick.map((o) => ({ id: o.id, name: o.name })), include_sensitive: sensitive, counts, skipped, limits: EXPORT_LIMITS }, null, 2) + "\n" });
      const bytes = zipFiles(entries, t);
      const stamp = new Date(t).toISOString().slice(0, 10);
      const name = `conn-export-${pick.length === 1 ? pick[0].id : "all"}-${stamp}.zip`;
      await ownerLog(who, "export_made", `${pick.map((o) => o.id).join(", ")}: ${entries.length} files, ${bytes.length} bytes${sensitive ? ", with restricted facts" : ""}`,
        { org_id: pick.length === 1 ? pick[0].id : null, target: "export", after: { orgs: pick.map((o) => o.id), files: entries.length, bytes: bytes.length, include_sensitive: sensitive, skipped: skipped.length } });
      return { name, bytes, files: entries.length, skipped };
    },
    async keyInfo(who) {
      if (!who?.orgKey) return routed.keyInfo(who);
      needCommander(who);
      const o = await orgOrFail(who.orgKey);
      return { mode: "org", org: o.id, name: o.name, hint: o.command_key_hint ?? null, made_at: o.command_key_made_at ?? null };
    },

    // ---------- org command keys (migration 0014): the signed-in owner's, on the Orgs page ----------
    // A commander key bound to one organization. One active key per organization: making a new one
    // overwrites the fingerprint, so the old key dies at once. Shown once; Conn keeps the fingerprint,
    // the last 4 characters and when it was made. No HTTP route or MCP tool makes one: web sessions only.
    async orgKeys(who) {
      needCommander(who);
      needFullKey(who);
      return (await store.listOrgs()).map((o) => ({ org: o.id, name: o.name, hint: o.command_key_hint ?? null, made_at: o.command_key_made_at ?? null }));
    },
    async makeOrgKey(who, id) {
      needOwnerWeb(who);
      const o = await orgOrFail(id);
      const key = newOrgKey(), hint = key.slice(-4), made_at = now(), rotated = !!o.command_key_hint;
      await store.setOrgCommandKey(o.id, await sha256(key), hint, made_at);
      await ownerLog(who, rotated ? "org_key_rotated" : "org_key_made", `org command key for ${o.id} ends in ${hint}`,
        { org_id: o.id, target: `org key:${o.id}`, before: rotated ? { ends_in: o.command_key_hint } : null, after: { ends_in: hint } });
      return { org: o.id, name: o.name, org_key: key, hint, made_at, rotated,
        note: `Shown once. Conn keeps only its fingerprint. It acts only in ${o.name}.${rotated ? " The old org key for it stopped working." : ""}` };
    },
    async revokeOrgKey(who, id) {
      needOwnerWeb(who);
      const o = await orgOrFail(id);
      if (!o.command_key_hint) fail(409, `${o.name} has no org command key.`);
      await store.setOrgCommandKey(o.id, null, null, null);
      await ownerLog(who, "org_key_revoked", `org command key for ${o.id} (ended in ${o.command_key_hint})`,
        { org_id: o.id, target: `org key:${o.id}`, before: { ends_in: o.command_key_hint }, after: null });
      return { org: o.id, name: o.name, revoked: true, note: "It stopped working at once." };
    },
  };

  const bot = {
    ...routeTo("bot"),
    // No key yet: the one-time code is the only way in, and it works once. The code's row says which organization.
    async enroll(code, { via = null } = {}) {
      code = str(code, "code", 40, { required: true }).trim().toUpperCase();
      const key = newBridgeKey();
      const b = await store.enroll(await sha256(code), await sha256(key), now());
      if (!b) { await ownerLog({ actor: "unknown", via }, "enroll_refused"); fail(401, "Refused: this code is not valid, was already used, or has expired."); }
      await at(b.org_id).log({ actor: `bot:${b.id}`, via }, "enrolled", null, b.id, { target: `bot:${b.id}` });
      return { bot_id: b.id, name: b.name, organization: b.org_id, bridge_key: key, note: "Shown once. Conn keeps only its fingerprint." };
    },
  };

  // The owner's functions for one organization (password sign-in or the machine). ownerAt(org).
  const ownerAt = (org) => at(org).owner;
  const owner = {
    ...Object.fromEntries(Object.keys(at("overall").owner).map((name) => [name, async (...args) => at(await currentOrg()).owner[name](...args)])),
    // The setup key. Setting it also clears any master key, so it is the recovery door too.
    async setCommanderKey(key) {
      await store.setSetting("commander_key_hash", await sha256(key));
      if (await store.getSetting("master_key_hash")) {
        for (const k of ["master_key_hash", "master_key_hint", "master_key_made_at"]) await store.setSetting(k, "");
        await ownerLog("owner", "master_key_cleared", null, { target: "master key" });
      }
      await ownerLog("owner", "commander_key_set", null, { target: "setup key" });
    },
  };

  async function sweep() {
    const out = { flagged: [], released: [] };
    for (const o of await store.listOrgs()) { const r = await at(o.id).sweep(); out.flagged.push(...r.flagged); out.released.push(...r.released); }
    return out;
  }

  // For the sign-in cookie only, never sent anywhere: it changes whenever the commander key changes.
  // An account made by sign-up has no key until its first master key: then a random salt stands in.
  const sessionSecret = async () => (await activeCommanderHash()) || (await store.getSetting("session_salt")) || null;
  return { account, identify, identifyApp, commander, bot, owner, ownerAt, at, sweep, currentOrg, ownerLog, product, sessionSecret };
}
