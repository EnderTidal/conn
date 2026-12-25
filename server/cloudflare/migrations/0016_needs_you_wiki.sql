-- 0016: "needs you" questions on tasks, and the wiki per organization.
--
-- Needs you: a bot that holds a task can pause it with a question for the owner. The task goes to the
-- status waiting_on_owner and keeps its claim. asks is JSON, a list of
--   {at, by, question, answer?, answered_by?, answered_at?}
-- newest last. When the owner answers, the task goes back to the same bot as claimed, with the same
-- claim_id, and answer_seen is 0 until the bot picks the answer up (check-in lists it; a claim hands it back).
ALTER TABLE tasks ADD COLUMN asks TEXT NOT NULL DEFAULT '[]';
ALTER TABLE tasks ADD COLUMN answer_seen INTEGER NOT NULL DEFAULT 1;

-- The wiki: pages per organization (SOPs, checklists, how-tos). slug is the page's name in its link, unique in
-- its organization. Bots read a page when all_bots is 1, or when they are in one of the groups (group_ids, a JSON list of
-- group ids), the same way facts reach them. version counts up on each save. Made and changed by the owner on
-- the web or by the CEO bot (a commander key); created_by and updated_by name who (owner:<name>, master key, ...).
CREATE TABLE wiki_pages (
  org_id TEXT NOT NULL, slug TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  group_ids TEXT NOT NULL DEFAULT '[]', all_bots INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, slug));
-- Page history: one row per save, the newest 20 kept per page (the current version included).
CREATE TABLE wiki_versions (
  org_id TEXT NOT NULL, slug TEXT NOT NULL, version INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
  group_ids TEXT NOT NULL DEFAULT '[]', all_bots INTEGER NOT NULL DEFAULT 0, saved_by TEXT NOT NULL, saved_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, slug, version));
