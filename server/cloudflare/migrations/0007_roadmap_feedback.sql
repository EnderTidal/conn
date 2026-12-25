-- 0007: the in-app Roadmap with votes, Feedback, opt-in product data and surveys,
-- and archive and delete for bots.
-- Everything here except the bots column is owner-level: it belongs to the account, not to one
-- organization. owner is 'owner' for now; stage 10 (many owners) fills it in.

-- Bots: archived is a new status (revoked key, hidden from the board and pickers, history kept).
-- archived_at says when. A delete is allowed only for an archived bot; its tasks and audit rows stay.
ALTER TABLE bots ADD COLUMN archived_at INTEGER;

-- One vote per owner per roadmap item. The items themselves live in code (server/src/roadmap.json).
CREATE TABLE IF NOT EXISTS roadmap_votes (
  owner TEXT NOT NULL DEFAULT 'owner', item_id TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (owner, item_id));

-- Feedback the owner sends: idea, bug, praise, other, or survey (an answer to the in-app survey).
-- status is set by the Conn team: new, seen, planned, done or wont_do. The owner sees it.
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL DEFAULT 'owner', kind TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '', rating INTEGER, roadmap_item TEXT, status TEXT NOT NULL DEFAULT 'new',
  via TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS feedback_owner ON feedback (owner, id);

-- An optional screenshot with a feedback (PNG or JPG, 1.5 MB), in chunks like task files.
CREATE TABLE IF NOT EXISTS feedback_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT, feedback_id INTEGER NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL,
  size INTEGER NOT NULL, sha256 TEXT NOT NULL, chunks INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS feedback_files_fb ON feedback_files (feedback_id);
CREATE TABLE IF NOT EXISTS feedback_file_chunks (
  file_id INTEGER NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (file_id, seq));

-- Opt-in product data: counts only, kept only while the owner has it on (setting product_data = on).
-- kind: page (page views per page), feature (how often an action is used) or error (error counts).
-- name: a page pattern such as /task/:id, an action name such as task_assigned, or an error such as api 403.
-- Never facts, task text, names, keys or emails. Turning it off deletes these rows.
CREATE TABLE IF NOT EXISTS usage_counts (
  owner TEXT NOT NULL DEFAULT 'owner', day TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (owner, day, kind, name));
