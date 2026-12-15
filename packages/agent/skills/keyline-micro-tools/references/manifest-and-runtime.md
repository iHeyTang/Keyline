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
- **permissions（最小必要权限）**：
  - **基础沙盒权限**：`storage`、`secrets`、`fs:read`、`fs:write`（高风险）、`net:read`、`net:write`（高风险）、`clipboard:write`、`env:read`、`process:exec`（高风险）。纯文本/计算留空数组 `[]`。需要令牌/密码时务必声明 `secrets`。
  - **Keyline 本体 Host SDK 权限**：
    - `keyline:tasks:read`（标准）：读取任务列表/详情、收件箱、动态
    - `keyline:tasks:write`（高风险）：更新已有任务（补充指示、重命名、改流转状态/项目/账本；新建任务请走 `open_new_task` effect 拉起原生弹窗，禁止静默创建）
    - `keyline:projects:read`（标准）：读取项目、Wiki、版本化文档、交付产物
    - `keyline:projects:write`（高风险）：写入项目 Wiki、创建/更新版本化文档及状态
    - `keyline:workspace:read`（标准）：全工作台全文检索、读取伙伴/工具/技能/快捷指令/统一记忆
    - `keyline:memory:write`（高风险）：更新与删除统一记忆
    - `keyline:automations:read`（标准）：读取定时任务、文件夹/GitHub/网页监听器及触发任务
    - `keyline:automations:write`（高风险）：创建、更新、启停或立即触发定时任务与监听器
    - `keyline:connectors:read`（标准）：复用 Keyline 已授权连接器读取飞书文档/知识库/云盘、GitHub 仓库/Issue/PR、Apple 日历/提醒/邮件
    - `keyline:connectors:write`（高风险）：写入 GitHub Issue/评论、创建 Apple 日历/提醒、向外部绑定渠道发消息
    - `keyline:tools:call`（高风险）：无头调用其他已启用 Keyline 微工具（最大递归深度 3）
- **exec 白名单规则**（仅当声明 `process:exec` 时生效）：
  - `exec.scripts`：包内相对路径（支持 `.mjs`/`.js`/`.cjs`、`.py`、`.sh` 或具可执行权限脚本），禁止 `..` 与符号链接。
  - `exec.commands`：纯命令名（如 `git`、`rg`、`glab`、`ffmpeg`），**严禁** `sh`/`bash`/`zsh`/`dash`/`fish`/`cmd`/`powershell`/`pwsh`/`sudo`/`su`/`doas`/`osascript`/`eval`/`exec`。
  - `exec.timeoutMs`：1000～60000 毫秒（默认 15000）。
- **体积与依赖**：Node 入口仅允许 Node 22 内置模块（`node:fs`、`node:path`、`node:crypto`、`node:sqlite` 等），严禁 `node_modules` 与符号链接；单包 <= 256 文件、<= 32 MiB、单文件 <= 16 MiB。

## 2. 入口脚本 `command.mjs` 导出约定

- **A2UI 交互面板（`ui: "a2ui"`）**：
  - `export function init(input, ctx)`（也可命名为 `render` 或 `onInit`，**强制为同步函数，禁止 `async` 或返回 `Promise`**）：必须瞬间同步返回首屏 `{ rootId, components, dataModel, effects? }`（或 `{ messages, effects? }`）。**严禁**在模块顶层 `await` 或 `init()` 中等待网络请求、子进程或耗时 I/O。
  - `export async function onAction(action, state, ctx)`：`action` 为 `{ surfaceId, actionName, sourceComponentId, context, dataModel }`，`state` 为合并后的当前 `dataModel`。可返回完整面板、`{ dataModel, effects? }` 局部更新，或立即返回加载态并在后台异步完成后调用 `ctx.update(...)`。
  - **推荐同时导出** `export default async function run(input, ctx)`，支持伙伴通过 `keyline_run_tool` 无头调用同一能力（无头模式允许 `async` 等待完整结果）。
- **Schema 表单模式（`ui: "schema"`）**：
  - `export default async function run(input, ctx)` 返回 `{ output, artifacts?: [{ name, mimeType, text? | base64? }] }`。

### 最佳体验范式（缓存秒开 + 后台异步刷新 + `ctx.update` 推送）

涉及网络请求、`ctx.exec` 或 `ctx.secrets` 的 A2UI 工具，遵循以下模式可保证 `< 50ms` 秒开且交互不卡顿：

```js
let reqSeq = 0;

function renderPanel(data, { loading = false, error = "" } = {}) {
  const subtitle = loading
    ? (data ? `上次更新 ${data.updatedAt} · 正在刷新…` : "正在加载最新数据…")
    : (error ? `更新失败：${error}` : (data ? `更新于 ${data.updatedAt}` : "暂无数据"));
  return {
    rootId: "root",
    components: [
      { id: "root", type: "Column", gap: "sm", padding: "md", scroll: true, children: ["status", "refresh"] },
      { id: "status", type: "Text", text: subtitle, variant: "caption" },
      { id: "refresh", type: "Button", label: loading ? "刷新中…" : "刷新数据", disabled: loading, action: { name: "refresh" } },
    ],
    dataModel: { data, loading, error },
  };
}

async function refreshInBackground(ctx, fallbackData) {
  const seq = ++reqSeq;
  try {
    // 若有多个独立数据源，可各自完成后分别 ctx.update(...) 渐进渲染
    const res = await ctx.exec("worker.py", [], { timeoutMs: 15000 });
    if (res.exitCode !== 0 || res.timedOut) throw new Error("数据拉取超时或失败");
    const fresh = JSON.parse(res.stdout);
    if (seq !== reqSeq) return; // 防旧请求覆盖新结果
    ctx.storage.set("cache", fresh);
    ctx.update(renderPanel(fresh, { loading: false }));
  } catch (err) {
    if (seq !== reqSeq) return;
    ctx.update(renderPanel(fallbackData, { loading: false, error: err?.message || "请求失败" }));
  }
}

export function init(_input, ctx) {
  const cached = ctx.storage.get("cache", null); // 同步读取本地缓存
  void refreshInBackground(ctx, cached);         // 后台异步刷新，不阻塞首帧
  return renderPanel(cached, { loading: true }); // 立即同步返回首帧
}

export function onAction(action, state, ctx) {
  if (action.actionName === "refresh") {
    void refreshInBackground(ctx, state.data ?? null);
    return renderPanel(state.data ?? null, { loading: true });
  }
  return renderPanel(state.data ?? null);
}
```

- **多数据源渐进渲染**：如果同时请求 A、B 两个接口，不必 `Promise.all` 等最慢的那个；谁先返回就先 `ctx.update(...)` 把已就绪部分渲染给用户。
- **密钥检查不阻塞首屏**：`ctx.secrets.has(key)` 是异步宿主调用；先在同步 `init()` 返回缓存或「检查配置中…」首屏，再在后台检查密钥，若未配置则 `ctx.update(...)` 展示「配置令牌」按钮（点击触发 `prompt_secret` effect）。
- **外部请求超时控制**：在后台异步任务中为每个网络请求或 `ctx.exec` 明确设置合理超时，并对相互独立的数据源并行拉取、先到先 `ctx.update(...)`，避免单源抖动拖慢整页体验。

## 3. 运行时 `ctx` 上下文 API

- `ctx.toolId` / `ctx.slug` / `ctx.actor`（`"human" | "agent"`）/ `ctx.permissions`
- `ctx.packageDir`：只读包目录（读取包内模板或静态资源）
- `ctx.dataDir`：Keyline 托管的专属持久化数据目录（普通工具为 `{{micro_tool_data_dir}}/<slug>`；`project_bound` 多项目复用工具在具体项目下运行时自动隔离到 `{{micro_tool_data_dir}}/<slug>/projects/<projectKey>`），可自由读写文件 / SQLite
- `ctx.project`：当微工具归属某个项目，或 `project_bound` 工具在某个项目下运行时存在（无项目上下文时为 `null`），包含 `{ id, name, slug?, defaultCwd?, wikiDir?, referencePaths? }`；声明 `fs:read` / `fs:write` 时沙箱自动放行项目目录读写
- `ctx.storage`：**同步** KV 读写（亦兼容在 `async` 函数中 `await` 调用）：`ctx.storage.get(key, fallback)` / `set(key, val)` / `delete(key)` / `keys()` / `getAll()` / `clear()`（基于 `ctx.dataDir/_kv.json`，上限 8 MiB；可在同步 `init()` 中直接读取缓存）
- `ctx.update(payload)`（仅 A2UI 会话可用）：从后台异步任务随时向已打开的面板推送增量或全量更新，支持 `{ rootId, components, dataModel?, effects? }`、`{ messages, effects? }`、或局部 `{ dataModel, effects? }` / `{ effects }`。宿主会自动按顺序在首帧之后派发，并自动对已加载的 `ctx.secrets` 明文脱敏。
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

## 4. Keyline 本体 Host SDK（`ctx.keyline`）

微工具（含 A2UI 交互面板与无头 `run()`）均可通过 `await ctx.keyline.*` 或通用 `await ctx.keyline.call(method, params)` 访问 Keyline 本体能力；按 `manifest.json` 的 `permissions` 严格鉴权。`keyline_test_micro_tool` 沙盒试跑默认挂载**只读** Host Bridge（所有 `read` 接口实时可用，写操作会在试跑中安全拦截提示，待安装启用后生效）。

- **自省（免额外权限）**：
  - `await ctx.keyline.capabilities()` -> `{ permissions, readOnlyMode, project, methods }`
- **任务与收件箱**：
  - `keyline:tasks:read`：
    - `await ctx.keyline.tasks.list({ projectId?, allProjects?, phase?, query?, limit? })` -> `{ projectId, total, tasks: [{ id, title, status, phase, disposition, interactionState, projectId, projectName, ownerAgentId, ownerAgentName, bossSummary, pendingDecisionCount, artifactCount, subtaskCount, progressDone, progressTotal, createdAt, updatedAt, finishedAt, link }] }`（项目工具不传 `projectId` 且未设 `allProjects: true` 时，自动收口在当前 `ctx.project.id`）
    - `await ctx.keyline.tasks.get(taskId)` -> 任务完整摘要、子任务、交付物、关联文档（含 `link`）、产物（含 `previewLink`）与工作账本
    - `await ctx.keyline.tasks.inbox({ includeResolved? })` / `await ctx.keyline.tasks.activity({ limit? })`
  - `keyline:tasks:write`（仅更新已有任务；新建任务请用 `open_new_task` effect 拉起原生弹窗，免写权限）：
    - `await ctx.keyline.tasks.instruct(taskId, instruction, { deliveryMode?, assigneeAgentId? })`
    - `await ctx.keyline.tasks.rename(taskId, title)`
    - `await ctx.keyline.tasks.setDisposition(taskId, disposition, waitingMeta?)`
    - `await ctx.keyline.tasks.setProject(taskId, projectId)`
    - `await ctx.keyline.tasks.patchLedger(taskId, patch)` / `await ctx.keyline.tasks.markViewed(taskId)`
- **项目、Wiki、文档与产物**：
  - `keyline:projects:read`：
    - `await ctx.keyline.projects.list({ includeArchived? })` / `await ctx.keyline.projects.get(projectId?)`
    - `await ctx.keyline.wiki.tree(projectId?)` / `await ctx.keyline.wiki.read({ projectId?, rootKey?, relativePath })` / `await ctx.keyline.wiki.search({ projectId?, query, limit? })`
    - `await ctx.keyline.docs.list({ rootTaskId?, kind?, status?, limit? })` / `await ctx.keyline.docs.get(id)` / `await ctx.keyline.docs.revisions(documentId)`
    - `await ctx.keyline.artifacts.list(taskId)` / `await ctx.keyline.artifacts.get(id)` / `await ctx.keyline.artifacts.read(id, { offset?, length?, encoding? })`
  - `keyline:projects:write`：
    - `await ctx.keyline.wiki.write(relativePath, content, { projectId? })` / `await ctx.keyline.wiki.mkdir(relativePath, { projectId? })`
    - `await ctx.keyline.docs.upsert({ id?, rootTaskId?, title, kind?, format?, content, status?, summary? })` / `await ctx.keyline.docs.setStatus(documentId, status, note?)`
- **全工作台与统一记忆**：
  - `keyline:workspace:read`：
    - `await ctx.keyline.search(queryOrOpts)`
    - `await ctx.keyline.agents.list({ includeArchived? })` / `await ctx.keyline.agents.get(agentId)`
    - `await ctx.keyline.tools.list({ enabledOnly?, query?, projectId? })` / `await ctx.keyline.skills.list()` / `await ctx.keyline.quickActions.list()`
    - `await ctx.keyline.memory.list({ scope?, limit? })` / `await ctx.keyline.memory.search({ query, scope?, limit? })`
  - `keyline:memory:write`：
    - `await ctx.keyline.memory.update({ scope, key, value })` / `await ctx.keyline.memory.delete({ scope, key })`
- **自动化（定时任务与监听器）**：
  - `keyline:automations:read`：
    - `await ctx.keyline.schedules.list()` / `await ctx.keyline.schedules.history(scheduleId)`
    - `await ctx.keyline.watchers.list()` / `await ctx.keyline.githubWatchers.list()` / `await ctx.keyline.webWatchers.list()`
    - `await ctx.keyline.automations.tasks({ projectId?, ruleKind?, ruleId?, limit? })`
  - `keyline:automations:write`：
    - `await ctx.keyline.schedules.{ create, update, setEnabled, runNow }`
    - `await ctx.keyline.watchers.{ create, update, setEnabled, scanNow }`
    - `await ctx.keyline.githubWatchers.{ setEnabled, pollNow }` / `await ctx.keyline.webWatchers.{ setEnabled, pollNow }`
- **已授权外部连接器与 Apple 生态（直接复用 Keyline 授权，免重配 Token）**：
  - `keyline:connectors:read`：
    - `await ctx.keyline.connectors.list({ agentId? })` / `listChats({ agentId, platform? })` / `searchHistory({ agentId, query, platform?, channelId?, limit? })`
    - `await ctx.keyline.feishu.{ status, docRead, docSearch, wikiList, driveList }`
    - `await ctx.keyline.github.{ status, repoList, issueList, issueRead, prRead, issueSearch }`
    - `await ctx.keyline.apple.{ status, calendarEvents, remindersList, mailSearch }`
  - `keyline:connectors:write`：
    - `await ctx.keyline.connectors.sendToChannel({ channelId, text })`
    - `await ctx.keyline.github.{ issueCreate, issueComment }`
    - `await ctx.keyline.apple.{ calendarCreate, remindersCreate }`
- **跨工具组合调用**：
  - `keyline:tools:call`：`await ctx.keyline.tools.run(toolId, input, { projectId? })`

### 常见交互模式：在面板中按标题搜索并关联 Keyline 任务
1. 在 `manifest.json` 声明 `["storage", "keyline:tasks:read"]`。
2. 在同步 `init()` 中立即渲染缓存列表；后台调用 `await ctx.keyline.tasks.list({ limit: 80 })` 拉取当前项目任务并通过 `ctx.update(...)` 刷新。
3. 在「关联任务」弹窗/区域用 `TextField`（输入关键词）+ `List`（展示匹配的任务标题、负责人与状态），用户点击某项即保存 `{ taskId, title, link }`；点击「打开任务」时直接返回 `effects: [{ type: "open_url", url: item.link }]`（`keyline://task/<id>`）即可直达 Keyline 对应任务。
