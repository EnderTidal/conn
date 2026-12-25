# Decisions

The product and technical decisions behind Conn. The maintainer makes the final call on each one.

## What Conn is

- Conn is one place to command a fleet of AI bots. It holds the instructions, tasks, facts and results. The bots do the work.
- Because Conn holds the playbooks and the history, an owner can change or replace a bot without starting over.

## Audience

- Small business owners who already run several Grok Bots and struggle to manage them.
- They bring their own bots and their own AI. Conn supplies neither.
- The roadmap after version 1 comes from users, not guesses. Feature asks are kept in a list, counted by how many people asked.

## Keys

- One bridge key per bot. The key points to that bot's instructions and the facts it may see. It does not contain them.
- A separate commander key can assign and read work. It can approve the facts and table rows bots suggest. It can never accept a held result.
- An org command key is a commander key for one organization. AI apps can also connect by signing in (OAuth).
- Keys are shown once and stored only as a fingerprint. Any key can be cancelled at once.

## Business Profile

- One central Business Profile holds the approved facts about the business. A change there reaches every bot on its next task.
- Each fact has a sensitivity level. A bot sees only the facts in its key's scope.
- Bots and commander AIs can suggest facts. Nothing is used until the owner or a commander key approves it. A bot's own key never approves.

## Intake questions

- Conn holds a set of intake questions: what the business is, what it does, who it is, and how to research it. A commander AI uses them to interview the owner.
- Answers go in as suggestions until they are approved.
- Conn suggests a first fleet from the answers. In version 1 this is a simple keyword heuristic that starts at low trust with spending off.

## Approvals

- A rule that says work needs the owner always beats a rule that accepts it.
- A result with no proof waits. So does one whose facts changed while the bot worked.
- From a commander key, three things wait for the owner, signed in with the password: deleting a table row, letting bots change a table with no approval, and any new right for bots in a personal table.
- Bots start with no rights in business tables.
- The audit trail is append-only. For business tables it names the row and columns, never the values.

## Dashboard

- A website that works on phones and computers. No phone app.
- Plain words on screen: "Needs your OK," "Stuck," "Done."

## Hosting

- Self-host first: anyone can run Conn on their own computer with one command, with no account and no outside service.
- The hosted version runs on Cloudflare (Workers, D1, Durable Objects, scheduled jobs).
- The core rules stay in plain code, separate from anything host-specific, so self-host and hosted run the same core.

## Trust ladder

- Each job earns its freedom one level at a time: Watch, Draft, Ask, Auto.
- Moving up is always the owner's choice. Conn may suggest it but never does it alone.
- Spending is a separate switch. It is off in version 1. When added, it starts at $0 with owner-set limits.

## License

- MIT. See [LICENSE](LICENSE).

## Release order

1. The open-source repo, free to self-host.
2. A hosted version of the same code.
