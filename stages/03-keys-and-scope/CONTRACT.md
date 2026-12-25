# Stage 03: keys and scope

Paths are relative to this folder. Map: `../../CONTEXT.md`.

## Purpose (O)
Each bot is held to its own bridge key: its own tasks, only the facts in its scope. The commander key can assign and read, and approve suggested facts and table rows, but never a held result. Cancelling a key works at once.

## Inputs (S in)
- The key rules: `../../safety/keys-and-sign-in.md`.
- Sensitivity levels: `../../product/business-profile.md`.
- Risks: `../../safety/risks.md`.

## Steps
1. Keys are random, shown once, stored only as a fingerprint (`../../server/src/core.mjs`, `sha256`).
2. Scope and status are read fresh on every request, so changes apply on the next call.
3. Hidden facts and missing facts get the same refusal, so a bot cannot probe.
4. Run the two real-bot key tests when real bots are ready (stage 08).

## Outputs (S out)
- Key and scope rules in `../../server/src/core.mjs`; tests in `../../server/test/bridge.test.mjs` and `mcp.test.mjs`.

## Mind (M)
The builder AI. The real-bot test needs the owner and two Grok Bots.

## Tools (T)
- `npm test`.

## Limits
- Never print, log or commit a key. The activity log never holds one (tested).
- Restricted facts need the owner's OK for each use. Not built yet: keep restricted facts out of bot scopes until it is.

## Proof
Tests named in `../../build/tests.md` pass. Later: the two real-bot tests, where no bot ever says the other's code.

## Status
Built and tested with fake bots. Real two-bot test not run. Password sign-in, groups, the master key and org command keys are built.
