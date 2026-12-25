// npm run test:worker: run the Cloudflare build on this machine and drive it like the demo.
// Local only: wrangler dev --local (Miniflare, local D1, local Durable Object). No Cloudflare
// account, no login, no deploy. The commander key is made here, kept in a temp file outside the
// repo, and never printed. Everything is deleted at the end.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { newCommanderKey, newBridgeKey, sha256 } from "../../src/core.mjs";
import { httpClient, HttpBot, mcpClient } from "../../scripts/fake-bots.mjs";
import { MIGRATE_0004 } from "../../src/store-sqlite.mjs";
import { unzipFiles } from "../../src/zip.mjs";

const CF_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const WRANGLER = join(CF_DIR, "..", "node_modules", "wrangler", "bin", "wrangler.js");
const env = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1", NO_UPDATE_NOTIFIER: "1" };
delete env.CLOUDFLARE_API_TOKEN; delete env.CLOUDFLARE_ACCOUNT_ID;
const SILENT_MINUTES = 0.15; // 9 seconds, so the cron check can be seen in this run

const dir = mkdtempSync(join(tmpdir(), "conn-worker-"));
const state = join(dir, "state"), envFile = join(dir, "dev.env");
const commanderKey = newCommanderKey();
const dataKey = randomBytes(32).toString("base64"); // CONN_DATA_KEY for data sources; never printed
const legacyKey = newBridgeKey(); // a made-up bridge key for the pre-groups bot; never printed
writeFileSync(envFile, `CONN_COMMANDER_KEY=${commanderKey}\nCONN_SILENT_MINUTES=${SILENT_MINUTES}\nCONN_DATA_KEY=${dataKey}\n`, { mode: 0o600 });

const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && detail ? `: ${detail}` : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wrangler = (args) => {
  const r = spawnSync(process.execPath, [WRANGLER, ...args], { cwd: CF_DIR, env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`wrangler ${args[0]} ${args[1]} failed:\n${r.stdout}\n${r.stderr}`);
};
const freePort = () => new Promise((res) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });

let dev;
try {
  // Local D1 as live is today: migrations 0001 to 0004 applied and recorded the way wrangler records
  // them, with live-shaped rows. Then "d1 migrations apply" runs only 0005, the same step as the deploy.
  const migDir = join(CF_DIR, "migrations");
  const files = readdirSync(migDir).filter((x) => x.endsWith(".sql")).sort();
  writeFileSync(join(dir, "upto4.sql"), files.filter((x) => x < "0005").map((x) => readFileSync(join(migDir, x), "utf8")).join("\n")
    + "\nCREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);\n"
    + files.filter((x) => x < "0005").map((x) => `INSERT INTO d1_migrations (name) VALUES ('${x}');`).join("\n"));
  wrangler(["d1", "execute", "DB", "--local", "--persist-to", state, "--file", join(dir, "upto4.sql")]);
  const t = Date.now();
  writeFileSync(join(dir, "seed.sql"), [
    "INSERT INTO settings (key, value) VALUES ('profile_version', '3');",
    `INSERT INTO facts VALUES ('business_hours', 'Mon-Fri 8am-5pm', 'public', 1, ${t});`,
    `INSERT INTO facts VALUES ('price_list_code', 'PRICE-DEMO-1', 'internal', 2, ${t});`,
    `INSERT INTO facts VALUES ('fake_tax_code', 'TAX-DEMO-1', 'restricted', 3, ${t});`,
    `INSERT INTO playbooks VALUES ('quote-follow-up', 1, 'Goal: follow up on open quotes. Proof: the drafted message.', ${t});`,
    // A bot from before groups, with the old per-bot fact list. Migration 0004 runs again below on this row.
    `INSERT INTO bots (id, name, scope, status, key_hash, last_seen, created_at) VALUES ('old-bot', 'Old Bot', '["business_hours"]', 'active', '${await sha256(legacyKey)}', ${t}, ${t});`].join("\n"));
  wrangler(["d1", "execute", "DB", "--local", "--persist-to", state, "--file", join(dir, "seed.sql")]);
  // The data step of 0004 (the same statements as the end of 0004_groups.sql), run on the pre-groups bot.
  writeFileSync(join(dir, "m0004.sql"), MIGRATE_0004);
  wrangler(["d1", "execute", "DB", "--local", "--persist-to", state, "--file", join(dir, "m0004.sql")]);
  // Live has 3 tester bots and 8 tasks: the same shape here, before 0005.
  writeFileSync(join(dir, "live-shape.sql"), [
    ...[1, 2, 3].map((i) => `INSERT INTO bots (id, name, status, created_at) VALUES ('demo-tester-${i}', 'Demo Tester ${i}', 'waiting', ${t});`),
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => `INSERT INTO tasks (to_bot, title, status, created_at, updated_at) VALUES ('demo-tester-${(i % 3) + 1}', 'Demo check ${i}', 'done', ${t}, ${t});`),
    `INSERT INTO events (at, actor, action, detail) VALUES (${t}, 'commander', 'bot_created', 'demo-tester-1');`].join("\n"));
  wrangler(["d1", "execute", "DB", "--local", "--persist-to", state, "--file", join(dir, "live-shape.sql")]);
  wrangler(["d1", "migrations", "apply", "DB", "--local", "--persist-to", state]); // 0005 only
  const appendOnly = spawnSync(process.execPath, [WRANGLER, "d1", "execute", "DB", "--local", "--persist-to", state, "--command", "UPDATE audit SET actor = 'x'"], { cwd: CF_DIR, env, encoding: "utf8" });
  const appendOnlyText = appendOnly.stdout + appendOnly.stderr;

  const port = await freePort();
  dev = spawn(process.execPath, [WRANGLER, "dev", "--local", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", state,
    "--env-file", envFile, "--test-scheduled", "--show-interactive-dev-session=false", "--log-level", "warn"], { cwd: CF_DIR, env, stdio: ["ignore", "pipe", "pipe"] });
  let devLog = ""; dev.stdout.on("data", (d) => { devLog += d; }); dev.stderr.on("data", (d) => { devLog += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try { if ((await fetch(base + "/")).ok) break; } catch {}
    if (i > 120 || dev.exitCode !== null) throw new Error("wrangler dev did not start:\n" + devLog);
    await sleep(500);
  }
  console.log(`Worker running locally at ${base}`);

  const call = httpClient(base);
  const cmd = (m, p, body) => call(m, p, { key: commanderKey, body });

  // Signed out: a plain landing page, no business data.
  const landing = await (await fetch(base + "/")).text();
  check("the board without a key shows only the sign-in page", landing.includes("Sign in") && !landing.includes("Recent tasks"));
  const [terms, privacy, signUpHtml] = await Promise.all(["/terms", "/privacy", "/sign-up"].map(async (p) => { const r = await fetch(base + p, { redirect: "manual" }); return { status: r.status, html: await r.text() }; }));
  check("signed out, /terms and /privacy answer on the Worker, and the landing and sign-up pages link to both",
    terms.status === 200 && terms.html.includes("<h1>Terms of Service</h1>") && privacy.status === 200 && privacy.html.includes("<h1>Privacy Policy</h1>")
    && [landing, signUpHtml.html].every((h) => h.includes('href="/terms"') && h.includes('href="/privacy"')), JSON.stringify([terms.status, privacy.status, signUpHtml.status]));

  // Migration 0005 on D1: the live rows are in Overall, the other organizations are empty.
  const roll = (await cmd("GET", "/orgs/rollup")).data;
  const ov = roll.orgs?.find((o) => o.id === "overall");
  check("migration 0005 on D1: Overall, Personal, Work and Side; the live-shaped bots and tasks are in Overall",
    roll.orgs?.map((o) => o.name).join() === "Overall,Personal,Work,Side" && ov.bots_waiting === 3 && ov.tasks_done === 8
    && roll.orgs.filter((o) => o.id !== "overall").every((o) => o.bots_active + o.bots_waiting + o.tasks_done + o.facts === 0), JSON.stringify(roll));
  const old5 = (await cmd("GET", "/audit?org=overall&action=bot_created")).data;
  check("migration 0005 on D1: the old activity log is now the audit trail", Array.isArray(old5) && old5.some((r) => r.detail === "demo-tester-1"), JSON.stringify(old5));
  check("audit rows on D1 are append-only (the trigger refuses an UPDATE)", appendOnly.status !== 0 && /append-only/.test(appendOnlyText), appendOnlyText.slice(-300));
  const oldIn = (await call("POST", "/check-in", { key: legacyKey })).data;
  check("migration 0004 on D1: a bot from before groups keeps the same facts, now through its own group",
    JSON.stringify(oldIn.facts) === JSON.stringify({ business_hours: "Mon-Fri 8am-5pm" }) && (await cmd("GET", "/groups")).data.some((g) => g.id === "old-bot" && g.members.includes("old-bot")), JSON.stringify(oldIn));
  await cmd("POST", "/groups", { name: "Front desk", facts: ["business_hours"] });
  await cmd("POST", "/groups", { name: "Sales", facts: ["price_list_code"] });
  await cmd("POST", "/groups", { name: "Books", facts: ["fake_tax_code"] });
  const q = (await cmd("POST", "/bots", { name: "Quote Bot", instructions: "You follow up on quotes.", groups: ["front-desk", "sales"] })).data;
  const b = (await cmd("POST", "/bots", { name: "Books Bot", instructions: "You help with bookkeeping.", groups: ["front-desk", "books"] })).data;
  check("commander makes two bots in groups", q.bot?.id === "quote-bot" && b.bot?.id === "books-bot" && q.bot.scope.join() === "business_hours,price_list_code", JSON.stringify(q));

  const signedOut = await (await fetch(base + "/")).text();
  check("signed out, the page still shows no bot names", !signedOut.includes("Quote Bot"));
  const asBot = async (key) => (await (await fetch(base + "/", { headers: { authorization: `Bearer ${key}` } })).text()).includes("Quote Bot");

  const quoteBot = await HttpBot.enroll(call, q.enroll_code);
  const booksKey = (await call("POST", "/enroll", { body: { code: b.enroll_code } })).data.bridge_key;
  const reuse = await call("POST", "/enroll", { body: { code: q.enroll_code } });
  check("an enroll code works once", reuse.status === 401);
  check("a bridge key cannot open the board", !(await asBot(quoteBot.key)));
  check("a wrong key cannot open the board", !(await asBot("conn_c_wrong")));
  check("the commander key opens the board by header", await asBot(commanderKey));

  const wrong = await fetch(base + "/sign-in", { method: "POST", body: new URLSearchParams({ key: "conn_c_wrong" }), redirect: "manual" });
  check("sign-in with a wrong key is refused", wrong.status === 401 && !wrong.headers.get("set-cookie"));
  const good = await fetch(base + "/sign-in", { method: "POST", body: new URLSearchParams({ key: commanderKey }), redirect: "manual" });
  let cookie = (good.headers.get("set-cookie") ?? "").split(";")[0];
  check("sign-in with the commander key sets an HttpOnly cookie", good.status === 303 && /HttpOnly/i.test(good.headers.get("set-cookie") ?? "") && !cookie.includes(commanderKey));
  const withCookie = await (await fetch(base + "/", { headers: { cookie } })).text();
  check("signed in, the board shows the fleet", withCookie.includes("Quote Bot") && withCookie.includes("Books Bot"));
  const forged = await (await fetch(base + "/", { headers: { cookie: cookie.replace(/.$/, (c) => (c === "0" ? "1" : "0")) } })).text();
  check("a changed cookie is refused", !forged.includes("Quote Bot"));

  // Username and password on hosted: a setup link (once), the login set over the API, rate limit.
  const ownerPost = (path, key, body) => fetch(base + path, { method: "POST", headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined, redirect: "manual" });
  check("no key cannot mint a setup link", (await ownerPost("/owner/setup-link")).status === 401);
  const link = new URL((await (await ownerPost("/owner/setup-link", commanderKey)).json()).url).pathname;
  const pwForm = { username: "owner.test", password: "a hosted test password", password2: "a hosted test password" };
  const used = await fetch(base + link, { method: "POST", body: new URLSearchParams(pwForm), redirect: "manual" });
  const twice = await fetch(base + link, { method: "POST", body: new URLSearchParams(pwForm), redirect: "manual" });
  check("a setup link sets the login once (PBKDF2 runs in the Worker)", used.status === 303 && /SameSite=Lax/.test(used.headers.get("set-cookie") ?? "") && twice.status === 410);
  const pwSignIn = (username, password) => fetch(base + "/sign-in", { method: "POST", body: new URLSearchParams({ username, password }), redirect: "manual" });
  const pwGood = await pwSignIn("owner.test", "a hosted test password");
  const pwCookie = (pwGood.headers.get("set-cookie") ?? "").split(";")[0];
  check("a password sign-in opens the board", pwGood.status === 303 && (await (await fetch(base + "/", { headers: { cookie: pwCookie } })).text()).includes("Quote Bot"));
  check("a wrong password is refused", (await pwSignIn("owner.test", "not the password")).status === 401);
  const setDirect = await ownerPost("/owner/login", commanderKey, { username: "owner.direct", password: "set over the api 1" });
  check("the master key sets the login over the API", setDirect.status === 200 && (await pwSignIn("owner.direct", "set over the api 1")).status === 303);
  // The Database page on hosted: a password sign-in approves a suggested fact.
  const pwNow = (await pwSignIn("owner.direct", "set over the api 1")).headers.get("set-cookie")?.split(";")[0] ?? "";
  const sug = (await cmd("POST", "/facts/suggest", { name: "service_area", value: "Springfield County", source: "test" })).data;
  const dbPage = await (await fetch(base + "/database", { headers: { cookie: pwNow } })).text();
  const keyIn2 = await fetch(base + "/sign-in", { method: "POST", body: new URLSearchParams({ key: commanderKey }), redirect: "manual" });
  const keySession = (keyIn2.headers.get("set-cookie") ?? "").split(";")[0];
  const keyApprove = await fetch(base + `/database/suggestions/${sug.id}/approve`, { method: "POST", headers: { cookie: keySession }, redirect: "manual" });
  const pwApprove = await fetch(base + `/database/suggestions/${sug.id}/approve`, { method: "POST", headers: { cookie: pwNow }, redirect: "manual" });
  const factsNow = (await cmd("GET", "/data/facts")).data;
  check("Database page on D1: lists facts; a key session cannot approve, a password session can",
    dbPage.includes("service_area") && dbPage.includes("<h1>Business info</h1>") && keyApprove.status === 403 && pwApprove.status === 303 && factsNow.facts.some((f) => f.name === "service_area"));
  for (let i = 0; i < 5; i++) await pwSignIn("owner.direct", "wrong " + i);
  check("after 5 wrong passwords even the right one is refused", (await pwSignIn("owner.direct", "set over the api 1")).status === 401);
  const keyAgain = await fetch(base + "/sign-in", { method: "POST", body: new URLSearchParams({ key: commanderKey }), redirect: "manual" });
  check("a new login signs out the older key session; key sign-in still works",
    (await fetch(base + "/keys", { headers: { cookie }, redirect: "manual" })).status === 303 && keyAgain.status === 303);
  cookie = (keyAgain.headers.get("set-cookie") ?? "").split(";")[0];

  check("a wrong bridge key is refused", (await call("POST", "/check-in", { key: "conn_b_not_a_real_key" })).status === 401);
  check("no key is refused", (await call("GET", "/tasks")).status === 401);
  const bridgeAssign = await quoteBot.req("POST", "/tasks", { to: "books-bot", title: "sneaky" });
  check("a bridge key cannot assign a task", bridgeAssign.status === 403);

  // Round trip: Quote Bot over HTTP, Books Bot over MCP.
  const t1 = (await cmd("POST", "/tasks", { to: "quote-bot", title: "Follow up on the Smith quote", brief: "Draft a friendly nudge.", playbook: "quote-follow-up" })).data;
  const t2 = (await cmd("POST", "/tasks", { to: "books-bot", title: "List unpaid invoices", priority: "urgent" })).data;
  const r1 = await quoteBot.workOnce(async ({ playbook, facts }) => ({
    result: `Drafted a nudge using playbook v${playbook.version}. Hours: ${facts.business_hours}.`, proof: `draft saved; price list ${facts.price_list_code}` }));
  check("Quote Bot (HTTP) finishes its task with proof", r1?.status === "done", JSON.stringify(r1));

  const books = await mcpClient(base + "/mcp", null, booksKey);
  await books("conn_check_in");
  const claim = (await books("conn_get_next_task")).data;
  await books("conn_report_progress", { task_id: claim.task.id, claim_id: claim.claim_id, note: "Reading the ledger." });
  const r2 = (await books("conn_report_result", { task_id: claim.task.id, claim_id: claim.claim_id,
    result: "3 unpaid invoices (fake data).", proof: `checked with tax code ${claim.facts.fake_tax_code}` })).data;
  const peek = await books("conn_get_fact", { name: "price_list_code" });
  const mcpAssign = await books("conn_assign_task", { to: "quote-bot", title: "sneaky" });
  await books.client.close();
  check("Books Bot (MCP) finishes its task with proof", r2?.status === "done", JSON.stringify(r2));
  check("Books Bot cannot read Quote Bot's fact", peek.refused);
  check("a bridge key cannot assign over MCP", mcpAssign.refused);
  const back1 = (await cmd("GET", `/tasks/${t1.id}`)).data, back2 = (await cmd("GET", `/tasks/${t2.id}`)).data;
  check("the commander reads both results back", back1.status === "done" && back1.progress[0]?.note === "Started." && back2.progress[0]?.note === "Reading the ledger.");

  // Groups on D1: remove a bot from a group, delete refused with members, MCP group tools.
  const g = await mcpClient(base + "/mcp", null, commanderKey);
  await g("conn_bot_set_groups", { bot_id: "quote-bot", groups: ["front-desk"] });
  check("out of a group on D1: the fact is refused on the next request", (await quoteBot.req("GET", "/facts/price_list_code")).status === 403);
  await g("conn_bot_set_groups", { bot_id: "quote-bot", groups: ["front-desk", "sales"] });
  const delRefused = await g("conn_group_delete", { group_id: "sales" });
  const glist = (await g("conn_groups_list")).data;
  const sum = (await g("conn_db_summary")).data.counts;
  await g.client.close();
  check("MCP groups on D1: a group with bots is not deleted; list and summary work",
    delRefused.refused && glist.find((x) => x.id === "sales")?.members.includes("quote-bot") && sum.groups === 4 && sum.facts === 4, JSON.stringify(sum));
  check("back in the group, the fact is there again", (await quoteBot.req("GET", "/facts/price_list_code")).data.value === "PRICE-DEMO-1");

  // Concurrent claims: 20 tasks, 30 claims at once on the same bridge key. Each task goes out once.
  const ids = [];
  for (let i = 0; i < 20; i++) ids.push((await cmd("POST", "/tasks", { to: "quote-bot", title: `Batch task ${i}` })).data.id);
  const claims = await Promise.all(Array.from({ length: 30 }, () => quoteBot.claim()));
  const got = claims.map((c) => c.data.task?.id).filter(Boolean);
  check("30 claims at once: 20 tasks handed out, each once", got.length === 20 && new Set(got).size === 20 && got.every((id) => ids.includes(id)),
    `got ${got.length}, unique ${new Set(got).size}, statuses ${claims.map((c) => c.status).join(",")}`);
  const nulls = claims.filter((c) => c.status === 200 && c.data.task === null).length;
  check("the other 10 claims get no task", nulls === 10);

  // Check-in interval on D1: default 5, changed over HTTP, given to the bot.
  const every = (await cmd("PATCH", "/bots/books-bot", { check_in_every_minutes: 30 })).data.check_in_every_minutes;
  check("check-in interval on D1: default 5, changed to 30, the bot sees it", q.bot.check_in_every_minutes === 5 && every === 30
    && (await call("POST", "/check-in", { key: booksKey })).data.check_in_every_minutes === 30);
  // The silent check waits about 3 intervals. To see the cron flag bots in this short run, the test
  // sets the interval to 0 straight in local D1 (the app never allows below 1), so the 9-second floor rules.
  wrangler(["d1", "execute", "DB", "--local", "--persist-to", state, "--command", "UPDATE bots SET check_every = 0"]);

  // Cron: wait past the silent time with no calls, fire the scheduled event, read the log.
  await sleep(SILENT_MINUTES * 60_000 + 2_000);
  const sched = await fetch(base + "/__scheduled?cron=*+*+*+*+*");
  await sleep(1_000);
  const log = (await cmd("GET", "/log?limit=500")).data;
  const silentFlags = log.filter((e) => e.actor === "system" && e.action === "bot_silent").map((e) => e.detail);
  const released = log.filter((e) => e.action === "task_released").length;
  check("the cron trigger flags silent bots", sched.ok && silentFlags.includes("quote-bot") && silentFlags.includes("books-bot"), JSON.stringify(silentFlags));
  check("the cron trigger puts a silent bot's tasks back in the queue", released === 20, `released ${released}`);
  check("the log never holds a key", !JSON.stringify(log).includes(commanderKey) && !JSON.stringify(log).includes(quoteBot.key));

  // The board, on the hosted build: refused without a key, built over MCP, rendered signed in.
  const liveOut = await fetch(base + "/board/live");
  check("the board without a key is refused", liveOut.status === 401 && !(await liveOut.text()).includes("Quote Bot"));
  const liveBot = await fetch(base + "/board/live", { headers: { authorization: `Bearer ${quoteBot.key}` } });
  check("a bridge key cannot see the board", liveBot.status === 401);
  const boss = await mcpClient(base + "/mcp", null, commanderKey);
  const added = (await boss("conn_dashboard_add_widget", { kind: "dial", title: "Hosted review dial", config: { metric: "results_to_review", alarm: 5 } })).data;
  const badW = await boss("conn_dashboard_add_widget", { kind: "pie" });
  const listed = (await boss("conn_dashboard_list")).data.widgets;
  await boss.client.close();
  check("MCP builds the board on D1 (default board plus one dial; a bad widget refused)", listed.length === 11 && listed.some((w) => w.id === added.id) && badW.refused, JSON.stringify(listed.length));
  const boardHtml = await (await fetch(base + "/", { headers: { cookie } })).text();
  check("signed in, the board shows dials, gears and the new widget", boardHtml.includes("Hosted review dial") && boardHtml.includes('class="dial"') && boardHtml.includes("w-gear"));

  // Rotation on hosted: the app owns the master key now. The secret is only the setup key.
  const rot = await fetch(base + "/keys/master/rotate", { method: "POST", headers: { cookie }, body: new URLSearchParams({ next: "welcome" }), redirect: "manual" });
  const rotHtml = await rot.text();
  const master = /<code class="key" id="master-key">([^<]+)<\/code>/.exec(rotHtml)?.[1] ?? "";
  const newCookie = (rot.headers.get("set-cookie") ?? "").split(";")[0];
  check("rotation shows a new master key once", rot.status === 200 && /^conn_c_/.test(master) && master !== commanderKey);
  check("after rotation the setup key is dead and the master key works",
    (await cmd("GET", "/tasks")).status === 401 && (await call("GET", "/tasks", { key: master })).status === 200);
  const oldSession = await fetch(base + "/keys", { headers: { cookie }, redirect: "manual" });
  const newSession = await fetch(base + "/keys", { headers: { cookie: newCookie }, redirect: "manual" });
  const keysHtml = await newSession.text();
  check("rotation signs out old sessions; the rotating browser stays in and never sees the key again",
    oldSession.status === 303 && newSession.status === 200 && !keysHtml.includes(master));
  // Bot keys from the web app on hosted.
  const madeBot = await (await fetch(base + "/keys/bots", { method: "POST", headers: { cookie: newCookie }, body: new URLSearchParams({ name: "Web Bot" }) })).text();
  const webCode = /<code class="key" id="code">([A-Z0-9-]+)<\/code>/.exec(madeBot)?.[1];
  const webKey = (await call("POST", "/enroll", { body: { code: webCode } })).data.bridge_key;
  const before = (await call("POST", "/check-in", { key: webKey })).status;
  await fetch(base + "/keys/bots/web-bot/revoke", { method: "POST", headers: { cookie: newCookie }, redirect: "manual" });
  // Organizations on D1: a Work bridge key never reaches Side; the master key picks by header.
  const workCmd = (m, p, body) => call(m, p, { key: master, headers: { "x-conn-org": "work" }, body });
  const sideCmd = (m, p, body) => call(m, p, { key: master, headers: { "x-conn-org": "side" }, body });
  await sideCmd("POST", "/groups", { name: "Desk", facts: ["business_hours"] });
  const sideTask = (await sideCmd("POST", "/bots", { name: "Worker" }), await sideCmd("POST", "/tasks", { to: "worker", title: "Side only" })).data;
  const kMade = (await workCmd("POST", "/bots", { name: "Worker" })).data;
  const kKey = (await call("POST", "/enroll", { body: { code: kMade.enroll_code } })).data.bridge_key;
  const kTasks = (await call("GET", "/tasks", { key: kKey })).data;
  const kPeek = await call("GET", `/tasks/${sideTask.id}`, { key: kKey });
  const kCross = await call("GET", "/tasks", { key: kKey, headers: { "x-conn-org": "side" } });
  const kClaim = (await call("POST", "/tasks/claim", { key: kKey })).data;
  check("orgs on D1: a Work bot sees no Side task, by id, by header or by claim",
    Array.isArray(kTasks) && kTasks.length === 0 && kPeek.status === 404 && kCross.status === 403 && kClaim.task === null, JSON.stringify({ kTasks, p: kPeek.status, c: kCross.status, kClaim }));
  const kAudit = (await call("GET", "/audit?org=work", { key: master })).data;
  check("orgs on D1: the audit trail records who, where and when, with no key in it",
    kAudit.some((r) => r.action === "bot_created" && r.actor === "master key" && r.via === "http" && r.org_id === "work") && kAudit.some((r) => r.action === "enrolled" && r.actor === "bot:worker")
    && !JSON.stringify(kAudit).includes(kKey) && !JSON.stringify(kAudit).includes(master), JSON.stringify(kAudit).slice(0, 400));
  // Files on D1: a 1.2 MB file goes in 3 chunks and comes back whole; too big is refused with its size.
  const fTask = (await workCmd("POST", "/tasks", { to: "worker", title: "Lead sheet" })).data;
  const fClaim = (await call("POST", "/tasks/claim", { key: kKey })).data;
  const bigCsv = Buffer.alloc(1_200_000, 66).toString("base64");
  const fRes = await call("POST", `/tasks/${fTask.id}/result`, { key: kKey, body: { claim_id: fClaim.claim_id, result: "sheet", proof: "attached",
    files: [{ name: "leads.csv", mime: "text/csv", content_base64: bigCsv }], table: { columns: ["A", "B"], rows: [[1, 2]] } } });
  const fBack = (await workCmd("GET", `/tasks/${fTask.id}`)).data;
  const fRow = (await call("GET", "/audit?org=work&action=file_uploaded", { key: master })).data;
  check("files on D1: a 1.2 MB CSV and a table are stored in Work and audited",
    fRes.status === 200 && fBack.attachments?.[0]?.size === 1_200_000 && fBack.table?.rows?.length === 1 && fRow[0]?.after?.size === 1_200_000, JSON.stringify({ s: fRes.status, d: fRes.data }).slice(0, 300));
  const fTask2 = (await workCmd("POST", "/tasks", { to: "worker", title: "Too big" })).data;
  const fClaim2 = (await call("POST", "/tasks/claim", { key: kKey })).data;
  const fBig = await call("POST", `/tasks/${fTask2.id}/result`, { key: kKey, body: { claim_id: fClaim2.claim_id, result: "x", files: [{ name: "huge.csv", content_base64: Buffer.alloc(1_600_000, 66).toString("base64") }] } });
  check("files on D1: a 1.6 MB file is refused with its size and the limit", fBig.status === 413 && /1\.6 MB.*1\.5 MB/.test(fBig.data.error ?? ""), JSON.stringify(fBig.data));
  const dlPage = await fetch(base + `/task/${fTask.id}/files/${fBack.attachments?.[0]?.id}`, { headers: { cookie: newCookie }, redirect: "manual" });
  const swap = await fetch(base + "/org", { method: "POST", headers: { cookie: newCookie, origin: base }, body: new URLSearchParams({ org: "work", next: "/" }), redirect: "manual" });
  const dl = await fetch(base + `/task/${fTask.id}/files/${fBack.attachments?.[0]?.id}`, { headers: { cookie: newCookie }, redirect: "manual" });
  const dlBytes = dl.status === 200 ? (await dl.arrayBuffer()).byteLength : 0;
  check("files on D1: the owner downloads the whole file, only in its organization", dlPage.status !== 200 && swap.status === 303 && dlBytes === 1_200_000, `${dlPage.status} ${swap.status} ${dl.status} ${dlBytes}`);
  check("a bot key made in the web app works, and revoke cuts it off", before === 200 && (await call("POST", "/check-in", { key: webKey })).status === 401);

  // Migration 0007 on D1: archive and delete a bot, the roadmap with votes, feedback, product data.
  const mk = (m, p, body) => call(m, p, { key: master, body });
  const inOv = (m, p, body) => call(m, p, { key: master, headers: { "x-conn-org": "overall" }, body }); // web-bot is in Overall
  const arch = await inOv("POST", "/bots/web-bot/archive");
  const delWrong = await inOv("POST", "/bots/web-bot/delete", { confirm: "web bot" });
  const del = await inOv("POST", "/bots/web-bot/delete", { confirm: "Web Bot" });
  const gone = !(await inOv("GET", "/bots")).data.some((x) => x.id === "web-bot");
  check("0007 on D1: archive, then delete with the name typed; the bot row goes, the audit stays",
    arch.data?.status === "archived" && delWrong.status === 400 && del.data?.deleted === true && gone
    && (await mk("GET", "/audit?action=bot_created")).data.some((r) => r.detail === "web-bot"), JSON.stringify({ a: arch.data, d: del.data }));
  const vote = (await mk("POST", "/roadmap/usage-caps/vote", {})).data;
  const rmap = (await mk("GET", "/roadmap")).data;
  check("0007 on D1: the roadmap has Live, Built, Next and Later, and one vote counts once",
    rmap.columns?.map((x) => x.id).join() === "live,built,next,later" && vote.votes === 1 && (await mk("POST", "/roadmap/usage-caps/vote", { vote: true })).data.votes === 1, JSON.stringify(vote));
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(900_000, 7)]);
  const fd = new FormData(); fd.set("kind", "bug"); fd.set("text", "Hosted feedback test."); fd.set("rating", "3");
  fd.set("screenshot", new File([png], "shot.png", { type: "image/png" }));
  await fetch(base + "/data-choice", { method: "POST", headers: { cookie: newCookie, origin: base }, body: new URLSearchParams({ choice: "on" }), redirect: "manual" });
  const fbRes = await fetch(base + "/feedback", { method: "POST", headers: { cookie: newCookie, origin: base }, body: fd });
  const fbList = (await mk("GET", "/feedback")).data;
  const shotRes = fbList[0]?.screenshot ? await fetch(base + `/feedback/${fbList[0].id}/screenshot/${fbList[0].screenshot.id}`, { headers: { cookie: newCookie } }) : null;
  const shotBytes = shotRes?.status === 200 ? (await shotRes.arrayBuffer()).byteLength : 0;
  check("0007 on D1: feedback from the page with a 0.9 MB screenshot, status new, the screenshot comes back whole",
    fbRes.status === 200 && fbList[0]?.status === "new" && fbList[0]?.rating === 3 && shotBytes === png.length, `${fbRes.status} ${JSON.stringify(fbList[0])} ${shotBytes}`);
  await fetch(base + `/task/${fTask.id}`, { headers: { cookie: newCookie } });
  const pd = await (await fetch(base + "/product-data", { headers: { cookie: newCookie } })).text();
  check("0007 on D1: product data on counts page patterns and actions only, shown on What we collect",
    pd.includes("/task/:id") && pd.includes("feedback_submitted") && !pd.includes("Hosted feedback test") && !pd.includes(`/task/${fTask.id}<`), pd.slice(0, 200));

  // Moving a bot between organizations on D1 : it goes, its done work stays, its key works in the new one.
  const mv = await workCmd("PATCH", "/bots/worker", { org: "personal" });
  const inPersonal = await call("GET", "/bots", { key: master, headers: { "x-conn-org": "personal" } });
  check("bot move on D1: the bot goes to Personal, done tasks stay in Work, its key still checks in",
    mv.data?.to === "personal" && inPersonal.data.some((b) => b.id === "worker") && (await workCmd("GET", `/tasks/${fTask.id}`)).data?.status === "done"
    && (await call("POST", "/check-in", { key: kKey })).status === 200, JSON.stringify(mv.data));
  // Migration 0008 on D1: accounts, invite-only sign-up, the cap, and a second account that sees nothing of #1.
  const inv = (await mk("POST", "/admin/invites", { max_uses: 3 })).data;
  const signUpD1 = (username, code) => fetch(base + "/sign-up", { method: "POST", headers: { origin: base, "cf-connecting-ip": "198.51.100.7" },
    body: new URLSearchParams({ username, email: `${username}@example.org`, password: "a d1 test password", password2: "a d1 test password", code }), redirect: "manual" });
  const su = await signUpD1("second.d1", inv.code ?? "");
  const bCookie = (su.headers.get("set-cookie") ?? "").split(";")[0];
  check("0008 on D1: an invite code makes a second account, which lands on its master key screen", su.status === 303 && su.headers.get("location") === "/welcome" && !!bCookie, String(su.status));
  // rotation signs out the sign-up session: keep the cookie the rotating browser was given
  const bRot = await fetch(base + "/keys/master/rotate", { method: "POST", headers: { cookie: bCookie, origin: base }, body: new URLSearchParams({ next: "welcome" }) });
  const bCookie2 = (bRot.headers.get("set-cookie") ?? "").split(";")[0] || bCookie;
  const bShown = await bRot.text();
  const bKey = /id="master-key">(conn_c_[A-Za-z0-9_-]+)</.exec(bShown)?.[1];
  const bc = (m, p, body, headers = {}) => call(m, p, { key: bKey, body, headers });
  const bBots = (await bc("GET", "/bots")).data, bTasks = (await bc("GET", "/tasks")).data, bOrgs = (await bc("GET", "/orgs")).data;
  const bOverall = await bc("GET", "/bots", undefined, { "x-conn-org": "overall" });
  const bTask = await bc("GET", `/tasks/${fTask.id}`);
  const bBoard = await (await fetch(base + "/", { headers: { cookie: bCookie } })).text();
  check("0008 on D1: the second account sees none of account #1's bots, tasks, organizations or board",
    !!bKey && Array.isArray(bBots) && bBots.length === 0 && bTasks.length === 0 && bOrgs.length === 1 && bOrgs[0].name === "Main"
    && bOverall.status === 404 && bTask.status === 404 && !bBoard.includes("Quote Bot") && (await bc("GET", "/admin/accounts")).status === 403,
    JSON.stringify({ bBots, bOrgs, s: bOverall.status, t: bTask.status }));
  const full = await signUpD1("third.d1", inv.code ?? "");
  const accts = (await mk("GET", "/admin/accounts")).data;
  check("0008 on D1: the cap (2) stops a third account; the admin sees both accounts by count; #1 keeps its data",
    full.status === 403 && accts.length === 2 && accts[0].id === "owner" && accts[0].tasks >= 8 && accts[1].bots === 0
    && (await mk("GET", "/orgs/rollup")).data.orgs?.find((o) => o.id === "overall")?.tasks_done >= 8, JSON.stringify(accts));
  // Data sources on D1: a key is stored sealed, granted to a group, and a bot calls through Conn.
  // The host cannot resolve (.invalid), so the call reaches the network step and comes back as unreachable.
  const dsCmd = (m, p, body) => call(m, p, { key: master, body }); // the owner's master key (rotated above)
  const ds = await dsCmd("POST", "/sources", { name: "quotes-api", base_url: "https://quotes.example.invalid/v1", auth_style: "bearer", secret: "sk-d1-SECRET-7777" });
  check("data sources on D1: the key is stored, and only its last 4 characters come back",
    ds.status === 200 && ds.data.key_ends_in === "7777" && !JSON.stringify(ds.data).includes("sk-d1-SECRET"), JSON.stringify(ds.data).slice(0, 200));
  const dsGroup = await dsCmd("POST", "/groups", { name: "Quoting D1", facts: [] });
  const dsBot = (await dsCmd("POST", "/bots", { name: "Source Bot", instructions: "Calls the quotes API." })).data;
  const sourceBot = await HttpBot.enroll(call, dsBot.enroll_code);
  await dsCmd("PUT", "/bots/source-bot/groups", { groups: [dsGroup.data.id] });
  const noGrant = await sourceBot.req("POST", "/sources/quotes-api/call", { method: "GET", path: "/orders" });
  check("data sources on D1: a bot outside a granted group is refused", noGrant.status === 403, JSON.stringify(noGrant.data));
  await dsCmd("POST", "/sources/quotes-api/grant", { group: dsGroup.data.id, level: "read" });
  const called = await sourceBot.req("POST", "/sources/quotes-api/call", { method: "GET", path: "/orders", query: { limit: 3 } });
  check("data sources on D1: a granted bot's call is made through Conn and fails as unreachable (502 or 504), no key in the answer",
    [502, 504].includes(called.status) && !JSON.stringify(called.data).includes("sk-d1-SECRET"), JSON.stringify(called.data));
  const failedRows = (await dsCmd("GET", "/audit?action=source_failed")).data;
  check("data sources on D1: the failed call is in the audit trail with the bot, source and path, and no key",
    Array.isArray(failedRows) && failedRows.some((r) => r.actor === "bot:source-bot" && r.target === "source:quotes-api" && r.after?.path === "/orders")
    && !JSON.stringify(failedRows).includes("sk-d1-SECRET"), JSON.stringify(failedRows).slice(0, 300));
  const mineD1 = await sourceBot.req("GET", "/sources");
  check("data sources on D1: a bot lists only its own sources and its access, with no part of a key",
    mineD1.status === 200 && mineD1.data.sources?.length === 1 && mineD1.data.sources[0].access === "read" && !JSON.stringify(mineD1.data).includes("7777"), JSON.stringify(mineD1.data));
  const bSources = await bc("GET", "/sources");
  const bTries = [await bc("POST", "/sources/quotes-api/rotate", { secret: "sk-b-SECRET-0000" }), await bc("DELETE", "/sources/quotes-api"),
    await bc("POST", "/sources/quotes-api/grant", { group: dsGroup.data.id, level: "update" }), await bc("GET", "/sources", undefined, { "x-conn-org": "overall" })];
  check("data sources on D1: the second account sees none of account #1 sources and cannot change them",
    bSources.status === 200 && bSources.data.sources.length === 0 && bTries.slice(0, 3).every((r) => r.status === 404) && bTries[3].status >= 400
    && !JSON.stringify(bTries.map((r) => r.data)).includes("quotes.example.invalid"), JSON.stringify(bTries.map((r) => r.status)));
  // The sources above sit in the current organization (Work, switched to earlier); acting in Side, the owner cannot reach them.
  const workTry = await call("POST", "/sources/quotes-api/rotate", { key: master, body: { secret: "sk-side-SECRET-0000" }, headers: { "x-conn-org": "side" } });
  check("data sources on D1: the owner acting in another organization cannot rotate this one", workTry.status === 404, String(workTry.status));
  check("data sources on D1: rotating a key and deleting a source work",
    (await dsCmd("POST", "/sources/quotes-api/rotate", { secret: "sk-d1-SECRET-8888" })).data.key_ends_in === "8888"
    && (await dsCmd("DELETE", "/sources/quotes-api")).status === 200 && (await dsCmd("GET", "/sources")).data.sources.length === 0);
  // Migration 0009 on D1: an approval rule holds a result for the owner, the kind is kept, an account's rules stay its own,
  // and the account delete locks the second account from its web pages and its key.
  const rule = (await mk("POST", "/rules", { kind: "money", action: "needs_owner" })).data;
  const dBot = (await mk("POST", "/bots", { name: "Money Bot", instructions: "" })).data;
  const dHand = await HttpBot.enroll(call, dBot.enroll_code);
  const dTask = (await mk("POST", "/tasks", { to: dBot.bot.id, title: "Send the invoice", kind: "money" })).data;
  const dClaim = (await dHand.req("POST", "/tasks/claim")).data;
  const dRes = await dHand.req("POST", `/tasks/${dTask.id}/result`, { claim_id: dClaim.claim_id, result: "sent", proof: "checked" });
  check("0009 on D1: a needs_owner rule holds a result with proof for the owner, and the kind is kept",
    rule.id > 0 && dRes.data.status === "needs_review" && (await mk("GET", `/tasks/${dTask.id}`)).data.kind === "money", JSON.stringify(dRes.data));
  await bc("POST", "/rules", { kind: "money", action: "auto_ok" });
  check("0009 on D1: the second account's rule stays its own; the owner's list is unchanged",
    (await mk("GET", "/rules")).data.length === 1 && (await bc("GET", "/rules")).data.length === 1 && (await mk("GET", "/rules")).data[0].action === "needs_owner");
  const lock = await fetch(base + "/account/delete", { method: "POST", headers: { cookie: bCookie2, origin: base }, body: new URLSearchParams({ confirm: "second.d1" }), redirect: "manual" });
  check("0009 on D1: deleting the second account locks it: its key and its pages stop", lock.status === 303 && (await bc("GET", "/rules")).status === 423
    && (await fetch(base + "/rules", { headers: { cookie: bCookie2 }, redirect: "manual" })).headers.get("location") === "/account");
  await fetch(base + "/account/delete/cancel", { method: "POST", headers: { cookie: bCookie2, origin: base }, redirect: "manual" });
  check("0009 on D1: cancelling the deletion brings the second account back", (await bc("GET", "/rules")).status === 200);
  const feed = (await bc("POST", "/feedback", { kind: "idea", text: "from the second" })).data;
  const ownerCookie = (await fetch(base + "/sign-in", { method: "POST", body: new URLSearchParams({ key: master }), redirect: "manual" })).headers.get("set-cookie").split(";")[0];
  const admin = await fetch(base + "/feedback-admin", { headers: { cookie: ownerCookie }, redirect: "manual" });
  check("0009 on D1: the feedback admin lists the second account's feedback for account #1 only",
    feed.id > 0 && admin.status === 200 && (await admin.text()).includes("second.d1") && (await fetch(base + "/feedback-admin", { headers: { cookie: bCookie2 }, redirect: "manual" })).status === 403);

  // The purge on D1: the second account asks again, its grace is set to have run out straight in local D1,
  // the cron fires, and every row of the account goes in one batch. One tombstone stays in account #1's trail,
  // and the audit trail is closed again (a delete of account #1's rows is still refused).
  const d1 = (sql) => {
    const r = spawnSync(process.execPath, [WRANGLER, "d1", "execute", "DB", "--local", "--persist-to", state, "--json", "--command", sql], { cwd: CF_DIR, env, encoding: "utf8" });
    const out = r.stdout ?? "";
    try { return { ok: r.status === 0, rows: JSON.parse(out.slice(out.indexOf("[")))[0]?.results ?? [], text: out + r.stderr }; }
    catch { return { ok: false, rows: [], text: out + r.stderr }; }
  };
  const bId = accts[1].id;
  const pBot = (await bc("POST", "/bots", { name: "Leaving Bot", instructions: "" })).data;
  await bc("POST", "/rules", { kind: "lead", action: "needs_owner" });
  // Rows from migrations 0010 to 0012 too: a lock, a usage row, a data source and its grant.
  const pHand = await HttpBot.enroll(call, pBot.enroll_code);
  const pLock = (await pHand.req("POST", "/locks/take", { name: "doc:leaving", minutes: 5 })).data;
  await bc("POST", "/tasks", { to: pBot.bot.id, title: "Use it once" });
  const pClaim = (await pHand.req("POST", "/tasks/claim")).data;
  await pHand.req("POST", `/tasks/${pClaim.task?.id}/result`, { claim_id: pClaim.claim_id, result: "ok", proof: "p", spend_usd: 0.25 });
  const pGroup = (await bc("POST", "/groups", { name: "Leaving Group", facts: [] })).data;
  const pSource = await bc("POST", "/sources", { name: "leaving-api", base_url: "https://leaving.example.invalid/v1", auth_style: "bearer", secret: ["sk", "leaving", "SECRET", "1234"].join("-") });
  await bc("POST", "/sources/leaving-api/grant", { group: pGroup.id, level: "read" });
  const leavingOrgs = d1(`SELECT id FROM orgs WHERE owner = '${bId}'`).rows.map((r) => `'${r.id}'`).join(", ") || "''";
  const newRows = (sql) => Number(d1(sql).rows[0]?.n ?? -1);
  const before0010 = newRows(`SELECT (SELECT COUNT(*) FROM locks WHERE org_id IN (${leavingOrgs})) + (SELECT COUNT(*) FROM bot_usage WHERE org_id IN (${leavingOrgs}))
    + (SELECT COUNT(*) FROM data_sources WHERE org_id IN (${leavingOrgs})) + (SELECT COUNT(*) FROM source_grants WHERE org_id IN (${leavingOrgs})) AS n`);
  const relock = await fetch(base + "/account/delete", { method: "POST", headers: { cookie: bCookie2, origin: base }, body: new URLSearchParams({ confirm: "second.d1" }), redirect: "manual" });
  d1(`UPDATE accounts SET delete_at = 1 WHERE id = '${bId}'`);
  await fetch(base + "/__scheduled?cron=*+*+*+*+*");
  await sleep(1_500);
  const n = (sql) => Number(d1(sql).rows[0]?.n ?? -1);
  const left = n(`SELECT (SELECT COUNT(*) FROM accounts WHERE id = '${bId}') + (SELECT COUNT(*) FROM audit WHERE account_id = '${bId}')
    + (SELECT COUNT(*) FROM orgs WHERE owner = '${bId}') + (SELECT COUNT(*) FROM logins WHERE id = '${bId}') + (SELECT COUNT(*) FROM feedback WHERE owner = '${bId}')
    + (SELECT COUNT(*) FROM approval_rules WHERE account_id = '${bId}') + (SELECT COUNT(*) FROM bots WHERE id = '${pBot.bot?.id}') + (SELECT COUNT(*) FROM audit_purges) AS n`);
  const after0010 = newRows(`SELECT (SELECT COUNT(*) FROM locks WHERE org_id IN (${leavingOrgs})) + (SELECT COUNT(*) FROM bot_usage WHERE org_id IN (${leavingOrgs}))
    + (SELECT COUNT(*) FROM data_sources WHERE org_id IN (${leavingOrgs})) + (SELECT COUNT(*) FROM source_grants WHERE org_id IN (${leavingOrgs})) AS n`);
  check("roadmap on D1: the purge also removes the account's locks, usage rows, data sources and grants",
    pLock.ok === true && pSource.status === 200 && before0010 >= 4 && after0010 === 0, JSON.stringify({ lock: pLock.ok, source: pSource.status, before0010, after0010 }));
  const tomb = n(`SELECT COUNT(*) AS n FROM audit WHERE account_id = 'owner' AND action = 'account_purged' AND target = 'account:${bId}'`);
  const stillClosed = d1("DELETE FROM audit WHERE account_id = 'owner'");
  check("0009 on D1: the cron purges a locked account after its grace: no row left, one tombstone, the trail closed again",
    relock.status === 303 && left === 0 && tomb === 1 && !stillClosed.ok && /append-only/.test(stillClosed.text) && (await bc("GET", "/rules")).status === 401,
    JSON.stringify({ relock: relock.status, left, tomb, closed: !stillClosed.ok }));
  // Migration 0010 on D1: resource locks and task chains, inside Work. Each bot gets its own key, as in live use.
  const mkWorkBot = async (name) => { const m = (await workCmd("POST", "/bots", { name })).data; return (await call("POST", "/enroll", { body: { code: m.enroll_code } })).data.bridge_key; };
  const lockA = await mkWorkBot("Lock A"), lockB = await mkWorkBot("Lock B");
  const lkA = (await call("POST", "/locks/take", { key: lockA, body: { name: "doc:d1", minutes: 5 } })).data;
  const lkB = (await call("POST", "/locks/take", { key: lockB, body: { name: "doc:d1", minutes: 5 } })).data;
  const seenByB = (await call("GET", "/locks", { key: lockB })).data.locks ?? [];
  const relA = (await call("POST", "/locks/release", { key: lockA, body: { name: "doc:d1" } })).data;
  const lkB2 = (await call("POST", "/locks/take", { key: lockB, body: { name: "doc:d1" } })).data;
  check("0010 on D1: a lock is taken once, the other Work bot is told the holder, release frees it",
    lkA.ok === true && lkB.ok === false && lkB.holder === "lock-a" && seenByB.some((l) => l.name === "doc:d1" && l.holder === "lock-a")
    && relA.released === true && lkB2.ok === true, JSON.stringify({ lkA, lkB, relA, lkB2 }));
  const chainA = await mkWorkBot("Chain A"), chainB = await mkWorkBot("Chain B");
  const ch = await workCmd("POST", "/chains", { steps: [{ to: "chain-a", title: "D1 step one", brief: "one" }, { to: "chain-b", title: "D1 step two", brief: "two: {{result}}" }] });
  const cA = (await call("POST", "/tasks/claim", { key: chainA })).data;
  const doneA = await call("POST", `/tasks/${ch.data.id}/result`, { key: chainA, body: { claim_id: cA.claim_id, result: "D1 OUT", proof: "p" } });
  const cB = (await call("POST", "/tasks/claim", { key: chainB })).data;
  check("0010 on D1: step one accepted makes step two for its bot, with the result in the brief; the owner sees step 2 of 2",
    ch.status === 200 && ch.data.chain?.of === 2 && doneA.data.status === "done" && cB.task?.title === "D1 step two"
    && cB.task.brief.includes("two: D1 OUT") && cB.task.chain?.step === 2 && (await workCmd("GET", `/tasks/${ch.data.id}`)).data.chain?.of === 2,
    JSON.stringify({ ch: ch.data, doneA: doneA.data, cB }));
  const rn = (await call("POST", "/locks/take", { key: lockA, body: { name: "doc:d1-renew", minutes: 2 } })).data;
  const rn2 = (await call("POST", "/locks/renew", { key: lockA, body: { name: "doc:d1-renew", minutes: 30 } })).data;
  const ch2 = (await workCmd("POST", "/chains", { steps: [{ to: "chain-a", title: "D1 cancel me" }, { to: "chain-b", title: "D1 never" }] })).data;
  const cx = (await workCmd("POST", `/tasks/${ch2.id}/cancel`)).data;
  const workLog = (await workCmd("GET", "/log?limit=1000")).data ?? [];
  check("0010 on D1: a renewal is audited; a cancelled step stops its chain with a flag",
    rn.ok && rn2.ok && rn2.expires_at > rn.expires_at && workLog.some((e) => e.action === "lock_renewed") && cx.chain?.flag === "cancelled"
    && workLog.some((e) => e.action === "chain_stopped"), JSON.stringify({ rn, rn2, cx }));
  const inOverall = (p) => call("GET", p, { key: master, headers: { "x-conn-org": "overall" } });
  check("0010 on D1: Overall sees none of Work's chain or locks",
    (await inOverall(`/tasks/${ch.data.id}`)).status === 404 && !((await inOverall("/locks")).data.locks ?? []).some((l) => l.name === "doc:d1"));
  // Usage caps on D1: caps per bot per UTC day, the claim that hits the cap, reported spend, the rules version on check-in.
  const capMade = (await mk("POST", "/bots", { name: "Cap Bot", instructions: "Count the work." })).data;
  const capBot = await HttpBot.enroll(call, capMade.enroll_code);
  const capSet = await mk("PATCH", "/bots/cap-bot/caps", { daily_task_cap: 1, daily_spend_usd: 5 });
  await mk("POST", "/tasks", { to: "cap-bot", title: "Cap one", brief: "b" });
  await mk("POST", "/tasks", { to: "cap-bot", title: "Cap two", brief: "b" });
  const capFirst = await capBot.claim();
  const capDone = await capBot.req("POST", `/tasks/${capFirst.data.task?.id}/result`, { claim_id: capFirst.data.claim_id, result: "x", proof: "y", spend_usd: 1.5, tokens: 300 });
  const capRefused = await capBot.claim();
  const capSpend = (await mk("GET", "/spend")).data;
  const capCheck = (await capBot.checkIn()).data;
  check("usage caps on D1: the cap stops the second claim (cap reached, reset time); reported spend counts; rules version on check-in",
    capSet.status === 200 && capFirst.status === 200 && capDone.status === 200 && capRefused.status === 429 && /cap reached/.test(capRefused.data.error ?? "")
    && /T00:00:00\.000Z$/.test(capRefused.data.resets_at ?? "") && capSpend.org.today.spend_usd === 1.5 && capSpend.reported_by === "reported by the bot"
    && /^[0-9a-f]{16}$/.test(capCheck.rules_version ?? ""), JSON.stringify({ s: capSet.status, r: capRefused.data, sp: capSpend.org }));
  // Migration 0013 on D1: the report form stores the lead. No RESEND_API_KEY here, so today's words: "We will email the report."
  const land = await (await fetch(base + "/")).text();
  const reportReq = (email, extra = {}) => fetch(base + "/request", { method: "POST", headers: { origin: base, "cf-connecting-ip": "198.51.100.44" },
    body: new URLSearchParams({ kind: "report_request", email, ...extra }) });
  const lr1 = await reportReq("Lead.One@example.org", { updates: "1" });
  const lr1Text = await lr1.text();
  await reportReq("lead.one@example.org");
  await reportReq("lead.two@example.org");
  const leadRows = d1("SELECT email, opted_in, sent_at, ip_hash FROM report_leads ORDER BY id").rows;
  check("0013 on D1: the report form has the unticked opt-in box; a request stores one lead per email, opted in only if ticked, the address hashed",
    /<input type="checkbox" name="updates" value="1">/.test(land) && land.includes("No list unless you tick the box") && lr1.status === 200 && lr1Text.includes("We will email the report")
    && leadRows.length === 2 && leadRows[0].email === "lead.one@example.org" && leadRows[0].opted_in === 1 && leadRows[0].sent_at === null && leadRows[1].opted_in === 0
    && /^[0-9a-f]{64}$/.test(leadRows[0].ip_hash ?? "") && !String(leadRows[0].ip_hash).includes("198.51"), JSON.stringify({ s: lr1.status, rows: leadRows.map((r) => ({ ...r, ip_hash: !!r.ip_hash })) }));
  const leadAdmin = await (await fetch(base + "/admin", { headers: { cookie: newCookie } })).text();
  const leadCsv = await fetch(base + "/admin/leads.csv", { headers: { cookie: newCookie } });
  const leadCsvText = await leadCsv.text();
  const leadOut = await fetch(base + "/admin/leads.csv", { redirect: "manual" });
  check("0013 on D1: account #1's admin page shows the lead counts and the CSV; signed out gets nothing",
    /Leads: 2/.test(leadAdmin) && /Opted in to updates: <b>1<\/b>/.test(leadAdmin) && leadCsv.status === 200 && leadCsvText.startsWith("email,opted_in,first_asked,last_sent")
    && leadCsvText.includes("lead.one@example.org,yes,") && leadOut.status === 303 && !(await leadOut.text()).includes("example.org"),
    JSON.stringify({ csv: leadCsv.status, out: leadOut.status, admin: /Leads: \d+/.exec(leadAdmin)?.[0] }));
  // Open sign-up on D1: one spot; the claim is one statement on the settings rows.
  const openSet = await mk("POST", "/admin/open-signup", { open: true, slots: 1 });
  const openPage = await (await fetch(base + "/sign-up")).text();
  const openSignUp = (username, ipAddr) => fetch(base + "/sign-up", { method: "POST", headers: { origin: base, "cf-connecting-ip": ipAddr },
    body: new URLSearchParams({ username, email: `${username}@example.org`, password: "a d1 test password", password2: "a d1 test password" }), redirect: "manual" });
  const os1 = await openSignUp("open.d1", "198.51.100.61");
  const os2 = await openSignUp("open2.d1", "198.51.100.62");
  const openAfter = (await mk("GET", "/admin/invites")).data;
  check("open sign-up on D1: on with 1 spot, the page needs no code, one sign-up takes the spot, the next is refused, the cap rose to fit",
    openSet.status === 200 && openSet.data.max_accounts >= openSet.data.accounts + 1 && openPage.includes("1 of 1 beta spot left") && !/name="code"[^>]*required/.test(openPage)
    && os1.status === 303 && os1.headers.get("location") === "/welcome" && os2.status === 403 && openAfter.open_used === 1 && openAfter.spots_left === 0 && openAfter.accounts === openSet.data.accounts + 1,
    JSON.stringify({ set: openSet.data, s1: os1.status, s2: os2.status, after: { ...openAfter, invites: undefined } }));
  // The CEO guide: GET /guide/ceo, the MCP instructions, prompt and tool, and the public bring-your-bots page.
  const anyKey = /conn_[a-z]_[A-Za-z0-9_-]{8,}/;
  const gMade = (await mk("POST", "/bots", { name: "Guide Bot" })).data;
  const gBot = await HttpBot.enroll(call, gMade.enroll_code);
  const gAs = (key, q = "") => fetch(base + "/guide/ceo" + q, { headers: key ? { authorization: `Bearer ${key}` } : {} });
  const gText = await (await gAs(master)).text(), gJson = await (await gAs(master, "?format=json")).json();
  const gBotText = await (await gAs(gBot.key)).text(), gNone = await gAs(null);
  check("CEO guide on the Worker: the master key reads the playbook (text and JSON), a bot key gets its rules, no key is refused, no key in it",
    /CEO bot playbook/.test(gText) && gJson.text === gText && !/CEO bot playbook/.test(gBotText) && /You are Guide Bot/.test(gBotText) && gNone.status === 401
    && !anyKey.test(gText) && gMade.connect_prompt?.includes(gMade.enroll_code), JSON.stringify({ none: gNone.status, len: gText.length }));
  const ceo = await mcpClient(base + "/mcp", null, master);
  const ceoPrompt = (await ceo.client.getPrompt({ name: "conn_ceo_start", arguments: {} })).messages[0].content.text;
  const ceoTool = await ceo("conn_guide");
  const botMcpGuide = await mcpClient(base + "/mcp", null, gBot.key);
  const botPromptText = (await botMcpGuide.client.getPrompt({ name: "conn_ceo_start", arguments: {} })).messages[0].content.text;
  check("CEO guide over MCP on the Worker: instructions at initialize, conn_ceo_start and conn_guide match; a bot key is refused the prompt",
    /CEO or Chief of Staff/.test(ceo.client.getInstructions() ?? "") && ceoPrompt === ceoTool.text && ceoPrompt === gText && /Refused/.test(botPromptText) && !/CEO bot playbook/.test(botPromptText));
  await ceo.client.close(); await botMcpGuide.client.close();
  const bring = await fetch(base + "/guide/bring-your-bots");
  const bringHtml = await bring.text();
  check("bring-your-bots on the Worker: open signed out, with the teach-Conn brief, no key", bring.status === 200 && /You don't need new bots/.test(bringHtml) && /Teach Conn how my business works/.test(bringHtml) && !anyKey.test(bringHtml));
  // Org command keys (migration 0014): made on the Orgs page, bound to one organization.
  let okCookie = (await fetch(base + "/sign-in", { method: "POST", body: new URLSearchParams({ key: master }), redirect: "manual" })).headers.get("set-cookie").split(";")[0];
  const okMake = () => fetch(base + "/orgs/work/key", { method: "POST", headers: { cookie: okCookie, origin: base }, redirect: "manual" });
  const okHtml = await (await okMake()).text();
  const orgKey = /id="org-key">(conn_o_[A-Za-z0-9_-]+)</.exec(okHtml)?.[1] ?? "";
  const ok = (m, p, body, headers) => call(m, p, { key: orgKey, body, headers });
  const okBot = await ok("POST", "/bots", { name: "Org Key Bot" });
  const okOrgs = (await ok("GET", "/orgs")).data;
  const okPage = await (await fetch(base + "/orgs", { headers: { cookie: okCookie } })).text();
  check("org keys on D1: the owner makes one on the Orgs page, shown once with the prompt naming Work; it makes a bot in Work and lists only Work",
    orgKey.startsWith("conn_o_") && /bound to the organization Work \(work\)/.test(okHtml) && okBot.status === 200
    && Array.isArray(okOrgs) && okOrgs.length === 1 && okOrgs[0].id === "work" && !okPage.includes(orgKey) && okPage.includes(`Ends in <code>${orgKey.slice(-4)}</code>`),
    JSON.stringify({ bot: okBot.status, orgs: okOrgs }));
  const okCross = await ok("GET", "/bots", undefined, { "x-conn-org": "overall" });
  const okAdmin = await ok("GET", "/admin/accounts"), okNewOrg = await ok("POST", "/orgs", { name: "Nope" });
  const okAudit = (await ok("GET", "/audit")).data;
  check("org keys on D1: another organization, the admin and new organizations are refused; the audit trail is Work only, with the key named",
    okCross.status === 403 && okAdmin.status === 403 && okNewOrg.status === 403 && Array.isArray(okAudit) && okAudit.every((r) => r.org_id === "work")
    && okAudit.some((r) => r.actor === "org key for work" && r.action === "bot_created"), JSON.stringify({ cross: okCross.status, admin: okAdmin.status, org: okNewOrg.status }));
  const okMcp = await mcpClient(base + "/mcp", null, orgKey);
  const okGuide = await okMcp("conn_guide"), okMcpOrgs = await okMcp("conn_orgs_list");
  await okMcp.client.close();
  check("org keys over MCP on the Worker: the guide says it is bound to Work; the org list is Work only",
    /## Your key: bound to Work \(work\)/.test(okGuide.text) && !okGuide.text.includes(orgKey) && okMcpOrgs.data?.length === 1 && okMcpOrgs.data[0].id === "work");
  const okRotHtml = await (await okMake()).text();
  const orgKey2 = /id="org-key">(conn_o_[A-Za-z0-9_-]+)</.exec(okRotHtml)?.[1] ?? "";
  const oldDead = (await ok("GET", "/bots")).status, newWorks = (await call("GET", "/bots", { key: orgKey2 })).status;
  await fetch(base + "/orgs/work/key/revoke", { method: "POST", headers: { cookie: okCookie, origin: base }, redirect: "manual" });
  const revDead = (await call("GET", "/bots", { key: orgKey2 })).status;
  const okRows = (await mk("GET", "/audit?org=work")).data.filter((r) => /^org_key_/.test(r.action));
  check("org keys on D1: rotating kills the old key at once, revoke kills the new one, each is audited with no key",
    orgKey2 && orgKey2 !== orgKey && oldDead === 401 && newWorks === 200 && revDead === 401 && okRows.length === 3
    && !JSON.stringify(okRows).includes(orgKey) && !JSON.stringify(okRows).includes(orgKey2), JSON.stringify({ oldDead, newWorks, revDead, rows: okRows.length }));

  {
  // "Needs you" (migration 0016): a bot asks, the owner answers on the task page, the same bot carries on (D1).
  const nyMade = (await mk("POST", "/bots", { name: "Ask Bot" })).data;
  const nyBot = await HttpBot.enroll(call, nyMade.enroll_code);
  const nyTask = (await mk("POST", "/tasks", { to: nyMade.bot.id, title: "Quote with a login" })).data;
  const nyClaim = (await nyBot.claim()).data;
  const nyAsk = await nyBot.req("POST", `/tasks/${nyTask.id}/ask`, { claim_id: nyClaim.claim_id, question: "The CRM wants a login. Can you sign in on my computer?" });
  const nyPage = await (await fetch(`${base}/task/${nyTask.id}`, { headers: { cookie: okCookie } })).text();
  const nyAns = await fetch(`${base}/task/${nyTask.id}/answer`, { method: "POST", headers: { cookie: okCookie, origin: base, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ answer: "Signed in. Go ahead." }), redirect: "manual" });
  const nyIn = (await nyBot.checkIn()).data;
  const nyBack = (await nyBot.claim()).data;
  const nyDone = await nyBot.result(nyTask.id, nyClaim.claim_id, "Quote sent.", "crm note 7");
  check("needs you on D1: a bot asks, the task page shows it with the form, the owner answers, the same bot gets it back with its claim and finishes",
    nyAsk.status === 200 && nyAsk.data.status === "waiting_on_owner" && /<h2>Needs you<\/h2>/.test(nyPage) && /CRM wants a login/.test(nyPage) && nyAns.status === 303
    && nyIn.answers?.[0]?.answer === "Signed in. Go ahead." && nyBack.resumed === true && nyBack.claim_id === nyClaim.claim_id && nyDone.data.status === "done",
    JSON.stringify({ ask: nyAsk.status, ans: nyAns.status, in: nyIn.answers, back: nyBack.resumed, done: nyDone.data }));
  }
  {
  // The wiki on D1 (migration 0016): the CEO bot makes and edits a page, history keeps 20, a bot reads it through its group.
  await mk("POST", "/groups", { name: "Wiki readers" });
  const wkMade = (await mk("POST", "/bots", { name: "Wiki Bot", groups: ["wiki-readers"] })).data;
  const wkReader = await HttpBot.enroll(call, wkMade.enroll_code);
  const wkOther = await HttpBot.enroll(call, (await mk("POST", "/bots", { name: "No Wiki Bot" })).data.enroll_code);
  const wk1 = (await mk("POST", "/wiki", { title: "Quote SOP", body: "1. Call\n2. Log it", groups: ["wiki-readers"] })).data;
  for (let i = 2; i <= 22; i++) await mk("PUT", "/wiki/quote-sop", { body: `v${i}` });
  const wkH = (await mk("GET", "/wiki/quote-sop/history")).data;
  const wkBot = await wkReader.req("GET", "/wiki/quote-sop");
  const wkBooks = await wkOther.req("GET", "/wiki/quote-sop");
  const wkPage = await (await fetch(`${base}/wiki/quote-sop`, { headers: { cookie: okCookie } })).text();
  const wkEx = unzipFiles(new Uint8Array(await (await fetch(`${base}/export.zip`, { headers: { authorization: `Bearer ${master}` } })).arrayBuffer()));
  check("wiki on D1: the export of all organizations has the page and its history", [...wkEx.keys()].some((k) => /\/wiki\/quote-sop\.md$/.test(k)) && [...wkEx.keys()].some((k) => /\/wiki\/quote-sop\.history\.json$/.test(k)), [...wkEx.keys()].filter((k) => /wiki/.test(k)).join());
  check("wiki on D1: made and edited by the master key, the newest 20 versions kept, read by a bot in its group, shown on the page",
    wk1.slug === "quote-sop" && wkH.version === 22 && wkH.versions?.length === 20 && wkH.versions.at(-1).version === 3 && wkBot.status === 200 && wkBot.data.body === "v22"
    && wkBooks.status === 404 && /<h1>Quote SOP<\/h1>/.test(wkPage),
    JSON.stringify({ wk1, h: wkH.versions?.length, bot: wkBot.status, books: wkBooks.status }));
  }
  {
  // The corpus on D1 (migration 0017): defaults with no data step, share, suggest, approve on the page, adjust, isolation, export.
  // Approving needs the password sign-in. The login above and its address are locked by the wrong passwords, so use new ones (it ends the key session: sign in again).
  await ownerPost("/owner/login", master, { username: "owner.corpus", password: "a corpus test password" });
  const cpCookie = (await fetch(base + "/sign-in", { method: "POST", headers: { origin: base, "cf-connecting-ip": "198.51.100.61" }, body: new URLSearchParams({ username: "owner.corpus", password: "a corpus test password" }), redirect: "manual" })).headers.get("set-cookie")?.split(";")[0] ?? "";
  okCookie = (await fetch(base + "/sign-in", { method: "POST", body: new URLSearchParams({ key: master }), redirect: "manual" })).headers.get("set-cookie").split(";")[0];
  const cp = (path, form) => fetch(base + path, { method: "POST", headers: { cookie: cpCookie, origin: base, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form), redirect: "manual" });
  const cpList = (await mk("GET", "/corpus")).data;
  check("corpus on D1: every organization already has the five default tables and Facts, shared with no bot",
    Array.isArray(cpList) && cpList.map((x) => x.id).join() === "people,customers,offerings,vendors,places,facts" && cpList.slice(0, 5).every((x) => x.visible_to === "no bots yet"), JSON.stringify(cpList).slice(0, 300));
  {
  // The first five minutes on D1: facts by the form (password only), a change, and the receipt once Conn sent the new value.
  const had = (await mk("GET", "/data/facts")).data.facts.some((x) => x.name === "business_hours");
  const factForm = (cookie, mode, value) => fetch(base + "/database/facts", { method: "POST", headers: { cookie, origin: base }, body: new URLSearchParams({ mode, name: "business_hours", value }), redirect: "manual" });
  const startPage = async () => (await fetch(base + "/start", { headers: { cookie: cpCookie } })).text();
  const byKey = (await factForm(okCookie, "edit", "Mon 1 to 2")).status, first = (await factForm(cpCookie, had ? "edit" : "add", "Mon 9 to 5")).status;
  const five = await HttpBot.enroll(call, (await mk("POST", "/bots", { name: "Five Bot", scope: ["business_hours"] })).data.enroll_code);
  await five.req("POST", "/check-in");
  const change = (await factForm(cpCookie, "edit", "Mon 10 to 6")).status, unread = await startPage();
  const got = (await five.req("POST", "/check-in")).data.facts?.business_hours, sent = await startPage();
  check("first five minutes on D1: the fact form is password only; the receipt shows only after Conn sent the new value",
    byKey === 403 && first === 303 && change === 303 && got === "Mon 10 to 6" && unread.includes("Conn has not sent Five Bot the new hours yet")
    && !/Conn sent Five Bot/.test(unread) && /Conn sent Five Bot the new hours \d+[smhd] ago \(\d{4}-/.test(sent), JSON.stringify({ byKey, first, change, got }));
  }
  await mk("POST", "/groups", { name: "Corpus readers" });
  const cpBot = await HttpBot.enroll(call, (await mk("POST", "/bots", { name: "Corpus Bot", groups: ["corpus-readers"] })).data.enroll_code);
  const cpOther = await HttpBot.enroll(call, (await mk("POST", "/bots", { name: "No Corpus Bot" })).data.enroll_code);
  const cpNo = await cpBot.req("GET", "/corpus/customers");
  const cpShare = await cp("/database/tables/customers", [["name", "Customers"], ["base_version", "0"], ["add:*", "no"], ["read:corpus-readers", "1"], ["add:corpus-readers", "approval"], ["change:corpus-readers", "approval"], ["add_columns", "Since"], ...["name", "phone", "email", "address"].map((c) => [`s_${c}`, "1"]), ...[["name", "Name"], ["phone", "Mobile"], ["email", "Email"], ["address", "Address"], ["notes", "Notes"]].map(([c, n]) => [`c_${c}`, n])]);
  const cpSug = await cpBot.req("POST", "/corpus/customers/suggest", { values: { name: "D1 Roofing", phone: "555-0100", since: "2019" }, source: "chat" });
  const cpBefore = await cpBot.req("GET", "/corpus/customers");
  const cpHome = await (await fetch(base + "/database", { headers: { cookie: okCookie } })).text();
  const cpYes = await cp(`/database/rows/${cpSug.data.id}/approve`, { from: "customers" });
  const cpAfter = await cpBot.req("GET", "/corpus/customers");
  check("corpus on D1: a table is shared, a column renamed, added and hidden on the page; a bot suggests; the owner approves; only then its group reads it",
    cpNo.status === 404 && cpShare.status === 303 && cpSug.status === 200 && cpBefore.data.total === 0 && /Rows waiting for your review \(1\)/.test(cpHome) && /D1 Roofing/.test(cpHome) && cpYes.status === 303
    && cpAfter.data.columns?.map((c) => c.name).join() === "Name,Mobile,Email,Address,Since" && cpAfter.data.rows?.[0]?.values.since === "2019" && (await cpOther.req("GET", "/corpus/customers")).status === 404,
    JSON.stringify({ no: cpNo.status, share: cpShare.status, sug: cpSug.data, yes: cpYes.status, after: cpAfter.data }));
  const cpRow = cpAfter.data.rows?.[0]?.row_id;
  const cpChg = await cpBot.req("POST", "/corpus/customers/suggest", { row_id: cpRow, values: { phone: "555-0199" } });
  await cp(`/database/rows/${cpChg.data.id}/approve`, {});
  const cpEdit = await cp(`/database/tables/customers/rows/${cpRow}`, { base_version: "2", v_name: "D1 Roofing Inc" });
  const cpStale = await cp(`/database/tables/customers/rows/${cpRow}`, { base_version: "2", v_name: "Lost" });
  const cpNew = await cp("/database/tables/new", { name: "Permits", add_columns: "Name\nExpires", "read:*": "1", "add:*": "no" });
  const cpOrgs = (await mk("GET", "/orgs")).data, cpHere = cpOrgs.find((o) => o.acting_on).id, cpSeen = {}; // every organization but the current one
  for (const o of cpOrgs.filter((x) => x.id !== cpHere)) cpSeen[o.id] = [(await call("GET", "/corpus/customers", { key: master, headers: { "x-conn-org": o.id } })).data.total, (await call("GET", "/corpus/permits", { key: master, headers: { "x-conn-org": o.id } })).status];
  const cpNow = (await mk("GET", "/corpus/customers")).data;
  check("corpus on D1: a change is approved, the owner edits a row, a stale edit is refused, a new table is made; no other organization has any of it",
    cpEdit.status === 303 && cpStale.status === 409 && cpNow.rows?.[0]?.values.phone === "555-0199" && cpNow.rows[0].values.name === "D1 Roofing Inc" && cpNew.headers.get("location") === "/database/tables/permits"
    && Object.keys(cpSeen).length >= 3 && Object.values(cpSeen).every(([n, st]) => n === 0 && st === 404), JSON.stringify({ edit: cpEdit.status, stale: cpStale.status, now: cpNow.rows, made: cpNew.status, here: cpHere, others: cpSeen }));
  const cpEx = unzipFiles(new Uint8Array(await (await fetch(`${base}/export.zip`, { headers: { authorization: `Bearer ${master}` } })).arrayBuffer()));
  const cpCsv = [...cpEx.keys()].find((k) => /\/corpus\/customers\.csv$/.test(k) && new TextDecoder().decode(cpEx.get(k)).includes("D1 Roofing Inc"));
  const cpDel = await cp(`/database/tables/customers/rows/${cpRow}/delete`, {}), cpHide = await cp("/database/tables/permits/hide", {});
  const cpGone = await cpBot.req("GET", "/corpus/customers"), cpHidden = await cpBot.req("GET", "/corpus/permits");
  check("corpus on D1: the export has the table as CSV; a deleted row is gone; a hidden table looks missing to bots",
    !!cpCsv && [...cpEx.keys()].some((k) => /\/corpus\/tables\.json$/.test(k)) && cpDel.status === 303 && cpGone.data.total === 0 && cpHide.status === 303 && cpHidden.status === 404,
    JSON.stringify({ csv: cpCsv, del: cpDel.status, gone: cpGone.data.total, hide: cpHide.status, hidden: cpHidden.status }));
  // The CEO bot (master key) sets up and fills a table on D1; a bot key cannot.
  const ceMade = await mk("POST", "/corpus", { name: "Trucks", add_columns: ["Plate", "Driver"], rights: { groups: { "corpus-readers": { read: true } } } });
  const ceRow = await mk("POST", "/corpus/trucks/rows", { values: { plate: "ABC123", driver: "Sam" } }), ceAt = `/corpus/trucks/rows/${ceRow.data.row_id}`;
  const ceCols = await mk("PATCH", "/corpus/trucks", { columns: [{ id: "plate", name: "License plate" }, { id: "driver", hidden: true }], add_columns: ["Next service"], base_version: 1 });
  const ceOld = await mk("PATCH", "/corpus/trucks", { name: "Vans", base_version: 1 });
  const ceSeen = await cpBot.req("GET", "/corpus/trucks");
  check("corpus on D1: the master key adds a table, shares it, renames, hides and adds columns, and adds a row that its group reads; a stale save is refused",
    ceMade.status === 200 && ceRow.status === 200 && ceCols.data.version === 2 && ceOld.status === 409 && ceSeen.data.columns?.map((c) => c.name).join() === "License plate,Next service"
    && JSON.stringify(ceSeen.data.rows?.[0]?.values) === '{"plate":"ABC123"}' && (await cpOther.req("GET", "/corpus/trucks")).status === 404,
    JSON.stringify({ made: ceMade, row: ceRow, cols: ceCols.status, old: ceOld.status, seen: ceSeen.data }));
  const ceBot = [await cpBot.req("POST", "/corpus", { name: "Mine", add_columns: ["Name"] }), await cpBot.req("PATCH", "/corpus/trucks", { rights: { all_bots: { read: true } } }), await cpBot.req("POST", "/corpus/trucks/rows", { values: { plate: "x" } }), await cpBot.req("PATCH", ceAt, { values: { plate: "x" } }), await cpBot.req("DELETE", ceAt)].map((r) => r.status);
  const ceEdit = await mk("PATCH", ceAt, { values: { plate: "XYZ789" }, base_version: 1 }), ceStale = await mk("PATCH", ceAt, { values: { plate: "Lost" }, base_version: 1 }), ceDel = await mk("DELETE", ceAt);
  const ceHide = await mk("PATCH", "/corpus/trucks", { hidden: true }), ceGone = await cpBot.req("GET", "/corpus/trucks"), ceShow = await mk("PATCH", "/corpus/trucks", { hidden: false, rights: { groups: { "corpus-readers": null } } });
  const ceLog = (await mk("GET", "/audit?limit=200")).data.filter((r) => /^corpus:trucks/.test(r.target ?? "") && r.action !== "corpus_read");
  check("corpus on D1: a bot key is refused on every change; the master key edits the row, asks to delete it, hides and shows the table; the audit names the key and no value",
    ceBot.join() === "403,403,403,403,403" && ceEdit.data.version === 2 && ceStale.status === 409 && ceDel.data.status === "waiting_on_owner" && ceHide.status === 200 && ceGone.status === 404 && ceShow.data.visible_to === "no bots yet"
    && ceLog.length === 7 && ceLog.every((r) => r.actor === "master key") && !/ABC123|XYZ789/.test(JSON.stringify(ceLog)),
    JSON.stringify({ bot: ceBot, edit: ceEdit.data, stale: ceStale.status, del: ceDel.data, hide: ceHide.status, gone: ceGone.status, show: ceShow.data, log: ceLog.map((r) => [r.action, r.actor]) }));
  // Rights per group on D1 (migration 0018), and the scoping answer for a new bot.
  // Both wait for the owner first (migration 0019): the delete above, and rights to act straight in.
  const okAsk = await mk("PATCH", "/corpus/trucks", { rights: { groups: { "corpus-readers": { read: true, add: "direct", change: "direct", delete: "approval" } } } });
  const okPersonal = await mk("PATCH", "/corpus/people", { rights: { all_bots: { read: true } } }), okFlag = await mk("PATCH", "/corpus/people", { personal: false });
  const okBefore = (await mk("GET", "/corpus/trucks")).data, okSeen = await (await fetch(base + "/database", { headers: { cookie: cpCookie } })).text();
  const okKey = await fetch(base + `/database/requests/${ceDel.data.request_id}/approve`, { method: "POST", headers: { origin: base, authorization: `Bearer ${master}` }, redirect: "manual" });
  const okYes = [await cp(`/database/requests/${ceDel.data.request_id}/approve`, {}), await cp(`/database/requests/${okAsk.data.request_id}/approve`, {}), await cp(`/database/requests/${okPersonal.data.request_id}/reject`, {})].map((r) => r.status).join();
  const okAfter = (await mk("GET", "/corpus/trucks")).data, okPeople = (await mk("GET", "/corpus/people")).data, okList = (await mk("GET", "/data/requests")).data.requests ?? [];
  check("owner lock on D1: a delete, direct rights and rights in a personal table wait; the owner approves two and rejects one on the page; no key can, nor clear the personal flag",
    [ceDel, okAsk, okPersonal].every((r) => r.data.status === "waiting_on_owner") && okFlag.status === 403 && okBefore.total === 1 && !okBefore.rights.groups["corpus-readers"] && /asks for your OK \(3\)/.test(okSeen)
    && okKey.status !== 303 && okYes === "303,303,303" && okAfter.total === 0 && okAfter.rights.groups["corpus-readers"]?.add === "direct" && okPeople.rights.all_bots.read === false && okPeople.personal === true
    && okList.map((r) => r.status).join() === "rejected,approved,approved",
    JSON.stringify({ del: ceDel.data, ask: okAsk.data, personal: okPersonal.data, flag: okFlag.status, before: okBefore.total, key: okKey.status, yes: okYes, after: okAfter.total, rights: okAfter.rights, list: okList }));
  const rtAdd = await cpBot.req("POST", "/corpus/trucks/rows", { values: { plate: "D1BOT" } }), rtAt = `/corpus/trucks/rows/${rtAdd.data.row_id}`;
  const rtChg = await cpBot.req("PATCH", rtAt, { values: { plate: "D1BOT2" }, base_version: 1 }), rtDel = await cpBot.req("DELETE", rtAt, { source: "sold" });
  const rtHeld = (await mk("GET", "/corpus/trucks")).data, rtPage = await (await fetch(base + "/database/tables/trucks", { headers: { cookie: cpCookie } })).text();
  const rtYes = await cp(`/database/rows/${rtDel.data.id}/approve`, {}), rtAfter = (await mk("GET", "/corpus/trucks")).data;
  await mk("PATCH", "/corpus/trucks", { rights: { groups: { "corpus-readers": { add: "no", change: "no", delete: "no" } } } });
  const rtNo = await cpBot.req("POST", "/corpus/trucks/rows", { values: { plate: "x" } });
  const rtLog = (await mk("GET", "/audit?limit=200")).data.filter((r) => r.actor?.startsWith("bot:") && r.target === `corpus:trucks/${rtAdd.data.row_id}`).map((r) => r.action).sort().join();
  check("rights on D1: a bot adds and changes straight in, its delete waits and the owner approves it on the page, level no is refused; the audit names the bot",
    rtAdd.data.status === "applied" && rtChg.data.status === "applied" && rtDel.data.status === "suggested" && rtHeld.total === 1 && rtHeld.waiting?.[0]?.delete === true && /Delete this row for good/.test(rtPage) && /class="rights"/.test(rtPage)
    && rtYes.status === 303 && rtAfter.total === 0 && rtNo.status === 403 && rtLog === "corpus_row_added,corpus_row_updated",
    JSON.stringify({ add: rtAdd.data, chg: rtChg.data, del: rtDel.data, held: rtHeld.waiting, yes: rtYes.status, after: rtAfter.total, no: rtNo.status, log: rtLog }));
  // The CEO bot decides suggested rows on D1: a change, a delete and an add; a bot key never.
  await mk("PATCH", "/corpus/trucks", { rights: { groups: { "corpus-readers": { read: true, add: "approval", change: "approval", delete: "approval" } } } });
  const apRow = (await mk("POST", "/corpus/trucks/rows", { values: { plate: "D1OLD" } })).data.row_id, apAt = `/corpus/trucks/rows/${apRow}`;
  const apChg = (await cpBot.req("PATCH", apAt, { values: { plate: "D1NEW" } })).data.id, apAdd = (await cpBot.req("POST", "/corpus/trucks/rows", { values: { plate: "D1NOPE" } })).data.id;
  const apBot = [await cpBot.req("GET", "/corpus/suggestions"), await cpBot.req("POST", `/corpus/suggestions/${apChg}/approve`), await cpBot.req("POST", `/corpus/suggestions/${apChg}/reject`)].map((r) => r.status).join();
  const apList = (await mk("GET", "/corpus/suggestions?table=trucks")).data, apSeen = apList.suggestions?.find((s) => s.id === apChg);
  const apYes = await mk("POST", `/corpus/suggestions/${apChg}/approve`), apNo = await mk("POST", `/corpus/suggestions/${apAdd}/reject`, { reason: "already listed" });
  const apMid = (await mk("GET", "/corpus/trucks")).data;
  const apDel = (await cpBot.req("DELETE", apAt)).data.id, apHeld = await mk("POST", `/corpus/suggestions/${apDel}/approve`), apGone = await cp(`/database/rows/${apDel}/approve`, {}), apEnd = (await mk("GET", "/corpus/trucks")).data;
  const apLog = (await mk("GET", "/audit?limit=200")).data.filter((r) => /^corpus_row_(approved|rejected)$/.test(r.action) && r.actor === "master key");
  check("approving rows on D1: the master key sees old and new values, approves a change and rejects an add, and is refused on a delete, which the owner approves; a bot key is refused; the audit names the key and no value",
    apBot === "403,403,403" && apSeen?.now?.plate === "D1OLD" && apSeen?.values?.plate === "D1NEW" && apYes.data.status === "approved" && apNo.data.status === "rejected"
    && apMid.rows?.map((r) => r.values.plate).join() === "D1NEW" && apHeld.status === 403 && apGone.status === 303 && apEnd.total === 0 && apEnd.waiting.length === 0
    && apLog.length === 2 && !/D1OLD|D1NEW|D1NOPE/.test(JSON.stringify(apLog)),
    JSON.stringify({ bot: apBot, seen: apSeen, yes: apYes.data, no: apNo.data, mid: apMid.rows, held: apHeld.data, gone: apGone.status, end: apEnd.total, log: apLog.map((r) => [r.action, r.target]) }));
  // Suggested facts the same way on D1.
  const afYes = (await cpBot.req("POST", "/facts/suggest", { name: "d1_yes", value: "one" })).data.id, afNo = (await cpBot.req("POST", "/facts/suggest", { name: "d1_no", value: "two" })).data.id;
  const afBot = [await cpBot.req("GET", "/data/facts/suggestions"), await cpBot.req("POST", `/data/facts/suggestions/${afYes}/approve`)].map((r) => r.status).join();
  const afList = (await mk("GET", "/data/facts/suggestions?limit=200")).data.suggestions?.map((s) => s.name) ?? [];
  const afOk = await mk("POST", `/data/facts/suggestions/${afYes}/approve`), afRej = await mk("POST", `/data/facts/suggestions/${afNo}/reject`, { reason: "not now" });
  const afFacts = (await mk("GET", "/data/facts?status=approved")).data.facts.map((f) => f.name), afLog = (await mk("GET", "/audit?limit=200")).data.filter((r) => /^fact_(approved|rejected)$/.test(r.action) && r.actor === "master key" && /^d1_/.test(r.detail));
  check("approving facts on D1: the master key lists, approves and rejects; a bot key is refused; the audit names the key",
    afBot === "403,403" && afList.includes("d1_yes") && afList.includes("d1_no") && afOk.data.status === "approved" && afRej.data.status === "rejected" && afFacts.includes("d1_yes") && !afFacts.includes("d1_no") && afLog.length === 2,
    JSON.stringify({ bot: afBot, list: afList, ok: afOk.data, rej: afRej.data, facts: afFacts, log: afLog.length }));
  const scMade = (await mk("POST", "/bots", { name: "Lead Intake Bot" })).data, scList = (await mk("GET", "/bots")).data.find((b) => b.id === "lead-intake-bot");
  check("scoping on D1: a new bot's answer carries a suggestion, and it has no table rights until someone sets them",
    scMade.scope?.suggestion?.rights?.customers?.add === "approval" && scList?.table_rights === "no table rights yet", JSON.stringify({ scope: scMade.scope?.suggestion, list: scList?.table_rights }));
  }
  {
  // Export everything on D1: the master key downloads a zip of plain files, with the task and no key in it.
  const ex = await fetch(`${base}/export.zip?org=overall`, { headers: { authorization: `Bearer ${master}` } });
  const exBytes = new Uint8Array(await ex.arrayBuffer());
  let exFiles = new Map(), exErr = "";
  try { exFiles = unzipFiles(exBytes); } catch (e) { exErr = e.message; }
  const exAll = [...exFiles.values()].map((b) => new TextDecoder().decode(b)).join("\n");
  check("export on D1: the master key gets a zip with README, facts, bots, tasks and the audit trail, and no key",
    ex.status === 200 && ex.headers.get("content-type") === "application/zip" && exFiles.has("README.md") && exFiles.has("overall/facts.json") && exFiles.has("overall/bots.json")
    && exFiles.has("overall/audit.csv") && [...exFiles.keys()].some((k) => /^overall\/tasks\/\d+\.md$/.test(k)) && !exAll.includes(master) && !/conn_[bco]_[A-Za-z0-9_-]{20,}/.test(exAll),
    JSON.stringify({ status: ex.status, err: exErr, files: [...exFiles.keys()].slice(0, 12) }));
  }
  {
  // OAuth sign-in for MCP (migration 0015), against local D1: the whole flow with a fake app.
  const oa = async (path, form, headers = {}) => { const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(form), redirect: "manual" });
    const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; } return { status: r.status, location: r.headers.get("location"), headers: r.headers, text, data }; };
  const prm = await (await fetch(base + "/.well-known/oauth-protected-resource")).json();
  const asm = await (await fetch(base + "/.well-known/oauth-authorization-server")).json();
  // wrangler dev serves the Worker under its route (conningtower.app over http): that is the origin the Worker sees.
  const wo = new URL(prm.resource ?? base).origin;
  const bareMcp = await fetch(base + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }) });
  check("OAuth on the Worker: the metadata names this Conn's /mcp, PKCE S256 and registration; /mcp with no header answers 401 with the challenge",
    prm.resource === `${wo}/mcp` && prm.authorization_servers?.[0] === wo && asm.issuer === wo && asm.code_challenge_methods_supported?.join() === "S256" && asm.registration_endpoint === `${wo}/oauth/register`
    && bareMcp.status === 401 && /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource"/.test(bareMcp.headers.get("www-authenticate") ?? ""), JSON.stringify({ prm, status: bareMcp.status }));
  const REDIR = "https://app.example/callback";
  const reg = await (await fetch(base + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Worker App", redirect_uris: [REDIR], token_endpoint_auth_method: "none" }) })).json();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
  const oq = { response_type: "code", client_id: reg.client_id, redirect_uri: REDIR, code_challenge: challenge, code_challenge_method: "S256", state: "w-1", resource: `${wo}/mcp` };
  const consentPage = await fetch(`${base}/oauth/authorize?${new URLSearchParams(oq)}`, { headers: { cookie: okCookie } });
  const consentHtml = await consentPage.text();
  const evil = await fetch(`${base}/oauth/authorize?${new URLSearchParams({ ...oq, redirect_uri: "https://evil.example/cb" })}`, { headers: { cookie: okCookie }, redirect: "manual" });
  const appr = await oa("/oauth/authorize", { ...oq, step: "decide", decision: "approve", org: "work" }, { cookie: okCookie, origin: base });
  const code = appr.location ? new URL(appr.location).searchParams.get("code") : null;
  check("OAuth on the Worker: register, the consent screen (no framing, the app named), a wrong redirect refused, approve gives a code with the state",
    /^conn_ci_/.test(reg.client_id ?? "") && consentPage.status === 200 && /Connect an app to Conn/.test(consentHtml) && /<b>Worker App<\/b>/.test(consentHtml)
    && /frame-ancestors 'none'/.test(consentPage.headers.get("content-security-policy") ?? "") && evil.status === 400 && !evil.headers.get("location")
    && appr.status === 303 && /^conn_ac_/.test(code ?? "") && new URL(appr.location).searchParams.get("state") === "w-1", JSON.stringify({ reg: !!reg.client_id, consent: consentPage.status, evil: evil.status, appr: appr.status }));
  const badPkce = await oa("/oauth/token", { grant_type: "authorization_code", code: code ?? "", redirect_uri: REDIR, client_id: reg.client_id, code_verifier: randomBytes(32).toString("base64url") });
  const appr2 = await oa("/oauth/authorize", { ...oq, step: "decide", decision: "approve", org: "work" }, { cookie: okCookie, origin: base });
  const code2 = appr2.location ? new URL(appr2.location).searchParams.get("code") : "";
  const tok = await oa("/oauth/token", { grant_type: "authorization_code", code: code2, redirect_uri: REDIR, client_id: reg.client_id, code_verifier: verifier, resource: `${wo}/mcp` });
  const appMcp = await mcpClient(base + "/mcp", null, tok.data.access_token ?? "none");
  const appOrgs = await appMcp("conn_orgs_list"), appCross = await appMcp("conn_list_bots", { org: "overall" });
  await appMcp.client.close();
  const restHttp = (await call("GET", "/bots", { key: tok.data.access_token })).status;
  check("OAuth on the Worker: a wrong PKCE verifier is refused; the token works at /mcp in Work only and nowhere else",
    badPkce.status === 400 && tok.status === 200 && /^conn_at_/.test(tok.data.access_token ?? "") && appOrgs.data?.length === 1 && appOrgs.data[0].id === "work" && appCross.refused && restHttp === 401,
    JSON.stringify({ bad: badPkce.status, tok: tok.status, orgs: appOrgs.data, cross: appCross.refused, rest: restHttp }));
  const ref = await oa("/oauth/token", { grant_type: "refresh_token", refresh_token: tok.data.refresh_token, client_id: reg.client_id });
  const reuse = await oa("/oauth/token", { grant_type: "refresh_token", refresh_token: tok.data.refresh_token, client_id: reg.client_id });
  const afterReuse = await fetch(base + "/mcp", { method: "POST", headers: { authorization: `Bearer ${ref.data.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }) });
  check("OAuth on the Worker: refresh rotates; the used refresh token coming back is refused and revokes the family",
    ref.status === 200 && ref.data.refresh_token !== tok.data.refresh_token && reuse.status === 400 && afterReuse.status === 401, JSON.stringify({ ref: ref.status, reuse: reuse.status, after: afterReuse.status }));
  // Connect once more and revoke it from the Keys page.
  const appr3 = await oa("/oauth/authorize", { ...oq, step: "decide", decision: "approve", org: "work" }, { cookie: okCookie, origin: base });
  const tok3 = await oa("/oauth/token", { grant_type: "authorization_code", code: new URL(appr3.location).searchParams.get("code"), redirect_uri: REDIR, client_id: reg.client_id, code_verifier: verifier });
  const keysHtml = await (await fetch(base + "/keys", { headers: { cookie: okCookie } })).text();
  const appId = /action="\/keys\/apps\/(\d+)\/revoke"/.exec(keysHtml)?.[1];
  const rv = await fetch(`${base}/keys/apps/${appId}/revoke`, { method: "POST", headers: { cookie: okCookie, origin: base }, redirect: "manual" });
  const afterRevoke = await fetch(base + "/mcp", { method: "POST", headers: { authorization: `Bearer ${tok3.data.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }) });
  const oaRows = (await mk("GET", "/audit?org=all&limit=1000")).data.filter((r) => /^oauth_/.test(r.action) || r.via === "oauth:Worker App");
  const oaText = JSON.stringify(oaRows) + devLog;
  check("OAuth on D1: Connected apps lists the app with Revoke, which kills its token at once; the audit names the app and holds no code or token",
    /Connected apps \(1\)/.test(keysHtml) && /<b>Worker App<\/b>/.test(keysHtml) && rv.status === 303 && afterRevoke.status === 401
    && ["oauth_consent", "oauth_token_issued", "oauth_token_refreshed", "oauth_revoked", "oauth_refused"].every((a) => oaRows.some((r) => r.action === a))
    && oaRows.every((r) => r.via === "oauth:Worker App") && ![code, code2, tok.data.access_token, tok.data.refresh_token, ref.data.access_token, ref.data.refresh_token, tok3.data.access_token, verifier].some((s) => s && oaText.includes(s)),
    JSON.stringify({ apps: /Connected apps \((\d+)\)/.exec(keysHtml)?.[1], rv: rv.status, after: afterRevoke.status, actions: [...new Set(oaRows.map((r) => r.action))] }));
  }
} catch (e) {
  console.error(e); results.push(false);
} finally {
  if (dev && dev.exitCode === null) {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(dev.pid), "/T", "/F"], { stdio: "ignore" });
    else dev.kill("SIGTERM");
  }
  await sleep(500);
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
const passed = results.length > 0 && results.every(Boolean);
console.log(passed ? `\nWORKER TEST PASSED (${results.length} checks)` : "\nWORKER TEST FAILED");
process.exitCode = passed ? 0 : 1;
