// HTTP door to the core: the bridge routes, the board API, and MCP at /mcp.
// The owner's pages (sign-in, board, keys, guide) sit in front of this door, in web.mjs.
// Web-standard Request in, Response out, so it runs on Node, Deno or a Cloudflare Worker.
import { ConnError, auditCsv } from "./core.mjs";
import { spendCsv } from "./usage.mjs";
import { createMcp } from "./mcp.mjs";
import { ceoGuide, CEO_GUIDE_VERSION, botPrompt, SCOPE_NEXT } from "./ceo-guide.mjs";

const textOut = (text) => new Response(text, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });

// 7.5 MB: room for a result with 5 MB of files in base64 (FILE_LIMITS in core.mjs) and its text.
const MAX_BODY = 7_500_000;
const json = (data, status = 200) => new Response(JSON.stringify(data, null, 2) + "\n",
  { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
// Which organization the master key acts on. Left out: the current one. A bridge key works only
// in its own organization, and naming another one is refused.
export const orgHeader = (request) => request.headers.get("x-conn-org")?.trim() || undefined;
export const bearer = (request) => /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1]?.trim();

async function body(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new ConnError(413, `Request is too large (${(text.length / 1e6).toFixed(1)} MB). Files can be 1.5 MB each and 5 MB for one result. Split them, or send a link in the result.`);
  if (!text) return {};
  try { const v = JSON.parse(text); if (v && typeof v === "object" && !Array.isArray(v)) return v; } catch {}
  throw new ConnError(400, "Send a JSON object.");
}

export function createHttp(core) {
  const mcp = createMcp(core);
  const C = core.commander, B = core.bot, P = core.product;
  // [method, path pattern, who: "commander" | "bot" | "any" | "none", handler(who, params, req)]
  // "any" routes answer the commander and bots differently, the way the bridge does.
  const routes = [
    ["POST", /^\/enroll$/, "none", async (_w, _p, r) => B.enroll((await body(r)).code, { via: "http" })],
    // rules: the instructions as text (same as before, now ending with the routes); routes: the same list as data.
    ["GET", /^\/os$/, "bot", (w) => B.os(w)],
    // The CEO playbook, for AIs without MCP such as Grok. Master key: the playbook.
    // A bridge key gets its own rules page (the same as GET /os), never the playbook. Text, or JSON with ?format=json.
    ["GET", /^\/guide\/ceo$/, "any", async (w, _p, r) => {
      const u = new URL(r.url);
      const asJson = u.searchParams.get("format") === "json" || (u.searchParams.get("format") !== "text" && /application\/json/i.test(r.headers.get("accept") ?? ""));
      if (w.role === "commander") {
        // An org command key gets the same playbook, with a section naming the organization it is bound to.
        const bound = w.orgKey ? { id: w.orgKey, name: w.orgName ?? w.orgKey } : null;
        const text = ceoGuide(u.origin, bound);
        return asJson ? { guide: "ceo", version: CEO_GUIDE_VERSION, for: bound ? `org command key for ${bound.id}` : "master key", ...(bound ? { org: bound.id, org_name: bound.name } : {}), text } : textOut(text);
      }
      const os = await B.os(w);
      return asJson ? { guide: "bot rules", note: "This is a bridge key: here are your rules (the same as GET /os). The CEO playbook is for the master key.", ...os } : textOut(os.rules);
    }],
    ["POST", /^\/(check-in|heartbeat)$/, "bot", (w) => B.checkIn(w)],
    ["GET", /^\/heartbeat$/, "any", (w) => (w.role === "commander" ? C.fleetStatus(w) : B.checkIn(w))],
    ["GET", /^\/facts$/, "bot", async (w) => (await B.checkIn(w)).facts],
    ["GET", /^\/facts\/([a-z0-9_]+)$/, "bot", (w, p) => B.getFact(w, p[1])],
    // data sources: the owner stores a key and grants groups; a bot calls by name and never sees the key.
    ["GET", /^\/sources$/, "any", (w) => (w.role === "commander" ? C.listSources(w) : B.listSources(w))],
    ["POST", /^\/sources$/, "commander", async (w, _p, r) => C.createSource(w, await body(r))],
    ["POST", /^\/sources\/([a-z][a-z0-9-]{1,39})\/rotate$/, "commander", async (w, p, r) => C.rotateSource(w, p[1], await body(r))],
    ["POST", /^\/sources\/([a-z][a-z0-9-]{1,39})\/grant$/, "commander", async (w, p, r) => C.grantSource(w, p[1], await body(r))],
    ["DELETE", /^\/sources\/([a-z][a-z0-9-]{1,39})$/, "commander", (w, p) => C.deleteSource(w, p[1])],
    ["POST", /^\/sources\/([a-z][a-z0-9-]{1,39})\/call$/, "bot", async (w, p, r) => B.callSource(w, p[1], await body(r))],
    // The wiki (migration 0016). A bot reads the pages shared with it; a commander key reads and edits every page.
    ["GET", /^\/wiki$/, "any", (w) => (w.role === "commander" ? C.wikiList(w) : B.wikiList(w))],
    ["POST", /^\/wiki$/, "commander", async (w, _p, r) => C.wikiCreate(w, await body(r))],
    ["GET", /^\/wiki\/([a-z0-9-]+)$/, "any", (w, p) => (w.role === "commander" ? C.wikiGet(w, p[1]) : B.wikiGet(w, p[1]))],
    ["PUT", /^\/wiki\/([a-z0-9-]+)$/, "commander", async (w, p, r) => C.wikiSave(w, p[1], { ...(await body(r)), create: true })],
    ["GET", /^\/wiki\/([a-z0-9-]+)\/history$/, "commander", (w, p) => C.wikiHistory(w, p[1])],
    ["DELETE", /^\/wiki\/([a-z0-9-]+)$/, "commander", (w, p) => C.wikiDelete(w, p[1])],
    // The corpus (migration 0017): business tables. A bot reads, adds, changes and deletes as far as its rights on each table go
    //. A commander key does all of it and sets up tables and rights,
    // and lists, approves and rejects the rows bots suggest. "suggestions" is never a table's id, so its route comes first.
    ["GET", /^\/corpus$/, "any", (w) => (w.role === "commander" ? C.corpusList(w) : B.corpusList(w))],
    // What a commander key asked the owner for, with the outcome. Read only: no route approves one, with any key.
    ["GET", /^\/data\/requests$/, "commander", (w, _p, r) => {
      const u = new URL(r.url).searchParams;
      return C.corpusRequests(w, { status: u.get("status") ?? undefined, before: u.get("before") ?? undefined, limit: u.get("limit") ?? undefined });
    }],
    // Suggested facts, the same way. Under /data/facts: GET /facts/<name> is a bot reading a fact.
    ["GET", /^\/data\/facts\/suggestions$/, "commander", (w, _p, r) => {
      const u = new URL(r.url).searchParams;
      return C.factSuggestions(w, { after: u.get("after") ?? undefined, limit: u.get("limit") ?? undefined });
    }],
    ["POST", /^\/data\/facts\/suggestions\/(\d+)\/approve$/, "commander", (w, p) => C.factApprove(w, p[1])],
    ["POST", /^\/data\/facts\/suggestions\/(\d+)\/reject$/, "commander", async (w, p, r) => C.factReject(w, p[1], await body(r))],
    ["GET", /^\/corpus\/suggestions$/, "commander", (w, _p, r) => {
      const u = new URL(r.url).searchParams;
      return C.corpusSuggestions(w, { table: u.get("table") ?? undefined, after: u.get("after") ?? undefined, limit: u.get("limit") ?? undefined });
    }],
    ["POST", /^\/corpus\/suggestions\/(\d+)\/approve$/, "commander", (w, p) => C.corpusApprove(w, p[1])],
    ["POST", /^\/corpus\/suggestions\/(\d+)\/reject$/, "commander", async (w, p, r) => C.corpusReject(w, p[1], await body(r))],
    ["GET", /^\/corpus\/([a-z0-9-]+)$/, "any", (w, p, r) => {
      const u = new URL(r.url).searchParams, args = { q: u.get("q"), after: u.get("after"), limit: u.get("limit") };
      return w.role === "commander" ? C.corpusRead(w, p[1], args) : B.corpusRead(w, p[1], args);
    }],
    ["POST", /^\/corpus\/([a-z0-9-]+)\/suggest$/, "any", async (w, p, r) => (w.role === "commander" ? C.corpusSuggest(w, p[1], await body(r)) : B.corpusSuggest(w, p[1], await body(r)))],
    ["POST", /^\/corpus$/, "commander", async (w, _p, r) => C.corpusTableCreate(w, await body(r))],
    ["PATCH", /^\/corpus\/([a-z0-9-]+)$/, "commander", async (w, p, r) => C.corpusTableSave(w, p[1], await body(r))],
    ["POST", /^\/corpus\/([a-z0-9-]+)\/rows$/, "any", async (w, p, r) => (w.role === "commander" ? C : B).corpusRowAdd(w, p[1], await body(r))],
    ["PATCH", /^\/corpus\/([a-z0-9-]+)\/rows\/(\d+)$/, "any", async (w, p, r) => (w.role === "commander" ? C : B).corpusRowSave(w, p[1], p[2], await body(r))],
    ["DELETE", /^\/corpus\/([a-z0-9-]+)\/rows\/(\d+)$/, "any", async (w, p, r) => (w.role === "commander" ? C : B).corpusRowDelete(w, p[1], p[2], await body(r))],
    ["POST", /^\/facts\/suggest$/, "any", async (w, _p, r) => (w.role === "commander" ? C.suggestFact(w, await body(r)) : B.suggestFact(w, await body(r)))],
    ["POST", /^\/tasks\/claim$/, "bot", (w) => B.claimNext(w)],
    ["POST", /^\/tasks\/(\d+)\/progress$/, "bot", async (w, p, r) => B.progress(w, p[1], await body(r))],
    ["POST", /^\/tasks\/(\d+)\/result$/, "bot", async (w, p, r) => B.result(w, p[1], await body(r))],
    // "Needs you" (migration 0016): a bot pauses its task with a question; the owner's side answers it.
    ["POST", /^\/tasks\/(\d+)\/ask$/, "bot", async (w, p, r) => B.ask(w, p[1], await body(r))],
    ["POST", /^\/tasks\/(\d+)\/answer$/, "commander", async (w, p, r) => C.answerTask(w, p[1], await body(r))],
    ["POST", /^\/tasks\/(\d+)\/reassign$/, "commander", async (w, p, r) => C.reassignTask(w, p[1], await body(r))],
    ["POST", /^\/tasks\/(\d+)\/cancel$/, "commander", (w, p) => C.cancelTask(w, p[1])],
    ["POST", /^\/tasks$/, "commander", async (w, _p, r) => C.assignTask(w, await body(r))],
    // resource locks (bots take and give back; the owner breaks) and task chains (the owner builds them)
    ["POST", /^\/locks\/take$/, "bot", async (w, _p, r) => B.lockTake(w, await body(r))],
    ["POST", /^\/locks\/renew$/, "bot", async (w, _p, r) => B.lockRenew(w, await body(r))],
    ["POST", /^\/locks\/release$/, "bot", async (w, _p, r) => B.lockRelease(w, await body(r))],
    ["GET", /^\/locks$/, "any", (w) => (w.role === "commander" ? C.lockList(w) : B.lockList(w))],
    ["POST", /^\/locks\/break$/, "commander", async (w, _p, r) => C.lockBreak(w, (await body(r)).name)],
    ["POST", /^\/chains$/, "commander", async (w, _p, r) => C.createChain(w, await body(r))],
    ["GET", /^\/tasks$/, "any", (w, _p, r) => {
      const u = new URL(r.url);
      return w.role === "commander" ? C.listTasks(w, { to: u.searchParams.get("to") ?? undefined, status: u.searchParams.get("status") ?? undefined }) : B.myTasks(w);
    }],
    ["GET", /^\/tasks\/(\d+)$/, "any", (w, p) => (w.role === "commander" ? C.getTask(w, p[1]) : B.myTask(w, p[1]))],
    ["GET", /^\/bots$/, "commander", (w) => C.listBots(w)],
    // A new bot and a fresh code answer connect_prompt too: the owner pastes it into the bot's existing chat.
    ["POST", /^\/bots$/, "commander", async (w, _p, r) => { const made = await C.createBot(w, await body(r));
      return { next: SCOPE_NEXT, ...made, connect_prompt: botPrompt(new URL(r.url).origin, made.enroll_code, made.bot.name, made.bot.check_in_every_minutes ?? 5), scope: await C.botScope(w, { bot_id: made.bot.id }) }; }],
    // Scope a bot before or after making it: ?bot=<id>, or ?name= and ?purpose=. Read only.
    ["GET", /^\/bots\/scope$/, "commander", (w, _p, r) => { const u = new URL(r.url).searchParams;
      return C.botScope(w, { bot_id: u.get("bot") ?? undefined, name: u.get("name") ?? "", purpose: u.get("purpose") ?? "" }); }],
    ["PATCH", /^\/bots\/([a-z0-9-]+)$/, "commander", async (w, p, r) => C.updateBot(w, p[1], await body(r))],
    ["POST", /^\/bots\/([a-z0-9-]+)\/enroll-code$/, "commander", async (w, p, r) => { const made = await C.newEnrollCode(w, p[1]);
      const b = (await C.listBots(w)).find((x) => x.id === p[1]);
      return { ...made, connect_prompt: botPrompt(new URL(r.url).origin, made.enroll_code, b?.name ?? p[1], b?.check_in_every_minutes ?? 5) }; }],
    ["POST", /^\/bots\/([a-z0-9-]+)\/revoke$/, "commander", (w, p) => C.revokeBot(w, p[1])],
    ["PUT", /^\/bots\/([a-z0-9-]+)\/groups$/, "commander", async (w, p, r) => C.setBotGroups(w, p[1], await body(r))],
    // usage caps per bot per UTC day: {daily_task_cap, daily_spend_usd}; null clears one
    ["PATCH", /^\/bots\/([a-z0-9-]+)\/caps$/, "commander", async (w, p, r) => C.setBotCaps(w, p[1], await body(r))],
    // spend the bots reported: JSON, or CSV at /spend.csv
    ["GET", /^\/spend(\.csv)?$/, "commander", async (w, p) => {
      const report = await C.spend(w);
      return p[1] ? new Response(spendCsv(report), { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="conn-spend.csv"', "cache-control": "no-store" } }) : report;
    }],
    // archive, restore, delete. Delete needs {confirm: "<the bot's name>"} and an archived bot.
    ["POST", /^\/bots\/([a-z0-9-]+)\/archive$/, "commander", (w, p) => C.archiveBot(w, p[1])],
    ["POST", /^\/bots\/([a-z0-9-]+)\/restore$/, "commander", (w, p) => C.restoreBot(w, p[1])],
    ["POST", /^\/bots\/([a-z0-9-]+)\/delete$/, "commander", async (w, p, r) => C.deleteBot(w, p[1], await body(r))],
    // approval rules (migration 0009): owner only. Silent-bot email switch: owner only.
    ["GET", /^\/rules$/, "commander", (w) => C.listRules(w)],
    ["POST", /^\/rules$/, "commander", async (w, _p, r) => C.setRule(w, await body(r))],
    ["DELETE", /^\/rules\/(\d+)$/, "commander", (w, p) => C.deleteRule(w, p[1])],
    ["POST", /^\/settings\/silent-alerts$/, "commander", async (w, _p, r) => C.setSilentAlerts(w, await body(r))],
    ["GET", /^\/groups$/, "commander", (w) => C.listGroups(w)],
    ["POST", /^\/groups$/, "commander", async (w, _p, r) => C.createGroup(w, await body(r))],
    ["PATCH", /^\/groups\/([a-z0-9-]+)$/, "commander", async (w, p, r) => C.updateGroup(w, p[1], await body(r))],
    ["DELETE", /^\/groups\/([a-z0-9-]+)$/, "commander", (w, p, r) => C.deleteGroup(w, p[1], { force: new URL(r.url).searchParams.get("force") ?? false })],
    ["GET", /^\/data\/facts$/, "commander", (w, _p, r) => { const u = new URL(r.url).searchParams;
      return C.listFactData(w, { group: u.get("group") ?? undefined, status: u.get("status") ?? undefined }); }],
    ["GET", /^\/data\/summary$/, "commander", (w) => C.dbSummary(w)],
    ["GET", /^\/log$/, "commander", (w, _p, r) => C.log(w, new URL(r.url).searchParams.get("limit"))],
    ["GET", /^\/profile$/, "commander", (w) => C.profile(w)],
    ["GET", /^\/intake\/questions$/, "commander", (w) => C.intakeQuestions(w)],
    ["POST", /^\/intake\/answers$/, "commander", async (w, _p, r) => C.intakeAnswer(w, await body(r))],
    ["GET", /^\/intake\/recommendation$/, "commander", (w) => C.recommendSetup(w)],
    // organizations and the audit trail (master key)
    ["GET", /^\/orgs$/, "commander", (w) => C.listOrgs(w)],
    ["POST", /^\/orgs$/, "commander", async (w, _p, r) => C.createOrg(w, await body(r))],
    ["GET", /^\/orgs\/rollup$/, "commander", (w) => C.rollup(w)],
    ["PATCH", /^\/orgs\/([a-z0-9-]+)$/, "commander", async (w, p, r) => C.renameOrg(w, p[1], await body(r))],
    ["POST", /^\/orgs\/([a-z0-9-]+)\/current$/, "commander", (w, p) => C.setCurrentOrg(w, p[1])],
    // Export everything: a zip of plain files. ?org=<id> or all (default: X-Conn-Org, else every organization).
    // Master key only. Restricted fact values never come this way: only from the page, signed in.
    ["GET", /^\/export\.zip$/, "commander", async (w, _p, r) => {
      const u = new URL(r.url).searchParams;
      const out = await C.exportZip(w, { org: u.get("org") ?? (orgHeader(r) ? w.org : "all"), include_sensitive: u.get("include_sensitive") ?? false });
      return new Response(out.bytes, { headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="${out.name}"`, "cache-control": "no-store", "x-content-type-options": "nosniff" } });
    }],
    ["GET", /^\/audit(\.csv)?$/, "commander", async (w, p, r) => {
      const u = new URL(r.url).searchParams, g = (k) => u.get(k) ?? undefined;
      const rows = await C.auditQuery(w, { org: g("org"), actor: g("actor"), action: g("action") ?? g("kind"), since: g("since"), until: g("until"), before_id: g("before_id"), limit: g("limit") });
      return p[1] ? new Response(auditCsv(rows), { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="conn-audit.csv"', "cache-control": "no-store" } }) : rows;
    }],
    // the roadmap and feedback (owner-level; the master key acts for the owner)
    ["GET", /^\/roadmap$/, "commander", (w) => P.roadmap(w)],
    ["POST", /^\/roadmap\/([a-z0-9-]+)\/vote$/, "commander", async (w, p, r) => P.vote(w, p[1], await body(r))],
    ["GET", /^\/feedback$/, "commander", (w) => P.myFeedback(w)],
    ["POST", /^\/feedback$/, "commander", async (w, _p, r) => P.submitFeedback(w, await body(r))],
    // the beta admin (account #1 only; refused for every other key): invite codes, the cap, accounts by count
    ["GET", /^\/admin\/invites$/, "commander", (w) => C.inviteList(w)],
    ["POST", /^\/admin\/invites$/, "commander", async (w, _p, r) => C.inviteCreate(w, await body(r))],
    ["POST", /^\/admin\/invites\/(\d+)\/revoke$/, "commander", (w, p) => C.inviteRevoke(w, p[1])],
    ["GET", /^\/admin\/accounts$/, "commander", (w) => C.accountsList(w)],
    // open sign-up: {"open": true, "slots": 20}. The answer is the cap and the round.
    ["POST", /^\/admin\/open-signup$/, "commander", async (w, _p, r) => C.setOpenSignup(w, await body(r))],
    ["GET", /^\/dashboard$/, "commander", (w) => C.dashboard(w)],
    ["GET", /^\/dashboard\/widgets$/, "commander", (w) => C.dashboardList(w)],
    ["POST", /^\/dashboard\/widgets$/, "commander", async (w, _p, r) => C.dashboardAdd(w, await body(r))],
    ["PATCH", /^\/dashboard\/widgets\/(\d+)$/, "commander", async (w, p, r) => C.dashboardUpdate(w, p[1], await body(r))],
    ["DELETE", /^\/dashboard\/widgets\/(\d+)$/, "commander", (w, p) => C.dashboardRemove(w, p[1])],
  ];
  // There is deliberately no route that approves a held result or an owner request: those are the owner's, on the web.
  // There is deliberately no route that edits or deletes an audit row.

  return {
    async fetch(request) {
      const url = new URL(request.url);
      let who = null;
      // An error is counted for the caller's own account (opt-in product data), never another's.
      const countErr = (name) => (core.product?.countFor ? core.product.countFor(who, "error", name) : core.product?.count("error", name));
      try {
        if (url.pathname === "/mcp" || url.pathname === "/mcp/key") return await mcp.fetch(request);
        for (const [method, pattern, kind, handler] of routes) {
          const m = pattern.exec(url.pathname);
          if (!m || method !== request.method) continue;
          if (kind !== "none") {
            who = await core.identify(bearer(request), { org: orgHeader(request), via: "http" });
            if (kind === "commander" && who.role !== "commander") throw new ConnError(403, "Refused: only the commander key can do this. A bridge key cannot.");
            if (kind === "bot" && who.role !== "bot") throw new ConnError(403, "Refused: this needs a bridge key.");
          }
          const out = await handler(who, m, request);
          return out instanceof Response ? out : json(out);
        }
        return json({ error: "Not found." }, 404);
      } catch (e) {
        if (e instanceof ConnError) { await countErr(`api ${e.status}`); return json({ error: e.message, ...(e.detail ?? {}) }, e.status); }
        await countErr("server 500");
        console.error(e);
        return json({ error: "Something went wrong on the server." }, 500);
      }
    },
  };
}
