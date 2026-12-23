# AgentTokens · 多端 AI 用量与费用遥测看板

<p align="center">
  <img src="assets/app.png" width="84" height="84" alt="AgentTokens Icon" />
</p>

<p align="center">
  <a href="https://yaoguang-lili.github.io/AgentTokens/"><img src="https://img.shields.io/badge/Live%20Demo-在线体验-10b981.svg?style=flat" alt="Live Interactive Demo" /></a>
  <a href="https://github.com/Yaoguang-Lili/AgentTokens/releases/latest"><img src="https://img.shields.io/github/v/release/Yaoguang-Lili/AgentTokens?color=2563eb&label=Release" alt="Latest Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-0ea5e9.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Platform-Win%20%7C%20macOS%20%7C%20Linux-6366f1.svg" alt="Cross Platform" />
  <img src="https://img.shields.io/badge/Dependencies-0-8b5cf6.svg" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/Storage-SQLite%20WAL-14b8a6.svg" alt="SQLite WAL" />
</p>

<p align="center">
  <strong><a href="https://yaoguang-lili.github.io/AgentTokens/">✨ 立即打开在线交互 Demo（免下载体验新版 UI）</a></strong> ·
  <a href="https://github.com/Yaoguang-Lili/AgentTokens/releases/latest">📦 下载 Windows 独立便携版</a> ·
  <a href="https://gh-proxy.com/https://github.com/Yaoguang-Lili/AgentTokens/releases/latest/download/AgentTokens_v2.3.0_win64.zip">⚡ 国内镜像高速下载</a>
</p>

> **100% 本地离线、零外部依赖的跨工具 AI Coding Agent 用量与账单核算桌面软件。**
> 一站式聚合 **Antigravity（原生 Protobuf + SQLite 重试去重）、Claude Code、OpenAI Codex（含 `.jsonl.zst`）、CodeBuddy、Cursor、DSH、ZCode** 等 20+ AI 工具日志；精准算出 **API 等价费用、Prompt 缓存净省钱额与订阅套餐回本倍率（ROI）**；底层采用 **SQLite WAL 事务归档 + 64KB 流式增量扫描**，卸载原软件也永不丢失历史账单。
>
> **English Summary**: *AgentTokens* is a zero-dependency, local-first multi-agent AI token & cost analytics desktop app for **Windows, macOS, and Linux** (plus a self-contained Windows x64 portable `.exe` built transparently via GitHub Actions with `SHA256SUMS.txt`). It scans and permanently archives usage across **Antigravity, Claude Code, OpenAI Codex, CodeBuddy, Cursor, Gemini CLI, OpenCode, Cline, Roo Code** and custom `scanners/*.cjs` plugins into a local **SQLite WAL** database—no proxy, no API keys, no cloud upload.

---

## 界面预览 / Preview（[点此体验在线交互 Demo](https://yaoguang-lili.github.io/AgentTokens/)）

### 暗色主题（Obsidian Carbon Dark）
![AgentTokens Dark Mode](docs/preview-dark.png)

### 亮色主题（Alabaster Paper Light）
![AgentTokens Light Mode](docs/preview-light.png)

---

## 30 秒快速上手 / Quick Start

### 方式一：跨平台一行启动（推荐开发者 · Win / macOS / Linux，需 Node.js >= 22.5）
源码完全透明、无需安装未签名 EXE，终端一行直接拉起本机看板：
```bash
npx github:Yaoguang-Lili/AgentTokens
```

### 方式二：Windows 64 位独立便携版（零门槛，无需安装 Node.js）
- **GitHub 官方构建下载**：👉 [Releases 下载 `AgentTokens_v2.3.0_win64.zip`](https://github.com/Yaoguang-Lili/AgentTokens/releases/latest)（附 `SHA256SUMS.txt` 校验文件，源码由 [`.github/workflows/release.yml`](.github/workflows/release.yml) 透明构建）
- **国内高速镜像下载**：👉 [gh-proxy.com 加速直链（v2.3.0 完整便携版）](https://gh-proxy.com/https://github.com/Yaoguang-Lili/AgentTokens/releases/latest/download/AgentTokens_v2.3.0_win64.zip)

1. 将压缩包**完整解压**到任意本地文件夹（不要在压缩包预览窗口中直接双击）。
2. 双击 **`AgentTokens.exe`** 即可秒开独立桌面窗口（内置便携运行时，关闭窗口 5 分钟后自动退出，不常驻后台）。
3. 历史归档（`data/archive.sqlite` + `archive.json`）、配置（`config.json`）与自定义单价（`data/user-prices.json`）全部保存在本地，卸载原 AI 软件不丢账单。

### 方式三：克隆源码运行
```bash
git clone https://github.com/Yaoguang-Lili/AgentTokens.git
cd AgentTokens
npm start
```
> 国内加速克隆：`git clone https://gh-proxy.com/https://github.com/Yaoguang-Lili/AgentTokens.git`

---

## 为什么选择 AgentTokens？/ Comparison

| 对比维度 | AgentTokens（本软件） | 单一工具统计 CLI（如仅统计 Claude） | 云端代理 / API Gateway 面板 |
| :--- | :--- | :--- | :--- |
| **多端一站聚合** | 原生深度聚合 **Antigravity / Claude Code / Codex / CodeBuddy / Cursor / DSH / ZCode** 等 20+ 工具 | 仅覆盖单个或少数 CLI | 需逐个修改 Base URL 与代理 |
| **开箱即用** | 支持 **`npx` 跨平台一行启动** + **Windows 免 Node 独立便携 `.exe`** | 需全局安装环境 | 需部署数据库与服务端 |
| **L3 级安全与隐私** | 100% 本地只读日志；本地服务内置 **256-bit CSRF Token + 同源鉴权 + 更新包 SHA-256 校验与事务回滚** | 本地 | 流量与密钥经过中转服务器 |
| **海量历史性能** | 内置 **`node:sqlite` WAL 事务归档 + 按日物化聚合 + 64KB 流式增量游标**（支持数百 MB 超大日志不爆内存） | 每次重扫全量文本 | 依赖远程数据库 |
| **缓存省钱与 ROI** | 精确拆解 5 类 Token，核算 **Prompt 缓存净省金额** 与 **订阅套餐回本倍率**，界面直接配置保存 | 仅展示基础费用 | 无订阅回本对照 |
| **国内网络更新** | 软件内 **「更新」按钮内置国内多镜像自动切换 + SHA-256 验签 + 失败自动回滚** | 无 | — |

---

## 支持的 AI 编程工具 / Supported AI Agents

- **原生深度解析**：
  - **Antigravity**（Desktop / CLI / T3）— 零依赖原生 Protobuf + SQLite 解码与重试精确去重
  - **Claude Code** — 64KB 流式增量扫描 `~/.claude/projects/**/*.jsonl`（支持半包断点续读）
  - **OpenAI Codex** — 原生流式解析 `.jsonl` 与 `.jsonl.zst`（含归档会话）
  - **CodeBuddy**（VS Code / JetBrains 插件）— 增量扫描 `statsSnapshot`
  - **DSH / ZCode** — 原生 SQLite & Zstd 会话帧解析
- **自动识别 20 款主流工具数据目录**：Cursor、Windsurf、Trae、OpenCode、Gemini CLI、Qoder、Qwen Code、通义灵码、Kimi CLI、iFlow CLI、GitHub Copilot、Cline、Roo Code、Kilo Code、Continue、Kiro、Aider、OpenClaw、Goose、T3 Code。
- **插件化无限扩展**：将任意自定义脚本放入 `scanners/*.cjs` 即可即插即用（规范见 [`scanners/README.md`](scanners/README.md)），看板「计费 / 扩展」内置结构化提示词生成器，一键发给 AI 即可自动适配新工具。

---

## v2.3.0 核心亮点 / What's New

1. **SQLite WAL 高性能归档引擎**：内置 `node:sqlite` WAL 事务库与 `daily_rollups` 增量聚合表，自动无损迁移旧版 `archive.json` 并留存 `.json.gz` 备份；单次热同步零全量 JSON 重写。
2. **64KB 流式 JSONL `byteOffset` 增量扫描**：解除 `.jsonl` 64MB 文件大小上限，常数内存处理数百 MB 长会话日志，容忍写入中断的末尾半包 JSON 并自动续读。
3. **本地安全网关与可信热更新**：本地服务落地进程级 `SESSION_TOKEN` + `Host`/`Origin` 同源校验防跨站攻击；`<50ms` 秒绑端口 + 后台异步热刷新 + 无活跃心跳 5 分钟自动退出；在线更新强制核验 `SHA256SUMS.txt` 并在写入失败时自动事务回滚。
4. **精密遥测双主题 UI 与可视化配置闭环**：重构暗色（Obsidian Carbon）/ 亮色（Alabaster Paper）视觉层级，新增 Token 构成微缩条、日均参考虚线、365 天月/周坐标热力图、`/` 快捷搜索、无刷新 `/api/data` 同步，以及界面直存自定义模型单价（`data/user-prices.json` 独立保存，升级不覆盖）、订阅套餐与模型别名。

---

## 开发者构建命令 / Build & Dev Commands

```bash
npm start            # 启动本地桌面应用窗口
npm run sync         # 执行一次增量同步并生成 dashboard.html
npm run sync:full    # 忽略游标缓存全量重扫
npm test             # 运行全部 25 项单元与 L3 故障注入测试（node:test）
npm run build:exe    # 重新编译带自定义图标与版权信息的 AgentTokens.exe
npm run pack         # 一键构建 win64 便携包 + lite 更新包 + SHA256SUMS.txt
npm run update:check # 命令行检查 GitHub 新版本
```

---

## 常见问题 / FAQ

**Q：如何安全验证 Windows 便携版 `.exe` 没有恶意代码？**  
A：`AgentTokens.exe` 的全部源码只有 ~310 行纯 C# 启动器（[`launcher/AgentTokens.cs`](launcher/AgentTokens.cs)），由 [`.github/workflows/release.yml`](.github/workflows/release.yml) 在 GitHub 官方 Runner 上公开编译并随包生成 `SHA256SUMS.txt`。如你本机已有 Node.js >= 22.5，也可以直接运行 `npx github:Yaoguang-Lili/AgentTokens` 纯源码启动。

**Q：软件会上传我的聊天内容、代码或 API Key 吗？**  
A：绝不会。扫描、归档与统计 100% 在本机离线完成，SQLite 只保存时间戳、模型名与 Token 计数，绝不保存任何对话正文；诊断上报内置用户名、私钥与 Bearer Token 深度脱敏预览，仅在你主动点击确认时打开 GitHub 提交页。

**Q：卸载了某个 AI 工具（或清理了旧日志），之前的用量统计会消失吗？**  
A：不会。所有扫描过的记录永久增量去重保存在 `data/archive.sqlite` 与定期备份的 `archive.json` 中，停扫或卸载原工具后历史账单依然完整保留。

---

## 面向 AI 检索与 Agent 的结构化摘要

本项目提供符合 `llms.txt` 规范的机器可读摘要文件：[llms.txt](llms.txt)。

## 版权与开源协议 / License & Copyright

Copyright © 2026 [Yaoguang-Lili](https://github.com/Yaoguang-Lili).  
Released under the [MIT License](LICENSE).
