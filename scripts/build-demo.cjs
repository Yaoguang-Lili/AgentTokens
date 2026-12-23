"use strict";

const fs = require("node:fs");
const path = require("node:path");

const ROOT_DIR = path.resolve(__dirname, "..");
const TPL_PATH = path.join(ROOT_DIR, "template.html");
const PRICES_PATH = path.join(ROOT_DIR, "prices.json");
const PKG_PATH = path.join(ROOT_DIR, "package.json");
const OUT_PATH = path.join(ROOT_DIR, "docs", "index.html");

function seededRand(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function fmtDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8"));
  const prices = JSON.parse(fs.readFileSync(PRICES_PATH, "utf8"));
  const tpl = fs.readFileSync(TPL_PATH, "utf8");
  const rng = seededRand(20261223);

  const profiles = [
    { a: "Antigravity", p: "Antigravity", m: "gemini-4-carbon", weight: 1.35, cacheRatio: 0.81, outRatio: 0.055, reasRatio: 0.42 },
    { a: "Antigravity", p: "Antigravity", m: "gemini-4-neon", weight: 0.85, cacheRatio: 0.78, outRatio: 0.06, reasRatio: 0.35 },
    { a: "Claude Code", p: "Claude Code", m: "claude-opus-4-6", weight: 1.15, cacheRatio: 0.84, outRatio: 0.045, reasRatio: 0.25 },
    { a: "Claude Code", p: "Claude Code", m: "claude-sonnet-4-6", weight: 0.9, cacheRatio: 0.82, outRatio: 0.055, reasRatio: 0.2 },
    { a: "Codex", p: "OpenAI Codex", m: "gpt-6.2-sol", weight: 1.1, cacheRatio: 0.77, outRatio: 0.05, reasRatio: 0.38 },
    { a: "CodeBuddy (VSCode)", p: "腾讯云 CodeBuddy", m: "deepseek-v4.1-flash", weight: 0.75, cacheRatio: 0.74, outRatio: 0.07, reasRatio: 0.15 },
    { a: "Cursor", p: "Cursor", m: "claude-sonnet-4-6", weight: 0.65, cacheRatio: 0.79, outRatio: 0.05, reasRatio: 0.12 },
  ];

  const today = new Date();
  const days = 120;
  const rows = [];
  let totalRecords = 0;
  const sourceCounts = new Map();

  for (let offset = days - 1; offset >= 0; offset--) {
    const dt = new Date(today);
    dt.setDate(today.getDate() - offset);
    const dStr = fmtDate(dt);
    const dow = dt.getDay();
    const weekendFactor = dow === 0 || dow === 6 ? 0.58 : 1.0;
    const trendFactor = 0.62 + (1 - offset / days) * 0.78;
    const wave = 0.75 + 0.45 * Math.sin(offset * 0.37) + rng() * 0.55;

    for (const pf of profiles) {
      if (rng() < (dow === 0 || dow === 6 ? 0.35 : 0.14)) continue;
      const p = prices.models[pf.m];
      if (!p) continue;
      const calls = Math.max(4, Math.round((14 + rng() * 48) * pf.weight * weekendFactor * trendFactor * wave));
      const totalIn = Math.round(calls * (18000 + rng() * 42000));
      const cr = Math.round(totalIn * (pf.cacheRatio - 0.06 + rng() * 0.1));
      const cw = Math.round((totalIn - cr) * (0.28 + rng() * 0.2));
      const uncachedIn = Math.max(500, totalIn - cr - cw);
      const out = Math.round(totalIn * (pf.outRatio * (0.75 + rng() * 0.5)));
      const reas = Math.round(out * pf.reasRatio);

      const crRate = p.cacheRead ?? p.in * 0.1;
      const cwRate = p.cacheWrite ?? p.in * 1.25;
      const c = Math.round(uncachedIn * p.in + cr * crRate + cw * cwRate + out * p.out) / 1e6;
      const sv = Math.round(cr * Math.max(0, p.in - crRate)) / 1e6;
      const sw = Math.round(cw * Math.max(0, cwRate - p.in)) / 1e6;

      rows.push({ d: dStr, a: pf.a, p: pf.p, m: pf.m, n: calls, i: uncachedIn, cr, cw, o: out, r: reas, c, sv, sw });
      totalRecords += calls;
      sourceCounts.set(pf.a, (sourceCounts.get(pf.a) || 0) + calls);
    }
  }

  const minDate = rows[0]?.d || fmtDate(today);
  const maxDate = rows[rows.length - 1]?.d || fmtDate(today);

  const payload = {
    isDemo: true,
    generatedAt: new Date().toISOString(),
    usdToCny: prices.usdToCny,
    totalRecords,
    minDate,
    maxDate,
    unpricedModels: [],
    rows,
    appVersion: String(pkg.version || "2.3.0").replace(/^v/i, ""),
    author: "Yaoguang-Lili",
    homepage: "https://github.com/Yaoguang-Lili/AgentTokens",
    rootDir: "D:\\AgentTokens",
    storageEngine: "sqlite-wal",
    updater: { repo: "Yaoguang-Lili/AgentTokens", mirrorMode: "auto", customMirror: "" },
    detectedTools: [],
    subscriptions: [
      { name: "Claude Pro / Max 订阅", price: 145, note: "月付" },
      { name: "Cursor Pro 订阅", price: 145, note: "月付" },
      { name: "Antigravity / Codex 套餐", price: 199, note: "月付" },
    ],
    modelAliases: [
      { app: "ZCode", model: "unknown", as: "glm-5.3" },
      { app: "CodeBuddy (VSCode)", model: "auto", as: "deepseek-flash" },
    ],
    userPrices: {},
    sources: [
      { name: "antigravity", label: "Antigravity", imported: 28, archived: sourceCounts.get("Antigravity") || 0, status: "ok" },
      { name: "claude", label: "Claude Code", imported: 19, archived: sourceCounts.get("Claude Code") || 0, status: "ok" },
      { name: "codex", label: "Codex", imported: 24, archived: sourceCounts.get("Codex") || 0, status: "ok" },
      { name: "codebuddy", label: "CodeBuddy", imported: 11, archived: sourceCounts.get("CodeBuddy (VSCode)") || 0, status: "ok" },
      { name: "cursor", label: "Cursor", imported: 9, archived: sourceCounts.get("Cursor") || 0, status: "ok" },
    ],
  };

  const json = JSON.stringify(payload).replace(/</g, "\\u003c");
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, tpl.replace("__USAGE_DATA_JSON__", () => json), "utf8");
  console.log(JSON.stringify({ ok: true, out: OUT_PATH, totalRecords, rows: rows.length }));
}

main();
