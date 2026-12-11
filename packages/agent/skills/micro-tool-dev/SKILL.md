---
name: micro-tool-dev
description: 开发、自测、安装与迭代 Keyline 0-Token 微工具及 `.kltool` v2 多文件插件包的标准流程。
metadata:
  display-name: 微工具开发规范
---

# Keyline 微工具开发规范

当用户要求制作、改造、调试或打包 Keyline 小工具 / 微工具 / `.kltool` 插件包时，严格按以下步骤执行：

## 1. 先拉取实时规范与全局目录

动手写代码前，先调用 Keyline MCP 工具 `keyline_get_micro_tool_guide`（可传目标 `slug`）获取本机真实的：
- **全局统一源码目录** `sourcesRootDir`（`<dataDir>/micro-tool-sources/<slug>/`）
- **托管持久化数据目录** `dataRootDir`（`<dataDir>/micro-tools-data/<slug>/`）
- **完整 `manifest.json`、A2UI 组件、`ctx.exec` 与存储规范**

若用户要迭代已有工具，先调 `keyline_list_tools(includeDisabled: true)` 找到该工具的 `sourceDir`，直接在原目录修改并递增 `version`。

## 2. 目录边界与数据托管红线

- **源码统一存放与独立 Git 仓**：除非用户明确指定外部仓库路径，所有新建或修改的自定义小工具源码一律放在 `sourcesRootDir/<slug>/` 内。**每个小工具各自作为一个独立的 Git 仓库（`<slug>/.git`）由你自行管理**（Keyline 宿主不介入 Git 操作）：新建时在 `<slug>/` 内自行 `git init` 与配置 `.gitignore`（忽略 `.DS_Store`、`__pycache__/`、`.pytest_cache/`、`.venv/`、`*.kltool`），每次自测通过并安装/升级后自行提交版本记录；切勿在父目录 `sourcesRootDir` 建总仓。打包/导入会自动忽略 `.git`、`__pycache__`、`.pytest_cache`、`.venv`，但禁止 `node_modules`。**严禁**将自定义小工具源码写进无关业务仓库或 Keyline 本体代码仓。
- **数据统一托管**：工具需要持久化配置、历史记录、缓存或 SQLite 时，Node 代码必须使用 `ctx.storage` 或 `ctx.dataDir`，Python/外部脚本子进程必须使用环境变量 `KEYLINE_TOOL_DATA_DIR`（默认工作目录即为该目录）。**严禁**在 `~/Library/Application Support/<自造目录>` 或其他宿主任意路径建库。
- **运行槽只读**：严禁直接手动修改 `packagesRootDir/<slug>/`（`micro-tools/<slug>`）或 `agent.sqlite`，安装与升级必须通过 Keyline MCP 工具完成。

## 3. 选型与实现

- **纯 Node 22 单文件工具**（零外部依赖、无 `process:exec`）：优先使用 `ui: "a2ui"` 构建极简原生交互面板（主操作保持 1~2 个按钮，禁止输出原始 HTML），简单单次转换用 `ui: "schema"`。
- **多文件插件包 / Python / 需调用白名单命令**：在 `sourcesRootDir/<slug>/` 内编写 `manifest.json`（`schemaVersion: 2`）、`command.mjs` 和附属脚本；需要外部脚本或命令时声明 `permissions: ["process:exec"]` 及 `exec.scripts` / `exec.commands` 白名单（禁止 `sh`/`bash`/`zsh`/`sudo`/`osascript` 等通用 Shell）。A2UI 工具建议同时导出 `export default async function run(input, ctx)` 以支持伙伴无头调用。

## 4. 沙箱自测、原生安装与交付

1. **沙箱自测**：调用 `keyline_test_micro_tool` 验证零报错——多文件包直接传 `sourceDir`（必要时分别测 `mode: "a2ui"` 与 `mode: "schema"`，以及关键 `testAction`）；单文件草稿可传 `slug` + `title` + `code`。
2. **原生安装/升级**：
   - 多文件包先调 `keyline_inspect_tool_package({ sourceDir })` 校验，再调 `keyline_import_tool_package({ sourceDir })` 安装或升级（含高危权限时自动弹出原生审批卡，严禁使用桌面操控去点界面）。
   - 单文件包调 `keyline_save_micro_tool` 直接上架（会自动将源码同步保存至 `sourcesRootDir/<slug>/`）。
3. **可选导出与交付**：需要分享 `.kltool` 文件时调 `keyline_export_tool_package({ toolId })`。回复中附上返回的 `cardSnippet`（或 `[工具名](keyline://tool/<id>)`），并简明交代用法、源码目录和托管数据目录。
