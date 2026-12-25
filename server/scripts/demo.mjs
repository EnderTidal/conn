// npm run demo: start Conn on a spare local port with a throwaway database, connect two fake bots,
// run one task each through the full round trip, and print what the commander sees.
// Quote Bot uses the HTTP bridge routes. Books Bot uses MCP. Same core, same rules.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openConn, serve } from "../src/node.mjs";
import { newCommanderKey } from "../src/core.mjs";
import { httpClient, HttpBot, mcpClient } from "./fake-bots.mjs";

const dir = mkdtempSync(join(tmpdir(), "conn-demo-"));
const { core, store, http } = openConn({ db: join(dir, "demo.db") });
const server = await serve(http, { port: 0 });
const base = `http://127.0.0.1:${server.address().port}`;
const say = (s) => console.log(s);
try {
  // The owner sets things up at the machine.
  const commanderKey = newCommanderKey(); // in memory only for the demo
  await core.owner.setCommanderKey(commanderKey);
  await core.owner.setFact("business_hours", "Mon-Fri 8am-5pm", "public");
  await core.owner.setFact("price_list_code", "PRICE-DEMO-1", "internal");
  await core.owner.setFact("fake_tax_code", "TAX-DEMO-1", "restricted");
  await core.owner.putPlaybook("quote-follow-up", "Goal: follow up on open quotes.\nProof: the drafted message.");
  say(`Conn demo server at ${base}`);

  const call = httpClient(base);
  const cmd = (m, p, body) => call(m, p, { key: commanderKey, body });

  // Commander makes two bots. Each gets a one-time code that dies in 30 minutes.
  const q = (await cmd("POST", "/bots", { name: "Quote Bot", instructions: "You follow up on quotes.", scope: ["business_hours", "price_list_code"] })).data;
  const b = (await cmd("POST", "/bots", { name: "Books Bot", instructions: "You help with bookkeeping.", scope: ["business_hours", "fake_tax_code"] })).data;
  say(`Made bots: ${q.bot.id}, ${b.bot.id} (one-time codes issued, not shown)`);

  // Quote Bot enrolls over HTTP. Books Bot enrolls over HTTP too, then works over MCP.
  const quoteBot = await HttpBot.enroll(call, q.enroll_code);
  const booksKey = (await call("POST", "/enroll", { body: { code: b.enroll_code } })).data.bridge_key;
  const reuse = await call("POST", "/enroll", { body: { code: q.enroll_code } });
  say(`Enrolled both. Reusing a code: ${reuse.status} ${reuse.data.error}`);

  const t1 = (await cmd("POST", "/tasks", { to: "quote-bot", title: "Follow up on the Smith quote", brief: "Draft a friendly nudge.", playbook: "quote-follow-up" })).data;
  const t2 = (await cmd("POST", "/tasks", { to: "books-bot", title: "List unpaid invoices", priority: "urgent" })).data;
  say(`Assigned task #${t1.id} to quote-bot and #${t2.id} to books-bot`);

  const bridgeAssign = await quoteBot.req("POST", "/tasks", { to: "books-bot", title: "sneaky" });
  say(`Quote Bot tries to assign a task: ${bridgeAssign.status} ${bridgeAssign.data.error}`);

  const r1 = await quoteBot.workOnce(async ({ task, playbook, facts }) => ({
    result: `Drafted a nudge for "${task.title}" using playbook v${playbook.version}. Hours: ${facts.business_hours}.`,
    proof: `draft text saved; price list ${facts.price_list_code}` }));
  say(`Quote Bot (HTTP) reported: ${r1.status}`);

  const books = await mcpClient(base + "/mcp", null, booksKey);
  await books("conn_check_in");
  const claim = (await books("conn_get_next_task")).data;
  await books("conn_report_progress", { task_id: claim.task.id, claim_id: claim.claim_id, note: "Reading the ledger." });
  const r2 = (await books("conn_report_result", { task_id: claim.task.id, claim_id: claim.claim_id,
    result: "3 unpaid invoices (fake data).", proof: `checked with tax code ${claim.facts.fake_tax_code}` })).data;
  const peek = await books("conn_get_fact", { name: "price_list_code" });
  await books.client.close();
  say(`Books Bot (MCP) reported: ${r2.status}. Asking for Quote Bot's fact: ${peek.refused ? "refused" : "LEAKED"}`);

  // The commander reads results back.
  for (const id of [t1.id, t2.id]) {
    const t = (await cmd("GET", `/tasks/${id}`)).data;
    say(`\nTask #${t.id} for ${t.to}: ${t.status}\n  result: ${t.result}\n  proof:  ${t.proof}\n  progress: ${t.progress.map((p) => p.note).join(" | ")}`);
  }
  const fleet = (await cmd("GET", "/heartbeat")).data;
  say(`\nFleet: ${fleet.bots.map((x) => `${x.name} ${x.status}${x.silent ? " (silent)" : ""}`).join(", ")}. Tasks: ${JSON.stringify(fleet.tasks_by_status)}`);
  const ok = r1.status === "done" && r2.status === "done" && peek.refused && bridgeAssign.status === 403 && reuse.status === 401;
  say(ok ? "\nDEMO PASSED" : "\nDEMO FAILED");
  process.exitCode = ok ? 0 : 1;
} finally {
  server.close(); store.close(); rmSync(dir, { recursive: true, force: true });
}
