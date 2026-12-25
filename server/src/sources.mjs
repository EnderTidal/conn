// Data sources: API keys stored once in Conn, used by many bots, never shown to a bot.
// Plain code, no HTTP and no storage. Runs the same on Node and on Cloudflare Workers (Web Crypto, fetch).
//
// What lives here:
//   - the rules for a source's name, base address, auth style and secret;
//   - AES-GCM encryption of the secret at rest, with CONN_DATA_KEY (32 random bytes, base64);
//   - the guarded call: the path must stay under the base path, no scheme or host in the path,
//     only the base host (private, loopback and link-local addresses refused), no redirect off that
//     host, the auth added by Conn, a 20-second timeout and a 1 MB answer cap.
// core.mjs decides who may call (groups and grants), rate-limits, and writes the audit rows.

export const SOURCE_NAME = /^[a-z][a-z0-9-]{1,39}$/;
export const SOURCE_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
// read: GET only. update: every method.
export const SOURCE_LEVELS = ["read", "update"];
export const AUTH_STYLES = ["bearer", "header", "query"];
export const SOURCE_LIMITS = { timeoutMs: 20_000, answerBytes: 1_000_000, bodyBytes: 1_000_000, pathChars: 2_000,
  queryKeys: 50, queryValueChars: 1_000, maxRedirects: 3, rateDefault: 60, rateMax: 600, secretMin: 8, secretMax: 2_000, baseChars: 300 };
export const DATA_KEY_OFF = "Data sources are off: CONN_DATA_KEY is not set. Set it to a 32-byte key (base64) and store the keys again.";
export const DATA_KEY_BAD = "Data sources are off: CONN_DATA_KEY is not a 32-byte base64 key. Fix it, then the stored keys work again.";
export const DATA_KEY_RULE = "Each key you store here is yours to approve. Conn never shows it to a bot.";

// A refusal with its HTTP status. core.mjs turns it into a ConnError.
export class SourceRefusal extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const refuse = (status, message) => { throw new SourceRefusal(status, message); };

// ---------- hosts ----------
// Refuses addresses a bot must never reach through Conn: this machine, the private networks, link-local,
// and names that only mean something inside a network. The URL parser has already turned IPv4 spellings
// (2130706433, 0x7f.1) into dotted form, so the checks below see the real address.
export function refusedHost(hostname) {
  // A trailing dot names the same host (localhost. is localhost), so it is dropped before the checks.
  const h = String(hostname ?? "").toLowerCase().replace(/\.+$/, "");
  if (!h) return "no host";
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || !h.includes(".") && !h.startsWith("[")) return "a private name";
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return "a private or reserved address";
    if (a === 169 && b === 254) return "a link-local address";
    if (a === 172 && b >= 16 && b <= 31) return "a private address";
    if (a === 192 && b === 168) return "a private address";
    if (a === 100 && b >= 64 && b <= 127) return "a shared-network address";
    if (a === 198 && (b === 18 || b === 19)) return "a reserved address";
    if (a === 192 && b === 0 && (Number(v4[3]) === 0 || Number(v4[3]) === 2)) return "a reserved address";
    return null;
  }
  if (h.startsWith("[")) {
    const inner = h.slice(1, -1);
    if (inner === "::" || inner === "::1" || inner.startsWith("::")) return "a private or loopback address";
    if (/^f[cd]/.test(inner)) return "a private address";
    if (/^fe[89ab]/.test(inner)) return "a link-local address";
    if (/^fe[c-f]/.test(inner) || inner.startsWith("ff")) return "a reserved address";
    if (inner.startsWith("::ffff:") || inner.startsWith("64:ff9b:")) return "a mapped private address";
    return null;
  }
  return null;
}

// The base address of a source: https, the base host only, no user, no port, no query or fragment.
// Returns { origin, basePath, host } (basePath always starts and ends with "/").
export function parseBase(raw) {
  const text = String(raw ?? "").trim();
  if (!text) refuse(400, "base_url is required, such as https://api.example.com/v1.");
  if (text.length > SOURCE_LIMITS.baseChars) refuse(400, `base_url is too long (max ${SOURCE_LIMITS.baseChars} characters).`);
  let url;
  try { url = new URL(text); } catch { refuse(400, "base_url must be a full address, such as https://api.example.com/v1."); }
  if (url.protocol !== "https:") refuse(400, "base_url must start with https://.");
  if (url.username || url.password) refuse(400, "base_url must not hold a user name or password. Put the key in the secret.");
  if (url.port) refuse(400, "base_url must not name a port. Use the normal https address.");
  if (url.search || url.hash) refuse(400, "base_url must not have a query or a #part. The bot sends those.");
  const why = refusedHost(url.hostname);
  if (why) refuse(400, `base_url points at ${why}. Conn only calls public addresses.`);
  let basePath = url.pathname.replace(/\/+$/, "") + "/";
  if (/%2e|%2f|%5c/i.test(basePath)) refuse(400, "base_url has a path Conn will not use.");
  return { origin: url.origin, basePath, host: url.hostname };
}

// A path the bot sends: relative to the base, no scheme, no host, no query, no dot segments, no escapes of them.
export function cleanPath(raw) {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") refuse(400, "path must be text, such as /users/42.");
  if (raw.length > SOURCE_LIMITS.pathChars) refuse(400, `path is too long (max ${SOURCE_LIMITS.pathChars} characters).`);
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) refuse(400, "path has a character Conn does not allow.");
  if (/%2e|%2f|%5c/i.test(raw)) refuse(400, "path may not escape with encoded dots or slashes.");
  if (/[?#]/.test(raw)) refuse(400, "path must not hold a ? or #. Send the query as the query object.");
  const rel = raw.replace(/^\/+/, "");
  if (raw.startsWith("//")) refuse(400, "path must not start with //. It is relative to the base address.");
  if (rel.includes("://") || /^[a-z][a-z0-9+.-]*:/i.test(rel)) refuse(400, "path must not hold a scheme or a host. It is relative to the base address.");
  for (const seg of rel.split("/")) if (seg === "." || seg === "..") refuse(400, "path may not use . or .. segments.");
  return rel;
}

// The full address for a call: the base, then the cleaned path, then the query. Checked again after parsing.
export function buildUrl(base, relPath, query) {
  const full = new URL(base.basePath + relPath, base.origin);
  if (full.origin !== base.origin || !full.pathname.startsWith(base.basePath)) refuse(400, "path leaves the base address.");
  if (query !== undefined && query !== null) {
    if (typeof query !== "object" || Array.isArray(query)) refuse(400, "query must be an object, such as {\"limit\": 10}.");
    const entries = Object.entries(query);
    if (entries.length > SOURCE_LIMITS.queryKeys) refuse(400, `query has more than ${SOURCE_LIMITS.queryKeys} keys.`);
    for (const [k, v] of entries) {
      if (!/^[A-Za-z0-9_.[\]-]{1,64}$/.test(k)) refuse(400, `query key ${k.slice(0, 20)} is not allowed.`);
      const vals = Array.isArray(v) ? v : [v];
      for (const x of vals) {
        if (!(typeof x === "string" || typeof x === "number" || typeof x === "boolean")) refuse(400, `query value for ${k} must be text, a number or true/false.`);
        const s = String(x);
        if (s.length > SOURCE_LIMITS.queryValueChars) refuse(400, `query value for ${k} is too long.`);
        full.searchParams.append(k, s);
      }
    }
  }
  return full;
}

// Auth names: a header name or a query parameter name. Conn sets it; the bot never does.
const SAFE_HEADER = /^[A-Za-z0-9-]{1,64}$/;
const SAFE_QUERY = /^[A-Za-z0-9_.-]{1,64}$/;
const BLOCKED_HEADERS = ["host", "content-length", "transfer-encoding", "connection", "cookie", "set-cookie", "upgrade", "te", "trailer", "keep-alive"];
export function cleanAuth(style, name) {
  if (!AUTH_STYLES.includes(style)) refuse(400, "auth_style must be bearer, header or query.");
  if (style === "bearer") return "Authorization";
  const n = String(name ?? "").trim();
  if (!(style === "header" ? SAFE_HEADER : SAFE_QUERY).test(n)) refuse(400, `auth_name must be a plain ${style === "header" ? "header" : "query parameter"} name, such as ${style === "header" ? "X-Api-Key" : "api_key"}.`);
  if (style === "header" && BLOCKED_HEADERS.includes(n.toLowerCase())) refuse(400, `auth_name ${n} cannot carry a key.`);
  return n;
}
// The settings of a source, checked. Returns the clean values core.mjs stores.
export function cleanSourceSettings({ base_url, auth_style = "bearer", auth_name, rate_per_minute } = {}) {
  const base = parseBase(base_url);
  const style = AUTH_STYLES.includes(auth_style) ? auth_style : refuse(400, "auth_style must be bearer, header or query.");
  const name = cleanAuth(style, auth_name);
  let rate = rate_per_minute === undefined || rate_per_minute === null || rate_per_minute === "" ? SOURCE_LIMITS.rateDefault : Number(rate_per_minute);
  if (!Number.isInteger(rate) || rate < 1 || rate > SOURCE_LIMITS.rateMax) refuse(400, `rate_per_minute must be a whole number from 1 to ${SOURCE_LIMITS.rateMax}.`);
  return { base_url: String(base_url).trim(), allowed_host: base.host, auth_style: style, auth_name: name, rate_per_minute: rate, base };
}
export function cleanSecret(v) {
  if (typeof v !== "string") refuse(400, "secret must be text: the key or token the service gave you.");
  const s = v.trim();
  if (s.length < SOURCE_LIMITS.secretMin || s.length > SOURCE_LIMITS.secretMax) refuse(400, `secret must be ${SOURCE_LIMITS.secretMin} to ${SOURCE_LIMITS.secretMax} characters.`);
  if (/\s/.test(s)) refuse(400, "secret must be one piece with no spaces or line breaks.");
  return s;
}
export const hintOf = (secret) => secret.slice(-4);

// ---------- encryption at rest ----------
// AES-GCM with CONN_DATA_KEY. The additional data binds a ciphertext to its organization and name,
// so a row copied to another source does not decrypt.
const b64 = {
  enc: (bytes) => { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); },
  dec: (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0)),
};
const keyCache = new Map();
// Returns { state: "ok", key } | { state: "off", reason }. Memoised per key text.
export async function importDataKey(text) {
  if (!text || !String(text).trim()) return { state: "off", reason: DATA_KEY_OFF };
  const t = String(text).trim();
  if (keyCache.has(t)) return keyCache.get(t);
  let out;
  try {
    const bytes = b64.dec(t);
    if (bytes.length !== 32) throw new Error("length");
    out = { state: "ok", key: await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]) };
  } catch { out = { state: "off", reason: DATA_KEY_BAD }; }
  keyCache.set(t, out);
  return out;
}
export const aadOf = (org, name) => new TextEncoder().encode(`conn-source\u0000${org}\u0000${name}`);
export async function sealSecret(key, secret, aad) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, new TextEncoder().encode(secret)));
  return { secret_ct: b64.enc(ct), secret_iv: b64.enc(iv) };
}
export async function openSecret(key, row, aad) {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64.dec(row.secret_iv), additionalData: aad }, key, b64.dec(row.secret_ct));
  return new TextDecoder().decode(pt);
}

// ---------- the call ----------
const REDIRECTS = [301, 302, 303, 307, 308];
// Reads an answer up to the cap. Throws 413 when it is over.
async function readCapped(res, max) {
  const declared = Number(res.headers.get("content-length"));
  const over = () => refuse(413, `The service's answer is over ${Math.round(max / 1000)} KB. Conn passes on answers up to 1 MB.`);
  if (Number.isFinite(declared) && declared > max) { await res.body?.cancel?.(); over(); }
  if (!res.body) return { text: "", bytes: 0 };
  const reader = res.body.getReader();
  const parts = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel(); over(); }
    parts.push(value);
  }
  const all = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { all.set(p, o); o += p.byteLength; }
  return { text: new TextDecoder().decode(all), bytes: total };
}

// Makes one call to the service. secret: the decrypted key (never returned; scrubbed from the answer).
// fetchImpl: fetch (injected in tests). Returns { status, body, bytes, content_type }.
// Redirects are followed by hand, only to the same host; any other host is refused.
export async function executeCall({ base, method, path, query, body, secret, auth, fetchImpl = globalThis.fetch,
  timeoutMs = SOURCE_LIMITS.timeoutMs, answerBytes = SOURCE_LIMITS.answerBytes } = {}) {
  if (!SOURCE_METHODS.includes(method)) refuse(400, `method must be one of ${SOURCE_METHODS.join(", ")}.`);
  const rel = cleanPath(path);
  let url = buildUrl(base, rel, query);
  if (auth.style === "query") url.searchParams.set(auth.name, secret);
  const headers = { accept: "application/json, text/plain;q=0.9, */*;q=0.5" };
  if (auth.style === "bearer") headers.authorization = `Bearer ${secret}`;
  if (auth.style === "header") headers[auth.name] = secret;
  let payload;
  if (body !== undefined && body !== null && method !== "GET") {
    payload = typeof body === "string" ? body : JSON.stringify(body);
    if (new TextEncoder().encode(payload).length > SOURCE_LIMITS.bodyBytes) refuse(413, "The body is over 1 MB.");
    headers["content-type"] = typeof body === "string" ? "text/plain; charset=utf-8" : "application/json";
  } else if (body !== undefined && body !== null && method === "GET") refuse(400, "GET has no body. Put the values in the query.");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let hops = 0, verb = method, sendBody = payload;
    for (;;) {
      const res = await fetchImpl(url.toString(), { method: verb, headers, body: sendBody, redirect: "manual", signal: controller.signal });
      if (REDIRECTS.includes(res.status) && res.headers.get("location")) {
        await res.body?.cancel?.();
        const next = new URL(res.headers.get("location"), url);
        if (next.protocol !== "https:" || next.hostname !== base.host || next.port) refuse(502, "The service redirected to another address. Conn does not follow that.");
        if (++hops > SOURCE_LIMITS.maxRedirects) refuse(502, "The service redirected too many times.");
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && verb === "POST")) { verb = "GET"; sendBody = undefined; }
        url = next;
        if (auth.style === "query") url.searchParams.set(auth.name, secret); // same host only, so the key goes nowhere new
        continue;
      }
      const { text, bytes } = await readCapped(res, answerBytes);
      // A service that echoes the key back does not leak it to the bot.
      const scrubbed = secret.length >= SOURCE_LIMITS.secretMin ? text.split(secret).join("[redacted]") : text;
      return { status: res.status, body: scrubbed, bytes, content_type: res.headers.get("content-type") ?? null };
    }
  } catch (e) {
    if (e instanceof SourceRefusal) throw e;
    if (e?.name === "AbortError") refuse(504, `The service did not answer within ${SOURCE_LIMITS.timeoutMs / 1000} seconds.`);
    refuse(502, "The service could not be reached.");
  } finally {
    clearTimeout(timer);
  }
}
