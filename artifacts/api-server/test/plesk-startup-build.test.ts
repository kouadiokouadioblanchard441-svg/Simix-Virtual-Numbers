import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { getUnsupportedNodeMessage } from "../../../scripts/check-node-version.cjs";

test("Plesk builds with pinned pnpm and Passenger starts prebuilt output", async () => {
  const startupSource = await readFile(new URL("../../../startup.js", import.meta.url), "utf8");
  const helperSource = await readFile(
    new URL("../../../scripts/ensure-pnpm-build-deps.cjs", import.meta.url),
    "utf8",
  );
  const packageJson = JSON.parse(
    await readFile(new URL("../../../package.json", import.meta.url), "utf8"),
  ) as { engines?: { node?: string }; scripts?: Record<string, string> };
  const workspaceConfig = await readFile(new URL("../../../pnpm-workspace.yaml", import.meta.url), "utf8");
  const nodeVersion = (await readFile(new URL("../../../.node-version", import.meta.url), "utf8")).trim();
  const lockfile = await readFile(new URL("../../../pnpm-lock.yaml", import.meta.url), "utf8");
  const viteSource = await readFile(
    new URL("../../simix/vite.config.ts", import.meta.url),
    "utf8",
  );
  const deployScript = await readFile(new URL("../../../deploy.sh", import.meta.url), "utf8");

  assert.match(startupSource, /"dist\/index\.cjs"/);
  assert.match(startupSource, /"public\/index\.html"/);
  assert.match(startupSource, /getUnsupportedNodeMessage/);
  assert.match(startupSource, /Exécutez « npm run build » pendant le déploiement/);
  assert.doesNotMatch(startupSource, /execSync|needsBuild|ensure-pnpm-build-deps|vite build|pnpm install/);
  assert.equal(packageJson.engines?.node, ">=20.19.0 <21 || >=22.12.0");
  assert.equal(nodeVersion, "22.18.0");
  assert.match(workspaceConfig, /'@babel\/core': '>=7\.29\.6 <8'/);
  assert.match(lockfile, /'@babel\/core@7\./);
  assert.doesNotMatch(lockfile, /'@babel\/core@8\./);
  assert.match(packageJson.scripts?.prebuild ?? "", /ensure-pnpm-build-deps\.cjs/);
  assert.match(packageJson.scripts?.build ?? "", /artifacts\/api-server\/build\.mjs/);
  assert.match(viteSource, /outDir:\s*path\.resolve\(import\.meta\.dirname,\s*"\.\.",\s*"\.\.",\s*"public"\)/);
  assert.match(deployScript, /npm run build/);
  assert.doesNotMatch(deployScript, /pnpm run build/);
  assert.match(helperSource, /corepack/);
  assert.match(helperSource, /"--prod=false"/);
  assert.match(helperSource, /npm exec/);
});

test("Node version gate accepts supported Vite releases and rejects Node 21", () => {
  assert.equal(getUnsupportedNodeMessage("20.19.0"), null);
  assert.equal(getUnsupportedNodeMessage("20.20.0"), null);
  assert.notEqual(getUnsupportedNodeMessage("21.7.3"), null);
  assert.notEqual(getUnsupportedNodeMessage("22.11.0"), null);
  assert.equal(getUnsupportedNodeMessage("22.12.0"), null);
  assert.equal(getUnsupportedNodeMessage("22.18.0"), null);
  assert.equal(getUnsupportedNodeMessage("23.0.0"), null);
});
