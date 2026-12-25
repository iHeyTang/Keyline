# Keyline A2UI 声明式组件速查

<!-- Generated from packages/agent/a2ui-catalog.ts — run `npm run gen:a2ui-docs` to update. -->

Keyline A2UI 面板完全使用原生组件渲染（当前共 34 个面板组件、18 种宿主 Effects），**严禁输出原始 HTML/CSS**。设计保持极简克制：主操作控制在 1～2 个按钮，避免冗余嵌套与视觉噪音。所有标为可绑定的属性均支持 JSON Pointer 绑定 `{ "path": "/field" }`（在 `template` 循环模板内支持相对路径如 `{ "path": "title" }`），所有组件均支持可选 `visible` 与 `tooltip`。**官方 A2UI 兼容**：容器 `children` 原生兼容官方 A2UI v0.8/v0.9 的 `{ explicitList }` 与 `{ template: { componentId, path | dataBinding } }`，且协议解析兼容 `beginRendering` / `surfaceUpdate` / `dataModelUpdate` 与 JSONL 消息流。**首屏体验**：`init` 必须同步瞬间返回（展示本地缓存或清晰加载占位），任何异步/远程数据通过后台任务完成后调用 `ctx.update(...)` 推送更新。

## 1. 布局、导航与浮层组件

- `Column`: `{ id, type: "Column", children: string[] | { explicitList: string[] } | { template: { componentId, path|dataBinding } }, gap?: "none"|"xs"|"sm"|"md"|"lg", padding?: "none"|"sm"|"md"|"lg", align?: "start"|"center"|"end"|"stretch", justify?: "start"|"center"|"end"|"between", grow?: boolean, scroll?: boolean }`（纵向排列容器，支持静态 ID 列表或官方 A2UI 声明式循环模板 `{ template: { componentId, path } }`，长内容可开启 `scroll`）
- `Row`: `{ id, type: "Row", children: string[] | { explicitList: string[] } | { template: { componentId, path|dataBinding } }, gap?: "none"|"xs"|"sm"|"md"|"lg", padding?: "none"|"sm"|"md"|"lg", align?: "start"|"center"|"end"|"stretch", justify?: "start"|"center"|"end"|"between", wrap?: boolean, grow?: boolean }`（横向排列容器，支持 `{ template }` 循环渲染，`wrap: true` 控制换行）
- `Grid`: `{ id, type: "Grid", children: string[] | { explicitList: string[] } | { template: { componentId, path|dataBinding } }, columns?: number|"auto", minItemWidth?: number, gap?: "none"|"xs"|"sm"|"md"|"lg", padding?: "none"|"sm"|"md"|"lg", align?: "start"|"center"|"end"|"stretch", grow?: boolean }`（自适应多列网格，`columns` 支持 `1`–`6` 或 `"auto"`，搭配 `minItemWidth` 自动折列；支持 `{ template }` 渲染动态卡片墙）
- `SplitPane`: `{ id, type: "SplitPane", leftId: string, rightId: string, ratio?: number, direction?: "horizontal"|"vertical", minLeftPx?: number, minRightPx?: number, resizable?: boolean }`（左右或上下分栏；`resizable: true` 启用可拖动与键盘调节分隔条，双击重置比例）
- `Drawer`: `{ id, type: "Drawer", open: boolean|{path}, title?, subtitle?, side?: "right"|"bottom"|"center", width?: number, children: string[] | { explicitList: string[] } | { template: { componentId, path|dataBinding } }, footerIds?: string[], closeAction? }`（受控侧滑抽屉 / 底部抽屉 / 居中轻弹窗（`side: "center"`）；点击遮罩、关闭按钮或按 `Esc` 自动写回 `open: false` 并触发 `closeAction`）
- `Card`: `{ id, type: "Card", title?, subtitle?, badge?, badgeTone?: "neutral"|"accent"|"ok"|"warn"|"danger", children: string[] | { explicitList: string[] } | { template: { componentId, path|dataBinding } }, padding?: "none"|"sm"|"md", layer?: "base"|"raised", grow?: boolean, scroll?: boolean }`（原生圆角卡片容器，可带标题、副标题与状态徽标，支持 `{ template }` 循环子项）
- `Collapsible`: `{ id, type: "Collapsible", title, subtitle?, badge?, badgeTone?: "neutral"|"accent"|"ok"|"warn"|"danger", defaultOpen?: boolean, content?, code?, language?, copyable?: boolean, children?: string[] | { explicitList: string[] } | { template: { componentId, path|dataBinding } } }`（默认收起的原生折叠面板，支持完整 Markdown `content`、`language`+`code` 快捷折叠代码，或嵌套 `children`）
- `Toolbar`: `{ id, type: "Toolbar", leftIds?: string[], centerIds?: string[], rightIds?: string[], border?: "bottom"|"top"|"none" }`（左/中/右三段式工具栏，各槽位传组件 ID 数组）
- `Tabs`: `{ id, type: "Tabs", value, options: [{ value, label, count? }] | { path }, action? }`（分段胶囊选项卡，`options` 支持路径绑定动态更新，切换自动写回 `value`）
- `Divider`: `{ id, type: "Divider", orientation?: "horizontal"|"vertical" }`（横向或纵向分隔线）

## 2. 展示与数据组件

- `Text`: `{ id, type: "Text", text, variant?: "title"|"subtitle"|"body"|"caption"|"mono"|"muted", clamp?: number, selectable?: boolean }`（纯文本展示，支持字号样式变体与多行截断）
- `Badge`: `{ id, type: "Badge", label, tone?: "neutral"|"accent"|"ok"|"warn"|"danger" }`（状态标签徽标）
- `KeyValue`: `{ id, type: "KeyValue", title?, subtitle?, items: [{ label, value, mono?, tone?, note?, trend?, trendTone?, icon? }], layout?: "inline"|"grid"|"list", emphasis?: "default"|"metric" }`（成组指标与键值状态列表，支持 `inline`、`grid`、`list` 布局，设 `emphasis: "metric"` 与 `trend` 可呈大数字 KPI 指标卡）
- `CodeBlock`: `{ id, type: "CodeBlock", code, language?, title?, meta?, copyable?: boolean, autoFormat?: boolean, showHeaderBar?: boolean, maxHeight?: number, grow?: boolean, emptyText? }`（23 种语言语法高亮；开启 `autoFormat` / `showHeaderBar` 可在面板中启用 SQL/JSON 格式化切换与顶栏）
- `JsonTree`: `{ id, type: "JsonTree", data, rootLabel?, emptyText? }`（可折叠 JSON 结构树，支持一键复制节点路径）
- `DiffView`: `{ id, type: "DiffView", before, after, mode?: "auto"|"side-by-side"|"unified", defaultMode?: "side-by-side"|"unified", allowModeSwitch?: boolean, showHeaderBar?: boolean, ignoreWhitespace?: boolean, changesOnly?: boolean, beforeLabel?, afterLabel? }`（文本差异比较，支持自动适配、左右分屏与单屏补丁视图；对话内联默认可自由切换，显式传固定 `mode`、路径绑定或 `allowModeSwitch: false` 时按指定模式固定渲染；面板中可设 `showHeaderBar: true` 或 `allowModeSwitch: true` 启用内置切换栏）
- `ImageView`: `{ id, type: "ImageView", src, alt?, caption?, fit?: "contain"|"cover", frame?: "default"|"qr"|"checkerboard", maxHeight?: number, emptyText?, footerIds?: string[] }`（图片/二维码预览，`frame: "checkerboard"` 提供透明棋盘格底纹，`fit: "cover"` 裁切铺满）
- `List`: `{ id, type: "List", items: [{ id, title, subtitle?, meta?, badge?, badgeTone?, icon?, thumbnailSrc?, active? }], selectedId?, emptyTitle?, emptyDescription?, selectAction?, activateAction?, keyboardNav?: boolean }`（可单选/激活列表，开启 `keyboardNav` 后支持上下键与回车）
- `Callout`: `{ id, type: "Callout", tone: "info"|"ok"|"warn"|"danger", title?, message, actionLabel?, action? }`（状态提示条，可附带一个操作按钮）
- `EmptyState`: `{ id, type: "EmptyState", icon?: A2UIIconName, title, description?, actionLabel?, action? }`（空状态占位卡片，支持内置 31 种语义图标，可附带引导操作按钮）
- `Table`: `{ id, type: "Table", columns: [{ key, label, width?, align?, mono?, sortable? }] | { path }, rows, selectedId?, selectable?: boolean, selectedIds?: string[] | { path }, selectAction?, pageSize?: number, rowHeight?: number, searchable?: boolean, sortable?: boolean, searchPlaceholder?, emptyText?, maxHeight?: number, rowAction?, grow?: boolean }`（数据表格，支持动态列、本地搜索排序、固定行高、多选勾选、分页与行内按钮（超过 2 个自动收进 `···` 菜单））
  - `columns` 支持路径绑定；`selectedId` 按 `row.id` 匹配加粗首列，绑定路径且配置 `rowAction` 时点击自动回写；`rowHeight` 为至少 1 的有限像素值（等高单行省略）。
  - `selectable` / `selectedIds` 启用首列多选框与全选，触发 `selectAction`（携带 `{ selectedIds, selectedRows }`）；`pageSize` 启用内置客户端分页。
  - 单元格支持普通值、徽标 `{ text, tone }`、链接 `{ text, href }`、以及行内按钮 `{ label, action, variant?, tone?, disabled?, icon?, tooltip? }`、`{ actions: [...], maxVisibleActions? }`（默认最多平铺 2 个，其余自动折叠进原生 `···` 下拉菜单）或纯菜单 `{ menu: [...] }`（触发时额外携带 `{ row, index, column }`）。
- `Chart`: `{ id, type: "Chart", kind: "vega-lite"|"mermaid", spec, title?, height?: number }`（Vega-Lite 支持 1–5,000 行内联数据与最多 4 层 `layer` + 可选 `resolve.scale`（禁 `data.url`/`transform`）；Mermaid 支持静态 `flowchart`/`graph`/`sequenceDiagram`）
- `Markdown`: `{ id, type: "Markdown", content, compact?: boolean, maxHeight?: number }`（安全 GFM Markdown、`<details><summary>` 折叠块、代码/图表围栏，支持 `https://` 与 `keyline://` 链接）
- `Progress`: `{ id, type: "Progress", value: number, max?: number, label?, detail?, tone?: "neutral"|"accent"|"ok"|"warn"|"danger" }`（进度条，可设最大值与辅助说明）
- `Timeline`: `{ id, type: "Timeline", items: [{ id, title, detail?, time?, status? }], emptyText? }`（时间线展示，节点状态支持 `pending`、`running`、`ok`、`warn`、`danger`）

## 3. 交互输入组件

- `TextField`: `{ id, type: "TextField", value, label?, placeholder?, inputType?: "text"|"search"|"number"|"password"|"date"|"datetime-local", mono?: boolean, autoFocus?: boolean, clearable?: boolean, grow?: boolean, disabled?: boolean, error?, changeAction?, submitAction?, debounceMs?: number }`（单行输入（支持搜索、数字、密码、日期），`clearable` 对所有输入类型生效；真实密钥请用 `prompt_secret` 配合 `ctx.secrets`）
- `TextArea`: `{ id, type: "TextArea", value, label?, meta?, placeholder?, rows?: number, mono?: boolean, grow?: boolean, readOnly?: boolean, disabled?: boolean, error?, changeAction?, debounceMs?: number }`（多行文本输入框，支持等宽、只读、禁用与错误提示）
- `Select`: `{ id, type: "Select", value?, values?: string[] | { path }, multiple?: boolean, searchable?: boolean, clearable?: boolean, placeholder?, searchPlaceholder?, label?, showLabel?: boolean, options: [{ value, label, count? }] | { path }, disabled?: boolean, error?, grow?: boolean, changeAction? }`（下拉选择器：默认紧凑单选，设 `searchable: true` 启用关键词搜索，设 `multiple: true` 配合 `values` 启用多选标签弹窗；`options` 支持路径绑定）
- `Switch`: `{ id, type: "Switch", checked: boolean, label?, disabled?: boolean, error?, changeAction? }`（布尔开关控件）
- `CheckboxGroup`: `{ id, type: "CheckboxGroup", values: string[] | { path }, label?, options: [{ value, label, count? }] | { path }, direction?: "vertical"|"horizontal", disabled?: boolean, error?, changeAction? }`（多选复选框组，`changeAction` 携带 `{ values, toggled, checked }`）
- `RadioGroup`: `{ id, type: "RadioGroup", value, label?, options: [{ value, label, count? }] | { path }, direction?: "vertical"|"horizontal", disabled?: boolean, error?, changeAction? }`（单选按钮组，`changeAction` 携带 `{ value }`）
- `Slider`: `{ id, type: "Slider", value: number | { path }, min?: number, max?: number, step?: number, label?, unit?, showValue?: boolean, disabled?: boolean, error?, changeAction?, debounceMs?: number }`（滑块数值调节，`changeAction` 携带 `{ value }`）
- `Button`: `{ id, type: "Button", label, variant?: "filled"|"capsule"|"glass"|"text", size?: "small"|"regular", tone?: "default"|"danger", icon?: A2UIIconName, disabled?: boolean, action?, menu?: [{ label, action, tone?, disabled?, icon?, shortcut?, group? }] }`（操作按钮，配置 `action` 直接触发动作，或配置 `menu` 打开原生下拉操作菜单；支持内置 `icon` 与全局 `tooltip`）
- `FileDrop`: `{ id, type: "FileDrop", accept?: "image"|"text"|"any", multiple?: boolean, maxFiles?: number, maxBytes?: number, extractTables?: boolean, extensions?: string[], label?, hint?, previewSrc?, pickNativeImage?: boolean, clearLabel?, clearAction?, footerIds?: string[], action }`（文件拖入/图片粘贴/批量导入；文本批量用 `accept: "text"` + `multiple: true`，开启 `extractTables: true` 可提取 XLSX/PDF/PNG/JPG 表格，工作区历史上下文可用时自动提供历史材料选择入口）

## 4. Action 与全部 18 种 Effects

- **Action 写法**：`{ "name": "action_name", "context": { "key": "literal", "bound": { "path": "/field" } } }`
- **反馈与确认**：
  - `{ type: "toast", text, tone?: "ok"|"info"|"warn"|"error" }`（顶部轻提示消息）
  - `{ type: "confirm", title, message, confirmLabel?, cancelLabel?, tone?: "default"|"danger", afterAction, cancelAction?, context? }`（原生二次确认弹窗：确认触发 `afterAction` 并携带 `{ ...context, confirmed: true }`，取消时若指定 `cancelAction` 则回调并携带 `{ ...context, confirmed: false }`）
- **复制与保存**：
  - `{ type: "copy_text", text }`（复制纯文本到系统剪贴板）
  - `{ type: "copy_image", base64 }`（复制 Base64 图片到系统剪贴板）
  - `{ type: "save_file", filename, text?, base64? }`（拉起系统另存为对话框保存文本或二进制文件）
  - `{ type: "save_work", title, summary, materials, data? }`（需工作区历史上下文，弹出原生「保存到任务」弹窗并可附带原始材料）
- **跳转与协作**：
  - `{ type: "open_url", url }`（同时支持外部 `https://` 与 Keyline 内部深链 `keyline://task/<id>`、`keyline://task/new?...`、`keyline://doc/<id>`、`keyline://artifact/<id>`、`keyline://agent/<id>`、`keyline://tool/<id>`、`keyline://inbox`；`Markdown` 与 `Table` 单元格中的 `keyline://` 链接亦支持点击直达）
  - `{ type: "open_tool", toolId, initialInput?, pinned? }`（打开另一个小工具并可传递初始参数）
  - `{ type: "open_new_task", text?, projectId?, agentId?, materialIndices? }`（免权限：拉起 Keyline 原生「新建任务」弹窗并预填内容，传入 `materialIndices` 时先弹出原始材料勾选确认）
  - `{ type: "send_to_partner", text?, imageBase64?, imageName? }`（转交伙伴工作台并预填草稿与可选图片附件）
- **配置与本机能力**：
  - `{ type: "prompt_secret", key, label, title?, description?, placeholder?, afterAction? }`（需声明 `secrets` 权限：弹出 Keyline 原生密码框，Rust 直写系统钥匙串后自动触发 `afterAction`（默认 `refresh`）刷新面板）
  - `{ type: "pick_data_source", kind: "file"|"folder" }`（需 `keyline:sources:read` 权限，桌面端选择文件或文件夹后回调 `source_picked`）
  - `{ type: "configure_schedule", input }`（桌面端打开定时配置，序列化 `input` 上限 32,000 字节）
  - `{ type: "host_clipboard_read", mode?: "text"|"image", afterAction }`（需 `clipboard:read` 权限，读取系统剪贴板文本或图片后回调 `afterAction`）
  - `{ type: "host_sample_color", afterAction }`（需 `system:color-sampler` 权限，调用桌面原生屏幕取色器后回调 `afterAction`）
  - `{ type: "host_decode_qr", base64, afterAction }`（需 `system:qr-decode` 权限，原生识别 Base64 图片中的二维码后回调 `afterAction`）
  - `{ type: "host_search_files", query, limit?, afterAction }`（需 `system:files-search` 权限，快速检索本机文件后回调 `afterAction`）
  - `{ type: "host_open_path", path, reveal? }`（需 `system:files-open` 权限，打开或定位本机文件/目录）

## 5. 推荐布局范式与内置图标

推荐布局范式（优先复用以下成熟结构，避免冗余嵌套与按钮拥挤）：
1. **指标看板（Dashboard）**：顶栏 `Toolbar`（标题 + 筛选 `Select`/`Tabs` + 1 个刷新 `Button`）→ `KeyValue(layout: "grid", emphasis: "metric")` 展示 3–4 个大数字趋势 KPI → `Grid(columns: 2, minItemWidth: 280)` 放 `Chart` 与 `Table`。
2. **列表 + 详情（Master-Detail）**：顶栏 `Toolbar` → `SplitPane(ratio: 0.36, minLeftPx: 220, resizable: true)` 左侧 `List(keyboardNav: true)` 或 `Table(selectedId)`、右侧 `Card(scroll: true)` 详情区。
3. **表格筛选 + 抽屉/轻弹窗编辑**：工具栏含搜索 `TextField(inputType: "search", clearable: true)` + `Select(searchable: true, multiple: true)` 多条件筛选 → `Table(selectable: true, pageSize: 20)` 行内按钮（超 2 个自动折叠进 `···` 菜单）→ 详情用 `Drawer(side: "right")`，2–3 字段轻表单用 `Drawer(side: "center")`，危险删除前先返 `confirm` effect。
4. **动态卡片墙（官方 A2UI 模板循环）**：`Grid(columns: "auto", minItemWidth: 220, children: { template: { componentId: "item_card", path: "/items" } })`，模板内组件用相对路径 `{ path: "title" }`、`{ path: "status" }` 绑定当前条目字段，无需手工循环拼几百个组件 ID。

- **内置图标（`A2UIIconName`，共 31 个）**：`text`, `image`, `code`, `json`, `file`, `folder`, `qr`, `diff`, `note`, `link`, `spark`, `tool`, `search`, `clipboard`, `check`, `alert`, `info`, `clock`, `calendar`, `chart`, `filter`, `settings`, `plus`, `trash`, `refresh`, `download`, `upload`, `star`, `user`, `globe`, `lock`
