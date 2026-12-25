-- 0006: bots hand in files and table data with their results.
-- A file is stored in D1 (no R2), split into chunks so no row nears D1's 2 MB row limit.
-- Caps (core.mjs FILE_LIMITS): 1.5 MB a file, 5 MB a result, 10 files. Allowed: CSV, XLSX, JSON,
-- PDF, PNG, JPG, TXT and MD. Every file belongs to one organization and one task.
-- Only the owner, signed in on a page, can download one. Uploads are audited (name, size, type).
CREATE TABLE IF NOT EXISTS task_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT, org_id TEXT NOT NULL DEFAULT 'overall', task_id INTEGER NOT NULL,
  name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, part TEXT NOT NULL DEFAULT 'result',
  chunks INTEGER NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS task_files_task ON task_files (org_id, task_id);
CREATE TABLE IF NOT EXISTS task_file_chunks (
  file_id INTEGER NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (file_id, seq));
-- A result's table: {"columns": [...], "rows": [[...], ...]}, shown on the task page with a CSV download.
ALTER TABLE tasks ADD COLUMN result_table TEXT;
