# Contributing

Thanks for helping with Conn.

## Run the tests

You need Node.js 22.13 or newer.

```
npm install
npm test
npm run demo
```

`npm test` must pass and `npm run demo` must print DEMO PASSED before a change is ready.

## Keep the rules

Follow the rules in [README.md](README.md), "Rules for any AI working on this." They apply to people too:

1. Read [CONTEXT.md](CONTEXT.md) and open only the stage contract your change needs.
2. Do not build anything marked "Next," "Later" or "Not in version 1."
3. Every new rule gets a test in `server/test/`.
4. Keep each fact in one file. Link to it instead of copying it.
5. Keep every rule in `server/src/core.mjs`. HTTP and MCP only translate.

## Never commit secrets

No keys, `.env` files or real customer data. Keys live only in ignored files. The secret scan (`.gitleaks.toml`) must pass; never bypass it.

## License

By contributing you agree your work is released under the MIT license in [LICENSE](LICENSE).
