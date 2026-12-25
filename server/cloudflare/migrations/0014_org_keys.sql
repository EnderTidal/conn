-- 0014: org command keys.
-- An org command key is a commander key bound to ONE organization. One active key per organization:
-- making a new one overwrites the old fingerprint, so the old key dies at once. Conn keeps only the
-- SHA-256 fingerprint, the last 4 characters (hint) and when it was made. The key itself is shown once.
-- The unique index makes a key name exactly one organization of one account in one lookup.
-- The master key is unchanged (accounts.master_key_hash and the settings): it still acts in every organization.
ALTER TABLE orgs ADD COLUMN command_key_hash TEXT;
ALTER TABLE orgs ADD COLUMN command_key_hint TEXT;
ALTER TABLE orgs ADD COLUMN command_key_made_at INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS orgs_command_key ON orgs (command_key_hash) WHERE command_key_hash IS NOT NULL;
