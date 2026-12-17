"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn, spawnSync } = require("node:child_process");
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
const DASHBOARD_PATH = path.join(USER_DIR, "dashboard.html");
const PORT_FILE = path.join(DATA_DIR, ".server.port");
const LOG_FILE = path.join(DATA_DIR, "startup.log");
const SYNC_SCRIPT = path.join(APP_DIR, "sync.cjs");
const ASSETS_DIR = path.join(APP_DIR, "assets");
const PREFERRED_PORT = Number(process.env.AI_USAGE_PORT || 18765);
const HOST = "127.0.0.1";

function logLine(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    try {
      if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 64 * 1024) {
        fs.writeFileSync(LOG_FILE, "");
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
  return out;
}

function getDiagnosticsReport(extraErr = "") {
  let logTail = "";
  try {
    if (fs.existsSync(LOG_FILE)) {
      const lines = fs.readFileSync(LOG_FILE, "utf8").trim().split(/\r?\n/);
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

function writePortFile(port) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(
      PORT_FILE,
      JSON.stringify({ port, pid: process.pid, url: `http://${HOST}:${port}/`, startedAt: new Date().toISOString() }) + "\n",
      "utf8"
    );
  } catch {}
}

function readPortFile() {
  try {
    if (!fs.existsSync(PORT_FILE)) return null;
    const j = JSON.parse(fs.readFileSync(PORT_FILE, "utf8"));
    return j && Number.isInteger(j.port) && j.port > 0 ? j : null;
  } catch {
    return null;
  }
}

function removePortFileIfMine() {
  try {
    const info = readPortFile();
    if (info && info.pid === process.pid) fs.unlinkSync(PORT_FILE);
  } catch {}
}

function runSync() {
  logLine("Running sync.cjs ...");
  const res = spawnSync(process.execPath, [SYNC_SCRIPT], {
    cwd: USER_DIR,
    env: { ...process.env, AI_USAGE_HOME: USER_DIR },
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
  });
  if (res.error) {
    logLine("sync spawn error: " + res.error.message);
    throw res.error;
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || `exit code ${res.status}`).trim();
    logLine("sync failed: " + detail);
    throw new Error(detail);
  }
  logLine("sync.cjs completed.");
  try {
    return JSON.parse(res.stdout);
  } catch {
    return { ok: true };
  }
}

function openWithOsDefault(url) {
  try {
    const rundll = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "rundll32.exe");
    const child = spawn(rundll, ["url.dll,FileProtocolHandler", url], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", (err) => logLine("rundll32 fallback error: " + err.message));
    child.unref();
    logLine("Opened via OS default handler: " + url);
    return true;
  } catch (err) {
    logLine("openWithOsDefault exception: " + err.message);
    return false;
  }
}

function openAppWindow(url) {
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
        [`--app=${url}`, "--window-size=1380,880", "--no-first-run", "--no-default-browser-check"],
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
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 256 * 1024) reject(new Error("Body too large"));
    });
    req.on("end", () => {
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

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendStatic(res, filePath, contentType) {
  if (!fs.existsSync(filePath)) return sendJson(res, 404, { ok: false, error: "Not found" });
  const buf = fs.readFileSync(filePath);
  res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "public, max-age=3600" });
  res.end(buf);
}

function buildFallbackErrorHtml(errMsg) {
  const safeErr = sanitizeText(errMsg || "未知错误");
  const esc = safeErr.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const ver = updater.getCurrentVersion();
  const repo = (updater.getUpdaterConfig().repo || "Yaoguang-Lili/AgentTokens");
  const title = encodeURIComponent(`[Bug Report v${ver}] 首次同步失败: ${safeErr.slice(0, 60)}`);
  const body = encodeURIComponent(
    `### 问题描述\n首次启动同步失败\n\n### 环境信息（已自动脱敏）\n- 软件版本：AgentTokens v${ver}\n- 操作系统：${process.platform} ${os.release()} (${process.arch})\n- 运行时：${process.version}\n\n### 错误信息\n\`\`\`\n${safeErr.slice(0, 1200)}\n\`\`\`\n`
  );
  const issueUrl = `https://github.com/${repo}/issues/new?labels=bug,auto-report&title=${title}&body=${body}`;
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>AgentTokens · 启动诊断</title>
<style>body{font-family:"Segoe UI","Microsoft YaHei",sans-serif;background:#0b101b;color:#f1f5f9;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;}
.box{max-width:580px;background:#111827;border:1px solid rgba(148,163,184,.25);border-radius:16px;padding:24px;box-shadow:0 20px 48px rgba(0,0,0,.5);}
h1{font-size:18px;margin:0 0 8px;}p{color:#94a3b8;font-size:13px;line-height:1.6;margin:0 0 12px;}
pre{background:#1e293b;padding:12px;border-radius:10px;overflow:auto;font-size:12px;color:#fca5a5;white-space:pre-wrap;max-height:220px;}
.btns{display:flex;gap:10px;flex-wrap:wrap;margin-top:16px;}
button,a.btn{display:inline-flex;align-items:center;justify-content:center;height:36px;padding:0 14px;border-radius:10px;font-size:13px;font-weight:600;cursor:pointer;text-decoration:none;border:1px solid rgba(148,163,184,.25);background:#1e293b;color:#f1f5f9;}
.primary{background:#2563eb;border-color:transparent;color:#fff;}</style></head>
<body><div class="box"><h1>AgentTokens 首次同步遇到异常</h1>
<p>是否允许将下方已脱敏的诊断信息上报给开发者（Yaoguang-Lili），以便在下个版本中修复？（绝不包含个人用量数据或聊天内容）</p>
<pre>${esc}</pre>
<div class="btns">
  <button class="primary" onclick="fetch('/api/sync',{method:'POST'}).then(()=>location.reload())">重试同步</button>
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
    if (hit) return hit;
  }
  return null;
}

function listenWithFallback(server, startPort) {
  return new Promise((resolve, reject) => {
    const candidates = [];
    for (let p = startPort; p < startPort + 20; p++) candidates.push(p);
    candidates.push(0); // OS ephemeral port last resort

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

function createServer(lastSyncErrRef) {
  return http.createServer(async (req, res) => {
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
        });
      }

      if (req.method === "GET" && pathname === "/api/diagnostics") {
        return sendJson(res, 200, { ok: true, diagnostics: getDiagnosticsReport(lastSyncErrRef.msg) });
      }

      if (req.method === "GET" && (pathname === "/" || pathname === "/dashboard.html")) {
        if (!fs.existsSync(DASHBOARD_PATH)) {
          try {
            runSync();
            lastSyncErrRef.msg = "";
          } catch (err) {
            lastSyncErrRef.msg = err?.message || String(err);
          }
        }
        if (fs.existsSync(DASHBOARD_PATH)) {
          const html = fs.readFileSync(DASHBOARD_PATH, "utf8");
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
          res.end(html);
        } else {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
          res.end(buildFallbackErrorHtml(lastSyncErrRef.msg));
        }
        return;
      }

      if (req.method === "POST" && pathname === "/api/sync") {
        const summary = runSync();
        lastSyncErrRef.msg = "";
        return sendJson(res, 200, { ok: true, summary });
      }

      if (req.method === "GET" && pathname === "/api/updater/config") {
        return sendJson(res, 200, {
          ok: true,
          version: updater.getCurrentVersion(),
          config: updater.getUpdaterConfig(),
        });
      }

      if (req.method === "POST" && pathname === "/api/updater/config") {
        const body = await readBodyJson(req);
        const saved = updater.saveUpdaterConfig(body || {});
        return sendJson(res, 200, { ok: true, config: saved });
      }

      if (req.method === "POST" && pathname === "/api/updater/check") {
        const body = await readBodyJson(req);
        const info = await updater.checkForUpdate(body || {});
        return sendJson(res, 200, { ok: true, info });
      }

      if (req.method === "POST" && pathname === "/api/updater/apply") {
        const body = await readBodyJson(req);
        const result = await updater.applyUpdate(body || {});
        return sendJson(res, 200, result);
      }

      sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      logLine(`HTTP error on ${pathname}: ${err?.message || err}`);
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
  });
}

async function main() {
  const shouldOpen = process.argv.includes("--open");
  const shouldSync = !process.argv.includes("--no-sync");
  logLine(`Starting AgentTokens v${updater.getCurrentVersion()} (APP_DIR=${APP_DIR}, USER_DIR=${USER_DIR})`);

  const existing = await findRunningInstance();
  if (existing) {
    const existingUrl = `http://${HOST}:${existing.port}/`;
    logLine(`Reusing running instance at ${existingUrl}`);
    if (shouldSync) {
      try {
        await fetch(`${existingUrl}api/sync`, { method: "POST", signal: AbortSignal.timeout(30000) });
      } catch (err) {
        logLine("Reuse sync warning: " + err.message);
      }
    }
    if (shouldOpen) openAppWindow(existingUrl);
    // Avoid Node 24 Windows UV_HANDLE_CLOSING assertion by letting fetch handles settle cleanly
    setTimeout(() => process.exit(0), 120).unref();
    return;
  }

  const lastSyncErrRef = { msg: "" };
  if (shouldSync) {
    try {
      runSync();
    } catch (err) {
      lastSyncErrRef.msg = err?.message || String(err);
      console.error("[sync error]", lastSyncErrRef.msg);
    }
  }

  const server = createServer(lastSyncErrRef);
  const actualPort = await listenWithFallback(server, PREFERRED_PORT);
  writePortFile(actualPort);
  const url = `http://${HOST}:${actualPort}/`;
  logLine(`Listening on ${url}`);
  console.log(`AgentTokens v${updater.getCurrentVersion()} running at ${url}`);
  if (shouldOpen) openAppWindow(url);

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

module.exports = { createServer, runSync, openAppWindow, listenWithFallback, sanitizeText, getDiagnosticsReport };
