"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT_DIR = path.resolve(__dirname, "..");
const RELEASE_DIR = path.join(ROOT_DIR, "release");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
const version = String(pkg.version || "2.0.0").replace(/^v/i, "");

const LITE_FILES = [
  "package.json",
  "sync.cjs",
  "server.cjs",
  "updater.cjs",
  "template.html",
  "prices.json",
  "config.example.json",
  "README.md",
  "llms.txt",
  "LICENSE",
  ".gitignore",
  "launch.vbs",
  "刷新并打开看板.bat",
  "刷新并打开看板.vbs",
  "sync-silent.vbs",
  "assets/app.svg",
  "assets/app.png",
  "assets/app.ico",
  "launcher/AIUsageDashboard.cs",
  "scanners/README.md",
  "scripts/pack-release.cjs",
  "scripts/build-exe.ps1",
  "test/sync.test.cjs",
];

const APP_FILES = [
  "package.json",
  "sync.cjs",
  "server.cjs",
  "updater.cjs",
  "template.html",
  "prices.json",
  "config.example.json",
  "assets/app.svg",
  "assets/app.png",
  "assets/app.ico",
  "scanners/README.md",
];

function zipFolder(sourceFolder, zipPath) {
  fs.rmSync(zipPath, { force: true });
  const ps = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      `Compress-Archive -Path '${sourceFolder.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -CompressionLevel Optimal -Force`,
    ],
    { encoding: "utf8", windowsHide: true, timeout: 180000 }
  );
  if (ps.status !== 0) throw new Error(ps.stderr || ps.stdout || "Compress-Archive failed");
  return fs.statSync(zipPath).size;
}

function copyList(list, targetDir) {
  let count = 0;
  for (const rel of list) {
    const src = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    count++;
  }
  return count;
}

function main() {
  const skipWin64 = process.argv.includes("--lite-only");
  fs.mkdirSync(RELEASE_DIR, { recursive: true });

  // 1. Build lightweight update/source bundle (used by in-app China mirror updater)
  const liteStageRoot = path.join(RELEASE_DIR, ".stage-lite");
  const liteStage = path.join(liteStageRoot, `ai-usage-v${version}`);
  fs.rmSync(liteStageRoot, { recursive: true, force: true });
  fs.mkdirSync(liteStage, { recursive: true });
  const liteCount = copyList(LITE_FILES, liteStage);
  const liteZip = path.join(RELEASE_DIR, `ai-usage-v${version}-lite.zip`);
  const liteBytes = zipFolder(liteStage, liteZip);
  fs.rmSync(liteStageRoot, { recursive: true, force: true });

  const out = {
    ok: true,
    version,
    lite: { zipPath: liteZip, bytes: liteBytes, files: liteCount },
  };

  // 2. Build self-contained Windows 64-bit portable software product bundle (zero Node install required!)
  if (!skipWin64) {
    const exePath = path.join(ROOT_DIR, "AIUsageDashboard.exe");
    if (!fs.existsSync(exePath)) {
      const b = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(ROOT_DIR, "scripts", "build-exe.ps1")],
        { encoding: "utf8", windowsHide: true, timeout: 60000 }
      );
      if (b.status !== 0) throw new Error("Failed to build AIUsageDashboard.exe: " + (b.stderr || b.stdout));
    }

    const winStageRoot = path.join(RELEASE_DIR, ".stage-win64");
    const winStage = path.join(winStageRoot, `AIUsageDashboard_v${version}_win64`);
    fs.rmSync(winStageRoot, { recursive: true, force: true });
    fs.mkdirSync(path.join(winStage, "app"), { recursive: true });
    fs.mkdirSync(path.join(winStage, "runtime"), { recursive: true });

    fs.copyFileSync(exePath, path.join(winStage, "AIUsageDashboard.exe"));
    fs.copyFileSync(process.execPath, path.join(winStage, "runtime", "node.exe"));
    if (fs.existsSync(path.join(ROOT_DIR, "LICENSE"))) {
      fs.copyFileSync(path.join(ROOT_DIR, "LICENSE"), path.join(winStage, "LICENSE"));
    }
    const appCount = copyList(APP_FILES, path.join(winStage, "app"));

    const readmeTxt = [
      `AI Usage Dashboard v${version} (Windows 64-bit 独立便携版)`,
      `========================================================`,
      ``,
      `开发者 / 版权归属：Yaoguang-Lili`,
      `开源协议：MIT License`,
      `项目主页：https://github.com/Yaoguang-Lili/ai-usage-dashboard`,
      ``,
      `【使用方式（开箱即用，无需安装 Node.js）】`,
      `1. 将本压缩包完整解压到任意本地文件夹（请勿在压缩包预览窗口内直接双击）。`,
      `2. 双击 AIUsageDashboard.exe 即可自动扫描本机 AI 编程工具日志，并以独立桌面应用窗口打开。`,
      `3. 你的历史归档（data/archive.json）、配置（config.json）与自定义扫描器（scanners/）`,
      `   均保存在本软件同级目录，完全离线本地保存，卸载任何 AI 软件都不丢历史账单。`,
      `4. 后续有新版本时，直接在软件右上角点击「更新」即可通过国内镜像秒速升级。`,
      ``,
      `Copyright (c) 2026 Yaoguang-Lili. All rights reserved under the MIT License.`,
      ``,
    ].join("\r\n");
    fs.writeFileSync(path.join(winStage, "README.txt"), readmeTxt, "utf8");

    const winZip = path.join(RELEASE_DIR, `AIUsageDashboard_v${version}_win64.zip`);
    const winBytes = zipFolder(winStage, winZip);
    fs.rmSync(winStageRoot, { recursive: true, force: true });

    out.win64 = {
      zipPath: winZip,
      bytes: winBytes,
      sizeMB: Number((winBytes / 1024 / 1024).toFixed(2)),
      appFiles: appCount,
      bundledNode: process.version,
    };
  }

  console.log(JSON.stringify(out, null, 2));
}

main();
