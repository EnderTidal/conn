# Stage 09: hosted deploy

Paths are relative to this folder. Map: `../../CONTEXT.md`.

## Purpose (O)
Run the same public code as a hosted service, so owners do not need their own server.

## Inputs (S in)
- Hosting plan: `../../build/hosting.md` (Cloudflare Workers, D1, Durable Objects, scheduled jobs).
- Sign-in plan: `../../safety/keys-and-sign-in.md`.
- The seam: `../../server/README.md`, "Self-host and hosted".

## Steps
1. Write a D1 store that matches the interface in `../../server/src/store-sqlite.mjs`. Keep claim as one atomic statement.
2. Add a hosted layer in front of the core: find the business from the request, open its store. The core does not change.
3. Add owner sign-in before any business data is shown.
4. Run the scheduled silent-bot check (`core.sweep`) every minute.
5. Run every server test against the hosted build, plus: no customer can see another customer's data, and 1,000 fake customers at once with no lost or doubled tasks.
6. Deploy only on the owner's OK.

## Outputs (S out)
- `../../server/cloudflare/`, with the Worker entry, the D1 store and the tenant layer. The core stays in `../../server/src/`.

## Mind (M)
The builder AI. The owner approves each deploy.

## Tools (T)
- The host's command line tool, only after the owner says yes.

## Limits
- No deploy, account or domain without the owner's yes.
- Hosted-only code stays out of the core so self-host keeps working.

## Proof
All tests pass against the hosted build, including the two multi-customer tests.

## Status
Built and live on Cloudflare. The test with 1,000 fake customers at once has not been run.
