// npm run owner -- <command>. The owner's tools, run on the machine that holds Conn's data.
// A held result is never accepted by a key. A commander key can approve suggested facts over HTTP and MCP.
//   suggestions                       list suggested facts waiting for you
//   approve <id> | reject <id>        decide one suggestion
//   set-fact <name> <value> [public|internal|restricted]
//   facts                             list approved facts
//   playbook <name> <file.md>         save a new version of a playbook
//   feedback                          list feedback sent from this Conn
//   feedback-status <id> <status>     set a feedback's status: new, seen, planned, done or wont_do (the Conn team's step)
// Every command works on one organization: CONN_ORG=<id> (default: the current one).
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { openConn, DEFAULT_DATA } from "../src/node.mjs";

const { core, store } = openConn({ db: process.env.CONN_DB ?? join(DEFAULT_DATA, "conn.db") });
const [cmd, a, b, c] = process.argv.slice(2);
// Which organization: CONN_ORG=work npm run owner -- ... Left out: the current one.
const org = process.env.CONN_ORG || (await core.currentOrg());
const own = core.ownerAt(org);
const out = (v) => console.log(JSON.stringify(v, null, 2));
try {
  if (cmd === "suggestions") out(await own.suggestions());
  else if (cmd === "approve") out(await own.approve(a));
  else if (cmd === "reject") out(await own.reject(a));
  else if (cmd === "set-fact") out(await own.setFact(a, b, c));
  else if (cmd === "facts") out(store.forOrg(org).listFacts());
  else if (cmd === "feedback") out(await core.product.myFeedback({ role: "commander", actor: "owner", via: "machine" }));
  else if (cmd === "feedback-status") out(await core.product.setFeedbackStatus(a, b, "conn team"));
  else if (cmd === "playbook") out(await own.putPlaybook(a, readFileSync(b, "utf8")));
  else { console.log("Commands: suggestions | approve <id> | reject <id> | set-fact <name> <value> [sensitivity] | facts | playbook <name> <file> | feedback | feedback-status <id> <status>"); process.exit(1); }
} catch (e) { console.error(e.message); process.exit(1); }
