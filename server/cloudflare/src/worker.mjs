// Cloudflare Worker entry for Conn. Same core, same HTTP and MCP doors as self-host.
// What changes: D1 instead of a SQLite file, a Durable Object for task hand-out, a cron for the
// silent-bot check, the setup key from a Worker secret, and sign-in before any page with data.
//
// Keys on hosted: CONN_COMMANDER_KEY is the setup key. It works until the owner makes a master key
// in the app (/welcome or /keys); from then on only the master key works, and Conn keeps only its
// fingerprint in D1. Recovery: put a NEW value in the CONN_COMMANDER_KEY secret. On the next
// request Conn sees a changed setup key, clears the master key, and the new setup key works.
//
// Bindings (wrangler.toml): DB (D1), TASK_QUEUE (Durable Object), CONN_COMMANDER_KEY (secret),
// CONN_SILENT_MINUTES (var, default 15), MAILER (send_email, "Email me files from bots"),
// CONN_FEEDBACK_TO (optional: where feedback is emailed. Not in wrangler.toml: set it with
// "npx wrangler secret put CONN_FEEDBACK_TO", which a later deploy keeps; a dashboard var would be wiped),
// RESEND_API_KEY (optional secret): Resend, from no-reply@mail.conningtower.app. It sends the
// sign-up email check and password resets, and owner notifications. Unset: owner notifications go by
// MAILER, and the email check and reset are hidden. The key is never logged.
// CONN_MAIL_FROM (optional var): the Resend sender, for example "Conn <no-reply@mail.example.com>".
// The free report (migration 0013): with RESEND_API_KEY set, a report request on the landing page emails the
// visitor the PDF (src/report-pdf.mjs, embedded bytes; a placeholder in this repo) from CONN_MAIL_FROM. Unset: stored, and the team sends it by hand.
// CONN_MAX_ACCOUNTS (var, default 2: the beta cap on accounts, the owner's included; the Admin page can change it).
//
// Accounts (migration 0008): one D1 holds every account. The setup key is account #1's (the admin).
import { sha256 } from "../../src/core.mjs";
import { createSite } from "../../src/site.mjs";
import { LANDING } from "../../src/landing-copy.mjs";
import { createHttp } from "../../src/http.mjs";
import intake from "../../../intake/questions.json";
import { openD1Store } from "./store-d1.mjs";
import roadmap from "../../src/roadmap.json";
import { createFileMailer, createFeedbackMailer, createResendSender, createSilentAlerter, createAskAlerter } from "../../src/mailer.mjs";
import { EmailMessage } from "cloudflare:email";
import { createHosted, tenantFor } from "./hosted.mjs";
export { TaskQueue } from "./task-queue.mjs";

const MIN_KEY_LENGTH = 32;
const apps = new Map(); // one app per business per isolate, so in-memory limits hold between requests

function appFor(env, tenant) {
  let app = apps.get(tenant);
  if (app && app.env === env) return app;
  const queue = env.TASK_QUEUE ? () => env.TASK_QUEUE.get(env.TASK_QUEUE.idFromName(tenant)) : undefined;
  const store = openD1Store(env.DB, { queue });
  const silentMs = Number(env.CONN_SILENT_MINUTES ?? 15) * 60_000;
  // MAILER: the send_email binding (wrangler.toml). From files@conningtower.app to the owner's verified address.
  // Resend first when its key is set; else the send_email binding (verified addresses only).
  const resend = createResendSender({ apiKey: env.RESEND_API_KEY, from: env.CONN_MAIL_FROM || undefined });
  const send = resend ?? (env.MAILER ? ({ from, to, raw }) => env.MAILER.send(new EmailMessage(from, to, raw)) : null);
  // One mailer per account: each reads only its own account's setting and email.
  const notifyFor = send ? (s) => createFileMailer({ store: s, origin: env.CONN_ORIGIN || "https://conningtower.app", send }) : undefined;
  // CONN_FEEDBACK_TO: where feedback is emailed (a verified Email Routing address). Unset: stored only.
  const feedbackTo = typeof env.CONN_FEEDBACK_TO === "string" ? env.CONN_FEEDBACK_TO.trim() : "";
  const mailFeedback = send && feedbackTo ? createFeedbackMailer({ send, to: feedbackTo }) : undefined;
  const maxAccounts = env.CONN_MAX_ACCOUNTS ? Number(env.CONN_MAX_ACCOUNTS) : undefined;
  // The silent-bot email: one per silence, to the account email, through the same transport.
  const alertFor = send ? (s) => createSilentAlerter({ store: s, send, origin: env.CONN_ORIGIN || "https://conningtower.app" }) : undefined;
  // "A bot needs you" (migration 0016): one email per question a bot asks, through the same transport. Never blocks the question.
  const askFor = send ? (s) => createAskAlerter({ store: s, send, origin: env.CONN_ORIGIN || "https://conningtower.app" }) : undefined;
  // CONN_DATA_KEY (Worker secret, base64 of 32 random bytes): encrypts the stored data source keys. Unset: data sources are off.
  const core = createSite({ store, intake, roadmap, silentMs, notifyFor, alertFor, askFor, mailFeedback, maxAccounts, accountMail: resend ?? undefined,
    dataKey: env.CONN_DATA_KEY }); // every account, one door
  const api = createHttp(core);
  const hosted = createHosted({ site: core, store, api, canEmail: !!send, copy: LANDING });
  app = { env, store, core, hosted, ready: null };
  apps.set(tenant, app);
  return app;
}

// The setup key lives only in the Worker secret. Conn stores its fingerprint, as on self-host.
// It is never logged or returned. A changed secret takes over on the next request (and clears
// any master key: that is the recovery door). An unchanged secret leaves the master key alone.
function ready(app, env) {
  app.ready ??= (async () => {
    const key = env.CONN_COMMANDER_KEY;
    if (typeof key !== "string" || key.trim().length < MIN_KEY_LENGTH) return false;
    if ((await app.store.getSetting("commander_key_hash")) !== (await sha256(key.trim()))) await app.core.owner.setCommanderKey(key.trim());
    return true;
  })().catch((e) => { app.ready = null; throw e; });
  return app.ready;
}

const notSetUp = () => new Response(JSON.stringify({ error: "Conn is not set up yet: the commander key secret is missing." }) + "\n",
  { status: 503, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

export default {
  async fetch(request, env) {
    const app = appFor(env, tenantFor(request));
    if (!(await ready(app, env))) return notSetUp();
    return app.hosted.fetch(request);
  },
  // Cron trigger: the silent-bot check, every minute (wrangler.toml [triggers]).
  async scheduled(_event, env, ctx) {
    const app = appFor(env, "default");
    if (!(await ready(app, env))) return;
    ctx.waitUntil(app.core.sweep()); // every account, every organization
  },
};
