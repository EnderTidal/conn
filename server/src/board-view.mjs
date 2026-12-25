// Draws the board as plain HTML and SVG. Colors come from the stylesheet (web-assets.mjs),
// so night and day mode share this markup. No inline styles or scripts: the page CSP forbids them.
import { RANK_BY, METRICS } from "./dashboard.mjs";

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
export const ago = (t, now = Date.now()) => {
  if (!t) return "never";
  const s = Math.max(0, Math.round((now - t) / 1000));
  return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : s < 129600 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`;
};
const fmt = (v, unit = "") => (v === null || v === undefined ? "–" : `${Number.isInteger(v) ? v : v.toFixed(1)}${unit === "%" ? "%" : ""}`);
const ZONE = { ok: ["OK", "✓"], watch: ["WATCH", "!"], alarm: ["ALARM", "▲"] };
const n2 = (x) => Math.round(x * 100) / 100;

// ---------- dial ----------
const CX = 100, CY = 104;
const pt = (f, r) => { const a = Math.PI * (1 - f); return [n2(CX + r * Math.cos(a)), n2(CY - r * Math.sin(a))]; };
const arc = (f1, f2, r) => { const [x1, y1] = pt(f1, r), [x2, y2] = pt(f2, r); return `M${x1} ${y1}A${r} ${r} 0 0 1 ${x2} ${y2}`; };
const clamp = (x) => Math.max(0, Math.min(1, x));

function dial(w) {
  const { value, unit, max, warn, alarm, good, zone } = w.data;
  const f = (v) => clamp((v ?? 0) / max);
  // Zone bands on the rim: where the needle reads ok, watch and alarm.
  const lines = [warn, alarm].filter((x) => x !== undefined).map(f);
  let bands;
  if (!lines.length) bands = [[0, 1, "ok"]];
  else if (good === "high") { const a = alarm !== undefined ? f(alarm) : 0, wv = warn !== undefined ? f(warn) : a; bands = [[0, a, "alarm"], [a, wv, "watch"], [wv, 1, "ok"]]; }
  else { const wv = warn !== undefined ? f(warn) : 1, a = alarm !== undefined ? f(alarm) : 1; bands = [[0, wv, "ok"], [wv, a, "watch"], [a, 1, "alarm"]]; }
  const rim = bands.filter(([a, b]) => b - a > 0.001).map(([a, b, z]) => `<path class="band z-${z}" d="${arc(a, b, 92)}"/>`).join("");
  const ticks = Array.from({ length: 11 }, (_, i) => { const [x1, y1] = pt(i / 10, 70), [x2, y2] = pt(i / 10, i % 5 ? 75 : 78); return `<line class="tick" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`; }).join("");
  const v = f(value);
  const valueArc = value !== null && v > 0.002 ? `<path class="val z-${zone}" d="${arc(0, v, 82)}"/>` : "";
  const [nx, ny] = pt(v, 68), [hx, hy] = pt(v, 52);
  const label = zone ? `<span class="zone z-${zone}"><b aria-hidden="true">${ZONE[zone][1]}</b> ${ZONE[zone][0]}</span>` : `<span class="zone">No data yet</span>`;
  return `<svg class="dial" viewBox="0 0 200 122" role="img" aria-label="${esc(w.title)}: ${esc(fmt(value, unit))}${zone ? ", " + ZONE[zone][0] : ""}">
<path class="track" d="${arc(0, 1, 82)}"/>${rim}${ticks}${valueArc}
<line class="needle${value === null ? " idle" : ""}" x1="${hx}" y1="${hy}" x2="${nx}" y2="${ny}"/><circle class="hub" cx="${hx}" cy="${hy}" r="4"/>
<text class="dial-num" x="${CX}" y="${CY + 8}" text-anchor="middle">${esc(fmt(value, unit))}</text>
<text class="dial-end" x="18" y="120" text-anchor="middle">0</text><text class="dial-end" x="182" y="120" text-anchor="middle">${esc(fmt(max, unit))}</text>
</svg><div class="cap">${label}${unit === "min" && value !== null ? ` <span class="dim">minutes</span>` : ""}</div>`;
}

// ---------- counter ----------
function counter(w) {
  const { value, unit, alert } = w.data;
  return `<div class="big${alert ? " z-watch" : ""}">${esc(fmt(value, unit))}${unit === "min" && value !== null ? `<small> min</small>` : ""}</div>
<div class="cap">${alert ? `<span class="zone z-watch"><b aria-hidden="true">!</b> NEEDS YOU</span>` : `<span class="dim">${esc(METRICS[w.config.metric].label)}</span>`}</div>`;
}

// ---------- leaderboard ----------
function leaderboard(w) {
  const { rows, rank_by } = w.data;
  if (!rows.length) return `<p class="empty">No finished tasks yet. The first bot to finish one takes the top spot.</p>`;
  const best = rank_by === "speed" ? rows[0].value : Math.max(...rows.map((r) => r.value), 1);
  const show = (r) => (rank_by === "speed" ? `${fmt(r.value)} min` : rank_by === "success_rate" ? `${r.value}%` : String(r.value));
  return `<ol class="ranks">${rows.map((r, i) => {
    const frac = rank_by === "speed" ? (r.value > 0 ? best / r.value : 1) : r.value / best;
    return `<li><span class="pos p${i + 1}">${i + 1}</span><span class="who">${esc(r.name)}</span><span class="score">${esc(show(r))}</span>
<svg class="bar" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true"><rect class="bar-bg" width="100" height="6" rx="3"/><rect class="bar-fg" width="${n2(Math.max(2, 100 * clamp(frac)))}" height="6" rx="3"/></svg></li>`;
  }).join("")}</ol><p class="dim small">Ranked by ${esc(RANK_BY[rank_by].toLowerCase())}.</p>`;
}

// ---------- gears ----------
const GEAR = (() => {
  const teeth = 10, ro = 24, ri = 18.5, pts = [];
  for (let i = 0; i < teeth * 4; i++) {
    const a = (Math.PI * 2 * i) / (teeth * 4) - Math.PI / 2;
    const r = i % 4 === 1 || i % 4 === 2 ? ro : ri;
    pts.push(`${n2(30 + r * Math.cos(a))} ${n2(30 + r * Math.sin(a))}`);
  }
  return `M${pts.join("L")}Z M30 22a8 8 0 1 0 0.01 0Z`;
})();
const STATE = { working: "Working", idle: "Idle, on watch", silent: "Silent", waiting: "Not connected yet", capped: "Capped for today" };
function gears(w) {
  const bots = w.data.bots;
  if (!bots.length) return `<p class="empty">No bots aboard yet. <a href="/keys">Make a bot key</a> and connect your first bot. Already run bots in Grok? <a href="/guide/bring-your-bots">Bring the bots you already have</a>.</p>`;
  return `<ul class="gears">${bots.map((b) => `<li class="g-${b.state}${b.flagged ? " flagged" : ""}">
<svg class="gear" viewBox="0 0 60 60" aria-hidden="true"><path fill-rule="evenodd" d="${GEAR}"/></svg>
<div><b>${esc(b.name)}</b><br><span class="state">${STATE[b.state]}</span>${b.working ? ` · ${b.working} in hand` : ""}${b.waiting ? ` · ${b.waiting} queued` : ""}
${b.flagged ? `<br><span class="zone z-watch"><b aria-hidden="true">!</b> ${[b.asking ? `needs you` : "", b.to_review ? `${b.to_review} to review` : "", b.failed ? `${b.failed} failed` : ""].filter(Boolean).join(", ")}</span>` : ""}
${b.groups?.length ? `<br><small class="groups">${b.groups.map((g) => `<span class="tag">${esc(g)}</span>`).join(" ")}</small>` : ""}
<br><small class="dim">checks every ${b.check_every >= 60 ? "hour" : `${esc(b.check_every)} min`} · seen ${esc(ago(b.last_seen, w.now))}</small></div></li>`).join("")}</ul>`;
}

// ---------- spend (reported by the bots) ----------
const PERIOD = { today: "today", week: "this week", month: "this month" };
function spend(w) {
  const { spend_usd, tokens, tasks, period, reported_by, bot } = w.data;
  return `<div class="big">$${esc(spend_usd.toFixed(2))}</div>
<div class="cap"><span class="dim">${esc(PERIOD[period])}${bot ? ` · ${esc(bot)}` : ""} · ${esc(tasks)} task${tasks === 1 ? "" : "s"} · ${esc(tokens.toLocaleString("en-US"))} tokens</span></div>
<p class="dim small">${esc(reported_by)}</p>`;
}

// ---------- feed ----------
function feed(w) {
  const items = w.data.items;
  if (!items.length) return `<p class="empty">Quiet seas. Activity shows here as your bots work.</p>`;
  return `<ul class="log">${items.map((e) => `<li class="t-${e.tone}"><i aria-hidden="true"></i><span>${esc(e.text)}</span><small>${esc(ago(e.at, w.now))}</small></li>`).join("")}</ul>`;
}

// ---------- locks ----------
function locks(w) {
  const rows = w.data.locks;
  if (!rows.length) return `<p class="empty">No locks held. A bot takes one when it works on something shared, such as a browser or a document.</p>`;
  return `<ul class="log">${rows.map((l) => `<li class="t-watch"><i aria-hidden="true"></i><span><b>${esc(l.name)}</b> held by ${esc(l.bot)}</span><small>${esc(until(l.expires_at, w.now))}</small></li>`).join("")}</ul>`;
}
const until = (t, now = Date.now()) => {
  const m = Math.max(0, Math.round((t - now) / 60_000));
  return m < 1 ? "runs out now" : `runs out in ${m} min`;
};

const DRAW = { dial, counter, leaderboard, gear: gears, feed, locks, spend };
const WIDE_BY_DEFAULT = new Set(["leaderboard", "feed", "gear", "locks"]);

// The inside of the board: one panel per widget, in position order.
export function boardInner(board) {
  if (!board.widgets.length) return `<p class="empty">Your board is empty. Ask your AI to add a dial, or reset it to the default board.</p>`;
  return board.widgets.map((w) => {
    const wide = (w.config.size ?? (WIDE_BY_DEFAULT.has(w.kind) ? "wide" : "normal")) === "wide";
    return `<section class="w w-${w.kind}${wide ? " wide" : ""}" data-widget="${w.id}"><h3>${esc(w.title)}<span class="wid">#${w.id}</span></h3>${DRAW[w.kind]({ ...w, now: board.at })}</section>`;
  }).join("\n");
}
