"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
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
const USER_PRICES_PATH = path.join(DATA_DIR, "user-prices.json");
const ARCHIVE_PATH = path.join(DATA_DIR, "archive.json");
const ARCHIVE_DB_PATH = path.join(DATA_DIR, "archive.sqlite");
const SCAN_CACHE_PATH = path.join(DATA_DIR, "scan-cache.json");
const TEMPLATE_PATH = path.join(APP_DIR, "template.html");
const DASHBOARD_PATH = path.join(USER_DIR, "dashboard.html");
const TMP_DIR = path.join(DATA_DIR, ".tmp");
const LOCK_PATH = path.join(DATA_DIR, ".sync.lock");

const SCAN_CACHE_VERSION = 3;
const STREAM_CHUNK_BYTES = 64 * 1024;
const JSON_MIRROR_MAX_RECORDS = 2500;
const JSON_MIRROR_INTERVAL_MS = 12 * 60 * 60 * 1000;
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

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function loadJson(p, fallback) {
  try {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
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
    if (!isObject(p) || [p.in, p.out, p.cacheRead ?? 0, p.cacheWrite ?? 0].some((v) => !Number.isFinite(v) || v < 0)) {
      throw new Error(`prices.json 单价异常：${model}`);
    }
  }
}

function mergeUserPrices(basePrices) {
  const userObj = loadJson(USER_PRICES_PATH, null);
  if (!isObject(userObj)) return { merged: basePrices, userPrices: {} };
  const mergedModels = { ...basePrices.models };
  const cleanUserModels = {};
  if (isObject(userObj.models)) {
    for (const [m, p] of Object.entries(userObj.models)) {
      if (isObject(p) && [p.in, p.out, p.cacheRead ?? 0, p.cacheWrite ?? 0].every((v) => Number.isFinite(v) && v >= 0)) {
        const entry = {
          in: Number(p.in),
          out: Number(p.out),
          cacheRead: Number(p.cacheRead ?? p.in * 0.1),
          cacheWrite: Number(p.cacheWrite ?? p.in * 1.25),
        };
        mergedModels[normModelName(m)] = entry;
        cleanUserModels[normModelName(m)] = entry;
      }
    }
  }
  const usdToCny = Number.isFinite(userObj.usdToCny) && userObj.usdToCny > 0 ? Number(userObj.usdToCny) : basePrices.usdToCny;
  return {
    merged: { ...basePrices, usdToCny, models: mergedModels },
    userPrices: cleanUserModels,
  };
}

function isValidRecordTuple(r) {
  return (
    Array.isArray(r) &&
    r.length >= 9 &&
    Number.isSafeInteger(r[0]) &&
    r[0] > 0 &&
    r[0] <= 8640000000000000 &&
    r.slice(1, 4).every((v) => typeof v === "string") &&
    r.slice(4, 10).every((v) => !Number.isNaN(v) && Number.isSafeInteger(v) && v >= 0)
  );
}

// 归档文件保护：存在但损坏时绝不静默清空，防止覆盖已卸载工具的历史数据
function loadArchive(p) {
  if (!fs.existsSync(p)) return { version: 1, updatedAt: null, records: {} };
  const parsed = readRequiredJson(p);
  if (parsed?.version !== 1 || !isObject(parsed.records)) {
    throw new Error("archive.json 格式异常，已中止写入以防丢失历史数据");
  }
  for (const r of Object.values(parsed.records)) {
    if (!isValidRecordTuple(r)) {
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
      sleepSync(50 * (i + 1));
    }
  }
}

function saveBufferAtomic(p, buf) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, buf);
  renameWithRetry(tmp, p);
}

function saveTextAtomic(p, text) {
  saveBufferAtomic(p, Buffer.from(text, "utf8"));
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
  return (
    String(m || "unknown")
      .trim()
      .replace(/[\u2010-\u2015\u2212]/g, "-")
      .toLowerCase() || "unknown"
  );
}

function localDateKey(tsMs) {
  const d = new Date(tsMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function extractKeyPrefix(key) {
  const idx = key.indexOf(":");
  return idx >= 0 ? key.slice(0, idx + 1) : key.slice(0, 24);
}

// ---------- L3 SQLite WAL Archive Engine ----------
function openArchiveStore(fullScan) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const hadJson = fs.existsSync(ARCHIVE_PATH);
  const hadDb = fs.existsSync(ARCHIVE_DB_PATH);
  const rawLegacyCache = loadJson(SCAN_CACHE_PATH, null);

  // 若无 SQLite 库但已有旧版 archive.json，先严格校验防损坏覆盖
  let initialParsedJson = null;
  if (!hadDb && hadJson) {
    initialParsedJson = loadArchive(ARCHIVE_PATH);
  }

  const db = new DatabaseSync(ARCHIVE_DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS records (
      key TEXT PRIMARY KEY,
      key_prefix TEXT NOT NULL,
      ts INTEGER NOT NULL,
      date TEXT NOT NULL,
      app TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      uncached_in INTEGER NOT NULL,
      cache_read INTEGER NOT NULL,
      cache_write INTEGER NOT NULL,
      out_tokens INTEGER NOT NULL,
      reasoning INTEGER NOT NULL,
      calls INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_records_date ON records(date);
    CREATE INDEX IF NOT EXISTS idx_records_prefix ON records(key_prefix);
    CREATE TABLE IF NOT EXISTS daily_rollups (
      date TEXT NOT NULL,
      app TEXT NOT NULL,
      provider TEXT NOT NULL,
      raw_model TEXT NOT NULL,
      calls INTEGER NOT NULL,
      uncached_in INTEGER NOT NULL,
      cache_read INTEGER NOT NULL,
      cache_write INTEGER NOT NULL,
      out_tokens INTEGER NOT NULL,
      reasoning INTEGER NOT NULL,
      PRIMARY KEY (date, app, provider, raw_model)
    );
    CREATE TABLE IF NOT EXISTS file_cursors (
      cache_key TEXT PRIMARY KEY,
      sig TEXT NOT NULL,
      byte_offset INTEGER NOT NULL DEFAULT 0,
      head_hash TEXT NOT NULL DEFAULT '',
      matched_count INTEGER NOT NULL DEFAULT 0
    );
  `);

  const stmtGetMeta = db.prepare("SELECT value FROM meta WHERE key = ?");
  const stmtSetMeta = db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)");
  const getMeta = (k) => stmtGetMeta.get(k)?.value ?? null;
  const setMeta = (k, v) => stmtSetMeta.run(k, String(v));

  const stmtInsertRec = db.prepare(`
    INSERT OR REPLACE INTO records(
      key, key_prefix, ts, date, app, provider, model,
      uncached_in, cache_read, cache_write, out_tokens, reasoning, calls
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtDeleteRec = db.prepare("DELETE FROM records WHERE key = ?");
  const stmtGetRec = db.prepare(`
    SELECT ts, date, app, provider, model, uncached_in, cache_read, cache_write, out_tokens, reasoning, calls
    FROM records WHERE key = ?
  `);
  const stmtDeleteRollupDate = db.prepare("DELETE FROM daily_rollups WHERE date = ?");
  const stmtRebuildRollupDate = db.prepare(`
    INSERT INTO daily_rollups(date, app, provider, raw_model, calls, uncached_in, cache_read, cache_write, out_tokens, reasoning)
    SELECT date, app, provider, model,
           SUM(calls), SUM(uncached_in), SUM(cache_read), SUM(cache_write), SUM(out_tokens), SUM(reasoning)
    FROM records WHERE date = ?
    GROUP BY date, app, provider, model
  `);
  const stmtRebuildAllRollups = db.prepare(`
    INSERT INTO daily_rollups(date, app, provider, raw_model, calls, uncached_in, cache_read, cache_write, out_tokens, reasoning)
    SELECT date, app, provider, model,
           SUM(calls), SUM(uncached_in), SUM(cache_read), SUM(cache_write), SUM(out_tokens), SUM(reasoning)
    FROM records
    GROUP BY date, app, provider, model
  `);

  function bulkImportFromParsed(parsed, jsonSig, clearCursors) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("DELETE FROM records; DELETE FROM daily_rollups;");
      if (clearCursors) db.exec("DELETE FROM file_cursors;");
      for (const [k, r] of Object.entries(parsed.records)) {
        const ts = r[0];
        const calls = toInt(r[9]) || 1;
        stmtInsertRec.run(k, extractKeyPrefix(k), ts, localDateKey(ts), r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], calls);
      }
      stmtRebuildAllRollups.run();
      if (jsonSig) setMeta("archive_json_sig", jsonSig);
      setMeta("last_json_export_ms", String(Date.now()));
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  const currentJsonSig = hadJson ? fileSig(ARCHIVE_PATH) : null;
  const storedJsonSig = getMeta("archive_json_sig");

  if (!hadDb && hadJson && initialParsedJson) {
    const recCount = Object.keys(initialParsedJson.records).length;
    const preMigrateBak = path.join(DATA_DIR, "archive.pre-sqlite-backup.json.gz");
    if (recCount > 100 && !fs.existsSync(preMigrateBak)) {
      try {
        saveBufferAtomic(preMigrateBak, zlib.gzipSync(fs.readFileSync(ARCHIVE_PATH)));
      } catch {}
    }
    bulkImportFromParsed(initialParsedJson, currentJsonSig, true);
    // 无损继承旧版 scan-cache.json (v2) 签名，避免升级后首次同步全盘重扫
    if (rawLegacyCache?.version === 2 && rawLegacyCache.archiveSig === currentJsonSig && isObject(rawLegacyCache.files)) {
      const stmtUpsertCur = db.prepare("INSERT OR REPLACE INTO file_cursors(cache_key, sig, byte_offset, head_hash, matched_count) VALUES (?, ?, 0, '', ?)");
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const [ck, cv] of Object.entries(rawLegacyCache.files)) {
          if (typeof cv === "string" && cv) stmtUpsertCur.run(ck, cv, 0);
          else if (isObject(cv) && typeof cv.sig === "string" && cv.sig) stmtUpsertCur.run(ck, cv.sig, toInt(cv.count));
        }
        db.exec("COMMIT");
      } catch {
        try { db.exec("ROLLBACK"); } catch {}
      }
    }
  } else if (hadDb && hadJson && currentJsonSig !== storedJsonSig) {
    // 用户手动恢复或外部替换了 archive.json -> 严格校验并同步回 SQLite、清空扫描缓存
    let restored;
    try {
      restored = loadArchive(ARCHIVE_PATH);
    } catch (err) {
      db.close();
      throw err;
    }
    bulkImportFromParsed(restored, currentJsonSig, true);
  }

  // 读取文件游标表（常规 <1 万行，耗时 ~3ms）
  const cursorMap = new Map();
  if (!fullScan) {
    for (const row of db.prepare("SELECT cache_key, sig, byte_offset, head_hash, matched_count FROM file_cursors").all()) {
      cursorMap.set(row.cache_key, {
        sig: row.sig,
        byteOffset: row.byte_offset,
        headHash: row.head_hash,
        count: row.matched_count,
      });
    }
  }
  const dirtyCursors = new Map();
  const deletedCursors = new Set();

  // 向后兼容 ctx.cacheFiles（支持旧式 string sig 与 { sig, count } 对象读写）
  const cacheFilesProxy = new Proxy(Object.create(null), {
    get(_, prop) {
      if (typeof prop !== "string") return undefined;
      const c = cursorMap.get(prop);
      if (!c) return undefined;
      return prop.includes(":usage-v1:") ? { sig: c.sig, count: c.count } : c.sig;
    },
    set(_, prop, val) {
      if (typeof prop !== "string") return true;
      let entry;
      if (typeof val === "string") {
        entry = { sig: val, byteOffset: 0, headHash: "", count: 0 };
      } else if (isObject(val)) {
        entry = {
          sig: String(val.sig || ""),
          byteOffset: toInt(val.byteOffset),
          headHash: String(val.headHash || ""),
          count: toInt(val.count),
        };
      } else {
        return true;
      }
      const prev = cursorMap.get(prop);
      if (!prev || prev.sig !== entry.sig || prev.byteOffset !== entry.byteOffset || prev.headHash !== entry.headHash || prev.count !== entry.count) {
        cursorMap.set(prop, entry);
        dirtyCursors.set(prop, entry);
        deletedCursors.delete(prop);
      }
      return true;
    },
    deleteProperty(_, prop) {
      if (typeof prop === "string" && cursorMap.has(prop)) {
        cursorMap.delete(prop);
        dirtyCursors.delete(prop);
        deletedCursors.add(prop);
      }
      return true;
    },
    ownKeys() {
      return [...cursorMap.keys()];
    },
    getOwnPropertyDescriptor(_, prop) {
      if (typeof prop === "string" && cursorMap.has(prop)) {
        return { configurable: true, enumerable: true, writable: true, value: cacheFilesProxy[prop] };
      }
      return undefined;
    },
  });

  // 延迟按需查询 + 内存写缓冲 recordsProxy，避免每次同步把数万条历史加载进 V8 堆
  const stagedUpserts = new Map();
  const stagedDeletes = new Set();
  const dirtyDates = new Set();

  function rowToTuple(row) {
    if (!row) return undefined;
    return row.calls && row.calls !== 1
      ? [row.ts, row.app, row.provider, row.model, row.uncached_in, row.cache_read, row.cache_write, row.out_tokens, row.reasoning, row.calls]
      : [row.ts, row.app, row.provider, row.model, row.uncached_in, row.cache_read, row.cache_write, row.out_tokens, row.reasoning];
  }

  function getExistingTuple(key) {
    if (stagedDeletes.has(key)) return undefined;
    if (stagedUpserts.has(key)) return stagedUpserts.get(key);
    return rowToTuple(stmtGetRec.get(key));
  }

  const recordsProxy = new Proxy(Object.create(null), {
    get(_, prop) {
      if (typeof prop !== "string") return undefined;
      return getExistingTuple(prop);
    },
    set(_, prop, rec) {
      if (typeof prop !== "string" || !Array.isArray(rec)) return true;
      const prev = getExistingTuple(prop);
      if (prev && recordsEqual(prev, rec)) return true;
      if (prev) dirtyDates.add(localDateKey(prev[0]));
      dirtyDates.add(localDateKey(rec[0]));
      stagedUpserts.set(prop, rec);
      stagedDeletes.delete(prop);
      return true;
    },
    deleteProperty(_, prop) {
      if (typeof prop !== "string") return true;
      const prev = getExistingTuple(prop);
      if (prev) {
        dirtyDates.add(localDateKey(prev[0]));
        stagedUpserts.delete(prop);
        stagedDeletes.add(prop);
      }
      return true;
    },
    has(_, prop) {
      return typeof prop === "string" && getExistingTuple(prop) !== undefined;
    },
    ownKeys() {
      const keys = new Set(db.prepare("SELECT key FROM records").all().map((r) => r.key));
      for (const k of stagedDeletes) keys.delete(k);
      for (const k of stagedUpserts.keys()) keys.add(k);
      return [...keys];
    },
    getOwnPropertyDescriptor(_, prop) {
      const val = typeof prop === "string" ? getExistingTuple(prop) : undefined;
      return val !== undefined ? { configurable: true, enumerable: true, writable: true, value: val } : undefined;
    },
  });

  function getConvKeys(convId) {
    const rows = db.prepare("SELECT key FROM records WHERE (key_prefix = 'agy:' OR key_prefix = 'agy2:') AND key LIKE ?").all(`%:${convId}:%`);
    const set = new Set(rows.map((r) => r.key));
    for (const k of stagedDeletes) set.delete(k);
    for (const k of stagedUpserts.keys()) {
      if ((k.startsWith(`agy:${convId}:`) || k.startsWith(`agy2:${convId}:`))) set.add(k);
    }
    return [...set];
  }

  function hasLegacyAgyConv() {
    const hit = db.prepare("SELECT 1 FROM records WHERE key_prefix = 'agy:' LIMIT 1").get();
    return Boolean(hit);
  }

  function commitChanges(forceExportJson = false) {
    const hasRecordChanges = stagedUpserts.size > 0 || stagedDeletes.size > 0;
    const hasCursorChanges = fullScan || dirtyCursors.size > 0 || deletedCursors.size > 0;
    if (hasRecordChanges || hasCursorChanges) {
      const stmtUpsertCur = db.prepare(
        "INSERT OR REPLACE INTO file_cursors(cache_key, sig, byte_offset, head_hash, matched_count) VALUES (?, ?, ?, ?, ?)"
      );
      const stmtDelCur = db.prepare("DELETE FROM file_cursors WHERE cache_key = ?");
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const k of stagedDeletes) stmtDeleteRec.run(k);
        for (const [k, r] of stagedUpserts) {
          const ts = r[0];
          const calls = toInt(r[9]) || 1;
          stmtInsertRec.run(k, extractKeyPrefix(k), ts, localDateKey(ts), r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], calls);
        }
        for (const d of dirtyDates) {
          stmtDeleteRollupDate.run(d);
          stmtRebuildRollupDate.run(d);
        }
        if (fullScan) {
          db.exec("DELETE FROM file_cursors");
          for (const [ck, c] of cursorMap) {
            if (c.sig) stmtUpsertCur.run(ck, c.sig, c.byteOffset || 0, c.headHash || "", c.count || 0);
          }
        } else {
          for (const ck of deletedCursors) stmtDelCur.run(ck);
          for (const [ck, c] of dirtyCursors) {
            if (c.sig) stmtUpsertCur.run(ck, c.sig, c.byteOffset || 0, c.headHash || "", c.count || 0);
          }
        }
        if (hasRecordChanges) setMeta("updated_at", new Date().toISOString());
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
      stagedUpserts.clear();
      stagedDeletes.clear();
      dirtyDates.clear();
      dirtyCursors.clear();
      deletedCursors.clear();
    }

    // 维护 58 字节轻量指针 stub，替代旧版 1MB+ scan-cache.json 并保持文件存在性契约
    if (!fs.existsSync(SCAN_CACHE_PATH) || rawLegacyCache?.version !== SCAN_CACHE_VERSION) {
      saveJsonAtomic(SCAN_CACHE_PATH, { version: SCAN_CACHE_VERSION, engine: "sqlite", db: "archive.sqlite" });
    }

    // 小库实时镜像 / 大库按 12 小时或显式请求导出便携 archive.json 快照
    const totalCount = db.prepare("SELECT COUNT(*) AS cnt FROM records").get()?.cnt || 0;
    const lastExportMs = Number(getMeta("last_json_export_ms") || 0);
    const shouldMirrorJson =
      forceExportJson ||
      !fs.existsSync(ARCHIVE_PATH) ||
      (hasRecordChanges && (totalCount <= JSON_MIRROR_MAX_RECORDS || Date.now() - lastExportMs > JSON_MIRROR_INTERVAL_MS));

    if (shouldMirrorJson && (hasRecordChanges || !fs.existsSync(ARCHIVE_PATH) || forceExportJson)) {
      const outRecords = Object.create(null);
      const iter = db
        .prepare("SELECT key, ts, app, provider, model, uncached_in, cache_read, cache_write, out_tokens, reasoning, calls FROM records")
        .iterate();
      for (const r of iter) {
        outRecords[r.key] = rowToTuple(r);
      }
      saveJsonAtomic(ARCHIVE_PATH, {
        version: 1,
        updatedAt: getMeta("updated_at") || new Date().toISOString(),
        records: outRecords,
      });
      const newSig = fileSig(ARCHIVE_PATH);
      if (newSig) setMeta("archive_json_sig", newSig);
      setMeta("last_json_export_ms", String(Date.now()));
    }

    return hasRecordChanges;
  }

  function queryPrefixSummary() {
    return db.prepare("SELECT key_prefix AS prefix, MIN(app) AS sampleApp, COUNT(*) AS cnt FROM records GROUP BY key_prefix").all();
  }

  function queryRollupAggregates(prices, aliases) {
    const metaRow = db.prepare("SELECT COUNT(*) AS total, MIN(ts) AS minTs, MAX(ts) AS maxTs FROM records").get() || { total: 0, minTs: null, maxTs: null };
    const rollups = db
      .prepare("SELECT date, app, provider, raw_model, calls, uncached_in, cache_read, cache_write, out_tokens, reasoning FROM daily_rollups")
      .all();
    return buildDailyAggregatesFromRollups(rollups, metaRow, prices, aliases);
  }

  return {
    db,
    hadArchiveAtStart: hadDb || hadJson,
    rawLegacyCache,
    recordsProxy,
    cacheFilesProxy,
    getCursor: (k) => cursorMap.get(k) || null,
    setCursor: (k, entry) => {
      cacheFilesProxy[k] = entry;
    },
    getConvKeys,
    hasLegacyAgyConv,
    commitChanges,
    queryPrefixSummary,
    queryRollupAggregates,
    close: () => {
      try { db.close(); } catch {}
    },
  };
}

// ---------- 64KB Streaming JSONL Reader & Safe SQLite Snapshot ----------
function computeFileHeadHash(fd, fileSize) {
  const len = Math.min(fileSize, 512);
  if (len <= 0) return "";
  const buf = Buffer.allocUnsafe(len);
  const read = fs.readSync(fd, buf, 0, len, 0);
  return createHash("sha256").update(buf.subarray(0, read)).digest("hex").slice(0, 24);
}

// 按 64KB 原始字节块扫描 0x0A 换行符，常数内存处理数百 MB 会话文件，精确记录字节偏移并容忍末尾半包 JSON
function streamJsonlIncremental(filePath, prevCursor, fullScan, onJsonObject) {
  const fd = fs.openSync(filePath, "r");
  try {
    const st = fs.fstatSync(fd);
    const headHash = computeFileHeadHash(fd, st.size);
    const canResume =
      !fullScan &&
      prevCursor &&
      prevCursor.byteOffset > 0 &&
      prevCursor.byteOffset <= st.size &&
      prevCursor.headHash &&
      prevCursor.headHash === headHash;

    const startOffset = canResume ? prevCursor.byteOffset : 0;
    let pos = startOffset;
    let consumedOffset = startOffset;
    let rem = Buffer.alloc(0);
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let validJsonLines = 0;
    let hadNonEmpty = false;

    const handleLine = (lineStr, isTerminated) => {
      const trimmed = lineStr.trim();
      if (!trimmed) return true;
      hadNonEmpty = true;
      if (trimmed[0] !== "{") {
        // 已换行结束的非对象行跳过；末尾未换行的残片保留待下次续读
        return isTerminated;
      }
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        return false;
      }
      if (!isObject(obj)) return isTerminated;
      validJsonLines++;
      onJsonObject(obj);
      return true;
    };

    while (pos < st.size) {
      const toRead = Math.min(STREAM_CHUNK_BYTES, st.size - pos);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const slice = buf.subarray(0, bytesRead);
      const combined = rem.length ? Buffer.concat([rem, slice]) : slice;
      let lineStart = 0;
      let nl;
      while ((nl = combined.indexOf(0x0a, lineStart)) !== -1) {
        const lineBuf = combined.subarray(lineStart, nl);
        const byteLen = nl - lineStart + 1;
        let str = lineBuf.toString("utf8");
        if (consumedOffset === 0 && str.charCodeAt(0) === 0xfeff) str = str.slice(1);
        handleLine(str, true);
        consumedOffset += byteLen;
        lineStart = nl + 1;
      }
      rem = lineStart < combined.length ? Buffer.from(combined.subarray(lineStart)) : Buffer.alloc(0);
      if (rem.length > 32 * 1024 * 1024) {
        consumedOffset += rem.length;
        rem = Buffer.alloc(0);
      }
    }

    if (rem.length > 0) {
      let str = rem.toString("utf8");
      if (consumedOffset === 0 && str.charCodeAt(0) === 0xfeff) str = str.slice(1);
      if (!str.trim()) {
        consumedOffset += rem.length;
      } else if (handleLine(str, false)) {
        consumedOffset += rem.length;
      }
    }

    return {
      resumed: canResume,
      startOffset,
      byteOffset: consumedOffset,
      fileSize: st.size,
      headHash,
      validJsonLines,
      hadNonEmpty,
    };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

// 打开 SQLite 只读；设 busy_timeout，若被宿主独占写锁则带退避重试复制快照（含 -wal/-shm）防页撕裂
function openSqliteReadOnly(dbPath) {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try { db.exec("PRAGMA busy_timeout = 1500;"); } catch {}
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return { db, cleanup() {} };
  } catch (err) {
    try { db?.close(); } catch {}
    if (!/locked|busy/i.test(String(err?.message))) throw err;
  }

  fs.mkdirSync(TMP_DIR, { recursive: true });
  const copy = path.join(TMP_DIR, `${process.pid}-${Date.now()}-${path.basename(dbPath)}`);
  const extras = ["-wal", "-shm"];
  const cleanup = () => {
    for (const f of [copy, ...extras.map((e) => copy + e)]) {
      try { fs.rmSync(f, { force: true }); } catch {}
    }
  };

  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) sleepSync(45 * (attempt + 1));
    let copyDb;
    try {
      fs.copyFileSync(dbPath, copy);
      for (const ext of extras) {
        if (fs.existsSync(dbPath + ext)) fs.copyFileSync(dbPath + ext, copy + ext);
        else try { fs.rmSync(copy + ext, { force: true }); } catch {}
      }
      copyDb = new DatabaseSync(copy, { readOnly: true });
      copyDb.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
      return { db: copyDb, cleanup };
    } catch (err) {
      lastErr = err;
      try { copyDb?.close(); } catch {}
    }
  }
  cleanup();
  throw lastErr;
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
    } else if (ent.isFile() && matcher(ent.name, full)) out.push(full);
  }
  return out;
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
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));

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
        const uncachedIn = Math.max(0, rawIn - cr - cw);
        if (uncachedIn + cr + cw + out === 0) continue;

        const key = `zcode:mu:${r.id}`;
        const prov = formatZCodeProvider(r.provider_id, nameMap);
        const model = String(r.model_id || "unknown").trim();
        if (putRecord(records, key, [ts, "ZCode", prov, model, uncachedIn, cr, cw, out, reas], ctx) === "added") imported++;
      }
    }

    if (tables.has("message")) {
      const sql = Number.isFinite(minModelUsageTs)
        ? `SELECT id, time_created, data FROM message WHERE time_created < ? AND data LIKE '%"tokens"%'`
        : `SELECT id, time_created, data FROM message WHERE data LIKE '%"tokens"%'`;
      const rows = Number.isFinite(minModelUsageTs) ? db.prepare(sql).iterate(minModelUsageTs) : db.prepare(sql).iterate();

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
    try { db?.close(); } catch {}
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
  return { imported, cached, fileCount: files.length };
}

// ---------- 3. Claude Code Scanner (64KB Streaming + byteOffset Incremental) ----------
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
    const prevCur = ctx.getCursor?.(cacheKey);
    if (!ctx.fullScan && sig && prevCur?.sig === sig) {
      cached++;
      continue;
    }
    try {
      const streamRes = streamJsonlIncremental(f, prevCur, ctx.fullScan, (o) => {
        if (o.type !== "assistant" || !o.message?.usage) return;
        const u = o.message.usage;
        const uncachedIn = toInt(u.input_tokens);
        const out = toInt(u.output_tokens);
        const cr = toInt(u.cache_read_input_tokens);
        const cw = toInt(u.cache_creation_input_tokens);
        const reas = Math.min(out, toInt(u.output_tokens_details?.thinking_tokens));
        if (uncachedIn + cr + cw + out === 0) return;

        const ts = Date.parse(o.timestamp || "");
        if (!Number.isFinite(ts) || ts <= 0) return;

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
      });
      if (sig) {
        ctx.setCursor(cacheKey, {
          sig,
          byteOffset: streamRes.byteOffset,
          headHash: streamRes.headHash,
          count: 0,
        });
      }
    } catch {
      continue;
    }
  }
  return { imported, cached, fileCount: files.length };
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
  if (!roots.some((root) => fs.existsSync(root))) return { imported: 0, missing: true };
  for (const r of roots) {
    if (!fs.existsSync(r)) continue;
    for (const f of walkFiles(r, (name, full) => name.endsWith(".db") && full.includes(`${path.sep}conversations${path.sep}`))) {
      dbFiles.set(path.resolve(f).toLowerCase(), f);
    }
  }

  const anyLegacy = ctx.hasLegacyAgyConv ? ctx.hasLegacyAgyConv() : false;

  let imported = 0;
  let removed = 0;
  let failed = 0;
  let cached = 0;
  for (const [normPath, dbPath] of dbFiles) {
    const convId = path.basename(dbPath, ".db");
    const cacheKey = `agy:${normPath}`;
    ctx.seenCacheKeys?.add(cacheKey);
    const sig = fileSig(dbPath, true);
    const convExistingKeys = anyLegacy ? ctx.getConvKeys(convId) : null;
    const hasLegacyForConv = convExistingKeys ? convExistingKeys.some((k) => k.startsWith("agy:")) : false;

    if (!ctx.fullScan && sig && !hasLegacyForConv && ctx.cacheFiles[cacheKey] === sig) {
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
      const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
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
            } catch {
              throw new Error("gen_metadata 解析失败");
            }
          }
        }
      }

      const steps = [];
      if (tables.has("steps")) {
        for (const r of db.prepare("SELECT idx, metadata AS data FROM steps WHERE metadata IS NOT NULL ORDER BY idx").all()) {
          if (r.data instanceof Uint8Array) {
            try {
              steps.push({ idx: r.idx, entry: parseAgyMeta(r.data, true) });
            } catch {
              throw new Error("steps 解析失败");
            }
          }
        }
      }

      const modelIdToName = new Map();
      for (const { entry } of [...gens, ...steps]) {
        if (entry.modelId > 0 && entry.model) modelIdToName.set(entry.modelId, entry.model);
      }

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

      const prevKeys = convExistingKeys || (ctx.getConvKeys ? ctx.getConvKeys(convId) : []);
      for (const k of prevKeys) {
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
    } catch (err) {
      // 瞬时忙锁不误报数据库损坏，仅保留上次已归档记录待下次重扫
      if (!/locked|busy/i.test(String(err?.message))) failed++;
      continue;
    } finally {
      try { db?.close(); } catch {}
      cleanup();
    }
  }
  return { imported, cached, fileCount: dbFiles.size, removedDuplicates: removed, failedDbs: failed };
}

// ---------- 5. Codex Scanner (64KB Streaming for .jsonl + Zstd support) ----------
function scanCodex(cfg, records, ctx) {
  if (!cfg?.enabled) return { imported: 0, skipped: true };
  const dirs = [expandEnv(cfg.sessionsDir), expandEnv(cfg.archivedSessionsDir)].filter((d) => d && fs.existsSync(d));
  if (!dirs.length) return { imported: 0, missing: true };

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
    let currentModel = "codex-unknown";
    let provider = "OpenAI Codex";
    let prevTotal = null;

    const processEvent = (o) => {
      if (o.type === "session_meta" && o.payload?.model_provider) {
        const mp = String(o.payload.model_provider).trim();
        provider = mp === "openai" ? "OpenAI Codex" : `Codex·${mp}`;
        return;
      }
      if (o.type === "turn_context" && o.payload?.model) {
        currentModel = String(o.payload.model);
        return;
      }
      if (o.type === "event_msg" && o.payload?.type === "token_count" && o.payload?.info?.last_token_usage) {
        const totalSig = JSON.stringify(o.payload.info.total_token_usage ?? null);
        if (o.payload.info.total_token_usage && totalSig === prevTotal) return;
        prevTotal = totalSig;

        const u = o.payload.info.last_token_usage;
        const totalIn = toInt(u.input_tokens);
        const cr = toInt(u.cached_input_tokens);
        const cw = toInt(u.cache_write_input_tokens);
        const uncachedIn = Math.max(0, totalIn - cr - cw);
        const out = toInt(u.output_tokens);
        const reas = Math.min(out, toInt(u.reasoning_output_tokens));
        if (uncachedIn + cr + cw + out === 0) return;
        const ts = Date.parse(o.timestamp || "");
        if (!Number.isFinite(ts) || ts <= 0) return;
        const key = `codex:${ts}:${totalIn}:${cr}:${cw}:${out}`;
        if (putRecord(records, key, [ts, "Codex", provider, currentModel, uncachedIn, cr, cw, out, reas], ctx) === "added") {
          imported++;
        }
      }
    };

    try {
      if (f.endsWith(".zst") || f.endsWith(".zstd")) {
        for (const rawLine of readMaybeZstd(f).split("\n")) {
          if (!rawLine.trim()) continue;
          try { processEvent(JSON.parse(rawLine)); } catch {}
        }
      } else {
        streamJsonlIncremental(f, null, true, processEvent);
      }
    } catch {
      continue;
    }
    if (sig) ctx.cacheFiles[cacheKey] = sig;
  }
  return { imported, cached, fileCount: files.length };
}

// ---------- 6. CodeBuddy (VS Code / JetBrains 插件) Scanner ----------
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
  return { imported, cached, fileCount: files.length };
}

// ---------- Pricing & Rollup Aggregation ----------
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

function loadModelAliases(cfg) {
  const map = new Map();
  for (const r of Array.isArray(cfg.modelAliases) ? cfg.modelAliases : []) {
    if (r?.app && r.model && r.as) {
      map.set(`${normModelName(r.app)}|${normModelName(r.model)}`, normModelName(r.as));
    }
  }
  return map;
}

function buildDailyAggregatesFromRollups(rollups, metaRow, prices, aliases = new Map()) {
  const priceModels = Object.create(null);
  for (const [k, v] of Object.entries(prices.models || {})) {
    priceModels[normModelName(k)] = v;
  }

  const buckets = new Map();
  const unpriced = new Map();

  for (const row of rollups) {
    const date = row.date;
    const app = row.app;
    const prov = row.provider;
    const rawModel = normModelName(row.raw_model);
    const model = aliases.get(`${normModelName(app)}|${rawModel}`) || rawModel;
    const key = `${date}\u0000${app}\u0000${prov}\u0000${model}`;
    let b = buckets.get(key);
    if (!b) {
      b = { d: date, a: app, p: prov, m: model, n: 0, i: 0, cr: 0, cw: 0, o: 0, r: 0, c: 0 };
      buckets.set(key, b);
    }
    b.n += row.calls;
    b.i += row.uncached_in;
    b.cr += row.cache_read;
    b.cw += row.cache_write;
    b.o += row.out_tokens;
    b.r += row.reasoning;
  }

  for (const b of buckets.values()) {
    const price = resolvePrice(b.m, priceModels);
    if (price) {
      b.c = calcCostUsd(b, price);
      b.sv = Math.round(b.cr * Math.max(0, price.in - (price.cacheRead ?? price.in * 0.1))) / 1e6;
      b.sw = Math.round(b.cw * Math.max(0, (price.cacheWrite ?? price.in * 1.25) - price.in)) / 1e6;
    } else {
      b.u = 1;
      unpriced.set(b.m, (unpriced.get(b.m) || 0) + b.i + b.cr + b.cw + b.o);
    }
  }

  const rows = [...buckets.values()].sort((x, y) => (x.d < y.d ? -1 : x.d > y.d ? 1 : 0));
  const minTs = Number(metaRow.minTs);
  const maxTs = Number(metaRow.maxTs);

  return {
    generatedAt: new Date().toISOString(),
    usdToCny: Number(prices.usdToCny) || 7.25,
    totalRecords: Number(metaRow.total) || 0,
    minDate: Number.isFinite(minTs) && minTs > 0 ? localDateKey(minTs) : null,
    maxDate: Number.isFinite(maxTs) && maxTs > 0 ? localDateKey(maxTs) : null,
    unpricedModels: [...unpriced.entries()].sort((a, b) => b[1] - a[1]).map(([m, t]) => ({ m, t })),
    rows,
  };
}

// ---------- Process Lock & Cleanup ----------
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
    if (process.argv.includes("--json-lock")) {
      process.stdout.write(JSON.stringify({ ok: true, skippedLocked: true }) + "\n");
    }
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
            keyPrefix: String(mod.keyPrefix || mod.id.trim() + ":"),
            scan: mod.scan,
          });
        }
      } catch {}
    }
  }
  return out.filter((x) => {
    if (seenIds.has(x.id)) return false;
    seenIds.add(x.id);
    return true;
  });
}

function agentCatalog(discovery) {
  const home = process.env.USERPROFILE || os.homedir();
  const roaming = process.env.APPDATA || ENV_FALLBACK.APPDATA();
  const local = process.env.LOCALAPPDATA || ENV_FALLBACK.LOCALAPPDATA();
  const vscode = path.join(roaming, "Code", "User", "globalStorage");
  const catalog = [];
  const add = (id, label, ...dirs) => catalog.push({ id, label, dirs });
  const user = (...parts) => path.join(home, ...parts);
  const appLogs = (name) => path.join(roaming, name, "logs");
  const ide = (name) => path.join(roaming, name, "User", "globalStorage");
  add("cursor", "Cursor", ide("Cursor"), user(".cursor"));
  add("windsurf", "Windsurf", ide("Windsurf"), appLogs("Windsurf"), user(".codeium", "windsurf"));
  add("trae", "Trae", ide("Trae"), ide("Trae CN"), appLogs("Trae"), appLogs("Trae CN"), user(".trae"));
  add("opencode", "OpenCode", user(".local", "share", "opencode"), user(".opencode"));
  add("gemini", "Gemini CLI", user(".gemini", "tmp"));
  add("qoder", "Qoder", user(".qoder", "projects"), ide("Qoder"));
  add("qwen", "Qwen Code", user(".qwen", "projects"), user(".qwen", "tmp"));
  add("lingma", "通义灵码", user(".lingma"), path.join(vscode, "Alibaba-Cloud.tongyi-lingma"));
  add("kimi", "Kimi CLI", user(".kimi", "sessions"), user(".kimi-code", "sessions"));
  add("iflow", "iFlow CLI", user(".iflow", "projects"));
  add("copilot", "GitHub Copilot", user(".copilot", "session-state"), path.join(vscode, "github.copilot-chat"));
  add("cline", "Cline", path.join(vscode, "saoudrizwan.claude-dev", "tasks"), user(".cline", "data", "tasks"));
  add("roo", "Roo Code", path.join(vscode, "rooveterinaryinc.roo-cline", "tasks"));
  add("kilo", "Kilo Code", path.join(vscode, "kilocode.kilo-code", "tasks"), user(".local", "share", "kilo"));
  add("continue", "Continue", user(".continue", "dev_data"), user(".continue", "sessions"));
  add("kiro", "Kiro", ide("Kiro"), appLogs("Kiro"), user(".kiro", "sessions"));
  add("aider", "Aider", user(".aider"));
  add("openclaw", "OpenClaw", user(".openclaw", "agents"));
  add("goose", "Goose", user(".local", "share", "goose", "sessions"), path.join(roaming, "Block", "goose", "data", "sessions"));
  add("t3code", "T3 Code", user(".t3", "userdata", "statev2.sqlite"));
  if (discovery?.enabled === false) return catalog;

  const reserved = new Set([
    "claude", "codex", "dsh", "zcode", "codebuddy", "codebuddyextension", "antigravity",
    "agenttokens", "agents", "t3", "codeium", "code", "github-copilot-chat", "trae-cn", "saoudrizwan-claude-dev",
    "rooveterinaryinc-roo-cline", "kilocode-kilo-code", "alibaba-cloud-tongyi-lingma",
    ...catalog.map((c) => c.id),
  ]);
  const extra = new Map();
  for (const root of [home, roaming, local, user(".local", "share"), vscode]) {
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || (root === home && !entry.name.startsWith("."))) continue;
      const label = entry.name.replace(/^\./, "");
      const slug = /[^\x00-\x7f]/.test(label)
        ? createHash("sha256").update(label).digest("hex").slice(0, 16)
        : label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      if (!slug || reserved.has(slug)) continue;
      const dir = path.join(root, entry.name);
      if (
        !/智能体|智能助手|agent|copilot|assistant|chatbot|llm|(?:^|[-_. ])ai(?:$|[-_. ])|ai$/i.test(label) &&
        !["usage.jsonl", "usage.json", "usage.db", "token_usage.jsonl", "usage.sqlite"].some((f) => fs.existsSync(path.join(dir, f)))
      ) {
        continue;
      }
      if (!extra.has(slug)) extra.set(slug, { id: "auto-" + slug, label, dirs: [], discovered: true });
      extra.get(slug).dirs.push(dir);
    }
  }
  return catalog.concat([...extra.values()]);
}

function tryJson(value) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return null; }
}

function usageRecord(event, agent, scope) {
  if (!isObject(event)) return;
  let msg = isObject(event.message) ? event.message : event;
  if (agent.id === "kimi" && msg.type === "StatusUpdate" && msg.payload?.token_usage) {
    const t = msg.payload.token_usage;
    msg = {
      id: msg.payload.message_id,
      model: msg.payload.model,
      usage: { input: t.input_other, output: t.output, cacheRead: t.input_cache_read, cacheWrite: t.input_cache_creation },
    };
  }
  if (agent.id === "kimi" && event.type === "usage.record" && event.usage) {
    const t = event.usage;
    msg = { ...event, usage: { input: t.inputOther, output: t.output, cacheRead: t.inputCacheRead, cacheWrite: t.inputCacheCreation } };
  }
  if (agent.id === "continue" && isObject(event.data)) msg = event.data;
  if (event.say === "api_req_started") {
    const details = tryJson(event.text);
    if (!isObject(details)) return;
    msg = { usage: details, model: details.model ?? details.modelId };
  } else if (
    event.say ||
    (msg.role && !["assistant", "model", "gemini"].includes(msg.role)) ||
    /^(user|system|summary|total|cumulative|tool|session_summary)$/i.test(event.type)
  ) {
    return;
  }
  if (event.type === "assistant.usage" && isObject(event.data)) msg = event.data;
  const u = tryJson(
    msg.usage ??
      msg.usageMetadata ??
      msg.tokens ??
      msg.tokenCount ??
      event.usage ??
      (msg.input_tokens != null || msg.prompt_tokens != null || msg.inputTokens != null || msg.promptTokens != null ? msg : null)
  );
  if (!isObject(u) || u.cumulative || event.cumulative) return;
  let ts =
    event.timestamp ?? event.ts ?? event.createdAt ?? event.created_at ?? event.time_created ??
    msg.time?.created ?? msg.timestamp ?? event.created ?? event.time;
  if (typeof ts === "string") ts = /^\d+$/.test(ts) ? Number(ts) : Date.parse(ts);
  if (typeof ts !== "number") return;
  if (ts < 1e11) ts = Math.round(ts * 1000);
  if (!Number.isSafeInteger(ts) || ts < 946684800000 || ts > Date.now() + 86400000) return;
  const input = u.input_tokens ?? u.prompt_tokens ?? u.inputTokens ?? u.promptTokens ?? u.tokensIn ?? u.promptTokenCount ?? u.input;
  const output = u.output_tokens ?? u.completion_tokens ?? u.outputTokens ?? u.completionTokens ?? u.generatedTokens ?? u.tokensOut ?? u.candidatesTokenCount ?? u.output;
  const read =
    u.cache_read_input_tokens ?? u.cacheRead ?? u.cacheReadTokens ?? u.cacheReads ?? u.cache?.read ?? u.cached ??
    u.cachedContentTokenCount ?? u.cached_tokens ?? u.cachedTokens ?? u.prompt_tokens_details?.cached_tokens ??
    u.input_tokens_details?.cached_tokens ?? 0;
  const write = u.cache_creation_input_tokens ?? u.cacheWrite ?? u.cacheWriteTokens ?? u.cacheWrites ?? u.cache?.write ?? 0;
  const reasoning =
    u.reasoning ?? u.reasoningTokens ?? u.thoughts ?? u.thoughtsTokenCount ?? u.reasoning_tokens ??
    u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? 0;
  if (![input, output, read, write, reasoning].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 1e10)) return;
  if (input + output + read + write + reasoning === 0) return;
  const inclusive =
    u.prompt_tokens != null || u.promptTokens != null || u.input_tokens_details || u.promptTokenCount != null ||
    u.cached != null || u.cachedTokens != null || u.cached_tokens != null;
  if (inclusive && read > input) return;
  const copilot = agent.id === "copilot" && u.inputTokens != null;
  const uncached = copilot ? input - read - write : inclusive ? input - read : input;
  if (uncached < 0) return;
  const out = output + (u.thoughts != null || u.thoughtsTokenCount != null ? reasoning : 0);
  const model = msg.modelID ?? msg.modelId ?? msg.model ?? msg.modelInfo?.modelName ?? event.model ?? event.model_name;
  const modelName = typeof model === "string" && /^[\w./:+@ -]{1,140}$/.test(model) ? model.trim() : "unknown";
  const provider = msg.providerID ?? msg.provider;
  const row = [
    ts,
    agent.label,
    typeof provider === "string" && /^[\w.-]{1,60}$/.test(provider) ? provider : agent.label,
    modelName || "unknown",
    uncached,
    read,
    write,
    out,
    Math.min(out, reasoning),
  ];
  const id = u.request_id || msg.requestId || msg.request_id || msg.id || event.requestId || event.id || event.uuid;
  if (agent.id === "copilot" && Number.isSafeInteger(u.calls) && u.calls > 0) row.push(u.calls);
  const identity = id ? ["id", id] : [scope, ts, ...row.slice(3)];
  return { key: agent.id + ":" + createHash("sha256").update(JSON.stringify(identity)).digest("hex"), row };
}

function readUsageDatabase(file, emit) {
  const { db, cleanup } = openSqliteReadOnly(file);
  try {
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    for (const name of names) {
      if (!/^(message|messages|usage|token_usage|usage_events|requests|cursorDiskKV|ItemTable)$/i.test(name)) continue;
      const cols = db.prepare('PRAGMA table_info("' + name + '")').all().map((r) => r.name);
      if (/^(cursorDiskKV|ItemTable)$/i.test(name)) {
        if (!cols.includes("key") || !cols.includes("value")) continue;
        for (const r of db.prepare("SELECT key, CAST(value AS TEXT) AS data FROM " + name + " WHERE key GLOB 'bubbleId:*'").iterate()) {
          const e = tryJson(r.data);
          if (isObject(e) && e.type !== 1) emit({ ...e, id: e.bubbleId ?? r.key });
        }
        continue;
      }
      const fields = cols.filter((k) =>
        /^(id|request_id|role|timestamp|ts|created_at|time_created|model|model_name|provider|data|usage|input_tokens|output_tokens|prompt_tokens|completion_tokens|cache_read_input_tokens|cache_creation_input_tokens|cached_tokens|reasoning_tokens)$/i.test(k)
      );
      if (!fields.some((k) => ["data", "usage", "input_tokens", "prompt_tokens"].includes(k))) continue;
      for (const row of db.prepare("SELECT " + fields.map((k) => '"' + k + '"').join(",") + ' FROM "' + name + '"').iterate()) {
        const data = tryJson(row.data);
        emit(isObject(data) ? { ...row, ...data } : row);
      }
    }
  } finally {
    try { db.close(); } finally { cleanup(); }
  }
}

function streamUsageJsonl(file, prevCur, fullScan, agent, emit) {
  const isCopilot = agent.id === "copilot";
  const summaries = [];
  let hasRequests = false;
  // Copilot 需比较全文件逐请求事件与会话汇总事件，固定从头流式读取；其余 Agent 支持 byteOffset 尾部续读
  const streamRes = streamJsonlIncremental(file, isCopilot ? null : prevCur, isCopilot ? true : fullScan, (event) => {
    if (isCopilot && event.type === "session.shutdown") {
      summaries.push(event);
      return;
    }
    if (emit(event)) hasRequests = true;
  });

  if (streamRes.startOffset === 0 && !streamRes.validJsonLines && streamRes.hadNonEmpty) {
    throw new Error("日志格式异常");
  }

  if (isCopilot && !hasRequests) {
    for (const event of summaries) {
      for (const [model, metrics] of Object.entries(event.data?.modelMetrics || {})) {
        const u = metrics?.usage;
        if (!u || !Number.isSafeInteger(u.inputTokens)) continue;
        const read = u.cacheReadTokens ?? 0;
        const write = u.cacheWriteTokens ?? 0;
        emit({
          timestamp: event.timestamp,
          model,
          id: event.id ? event.id + ":" + model : undefined,
          usage: {
            input: u.inputTokens - read - write,
            output: u.outputTokens,
            cacheRead: read,
            cacheWrite: write,
            reasoning: u.reasoningTokens,
            calls: metrics.requests?.count,
          },
        });
      }
    }
  }
  return streamRes;
}

function scanAgent(agent, cfg, records, ctx) {
  const result = { imported: 0, cached: 0, matched: 0 };
  if (cfg?.enabled === false) return { ...result, skipped: true };
  const roots = Array.isArray(cfg?.dataDirs) ? cfg.dataDirs.map(expandEnv).filter(Boolean) : agent.dirs;
  const files = new Set();
  const taskLog = ["cline", "roo", "kilo"].includes(agent.id);
  const visit = (p, depth) => {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return;
    if (st.isFile()) {
      if (/\.(?:jsonl?|ndjson|db|sqlite3?|vscdb)$/i.test(p)) files.add(p);
      return;
    }
    if (depth > 5 || !st.isDirectory()) return;
    for (const ent of fs.readdirSync(p, { withFileTypes: true })) {
      const name = ent.name;
      if (ent.isDirectory()) {
        if (/^(\.|node_modules$|cache$|plugins?$|extensions?$|backups?$|credentials?$|secrets?$|auth$|workspace$|files$)/i.test(name)) continue;
        if (
          depth ||
          ["gemini", "qwen", "openclaw", "copilot", "kimi", "iflow", "qoder", "continue", "kiro"].includes(agent.id) ||
          taskLog ||
          /^(sessions?|session-state|chats?|logs?|usage|history|tasks|storage|messages?|projects|data|dev_data|conversations?|events|telemetry|agents)$/i.test(name)
        ) {
          visit(path.join(p, name), depth + 1);
        }
      } else if (
        ent.isFile() &&
        (/^(?:state\.vscdb|opencode\.db|kilo\.db|sessions?\.db|(?:token[-_]?)?usage[\w.-]*\.(?:db|sqlite3?|jsonl?|ndjson)|ui_messages\.json)$/i.test(name) ||
          (!taskLog && /^(?!(?:config|settings|auth|credentials|secrets|package|tokens)\.).+\.(?:jsonl|ndjson)$/i.test(name)) ||
          (!taskLog && /^(?:session-|chat-|msg_|messages|events|history|requests|logs|conversations).*\.json$/i.test(name)))
      ) {
        files.add(path.join(p, name));
      }
    }
  };
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    result.detectedPath ||= root;
    try { visit(root, 0); } catch (e) { result.error = e.code || "READ_ERROR"; }
  }
  if (!result.detectedPath) return { ...result, missing: true };
  result.fileCount = files.size;
  for (const file of files) {
    const sqlite = /\.(db|sqlite3?|vscdb)$/i.test(file);
    const isJsonDoc = /\.json$/i.test(file);
    const key = agent.id + ":usage-v1:" + path.resolve(file).toLowerCase();
    ctx.seenCacheKeys.add(key);
    const sig = fileSig(file, sqlite);
    const prevCur = ctx.getCursor(key);
    if (!ctx.fullScan && sig && prevCur?.sig === sig) {
      result.cached++;
      result.matched += prevCur.count;
      continue;
    }
    const scope = path.basename(path.dirname(file)) + "/" + path.basename(file);
    let deltaMatched = 0;
    const emit = (event) => {
      const rec = usageRecord(event, agent, scope);
      if (!rec) return;
      deltaMatched++;
      if (putRecord(records, rec.key, rec.row, ctx) === "added") result.imported++;
      return true;
    };
    try {
      if (sqlite) {
        readUsageDatabase(file, emit);
        result.matched += deltaMatched;
        if (sig) ctx.setCursor(key, { sig, byteOffset: 0, headHash: "", count: deltaMatched });
      } else if (isJsonDoc) {
        // 单对象大 .json 文件需整棵语法树解析，保留 64MB 保护上限
        if (fs.statSync(file).size > 64 * 1024 * 1024) {
          result.largeFiles = (result.largeFiles || 0) + 1;
          continue;
        }
        const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
        const obj = JSON.parse(raw);
        const events = Array.isArray(obj) ? obj : obj?.messages ?? obj?.events ?? obj?.requests;
        if (Array.isArray(events)) events.forEach(emit);
        else emit(obj);
        result.matched += deltaMatched;
        if (sig) ctx.setCursor(key, { sig, byteOffset: 0, headHash: "", count: deltaMatched });
      } else {
        // .jsonl / .ndjson 采用 64KB 块流式按行读取 + byteOffset 增量游标，无大小上限且不爆内存
        const streamRes = streamUsageJsonl(file, prevCur, ctx.fullScan, agent, emit);
        const totalForFile = (streamRes.resumed ? prevCur.count : 0) + deltaMatched;
        result.matched += totalForFile;
        if (sig) {
          ctx.setCursor(key, {
            sig,
            byteOffset: streamRes.byteOffset,
            headHash: streamRes.headHash,
            count: totalForFile,
          });
        }
      }
    } catch (e) {
      result.error = e.code || "READ_ERROR";
    }
  }
  return result;
}

function run() {
  const fullScan = process.argv.includes("--full") || process.argv.includes("--no-cache");
  const forceExportJson = process.argv.includes("--export-json");

  if (!fs.existsSync(CONFIG_PATH) && fs.existsSync(CONFIG_EXAMPLE_PATH)) {
    fs.copyFileSync(CONFIG_EXAMPLE_PATH, CONFIG_PATH);
  }
  const cfg = readRequiredJson(CONFIG_PATH);
  if (!isObject(cfg?.sources)) throw new Error("config.json 缺少有效的 sources 配置");
  const basePrices = readRequiredJson(PRICES_PATH);
  validatePrices(basePrices);
  const { merged: prices, userPrices } = mergeUserPrices(basePrices);
  const tpl = fs.readFileSync(TEMPLATE_PATH, "utf8");
  if (tpl.split("__USAGE_DATA_JSON__").length !== 2) throw new Error("template.html 需要唯一的数据占位符");

  const store = openArchiveStore(fullScan);
  try {
    const records = store.recordsProxy;
    const cacheFiles = store.cacheFilesProxy;
    const ctx = {
      dirty: false,
      cacheFiles,
      fullScan,
      seenCacheKeys: new Set(),
      getCursor: store.getCursor,
      setCursor: store.setCursor,
      getConvKeys: store.getConvKeys,
      hasLegacyAgyConv: store.hasLegacyAgyConv,
    };

    const s = cfg.sources || {};
    const stats = {
      zcode: safeScan("zcode", scanZCode, s.zcode, records, ctx),
      dsh: safeScan("dsh", scanDsh, s.dsh, records, ctx),
      claude: safeScan("claude", scanClaude, s.claude, records, ctx),
      antigravity: safeScan("antigravity", scanAntigravity, s.antigravity, records, ctx),
      codex: safeScan("codex", scanCodex, s.codex, records, ctx),
      codebuddy: safeScan("codebuddy", scanCodeBuddy, s.codebuddy, records, ctx),
    };

    const customScanners = loadCustomScanners();
    const scannerHelpers = {
      expandEnv,
      fileSig,
      walkFiles,
      openSqliteReadOnly,
      putRecord,
      toInt,
      loadJson,
      readMaybeZstd,
      streamJsonlIncremental,
    };
    const prefixBySource = {
      zcode: "zcode:",
      dsh: "dsh:",
      claude: "claude:",
      antigravity: "agy:",
      codex: "codex:",
      codebuddy: "codebuddy:",
    };
    const sourceLabels = {
      zcode: "ZCode",
      dsh: "DSH",
      claude: "Claude Code",
      antigravity: "Antigravity",
      codex: "Codex",
      codebuddy: "CodeBuddy",
    };
    for (const cs of customScanners) {
      if (stats[cs.id]) continue;
      prefixBySource[cs.id] = cs.keyPrefix;
      sourceLabels[cs.id] = cs.displayName;
      const scfg = s[cs.id] || { enabled: true };
      stats[cs.id] = safeScan(cs.id, (c, recs, cx) => cs.scan(c, recs, cx, scannerHelpers), scfg, records, ctx);
    }

    const detectedTools = [];
    for (const agent of agentCatalog(cfg.discovery)) {
      const { id, label } = agent;
      if (stats[id] || (agent.discovered && stats[id.slice(5)])) continue;
      const result = safeScan(id, (c, r, cx) => scanAgent(agent, c, r, cx), s[id], records, ctx);
      const { detectedPath, ...counts } = result;
      if (detectedPath && !result.matched && (!agent.discovered || result.fileCount)) {
        detectedTools.push({ id, name: label, detectedPath });
      }
      if (agent.discovered && !counts.matched && !counts.fileCount) continue;
      stats[id] = counts;
      prefixBySource[id] = id + ":";
      sourceLabels[id] = label;
    }

    // 清理已启用且正常扫描的数据源中已从磁盘删除的过期文件游标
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

    const archiveSaved = store.commitChanges(forceExportJson);

    const archivedBySource = Object.create(null);
    const sourceByPrefix = new Map(Object.entries(prefixBySource).map(([id, prefix]) => [prefix, id]));
    sourceByPrefix.set("agy2:", "antigravity");

    for (const grp of store.queryPrefixSummary()) {
      const prefix = grp.prefix;
      let id = sourceByPrefix.get(prefix) || customScanners.find((cs) => prefix.startsWith(cs.keyPrefix))?.id;
      if (!id && /^auto-[a-z0-9-]+:$/.test(prefix)) {
        id = prefix.slice(0, -1);
        stats[id] = { missing: true, imported: 0 };
        sourceLabels[id] = grp.sampleApp;
        sourceByPrefix.set(prefix, id);
      }
      if (id) archivedBySource[id] = (archivedBySource[id] || 0) + grp.cnt;
    }

    const pkg = loadJson(PKG_PATH, {}) || {};
    const payload = store.queryRollupAggregates(prices, loadModelAliases(cfg));
    payload.appVersion = String(pkg.version || "2.3.0").replace(/^v/i, "");
    payload.author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name || "Yaoguang-Lili";
    payload.homepage = String(pkg.homepage || "https://github.com/Yaoguang-Lili/AgentTokens");
    payload.rootDir = ROOT_DIR;
    payload.storageEngine = "sqlite-wal";
    payload.updater = cfg.updater || { repo: "", mirrorMode: "auto", customMirror: "" };
    payload.detectedTools = detectedTools.filter((t) => !archivedBySource[t.id]);
    payload.subscriptions = Array.isArray(cfg.subscriptions) ? cfg.subscriptions : [];
    payload.modelAliases = Array.isArray(cfg.modelAliases) ? cfg.modelAliases : [];
    payload.userPrices = userPrices;
    payload.sources = [];

    for (const [name, result] of Object.entries(stats)) {
      const archived = archivedBySource[name] || 0;
      const failed = (result.error || result.failedDbs || result.largeFiles) && (archived || !name.startsWith("auto-"));
      if (!archived && !failed) continue;
      const historical = result.missing || result.skipped || result.fileCount === 0 || result.matched === 0;
      payload.sources.push({
        name,
        label: sourceLabels[name] || name,
        imported: result.imported || 0,
        archived,
        status: failed ? "warning" : historical ? "archived" : "ok",
      });
    }

    if (!payload.totalRecords && store.rawLegacyCache && !store.hadArchiveAtStart && fs.existsSync(DASHBOARD_PATH)) {
      throw new Error("归档丢失且没有可恢复的记录，已保留上一次看板");
    }

    const json = JSON.stringify(payload).replace(/</g, "\\u003c");
    saveTextAtomic(DASHBOARD_PATH, tpl.replace("__USAGE_DATA_JSON__", () => json));

    const summary = {
      archivePath: ARCHIVE_PATH,
      archiveDbPath: ARCHIVE_DB_PATH,
      dashboardPath: DASHBOARD_PATH,
      storageEngine: "sqlite-wal",
      archiveSaved,
      totalArchivedRecords: payload.totalRecords,
      dateRange: `${payload.minDate} ~ ${payload.maxDate}`,
      aggregatedRows: payload.rows.length,
      unpricedModels: payload.unpricedModels.slice(0, 10),
      prunedCacheKeys,
      scanStats: stats,
    };
    process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
  } finally {
    store.close();
  }
}

main();
