-- 0018: what each group of bots may do in each business table.
--
-- rights is JSON: {"all_bots": R, "groups": {"<group id>": R}}, where R is {"read": true or false, "add": L, "change": L,
-- "delete": L} and L is "no", "approval" (it waits for the owner) or "direct" (it counts at once). A group with no
-- entry has no rights. A bot in several groups gets the most it is allowed in any of them, all_bots included.
--
-- An empty rights means a table shared before this migration: the code reads group_ids and all_bots as read yes, add with
-- approval, change no, delete no (sharesToRights in src/store-shared.mjs). Its first save writes rights. Nothing is
-- rewritten here, so the code that ran before keeps working until the new code is in place. From then on group_ids and
-- all_bots only mirror who may read.
ALTER TABLE corpus_tables ADD COLUMN rights TEXT NOT NULL DEFAULT '';

-- A suggestion to delete the row it names. is_change is 1 on these too, and vals is empty.
ALTER TABLE corpus_suggestions ADD COLUMN is_delete INTEGER NOT NULL DEFAULT 0;
