// "Email me files from bots". Hosted only: the Worker's send_email binding
// (wrangler.toml, MAILER) sends from files@conningtower.app to the owner's account email, which
// Cloudflare Email Routing has as a verified address. Self-host has no mailer: the setting says so.
// The owner turns it on in Account. Every send and every failure is audited: recipient and size,
// never the contents.
import { mb } from "./core.mjs";

export const EMAIL_SETTING = "email_files";
export const EMAIL_CAP = 4_000_000; // attachments in one email; over this, the email has the link only
export const FROM = "files@conningtower.app";

const wrap = (b64) => b64.replace(/.{1,76}/g, "$&\r\n");
const headerText = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(s)))}?=`);
const safeName = (n) => n.replace(/["\\\r\n]/g, "_");

// A plain multipart/mixed MIME message. attachments: [{ name, mime, b64 }].
export function buildMime({ from, to, subject, text, attachments = [], now = Date.now(), id = crypto.randomUUID() }) {
  const boundary = `conn-${id}`;
  const head = [`From: Conn <${from}>`, `To: <${to}>`, `Subject: ${headerText(subject.replace(/[\r\n]+/g, " ").slice(0, 200))}`,
    `Date: ${new Date(now).toUTCString()}`, `Message-ID: <${id}@conningtower.app>`, "MIME-Version: 1.0"];
  if (!attachments.length) return [...head, "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: 8bit", "", text, ""].join("\r\n");
  const parts = [`--${boundary}`, "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: 8bit", "", text, ""];
  for (const a of attachments) parts.push(`--${boundary}`, `Content-Type: ${a.mime}; name="${safeName(a.name)}"`, "Content-Transfer-Encoding: base64",
    `Content-Disposition: attachment; filename="${safeName(a.name)}"`, "", wrap(a.b64));
  parts.push(`--${boundary}--`, "");
  return [...head, `Content-Type: multipart/mixed; boundary="${boundary}"`, "", ...parts].join("\r\n");
}

// store: the base store (owner-level settings and login). send({ from, to, raw }): the transport.
// origin: the address for the task link. Returns the core's notify hook.
export function createFileMailer({ store, send, origin = "https://conningtower.app", now = () => Date.now() }) {
  return async function notify({ org, task, bot, files, table, fileData, log }) {
    if ((await store.getSetting(EMAIL_SETTING)) !== "1") return;
    const to = (await store.getLogin())?.email;
    if (!to) { await log("email_skipped", "no account email set"); return; }
    const total = files.reduce((n, f) => n + f.size, 0);
    const link = `${origin}/task/${task.id}?org=${encodeURIComponent(org)}`;
    const attach = total <= EMAIL_CAP;
    const attachments = attach ? await Promise.all(files.map(async (f) => ({ name: f.name, mime: f.mime, b64: await fileData(f.id) }))) : [];
    const lines = [`${bot.name} finished "${task.title}" (${task.status.replace("_", " ")}).`, "",
      files.length ? `${files.length} file${files.length === 1 ? "" : "s"}, ${mb(total)}${attach ? ", attached." : `. Too big to attach (over ${mb(EMAIL_CAP)}): open them on the task page.`}` : "",
      table ? `A table: ${table.columns.length} columns, ${table.rows.length} rows. It is on the task page with a CSV download.` : "", "",
      `Task page (sign in first): ${link}`, "", "You get this because \"Email me files from bots\" is on in your Conn account. Turn it off there."].filter((l, i, a) => l || a[i - 1]);
    const raw = buildMime({ from: FROM, to, subject: `${bot.name} finished: ${task.title}`, text: lines.join("\r\n"), attachments, now: now() });
    try {
      await send({ from: FROM, to, raw, subject: `${bot.name} finished: ${task.title}`, text: lines.join("\n"), attachments });
      await log("email_sent", `to ${domainOf(to)}, ${mb(raw.length)}${attach ? `, ${files.length} attached` : ", link only"}`, { after: { to: domainOf(to), bytes: raw.length, attached: attachments.length, link_only: !attach } });
    } catch (e) {
      await log("email_failed", `to ${domainOf(to)}: ${String(e?.message ?? e).slice(0, 200)}`, { after: { to: domainOf(to), bytes: raw.length } });
    }
  };
}

// Feedback to the Conn team. Hosted only, and only when CONN_FEEDBACK_TO is set: a
// verified Email Routing address. The email holds what the owner chose to send: the kind, rating,
// words, roadmap item and screenshot. No key, password or account detail beyond the feedback number.
export const FEEDBACK_FROM = FROM;
export function createFeedbackMailer({ send, to, now = () => Date.now() }) {
  return async function mailFeedback({ feedback: f, item, file, fileData }) {
    const lines = [`Conn feedback #${f.id}: ${f.kind}${f.rating ? `, rating ${f.rating} of 5` : ""}`, "",
      f.body || "(no words, rating only)", "",
      item ? `Roadmap item: ${item.title} (${item.id})` : "", file ? `Screenshot: ${file.name}, ${mb(file.size)}, attached.` : "",
      `Sent ${new Date(f.created_at).toISOString()} via ${f.via ?? "web"}.`].filter((l, i, a) => l || a[i - 1]);
    const attachments = file ? [{ name: file.name, mime: file.mime, b64: await fileData() }] : [];
    const raw = buildMime({ from: FEEDBACK_FROM, to, subject: `Conn feedback #${f.id}: ${f.kind}${f.rating ? ` (${f.rating}/5)` : ""}`, text: lines.join("\r\n"), attachments, now: now() });
    await send({ from: FEEDBACK_FROM, to, raw, subject: `Conn feedback #${f.id}: ${f.kind}`, text: lines.join("\n"), attachments });
  };
}

// Audit rows name the recipient's domain only: "@example.com", never the address.
export const domainOf = (email) => { const d = /@([^@\s>]+)>?$/.exec(String(email ?? ""))?.[1]; return d ? "@" + d.toLowerCase() : "(none)"; };

// ---------- Resend ----------
// One POST to https://api.resend.com/emails with the key from the RESEND_API_KEY secret, from the
// sending subdomain mail.conningtower.app. It reaches any address, so it carries the sign-up email
// check and password resets. With no key, Conn falls back to the send_email binding for owner
// notifications (files, feedback) and hides the email check and the reset link.
// The key is used only in the Authorization header here, and never logged or returned.
export const RESEND_URL = "https://api.resend.com/emails";
export const RESEND_FROM = "Conn <no-reply@mail.conningtower.app>";
// Returns send({ to, subject, text, attachments? }): the same call the other transport takes (raw is ignored).
export function createResendSender({ apiKey, fetch: doFetch = globalThis.fetch, from = RESEND_FROM }) {
  if (typeof apiKey !== "string" || !apiKey.trim()) return null;
  const key = apiKey.trim();
  return async function send({ to, subject, text, attachments = [] }) {
    const res = await doFetch(RESEND_URL, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ from, to: [to], subject: String(subject ?? "Conn").replace(/[\r\n]+/g, " ").slice(0, 200), text: String(text ?? ""),
        ...(attachments.length ? { attachments: attachments.map((a) => ({ filename: a.name, content: a.b64 })) } : {}) }) });
    if (!res.ok) { let why = ""; try { why = (await res.json())?.message ?? ""; } catch {} throw new Error(`Resend refused the email (${res.status}${why ? ": " + String(why).slice(0, 120) : ""})`); }
    return true;
  };
}

// ---------- silent-bot alert ----------
// When the check finds a bot silent, the owner gets one email per silence: "<bot> went quiet", with the last
// check-in time and a link to the bots page. The flag only goes up once per silence, so one email each time.
// The Account setting silent_alerts = off turns it off. Every send, skip and failure is audited, never the body.
// store: this account's store. send: the same transport as the file mailer (Resend, or the send_email binding).
export const silentSubject = (name) => `${name} went quiet`;
const whenPacific = (t) => `${new Date(t).toLocaleString("en-US", { timeZone: "America/Los_Angeles", dateStyle: "medium", timeStyle: "short" })} Pacific`;
export function createSilentAlerter({ store, send, origin = "https://conningtower.app", now = () => Date.now() }) {
  return async function alert({ org, bot, log }) {
    if ((await store.getSetting("silent_alerts")) === "off") { await log("silent_alert_off", `${bot.name}: the email is off`, null); return; }
    const to = (await store.getLogin())?.email;
    if (!to) { await log("silent_alert_skipped", `${bot.name}: no account email set`, null); return; }
    const seen = bot.last_seen ? `${whenPacific(bot.last_seen)} (${new Date(bot.last_seen).toISOString()})` : "never";
    const link = `${origin}/keys?org=${encodeURIComponent(org)}`;
    const subject = silentSubject(bot.name);
    const lines = [`${bot.name} has not checked in with Conn for a while, so Conn marked it silent.`, "",
      `Last check-in: ${seen}`, `It checks in every ${bot.check_every ?? 5} minute${(bot.check_every ?? 5) === 1 ? "" : "s"}.`, "",
      `See the bots: ${link}`, "", "You get one email per silence. The bot is back once it checks in again. Turn these emails off under Account."];
    const raw = buildMime({ from: FROM, to, subject, text: lines.join("\r\n"), now: now() });
    try {
      await send({ from: FROM, to, raw, subject, text: lines.join("\n"), attachments: [] });
      await log("silent_alert_sent", `${bot.name} to ${domainOf(to)}`, { after: { to: domainOf(to), bot: bot.id } });
    } catch (e) {
      await log("silent_alert_failed", `${bot.name} to ${domainOf(to)}: ${String(e?.message ?? e).slice(0, 160)}`, { after: { to: domainOf(to), bot: bot.id } });
    }
  };
}

// ---------- "a bot needs you" (migration 0016) ----------
// When a bot pauses a task with a question, the owner gets one email: the bot, the task, the question and a
// link to the task page, where they answer. Every send, skip and failure is audited, never the body. A failed
// email never blocks the question: the task waits on the owner either way, and shows on the board.
export const askSubject = (bot, task) => `${bot} needs you: ${task}`;
export function createAskAlerter({ store, send, origin = "https://conningtower.app", now = () => Date.now() }) {
  // request, from: the CEO bot asked for something only the owner allows (migration 0019). The email names the table and
  // what was asked, never a row's values.
  return async function alert({ org, task, bot, question, request, from, log }) {
    if (request) bot = { id: from, name: "Your CEO bot" };
    const to = (await store.getLogin())?.email;
    if (!to) { await log("ask_alert_skipped", `${bot.name}: no account email set`, null); return; }
    const link = request ? `${origin}/database/tables/${request.table_id}?org=${encodeURIComponent(org)}` : `${origin}/task/${task.id}?org=${encodeURIComponent(org)}`;
    const what = request && (request.kind === "delete_row" ? `delete a row in ${request.table}` : `change what bots may do in ${request.table}`);
    const subject = request ? `Your OK is needed: ${what}` : askSubject(bot.name, task.title);
    const lines = request ? [`Your CEO bot (${from}) wants to ${what}. Nothing changes until you say yes.`, "", `See exactly what would happen, and approve or reject it (sign in with your password): ${link}`, "",
      "Only you can approve this. No key can."] : [`${bot.name} paused "${task.title}" and needs you:`, "", String(question).slice(0, 2000), "",
      `Answer on the task page (sign in first): ${link}`, "",
      "Your answer goes back to the bot, which carries on. Never send a password: if it hit a login, sign in on the bot's own computer, then answer that it is done.",
      "Your CEO bot can relay the answer too."];
    const raw = buildMime({ from: FROM, to, subject, text: lines.join("\r\n"), now: now() });
    try {
      await send({ from: FROM, to, raw, subject, text: lines.join("\n"), attachments: [] });
      await log("ask_alert_sent", `${bot.name} to ${domainOf(to)}`, { after: { to: domainOf(to), bot: bot.id } });
    } catch (e) {
      await log("ask_alert_failed", `${bot.name} to ${domainOf(to)}: ${String(e?.message ?? e).slice(0, 160)}`, { after: { to: domainOf(to), bot: bot.id } });
    }
  };
}
