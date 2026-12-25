// The corpus (migration 0017): the database of the business, per organization.
// Tables a small business keeps (people, customers, offerings, vendors, places), each adjustable by the owner:
// add a table, add or rename a column, hide what is not used. Hiding never deletes. Facts stay where they were
// and show as one more table. The owner's CEO bot (any commander key) sets up and fills the tables too.
// What a bot may do is set per table and per group: read yes or no; add, change and delete each no, with the owner's approval, or straight in. The owner or the CEO bot (any commander
// key) approves what waits; a bot never does. Facts keep their own table and
// rights (groups), and are approved the same way (core.mjs).
// Three things a commander key only asks for, and the owner allows on the web (migration 0019): deleting a row,
// a right to act straight in, and any right in a table marked personal.
//
// The core (core.mjs) makes one of these per organization over that organization's store.
import { ConnError, looksSecret, refuseSecrets } from "./core.mjs";
import { NO_RIGHTS, PERSONAL_TABLES, readersOf, sharesToRights } from "./store-shared.mjs";

const fail = (status, message) => { throw new ConnError(status, message); };

// What the owner sees in the nav, on the page and in the copy. In code it is the corpus. Change it here only.
export const CORPUS_LABEL = "Business info";

// tables: made by the owner, on top of the defaults. columns and rows: per table, hidden ones included.
// rowChars: all of one row's text. waiting: rows waiting for the owner, per organization.
export const CORPUS_LIMITS = { tables: 30, columns: 30, rows: 5000, name: 60, description: 300, cell: 2000, rowChars: 8000, source: 500, reason: 300, suggestions: 50, suggestionsMax: 200, wiki: 10, waiting: 500, requests: 100, page: 200, pageMax: 500 };
export const FACTS_TABLE = "facts";
export const TABLE_ID = /^[a-z0-9][a-z0-9-]{0,59}$/;
const RESERVED = new Set([FACTS_TABLE, "new", "suggest", "suggestions", "tables"]);

const cols = (...names) => names.map((name) => ({ id: slug(name, "_"), name, hidden: false }));
export const DEFAULT_TABLES = [
  { id: "people", name: "People", description: "Your team and what each person does.", columns: cols("Name", "Role", "Phone", "Email", "Notes") },
  { id: "customers", name: "Customers", description: "Who you work for.", columns: cols("Name", "Phone", "Email", "Address", "Notes") },
  { id: "offerings", name: "Offerings", description: "The products and services you sell, with prices.", columns: cols("Name", "Description", "Price", "Notes") },
  { id: "vendors", name: "Vendors", description: "Who you buy from.", columns: cols("Name", "What they supply", "Contact", "Phone", "Email", "Notes") },
  { id: "places", name: "Places", description: "Your locations and the areas you serve.", columns: cols("Name", "Type", "Address or area", "Hours", "Notes") },
].map((t, i) => ({ ...t, rights: sharesToRights([], false), hidden: false, personal: PERSONAL_TABLES.includes(t.id), position: i + 1, version: 0 }));
// How far a bot may go with add, change and delete, least first.
export const LEVELS = ["no", "approval", "direct"];
const ACTIONS = ["add", "change", "delete"];
// Each right that differs between two sets: [{who: "all_bots" or a group id, right, from, to}].
export function rightsDiff(before, after) {
  const out = [];
  for (const who of ["all_bots", ...new Set([...Object.keys(before.groups), ...Object.keys(after.groups)])]) {
    const a = (who === "all_bots" ? before.all_bots : before.groups[who]) ?? NO_RIGHTS, b = (who === "all_bots" ? after.all_bots : after.groups[who]) ?? NO_RIGHTS;
    for (const right of ["read", ...ACTIONS]) if (a[right] !== b[right]) out.push({ who, right, from: a[right], to: b[right] });
  }
  return out;
}
// Does this change of rights need the owner? A step up to "direct" anywhere, or any step up in a personal table.
const stepUp = (d) => (d.right === "read" ? d.to : LEVELS.indexOf(d.to) > LEVELS.indexOf(d.from));
const needsOwner = (before, after, personal) => rightsDiff(before, after).some((d) => d.to === "direct" || (personal && stepUp(d)));
const OWNER_OK = `This waits for the owner's OK on the ${CORPUS_LABEL} page.`;
// The most a bot may do in a table: the best of all_bots and each of its groups, action by action.
function canDo(t, mine) {
  const out = { ...NO_RIGHTS };
  for (const r of [t.rights.all_bots, ...Object.entries(t.rights.groups).filter(([g]) => mine.has(g)).map(([, x]) => x)]) {
    out.read ||= r.read;
    for (const a of ACTIONS) if (LEVELS.indexOf(r[a]) > LEVELS.indexOf(out[a])) out[a] = r[a];
  }
  return out;
}
export const NO_TABLE_RIGHTS = "no table rights yet";
const anyRight = (r) => r.read || ACTIONS.some((a) => r[a] !== "no");
// One line for the bot's rules: what it may do here.
export const rightsWords = (r) => [r.read ? "read rows" : "not read rows", ...ACTIONS.map((a) => (r[a] === "no" ? `not ${a} rows` : `${a} rows ${r[a] === "direct" ? "straight in" : "with the owner's approval"}`))].join(", ");
const FACTS_COLUMNS = [{ id: "name", name: "Name", hidden: false }, { id: "value", name: "Value", hidden: false }];
const FACTS_ABOUT = "Short single values, such as hours or a link.";

// "What they supply" -> what_they_supply (a column) or what-they-supply (a table)
function slug(s, dash) {
  return String(s ?? "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, dash).slice(0, 50).replace(new RegExp(`^${dash}+|${dash}+$`, "g"), "");
}
function freeId(base, dash, taken) {
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}${dash}${n}`;
  return id;
}
const oneLine = (v) => String(v).replace(/\s+/g, " ").trim();
const truthy = (v) => v === true || v === 1 || v === "1" || v === "on";
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// log, actorOf: the core's audit log and caller name. wikiFor(bot), factsFor(bot): what a bot may read.
// noteSent(bot, facts): the receipt for facts sent. factData, suggestFact: the facts, as they always worked.
// Shared by suggested rows (here) and suggested facts (core.mjs).
// One page of what waits, oldest first. all: things with an id. after: the last id seen.
export function pageOfWaiting(all, { after, limit } = {}) {
  const from = after === undefined || after === null || after === "" ? 0 : Number(after);
  const n = limit === undefined || limit === null || limit === "" ? CORPUS_LIMITS.suggestions : Number(limit);
  if (!Number.isInteger(from) || from < 0) fail(400, "after must be an id from this list.");
  if (!Number.isInteger(n) || n < 1 || n > CORPUS_LIMITS.suggestionsMax) fail(400, `limit must be 1 to ${CORPUS_LIMITS.suggestionsMax}.`);
  const rest = all.filter((s) => s.id > from), page = rest.slice(0, n);
  return { total: all.length, page, next_after: rest.length > n ? page.at(-1).id : null };
}
// Why something was rejected: optional. It is kept in the audit trail, so it may not repeat the values it is about.
export function rejectReason(reason, values) {
  if (reason !== undefined && reason !== null && typeof reason !== "string") fail(400, "reason must be text.");
  const why = oneLine(reason ?? "");
  if (why.length > CORPUS_LIMITS.reason) fail(400, `The reason is too long (max ${CORPUS_LIMITS.reason}).`);
  if (looksSecret(why)) fail(400, "The reason looks like it holds a password, key or card number. Keep those out of Conn.");
  const plain = (v) => ` ${String(v ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `, said = plain(why);
  if (why && values.map(plain).some((v) => v.length > 4 && said.includes(v)))
    fail(400, "The reason repeats a value from the suggestion. It is kept in the audit trail, so say why without the values.");
  return why;
}

export function createCorpus({ store, now, log, actorOf, wikiFor, factsFor, noteSent, factData, suggestFact, tellOwner }) {
  // ---------- tables ----------
  async function tables() {
    const saved = new Map((await store.listCorpusTables()).map((t) => [t.id, t]));
    const all = DEFAULT_TABLES.map((d) => { const s = saved.get(d.id); saved.delete(d.id); return s ?? structuredClone(d); });
    return [...all, ...saved.values()].sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1));
  }
  const missing = (id, forWho = "") => fail(404, `No table named ${String(id).slice(0, 60)}${forWho}.`);
  async function tableOrFail(id) { return (await tables()).find((t) => t.id === id) ?? missing(id); }
  async function tablesFor(b) {
    const mine = new Set((await store.groupsOfBot(b.id)).map((g) => g.id));
    return (await tables()).filter((t) => !t.hidden).map((t) => ({ ...t, can: canDo(t, mine) })).filter((t) => anyRight(t.can));
  }
  // For a list of bots, read once: (group ids) => {table: rights}, or the words that show the gap.
  async function rightsLookup() {
    const open = (await tables()).filter((t) => !t.hidden);
    return (groups) => {
      const mine = new Set(groups), has = open.map((t) => [t.id, canDo(t, mine)]).filter(([, r]) => anyRight(r));
      return has.length ? Object.fromEntries(has) : NO_TABLE_RIGHTS;
    };
  }
  async function tableForBot(b, id) { return (await tablesFor(b)).find((t) => t.id === id) ?? missing(id, ` for ${b.name}`); }
  const shown = (t) => t.columns.filter((c) => !c.hidden);

  function cleanName(v, what) {
    if (typeof v !== "string") fail(400, `${what} needs a name.`);
    const name = oneLine(v);
    if (!name) fail(400, `${what} needs a name.`);
    if (name.length > CORPUS_LIMITS.name) fail(400, `That name is too long (max ${CORPUS_LIMITS.name}).`);
    if (looksSecret(name)) fail(400, "That looks like a password, key or card number. Keep those out of Conn.");
    return name;
  }
  function columnName(v) {
    const name = cleanName(v, "A column");
    refuseSecrets(slug(name, "_"), ""); // no "Password" or "Card number" column
    if (!slug(name, "_")) fail(400, "A column name needs a letter or a number.");
    return name;
  }
  // Lays new rights over the old ones: {all_bots?: R, groups?: {id: R}}. A group left out stays as it is, an action left
  // out of R stays as it is, and null takes every right away. What comes out is in one fixed order.
  function cleanRights(change, old, known) {
    const plain = (v) => v && typeof v === "object" && !Array.isArray(v);
    const how = 'rights must look like {"all_bots": R, "groups": {"<group id>": R}}, where R is {"read": true or false, "add", "change" and "delete": "no", "approval" or "direct"}.';
    if (!plain(change) || Object.keys(change).some((k) => k !== "all_bots" && k !== "groups") || (change.groups !== undefined && !plain(change.groups))) fail(400, how);
    const one = (was, r) => {
      if (r === null) return { ...NO_RIGHTS };
      if (!plain(r) || Object.entries(r).some(([k, v]) => (k === "read" ? typeof v !== "boolean" : !ACTIONS.includes(k) || !LEVELS.includes(v)))) fail(400, how);
      const m = { ...NO_RIGHTS, ...was, ...r };
      return { read: m.read, add: m.add, change: m.change, delete: m.delete };
    };
    const bad = Object.keys(change.groups ?? {}).filter((g) => !known.has(g));
    if (bad.length) fail(400, `No group named ${bad.slice(0, 3).join(", ")}.`);
    const all_bots = change.all_bots === undefined ? old.all_bots : one(old.all_bots, change.all_bots);
    const groups = new Map(Object.entries(old.groups));
    for (const [g, r] of Object.entries(change.groups ?? {})) groups.set(g, one(groups.get(g), r));
    const kept = [...groups].filter(([, r]) => anyRight(r)).sort(([a], [b]) => (a < b ? -1 : 1));
    for (const [who, r] of [["All bots", all_bots], ...kept.map(([g, r]) => [`The group ${g}`, r])])
      if (!r.read && !all_bots.read && (r.change !== "no" || r.delete !== "no")) fail(400, `${who} can change or delete rows only if it can read them. Turn on Read too.`);
    return { all_bots, groups: Object.fromEntries(kept) };
  }
  // locked: the caller is a commander key. Rights only the owner may give are then not saved: the answer is null, and nothing
  // has changed (askRights asks the owner). Decided on the same read the save is made from, so a flag turned on meanwhile holds.
  // Make a table (no old one) or change one. columns: [{id, name?, hidden?}] changes columns that exist.
  // add_columns: names of new ones. Nothing here removes a column or a table: they are hidden, and rows keep their values.
  async function saveTable(w, id, args = {}, locked = false) {
    const all = await tables();
    const old = id ? all.find((t) => t.id === id) ?? missing(id) : null;
    if (old && args.base_version != null && args.base_version !== "" && Number(args.base_version) !== old.version)
      fail(409, "Someone changed this table since you opened it. Reload it and make your change again.");
    const name = args.name === undefined && old ? old.name : cleanName(args.name, "A table");
    const clash = all.find((t) => t.id !== old?.id && t.name.toLowerCase() === name.toLowerCase());
    if (clash) fail(409, `You already have a table named ${clash.name}${clash.hidden ? ". It is hidden: show it again instead" : ""}.`);
    if (name.toLowerCase() === FACTS_TABLE) fail(409, "Facts is built in. Pick another name.");
    const description = args.description === undefined ? old?.description ?? "" : oneLine(args.description ?? "");
    if (description.length > CORPUS_LIMITS.description) fail(400, `The description is too long (max ${CORPUS_LIMITS.description}).`);
    if (looksSecret(description)) fail(400, "That looks like a password, key or card number. Keep those out of Conn.");
    const columns = (old?.columns ?? []).map((c) => ({ ...c }));
    if (args.columns !== undefined && !Array.isArray(args.columns)) fail(400, "columns must be a list of {id, name, hidden}.");
    for (const ch of args.columns ?? []) {
      const c = columns.find((x) => x.id === ch?.id);
      if (!c) fail(400, `${name} has no column ${String(ch?.id).slice(0, 60)}.`);
      if (ch.name !== undefined && oneLine(ch.name) !== c.name) c.name = columnName(ch.name);
      if (ch.hidden !== undefined) c.hidden = truthy(ch.hidden);
    }
    if (args.add_columns !== undefined && !Array.isArray(args.add_columns)) fail(400, "add_columns must be a list of names.");
    for (const n of args.add_columns ?? []) {
      const cn = columnName(n);
      columns.push({ id: freeId(slug(cn, "_"), "_", new Set(columns.map((c) => c.id))), name: cn, hidden: false });
    }
    if (columns.length > CORPUS_LIMITS.columns) fail(400, `A table can have up to ${CORPUS_LIMITS.columns} columns, hidden ones included.`);
    if (!columns.some((c) => !c.hidden)) fail(400, "A table needs at least one column that shows.");
    const seen = new Map();
    for (const c of columns) {
      const k = c.name.toLowerCase();
      if (seen.has(k)) fail(409, `${name} already has a column named ${c.name}${seen.get(k).hidden || c.hidden ? ". One of them is hidden: show it again instead" : ""}.`);
      seen.set(k, c);
    }
    let rights = old?.rights ?? sharesToRights([], false);
    if (args.rights !== undefined) rights = cleanRights(args.rights, rights, new Set((await store.listGroups()).map((g) => g.id)));
    const personal = args.personal === undefined ? old?.personal ?? false : truthy(args.personal);
    if (locked && needsOwner(old?.rights ?? sharesToRights([], false), rights, personal)) return null;
    const hidden = args.hidden === undefined ? old?.hidden ?? false : truthy(args.hidden);
    let tid = old?.id;
    if (!tid) {
      if (all.length - DEFAULT_TABLES.length >= CORPUS_LIMITS.tables) fail(400, `You can add up to ${CORPUS_LIMITS.tables} tables.`);
      const base = slug(name, "-");
      if (!base) fail(400, "A table name needs a letter or a number.");
      tid = freeId(RESERVED.has(base) ? `${base}-table` : base, "-", new Set(all.map((t) => t.id)));
    }
    const next = { id: tid, name, description, columns, rights, hidden, personal, position: old?.position ?? Math.max(0, ...all.map((t) => t.position)) + 1 };
    const view = (t) => t && { name: t.name, columns: t.columns.map((c) => (c.hidden ? `${c.name} (hidden)` : c.name)), rights: t.rights, hidden: t.hidden, personal: t.personal };
    if (old && same(view(old), view(next)) && old.description === description) return old;
    const by = actorOf(w).actor, t = now();
    const ok = await store.putCorpusTable({ ...next, version: (old?.version ?? 0) + 1, created_by: old?.created_by ?? by, created_at: old?.created_at ?? t, updated_by: by, updated_at: t });
    if (!ok) fail(409, "Someone changed this table since you opened it. Reload it and make your change again.");
    await log(w, old ? "corpus_table_updated" : "corpus_table_created", null, `${tid}: ${name}`, { target: `corpus:${tid}`, before: view(old), after: view(next) });
    return tableOrFail(tid);
  }
  // A deleted group reads nothing, even if a new group takes its name later.
  async function dropGroup(w, id) {
    for (const t of await store.listCorpusTables()) if (t.rights.groups[id]) await saveTable(w, t.id, { rights: { groups: { [id]: null } } });
  }

  // ---------- rows ----------
  // values: {column id or name: text}. Only columns that show can be set. An empty text clears one.
  function cleanValues(t, values) {
    if (!values || typeof values !== "object" || Array.isArray(values)) fail(400, "values must be an object: {column: text}.");
    const open = shown(t), out = {};
    for (const [k, v] of Object.entries(values)) {
      const c = open.find((x) => x.id === k) ?? open.find((x) => x.name.toLowerCase() === oneLine(k).toLowerCase());
      if (!c) fail(400, `${t.name} has no column ${k.slice(0, 60)}. Its columns: ${open.map((x) => x.id).join(", ")}.`);
      if (v !== null && !["string", "number", "boolean"].includes(typeof v)) fail(400, `${c.name} must be text.`);
      const s = v === null ? "" : String(v).replace(/\r\n?/g, "\n").trim();
      if (s.length > CORPUS_LIMITS.cell) fail(400, `${c.name} is too long (max ${CORPUS_LIMITS.cell}). Put long text in a wiki page and link it.`);
      if (looksSecret(s)) fail(400, `${c.name} looks like a password, key or card number. Keep those out of Conn.`);
      out[c.id] = s;
    }
    return out;
  }
  function cleanWiki(list, known) {
    if (list === undefined || list === null) return null;
    if (!Array.isArray(list) || list.some((s) => typeof s !== "string")) fail(400, "wiki must be a list of wiki page names (slugs).");
    const out = [...new Set(list)];
    if (out.length > CORPUS_LIMITS.wiki) fail(400, `A row can link up to ${CORPUS_LIMITS.wiki} wiki pages.`);
    const bad = out.filter((s) => !known.has(s));
    if (bad.length) fail(400, `No wiki page named ${bad[0].slice(0, 60)}.`);
    return out;
  }
  const pageSlugs = async (b) => new Set((b ? await wikiFor(b) : await store.listWiki()).map((p) => p.slug));
  // Lays new values over old ones and drops the empty ones. A row keeps at least one value.
  function merge(old, values) {
    const out = Object.fromEntries(Object.entries({ ...old, ...values }).filter(([, v]) => v !== ""));
    if (!Object.keys(out).length) fail(400, "Fill in at least one column.");
    if (JSON.stringify(out).length > CORPUS_LIMITS.rowChars) fail(400, `That row is too long (max ${CORPUS_LIMITS.rowChars} characters). Put long text in a wiki page and link it.`);
    return out;
  }
  async function rowOrFail(t, id) {
    const n = Number(id), r = Number.isInteger(n) && n > 0 ? await store.getCorpusRow(t.id, n) : null;
    if (!r) fail(404, `No row ${String(id).slice(0, 20)} in ${t.name}.`);
    return r;
  }
  async function roomOrFail(t) {
    if ((await store.countCorpusRows(t.id)) >= CORPUS_LIMITS.rows) fail(400, `${t.name} is full (${CORPUS_LIMITS.rows} rows). Delete rows you no longer need.`);
  }
  // A bot sees the columns that show, and links only to pages it can read.
  const pick = (vals, columns) => Object.fromEntries(columns.filter((c) => vals[c.id] !== undefined).map((c) => [c.id, vals[c.id]]));
  const rowLine = (r, columns, slugs) => ({ row_id: r.id, values: pick(r.vals, columns), wiki: r.wiki.filter((s) => slugs.has(s)), version: r.version, updated_at: r.updated_at });
  const tableLine = (t, rows) => ({ id: t.id, name: t.name, description: t.description, columns: shown(t).map((c) => ({ id: c.id, name: c.name })), rows });
  const ownerLine = (t, rows, waiting) => ({ ...tableLine(t, rows), columns: t.columns, waiting, hidden: t.hidden, personal: t.personal, rights: t.rights,
    visible_to: t.hidden ? "no bots: hidden" : t.rights.all_bots.read ? "all bots" : readersOf(t.rights).length ? readersOf(t.rights) : "no bots yet", version: t.version, is_default: DEFAULT_TABLES.some((d) => d.id === t.id) });

  // One page of rows. q searches only the columns the caller may see, so a search never reveals a hidden one.
  async function readRows(t, columns, slugs, { q, after, limit } = {}) {
    const from = after === undefined || after === null || after === "" ? 0 : Number(after);
    const n = limit === undefined || limit === null || limit === "" ? CORPUS_LIMITS.page : Number(limit);
    if (!Number.isInteger(from) || from < 0) fail(400, "after must be a row_id.");
    if (!Number.isInteger(n) || n < 1 || n > CORPUS_LIMITS.pageMax) fail(400, `limit must be 1 to ${CORPUS_LIMITS.pageMax}.`);
    const text = String(q ?? "").trim().toLowerCase().slice(0, 100);
    let rows, total;
    if (text) {
      const hits = (await store.listCorpusRows(t.id, 0, CORPUS_LIMITS.rows)).filter((r) => columns.some((c) => (r.vals[c.id] ?? "").toLowerCase().includes(text)));
      total = hits.length;
      rows = hits.filter((r) => r.id > from).slice(0, n + 1);
    } else {
      total = await store.countCorpusRows(t.id);
      rows = await store.listCorpusRows(t.id, from, n + 1);
    }
    const more = rows.length > n;
    rows = rows.slice(0, n);
    return { total, rows: rows.map((r) => rowLine(r, columns, slugs)), next_after: more ? rows.at(-1).id : null };
  }
  const factsRows = (list, q) => {
    const text = String(q ?? "").trim().toLowerCase();
    const rows = list.filter((f) => !text || f.name.includes(text) || String(f.value).toLowerCase().includes(text)).map((f) => ({ values: { name: f.name, value: f.value } }));
    return { total: rows.length, rows, next_after: null };
  };
  const factsLine = (rows) => ({ id: FACTS_TABLE, name: "Facts", description: FACTS_ABOUT, columns: FACTS_COLUMNS.map(({ id, name }) => ({ id, name })), rows });

  // ---------- suggestions ----------
  const sugLine = (s) => ({ id: s.id, table: s.table_id, row_id: s.row_id, change: s.is_change && !s.is_delete, delete: s.is_delete, values: s.vals, wiki: s.wiki, source: s.source, from: s.from_actor, created_at: s.created_at });
  // b: the bot, or null for a commander key. t: a table the caller may see.
  const STALE_ROW = "Someone changed this row since you opened it. Reload it and make your change again.";
  const freshOrFail = (r, v) => { if (v != null && v !== "" && Number(v) !== r.version) fail(409, STALE_ROW); };
  // remove: the suggestion is to delete the row.
  async function suggestRow(w, b, t, { values, row_id, wiki, source = "", base_version } = {}, remove = false) {
    const vals = remove ? {} : cleanValues(t, values ?? {});
    const links = remove ? [] : cleanWiki(wiki, await pageSlugs(b)) ?? [];
    if (typeof source !== "string" || source.length > CORPUS_LIMITS.source) fail(400, `source must be text, up to ${CORPUS_LIMITS.source}.`);
    if (looksSecret(source)) fail(400, "The source looks like it holds a password, key or card number. Keep those out of Conn.");
    const change = remove || (row_id !== undefined && row_id !== null);
    let saved = vals;
    if (remove) freshOrFail(await rowOrFail(t, row_id), base_version);
    else if (change) {
      const r = await rowOrFail(t, row_id);
      freshOrFail(r, base_version);
      merge(r.vals, vals);
      if (Object.entries(vals).every(([k, v]) => (r.vals[k] ?? "") === v) && links.every((s) => r.wiki.includes(s))) fail(400, "Nothing to change: the row already says that.");
    } else saved = merge({}, vals);
    const waiting = await store.listCorpusSuggestions("suggested");
    const by = actorOf(w).actor;
    const twin = waiting.find((s) => s.table_id === t.id && s.from_actor === by && s.is_change === change && s.is_delete === remove && (!change || s.row_id === Number(row_id)) && same(s.vals, saved) && same(s.wiki, links));
    if (twin) return { id: twin.id, table: t.id, ...(change ? { row_id: twin.row_id } : {}), status: "suggested", note: "You already suggested this. It waits for approval." };
    if (waiting.length >= CORPUS_LIMITS.waiting) fail(429, `${CORPUS_LIMITS.waiting} rows already wait for the owner. Try again once they are reviewed.`);
    const id = await store.insertCorpusSuggestion({ table_id: t.id, row_id: change ? Number(row_id) : null, is_change: change, is_delete: remove, vals: saved, wiki: links, source: source.trim(), from_actor: by, created_at: now() });
    await log(w, "corpus_row_suggested", null, t.name, { target: `corpus:${t.id}`, after: { suggestion: id, ...(change ? { row_id: Number(row_id) } : {}), ...(remove ? { delete: true } : { columns: Object.keys(saved) }) } });
    return { id, table: t.id, ...(change ? { row_id: Number(row_id) } : {}), status: "suggested", note: `The owner or their CEO bot approves it. ${remove ? "The row stays until then." : "No bot reads it until then."}` };
  }
  // A bot adds, changes or deletes a row, as far as its rights on the table go: refused, waiting for the owner, or at once.
  async function botWrite(w, b, id, action, args = {}) {
    const t = await tableForBot(b, id), level = t.can[action];
    if (level === "no") fail(403, `Refused: ${b.name} may not ${action} rows in ${t.name}. Ask the owner if you need to.`);
    if (level === "approval") return suggestRow(w, b, t, args, action === "delete");
    const out = action === "add" ? await addRow(w, t, args, b) : action === "change" ? await saveRow(w, t, args.row_id, args, b) : await dropRow(w, t, args.row_id, args);
    return { ...out, status: "applied" };
  }
  async function suggestToFacts(w, { values, row_id, source } = {}) {
    if (row_id !== undefined && row_id !== null) fail(400, "Facts have no row_id. Suggest the same name with a new value.");
    const extra = Object.keys(values ?? {}).filter((k) => k !== "name" && k !== "value");
    if (extra.length) fail(400, "Facts has two columns: name and value.");
    return { ...(await suggestFact(w, { name: values?.name, value: values?.value, source })), table: FACTS_TABLE };
  }
  // What waits, oldest first, as [suggestion, its table].
  async function waitingPairs(tableId) {
    const byId = new Map((await tables()).map((t) => [t.id, t]));
    return (await store.listCorpusSuggestions("suggested")).map((s) => [s, byId.get(s.table_id)]).filter(([, t]) => t && (!tableId || t.id === tableId));
  }
  // One of them with its table and, for a change or a delete, the row as it is now.
  const waitingLine = async (s, t) => ({ ...sugLine(s), table_name: t.name, table_hidden: t.hidden, now: s.is_change ? (await store.getCorpusRow(t.id, s.row_id))?.vals ?? null : null });
  async function waitingRows(tableId) {
    const out = [];
    for (const [s, t] of await waitingPairs(tableId)) out.push({ ...(await waitingLine(s, t)), columns: t.columns });
    return out;
  }

  // Approve and reject: the owner on the web (w is a name) or a commander key (w is the caller). Never a bridge key: core.mjs checks.
  // locked: a commander key, which never approves a delete.
  async function approveRow(w, id, locked = false) {
    const by = actorOf(w).actor;
    const s = await store.getCorpusSuggestion(Number(id));
    if (!s || s.status !== "suggested") fail(404, "No such suggestion waiting.");
    if (locked && s.is_delete) fail(403, `Deletes wait for the owner: only they can approve this one, on the ${CORPUS_LABEL} page. It still waits there.`);
    const t = await tableOrFail(s.table_id);
    if (s.is_delete) {
      const gone = await rowOrFail(t, s.row_id);
      if (!(await store.decideCorpusSuggestion(s.id, "approved", now()))) fail(404, "No such suggestion waiting.");
      await store.deleteCorpusRow(t.id, gone.id, now()); // its suggestions go too, this one included
      await log(w, "corpus_row_approved", null, `${t.name} row ${gone.id}, deleted`, { target: `corpus:${t.id}/${gone.id}`, before: { suggestion: s.id, from: s.from_actor }, after: { delete: true } });
      return { id: s.id, status: "approved", table: t.id, row_id: gone.id, deleted: true };
    }
    const known = await pageSlugs(null), links = s.wiki.filter((x) => known.has(x)); // a page may have gone since
    // A change is laid over the row as it is now. Links are added; only the owner takes one off.
    const r = s.is_change ? await rowOrFail(t, s.row_id) : null;
    const vals = r ? merge(r.vals, s.vals) : s.vals;
    if (!r) await roomOrFail(t);
    if (!(await store.decideCorpusSuggestion(s.id, "approved", now()))) fail(404, "No such suggestion waiting.");
    let rowId;
    if (r) {
      rowId = r.id;
      const wiki = [...new Set([...r.wiki, ...links])].slice(0, CORPUS_LIMITS.wiki);
      if (!(await store.updateCorpusRow({ table_id: t.id, id: r.id, vals, wiki, by, at: now(), version: r.version }))) {
        await store.reopenCorpusSuggestion(s.id);
        fail(409, "That row changed just now. Look at it again, then approve.");
      }
    } else rowId = await store.insertCorpusRow({ table_id: t.id, vals, wiki: links, by, at: now() }, s.id);
    await log(w, "corpus_row_approved", null, `${t.name} row ${rowId}`, { target: `corpus:${t.id}/${rowId}`, before: { suggestion: s.id, from: s.from_actor }, after: { columns: Object.keys(s.vals), change: s.is_change } });
    return { id: s.id, status: "approved", table: t.id, row_id: rowId };
  }
  async function rejectRow(w, id, { reason } = {}) {
    const s = await store.getCorpusSuggestion(Number(id));
    if (!s || s.status !== "suggested") fail(404, "No such suggestion waiting.");
    const row = s.is_change ? await store.getCorpusRow(s.table_id, s.row_id) : null;
    const why = rejectReason(reason, [...Object.values(s.vals), ...Object.values(row?.vals ?? {})]);
    if (!(await store.decideCorpusSuggestion(s.id, "rejected", now()))) fail(404, "No such suggestion waiting.");
    await log(w, "corpus_row_rejected", null, s.is_change ? `${s.table_id} row ${s.row_id}` : s.table_id, { target: `corpus:${s.table_id}${s.is_change ? `/${s.row_id}` : ""}`,
      before: { suggestion: s.id, from: s.from_actor }, ...(why ? { after: { reason: why } } : {}) });
    return { id: s.id, status: "rejected" };
  }

  // ---------- writing rows ----------
  // w: who, for the audit trail (a caller, or a name from the web). b: the bot, when it is one: it links only pages it can
  // read and never takes a link off, because it may not see them all. The audit rows name the row and its columns, never
  // the values: a deleted customer is really gone.
  async function addRow(w, t, { values, wiki } = {}, b = null) {
    const vals = merge({}, cleanValues(t, values)), links = cleanWiki(wiki, await pageSlugs(b)) ?? [];
    await roomOrFail(t);
    const id = await store.insertCorpusRow({ table_id: t.id, vals, wiki: links, by: actorOf(w).actor, at: now() });
    await log(w, "corpus_row_added", null, `${t.name} row ${id}`, { target: `corpus:${t.id}/${id}`, after: { columns: Object.keys(vals) } });
    return { table: t.id, row_id: id, version: 1 };
  }
  async function saveRow(w, t, id, { values, wiki, base_version } = {}, b = null) {
    const r = await rowOrFail(t, id);
    freshOrFail(r, base_version);
    const clean = cleanValues(t, values ?? {}), vals = merge(r.vals, clean), sent = cleanWiki(wiki, await pageSlugs(b));
    const links = !sent ? r.wiki : b ? [...new Set([...r.wiki, ...sent])] : sent;
    if (links.length > CORPUS_LIMITS.wiki) fail(400, `A row can link up to ${CORPUS_LIMITS.wiki} wiki pages.`);
    const changed = Object.keys(clean).filter((k) => (r.vals[k] ?? "") !== clean[k]);
    if (!changed.length && same(links, r.wiki)) return { table: t.id, row_id: r.id, version: r.version, note: "No change." };
    if (!(await store.updateCorpusRow({ table_id: t.id, id: r.id, vals, wiki: links, by: actorOf(w).actor, at: now(), version: r.version }))) fail(409, STALE_ROW);
    await log(w, "corpus_row_updated", null, `${t.name} row ${r.id}`, { target: `corpus:${t.id}/${r.id}`, after: { columns: changed } });
    return { table: t.id, row_id: r.id, version: r.version + 1 };
  }
  async function dropRow(w, t, id, { base_version } = {}) {
    const r = await rowOrFail(t, id);
    freshOrFail(r, base_version);
    await store.deleteCorpusRow(t.id, r.id, now());
    await log(w, "corpus_row_deleted", null, `${t.name} row ${r.id}`, { target: `corpus:${t.id}/${r.id}` });
    return { table: t.id, row_id: r.id, deleted: true };
  }

  // ---------- what only the owner allows (migration 0019) ----------
  // Keeps what a commander key asked for, tells the owner, and answers with the id. Asking twice is one request.
  async function askOwner(w, kind, t, { row_id = null, detail, source = "" }) {
    if (typeof source !== "string" || source.length > CORPUS_LIMITS.source) fail(400, `source must be text, up to ${CORPUS_LIMITS.source}.`);
    if (looksSecret(source)) fail(400, "The source looks like it holds a password, key or card number. Keep those out of Conn.");
    const waiting = await store.listCorpusRequests("waiting_on_owner");
    const answer = (id) => ({ status: "waiting_on_owner", request_id: id, table: t.id, ...(row_id ? { row_id } : {}), note: OWNER_OK });
    const twin = waiting.find((r) => r.kind === kind && r.table_id === t.id && r.row_id === row_id && same(r.detail, detail));
    if (twin) return answer(twin.id);
    if (waiting.length >= CORPUS_LIMITS.requests) fail(429, `${CORPUS_LIMITS.requests} things already wait for the owner's OK. Try again once they are decided.`);
    const id = await store.insertCorpusRequest({ kind, table_id: t.id, row_id, detail, source: source.trim(), from_actor: actorOf(w).actor, created_at: now() });
    await log(w, "corpus_request_made", null, `${kind === "delete_row" ? `delete ${t.name} row ${row_id}` : `rights in ${t.name}`}`,
      { target: `corpus:${t.id}${row_id ? `/${row_id}` : ""}`, after: { request: id, kind, ...(kind === "rights" ? { rights: rightsDiff(detail.before, detail.after) } : {}) } });
    // One email per request, by the same road as a bot's question. It never blocks the request.
    if (tellOwner) await tellOwner({ request: { id, kind, table: t.name, table_id: t.id, personal: t.personal, row_id }, from: actorOf(w).actor });
    return answer(id);
  }
  // A commander key changes a table. Rights only the owner may give wait; the rest of what it sent counts at once.
  async function commanderSave(w, id, args) {
    const t = await saveTable(w, id, args, true);
    if (t) return savedTable(t);
    const { rights, base_version, ...rest } = args;
    const saved = !id || Object.keys(rest).length ? await saveTable(w, id, { ...rest, base_version }, true) : await tableOrFail(id);
    const before = tidy(saved.rights), after = cleanRights(rights, before, new Set((await store.listGroups()).map((g) => g.id)));
    const asked = await askOwner(w, "rights", saved, { detail: { before, after } });
    return { ...(await savedTable(saved)), ...asked, note: `${OWNER_OK} None of the rights you sent count until then.${!id || Object.keys(rest).length ? " Everything else you sent is saved." : ""}` };
  }
  // Rights in one fixed order, with no empty groups, so two sets can be compared.
  const tidy = (r) => cleanRights({}, r, new Set());
  async function askDelete(w, t, id, { base_version, source } = {}) {
    const r = await rowOrFail(t, id);
    freshOrFail(r, base_version);
    return askOwner(w, "delete_row", t, { row_id: r.id, detail: { version: r.version }, source });
  }
  const requestLine = (r, t) => ({ request_id: r.id, kind: r.kind, status: r.status, table: r.table_id, table_name: t?.name ?? r.table_id, ...(r.row_id ? { row_id: r.row_id } : {}),
    ...(r.kind === "rights" ? { changes: rightsDiff(r.detail.before, r.detail.after) } : {}), source: r.source, from: r.from_actor, created_at: r.created_at, decided_at: r.decided_at });
  // For the page: what waits, with the row as it is now, and stale when it can no longer be approved.
  async function waitingRequests(tableId) {
    const byId = new Map((await tables()).map((t) => [t.id, t])), out = [];
    for (const r of await store.listCorpusRequests("waiting_on_owner")) {
      const t = byId.get(r.table_id);
      if (!t || (tableId && t.id !== tableId)) continue;
      const row = r.kind === "delete_row" ? await store.getCorpusRow(t.id, r.row_id) : null;
      out.push({ ...requestLine(r, t), personal: t.personal, columns: t.columns, now: row?.vals ?? null,
        stale: r.kind === "delete_row" ? row?.version !== r.detail.version : !same(tidy(t.rights), r.detail.before) });
    }
    return out;
  }
  const requestOrFail = async (id) => { const r = await store.getCorpusRequest(Number(id)); return r?.status === "waiting_on_owner" ? r : fail(404, "Nothing with that number waits for your OK."); };
  async function approveRequest(by, id) {
    const r = await requestOrFail(id), t = await tableOrFail(r.table_id);
    const row = r.kind === "delete_row" ? await store.getCorpusRow(t.id, r.row_id) : null;
    if (r.kind === "delete_row" && !row) fail(409, "That row is already gone. Nothing was changed.");
    if (row && row.version !== r.detail.version) fail(409, `That row changed after your CEO bot asked to delete it, so nothing was deleted. Look at it in ${t.name}: delete it there, or reject this.`);
    if (r.kind === "rights" && !same(tidy(t.rights), r.detail.before)) fail(409, `The rights in ${t.name} changed after your CEO bot asked, so nothing was changed. Reject this, and set the rights yourself or have it ask again.`);
    if (!(await store.decideCorpusRequest(r.id, "approved", now()))) fail(404, "Nothing with that number waits for your OK.");
    try {
      if (row) await dropRow(by, t, row.id, { base_version: r.detail.version });
      else {
        const gone = Object.keys(r.detail.before.groups).filter((g) => !r.detail.after.groups[g]).map((g) => [g, null]);
        await saveTable(by, t.id, { rights: { all_bots: r.detail.after.all_bots, groups: { ...Object.fromEntries(gone), ...r.detail.after.groups } }, base_version: t.version });
      }
    } catch (e) { await store.reopenCorpusRequest(r.id); throw e; }
    await logDecision(by, "approved", r, t);
    return { request_id: r.id, status: "approved" };
  }
  async function rejectRequest(by, id) {
    const r = await requestOrFail(id);
    if (!(await store.decideCorpusRequest(r.id, "rejected", now()))) fail(404, "Nothing with that number waits for your OK.");
    await logDecision(by, "rejected", r, (await tables()).find((t) => t.id === r.table_id));
    return { request_id: r.id, status: "rejected" };
  }
  const logDecision = (by, what, r, t) => log(by, `corpus_request_${what}`, null, r.kind === "delete_row" ? `delete ${t?.name ?? r.table_id} row ${r.row_id}` : `rights in ${t?.name ?? r.table_id}`,
    { target: `corpus:${r.table_id}${r.row_id ? `/${r.row_id}` : ""}`, before: { request: r.id, from: r.from_actor }, after: { kind: r.kind, status: what } });

  // ---------- the doors ----------
  // What a commander key may send to change a table. Yes/no settings must be true or false: "true" in quotes is
  // refused, so a table is never shown by a misread value.
  function tableArgs(args) {
    if (args.personal !== undefined) fail(403, `Only the owner can mark a table as personal or not, on the ${CORPUS_LABEL} page.`);
    const out = {};
    for (const k of ["name", "description", "columns", "add_columns", "rights", "hidden", "base_version"]) if (args[k] !== undefined) out[k] = args[k];
    const bool = (v, what) => { if (v !== undefined && typeof v !== "boolean") fail(400, `${what} must be true or false.`); };
    if (args.groups !== undefined || args.all_bots !== undefined) fail(400, 'Set who may use a table with rights, such as {"rights": {"groups": {"sales": {"read": true, "add": "approval"}}}}.');
    bool(out.hidden, "hidden");
    if (out.description !== undefined && typeof out.description !== "string") fail(400, "description must be text.");
    if (Array.isArray(out.columns)) for (const c of out.columns) bool(c?.hidden, "A column's hidden");
    return out;
  }
  const notFacts = (id) => { if (id === FACTS_TABLE) fail(400, "Facts is built in and is not changed here. Suggest a fact instead: it counts once it is approved."); };
  const savedTable = async (t) => ownerLine(t, await store.countCorpusRows(t.id), (await store.listCorpusSuggestions("suggested")).filter((s) => s.table_id === t.id).length);
  // Any commander key and the web pages: read everything, suggest, set up tables and write rows,
  // and approve or reject the rows that wait. Facts are approved the same way, in core.mjs.
  const commander = {
    async corpusList() {
      const rows = await store.corpusRowCounts(), waiting = await store.listCorpusSuggestions("suggested");
      const facts = await factData({});
      return [...(await tables()).map((t) => ownerLine(t, rows[t.id] ?? 0, waiting.filter((s) => s.table_id === t.id).length)),
        { ...factsLine(facts.facts.length), waiting: facts.suggested.length, hidden: false, visible_to: "each fact goes to the groups that hold it" }];
    },
    async corpusRead(_w, id, args = {}) {
      if (id === FACTS_TABLE) {
        const d = await factData({});
        return { ...factsLine(0), ...factsRows(d.facts, args.q), waiting: d.suggested.map((s) => ({ id: s.id, table: FACTS_TABLE, values: { name: s.name, value: s.value }, source: s.source, from: s.from, created_at: s.created_at })) };
      }
      const t = await tableOrFail(id), waiting = (await store.listCorpusSuggestions("suggested")).filter((s) => s.table_id === t.id).map(sugLine);
      return { ...ownerLine(t, 0, waiting.length), ...(await readRows(t, t.columns, await pageSlugs(null), args)), waiting };
    },
    async corpusSuggest(w, id, args = {}) {
      return id === FACTS_TABLE ? suggestToFacts(w, args) : suggestRow(w, null, await tableOrFail(id), args);
    },
    async corpusTableCreate(w, args = {}) { return commanderSave(w, null, tableArgs(args)); },
    async corpusTableSave(w, id, args = {}) { notFacts(id); return commanderSave(w, (await tableOrFail(id)).id, tableArgs(args)); },
    async corpusRowAdd(w, id, args = {}) { notFacts(id); return addRow(w, await tableOrFail(id), args); },
    async corpusRowSave(w, id, rowId, args = {}) { notFacts(id); return saveRow(w, await tableOrFail(id), rowId, args); },
    async corpusRowDelete(w, id, rowId, args) { notFacts(id); return askDelete(w, await tableOrFail(id), rowId, args); },
    // What it asked the owner for, newest first, with the outcome. status: only those. before: a request_id.
    async corpusRequests(_w, { status, before, limit } = {}) {
      if (status && !["waiting_on_owner", "approved", "rejected", "closed"].includes(status)) fail(400, "status must be waiting_on_owner, approved, rejected or closed.");
      const n = limit === undefined || limit === null || limit === "" ? CORPUS_LIMITS.suggestions : Number(limit), top = before === undefined || before === null || before === "" ? Infinity : Number(before);
      if (!Number.isInteger(n) || n < 1 || n > CORPUS_LIMITS.suggestionsMax) fail(400, `limit must be 1 to ${CORPUS_LIMITS.suggestionsMax}.`);
      if (Number.isNaN(top)) fail(400, "before must be a request_id.");
      const byId = new Map((await tables()).map((t) => [t.id, t])), all = (await store.listCorpusRequests(status || undefined)).reverse(), rest = all.filter((r) => r.id < top), page = rest.slice(0, n);
      return { total: all.length, requests: page.map((r) => requestLine(r, byId.get(r.table_id))), next_before: rest.length > n ? page.at(-1).id : null };
    },
    // What waits, with the new values and the row as it is now. table: only that table. after: a suggestion id.
    async corpusSuggestions(_w, { table, after, limit } = {}) {
      if (table === FACTS_TABLE) fail(400, "Suggested facts have their own list: GET /data/facts/suggestions, or conn_facts_suggestions.");
      const pairs = await waitingPairs(table ? (await tableOrFail(table)).id : null);
      const { total, page, next_after } = pageOfWaiting(pairs.map(([s, t]) => ({ id: s.id, s, t })), { after, limit });
      const suggestions = [];
      for (const { s, t } of page) suggestions.push(await waitingLine(s, t));
      return { total, suggestions, next_after };
    },
    corpusApprove: (w, id) => approveRow(w, id, true),
    corpusReject: rejectRow,
  };
  // A bot (b, already checked): the tables it has any right on. Any other table looks missing. Its rights decide the rest.
  const bot = {
    async corpusList(_w, b) {
      const rows = await store.corpusRowCounts();
      return [...(await tablesFor(b)).map((t) => ({ ...tableLine(t, t.can.read ? rows[t.id] ?? 0 : null), you_may: t.can })), factsLine(Object.keys(await factsFor(b)).length)];
    },
    async corpusRead(w, b, id, args = {}) {
      let out;
      if (id === FACTS_TABLE) out = { ...factsLine(0), ...factsRows(Object.entries(await factsFor(b)).map(([name, value]) => ({ name, value })), args.q) };
      else {
        const t = await tableForBot(b, id);
        if (!t.can.read) fail(403, `Refused: ${b.name} may not read rows in ${t.name}. Ask the owner if you need to.`);
        out = { ...tableLine(t, 0), you_may: t.can, ...(await readRows(t, shown(t), await pageSlugs(b), args)) };
      }
      await log(w, "corpus_read", null, `${id}: ${out.rows.length} rows`, { target: `corpus:${id}` });
      if (id === FACTS_TABLE) await noteSent(b, Object.fromEntries(out.rows.map((r) => [r.values.name, r.values.value])));
      return out;
    },
    async corpusSuggest(w, b, id, args = {}) {
      if (id === FACTS_TABLE) return suggestToFacts(w, args);
      return botWrite(w, b, id, args.row_id === undefined || args.row_id === null ? "add" : "change", args);
    },
    async corpusRowAdd(w, b, id, args = {}) { notFacts(id); return botWrite(w, b, id, "add", { ...args, row_id: undefined }); },
    async corpusRowSave(w, b, id, rowId, args = {}) { notFacts(id); return botWrite(w, b, id, "change", { ...args, row_id: rowId }); },
    async corpusRowDelete(w, b, id, rowId, args = {}) { notFacts(id); return botWrite(w, b, id, "delete", { ...args, row_id: rowId }); },
  };
  // The person: signed in with a password (web.mjs checks). by: who, for the audit trail (a name).
  const owner = {
    corpusTables: tables,
    corpusWaiting: waitingRows,
    async corpusRow(tableId, id) { return rowOrFail(await tableOrFail(tableId), id); },
    corpusCreateTable: (args, by = "owner") => saveTable(by, null, args),
    corpusSaveTable: (id, args, by = "owner") => saveTable(by, id, args),
    async corpusAddRow(tableId, args, by = "owner") { return addRow(by, await tableOrFail(tableId), args); },
    async corpusSaveRow(tableId, id, args, by = "owner") { return saveRow(by, await tableOrFail(tableId), id, args); },
    async corpusDeleteRow(tableId, id, by = "owner") { return dropRow(by, await tableOrFail(tableId), id); },
    corpusApprove: (id, by = "owner") => approveRow(by, id),
    corpusReject: (id, by = "owner") => rejectRow(by, id),
    corpusWaitingRequests: waitingRequests,
    corpusRequestApprove: (id, by = "owner") => approveRequest(by, id),
    corpusRequestReject: (id, by = "owner") => rejectRequest(by, id),
  };

  // The export: every table (hidden ones too), its rows as CSV and JSON, and the suggestions. Facts keep their own files.
  async function exportFiles(csv) {
    const iso = (t) => (t ? new Date(t).toISOString() : ""), j = (v) => JSON.stringify(v, null, 2) + "\n";
    const files = [], list = await tables();
    let n = 0;
    files.push({ path: "corpus/tables.json", data: j(list.map((t) => ({ id: t.id, name: t.name, description: t.description, columns: t.columns, rights: t.rights, hidden: t.hidden, personal: t.personal, version: t.version }))) });
    for (const t of list) {
      const rows = await store.listCorpusRows(t.id, 0, CORPUS_LIMITS.rows + 1000);
      n += rows.length;
      const keys = ["row_id", ...t.columns.map((c) => `v:${c.id}`), "wiki", "updated_at"];
      files.push({ path: `corpus/${t.id}.csv`, data: csv(keys, rows.map((r) => ({ row_id: r.id, ...Object.fromEntries(t.columns.map((c) => [`v:${c.id}`, r.vals[c.id] ?? ""])), wiki: r.wiki.join(" "), updated_at: iso(r.updated_at) })),
        ["row_id", ...t.columns.map((c) => c.name), "wiki", "updated_at"]) });
      files.push({ path: `corpus/${t.id}.json`, data: j(rows.map((r) => ({ row_id: r.id, values: r.vals, wiki: r.wiki, version: r.version, created_by: r.created_by, created_at: iso(r.created_at), updated_by: r.updated_by, updated_at: iso(r.updated_at) }))) });
    }
    files.push({ path: "corpus/suggestions.json", data: j((await store.listCorpusSuggestions()).map((s) => ({ ...sugLine(s), status: s.status, created_at: iso(s.created_at), decided_at: iso(s.decided_at) }))) });
    files.push({ path: "corpus/requests.json", data: j((await store.listCorpusRequests()).map((r) => ({ ...requestLine(r), created_at: iso(r.created_at), decided_at: iso(r.decided_at) }))) });
    return { files, counts: { corpus_tables: list.length, corpus_rows: n } };
  }

  return { tables, tablesFor, rightsLookup, dropGroup, exportFiles, commander, bot, owner };
}
