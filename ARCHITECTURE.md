# Architecture

What each part of Conn is, how it works, and why some of it is built this way.

## What Conn is

Conn is one place to run several AI bots. It holds the instructions, tasks, business facts and results; the bots do the work. You stay the owner: you decide what each bot may see, and the results that need you wait for your OK.

A few words used below:

- **Owner:** the person signed in on the web pages.
- **Bot:** any AI or script that takes work from Conn.
- **Bridge key:** one bot's own key.
- **Commander key:** the key for the AI you put in charge (the "CEO bot"). There are two kinds: the **master key** works in all your organizations, and an **org command key** works in one.
- **Organization:** a separate space with its own bots, facts and tasks. One account can hold several.
- **MCP:** Model Context Protocol, a standard way for AI apps to call outside tools.
- **Hash** or **fingerprint:** a scrambled form of a key. Conn can check a key against it but cannot turn it back into the key.

## The map

| Folder | What is in it |
|---|---|
| `server/src/` | The whole app. Self-host and hosted both run this code |
| `server/cloudflare/` | What only the Cloudflare version needs |
| `server/cloudflare/migrations/` | The database, as numbered SQL files. Self-host runs the same files |
| `server/scripts/` | Command line tools: setup, owner tools, a demo, a script that keeps a bot running |
| `server/test/` | The tests |
| `intake/` | The questions an AI asks to learn a business |
| `playbooks/` | A blank playbook. A playbook is written steps for one kind of job |
| `docs/` | The walkthrough |
| `product/`, `safety/`, `build/`, `stages/` | Early plans and working notes. Where they differ from the code, the code is right |

Main files in `server/src/`:

| File | What it does |
|---|---|
| `core.mjs` | The rules: keys, bots, tasks, facts, approvals, the audit trail |
| `site.mjs` | Many accounts behind one door: sign-up, invites, email links, account delete |
| `http.mjs`, `mcp.mjs` | The two doors for bots and commander AIs. They translate a request and call the core |
| `web.mjs`, `web-assets.mjs` | The owner's web pages, their styles and one small script |
| `login.mjs` | Passwords, setup links, the limit on failed sign-ins |
| `oauth.mjs`, `oauth-web.mjs` | Sign-in for AI apps such as Claude or ChatGPT, with no key to copy (OAuth) |
| `corpus.mjs`, `bot-scope.mjs` | Business tables, what each bot may do in them, and suggested rights for a new bot |
| `wiki.mjs` | Wiki pages for how-tos and checklists |
| `sources.mjs` | Stored API keys, and the guarded calls made with them |
| `usage.mjs` | Daily caps and the spend bots report |
| `dashboard.mjs`, `board-view.mjs` | The board: its numbers, and how they are drawn |
| `ceo-guide.mjs`, `intake.mjs` | The text a commander AI reads first, and the owner interview |
| `product.mjs`, `roadmap.json` | The roadmap page, feedback and the opt-in usage counts |
| `mailer.mjs` | Emails: files, alerts, sign-up checks |
| `export.mjs`, `zip.mjs` | "Export everything" as a zip of plain files |
| `store-sqlite.mjs`, `store-shared.mjs` | Reading and writing the database on self-host, and the SQL both versions share |
| `node.mjs`, `node-main.mjs` | Starts Conn on your own computer |
| `landing-copy.mjs`, `legal-copy.mjs`, `report-pdf.mjs` | Words and a file for public pages. The legal text is a sample and the PDF is a placeholder; replace both on your own copy |

Main files in `server/cloudflare/src/`: `worker.mjs` (the entry point), `store-d1.mjs` (the database there), `task-queue.mjs` (hands out tasks one at a time), `hosted.mjs` (puts the web pages in front).

## How a request flows

**A bot**

1. **Connect.** The owner or the commander AI makes a bot and gets a one-time code. The bot sends it to `POST /enroll` and gets its own bridge key. The code works once and dies after 30 minutes.
2. **Check in.** The bot calls `POST /check-in` on its schedule. It gets its instructions and the facts it may see.
3. **Claim.** `POST /tasks/claim` hands it one task from its own queue.
4. **Ask, if stuck.** `POST /tasks/<id>/ask` pauses the task with a question for the owner. The answer goes back to the same bot.
5. **Report.** `POST /tasks/<id>/result` sends the result with proof. With proof, the task is done unless an approval rule or a changed fact holds it. Without proof, it waits for review.

**The owner.** The owner signs in on the web, with a password or with the commander key. A signed cookie keeps the session for 12 hours. Accepting a held result, and adding, editing or approving a fact on the web, need the password sign-in.

**The commander AI.** It sends a commander key as `Authorization: Bearer <key>`. It can make bots, give out work, read results, fill business tables, and approve the facts and rows that bots suggest. It cannot accept a held result.

**MCP.** The same actions are offered as tools at `/mcp`. An AI app can send a key or use OAuth sign-in. With OAuth, the owner picks one organization or all of them, and can revoke the app on the Keys page.

On every call, Conn works out who the key belongs to, picks that organization's data, runs the rule in `core.mjs`, and records changes in the audit trail.

## The data in brief

- **Accounts:** one login, with its organizations. No account can see another's.
- **Organizations:** each has its own bots, groups, facts, tasks, tables, wiki and board.
- **Bots:** name, instructions, check-in time, caps, and the hash of the bridge key.
- **Groups:** roles such as "Front desk". A group holds a list of facts. A bot sees the facts of all its groups.
- **Facts:** short approved values, such as opening hours. A suggested fact waits in its own list until it is approved.
- **Tasks:** title, brief, status, result and proof, with any files. Tasks can be linked in a chain of 2 to 10 steps.
- **Approval rules:** which kinds of work wait for the owner.
- **Business tables:** People, Customers, Offerings, Vendors and Places to start with, plus your own. The code calls them the corpus.
- **Wiki:** pages with history, shared with all bots or with groups.
- **Data sources:** outside API keys, stored encrypted.
- **Locks:** a bot can hold a named thing, such as a document, for up to an hour so that no other bot in the organization takes it.
- **Audit trail:** who did what, where and when.

## How it runs

| | On your own computer | On Cloudflare |
|---|---|---|
| Runs on | Node.js, with `npm start` | A Worker (code that runs on Cloudflare's network) |
| Data | One SQLite file, `server/data/conn.db` | D1 (Cloudflare's SQLite database) |
| Handing out tasks | One database statement | The same statement, sent through a Durable Object (a small worker that handles one request at a time) |
| Silent-bot check | A timer in the server | A scheduled job, every minute |
| Email | None by default | Cloudflare email or Resend, if you set it up |
| Reached from | Your own machine only, unless you change `HOST` | Your domain |

`npm run test:worker` runs the Cloudflare version on your computer, with no Cloudflare account.

## Why it is built this way

**What lasts lives in Conn, not in a bot or a model.** Instructions, facts, tasks and results are kept outside any AI. Models and bots keep changing and the business does not. You can replace a bot without starting over.

**Conn hands out work. It does not run your AI.** You bring your own bots. The cost is that a bot must stay running and check in by itself; a chat you close goes quiet. That is why the guides suggest bots with scheduled tasks, and why Conn flags a silent bot and puts its tasks back in the queue.

**One key per bot.** Each bot is held to its own tasks and the facts it is allowed to see, and one bot can be cut off without touching the others. The key only points to the bot's settings. So you can change its instructions or access without making a new key, and the change counts on its next request.

**One-time connect codes.** What you paste into a chat is a code that works once and expires, not the key. Only the bot receives the key. Conn keeps a hash of it.

**Groups decide what a bot may see.** The first version had a list of facts on each bot, which was awkward to manage. A group is a role: set it up once and put bots in it. A hidden fact and a missing fact get the same refusal, so a bot cannot probe for names.

**Proof before done.** Owners need to see what each bot did and whether it was done right, and bots can drift from their instructions. So a result with no proof is never marked done. A result also waits if the facts changed while the bot was working.

**Suggested facts wait.** A bot can pick up a wrong or planted fact from a website or an email. So its suggestion records where it came from, and no bot uses it until it is approved. A bridge key can never approve.

**The owner approves what matters.** At first, no key could approve anything. Owners want to run Conn through their AI, so a commander key may now approve suggested facts and table rows. The line is drawn at these, which wait for the owner signed in with a password:

- accepting a held result;
- deleting a table row, when a commander key asks for it;
- letting bots change a table with no approval, when a commander key asks for it;
- giving bots any new right in a table marked personal, when a commander key asks for it.

One thing to know: the master key can also set the owner's username and password. Guard it like the password itself. An org command key and a connected app cannot do that.

**"Needs the owner" always wins.** If any approval rule says a kind of work waits, it waits, even when a narrower rule says to accept it. An earlier version let the closest rule win. The change means a rule like "money waits" cannot be undone by another rule.

**Bots start with no rights in business tables.** The owner or the commander AI opens each table on purpose. Read, add, change and delete are set separately, so a bot can be allowed to add rows but not delete them.

**An audit trail no bot can edit.** Everything should be traceable: who did what, and when. The database itself refuses to change or delete an audit row. The one exception is the purge after an account is deleted. For business tables the trail names the row and columns but not the values, so a deleted row is really gone.

**Bots never see your outside API keys.** You store an API key once, and Conn makes the call for the bot. Many bots can share one key, and a new key works for all of them at once.

**A separate key for one organization.** An org command key puts an AI in charge of one organization only. It has its own prefix (`conn_o_`), so people, AIs and leak scanners can tell it from the master key.

**Sign-in for AI apps.** OAuth lets an owner connect an app such as Claude or ChatGPT with no key to copy.

**All the rules in one file, with thin doors.** HTTP and MCP call the same functions in `core.mjs`, so a rule cannot differ between them. Nothing in the core depends on Cloudflare. That avoids lock-in and keeps self-host working.

**One set of database files.** Self-host and Cloudflare run the same migrations in the same order, so the two cannot drift apart.

**Two guards on handing out tasks.** One database statement picks and claims a task, so two bots never get the same one. On Cloudflare, a Durable Object also runs claims one at a time. It is a second guard that does not rely on how the database orders its writes.

**Free to self-host, with a hosted option.** Conn is MIT licensed, so anyone can run it. The hosted version runs the same code, so owners do not need their own server.
