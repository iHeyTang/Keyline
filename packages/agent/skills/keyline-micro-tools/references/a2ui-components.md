# Keyline A2UI 声明式组件速查

Keyline A2UI 面板完全使用原生组件渲染，**严禁输出原始 HTML/CSS**。设计保持极简克制：主操作控制在 1～2 个按钮，避免冗余嵌套与视觉噪音。所有可绑定动态属性均支持 JSON Pointer 绑定 `{ "path": "/field" }`。**首屏体验**：`init` 必须同步瞬间返回（展示本地缓存或清晰加载占位），任何异步/远程数据通过后台任务完成后调用 `ctx.update(...)` 推送更新。

## 1. 布局、导航与浮层组件

- `Column`: `{ id, type: "Column", children: string[], gap?: "none"|"xs"|"sm"|"md"|"lg", padding?: "none"|"sm"|"md"|"lg", align?: "start"|"center"|"end"|"stretch", justify?: "start"|"center"|"end"|"between", grow?: boolean, scroll?: boolean }`
- `Row`: `{ id, type: "Row", children: string[], gap?, padding?, align?, justify?, wrap?: boolean, grow?: boolean }`
- `Grid`: `{ id, type: "Grid", children: string[], columns?: number|"auto", minItemWidth?: number, gap?, padding?, align?, grow?: boolean }`（自适应多列网格，`columns` 支持 `1`–`6` 或 `"auto"`，搭配 `minItemWidth` 在窄侧栏自动折列）
- `SplitPane`: `{ id, type: "SplitPane", leftId: string, rightId: string, ratio?: number, direction?: "horizontal"|"vertical", minLeftPx?: number, minRightPx?: number, resizable?: boolean }`（`resizable: true` 启用可拖动/键盘调节分隔条，双击重置比例）
- `Drawer`: `{ id, type: "Drawer", open: boolean|{path}, title?, subtitle?, side?: "right"|"bottom", width?: number, children: string[], footerIds?: string[], closeAction? }`（受控侧滑/底部抽屉；点击遮罩、关闭按钮或按 `Esc` 自动写回 `open: false` 并触发 `closeAction`）
- `Card`: `{ id, type: "Card", title?, subtitle?, badge?, badgeTone?, children: string[], padding?: "none"|"sm"|"md", layer?: "base"|"raised", grow?: boolean, scroll?: boolean }`
- `Collapsible`: `{ id, type: "Collapsible", title, subtitle?, badge?, badgeTone?, defaultOpen?: boolean, content?, code?, language?, copyable?, children?: string[] }`（默认收起的原生折叠面板，支持完整 Markdown `content`（含表格/语法高亮代码块/图表）、`language`+`code` 快捷折叠代码，或嵌套 `CodeBlock`/`Table`/`KeyValue` 等子组件 `children`）
- `Toolbar`: `{ id, type: "Toolbar", leftIds?: string[], centerIds?: string[], rightIds?: string[], border?: "bottom"|"top"|"none" }`
- `Tabs`: `{ id, type: "Tabs", value, options: [{ value, label, count? }] | { path }, action? }`（`options` 支持路径绑定动态更新）
- `Divider`: `{ id, type: "Divider", orientation?: "horizontal"|"vertical" }`

## 2. 展示与数据组件

- `Text`: `{ id, type: "Text", text, variant?: "title"|"subtitle"|"body"|"caption"|"mono"|"muted", clamp?: number, selectable?: boolean }`
- `Badge`: `{ id, type: "Badge", label, tone?: "neutral"|"accent"|"ok"|"warn"|"danger" }`
- `KeyValue`: `{ id, type: "KeyValue", title?, subtitle?, items: [{ label, value, mono?, tone?, note? }], layout?: "inline"|"grid"|"list" }`
- `CodeBlock`: `{ id, type: "CodeBlock", code, language?: "sql"|"json"|"typescript"|"javascript"|"python"|"go"|"rust"|"java"|"swift"|"bash"|"yaml"|"toml"|"xml"|"css"|"diff"|"text"|"plain"|string, title?, meta?, copyable?: boolean, autoFormat?: boolean, showHeaderBar?: boolean, maxHeight?: number, grow?: boolean, emptyText? }`（23 种语言语法高亮，开启 `autoFormat` / `showHeaderBar` 可在面板中启用 SQL/JSON 格式化切换与顶栏）
- `JsonTree`: `{ id, type: "JsonTree", data, rootLabel?, emptyText? }`
- `DiffView`: `{ id, type: "DiffView", before, after, mode?: "side-by-side"|"unified", ignoreWhitespace?, changesOnly?, beforeLabel?, afterLabel? }`
- `ImageView`: `{ id, type: "ImageView", src, alt?, caption?, fit?: "contain"|"cover", frame?: "default"|"qr"|"checkerboard", maxHeight?, emptyText?, footerIds? }`（`frame: "checkerboard"` 提供透明棋盘格底纹，`fit: "cover"` 裁切铺满）
- `List`: `{ id, type: "List", items: [{ id, title, subtitle?, meta?, badge?, badgeTone?, icon?: "text"|"image"|"code"|"file"|"qr"|"diff"|"note"|"link"|"spark", thumbnailSrc?, active? }], selectedId?, emptyTitle?, emptyDescription?, selectAction?, activateAction?, keyboardNav?: boolean }`
- `Callout`: `{ id, type: "Callout", tone: "info"|"ok"|"warn"|"danger", title?, message, actionLabel?, action? }`
- `EmptyState`: `{ id, type: "EmptyState", icon?: "clipboard"|"json"|"qr"|"diff"|"tool"|"search", title, description?, actionLabel?, action? }`
- `Table`: `{ id, type: "Table", columns: [{ key, label, width?, align?, mono?, sortable? }] | { path }, rows, selectedId?, selectable?: boolean, selectedIds?: string[] | { path }, selectAction?, pageSize?: number, rowHeight?, searchable?, sortable?, searchPlaceholder?, emptyText?, maxHeight?, rowAction?, grow? }`
  - `columns` 支持路径绑定；`selectedId` 按 `row.id` 匹配加粗首列，绑定路径且配置 `rowAction` 时点击自动回写；`rowHeight` 为至少 1 的有限像素值（等高单行省略）。
  - `selectable` / `selectedIds` 启用首列多选框与全选，触发 `selectAction`（携带 `{ selectedIds, selectedRows }`）；`pageSize` 启用内置客户端分页。
  - 单元格支持普通值、徽标 `{ text, tone }`、链接 `{ text, href }`、以及行内按钮 `{ label, action, variant?, tone?, disabled? }` 或 `{ actions: [{ label, action, variant?, tone?, disabled? }] }`（触发时额外携带 `{ row, index, column }`）。
- `Chart`: `{ id, type: "Chart", kind: "vega-lite"|"mermaid", spec, title?, height? }`（Vega-Lite 支持 1–5,000 行内联数据与最多 4 层 `layer` + 可选 `resolve.scale`，禁止 `data.url`/`transform`；Mermaid 支持静态 `flowchart`/`graph`/`sequenceDiagram`）
- `Markdown`: `{ id, type: "Markdown", content, compact?, maxHeight? }`（安全 GFM Markdown、`<details><summary>` 折叠块、代码/图表围栏，支持 `https://` 与 `keyline://` 链接）
- `Progress`: `{ id, type: "Progress", value, max?, label?, detail?, tone?: "neutral"|"accent"|"ok"|"warn"|"danger" }`
- `Timeline`: `{ id, type: "Timeline", items: [{ id, title, detail?, time?, status?: "pending"|"running"|"ok"|"warn"|"danger" }], emptyText? }`

## 3. 交互输入组件

- `TextField`: `{ id, type: "TextField", value, label?, placeholder?, inputType?: "text"|"search"|"number"|"password"|"date"|"datetime-local", mono?, autoFocus?, clearable?, grow?, disabled?, error?, changeAction?, submitAction?, debounceMs? }`（`clearable` 对所有输入类型生效；真实令牌/密码请用 `prompt_secret` effect 配合 `ctx.secrets`，不要存在 `dataModel` 或 `ctx.storage`）
- `TextArea`: `{ id, type: "TextArea", value, label?, meta?, placeholder?, rows?, mono?, grow?, readOnly?, disabled?, error?, changeAction?, debounceMs? }`
- `Select`: `{ id, type: "Select", value, label?, showLabel?: boolean, options: [{ value, label, count? }] | { path }, disabled?, error?, grow?, changeAction? }`（默认 `label` 作无障碍标签，设 `showLabel: true` 渲染可见标签；`options` 支持路径绑定）
- `Switch`: `{ id, type: "Switch", checked, label?, disabled?, error?, changeAction? }`
- `CheckboxGroup`: `{ id, type: "CheckboxGroup", values: string[] | { path }, label?, options: [{ value, label, count? }] | { path }, direction?: "vertical"|"horizontal", disabled?, error?, changeAction? }`（多选复选框组，`changeAction` 携带 `{ values, toggled, checked }`）
- `RadioGroup`: `{ id, type: "RadioGroup", value, label?, options: [{ value, label, count? }] | { path }, direction?: "vertical"|"horizontal", disabled?, error?, changeAction? }`（单选按钮组，`changeAction` 携带 `{ value }`）
- `Slider`: `{ id, type: "Slider", value: number | { path }, min?: number, max?: number, step?: number, label?, unit?, showValue?: boolean, disabled?, error?, changeAction?, debounceMs? }`（滑块数值调节，`changeAction` 携带 `{ value }`）
- `Button`: `{ id, type: "Button", label, variant?: "filled"|"capsule"|"glass"|"text", size?: "small"|"regular", tone?: "default"|"danger", disabled?, action }`
- `FileDrop`: `{ id, type: "FileDrop", accept?: "image"|"text"|"any", multiple?: boolean, maxFiles?: number, maxBytes?: number, extractTables?: boolean, extensions?: string[], label?, hint?, previewSrc?, pickNativeImage?, clearLabel?, clearAction?, footerIds?, action }`（文本批量导入用 `accept: "text"` + `multiple: true`，开启 `extractTables: true` 可提取 XLSX/PDF/PNG/JPG 表格，工作区历史上下文可用时自动提供历史材料选择入口）

## 4. Action 与全部 18 种 Effects

- **Action 写法**：`{ "name": "action_name", "context": { "key": "literal", "bound": { "path": "/field" } } }`
- **反馈与确认**：
  - `{ type: "toast", text, tone?: "ok"|"info"|"warn"|"error" }`
  - `{ type: "confirm", title, message, confirmLabel?, cancelLabel?, tone?: "default"|"danger", afterAction, cancelAction?, context? }`（原生二次确认弹窗：确认触发 `afterAction` 并携带 `{ ...context, confirmed: true }`，取消时若指定 `cancelAction` 则回调并携带 `{ ...context, confirmed: false }`）
- **复制与保存**：
  - `{ type: "copy_text", text }`
  - `{ type: "copy_image", base64 }`
  - `{ type: "save_file", filename, text?, base64? }`
  - `{ type: "save_work", title, summary, materials, data? }`（需工作区历史上下文，弹出原生保存到任务弹窗）
- **跳转与协作**：
  - `{ type: "open_url", url }`（同时支持外部 `https://` 与 Keyline 内部深链 `keyline://task/<id>`、`keyline://task/new?...`、`keyline://doc/<id>`、`keyline://artifact/<id>`、`keyline://agent/<id>`、`keyline://tool/<id>`、`keyline://inbox`；`Markdown` 与 `Table` 单元格中的 `keyline://` 链接亦支持点击直达）
  - `{ type: "open_tool", toolId, initialInput?, pinned? }`
  - `{ type: "open_new_task", text?, projectId?, agentId?, materialIndices? }`（免权限：拉起 Keyline 原生「新建任务」弹窗并预填内容，传入 `materialIndices` 时先弹出原始材料勾选确认）
  - `{ type: "send_to_partner", text?, imageBase64?, imageName? }`
- **配置与本机能力**：
  - `{ type: "prompt_secret", key, label, title?, description?, placeholder?, afterAction?: "refresh" }`（需声明 `secrets` 权限：弹出 Keyline 原生密码框，Rust 直写系统钥匙串后自动触发 `afterAction` 刷新面板）
  - `{ type: "pick_data_source", kind: "file"|"folder" }`（需 `keyline:sources:read` 权限，桌面端选择后触发 `source_picked`）
  - `{ type: "configure_schedule", input }`（桌面端打开定时配置，序列化 `input` 上限 32,000 字节）
  - `{ type: "host_clipboard_read", mode?: "text"|"image", afterAction }`（需 `clipboard:read` 权限）
  - `{ type: "host_sample_color", afterAction }`（需 `system:color-sampler` 权限）
  - `{ type: "host_decode_qr", base64, afterAction }`（需 `system:qr-decode` 权限）
  - `{ type: "host_search_files", query, limit?, afterAction }`（需 `system:files-search` 权限）
  - `{ type: "host_open_path", path, reveal? }`（需 `system:files-open` 权限）
