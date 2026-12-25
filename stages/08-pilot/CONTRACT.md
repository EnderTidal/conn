# Stage 08: pilot

Paths are relative to this folder. Map: `../../CONTEXT.md`.

## Purpose (O)
Prove Conn with real bots on real, low-risk work first: two real bots held to their own keys, then one real bot on one low-risk job, then three bots for a week.

## Inputs (S in)
- Bullets 2 to 4: `../../build/plan.md`.
- The key and scope rules: `../../safety/keys-and-sign-in.md`, `../../safety/risks.md`.
- The server: `../../server/README.md`.

## Steps
1. Run Conn where the bots can reach it. This needs a hosting choice and sign-in (stage 09) or a safe private tunnel; the owner decides.
2. Make two bots, give each its one-time code, and run both key tests: each bot asks for the other's tasks and facts, and must be refused. If either bot ever reads the other's code, stop.
3. Give one real bot one low-risk job with a playbook and sample jobs.
4. Run three bots for one week. Check each day what failed.
5. Compare with the baseline from stage 01.

## Outputs (S out)
- `notes/pilot-log.md` in this folder: what ran, what failed, what it cost in owner time. No keys, no customer data.

## Mind (M)
The owner runs the bots. The builder AI watches the log and fixes the server.

## Tools (T)
- Conn's commander key, the fleet status, the activity log.

## Limits
- Low-risk jobs only: no money, no messages to customers without the owner's OK.
- No real customer data in this repo.

## Proof
Both key tests pass with real bots. A week of three bots with a daily failure note.

## Status
Not started. Needs two Grok Bots and a hosting choice.
