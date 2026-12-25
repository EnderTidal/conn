// Node-only helpers: open the SQLite store, load the intake file, serve the fetch handler on node:http.
// Nothing here holds a Conn rule. A Cloudflare version swaps this file and store-sqlite.mjs only.
import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openSqliteStore } from "./store-sqlite.mjs";
import { newCommanderKey } from "./core.mjs";
import { createHttp } from "./http.mjs";
import { createSiteWeb } from "./web.mjs";
import { createSite } from "./site.mjs";
import { LANDING } from "./landing-copy.mjs";
import { createFileMailer, createFeedbackMailer, createSilentAlerter, createAskAlerter } from "./mailer.mjs";

export const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_DATA = join(SERVER_DIR, "data");
export const loadIntake = (path = join(SERVER_DIR, "..", "intake", "questions.json")) => JSON.parse(readFileSync(path, "utf8"));
export const loadRoadmap = (path = join(SERVER_DIR, "src", "roadmap.json")) => JSON.parse(readFileSync(path, "utf8"));

// mailSend: optional ({ from, to, raw }) => promise. Self-host has none, so "Email me files" says hosted only.
// Tests pass a stub to check the hosted email path. feedbackTo: with mailSend, where feedback is emailed.
// maxAccounts: the beta cap (CONN_MAX_ACCOUNTS), default 2. The admin can change it on the Admin page.
export function openConn({ db = ":memory:", mailSend, feedbackTo, ...opts } = {}) {
  const store = openSqliteStore(db);
  // "Email me files": one mailer per account, reading that account's setting and email only.
  const notifyFor = mailSend ? (s) => createFileMailer({ store: s, send: mailSend, origin: "http://conn.test", now: opts.now }) : undefined;
  if (mailSend && feedbackTo) opts.mailFeedback = createFeedbackMailer({ send: mailSend, to: feedbackTo, now: opts.now });
  // store: account #1's store, with forAccount. core: every account, each with its own organizations (site.mjs).
  // The silent-bot email: one per silence, to the account email, when mail is set up.
  const alertFor = mailSend ? (s) => createSilentAlerter({ store: s, send: mailSend, origin: "http://conn.test", now: opts.now }) : undefined;
  // "A bot needs you" (migration 0016): one email per question, to the account email, when mail is set up.
  const askFor = mailSend ? (s) => createAskAlerter({ store: s, send: mailSend, origin: "http://conn.test", now: opts.now }) : undefined;
  const core = createSite({ store, notifyFor, alertFor, askFor, intake: opts.intake ?? loadIntake(), roadmap: opts.roadmap ?? loadRoadmap(), ...opts });
  const api = createHttp(core);
  const http = createSiteWeb({ site: core, store, api, now: opts.now, canEmail: !!mailSend, copy: opts.copy ?? LANDING });
  return { store, core, http, api };
}

// Makes a commander key if none exists. The key goes only into an ignored file, never to the screen.
export async function ensureCommanderKey(core, store, keyFile) {
  if (store.getSetting("commander_key_hash") && existsSync(keyFile)) return { keyFile, made: false };
  const key = newCommanderKey();
  mkdirSync(dirname(keyFile), { recursive: true });
  writeFileSync(keyFile, key + "\n", { mode: 0o600 });
  await core.owner.setCommanderKey(key);
  return { keyFile, made: true };
}

export function serve(http, { port = 8787, host = "127.0.0.1" } = {}) {
  const server = createServer(async (req, res) => {
    try {
      const chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > 7_600_000) { res.writeHead(413).end(); return; } chunks.push(c); }
      const hasBody = !["GET", "HEAD"].includes(req.method);
      const request = new Request(`http://${req.headers.host ?? host}${req.url}`, {
        method: req.method, headers: [...Object.entries(req.headers).filter(([k]) => !["x-conn-client-ip", "cf-connecting-ip"].includes(k))
          .flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]])), ["x-conn-client-ip", req.socket.remoteAddress ?? "unknown"]],
        body: hasBody ? Buffer.concat(chunks) : undefined });
      const response = await http.fetch(request);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) for await (const c of response.body) res.write(c);
      res.end();
    } catch (e) { console.error(e); if (!res.headersSent) res.writeHead(500); res.end(); }
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}
