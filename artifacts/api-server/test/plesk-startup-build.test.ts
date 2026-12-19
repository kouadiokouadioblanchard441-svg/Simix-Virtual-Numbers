import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("Plesk startup bootstraps all workspace dependencies through the shared helper", async () => {
  const startupSource = await readFile(new URL("../../../startup.js", import.meta.url), "utf8");
  const helperSource = await readFile(
    new URL("../../../scripts/ensure-pnpm-build-deps.cjs", import.meta.url),
    "utf8",
  );

  assert.match(startupSource, /node scripts\/ensure-pnpm-build-deps\.cjs/);
  assert.doesNotMatch(startupSource, /pnpm install --frozen-lockfile/);
  assert.match(helperSource, /corepack/);
  assert.match(helperSource, /"--prod=false"/);
});
