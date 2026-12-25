# Conn: stage map (ICM)

Laid out as ICM stages on Dec 22, 2026. ICM is Jake Van Clief's Interpretable Context Methodology (paper: arxiv.org/abs/2603.16021, "Folder Structure as Agentic Architecture"). The workflow lives in files, not in any model. The folder decides what an agent loads.

## How to use this map
1. Read `README.md` once: what Conn is and the rules for any AI working on it.
2. Find the stage you are working on below. Open only `stages/<stage>/CONTRACT.md`.
3. Load only the inputs that contract names. Do not read the whole repo.
4. Write outputs only where the contract says. The next stage reads them from there.
5. A contract never widens a rule. If a contract and `README.md` or `DECISIONS.md` disagree, the stricter rule wins.

Each contract has the same parts: Purpose (O), Inputs (S in), Steps, Outputs (S out), Mind (M, who does it), Tools (T), Limits, Proof, Status.

## Stages
| Stage | What it does |
|---|---|
| `01-discovery` | Owner talks; baseline against the built-in chief of staff |
| `02-core-server` | Bridge protocol: enroll, tasks, claim, results, heartbeat. HTTP and MCP on one core |
| `03-keys-and-scope` | One bridge key per bot, its scope, revoke, commander key |
| `04-playbooks-and-profile` | Business Profile, playbook versions, intake questions and suggested setup |
| `05-dashboard` | Sign-in, keys, the board, the owner's pages |
| `06-self-host` | One-command run on your own computer |
| `07-public-release` | Secret scan of full history, cleanup, license |
| `08-pilot` | Real bots on real work: key test, one job, three bots a week |
| `09-hosted-deploy` | Same code, hosted, many businesses |
| `12-measure` | Owner step-ins and mistakes, week by week |

The contracts are working notes from the early build. For what exists now, read `ARCHITECTURE.md`.

Order of release: public repo first, then hosted (`DECISIONS.md`).

Nothing was moved for this layout. Contracts point at the files where they already were.

## Shared references (read only when a contract names them)
- `README.md`: what Conn is, the rules for any AI.
- `ARCHITECTURE.md`: how Conn is built, and why.
- `DECISIONS.md`: the product and technical decisions.
- `product/`: vision, customers, version 1, Business Profile, playbooks.
- `safety/`: keys and sign-in, trust and spending, risks.
- `build/`: plan, tests, hosting, staying model agnostic.
- `intake/questions.json`: the intake question set.
- `server/`: the code.

## Rules every stage inherits
- Nothing goes online without the owner's yes: no deploys, accounts, domains or payment products.
- No secrets in the repo. Keys live only in ignored files. The secret scan runs on every commit; never bypass it.
- Only a person can accept a held result: no key can. A commander key can approve suggested facts and table rows. A bridge key approves nothing.
- Write or run the matching test before calling work done (`README.md`).
