// Test setup: a whole Conn in memory, called through its real HTTP handler. No network.
import { openConn } from "../src/node.mjs";
import { newCommanderKey } from "../src/core.mjs";
import { httpClient, HttpBot, mcpClient } from "../scripts/fake-bots.mjs";

export async function setup(opts = {}) {
  const clock = { t: Date.UTC(2026, 11, 22, 17) };
  const conn = openConn({ db: ":memory:", now: () => clock.t, ...opts });
  const commanderKey = newCommanderKey();
  await conn.core.owner.setCommanderKey(commanderKey);
  const fetcher = (req) => conn.http.fetch(req);
  const call = httpClient("http://conn.test", fetcher);
  const cmd = (method, path, body) => call(method, path, { key: commanderKey, body });
  async function makeBot(name, scope = [], instructions = "") {
    const r = await cmd("POST", "/bots", { name, scope, instructions });
    if (r.status !== 200) throw new Error(r.data.error);
    const bot = await HttpBot.enroll(call, r.data.enroll_code);
    bot.id = r.data.bot.id;
    return bot;
  }
  // Signs in through the real sign-in form. Returns the cookie, or null if the key was refused.
  async function signIn(key = commanderKey) {
    const res = await conn.http.fetch(new Request("http://conn.test/sign-in", { method: "POST", body: new URLSearchParams({ key }) }));
    return res.status === 303 ? (res.headers.get("set-cookie") ?? "").split(";")[0] : null;
  }
  // A page or form as a browser would send it, with a cookie.
  async function web(method, path, { cookie, form, headers = {} } = {}) {
    const res = await conn.http.fetch(new Request("http://conn.test" + path, { method, headers: { ...(cookie ? { cookie } : {}), ...headers },
      body: form ? new URLSearchParams(form) : undefined, redirect: "manual" }));
    return { status: res.status, location: res.headers.get("location"), setCookie: res.headers.get("set-cookie"), html: await res.text(), headers: res.headers };
  }
  // No header: the key door /mcp/key (the key goes in each call). /mcp with no header asks the client to sign in (OAuth).
  const mcp = (headerKey) => mcpClient(`http://conn.test/mcp${headerKey ? "" : "/key"}`, fetcher, headerKey);
  return { ...conn, clock, commanderKey, call, cmd, makeBot, mcp, signIn, web, minutes: (m) => { clock.t += m * 60_000; } };
}

// The four admin-only MCP tools. Listed only on an admin account's master-key connection.
export const ADMIN_TOOLS = ["conn_invite_create", "conn_invite_list", "conn_invite_revoke", "conn_accounts_list"];
// A call by name to an admin tool from a connection that is not the admin's: refused, either by the admin
// check (a refusal) or because the tool is not on this connection at all (MCP "not found").
export async function adminRefused(m, name, args = {}) {
  try { const r = await m(name, args); return r.refused; }
  catch (e) { return e?.code === -32602 && /not found/.test(e.message); }
}
