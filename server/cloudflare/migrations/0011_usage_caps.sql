-- 0011: usage caps, reported spend, the rules version, and slim briefs.
-- Caps are per bot and per day (UTC): a daily cap on tasks claimed, and an optional daily spend cap
-- in dollars. Both are empty (no cap) for every bot that exists today.
ALTER TABLE bots ADD COLUMN daily_task_cap INTEGER;
ALTER TABLE bots ADD COLUMN daily_spend_usd REAL;
-- The rules version the bot last read on GET /os. The check-in says "your rules changed" when it differs.
ALTER TABLE bots ADD COLUMN rules_seen TEXT;
-- The facts a task names. Empty (the default) means the bot gets every fact its groups grant, as before.
ALTER TABLE tasks ADD COLUMN facts TEXT NOT NULL DEFAULT '[]';
-- One row per bot per day: tasks claimed, and the spend and tokens the bot reported that day.
-- Spend is reported by the bot, never measured by Conn, and the board says so.
CREATE TABLE IF NOT EXISTS bot_usage (
  org_id TEXT NOT NULL, bot_id TEXT NOT NULL, day TEXT NOT NULL,
  claims INTEGER NOT NULL DEFAULT 0, spend_usd REAL NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL, PRIMARY KEY (org_id, bot_id, day));
