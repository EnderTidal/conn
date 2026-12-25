# Stage 12: measure

Paths are relative to this folder. Map: `../../CONTEXT.md`.

## Purpose (O)
Know whether Conn works: fewer times a day the owner must step in, without more mistakes.

## Inputs (S in)
- Main measure: `../../product/vision.md`.
- The cannonball rule: `../../build/plan.md`, item 5.
- Conn's activity log and fleet status.

## Steps
1. Each week: tasks done, tasks sent back for review, silent bots, owner step-ins, mistakes.
2. Compare with the baseline (stage 01).
3. Build further only if the numbers show Conn beats the baseline.

## Outputs (S out)
- `notes/weekly.md` in this folder.

## Mind (M)
The builder AI pulls the numbers. The owner decides.

## Tools (T)
- `GET /log`, `GET /heartbeat`.

## Limits
- Counts, not customer data.

## Proof
A weekly line with the numbers and a go or stop call.

## Status
Not started.
