// Fake bots for tests and the demo. One speaks the HTTP bridge routes, one speaks MCP.
// Both drive the real server code; nothing here is a shortcut around the rules.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

// fetcher(url, init) => Response. Use globalThis.fetch for a real server, or app.fetch in-process.
export function httpClient(base, fetcher = fetch) {
  return async (method, path, { key, body, headers: extra = {} } = {}) => {
    const headers = { "content-type": "application/json", ...extra };
    if (key) headers.authorization = `Bearer ${key}`;
    const res = await fetcher(new Request(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
}

export class HttpBot {
  constructor(call, key) { this.call = call; this.key = key; }
  static async enroll(call, code) {
    const r = await call("POST", "/enroll", { body: { code } });
    if (r.status !== 200) throw new Error(`enroll failed: ${r.data.error}`);
    return new HttpBot(call, r.data.bridge_key);
  }
  req(method, path, body, headers) { return this.call(method, path, { key: this.key, body, headers }); }
  checkIn() { return this.req("POST", "/check-in"); }
  claim() { return this.req("POST", "/tasks/claim"); }
  progress(id, claim_id, note) { return this.req("POST", `/tasks/${id}/progress`, { claim_id, note }); }
  result(id, claim_id, result, proof) { return this.req("POST", `/tasks/${id}/result`, { claim_id, result, proof }); }
  // One full loop: check in, claim, say what it is doing, report with proof.
  async workOnce(doWork) {
    await this.checkIn();
    const c = await this.claim();
    if (!c.data.task) return null;
    const { task, claim_id } = c.data;
    await this.progress(task.id, claim_id, "Started.");
    const { result, proof } = await doWork(c.data);
    return (await this.result(task.id, claim_id, result, proof)).data;
  }
}

// An MCP client. headerKey puts the key on the connection; otherwise pass `key` per call.
export async function mcpClient(url, fetcher, headerKey) {
  const c = new Client({ name: "fake-bot", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), {
    ...(fetcher ? { fetch: (u, i) => fetcher(new Request(u, i)) } : {}),
    requestInit: headerKey ? { headers: { Authorization: `Bearer ${headerKey}` } } : {} }));
  const call = async (name, args = {}) => {
    const r = await c.callTool({ name, arguments: args });
    const text = r.content[0].text;
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { refused: !!r.isError, text, data };
  };
  call.client = c;
  return call;
}
