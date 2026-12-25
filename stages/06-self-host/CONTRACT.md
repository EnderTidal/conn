# Stage 06: self-host

Paths are relative to this folder. Map: `../../CONTEXT.md`.

## Purpose (O)
Anyone can download Conn and run it on their own computer with one command, with no account and no outside service.

## Inputs (S in)
- How to run: `../../server/README.md`.
- Self-host first: `../../DECISIONS.md`, "Hosting".

## Steps
1. Keep `npm install` then `npm start` working on a clean machine (Windows, Mac, Linux; Node 22.13 or newer).
2. The first start makes the commander key in an ignored file and never prints it.
3. Keep the self-host docs short and plain: what it is, one command, how a bot connects, what not to do (do not open it to the internet without sign-in).
4. Later: a container file and a guide for running it on a small server, only once sign-in exists.

## Outputs (S out)
- `../../server/README.md`, the "Run it" section of `../../README.md`.

## Mind (M)
The builder AI. A non-technical tester tries the steps cold.

## Tools (T)
- `npm start`, `npm test`, `npm run demo`.

## Limits
- Self-host must never need the hosted parts (sign-up, many businesses). Those sit in a separate layer (stage 09).
- No telemetry or calls home.

## Proof
A fresh clone runs `npm install && npm test && npm run demo` with no errors. A non-technical owner connects a first bot in under 10 minutes (tests.md box).

## Status
One-command local run built Dec 22, 2026. The 10-minute owner test not run.
