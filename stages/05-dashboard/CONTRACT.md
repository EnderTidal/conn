# Stage 05: dashboard

Paths are relative to this folder. Map: `../../CONTEXT.md`.

## Purpose (O)
A website that works on phones and computers: bots and last check-in, tasks by status, a "Needs your OK" list, the Business Profile, and bridge keys.

## Inputs (S in)
- Screens: `../../product/version-1.md`, "Dashboard".
- Sign-in plan: `../../safety/keys-and-sign-in.md`.

## Steps
1. Read-only status page first (done, then replaced by the board).
2. Add owner sign-in before any screen that shows business data or approves anything.
3. Then: Needs your OK (results to review, suggested facts), Business Profile, bridge keys.

## Outputs (S out)
- Pages in `../../server/src/web.mjs`; the board in `dashboard.mjs` and `board-view.mjs`.

## Mind (M)
The builder AI. The owner checks it on a phone.

## Tools (T)
- `npm start`, then open the page on a phone-width window.

## Limits
- No approval screen without sign-in and a second check for raising trust or making keys (`../../safety/keys-and-sign-in.md`).
- The board shows names, titles and states only. Never briefs, results, facts or keys (tested).

## Proof
Every main screen works at phone width (tests.md box). A signed-out person cannot see business data.

## Status
Built: sign-in, the board, keys, tasks, groups, business info and approvals.
