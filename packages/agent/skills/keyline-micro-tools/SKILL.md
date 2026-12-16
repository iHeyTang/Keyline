---
name: keyline-micro-tools
description: 开发、自测、安装、升级、导出与管理 Keyline 0-Token 微工具及 `.kltool` v2 多文件插件包的标准流程。
metadata:
  display-name: 微工具开发与管理
---

# Keyline 微工具开发与管理

当用户要求制作、改造、调试、导出或管理 Keyline 小工具 / 微工具 / `.kltool` 插件包时，严格遵循本规范。完整清单/运行时参数见 `references/manifest-and-runtime.md`，A2UI 组件目录见 `references/a2ui-components.md`。

## 1. 目录分工与红线

- **全局统一源码目录（可读写、每个工具独立 Git 仓）**：`{{micro_tool_sources_dir}}/<slug>/`
  - 所有新建或迭代的自定义小工具源码，除非用户明确指定外部仓库路径，**一律建在 `{{micro_tool_sources_dir}}/<slug>/` 下**。
  - **每个小工具各自维护一个独立的 Git 仓库**（`<slug>/.git`），由你自行管理（Keyline 宿主不参与任何 Git 操作）：新建时在 `<slug>/` 内自行 `git init` 并配置 `.gitignore`（忽略 `.DS_Store`、`__pycache__/`、`.pytest_cache/`、`.venv/`、`*.kltool` 等），每次自测通过安装/升级后自行提交；**切勿**在父目录 `{{micro_tool_sources_dir}}` 初始化单一总仓库。
  - 可在 `<slug>/` 内自由编写单元测试或附属脚本；Keyline 导入与导出会自动忽略 `.git`、`__pycache__`、`.pytest_cache`、`.venv`、`.DS_Store`（但**禁止** `node_modules`）。
  - **严禁**把私人或自定义小工具源码写进无关业务仓库、用户项目仓库或 Keyline 本体源码仓库。
- **托管持久化数据目录（升级保留、卸载可选清理）**：`{{micro_tool_data_dir}}/<slug>/`
  - Node 入口通过 `ctx.storage`（KV，8 MiB 上限）或 `ctx.dataDir` 读写文件 / `node:sqlite`。
  - Python / 脚本子进程通过环境变量 `KEYLINE_TOOL_DATA_DIR`（子进程默认 `cwd` 即此目录）读写 SQLite、缓存与状态文件。
  - **严禁**私自在 `~/Library/Application Support/<自造目录>` 或宿主任意路径创建数据库或配置文件，否则 Keyline 工具面板无法统一统计、打开与清理数据。
- **机密令牌与密钥（绝不明文落盘，也绝不要求用户手配「钥匙串访问」）**：
  - 工具需要 API Token / 密码 / 密钥时，**必须**在 `manifest.json` 声明 `"secrets"` 权限，通过 `ctx.secrets.has(key)` / `ctx.secrets.get(key)` 隔离读取本工具专属系统钥匙串项。
  - 当检测到未配置密钥时，在 A2UI 面板放一个「配置令牌」按钮，点击后返回 `effects: [{ type: "prompt_secret", key, label, title?, description?, placeholder?, afterAction: "refresh" }]`——Keyline 宿主会原生弹出密码框并由 Rust 直写本机钥匙串，保存后自动触发 `afterAction` 刷新面板（0 Token、无 macOS 钥匙串重复弹窗、明文永不进 `dataModel` 或对话上下文）。
  - **严禁**把密钥存入 `ctx.storage` / `_kv.json` / 普通配置文件，也**不要**再用 `security find-generic-password` 逼用户手动打开「钥匙串访问」。
- **首屏秒开与异步加载铁律（强制同步 `init` + `ctx.update`）**：
  - A2UI 面板的 `init(input, ctx)`（或 `render` / `onInit`）**必须是同步函数**，运行时与导入校验都会直接拒绝 `async function` 或返回 `Promise`；同时也**严禁在模块顶层用 `await` 执行网络请求、子进程或耗时 I/O**（顶层仅可放轻量同步初始化或静态资源读取）。
  - **零等待首帧**：在同步 `init()` 中直接用同步 `ctx.storage.get(key, fallback)`、`readFileSync` 或 `node:sqlite` (`DatabaseSync`) 读取本地缓存并立即返回完整界面（有缓存则展示上次结果 + 轻量「正在刷新…」状态；首次无缓存则渲染清晰的加载骨架/空状态，绝不让用户干等宿主通用加载页）。
  - **异步数据自行处理并推送**：若需要调用网络接口、`ctx.keyline.*` 本体接口、`ctx.exec` 或 `ctx.secrets`，在同步 `init()` 中启动后台异步函数（不 `await`，如 `void refreshInBackground(ctx)`），完成后写入本地缓存并调用 `ctx.update(nextSurface)` 推送最新面板；有多路数据源时可先到先推（渐进呈现），务必用自增序号防旧请求覆盖新结果，并用 `try / catch` 兜底异常通过 `ctx.update(...)` 呈现友好错误。
- **优先直连 Keyline 本体 Host SDK（`ctx.keyline.*`）**：
  - 需要读取/检索项目任务、关联任务并点击直达、读写项目 Wiki/文档、全局检索、查看或触发自动化，或复用 Keyline 已授权的飞书/GitHub/Apple 日历提醒时，**直接在 `manifest.json` 声明最小必要 `keyline:*` 权限并调用 `await ctx.keyline.*`**（完整接口目录见 `references/manifest-and-runtime.md`），**严禁**退化为让用户手动粘贴 `keyline://task/...` 链接或重复配置飞书/GitHub 令牌。
  - A2UI 面板中的 `open_url` effect 与 `Markdown`/`Table` 链接原生支持 `keyline://task/<id>`、`keyline://task/new?...`、`keyline://doc/<id>`、`keyline://artifact/<id>`、`keyline://agent/<id>`、`keyline://tool/<id>`、`keyline://inbox` 内部跳转（内嵌面板与独立置顶窗均可用）。
  - **新建任务走原生弹窗（禁止静默建任务）**：从微工具发起新任务时，使用 A2UI effect `{ type: "open_new_task", text?, projectId?, agentId? }`（或 `open_url` 传 `keyline://task/new?...`）直接拉起 Keyline 原生「新建任务」弹窗并自动预填内容与归属项目，由用户确认派发（免写权限）。
  - **交互不卡死**：`onAction` 遇到耗时刷新时，也推荐先立即返回「刷新中」界面，再在后台完成后调用 `ctx.update(...)`，避免面板其他按钮在刷新期间被全局禁用。
- **已安装运行槽（只读产物，禁止手改）**：`{{micro_tool_packages_dir}}/<slug>/`
  - 由 `keyline_save_micro_tool` 或 `keyline_import_tool_package` 自动原子同步；切勿直接修改此目录。

## 2. 标准 6 步开发闭环

0. **前置权限与按需工具包检查（禁止降级替代）**：
   - 若 `keyline_list_tools` 已挂载但未见 `keyline_test_micro_tool` / `keyline_save_micro_tool` / `keyline_import_tool_package`，说明已拥有权限、开发类接口收纳在按需包中：先调用 `keyline_toolset_help({ toolset: "micro_tool_dev" })` 查看签名，再用 `keyline_toolset_read` / `keyline_toolset_exec` 当轮直接调用（无需重新申请权限）。
   - 若当前工具列表连 `keyline_list_tools` 都未挂载（或 `keyline_toolset_help` 提示缺少 `extensions` 权限），说明本伙伴尚未开启「Keyline 微工具与扩展」权限（属于伙伴权限开关，与桌面端或飞书主人单聊无关）。**严禁擅自降级输出独立 HTML 网页、外部脚本或源码 ZIP 压缩包**，也严禁归咎于“当前飞书会话没有接口”；必须第一时间调用 `boss_request_capability({ capability: "extensions", reason: "...", nextStep: "..." })` 弹出原生一键开通卡，主人点按开通后 Keyline 宿主会自动加载微工具接口并无缝继续完成开发与安装。
1. **查重与定位**：先调 `keyline_list_tools(includeDisabled: true)` 检查是否已有同名工具，并获取全局 `sourcesRootDir` / `dataRootDir` 及各工具当前 `sourceDir` / `dataDir`。迭代已有工具时直接在其 `sourceDir` 修改并递增 `version`。
2. **选择形态**：
   - **单文件纯 Node 22 工具**（零外部依赖、无需 `process:exec`）：优先使用 `ui: "a2ui"` 构建极简原生交互面板（1～2 个高频主操作，禁止输出原始 HTML），简单单次转换用 `ui: "schema"`。可直接在 `{{micro_tool_sources_dir}}/<slug>/` 编写，或直接调 `keyline_test_micro_tool` + `keyline_save_micro_tool`（保存时会自动同步源码至 `{{micro_tool_sources_dir}}/<slug>/`）。
   - **多文件插件包 / Python / 外部命令白名单 / 自定义图标**：必须在 `{{micro_tool_sources_dir}}/<slug>/` 内按 `.kltool` v2 规范组织 `manifest.json`、`command.mjs` 及附属脚本。A2UI 工具建议同时导出 `export default async function run(input, ctx)` 以支持伙伴无头调用。
3. **编写清单与实现**：参照 `references/manifest-and-runtime.md` 写好 `manifest.json`（`schemaVersion: 2`、最小权限与 `exec` 白名单）和 `command.mjs`；需要交互面板时参照 `references/a2ui-components.md`。
4. **沙箱自测**：
   - 多文件包：调用 `keyline_test_micro_tool({ sourceDir: "{{micro_tool_sources_dir}}/<slug>", input, mode: "a2ui" | "schema", testAction?, waitForUpdateMs?, projectId? })` 在真实 Node `--permission` 沙箱与隔离临时数据目录中验证零报错（确认 `init` 为同步秒开、如需验证后台 `ctx.update(...)` 异步推送可传 `waitForUpdateMs`；只读 `ctx.keyline.*` 接口在沙盒试跑中实时可用，写操作会被安全拦截提示直至安装；同时支持面板与无头调用时，建议分别测 `mode: "a2ui"` 与 `mode: "schema"`）。
   - 单文件草稿：传 `slug`、`title`、`code` 调用 `keyline_test_micro_tool`。
5. **校验、原生安装/升级与提交**：
   - 多文件包：先调 `keyline_inspect_tool_package({ sourceDir })` 校验清单与风险级别，再调 `keyline_import_tool_package({ sourceDir, projectId? })` 原生安装或升级（含高风险权限如 `process:exec` / `fs:write` / `net:write` / `keyline:*:write` / `keyline:tools:call` 时自动弹 Keyline 原生审批卡，严禁桌面操控点界面）。
   - 单文件包：调 `keyline_save_micro_tool({ ..., projectId? })` 直接上架（含高风险权限时同样自动走原生审批卡）。
   - **作用域判定（三选一）**：
     - `scopeMode: "project"` + `projectId`：仅服务某个具体项目工作流（如某项目的专属分支看板、发布检查），上架到该项目「工具箱」；务必通过 `ctx.project?.defaultCwd` / `ctx.exec(..., { cwd: "project" })` 读取项目目录，禁止写死本地路径。
     - `scopeMode: "project_bound"`（不传 `projectId`）：**跨项目复用的通用项目工具**（如通用的 Git 分支管理、需求追踪看板），会自动出现在所有项目的「工具箱」中，运行时由宿主注入当前项目的 `ctx.project` 并自动隔离每个项目的 `ctx.dataDir` / `ctx.storage`。
     - `scopeMode: "global"`（默认，不传 `projectId`）：跨场景日常通用工具（翻译、编码转换、计算器等）。
   - 在 `{{micro_tool_sources_dir}}/<slug>/` 内做好该版本的 Git 提交。
6. **交付、对话流嵌入与日常管理**：
   - 导出可分享 `.kltool` 压缩包调 `keyline_export_tool_package({ toolId })`；启停、闪派显示、切换作用域（`set_scope` / `set_project`）或卸载调 `keyline_manage_tool`。
   - 所有 A2UI 面板工具都可通过 `keyline_render_tool({ toolId, input, title?, projectId? })` 直接以交互小窗嵌入对话流（运行时 `ctx.presentation` 为 `"inline"`，独立面板/置顶窗为 `"panel"`），将返回的 `embedSnippet` 原样放入正文对应位置即可。
   - 安装/升级后回复用户时附上返回的 `cardSnippet`（或 `[工具名](keyline://tool/<id>)`），并简明交代用法、源码目录和托管数据目录。
