# Keyline A2UI 声明式组件速查

Keyline A2UI 面板完全使用原生组件渲染，**严禁输出原始 HTML/CSS**。设计保持极简克制：主操作控制在 1～2 个按钮，避免冗余嵌套与视觉噪音。所有动态属性均支持 JSON Pointer 绑定 `{ "path": "/field" }`。**首屏体验**：`init` 必须同步瞬间返回（展示本地缓存或清晰加载占位），任何异步/远程数据通过后台任务完成后调用 `ctx.update(...)` 推送更新。

## 1. 布局容器组件

- `Column`: `{ id, type: "Column", children: string[], gap?: "none"|"xs"|"sm"|"md"|"lg", padding?: "none"|"sm"|"md"|"lg", align?: "start"|"center"|"end"|"stretch", justify?: "start"|"center"|"end"|"between", grow?: boolean, scroll?: boolean }`
- `Row`: `{ id, type: "Row", children: string[], gap?, padding?, align?, justify?, wrap?: boolean, grow?: boolean }`
- `SplitPane`: `{ id, type: "SplitPane", leftId: string, rightId: string, ratio?: number, direction?: "horizontal"|"vertical", minLeftPx?: number, minRightPx?: number }`
- `Card`: `{ id, type: "Card", title?, subtitle?, badge?, badgeTone?, children: string[], padding?: "none"|"sm"|"md", layer?: "base"|"raised", grow?: boolean, scroll?: boolean }`
- `Collapsible`: `{ id, type: "Collapsible", title, subtitle?, badge?, badgeTone?, defaultOpen?: boolean, content?, code?, language?, copyable?, children?: string[] }`（默认收起的原生折叠面板，支持完整 Markdown `content`（含表格/语法高亮代码块/图表）、`language`+`code` 快捷折叠代码，或嵌套 `CodeBlock`/`Table`/`KeyValue` 等子组件 `children`）
- `Toolbar`: `{ id, type: "Toolbar", leftIds?: string[], centerIds?: string[], rightIds?: string[], border?: "bottom"|"top"|"none" }`
- `Tabs`: `{ id, type: "Tabs", value, options: [{ value, label, count? }], action? }`
- `Divider`: `{ id, type: "Divider", orientation?: "horizontal"|"vertical" }`

## 2. 展示组件

- `Text`: `{ id, type: "Text", text, variant?: "title"|"subtitle"|"body"|"caption"|"mono"|"muted", clamp?: number, selectable?: boolean }`
- `Badge`: `{ id, type: "Badge", label, tone?: "neutral"|"accent"|"ok"|"warn"|"danger" }`
- `KeyValue`: `{ id, type: "KeyValue", title?, subtitle?, items: [{ label, value, mono?, tone?, note? }], layout?: "inline"|"grid"|"list" }`
- `CodeBlock`: `{ id, type: "CodeBlock", code, language?: "sql"|"json"|"typescript"|"javascript"|"python"|"go"|"rust"|"java"|"swift"|"bash"|"yaml"|"toml"|"xml"|"css"|"diff"|"text"|"plain"|string, title?, meta?, copyable?: boolean, maxHeight?: number, grow?: boolean, emptyText? }`（多语言语法高亮，内置 SQL/JSON 格式化切换与一键复制）
- `JsonTree`: `{ id, type: "JsonTree", data, rootLabel?, emptyText? }`
- `DiffView`: `{ id, type: "DiffView", before, after, mode?: "side-by-side"|"unified", ignoreWhitespace?, changesOnly?, beforeLabel?, afterLabel? }`
- `ImageView`: `{ id, type: "ImageView", src, alt?, caption?, fit?: "contain"|"cover", frame?: "default"|"qr"|"checkerboard", maxHeight?, emptyText?, footerIds? }`
- `List`: `{ id, type: "List", items: [{ id, title, subtitle?, meta?, badge?, badgeTone?, icon?, thumbnailSrc?, active? }], selectedId?, emptyTitle?, emptyDescription?, selectAction?, activateAction?, keyboardNav?: boolean }`
- `Callout`: `{ id, type: "Callout", tone: "info"|"ok"|"warn"|"danger", title?, message, actionLabel?, action? }`
- `EmptyState`: `{ id, type: "EmptyState", icon?: "clipboard"|"json"|"qr"|"diff"|"tool"|"search", title, description?, actionLabel?, action? }`
- `Table`: `{ id, type: "Table", columns: [{ key, label, width?, align?, mono?, sortable? }], rows, selectedId?, rowHeight?, searchable?, sortable?, searchPlaceholder?, emptyText?, maxHeight?, rowAction?, grow? }`（`selectedId` 按 `row.id` 匹配并加粗首列，`rowHeight` 为有限且至少为 1 的 CSS 像素值，启用等高单行与溢出省略。支持本地排序与筛选，点击行可派发 `rowAction`）
- `Chart`: `{ id, type: "Chart", kind: "vega-lite"|"mermaid", spec, title?, height? }`（原生 Vega-Lite 图表或 Mermaid 流程图/时序图）
- `Markdown`: `{ id, type: "Markdown", content, compact?, maxHeight? }`（安全 GFM Markdown 渲染）
- `Progress`: `{ id, type: "Progress", value, max?, label?, detail?, tone?: "neutral"|"accent"|"ok"|"warn"|"danger" }`
- `Timeline`: `{ id, type: "Timeline", items: [{ id, title, detail?, time?, status?: "pending"|"running"|"ok"|"warn"|"danger" }], emptyText? }`

## 3. 交互输入组件

- `TextField`: `{ id, type: "TextField", value, label?, placeholder?, inputType?: "text"|"search"|"number"|"password", mono?, autoFocus?, clearable?, grow?, changeAction?, submitAction?, debounceMs? }`（注意：真实令牌/密码请用 `prompt_secret` effect 配合 `ctx.secrets`，不要存在 `dataModel` 或 `ctx.storage`）
- `TextArea`: `{ id, type: "TextArea", value, label?, meta?, placeholder?, rows?, mono?, grow?, readOnly?, changeAction?, debounceMs? }`
- `Select`: `{ id, type: "Select", value, label?, options: [{ value, label, count? }], changeAction? }`
- `Switch`: `{ id, type: "Switch", checked, label?, changeAction? }`
- `Button`: `{ id, type: "Button", label, variant?: "filled"|"capsule"|"glass"|"text", size?: "small"|"regular", tone?: "default"|"danger", disabled?, action }`
- `FileDrop`: `{ id, type: "FileDrop", accept?: "image"|"text"|"any", label?, hint?, previewSrc?, pickNativeImage?, clearLabel?, clearAction?, footerIds?, action }`

## 4. Action 与 Effects

- **Action 写法**：`{ "name": "action_name", "context": { "key": "literal", "bound": { "path": "/field" } } }`
- **全部 9 种 Effects**：
  - `{ type: "toast", text, tone?: "ok"|"info"|"warn"|"error" }`
  - `{ type: "copy_text", text }`
  - `{ type: "copy_image", base64 }`
  - `{ type: "save_file", filename, text?, base64? }`
  - `{ type: "open_tool", toolId, initialInput?, pinned? }`
  - `{ type: "open_url", url }`（同时支持外部 `https://` 与 Keyline 内部深链 `keyline://task/<id>`、`keyline://task/new?...`、`keyline://doc/<id>`、`keyline://artifact/<id>`、`keyline://agent/<id>`、`keyline://tool/<id>`、`keyline://inbox`；`Markdown` 与 `Table` 单元格中的 `keyline://` 链接亦支持点击直达）
  - `{ type: "open_new_task", text?, projectId?, agentId? }`（免权限：直接拉起 Keyline 原生「新建任务」弹窗并自动预填内容、归属项目与负责伙伴，由用户确认派发；未传 `projectId` 时自动继承当前工具所在项目）
  - `{ type: "send_to_partner", text?, imageBase64?, imageName? }`
  - `{ type: "prompt_secret", key, label, title?, description?, placeholder?, afterAction?: "refresh" }`（需声明 `secrets` 权限：弹出 Keyline 原生密码框，Rust 直写系统钥匙串后自动触发 `afterAction` 刷新面板）
