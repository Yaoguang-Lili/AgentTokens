# 自定义 AI 工具扩展扫描器（Drop-in Scanners）

将任何符合下方约定的 `*.cjs` 文件放入本目录，`sync.cjs` 会在每次同步时**自动加载**并合并到统一归档与看板中，无需修改核心代码。

## 接口规范

```js
"use strict";

module.exports = {
  // 唯一标识（小写字母/数字/短横线）
  id: "cursor",
  // 看板中显示的来源名称
  displayName: "Cursor",
  // 归档记录键前缀（用于统计归档条数和缓存清理）
  keyPrefix: "cursor:",
  // 扫描函数
  scan(cfg, records, ctx, helpers) {
    // cfg: config.json 中 sources[id]（可能为空对象）
    // records: 归档记录字典，键为 "<keyPrefix><uniqueId>"，值为:
    //   [tsMs, appName, providerName, modelId, uncachedIn, cacheRead, cacheWrite, output, reasoning, calls?]
    // helpers: { expandEnv, fileSig, walkFiles, openSqliteReadOnly, putRecord, toInt, loadJson }
    return { imported: 0, cached: 0 }; // 若未安装返回 { imported: 0, missing: true }
  }
};
```
