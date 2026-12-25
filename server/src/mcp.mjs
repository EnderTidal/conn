// MCP door to the core. Same rules as the HTTP routes: every tool calls core.mjs.
// A key can come in the connection header (Authorization: Bearer ...) or as the `key` argument.
// /mcp: the header door. With no Authorization header it answers 401 with a WWW-Authenticate header
//   pointing to the protected resource metadata, so ChatGPT, Claude.ai and Grok start their sign-in
//   (OAuth, migration 0015). A key in the header works exactly as before. A sign-in token (conn_at_) from a
//   connected app works here only, and an expired or revoked one gets a 401 so the app refreshes or signs in.
// /mcp/key: the same server for clients that cannot send a header: the key goes in each call's key argument.
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { ConnError } from "./core.mjs";
import { isOAuthToken, resourceOf, SCOPE } from "./oauth.mjs";
import { MCP_INSTRUCTIONS, ceoGuide, botPrompt, SCOPE_NEXT } from "./ceo-guide.mjs";

const reply = (data) => ({ content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }] });
const refuse = (text) => ({ isError: true, content: [{ type: "text", text }] });
// An org command key's organization, for the playbook's "bound to" section. The master key: null.
const boundOf = (w) => (w?.orgKey ? { id: w.orgKey, name: w.orgName ?? w.orgKey, app: !!w.oauth } : null);

export function createMcp(core) {
  // The four admin tools are listed only when the connection header carries an admin account's master key.
  // Every other caller (an org command key, a sign-in token, a bridge key, a non-admin account, or /mcp/key
  // with no header) never sees them; the admin check on each call stays as the second guard.
  async function adminConnection(headerKey, oauthResource) {
    if (!headerKey || !core.isAdmin || !core.commander?.inviteCreate) return false;
    try {
      const w = await core.identify(headerKey, { via: "mcp", oauthResource });
      return w.role === "commander" && !w.orgKey && !w.oauth && (await core.isAdmin(w.account ?? "owner"));
    } catch (e) { if (e instanceof ConnError) return false; throw e; }
  }

  async function createServer({ authInfo, requestInfo } = {}) {
    const headerKey = authInfo?.token;
    let origin = "", oauthResource;
    try { const u = new URL(requestInfo?.url ?? ""); origin = u.origin; if (u.pathname === "/mcp") oauthResource = resourceOf(origin); } catch {}
    const showAdmin = await adminConnection(headerKey, oauthResource);
    // The instructions go to every client at initialize, before any key is checked: they hold no key.
    const server = new McpServer({ name: "conn", version: "0.1.0" }, { instructions: MCP_INSTRUCTIONS });
    const key = z.string().max(200).optional().describe("Your bridge key or commander key. Leave out if this connection already sends one.");
    const org = z.string().max(40).optional().describe("Organization id, e.g. work. Master key: leave out for the current one. An org command key or a bridge key works only in its own.");
    const files = z.array(z.object({ name: z.string().max(200).describe("e.g. leads.csv"), mime: z.string().max(120).optional(),
      content_base64: z.string().describe("The file, base64") })).max(10).optional()
      .describe("CSV, XLSX, JSON, PDF, PNG, JPG, TXT or MD. 1.5 MB a file, 5 MB for one result. Bigger: split it, or send a link in the result.");
    const table = z.object({ columns: z.array(z.string().max(200)).min(1).max(50), rows: z.array(z.array(z.any())).max(5000) }).optional()
      .describe("Spreadsheet-like data. The owner sees it as a table with a CSV download.");
    const claim_id = z.string().max(100).describe("The claim_id you got from conn_get_next_task.");
    const spend_usd = z.number().min(0).max(10000).optional().describe("Dollars you spent since your last report, as you know it. Reported by you; the owner sees it labeled so.");
    const tokens = z.number().int().min(0).optional().describe("Tokens you used since your last report.");

    // Wraps a tool: work out who is calling, then run the core function. Errors become refusals.
    const tool = (name, description, shape, run, readOnly = false) => server.registerTool(name, {
      description, inputSchema: z.object({ ...shape, key, org }), annotations: { readOnlyHint: readOnly, openWorldHint: false },
    }, async (args) => {
      let who = null;
      const countErr = (name) => (core.product?.countFor ? core.product.countFor(who, "error", name) : core.product?.count("error", name));
      try {
        if (headerKey && args.key && headerKey !== args.key) throw new ConnError(401, "Refused: two different keys were sent.");
        who = await core.identify(headerKey || args.key, { org: args.org, via: "mcp", oauthResource });
        return reply(await run(who, args));
      } catch (e) {
        if (e instanceof ConnError) { await countErr("mcp refused"); return refuse(e.message); }
        await countErr("mcp 500");
        console.error(e); return refuse("Something went wrong on the server.");
      }
    });
    const B = core.bot, C = core.commander;

    // ----- tools for bots (bridge key) -----
    tool("conn_check_in", "Start every task here. Returns which bot you are, your instructions, the current value of every business fact you may use, and rules_version. If it says your rules changed, call conn_read_rules.",
      {}, (w) => B.checkIn(w), true);
    // The same as GET /os. Reading it acknowledges the rules version, so the "your rules changed" notice stops.
    tool("conn_read_rules", "Your rules page: instructions, your limits (what you may do, what needs the owner, your caps), how to keep tasks cheap, how to report spend, and the routes. Read it when your check-in says your rules changed; reading it acknowledges the new rules_version.",
      {}, (w) => B.os(w));
    tool("conn_get_fact", "Returns the current value of one business fact, such as business_hours, if your bridge key allows it.",
      { name: z.string().max(100).describe("Fact name, e.g. business_hours") }, (w, a) => B.getFact(w, a.name), true);
    tool("conn_get_next_task", "Claims your next task. Returns the task, its playbook (newest version), your facts (only the ones the task names, when it names any) and a claim_id. Returns task null when nothing waits. Over your daily cap it refuses with cap reached and the reset time.",
      {}, (w) => B.claimNext(w));
    tool("conn_report_progress", "Posts a short progress note on a task you hold. Can carry files, for work that comes in parts.",
      { task_id: z.number().int(), claim_id, note: z.string().max(2000), files, spend_usd, tokens }, (w, a) => B.progress(w, a.task_id, a));
    tool("conn_report_result", "Reports the result of a task you hold. Include proof (what you did and where to check it). A result without proof is held for review. Could not do it (blocked, impossible, not allowed, or it needs the owner)? Send status \"failed\" with the reason in result; never invent one. Attach files (a spreadsheet, a PDF, images) and/or a table.",
      { task_id: z.number().int(), claim_id, result: z.string().max(50000), proof: z.string().max(20000).optional(),
        status: z.enum(["done", "failed"]).optional(), files, table, spend_usd, tokens }, (w, a) => B.result(w, a.task_id, a));
    tool("conn_ask_owner", "Pauses a task you hold with a question for the owner, instead of failing, when a person can unblock you: a login wall (ask them to sign in on your computer), an unclear brief, or a yes you need before you act. Never ask for a password, code or key. The task waits; when they answer, conn_check_in lists the answer and conn_get_next_task hands the task back with the same claim_id.",
      { task_id: z.number().int(), claim_id, question: z.string().max(2000) }, (w, a) => B.ask(w, a.task_id, a));
    // ----- the wiki (migration 0016): a bot reads the pages shared with it; the CEO bot reads and edits them all -----
    const slug = z.string().max(60).describe("The page's name in its link, e.g. quote-follow-up");
    tool("conn_wiki_list", "Lists the wiki pages: the owner's SOPs, checklists and how-tos. A bot sees the pages shared with all bots or its groups; a commander key sees every page with who can read it.",
      {}, (w) => (w.role === "commander" ? C.wikiList(w) : B.wikiList(w)), true);
    tool("conn_wiki_read", "Reads one wiki page (title, version and Markdown body). Read the SOP before work it covers.",
      { slug }, (w, a) => (w.role === "commander" ? C.wikiGet(w, a.slug) : B.wikiGet(w, a.slug)), true);
    tool("conn_wiki_save", "Commander key only. Makes or changes a wiki page. Leave out slug to make a new page named from its title. Give base_version (the version you read) to change a page safely: a newer save is refused, not overwritten. Share it with all bots (all_bots) or chosen groups (groups). No passwords, keys or card numbers.",
      { slug: slug.optional(), title: z.string().max(120).optional(), body: z.string().max(100000).optional().describe("Markdown"), all_bots: z.boolean().optional(),
        groups: z.array(z.string().max(40)).max(100).optional().describe("Group ids that may read it"), base_version: z.number().int().optional() },
      (w, a) => (a.slug ? C.wikiSave(w, a.slug, { ...a, create: true }) : C.wikiCreate(w, a)));
    tool("conn_wiki_history", "Commander key only. The saved versions of a wiki page, newest first (the newest 20 are kept).",
      { slug }, (w, a) => C.wikiHistory(w, a.slug), true);
    tool("conn_wiki_delete", "Commander key only. Deletes a wiki page and its history. Ask the owner first.",
      { slug }, (w, a) => C.wikiDelete(w, a.slug));
    // ----- the corpus (migration 0017): business tables. A bot goes as far as its rights on each table; the CEO bot sets up and fills them all, rights included.
    // The CEO bot also approves or rejects the rows bots suggest -----
    const tableId = z.string().max(60).describe("The table's id from conn_corpus_list, e.g. customers");
    tool("conn_corpus_list", "Lists the business tables (people, customers, offerings, vendors, places, facts and any the owner added) with their columns and row counts. A bot sees the tables it may use, and you_may says what it may do in each: read, add, change, delete. A commander key sees every table, the rights each group has, and how many rows wait for the owner.",
      {}, (w) => (w.role === "commander" ? C.corpusList(w) : B.corpusList(w)), true);
    tool("conn_corpus_read", "Reads the approved rows of one business table. q searches; for more rows pass next_after back as after.",
      { table: tableId, q: z.string().max(100).optional(), after: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(500).optional().describe("Rows a page, default 200") },
      (w, a) => (w.role === "commander" ? C.corpusRead(w, a.table, a) : B.corpusRead(w, a.table, a)), true);
    tool("conn_corpus_suggest", "Suggests a new row for a business table, or a change to one (row_id). With a commander key it always waits: use it when the owner should decide. For a bot it is the same as conn_corpus_row_save: its rights on the table decide. For facts it suggests a fact. No passwords, keys, bank or card numbers.",
      { table: tableId, values: z.record(z.string().max(60), z.string().max(2000)).describe("Column id to text, e.g. {\"name\": \"Smith\", \"phone\": \"555-0100\"}. For facts: name and value."),
        row_id: z.number().int().optional().describe("The row to change. Leave out for a new row."), wiki: z.array(z.string().max(60)).max(10).optional().describe("Slugs of wiki pages to link"),
        source: z.string().max(500).optional().describe("Where you learned it") },
      (w, a) => (w.role === "commander" ? C.corpusSuggest(w, a.table, a) : B.corpusSuggest(w, a.table, a)));
    const level = z.enum(["no", "approval", "direct"]).optional().describe("no: refused. approval: waits for a yes from the owner or their CEO bot. direct: counts at once.");
    const tableRights = z.object({ read: z.boolean().optional(), add: level, change: level, delete: level }).nullable();
    tool("conn_corpus_table_save", "Commander key only. Sets up the business tables. Leave out table to add a new one (give name and add_columns). With table, changes it: rename it, add columns, rename, hide or show a column, hide or show the whole table, or set what bots may do in it (rights). Hiding keeps everything; nothing here deletes a column or a table. A new table gives no bot any right. Give base_version (the version you read) to change it safely: a newer save is refused, not overwritten. Conn holds two kinds of rights for the owner: \"direct\", and any new right in a table marked personal (People and Customers are). Those answer status waiting_on_owner with a request_id: tell the owner it waits for their OK on the Business info page. The rest of what you sent is saved.",
      { table: tableId.optional(), name: z.string().max(60).optional(), description: z.string().max(300).optional().describe("What the table is for"),
        add_columns: z.array(z.string().max(60)).max(30).optional().describe("Names of new columns, e.g. [\"Name\", \"Expires\"]"),
        columns: z.array(z.object({ id: z.string().max(60), name: z.string().max(60).optional(), hidden: z.boolean().optional() })).max(30).optional().describe("Changes to columns that exist, by column id. Columns you leave out stay as they are."),
        hidden: z.boolean().optional().describe("true hides the table from every bot and keeps its rows; false shows it again"),
        rights: z.object({ all_bots: tableRights.optional(), groups: z.record(z.string().max(40), tableRights).optional() }).optional().describe("Rights for every bot (all_bots) and by group id (groups), e.g. {\"groups\": {\"sales\": {\"read\": true, \"add\": \"direct\", \"change\": \"approval\", \"delete\": \"no\"}}}. Groups and actions you leave out stay as they are; null takes all of a group's rights away. A bot in several groups gets the most any of them allows."),
        personal: z.boolean().optional().describe("Only the owner sets this, on the web. Sending it is refused."),
        base_version: z.number().int().optional() },
      (w, a) => (a.table ? C.corpusTableSave(w, a.table, a) : C.corpusTableCreate(w, a)));
    tool("conn_corpus_row_save", "Adds a row to a business table, or changes one (row_id). With a commander key it counts at once. For a bot, its rights on the table decide: it counts at once (status applied), waits for the owner (status suggested) or is refused. Columns you leave out keep their value; empty text clears one. Give base_version (the row's version) to change it safely. Write only what the owner told you or a source they gave you. No passwords, keys, bank or card numbers, or health details. For facts use conn_suggest_fact.",
      { table: tableId, row_id: z.number().int().optional().describe("The row to change. Leave out to add a row."),
        values: z.record(z.string().max(60), z.string().max(2000)).optional().describe("Column id to text, e.g. {\"name\": \"Smith\", \"phone\": \"555-0100\"}"),
        wiki: z.array(z.string().max(60)).max(10).optional().describe("Slugs of the wiki pages to link: the full list (a bot's list is added to what is there). Leave out to keep the links as they are."), base_version: z.number().int().optional(),
        source: z.string().max(500).optional().describe("Where you learned it. The owner sees it when the row waits for approval.") },
      (w, a) => { const X = w.role === "commander" ? C : B; return a.row_id === undefined ? X.corpusRowAdd(w, a.table, a) : X.corpusRowSave(w, a.table, a.row_id, a); });
    tool("conn_corpus_row_delete", "Deletes one row of a business table for good, with the suggestions made for it. With a commander key it is not deleted yet: Conn holds it for the owner and answers status waiting_on_owner with a request_id. Tell the owner it waits for their OK on the Business info page. For a bot, its rights on the table decide: at once, after a yes from the owner or their CEO bot, or refused.",
      { table: tableId, row_id: z.number().int(), base_version: z.number().int().optional(), source: z.string().max(500).optional().describe("Why. The owner sees it when the delete waits for approval.") },
      (w, a) => (w.role === "commander" ? C : B).corpusRowDelete(w, a.table, a.row_id, a));
    const suggestionId = z.number().int().min(1).describe("The suggestion's id from conn_corpus_suggestions");
    tool("conn_corpus_suggestions", "Commander key only. Lists the rows bots suggested for the business tables that wait for a yes, oldest first: values is what the bot suggests, now is the row as it is today (for a change or a delete), with the source and which bot asked. For more pass next_after back as after. Suggested facts: conn_facts_suggestions.",
      { table: tableId.optional(), after: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(200).optional().describe("How many, default 50") }, (w, a) => C.corpusSuggestions(w, a), true);
    tool("conn_corpus_approve", "Commander key only. Approves one suggested row: the new row or the change counts at once. Read it in conn_corpus_suggestions first and check it against what the owner or their files say. A suggested delete is refused here: only the owner approves deletes, on the web. For a fact use conn_facts_approve.",
      { suggestion_id: suggestionId }, (w, a) => C.corpusApprove(w, a.suggestion_id));
    tool("conn_corpus_reject", "Commander key only. Rejects one suggested row: nothing changes in the table. You may give a short reason. It is kept in the audit trail, so leave the row's values and personal details out of it.",
      { suggestion_id: suggestionId, reason: z.string().max(300).optional() }, (w, a) => C.corpusReject(w, a.suggestion_id, a));
    tool("conn_corpus_requests", "Commander key only. Read only. What you asked for that only the owner can allow (deleting a row, direct rights, rights in a personal table), newest first, with the outcome: waiting_on_owner, approved, rejected or closed (the row was already gone). No key can approve one: the owner does, on the Business info page. For more pass next_before back as before.",
      { status: z.enum(["waiting_on_owner", "approved", "rejected", "closed"]).optional(), before: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(200).optional().describe("How many, default 50") }, (w, a) => C.corpusRequests(w, a), true);
    tool("conn_suggest_fact", "Proposes a new or changed business fact, with where you found it. Nothing changes until the owner or their CEO bot approves.",
      { name: z.string().max(64), value: z.string().max(5000), source: z.string().max(500).optional() },
      (w, a) => (w.role === "commander" ? C.suggestFact(w, a) : B.suggestFact(w, a)));
    // Suggested facts are decided the same way as suggested rows.
    const factId = z.number().int().min(1).describe("The suggestion's id from conn_facts_suggestions");
    tool("conn_facts_suggestions", "Commander key only. Lists the suggested facts that wait for a yes, oldest first: value is what is suggested, now is the fact as it is today, with the source and who suggested it. A restricted value is left out (value_withheld): the owner sees it on the page. For more pass next_after back as after.",
      { after: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(200).optional().describe("How many, default 50") }, (w, a) => C.factSuggestions(w, a), true);
    tool("conn_facts_approve", "Commander key only. Approves one suggested fact: every bot whose group holds it gets the new value. Read it in conn_facts_suggestions first and check it against what the owner or their files say. Ask the owner first when it holds personal details or its value is withheld.",
      { suggestion_id: factId }, (w, a) => C.factApprove(w, a.suggestion_id));
    tool("conn_facts_reject", "Commander key only. Rejects one suggested fact: nothing changes. You may give a short reason. It is kept in the audit trail, so leave the values and personal details out of it.",
      { suggestion_id: factId, reason: z.string().max(300).optional() }, (w, a) => C.factReject(w, a.suggestion_id, a));

    // ----- the CEO playbook: the same text as the prompt conn_ceo_start and GET /guide/ceo -----
    // A bridge key gets its own rules page instead, never the CEO playbook.
    tool("conn_guide", "Read this first with a master key: the CEO bot playbook. How to run this owner's fleet: first steps, making and connecting bots, tasks, proof and approval, teaching Conn the business, rules, locks and caps. With a bridge key it returns your rules page instead.",
      {}, (w) => (w.role === "commander" ? ceoGuide(origin, boundOf(w)) : B.os(w)), true);

    // ----- tools for the commander (commander key) -----
    tool("conn_list_bots", "Shows every bot, its status, its last check-in and what it may do in the business tables (table_rights). \"no table rights yet\" means nobody has scoped it: offer to, with conn_bot_scope_suggest.", {}, (w) => C.listBots(w), true);
    // A bot and its one-time connect code, with the prompt the owner pastes into that bot's existing chat.
    const withPrompt = (made, name, every) => ({ ...made, connect_prompt: botPrompt(origin, made.enroll_code, name, every ?? 5),
      how_to_connect: "Give the owner connect_prompt and ask them to paste it into this bot's existing chat (Grok, ChatGPT, Claude). The bot keeps its memory. The code works once, for 30 minutes." });
    tool("conn_bot_scope_suggest", "Read only. Use it when the owner wants a new bot, before or right after you make it. Give name and purpose, or bot_id for a bot that exists. It returns the questions to ask the owner, the business tables, the groups with their rights now, and a suggested small starting set of rights. It sets nothing: confirm with the owner, then use conn_corpus_table_save.",
      { bot_id: z.string().max(40).optional(), name: z.string().max(80).optional(), purpose: z.string().max(2000).optional().describe("What the owner wants the bot to do, in their words") },
      (w, a) => C.botScope(w, a), true);
    tool("conn_bot_create", "Makes a bot with its instructions and groups. Scope it first, or right after: ask the owner what the bot is for, which groups it belongs in, and for each business table whether it may read, add, change or delete rows, and at which level (no, with approval, straight in). Come with a suggestion, not a blank form: conn_bot_scope_suggest gives you one, and this tool's answer carries it under scope. A new bot has only the rights its groups have. Answers a one-time connect code (works once, 30 minutes) and connect_prompt: the owner pastes it into the bot's existing chat, and the bot trades the code for its own key.",
      { name: z.string().max(80).describe("e.g. Quote Bot"), instructions: z.string().max(20000).optional().describe("What this bot does, in plain words"),
        groups: z.array(z.string().max(40)).max(50).optional().describe("Group ids. Its groups decide which facts it sees and what it may do in the business tables."),
        check_in_every_minutes: z.number().int().optional().describe("1, 5, 15, 30 or 60. Default 5.") },
      async (w, a) => { const made = await C.createBot(w, a); return { next: SCOPE_NEXT, ...withPrompt(made, made.bot.name, made.bot.check_in_every_minutes), scope: await C.botScope(w, { bot_id: made.bot.id }) }; });
    tool("conn_bot_new_code", "A fresh one-time connect code for a bot, with its connect_prompt. When the bot uses it, its old key stops working. If the answer says table_rights is \"no table rights yet\", scope the bot with the owner: conn_bot_scope_suggest.",
      { bot_id: z.string().max(40) },
      async (w, a) => { const made = await C.newEnrollCode(w, a.bot_id); const b = (await C.listBots(w)).find((x) => x.id === a.bot_id);
        return { ...withPrompt(made, b?.name ?? a.bot_id, b?.check_in_every_minutes), table_rights: b?.table_rights }; });
    tool("conn_assign_task", "Gives a bot a job. The bot picks it up on its next check.",
      { to: z.string().max(40).describe("Bot id"), title: z.string().max(200), brief: z.string().max(20000).optional(),
        priority: z.enum(["normal", "urgent"]).optional(), playbook: z.string().max(100).optional(),
        kind: z.string().max(40).optional().describe("A short name for the kind of work, such as money, customer or lead. Approval rules match on it."),
        facts: z.array(z.string().max(64)).max(200).optional().describe("Fact names the bot should get with this task, e.g. [\"price_list\"]. Leave out for all its granted facts."),
        files: z.array(z.object({ name: z.string().max(200), content: z.string().describe("base64") })).max(10).optional() },
      (w, a) => C.assignTask(w, a));
    tool("conn_get_task", "Shows one task in full, with its progress, result and proof.", { task_id: z.number().int() }, (w, a) => C.getTask(w, a.task_id), true);
    tool("conn_task_answer", "Answers a question a bot asked the owner (a task waiting_on_owner; conn_fleet_status lists them under needs_your_ok.questions). Send only the owner's own answer, in their words. The task goes back to the same bot, which picks the answer up on its next check-in. Never put a password, key or card number in an answer.",
      { task_id: z.number().int(), answer: z.string().max(5000).describe("The owner's answer") }, (w, a) => C.answerTask(w, a.task_id, a));
    tool("conn_bot_caps", "Sets a bot's daily caps, per UTC day: daily_task_cap (tasks it may claim) and daily_spend_usd (reported spend in dollars). Send null to clear one. At the cap the bot is refused until the reset and shows as capped on the board.",
      { bot_id: z.string().max(40), daily_task_cap: z.number().int().min(1).max(100000).nullable().optional(), daily_spend_usd: z.number().positive().max(100000).nullable().optional() },
      (w, a) => C.setBotCaps(w, a.bot_id, { daily_task_cap: a.daily_task_cap, daily_spend_usd: a.daily_spend_usd }));
    tool("conn_spend_read", "Reads the spend the bots reported: per bot and for the organization, today, this week and this month. Labeled as reported by the bots.",
      {}, (w) => C.spend(w), true);
    tool("conn_fleet_status", "Shows what is running, stuck or waiting on the owner, and flags silent bots.", {}, (w) => C.fleetStatus(w), true);

    // ----- resource locks: a named lock a bot holds for a lease of 1 to 60 minutes -----
    const lockName = z.string().max(100).describe("Lock name, e.g. browser:gmail-main or doc:handbook");
    const leaseMinutes = z.number().int().min(1).max(60).optional().describe("Lease in minutes, 1 to 60. Default 10.");
    tool("conn_lock_take", "Takes a named lock for a lease of 1 to 60 minutes. Nobody else in your organization gets it until you release it or the lease runs out. Answers ok and who holds it until when; if it is taken, ok is false.",
      { name: lockName, minutes: leaseMinutes }, (w, a) => B.lockTake(w, a));
    tool("conn_lock_renew", "Renews a lock you hold, for a new lease from now. Refused if it has run out: take it again.",
      { name: lockName, minutes: leaseMinutes }, (w, a) => B.lockRenew(w, a));
    tool("conn_lock_release", "Gives back a lock you hold.", { name: lockName }, (w, a) => B.lockRelease(w, a));
    tool("conn_locks_list", "Lists the locks held right now in your organization: name, holder and when each runs out.",
      {}, (w) => (w.role === "commander" ? C.lockList(w) : B.lockList(w)), true);
    tool("conn_lock_break", "Owner only (commander key). Breaks a lock a bot holds. It is audited.", { name: lockName }, (w, a) => C.lockBreak(w, a.name));

    // ----- task chains (commander key): a list of 2 to 10 steps, each one a bot and its task -----
    tool("conn_chain_create", "Makes a chain of 2 to 10 steps. Step 1 is assigned now. When a step is accepted (done with proof, or approved), the next step's task is made for its bot, with the previous result and its files in the brief. A failed step stops the chain and flags it. In a later step's brief, {{result}} is where the previous result goes; otherwise it is added at the end.",
      { steps: z.array(z.object({ to: z.string().max(40).describe("Bot id"), title: z.string().max(200),
          brief: z.string().max(20000).optional().describe("Step 1: the brief. Later steps: the brief template."),
          kind: z.string().max(40).optional().describe("The kind of work for this step, such as money. Approval rules match on it.") })).min(2).max(10),
        priority: z.enum(["normal", "urgent"]).optional() },
      (w, a) => C.createChain(w, a));

    // ----- organizations: one owner, several organizations (Overall, Personal, Work, Side ...) -----
    tool("conn_orgs_list", "Lists your organizations: id, name, which one is current, and which one this call acted on. Every other tool takes an org argument.",
      {}, (w) => C.listOrgs(w), true);
    tool("conn_org_create", "Makes a new, empty organization with its own bots, groups, facts, tasks, playbooks, board and log.",
      { name: z.string().max(60), id: z.string().max(40).optional().describe("Leave out to make one from the name") }, (w, a) => C.createOrg(w, a));
    tool("conn_org_rename", "Renames an organization. Its id stays the same.",
      { org_id: z.string().max(40), name: z.string().max(60) }, (w, a) => C.renameOrg(w, a.org_id, a));
    tool("conn_orgs_rollup", "Scoreboard numbers for every organization at once: bots active and silent, tasks waiting, working, to review and done, facts and suggestions waiting.",
      {}, (w) => C.rollup(w), true);
    tool("conn_audit_query", "Reads the audit trail (read only): who did what, when, in which organization, with before and after. Filter by filter_org (an id, 'owner' for owner-level rows, or leave out for all), actor (e.g. bot:quote-bot, master key, owner:sam), action, and since/until (ISO time).",
      { filter_org: z.string().max(40).optional().describe("Organization to read. Leave out for all."), actor: z.string().max(80).optional(), action: z.string().max(60).optional(),
        since: z.string().max(40).optional(), until: z.string().max(40).optional(), limit: z.number().int().min(1).max(1000).optional() },
      (w, a) => C.auditQuery(w, { ...a, org: a.filter_org ?? "all" }), true);

    // ----- archive, restore, delete a bot -----
    tool("conn_bot_archive", "Archives a bot: its key is revoked, it leaves the board and the pickers, its tasks and history are kept. Restore it any time.",
      { bot_id: z.string().max(40) }, (w, a) => C.archiveBot(w, a.bot_id));
    tool("conn_bot_restore", "Restores an archived bot. It gets a new one-time connect code (its old key never works again).",
      { bot_id: z.string().max(40) }, (w, a) => C.restoreBot(w, a.bot_id));
    tool("conn_bot_delete", "Deletes an archived bot for good. Only an archived bot, and confirm_name must be the bot's name exactly. Its tasks and the audit trail are kept.",
      { bot_id: z.string().max(40), confirm_name: z.string().max(80).describe("The bot's name, typed exactly, e.g. Quote Bot") }, (w, a) => C.deleteBot(w, a.bot_id, { confirm: a.confirm_name }));

    // ----- approval rules (migration 0009): which kinds of work need your OK. Owner (master key) only. -----
    if (C.listRules) {
      tool("conn_rules_list", "Lists the approval rules of this organization: which kind of work (or every kind) in which group (or any group) is auto_ok or needs_owner. Any matching needs_owner rule beats every auto_ok rule.", {}, (w) => C.listRules(w), true);
      tool("conn_rule_set", "Sets an approval rule for this organization. auto_ok: a result with proof is accepted with no review. needs_owner: it always waits for the owner, even with proof (use it for money and anything customer-facing). needs_owner always beats auto_ok: if any needs_owner rule matches the bot and the kind, the result waits, whatever the order or how specific the auto_ok rule is. Facts are never a rule: the owner or the CEO bot approves each one. One rule per group and kind; setting it again changes it.",
        { kind: z.string().max(40).describe("A kind such as money, customer or lead, or * for every kind"), action: z.enum(["auto_ok", "needs_owner"]),
          group: z.string().max(40).optional().describe("A group id, or leave out for any group") }, (w, a) => C.setRule(w, a));
      tool("conn_rule_delete", "Deletes an approval rule of this organization by its id, from conn_rules_list.", { rule_id: z.number().int() }, (w, a) => C.deleteRule(w, a.rule_id));
    }
    tool("conn_bot_move", "Moves a bot to another of your organizations, with its waiting tasks. Its key keeps working there. It leaves its groups (groups belong to one organization). Done tasks, files and the audit trail stay. Pass org for the organization it is in now.",
      { bot_id: z.string().max(40), to_org: z.string().max(40).describe("The organization to move it to, e.g. side") }, (w, a) => C.moveBot(w, a.bot_id, { org: a.to_org }));

    // ----- the roadmap and feedback, for the owner's AI (master key) -----
    tool("conn_roadmap_read", "Reads the Conn roadmap: Live, Next and Later, with votes and whether the owner voted.", {}, (w) => core.product.roadmap(w), true);
    tool("conn_feedback_submit", "Sends feedback to the Conn team for the owner: an idea, a bug, praise or other, up to 2,000 characters, with an optional 1 to 5 rating and roadmap item. Ask the owner first; send only what they want sent.",
      { kind: z.enum(["idea", "bug", "praise", "other"]), text: z.string().max(2000), rating: z.number().int().min(1).max(5).optional(),
        roadmap_item: z.string().max(60).optional().describe("A roadmap item id from conn_roadmap_read") },
      (w, a) => core.product.submitFeedback(w, a));

    // ----- the beta admin: invite codes and the accounts list. Account #1 (the site admin) only. -----
    // Listed only on an admin master-key connection; each call is still refused for anyone else.
    if (C.inviteCreate && showAdmin) {
      tool("conn_invite_create", "Admin only. Makes a beta invite code: single or multi-use, with an expiry. The code is shown once, in this answer.",
        { max_uses: z.number().int().min(1).max(100).optional().describe("Default 1"), expires_in_days: z.number().int().min(1).max(90).optional().describe("Default 14"),
          note: z.string().max(200).optional().describe("Who it is for") }, (w, a) => C.inviteCreate(w, a));
      tool("conn_invite_list", "Admin only. Lists invite codes (last 4 characters only), uses, expiry and state, plus how many accounts exist and the cap.",
        {}, (w) => C.inviteList(w), true);
      tool("conn_invite_revoke", "Admin only. Revokes an invite code. It stops working at once.", { invite_id: z.number().int() }, (w, a) => C.inviteRevoke(w, a.invite_id));
      tool("conn_accounts_list", "Admin only. Lists accounts with counts: created, bots, tasks, last active. Never another account's data.", {}, (w) => C.accountsList(w), true);
    }

    // ----- groups (roles): which facts a bot may see. A bot sees the union of its groups' facts. -----
    const gid = z.string().max(40).describe("Group id, e.g. front-desk");
    const facts = z.array(z.string().max(64)).max(200).describe("Fact names its members may see, e.g. [\"business_hours\", \"price_list\"]");
    tool("conn_groups_list", "Shows every group (role): its id, name, description, the facts its members may see, and which bots are in it.",
      {}, (w) => C.listGroups(w), true);
    tool("conn_group_create", "Makes a group (role) that holds a set of facts. Put bots in it with conn_bot_set_groups.",
      { name: z.string().max(80), id: z.string().max(40).optional().describe("Leave out to make one from the name"),
        description: z.string().max(500).optional(), facts: facts.optional() }, (w, a) => C.createGroup(w, a));
    tool("conn_group_update", "Changes a group's name, description or facts. The facts you send replace its list. Members get the change on their next request.",
      { group_id: gid, name: z.string().max(80).optional(), description: z.string().max(500).optional(), facts: facts.optional() },
      (w, a) => C.updateGroup(w, a.group_id, a));
    tool("conn_group_delete", "Deletes a group. Refused while bots are in it, unless force is true; then they lose its facts on their next request.",
      { group_id: gid, force: z.boolean().optional() }, (w, a) => C.deleteGroup(w, a.group_id, a));
    tool("conn_bot_set_check_in", "Sets how often a bot checks in for work: 1, 5, 15 or 30 minutes, or 60 (one hour). Default 5. It is flagged silent after about 3 missed check-ins.",
      { bot_id: z.string().max(40), minutes: z.number().int().describe("1, 5, 15, 30 or 60") }, (w, a) => C.updateBot(w, a.bot_id, { check_in_every_minutes: a.minutes }));
    tool("conn_bot_set_groups", "Sets exactly which groups a bot is in. Its facts become the union of those groups' facts, and its table rights the most any of them allows, from its next request.",
      { bot_id: z.string().max(40), groups: z.array(gid).max(50) }, (w, a) => C.setBotGroups(w, a.bot_id, a));

    // ----- data sources: an API key stored once, used by bots through Conn. A bot never sees the key. -----
    const sourceName = z.string().max(40).describe("Data source name, e.g. quotes-api");
    tool("conn_sources_list", "Master key: lists the data sources: each API's base address, how its key is sent, the last 4 characters of the key, the rate, and which groups may read or update it. Never the key itself. Bot key: lists the sources you may call and your access to each.",
      {}, (w) => (w.role === "commander" ? C.listSources(w) : B.listSources(w)), true);
    tool("conn_source_create", "Stores an API key once in Conn as a data source, so bots can call that API through Conn without ever seeing the key. The key is encrypted at rest and never shown again. Each key you store is yours to approve. Conn never shows it to a bot.",
      { name: sourceName, base_url: z.string().max(300).describe("https address of the API, e.g. https://api.example.com/v1"),
        auth_style: z.enum(["bearer", "header", "query"]).describe("bearer: Authorization: Bearer <key>; header: a header named auth_name; query: a query parameter named auth_name"),
        auth_name: z.string().max(64).optional().describe("Header or query parameter name, for header and query styles"),
        secret: z.string().max(2000).describe("The key or token the service gave you"),
        rate_per_minute: z.number().int().min(1).max(600).optional().describe("Calls a minute across all bots. Default 60.") },
      (w, a) => C.createSource(w, a));
    tool("conn_source_rotate", "Replaces a data source's key. Every bot keeps working on its next call; none needs a change.",
      { name: sourceName, secret: z.string().max(2000).describe("The new key or token") }, (w, a) => C.rotateSource(w, a.name, a));
    tool("conn_source_grant", "Lets a group read a data source (GET only) or update it (every method). level none takes the grant away. Applies on each bot's next call.",
      { name: sourceName, group: gid, level: z.enum(["read", "update", "none"]) }, (w, a) => C.grantSource(w, a.name, a));
    tool("conn_source_delete", "Deletes a data source, its key and its grants. Bots that used it are refused from then on. The audit trail is kept.",
      { name: sourceName }, (w, a) => C.deleteSource(w, a.name));
    tool("conn_source_call", "For a bot: calls an API the owner stored (a data source your groups allow). Conn adds the key. path is relative to the API's base address, such as /orders/42, with no scheme or host. query is an object. GET needs read access; POST, PUT, PATCH and DELETE need update. 20 seconds a call, answers up to 1 MB.",
      { name: sourceName, method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(), path: z.string().max(2000).optional(),
        query: z.record(z.string(), z.any()).optional(), body: z.any().optional() },
      (w, a) => B.callSource(w, a.name, a));

    // ----- data: what Conn holds. Read only: a fact is added with conn_suggest_fact and decided with conn_facts_approve or conn_facts_reject. -----
    tool("conn_facts_list", "Lists the business facts Conn holds and the suggestions waiting for the owner: value, which groups see each fact, and where it came from. Filter by group or status.",
      { group: gid.optional(), status: z.enum(["all", "approved", "suggested"]).optional() }, (w, a) => C.listFactData(w, a), true);
    tool("conn_db_summary", "Counts everything Conn holds: facts, suggestions waiting, bots, groups, tasks, playbooks, board widgets and log entries.",
      {}, (w) => C.dbSummary(w), true);

    // ----- the owner's board: the commander builds it, the owner watches it -----
    const config = z.record(z.string(), z.any()).optional().describe(
      "Widget settings. dial: {metric, max?, warn?, alarm?, good?: 'high'|'low'}. counter: {metric, alert_at?}. " +
      "leaderboard: {rank_by?: 'tasks_done'|'success_rate'|'speed', limit?: 1-10}. gear: {bots?: [bot ids]}. feed: {limit?: 3-30}. spend: {period?: 'today'|'week'|'month', bot?: bot id}. " +
      "Any kind: size?: 'normal'|'wide'. conn_dashboard_list shows every metric name.");
    tool("conn_dashboard_list", "Shows the owner's board: every widget with its id, kind, title, settings and position, plus the widget kinds and metric names you can use.",
      {}, (w) => C.dashboardList(w), true);
    tool("conn_dashboard_add_widget", "Adds a widget to the owner's board. Kinds: dial (a gauge for one metric with watch and alarm lines), counter (a scoreboard tile), leaderboard (bots ranked), gear (bot alive, silent or flagged), feed (recent activity), spend (what the bots reported spending).",
      { kind: z.string().max(20).describe("dial, counter, leaderboard, gear, feed or spend"), title: z.string().max(60).optional(), config,
        position: z.number().int().min(0).max(1000).optional().describe("Lower comes first. Leave out to add at the end.") },
      (w, a) => C.dashboardAdd(w, a));
    tool("conn_dashboard_update_widget", "Changes a widget's title, settings or position. Settings you send are merged into its current ones. Its kind cannot change.",
      { widget_id: z.number().int(), title: z.string().max(60).optional(), config, position: z.number().int().min(0).max(1000).optional() },
      (w, a) => C.dashboardUpdate(w, a.widget_id, a));
    tool("conn_dashboard_remove_widget", "Removes one widget from the owner's board.", { widget_id: z.number().int() }, (w, a) => C.dashboardRemove(w, a.widget_id));
    tool("conn_dashboard_read", "Reads the board with its live numbers: every widget's value, zone (ok, watch, alarm), leaderboard rows and bot states.",
      {}, (w) => C.dashboard(w), true);

    // ----- intake: learn the business and suggest a setup -----
    tool("conn_intake_questions", "Returns the intake question set: what the business is and does, who it is, where to research it, and what AI setup fits. Also returns a research guide. Use it to interview the owner.",
      {}, (w) => C.intakeQuestions(w), true);
    tool("conn_intake_answer", "Saves owner answers or research findings to the Business Profile as suggested facts. No bot uses them until they are approved.",
      { answers: z.array(z.object({ question_id: z.string().max(64), answer: z.string().max(5000),
        source: z.string().max(500).optional().describe("Where it came from: 'owner interview' or a web address") })).min(1).max(50) },
      (w, a) => C.intakeAnswer(w, a));
    tool("conn_recommend_setup", "Suggests a first fleet from the intake answers: which bots, their jobs, first playbook and starting trust. Version 1 uses simple rules.",
      {}, (w) => C.recommendSetup(w), true);

    // The CEO playbook as a prompt. Master key only: a bridge key, or no key, gets a refusal and no playbook.
    server.registerPrompt("conn_ceo_start", {
      title: "Start as the owner's CEO bot for Conn",
      description: "The full CEO bot playbook for the master key (or an org command key, which gets a section naming its organization): what Conn is, your job, first steps, bots, tasks, proof, facts, rules, locks and caps.",
      argsSchema: z.object({ key: z.string().max(200).optional().describe("Your master key, if this connection does not send one.") }),
    }, async (args = {}) => {
      let text;
      try {
        if (headerKey && args.key && headerKey !== args.key) throw new ConnError(401, "Refused: two different keys were sent.");
        const w = await core.identify(headerKey || args.key, { via: "mcp", oauthResource });
        text = w.role === "commander" ? ceoGuide(origin, boundOf(w)) : "Refused: this playbook is for the master key. A bot reads its own rules: call conn_check_in, then conn_read_rules.";
      } catch (e) {
        if (!(e instanceof ConnError)) throw e;
        text = `${e.message} This playbook needs the master key, in the connection header or the key argument.`;
      }
      return { messages: [{ role: "user", content: { type: "text", text } }] };
    });

    server.registerPrompt("conn_intake_interview", {
      title: "Interview a business owner for Conn",
      description: "Walks a commander AI through the intake questions, one at a time, saving each answer as a suggestion.",
    }, () => ({ messages: [{ role: "user", content: { type: "text", text: [
      "You are setting up Conn for a small business owner.",
      "1. Call conn_intake_questions. Ask the owner each question, one at a time, in plain words.",
      "2. After each answer, call conn_intake_answer with the question id and the answer.",
      "3. Follow the research_guide to check public sources. Save findings with the web address as the source.",
      "4. Call conn_recommend_setup and explain the suggested first bots in a few short lines.",
      "5. Show the owner the suggested facts. Approve the ones they agree with (conn_facts_approve), or they do it on the page. Nothing is used until then.",
      "Never ask for passwords, bank or card numbers." ].join("\n") } }] }));
    return server;
  }

  const handler = createMcpHandler(createServer);
  // The 401 that starts an app's sign-in (RFC 9728 and the MCP authorization spec).
  const challenge = (origin, error) => new Response(JSON.stringify({ error: error ? "invalid_token" : "unauthorized",
    error_description: error ?? "Sign in: connect this server with OAuth, or send your Conn key as Authorization: Bearer <key>. No header? Use /mcp/key and pass the key in each call." }) + "\n",
  { status: 401, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
    "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="${SCOPE}"${error ? `, error="invalid_token", error_description="${error.replace(/["\\]/g, "")}"` : ""}` } });
  return {
    async fetch(request) {
      const url = new URL(request.url);
      const token = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1]?.trim();
      if (request.method !== "OPTIONS" && url.pathname === "/mcp") {
        if (!token) return challenge(url.origin);
        if (isOAuthToken(token)) {
          try { await core.identify(token, { via: "mcp", oauthResource: resourceOf(url.origin) }); }
          catch (e) { if (e instanceof ConnError) return challenge(url.origin, e.message); throw e; }
        }
      }
      // A sign-in token is bound to /mcp: the key door refuses it.
      if (url.pathname !== "/mcp" && isOAuthToken(token)) return challenge(url.origin, "A sign-in token works only at /mcp.");
      // The factory also gets requestInfo (the request), which gives the origin for the playbook.
      return handler.fetch(request, token ? { authInfo: { token, clientId: "conn", scopes: [] } } : {});
    },
  };
}
