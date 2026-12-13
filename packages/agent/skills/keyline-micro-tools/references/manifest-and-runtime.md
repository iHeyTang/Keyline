# `.kltool` v2 清单与运行时 API 参考

## 1. `manifest.json` 规范（schemaVersion 2）

```json
{
  "schemaVersion": 2,
  "slug": "example-tool",
  "title": "简短中文名称（<=18字）",
  "version": "1.0.0",
  "description": "一句话说明用途",
  "keywords": ["关键词1", "关键词2"],
  "os": ["macos"],
  "entry": "command.mjs",
  "ui": "a2ui",
  "icon": "icon.svg",
  "showInLauncher": true,
  "permissions": ["storage", "process:exec"],
  "exec": {
    "scripts": ["scripts/worker.py"],
    "commands": ["git"],
    "timeoutMs": 15000
  },
  "inputSchema": {
    "type": "object",
    "properties": {
      "query": { "type": "string", "title": "查询词", "description": "可选过滤词" }
    }
  },
  "outputSchema": { "type": "object" }
}
```

- **slug**：小写字母或数字开头，仅含 `a-z0-9._-`（1～64 字符），升级时保持不变。
- **permissions（最小必要权限）**：仅允许 `storage`、`secrets`、`fs:read`、`fs:write`、`net:read`、`net:write`、`clipboard:write`、`env:read`、`process:exec`。纯文本/计算留空数组 `[]`。需要令牌/密码时务必声明 `secrets`。
- **exec 白名单规则**（仅当声明 `process:exec` 时生效）：
  - `exec.scripts`：包内相对路径（支持 `.mjs`/`.js`/`.cjs`、`.py`、`.sh` 或具可执行权限脚本），禁止 `..` 与符号链接。
  - `exec.commands`：纯命令名（如 `git`、`rg`、`glab`、`ffmpeg`），**严禁** `sh`/`bash`/`zsh`/`dash`/`fish`/`cmd`/`powershell`/`pwsh`/`sudo`/`su`/`doas`/`osascript`/`eval`/`exec`。
  - `exec.timeoutMs`：1000～60000 毫秒（默认 15000）。
- **体积与依赖**：Node 入口仅允许 Node 22 内置模块（`node:fs`、`node:path`、`node:crypto`、`node:sqlite` 等），严禁 `node_modules` 与符号链接；单包 <= 256 文件、<= 32 MiB、单文件 <= 16 MiB。

## 2. 入口脚本 `command.mjs` 导出约定

- **A2UI 交互面板（`ui: "a2ui"`）**：
  - `export async function init(input, ctx)`（也可命名为 `render` 或 `onInit`）：返回初始 `{ rootId, components, dataModel, effects? }`（或 `{ messages, effects? }`）。
  - `export async function onAction(action, state, ctx)`：`action` 为 `{ surfaceId, actionName, sourceComponentId, context, dataModel }`，`state` 为合并后的当前 `dataModel`。
  - **推荐同时导出** `export default async function run(input, ctx)`，支持伙伴通过 `keyline_run_tool` 无头调用同一能力。
- **Schema 表单模式（`ui: "schema"`）**：
  - `export default async function run(input, ctx)` 返回 `{ output, artifacts?: [{ name, mimeType, text? | base64? }] }`。

## 3. 运行时 `ctx` 上下文 API

- `ctx.toolId` / `ctx.slug` / `ctx.actor`（`"human" | "agent"`）/ `ctx.permissions`
- `ctx.packageDir`：只读包目录（读取包内模板或静态资源）
- `ctx.dataDir`：Keyline 托管的专属持久化数据目录（普通工具为 `{{micro_tool_data_dir}}/<slug>`；`project_bound` 多项目复用工具在具体项目下运行时自动隔离到 `{{micro_tool_data_dir}}/<slug>/projects/<projectKey>`），可自由读写文件 / SQLite
- `ctx.project`：当微工具归属某个项目，或 `project_bound` 工具在某个项目下运行时存在（无项目上下文时为 `null`），包含 `{ id, name, slug?, defaultCwd?, wikiDir?, referencePaths? }`；声明 `fs:read` / `fs:write` 时沙箱自动放行项目目录读写
- `ctx.storage`：`await ctx.storage.get(key, fallback)` / `set(key, val)` / `delete(key)` / `keys()` / `getAll()` / `clear()`（基于 `ctx.dataDir/_kv.json`，上限 8 MiB）
- `ctx.secrets`（需声明 `secrets` 权限；按工具 `slug` 严格隔离，`project_bound` 工具额外按当前项目隔离，由 Keyline 宿主代理读写本机系统钥匙串）：
  - `await ctx.secrets.has(key)` -> `boolean`
  - `await ctx.secrets.get(key)` -> `string | null`（读取的机密值会被宿主自动追踪并在输出/错误中脱敏，防止意外回流到界面或模型上下文）
  - `await ctx.secrets.keys()` -> `string[]`（已配置键名列表，不含值）
  - `await ctx.secrets.delete(key)` -> `boolean`
  - 写入密钥由用户通过 A2UI `prompt_secret` effect 或伙伴调用 `boss_request_secret` 在 Keyline 桌面端原生密码框中直接完成，工具脚本不直接写明文密钥。
- `ctx.exec(target, args = [], opts = {})`（需 `process:exec` 且 `target` 已声明于 `exec.scripts` 或 `exec.commands`）：
  - `opts`: `{ stdin?: string, cwd?: "data" | "package" | "project" | "<dataDir内相对路径>", timeoutMs?: number }`（`cwd: "project"` 仅在绑定有工作目录的项目工具中可用）
  - 返回：`{ exitCode, stdout, stderr, timedOut, durationMs }`
  - 子进程默认 `cwd` 为托管数据目录，自动注入环境变量：`KEYLINE_TOOL_ID`、`KEYLINE_TOOL_SLUG`、`KEYLINE_TOOL_DIR`、`KEYLINE_TOOL_DATA_DIR`（项目工具额外注入 `KEYLINE_PROJECT_ID`、`KEYLINE_PROJECT_NAME`、`KEYLINE_PROJECT_CWD`、`KEYLINE_PROJECT_WIKI_DIR`）。
- `ctx.clipboard.writeText(text)`（仅单次 `run` 且声明 `clipboard:write`；A2UI 面板请使用 `copy_text` effect）。
