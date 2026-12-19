import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("Plesk builds with pinned pnpm and Passenger starts prebuilt output", async () => {
  const startupSource = await readFile(new URL("../../../startup.js", import.meta.url), "utf8");
  const helperSource = await readFile(
    new URL("../../../scripts/ensure-pnpm-build-deps.cjs", import.meta.url),
    "utf8",
  );
  const packageJson = JSON.parse(
    await readFile(new URL("../../../package.json", import.meta.url), "utf8"),
  ) as { scripts?: Record<string, string> };
  const viteSource = await readFile(
    new URL("../../simix/vite.config.ts", import.meta.url),
    "utf8",
  );
  const deployScript = await readFile(new URL("../../../deploy.sh", import.meta.url), "utf8");

  assert.match(startupSource, /"dist\/index\.cjs"/);
  assert.match(startupSource, /"public\/index\.html"/);
  assert.match(startupSource, /Exécutez « npm run build » pendant le déploiement/);
  assert.doesNotMatch(startupSource, /execSync|needsBuild|ensure-pnpm-build-deps|vite build|pnpm install/);
  assert.match(packageJson.scripts?.prebuild ?? "", /ensure-pnpm-build-deps\.cjs/);
  assert.match(packageJson.scripts?.build ?? "", /artifacts\/api-server\/build\.mjs/);
  assert.match(viteSource, /outDir:\s*path\.resolve\(import\.meta\.dirname,\s*"\.\.",\s*"\.\.",\s*"public"\)/);
  assert.match(deployScript, /npm run build/);
  assert.doesNotMatch(deployScript, /pnpm run build/);
  assert.match(helperSource, /corepack/);
  assert.match(helperSource, /"--prod=false"/);
  assert.match(helperSource, /npm exec/);
});
