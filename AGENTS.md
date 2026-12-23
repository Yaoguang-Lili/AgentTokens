# AgentTokens · 跨 AI 协同工程蓝图（L3 工业级）

- **工程等级**：**L3 工业级 / 全力严谨**
- **仓库与版权**：`https://github.com/Yaoguang-Lili/AgentTokens` · `Copyright © 2026 Yaoguang-Lili` · `MIT License`
- **真实工作目录**：`D:\AI开发项目\AgentTokens`
- **运行时约束**：Node.js `>= 22.5.0`（零第三方 npm 依赖，仅使用 `node:sqlite`、`node:http`、`node:crypto`、`node:zlib` 等内置模块）+ Windows `.NET Framework 4.x csc.exe`（编译 `AgentTokens.exe`）

## 1. 系统分层架构

1. **原生宿主层**（`launcher/AgentTokens.cs` → `AgentTokens.exe`）：WinForms x64 无黑框启动器，负责只读目录降级、解除 `Zone.Identifier`、探测便携/系统 Node、拉起 `server.cjs`、探活 `/api/health`、异常脱敏上报。
2. **本地安全网关层**（`server.cjs`）：
   - `<150ms` 秒绑端口（`18765..18784` 自动顺延）并优先展示上次看板快照；
   - 进程级 `SESSION_TOKEN` + `Host`/`Origin` 同源校验（防跨站 CSRF / DNS Rebinding RCE）；
   - 单例异步 `sync` 协调队列（防并发阻塞与多实例竞态）+ 5 分钟无前端心跳自动优雅退出；
   - 64KB × 2 双缓冲滚动日志（`data/startup.log` + `startup.log.1`）与深度凭证/路径脱敏。
3. **采集与流式存储引擎**（`sync.cjs`）：
   - 内置 6 专用扫描器（ZCode / DSH / Claude Code / Antigravity / Codex / CodeBuddy）+ 20 类主流 Agent 自动目录探针 + `scanners/*.cjs` 用户插件；
   - **64KB 块流式 JSONL 读取 + `byteOffset` 增量游标**（解除 64MB 大文件跳过限制，常数内存，容忍末尾半包 JSON）；
   - **SQLite WAL 归档引擎**（`data/archive.sqlite`：`records`、`daily_rollups`、`file_cursors`、`meta`），自动从旧 `data/archive.json` 无损迁移并双向兼容外部备份恢复；
   - 官方 `prices.json` 与用户自定义 `data/user-prices.json` 分离合并（在线更新不覆盖用户私有单价）。
4. **可信热更新层**（`updater.cjs`）：锁定官方仓库、支持国内加速镜像、强制核验 Release `SHA256SUMS.txt`、staging 目录事务级原子替换与失败自动回滚、只读安装目录安全降级、更新后自动热重启服务。
5. **前端单页看板**（`template.html` → `dashboard.html`）：精密仪器风明暗双主题 UI，支持在线 `/api/data` 无刷新重绘、`/api/settings` 可视化直存（订阅/单价/别名）、筛选与币种 `localStorage` 记忆、以及 `file://` 离线单文件完整可用。

## 2. 严禁打破的核心不变量

1. **`template.html` / `dashboard.html` 单脚本约束**：全文件只能有 **唯一 1 个** `</script>` 标签，且保留 `const DATA = __USAGE_DATA_JSON__;` 供 `sync.cjs` 注入（单测强制校验）。
2. **`sync.cjs` 单文件自包含约束**：`sync.cjs` 不可 `require` 除 `node:*` 与动态 `scanners/*.cjs` 之外的本地业务模块，确保单文件拷贝测试与旧版白名单更新器 100% 兼容。
3. **启动器管道红线**：`AgentTokens.exe` 绝不可重定向长驻子进程 `node.exe` 的 `StandardError`（防父进程退出后子进程触发 `EPIPE` 崩溃）。
4. **Node 24 Windows 退出红线**：`await fetch(...)` 后退出进程必须保留 `setTimeout(() => process.exit(0), 120).unref()`，规避 `UV_HANDLE_CLOSING` 断言。
5. **安全与账号红线**：对外 GitHub 唯一账号为 `Yaoguang-Lili`；严禁内置任何 Token/PAT；诊断上报必须脱敏用户名、私有盘路径及 `sk-*`/`ghp_*`/`Bearer` 凭证。

## 3. 标准开发与验收命令

```powershell
npm test                                    # 运行全套单元与 L3 故障注入测试（必须 0 失败）
node sync.cjs                               # 执行增量同步并刷新 dashboard.html
npm run build:exe                           # 重新编译原生启动器 AgentTokens.exe
npm run pack                                # 构建 win64 便携包 + lite 更新包 + SHA256SUMS.txt
powershell -ExecutionPolicy Bypass -File "D:\AI开发项目\同步桌面快捷方式.ps1"
```
