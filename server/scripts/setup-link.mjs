// npm run setup-link: a one-time link to set the owner's username and password. Works once, for 15 minutes.
// Prints the link, which is the only copy. Set CONN_ORIGIN if Conn is not at http://127.0.0.1:8787.
import { join } from "node:path";
import { openConn, DEFAULT_DATA } from "../src/node.mjs";
import { createLogin } from "../src/login.mjs";

const { store } = openConn({ db: process.env.CONN_DB ?? join(DEFAULT_DATA, "conn.db") });
const origin = (process.env.CONN_ORIGIN ?? `http://127.0.0.1:${process.env.PORT ?? 8787}`).replace(/\/+$/, "");
const { token, expires_at } = await createLogin({ store }).mintSetupToken("owner");
console.log(`Open this link to set your username and password. It works once, until ${new Date(expires_at).toISOString().slice(11, 16)} UTC:`);
console.log(`${origin}/setup/${token}`);
