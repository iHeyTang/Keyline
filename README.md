# Keyline

Keyline 是一个本地优先（Local-First）、多引擎驱动的桌面 AI 伙伴工作台与原生启动器，基于 Tauri 2、Rust、React 19、TypeScript 与 Node 22 构建。

它将**原生桌面唤起体验**（双击 Command 浮窗、右键长按随境面板、截图标注贴图、语音听写与 Mofli 桌宠）与**多伙伴自主协同工作台**（多引擎调度、人机接管内置浏览器、A2UI 0-Token 小工具、项目 Wiki 与统一记忆、全渠道外部连接器、无人值守自动化）融合为统一桌面环境。

---

## 核心能力

### 1. 原生桌面入口与随境交互
- **快速启动浮窗（Launcher）**：macOS 默认双击 `Command`、Windows 默认 `Ctrl + Shift + Space` 唤出（可在「设置 → 快捷键」自定义）；支持应用与本机文件检索、0-Token 本地速算/换算/编码转换、快捷指令（Playbook）与直达伙伴对话。macOS 26+ 使用原生 `NSGlassEffectView` Liquid Glass 材质。
- **随境面板（Context Panel）**：右键长按（默认 200ms）读取前台应用、选中文本、链接或文件上下文，按场景匹配对应快捷指令、小工具与伙伴操作。
- **截图标注与贴图**：内置轻量化截图标注、隐私马赛克与屏幕置顶贴图。
- **剪贴板历史**：独立插件可按需安装，由它记录和回填本机复制的文字、图片。
- **桌面伙伴（Mofli Desktop Pet）**：常驻桌面的轻量伙伴形象，支持通知气泡、任务进度提醒、拖放文件派活与快捷审批。

### 2. 多引擎 Agent 工作台与向上管理
- **Keyline AI** 随应用内置 Pi Agent Core。在执行引擎设置中登录 Keyline 并检查服务状态，然后为伙伴选择 Keyline AI。已开通的 Keyline Cloud 通过 Bifrost 调用 DeepSeek Flash。对话、相关上下文、所选附件与工具结果会传给模型，授权工具在本机执行。已有 CLI 配置保持不变。详见[运行与验证说明](packages/agent/keyline-ai.md)。
- **26+ 外部 CLI / ACP 引擎目录**：统一管理 Codex CLI、Claude Code、Gemini CLI、Antigravity、Cursor Agent、Copilot CLI、OpenCode、Hermes、OpenClaw、Kiro、Goose、Cline、DeepSeek Harness、Qwen Code、Kimi CLI、CodeBuddy / WorkBuddy、Doubao、Trae、iFlow 等引擎的安装、鉴权、实时额度检测与自动限流接力（Preflight / Mid-run Failover）。
- **事项（Matter）与多伙伴编排**：支持牵头伙伴拆解子任务 DAG、Git Worktree 隔离、实时工作区 Diff 面板、审查流转（Review）与结构化交接简报（Handoff Brief）。
- **向上管理协议与安全护栏**：
  - 5 级执行安全模式（`readonly` / `approve_high_risk` / `workspace_write` / `auto_approve` / `full_auto`）。
  - 结构化决策卡（`boss_ask_decision`），支持“记住此偏好”自动沉淀为长期记忆。
  - **零上下文机密盲填（`boss_request_secret`）**：敏感 Token / 密码由原生桌面宿主直写系统钥匙串，明文永不进入对话历史。
  - **按需动态授权（`boss_request_capability`）**：伙伴缺少小工具/管理权限时发起一键开通卡，确认后自动续跑。

### 3. 四大能力体系（清晰的边界分工）
| 能力形态 | 定位 | 典型触发方式 |
| --- | --- | --- |
| **快捷指令（Shortcut / Playbook）** | 可复用的 AI 提问与参数化流程模板（全局或项目专属） | 对话 `/`、随境面板、浮窗闪派、`keyline://run` |
| **小工具（A2UI Micro-Tool）** | 纯本地 0-Token 交互面板与 `.ktool` v2 多文件工具包，独立安装，按工具保存数据与密钥 | 工具台、浮窗闪派、对话内嵌与侧栏、独立置顶小窗 |
| **自动化（Automation）** | 定时日程（Cron）、文件夹监听（Folder Watcher）、GitHub 仓库监听与两段式 0-Token 预筛门控 | 无人值守后台自动运行，命中条件才唤醒大模型 |
| **技能（SKILL）** | 面向伙伴的长期方法论、规范文档与配套脚本（支持 SkillHub 与 Git 上游同步） | 按需自动加载或对话中 `$技能名` 显式点名 |

### 4. 内置多标签浏览器与人机接管桥
- 在主工作台内嵌原生多标签浏览器（支持从 Chrome 导入书签/常用站点），按任务和伙伴隔离归属。
- 遇到账号登录、验证码、支付或最终提交确认时自动暂停并拉起人工接管（`awaiting_human`），人工完成后无缝交还伙伴继续执行。

### 5. 统一长期记忆与项目 Wiki
- **跨引擎/跨渠道统一记忆**：按 `global`、`agent:<id>`、`channel:<id>` 分域读写与隔离，切换引擎或跨飞书/桌面渠道均保持一致。
- **项目 Wiki**：每个项目维护独立 `AGENTS.md` 与 `wiki/` 文档树，配合 SQLite FTS5 全文检索。

### 6. 全渠道外部连接器与远程掌控
- 支持飞书（PBBP2 WebSocket 长连接、云文档/Wiki/云盘/多维表格原生工具、Card 2.0 交互审批卡、OAuth 扫码）、微信（iLink）、企业微信（智能机器人 WebSocket）、钉钉、GitHub、Reddit 与通用 Webhook（Slack / Discord / 企微格式）。
- 支持移动端远程审批与任务推进（`#T编号` 快捷回复与指令控制）。

---

## 项目结构

| 目录 | 职责 |
| --- | --- |
| `src/app/` | WebView 入口、错误边界与窗口外壳 |
| `src/panels/` | 主工作台、启动浮窗、随境面板、事项 X-Ray、内置浏览器、桌宠、截图标注与项目 Wiki 界面 |
| `src/a2ui/` | Keyline A2UI 声明式原生小工具渲染器、内置控制器与独立置顶工具窗 |
| `src/settings/` | 引擎运行时、外部连接、技能管理、快捷键、系统权限、用量统计与备份设置 |
| `src/shared/` | 共享模型、安全模式、快速转换器、输入法防误触与平台能力探测 |
| `packages/agent/` | 本地 Agent 引擎、SQLite 存储、MCP Bridge、多引擎适配器、编排器、小工具沙箱运行时与连接器 |
| `packages/ui/` | Keyline 共享原生风格 React 组件库与设计 Token |
| `packages/sdk/` | Keyline 扩展 SDK 类型定义 |
| `src-tauri/src/` | Rust 原生宿主（窗口管理、全局快捷键、辅助功能上下文、系统钥匙串、原生浏览器、截图与语音听写） |
| `scripts/` | 构建打包、macOS 开发版签名安装、`keyline-cli` 深链调用与跨版本测试脚本 |

---

## 开发、测试与构建

### 环境要求
- Node.js 22.19.0 或更高的 22.x 版本（macOS 和 Windows 开发环境建议使用最新的 Node 22 LTS 补丁版，应用打包会下载并内嵌官方 Node 22 运行时）
- Rust 工具链 1.97.0（由仓库根目录 `rust-toolchain.toml` 锁定，`rustup` 进入本仓库时会自动选择该版本；macOS 需 Xcode Command Line Tools；Windows 需 C++ Build Tools 与 WebView2 Runtime）

### 常用命令

```sh
# 安装依赖
npm ci

# 类型检查与前端构建
npm run build

# 运行 Agent 测试（自动兼容 Node 22 / Node 26+）
npm run test:agent

# 运行前端/工具模型测试
npm run test:ui

# 运行本体 CI 使用的全量 JS/TS 回归
npm run test:core

# 运行同一套完整测试
npm run test:all

# 单独复现 CI 第 2 组回归，其他组可换成 1/3 或 3/3
node scripts/prepare-runtime.mjs --runner-only
node scripts/run-tests.mjs all --test-shard=2/3

# 运行 Rust 原生宿主测试
cargo test --manifest-path src-tauri/Cargo.toml

# 前端热更新开发调试
npm run dev:tauri
```

本体的构建、CI 和发布前检查可从单独检出的 Keyline 仓库运行。宿主插件接口使用仓内的通用测试夹具，各插件仓负责各自的测试。

常规 CI 在 macOS 和 Windows 上分别执行完整构建、三组回归、Rust 检查与单测、安装器验证。每个平台的 `Verify` 只在该平台所有任务成功后通过。macOS 使用 Intel 主机，安装助手仍编译 Apple Silicon 和 Intel 两种架构。`main` 升版本时，Windows 在同一台机器上执行全量回归、打包和安装验收，确保上传的是经过验证的构建。

### macOS 原生签名开发版（推荐日常调试）

涉及随境面板、全局快捷键、辅助功能、内置浏览器或系统钥匙串时，在 `dev` worktree 构建固定签名开发包：

```sh
npm run dev:mac
```

开发包也只打包本体资源。插件联调使用应用里的标准安装入口。

该命令会增量编译、使用本机钥匙串中的 Apple Development 证书签名、校验签名要求与内嵌 Agent 运行时自检，并更新 `~/Applications/Keyline Dev.app`（开发版与正式版数据、钥匙串完全隔离）。单独校验已安装开发包可执行：

```sh
npm run dev:mac -- --check
```

### 本地 CLI 与深度链接

```sh
node scripts/keyline-cli.mjs task "整理本周接口变更并输出发布清单"
node scripts/keyline-cli.mjs run daily-brief --param topic=研发进展
node scripts/keyline-cli.mjs open tasks
```

### 桌面安装引导

macOS 使用独立原生安装助手，Windows 在首次交互安装时启动 WebView2 引导。两端共用 `installer/ui/`，安装进度由各自的宿主报告。构建、测试及分发入口见[安装引导说明](installer/README.md)。

### 正式打包

正式发布请按[桌面发布流程](RELEASE.md)操作，复用主分支 CI 的 Windows 安装包，并在 Mac 上用一条命令构建、验收两种架构。以下单平台命令用于本地检查。

```sh
# macOS 本体 .app（本地临时签名，不作为正式安装助手的输入）
APPLE_SIGNING_IDENTITY=- npm run tauri -- build --bundles app

# macOS 通用二进制（Apple Silicon + Intel）
APPLE_SIGNING_IDENTITY=- npm run tauri -- build --target universal-apple-darwin --bundles app

# Windows NSIS 安装包
npm run tauri -- build --bundles nsis
```

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。

