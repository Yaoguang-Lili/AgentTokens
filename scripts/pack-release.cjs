"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT_DIR = path.resolve(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
const version = String(pkg.version || "1.0.0").replace(/^v/i, "");

const INCLUDE = [
  "package.json",
  "sync.cjs",
  "server.cjs",
  "updater.cjs",
  "template.html",
  "prices.json",
  "config.example.json",
  "README.md",
  ".gitignore",
  "刷新并打开看板.bat",
  "launch.vbs",
  "刷新并打开看板.vbs",
  "sync-silent.vbs",
  "scanners/README.md",
  "scripts/pack-release.cjs",
  "test/sync.test.cjs",
];

const releaseDir = path.join(ROOT_DIR, "release");
const stageDir = path.join(releaseDir, `ai-usage-v${version}`);
const zipPath = path.join(releaseDir, `ai-usage-v${version}.zip`);

fs.rmSync(stageDir, { recursive: true, force: true });
fs.rmSync(zipPath, { force: true });
fs.mkdirSync(stageDir, { recursive: true });

for (const rel of INCLUDE) {
  const src = path.join(ROOT_DIR, rel);
  if (!fs.existsSync(src)) continue;
  const dst = path.join(stageDir, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

const ps = spawnSync(
  "powershell.exe",
  [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    `Compress-Archive -Path '${stageDir.replace(/'/g, "''")}\*' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`,
  ],
  { encoding: "utf8", windowsHide: true, timeout: 30000 }
);

if (ps.status !== 0) {
  throw new Error("Compress-Archive failed: " + (ps.stderr || ps.stdout));
}

fs.rmSync(stageDir, { recursive: true, force: true });
const st = fs.statSync(zipPath);
console.log(JSON.stringify({ ok: true, version, zipPath, bytes: st.size, files: INCLUDE.length }, null, 2));
