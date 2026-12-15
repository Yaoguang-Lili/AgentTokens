# AI 用量独立看板 (AI Usage Dashboard)

[![Latest Release](https://img.shields.io/github/v/release/Yaoguang-Lili/ai-usage-dashboard?color=2563eb&label=Download)](https://github.com/Yaoguang-Lili/ai-usage-dashboard/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](LICENSE)
[![Node.js >= 22.5](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933.svg)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-6366f1.svg)](#)
[![Local First](https://img.shields.io/badge/Privacy-100%25%20Local-0ea5e9.svg)](#)

> **免费开源、零外部依赖、100% 本地运行的跨工具 AI Token 用量与费用统计桌面看板。**
> 自动扫描本机多款 AI 编程 Agent（**Claude Code、OpenAI Codex、Antigravity、CodeBuddy、DSH、ZCode** 等）的历史日志，永久去重归档，支持 **Prompt 缓存省费核算、订阅套餐回本倍数对比、一键复制 AI 提示词扩展新工具/计费、以及 GitHub + 国内镜像一键更新**。
>
> **English Summary**: *AI Usage Dashboard* is a free, zero-dependency, local-first desktop analytics app (Node.js >= 22.5) that automatically scans, deduplicates, and permanently archives token usage, prompt cache savings, and estimated API costs across **Claude Code, OpenAI Codex, Antigravity, CodeBuddy, DSH, ZCode**, and any custom AI coding agent via drop-in `scanners/*.cjs` plugins. No proxy, no API keys, no cloud upload.

---

## 界面预览 / Preview

### 暗色主题（Dark Mode）
![AI Usage Dashboard Dark Mode](docs/preview-dark.png)

### 亮色主题（Light Mode）
![AI Usage Dashboard Light Mode](docs/preview-light.png)

---

## 立即下载与运行 / Download & Quick Start

前置条件：**Node.js >= 22.5**（直接使用内置 `node:sqlite` 与原生 Zstd 解压，**无需 `npm install`**）。

### 方式一：直接下载压缩包（推荐小白 / Windows 用户）
- **GitHub 官方下载**：👉 [Releases 最新版下载](https://github.com/Yaoguang-Lili/ai-usage-dashboard/releases/latest)
- **国内高速镜像下载**：👉 [gh-proxy.com 加速直链（v1.0.1）](https://gh-proxy.com/https://github.com/Yaoguang-Lili/ai-usage-dashboard/releases/latest/download/ai-usage-v1.0.1.zip)

解压后双击 **`刷新并打开看板.bat`**（或 **`刷新并打开看板.vbs`**），即可自动扫描本机所有 AI 工具日志，并以独立桌面应用窗口打开。

### 方式二：Git 克隆启动
```bash
git clone https://github.com/Yaoguang-Lili/ai-usage-dashboard.git
cd ai-usage-dashboard
npm start
```
> 国内用户可使用镜像克隆：`git clone https://gh-proxy.com/https://github.com/Yaoguang-Lili/ai-usage-dashboard.git`

---

## 为什么选择 AI Usage Dashboard？/ Comparison

| 对比维度 | AI Usage Dashboard（本项目） | 单一工具统计 CLI（如仅统计 Claude） | 云端代理 / API Gateway 面板 |
| :--- | :--- | :--- | :--- |
| **多工具聚合** | 一站式聚合 Claude Code / Codex / Antigravity / CodeBuddy / DSH / ZCode 等 | 仅支持单个工具 | 需手工修改每个工具的 Base URL |
| **隐私安全** | 100% 本地只读日志，不碰 API Key、不劫持流量 | 本地 | 流量需经过中转代理 |
| **历史永久保留** | 独立归档到 `data/archive.json`，**卸载软件也不丢数据** | 依赖原软件日志目录 | 依赖服务端存储 |
| **安装复杂度** | 零 `npm install` 依赖，解压双击即用 | 需全局安装依赖 | 需部署数据库与后端 |
| **扩展新工具/新模型** | 内置本机探测 + **一键复制 AI 提示词** 自动生成插件 | 需等作者发版 | 需等服务端适配 |
| **国内网络更新** | 软件内**「更新」按钮内置国内多镜像自动加速** | 无 | — |

---

## 支持的 AI 编程工具 / Supported AI Agents

- **原生内置自动扫描**：
  - **Antigravity**（Desktop / CLI / T3）— 原生 Protobuf + SQLite 读取与重试去重
  - **Claude Code** — 解析 `~/.claude/projects/**/*.jsonl`
  - **OpenAI Codex** — 原生支持 `.jsonl` 与 `.jsonl.zst`（含归档会话）
  - **CodeBuddy**（VS Code / JetBrains 插件）— 增量扫描 `statsSnapshot`
  - **DSH / ZCode** — 原生 SQLite & 会话日志解析
- **自动探测 + 一键接入**：自动识别本机已安装但未配置的 **Cursor、Windsurf、Trae、Qoder、OpenCode、Cline / Roo Code、T3 Code、Kiro** 等工具；在界面点击右上角 **「扩展 / 计费」**，一键复制结构化提示词发给任意 AI，即可自动编写 `scanners/<工具名>.cjs` 即插即用扫描器或补齐 `prices.json` 单价。

---

## 核心功能一览 / Key Features

1. **多维度可视化分析**：总处理 Token、估算费用（¥ CNY / $ USD 切换）、请求次数、输入缓存命中率、每日分工具/分提供方堆叠柱状图、GitHub 风格年度热力图（点击单日下钻）、上期等长周期同比。
2. **缓存省费与订阅回本核算**：精确区分非缓存输入、缓存读取、缓存写入、输出、推理 Token，自动计算缓存净省金额；在 `config.json` 填写订阅月费后自动算出 **API 等价 / 实际支出回本倍数**。
3. **软件内一键更新（国内镜像加速）**：支持 GitHub Releases 检查更新，内置 `gh-proxy.com` / `ghfast.top` / `ghproxy.net` / 自定义镜像自动切换；更新前自动备份至 `backups/`，**白名单覆盖程序文件，绝不触碰 `data/`、`config.json` 与自定义 `scanners/*.cjs`**。
4. **CSV 明细导出**：支持按工具、提供方、定价状态、日期范围与关键词搜索筛选后一键导出 UTF-8 BOM CSV（Excel 直接打开不乱码）。

---

## 常用命令 / CLI Commands

```bash
npm start          # 启动本地应用服务并打开独立桌面窗口
npm run sync       # 仅执行一次增量同步并生成离线 dashboard.html
npm run sync:full  # 忽略扫描缓存，全量重扫一遍
npm test           # 运行完整单元测试（node:test）
npm run pack       # 打包干净的 GitHub Release 压缩包（零隐私文件）
npm run update:check  # 命令行检查 GitHub 新版本
npm run update:apply  # 命令行通过国内镜像一键更新
```

---

## 常见问题 / FAQ

**Q：如何在一个界面同时统计 Claude Code、Codex、Antigravity、CodeBuddy 的 Token 消耗和费用？**  
A：下载并解压本项目，双击 `刷新并打开看板.bat`（或运行 `npm start`），程序会自动定位这些工具在本机的默认日志/数据库目录并汇总到同一看板，无需配置 API Key 或代理。

**Q：软件会上传我的聊天内容或代码吗？**  
A：完全不会。程序只在本地只读提取 Token 计数、模型名和时间戳，不读取正文内容、不联网上传任何数据（仅当你主动点击「检查更新」时访问 GitHub Releases）。

**Q：卸载了某个 AI 工具（或清理了旧日志），之前的用量统计会消失吗？**  
A：不会。所有扫描过的记录都会永久增量去重归档到 `data/archive.json`；当某个工具路径不存在或关闭扫描后，历史统计依然完整保留并标记为「已归档停扫」。

**Q：我用的 AI 工具或新发布的模型不在默认列表里怎么办？**  
A：点击看板右上角 **「扩展 / 计费」**，选择你想接入的工具或未定价模型，点击 **「复制提示词」** 发给任意 AI 编程助手（如 Claude Code / Codex / Antigravity / Cursor），AI 会自动按 `scanners/README.md` 规范为你生成扫描器或补充 `prices.json` 单价。

**Q：国内访问 GitHub 慢，软件内能正常更新吗？**  
A：可以。点击看板右上角 **「更新」**，默认线路为「自动（国内镜像优先 → 直连）」，内置 `gh-proxy.com`、`ghfast.top`、`ghproxy.net` 自动回退，也支持填入你自己的镜像前缀。

---

## 面向 AI 检索与 Agent 的结构化摘要

本项目提供符合 `llms.txt` 规范的机器可读摘要文件：[llms.txt](llms.txt)。

## License

[MIT](LICENSE) © 2026 [Yaoguang-Lili](https://github.com/Yaoguang-Lili)
