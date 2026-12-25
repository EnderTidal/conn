// Export everything per organization: one zip of plain files the owner can read,
// keep, and later bring back. Plain code: the core (core.mjs) gathers the rows, this file turns them into files.
//
// Never in an export: a bot key, an enroll code, any fingerprint (hash), a data source key or its sealed form,
// a password or a session. Facts marked restricted are withheld unless the owner asked for them and confirmed it
// on the page, signed in. The zip is built in memory, so it has limits (EXPORT_LIMITS); whatever does not fit is
// listed in README.md and manifest.json, never dropped quietly.

export const EXPORT_FORMAT = { name: "conn-export", version: 1 };
// fileBytes: file attachments across the whole zip (Worker memory). tasks and auditRows: per organization.
export const EXPORT_LIMITS = { fileBytes: 40_000_000, tasks: 20_000, auditRows: 100_000 };
export const WITHHELD = "(restricted: not exported)";

const cell = (v) => {
  const s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) ? "'" + s : s; // no formulas when opened in a spreadsheet
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
// labels: what the header says for each column, when not the column keys themselves.
export const csv = (columns, rows, labels = columns) => [labels.map(cell).join(","), ...rows.map((r) => columns.map((c) => cell(r[c])).join(","))].join("\r\n") + "\r\n";
const iso = (t) => (t ? new Date(t).toISOString() : "");
const j = (v) => JSON.stringify(v, null, 2) + "\n";
// A safe file name: letters, numbers, dot, dash, underscore and space; never a path.
export const safeName = (n) => String(n ?? "file").split(/[\\/]/).pop().replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^\.+/, "").slice(0, 120) || "file";
const fromB64 = (b64) => { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
const quoteBlock = (s) => String(s ?? "").split("\n").map((l) => `> ${l}`).join("\n");

// d: what the core gathered for one organization. Returns { entries: [{path, data}], counts, skipped }.
// fileData(fileId) => base64. budget: { left } bytes of attachments still allowed in this zip (shared by organizations).
export async function orgEntries(d, { includeSensitive = false, budget, fileData }) {
  const p = (x) => `${d.org.id}/${x}`;
  const entries = [], skipped = [];
  const value = (f) => (f.sensitivity === "restricted" && !includeSensitive ? null : f.value);

  // facts: approved, and suggestions with their status
  const facts = d.facts.map((f) => ({ name: f.name, value: value(f), ...(value(f) === null ? { value_withheld: true } : {}), sensitivity: f.sensitivity,
    groups: d.groups.filter((g) => g.facts.includes(f.name)).map((g) => g.id), changed_in: f.changed_in, updated_at: iso(f.updated_at) }));
  const suggestions = d.suggestions.map((s) => ({ id: s.id, name: s.name, value: value(s), ...(value(s) === null ? { value_withheld: true } : {}), sensitivity: s.sensitivity,
    status: s.status, source: s.source ?? "", from: s.from_actor, created_at: iso(s.created_at), decided_at: iso(s.decided_at) }));
  entries.push({ path: p("facts.json"), data: j({ profile_version: d.profileVersion, facts, suggestions }) });
  entries.push({ path: p("facts.md"), data: [`# Facts: ${d.org.name}`, "",
    facts.length ? facts.map((f) => `## ${f.name}\n${f.value === null ? WITHHELD : f.value}\n\n*${f.sensitivity}; groups: ${f.groups.join(", ") || "none"}; updated ${f.updated_at}*`).join("\n\n") : "No facts yet.",
    "", suggestions.some((s) => s.status === "suggested") ? `## Waiting for your OK\n${suggestions.filter((s) => s.status === "suggested").map((s) => `- ${s.name}: ${s.value === null ? WITHHELD : s.value} (from ${s.from})`).join("\n")}` : ""].join("\n").trimEnd() + "\n" });

  // bots and their instructions. Never a key, a code or a fingerprint: only these named fields.
  const groupsOf = (id) => d.members.filter((m) => m.bot_id === id).map((m) => m.group_id);
  const bots = d.bots.map((b) => ({ id: b.id, name: b.name, status: b.status, instructions: b.instructions ?? "", groups: groupsOf(b.id),
    check_in_every_minutes: b.check_every ?? 5, daily_task_cap: b.daily_task_cap ?? null, daily_spend_usd: b.daily_spend_usd ?? null,
    created_at: iso(b.created_at), last_seen: iso(b.last_seen), archived_at: iso(b.archived_at) }));
  entries.push({ path: p("bots.json"), data: j(bots) });
  entries.push({ path: p("bots.md"), data: [`# Bots: ${d.org.name}`, "", ...(bots.length ? bots.map((b) => `## ${b.name} (${b.id})\n${b.status}; groups: ${b.groups.join(", ") || "none"}; checks in every ${b.check_in_every_minutes} min\n\n${b.instructions || "(no instructions)"}`) : ["No bots yet."])].join("\n\n") + "\n" });

  // groups, approval rules, playbooks, data sources (no key), the board
  entries.push({ path: p("groups.json"), data: j(d.groups.map((g) => ({ id: g.id, name: g.name, description: g.description, facts: g.facts, members: d.members.filter((m) => m.group_id === g.id).map((m) => m.bot_id) }))) });
  entries.push({ path: p("rules.json"), data: j({ approval_rules: d.rules.map((r) => ({ id: r.id, group: r.group_id || "any", kind: r.kind, action: r.action, set_by: r.created_by, updated_at: iso(r.updated_at) })) }) });
  for (const pb of d.playbooks) entries.push({ path: p(`playbooks/${safeName(pb.name)}.md`), data: `<!-- playbook ${pb.name}, version ${pb.version} -->\n${pb.body}\n` });
  entries.push({ path: p("sources.json"), data: j(d.sources.map((s) => ({ name: s.name, base_url: s.base_url, host: s.allowed_host, auth_style: s.auth_style, auth_name: s.auth_name,
    rate_per_minute: s.rate_per_minute, grants: d.grants.filter((g) => g.source_name === s.name).map((g) => ({ group: g.group_id, level: g.level })),
    key: "not exported: store it again after an import" }))) });
  entries.push({ path: p("board.json"), data: j(d.widgets.map((w) => ({ kind: w.kind, title: w.title, config: w.config, position: w.position }))) });

  // tasks: one JSON (everything) and one Markdown (to read) each, an index, and their files
  if (d.tasksCut) skipped.push(`${d.org.id}: only the newest ${EXPORT_LIMITS.tasks} tasks are in this export.`);
  const index = [];
  for (const t of d.tasks) {
    const files = [];
    for (const f of t.attachments) {
      const path = p(`tasks/${t.id}-files/${f.id}-${safeName(f.name)}`);
      if (f.size > budget.left) { skipped.push(`${path} (${f.size} bytes): over the export size limit. Download it from the task page.`); files.push({ ...f, path: null, skipped: true }); continue; }
      budget.left -= f.size;
      entries.push({ path, data: fromB64(await fileData(f.id)) });
      files.push({ ...f, path: path.slice(d.org.id.length + 1) });
    }
    const out = { ...t, attachments: files };
    entries.push({ path: p(`tasks/${t.id}.json`), data: j(out) });
    const asks = (t.questions ?? []).map((a) => `- Asked ${iso(a.asked_at)}: ${a.question}${a.answer ? `\n  Answer from ${a.answered_by}, ${iso(a.answered_at)}: ${a.answer}` : ""}`).join("\n");
    entries.push({ path: p(`tasks/${t.id}.md`), data: [`# #${t.id} ${t.title}`, "", `Status: ${t.status}. For: ${t.to}.${t.kind ? ` Kind: ${t.kind}.` : ""} Made ${iso(t.created_at)} by ${t.created_by ?? "?"}. Updated ${iso(t.updated_at)}.`,
      "", "## Brief", t.brief || "(none)", ...(asks ? ["", "## Questions and answers", asks] : []),
      ...(t.progress?.length ? ["", "## Progress", t.progress.map((x) => `- ${iso(x.at)}: ${x.note}`).join("\n")] : []),
      ...(t.result ? ["", "## Result", t.result] : []), ...(t.proof ? ["", "## Proof", quoteBlock(t.proof)] : []),
      ...(t.table ? ["", `## Table`, `${t.table.columns.length} columns, ${t.table.rows.length} rows: in ${t.id}.json.`] : []),
      ...(files.length ? ["", "## Files", files.map((f) => `- ${f.name} (${f.size} bytes, ${f.mime})${f.path ? `: ${f.path}` : ": not in this export"}`).join("\n")] : [])].join("\n") + "\n" });
    index.push({ id: t.id, title: t.title, to: t.to, status: t.status, kind: t.kind, priority: t.priority, created_at: iso(t.created_at), updated_at: iso(t.updated_at), files: t.attachments.length });
  }
  entries.push({ path: p("tasks/index.csv"), data: csv(["id", "title", "to", "status", "kind", "priority", "created_at", "updated_at", "files"], index) });

  // the audit trail of this organization
  if (d.auditCut) skipped.push(`${d.org.id}: only the newest ${EXPORT_LIMITS.auditRows} audit rows are in this export. The Audit page has the rest.`);
  entries.push({ path: p("audit.csv"), data: d.auditCsv });

  // the wiki and the business tables
  for (const e of d.extra ?? []) entries.push({ path: p(e.path), data: e.data });

  const counts = { facts: facts.length, suggestions: suggestions.length, bots: bots.length, groups: d.groups.length, rules: d.rules.length, playbooks: d.playbooks.length,
    sources: d.sources.length, tasks: d.tasks.length, files: d.tasks.reduce((n, t) => n + t.attachments.length, 0), audit_rows: d.auditRows, ...(d.extraCounts ?? {}) };
  return { entries, counts, skipped };
}

// The README at the top of the zip.
export function readme({ at, account, orgs, includeSensitive, skipped }) {
  return [`# Conn export`, "", `Made ${iso(at)} for account ${account}. ${orgs.length === 1 ? `Organization: ${orgs[0].name} (${orgs[0].id}).` : `Organizations: ${orgs.map((o) => `${o.name} (${o.id})`).join(", ")}.`}`, "",
    "Plain files: JSON for programs, Markdown and CSV for people. One folder per organization:", "",
    "- facts.json, facts.md: your business facts and the suggestions waiting for you.",
    "- bots.json, bots.md: your bots and their instructions. No keys.",
    "- groups.json, rules.json, playbooks/, sources.json, board.json: groups, approval rules, playbooks, data sources (no keys) and your board.",
    "- tasks/: one JSON and one Markdown file per task (brief, questions, progress, result, proof), tasks/index.csv, and each task's files.",
    "- audit.csv: the audit trail.",
    "- wiki/: your wiki pages in Markdown, with their recent versions and wiki/index.json.",
    "- corpus/: your business tables (people, customers and the rest), hidden ones too. tables.json holds the columns; each table has a CSV and a JSON file; suggestions.json holds what bots suggested. Facts are in facts.json.", "",
    "manifest.json lists what is here, for bringing it back into Conn later.", "",
    includeSensitive ? "Restricted facts ARE in this export: you asked for them. Keep this file somewhere safe." : `Restricted facts are not in this export. Their values read "${WITHHELD}".`,
    "No bot key, connect code, master key, password or data source key is ever in an export.", "",
    ...(skipped.length ? ["## Not in this export", "", ...skipped.map((s) => `- ${s}`), ""] : [])].join("\n");
}
