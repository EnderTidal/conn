# Conn

**One place to command your fleet of AI bots.**

*Working name. On a ship, whoever "has the conn" gives the orders while the crew carries them out.*

Status: early build | December 25, 2026 | License: [MIT](LICENSE)

## The idea

Conn is a server and a simple dashboard for running a team of Grok Bots. Your instructions, tasks and results live in Conn. The bots do the work.

Because Conn holds the playbooks and the history, you can change or replace the bots without starting over.

How it is put together, and why: [ARCHITECTURE.md](ARCHITECTURE.md).

## What it does today

- **A key per bot.** A bot connects with a one-time code and gets its own key. Revoke it any time.
- **One task board.** Give out tasks from the web, HTTP or MCP. Only the bot a task is for can claim it. Chains hand work from bot to bot.
- **Proof before done.** A result without proof waits for your review. Approval rules hold the kinds of work you choose.
- **Questions from bots.** A stuck bot pauses its task and asks you.
- **Business info.** Facts, business tables and a wiki. You choose what each group of bots may see and change.
- **A CEO bot.** Give one AI a master key, or a key for one organization, and it runs the fleet. MCP apps can also connect by signing in (OAuth).
- **Data sources.** Store an outside API key once. Conn makes the calls, and bots never see the key.
- **Limits.** Daily task and spend caps per bot, resource locks, and a flag when a bot goes silent.
- **Audit trail and export.** Changes are recorded in a trail no bot can edit. Export your data as a zip of plain files.

Grok Bots are the main target. Any AI or script that can use HTTP or MCP can connect.

## Run it on your computer

You need Node.js 22.13 or newer.

```
npm install
npm start
```

Then open http://127.0.0.1:8787/ and sign in with the key in `server/data/commander.key`. That is the one-command run: no account and no outside service. `npm test` runs every test. `npm run demo` runs two fake bots through a full round trip. `npm run test:worker` tests the Cloudflare version on your computer. Details: [server/README.md](server/README.md).

## Where to find things

**AI working on this: start with [CONTEXT.md](CONTEXT.md).** It maps the work into stages and tells you which one file to open.

**Decisions so far: [DECISIONS.md](DECISIONS.md).** To help out, read [CONTRIBUTING.md](CONTRIBUTING.md).

| If you need | Open |
|---|---|
| How Conn is built, and why | [ARCHITECTURE.md](ARCHITECTURE.md) |
| How to use it, step by step | [docs/walkthrough.md](docs/walkthrough.md) |
| The big picture and stages | [product/vision.md](product/vision.md) |
| Who it's for | [product/customers.md](product/customers.md) |
| What to build first | [product/version-1.md](product/version-1.md) |
| Business facts and who sees them | [product/business-profile.md](product/business-profile.md) |
| How playbooks and apps work | [product/playbooks.md](product/playbooks.md) |
| A blank playbook | [playbooks/TEMPLATE.md](playbooks/TEMPLATE.md) |
| Trust levels and spending | [safety/trust-and-spending.md](safety/trust-and-spending.md) |
| Sign-in and keys | [safety/keys-and-sign-in.md](safety/keys-and-sign-in.md) |
| What could go wrong | [safety/risks.md](safety/risks.md) |
| Hosting | [build/hosting.md](build/hosting.md) |
| Swapping bots or AI models | [build/model-agnostic.md](build/model-agnostic.md) |
| Tests that must pass | [build/tests.md](build/tests.md) |
| Build order | [build/plan.md](build/plan.md) |
| Decisions | [DECISIONS.md](DECISIONS.md) |
| How to contribute | [CONTRIBUTING.md](CONTRIBUTING.md) |
| Where facts came from | [sources.md](sources.md) |
| Stage map (ICM) | [CONTEXT.md](CONTEXT.md) |
| The server, how to run it | [server/README.md](server/README.md) |
| Intake questions | [intake/questions.json](intake/questions.json) |

## Rules for any AI working on this

1. Read this page and [CONTEXT.md](CONTEXT.md), then open only the stage contract and files your task needs.
2. Do not build anything listed as "Next," "Later" or "Not in version 1."
3. Write or run the matching test before calling work done.
4. Keep each fact in one file. Link to it instead of copying it.
5. If something is unclear, ask. Do not guess.

## License

MIT. See [LICENSE](LICENSE).
