"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const zlib = require("node:zlib");
const { DatabaseSync } = require("node:sqlite");

const APP_DIR = __dirname;
const USER_DIR = process.env.AI_USAGE_HOME ? path.resolve(process.env.AI_USAGE_HOME) : APP_DIR;
const ROOT_DIR = USER_DIR;
const CONFIG_PATH = path.join(USER_DIR, "config.json");
const CONFIG_EXAMPLE_PATH = path.join(APP_DIR, "config.example.json");
const PKG_PATH = path.join(APP_DIR, "package.json");
const SCANNERS_DIRS = USER_DIR === APP_DIR ? [path.join(APP_DIR, "scanners")] : [path.join(USER_DIR, "scanners"), path.join(APP_DIR, "scanners")];
const PRICES_PATH = fs.existsSync(path.join(USER_DIR, "prices.json")) ? path.join(USER_DIR, "prices.json") : path.join(APP_DIR, "prices.json");
const DATA_DIR = path.join(USER_DIR, "data");
const ARCHIVE_PATH = path.join(DATA_DIR, "archive.json");
const SCAN_CACHE_PATH = path.join(DATA_DIR, "scan-cache.json");
const TEMPLATE_PATH = path.join(APP_DIR, "template.html");
const DASHBOARD_PATH = path.join(USER_DIR, "dashboard.html");
const TMP_DIR = path.join(DATA_DIR, ".tmp");
const LOCK_PATH = path.join(DATA_DIR, ".sync.lock");

const SCAN_CACHE_VERSION = 2;
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

const ENV_FALLBACK = {
  USERPROFILE: () => os.homedir(),
  LOCALAPPDATA: () => path.join(os.homedir(), "AppData", "Local"),
  APPDATA: () => path.join(os.homedir(), "AppData", "Roaming"),
};

function expandEnv(p) {
  if (!p) return "";
  return String(p).replace(/\$\{([^}]+)\}/g, (_, k) => process.env[k] || (ENV_FALLBACK[k] ? ENV_FALLBACK[k]() : ""));
}

function toInt(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0;
}

function loadJson(p, fallback) {
  try {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {}
  return fallback;
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function readRequiredJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new Error(`${path.basename(file)} 读取失败：${err.message}`);
  }
}

function validatePrices(prices) {
  if (!isObject(prices?.models) || !Number.isFinite(prices.usdToCny) || prices.usdToCny <= 0) {
    throw new Error("prices.json 缺少模型表或有效汇率");
  }
  for (const [model, p] of Object.entries(prices.models)) {
    if (!isObject(p) || [p.in, p.out, p.cacheRead ?? 0, p.cacheWrite ?? 0].some(v => !Number.isFinite(v) || v < 0)) {
      throw new Error(`prices.json 单价异常：${model}`);
    }
  }
}

// 归档文件保护：存在但损坏时绝不静默清空，防止覆盖已卸载工具的历史数据
function loadArchive(p) {
  if (!fs.existsSync(p)) return { version: 1, updatedAt: null, records: {} };
  const parsed = readRequiredJson(p);
  if (parsed?.version !== 1 || !isObject(parsed.records)) {
    throw new Error("archive.json 格式异常，已中止写入以防丢失历史数据");
  }
  for (const r of Object.values(parsed.records)) {
    if (!Array.isArray(r) || r.length < 9 || !Number.isSafeInteger(r[0]) || r[0] <= 0 || r[0] > 8640000000000000 ||
        r.slice(1, 4).some(v => typeof v !== "string") || r.slice(4, 10).some(v => !Number.isSafeInteger(v) || v < 0)) {
      throw new Error("archive.json 存在异常用量记录，已停止同步");
    }
  }
  return parsed;
}

function renameWithRetry(src, dst) {
  for (let i = 0; i < 4; i++) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (err) {
      if (i === 3 || !/EPERM|EBUSY|EACCES/.test(err.code || "")) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (i + 1));
    }
  }
}

function saveTextAtomic(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  renameWithRetry(tmp, p);
}

function saveJsonAtomic(p, data) {
  saveTextAtomic(p, JSON.stringify(data));
}

function fileSig(filePath, includeWal = false) {
  try {
    const st = fs.statSync(filePath);
    let sig = `${Math.trunc(st.mtimeMs)}:${st.size}`;
    if (includeWal) {
      try {
        const wst = fs.statSync(filePath + "-wal");
        sig += wst.size > 0 ? `:${Math.trunc(wst.mtimeMs)}:${wst.size}` : ":0:0";
      } catch {
        sig += ":0:0";
      }
    }
    return sig;
  } catch {
    return null;
  }
}

function recordsEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function putRecord(records, key, rec, state) {
  const prev = records[key];
  if (!prev) {
    records[key] = rec;
    state.dirty = true;
    return "added";
  }
  if (!recordsEqual(prev, rec)) {
    records[key] = rec;
    state.dirty = true;
    return "updated";
  }
  return "same";
}

function normModelName(m) {
  return String(m || "unknown")
    .trim()
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .toLowerCase() || "unknown";
}

// 打开 SQLite 只读；若被占用（软件正在写），复制一份到 data/.tmp 再读
function openSqliteReadOnly(dbPath) {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return { db, cleanup() {} };
  } catch (err) {
    try {
      db?.close();
    } catch {}
    if (!/locked|busy/i.test(String(err?.message))) throw err;
  }
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const copy = path.join(TMP_DIR, `${process.pid}-${path.basename(dbPath)}`);
  const extras = ["-wal", "-shm"];
  const cleanup = () => {
    for (const f of [copy, ...extras.map((e) => copy + e)]) {
      try {
        fs.rmSync(f, { force: true });
      } catch {}
    }
  };
  try {
    fs.copyFileSync(dbPath, copy);
    if (fs.existsSync(dbPath + "-wal")) fs.copyFileSync(dbPath + "-wal", copy + "-wal");
    return { db: new DatabaseSync(copy), cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

function readMaybeZstd(file) {
  const buf = fs.readFileSync(file);
  if (!file.endsWith(".zst") && !file.endsWith(".zstd")) return buf.toString("utf8");
  try {
    return zlib.zstdDecompressSync(buf).toString("utf8");
  } catch {
    return decodeZstdFrames(buf);
  }
}

function walkFiles(dir, matcher, out = [], skipDir = null) {
  if (!dir || !fs.existsSync(dir)) return out;
  let ents;
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of ents) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (!skipDir || !skipDir(ent.name, full)) walkFiles(full, matcher, out, skipDir);
    }
    else if (ent.isFile() && matcher(ent.name, full)) out.push(full);
  }
  return out;
}

function localDateKey(tsMs) {
  const d = new Date(tsMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// ---------- 1. ZCode Scanner ----------
function loadZCodeProviderNames(cfgPath) {
  const map = {};
  const raw = loadJson(cfgPath, null);
  const rules = raw?.config?.providerConfigRules?.providerRules;
  if (Array.isArray(rules)) {
    for (const r of rules) {
      if (r && r.providerId && r.providerName) {
        map[r.providerId] = String(r.providerName).trim();
      }
    }
  }
  return map;
}

function formatZCodeProvider(rawId, nameMap) {
  const id = String(rawId || "unknown").trim();
  if (nameMap[id]) return nameMap[id];
  if (id === "account:bigmodel-individual-coding-plan" || id === "builtin:bigmodel-individual-coding-plan") {
    return "智谱 Coding Plan";
  }
  if (id === "account:bigmodel-start-plan" || id === "builtin:bigmodel-start-plan") {
    return "智谱 Start Plan";
  }
  if (id === "ccswitch:会话日志汇总") return "CCSwitch";
  if (id === "opencode-go-responses") return "OpenCode Go";
  if (id === "openai") return "OpenAI";
  return id.replace(/^(account|builtin):/, "");
}

function scanZCode(cfg, records, ctx) {
  if (!cfg?.enabled) return { imported: 0, skipped: true };
  const candidates = [cfg.dbPath, ...(Array.isArray(cfg.dbPaths) ? cfg.dbPaths : [])].map(expandEnv).filter(Boolean);
  const dbPath = candidates.find((p) => fs.existsSync(p));
  if (!dbPath) return { imported: 0, missing: true };

  const provCfgPath = expandEnv(cfg.providerConfigPath);
  const cacheKey = `zcode:${path.resolve(dbPath).toLowerCase()}`;
  ctx.seenCacheKeys?.add(cacheKey);
  const sig = `${fileSig(dbPath, true) || ""}|${fileSig(provCfgPath) || ""}`;
  if (!ctx.fullScan && sig && ctx.cacheFiles[cacheKey] === sig) {
    return { imported: 0, cached: true };
  }

  const nameMap = loadZCodeProviderNames(provCfgPath);
  let imported = 0;
  let db;
  let cleanup = () => {};
  try {
    ({ db, cleanup } = openSqliteReadOnly(dbPath));
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
    );

    let minModelUsageTs = Infinity;
    if (tables.has("model_usage")) {
      const rows = db
        .prepare(
          `SELECT id, provider_id, model_id, started_at, completed_at,
                  input_tokens, output_tokens, reasoning_tokens,
                  cache_creation_input_tokens, cache_read_input_tokens
           FROM model_usage`
        )
        .iterate();

      for (const r of rows) {
        const ts = toInt(r.completed_at) || toInt(r.started_at);
        if (!ts) continue;
        if (toInt(r.started_at) && toInt(r.started_at) < minModelUsageTs) {
          minModelUsageTs = toInt(r.started_at);
        }
        const rawIn = toInt(r.input_tokens);
        const out = toInt(r.output_tokens);
        const cr = toInt(r.cache_read_input_tokens);
        const cw = toInt(r.cache_creation_input_tokens);
        const reas = Math.min(out, toInt(r.reasoning_tokens));
        // ZCode's input_tokens includes cache_read + cache_creation
        const uncachedIn = Math.max(0, rawIn - cr - cw);
        if (uncachedIn + cr + cw + out === 0) continue;

        const key = `zcode:mu:${r.id}`;
        const prov = formatZCodeProvider(r.provider_id, nameMap);
        const model = String(r.model_id || "unknown").trim();
        if (putRecord(records, key, [ts, "ZCode", prov, model, uncachedIn, cr, cw, out, reas], ctx) === "added") imported++;
      }
    }

    // Older historical messages before model_usage table started recording
    if (tables.has("message")) {
      const sql = Number.isFinite(minModelUsageTs)
        ? `SELECT id, time_created, data FROM message WHERE time_created < ? AND data LIKE '%"tokens"%'`
        : `SELECT id, time_created, data FROM message WHERE data LIKE '%"tokens"%'`;
      const rows = Number.isFinite(minModelUsageTs)
        ? db.prepare(sql).iterate(minModelUsageTs)
        : db.prepare(sql).iterate();

      for (const r of rows) {
        let d;
        try {
          d = JSON.parse(r.data);
        } catch {
          continue;
        }
        if (d.role !== "assistant" || !d.tokens) continue;
        const t = d.tokens;
        const rawIn = toInt(t.input);
        const out = toInt(t.output);
        const cr = toInt(t.cache?.read);
        const cw = toInt(t.cache?.write);
        const reas = Math.min(out, toInt(t.reasoning));
        const uncachedIn = Math.max(0, rawIn - cr - cw);
        if (uncachedIn + cr + cw + out === 0) continue;

        const ts = toInt(d.time?.completed) || toInt(d.time?.created) || toInt(r.time_created);
        if (!ts) continue;

        const key = `zcode:msg:${r.id}`;
        const prov = formatZCodeProvider(d.providerID, nameMap);
        const model = String(d.modelID || "unknown").trim();
        if (putRecord(records, key, [ts, "ZCode", prov, model, uncachedIn, cr, cw, out, reas], ctx) === "added") imported++;
      }
    }
    if (sig) ctx.cacheFiles[cacheKey] = sig;
  } catch (err) {
    return { imported, error: err.message };
  } finally {
    try {
      db?.close();
    } catch {}
    cleanup();
  }
  return { imported };
}

// ---------- 2. DSH Scanner ----------
const DSH_PROVIDER_MAP = {
  "deepseek-official": "DeepSeek 官方",
  "deepseek-account": "DeepSeek Account",
  modeclaude: "mode_claude",
  modegpt: "mode_gpt",
  core: "coreclaude",
  workbuddy: "workbuddy",
  rkgpt: "rkgpt",
  qoder: "qoder",
};

function decodeZstdFrames(buf) {
  const offsets = [];
  let pos = 0;
  while ((pos = buf.indexOf(ZSTD_MAGIC, pos)) !== -1) {
    offsets.push(pos);
    pos += 4;
  }
  const chunks = [];
  for (let i = 0; i < offsets.length; i++) {
    const slice = buf.subarray(offsets[i], offsets[i + 1] ?? buf.length);
    try {
      chunks.push(zlib.zstdDecompressSync(slice).toString("utf8"));
    } catch {}
  }
  return chunks.join("\n");
}

function scanDsh(cfg, records, ctx) {
  if (!cfg?.enabled) return { imported: 0, skipped: true };
  const dir = expandEnv(cfg.sessionsDir);
  if (!dir || !fs.existsSync(dir)) return { imported: 0, missing: true };

  const files = walkFiles(dir, (name) => name === "session.v4.jsonl.zstd");
  let imported = 0;
  let cached = 0;
  for (const f of files) {
    const cacheKey = `dsh:${path.resolve(f).toLowerCase()}`;
    ctx.seenCacheKeys?.add(cacheKey);
    const sig = fileSig(f);
    if (!ctx.fullScan && sig && ctx.cacheFiles[cacheKey] === sig) {
      cached++;
      continue;
    }
    let text;
    try {
      text = decodeZstdFrames(fs.readFileSync(f));
    } catch {
      continue;
    }
    let sessionId = path.basename(path.dirname(f));
    let fbProv = "unknown";
    let fbModel = "unknown";

    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (!line || line[0] !== "{") continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (o.type === "session" && o.id) {
        sessionId = String(o.id);
        continue;
      }
      if (o.type === "model/selection" && o.data) {
        if (o.data.provider) fbProv = String(o.data.provider);
        if (o.data.model) fbModel = String(o.data.model);
        continue;
      }
      if (o.type !== "assistant/message" || !o.data?.usage) continue;

      const u = o.data.usage;
      const uncachedIn = toInt(u.inputTokens);
      const out = toInt(u.outputTokens);
      const cr = toInt(u.cacheReadTokens);
      const cw = toInt(u.cacheWriteTokens);
      const reas = Math.min(out, toInt(u.reasoningTokens));
      if (uncachedIn + cr + cw + out === 0) continue;

      const msg = o.data.message || {};
      const src = msg.source || {};
      const rawProv = String(src.provider || fbProv).trim();
      const prov = DSH_PROVIDER_MAP[rawProv] || rawProv;
      const model = String(src.model || fbModel).trim();
      const ts = toInt(o.time);
      if (!ts) continue;

      const msgId = msg.id ? String(msg.id) : `${sessionId}:seq${o.seq}:${ts}`;
      const key = `dsh:${msgId}`;
      if (putRecord(records, key, [ts, "DSH", prov, model, uncachedIn, cr, cw, out, reas], ctx) === "added") imported++;
    }
    if (sig) ctx.cacheFiles[cacheKey] = sig;
  }
  return { imported, cached };
}

// ---------- 3. Claude Code Scanner ----------
function scanClaude(cfg, records, ctx) {
  if (!cfg?.enabled) return { imported: 0, skipped: true };
  const dir = expandEnv(cfg.projectsDir);
  if (!dir || !fs.existsSync(dir)) return { imported: 0, missing: true };

  const files = walkFiles(dir, (name) => name.endsWith(".jsonl"));
  let imported = 0;
  let cached = 0;

  for (const f of files) {
    const cacheKey = `claude:${path.resolve(f).toLowerCase()}`;
    ctx.seenCacheKeys?.add(cacheKey);
    const sig = fileSig(f);
    if (!ctx.fullScan && sig && ctx.cacheFiles[cacheKey] === sig) {
      cached++;
      continue;
    }
    let content;
    try {
      content = fs.readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const rawLine of content.split("\n")) {
      if (!rawLine.includes('"usage"')) continue;
      let o;
      try {
        o = JSON.parse(rawLine);
      } catch {
        continue;
      }
      if (o.type !== "assistant" || !o.message?.usage) continue;
      const u = o.message.usage;
      const uncachedIn = toInt(u.input_tokens);
      const out = toInt(u.output_tokens);
      const cr = toInt(u.cache_read_input_tokens);
      const cw = toInt(u.cache_creation_input_tokens);
      const reas = Math.min(out, toInt(u.output_tokens_details?.thinking_tokens));
      if (uncachedIn + cr + cw + out === 0) continue;

      const ts = Date.parse(o.timestamp || "");
      if (!Number.isFinite(ts) || ts <= 0) continue;

      const model = String(o.message.model || "unknown").trim();
      const msgId = String(o.message.id || o.requestId || o.uuid || `${path.basename(f)}:${ts}`);
      const key = `claude:${msgId}`;
      const existing = records[key];
      const nextTot = uncachedIn + cr + cw + out;
      if (!existing) {
        imported++;
        records[key] = [ts, "Claude Code", "Claude Code", model, uncachedIn, cr, cw, out, reas];
        ctx.dirty = true;
      } else {
        const prevTot = existing[4] + existing[5] + existing[6] + existing[7];
        if (nextTot > prevTot) {
          records[key] = [ts, "Claude Code", "Claude Code", model, uncachedIn, cr, cw, out, reas];
          ctx.dirty = true;
        }
      }
    }
    if (sig) ctx.cacheFiles[cacheKey] = sig;
  }
  return { imported, cached };
}

// ---------- 4. Antigravity Scanner (zero-dependency protobuf decoder) ----------
const AGY_MODEL_IDS = {
  246: "gemini-2.5-pro",
  312: "gemini-2.5-flash",
  313: "gemini-2.5-flash-thinking",
  329: "gemini-2.5-flash-thinking",
  330: "gemini-2.5-flash-lite",
  281: "claude-sonnet-4",
  282: "claude-sonnet-4",
  290: "claude-opus-4",
  291: "claude-opus-4",
  333: "claude-sonnet-4-5",
  334: "claude-sonnet-4-5",
  340: "claude-haiku-4-5",
  341: "claude-haiku-4-5",
  1026: "claude-opus-4-6",
  1035: "claude-sonnet-4-6",
  1016: "gemini-3.1-pro",
  1036: "gemini-3.1-pro",
  1037: "gemini-3.1-pro",
  1018: "gemini-3-flash-preview",
  1084: "gemini-3-flash-preview",
  1047: "gemini-3-flash-preview",
  1020: "gemini-3.5-flash-medium",
  1050: "gemini-3.1-flash-lite",
  1402: "claude-opus-5-5",
  1417: "gemini-4-argon",
  1418: "gemini-4-argon",
  1419: "gemini-4-argon",
  1427: "gemini-4-carbon",
  1437: "gemini-4-carbon",
  1525: "gemini-4-hydrogen",
  1526: "gemini-4-hydrogen",
  1527: "gemini-4-hydrogen",
  1532: "gemini-4-neon",
  1533: "gemini-4-neon",
  1537: "gemini-4-neon",
  1667: "gemini-4-carbon",
  1669: "gemini-4-hydrogen",
};

function decodeProto(bytes) {
  const result = new Map();
  let offset = 0;
  const readVarint = () => {
    let val = 0n;
    let shift = 0n;
    while (offset < bytes.length) {
      const b = BigInt(bytes[offset++]);
      val |= (b & 0x7fn) << shift;
      if ((b & 0x80n) === 0n) {
        return Number(val);
      }
      shift += 7n;
      if (shift > 70n) throw new Error("varint overflow");
    }
    throw new Error("truncated varint");
  };
  while (offset < bytes.length) {
    const tag = readVarint();
    const num = Math.floor(tag / 8);
    const wire = tag % 8;
    if (num === 0) break;
    let val;
    if (wire === 0) {
      val = readVarint();
    } else if (wire === 1) {
      offset += 8;
      continue;
    } else if (wire === 5) {
      offset += 4;
      continue;
    } else if (wire === 2) {
      const len = readVarint();
      if (len < 0 || offset + len > bytes.length) break;
      val = bytes.subarray(offset, offset + len);
      offset += len;
    } else {
      break;
    }
    const list = result.get(num) || [];
    list.push(val);
    result.set(num, list);
  }
  return result;
}

const pNum = (m, k) => {
  const v = m?.get(k)?.[0];
  return typeof v === "number" ? v : 0;
};
const pBytes = (m, k) => {
  const v = m?.get(k)?.[0];
  return v instanceof Uint8Array ? v : undefined;
};
const pNest = (m, k) => {
  const b = pBytes(m, k);
  if (!b) return new Map();
  try {
    return decodeProto(b);
  } catch {
    return new Map();
  }
};
const pText = (m, k) => {
  const b = pBytes(m, k);
  if (!b) return "";
  try {
    return Buffer.from(b).toString("utf8").trim();
  } catch {
    return "";
  }
};
const pTs = (m) => {
  const sec = pNum(m, 1);
  return sec > 0 ? sec * 1000 + Math.floor(pNum(m, 2) / 1e6) : null;
};
// 用量指纹：输入/输出/缓存写/缓存读/思考/正文 token 组合，用于去重
const agyUsageSig = (u) => [2, 3, 4, 5, 9, 10].map((k) => pNum(u, k)).join(",");

function normAgyModelName(name) {
  if (!name) return "";
  const s = name.toLowerCase().replace(/\s*\(([^)]*)\)\s*$/, "-$1").replace(/\s+/g, "-");
  if (s.startsWith("claude-")) {
    return s.replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, "claude-$2-$1").replaceAll(".", "-");
  }
  return s;
}

function parseAgyMeta(bytes, isStep) {
  const root = decodeProto(bytes);
  const data = isStep ? root : pNest(root, 1);
  const modelMsg = isStep ? pNest(data, 24) : data;
  const usageBytes = pBytes(data, isStep ? 9 : 4);
  let primaryUsage;
  if (usageBytes) primaryUsage = decodeProto(usageBytes);
  const retries = [];
  for (const retry of data.get(isStep ? 28 : 17) || []) {
    if (retry instanceof Uint8Array) {
      const rm = decodeProto(retry);
      const ru = pBytes(rm, 2);
      if (ru) retries.push(decodeProto(ru));
    }
  }
  // 重试列表里已包含最终成功的那次（与 primary 完全相同），不能再重复计
  let usages;
  if (retries.length) {
    usages = retries.slice();
    if (primaryUsage && !retries.some((r) => agyUsageSig(r) === agyUsageSig(primaryUsage))) usages.unshift(primaryUsage);
  } else {
    usages = primaryUsage ? [primaryUsage] : [];
  }
  const names = [pText(modelMsg, isStep ? 12 : 19), pText(modelMsg, isStep ? 8 : 21)].map(normAgyModelName);
  const model = names.find((n) => n && !/^model[_-]/.test(n)) || "";
  const modelId = pNum(modelMsg, isStep ? 1 : 3) || (primaryUsage ? pNum(primaryUsage, 1) : 0);
  const tsMs = isStep
    ? pTs(pNest(data, 8)) || pTs(pNest(data, 1))
    : pTs(pNest(pNest(data, 9), 4));
  return { model, modelId, tsMs, usages };
}

function scanAntigravity(cfg, records, ctx) {
  if (!cfg?.enabled) return { imported: 0, skipped: true };
  const roots = Array.isArray(cfg.searchRoots) ? cfg.searchRoots.map(expandEnv).filter(Boolean) : [];
  const dbFiles = new Map();
  if (!roots.some(root => fs.existsSync(root))) return { imported: 0, missing: true };
  for (const r of roots) {
    if (!fs.existsSync(r)) continue;
    for (const f of walkFiles(r, (name, full) => name.endsWith(".db") && full.includes(`${path.sep}conversations${path.sep}`))) {
      dbFiles.set(path.resolve(f).toLowerCase(), f);
    }
  }

  // 已归档的 Antigravity 记录按会话建索引（含旧版 agy: 键，用于迁移）
  const keysByConv = new Map();
  const hasLegacyConv = new Set();
  for (const k of Object.keys(records)) {
    if (!k.startsWith("agy:") && !k.startsWith("agy2:")) continue;
    const conv = k.split(":")[1];
    if (!keysByConv.has(conv)) keysByConv.set(conv, []);
    keysByConv.get(conv).push(k);
    if (k.startsWith("agy:")) hasLegacyConv.add(conv);
  }

  let imported = 0;
  let removed = 0;
  let failed = 0;
  let cached = 0;
  for (const [normPath, dbPath] of dbFiles) {
    const convId = path.basename(dbPath, ".db");
    const cacheKey = `agy:${normPath}`;
    ctx.seenCacheKeys?.add(cacheKey);
    const sig = fileSig(dbPath, true);
    if (!ctx.fullScan && sig && !hasLegacyConv.has(convId) && ctx.cacheFiles[cacheKey] === sig) {
      cached++;
      continue;
    }
    let stat;
    try {
      stat = fs.statSync(dbPath);
    } catch {
      continue;
    }
    const fallbackTs = Math.trunc(stat.mtimeMs);
    let db;
    let cleanup = () => {};
    try {
      ({ db, cleanup } = openSqliteReadOnly(dbPath));
      const tables = new Set(
        db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
      );
      if (!tables.has("gen_metadata") && !tables.has("steps")) continue;

      let trajTs = null;
      if (tables.has("trajectory_metadata_blob")) {
        for (const r of db.prepare("SELECT data FROM trajectory_metadata_blob").all()) {
          if (r.data instanceof Uint8Array) {
            trajTs = trajTs || pTs(pNest(decodeProto(r.data), 2));
          }
        }
      }

      const gens = [];
      if (tables.has("gen_metadata")) {
        for (const r of db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx").all()) {
          if (r.data instanceof Uint8Array) {
            try {
              gens.push({ idx: r.idx, entry: parseAgyMeta(r.data, false) });
            } catch { throw new Error("gen_metadata 解析失败"); }
          }
        }
      }

      const steps = [];
      if (tables.has("steps")) {
        for (const r of db.prepare("SELECT idx, metadata AS data FROM steps WHERE metadata IS NOT NULL ORDER BY idx").all()) {
          if (r.data instanceof Uint8Array) {
            try {
              steps.push({ idx: r.idx, entry: parseAgyMeta(r.data, true) });
            } catch { throw new Error("steps 解析失败"); }
          }
        }
      }

      const modelIdToName = new Map();
      for (const { entry } of [...gens, ...steps]) {
        if (entry.modelId > 0 && entry.model) modelIdToName.set(entry.modelId, entry.model);
      }

      // gen_metadata 与 steps 的 idx 是两套独立编号，同一次调用会在两张表里各记一次。
      // steps 带精确时间戳 → 以 steps 为准；gen 按用量指纹匹配到 step 后只提供模型名，匹配不到的才单独计入。
      const toItems = (list, tag) =>
        list.flatMap(({ idx, entry }) =>
          entry.usages.map((u, uIdx) => ({
            key: `agy2:${convId}:${tag}:${idx}:${uIdx}`,
            ts: entry.tsMs,
            model: entry.model,
            mid: pNum(u, 1) || entry.modelId,
            u,
          }))
        );
      const stepItems = toItems(steps, "s");
      const pool = new Map();
      for (const it of stepItems) {
        const s = agyUsageSig(it.u);
        if (!pool.has(s)) pool.set(s, []);
        pool.get(s).push(it);
      }
      const finalItems = [...stepItems];
      for (const g of toItems(gens, "g")) {
        const arr = pool.get(agyUsageSig(g.u));
        if (arr?.length) {
          const s = arr.shift();
          if (!s.model) s.model = g.model;
          if (!s.ts) s.ts = g.ts;
        } else {
          finalItems.push(g);
        }
      }

      const newKeys = new Set();
      for (const it of finalItems) {
        const u = it.u;
        const uncachedIn = toInt(pNum(u, 2));
        const cw = toInt(pNum(u, 4));
        const cr = toInt(pNum(u, 5));
        const out = toInt(Math.max(pNum(u, 3), pNum(u, 9) + pNum(u, 10)));
        const reas = Math.min(out, toInt(pNum(u, 9)));
        if (uncachedIn + cr + cw + out === 0) continue;
        const model =
          it.model ||
          modelIdToName.get(it.mid) ||
          AGY_MODEL_IDS[it.mid] ||
          (it.mid ? `antigravity-model-${it.mid}` : "antigravity-unknown");
        const ts = it.ts || trajTs || fallbackTs;
        newKeys.add(it.key);
        if (putRecord(records, it.key, [ts, "Antigravity", "Antigravity", model, uncachedIn, cr, cw, out, reas], ctx) === "added") {
          imported++;
        }
      }

      // 清理：旧版重复计数的 agy: 记录，以及后来被 step 匹配掉的 gen 记录
      for (const k of keysByConv.get(convId) || []) {
        if (newKeys.has(k)) continue;
        if (newKeys.size && (k.startsWith("agy:") || k.includes(":g:"))) {
          if (records[k]) {
            removed++;
            ctx.dirty = true;
          }
          delete records[k];
        }
      }
      db?.close();
      db = null;
      const postSig = fileSig(dbPath, true);
      if (postSig && sig === postSig) ctx.cacheFiles[cacheKey] = postSig;
    } catch {
      failed++;
      continue;
    } finally {
      try {
        db?.close();
      } catch {}
      cleanup();
    }
  }
  return { imported, cached, removedDuplicates: removed, failedDbs: failed };
}

// ---------- 5. Codex Scanner ----------
function scanCodex(cfg, records, ctx) {
  if (!cfg?.enabled) return { imported: 0, skipped: true };
  const dirs = [expandEnv(cfg.sessionsDir), expandEnv(cfg.archivedSessionsDir)].filter((d) => d && fs.existsSync(d));
  if (!dirs.length) return { imported: 0, missing: true };

  // Codex 新版把会话压成 .jsonl.zst，归档后会挪到 archived_sessions
  const isRollout = (name) => name.endsWith(".jsonl") || name.endsWith(".jsonl.zst");
  const files = dirs.flatMap((d) => walkFiles(d, isRollout));
  let imported = 0;
  let cached = 0;
  for (const f of files) {
    const cacheKey = `codex:${path.resolve(f).toLowerCase()}`;
    ctx.seenCacheKeys?.add(cacheKey);
    const sig = fileSig(f);
    if (!ctx.fullScan && sig && ctx.cacheFiles[cacheKey] === sig) {
      cached++;
      continue;
    }
    let lines;
    try {
      lines = readMaybeZstd(f).split("\n");
    } catch {
      continue;
    }
    let currentModel = "codex-unknown";
    let provider = "OpenAI Codex";
    let prevTotal = null;
    for (const rawLine of lines) {
      if (!rawLine.trim()) continue;
      let o;
      try {
        o = JSON.parse(rawLine);
      } catch {
        continue;
      }
      if (o.type === "session_meta" && o.payload?.model_provider) {
        const mp = String(o.payload.model_provider).trim();
        provider = mp === "openai" ? "OpenAI Codex" : `Codex·${mp}`;
        continue;
      }
      if (o.type === "turn_context" && o.payload?.model) {
        currentModel = String(o.payload.model);
        continue;
      }
      if (o.type === "event_msg" && o.payload?.type === "token_count" && o.payload?.info?.last_token_usage) {
        // 同一次调用会重复推送 token_count（累计值不变），跳过
        const totalSig = JSON.stringify(o.payload.info.total_token_usage ?? null);
        if (o.payload.info.total_token_usage && totalSig === prevTotal) continue;
        prevTotal = totalSig;

        const u = o.payload.info.last_token_usage;
        const totalIn = toInt(u.input_tokens);
        const cr = toInt(u.cached_input_tokens);
        const cw = toInt(u.cache_write_input_tokens);
        const uncachedIn = Math.max(0, totalIn - cr - cw);
        const out = toInt(u.output_tokens);
        const reas = Math.min(out, toInt(u.reasoning_output_tokens));
        if (uncachedIn + cr + cw + out === 0) continue;
        const ts = Date.parse(o.timestamp || "");
        if (!Number.isFinite(ts) || ts <= 0) continue;
        // 键不依赖文件名：会话被压缩/归档/分叉复制后仍能去重
        const key = `codex:${ts}:${totalIn}:${cr}:${cw}:${out}`;
        if (putRecord(records, key, [ts, "Codex", provider, currentModel, uncachedIn, cr, cw, out, reas], ctx) === "added") {
          imported++;
        }
      }
    }
    if (sig) ctx.cacheFiles[cacheKey] = sig;
  }
  return { imported, cached };
}

// ---------- 6. CodeBuddy (VS Code / JetBrains 插件) Scanner ----------
// 数据在 %LOCALAPPDATA%\CodeBuddyExtension\Data\<uid>\<IDE>\<uid>\history\<ws>\<conv>\messages\*.json
// 每个请求最后一条 assistant 消息的 extra.statsSnapshot 是该请求全部 agent 步骤的累计用量
function scanCodeBuddy(cfg, records, ctx) {
  if (!cfg?.enabled) return { imported: 0, skipped: true };
  const dirs = (Array.isArray(cfg.dataDirs) ? cfg.dataDirs : []).map(expandEnv).filter((d) => d && fs.existsSync(d));
  if (!dirs.length) return { imported: 0, missing: true };

  const files = dirs.flatMap((d) =>
    walkFiles(
      d,
      (name, full) => name.endsWith(".json") && path.basename(path.dirname(full)) === "messages",
      [],
      (name) => name === "file-tree" || name === "file-changes" || name === "node_modules"
    )
  );
  let imported = 0;
  let cached = 0;
  for (const f of files) {
    const cacheKey = `codebuddy:${path.resolve(f).toLowerCase()}`;
    ctx.seenCacheKeys?.add(cacheKey);
    const sig = fileSig(f);
    if (!ctx.fullScan && sig && ctx.cacheFiles[cacheKey] === sig) {
      cached++;
      continue;
    }
    let text;
    try {
      text = fs.readFileSync(f, "utf8");
    } catch {
      continue;
    }
    if (!text.includes("statsSnapshot")) {
      if (sig) ctx.cacheFiles[cacheKey] = sig;
      continue;
    }
    let o;
    let e;
    try {
      o = JSON.parse(text);
      e = typeof o.extra === "string" ? JSON.parse(o.extra) : o.extra;
    } catch {
      continue;
    }
    const s = e?.statsSnapshot;
    if (!s) {
      if (sig) ctx.cacheFiles[cacheKey] = sig;
      continue;
    }
    const totalIn = toInt(s.inputTokens);
    const cr = toInt(s.cachedInputTokens);
    const cw = toInt(s.cacheWriteTokens);
    const uncachedIn = Math.max(0, totalIn - cr - cw);
    const out = toInt(s.outputTokens);
    const reas = Math.min(out, toInt(s.thinkingTokens));
    if (uncachedIn + cr + cw + out === 0) {
      if (sig) ctx.cacheFiles[cacheKey] = sig;
      continue;
    }
    const ts = Date.parse(o.createdAt || "");
    if (!Number.isFinite(ts) || ts <= 0) continue;

    const parts = f.split(path.sep);
    const hIdx = parts.lastIndexOf("history");
    const ide = hIdx >= 2 ? parts[hIdx - 2] : "";
    const app = ide ? `CodeBuddy (${ide})` : "CodeBuddy";
    const model = String(e.modelId || e.modelName || "unknown").trim();
    const calls = toInt(e.agentMessageCount) || 1;
    const key = `codebuddy:${e.requestId || o.id}`;
    const rec = [ts, app, "腾讯云 CodeBuddy", model, uncachedIn, cr, cw, out, reas, calls];
    const prev = records[key];
    if (!prev) {
      imported++;
      records[key] = rec;
      ctx.dirty = true;
    } else if (uncachedIn + cr + cw + out >= prev[4] + prev[5] + prev[6] + prev[7] && !recordsEqual(prev, rec)) {
      records[key] = rec;
      ctx.dirty = true;
    }
    if (sig) ctx.cacheFiles[cacheKey] = sig;
  }
  return { imported, cached };
}

// ---------- Pricing & Aggregation ----------
function resolvePrice(modelName, priceModels) {
  const raw = String(modelName || "").toLowerCase().trim().replace(/[\u2010-\u2015\u2212]/g, "-");
  const stripped = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  const base = stripped.replace(/(?:-(?:extra-low|low|medium|high|xhigh|max|tiered|control|thinking|agent|orchestrator))+$/, "");
  return priceModels[raw] || priceModels[stripped] || priceModels[base] || null;
}

function calcCostUsd(b, p) {
  const crRate = p.cacheRead ?? p.in * 0.1;
  const cwRate = p.cacheWrite ?? p.in * 1.25;
  return Math.round(b.i * p.in + b.cr * crRate + b.cw * cwRate + b.o * p.out) / 1e6;
}

// 模型别名：把来源里记成 unknown / auto 之类的名字按 config.json 映射成真实模型
function loadModelAliases(cfg) {
  const map = new Map();
  for (const r of Array.isArray(cfg.modelAliases) ? cfg.modelAliases : []) {
    if (r?.app && r.model && r.as) {
      map.set(`${normModelName(r.app)}|${normModelName(r.model)}`, normModelName(r.as));
    }
  }
  return map;
}

function buildDailyAggregates(records, prices, aliases = new Map()) {
const priceModels = Object.create(null);
  for (const [k, v] of Object.entries(prices.models || {})) {
    priceModels[normModelName(k)] = v;
  }

  // Group by date|app|provider|model -> compact row
  const buckets = new Map();
  const unpriced = new Map();
  let minTs = Infinity;
  let maxTs = 0;

  for (const rec of Object.values(records)) {
    const ts = rec[0];
    if (!Number.isFinite(ts) || ts <= 0) continue;
    if (ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;
    const date = localDateKey(ts);
    const app = rec[1];
    const prov = rec[2];
    // 别名只影响看板统计，不改写归档里的原始记录
    const rawModel = normModelName(rec[3]);
    const model = aliases.get(`${normModelName(app)}|${rawModel}`) || rawModel;
    const key = `${date}\u0000${app}\u0000${prov}\u0000${model}`;
    let b = buckets.get(key);
    if (!b) {
      b = { d: date, a: app, p: prov, m: model, n: 0, i: 0, cr: 0, cw: 0, o: 0, r: 0, c: 0 };
      buckets.set(key, b);
    }
    b.n += toInt(rec[9]) || 1;
    b.i += rec[4];
    b.cr += rec[5];
    b.cw += rec[6];
    b.o += rec[7];
    b.r += rec[8];
  }

  // 按日和模型合计后再定价，避免每条请求都匹配一次单价。
  for (const b of buckets.values()) {
    const price = resolvePrice(b.m, priceModels);
    if (price) {
      b.c = calcCostUsd(b, price);
      // 缓存读取按更低单价计费省下的钱，减去缓存写入比普通输入多付的钱
      b.sv = Math.round(b.cr * Math.max(0, price.in - (price.cacheRead ?? price.in * 0.1))) / 1e6;
      b.sw = Math.round(b.cw * Math.max(0, (price.cacheWrite ?? price.in * 1.25) - price.in)) / 1e6;
    } else {
      b.u = 1;
      unpriced.set(b.m, (unpriced.get(b.m) || 0) + b.i + b.cr + b.cw + b.o);
    }
  }
  const rows = [...buckets.values()]
    .sort((x, y) => (x.d < y.d ? -1 : x.d > y.d ? 1 : 0));

  return {
    generatedAt: new Date().toISOString(),
    usdToCny: Number(prices.usdToCny) || 7.25,
    totalRecords: Object.keys(records).length,
    minDate: Number.isFinite(minTs) ? localDateKey(minTs) : null,
    maxDate: maxTs > 0 ? localDateKey(maxTs) : null,
    unpricedModels: [...unpriced.entries()].sort((a, b) => b[1] - a[1]).map(([m, t]) => ({ m, t })),
    rows,
  };
}

// 防止定时任务和手动刷新同时跑，互相覆盖归档
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function acquireLock() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(LOCK_PATH, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      let stale = false;
      try {
        const ageMs = Date.now() - fs.statSync(LOCK_PATH).mtimeMs;
        const pidText = fs.readFileSync(LOCK_PATH, "utf8").trim();
        const lockPid = /^\d+$/.test(pidText) ? Number(pidText) : 0;
        stale = ageMs > 10 * 60 * 1000 || (lockPid > 0 && lockPid !== process.pid && !isPidAlive(lockPid));
      } catch {
        stale = true;
      }
      if (!stale) return false;
      try {
        fs.rmSync(LOCK_PATH, { force: true });
      } catch {}
    }
  }
  return false;
}

function safeScan(name, fn, cfg, records, ctx) {
  try {
    return fn(cfg, records, ctx);
  } catch (err) {
    return { imported: 0, error: `${name}: ${err.message}` };
  }
}

function cleanStaleTmp() {
  if (!fs.existsSync(TMP_DIR)) return;
  try {
    const now = Date.now();
    for (const ent of fs.readdirSync(TMP_DIR)) {
      const full = path.join(TMP_DIR, ent);
      try {
        if (now - fs.statSync(full).mtimeMs > 60 * 60 * 1000) fs.rmSync(full, { force: true });
      } catch {}
    }
    if (fs.readdirSync(TMP_DIR).length === 0) fs.rmdirSync(TMP_DIR);
  } catch {}
}

function main() {
  if (!acquireLock()) {
    process.stderr.write("另一个同步进程正在运行，本次跳过。\n");
    return;
  }
  try {
    run();
  } finally {
    cleanStaleTmp();
    try {
      fs.rmSync(LOCK_PATH, { force: true });
    } catch {}
  }
}

function loadCustomScanners() {
  const out = [];
  const seenIds = new Set();
  for (const dir of SCANNERS_DIRS) {
    if (!fs.existsSync(dir)) continue;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".cjs")) continue;
      const full = path.join(dir, ent.name);
    try {
      const mod = require(full);
      if (mod && typeof mod.id === "string" && typeof mod.scan === "function") {
        out.push({
          id: mod.id.trim(),
          displayName: String(mod.displayName || mod.id).trim(),
          keyPrefix: String(mod.keyPrefix || (mod.id.trim() + ":")),
          scan: mod.scan,
        });
      }
      } catch {}
    }
  }
  return out.filter((x) => { if (seenIds.has(x.id)) return false; seenIds.add(x.id); return true; });
}

function detectLocalAgents(configuredIds) {
  const candidates = [
    { id: "cursor", name: "Cursor", paths: ["${APPDATA}\\Cursor\\User\\globalStorage", "${USERPROFILE}\\.cursor"] },
    { id: "qoder", name: "Qoder", paths: ["${USERPROFILE}\\.qoder"] },
    { id: "windsurf", name: "Windsurf", paths: ["${APPDATA}\\Windsurf", "${USERPROFILE}\\.codeium\\windsurf"] },
    { id: "trae", name: "Trae", paths: ["${APPDATA}\\Trae", "${USERPROFILE}\\.trae"] },
    { id: "opencode", name: "OpenCode", paths: ["${USERPROFILE}\\.local\\share\\opencode", "${USERPROFILE}\\.opencode"] },
    { id: "cline", name: "Cline / Roo Code", paths: ["${APPDATA}\\Code\\User\\globalStorage\\saoudrizwan.claude-dev", "${APPDATA}\\Code\\User\\globalStorage\\rooveterinaryinc.roo-cline"] },
    { id: "t3code", name: "T3 Code", paths: ["${USERPROFILE}\\.t3\\userdata\\statev2.sqlite"] },
    { id: "kiro", name: "Kiro", paths: ["${APPDATA}\\Kiro", "${USERPROFILE}\\.kiro"] },
  ];
  const found = [];
  for (const c of candidates) {
    if (configuredIds.has(c.id)) continue;
    const hit = c.paths.map(expandEnv).find((p) => p && fs.existsSync(p));
    if (hit) found.push({ id: c.id, name: c.name, detectedPath: hit });
  }
  return found;
}

function run() {
  const fullScan = process.argv.includes("--full") || process.argv.includes("--no-cache");
  if (!fs.existsSync(CONFIG_PATH) && fs.existsSync(CONFIG_EXAMPLE_PATH)) {
    fs.copyFileSync(CONFIG_EXAMPLE_PATH, CONFIG_PATH);
  }
  const cfg = readRequiredJson(CONFIG_PATH);
  if (!isObject(cfg?.sources)) throw new Error("config.json 缺少有效的 sources 配置");
  const prices = readRequiredJson(PRICES_PATH);
  validatePrices(prices);
  const tpl = fs.readFileSync(TEMPLATE_PATH, "utf8");
  if (tpl.split("__USAGE_DATA_JSON__").length !== 2) throw new Error("template.html 需要唯一的数据占位符");
  const archive = loadArchive(ARCHIVE_PATH);
  const records = archive.records;

  const rawCache = loadJson(SCAN_CACHE_PATH, null);
  // 归档被移走、恢复旧版或写入中断后，不能复用另一份归档的文件签名。
  const archiveSig = fileSig(ARCHIVE_PATH);
  const cacheValid = !fullScan && archiveSig && rawCache?.version === SCAN_CACHE_VERSION &&
    rawCache.archiveSig === archiveSig && isObject(rawCache.files);
  const cacheFiles = cacheValid ? { ...rawCache.files } : {};
  const ctx = { dirty: !archiveSig, cacheFiles, fullScan, seenCacheKeys: new Set() };

  const s = cfg.sources || {};
  const stats = {
    zcode: safeScan("zcode", scanZCode, s.zcode, records, ctx),
    dsh: safeScan("dsh", scanDsh, s.dsh, records, ctx),
    claude: safeScan("claude", scanClaude, s.claude, records, ctx),
    antigravity: safeScan("antigravity", scanAntigravity, s.antigravity, records, ctx),
    codex: safeScan("codex", scanCodex, s.codex, records, ctx),
    codebuddy: safeScan("codebuddy", scanCodeBuddy, s.codebuddy, records, ctx),
  };

  // 加载 scanners/*.cjs 自定义扩展扫描器
  const customScanners = loadCustomScanners();
  const scannerHelpers = { expandEnv, fileSig, walkFiles, openSqliteReadOnly, putRecord, toInt, loadJson, readMaybeZstd };
  const prefixBySource = { zcode: "zcode:", dsh: "dsh:", claude: "claude:", antigravity: "agy:", codex: "codex:", codebuddy: "codebuddy:" };
  const sourceLabels = { zcode: "ZCode", dsh: "DSH", claude: "Claude Code", antigravity: "Antigravity", codex: "Codex", codebuddy: "CodeBuddy" };
  for (const cs of customScanners) {
    if (stats[cs.id]) continue;
    prefixBySource[cs.id] = cs.keyPrefix;
    sourceLabels[cs.id] = cs.displayName;
    const scfg = s[cs.id] || { enabled: true };
    stats[cs.id] = safeScan(cs.id, (c, recs, cx) => cs.scan(c, recs, cx, scannerHelpers), scfg, records, ctx);
  }

  // 清理已启用且正常扫描的数据源中已从磁盘删除的过期缓存键，防止 scan-cache.json 无限膨胀
  const activePrefixes = [];
  for (const [name, result] of Object.entries(stats)) {
    if (!result.skipped && !result.missing && !result.error && prefixBySource[name]) activePrefixes.push(prefixBySource[name]);
  }
  let prunedCacheKeys = 0;
  for (const k of Object.keys(cacheFiles)) {
    if (activePrefixes.some((p) => k.startsWith(p)) && !ctx.seenCacheKeys.has(k)) {
      delete cacheFiles[k];
      prunedCacheKeys++;
    }
  }

  // 统计各来源历史归档条数，用于区分「已归档停扫」和「从未启用」
  const archivedBySource = Object.fromEntries(Object.keys(stats).map((k) => [k, 0]));
  for (const k of Object.keys(records)) {
    if (k.startsWith("zcode:")) archivedBySource.zcode++;
    else if (k.startsWith("dsh:")) archivedBySource.dsh++;
    else if (k.startsWith("claude:")) archivedBySource.claude++;
    else if (k.startsWith("agy:") || k.startsWith("agy2:")) archivedBySource.antigravity++;
    else if (k.startsWith("codex:")) archivedBySource.codex++;
    else if (k.startsWith("codebuddy:")) archivedBySource.codebuddy++;
    else {
      for (const cs of customScanners) {
        if (k.startsWith(cs.keyPrefix)) { archivedBySource[cs.id]++; break; }
      }
    }
  }

  const pkg = loadJson(PKG_PATH, {}) || {};
  const payload = buildDailyAggregates(records, prices, loadModelAliases(cfg));
  payload.appVersion = String(pkg.version || "2.0.0").replace(/^v/i, "");
  payload.author = typeof pkg.author === "string" ? pkg.author : (pkg.author?.name || "Yaoguang-Lili");
  payload.homepage = String(pkg.homepage || "https://github.com/Yaoguang-Lili/ai-usage-dashboard");
  payload.rootDir = ROOT_DIR;
  payload.updater = cfg.updater || { repo: "", mirrorMode: "auto", customMirror: "" };
  payload.detectedTools = detectLocalAgents(new Set(Object.keys(stats)));
  payload.subscriptions = Array.isArray(cfg.subscriptions) ? cfg.subscriptions : [];
  payload.sources = Object.entries(stats).map(([name, result]) => ({
    name,
    label: sourceLabels[name] || name,
    imported: result.imported,
    archived: archivedBySource[name] || 0,
    status: result.skipped
      ? (archivedBySource[name] > 0 ? "archived" : "disabled")
      : result.missing
      ? "missing"
      : result.error || result.failedDbs
      ? "warning"
      : "ok",
  }));
  if (!payload.totalRecords && rawCache && !archiveSig && fs.existsSync(DASHBOARD_PATH)) {
    throw new Error("归档丢失且没有可恢复的记录，已保留上一次看板");
  }
  if (ctx.dirty) {
    archive.updatedAt = new Date().toISOString();
    archive.records = records;
    saveJsonAtomic(ARCHIVE_PATH, archive);
  }
  if (!cacheValid || ctx.dirty || JSON.stringify(cacheFiles) !== JSON.stringify(rawCache.files)) {
    saveJsonAtomic(SCAN_CACHE_PATH, { version: SCAN_CACHE_VERSION, archiveSig: fileSig(ARCHIVE_PATH), files: cacheFiles });
  }

  const json = JSON.stringify(payload).replace(/</g, "\\u003c");
  saveTextAtomic(DASHBOARD_PATH, tpl.replace("__USAGE_DATA_JSON__", () => json));

  const summary = {
    archivePath: ARCHIVE_PATH,
    dashboardPath: DASHBOARD_PATH,
    archiveSaved: ctx.dirty,
    totalArchivedRecords: payload.totalRecords,
    dateRange: `${payload.minDate} ~ ${payload.maxDate}`,
    aggregatedRows: payload.rows.length,
    unpricedModels: payload.unpricedModels.slice(0, 10),
    prunedCacheKeys,
    scanStats: stats,
  };
  process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
}

main();
