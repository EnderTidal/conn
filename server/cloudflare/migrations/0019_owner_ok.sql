-- 0019: what the CEO bot asks for and only the owner may allow: deleting a row, giving bots the
-- right to add, change or delete straight in, and giving bots any right in a table that holds personal details.
--
-- personal: 1 yes, 0 no. NULL means the default for that table (PERSONAL_TABLES in src/store-shared.mjs: people and
-- customers), so nothing is rewritten here and the code that ran before keeps working until the new code is in place.
ALTER TABLE corpus_tables ADD COLUMN personal INTEGER;

-- kind is delete_row or rights. detail is JSON: for delete_row {"version": the row's version when asked}, for rights
-- {"before": rights, "after": rights}. Never a row's values. source is why, in the asker's words; it is emptied once the
-- row is gone. status is waiting_on_owner, approved, rejected or closed (the row was deleted another way first).
CREATE TABLE corpus_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT, org_id TEXT NOT NULL, kind TEXT NOT NULL, table_id TEXT NOT NULL, row_id INTEGER,
  detail TEXT NOT NULL DEFAULT '{}', source TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'waiting_on_owner',
  from_actor TEXT NOT NULL, created_at INTEGER NOT NULL, decided_at INTEGER);
CREATE INDEX corpus_requests_status ON corpus_requests (org_id, status, id);
