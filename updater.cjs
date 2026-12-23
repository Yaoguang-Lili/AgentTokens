"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");

const APP_DIR = __dirname;
const USER_DIR = process.env.AI_USAGE_HOME ? path.resolve(process.env.AI_USAGE_HOME) : APP_DIR;
const ROOT_DIR = APP_DIR;
const PKG_PATH = path.join(APP_DIR, "package.json");
const CONFIG_PATH = path.join(USER_DIR, "config.json");
const BACKUPS_DIR = path.join(USER_DIR, "backups");
const TMP_DIR = path.join(USER_DIR, "data", ".tmp", "update");

const OFFICIAL_REPO = "Yaoguang-Lili/AgentTokens";

const DEFAULT_MIRRORS = [
  { id: "gh-proxy", name: "gh-proxy.com", prefix: "https://gh-proxy.com/" },
  { id: "ghfast", name: "ghfast.top", prefix: "https://ghfast.top/" },
  { id: "ghproxy-net", name: "ghproxy.net", prefix: "https://ghproxy.net/" },
];

// 更新时允许覆盖的程序文件白名单（绝不触碰 data/、config.json、user-prices.json、backups/、自定义 scanners/*.cjs）
const UPDATABLE_FILES = [
  "package.json",
  "cli.cjs",
  "sync.cjs",
  "server.cjs",
  "updater.cjs",
  "template.html",
  "prices.json",
  "config.example.json",
  "AGENTS.md",
  "PROJECT_STATE.md",
  "CLAUDE.md",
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

function saveTextAtomic(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, p);
}

function isDirWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.upd-probe-${process.pid}.tmp`);
    fs.writeFileSync(probe, "1");
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex").toLowerCase();
}

function normalizeRepoSlug(raw) {
  return String(raw || "")
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
}

function getCurrentVersion() {
  const pkg = readJsonSafe(PKG_PATH, {});
  return String(pkg?.version || "1.0.0").replace(/^v/i, "");
}

function getUpdaterConfig() {
  const cfg = readJsonSafe(CONFIG_PATH, {}) || {};
  const u = cfg.updater && typeof cfg.updater === "object" ? cfg.updater : {};
  const mirrors = Array.isArray(u.mirrors) && u.mirrors.length ? u.mirrors : DEFAULT_MIRRORS;
  const allowCustomRepo = u.allowCustomRepo === true;
  const configuredRepo = normalizeRepoSlug(u.repo);
  const repo = allowCustomRepo && configuredRepo ? configuredRepo : configuredRepo || OFFICIAL_REPO;
  return {
    repo: allowCustomRepo ? repo : OFFICIAL_REPO,
    allowCustomRepo,
    mirrorMode: String(u.mirrorMode || "auto"),
    customMirror: String(u.customMirror || "").trim(),
    mirrors,
  };
}

// HTTP 调用默认锁定官方仓库（防跨站或误改恶仓 RCE），仅本地手动在 config.json 设 allowCustomRepo: true 时允许改 repo
function saveUpdaterConfig(patch, opts = {}) {
  const cfg = readJsonSafe(CONFIG_PATH, {}) || {};
  const cur = getUpdaterConfig();
  const canChangeRepo = cur.allowCustomRepo || opts.allowRepoOverride === true;
  const nextRepo =
    canChangeRepo && patch.repo !== undefined
      ? normalizeRepoSlug(patch.repo) || OFFICIAL_REPO
      : cur.repo || OFFICIAL_REPO;

  cfg.updater = {
    ...(cfg.updater && typeof cfg.updater === "object" ? cfg.updater : {}),
    repo: nextRepo,
    mirrorMode: patch.mirrorMode !== undefined ? String(patch.mirrorMode) : cur.mirrorMode,
    customMirror: patch.customMirror !== undefined ? String(patch.customMirror).trim() : cur.customMirror,
    mirrors: cur.mirrors,
  };
  saveTextAtomic(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n");
  return getUpdaterConfig();
}

function compareSemver(a, b) {
  const pa = String(a || "0")
    .replace(/^v/i, "")
    .split("-")[0]
    .split(".")
    .map((n) => Number(n) || 0);
  const pb = String(b || "0")
    .replace(/^v/i, "")
    .split("-")[0]
    .split(".")
    .map((n) => Number(n) || 0);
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
  if (custom) urls.push({ id: "custom", label: "自定义镜像", url: custom + rawUrl });
  for (const m of presets) urls.push(m);
  urls.push({ id: "direct", label: "GitHub 直连", url: rawUrl });
  return urls;
}

function parseSha256Sums(text) {
  const map = new Map();
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = line.trim().match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (m) {
      map.set(path.basename(m[2].trim()).toLowerCase(), m[1].toLowerCase());
    }
  }
  return map;
}

async function fetchSha256ForAsset(sumsUrl, assetFileName, ucfg, currentVersion) {
  if (!sumsUrl || !assetFileName) return null;
  const candidates = buildMirrorUrls(sumsUrl, ucfg);
  const fetchImpl = ucfg._fetchImpl || fetch;
  for (const c of candidates) {
    try {
      const res = await fetchImpl(c.url, {
        headers: { "User-Agent": "agenttokens/" + currentVersion },
        redirect: "follow",
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const txt = await res.text();
      const map = parseSha256Sums(txt);
      const hit = map.get(assetFileName.toLowerCase());
      if (hit) return hit;
    } catch {}
  }
  return null;
}

async function checkForUpdate(overrideCfg = {}) {
  const baseCfg = getUpdaterConfig();
  const safeOverride = { ...overrideCfg };
  if (!baseCfg.allowCustomRepo && overrideCfg._trustedLocal !== true) {
    delete safeOverride.repo;
  }
  const ucfg = { ...baseCfg, ...safeOverride };
  const fetchImpl = ucfg._fetchImpl || fetch;
  const currentVersion = getCurrentVersion();
  if (!ucfg.repo || !/^[^/\s]+\/[^/\s]+$/.test(ucfg.repo)) {
    return {
      configured: false,
      currentVersion,
      hasUpdate: false,
      message: "尚未配置有效的 GitHub 仓库（格式：用户名/仓库名）。",
    };
  }

  const apiUrl = `https://api.github.com/repos/${ucfg.repo}/releases/latest`;
  const rawPkgUrl = `https://raw.githubusercontent.com/${ucfg.repo}/main/package.json`;

  const apiCandidates =
    ucfg.mirrorMode === "direct"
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
      const res = await fetchImpl(c.url, {
        headers: {
          Accept: c.isRawPkg ? "application/json" : "application/vnd.github+json",
          "User-Agent": "agenttokens/" + currentVersion,
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (c.isRawPkg && data && data.version) {
        const ver = String(data.version).replace(/^v/i, "");
        const assetName = `agenttokens-v${ver}-lite.zip`;
        // 回退读取版本号后，依然严格锁定不可变的正式 Release Tag 资产包（绝不拉取未发版的 main.zip）
        release = {
          tagName: "v" + ver,
          version: ver,
          name: `v${ver}`,
          notes: "通过加速镜像读取最新正式版本号",
          publishedAt: "",
          htmlUrl: `https://github.com/${ucfg.repo}/releases/tag/v${ver}`,
          assetName,
          downloadUrl: `https://github.com/${ucfg.repo}/releases/download/v${ver}/${assetName}`,
          sumsUrl: `https://github.com/${ucfg.repo}/releases/download/v${ver}/SHA256SUMS.txt`,
        };
        via = c.label;
        break;
      } else if (data && data.tag_name) {
        const ver = String(data.tag_name).replace(/^v/i, "");
        const assets = Array.isArray(data.assets) ? data.assets : [];
        const zipAsset =
          assets.find((a) => a && typeof a.browser_download_url === "string" && /-lite\.zip$/i.test(a.name || "")) ||
          assets.find((a) => a && typeof a.browser_download_url === "string" && /\.zip$/i.test(a.name || ""));
        const sumsAsset = assets.find((a) => a && typeof a.browser_download_url === "string" && /^SHA256SUMS\.txt$/i.test(a.name || ""));
        const assetName = zipAsset ? zipAsset.name : `${data.tag_name}.zip`;
        release = {
          tagName: data.tag_name,
          version: ver,
          name: data.name || data.tag_name,
          notes: String(data.body || "").slice(0, 1200),
          publishedAt: data.published_at || "",
          htmlUrl: data.html_url || `https://github.com/${ucfg.repo}/releases`,
          assetName,
          downloadUrl: zipAsset ? zipAsset.browser_download_url : `https://github.com/${ucfg.repo}/archive/refs/tags/${data.tag_name}.zip`,
          sumsUrl: sumsAsset ? sumsAsset.browser_download_url : "",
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
    assetName: release.assetName,
    downloadUrl: release.downloadUrl,
    sumsUrl: release.sumsUrl,
    appDirWritable: isDirWritable(ROOT_DIR),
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

function validateStagedBundle(srcRoot) {
  const required = ["package.json", "sync.cjs", "server.cjs", "template.html"];
  for (const r of required) {
    if (!fs.existsSync(path.join(srcRoot, r))) {
      throw new Error(`更新包缺少核心文件 ${r}，已中止覆盖`);
    }
  }
  const pkg = readJsonSafe(path.join(srcRoot, "package.json"), null);
  if (!pkg || typeof pkg.version !== "string") {
    throw new Error("更新包 package.json 损坏，已中止覆盖");
  }
  const tpl = fs.readFileSync(path.join(srcRoot, "template.html"), "utf8");
  if (tpl.split("__USAGE_DATA_JSON__").length !== 2 || (tpl.match(/<\/script>/gi) || []).length !== 1) {
    throw new Error("更新包 template.html 结构不变量校验未通过，已中止覆盖");
  }
}

async function applyUpdate(overrideCfg = {}) {
  const targetDir = overrideCfg._targetRootDir || ROOT_DIR;
  if (!isDirWritable(targetDir)) {
    const err = new Error("当前程序位于只读系统目录，为防止权限中断损坏程序，请前往 GitHub Releases 下载最新完整便携包解压升级。");
    err.code = "ERR_READONLY_APPDIR";
    throw err;
  }

  const info = overrideCfg._prefetchedInfo || (await checkForUpdate(overrideCfg));
  if (!info.configured) throw new Error(info.message);
  if (!info.downloadUrl) throw new Error("未找到可下载的更新压缩包地址");

  const baseCfg = getUpdaterConfig();
  const safeOverride = { ...overrideCfg };
  if (!baseCfg.allowCustomRepo && overrideCfg._trustedLocal !== true) delete safeOverride.repo;
  const ucfg = { ...baseCfg, ...safeOverride };
  const fetchImpl = ucfg._fetchImpl || fetch;

  const expectedSha256 =
    (overrideCfg.expectedSha256 && String(overrideCfg.expectedSha256).toLowerCase()) ||
    (await fetchSha256ForAsset(info.sumsUrl, info.assetName, ucfg, info.currentVersion));

  const candidates = buildMirrorUrls(info.downloadUrl, ucfg);

  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const zipPath = path.join(TMP_DIR, "release.zip");

  let downloadedVia = "";
  let actualSha256 = "";
  const errors = [];
  for (const c of candidates) {
    try {
      const res = await fetchImpl(c.url, {
        headers: { "User-Agent": "agenttokens/" + info.currentVersion },
        redirect: "follow",
        signal: AbortSignal.timeout(45000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 256 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
        throw new Error("返回内容不是有效 ZIP 包");
      }
      const digest = sha256Hex(buf);
      if (expectedSha256 && digest !== expectedSha256) {
        throw new Error(`SHA-256 完整性校验失败（期望 ${expectedSha256.slice(0, 12)}...，实际 ${digest.slice(0, 12)}...）`);
      }
      fs.writeFileSync(zipPath, buf);
      downloadedVia = c.label;
      actualSha256 = digest;
      break;
    } catch (err) {
      errors.push(`${c.label}: ${err.message}`);
    }
  }
  if (!downloadedVia) {
    throw new Error("下载或校验更新包失败：" + errors.join("；"));
  }

  const extractDir = path.join(TMP_DIR, "extracted");
  fs.mkdirSync(extractDir, { recursive: true });
  const psRes = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
    ],
    { encoding: "utf8", windowsHide: true, timeout: 30000 }
  );
  if (psRes.status !== 0) {
    throw new Error("解压更新包失败：" + (psRes.stderr || psRes.stdout || psRes.status));
  }

  const srcRoot = findExtractedRoot(extractDir);
  if (!srcRoot) {
    throw new Error("更新包结构异常（未找到 sync.cjs），已中止覆盖");
  }
  validateStagedBundle(srcRoot);

  // 1. 先完整备份所有待变更的目标文件到 backups/
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const bakDir = path.join(BACKUPS_DIR, `pre-update-v${info.currentVersion}-${stamp}`);
  fs.mkdirSync(bakDir, { recursive: true });

  const plan = [];
  for (const rel of UPDATABLE_FILES) {
    const src = path.join(srcRoot, rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(targetDir, rel);
    const hadOriginal = fs.existsSync(dst);
    const bakDst = path.join(bakDir, rel);
    if (hadOriginal) {
      fs.mkdirSync(path.dirname(bakDst), { recursive: true });
      fs.copyFileSync(dst, bakDst);
    }
    plan.push({ rel, src, dst, bakDst, hadOriginal });
  }

  // 2. 事务级写入：任一文件覆盖失败则立即全量回滚已写文件，杜绝半新半旧损坏态
  const applied = [];
  try {
    for (const item of plan) {
      fs.mkdirSync(path.dirname(item.dst), { recursive: true });
      fs.copyFileSync(item.src, item.dst);
      applied.push(item);
    }
  } catch (writeErr) {
    for (const item of applied.reverse()) {
      try {
        if (item.hadOriginal && fs.existsSync(item.bakDst)) {
          fs.copyFileSync(item.bakDst, item.dst);
        } else {
          fs.rmSync(item.dst, { force: true });
        }
      } catch {}
    }
    throw new Error(`写入程序文件失败，已自动无损回滚至 v${info.currentVersion}（原因：${writeErr.message}）`);
  } finally {
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
  }

  let syncOk = true;
  if (!overrideCfg._skipPostSync) {
    const syncRes = spawnSync(process.execPath, [path.join(targetDir, "sync.cjs")], {
      cwd: USER_DIR,
      env: { ...process.env, AI_USAGE_HOME: USER_DIR },
      encoding: "utf8",
      windowsHide: true,
      timeout: 60000,
    });
    syncOk = syncRes.status === 0;
  }

  return {
    ok: true,
    fromVersion: info.currentVersion,
    toVersion: info.latestVersion,
    downloadedVia,
    sha256: actualSha256,
    sha256Verified: Boolean(expectedSha256),
    backupDir: bakDir,
    updatedFiles: applied.map((x) => x.rel),
    syncOk,
  };
}

module.exports = {
  OFFICIAL_REPO,
  DEFAULT_MIRRORS,
  getCurrentVersion,
  getUpdaterConfig,
  saveUpdaterConfig,
  compareSemver,
  buildMirrorUrls,
  parseSha256Sums,
  validateStagedBundle,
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
