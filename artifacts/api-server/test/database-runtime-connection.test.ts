import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("production runtime and migrations use the existing Supabase connection", async () => {
  const dbSource = await readFile(new URL("../../../lib/db/src/index.ts", import.meta.url), "utf8");
  const startupSource = await readFile(new URL("../../../startup.js", import.meta.url), "utf8");
  const removedVariable = ["APP", "DATABASE", "URL"].join("_");

  assert.match(dbSource, /process\.env\.SUPABASE_DATABASE_URL \?\? process\.env\.DATABASE_URL/);
  assert.match(dbSource, /export const migrationPool = pool/);
  assert.match(dbSource, /export const migrationDb = db/);
  assert.doesNotMatch(dbSource, new RegExp(removedVariable));
  assert.doesNotMatch(startupSource, new RegExp(removedVariable));
  assert.match(startupSource, /SUPABASE_DATABASE_URL or DATABASE_URL/);
});
