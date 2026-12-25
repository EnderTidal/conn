// Self-host and hosted share one schema: the self-host store applies the D1 migration files
// themselves, in order (src/store-sqlite.mjs, migrate). This checks that the runner and a plain
// in-order apply of the files (what wrangler does) give the same tables.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { migrationFiles, migrate } from "../src/store-sqlite.mjs";

const shape = (db) => db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name != 'conn_migrations' ORDER BY type, name").all().map((r) => ({ ...r }));

test("the D1 migrations, in order, match the self-host schema", () => {
  const a = new DatabaseSync(":memory:");
  for (const f of migrationFiles()) a.exec(f.sql);
  const b = new DatabaseSync(":memory:");
  migrate(b);
  assert.deepEqual(shape(b), shape(a));
  assert.ok(migrationFiles().some((f) => f.name.startsWith("0005")));
});
