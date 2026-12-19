"use strict";

const { execFileSync } = require("node:child_process");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const userAgent = process.env.npm_config_user_agent ?? "";
const execPath = process.env.npm_execpath ?? "";
const isPnpm = userAgent.startsWith("pnpm/") || /(?:^|[/\\])pnpm(?:\.cjs)?$/.test(execPath);

if (isPnpm) {
  process.exit(0);
}

console.log("[prebuild] Installing all pnpm workspace dependencies for the hosting build...");
execFileSync(
  "corepack",
  ["pnpm", "install", "--frozen-lockfile", "--prod=false"],
  { cwd: root, stdio: "inherit" },
);
