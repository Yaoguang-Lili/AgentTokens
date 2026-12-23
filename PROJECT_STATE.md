# AgentTokens · 动态工程状态接力棒（PROJECT_STATE）

- **当前版本**：`v2.3.0`（L3 工业级架构与精密遥测 UI 升级已完成）
- **工程等级**：L3 工业级 / 全力严谨
- **完整评审方案**：`D:\Antigravity\02-文档与报告\2026-12-23_AgentTokens_L3架构优化评审方案.md`

## 1. 里程碑完成情况

- [x] **M0 · 跨 AI 协同双入口与打包校验**：建立 `AGENTS.md`、`PROJECT_STATE.md`、`CLAUDE.md`；`scripts/pack-release.cjs` 强制重编并校验 `AgentTokens.exe` 版本号一致性及产出 `SHA256SUMS.txt`。
- [x] **M1 · 本地安全网关与可信热更新**：`server.cjs` 落地 256-bit `SESSION_TOKEN` + `Host`/`Origin` 同源鉴权、`<50ms` 秒绑端口 + 单例异步同步协调器、5 分钟无心跳自动优雅退出、64KB×2 双缓冲日志轮转、深度密钥/路径脱敏；`updater.cjs` 锁定官方仓库、强制核验 `SHA256SUMS.txt` 并支持 staging 事务回滚与服务热重启。
- [x] **M2 · SQLite WAL 存储引擎与流式增量扫描**：`sync.cjs` 升级为 `data/archive.sqlite`（WAL + `daily_rollups` + `file_cursors`），无损迁移历史归档并生成 `.json.gz` 压缩备份，支持 64KB 块流式 JSONL `byteOffset` 增量游标（解除 64MB 跳过上限并容忍末尾半包续读）及 `data/user-prices.json` 独立价格叠加。
- [x] **M3 · 精密遥测风 UI 重塑与无刷新配置闭环**：升级 `template.html` 暗色（Obsidian Carbon）/ 亮色（Alabaster Paper）双主题视觉层次、Token 构成微缩条、日均参考线与渐变堆叠柱、带月份/星期的 365 天热力图、排行占比与明细表微缩条；支持 `/api/data` 无刷新同步、`/api/settings` 界面直存单价/套餐/别名、`localStorage` 偏好记忆与 `/` 快捷搜索。
- [x] **M4 · L3 故障注入单测与桌面成品交付**：`npm test` 25/25 全绿，`dashboard.html` 脚本 `vm.Script` 语法校验通过，`AgentTokens.exe`（`2.3.0.0`）编译完成并已刷新桌面快捷方式。

## 2. 本机实测指标对比

| 指标 | 优化前（v2.1/v2.2） | 优化后（v2.3.0 · L3） |
| :--- | :--- | :--- |
| 历史归档存储 | 全量重写 `archive.json`（4.19 MB） | `archive.sqlite` WAL 页级增量（热同步重写 0 B JSON） |
| 扫描缓存体积 | `scan-cache.json` `1,027,226` B（1.03 MB） | SQLite `file_cursors` + `53` B 轻量指针文件 |
| 本机历史定价覆盖率 | 3 个模型未定价（`codex-auto-review` 等） | **100.00%**（32,663 条记录 0 未定价） |
| 服务启动响应 | 同步阻塞完成后才监听端口 | `<50 ms` 秒绑端口 + 后台异步热刷新 |
| 自动化单测覆盖 | 16~20 项基础扫描单测 | **25 项全绿**（含 CSRF 拦截、SHA-256 防篡改、半包续读、WAL 迁移） |

## 3. 最近交接记录

- **2026-12-23**：按批准方案全量落地 `v2.3.0` L3 架构升级与 UI 重塑；本机 32,663 条归档无损迁移至 SQLite WAL，25 项单测全绿，重编 `AgentTokens.exe` 并刷新桌面快捷方式。下一步首动作：日常使用观察或按需执行 `npm run pack` 发布 GitHub `v2.3.0` Release（记住先核验 `gh auth status` 为 `Yaoguang-Lili`）。
