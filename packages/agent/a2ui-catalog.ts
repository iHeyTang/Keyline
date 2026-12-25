/**
 * Keyline A2UI Single Source of Truth Catalog.
 *
 * One strongly-typed declarative schema registry for all A2UI components and host effects.
 * Compile-time checked against `A2UIComponentProps` and `A2UIEffect` in `a2ui.ts` so every
 * component, effect, and property stays 1:1 synchronized across:
 *   1. Protocol constants (`A2UI_COMPONENT_TYPES`, `A2UI_HOST_EFFECT_REQUIRED_PERMISSION`)
 *   2. Runtime & sandbox diagnostics (`validateA2UIResponse`, `validateA2UISurface`)
 *   3. LLM prompt builders (`formatA2UIComponentTypeList`, `formatA2UICatalogPrompt`)
 *   4. Built-in skill docs (`renderA2UIComponentsMarkdown` -> `references/a2ui-components.md`)
 */

import type {
  A2UIComponentProps,
  A2UIEffect,
  A2UIMessage,
  A2UIResponse,
  A2UISurfaceState,
} from "./a2ui.ts";

export const A2UI_ICON_NAMES = [
  "text",
  "image",
  "code",
  "json",
  "file",
  "folder",
  "qr",
  "diff",
  "note",
  "link",
  "spark",
  "tool",
  "search",
  "clipboard",
  "check",
  "alert",
  "info",
  "clock",
  "calendar",
  "chart",
  "filter",
  "settings",
  "plus",
  "trash",
  "refresh",
  "download",
  "upload",
  "star",
  "user",
  "globe",
  "lock",
] as const;

export type A2UIIconName = (typeof A2UI_ICON_NAMES)[number];

export type A2UIComponentCategory = "layout" | "display" | "input" | "embed";
export type A2UIEffectGroup = "feedback" | "export" | "navigation" | "host";
export type A2UICatalogScope = "panel" | "chat";

export type A2UIPropKind =
  | "string"
  | "number"
  | "boolean"
  | "enum"
  | "enumOrNumber"
  | "string[]"
  | "id"
  | "id[]"
  | "childrenSpec"
  | "action"
  | "menuItems"
  | "options"
  | "columns"
  | "rows"
  | "kvItems"
  | "listItems"
  | "timelineItems"
  | "chartSpec"
  | "record"
  | "materials"
  | "unknown";

export interface A2UIPropSchema {
  kind: A2UIPropKind;
  required?: boolean;
  bindable?: boolean;
  values?: readonly string[];
  min?: number;
  max?: number;
  typeDoc?: string;
}

type ComponentPropsFor<T extends A2UIComponentProps["type"]> = Omit<Extract<A2UIComponentProps, { type: T }>, "type">;
type EffectPropsFor<T extends A2UIEffect["type"]> = Omit<Extract<A2UIEffect, { type: T }>, "type">;

export interface A2UIComponentCatalogEntry<T extends A2UIComponentProps["type"] = A2UIComponentProps["type"]> {
  type: T;
  category: A2UIComponentCategory;
  scopes: readonly A2UICatalogScope[];
  summary: string;
  extraNotes?: readonly string[];
  props: { [K in keyof ComponentPropsFor<T>]-?: A2UIPropSchema };
}

export interface A2UIEffectCatalogEntry<T extends A2UIEffect["type"] = A2UIEffect["type"]> {
  type: T;
  group: A2UIEffectGroup;
  summary: string;
  permission?: string;
  permissionEnforcedBy?: "runner" | "host";
  props: { [K in keyof EffectPropsFor<T>]-?: A2UIPropSchema };
}

const GAP_VALUES = ["none", "xs", "sm", "md", "lg"] as const;
const PADDING_VALUES = ["none", "sm", "md", "lg"] as const;
const CARD_PADDING_VALUES = ["none", "sm", "md"] as const;
const ALIGN_VALUES = ["start", "center", "end", "stretch"] as const;
const JUSTIFY_VALUES = ["start", "center", "end", "between"] as const;
const TONE_VALUES = ["neutral", "accent", "ok", "warn", "danger"] as const;
const CALLOUT_TONE_VALUES = ["info", "ok", "warn", "danger"] as const;
const BUTTON_VARIANT_VALUES = ["filled", "capsule", "glass", "text"] as const;

const CHILDREN_SPEC_DOC = 'string[] | { explicitList: string[] } | { template: { componentId, path|dataBinding } }';

export const A2UI_COMPONENT_CATALOG = {
  // ---------------- 1. Layout, Navigation & Overlay ----------------
  Column: {
    type: "Column",
    category: "layout",
    scopes: ["panel", "chat"],
    summary: "纵向排列容器，支持静态 ID 列表或官方 A2UI 声明式循环模板 `{ template: { componentId, path } }`，长内容可开启 `scroll`",
    props: {
      children: { kind: "childrenSpec", required: true, typeDoc: CHILDREN_SPEC_DOC },
      gap: { kind: "enum", values: GAP_VALUES },
      padding: { kind: "enum", values: PADDING_VALUES },
      align: { kind: "enum", values: ALIGN_VALUES },
      justify: { kind: "enum", values: JUSTIFY_VALUES },
      grow: { kind: "boolean" },
      scroll: { kind: "boolean" },
    },
  },
  Row: {
    type: "Row",
    category: "layout",
    scopes: ["panel", "chat"],
    summary: "横向排列容器，支持 `{ template }` 循环渲染，`wrap: true` 控制换行",
    props: {
      children: { kind: "childrenSpec", required: true, typeDoc: CHILDREN_SPEC_DOC },
      gap: { kind: "enum", values: GAP_VALUES },
      padding: { kind: "enum", values: PADDING_VALUES },
      align: { kind: "enum", values: ALIGN_VALUES },
      justify: { kind: "enum", values: JUSTIFY_VALUES },
      wrap: { kind: "boolean" },
      grow: { kind: "boolean" },
    },
  },
  Grid: {
    type: "Grid",
    category: "layout",
    scopes: ["panel", "chat"],
    summary: "自适应多列网格，`columns` 支持 `1`–`6` 或 `\"auto\"`，搭配 `minItemWidth` 自动折列；支持 `{ template }` 渲染动态卡片墙",
    props: {
      children: { kind: "childrenSpec", required: true, typeDoc: CHILDREN_SPEC_DOC },
      columns: { kind: "enumOrNumber", values: ["auto"], min: 1, max: 6, typeDoc: 'number|"auto"' },
      minItemWidth: { kind: "number", min: 80, max: 600 },
      gap: { kind: "enum", values: GAP_VALUES },
      padding: { kind: "enum", values: PADDING_VALUES },
      align: { kind: "enum", values: ALIGN_VALUES },
      grow: { kind: "boolean" },
    },
  },
  SplitPane: {
    type: "SplitPane",
    category: "layout",
    scopes: ["panel", "chat"],
    summary: "左右或上下分栏；`resizable: true` 启用可拖动与键盘调节分隔条，双击重置比例",
    props: {
      leftId: { kind: "id", required: true, typeDoc: "string" },
      rightId: { kind: "id", required: true, typeDoc: "string" },
      ratio: { kind: "number", min: 0.2, max: 0.8 },
      direction: { kind: "enum", values: ["horizontal", "vertical"] },
      minLeftPx: { kind: "number", min: 0 },
      minRightPx: { kind: "number", min: 0 },
      resizable: { kind: "boolean" },
    },
  },
  Drawer: {
    type: "Drawer",
    category: "layout",
    scopes: ["panel"],
    summary: "受控侧滑抽屉 / 底部抽屉 / 居中轻弹窗（`side: \"center\"`）；点击遮罩、关闭按钮或按 `Esc` 自动写回 `open: false` 并触发 `closeAction`",
    props: {
      open: { kind: "boolean", required: true, bindable: true, typeDoc: "boolean|{path}" },
      title: { kind: "string", bindable: true },
      subtitle: { kind: "string", bindable: true },
      side: { kind: "enum", values: ["right", "bottom", "center"] },
      width: { kind: "number", min: 240, max: 720 },
      children: { kind: "childrenSpec", required: true, typeDoc: CHILDREN_SPEC_DOC },
      footerIds: { kind: "id[]", typeDoc: "string[]" },
      closeAction: { kind: "action" },
    },
  },
  Card: {
    type: "Card",
    category: "layout",
    scopes: ["panel", "chat"],
    summary: "原生圆角卡片容器，可带标题、副标题与状态徽标，支持 `{ template }` 循环子项",
    props: {
      title: { kind: "string", bindable: true },
      subtitle: { kind: "string", bindable: true },
      badge: { kind: "string", bindable: true },
      badgeTone: { kind: "enum", values: TONE_VALUES, bindable: true },
      children: { kind: "childrenSpec", required: true, typeDoc: CHILDREN_SPEC_DOC },
      padding: { kind: "enum", values: CARD_PADDING_VALUES },
      layer: { kind: "enum", values: ["base", "raised"] },
      grow: { kind: "boolean" },
      scroll: { kind: "boolean" },
    },
  },
  Collapsible: {
    type: "Collapsible",
    category: "layout",
    scopes: ["panel", "chat"],
    summary: "默认收起的原生折叠面板，支持完整 Markdown `content`、`language`+`code` 快捷折叠代码，或嵌套 `children`",
    props: {
      title: { kind: "string", required: true, bindable: true },
      subtitle: { kind: "string", bindable: true },
      badge: { kind: "string", bindable: true },
      badgeTone: { kind: "enum", values: TONE_VALUES, bindable: true },
      defaultOpen: { kind: "boolean" },
      content: { kind: "string", bindable: true },
      code: { kind: "string", bindable: true },
      language: { kind: "string" },
      copyable: { kind: "boolean" },
      children: { kind: "childrenSpec", typeDoc: CHILDREN_SPEC_DOC },
    },
  },
  Toolbar: {
    type: "Toolbar",
    category: "layout",
    scopes: ["panel", "chat"],
    summary: "左/中/右三段式工具栏，各槽位传组件 ID 数组",
    props: {
      leftIds: { kind: "id[]", typeDoc: "string[]" },
      centerIds: { kind: "id[]", typeDoc: "string[]" },
      rightIds: { kind: "id[]", typeDoc: "string[]" },
      border: { kind: "enum", values: ["bottom", "top", "none"] },
    },
  },
  Tabs: {
    type: "Tabs",
    category: "layout",
    scopes: ["panel", "chat"],
    summary: "分段胶囊选项卡，`options` 支持路径绑定动态更新，切换自动写回 `value`",
    props: {
      value: { kind: "string", required: true, bindable: true },
      options: { kind: "options", required: true, bindable: true, typeDoc: "[{ value, label, count? }] | { path }" },
      action: { kind: "action" },
    },
  },
  Divider: {
    type: "Divider",
    category: "layout",
    scopes: ["panel", "chat"],
    summary: "横向或纵向分隔线",
    props: {
      orientation: { kind: "enum", values: ["horizontal", "vertical"] },
    },
  },

  // ---------------- 2. Display & Data ----------------
  Text: {
    type: "Text",
    category: "display",
    scopes: ["panel", "chat"],
    summary: "纯文本展示，支持字号样式变体与多行截断",
    props: {
      text: { kind: "string", required: true, bindable: true },
      variant: { kind: "enum", values: ["title", "subtitle", "body", "caption", "mono", "muted"] },
      clamp: { kind: "number", min: 1 },
      selectable: { kind: "boolean" },
    },
  },
  Badge: {
    type: "Badge",
    category: "display",
    scopes: ["panel", "chat"],
    summary: "状态标签徽标",
    props: {
      label: { kind: "string", required: true, bindable: true },
      tone: { kind: "enum", values: TONE_VALUES, bindable: true },
    },
  },
  KeyValue: {
    type: "KeyValue",
    category: "display",
    scopes: ["panel", "chat"],
    summary: "成组指标与键值状态列表，支持 `inline`、`grid`、`list` 布局，设 `emphasis: \"metric\"` 与 `trend` 可呈大数字 KPI 指标卡",
    props: {
      title: { kind: "string", bindable: true },
      subtitle: { kind: "string", bindable: true },
      items: { kind: "kvItems", required: true, bindable: true, typeDoc: "[{ label, value, mono?, tone?, note?, trend?, trendTone?, icon? }]" },
      layout: { kind: "enum", values: ["inline", "grid", "list"] },
      emphasis: { kind: "enum", values: ["default", "metric"] },
    },
  },
  CodeBlock: {
    type: "CodeBlock",
    category: "display",
    scopes: ["panel", "chat"],
    summary: "23 种语言语法高亮；开启 `autoFormat` / `showHeaderBar` 可在面板中启用 SQL/JSON 格式化切换与顶栏",
    props: {
      code: { kind: "string", required: true, bindable: true },
      language: { kind: "string" },
      title: { kind: "string", bindable: true },
      meta: { kind: "string", bindable: true },
      copyable: { kind: "boolean" },
      autoFormat: { kind: "boolean" },
      showHeaderBar: { kind: "boolean" },
      maxHeight: { kind: "number", min: 1 },
      grow: { kind: "boolean" },
      emptyText: { kind: "string" },
    },
  },
  JsonTree: {
    type: "JsonTree",
    category: "display",
    scopes: ["panel", "chat"],
    summary: "可折叠 JSON 结构树，支持一键复制节点路径",
    props: {
      data: { kind: "unknown", required: true, bindable: true },
      rootLabel: { kind: "string" },
      emptyText: { kind: "string" },
    },
  },
  DiffView: {
    type: "DiffView",
    category: "display",
    scopes: ["panel", "chat"],
    summary: "文本差异比较，支持自动适配、左右分屏与单屏补丁视图；对话内联默认可自由切换，显式传固定 `mode`、路径绑定或 `allowModeSwitch: false` 时按指定模式固定渲染；面板中可设 `showHeaderBar: true` 或 `allowModeSwitch: true` 启用内置切换栏",
    props: {
      before: { kind: "string", required: true, bindable: true },
      after: { kind: "string", required: true, bindable: true },
      mode: { kind: "enum", values: ["auto", "side-by-side", "unified"], bindable: true },
      defaultMode: { kind: "enum", values: ["side-by-side", "unified"] },
      allowModeSwitch: { kind: "boolean" },
      showHeaderBar: { kind: "boolean" },
      ignoreWhitespace: { kind: "boolean", bindable: true },
      changesOnly: { kind: "boolean", bindable: true },
      beforeLabel: { kind: "string" },
      afterLabel: { kind: "string" },
    },
  },
  ImageView: {
    type: "ImageView",
    category: "display",
    scopes: ["panel", "chat"],
    summary: "图片/二维码预览，`frame: \"checkerboard\"` 提供透明棋盘格底纹，`fit: \"cover\"` 裁切铺满",
    props: {
      src: { kind: "string", required: true, bindable: true },
      alt: { kind: "string" },
      caption: { kind: "string", bindable: true },
      fit: { kind: "enum", values: ["contain", "cover"] },
      frame: { kind: "enum", values: ["default", "qr", "checkerboard"] },
      maxHeight: { kind: "number", min: 1 },
      emptyText: { kind: "string" },
      footerIds: { kind: "id[]", typeDoc: "string[]" },
    },
  },
  List: {
    type: "List",
    category: "display",
    scopes: ["panel", "chat"],
    summary: "可单选/激活列表，开启 `keyboardNav` 后支持上下键与回车",
    props: {
      items: { kind: "listItems", required: true, bindable: true, typeDoc: "[{ id, title, subtitle?, meta?, badge?, badgeTone?, icon?, thumbnailSrc?, active? }]" },
      selectedId: { kind: "string", bindable: true },
      emptyTitle: { kind: "string" },
      emptyDescription: { kind: "string" },
      selectAction: { kind: "action" },
      activateAction: { kind: "action" },
      keyboardNav: { kind: "boolean" },
    },
  },
  Callout: {
    type: "Callout",
    category: "display",
    scopes: ["panel", "chat"],
    summary: "状态提示条，可附带一个操作按钮",
    props: {
      tone: { kind: "enum", values: CALLOUT_TONE_VALUES, required: true, bindable: true },
      title: { kind: "string", bindable: true },
      message: { kind: "string", required: true, bindable: true },
      actionLabel: { kind: "string", bindable: true },
      action: { kind: "action" },
    },
  },
  EmptyState: {
    type: "EmptyState",
    category: "display",
    scopes: ["panel", "chat"],
    summary: "空状态占位卡片，支持内置 31 种语义图标，可附带引导操作按钮",
    props: {
      icon: { kind: "enum", values: A2UI_ICON_NAMES, typeDoc: "A2UIIconName" },
      title: { kind: "string", required: true, bindable: true },
      description: { kind: "string", bindable: true },
      actionLabel: { kind: "string", bindable: true },
      action: { kind: "action" },
    },
  },
  Table: {
    type: "Table",
    category: "display",
    scopes: ["panel", "chat"],
    summary: "数据表格，支持动态列、本地搜索排序、固定行高、多选勾选、分页与行内按钮（超过 2 个自动收进 `···` 菜单）",
    extraNotes: [
      "`columns` 支持路径绑定；`selectedId` 按 `row.id` 匹配加粗首列，绑定路径且配置 `rowAction` 时点击自动回写；`rowHeight` 为至少 1 的有限像素值（等高单行省略）。",
      "`selectable` / `selectedIds` 启用首列多选框与全选，触发 `selectAction`（携带 `{ selectedIds, selectedRows }`）；`pageSize` 启用内置客户端分页。",
      "单元格支持普通值、徽标 `{ text, tone }`、链接 `{ text, href }`、以及行内按钮 `{ label, action, variant?, tone?, disabled?, icon?, tooltip? }`、`{ actions: [...], maxVisibleActions? }`（默认最多平铺 2 个，其余自动折叠进原生 `···` 下拉菜单）或纯菜单 `{ menu: [...] }`（触发时额外携带 `{ row, index, column }`）。",
    ],
    props: {
      columns: { kind: "columns", required: true, bindable: true, typeDoc: "[{ key, label, width?, align?, mono?, sortable? }] | { path }" },
      rows: { kind: "rows", required: true, bindable: true },
      selectedId: { kind: "string", bindable: true },
      selectable: { kind: "boolean" },
      selectedIds: { kind: "string[]", bindable: true, typeDoc: "string[] | { path }" },
      selectAction: { kind: "action" },
      pageSize: { kind: "number", min: 1 },
      rowHeight: { kind: "number", min: 1 },
      searchable: { kind: "boolean" },
      sortable: { kind: "boolean" },
      searchPlaceholder: { kind: "string" },
      emptyText: { kind: "string" },
      maxHeight: { kind: "number", min: 1 },
      rowAction: { kind: "action" },
      grow: { kind: "boolean" },
    },
  },
  Chart: {
    type: "Chart",
    category: "display",
    scopes: ["panel", "chat"],
    summary: "Vega-Lite 支持 1–5,000 行内联数据与最多 4 层 `layer` + 可选 `resolve.scale`（禁 `data.url`/`transform`）；Mermaid 支持静态 `flowchart`/`graph`/`sequenceDiagram`",
    props: {
      kind: { kind: "enum", values: ["vega-lite", "mermaid"], required: true },
      spec: { kind: "chartSpec", required: true, bindable: true },
      title: { kind: "string", bindable: true },
      height: { kind: "number", min: 1 },
    },
  },
  Markdown: {
    type: "Markdown",
    category: "display",
    scopes: ["panel", "chat"],
    summary: "安全 GFM Markdown、`<details><summary>` 折叠块、代码/图表围栏，支持 `https://` 与 `keyline://` 链接",
    props: {
      content: { kind: "string", required: true, bindable: true },
      compact: { kind: "boolean" },
      maxHeight: { kind: "number", min: 1 },
    },
  },
  Progress: {
    type: "Progress",
    category: "display",
    scopes: ["panel", "chat"],
    summary: "进度条，可设最大值与辅助说明",
    props: {
      value: { kind: "number", required: true, bindable: true },
      max: { kind: "number", min: 1 },
      label: { kind: "string", bindable: true },
      detail: { kind: "string", bindable: true },
      tone: { kind: "enum", values: TONE_VALUES, bindable: true },
    },
  },
  Timeline: {
    type: "Timeline",
    category: "display",
    scopes: ["panel", "chat"],
    summary: "时间线展示，节点状态支持 `pending`、`running`、`ok`、`warn`、`danger`",
    props: {
      items: { kind: "timelineItems", required: true, bindable: true, typeDoc: "[{ id, title, detail?, time?, status? }]" },
      emptyText: { kind: "string" },
    },
  },

  // ---------------- 3. Inputs & Actions ----------------
  TextField: {
    type: "TextField",
    category: "input",
    scopes: ["panel", "chat"],
    summary: "单行输入（支持搜索、数字、密码、日期），`clearable` 对所有输入类型生效；真实密钥请用 `prompt_secret` 配合 `ctx.secrets`",
    props: {
      value: { kind: "string", required: true, bindable: true },
      label: { kind: "string", bindable: true },
      placeholder: { kind: "string" },
      inputType: { kind: "enum", values: ["text", "search", "number", "password", "date", "datetime-local"] },
      mono: { kind: "boolean" },
      autoFocus: { kind: "boolean" },
      clearable: { kind: "boolean" },
      grow: { kind: "boolean" },
      disabled: { kind: "boolean", bindable: true },
      error: { kind: "string", bindable: true },
      changeAction: { kind: "action" },
      submitAction: { kind: "action" },
      debounceMs: { kind: "number", min: 0 },
    },
  },
  TextArea: {
    type: "TextArea",
    category: "input",
    scopes: ["panel", "chat"],
    summary: "多行文本输入框，支持等宽、只读、禁用与错误提示",
    props: {
      value: { kind: "string", required: true, bindable: true },
      label: { kind: "string", bindable: true },
      meta: { kind: "string", bindable: true },
      placeholder: { kind: "string" },
      rows: { kind: "number", min: 1 },
      mono: { kind: "boolean" },
      grow: { kind: "boolean" },
      readOnly: { kind: "boolean" },
      disabled: { kind: "boolean", bindable: true },
      error: { kind: "string", bindable: true },
      changeAction: { kind: "action" },
      debounceMs: { kind: "number", min: 0 },
    },
  },
  Select: {
    type: "Select",
    category: "input",
    scopes: ["panel", "chat"],
    summary: "下拉选择器：默认紧凑单选，设 `searchable: true` 启用关键词搜索，设 `multiple: true` 配合 `values` 启用多选标签弹窗；`options` 支持路径绑定",
    props: {
      value: { kind: "string", bindable: true },
      values: { kind: "string[]", bindable: true, typeDoc: "string[] | { path }" },
      multiple: { kind: "boolean" },
      searchable: { kind: "boolean" },
      clearable: { kind: "boolean" },
      placeholder: { kind: "string" },
      searchPlaceholder: { kind: "string" },
      label: { kind: "string", bindable: true },
      showLabel: { kind: "boolean" },
      options: { kind: "options", required: true, bindable: true, typeDoc: "[{ value, label, count? }] | { path }" },
      disabled: { kind: "boolean", bindable: true },
      error: { kind: "string", bindable: true },
      grow: { kind: "boolean" },
      changeAction: { kind: "action" },
    },
  },
  Switch: {
    type: "Switch",
    category: "input",
    scopes: ["panel", "chat"],
    summary: "布尔开关控件",
    props: {
      checked: { kind: "boolean", required: true, bindable: true },
      label: { kind: "string", bindable: true },
      disabled: { kind: "boolean", bindable: true },
      error: { kind: "string", bindable: true },
      changeAction: { kind: "action" },
    },
  },
  CheckboxGroup: {
    type: "CheckboxGroup",
    category: "input",
    scopes: ["panel", "chat"],
    summary: "多选复选框组，`changeAction` 携带 `{ values, toggled, checked }`",
    props: {
      values: { kind: "string[]", required: true, bindable: true, typeDoc: "string[] | { path }" },
      label: { kind: "string", bindable: true },
      options: { kind: "options", required: true, bindable: true, typeDoc: "[{ value, label, count? }] | { path }" },
      direction: { kind: "enum", values: ["vertical", "horizontal"] },
      disabled: { kind: "boolean", bindable: true },
      error: { kind: "string", bindable: true },
      changeAction: { kind: "action" },
    },
  },
  RadioGroup: {
    type: "RadioGroup",
    category: "input",
    scopes: ["panel", "chat"],
    summary: "单选按钮组，`changeAction` 携带 `{ value }`",
    props: {
      value: { kind: "string", required: true, bindable: true },
      label: { kind: "string", bindable: true },
      options: { kind: "options", required: true, bindable: true, typeDoc: "[{ value, label, count? }] | { path }" },
      direction: { kind: "enum", values: ["vertical", "horizontal"] },
      disabled: { kind: "boolean", bindable: true },
      error: { kind: "string", bindable: true },
      changeAction: { kind: "action" },
    },
  },
  Slider: {
    type: "Slider",
    category: "input",
    scopes: ["panel", "chat"],
    summary: "滑块数值调节，`changeAction` 携带 `{ value }`",
    props: {
      value: { kind: "number", required: true, bindable: true, typeDoc: "number | { path }" },
      min: { kind: "number" },
      max: { kind: "number" },
      step: { kind: "number", min: 0.0001 },
      label: { kind: "string", bindable: true },
      unit: { kind: "string" },
      showValue: { kind: "boolean" },
      disabled: { kind: "boolean", bindable: true },
      error: { kind: "string", bindable: true },
      changeAction: { kind: "action" },
      debounceMs: { kind: "number", min: 0 },
    },
  },
  Button: {
    type: "Button",
    category: "input",
    scopes: ["panel", "chat"],
    summary: "操作按钮，配置 `action` 直接触发动作，或配置 `menu` 打开原生下拉操作菜单；支持内置 `icon` 与全局 `tooltip`",
    props: {
      label: { kind: "string", required: true, bindable: true },
      variant: { kind: "enum", values: BUTTON_VARIANT_VALUES },
      size: { kind: "enum", values: ["small", "regular"] },
      tone: { kind: "enum", values: ["default", "danger"] },
      icon: { kind: "enum", values: A2UI_ICON_NAMES, typeDoc: "A2UIIconName" },
      disabled: { kind: "boolean", bindable: true },
      action: { kind: "action" },
      menu: { kind: "menuItems", bindable: true, typeDoc: "[{ label, action, tone?, disabled?, icon?, shortcut?, group? }]" },
    },
  },
  FileDrop: {
    type: "FileDrop",
    category: "input",
    scopes: ["panel"],
    summary: "文件拖入/图片粘贴/批量导入；文本批量用 `accept: \"text\"` + `multiple: true`，开启 `extractTables: true` 可提取 XLSX/PDF/PNG/JPG 表格，工作区历史上下文可用时自动提供历史材料选择入口",
    props: {
      accept: { kind: "enum", values: ["image", "text", "any"] },
      multiple: { kind: "boolean" },
      maxFiles: { kind: "number", min: 1 },
      maxBytes: { kind: "number", min: 1 },
      extractTables: { kind: "boolean" },
      extensions: { kind: "string[]", typeDoc: "string[]" },
      label: { kind: "string", bindable: true },
      hint: { kind: "string", bindable: true },
      previewSrc: { kind: "string", bindable: true },
      pickNativeImage: { kind: "boolean" },
      clearLabel: { kind: "string" },
      clearAction: { kind: "action" },
      footerIds: { kind: "id[]", typeDoc: "string[]" },
      action: { kind: "action", required: true },
    },
  },

  // ---------------- 4. Chat-Only Tool Embed ----------------
  ToolEmbed: {
    type: "ToolEmbed",
    category: "embed",
    scopes: ["chat"],
    summary: "仅在聊天卡片中真正嵌入其他小工具，普通小工具面板降级为提示条（小工具内请用 `open_tool` effect）",
    props: {
      toolId: { kind: "string", required: true },
      embedId: { kind: "string" },
      title: { kind: "string", bindable: true },
      subtitle: { kind: "string", bindable: true },
      projectId: { kind: "string" },
      input: { kind: "record" },
      summary: { kind: "string" },
      height: { kind: "number", min: 1 },
    },
  },
} as const satisfies { [T in A2UIComponentProps["type"]]: A2UIComponentCatalogEntry<T> };

export const A2UI_EFFECT_CATALOG = {
  // ---------------- Feedback & Confirmation ----------------
  toast: {
    type: "toast",
    group: "feedback",
    summary: "顶部轻提示消息",
    props: {
      text: { kind: "string", required: true },
      tone: { kind: "enum", values: ["ok", "info", "warn", "error"] },
    },
  },
  confirm: {
    type: "confirm",
    group: "feedback",
    summary: "原生二次确认弹窗：确认触发 `afterAction` 并携带 `{ ...context, confirmed: true }`，取消时若指定 `cancelAction` 则回调并携带 `{ ...context, confirmed: false }`",
    props: {
      title: { kind: "string", required: true },
      message: { kind: "string", required: true },
      confirmLabel: { kind: "string" },
      cancelLabel: { kind: "string" },
      tone: { kind: "enum", values: ["default", "danger"] },
      afterAction: { kind: "string", required: true },
      cancelAction: { kind: "string" },
      context: { kind: "record" },
    },
  },

  // ---------------- Copy & Save ----------------
  copy_text: {
    type: "copy_text",
    group: "export",
    summary: "复制纯文本到系统剪贴板",
    props: {
      text: { kind: "string", required: true },
    },
  },
  copy_image: {
    type: "copy_image",
    group: "export",
    summary: "复制 Base64 图片到系统剪贴板",
    props: {
      base64: { kind: "string", required: true },
    },
  },
  save_file: {
    type: "save_file",
    group: "export",
    summary: "拉起系统另存为对话框保存文本或二进制文件",
    props: {
      filename: { kind: "string", required: true },
      text: { kind: "string" },
      base64: { kind: "string" },
    },
  },
  save_work: {
    type: "save_work",
    group: "export",
    summary: "需工作区历史上下文，弹出原生「保存到任务」弹窗并可附带原始材料",
    props: {
      title: { kind: "string", required: true },
      summary: { kind: "string", required: true },
      materials: { kind: "materials", required: true },
      data: { kind: "record" },
    },
  },

  // ---------------- Navigation & Collaboration ----------------
  open_url: {
    type: "open_url",
    group: "navigation",
    summary: "同时支持外部 `https://` 与 Keyline 内部深链 `keyline://task/<id>`、`keyline://task/new?...`、`keyline://doc/<id>`、`keyline://artifact/<id>`、`keyline://agent/<id>`、`keyline://tool/<id>`、`keyline://inbox`；`Markdown` 与 `Table` 单元格中的 `keyline://` 链接亦支持点击直达",
    props: {
      url: { kind: "string", required: true },
    },
  },
  open_tool: {
    type: "open_tool",
    group: "navigation",
    summary: "打开另一个小工具并可传递初始参数",
    props: {
      toolId: { kind: "string", required: true },
      initialInput: { kind: "record" },
      pinned: { kind: "boolean" },
    },
  },
  open_new_task: {
    type: "open_new_task",
    group: "navigation",
    summary: "免权限：拉起 Keyline 原生「新建任务」弹窗并预填内容，传入 `materialIndices` 时先弹出原始材料勾选确认",
    props: {
      text: { kind: "string" },
      projectId: { kind: "string" },
      agentId: { kind: "string" },
      materialIndices: { kind: "unknown", typeDoc: "number[]" },
    },
  },
  send_to_partner: {
    type: "send_to_partner",
    group: "navigation",
    summary: "转交伙伴工作台并预填草稿与可选图片附件",
    props: {
      text: { kind: "string" },
      imageBase64: { kind: "string" },
      imageName: { kind: "string" },
    },
  },

  // ---------------- Configuration & Native Host Capabilities ----------------
  prompt_secret: {
    type: "prompt_secret",
    group: "host",
    permission: "secrets",
    permissionEnforcedBy: "host",
    summary: "需声明 `secrets` 权限：弹出 Keyline 原生密码框，Rust 直写系统钥匙串后自动触发 `afterAction`（默认 `refresh`）刷新面板",
    props: {
      key: { kind: "string", required: true },
      label: { kind: "string", required: true },
      title: { kind: "string" },
      description: { kind: "string" },
      placeholder: { kind: "string" },
      afterAction: { kind: "string" },
    },
  },
  pick_data_source: {
    type: "pick_data_source",
    group: "host",
    permission: "keyline:sources:read",
    permissionEnforcedBy: "runner",
    summary: "需 `keyline:sources:read` 权限，桌面端选择文件或文件夹后回调 `source_picked`",
    props: {
      kind: { kind: "enum", values: ["file", "folder"], required: true },
    },
  },
  configure_schedule: {
    type: "configure_schedule",
    group: "host",
    summary: "桌面端打开定时配置，序列化 `input` 上限 32,000 字节",
    props: {
      input: { kind: "record", required: true },
    },
  },
  host_clipboard_read: {
    type: "host_clipboard_read",
    group: "host",
    permission: "clipboard:read",
    permissionEnforcedBy: "runner",
    summary: "需 `clipboard:read` 权限，读取系统剪贴板文本或图片后回调 `afterAction`",
    props: {
      mode: { kind: "enum", values: ["text", "image"] },
      afterAction: { kind: "string", required: true },
    },
  },
  host_sample_color: {
    type: "host_sample_color",
    group: "host",
    permission: "system:color-sampler",
    permissionEnforcedBy: "runner",
    summary: "需 `system:color-sampler` 权限，调用桌面原生屏幕取色器后回调 `afterAction`",
    props: {
      afterAction: { kind: "string", required: true },
    },
  },
  host_decode_qr: {
    type: "host_decode_qr",
    group: "host",
    permission: "system:qr-decode",
    permissionEnforcedBy: "runner",
    summary: "需 `system:qr-decode` 权限，原生识别 Base64 图片中的二维码后回调 `afterAction`",
    props: {
      base64: { kind: "string", required: true },
      afterAction: { kind: "string", required: true },
    },
  },
  host_search_files: {
    type: "host_search_files",
    group: "host",
    permission: "system:files-search",
    permissionEnforcedBy: "runner",
    summary: "需 `system:files-search` 权限，快速检索本机文件后回调 `afterAction`",
    props: {
      query: { kind: "string", required: true },
      limit: { kind: "number", min: 1 },
      afterAction: { kind: "string", required: true },
    },
  },
  host_open_path: {
    type: "host_open_path",
    group: "host",
    permission: "system:files-open",
    permissionEnforcedBy: "runner",
    summary: "需 `system:files-open` 权限，打开或定位本机文件/目录",
    props: {
      path: { kind: "string", required: true },
      reveal: { kind: "boolean" },
    },
  },
} as const satisfies { [T in A2UIEffect["type"]]: A2UIEffectCatalogEntry<T> };

export const A2UI_COMPONENT_TYPES = Object.keys(A2UI_COMPONENT_CATALOG) as A2UIComponentProps["type"][];
export const A2UI_PANEL_COMPONENT_TYPES = A2UI_COMPONENT_TYPES.filter(
  (type) => (A2UI_COMPONENT_CATALOG[type].scopes as readonly string[]).includes("panel"),
);
export const A2UI_EFFECT_TYPES = Object.keys(A2UI_EFFECT_CATALOG) as A2UIEffect["type"][];

/** Runner-enforced permission gate map derived directly from the effect catalog. */
export const A2UI_HOST_EFFECT_REQUIRED_PERMISSION: Record<string, string> = Object.fromEntries(
  Object.values(A2UI_EFFECT_CATALOG).flatMap((entry): Array<[string, string]> => (
    "permission" in entry
      && "permissionEnforcedBy" in entry
      && entry.permissionEnforcedBy === "runner"
      ? [[entry.type, entry.permission]]
      : []
  )),
);

// ============================================================================
// Runtime & Sandbox Schema Validator
// ============================================================================

export interface A2UIValidationIssue {
  severity: "error" | "warning";
  code: string;
  path: string;
  message: string;
}

export interface A2UIValidationReport {
  ok: boolean;
  errors: A2UIValidationIssue[];
  warnings: A2UIValidationIssue[];
}

function isPathBindingLike(value: unknown): value is { path: string } {
  return Boolean(
    value
      && typeof value === "object"
      && !Array.isArray(value)
      && typeof (value as Record<string, unknown>).path === "string"
      && Object.keys(value as Record<string, unknown>).length === 1,
  );
}

function extractChildrenTemplateLike(spec: unknown): { componentId: string; path?: string; dataBinding?: string } | null {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return null;
  const rec = spec as Record<string, unknown>;
  const rawTpl = rec.template && typeof rec.template === "object" && !Array.isArray(rec.template)
    ? (rec.template as Record<string, unknown>)
    : rec;
  const componentId = typeof rawTpl.componentId === "string" ? rawTpl.componentId.trim() : "";
  const rawPath = typeof rawTpl.path === "string" && rawTpl.path.trim()
    ? rawTpl.path.trim()
    : (typeof rawTpl.dataBinding === "string" && rawTpl.dataBinding.trim() ? rawTpl.dataBinding.trim() : "");
  if (!componentId || !rawPath) return null;
  return { componentId };
}

function extractChildrenRefIdsLike(spec: unknown): string[] {
  if (Array.isArray(spec)) {
    return spec.filter((cid): cid is string => typeof cid === "string" && cid.trim().length > 0).map((s) => s.trim());
  }
  if (!spec || typeof spec !== "object") return [];
  const rec = spec as Record<string, unknown>;
  if (Array.isArray(rec.explicitList)) {
    return rec.explicitList
      .filter((cid): cid is string => typeof cid === "string" && cid.trim().length > 0)
      .map((s) => s.trim());
  }
  const tpl = extractChildrenTemplateLike(spec);
  return tpl ? [tpl.componentId] : [];
}

function editDistance(a: string, b: string): number {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 3) return 4;
  const dp: number[] = Array.from({ length: lb + 1 }, (_, i) => i);
  for (let i = 1; i <= la; i += 1) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= lb; j += 1) {
      const temp = dp[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[lb]!;
}

const COMMON_PROP_ALIASES: Record<string, readonly string[]> = {
  value: ["values", "checked", "text"],
  values: ["value", "items", "options"],
  text: ["label", "message", "content", "title"],
  content: ["text", "message", "code"],
  onClick: ["action"],
  onChange: ["changeAction"],
  onSubmit: ["submitAction"],
  items: ["options", "rows"],
  data: ["rows", "items", "dataModel"],
};

function suggestClosest(unknownKey: string, candidates: readonly string[]): string | undefined {
  const lower = unknownKey.toLowerCase();
  for (const cand of candidates) {
    if (cand.toLowerCase() === lower) return cand;
  }
  const aliasHits = COMMON_PROP_ALIASES[unknownKey];
  if (aliasHits) {
    for (const alias of aliasHits) {
      if (candidates.includes(alias)) return alias;
    }
  }
  let best: string | undefined;
  let bestDist = 3;
  for (const cand of candidates) {
    const dist = editDistance(lower, cand.toLowerCase());
    if (dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  return best;
}

function validatePropValue(
  ownerLabel: string,
  propPath: string,
  propName: string,
  value: unknown,
  schema: A2UIPropSchema,
  issues: A2UIValidationIssue[],
): void {
  if (value === undefined) return;
  if (isPathBindingLike(value)) {
    if (!schema.bindable) {
      issues.push({
        severity: "error",
        code: "not_bindable",
        path: propPath,
        message: `${ownerLabel} 的属性 "${propName}" 不支持 { path } 路径绑定，请直接传字面量值。`,
      });
    } else if (!value.path.trim()) {
      issues.push({
        severity: "error",
        code: "empty_path_binding",
        path: propPath,
        message: `${ownerLabel} 的路径绑定 "${propName}.path" 不能为空。`,
      });
    }
    return;
  }

  switch (schema.kind) {
    case "string":
    case "id":
      if (typeof value !== "string") {
        issues.push({
          severity: "error",
          code: "invalid_prop_type",
          path: propPath,
          message: `${ownerLabel} 的属性 "${propName}" 应为 string（当前为 ${Array.isArray(value) ? "array" : typeof value}）。`,
        });
      }
      break;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        issues.push({
          severity: "error",
          code: "invalid_prop_type",
          path: propPath,
          message: `${ownerLabel} 的属性 "${propName}" 应为有限 number。`,
        });
      } else {
        if (schema.min !== undefined && value < schema.min) {
          issues.push({
            severity: "error",
            code: "number_out_of_range",
            path: propPath,
            message: `${ownerLabel} 的属性 "${propName}" 不能小于 ${schema.min}（当前为 ${value}）。`,
          });
        }
        if (schema.max !== undefined && value > schema.max) {
          issues.push({
            severity: "error",
            code: "number_out_of_range",
            path: propPath,
            message: `${ownerLabel} 的属性 "${propName}" 不能大于 ${schema.max}（当前为 ${value}）。`,
          });
        }
      }
      break;
    case "boolean":
      if (typeof value !== "boolean") {
        issues.push({
          severity: "error",
          code: "invalid_prop_type",
          path: propPath,
          message: `${ownerLabel} 的属性 "${propName}" 应为 boolean（当前为 ${typeof value}）。`,
        });
      }
      break;
    case "enum":
      if (typeof value !== "string" || (schema.values && !schema.values.includes(value))) {
        issues.push({
          severity: "error",
          code: "invalid_enum",
          path: propPath,
          message: `${ownerLabel} 的属性 "${propName}" 取值无效（允许：${(schema.values ?? []).join(" | ")}）。`,
        });
      }
      break;
    case "enumOrNumber":
      if (typeof value === "number") {
        if (!Number.isFinite(value) || (schema.min !== undefined && value < schema.min) || (schema.max !== undefined && value > schema.max)) {
          issues.push({
            severity: "error",
            code: "number_out_of_range",
            path: propPath,
            message: `${ownerLabel} 的属性 "${propName}" 需在 ${schema.min ?? "-∞"}～${schema.max ?? "+∞"} 之间或为 ${(schema.values ?? []).join(" | ")}。`,
          });
        }
      } else if (typeof value !== "string" || (schema.values && !schema.values.includes(value))) {
        issues.push({
          severity: "error",
          code: "invalid_enum",
          path: propPath,
          message: `${ownerLabel} 的属性 "${propName}" 应为数字或 ${(schema.values ?? []).join(" | ")}。`,
        });
      }
      break;
    case "string[]":
    case "id[]":
      if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
        issues.push({
          severity: "error",
          code: "invalid_prop_type",
          path: propPath,
          message: `${ownerLabel} 的属性 "${propName}" 应为字符串数组 string[]。`,
        });
      }
      break;
    case "childrenSpec": {
      if (Array.isArray(value)) {
        if (!value.every((entry) => typeof entry === "string")) {
          issues.push({
            severity: "error",
            code: "invalid_prop_type",
            path: propPath,
            message: `${ownerLabel} 的属性 "${propName}" 应为组件 ID 数组 string[]。`,
          });
        }
        break;
      }
      if (value && typeof value === "object") {
        const rec = value as Record<string, unknown>;
        if (Array.isArray(rec.explicitList)) {
          if (!rec.explicitList.every((entry) => typeof entry === "string")) {
            issues.push({
              severity: "error",
              code: "invalid_prop_type",
              path: `${propPath}.explicitList`,
              message: `${ownerLabel} 的 "${propName}.explicitList" 应为字符串数组 string[]。`,
            });
          }
          break;
        }
        if (extractChildrenTemplateLike(value)) {
          break;
        }
      }
      issues.push({
        severity: "error",
        code: "invalid_children_spec",
        path: propPath,
        message: `${ownerLabel} 的 "${propName}" 应为 string[]、{ explicitList: string[] } 或 { template: { componentId, path | dataBinding } }。`,
      });
      break;
    }
    case "action":
      if (
        !value
        || typeof value !== "object"
        || Array.isArray(value)
        || typeof (value as Record<string, unknown>).name !== "string"
        || !(value as Record<string, unknown>).name
      ) {
        issues.push({
          severity: "error",
          code: "invalid_action_spec",
          path: propPath,
          message: `${ownerLabel} 的动作 "${propName}" 应为对象 { name: string, context?: object }。`,
        });
      }
      break;
    case "menuItems":
      if (!Array.isArray(value)) {
        issues.push({
          severity: "error",
          code: "invalid_prop_type",
          path: propPath,
          message: `${ownerLabel} 的属性 "${propName}" 应为菜单项数组 [{ label, action }]。`,
        });
      } else {
        for (let i = 0; i < value.length; i += 1) {
          const item = value[i];
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            issues.push({
              severity: "error",
              code: "invalid_menu_item",
              path: `${propPath}[${i}]`,
              message: `${ownerLabel} 的菜单项 #${i} 应为对象 { label, action }。`,
            });
            continue;
          }
          const rec = item as Record<string, unknown>;
          if (typeof rec.label !== "string" || !rec.label.trim()) {
            issues.push({
              severity: "error",
              code: "invalid_menu_item",
              path: `${propPath}[${i}].label`,
              message: `${ownerLabel} 的菜单项 #${i} 缺少非空字符串 label。`,
            });
          }
          const act = rec.action as Record<string, unknown> | undefined;
          if (!act || typeof act !== "object" || Array.isArray(act) || typeof act.name !== "string" || !act.name.trim()) {
            issues.push({
              severity: "error",
              code: "invalid_action_spec",
              path: `${propPath}[${i}].action`,
              message: `${ownerLabel} 的菜单项 #${i} 缺少合法 action ({ name })。`,
            });
          }
        }
      }
      break;
    case "options":
    case "columns":
    case "rows":
    case "kvItems":
    case "listItems":
    case "timelineItems":
    case "materials":
      if (!Array.isArray(value)) {
        issues.push({
          severity: "error",
          code: "invalid_prop_type",
          path: propPath,
          message: `${ownerLabel} 的属性 "${propName}" 应为数组。`,
        });
      }
      break;
    case "chartSpec":
      if (typeof value !== "string" && (!value || typeof value !== "object" || Array.isArray(value))) {
        issues.push({
          severity: "error",
          code: "invalid_prop_type",
          path: propPath,
          message: `${ownerLabel} 的属性 "${propName}" 应为字符串或对象。`,
        });
      }
      break;
    case "record":
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        issues.push({
          severity: "error",
          code: "invalid_prop_type",
          path: propPath,
          message: `${ownerLabel} 的属性 "${propName}" 应为普通对象。`,
        });
      }
      break;
    case "unknown":
      break;
  }
}

function validateComponentObject(
  rawComp: unknown,
  pathPrefix: string,
  scope: A2UICatalogScope,
  issues: A2UIValidationIssue[],
): { id?: string; childRefs: string[] } {
  const childRefs: string[] = [];
  if (!rawComp || typeof rawComp !== "object" || Array.isArray(rawComp)) {
    issues.push({
      severity: "error",
      code: "invalid_component",
      path: pathPrefix,
      message: "组件项必须为 JSON 对象。",
    });
    return { childRefs };
  }
  const comp = rawComp as Record<string, unknown>;
  const id = typeof comp.id === "string" && comp.id.trim() ? comp.id.trim() : undefined;
  if (!id) {
    issues.push({
      severity: "error",
      code: "missing_component_id",
      path: pathPrefix,
      message: "组件缺少非空字符串 id。",
    });
  }
  const rawType = typeof comp.type === "string" ? comp.type : "";
  const compPath = id ? `components[${id}]` : pathPrefix;
  if (!rawType || !(rawType in A2UI_COMPONENT_CATALOG)) {
    const hint = rawType ? suggestClosest(rawType, A2UI_COMPONENT_TYPES) : undefined;
    issues.push({
      severity: "error",
      code: "unknown_component_type",
      path: compPath,
      message: `未知组件类型 "${rawType || "(空)"}"${hint ? `（你是否想写 "${hint}"？）` : ""}。`,
    });
    return { id, childRefs };
  }

  const entry = A2UI_COMPONENT_CATALOG[rawType as A2UIComponentProps["type"]];
  const ownerLabel = `组件 "${id ?? "?"}" (${entry.type})`;

  if (!(entry.scopes as readonly string[]).includes(scope)) {
    issues.push({
      severity: "warning",
      code: "scope_mismatch",
      path: compPath,
      message: `${ownerLabel} 在当前 ${scope} 场景下会降级显示（${entry.summary}）。`,
    });
  }

  if (comp.visible !== undefined) {
    validatePropValue(ownerLabel, `${compPath}.visible`, "visible", comp.visible, { kind: "boolean", bindable: true }, issues);
  }
  if (comp.tooltip !== undefined) {
    validatePropValue(ownerLabel, `${compPath}.tooltip`, "tooltip", comp.tooltip, { kind: "string", bindable: true }, issues);
  }

  const propEntries = entry.props as Record<string, A2UIPropSchema>;
  const knownPropKeys = Object.keys(propEntries);

  for (const [propName, schema] of Object.entries(propEntries)) {
    const val = comp[propName];
    if (schema.required && val === undefined) {
      issues.push({
        severity: "error",
        code: "missing_required_prop",
        path: `${compPath}.${propName}`,
        message: `${ownerLabel} 缺少必填属性 "${propName}"。`,
      });
      continue;
    }
    if (val !== undefined) {
      validatePropValue(ownerLabel, `${compPath}.${propName}`, propName, val, schema, issues);
      if (schema.kind === "id" && typeof val === "string" && val.trim()) {
        childRefs.push(val.trim());
      } else if (schema.kind === "id[]" && Array.isArray(val)) {
        for (const cid of val) {
          if (typeof cid === "string" && cid.trim()) childRefs.push(cid.trim());
        }
      } else if (schema.kind === "childrenSpec") {
        for (const cid of extractChildrenRefIdsLike(val)) {
          childRefs.push(cid);
        }
      }
    }
  }

  // Semantic cross-field checks for multi-mode components
  if (entry.type === "Button" && comp.action === undefined && comp.menu === undefined) {
    issues.push({
      severity: "error",
      code: "missing_required_prop",
      path: `${compPath}.action`,
      message: `${ownerLabel} 需要配置 "action" 或 "menu" 至少一项。`,
    });
  }
  if (entry.type === "Select") {
    if (comp.multiple === true && comp.values === undefined && comp.value === undefined) {
      issues.push({
        severity: "error",
        code: "missing_required_prop",
        path: `${compPath}.values`,
        message: `${ownerLabel} 开启 multiple: true 时请提供 "values"（如 { path: "/selected" }）。`,
      });
    } else if (comp.multiple !== true && comp.value === undefined) {
      issues.push({
        severity: "error",
        code: "missing_required_prop",
        path: `${compPath}.value`,
        message: `${ownerLabel} 缺少必填属性 "value"。`,
      });
    }
  }

  for (const key of Object.keys(comp)) {
    if (key === "id" || key === "type" || key === "visible" || key === "tooltip" || key in propEntries) continue;
    const hint = suggestClosest(key, knownPropKeys);
    issues.push({
      severity: "warning",
      code: "unknown_prop",
      path: `${compPath}.${key}`,
      message: `${ownerLabel} 包含未知属性 "${key}"${hint ? `（你是否想写 "${hint}"？）` : ""}。`,
    });
  }

  return { id, childRefs };
}

function validateEffectObject(
  rawEff: unknown,
  idx: number,
  declaredPermissions: ReadonlySet<string> | undefined,
  issues: A2UIValidationIssue[],
): void {
  const effPath = `effects[${idx}]`;
  if (!rawEff || typeof rawEff !== "object" || Array.isArray(rawEff)) {
    issues.push({
      severity: "error",
      code: "invalid_effect",
      path: effPath,
      message: "effect 必须为 JSON 对象。",
    });
    return;
  }
  const eff = rawEff as Record<string, unknown>;
  const rawType = typeof eff.type === "string" ? eff.type : "";
  if (!rawType || !(rawType in A2UI_EFFECT_CATALOG)) {
    const hint = rawType ? suggestClosest(rawType, A2UI_EFFECT_TYPES) : undefined;
    issues.push({
      severity: "error",
      code: "unknown_effect_type",
      path: effPath,
      message: `未知宿主操作 effect "${rawType || "(空)"}"${hint ? `（你是否想写 "${hint}"？）` : ""}。`,
    });
    return;
  }

  const entry = A2UI_EFFECT_CATALOG[rawType as A2UIEffect["type"]];
  const ownerLabel = `宿主操作 "${entry.type}"`;
  const propEntries = entry.props as Record<string, A2UIPropSchema>;
  const knownKeys = Object.keys(propEntries);

  if (
    declaredPermissions
    && "permission" in entry
    && typeof entry.permission === "string"
    && !declaredPermissions.has(entry.permission)
  ) {
    issues.push({
      severity: "warning",
      code: "missing_effect_permission",
      path: effPath,
      message: `${ownerLabel} 需要 manifest.json 声明 "${entry.permission}" 权限，否则宿主会拦截或拒绝执行。`,
    });
  }

  for (const [propName, schema] of Object.entries(propEntries)) {
    const val = eff[propName];
    if (schema.required && val === undefined) {
      issues.push({
        severity: "error",
        code: "missing_effect_prop",
        path: `${effPath}.${propName}`,
        message: `${ownerLabel} 缺少必填参数 "${propName}"。`,
      });
      continue;
    }
    if (val !== undefined) {
      validatePropValue(ownerLabel, `${effPath}.${propName}`, propName, val, schema, issues);
    }
  }

  for (const key of Object.keys(eff)) {
    if (key === "type" || key in propEntries) continue;
    const hint = suggestClosest(key, knownKeys);
    issues.push({
      severity: "warning",
      code: "unknown_effect_prop",
      path: `${effPath}.${key}`,
      message: `${ownerLabel} 包含未知参数 "${key}"${hint ? `（你是否想写 "${hint}"？）` : ""}。`,
    });
  }
}

export function validateA2UISurface(
  surface: A2UISurfaceState,
  options?: { scope?: A2UICatalogScope },
): A2UIValidationReport {
  const scope = options?.scope ?? "panel";
  const issues: A2UIValidationIssue[] = [];
  const existingIds = new Set(Object.keys(surface.components));
  if (!existingIds.has(surface.rootId)) {
    issues.push({
      severity: "error",
      code: "missing_root",
      path: "rootId",
      message: `根节点 rootId "${surface.rootId}" 在 components 中不存在。`,
    });
  }
  for (const [id, comp] of Object.entries(surface.components)) {
    const { childRefs } = validateComponentObject(comp, `components[${id}]`, scope, issues);
    for (const refId of childRefs) {
      if (!existingIds.has(refId)) {
        issues.push({
          severity: "warning",
          code: "dangling_ref",
          path: `components[${id}]`,
          message: `组件 "${id}" 引用了不存在的子组件 ID "${refId}"。`,
        });
      }
    }
  }
  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");
  return { ok: errors.length === 0, errors, warnings };
}

export function validateA2UIResponse(
  response: A2UIResponse,
  options?: {
    scope?: A2UICatalogScope;
    declaredPermissions?: ReadonlySet<string>;
    existingComponentIds?: ReadonlySet<string>;
  },
): A2UIValidationReport {
  const scope = options?.scope ?? "panel";
  const issues: A2UIValidationIssue[] = [];
  let rootId: string | undefined;
  let hasFullComponentReplace = false;
  const knownIds = new Set<string>(options?.existingComponentIds ?? []);
  const pendingRefs: Array<{ ownerId: string; refId: string }> = [];

  for (const msg of response.messages as readonly A2UIMessage[]) {
    if ("createSurface" in msg && msg.createSurface) {
      rootId = msg.createSurface.rootId;
      continue;
    }
    if ("updateComponents" in msg && msg.updateComponents) {
      if (msg.updateComponents.replace) {
        hasFullComponentReplace = true;
        knownIds.clear();
      }
      const seenInBatch = new Set<string>();
      for (let i = 0; i < msg.updateComponents.components.length; i += 1) {
        const comp = msg.updateComponents.components[i];
        const { id, childRefs } = validateComponentObject(comp, `updateComponents[${i}]`, scope, issues);
        if (id) {
          if (seenInBatch.has(id)) {
            issues.push({
              severity: "warning",
              code: "duplicate_component_id",
              path: `components[${id}]`,
              message: `同一批 updateComponents 中存在重复的组件 ID "${id}"，后者将覆盖前者。`,
            });
          }
          seenInBatch.add(id);
          knownIds.add(id);
          for (const refId of childRefs) {
            pendingRefs.push({ ownerId: id, refId });
          }
        }
      }
    }
  }

  if (rootId && hasFullComponentReplace && !knownIds.has(rootId)) {
    issues.push({
      severity: "error",
      code: "missing_root",
      path: "rootId",
      message: `根节点 rootId "${rootId}" 在本次 components 集合中不存在。`,
    });
  }

  if (hasFullComponentReplace || options?.existingComponentIds) {
    for (const { ownerId, refId } of pendingRefs) {
      if (!knownIds.has(refId)) {
        issues.push({
          severity: "warning",
          code: "dangling_ref",
          path: `components[${ownerId}]`,
          message: `组件 "${ownerId}" 引用了不存在的子组件 ID "${refId}"。`,
        });
      }
    }
  }

  if (Array.isArray(response.effects)) {
    for (let i = 0; i < response.effects.length; i += 1) {
      validateEffectObject(response.effects[i], i, options?.declaredPermissions, issues);
    }
  }

  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");
  return { ok: errors.length === 0, errors, warnings };
}

// ============================================================================
// Derived Prompt & Markdown Documentation Generators
// ============================================================================

function formatPropSignature(name: string, schema: A2UIPropSchema): string {
  const opt = schema.required ? "" : "?";
  if (schema.typeDoc) return `${name}${opt}: ${schema.typeDoc}`;
  if (schema.kind === "enum" && schema.values) {
    return `${name}${opt}: ${schema.values.map((v) => `"${v}"`).join("|")}`;
  }
  if (schema.kind === "boolean" || schema.kind === "number") {
    return `${name}${opt}: ${schema.kind}`;
  }
  return `${name}${opt}`;
}

function formatComponentLine(entry: A2UIComponentCatalogEntry): string {
  const propList = Object.entries(entry.props as Record<string, A2UIPropSchema>)
    .map(([name, schema]) => formatPropSignature(name, schema))
    .join(", ");
  return `- \`${entry.type}\`: \`{ id, type: "${entry.type}", ${propList} }\`（${entry.summary}）`;
}

function formatEffectLine(entry: A2UIEffectCatalogEntry): string {
  const propList = Object.entries(entry.props as Record<string, A2UIPropSchema>)
    .map(([name, schema]) => {
      const opt = schema.required ? "" : "?";
      if (schema.kind === "enum" && schema.values) {
        return `${name}${opt}: ${schema.values.map((v) => `"${v}"`).join("|")}`;
      }
      return `${name}${opt}`;
    })
    .join(", ");
  const spec = propList ? `{ type: "${entry.type}", ${propList} }` : `{ type: "${entry.type}" }`;
  return `  - \`${spec}\`（${entry.summary}）`;
}

/** Returns a slash-joined list of valid component types for compact system prompts. */
export function formatA2UIComponentTypeList(options?: { scope?: A2UICatalogScope }): string {
  const scope = options?.scope ?? "panel";
  return A2UI_COMPONENT_TYPES
    .filter((type) => (A2UI_COMPONENT_CATALOG[type].scopes as readonly string[]).includes(scope))
    .join("/");
}

/** Generates a compact prompt summary of components (and optionally effects) from the single catalog. */
export function formatA2UICatalogPrompt(options?: {
  scope?: A2UICatalogScope;
  includeEffects?: boolean;
}): string {
  const scope = options?.scope ?? "panel";
  const entries = A2UI_COMPONENT_TYPES
    .map((type) => A2UI_COMPONENT_CATALOG[type])
    .filter((entry) => (entry.scopes as readonly string[]).includes(scope));
  const lines = [
    `可用 A2UI 组件（共 ${entries.length} 个）：${entries.map((e) => e.type).join("/")}`,
    ...entries.map((entry) => {
      const reqProps = Object.entries(entry.props as Record<string, A2UIPropSchema>)
        .filter(([, s]) => s.required)
        .map(([k]) => k);
      return `- ${entry.type}${reqProps.length ? `(${reqProps.join(", ")})` : ""}: ${entry.summary}`;
    }),
  ];
  if (options?.includeEffects) {
    lines.push(
      `可用宿主 Effects（共 ${A2UI_EFFECT_TYPES.length} 种）：${A2UI_EFFECT_TYPES.join(", ")}`,
    );
  }
  return lines.join("\n");
}

/** Format validation diagnostics into concise, actionable fix bullets for LLM self-repair loops. */
export function formatA2UIValidationDiagnostics(report: A2UIValidationReport, maxItems = 12): string {
  const lines: string[] = [];
  for (const err of report.errors.slice(0, maxItems)) {
    lines.push(`- [ERROR] ${err.path}: ${err.message}`);
  }
  const remain = Math.max(0, maxItems - lines.length);
  for (const warn of report.warnings.slice(0, remain)) {
    lines.push(`- [WARN] ${warn.path}: ${warn.message}`);
  }
  return lines.join("\n");
}

/** Curated, high-signal layout recipes shared across LLM builder prompts and built-in docs. */
export function formatA2UILayoutRecipes(): string {
  return [
    "推荐布局范式（优先复用以下成熟结构，避免冗余嵌套与按钮拥挤）：",
    "1. **指标看板（Dashboard）**：顶栏 `Toolbar`（标题 + 筛选 `Select`/`Tabs` + 1 个刷新 `Button`）→ `KeyValue(layout: \"grid\", emphasis: \"metric\")` 展示 3–4 个大数字趋势 KPI → `Grid(columns: 2, minItemWidth: 280)` 放 `Chart` 与 `Table`。",
    "2. **列表 + 详情（Master-Detail）**：顶栏 `Toolbar` → `SplitPane(ratio: 0.36, minLeftPx: 220, resizable: true)` 左侧 `List(keyboardNav: true)` 或 `Table(selectedId)`、右侧 `Card(scroll: true)` 详情区。",
    "3. **表格筛选 + 抽屉/轻弹窗编辑**：工具栏含搜索 `TextField(inputType: \"search\", clearable: true)` + `Select(searchable: true, multiple: true)` 多条件筛选 → `Table(selectable: true, pageSize: 20)` 行内按钮（超 2 个自动折叠进 `···` 菜单）→ 详情用 `Drawer(side: \"right\")`，2–3 字段轻表单用 `Drawer(side: \"center\")`，危险删除前先返 `confirm` effect。",
    "4. **动态卡片墙（官方 A2UI 模板循环）**：`Grid(columns: \"auto\", minItemWidth: 220, children: { template: { componentId: \"item_card\", path: \"/items\" } })`，模板内组件用相对路径 `{ path: \"title\" }`、`{ path: \"status\" }` 绑定当前条目字段，无需手工循环拼几百个组件 ID。",
  ].join("\n");
}

/** Deterministically renders `packages/agent/skills/keyline-micro-tools/references/a2ui-components.md`. */
export function renderA2UIComponentsMarkdown(): string {
  const panelEntries = A2UI_PANEL_COMPONENT_TYPES.map((t) => A2UI_COMPONENT_CATALOG[t]);
  const byCategory = (cat: A2UIComponentCategory) => panelEntries.filter((e) => e.category === cat);
  const byEffectGroup = (group: A2UIEffectGroup) =>
    A2UI_EFFECT_TYPES.map((t) => A2UI_EFFECT_CATALOG[t]).filter((e) => e.group === group);

  const renderSection = (entries: A2UIComponentCatalogEntry[]) => {
    const out: string[] = [];
    for (const entry of entries) {
      out.push(formatComponentLine(entry));
      if (entry.extraNotes?.length) {
        for (const note of entry.extraNotes) {
          out.push(`  - ${note}`);
        }
      }
    }
    return out.join("\n");
  };

  return [
    "# Keyline A2UI 声明式组件速查",
    "",
    "<!-- Generated from packages/agent/a2ui-catalog.ts — run `npm run gen:a2ui-docs` to update. -->",
    "",
    `Keyline A2UI 面板完全使用原生组件渲染（当前共 ${panelEntries.length} 个面板组件、${A2UI_EFFECT_TYPES.length} 种宿主 Effects），**严禁输出原始 HTML/CSS**。设计保持极简克制：主操作控制在 1～2 个按钮，避免冗余嵌套与视觉噪音。所有标为可绑定的属性均支持 JSON Pointer 绑定 \`{ "path": "/field" }\`（在 \`template\` 循环模板内支持相对路径如 \`{ "path": "title" }\`），所有组件均支持可选 \`visible\` 与 \`tooltip\`。**官方 A2UI 兼容**：容器 \`children\` 原生兼容官方 A2UI v0.8/v0.9 的 \`{ explicitList }\` 与 \`{ template: { componentId, path | dataBinding } }\`，且协议解析兼容 \`beginRendering\` / \`surfaceUpdate\` / \`dataModelUpdate\` 与 JSONL 消息流。**首屏体验**：\`init\` 必须同步瞬间返回（展示本地缓存或清晰加载占位），任何异步/远程数据通过后台任务完成后调用 \`ctx.update(...)\` 推送更新。`,
    "",
    "## 1. 布局、导航与浮层组件",
    "",
    renderSection(byCategory("layout")),
    "",
    "## 2. 展示与数据组件",
    "",
    renderSection(byCategory("display")),
    "",
    "## 3. 交互输入组件",
    "",
    renderSection(byCategory("input")),
    "",
    `## 4. Action 与全部 ${A2UI_EFFECT_TYPES.length} 种 Effects`,
    "",
    '- **Action 写法**：`{ "name": "action_name", "context": { "key": "literal", "bound": { "path": "/field" } } }`',
    "- **反馈与确认**：",
    ...byEffectGroup("feedback").map(formatEffectLine),
    "- **复制与保存**：",
    ...byEffectGroup("export").map(formatEffectLine),
    "- **跳转与协作**：",
    ...byEffectGroup("navigation").map(formatEffectLine),
    "- **配置与本机能力**：",
    ...byEffectGroup("host").map(formatEffectLine),
    "",
    "## 5. 推荐布局范式与内置图标",
    "",
    formatA2UILayoutRecipes(),
    "",
    `- **内置图标（\`A2UIIconName\`，共 ${A2UI_ICON_NAMES.length} 个）**：\`${A2UI_ICON_NAMES.join("`, `")}\``,
    "",
  ].join("\n");
}
