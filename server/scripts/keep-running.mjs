// keep-running: keeps one Conn bot checking in and works its queue.
// Run it on the machine where the bot's local tools live. Settings come from the environment, never the
// command line, so the bot key stays out of shell history:
//   CONN_URL                    the Conn address, e.g. https://conningtower.app
//   CONN_BOT_KEY                the bot's own key, sent as Authorization: Bearer. It is never printed.
//   CONN_TASK_COMMAND           a JSON list: the program, then its arguments, e.g. ["node","do-task.mjs"]. No shell.
//   CONN_TASK_TIMEOUT_SECONDS   optional, default 600: how long one task command may run.
// For each task the command gets {task, playbook, facts, claim_id} as one line of JSON on its input.
// Its standard output is the result. Exit code 0 reports the task done; anything else reports it failed,
// with the end of the error output. Between runs the script waits for the check-in time Conn gives it.
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

const MAX_RESULT = 50_000;
const DEFAULT_EVERY_MINUTES = 5;

export function parseCommand(text) {
  let list;
  try { list = JSON.parse(text); } catch { throw new Error('CONN_TASK_COMMAND must be a JSON list, such as ["node","do-task.mjs"].'); }
  if (!Array.isArray(list) || list.length < 1 || list.some((x) => typeof x !== "string" || !x))
    throw new Error("CONN_TASK_COMMAND must be a JSON list of text, with the program first.");
  return list;
}

// Runs one command with the task on its input. Never through a shell.
export function runCommand(argv, input, { timeoutMs = 600_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { shell: false, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (d) => { if (out.length < MAX_RESULT * 2) out += d; });
    child.stderr.on("data", (d) => { if (err.length < 20_000) err += d; });
    child.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, stdout: "", stderr: String(e.message), code: null }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ ok: code === 0, stdout: out, stderr: err, code }); });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

// One pass: check in; if work waits, claim one task, run it and report it.
// Returns a short summary. It never holds the key beyond the request header.
export async function runOnce({ baseUrl, key, argv, fetchImpl = globalThis.fetch, run = runCommand, timeoutMs } = {}) {
  const base = String(baseUrl).replace(/\/+$/, "");
  const call = async (method, path, body) => {
    const res = await fetchImpl(base + path, { method, headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text.slice(0, 200) }; }
    return { ok: res.status >= 200 && res.status < 300, status: res.status, data };
  };
  const checkIn = await call("POST", "/check-in");
  if (!checkIn.ok) return { checked: false, claimed: false, status: checkIn.status, error: checkIn.data.error ?? "check-in refused", every: DEFAULT_EVERY_MINUTES };
  const every = checkIn.data.check_in_every_minutes ?? DEFAULT_EVERY_MINUTES;
  if (!(checkIn.data.waiting_tasks > 0)) return { checked: true, claimed: false, every };
  const claim = await call("POST", "/tasks/claim");
  if (!claim.ok) return { checked: true, claimed: false, status: claim.status, error: claim.data.error ?? "claim refused", every };
  if (!claim.data.task) return { checked: true, claimed: false, every };
  const { task, claim_id, playbook, facts } = claim.data;
  const r = await run(argv, JSON.stringify({ task, playbook, facts, claim_id }) + "\n", { timeoutMs });
  const status = r.ok ? "done" : "failed";
  const result = r.ok
    ? (r.stdout.slice(0, MAX_RESULT) || "The command finished with no output.")
    : `The command exited with ${r.code === null ? "no code" : "code " + r.code}.\n${r.stderr.slice(-2_000)}`.slice(0, MAX_RESULT);
  const proof = `Ran ${argv[0]} for task ${task.id}; ${r.ok ? "exit code 0" : `exit code ${r.code ?? "none"}`}. Output is in the result.`;
  const report = await call("POST", `/tasks/${task.id}/result`, { claim_id, result, proof, status });
  return { checked: true, claimed: true, task_id: task.id, status, reported: report.ok, reported_status: report.data.status ?? null, every };
}

async function main() {
  const baseUrl = process.env.CONN_URL, key = process.env.CONN_BOT_KEY;
  if (!baseUrl || !key) {
    console.error("Set CONN_URL and CONN_BOT_KEY in the environment. The key is never printed.");
    process.exit(2);
  }
  const argv = parseCommand(process.env.CONN_TASK_COMMAND ?? "");
  const timeoutMs = Number(process.env.CONN_TASK_TIMEOUT_SECONDS ?? 600) * 1000;
  let stop = false;
  process.on("SIGINT", () => { stop = true; });
  const stamp = () => new Date().toISOString();
  for (;;) {
    let wait = DEFAULT_EVERY_MINUTES * 60_000;
    try {
      const r = await runOnce({ baseUrl, key, argv, timeoutMs });
      wait = (r.every ?? DEFAULT_EVERY_MINUTES) * 60_000;
      if (r.claimed) { console.log(`${stamp()} task ${r.task_id}: ${r.status}${r.reported ? "" : " (report not accepted)"}`); wait = 0; }
      else if (!r.checked) console.log(`${stamp()} check-in refused (${r.status}): ${r.error}`);
    } catch (e) {
      console.log(`${stamp()} could not reach Conn: ${e?.message ?? e}`);
    }
    if (stop) break;
    if (wait) await new Promise((res) => setTimeout(res, wait));
    if (stop) break;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
