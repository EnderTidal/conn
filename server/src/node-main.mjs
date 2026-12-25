// npm start: run Conn on this machine. Settings come from environment variables:
//   PORT (8787), HOST (127.0.0.1), CONN_DB (server/data/conn.db), CONN_SILENT_MINUTES (15),
//   CONN_MAX_ACCOUNTS (2: the beta cap on accounts, yours included; the admin page can change it)
import { join } from "node:path";
import { openConn, ensureCommanderKey, serve, DEFAULT_DATA } from "./node.mjs";

const db = process.env.CONN_DB ?? join(DEFAULT_DATA, "conn.db");
const silentMs = Number(process.env.CONN_SILENT_MINUTES ?? 15) * 60_000;
const maxAccounts = process.env.CONN_MAX_ACCOUNTS ? Number(process.env.CONN_MAX_ACCOUNTS) : undefined;
// CONN_DATA_KEY: 32 random bytes, base64. It encrypts the stored data source keys. Unset: data sources are off.
const { core, store, http } = openConn({ db, silentMs, maxAccounts, dataKey: process.env.CONN_DATA_KEY });
const { keyFile, made } = await ensureCommanderKey(core, store, join(DEFAULT_DATA, "commander.key"));
const port = Number(process.env.PORT ?? 8787), host = process.env.HOST ?? "127.0.0.1";
await serve(http, { port, host });
setInterval(() => core.sweep().catch(console.error), 60_000).unref();
console.log(`Conn is running at http://${host}:${port}/ (status page), MCP at /mcp`);
console.log(`Commander key ${made ? "made and saved" : "is"} in ${keyFile}. It is never printed. Keep it private.`);
