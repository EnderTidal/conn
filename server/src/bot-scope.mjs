// Scoping a new bot: the questions an AI asks the owner, and a small starting set of table
// rights to suggest. Plain keyword rules, the same answer every time. This file only suggests: nothing here
// writes, and no rights exist until a commander key (or the owner on the web) sets them on a table.
import { NO_RIGHTS } from "./store-shared.mjs";

const READ = { read: true }, ADD = { read: true, add: "approval" };
// First match wins, so the kinds that need least come first. A starting set never adds straight in, changes or deletes.
export const BOT_KINDS = [
  { kind: "research", group: "Research", words: /\b(research\w*|analyst|analysis|competitors?)\b/i, rights: { offerings: READ, places: READ } },
  { kind: "marketing", group: "Marketing", words: /\b(marketing|social media|content|seo|newsletters?|adverts?|advertising|blog\w*)\b/i, rights: { offerings: READ, places: READ } },
  { kind: "bookkeeping", group: "Bookkeeping", words: /\b(bookkeep\w*|books|accounting|expenses?|receipts?|invoic\w*|billing)\b/i, rights: { vendors: READ, offerings: READ } },
  { kind: "purchasing", group: "Purchasing", words: /\b(purchas\w*|suppliers?|vendors?|inventory)\b/i, rights: { vendors: ADD } },
  { kind: "hiring", group: "Hiring", words: /\b(hiring|recruit\w*|hr|onboarding|payroll)\b/i, rights: { people: READ } },
  { kind: "support", group: "Support", words: /\b(support|help ?desk|customer service)\b/i, rights: { customers: READ, offerings: READ } },
  { kind: "sales or intake", group: "Sales", words: /\b(sales|intake|leads?|quot(e|es|ing)|estimates?|crm|reception\w*|front desk|bookings?|scheduling)\b/i, rights: { customers: ADD, offerings: READ } },
];

// bot: {id, name, instructions, groups} for one that exists, or null. tables and groups: as the commander sees them.
export function scopeFor({ bot = null, name = "", purpose = "", tables, groups }) {
  const text = [bot?.name ?? name, purpose || (bot?.instructions ?? "")].join("\n").slice(0, 5000);
  const open = tables.filter((t) => !t.hidden);
  const hit = BOT_KINDS.map((k) => ({ ...k, word: k.words.exec(text)?.[0] })).find((k) => k.word);
  const want = hit ? groups.find((g) => g.name.toLowerCase() === hit.group.toLowerCase()) : null;
  const others = want ? (want.members ?? []).filter((id) => id !== bot?.id) : [];
  const rights = Object.fromEntries(open.map((t) => [t.id, { ...NO_RIGHTS, ...(hit?.rights[t.id] ?? {}) }]));
  return {
    status: "Suggestion only. No rights were set or changed. The owner decides.",
    ask_the_owner: [
      `What is ${bot?.name ?? (name || "this bot")} for?${hit ? ` It looks like ${hit.kind} work.` : ""}`,
      groups.length ? `Which group does it belong in: ${groups.map((g) => g.name).join(", ")}, or a new one?` : "Which group does it belong in? There are none yet, so name one, such as Sales or Research.",
      ...open.map((t) => `${t.name}: may it read, add, change or delete rows?`),
      "For each add, change or delete: no, with your approval, or straight in?",
    ],
    how_to_ask: "Come with the suggestion below and ask the owner to confirm or change it, in one or two short messages. Do not read out the whole list. Give the bot the least it needs.",
    suggestion: {
      based_on: hit ? `the word "${hit.word}" (${hit.kind})` : "nothing matched, so start with no rights and ask",
      group: hit ? { id: want?.id ?? null, name: want?.name ?? hit.group, exists: !!want } : null,
      ...(others.length ? { careful: `Rights belong to the group: ${others.length} other bot${others.length === 1 ? "" : "s"} in ${want.name} would get them too (${others.slice(0, 10).join(", ")}).` } : {}),
      rights,
    },
    tables: open.map((t) => ({ id: t.id, name: t.name, columns: t.columns.filter((c) => !c.hidden).map((c) => c.name), rights_now: t.rights })),
    groups: groups.map((g) => ({ id: g.id, name: g.name, table_rights: Object.fromEntries(open.filter((t) => t.rights.groups[g.id]).map((t) => [t.id, t.rights.groups[g.id]])) })),
    after_the_owner_says_yes: [
      "Make the group if it is new: conn_group_create (POST /groups).",
      "Put the bot in it: conn_bot_set_groups (PUT /bots/<id>/groups). It sets the full list, so include the groups the bot is already in.",
      'Set each table the owner agreed to: conn_corpus_table_save with rights (PATCH /corpus/<table> {"rights": {"groups": {"<group id>": {"read": true, "add": "approval"}}}}). Rights in a personal table, and "direct" anywhere, then wait for the owner\'s OK on the web.',
    ],
  };
}
