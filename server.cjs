"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const updater = require("./updater.cjs");

const APP_DIR = __dirname;

function isWritableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-test-${process.pid}.tmp`);
    fs.writeFileSync(probe, "1");
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function resolveUserDir() {
  const explicit = process.env.AI_USAGE_HOME ? path.resolve(process.env.AI_USAGE_HOME) : APP_DIR;
  if (isWritableDir(explicit)) return explicit;
  const fallback = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "AgentTokens");
  try { fs.mkdirSync(fallback, { recursive: true }); } catch {}
  return fallback;
}

const USER_DIR = resolveUserDir();
const DATA_DIR = path.join(USER_DIR, "data");
const CONFIG_PATH = path.join(USER_DIR, "config.json");
const CONFIG_EXAMPLE_PATH = path.join(APP_DIR, "config.example.json");
const USER_PRICES_PATH = path.join(DATA_DIR, "user-prices.json");
const DASHBOARD_PATH = path.join(USER_DIR, "dashboard.html");
const PORT_FILE = path.join(DATA_DIR, ".server.port");
const LOG_FILE = path.join(DATA_DIR, "startup.log");
const LOG_PREV_FILE = path.join(DATA_DIR, "startup.log.1");
const SYNC_SCRIPT = path.join(APP_DIR, "sync.cjs");
const ASSETS_DIR = path.join(APP_DIR, "assets");
const PREFERRED_PORT = Number(process.env.AI_USAGE_PORT || 18765);
const IDLE_TIMEOUT_MS = Number(process.env.AI_USAGE_IDLE_TIMEOUT_MS || 5 * 60 * 1000);
const HOST = "127.0.0.1";

function logLine(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    try {
      if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 64 * 1024) {
        try { fs.rmSync(LOG_PREV_FILE, { force: true }); } catch {}
        fs.renameSync(LOG_FILE, LOG_PREV_FILE);
      }
    } catch {}
    fs.appendFileSync(LOG_FILE, line, "utf8");
  } catch {}
}

function sanitizeText(text) {
  let out = String(text || "");
  const home = os.homedir();
  if (home) out = out.split(home).join("C:\\Users\\<USER>");
  out = out.replace(/([A-Za-z]:\\Users\\)[^\\\s"']+/gi, "$1<USER>");
  out = out.replace(/(\/Users\/|\/home\/)[^\/\s"']+/g, "$1<USER>");
  // 深度脱敏 API Key / GitHub PAT / Bearer Token / URL 内嵌凭证
  out = out.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1<REDACTED>@");
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{10,}/gi, "$1<REDACTED_TOKEN>");
  out = out.replace(/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g, "<REDACTED_KEY>");
  return out;
}

function getDiagnosticsReport(extraErr = "") {
  let logTail = "";
  try {
    const chunks = [];
    if (fs.existsSync(LOG_PREV_FILE)) chunks.push(fs.readFileSync(LOG_PREV_FILE, "utf8"));
    if (fs.existsSync(LOG_FILE)) chunks.push(fs.readFileSync(LOG_FILE, "utf8"));
    if (chunks.length) {
      const lines = chunks.join("\n").trim().split(/\r?\n/);
      logTail = lines.slice(-30).join("\n");
    }
  } catch {}
  const cfg = updater.getUpdaterConfig();
  return {
    app: "AgentTokens",
    version: updater.getCurrentVersion(),
    repo: cfg.repo || "Yaoguang-Lili/AgentTokens",
    os: `${process.platform} ${os.release()} (${process.arch})`,
    node: process.version,
    error: sanitizeText(extraErr),
    logTail: sanitizeText(logTail),
    timestamp: new Date().toISOString(),
  };
}

function saveTextAtomic(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, p);
}

function readJsonSafe(p, fb = null) {
  try {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
  } catch {}
  return fb;
}

function writePortFile(port, token) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    saveTextAtomic(
      PORT_FILE,
      JSON.stringify({ port, pid: process.pid, url: `http://${HOST}:${port}/`, token, startedAt: new Date().toISOString() }) + "\n"
    );
  } catch {}
}

function readPortFile() {
  const j = readJsonSafe(PORT_FILE, null);
  return j && Number.isInteger(j.port) && j.port > 0 ? j : null;
}

function removePortFileIfMine() {
  try {
    const info = readPortFile();
    if (info && info.pid === process.pid) fs.unlinkSync(PORT_FILE);
  } catch {}
}

// 非阻塞异步运行 sync.cjs，防止主线程阻塞导致 /api/health 超时或拉起重复实例
function spawnSyncProcess(extraArgs = []) {
  return new Promise((resolve, reject) => {
    logLine("Spawning async sync.cjs ...");
    const child = spawn(process.execPath, [SYNC_SCRIPT, "--json-lock", ...extraArgs], {
      cwd: USER_DIR,
      env: { ...process.env, AI_USAGE_HOME: USER_DIR },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      logLine("sync.cjs timed out after 90s");
      reject(new Error("同步扫描超时（90s）"));
    }, 90000);
    timer.unref?.();

    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      logLine("sync spawn error: " + err.message);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const detail = (stderr || stdout || `exit code ${code}`).trim();
        logLine("sync failed: " + detail);
        return reject(new Error(detail));
      }
      logLine("sync.cjs completed.");
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch {
        resolve({ ok: true });
      }
    });
  });
}

let cachedDashboardSig = "";
let cachedDashboardData = null;

function readDashboardDataPayload() {
  if (!fs.existsSync(DASHBOARD_PATH)) return null;
  try {
    const st = fs.statSync(DASHBOARD_PATH);
    const sig = `${Math.trunc(st.mtimeMs)}:${st.size}`;
    if (sig === cachedDashboardSig && cachedDashboardData) return cachedDashboardData;
    const html = fs.readFileSync(DASHBOARD_PATH, "utf8");
    const m = html.match(/const DATA = (.*);/);
    if (!m) return null;
    cachedDashboardData = JSON.parse(m[1]);
    cachedDashboardSig = sig;
    return cachedDashboardData;
  } catch {
    return null;
  }
}

function applyUserSettingsPatch(patch) {
  if (!patch || typeof patch !== "object") throw new Error("无效的配置参数");

  // 1. 更新 config.json（subscriptions / modelAliases）
  if (patch.subscriptions !== undefined || patch.modelAliases !== undefined) {
    if (!fs.existsSync(CONFIG_PATH) && fs.existsSync(CONFIG_EXAMPLE_PATH)) {
      fs.copyFileSync(CONFIG_EXAMPLE_PATH, CONFIG_PATH);
    }
    const cfg = readJsonSafe(CONFIG_PATH, { sources: {} }) || { sources: {} };
    if (Array.isArray(patch.subscriptions)) {
      cfg.subscriptions = patch.subscriptions
        .filter((x) => x && typeof x.name === "string" && x.name.trim())
        .slice(0, 50)
        .map((x) => ({
          name: x.name.trim().slice(0, 80),
          price: Math.max(0, Number(x.price) || 0),
          note: String(x.note || "").trim().slice(0, 120),
        }));
    }
    if (Array.isArray(patch.modelAliases)) {
      cfg.modelAliases = patch.modelAliases
        .filter((x) => x && typeof x.app === "string" && typeof x.model === "string" && typeof x.as === "string" && x.app.trim() && x.model.trim() && x.as.trim())
        .slice(0, 100)
        .map((x) => ({
          app: x.app.trim().slice(0, 60),
          model: x.model.trim().slice(0, 120),
          as: x.as.trim().slice(0, 120),
        }));
    }
    saveTextAtomic(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n");
  }

  // 2. 更新 data/user-prices.json（与官方 prices.json 解耦，升级不丢失）
  if (patch.userPrices !== undefined && patch.userPrices && typeof patch.userPrices === "object") {
    const cur = readJsonSafe(USER_PRICES_PATH, { models: {} }) || { models: {} };
    const models = cur.models && typeof cur.models === "object" ? { ...cur.models } : {};
    if (patch.userPrices.models && typeof patch.userPrices.models === "object") {
      for (const [rawName, val] of Object.entries(patch.userPrices.models)) {
        const key = String(rawName || "").trim().toLowerCase();
        if (!key) continue;
        if (val === null) {
          delete models[key];
        } else if (val && typeof val === "object") {
          const pIn = Number(val.in);
          const pOut = Number(val.out);
          if (!Number.isFinite(pIn) || pIn < 0 || !Number.isFinite(pOut) || pOut < 0) {
            throw new Error(`模型 ${key} 的输入/输出单价必须为非负数字`);
          }
          const pCr = val.cacheRead !== undefined && val.cacheRead !== "" ? Number(val.cacheRead) : Number((pIn * 0.1).toFixed(4));
          const pCw = val.cacheWrite !== undefined && val.cacheWrite !== "" ? Number(val.cacheWrite) : Number((pIn * 1.25).toFixed(4));
          if (!Number.isFinite(pCr) || pCr < 0 || !Number.isFinite(pCw) || pCw < 0) {
            throw new Error(`模型 ${key} 的缓存单价必须为非负数字`);
          }
          models[key] = { in: pIn, out: pOut, cacheRead: pCr, cacheWrite: pCw };
        }
      }
    }
    const out = { updatedAt: new Date().toISOString(), models };
    if (patch.userPrices.usdToCny !== undefined) {
      const rate = Number(patch.userPrices.usdToCny);
      if (Number.isFinite(rate) && rate > 0) out.usdToCny = rate;
    } else if (Number.isFinite(cur.usdToCny) && cur.usdToCny > 0) {
      out.usdToCny = cur.usdToCny;
    }
    saveTextAtomic(USER_PRICES_PATH, JSON.stringify(out, null, 2) + "\n");
  }
}

function openWithOsDefault(url) {
  try {
    let cmd;
    let args;
    if (process.platform === "darwin") {
      cmd = "open";
      args = [url];
    } else if (process.platform === "linux") {
      cmd = "xdg-open";
      args = [url];
    } else {
      cmd = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "rundll32.exe");
      args = ["url.dll,FileProtocolHandler", url];
    }
    const child = spawn(cmd, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", (err) => logLine("OS browser fallback error: " + err.message));
    child.unref();
    logLine("Opened via OS default handler: " + url);
    return true;
  } catch (err) {
    logLine("openWithOsDefault exception: " + err.message);
    return false;
  }
}

function openAppWindow(url) {
  if (process.platform !== "win32") return openWithOsDefault(url);
  const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const browsers = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    path.join(localApp, "Microsoft", "Edge", "Application", "msedge.exe"),
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(localApp, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(localApp, "Chromium", "Application", "chrome.exe"),
  ];
  const exe = browsers.find((b) => {
    try { return Boolean(b) && fs.existsSync(b); } catch { return false; }
  });
  if (exe) {
    try {
      const child = spawn(
        exe,
        [`--app=${url}`, "--window-size=1420,900", "--no-first-run", "--no-default-browser-check"],
        { detached: true, stdio: "ignore", windowsHide: false }
      );
      child.on("error", (err) => {
        logLine(`Browser launch error (${exe}): ${err.message}; falling back to OS default`);
        openWithOsDefault(url);
      });
      child.unref();
      logLine(`Opened app window with ${exe}: ${url}`);
      return true;
    } catch (err) {
      logLine(`Browser spawn threw (${exe}): ${err.message}`);
    }
  }
  return openWithOsDefault(url);
}

function readBodyJson(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    let tooLarge = false;
    req.on("data", (chunk) => {
      if (tooLarge) return;
      raw += chunk;
      if (raw.length > 256 * 1024) {
        tooLarge = true;
        reject(new Error("Body too large"));
      }
    });
    req.on("end", () => {
      if (tooLarge) return;
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendStatic(res, filePath, contentType) {
  if (!fs.existsSync(filePath)) return sendJson(res, 404, { ok: false, error: "Not found" });
  const buf = fs.readFileSync(filePath);
  res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": contentType, "Cache-Control": "public, max-age=3600" });
  res.end(buf);
}

function verifyHostHeader(req) {
  const host = String(req.headers.host || "").trim().toLowerCase();
  if (!host) return true;
  return /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host);
}

// 校验所有状态变更 POST 请求：拦截 DNS Rebinding、跨站 Origin 与缺失会话令牌的 CSRF 攻击
function verifyMutationAuth(req, sessionToken) {
  if (!verifyHostHeader(req)) {
    return { ok: false, code: "ERR_HOST_FORBIDDEN", error: "非法 Host 请求头已被本地安全网关拦截" };
  }
  const origin = String(req.headers.origin || "").trim().toLowerCase();
  if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) {
    return { ok: false, code: "ERR_ORIGIN_FORBIDDEN", error: "跨站请求已被本地安全网关拦截" };
  }
  const provided = String(req.headers["x-agenttokens-token"] || "");
  if (!provided || !sessionToken || provided.length !== sessionToken.length) {
    return { ok: false, code: "ERR_CSRF_TOKEN", error: "缺少有效的本地会话安全令牌，请刷新看板重试" };
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(sessionToken, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, code: "ERR_CSRF_TOKEN", error: "本地会话安全令牌已过期，请刷新看板重试" };
  }
  return { ok: true };
}

function injectSessionMeta(html, sessionToken) {
  const metaTag = `<meta name="at-session-token" content="${sessionToken}" />`;
  return html.includes("</head>") ? html.replace("</head>", `${metaTag}\n</head>`) : metaTag + html;
}

function buildFallbackErrorHtml(errMsg, sessionToken) {
  const safeErr = sanitizeText(errMsg || "未知错误");
  const esc = safeErr.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const ver = updater.getCurrentVersion();
  const repo = updater.getUpdaterConfig().repo || "Yaoguang-Lili/AgentTokens";
  const title = encodeURIComponent(`[Bug Report v${ver}] 首次同步失败: ${safeErr.slice(0, 60)}`);
  const body = encodeURIComponent(
    `### 问题描述\n首次启动同步失败\n\n### 环境信息（已自动脱敏）\n- 软件版本：AgentTokens v${ver}\n- 操作系统：${process.platform} ${os.release()} (${process.arch})\n- 运行时：${process.version}\n\n### 错误信息\n\`\`\`\n${safeErr.slice(0, 1200)}\n\`\`\`\n`
  );
  const issueUrl = `https://github.com/${repo}/issues/new?labels=bug,auto-report&title=${title}&body=${body}`;
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="at-session-token" content="${sessionToken}" /><title>AgentTokens · 启动诊断</title>
<style>body{font-family:"Segoe UI","Microsoft YaHei",sans-serif;background:#090d16;color:#f1f5f9;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;}
.box{max-width:580px;background:#101726;border:1px solid rgba(148,163,184,.25);border-radius:16px;padding:24px;box-shadow:0 20px 48px rgba(0,0,0,.5);}
h1{font-size:18px;margin:0 0 8px;}p{color:#94a3b8;font-size:13px;line-height:1.6;margin:0 0 12px;}
pre{background:#192234;padding:12px;border-radius:10px;overflow:auto;font-size:12px;color:#fca5a5;white-space:pre-wrap;max-height:220px;}
.btns{display:flex;gap:10px;flex-wrap:wrap;margin-top:16px;}
button,a.btn{display:inline-flex;align-items:center;justify-content:center;height:36px;padding:0 14px;border-radius:10px;font-size:13px;font-weight:600;cursor:pointer;text-decoration:none;border:1px solid rgba(148,163,184,.25);background:#192234;color:#f1f5f9;}
.primary{background:#2563eb;border-color:transparent;color:#fff;}</style></head>
<body><div class="box"><h1>AgentTokens 首次同步遇到异常</h1>
<p>是否允许将下方已脱敏的诊断信息上报给开发者（Yaoguang-Lili），以便在下个版本中修复？（绝不包含个人用量数据或聊天内容）</p>
<pre>${esc}</pre>
<div class="btns">
  <button class="primary" onclick="fetch('/api/sync',{method:'POST',headers:{'X-AgentTokens-Token':document.querySelector('meta[name=at-session-token]').content}}).then(()=>location.reload())">重试同步</button>
  <a class="btn" href="${issueUrl}" target="_blank" rel="noopener noreferrer">允许并上报给开发者</a>
</div></div></body></html>`;
}

async function probeHealth(port) {
  try {
    const r = await fetch(`http://${HOST}:${port}/api/health`, { signal: AbortSignal.timeout(900) });
    if (!r.ok) return null;
    const j = await r.json();
    if (j && (j.app === "agenttokens" || j.app === "ai-usage-dashboard")) return { port, info: j };
    return null;
  } catch {
    return null;
  }
}

async function findRunningInstance() {
  const ports = [];
  const pf = readPortFile();
  if (pf && pf.port) ports.push(pf.port);
  if (!ports.includes(PREFERRED_PORT)) ports.push(PREFERRED_PORT);
  for (const p of ports) {
    const hit = await probeHealth(p);
    if (hit) return { ...hit, token: pf && pf.port === p ? pf.token : "" };
  }
  return null;
}

function listenWithFallback(server, startPort) {
  return new Promise((resolve, reject) => {
    const candidates = [];
    for (let p = startPort; p < startPort + 20; p++) candidates.push(p);
    candidates.push(0);

    let idx = 0;
    const tryNext = () => {
      const port = candidates[idx++];
      const onErr = (err) => {
        server.removeListener("listening", onListen);
        if ((err.code === "EADDRINUSE" || err.code === "EACCES") && idx < candidates.length) {
          logLine(`Port ${port} unavailable (${err.code}), trying next...`);
          tryNext();
        } else {
          reject(err);
        }
      };
      const onListen = () => {
        server.removeListener("error", onErr);
        const addr = server.address();
        resolve(typeof addr === "object" && addr ? addr.port : port);
      };
      server.once("error", onErr);
      server.once("listening", onListen);
      server.listen(port, HOST);
    };
    tryNext();
  });
}

function createServer(opts = {}) {
  const sessionToken = opts.sessionToken || crypto.randomBytes(32).toString("hex");
  const lastSyncErrRef = opts.lastSyncErrRef || { msg: "" };
  const syncImpl = opts.syncImpl || spawnSyncProcess;
  const onActivity = typeof opts.onActivity === "function" ? opts.onActivity : () => {};
  const onRestartRequested = typeof opts.onRestartRequested === "function" ? opts.onRestartRequested : null;

  let inFlightSync = null;
  let isUpdating = false;
  const syncState = {
    status: "idle",
    startedAt: null,
    completedAt: null,
    lastSummary: null,
  };

  function triggerSync(extraArgs = []) {
    if (inFlightSync) return inFlightSync;
    syncState.status = "running";
    syncState.startedAt = new Date().toISOString();
    inFlightSync = (async () => {
      try {
        let summary = await syncImpl(extraArgs);
        // 若后台计划任务恰好持锁运行，短暂等待锁释放后重读最新快照
        if (summary && summary.skippedLocked) {
          const lockFile = path.join(DATA_DIR, ".sync.lock");
          const deadline = Date.now() + 5000;
          while (fs.existsSync(lockFile) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 180));
          }
          cachedDashboardSig = "";
        }
        lastSyncErrRef.msg = "";
        syncState.status = "idle";
        syncState.completedAt = new Date().toISOString();
        syncState.lastSummary = summary;
        return summary;
      } catch (err) {
        const msg = err?.message || String(err);
        lastSyncErrRef.msg = msg;
        syncState.status = "error";
        syncState.completedAt = new Date().toISOString();
        throw err;
      } finally {
        inFlightSync = null;
      }
    })();
    return inFlightSync;
  }

  const server = http.createServer(async (req, res) => {
    if (!verifyHostHeader(req)) {
      return sendJson(res, 403, { ok: false, code: "ERR_HOST_FORBIDDEN", error: "Forbidden Host" });
    }
    const urlObj = new URL(req.url || "/", `http://${HOST}:${PREFERRED_PORT}`);
    const pathname = urlObj.pathname;

    try {
      if (req.method === "GET" && pathname === "/favicon.ico") {
        return sendStatic(res, path.join(ASSETS_DIR, "app.ico"), "image/x-icon");
      }
      if (req.method === "GET" && pathname === "/assets/app.svg") {
        return sendStatic(res, path.join(ASSETS_DIR, "app.svg"), "image/svg+xml; charset=utf-8");
      }
      if (req.method === "GET" && pathname === "/assets/app.png") {
        return sendStatic(res, path.join(ASSETS_DIR, "app.png"), "image/png");
      }

      if (req.method === "GET" && pathname === "/api/health") {
        return sendJson(res, 200, {
          ok: true,
          app: "agenttokens",
          version: updater.getCurrentVersion(),
          author: "Yaoguang-Lili",
          userDir: USER_DIR,
          pid: process.pid,
          syncState: syncState.status,
          completedAt: syncState.completedAt,
        });
      }

      if (req.method === "GET" && pathname === "/api/diagnostics") {
        onActivity();
        return sendJson(res, 200, { ok: true, diagnostics: getDiagnosticsReport(lastSyncErrRef.msg) });
      }

      if (req.method === "GET" && pathname === "/api/data") {
        onActivity();
        const data = readDashboardDataPayload();
        if (!data) return sendJson(res, 404, { ok: false, error: "看板数据尚未生成" });
        return sendJson(res, 200, { ok: true, syncState: syncState.status, data });
      }

      if (req.method === "GET" && (pathname === "/" || pathname === "/dashboard.html")) {
        onActivity();
        if (!fs.existsSync(DASHBOARD_PATH)) {
          try {
            await triggerSync();
          } catch {}
        }
        if (fs.existsSync(DASHBOARD_PATH)) {
          const rawHtml = fs.readFileSync(DASHBOARD_PATH, "utf8");
          const html = injectSessionMeta(rawHtml, sessionToken);
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(html);
        } else {
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(buildFallbackErrorHtml(lastSyncErrRef.msg, sessionToken));
        }
        return;
      }

      if (req.method === "GET" && pathname === "/api/updater/config") {
        onActivity();
        return sendJson(res, 200, {
          ok: true,
          version: updater.getCurrentVersion(),
          config: updater.getUpdaterConfig(),
        });
      }

      // 所有 POST 变更操作统一强制通过本地安全令牌与同源校验
      if (req.method === "POST") {
        const auth = verifyMutationAuth(req, sessionToken);
        if (!auth.ok) return sendJson(res, 403, auth);
        onActivity();

        if (pathname === "/api/heartbeat") {
          return sendJson(res, 200, { ok: true, syncState: syncState.status, ts: Date.now() });
        }

        if (pathname === "/api/sync") {
          const body = await readBodyJson(req);
          const args = body && body.full ? ["--full"] : [];
          const summary = await triggerSync(args);
          const data = readDashboardDataPayload();
          return sendJson(res, 200, { ok: true, summary, data });
        }

        if (pathname === "/api/settings") {
          const body = await readBodyJson(req);
          applyUserSettingsPatch(body || {});
          const summary = await triggerSync();
          const data = readDashboardDataPayload();
          return sendJson(res, 200, { ok: true, summary, data });
        }

        if (pathname === "/api/updater/config") {
          const body = await readBodyJson(req);
          const saved = updater.saveUpdaterConfig(body || {});
          return sendJson(res, 200, { ok: true, config: saved });
        }

        if (pathname === "/api/updater/check") {
          const body = await readBodyJson(req);
          const info = await updater.checkForUpdate(body || {});
          return sendJson(res, 200, { ok: true, info });
        }

        if (pathname === "/api/updater/apply") {
          if (isUpdating) return sendJson(res, 409, { ok: false, error: "更新正在进行中，请勿重复点击" });
          isUpdating = true;
          try {
            const body = await readBodyJson(req);
            const result = await updater.applyUpdate(body || {});
            cachedDashboardSig = "";
            if (onRestartRequested) {
              result.restartScheduled = true;
              setTimeout(() => onRestartRequested(), 650).unref();
            }
            return sendJson(res, 200, result);
          } finally {
            isUpdating = false;
          }
        }
      }

      sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      logLine(`HTTP error on ${pathname}: ${err?.message || err}`);
      sendJson(res, err?.code === "ERR_READONLY_APPDIR" ? 400 : 500, {
        ok: false,
        code: err?.code || "ERR_INTERNAL",
        error: err?.message || String(err),
      });
    }
  });

  server.sessionToken = sessionToken;
  server.triggerSync = triggerSync;
  server.isBusy = () => Boolean(inFlightSync || isUpdating);
  return server;
}

async function main() {
  const shouldOpen = process.argv.includes("--open");
  const shouldSync = !process.argv.includes("--no-sync");
  const disableIdleExit = process.argv.includes("--daemon") || process.env.AI_USAGE_NO_IDLE_EXIT === "1";

  logLine(`Starting AgentTokens v${updater.getCurrentVersion()} (APP_DIR=${APP_DIR}, USER_DIR=${USER_DIR})`);

  const existing = await findRunningInstance();
  if (existing) {
    const existingUrl = `http://${HOST}:${existing.port}/`;
    logLine(`Reusing running instance at ${existingUrl}`);
    if (shouldSync && existing.token) {
      try {
        await fetch(`${existingUrl}api/sync`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-AgentTokens-Token": existing.token,
          },
          body: "{}",
          signal: AbortSignal.timeout(30000),
        });
      } catch (err) {
        logLine("Reuse sync warning: " + err.message);
      }
    }
    if (shouldOpen) openAppWindow(existingUrl);
    setTimeout(() => process.exit(0), 120).unref();
    return;
  }

  let lastClientSeenAt = Date.now();
  const lastSyncErrRef = { msg: "" };
  const sessionToken = crypto.randomBytes(32).toString("hex");
  let actualPort = PREFERRED_PORT;

  const server = createServer({
    sessionToken,
    lastSyncErrRef,
    onActivity: () => {
      lastClientSeenAt = Date.now();
    },
    onRestartRequested: () => {
      logLine("Respawning server.cjs after hot update...");
      removePortFileIfMine();
      server.close(() => {
        try {
          const child = spawn(process.execPath, [path.join(APP_DIR, "server.cjs"), "--no-sync"], {
            cwd: USER_DIR,
            env: { ...process.env, AI_USAGE_HOME: USER_DIR, AI_USAGE_PORT: String(actualPort) },
            detached: true,
            stdio: "ignore",
            windowsHide: true,
          });
          child.unref();
        } catch (err) {
          logLine("Failed to respawn server: " + err.message);
        }
        setTimeout(() => process.exit(0), 120).unref();
      });
    },
  });

  // L3 秒开架构：先绑定端口 (<50ms) 并立即响应 /api/health，后台异步触发首次增量同步
  actualPort = await listenWithFallback(server, PREFERRED_PORT);
  writePortFile(actualPort, sessionToken);
  const url = `http://${HOST}:${actualPort}/`;
  logLine(`Listening on ${url}`);
  console.log(`AgentTokens v${updater.getCurrentVersion()} running at ${url}`);

  if (shouldSync) {
    server.triggerSync().catch((err) => {
      console.error("[sync error]", err?.message || err);
    });
  }

  if (shouldOpen) openAppWindow(url);

  if (!disableIdleExit && IDLE_TIMEOUT_MS > 0) {
    const idleTimer = setInterval(() => {
      if (server.isBusy()) {
        lastClientSeenAt = Date.now();
        return;
      }
      if (Date.now() - lastClientSeenAt > IDLE_TIMEOUT_MS) {
        logLine(`No active dashboard heartbeat for ${Math.round(IDLE_TIMEOUT_MS / 1000)}s, exiting cleanly.`);
        clearInterval(idleTimer);
        removePortFileIfMine();
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 1500).unref();
      }
    }, 30000);
    idleTimer.unref();
  }

  process.on("SIGINT", () => { removePortFileIfMine(); process.exit(0); });
  process.on("SIGTERM", () => { removePortFileIfMine(); process.exit(0); });
  process.on("exit", removePortFileIfMine);
}

if (require.main === module) {
  process.on("uncaughtException", (err) => { logLine("uncaughtException: " + (err?.stack || err)); process.exit(1); });
  process.on("unhandledRejection", (err) => { logLine("unhandledRejection: " + (err?.stack || err)); });
  main().catch((err) => {
    logLine("Fatal startup error: " + (err?.stack || err));
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  createServer,
  spawnSyncProcess,
  openAppWindow,
  listenWithFallback,
  sanitizeText,
  verifyMutationAuth,
  applyUserSettingsPatch,
  getDiagnosticsReport,
};
