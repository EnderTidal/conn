// Usage caps, reported spend and slim facts: plain functions, no storage (core.mjs and the stores do that).
// Days are UTC. A cap is per bot and per day: the tasks a bot may claim, and the spend (in dollars)
// it may reach. Spend is reported by the bot, never measured by Conn, and every screen says so.

export const REPORTED_BY = "reported by the bot";
export const MAX_DAILY_TASKS = 100_000;
export const MAX_DAILY_SPEND = 100_000;
const MAX_REPORT_SPEND = 10_000;
const MAX_REPORT_TOKENS = 10_000_000_000;

export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
// When today's cap resets: the next UTC midnight, as an ISO time.
export const resetsAt = (ms) => {
  const d = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
};

// The day strings that start each period. Week starts on Monday; month on the 1st. from: the earliest.
export function periods(ms) {
  const d = new Date(ms);
  const today = dayOf(ms);
  const sinceMonday = (d.getUTCDay() + 6) % 7;
  const week = dayOf(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - sinceMonday));
  const month = dayOf(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  return { today, week, month, from: week < month ? week : month };
}

const money = (n) => Math.round(n * 10_000) / 10_000;

// Checks the caps a commander sends. Only the keys sent come back; null clears a cap.
export function cleanCaps({ daily_task_cap, daily_spend_usd } = {}, fail) {
  const out = {};
  if (daily_task_cap !== undefined) {
    if (daily_task_cap === null) out.daily_task_cap = null;
    else if (!Number.isInteger(daily_task_cap) || daily_task_cap < 1 || daily_task_cap > MAX_DAILY_TASKS)
      fail(400, `daily_task_cap must be a whole number from 1 to ${MAX_DAILY_TASKS}, or null for no cap.`);
    else out.daily_task_cap = daily_task_cap;
  }
  if (daily_spend_usd !== undefined) {
    if (daily_spend_usd === null) out.daily_spend_usd = null;
    else if (typeof daily_spend_usd !== "number" || !Number.isFinite(daily_spend_usd) || daily_spend_usd <= 0 || daily_spend_usd > MAX_DAILY_SPEND)
      fail(400, `daily_spend_usd must be a dollar amount above 0 and up to ${MAX_DAILY_SPEND}, or null for no cap.`);
    else out.daily_spend_usd = money(daily_spend_usd);
  }
  return out;
}

// What a bot reports with a progress note or a result: the spend and tokens since its last report.
// Both optional. Returns zeros when nothing is sent.
export function cleanReport({ spend_usd, tokens } = {}, fail) {
  if (spend_usd !== undefined && spend_usd !== null && (typeof spend_usd !== "number" || !Number.isFinite(spend_usd) || spend_usd < 0 || spend_usd > MAX_REPORT_SPEND))
    fail(400, `spend_usd must be a dollar amount from 0 to ${MAX_REPORT_SPEND}.`);
  if (tokens !== undefined && tokens !== null && (!Number.isInteger(tokens) || tokens < 0 || tokens > MAX_REPORT_TOKENS))
    fail(400, "tokens must be a whole number, 0 or more.");
  return { spend_usd: money(spend_usd ?? 0), tokens: tokens ?? 0 };
}

// Capped right now? today: this bot's row for today (or nothing). reason: tasks or spend.
export function capState(bot, today) {
  const claims = today?.claims ?? 0, spend = today?.spend_usd ?? 0;
  if (bot.daily_task_cap != null && claims >= bot.daily_task_cap) return { capped: true, reason: "tasks" };
  if (bot.daily_spend_usd != null && spend >= bot.daily_spend_usd) return { capped: true, reason: "spend" };
  return { capped: false, reason: null };
}

// Adds up each bot's usage rows into today, week and month. rows: { bot_id, day, claims, spend_usd, tokens }.
export function spendByBot(rows, p) {
  const out = {};
  const add = (bot, period, r) => {
    const t = (out[bot] ??= {});
    const x = (t[period] ??= { tasks: 0, spend_usd: 0, tokens: 0 });
    x.tasks += r.claims; x.spend_usd = money(x.spend_usd + r.spend_usd); x.tokens += r.tokens;
  };
  for (const r of rows) {
    if (r.day === p.today) add(r.bot_id, "today", r);
    if (r.day >= p.week) add(r.bot_id, "week", r);
    if (r.day >= p.month) add(r.bot_id, "month", r);
  }
  return out;
}

// One organization's total over the same rows (every bot, archived ones too).
export function spendTotal(rows, p) {
  const total = { today: { tasks: 0, spend_usd: 0, tokens: 0 }, week: { tasks: 0, spend_usd: 0, tokens: 0 }, month: { tasks: 0, spend_usd: 0, tokens: 0 } };
  for (const r of rows) {
    for (const [period, ok] of [["today", r.day === p.today], ["week", r.day >= p.week], ["month", r.day >= p.month]]) {
      if (!ok) continue;
      total[period].tasks += r.claims; total[period].spend_usd = money(total[period].spend_usd + r.spend_usd); total[period].tokens += r.tokens;
    }
  }
  return total;
}

// The facts a claimed task gets: all the granted ones, or only the ones the task names (the names it
// does not grant are left out without a word, so a bot cannot probe for them).
export function slimFacts(granted, taskFacts = []) {
  if (!taskFacts.length) return granted;
  return Object.fromEntries(Object.entries(granted).filter(([name]) => taskFacts.includes(name)));
}

// The spend report as CSV: one row per bot per period, and the organization's own rows. Same guard as the audit CSV
// (no formulas when opened in a spreadsheet).
const csvCell = (v) => {
  const s = v === null || v === undefined ? "" : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
export const SPEND_COLUMNS = ["bot_id", "bot_name", "status", "period", "tasks_claimed", "spend_usd", "tokens", "reported_by"];
export function spendCsv(report) {
  const lines = [SPEND_COLUMNS.join(",")];
  const periodsOf = ["today", "week", "month"];
  for (const period of periodsOf) lines.push(["organization", "All bots", "", period, report.org[period].tasks, report.org[period].spend_usd, report.org[period].tokens, REPORTED_BY].map(csvCell).join(","));
  for (const b of report.bots) for (const period of periodsOf)
    lines.push([b.id, b.name, b.status, period, b[period].tasks, b[period].spend_usd, b[period].tokens, REPORTED_BY].map(csvCell).join(","));
  return lines.join("\r\n") + "\r\n";
}
