# Stage 02: core server

Paths are relative to this folder. Map: `../../CONTEXT.md`.

## Purpose (O)
The bridge protocol as a real server: bots enroll, claim tasks, post progress and results; the commander assigns and reads; silent bots are flagged. One core, two doors (HTTP and MCP).

## Inputs (S in)
- How it works: `../../product/version-1.md`.
- Build order: `../../build/plan.md`, bullet 1.
- The tests: `../../build/tests.md`.
- Staying portable: `../../build/hosting.md` ("Avoiding lock-in"), `../../build/model-agnostic.md`.

## Steps
1. Keep every rule in `../../server/src/core.mjs`. HTTP and MCP only translate.
2. Storage goes through the interface in `../../server/src/store-sqlite.mjs`. A D1 store must be a drop-in.
3. Every new rule gets a test in `../../server/test/` before it counts.
4. Tick the matching box in `../../build/tests.md` with the test name.

## Outputs (S out)
- `../../server/` (code, tests, demo). How to run: `../../server/README.md`.

## Mind (M)
The builder AI, with the owner reviewing.

## Tools (T)
- `npm test`, `npm run demo`, `npm start` (Node 22.13 or newer).

## Limits
- Nothing goes online from this stage. No deploys, no accounts, no real bots.
- No keys in the repo. Keys live only in ignored files (`../../server/.gitignore`, `../../.gitignore`).
- Do not build anything marked Next, Later or Not in version 1 (`../../README.md`, rules).

## Proof
`npm test` passes and `npm run demo` prints DEMO PASSED.

## Status
Built Dec 22, 2026: 36 tests pass with fake bots. Not yet run with real Grok Bots (stage 08).
