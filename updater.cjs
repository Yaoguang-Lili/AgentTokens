"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const APP_DIR = __dirname;
const USER_DIR = process.env.AI_USAGE_HOME ? path.resolve(process.env.AI_USAGE_HOME) : APP_DIR;
const ROOT_DIR = APP_DIR;
const PKG_PATH = path.join(APP_DIR, "package.json");
const CONFIG_PATH = path.join(USER_DIR, "config.json");
const BACKUPS_DIR = path.join(USER_DIR, "backups");
const TMP_DIR = path.join(USER_DIR, "data", ".tmp", "update");

const DEFAULT_MIRRORS = [
  { id: "gh-proxy", name: "gh-proxy.com", prefix: "https://gh-proxy.com/" },
  { id: "ghfast", name: "ghfast.top", prefix: "https://ghfast.top/" },
  { id: "ghproxy-net", name: "ghproxy.net", prefix: "https://ghproxy.net/" },
];

// 更新时允许覆盖的程序文件白名单（绝不触碰 data/、config.json、backups/、自定义 scanners/*.cjs）
const UPDATABLE_FILES = [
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
  "assets/app.svg",
  "assets/app.png",
  "assets/app.ico",
  "LICENSE",
  "llms.txt",
  "scanners/README.md",
  "scripts/pack-release.cjs",
  "test/sync.test.cjs",
];

function readJsonSafe(p, fb = null) {
  try {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
  } catch {}
  return fb;
}

function getCurrentVersion() {
  const pkg = readJsonSafe(PKG_PATH, {});
  return String(pkg?.version || "1.0.0").replace(/^v/i, "");
}

function getUpdaterConfig() {
  const cfg = readJsonSafe(CONFIG_PATH, {}) || {};
  const u = cfg.updater && typeof cfg.updater === "object" ? cfg.updater : {};
  const mirrors = Array.isArray(u.mirrors) && u.mirrors.length ? u.mirrors : DEFAULT_MIRRORS;
  return {
    repo: String(u.repo || "").trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/+|\/+$/g, ""),
    mirrorMode: String(u.mirrorMode || "auto"),
    customMirror: String(u.customMirror || "").trim(),
    mirrors,
  };
}

function saveUpdaterConfig(patch) {
  const cfg = readJsonSafe(CONFIG_PATH, {}) || {};
  const cur = getUpdaterConfig();
  cfg.updater = {
    repo: patch.repo !== undefined ? String(patch.repo).trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "") : cur.repo,
    mirrorMode: patch.mirrorMode !== undefined ? String(patch.mirrorMode) : cur.mirrorMode,
    customMirror: patch.customMirror !== undefined ? String(patch.customMirror).trim() : cur.customMirror,
    mirrors: cur.mirrors,
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return cfg.updater;
}

function compareSemver(a, b) {
  const pa = String(a || "0").replace(/^v/i, "").split("-")[0].split(".").map((n) => Number(n) || 0);
  const pb = String(b || "0").replace(/^v/i, "").split("-")[0].split(".").map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function normalizeMirrorPrefix(prefix) {
  const p = String(prefix || "").trim();
  if (!p) return "";
  return p.endsWith("/") ? p : p + "/";
}

function buildMirrorUrls(rawUrl, ucfg) {
  const urls = [];
  const mode = ucfg.mirrorMode || "auto";
  const custom = normalizeMirrorPrefix(ucfg.customMirror);
  const presets = (ucfg.mirrors || DEFAULT_MIRRORS).map((m) => ({
    id: m.id,
    label: m.name || m.id,
    url: normalizeMirrorPrefix(m.prefix) + rawUrl,
  }));

  if (mode === "direct") {
    urls.push({ id: "direct", label: "GitHub 直连", url: rawUrl });
    return urls;
  }
  if (mode === "custom" && custom) {
    urls.push({ id: "custom", label: "自定义镜像", url: custom + rawUrl });
    urls.push({ id: "direct", label: "GitHub 直连", url: rawUrl });
    return urls;
  }
  const exact = presets.find((m) => m.id === mode);
  if (exact) {
    urls.push(exact);
    for (const m of presets) if (m.id !== exact.id) urls.push(m);
    urls.push({ id: "direct", label: "GitHub 直连", url: rawUrl });
    return urls;
  }
  // auto: 国内优先尝试自定义镜像 -> 公益镜像 -> 直连
  if (custom) urls.push({ id: "custom", label: "自定义镜像", url: custom + rawUrl });
  for (const m of presets) urls.push(m);
  urls.push({ id: "direct", label: "GitHub 直连", url: rawUrl });
  return urls;
}

async function fetchJsonWithFallback(candidates, timeoutMs = 8000) {
  const errors = [];
  for (const c of candidates) {
    try {
      const res = await fetch(c.url, {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "ai-usage-dashboard/" + getCurrentVersion(),
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return { data, via: c.label, url: c.url };
    } catch (err) {
      errors.push(`${c.label}: ${err.message}`);
    }
  }
  throw new Error("所有通道均不可用（" + errors.join("；") + "）");
}

async function checkForUpdate(overrideCfg = {}) {
  const ucfg = { ...getUpdaterConfig(), ...overrideCfg };
  const currentVersion = getCurrentVersion();
  if (!ucfg.repo || !/^[^/\s]+\/[^/\s]+$/.test(ucfg.repo)) {
    return {
      configured: false,
      currentVersion,
      hasUpdate: false,
      message: "尚未配置 GitHub 仓库（格式：用户名/仓库名），请先在下方填写后保存。",
    };
  }

  const apiUrl = `https://api.github.com/repos/${ucfg.repo}/releases/latest`;
  const rawPkgUrl = `https://raw.githubusercontent.com/${ucfg.repo}/main/package.json`;

  // 优先查 GitHub Releases API（直连 + 镜像），若无 Release 或 API 限流，再回退读取 main/package.json
  const apiCandidates = ucfg.mirrorMode === "direct"
    ? [{ id: "direct", label: "GitHub API", url: apiUrl }]
    : [
        { id: "direct", label: "GitHub API", url: apiUrl },
        ...buildMirrorUrls(rawPkgUrl, ucfg).map((x) => ({ ...x, isRawPkg: true })),
      ];

  let release = null;
  let via = "";
  const errors = [];
  for (const c of apiCandidates) {
    try {
      const res = await fetch(c.url, {
        headers: {
          Accept: c.isRawPkg ? "application/json" : "application/vnd.github+json",
          "User-Agent": "ai-usage-dashboard/" + currentVersion,
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (c.isRawPkg && data && data.version) {
        const ver = String(data.version).replace(/^v/i, "");
        release = {
          tagName: "v" + ver,
          version: ver,
          name: `v${ver} (main 分支)`,
          notes: "通过镜像读取仓库最新 package.json",
          publishedAt: "",
          htmlUrl: `https://github.com/${ucfg.repo}`,
          downloadUrl: `https://github.com/${ucfg.repo}/archive/refs/heads/main.zip`,
        };
        via = c.label;
        break;
      } else if (data && data.tag_name) {
        const ver = String(data.tag_name).replace(/^v/i, "");
        const zipAsset = Array.isArray(data.assets)
          ? (data.assets.find((a) => a && typeof a.browser_download_url === "string" && /-lite\.zip$/i.test(a.name || "")) || data.assets.find((a) => a && typeof a.browser_download_url === "string" && /\.zip$/i.test(a.name || "")))
          : null;
        release = {
          tagName: data.tag_name,
          version: ver,
          name: data.name || data.tag_name,
          notes: String(data.body || "").slice(0, 1200),
          publishedAt: data.published_at || "",
          htmlUrl: data.html_url || `https://github.com/${ucfg.repo}/releases`,
          downloadUrl: zipAsset ? zipAsset.browser_download_url : `https://github.com/${ucfg.repo}/archive/refs/tags/${data.tag_name}.zip`,
        };
        via = c.label;
        break;
      }
    } catch (err) {
      errors.push(`${c.label}: ${err.message}`);
    }
  }

  if (!release) {
    throw new Error("检查更新失败：" + errors.join("；"));
  }

  const hasUpdate = compareSemver(release.version, currentVersion) > 0;
  return {
    configured: true,
    repo: ucfg.repo,
    currentVersion,
    latestVersion: release.version,
    tagName: release.tagName,
    releaseName: release.name,
    notes: release.notes,
    publishedAt: release.publishedAt,
    htmlUrl: release.htmlUrl,
    downloadUrl: release.downloadUrl,
    hasUpdate,
    via,
    message: hasUpdate
      ? `发现新版本 v${release.version}（当前 v${currentVersion}，经 ${via} 获取）`
      : `当前已是最新版本 v${currentVersion}（经 ${via} 校验）`,
  };
}

function findExtractedRoot(extractDir) {
  if (fs.existsSync(path.join(extractDir, "sync.cjs"))) return extractDir;
  if (fs.existsSync(path.join(extractDir, "app", "sync.cjs"))) return path.join(extractDir, "app");
  for (const ent of fs.readdirSync(extractDir, { withFileTypes: true })) {
    if (ent.isDirectory()) {
      const sub = path.join(extractDir, ent.name);
      if (fs.existsSync(path.join(sub, "sync.cjs"))) return sub;
      if (fs.existsSync(path.join(sub, "app", "sync.cjs"))) return path.join(sub, "app");
    }
  }
  return null;
}

async function applyUpdate(overrideCfg = {}) {
  const info = await checkForUpdate(overrideCfg);
  if (!info.configured) throw new Error(info.message);
  if (!info.downloadUrl) throw new Error("未找到可下载的更新压缩包地址");

  const ucfg = { ...getUpdaterConfig(), ...overrideCfg };
  const candidates = buildMirrorUrls(info.downloadUrl, ucfg);

  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const zipPath = path.join(TMP_DIR, "release.zip");

  let downloadedVia = "";
  const errors = [];
  for (const c of candidates) {
    try {
      const res = await fetch(c.url, {
        headers: { "User-Agent": "ai-usage-dashboard/" + info.currentVersion },
        redirect: "follow",
        signal: AbortSignal.timeout(45000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 1024 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
        throw new Error("返回内容不是有效 ZIP 包");
      }
      fs.writeFileSync(zipPath, buf);
      downloadedVia = c.label;
      break;
    } catch (err) {
      errors.push(`${c.label}: ${err.message}`);
    }
  }
  if (!downloadedVia) {
    throw new Error("下载更新包失败：" + errors.join("；"));
  }

  const extractDir = path.join(TMP_DIR, "extracted");
  fs.mkdirSync(extractDir, { recursive: true });
  const psRes = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`],
    { encoding: "utf8", windowsHide: true, timeout: 30000 }
  );
  if (psRes.status !== 0) {
    throw new Error("解压更新包失败：" + (psRes.stderr || psRes.stdout || psRes.status));
  }

  const srcRoot = findExtractedRoot(extractDir);
  if (!srcRoot) {
    throw new Error("更新包结构异常（未找到 sync.cjs），已中止覆盖");
  }

  // 备份当前程序文件（绝不触碰 data/archive.json 和 config.json）
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const bakDir = path.join(BACKUPS_DIR, `pre-update-v${info.currentVersion}-${stamp}`);
  fs.mkdirSync(bakDir, { recursive: true });
  const updatedFiles = [];

  for (const rel of UPDATABLE_FILES) {
    const src = path.join(srcRoot, rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(ROOT_DIR, rel);
    if (fs.existsSync(dst)) {
      const bakDst = path.join(bakDir, rel);
      fs.mkdirSync(path.dirname(bakDst), { recursive: true });
      fs.copyFileSync(dst, bakDst);
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    updatedFiles.push(rel);
  }

  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}

  // 更新后自动执行一次同步，刷新 dashboard.html
  const syncRes = spawnSync(process.execPath, [path.join(ROOT_DIR, "sync.cjs")], {
    cwd: USER_DIR,
    env: { ...process.env, AI_USAGE_HOME: USER_DIR },
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
  });

  return {
    ok: true,
    fromVersion: info.currentVersion,
    toVersion: info.latestVersion,
    downloadedVia,
    backupDir: bakDir,
    updatedFiles,
    syncOk: syncRes.status === 0,
  };
}

module.exports = {
  DEFAULT_MIRRORS,
  getCurrentVersion,
  getUpdaterConfig,
  saveUpdaterConfig,
  compareSemver,
  buildMirrorUrls,
  checkForUpdate,
  applyUpdate,
};

if (require.main === module) {
  (async () => {
    if (process.argv.includes("--apply")) {
      console.log(JSON.stringify(await applyUpdate(), null, 2));
    } else {
      console.log(JSON.stringify(await checkForUpdate(), null, 2));
    }
  })().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
