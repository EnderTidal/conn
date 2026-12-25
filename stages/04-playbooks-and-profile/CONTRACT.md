# Stage 04: playbooks, Business Profile and intake

Paths are relative to this folder. Map: `../../CONTEXT.md`.

## Purpose (O)
Conn holds what lasts: the approved facts about the business, versioned playbooks, and a set of intake questions any commander AI can use to learn the business and suggest a first fleet.

## Inputs (S in)
- The profile: `../../product/business-profile.md`.
- Playbook format: `../../product/playbooks.md`, blank at `../../playbooks/TEMPLATE.md`.
- Intake questions: `../../intake/questions.json` (data, versioned). Groups: what the business is and does, who it is, where to research it, what AI setup fits. It also holds a research guide.
- Trust ladder: `../../safety/trust-and-spending.md`.

## Steps
1. Owner sets or approves facts with the owner tools (`npm run owner`, `../../server/scripts/owner.mjs`). Every change bumps the profile version.
2. A commander AI interviews the owner: MCP prompt `conn_intake_interview`, tools `conn_intake_questions` and `conn_intake_answer`. Research findings go in the same way, with the web address as the source.
3. Every answer is saved as a suggestion. No bot sees it until the owner or a commander key approves.
4. `conn_recommend_setup` suggests a first fleet from the answers: bots, jobs, first playbook, starting trust. Version 1 is a keyword heuristic in `../../server/src/intake.mjs`. Replace it with something smarter only when owners say it is wrong.
5. Write playbook #1 (suggested: lead and quote follow-up) with the owner. First question: *"A new lead just came in. How did it reach you, and what's the very first thing you or your team do?"*
6. Save playbooks with `npm run owner -- playbook <name> <file>`. A task gets the newest version when claimed.

## Outputs (S out)
- Facts, suggestions and playbooks in the Conn store.
- New questions: edit `../../intake/questions.json` and raise its version.
- Playbook files in `../../playbooks/`.

## Mind (M)
The owner answers and approves. Any commander AI runs the interview. The builder AI keeps the question file.

## Tools (T)
- MCP: `conn_intake_questions`, `conn_intake_answer`, `conn_recommend_setup`, prompt `conn_intake_interview`.
- HTTP: `GET /intake/questions`, `POST /intake/answers`, `GET /intake/recommendation` (commander key only).
- Owner: `npm run owner -- suggestions | approve <id> | reject <id> | set-fact | playbook`.

## Limits
- A bridge key cannot read or write intake (tested).
- A bridge key approves nothing. A commander key can approve suggested facts (tested).
- Passwords, keys, bank and card numbers are refused.
- Research uses public sources only: no sign-ins, forms or contact with anyone.

## Proof
Intake tests in `../../server/test/intake.test.mjs` pass. Playbook #1 approved by an owner.

## Status
Profile, suggestions, playbook versions and intake built Dec 22, 2026. Playbook #1 not written. Approval is on the web, by owner tools at the machine, or by a commander key.
