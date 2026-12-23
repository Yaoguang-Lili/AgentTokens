#!/usr/bin/env node
"use strict";

const path = require("node:path");
const { spawnSync } = require("node:child_process");

const args = process.argv.slice(2);
const root = __dirname;

if (args.includes("-h") || args.includes("--help")) {
  console.log(
    [
      "AgentTokens — Local-first multi-agent AI token & cost analytics dashboard",
      "",
      "Usage:",
      "  npx agenttokens            Launch local dashboard server and open browser",
      "  npx agenttokens --no-open  Start local server without opening browser",
      "  npx agenttokens sync       Run incremental sync once and print summary JSON",
      "  npx agenttokens sync --full  Run full rescan across all detected AI tools",
      "",
      "Docs: https://github.com/Yaoguang-Lili/AgentTokens",
    ].join("\n")
  );
  process.exit(0);
}

if (args[0] === "sync") {
  const res = spawnSync(process.execPath, [path.join(root, "sync.cjs"), ...args.slice(1)], {
    stdio: "inherit",
    env: process.env,
  });
  process.exit(res.status ?? 0);
}

const serverArgs = [path.join(root, "server.cjs")];
if (!args.includes("--no-open") && !args.includes("--open")) {
  serverArgs.push("--open");
}
for (const a of args) {
  if (a !== "--no-open") serverArgs.push(a);
}

const res = spawnSync(process.execPath, serverArgs, {
  stdio: "inherit",
  env: process.env,
});
process.exit(res.status ?? 0);
