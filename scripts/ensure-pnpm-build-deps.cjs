"use strict";

const { execFileSync } = require("node:child_process");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const { getUnsupportedNodeMessage } = require("./check-node-version.cjs");
const packageJson = require(path.join(root, "package.json"));
const userAgent = process.env.npm_config_user_agent ?? "";
const execPath = process.env.npm_execpath ?? "";
const isPnpm = userAgent.startsWith("pnpm/") || /(?:^|[/\\])pnpm(?:\.cjs)?$/.test(execPath);

const unsupportedNodeMessage = getUnsupportedNodeMessage();
if (unsupportedNodeMessage) {
  throw new Error(unsupportedNodeMessage);
}

if (isPnpm) {
  process.exit(0);
}

console.log("[prebuild] Installing all pnpm workspace dependencies for the hosting build...");
const packageManagerMatch = /^pnpm@(.+)$/.exec(packageJson.packageManager ?? "");
if (!packageManagerMatch) {
  throw new Error("package.json must pin pnpm through the packageManager field.");
}

const installArgs = ["install", "--frozen-lockfile", "--prod=false"];
let useNpmExec = false;
try {
  execFileSync("corepack", ["pnpm", "--version"], { cwd: root, stdio: "inherit" });
} catch (error) {
  if (error.code !== "ENOENT" && error.status !== 1) throw error;
  useNpmExec = true;
}

if (useNpmExec) {
  const pinnedPnpm = `pnpm@${packageManagerMatch[1]}`;
  console.warn(`[prebuild] Corepack is unavailable; using npm exec with ${pinnedPnpm}.`);
  execFileSync(
    "npm",
    ["exec", "--yes", "--package", pinnedPnpm, "--", "pnpm", ...installArgs],
    { cwd: root, stdio: "inherit" },
  );
} else {
  execFileSync("corepack", ["pnpm", ...installArgs], { cwd: root, stdio: "inherit" });
}
