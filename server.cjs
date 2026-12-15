"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const updater = require("./updater.cjs");

const APP_DIR = __dirname;
const USER_DIR = process.env.AI_USAGE_HOME ? path.resolve(process.env.AI_USAGE_HOME) : APP_DIR;
const DASHBOARD_PATH = path.join(USER_DIR, "dashboard.html");
const SYNC_SCRIPT = path.join(APP_DIR, "sync.cjs");
const ASSETS_DIR = path.join(APP_DIR, "assets");
const PORT = Number(process.env.AI_USAGE_PORT || 18765);
const HOST = "127.0.0.1";

function runSync() {
  const res = spawnSync(process.execPath, [SYNC_SCRIPT], {
    cwd: USER_DIR,
    env: { ...process.env, AI_USAGE_HOME: USER_DIR },
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
  });
  if (res.status !== 0) {
    throw new Error((res.stderr || res.stdout || "sync failed").trim());
  }
  try {
    return JSON.parse(res.stdout);
  } catch {
    return { ok: true };
  }
}

function openAppWindow(url) {
  const browsers = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  ];
  const exe = browsers.find((b) => fs.existsSync(b));
  if (exe) {
    const child = spawn(
      exe,
      [`--app=${url}`, "--window-size=1380,880", "--no-first-run", "--no-default-browser-check"],
      { detached: true, stdio: "ignore", windowsHide: false }
    );
    child.unref();
    return true;
  }
  const fallback = spawn("cmd.exe", ["/c", "start", "", url], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  fallback.unref();
  return true;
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

async function isAlreadyRunning() {
  try {
    const r = await fetch(`http://${HOST}:${PORT}/api/health`, { signal: AbortSignal.timeout(900) });
    if (!r.ok) return false;
    const j = await r.json();
    return Boolean(j && (j.app === "agenttokens" || j.app === "ai-usage-dashboard"));
  } catch {
    return false;
  }
}

function createServer() {
  return http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || "/", `http://${HOST}:${PORT}`);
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

      if (req.method === "GET" && (pathname === "/" || pathname === "/dashboard.html")) {
        if (!fs.existsSync(DASHBOARD_PATH)) runSync();
        const html = fs.readFileSync(DASHBOARD_PATH, "utf8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }

      if (req.method === "POST" && pathname === "/api/sync") {
        const summary = runSync();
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
      sendJson(res, 500, { ok: false, error: err?.message || String(err) });
    }
  });
}

async function main() {
  const shouldOpen = process.argv.includes("--open");
  const shouldSync = !process.argv.includes("--no-sync");

  if (await isAlreadyRunning()) {
    if (shouldSync) {
      try {
        await fetch(`http://${HOST}:${PORT}/api/sync`, { method: "POST", signal: AbortSignal.timeout(30000) });
      } catch {}
    }
    if (shouldOpen) openAppWindow(`http://${HOST}:${PORT}/`);
    process.exit(0);
  }

  if (shouldSync) {
    try {
      runSync();
    } catch (err) {
      console.error("[sync error]", err.message);
    }
  }

  const server = createServer();
  server.listen(PORT, HOST, () => {
    const url = `http://${HOST}:${PORT}/`;
    console.log(`AgentTokens v${updater.getCurrentVersion()} running at ${url}`);
    if (shouldOpen) openAppWindow(url);
  });
}

if (require.main === module) {
  main();
}

module.exports = { createServer, runSync, openAppWindow };
