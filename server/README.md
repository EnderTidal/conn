# Conn server

The Conn core server. It runs on your own computer with one command. All data stays in one file on your machine.

## Run it

You need Node.js 22.13 or newer.

```
npm install
npm start
```

Run these in the repo root or in `server/`. Then open http://127.0.0.1:8787/ and sign in with the key in `server/data/commander.key`.

The first start makes your setup key and saves it in `server/data/commander.key`. It is never printed. Keep that file private.

The first sign-in shows "Here's your master API key". Click to make it. Conn shows it once and keeps only its fingerprint. From then on only the master key works, and the setup key file is dead. Make a new master key any time on the Keys page: the old key and every other signed-in screen stop working at once. Lost the master key? `npm run setup -- --force` makes a new setup key and clears the master key.

Username and password: `npm run setup-link` prints a one-time link (15 minutes) to set them. Then sign in with them; the key form is under "Sign in with key instead". Change them on the Account page.

Other commands:

| Command | What it does |
|---|---|
| `npm test` | Runs every test with fake bots |
| `npm run test:worker` | Runs the Cloudflare build locally and drives it with two fake bots |
| `npm run demo` | Starts a throwaway server, runs two fake bots through a full round trip, prints the result |
| `npm run owner -- suggestions` | Lists suggested facts waiting for you |
| `npm run owner -- approve <id>` | Approves one. You can also do it on the web, or your CEO bot can |
| `npm run owner -- set-fact <name> <value> [public\|internal\|restricted]` | Sets a Business Profile fact |
| `npm run owner -- playbook <name> <file.md>` | Saves a new playbook version |

Settings, as environment variables: `PORT` (8787), `HOST` (127.0.0.1), `CONN_DB` (server/data/conn.db), `CONN_SILENT_MINUTES` (15), `CONN_DATA_KEY` (32 random bytes, base64: encrypts the stored data source keys; unset, data sources are off).

The server listens on your own machine only. Every page with business data needs sign-in.

## The owner's pages

| Page | What it is |
|---|---|
| `/` | The board: dials, scoreboard tiles, gears, a leaderboard and the ship's log. Refreshes every 20 seconds |
| `/welcome` | First run: "Here's your master API key" |
| `/keys` | The master key (generate a new one) and bot keys (make, new connect code, revoke) |
| `/orgs` | Every organization, scoreboard style. Make, rename and switch organizations. Per organization: make, rotate or revoke its org command key (`conn_o_`), a CEO key that acts in that organization only |
| `/access` | Groups (roles): make one, tick the facts it holds and the bots in it |
| `/database` | Everything Conn holds: facts (which groups see them, source, last change), suggestions waiting, counts. Search and filters. Approve, reject or delete a fact here when signed in with your password; a key session cannot |
| `/database/tables/<table>` | One business table: rows, search, rows waiting. With the password sign-in: approve, add, edit and delete rows, change columns, hide, and pick which groups read it |
| `/guide` | The walkthrough, six steps. Also in [`../docs/walkthrough.md`](../docs/walkthrough.md) |

Sign-in is a form that sets a signed HttpOnly cookie for 12 hours, or an `Authorization` header with the commander key. Every page has a night and day mode in the header. It follows the system setting until you pick one. On the web, only an owner signed in with a password approves. No key approves a held result; a commander key can approve suggested facts and business rows over HTTP and MCP. A bridge key never approves.

## How a bot connects

1. The commander makes a bot: `POST /bots {name, instructions, groups, check_in_every_minutes}`. `groups` is a list of group ids; the bot sees the union of their facts. `check_in_every_minutes` is 1, 5 (default), 15, 30 or 60. The old `scope` list still works as a shorthand: it sets the facts of the bot's own group (id = bot id). The answer holds a one-time code. It works once and dies after 30 minutes.
2. The bot trades the code for its own bridge key: `POST /enroll {code}`. The key is shown once. Conn keeps only its fingerprint.
3. The bot then loops: check in, claim a task, post progress, report the result with proof.

## HTTP routes

Send keys as `Authorization: Bearer <key>`.

| Route | Who | What |
|---|---|---|
| `POST /enroll {code}` | new bot | Trade a one-time code for a bridge key |
| `POST /check-in` or `POST /heartbeat` | bot | Who am I, my instructions, my allowed facts |
| `GET /os` | bot | My rules page, as text, my rules version (reading it acknowledges a change) and the route list |
| `GET /facts`, `GET /facts/<name>` | bot | My allowed facts only |
| `POST /tasks/claim` | bot | Claim my next task, with its newest playbook and my facts (only the ones the task names, when it names any). Over my daily cap: 429 `cap reached` with `resets_at` |
| `POST /tasks/<id>/progress {claim_id, note, spend_usd?, tokens?}` | bot | Progress note; the spend and tokens since my last report |
| `POST /tasks/<id>/result {claim_id, result, proof, status?, spend_usd?, tokens?}` | bot | Result. No proof means it waits for review |
| `POST /facts/suggest {name, value, source}` | bot or commander | Suggest a fact. Nothing changes until the owner or a commander key approves |
| `GET /data/facts/suggestions[?limit=&after=]`, `POST /data/facts/suggestions/<id>/approve`, `POST /data/facts/suggestions/<id>/reject {reason?}` | commander | Suggested facts that wait, with the new and the current value; approve or reject one. A restricted value is left out (`value_withheld`), and a restricted fact stays restricted. A bridge key is refused |
| `GET /data/requests[?status=&before=&limit=]` | commander | What a commander key asked for that only the owner allows (deleting a row, `direct` rights, any new right in a personal table), with the outcome. Read only: the owner approves on the web, with the password |
| `GET /corpus`, `GET /corpus/<table>[?q=&limit=&after=]` | bot or commander | The business tables and their approved rows. A bot sees the tables it has rights on, and `you_may` says which |
| `POST /corpus/<table>/suggest {values, row_id?, wiki?, source?}` | bot or commander | Suggest a row or a change to one. From a commander it always waits; from a bot its rights decide |
| `POST /corpus {name, description?, add_columns, rights?}` | commander | Add a business table |
| `PATCH /corpus/<table> {name?, description?, add_columns?, columns?: [{id, name?, hidden?}], hidden?, rights?, base_version?}` | commander | Rename, add, hide or show columns; hide or show the table; set what bots may do: `rights: {all_bots?: R, groups?: {id: R}}`, R is `{read: true or false, add, change, delete: "no", "approval" or "direct"}`, null takes them away. `direct`, and any new right in a personal table, wait for the owner. Nothing deletes a column or a table |
| `POST /corpus/<table>/rows {values, wiki?}`, `PATCH /corpus/<table>/rows/<id> {values?, wiki?, base_version?}`, `DELETE /corpus/<table>/rows/<id>` | bot or commander | Add, change or delete a row. A commander's counts at once, except a delete, which waits for the owner (`waiting_on_owner`). A bot's is refused, waits for the owner or counts at once, by its rights |
| `GET /corpus/suggestions[?table=&limit=&after=]`, `POST /corpus/suggestions/<id>/approve`, `POST /corpus/suggestions/<id>/reject {reason?}` | commander | Rows bots suggested that wait, with the new values and the row as it is now; approve or reject one. The reason is kept in the audit trail and may not repeat the row's values. A bridge key is refused |
| `GET /bots/scope?bot=<id>` or `?name=&purpose=` | commander | Read only: what to ask the owner about a new bot, and a small set of table rights to suggest. `POST /bots` answers it too, under `scope` |
| `GET /tasks`, `GET /tasks/<id>` | both | A bot sees only its own. The commander sees all |
| `GET /heartbeat` | commander | Fleet status, silent bots, what needs your OK |
| `POST /tasks {to, title, brief, priority, files, playbook}` | commander | Assign a task |
| `POST /tasks/<id>/reassign {to}`, `POST /tasks/<id>/cancel` | commander | Move or stop a task |
| `GET /bots`, `POST /bots`, `PATCH /bots/<id>` | commander | List, make, change a bot (name, instructions, groups, check_in_every_minutes). Changes apply on its next request |
| `PATCH /bots/<id>/caps {daily_task_cap?, daily_spend_usd?}`, `GET /spend`, `GET /spend.csv` | commander | A bot's daily caps per UTC day (null clears one); the spend bots reported, today, this week and this month, labeled as reported by the bot |
| `PUT /bots/<id>/groups {groups}` | commander | Set exactly which groups a bot is in |
| `GET /groups`, `POST /groups {name, description, facts}`, `PATCH /groups/<id>`, `DELETE /groups/<id>[?force=1]` | commander | Groups (roles). Delete is refused while bots are in it, unless forced |
| `GET /data/facts[?group=&status=all\|approved\|suggested]`, `GET /data/summary` | commander | What Conn holds: facts with their groups and source, suggestions waiting, counts. Read only |
| `POST /bots/<id>/enroll-code`, `POST /bots/<id>/revoke` | commander | New code (retires the old key once used), or cut a bot off now |
| `GET /log`, `GET /profile` | commander | Activity log (never holds a key), Business Profile |
| `GET /intake/questions`, `POST /intake/answers`, `GET /intake/recommendation` | commander | Interview the owner, save answers as suggestions, suggest a first fleet |
| `GET /dashboard` | commander | The board with its live numbers |
| `GET /dashboard/widgets`, `POST /dashboard/widgets`, `PATCH /dashboard/widgets/<id>`, `DELETE /dashboard/widgets/<id>` | commander | List, add, change, remove board widgets |

There is no route that approves a held result, by design.

## Data sources

The owner stores an API key once (Sources page, or MCP `conn_source_create`). Groups get read (GET only) or update (every method). A bot calls `POST /sources/<name>/call` with `{method, path, query?, body?}`, and Conn adds the key. The bot never sees it.

- The key is encrypted with AES-GCM under `CONN_DATA_KEY`. Only its last 4 characters are ever shown. No route, page, log or audit row returns it.
- A base address is https, names one host, and has no port, user or query. Calls stay on that host and under its base path. Private, loopback and link-local addresses are refused. A redirect to another host is refused.
- 20 seconds a call, 1 MB answer, 60 calls a minute per source by default.
- Every call is audited: bot, source, method, path, status and size. Never the body or the key.
- Rotating the key takes effect on the next call. No bot needs a change.
- A bot lists the sources it may call with `GET /sources` (or `conn_sources_list` with its bot key): name, host and access, never any part of a key. Its `/os` rules list them too.
- If `CONN_DATA_KEY` changes, stored keys no longer open: calls are refused with that reason (503, audited) until the owner replaces each key.
- Known limit: a Worker cannot see the address a name resolves to, so a public name that resolves to a private address is not caught. The checks on literal addresses and the no-redirect-off-host rule are the guard.
- Code: `src/sources.mjs` (rules, encryption, the guarded call); the rules are in `src/core.mjs`.

Keeping a bot checking in: `scripts/keep-running.mjs` (env `CONN_URL`, `CONN_BOT_KEY`, `CONN_TASK_COMMAND`), and the copy-paste setups on the Keep a bot running page (`/keep-running`).

## MCP

The same core answers MCP at `/mcp`. Put the key on the connection header, or pass it as the `key` argument.

Bot tools: `conn_check_in`, `conn_read_rules` (the same as `GET /os`; it acknowledges a rules change), `conn_get_fact`, `conn_get_next_task`, `conn_report_progress`, `conn_report_result`, `conn_suggest_fact`, `conn_corpus_list`, `conn_corpus_read`, `conn_corpus_suggest`, `conn_corpus_row_save`, `conn_corpus_row_delete`.
Commander tools: `conn_list_bots`, `conn_assign_task`, `conn_get_task`, `conn_fleet_status`, `conn_bot_caps`, `conn_spend_read`, `conn_intake_questions`, `conn_intake_answer`, `conn_recommend_setup`.
Groups (commander): `conn_groups_list`, `conn_group_create`, `conn_group_update`, `conn_group_delete` (refused with members unless `force`), `conn_bot_set_groups`, `conn_bot_set_check_in`.
Data (commander, read only): `conn_facts_list` (filter by group or status), `conn_db_summary`. New facts go in with `conn_suggest_fact`. `conn_facts_suggestions`, `conn_facts_approve` and `conn_facts_reject` decide them. There is no set or delete tool for facts.
Business tables (commander): `conn_corpus_table_save` (rights too), and the row tools above. Scoping a bot: `conn_bot_scope_suggest`. Rows bots suggest: `conn_corpus_suggestions` lists them, `conn_corpus_approve` and `conn_corpus_reject` decide them (deletes are the owner's). `conn_corpus_requests` shows what waits for the owner and the outcome.
Data sources (commander): `conn_sources_list`, `conn_source_create`, `conn_source_rotate`, `conn_source_grant`, `conn_source_delete`. Bot: `conn_source_call`.
Board tools (commander): `conn_dashboard_list`, `conn_dashboard_add_widget`, `conn_dashboard_update_widget`, `conn_dashboard_remove_widget`, `conn_dashboard_read`. Kinds: dial, counter, leaderboard, gear, feed, locks, spend. See [`../docs/walkthrough.md`](../docs/walkthrough.md), step 6.
Prompt: `conn_intake_interview` walks a commander AI through the owner interview.

## Intake

The questions live in [`../intake/questions.json`](../intake/questions.json), as data with a version number. Four groups: what the business is and does, who it is, where to research it, and what AI setup fits. It also has a research guide for public sources.

Answers go into the Business Profile as suggestions. No bot sees them until they are approved.

The recommended setup is a version 1 heuristic: keyword rules in `src/intake.mjs`, at most three bots, starting at Watch or Draft, spending off. It suggests. The owner decides.

## Layout

| File | Holds |
|---|---|
| `src/core.mjs` | Every rule, in plain code. No HTTP, no MCP, nothing host-specific |
| `src/intake.mjs` | Intake lookups and the setup heuristic |
| `src/store-sqlite.mjs` | Storage, behind a small interface. A D1 store can replace it |
| `src/http.mjs`, `src/mcp.mjs` | The doors. Web-standard Request and Response |
| `src/web.mjs`, `src/web-assets.mjs`, `src/login.mjs` | The owner's pages: sign-in (username and password, or key), setup link, account, first run, keys, board, guide. Stylesheet and the one small script |
| `src/dashboard.mjs`, `src/board-view.mjs` | Board widgets, checks and numbers; drawing them as HTML and SVG |
| `src/node.mjs`, `src/node-main.mjs` | Node only: open the file, serve on a port |
| `scripts/` | setup, owner tools, demo, fake bots |
| `test/` | The tests in `../build/tests.md` that apply so far |
| `cloudflare/` | The Cloudflare Workers build: Worker entry, D1 store, task queue, sign-in gate |

## Self-host and hosted

The hosted service runs this same code. Accounts and sign-up sit in front of the core, in `src/site.mjs`, which picks the right account's store. No core rule changes between the two.

The Cloudflare build is in `cloudflare/`. It runs this same core on Workers with D1 storage, a Durable Object that hands out tasks, a cron for silent bots, and the setup key as a Worker secret. The owner's pages are the same as self-host. After the first master key is made, the secret is only the recovery door: put a new value in it to clear the master key. `npm run test:worker` runs it on this machine with `wrangler dev --local`, with no Cloudflare account. Deploy steps: `../stages/09-hosted-deploy/CONTRACT.md`.
