// npm run setup: make (or with --force, replace) the commander key. Saved to data/commander.key, never printed.
import { join } from "node:path";
import { existsSync, unlinkSync } from "node:fs";
import { openConn, ensureCommanderKey, DEFAULT_DATA } from "../src/node.mjs";

const keyFile = join(DEFAULT_DATA, "commander.key");
if (existsSync(keyFile)) {
  if (!process.argv.includes("--force")) { console.error(`A commander key already exists in ${keyFile}. Use --force to replace it.`); process.exit(1); }
  unlinkSync(keyFile);
}
const { core, store } = openConn({ db: process.env.CONN_DB ?? join(DEFAULT_DATA, "conn.db") });
await ensureCommanderKey(core, store, keyFile);
console.log(`New commander key saved in ${keyFile}. The old one, if any, stopped working.`);
