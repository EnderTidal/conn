// The owner's board: what widgets exist, how they are checked, and the numbers behind them.
// Plain data in, plain data out. No HTML here (board-view.mjs draws it), no storage (core.mjs).
import { periods, spendByBot, spendTotal, capState, REPORTED_BY } from "./usage.mjs";
//
// Every number comes from what the core already keeps: tasks by status, bots and their check-ins,
// suggested facts and the activity log. The board shows names, titles, counts and states only,
// never a brief, a result, a fact value or a key.

export const MAX_WIDGETS = 40;
const HOUR = 3_600_000;

// The metrics a dial or a tile can show. good: which way is better, for the dial colors.
export const METRICS = {
  tasks_waiting: { label: "Tasks waiting", good: "low", max: 20, warn: 8, alarm: 15 },
  tasks_working: { label: "Working now", good: "high", max: 10 },
  tasks_done: { label: "Tasks done", good: "high", max: 100 },
  tasks_done_today: { label: "Done today", good: "high", max: 20 },
  tasks_failed: { label: "Tasks failed", good: "low", max: 10, warn: 2, alarm: 5 },
  results_to_review: { label: "Results to review", good: "low", max: 10, warn: 3, alarm: 6 },
  suggested_facts: { label: "Info to approve", good: "low", max: 10, warn: 3, alarm: 6 },
  waiting_on_you: { label: "Waiting on you", good: "low", max: 10, warn: 3, alarm: 6 },
  questions_waiting: { label: "Questions for you", good: "low", max: 10, warn: 1, alarm: 4 },
  bots_total: { label: "Bots", good: "high", max: 10 },
  bots_alive: { label: "Bots on watch", good: "high", max: 10 },
  bots_silent: { label: "Silent bots", good: "low", max: 5, warn: 1, alarm: 2 },
  bots_waiting: { label: "Bots not connected yet", good: "low", max: 5 },
  success_rate: { label: "Success rate", unit: "%", good: "high", max: 100, warn: 80, alarm: 60 },
  proof_rate: { label: "Results with proof", unit: "%", good: "high", max: 100, warn: 90, alarm: 70 },
  fleet_alive_pct: { label: "Fleet alive", unit: "%", good: "high", max: 100, warn: 80, alarm: 50 },
  avg_minutes_per_task: { label: "Minutes per task", unit: "min", good: "low", max: 120, warn: 45, alarm: 90 },
};
export const RANK_BY = { tasks_done: "Tasks done", success_rate: "Success rate", speed: "Speed (minutes per task)" };
export const KINDS = {
  dial: "A gauge for one metric, with a watch line and an alarm line.",
  counter: "A scoreboard tile: one big number. Optional alert_at turns it amber when the number reaches it.",
  leaderboard: "Bots ranked by tasks done, success rate or speed.",
  gear: "One gear per bot: turning when it works, still when idle, red when silent, flagged when results need review.",
  feed: "Recent activity, newest first.",
  locks: "The resource locks bots hold right now, with who holds each and until when.",
  spend: "What the bots reported spending: today, this week or this month, for the whole organization or one bot. Reported by the bots, not measured by Conn.",
};

// The board a new owner sees before adding anything.
export const DEFAULT_BOARD = [
  { kind: "counter", title: "Done today", config: { metric: "tasks_done_today" } },
  { kind: "counter", title: "Working now", config: { metric: "tasks_working" } },
  { kind: "counter", title: "Waiting on you", config: { metric: "waiting_on_you", alert_at: 1 } },
  { kind: "counter", title: "Bots on watch", config: { metric: "bots_alive" } },
  { kind: "dial", title: "Success rate", config: { metric: "success_rate" } },
  { kind: "dial", title: "Fleet alive", config: { metric: "fleet_alive_pct" } },
  { kind: "dial", title: "Review backlog", config: { metric: "results_to_review" } },
  { kind: "gear", title: "Engine room", config: { size: "wide" } },
  { kind: "leaderboard", title: "Leaderboard", config: { rank_by: "tasks_done", limit: 5 } },
  { kind: "feed", title: "Ship's log", config: { limit: 12 } },
];

export const catalog = () => ({
  kinds: KINDS,
  metrics: Object.fromEntries(Object.entries(METRICS).map(([k, m]) => [k, m.label + (m.unit ? ` (${m.unit})` : "")])),
  rank_by: RANK_BY,
  config_help: {
    dial: "{ metric, max?, warn?, alarm?, good?: 'high' | 'low', size? }",
    counter: "{ metric, alert_at?, size? }",
    leaderboard: "{ rank_by?: 'tasks_done' | 'success_rate' | 'speed', limit?: 1-10, size? }",
    gear: "{ bots?: [bot ids], size? }",
    feed: "{ limit?: 3-30, size? }",
    spend: "{ period?: 'today' | 'week' | 'month', bot?: bot id, size? }",
    size: "'normal' or 'wide'",
  },
});

// Checks a widget the owner (or their AI) sent. fail(status, message) throws.
export function cleanWidget({ kind, title, config = {} } = {}, fail) {
  if (typeof kind !== "string" || !Object.hasOwn(KINDS, kind)) fail(400, `kind must be one of: ${Object.keys(KINDS).join(", ")}.`);
  if (config === undefined || config === null) config = {};
  if (typeof config !== "object" || Array.isArray(config)) fail(400, "config must be an object.");
  const allowed = { dial: ["metric", "max", "warn", "alarm", "good"], counter: ["metric", "alert_at"], leaderboard: ["rank_by", "limit"],
    gear: ["bots"], feed: ["limit"], locks: [], spend: ["period", "bot"] }[kind].concat("size");
  for (const k of Object.keys(config)) if (!allowed.includes(k)) fail(400, `A ${kind} does not take "${k}". It takes: ${allowed.join(", ")}.`);
  const out = {};
  const num = (v, name, lo, hi) => {
    const n = Number(v);
    if (typeof v === "boolean" || v === "" || v === null || !Number.isFinite(n) || n < lo || n > hi) fail(400, `${name} must be a number from ${lo} to ${hi}.`);
    return n;
  };
  const whole = (v, name, lo, hi) => { const n = num(v, name, lo, hi); if (!Number.isInteger(n)) fail(400, `${name} must be a whole number.`); return n; };
  if (config.size !== undefined) { if (!["normal", "wide"].includes(config.size)) fail(400, "size must be normal or wide."); out.size = config.size; }
  if (kind === "dial" || kind === "counter") {
    if (typeof config.metric !== "string" || !Object.hasOwn(METRICS, config.metric)) fail(400, `metric must be one of: ${Object.keys(METRICS).join(", ")}.`);
    out.metric = config.metric;
  }
  if (kind === "dial") {
    const m = METRICS[out.metric];
    if (config.good !== undefined) { if (!["high", "low"].includes(config.good)) fail(400, "good must be high or low."); out.good = config.good; }
    if (config.max !== undefined) out.max = num(config.max, "max", 1, 1_000_000);
    const max = out.max ?? m.max;
    for (const k of ["warn", "alarm"]) if (config[k] !== undefined) out[k] = num(config[k], k, 0, max);
    const good = out.good ?? m.good, warn = out.warn ?? m.warn, alarm = out.alarm ?? m.alarm;
    if (warn !== undefined && alarm !== undefined && (good === "high" ? alarm > warn : alarm < warn))
      fail(400, good === "high" ? "When high is good, alarm must be at or below warn." : "When low is good, alarm must be at or above warn.");
  }
  if (kind === "counter" && config.alert_at !== undefined) out.alert_at = num(config.alert_at, "alert_at", 0, 1_000_000);
  if (kind === "leaderboard") {
    if (config.rank_by !== undefined) { if (typeof config.rank_by !== "string" || !Object.hasOwn(RANK_BY, config.rank_by)) fail(400, `rank_by must be one of: ${Object.keys(RANK_BY).join(", ")}.`); out.rank_by = config.rank_by; }
    if (config.limit !== undefined) out.limit = whole(config.limit, "limit", 1, 10);
  }
  if (kind === "gear" && config.bots !== undefined) {
    if (!Array.isArray(config.bots) || config.bots.length > 20 || config.bots.some((b) => typeof b !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(b)))
      fail(400, "bots must be a list of up to 20 bot ids.");
    out.bots = config.bots;
  }
  if (kind === "feed" && config.limit !== undefined) out.limit = whole(config.limit, "limit", 3, 30);
  if (kind === "spend") {
    if (config.period !== undefined) { if (!["today", "week", "month"].includes(config.period)) fail(400, "period must be today, week or month."); out.period = config.period; }
    if (config.bot !== undefined) { if (typeof config.bot !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(config.bot)) fail(400, "bot must be a bot id."); out.bot = config.bot; }
  }
  if (title === undefined || title === null || title === "")
    title = kind === "dial" || kind === "counter" ? METRICS[out.metric].label : { leaderboard: "Leaderboard", gear: "Engine room", feed: "Ship's log", locks: "Locks", spend: "Spend" }[kind];
  if (typeof title !== "string" || title.length > 60) fail(400, "title must be text, at most 60 characters.");
  return { kind, title, config: out };
}

const pct = (a, b) => (b > 0 ? Math.round((100 * a) / b) : null);
const avg = (xs) => (xs.length ? Math.round((10 * xs.reduce((s, x) => s + x, 0)) / xs.length) / 10 : null);
const minutesOf = (t) => (t.claimed_at ? Math.max(0, (t.updated_at - t.claimed_at) / 60_000) : null);

// Turns the raw records into numbers, then fills each widget with what it needs.
// usage: the bots' reported usage rows (store.usageSince), for the spend widgets and the capped state.
export function computeBoard({ widgets, bots, tasks, suggestions, events, locks = [], now, usage = [] }) {
  const p = periods(now), todayBy = new Map(usage.filter((r) => r.day === p.today).map((r) => [r.bot_id, r]));
  const by = (s) => tasks.filter((t) => t.status === s);
  const done = by("done"), failed = by("failed"), review = by("needs_review"), asking = by("waiting_on_owner");
  const finished = done.length + failed.length + review.length;
  const live = bots.filter((b) => b.status === "active");
  const alive = live.filter((b) => !b.silent);
  const values = {
    tasks_waiting: by("queued").length, tasks_working: by("claimed").length, tasks_done: done.length,
    tasks_done_today: done.filter((t) => now - t.updated_at < 24 * HOUR).length, tasks_failed: failed.length,
    results_to_review: review.length, suggested_facts: suggestions.length, waiting_on_you: review.length + suggestions.length + asking.length,
    questions_waiting: asking.length,
    bots_total: bots.filter((b) => b.status !== "revoked").length, bots_alive: alive.length, bots_silent: live.length - alive.length,
    bots_waiting: bots.filter((b) => b.status === "waiting").length,
    success_rate: pct(done.length, finished), proof_rate: pct(done.length, done.length + review.length),
    fleet_alive_pct: pct(alive.length, live.length), avg_minutes_per_task: avg(done.map(minutesOf).filter((x) => x !== null)),
  };

  const perBot = bots.filter((b) => b.status !== "revoked").map((b) => {
    const mine = tasks.filter((t) => t.to_bot === b.id);
    const d = mine.filter((t) => t.status === "done"), f = mine.filter((t) => t.status === "failed"), r = mine.filter((t) => t.status === "needs_review");
    const working = mine.filter((t) => t.status === "claimed"), asks = mine.filter((t) => t.status === "waiting_on_owner");
    const cap = capState(b, todayBy.get(b.id));
    const state = b.status === "waiting" ? "waiting" : b.silent ? "silent" : cap.capped ? "capped" : working.length ? "working" : "idle";
    return { id: b.id, name: b.name, state, capped: cap.capped, capped_reason: cap.reason, flagged: r.length > 0 || f.length > 0 || asks.length > 0, to_review: r.length, failed: f.length, asking: asks.length,
      working: working.length, waiting: mine.filter((t) => t.status === "queued").length, tasks_done: d.length,
      success_rate: pct(d.length, d.length + f.length + r.length), minutes_per_task: avg(d.map(minutesOf).filter((x) => x !== null)),
      last_seen: b.last_seen, groups: b.groups ?? [], check_every: b.check_every ?? 5 };
  });

  const titleOf = new Map(tasks.map((t) => [t.id, t.title]));
  const nameOf = new Map(bots.map((b) => [b.id, b.name]));
  const feed = events.map((e) => ({ at: e.at, ...describe(e, nameOf, titleOf) })).filter((e) => e.text);

  const filled = widgets.map((w) => {
    const base = { id: w.id, kind: w.kind, title: w.title, config: w.config, position: w.position };
    if (w.kind === "dial" || w.kind === "counter") {
      const m = METRICS[w.config.metric];
      const value = values[w.config.metric];
      if (w.kind === "counter") return { ...base, data: { value, unit: m.unit ?? "", alert: w.config.alert_at !== undefined && value !== null && value >= w.config.alert_at } };
      const d = { max: w.config.max ?? m.max, warn: w.config.warn ?? m.warn, alarm: w.config.alarm ?? m.alarm, good: w.config.good ?? m.good };
      return { ...base, data: { value, unit: m.unit ?? "", ...d, zone: zoneOf(value, d) } };
    }
    if (w.kind === "leaderboard") {
      const rank = w.config.rank_by ?? "tasks_done", limit = w.config.limit ?? 5;
      const rows = perBot.filter((b) => (rank === "tasks_done" ? true : rank === "speed" ? b.minutes_per_task !== null : b.success_rate !== null))
        .map((b) => ({ id: b.id, name: b.name, value: rank === "speed" ? b.minutes_per_task : b[rank], tasks_done: b.tasks_done }))
        .sort((a, b) => (rank === "speed" ? a.value - b.value : b.value - a.value) || b.tasks_done - a.tasks_done || a.name.localeCompare(b.name))
        .slice(0, limit);
      return { ...base, data: { rank_by: rank, rows } };
    }
    if (w.kind === "gear") {
      const pick = w.config.bots ? perBot.filter((b) => w.config.bots.includes(b.id)) : perBot;
      return { ...base, data: { bots: pick } };
    }
    if (w.kind === "locks") return { ...base, data: { locks: locks.map((l) => ({ name: l.name, holder: l.holder, bot: nameOf.get(l.holder) ?? l.holder, expires_at: l.expires_at })) } };
    if (w.kind === "spend") {
      const period = w.config.period ?? "today";
      const scope = w.config.bot ? (spendByBot(usage, p)[w.config.bot] ?? {}) : spendTotal(usage, p);
      const figure = scope[period] ?? { tasks: 0, spend_usd: 0, tokens: 0 };
      return { ...base, data: { period, bot: w.config.bot ?? null, ...figure, reported_by: REPORTED_BY } };
    }
    return { ...base, data: { items: feed.slice(0, w.config.limit ?? 12) } };
  });
  return { values, bots: perBot, widgets: filled, at: now };
}

// ok, watch or alarm, from the dial's lines. null when there is nothing to measure yet.
export function zoneOf(value, { warn, alarm, good }) {
  if (value === null || value === undefined) return null;
  const worse = (v, line) => line !== undefined && (good === "high" ? v <= line : v >= line);
  if (worse(value, alarm)) return "alarm";
  if (worse(value, warn)) return "watch";
  return "ok";
}

// One plain line per log event. tone: good, watch, alarm or plain, for the mark beside it.
function describe(e, nameOf, titleOf) {
  const who = e.actor?.startsWith("bot:") ? nameOf.get(e.actor.slice(4)) ?? e.actor.slice(4) : e.actor === "commander" || e.actor === "master key" ? "Commander" : e.actor === "owner" || e.actor?.startsWith("owner:") ? "Owner" : "Conn";
  const bot = (id) => nameOf.get(id) ?? id;
  const task = e.task_id ? `#${e.task_id} ${titleOf.get(e.task_id) ?? ""}`.trim() : "";
  const t = {
    task_assigned: [`${task} assigned to ${bot(e.detail)}`, "plain"],
    task_claimed: [`${who} took ${task}`, "plain"],
    claim_refused_cap: [`${who} was refused a task: daily cap reached (${e.detail ?? ""})`, "watch"],
    task_done: [`${who} finished ${task} with proof`, "good"],
    task_needs_review: [`${who} sent ${task} for your review`, "watch"],
    task_failed: [`${who} failed ${task}`, "alarm"],
    task_asked: [`${who} needs you on ${task}`, "watch"],
    task_answered: [`${who} answered the question on ${task}`, "good"],
    task_released: [`${task} went back to the queue`, "watch"],
    task_cancelled: [`${task} was cancelled`, "plain"],
    task_reassigned: [`${task} was reassigned`, "plain"],
    bot_silent: [`${bot(e.detail)} went silent`, "alarm"],
    bot_created: [`${bot(e.detail)} was given a key`, "plain"],
    bot_revoked: [`${bot(e.detail)} key revoked`, "alarm"],
    enrolled: [`${who} came aboard`, "good"],
    enroll_code_issued: [`New connect code for ${bot(e.detail)}`, "plain"],
    fact_suggested: [`${who} suggested the fact ${e.detail}`, "watch"],
    fact_refused: [`${who} was refused the fact ${e.detail}`, "alarm"],
    fact_approved: [`${who === "Conn" ? "Commander" : who} approved the fact ${e.detail}`, "good"],
    corpus_row_suggested: [`${who} suggested a row for ${e.detail}`, "watch"],
    corpus_request_made: [`${who === "Conn" ? "Commander" : who} asks for your OK: ${e.detail}`, "watch"],
    corpus_request_approved: [`Owner approved: ${e.detail}`, "good"],
    corpus_row_approved: [`${who === "Conn" ? "Commander" : who} approved ${e.detail}`, "good"],
    master_key_rotated: ["The master key was changed", "watch"],
    master_key_cleared: ["The master key was reset by the setup key", "watch"],
  }[e.action];
  return t ? { text: t[0], tone: t[1] } : { text: null };
}
