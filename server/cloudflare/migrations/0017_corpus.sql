-- 0017: the corpus, the database of the business, per organization.
--
-- Every organization has five default tables: people, customers, offerings, vendors, places. Their names and columns
-- live in code (src/corpus.mjs). A default table gets a row here the first time the owner changes it, so this
-- migration seeds nothing and existing organizations have the defaults at once. The sixth table on the page,
-- Facts, is still the facts and suggestions tables, unchanged.
--
-- corpus_tables: cols is a JSON list of {id, name, hidden}, in order. A column is never removed, only hidden: rows keep
-- their values. Bots read a table when all_bots is 1, or when they are in one of the groups (group_ids, a JSON
-- list of group ids), the same way wiki pages reach them. A hidden table reaches no bot. version counts up on each save.
CREATE TABLE corpus_tables (
  org_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  cols TEXT NOT NULL DEFAULT '[]', group_ids TEXT NOT NULL DEFAULT '[]', all_bots INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, id));

-- Approved rows only: what bots read. vals is JSON, {column id: text}. wiki is a JSON list of wiki page slugs.
CREATE TABLE corpus_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT, org_id TEXT NOT NULL, table_id TEXT NOT NULL,
  vals TEXT NOT NULL DEFAULT '{}', wiki TEXT NOT NULL DEFAULT '[]', version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX corpus_rows_table ON corpus_rows (org_id, table_id, id);

-- What bots suggest: a new row (row_id null until it is approved) or a change to one. status is suggested, approved or
-- rejected. Nothing here reaches a bot. Only the signed-in owner decides. Deleting a row deletes its suggestions too.
CREATE TABLE corpus_suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, org_id TEXT NOT NULL, table_id TEXT NOT NULL, row_id INTEGER,
  is_change INTEGER NOT NULL DEFAULT 0, vals TEXT NOT NULL DEFAULT '{}', wiki TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'suggested', from_actor TEXT NOT NULL,
  created_at INTEGER NOT NULL, decided_at INTEGER);
CREATE INDEX corpus_suggestions_status ON corpus_suggestions (org_id, status, id);
