// The owner's side of Conn the product: the Roadmap with votes, Feedback,
// opt-in product data and the in-app survey. All owner-level: one account, not one organization.
// Plain code, no HTTP. The web pages (web.mjs), the HTTP routes (http.mjs) and MCP (mcp.mjs) call it.
//
// Product data, the promise (shown on the choice screen, word for word, in web.mjs):
//   Off unless the owner turns it on. Counts only: page views per page, how often each feature is
//   used, error counts. Never facts, task text, names, keys or emails. Identifiers are scrubbed first:
//   a page is counted by its pattern (/task/:id, never /task/42) and a feature by its action name.
//   Nothing is sold. Turning it off stops counting and deletes the counts kept so far.
//
// SEAM, a later send (not built, nothing leaves Conn today): usageExport() returns exactly the rows the
// "What we collect" page shows, {day, kind, name, n}, with no owner, organization or account in them.
// A sender would run on the cron, only while product_data is "on", POST those rows to a Conn-owned
// address over HTTPS, then delete the days it sent. It needs a product decision, a written privacy note, and an
// audit row for every send (action product_data_sent: day range and row count, never the rows).
import { ConnError, cleanFiles, sha256, FILE_LIMITS, mb } from "./core.mjs";

const fail = (status, message) => { throw new ConnError(status, message); };
const DAY = 86_400_000;
export const PRODUCT_DATA = "product_data"; // setting: "on" | "off" | missing (not asked yet)
export const SURVEY_EVERY_DAYS = 30;
export const FEEDBACK_KINDS = ["idea", "bug", "praise", "other"];
export const FEEDBACK_STATUSES = ["new", "seen", "planned", "done", "wont_do"];
export const FEEDBACK_MAX = 2000;
const USAGE_KINDS = ["page", "feature", "error"];
// A counted name is a page pattern, an action name or an error class: no ids, no text from people.
const USAGE_NAME = /^[a-z0-9_ /:.-]{1,60}$/;

// The page pattern for a path: ids and names become placeholders, anything unknown is "other".
const PAGES = /^\/(|board|welcome|keys|account|database|database\/tables\/:table|orgs|audit|task|task\/:id|access|access\/:group|guide|guide\/:n|roadmap|feedback|data-choice|product-data)$/;
export function pagePattern(path) {
  // A table's name is the owner's own word: every page under a table counts as one pattern.
  const p = String(path).replace(/^\/database\/tables\/.*$/, "/database/tables/:table").replace(/^\/task\/\d+.*$/, "/task/:id").replace(/^\/access\/[a-z0-9-]+$/, "/access/:group").replace(/^\/guide\/\d+$/, "/guide/:n");
  return PAGES.test(p) ? p : "other";
}

const intIn = (v, name, lo, hi) => { const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) fail(400, `${name} must be a whole number from ${lo} to ${hi}.`); return n; };

// store: the base store. ownerLog(who, action, detail, extra): an owner-level audit row.
// roadmap: the parsed roadmap.json. mailFeedback: optional ({ feedback, file, fileData }) => promise.
export function createProduct({ store, now = () => Date.now(), roadmap = { columns: [], items: [] }, ownerLog, mailFeedback }) {
  const needOwner = (who) => { if (who?.role !== "commander") fail(403, "Refused: only the owner (signed in, or the master key) can do this. A bridge key cannot."); };
  const itemOf = (id) => roadmap.items.find((i) => i.id === id);
  const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

  // ---------- product data, counts only ----------
  const choice = async () => {
    const v = await store.getSetting(PRODUCT_DATA);
    return { state: v === "on" || v === "off" ? v : null, at: Number(await store.getSetting("product_data_at")) || null };
  };
  // Never throws, never blocks the caller: counting is a side note.
  async function count(kind, name) {
    try {
      if (!USAGE_KINDS.includes(kind) || !USAGE_NAME.test(String(name))) return;
      if ((await store.getSetting(PRODUCT_DATA)) !== "on") return;
      await store.bumpUsage(dayOf(now()), kind, String(name));
    } catch {}
  }
  async function setChoice(who, on) {
    needOwner(who);
    const before = (await choice()).state;
    const state = on === true || on === "on" || on === "1" ? "on" : "off";
    await store.setSetting(PRODUCT_DATA, state);
    await store.setSetting("product_data_at", now());
    let cleared = 0;
    if (state === "off") cleared = await store.clearUsage();
    await ownerLog(who, state === "on" ? "product_data_on" : before === null ? "product_data_kept_off" : "product_data_off",
      cleared ? `deleted ${cleared} count rows` : null, { target: "product data", before: { product_data: before ?? "not asked" }, after: { product_data: state } });
    return { product_data: state, deleted_rows: cleared };
  }
  const collected = async () => store.listUsage();

  // ---------- the roadmap ----------
  async function read(who) {
    needOwner(who);
    const votes = new Map((await store.listVotes()).map((v) => [v.item_id, v]));
    return { columns: roadmap.columns.map((c) => ({ ...c, items: roadmap.items.filter((i) => i.column === c.id)
      .map((i) => ({ ...i, votes: Number(votes.get(i.id)?.n ?? 0), voted: !!Number(votes.get(i.id)?.mine ?? 0) })) })) };
  }
  // One vote per owner per item. vote: true adds it, false takes it back, left out flips it.
  async function vote(who, id, { vote: want } = {}) {
    needOwner(who);
    const item = itemOf(String(id ?? ""));
    if (!item) fail(404, `No roadmap item named ${String(id).slice(0, 60)}.`);
    const had = await store.hasVote(item.id);
    const on = want === undefined || want === null ? !had : want === true || want === "true" || want === "1";
    if (on && !had) await store.addVote(item.id, now());
    if (!on && had) await store.removeVote(item.id);
    if (on !== had) await ownerLog(who, on ? "roadmap_voted" : "roadmap_unvoted", item.id, { target: `roadmap:${item.id}`, before: { voted: had }, after: { voted: on } });
    const n = Number((await store.listVotes()).find((v) => v.item_id === item.id)?.n ?? 0);
    return { id: item.id, voted: on, votes: n };
  }

  // ---------- feedback ----------
  // screenshot: optional {name, mime?, content_base64}, a PNG or JPG up to 1.5 MB (the files code's checks).
  async function submit(who, { kind, text, rating, roadmap_item, screenshot } = {}, { survey = false } = {}) {
    needOwner(who);
    if (survey) kind = "survey";
    else if (!FEEDBACK_KINDS.includes(kind)) fail(400, `kind must be ${FEEDBACK_KINDS.join(", ")}.`);
    const body = typeof text === "string" ? text.trim() : text == null ? "" : fail(400, "text must be text.");
    if (body.length > FEEDBACK_MAX) fail(400, `text is too long (${body.length} characters; the limit is ${FEEDBACK_MAX}).`);
    if (!body && !survey) fail(400, "Write a few words first.");
    const r = rating === undefined || rating === null || rating === "" ? null : intIn(rating, "rating", 1, 5);
    if (survey && r === null && !body) fail(400, "Pick a rating or write a few words, or skip.");
    const item = roadmap_item ? itemOf(String(roadmap_item)) ?? fail(404, `No roadmap item named ${String(roadmap_item).slice(0, 60)}.`) : null;
    const [shot] = screenshot ? cleanFiles([screenshot]) : [];
    if (shot && !["png", "jpg", "jpeg"].includes(shot.ext)) fail(415, "A screenshot must be a PNG or JPG.");
    const id = await store.insertFeedback({ kind, body, rating: r, roadmap_item: item?.id ?? null, via: who.via ?? null, created_at: now() });
    let file = null;
    if (shot) {
      const chunks = [];
      for (let i = 0; i < shot.b64.length; i += FILE_LIMITS.chunkChars) chunks.push(shot.b64.slice(i, i + FILE_LIMITS.chunkChars));
      const fid = await store.insertFeedbackFile({ feedback_id: id, name: shot.name, mime: shot.mime, size: shot.size, sha256: await sha256(shot.b64), created_at: now() }, chunks);
      file = { id: fid, name: shot.name, mime: shot.mime, size: shot.size };
    }
    // The audit row says what kind and how long, never the words.
    await ownerLog(who, survey ? "survey_answered" : "feedback_submitted", `${kind}${r ? `, rating ${r}` : ""}, ${body.length} characters${file ? `, screenshot ${mb(file.size)}` : ""}`,
      { target: `feedback:${id}`, after: { kind, rating: r, roadmap_item: item?.id ?? null, characters: body.length, screenshot: !!file } });
    if (survey) await store.setSetting("survey_last_at", now());
    const fb = await store.getFeedback(id);
    if (mailFeedback) {
      try {
        await mailFeedback({ feedback: fb, item, file, fileData: file ? () => store.feedbackFileData(file.id) : null });
        await ownerLog("system", "feedback_emailed", `feedback ${id}`, { target: `feedback:${id}` });
      } catch (e) { await ownerLog("system", "email_failed", `feedback ${id}: ${String(e?.message ?? e).slice(0, 200)}`, { target: `feedback:${id}` }); }
    }
    return { ...line(fb, file ? [{ ...file, feedback_id: id }] : []), note: survey ? "Thanks. We read every answer." : "Thanks. You can see its status on the Feedback page." };
  }
  const line = (f, files) => ({ id: f.id, kind: f.kind, text: f.body, rating: f.rating, roadmap_item: f.roadmap_item, status: f.status,
    created_at: f.created_at, updated_at: f.updated_at, screenshot: files.filter((x) => x.feedback_id === f.id).map((x) => ({ id: x.id, name: x.name, mime: x.mime, size: x.size }))[0] ?? null });
  async function mine(who) {
    needOwner(who);
    const files = await store.listFeedbackFiles();
    return (await store.listFeedback()).map((f) => line(f, files));
  }
  async function screenshot(who, feedbackId, fileId) {
    needOwner(who);
    const f = await store.getFeedbackFile(Number(fileId));
    if (!f || f.feedback_id !== Number(feedbackId)) fail(404, "No such screenshot.");
    return { name: f.name, mime: f.mime, size: f.size, base64: await store.feedbackFileData(f.id) };
  }
  // The Conn team sets the status (npm run owner -- feedback-status on self-host; on hosted, the same
  // function through a vendor tool later). Never a key. by: who, for the audit trail.
  async function setStatus(id, status, by = "conn team") {
    if (!FEEDBACK_STATUSES.includes(status)) fail(400, `status must be ${FEEDBACK_STATUSES.join(", ")}.`);
    const old = await store.getFeedback(Number(id)); if (!old) fail(404, "No such feedback.");
    const f = await store.setFeedbackStatus(old.id, status, now());
    await ownerLog(by, "feedback_status_set", `feedback ${old.id}: ${status}`, { target: `feedback:${old.id}`, before: { status: old.status }, after: { status } });
    return { id: f.id, status: f.status };
  }

  // ---------- the survey: at most once every 30 days, always skippable ----------
  // Due 30 days after the product-data choice, then 30 days after each answer or skip.
  async function surveyDue() {
    const c = await choice();
    if (!c.state) return false; // the choice screen comes first
    const last = Number(await store.getSetting("survey_last_at")) || c.at || now();
    return now() - last >= SURVEY_EVERY_DAYS * DAY;
  }
  async function skipSurvey(who) {
    needOwner(who);
    await store.setSetting("survey_last_at", now());
    await ownerLog(who, "survey_skipped", null, { target: "survey" });
    return { skipped: true, next_in_days: SURVEY_EVERY_DAYS };
  }

  return {
    choice, setChoice, count, collected, usageExport: collected,
    roadmap: read, vote,
    submitFeedback: (who, args) => submit(who, args),
    answerSurvey: (who, { rating, text } = {}) => submit(who, { rating, text }, { survey: true }),
    myFeedback: mine, screenshot, setFeedbackStatus: setStatus, surveyDue, skipSurvey,
  };
}
