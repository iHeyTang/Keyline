/**
 * Keyline A2UI Protocol (aligned with A2UI v1.0 declarative surface/dataModel/userAction spec).
 *
 * Strictly separates UI structure (flat adjacency list of catalog components),
 * application state (`dataModel` with JSON Pointer bindings), and user interactions (`userAction`).
 * All components render natively using Keyline's `packages/ui` design system — zero iframes, zero raw HTML/CSS.
 */

import { A2UI_COMPONENT_TYPES } from "./a2ui-catalog.ts";

export {
  A2UI_COMPONENT_CATALOG,
  A2UI_COMPONENT_TYPES,
  A2UI_EFFECT_CATALOG,
  A2UI_EFFECT_TYPES,
  A2UI_HOST_EFFECT_REQUIRED_PERMISSION,
  A2UI_PANEL_COMPONENT_TYPES,
  formatA2UICatalogPrompt,
  formatA2UIComponentTypeList,
  renderA2UIComponentsMarkdown,
  validateA2UIResponse,
  validateA2UISurface,
  type A2UICatalogScope,
  type A2UIComponentCatalogEntry,
  type A2UIComponentCategory,
  type A2UIEffectCatalogEntry,
  type A2UIEffectGroup,
  type A2UIPropKind,
  type A2UIPropSchema,
  type A2UIValidationIssue,
  type A2UIValidationReport,
} from "./a2ui-catalog.ts";

export type A2UIPathBinding = { path: string };
export type A2UIValue<T> = T | A2UIPathBinding;

export type A2UIGap = "none" | "xs" | "sm" | "md" | "lg";
export type A2UIPadding = "none" | "sm" | "md" | "lg";
export type A2UIAlign = "start" | "center" | "end" | "stretch";
export type A2UIJustify = "start" | "center" | "end" | "between";
export type A2UITone = "neutral" | "accent" | "ok" | "warn" | "danger";

export interface A2UIActionSpec {
  name: string;
  context?: Record<string, A2UIValue<unknown>>;
}

export interface A2UIOption {
  value: string;
  label: string;
  count?: number;
}

export type A2UIKeyValueLayout = "inline" | "grid" | "list";
export type A2UIKeyValueListDensity = "compact" | "stacked";
export type A2UIKeyValueListValueStyle = "pill" | "tag" | "plain";

export interface A2UIKeyValueListPresentation {
  density: A2UIKeyValueListDensity;
  valueStyle: A2UIKeyValueListValueStyle;
}

export interface A2UIKeyValueItem {
  label: string;
  value: string;
  mono?: boolean;
  tone?: A2UITone;
  note?: string;
}

export interface A2UIListItem {
  id: string;
  title: string;
  subtitle?: string;
  meta?: string;
  badge?: string;
  badgeTone?: A2UITone;
  icon?: "text" | "image" | "code" | "file" | "qr" | "diff" | "note" | "link" | "spark";
  thumbnailSrc?: string;
  active?: boolean;
}

export interface A2UITableColumn {
  key: string;
  label: string;
  width?: string;
  align?: "left" | "center" | "right";
  mono?: boolean;
  sortable?: boolean;
}

export interface A2UITableCellAction {
  label: string;
  action: A2UIActionSpec;
  variant?: "filled" | "capsule" | "glass" | "text";
  tone?: "default" | "danger";
  disabled?: boolean;
}

export interface A2UITimelineItem {
  id: string;
  title: string;
  detail?: string;
  time?: string;
  status?: "pending" | "running" | "ok" | "warn" | "danger";
}

export type A2UIComponentProps =
  | {
      type: "Column";
      children: string[];
      gap?: A2UIGap;
      padding?: A2UIPadding;
      align?: A2UIAlign;
      justify?: A2UIJustify;
      grow?: boolean;
      scroll?: boolean;
    }
  | {
      type: "Row";
      children: string[];
      gap?: A2UIGap;
      padding?: A2UIPadding;
      align?: A2UIAlign;
      justify?: A2UIJustify;
      wrap?: boolean;
      grow?: boolean;
    }
  | {
      type: "Grid";
      children: string[];
      columns?: number | "auto";
      minItemWidth?: number;
      gap?: A2UIGap;
      padding?: A2UIPadding;
      align?: A2UIAlign;
      grow?: boolean;
    }
  | {
      type: "SplitPane";
      leftId: string;
      rightId: string;
      ratio?: number;
      direction?: "horizontal" | "vertical";
      minLeftPx?: number;
      minRightPx?: number;
      resizable?: boolean;
    }
  | {
      type: "Drawer";
      open: A2UIValue<boolean>;
      title?: A2UIValue<string>;
      subtitle?: A2UIValue<string>;
      side?: "right" | "bottom";
      width?: number;
      children: string[];
      footerIds?: string[];
      closeAction?: A2UIActionSpec;
    }
  | {
      type: "Card";
      title?: A2UIValue<string>;
      subtitle?: A2UIValue<string>;
      badge?: A2UIValue<string>;
      badgeTone?: A2UIValue<A2UITone>;
      children: string[];
      padding?: "none" | "sm" | "md";
      layer?: "base" | "raised";
      grow?: boolean;
      scroll?: boolean;
    }
  | {
      type: "Collapsible";
      title: A2UIValue<string>;
      subtitle?: A2UIValue<string>;
      badge?: A2UIValue<string>;
      badgeTone?: A2UIValue<A2UITone>;
      defaultOpen?: boolean;
      content?: A2UIValue<string>;
      code?: A2UIValue<string>;
      language?: string;
      copyable?: boolean;
      children?: string[];
    }
  | {
      type: "Toolbar";
      leftIds?: string[];
      centerIds?: string[];
      rightIds?: string[];
      border?: "bottom" | "top" | "none";
    }
  | {
      type: "Tabs";
      value: A2UIValue<string>;
      options: A2UIValue<A2UIOption[]>;
      action?: A2UIActionSpec;
    }
  | {
      type: "Divider";
      orientation?: "horizontal" | "vertical";
    }
  | {
      type: "Text";
      text: A2UIValue<string>;
      variant?: "title" | "subtitle" | "body" | "caption" | "mono" | "muted";
      clamp?: number;
      selectable?: boolean;
    }
  | {
      type: "Badge";
      label: A2UIValue<string>;
      tone?: A2UIValue<A2UITone>;
    }
  | {
      type: "KeyValue";
      title?: A2UIValue<string>;
      subtitle?: A2UIValue<string>;
      items: A2UIValue<A2UIKeyValueItem[]>;
      layout?: A2UIKeyValueLayout;
    }
  | {
      type: "CodeBlock";
      code: A2UIValue<string>;
      language?: string;
      title?: A2UIValue<string>;
      meta?: A2UIValue<string>;
      copyable?: boolean;
      autoFormat?: boolean;
      showHeaderBar?: boolean;
      maxHeight?: number;
      grow?: boolean;
      emptyText?: string;
    }
  | {
      type: "JsonTree";
      data: A2UIValue<unknown>;
      rootLabel?: string;
      emptyText?: string;
    }
  | {
      type: "DiffView";
      before: A2UIValue<string>;
      after: A2UIValue<string>;
      mode?: A2UIValue<"side-by-side" | "unified">;
      ignoreWhitespace?: A2UIValue<boolean>;
      changesOnly?: A2UIValue<boolean>;
      beforeLabel?: string;
      afterLabel?: string;
    }
  | {
      type: "ImageView";
      src: A2UIValue<string>;
      alt?: string;
      caption?: A2UIValue<string>;
      fit?: "contain" | "cover";
      frame?: "default" | "qr" | "checkerboard";
      maxHeight?: number;
      emptyText?: string;
      footerIds?: string[];
    }
  | {
      type: "List";
      items: A2UIValue<A2UIListItem[]>;
      selectedId?: A2UIValue<string>;
      emptyTitle?: string;
      emptyDescription?: string;
      selectAction?: A2UIActionSpec;
      activateAction?: A2UIActionSpec;
      keyboardNav?: boolean;
    }
  | {
      type: "Callout";
      tone: A2UIValue<"info" | "ok" | "warn" | "danger">;
      title?: A2UIValue<string>;
      message: A2UIValue<string>;
      actionLabel?: A2UIValue<string>;
      action?: A2UIActionSpec;
    }
  | {
      type: "EmptyState";
      icon?: "clipboard" | "json" | "qr" | "diff" | "tool" | "search";
      title: A2UIValue<string>;
      description?: A2UIValue<string>;
      actionLabel?: A2UIValue<string>;
      action?: A2UIActionSpec;
    }
  | {
      type: "TextField";
      value: A2UIValue<string>;
      label?: A2UIValue<string>;
      placeholder?: string;
      inputType?: "text" | "search" | "number" | "password" | "date" | "datetime-local";
      mono?: boolean;
      autoFocus?: boolean;
      clearable?: boolean;
      grow?: boolean;
      disabled?: A2UIValue<boolean>;
      error?: A2UIValue<string>;
      changeAction?: A2UIActionSpec;
      submitAction?: A2UIActionSpec;
      debounceMs?: number;
    }
  | {
      type: "TextArea";
      value: A2UIValue<string>;
      label?: A2UIValue<string>;
      meta?: A2UIValue<string>;
      placeholder?: string;
      rows?: number;
      mono?: boolean;
      grow?: boolean;
      readOnly?: boolean;
      disabled?: A2UIValue<boolean>;
      error?: A2UIValue<string>;
      changeAction?: A2UIActionSpec;
      debounceMs?: number;
    }
  | {
      type: "Select";
      value: A2UIValue<string>;
      label?: A2UIValue<string>;
      showLabel?: boolean;
      options: A2UIValue<A2UIOption[]>;
      disabled?: A2UIValue<boolean>;
      error?: A2UIValue<string>;
      grow?: boolean;
      changeAction?: A2UIActionSpec;
    }
  | {
      type: "Switch";
      checked: A2UIValue<boolean>;
      label?: A2UIValue<string>;
      disabled?: A2UIValue<boolean>;
      error?: A2UIValue<string>;
      changeAction?: A2UIActionSpec;
    }
  | {
      type: "CheckboxGroup";
      values: A2UIValue<string[]>;
      label?: A2UIValue<string>;
      options: A2UIValue<A2UIOption[]>;
      direction?: "vertical" | "horizontal";
      disabled?: A2UIValue<boolean>;
      error?: A2UIValue<string>;
      changeAction?: A2UIActionSpec;
    }
  | {
      type: "RadioGroup";
      value: A2UIValue<string>;
      label?: A2UIValue<string>;
      options: A2UIValue<A2UIOption[]>;
      direction?: "vertical" | "horizontal";
      disabled?: A2UIValue<boolean>;
      error?: A2UIValue<string>;
      changeAction?: A2UIActionSpec;
    }
  | {
      type: "Slider";
      value: A2UIValue<number>;
      min?: number;
      max?: number;
      step?: number;
      label?: A2UIValue<string>;
      unit?: string;
      showValue?: boolean;
      disabled?: A2UIValue<boolean>;
      error?: A2UIValue<string>;
      changeAction?: A2UIActionSpec;
      debounceMs?: number;
    }
  | {
      type: "Button";
      label: A2UIValue<string>;
      variant?: "filled" | "capsule" | "glass" | "text";
      size?: "small" | "regular";
      tone?: "default" | "danger";
      disabled?: A2UIValue<boolean>;
      action: A2UIActionSpec;
    }
  | {
      type: "FileDrop";
      /** Text drops can opt into one ordered action.context.files batch. */
      multiple?: boolean;
      maxFiles?: number;
      maxBytes?: number;
      /** Text batch only. Extract local XLSX/PDF/image tables for explicit review. */
      extractTables?: boolean;
      extensions?: string[];
      accept?: "image" | "text" | "any";
      label?: A2UIValue<string>;
      hint?: A2UIValue<string>;
      previewSrc?: A2UIValue<string>;
      pickNativeImage?: boolean;
      clearLabel?: string;
      clearAction?: A2UIActionSpec;
      footerIds?: string[];
      action: A2UIActionSpec;
    }
  | {
      type: "Table";
      columns: A2UIValue<A2UITableColumn[]>;
      rows: A2UIValue<Record<string, unknown>[]>;
      /** Highlights the first column of the row with this id. */
      selectedId?: A2UIValue<string>;
      /** Enables leading multi-select checkboxes when true or when selectedIds is provided. */
      selectable?: boolean;
      selectedIds?: A2UIValue<string[]>;
      selectAction?: A2UIActionSpec;
      /** Built-in client-side pagination size (finite integer >= 1). */
      pageSize?: number;
      /** Fixed, single-line body row height in CSS pixels (finite and at least 1). */
      rowHeight?: number;
      searchable?: boolean;
      sortable?: boolean;
      searchPlaceholder?: string;
      emptyText?: string;
      maxHeight?: number;
      rowAction?: A2UIActionSpec;
      grow?: boolean;
    }
  | {
      type: "Chart";
      kind: "vega-lite" | "mermaid";
      spec: A2UIValue<string | Record<string, unknown>>;
      title?: A2UIValue<string>;
      height?: number;
    }
  | {
      type: "Markdown";
      content: A2UIValue<string>;
      compact?: boolean;
      maxHeight?: number;
    }
  | {
      type: "Progress";
      value: A2UIValue<number>;
      max?: number;
      label?: A2UIValue<string>;
      detail?: A2UIValue<string>;
      tone?: A2UIValue<A2UITone>;
    }
  | {
      type: "Timeline";
      items: A2UIValue<A2UITimelineItem[]>;
      emptyText?: string;
    }
  | {
      type: "ToolEmbed";
      toolId: string;
      embedId?: string;
      title?: A2UIValue<string>;
      subtitle?: A2UIValue<string>;
      projectId?: string;
      input?: Record<string, unknown>;
      summary?: string;
      height?: number;
    };

export interface A2UIToolEmbedSpec {
  toolId: string;
  embedId?: string;
  title?: string;
  subtitle?: string;
  projectId?: string;
  input?: Record<string, unknown>;
  summary?: string;
  height?: number;
}

export type A2UIComponent = {
  id: string;
  visible?: A2UIValue<boolean>;
} & A2UIComponentProps;

export type A2UIMessage =
  | {
      createSurface: {
        surfaceId: string;
        rootId: string;
        title?: string;
        layout?: "panel" | "compact" | "split";
      };
    }
  | {
      updateComponents: {
        surfaceId: string;
        components: A2UIComponent[];
        replace?: boolean;
      };
    }
  | {
      updateDataModel: {
        surfaceId: string;
        path?: string;
        value: unknown;
      };
    }
  | {
      deleteSurface: {
        surfaceId: string;
      };
    };

export interface A2UIUserAction {
  surfaceId: string;
  actionName: string;
  sourceComponentId: string;
  context: Record<string, unknown>;
  dataModel: Record<string, unknown>;
}

/** A request to show the host's save dialog. The tool never chooses a task or artifact ID. */
export interface SaveWorkEffect {
  type: "save_work";
  title: string;
  summary: string;
  data?: Record<string, unknown>;
  materials: {
    name: string;
    index?: number;
    dropId?: string;
    text?: string;
    base64?: string;
    mime?: string;
    keys?: string[];
    batch?: string;
  }[];
}

export interface ConfirmEffect {
  type: "confirm";
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "default" | "danger";
  afterAction: string;
  cancelAction?: string;
  context?: Record<string, unknown>;
}

export type A2UIEffect =
  | SaveWorkEffect
  | ConfirmEffect
  | { type: "toast"; tone?: "ok" | "info" | "warn" | "error"; text: string }
  | { type: "copy_text"; text: string }
  | { type: "copy_image"; base64: string }
  | { type: "save_file"; filename: string; text?: string; base64?: string }
  | { type: "open_tool"; toolId: string; initialInput?: Record<string, unknown>; pinned?: boolean }
  | { type: "open_url"; url: string }
  | { type: "open_new_task"; text?: string; projectId?: string; agentId?: string; materialIndices?: number[] }
  | { type: "pick_data_source"; kind: "file" | "folder" }
  | { type: "configure_schedule"; input: Record<string, unknown> }
  | { type: "send_to_partner"; text?: string; imageBase64?: string; imageName?: string }
  | {
      type: "prompt_secret";
      key: string;
      label: string;
      title?: string;
      description?: string;
      placeholder?: string;
      afterAction?: string;
    }
  | { type: "host_clipboard_read"; mode?: "text" | "image"; afterAction: string }
  | { type: "host_sample_color"; afterAction: string }
  | { type: "host_decode_qr"; base64: string; afterAction: string }
  | { type: "host_search_files"; query: string; limit?: number; afterAction: string }
  | { type: "host_open_path"; path: string; reveal?: boolean };

export interface A2UIResponse {
  sessionId?: string;
  messages: A2UIMessage[];
  effects?: A2UIEffect[];
  durationMs?: number;
}

export interface A2UISurfaceState {
  surfaceId: string;
  rootId: string;
  title?: string;
  layout?: "panel" | "compact" | "split";
  components: Record<string, A2UIComponent>;
  dataModel: Record<string, unknown>;
}

const MAX_COMPONENTS_PER_SURFACE = 400;

export function isPathBinding(value: unknown): value is A2UIPathBinding {
  return Boolean(
    value
      && typeof value === "object"
      && !Array.isArray(value)
      && typeof (value as Record<string, unknown>).path === "string"
      && Object.keys(value as Record<string, unknown>).length === 1,
  );
}

function decodePointerSegment(seg: string): string {
  return seg.replace(/~1/g, "/").replace(/~0/g, "~");
}

function splitPointer(path: string): string[] {
  const normalized = path.trim();
  if (!normalized || normalized === "/") return [];
  const clean = normalized.startsWith("/") ? normalized.slice(1) : normalized;
  return clean.split("/").map(decodePointerSegment).filter(Boolean);
}

export function getDataAtPath(dataModel: Record<string, unknown>, path: string): unknown {
  const segments = splitPointer(path);
  if (segments.length === 0) return dataModel;
  let cursor: unknown = dataModel;
  for (const seg of segments) {
    if (cursor === null || cursor === undefined || typeof cursor !== "object") {
      return undefined;
    }
    if (Array.isArray(cursor)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cursor.length) return undefined;
      cursor = cursor[idx];
    } else {
      cursor = (cursor as Record<string, unknown>)[seg];
    }
  }
  return cursor;
}

export function setDataAtPath(
  dataModel: Record<string, unknown>,
  path: string | undefined,
  value: unknown,
): Record<string, unknown> {
  if (!path || path === "/" || path.trim() === "") {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return { ...(value as Record<string, unknown>) };
    }
    return { value };
  }
  const segments = splitPointer(path);
  if (segments.length === 0) {
    return value && typeof value === "object" && !Array.isArray(value)
      ? { ...(value as Record<string, unknown>) }
      : dataModel;
  }
  const clone: Record<string, unknown> = { ...dataModel };
  let cursor: Record<string, unknown> = clone;
  for (let i = 0; i < segments.length - 1; i++) {
    const key = segments[i]!;
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      return clone;
    }
    const existing = cursor[key];
    const next = existing && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
    cursor[key] = next;
    cursor = next;
  }
  const leaf = segments[segments.length - 1]!;
  if (leaf !== "__proto__" && leaf !== "constructor" && leaf !== "prototype") {
    cursor[leaf] = value;
  }
  return clone;
}

export function resolveA2UIValue<T>(
  spec: A2UIValue<T> | undefined,
  dataModel: Record<string, unknown>,
): T | undefined {
  if (spec === undefined) return undefined;
  if (isPathBinding(spec)) {
    return getDataAtPath(dataModel, spec.path) as T | undefined;
  }
  return spec;
}

export function resolveActionContext(
  context: Record<string, A2UIValue<unknown>> | undefined,
  dataModel: Record<string, unknown>,
): Record<string, unknown> {
  if (!context) return {};
  const resolved: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(context)) {
    resolved[k] = resolveA2UIValue(v, dataModel);
  }
  return resolved;
}

export function applyA2UIMessages(
  current: A2UISurfaceState | null,
  messages: readonly A2UIMessage[],
): A2UISurfaceState | null {
  let state = current;
  for (const msg of messages) {
    if ("deleteSurface" in msg && msg.deleteSurface) {
      if (state && state.surfaceId === msg.deleteSurface.surfaceId) {
        state = null;
      }
      continue;
    }
    if ("createSurface" in msg && msg.createSurface) {
      const { surfaceId, rootId, title, layout } = msg.createSurface;
      state = {
        surfaceId,
        rootId,
        title,
        layout,
        components: state && state.surfaceId === surfaceId ? { ...state.components } : {},
        dataModel: state && state.surfaceId === surfaceId ? { ...state.dataModel } : {},
      };
      continue;
    }
    if ("updateComponents" in msg && msg.updateComponents) {
      const { surfaceId, components, replace } = msg.updateComponents;
      if (!state || state.surfaceId !== surfaceId) {
        state = {
          surfaceId,
          rootId: components[0]?.id ?? "root",
          components: {},
          dataModel: {},
        };
      }
      const nextComponents: Record<string, A2UIComponent> = replace ? {} : { ...state.components };
      let count = Object.keys(nextComponents).length;
      for (const comp of components) {
        if (!comp || typeof comp.id !== "string" || !comp.id.trim()) continue;
        if (!(comp.id in nextComponents) && count >= MAX_COMPONENTS_PER_SURFACE) break;
        if (!(comp.id in nextComponents)) count += 1;
        nextComponents[comp.id] = comp;
      }
      state = { ...state, components: nextComponents };
      continue;
    }
    if ("updateDataModel" in msg && msg.updateDataModel) {
      const { surfaceId, path, value } = msg.updateDataModel;
      if (!state || state.surfaceId !== surfaceId) {
        state = {
          surfaceId,
          rootId: "root",
          components: {},
          dataModel: {},
        };
      }
      state = {
        ...state,
        dataModel: setDataAtPath(state.dataModel, path, value),
      };
    }
  }
  return state;
}

/**
 * Normalize either a full A2UIResponse (`{ messages, effects }`) or a shorthand
 * surface object (`{ surfaceId?, rootId, components, dataModel?, effects? }`)
 * into a canonical A2UIResponse.
 */
export function normalizeA2UIResponse(
  raw: unknown,
  fallbackSurfaceId = "main",
  options?: { allowPatchOnly?: boolean },
): A2UIResponse | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const effects = Array.isArray(obj.effects) ? (obj.effects as A2UIEffect[]) : undefined;
  const sessionId = typeof obj.sessionId === "string" ? obj.sessionId : undefined;
  const durationMs = typeof obj.durationMs === "number" ? obj.durationMs : undefined;

  if (Array.isArray(obj.messages)) {
    return {
      ...(sessionId ? { sessionId } : {}),
      messages: obj.messages as A2UIMessage[],
      ...(effects ? { effects } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  }

  if (Array.isArray(obj.components)) {
    const surfaceId = typeof obj.surfaceId === "string" && obj.surfaceId.trim()
      ? obj.surfaceId.trim()
      : fallbackSurfaceId;
    const components = obj.components as A2UIComponent[];
    const rootId = typeof obj.rootId === "string" && obj.rootId.trim()
      ? obj.rootId.trim()
      : (components[0]?.id ?? "root");
    const messages: A2UIMessage[] = [
      {
        createSurface: {
          surfaceId,
          rootId,
          ...(typeof obj.title === "string" ? { title: obj.title } : {}),
          ...(obj.layout === "panel" || obj.layout === "compact" || obj.layout === "split"
            ? { layout: obj.layout }
            : {}),
        },
      },
      {
        updateComponents: {
          surfaceId,
          components,
          replace: true,
        },
      },
    ];
    if (obj.dataModel && typeof obj.dataModel === "object" && !Array.isArray(obj.dataModel)) {
      messages.push({
        updateDataModel: {
          surfaceId,
          value: obj.dataModel,
        },
      });
    }
    return {
      ...(sessionId ? { sessionId } : {}),
      messages,
      ...(effects ? { effects } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  }

  if (options?.allowPatchOnly) {
    const hasDataModel = Boolean(obj.dataModel && typeof obj.dataModel === "object" && !Array.isArray(obj.dataModel));
    if (hasDataModel || effects) {
      const surfaceId = typeof obj.surfaceId === "string" && obj.surfaceId.trim()
        ? obj.surfaceId.trim()
        : fallbackSurfaceId;
      const messages: A2UIMessage[] = hasDataModel
        ? [{ updateDataModel: { surfaceId, value: obj.dataModel } }]
        : [];
      return {
        ...(sessionId ? { sessionId } : {}),
        messages,
        ...(effects ? { effects } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
    }
  }

  return null;
}

export const A2UI_FENCE_LANGUAGES = new Set(["a2ui", "keyline-a2ui"]);
export const A2UI_TOOL_FENCE_LANGUAGES = new Set(["keyline-tool", "a2ui-tool"]);

export function isA2UIFenceLanguage(lang: string): boolean {
  return A2UI_FENCE_LANGUAGES.has(lang.trim().toLowerCase());
}

export function isA2UIToolFenceLanguage(lang: string): boolean {
  return A2UI_TOOL_FENCE_LANGUAGES.has(lang.trim().toLowerCase());
}

const TOOL_EMBED_TYPE_NAMES = new Set([
  "tool",
  "toolwindow",
  "toolpanel",
  "toolembed",
  "microtool",
]);

function normalizeToolEmbedObject(rec: Record<string, unknown>): A2UIToolEmbedSpec | null {
  const rawToolId = typeof rec.toolId === "string"
    ? rec.toolId.trim()
    : typeof rec.tool === "string"
      ? rec.tool.trim()
      : typeof rec.slug === "string"
        ? rec.slug.trim()
        : "";
  if (!rawToolId || rawToolId.length > 160) return null;

  const embedId = typeof rec.embedId === "string" && rec.embedId.trim()
    ? rec.embedId.trim().slice(0, 120)
    : undefined;
  const title = coerceA2UIText(rec.title)?.trim().slice(0, 160) || undefined;
  const subtitle = coerceA2UIText(rec.subtitle)?.trim().slice(0, 240) || undefined;
  const projectId = typeof rec.projectId === "string" && rec.projectId.trim()
    ? rec.projectId.trim().slice(0, 120)
    : undefined;
  const summary = coerceA2UIText(rec.summary)?.trim().slice(0, 600) || undefined;

  const rawInput = rec.input ?? rec.initialInput ?? rec.args;
  const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
    ? (rawInput as Record<string, unknown>)
    : undefined;

  let height: number | undefined;
  if (typeof rec.height === "number" && Number.isFinite(rec.height)) {
    height = Math.max(180, Math.min(640, Math.round(rec.height)));
  }

  return {
    toolId: rawToolId,
    ...(embedId ? { embedId } : {}),
    ...(title ? { title } : {}),
    ...(subtitle ? { subtitle } : {}),
    ...(projectId ? { projectId } : {}),
    ...(input ? { input } : {}),
    ...(summary ? { summary } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

/**
 * Parse an inline ```a2ui / ```keyline-a2ui / ```keyline-tool JSON block that represents
 * an interactive A2UI Tool mini-window embed (e.g. `{"type":"Tool","toolId":"keyline.json-viewer",...}`).
 */
export function parseInlineA2UIToolEmbed(source: string): A2UIToolEmbedSpec | null {
  const trimmed = source.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const rawType = typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";
  if (rawType) {
    if (!TOOL_EMBED_TYPE_NAMES.has(rawType)) return null;
    return normalizeToolEmbedObject(obj);
  }
  if (
    typeof obj.toolId === "string"
    && obj.toolId.trim().length > 0
    && obj.messages === undefined
    && obj.components === undefined
    && obj.root === undefined
  ) {
    return normalizeToolEmbedObject(obj);
  }
  return null;
}

/**
 * Format a compact single-line ```a2ui fenced block for embedding a Keyline A2UI tool mini-window
 * directly in an agent reply.
 */
export function formatInlineA2UIToolEmbedSnippet(spec: A2UIToolEmbedSpec): string {
  const payload: Record<string, unknown> = {
    type: "Tool",
    toolId: spec.toolId,
    ...(spec.embedId ? { embedId: spec.embedId } : {}),
    ...(spec.title ? { title: spec.title } : {}),
    ...(spec.subtitle ? { subtitle: spec.subtitle } : {}),
    ...(spec.projectId ? { projectId: spec.projectId } : {}),
    ...(spec.input && !spec.embedId ? { input: spec.input } : {}),
    ...(spec.summary ? { summary: spec.summary } : {}),
    ...(spec.height !== undefined ? { height: spec.height } : {}),
  };
  return `\`\`\`a2ui\n${JSON.stringify(payload)}\n\`\`\``;
}

const READ_ONLY_INLINE_A2UI_ACTIONS = new Set([
  "open_link",
  "open_url",
  "open",
  "copy",
  "copy_text",
  "open_overview",
  "open_ledger",
  "toast",
]);

const CLOSE_MATTER_INLINE_A2UI_ACTIONS = new Set([
  "close_matter",
  "mark_complete",
  "complete_matter",
]);

const WAIT_MATTER_INLINE_A2UI_ACTIONS = new Set([
  "wait_matter",
  "shelve_matter",
  "snooze_matter",
  "defer_matter",
]);

const NEW_TASK_INLINE_A2UI_ACTIONS = new Set([
  "new_task",
  "open_new_task",
  "split_matter",
  "new_matter",
  "create_task",
  "fork_matter",
]);

const PREFILL_INLINE_A2UI_ACTIONS = new Set([
  "prefill_prompt",
  "prefill",
]);

const SEND_INLINE_A2UI_ACTIONS = new Set([
  "send_prompt",
  "followup",
  "submit",
  "reply",
  "send",
]);

const LINK_INLINE_A2UI_ACTIONS = new Set([
  "open_link",
  "open_url",
  "open",
]);

const COPY_INLINE_A2UI_ACTIONS = new Set([
  "copy",
  "copy_text",
]);

const OVERVIEW_INLINE_A2UI_ACTIONS = new Set([
  "open_overview",
  "open_ledger",
]);

export type A2UIInlineActionKind = "prefill" | "send" | "link" | "copy" | "close" | "wait" | "new_task" | "overview" | "other";

export function isReadOnlyInlineA2UIAction(actionName: string): boolean {
  return READ_ONLY_INLINE_A2UI_ACTIONS.has(actionName.trim().toLowerCase());
}

export function isCloseMatterA2UIAction(actionName: string): boolean {
  return CLOSE_MATTER_INLINE_A2UI_ACTIONS.has(actionName.trim().toLowerCase());
}

export function isWaitMatterA2UIAction(actionName: string): boolean {
  return WAIT_MATTER_INLINE_A2UI_ACTIONS.has(actionName.trim().toLowerCase());
}

export function isNewTaskA2UIAction(actionName: string): boolean {
  return NEW_TASK_INLINE_A2UI_ACTIONS.has(actionName.trim().toLowerCase());
}

export function classifyInlineA2UIAction(actionName: string): A2UIInlineActionKind {
  const normalized = actionName.trim().toLowerCase();
  if (PREFILL_INLINE_A2UI_ACTIONS.has(normalized)) return "prefill";
  if (SEND_INLINE_A2UI_ACTIONS.has(normalized)) return "send";
  if (LINK_INLINE_A2UI_ACTIONS.has(normalized)) return "link";
  if (COPY_INLINE_A2UI_ACTIONS.has(normalized)) return "copy";
  if (CLOSE_MATTER_INLINE_A2UI_ACTIONS.has(normalized)) return "close";
  if (WAIT_MATTER_INLINE_A2UI_ACTIONS.has(normalized)) return "wait";
  if (NEW_TASK_INLINE_A2UI_ACTIONS.has(normalized)) return "new_task";
  if (OVERVIEW_INLINE_A2UI_ACTIONS.has(normalized)) return "overview";
  return "other";
}

export function formatA2UIActionPreview(
  raw: string,
  options?: { maxLines?: number; maxChars?: number },
): string {
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return "";
  const maxLines = Math.max(1, options?.maxLines ?? 4);
  const maxChars = Math.max(24, options?.maxChars ?? 180);
  const allLines = normalized.split("\n");
  const clippedLines = allLines.slice(0, maxLines);
  let text = clippedLines.join("\n").trimEnd();
  const hasOmittedLines = allLines.length > maxLines;
  let charTruncated = false;
  if (text.length > maxChars) {
    text = text.slice(0, maxChars - 1).trimEnd();
    charTruncated = true;
  }
  if (!hasOmittedLines && !charTruncated) return text;
  if (charTruncated) return `${text}…`;
  return `${text}\n…（共 ${allLines.length} 行）`;
}

export function isMutatingInlineA2UIAction(actionName: string): boolean {
  return !isReadOnlyInlineA2UIAction(actionName);
}

const SAFE_A2UI_HREF_RE = /^(?:https?:\/\/|keyline:\/\/)/i;

export function isSafeA2UIHref(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4_096) return undefined;
  if (!SAFE_A2UI_HREF_RE.test(trimmed)) return undefined;
  return trimmed;
}

const KNOWN_A2UI_TYPES = new Set<A2UIComponentProps["type"]>(A2UI_COMPONENT_TYPES);

function extractNewTaskContext(source: Record<string, unknown>): Record<string, A2UIValue<unknown>> {
  const ctx: Record<string, A2UIValue<unknown>> = {};
  const rawText = typeof source.text === "string"
    ? source.text
    : typeof source.brief === "string"
      ? source.brief
      : typeof source.prompt === "string"
        ? source.prompt
        : undefined;
  if (rawText !== undefined && rawText.trim()) {
    ctx.text = rawText.replace(/\r\n?/g, "\n").trim();
  }
  if (typeof source.title === "string" && source.title.trim()) {
    ctx.title = source.title.replace(/\s+/g, " ").trim().slice(0, 120);
  }
  if (typeof source.projectId === "string" && source.projectId.trim()) {
    ctx.projectId = source.projectId.trim().slice(0, 120);
  }
  if (typeof source.agentId === "string" && source.agentId.trim()) {
    ctx.agentId = source.agentId.trim().slice(0, 120);
  } else if (typeof source.ownerAgentId === "string" && source.ownerAgentId.trim()) {
    ctx.agentId = source.ownerAgentId.trim().slice(0, 120);
  }
  if (typeof source.reason === "string" && source.reason.trim()) {
    ctx.reason = source.reason.replace(/\s+/g, " ").trim().slice(0, 200);
  }
  if (source.carryAttachments === false) {
    ctx.carryAttachments = false;
  } else if (source.carryAttachments === true) {
    ctx.carryAttachments = true;
  }
  if (source.closeCurrent === true || source.closeMatter === true) {
    ctx.closeCurrent = true;
  }
  const waitCurrent = source.waitCurrent ?? source.waitMatter ?? source.shelveCurrent;
  if (waitCurrent === true) {
    ctx.waitCurrent = true;
  } else if (typeof waitCurrent === "string" && waitCurrent.trim()) {
    ctx.waitCurrent = waitCurrent.replace(/\s+/g, " ").trim().slice(0, 160);
  }
  return ctx;
}

function normalizeInlineActionSpec(obj: Record<string, unknown>): A2UIActionSpec | undefined {
  const rawAction = obj.action;
  if (rawAction && typeof rawAction === "object" && !Array.isArray(rawAction)) {
    const rec = rawAction as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (name) {
      const ctx = rec.context && typeof rec.context === "object" && !Array.isArray(rec.context)
        ? (rec.context as Record<string, A2UIValue<unknown>>)
        : undefined;
      return ctx ? { name, context: ctx } : { name };
    }
  }
  if (typeof rawAction === "string" && rawAction.trim()) {
    const actionName = rawAction.trim();
    const ctx: Record<string, A2UIValue<unknown>> = {};
    if (obj.context && typeof obj.context === "object" && !Array.isArray(obj.context)) {
      Object.assign(ctx, obj.context);
    }
    if (isNewTaskA2UIAction(actionName)) {
      Object.assign(ctx, extractNewTaskContext(obj));
    } else {
      if (typeof obj.href === "string") ctx.href = obj.href;
      if (typeof obj.url === "string") ctx.url = obj.url;
      if (typeof obj.prompt === "string") ctx.prompt = obj.prompt;
      if (typeof obj.text === "string") ctx.text = obj.text;
      if (typeof obj.reason === "string" && obj.reason.trim()) ctx.reason = obj.reason.trim();
      if (typeof obj.note === "string" && obj.note.trim()) ctx.note = obj.note.trim();
    }
    return Object.keys(ctx).length > 0 ? { name: actionName, context: ctx } : { name: actionName };
  }
  const newTaskShorthand = obj.splitMatter ?? obj.newTask ?? obj.newMatter ?? obj.openNewTask;
  if (newTaskShorthand === true) {
    const ctx = extractNewTaskContext(obj);
    return Object.keys(ctx).length > 0 ? { name: "split_matter", context: ctx } : { name: "split_matter" };
  }
  if (typeof newTaskShorthand === "string" && newTaskShorthand.trim()) {
    const ctx = extractNewTaskContext(obj);
    ctx.text = newTaskShorthand.replace(/\r\n?/g, "\n").trim();
    return { name: "split_matter", context: ctx };
  }
  if (newTaskShorthand && typeof newTaskShorthand === "object" && !Array.isArray(newTaskShorthand)) {
    const ctx = {
      ...extractNewTaskContext(obj),
      ...extractNewTaskContext(newTaskShorthand as Record<string, unknown>),
    };
    return Object.keys(ctx).length > 0 ? { name: "split_matter", context: ctx } : { name: "split_matter" };
  }
  const href = isSafeA2UIHref(obj.href ?? obj.url);
  if (href) {
    return { name: "open_link", context: { href } };
  }
  if (typeof obj.prompt === "string" && obj.prompt.trim()) {
    return { name: "send_prompt", context: { prompt: obj.prompt.replace(/\r\n?/g, "\n").trim() } };
  }
  if (typeof obj.prefill === "string" && obj.prefill.trim()) {
    return { name: "prefill_prompt", context: { prompt: obj.prefill.replace(/\r\n?/g, "\n").trim() } };
  }
  if (typeof obj.copy === "string" && obj.copy.trim()) {
    return { name: "copy_text", context: { text: obj.copy } };
  }
  if (obj.closeMatter === true) {
    return { name: "close_matter" };
  }
  const waitShorthand = obj.waitMatter ?? obj.shelveMatter ?? obj.snoozeMatter;
  if (waitShorthand === true) {
    const reason = typeof obj.reason === "string" && obj.reason.trim()
      ? obj.reason.trim()
      : (typeof obj.note === "string" && obj.note.trim() ? obj.note.trim() : undefined);
    return reason ? { name: "wait_matter", context: { reason } } : { name: "wait_matter" };
  }
  if (typeof waitShorthand === "string" && waitShorthand.trim()) {
    return { name: "wait_matter", context: { reason: waitShorthand.trim() } };
  }
  if (waitShorthand && typeof waitShorthand === "object" && !Array.isArray(waitShorthand)) {
    const rec = waitShorthand as Record<string, unknown>;
    const reason = typeof rec.reason === "string" && rec.reason.trim()
      ? rec.reason.trim()
      : (typeof rec.note === "string" && rec.note.trim() ? rec.note.trim() : undefined);
    return reason ? { name: "wait_matter", context: { reason } } : { name: "wait_matter" };
  }
  return undefined;
}

const INLINE_A2UI_TYPE_ALIASES: Record<string, A2UIComponentProps["type"]> = {
  details: "Collapsible",
  disclosure: "Collapsible",
  accordion: "Collapsible",
  collapsible: "Collapsible",
  grid: "Grid",
  drawer: "Drawer",
  sheet: "Drawer",
  checkboxgroup: "CheckboxGroup",
  radiogroup: "RadioGroup",
  slider: "Slider",
  tool: "ToolEmbed",
  toolwindow: "ToolEmbed",
  toolpanel: "ToolEmbed",
  toolembed: "ToolEmbed",
  microtool: "ToolEmbed",
};

function canonicalizeInlineA2UIType(raw: unknown): A2UIComponentProps["type"] | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (KNOWN_A2UI_TYPES.has(trimmed as A2UIComponentProps["type"])) {
    return trimmed as A2UIComponentProps["type"];
  }
  return INLINE_A2UI_TYPE_ALIASES[trimmed.toLowerCase()] ?? null;
}

export function normalizeA2UITone(raw: unknown): A2UITone | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "ok" || v === "success" || v === "ready" || v === "green") return "ok";
  if (v === "warn" || v === "warning" || v === "amber" || v === "orange") return "warn";
  if (v === "danger" || v === "error" || v === "red" || v === "destructive") return "danger";
  if (v === "accent" || v === "info" || v === "blue" || v === "primary") return "accent";
  if (v === "neutral" || v === "muted" || v === "default") return "neutral";
  return undefined;
}

export function normalizeA2UICalloutTone(raw: unknown): "info" | "ok" | "warn" | "danger" {
  const normalized = normalizeA2UITone(raw);
  if (normalized === "ok" || normalized === "warn" || normalized === "danger") {
    return normalized;
  }
  return "info";
}

export function normalizeA2UIKeyValueLayout(raw: unknown): A2UIKeyValueLayout | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "list" || v === "rows" || v === "row" || v === "stack" || v === "vertical" || v === "status") {
    return "list";
  }
  if (v === "grid" || v === "cards" || v === "tiles") {
    return "grid";
  }
  if (v === "inline") {
    return "inline";
  }
  return undefined;
}

/**
 * Resolve the effective visual layout for a KeyValue block.
 * In inline chat replies, full-width status rows (`list`) hold much more text per line than narrow
 * multi-column tiles (`grid`), preventing cramped wrapping whenever items carry explanatory notes,
 * descriptive labels/statuses, or ≥4 entries. Standalone micro-tools keep explicit `grid` untouched.
 */
export function resolveEffectiveKeyValueLayout(
  layout: A2UIKeyValueLayout | undefined,
  items: readonly A2UIKeyValueItem[],
  options?: { inline?: boolean },
): A2UIKeyValueLayout {
  const requested = layout ?? "inline";
  if (requested === "list" || requested === "inline") return requested;
  if (!options?.inline || items.length === 0) return "grid";
  if (items.length > 3) return "list";
  const hasVerboseEntry = items.some((item) => {
    const label = coerceA2UIText(item.label)?.trim() ?? "";
    const value = coerceA2UIText(item.value)?.trim() ?? "";
    const note = coerceA2UIText(item.note)?.trim() ?? "";
    return note.length > 0 || label.length > 12 || value.length > 10;
  });
  return hasVerboseEntry ? "list" : "grid";
}

/**
 * Estimate horizontal display width in half-width character units
 * (ASCII ≈ 1, CJK / fullwidth punctuation / emoji ≈ 2).
 */
export function estimateA2UITextVisualWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x1100 && code <= 0x115f)
      || (code >= 0x2e80 && code <= 0xa4cf)
      || (code >= 0xac00 && code <= 0xd7a3)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xfe10 && code <= 0xfe6f)
      || (code >= 0xff00 && code <= 0xff60)
      || (code >= 0xffe0 && code <= 0xffe6)
      || code >= 0x1f300
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

/**
 * Decide list-wide row density and semantic value styling for `KeyValue(layout: "list")`.
 *
 * - Keeps concise status rows (`label` + short `note` + short status `value`) on a single crisp line (`compact`).
 * - Promotes the list to a two-tier `stacked` layout (header line `label` + `value`, full-width `note` below,
 *   with automatic flex wrapping when `label` + `value` exceed one line) whenever any row carries verbose copy,
 *   preventing horizontal squeezing across all three fields.
 * - Keeps semantic `value` styling consistent across sibling rows in the same list (`pill` for short status badges,
 *   soft wrapping `tag` for medium phrases, `plain` for multi-line or paragraph-length values).
 */
export function resolveKeyValueListPresentation(
  items: readonly A2UIKeyValueItem[],
): A2UIKeyValueListPresentation {
  let hasNote = false;
  let shouldStack = false;
  let hasTonedValue = false;
  let maxTonedValueWidth = 0;
  let hasMultilineTonedValue = false;

  for (const item of items) {
    const label = (coerceA2UIText(item.label) ?? "").trim();
    const rawVal = item.value as unknown;
    const valObj = rawVal && typeof rawVal === "object" && !Array.isArray(rawVal)
      ? (rawVal as Record<string, unknown>)
      : null;
    const value = (coerceA2UIText(rawVal) ?? "").trim();
    const tone = normalizeA2UITone(item.tone ?? valObj?.tone ?? valObj?.status);
    const note = (coerceA2UIText(item.note) ?? "").trim();

    const labelWidth = estimateA2UITextVisualWidth(label);
    const valueWidth = estimateA2UITextVisualWidth(value);
    const noteWidth = estimateA2UITextVisualWidth(note);

    if (note.length > 0) {
      hasNote = true;
    }

    const hasNewline = label.includes("\n") || value.includes("\n") || note.includes("\n");
    if (tone && tone !== "neutral" && value.length > 0) {
      hasTonedValue = true;
      if (valueWidth > maxTonedValueWidth) maxTonedValueWidth = valueWidth;
      if (value.includes("\n")) hasMultilineTonedValue = true;
    }

    if (hasNewline) {
      shouldStack = true;
    } else if (note.length > 0) {
      if (
        labelWidth > 24
        || valueWidth > 20
        || noteWidth > 42
        || labelWidth + noteWidth + valueWidth > 68
      ) {
        shouldStack = true;
      }
    } else if (labelWidth > 28 || valueWidth > 28 || labelWidth + valueWidth > 56) {
      shouldStack = true;
    }
  }

  let valueStyle: A2UIKeyValueListValueStyle = "plain";
  if (hasTonedValue && !hasMultilineTonedValue) {
    if (maxTonedValueWidth <= 20) {
      valueStyle = "pill";
    } else if (maxTonedValueWidth <= 64) {
      valueStyle = "tag";
    }
  }

  const density: A2UIKeyValueListDensity = shouldStack || !hasNote ? "stacked" : "compact";
  return { density, valueStyle };
}

const TEXT_CARRIER_KEYS = [
  "label",
  "text",
  "value",
  "title",
  "name",
  "content",
  "message",
  "summary",
  "description",
  "detail",
] as const;

/**
 * Safely extract plain text from an untrusted/LLM-authored A2UI value so plain objects
 * (e.g. `{ label, tone }`) or arrays never reach React JSX children (React error #31)
 * or stringify to `[object Object]`.
 */
export function coerceA2UIText(raw: unknown, depth = 0): string | undefined {
  if (raw === undefined || raw === null || depth > 4) return undefined;
  if (typeof raw === "string") return raw;
  if (typeof raw === "number") return Number.isFinite(raw) ? String(raw) : undefined;
  if (typeof raw === "boolean") return String(raw);
  if (Array.isArray(raw)) {
    const parts = raw
      .map((entry) => coerceA2UIText(entry, depth + 1)?.trim())
      .filter((part): part is string => Boolean(part));
    return parts.length > 0 ? parts.join(" · ") : undefined;
  }
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    let emptyFallback: string | undefined;
    for (const key of TEXT_CARRIER_KEYS) {
      if (obj[key] !== undefined && obj[key] !== null) {
        const extracted = coerceA2UIText(obj[key], depth + 1);
        if (extracted !== undefined) {
          if (extracted.trim().length > 0) return extracted;
          if (emptyFallback === undefined) emptyFallback = extracted;
        }
      }
    }
    return emptyFallback;
  }
  return undefined;
}

/**
 * Normalize either a plain badge string or an embedded badge object (`{ label, tone }`,
 * `{ text, status }`, `{ type: "Badge", label, tone }`, etc.) together with an optional
 * sibling tone field.
 */
export function coerceA2UIBadge(
  rawBadge: unknown,
  rawTone?: unknown,
): { label?: string; tone?: A2UITone } {
  let label: string | undefined;
  let embeddedTone: A2UITone | undefined;
  if (rawBadge && typeof rawBadge === "object" && !Array.isArray(rawBadge)) {
    const obj = rawBadge as Record<string, unknown>;
    label = coerceA2UIText(obj.label ?? obj.text ?? obj.value ?? obj.title ?? obj.name)?.trim() || undefined;
    embeddedTone = normalizeA2UITone(obj.tone ?? obj.status ?? obj.color ?? obj.variant);
  } else {
    label = coerceA2UIText(rawBadge)?.trim() || undefined;
  }
  const tone = normalizeA2UITone(rawTone) ?? embeddedTone;
  return {
    ...(label ? { label } : {}),
    ...(tone ? { tone } : {}),
  };
}

function normalizeButtonVariant(raw: unknown): "filled" | "capsule" | "glass" | "text" {
  if (raw === "filled" || raw === "capsule" || raw === "glass" || raw === "text") return raw;
  if (raw === "primary") return "filled";
  if (raw === "secondary" || raw === "default" || raw === "outline") return "glass";
  if (raw === "ghost" || raw === "link") return "text";
  return "glass";
}

function normalizeStringIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((cid): cid is string => typeof cid === "string" && cid.trim().length > 0);
}

function normalizeOptionalTextField(obj: Record<string, unknown>, key: string): void {
  const val = obj[key];
  if (val === undefined || isPathBinding(val)) return;
  const text = coerceA2UIText(val);
  if (text !== undefined && text.length > 0) {
    obj[key] = text;
  } else {
    delete obj[key];
  }
}

function normalizeBadgeAndToneFields(
  obj: Record<string, unknown>,
  badgeKey: string,
  toneKey: string,
  extraToneKey?: string,
): void {
  const rawBadge = obj[badgeKey];
  const rawTone = obj[toneKey];
  const extraTone = extraToneKey ? obj[extraToneKey] : undefined;
  const toneSource = rawTone !== undefined ? rawTone : extraTone;

  if (rawBadge !== undefined && !isPathBinding(rawBadge)) {
    const parsed = coerceA2UIBadge(rawBadge, isPathBinding(toneSource) ? undefined : toneSource);
    if (parsed.label) {
      obj[badgeKey] = parsed.label;
    } else {
      delete obj[badgeKey];
    }
    if (!isPathBinding(rawTone)) {
      if (parsed.tone) {
        obj[toneKey] = parsed.tone;
      } else if (rawTone !== undefined) {
        delete obj[toneKey];
      }
    }
  } else if (!isPathBinding(rawTone) && toneSource !== undefined) {
    const normalizedTone = normalizeA2UITone(toneSource);
    if (normalizedTone) {
      obj[toneKey] = normalizedTone;
    } else if (rawTone !== undefined) {
      delete obj[toneKey];
    }
  }

  if (extraToneKey) {
    delete obj[extraToneKey];
  }
}

function normalizeOptionsList(raw: unknown): A2UIOption[] {
  if (!Array.isArray(raw)) return [];
  const options: A2UIOption[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim()) {
      options.push({ value: entry.trim(), label: entry.trim() });
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const opt = entry as Record<string, unknown>;
    const value = coerceA2UIText(opt.value ?? opt.id ?? opt.label)?.trim();
    const label = coerceA2UIText(opt.label ?? opt.title ?? opt.value)?.trim();
    if (!value || !label) continue;
    options.push({
      value,
      label,
      ...(typeof opt.count === "number" && Number.isFinite(opt.count) ? { count: opt.count } : {}),
    });
  }
  return options;
}

function normalizeTimelineStatus(raw: unknown): A2UITimelineItem["status"] | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "pending" || v === "todo" || v === "queued") return "pending";
  if (v === "running" || v === "active" || v === "in_progress") return "running";
  if (v === "ok" || v === "success" || v === "done" || v === "ready") return "ok";
  if (v === "warn" || v === "warning") return "warn";
  if (v === "danger" || v === "error" || v === "failed") return "danger";
  return undefined;
}

function normalizeInlineLeafFields(rec: Record<string, unknown>, id: string): A2UIComponent | null {
  const type = canonicalizeInlineA2UIType(rec.type);
  if (!type) {
    return null;
  }
  const next: Record<string, unknown> = { ...rec, id, type };

  switch (type) {
    case "Column":
      next.children = normalizeStringIdList(next.children);
      break;
    case "Row":
      next.children = normalizeStringIdList(next.children);
      if (next.wrap === undefined) next.wrap = true;
      break;
    case "Grid":
      next.children = normalizeStringIdList(next.children);
      break;
    case "Drawer":
      next.children = normalizeStringIdList(next.children);
      if (next.footerIds !== undefined) next.footerIds = normalizeStringIdList(next.footerIds);
      normalizeOptionalTextField(next, "title");
      normalizeOptionalTextField(next, "subtitle");
      break;
    case "SplitPane":
      if (typeof next.leftId !== "string" || !next.leftId.trim() || typeof next.rightId !== "string" || !next.rightId.trim()) {
        return null;
      }
      break;
    case "Toolbar":
      if (next.leftIds !== undefined) next.leftIds = normalizeStringIdList(next.leftIds);
      if (next.centerIds !== undefined) next.centerIds = normalizeStringIdList(next.centerIds);
      if (next.rightIds !== undefined) next.rightIds = normalizeStringIdList(next.rightIds);
      break;
    case "Card":
      next.children = normalizeStringIdList(next.children);
      normalizeOptionalTextField(next, "title");
      normalizeOptionalTextField(next, "subtitle");
      normalizeBadgeAndToneFields(next, "badge", "badgeTone", "statusTone");
      break;
    case "Collapsible":
      if (next.title === undefined) {
        next.title = next.summary ?? next.label ?? "查看详情";
      }
      if (!isPathBinding(next.title)) {
        next.title = coerceA2UIText(next.title)?.trim() || "查看详情";
      }
      normalizeOptionalTextField(next, "subtitle");
      if (next.language === undefined && typeof next.lang === "string") {
        next.language = next.lang;
      }
      if (typeof next.language === "string") {
        const trimmedLang = next.language.trim().toLowerCase();
        if (trimmedLang) next.language = trimmedLang;
        else delete next.language;
      } else {
        delete next.language;
      }
      if (next.code !== undefined && !isPathBinding(next.code) && typeof next.code !== "string") {
        next.code = typeof next.code === "object" && next.code !== null
          ? JSON.stringify(next.code, null, 2)
          : String(next.code);
      }
      if (next.content === undefined) {
        if (next.markdown !== undefined) next.content = next.markdown;
        else if (next.text !== undefined) next.content = next.text;
        else if (next.body !== undefined) next.content = next.body;
      }
      normalizeOptionalTextField(next, "content");
      if (next.defaultOpen === undefined && typeof next.open === "boolean") {
        next.defaultOpen = next.open;
      }
      normalizeBadgeAndToneFields(next, "badge", "badgeTone", "statusTone");
      if (Array.isArray(next.children)) {
        next.children = normalizeStringIdList(next.children);
      } else {
        delete next.children;
      }
      delete next.summary;
      delete next.label;
      delete next.markdown;
      delete next.text;
      delete next.body;
      delete next.lang;
      delete next.open;
      break;
    case "Text":
      if (next.text === undefined) {
        next.text = next.content ?? next.value ?? "";
      }
      if (!isPathBinding(next.text)) {
        next.text = coerceA2UIText(next.text) ?? "";
      }
      break;
    case "Badge":
      if (next.label === undefined) {
        next.label = next.text ?? next.value ?? "";
      }
      normalizeBadgeAndToneFields(next, "label", "tone", "status");
      if (next.label === undefined) next.label = "";
      break;
    case "Callout":
      if (next.message === undefined) {
        next.message = next.text ?? next.body ?? "";
      }
      if (!isPathBinding(next.message)) {
        next.message = coerceA2UIText(next.message) ?? "";
      }
      normalizeOptionalTextField(next, "title");
      normalizeOptionalTextField(next, "actionLabel");
      if (next.tone === undefined) {
        next.tone = "info";
      } else if (!isPathBinding(next.tone)) {
        next.tone = normalizeA2UICalloutTone(next.tone);
      }
      if (
        next.action !== undefined
        || next.href !== undefined
        || next.url !== undefined
        || next.prompt !== undefined
        || next.prefill !== undefined
        || next.closeMatter !== undefined
        || next.waitMatter !== undefined
        || next.shelveMatter !== undefined
        || next.snoozeMatter !== undefined
        || next.splitMatter !== undefined
        || next.newTask !== undefined
        || next.newMatter !== undefined
        || next.openNewTask !== undefined
      ) {
        const spec = normalizeInlineActionSpec(next);
        if (spec) next.action = spec;
      }
      break;
    case "EmptyState":
      if (!isPathBinding(next.title)) {
        next.title = coerceA2UIText(next.title) ?? "";
      }
      normalizeOptionalTextField(next, "description");
      normalizeOptionalTextField(next, "actionLabel");
      if (
        next.action !== undefined
        || next.href !== undefined
        || next.url !== undefined
        || next.prompt !== undefined
        || next.prefill !== undefined
        || next.closeMatter !== undefined
        || next.waitMatter !== undefined
        || next.shelveMatter !== undefined
        || next.snoozeMatter !== undefined
        || next.splitMatter !== undefined
        || next.newTask !== undefined
        || next.newMatter !== undefined
        || next.openNewTask !== undefined
      ) {
        const spec = normalizeInlineActionSpec(next);
        if (spec) next.action = spec;
      }
      break;
    case "Button": {
      const hasNewTaskHint = (
        next.splitMatter !== undefined
        || next.newTask !== undefined
        || next.newMatter !== undefined
        || next.openNewTask !== undefined
        || (typeof next.action === "string" && isNewTaskA2UIAction(next.action))
        || (next.action && typeof next.action === "object" && !Array.isArray(next.action)
          && typeof (next.action as Record<string, unknown>).name === "string"
          && isNewTaskA2UIAction(String((next.action as Record<string, unknown>).name)))
      );
      if (next.label === undefined) {
        next.label = hasNewTaskHint ? "" : (next.text ?? "");
      }
      if (!isPathBinding(next.label)) {
        next.label = coerceA2UIText(next.label) ?? "";
      }
      next.variant = normalizeButtonVariant(next.variant);
      const spec = normalizeInlineActionSpec(next);
      if (!spec) return null;
      if (isCloseMatterA2UIAction(spec.name) && (!next.label || (typeof next.label === "string" && !next.label.trim()))) {
        next.label = "确认完成";
      } else if (isWaitMatterA2UIAction(spec.name) && (!next.label || (typeof next.label === "string" && !next.label.trim()))) {
        next.label = "先搁置";
      } else if (isNewTaskA2UIAction(spec.name) && (!next.label || (typeof next.label === "string" && !next.label.trim()))) {
        const ctx = spec.context ?? {};
        next.label = ctx.closeCurrent === true
          ? "结案并开新任务"
          : ctx.waitCurrent
            ? "搁置并开新任务"
            : "移到新任务处理";
      }
      next.action = spec;
      delete next.href;
      delete next.url;
      delete next.prompt;
      delete next.prefill;
      delete next.copy;
      delete next.closeMatter;
      delete next.waitMatter;
      delete next.shelveMatter;
      delete next.snoozeMatter;
      delete next.splitMatter;
      delete next.newTask;
      delete next.newMatter;
      delete next.openNewTask;
      delete next.brief;
      delete next.projectId;
      delete next.agentId;
      delete next.ownerAgentId;
      delete next.carryAttachments;
      delete next.closeCurrent;
      delete next.waitCurrent;
      delete next.shelveCurrent;
      delete next.reason;
      if (hasNewTaskHint) {
        delete next.text;
        delete next.title;
      }
      break;
    }
    case "Timeline":
      if (!Array.isArray(next.items) && !isPathBinding(next.items)) {
        next.items = [];
      } else if (Array.isArray(next.items)) {
        next.items = next.items
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
          .map((item, idx) => {
            const title = coerceA2UIText(item.title ?? item.label) ?? "";
            const detail = coerceA2UIText(item.detail ?? item.description)?.trim() || undefined;
            const time = coerceA2UIText(item.time ?? item.timestamp)?.trim() || undefined;
            const status = normalizeTimelineStatus(item.status ?? item.tone);
            return {
              id: typeof item.id === "string" && item.id.trim() ? item.id : `${id}-tl-${idx}`,
              title,
              ...(detail ? { detail } : {}),
              ...(time ? { time } : {}),
              ...(status ? { status } : {}),
            };
          });
      }
      normalizeOptionalTextField(next, "emptyText");
      break;
    case "List":
      if (!Array.isArray(next.items) && !isPathBinding(next.items)) {
        next.items = [];
      } else if (Array.isArray(next.items)) {
        next.items = next.items
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
          .map((item, idx) => {
            const title = coerceA2UIText(item.title ?? item.label) ?? "";
            const subtitle = coerceA2UIText(item.subtitle ?? item.description)?.trim() || undefined;
            const meta = coerceA2UIText(item.meta)?.trim() || undefined;
            const badge = coerceA2UIBadge(item.badge, item.badgeTone ?? item.statusTone);
            return {
              ...item,
              id: typeof item.id === "string" && item.id.trim() ? item.id : `${id}-li-${idx}`,
              title,
              ...(subtitle ? { subtitle } : { subtitle: undefined }),
              ...(meta ? { meta } : { meta: undefined }),
              ...(badge.label ? { badge: badge.label } : { badge: undefined }),
              ...(badge.tone ? { badgeTone: badge.tone } : { badgeTone: undefined }),
            };
          });
      }
      normalizeOptionalTextField(next, "emptyTitle");
      normalizeOptionalTextField(next, "emptyDescription");
      break;
    case "Table":
      if (!isPathBinding(next.columns)) {
        if (Array.isArray(next.columns)) {
          next.columns = next.columns
            .map((col) => {
              if (typeof col === "string") return { key: col, label: col };
              if (col && typeof col === "object" && !Array.isArray(col)) {
                const c = col as Record<string, unknown>;
                const key = typeof c.key === "string" ? c.key : "";
                if (!key) return null;
                return { ...c, key, label: coerceA2UIText(c.label) ?? key };
              }
              return null;
            })
            .filter(Boolean);
        } else {
          next.columns = [];
        }
      }
      if (!Array.isArray(next.rows) && !isPathBinding(next.rows)) {
        next.rows = [];
      }
      normalizeOptionalTextField(next, "emptyText");
      normalizeOptionalTextField(next, "searchPlaceholder");
      break;
    case "KeyValue":
      normalizeOptionalTextField(next, "title");
      normalizeOptionalTextField(next, "subtitle");
      if (next.layout !== undefined) {
        const normalizedLayout = normalizeA2UIKeyValueLayout(next.layout);
        if (normalizedLayout) next.layout = normalizedLayout;
        else delete next.layout;
      }
      if (next.items === undefined && next.rows !== undefined) {
        next.items = next.rows;
      }
      delete next.rows;
      if (!Array.isArray(next.items) && !isPathBinding(next.items)) {
        next.items = [];
      } else if (Array.isArray(next.items)) {
        next.items = next.items
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
          .map((item) => {
            const label = coerceA2UIText(item.label ?? item.key ?? item.title) ?? "";
            const rawVal = item.value ?? item.text ?? "";
            const valObj = rawVal && typeof rawVal === "object" && !Array.isArray(rawVal)
              ? (rawVal as Record<string, unknown>)
              : null;
            const value = coerceA2UIText(rawVal) ?? "";
            const tone = normalizeA2UITone(item.tone ?? item.status ?? valObj?.tone ?? valObj?.status);
            const note = coerceA2UIText(item.note ?? item.detail)?.trim() || undefined;
            return {
              label,
              value,
              ...(item.mono === true ? { mono: true } : {}),
              ...(tone ? { tone } : {}),
              ...(note ? { note } : {}),
            };
          })
          .filter((item) => item.label || item.value);
      }
      break;
    case "Tabs":
      if (!isPathBinding(next.options)) {
        next.options = normalizeOptionsList(next.options);
      }
      break;
    case "Select":
      if (!isPathBinding(next.options)) {
        next.options = normalizeOptionsList(next.options);
      }
      normalizeOptionalTextField(next, "label");
      normalizeOptionalTextField(next, "error");
      break;
    case "Switch":
      normalizeOptionalTextField(next, "label");
      normalizeOptionalTextField(next, "error");
      break;
    case "CheckboxGroup":
    case "RadioGroup":
      if (!isPathBinding(next.options)) {
        next.options = normalizeOptionsList(next.options);
      }
      normalizeOptionalTextField(next, "label");
      normalizeOptionalTextField(next, "error");
      break;
    case "Slider":
      normalizeOptionalTextField(next, "label");
      normalizeOptionalTextField(next, "error");
      normalizeOptionalTextField(next, "unit");
      break;
    case "TextField":
      normalizeOptionalTextField(next, "label");
      normalizeOptionalTextField(next, "placeholder");
      normalizeOptionalTextField(next, "error");
      break;
    case "TextArea":
      normalizeOptionalTextField(next, "label");
      normalizeOptionalTextField(next, "meta");
      normalizeOptionalTextField(next, "placeholder");
      normalizeOptionalTextField(next, "error");
      break;
    case "CodeBlock":
      if (next.code !== undefined && !isPathBinding(next.code) && typeof next.code !== "string") {
        next.code = typeof next.code === "object" && next.code !== null
          ? JSON.stringify(next.code, null, 2)
          : String(next.code);
      }
      if (next.language === undefined && typeof next.lang === "string") {
        next.language = next.lang;
      }
      if (typeof next.language === "string") {
        const trimmedLang = next.language.trim().toLowerCase();
        if (trimmedLang) next.language = trimmedLang;
        else delete next.language;
      } else {
        delete next.language;
      }
      delete next.lang;
      normalizeOptionalTextField(next, "title");
      normalizeOptionalTextField(next, "meta");
      normalizeOptionalTextField(next, "emptyText");
      break;
    case "Markdown":
      if (next.content === undefined) {
        next.content = next.markdown ?? next.text ?? "";
      }
      if (!isPathBinding(next.content)) {
        next.content = coerceA2UIText(next.content) ?? "";
      }
      break;
    case "Progress":
      normalizeOptionalTextField(next, "label");
      normalizeOptionalTextField(next, "detail");
      if (next.tone !== undefined && !isPathBinding(next.tone)) {
        const normalizedTone = normalizeA2UITone(next.tone);
        if (normalizedTone) next.tone = normalizedTone;
        else delete next.tone;
      }
      break;
    case "ImageView":
      normalizeOptionalTextField(next, "caption");
      normalizeOptionalTextField(next, "alt");
      normalizeOptionalTextField(next, "emptyText");
      if (next.footerIds !== undefined) next.footerIds = normalizeStringIdList(next.footerIds);
      break;
    case "FileDrop":
      normalizeOptionalTextField(next, "label");
      normalizeOptionalTextField(next, "hint");
      normalizeOptionalTextField(next, "clearLabel");
      if (next.footerIds !== undefined) next.footerIds = normalizeStringIdList(next.footerIds);
      break;
    case "Chart":
      normalizeOptionalTextField(next, "title");
      break;
    case "ToolEmbed": {
      const normalizedEmbed = normalizeToolEmbedObject(next);
      if (!normalizedEmbed) return null;
      return { id, type: "ToolEmbed", ...normalizedEmbed } as A2UIComponent;
    }
    default:
      break;
  }

  return next as A2UIComponent;
}

const MAX_INLINE_TREE_DEPTH = 24;

function compileNestedTreeToComponents(
  rootNode: unknown,
): { rootId: string; components: A2UIComponent[] } | null {
  const components: A2UIComponent[] = [];
  const usedIds = new Set<string>();
  let seq = 0;

  const allocId = (preferred?: unknown): string => {
    if (typeof preferred === "string" && preferred.trim() && !usedIds.has(preferred.trim())) {
      const id = preferred.trim();
      usedIds.add(id);
      return id;
    }
    while (usedIds.has(`n${seq}`)) seq += 1;
    const id = `n${seq++}`;
    usedIds.add(id);
    return id;
  };

  const visit = (node: unknown, depth: number): string | null => {
    if (depth > MAX_INLINE_TREE_DEPTH || components.length >= MAX_COMPONENTS_PER_SURFACE) {
      return null;
    }
    if (typeof node === "string" && node.trim()) {
      return node.trim();
    }
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      return null;
    }
    const rec = { ...(node as Record<string, unknown>) };
    const canonicalType = canonicalizeInlineA2UIType(rec.type);
    if (!canonicalType) {
      return null;
    }
    rec.type = canonicalType;
    const id = allocId(rec.id);

    const resolveList = (raw: unknown): string[] => {
      if (!Array.isArray(raw)) return [];
      const ids: string[] = [];
      for (const child of raw) {
        const cid = visit(child, depth + 1);
        if (cid) ids.push(cid);
      }
      return ids;
    };

    if (canonicalType === "Column" || canonicalType === "Row" || canonicalType === "Grid" || canonicalType === "Card") {
      const childIds = resolveList(rec.children);
      // Ergonomic shorthand: allow `Card.actions` / `Card.buttons` array to compile directly into a trailing action Row
      if (canonicalType === "Card") {
        const rawActions = Array.isArray(rec.actions)
          ? rec.actions
          : (Array.isArray(rec.buttons) ? rec.buttons : null);
        if (rawActions && rawActions.length > 0) {
          const normalizedButtons = rawActions
            .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
            .map((item) => (item.type ? item : { type: "Button", ...item }));
          const actionRowId = visit({
            type: "Row",
            gap: "sm",
            wrap: true,
            children: normalizedButtons,
          }, depth + 1);
          if (actionRowId) childIds.push(actionRowId);
        }
        delete rec.actions;
        delete rec.buttons;
      }
      rec.children = childIds;
    } else if (canonicalType === "Collapsible") {
      if (rec.children !== undefined) {
        rec.children = resolveList(rec.children);
      }
    } else if (canonicalType === "SplitPane") {
      const leftId = visit(rec.left ?? rec.leftId, depth + 1);
      const rightId = visit(rec.right ?? rec.rightId, depth + 1);
      if (!leftId || !rightId) return null;
      rec.leftId = leftId;
      rec.rightId = rightId;
      delete rec.left;
      delete rec.right;
    } else if (canonicalType === "Toolbar") {
      if (rec.left !== undefined || rec.leftIds !== undefined) {
        rec.leftIds = resolveList(rec.left ?? rec.leftIds);
        delete rec.left;
      }
      if (rec.center !== undefined || rec.centerIds !== undefined) {
        rec.centerIds = resolveList(rec.center ?? rec.centerIds);
        delete rec.center;
      }
      if (rec.right !== undefined || rec.rightIds !== undefined) {
        rec.rightIds = resolveList(rec.right ?? rec.rightIds);
        delete rec.right;
      }
    } else if (canonicalType === "Drawer") {
      rec.children = resolveList(rec.children);
      if (rec.footer !== undefined || rec.footerIds !== undefined) {
        rec.footerIds = resolveList(rec.footer ?? rec.footerIds);
        delete rec.footer;
      }
    } else if (canonicalType === "ImageView" || canonicalType === "FileDrop") {
      if (rec.footer !== undefined || rec.footerIds !== undefined) {
        rec.footerIds = resolveList(rec.footer ?? rec.footerIds);
        delete rec.footer;
      }
    }

    const normalized = normalizeInlineLeafFields(rec, id);
    if (!normalized) return null;
    components.push(normalized);
    return id;
  };

  const rootId = visit(rootNode, 0);
  if (!rootId || components.length === 0) return null;
  return { rootId, components };
}

/**
 * Parse an inline ```a2ui (or ```keyline-a2ui) fenced JSON block from an Agent reply
 * into a canonical A2UISurfaceState ready for KeylineA2UIRenderer.
 *
 * Accepts:
 * 1. Standard A2UI messages (`{ messages: [...] }`)
 * 2. Flat surface shorthand (`{ surfaceId?, rootId?, components: [...], dataModel? }`)
 * 3. Nested component tree (`{ type: "Card", children: [...] }` or `{ root: { ... }, dataModel? }`)
 * 4. Array of nested components (`[{ type: "Callout", ... }, { type: "Row", ... }]`)
 */
export function parseInlineA2UIBlock(
  source: string,
  fallbackSurfaceId = "inline",
): A2UISurfaceState | null {
  const trimmed = source.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  // 4. Array of components -> wrap in vertical Column
  if (Array.isArray(parsed)) {
    const compiled = compileNestedTreeToComponents({
      type: "Column",
      gap: "sm",
      children: parsed,
    });
    if (!compiled) return null;
    const componentsMap: Record<string, A2UIComponent> = {};
    for (const c of compiled.components) componentsMap[c.id] = c;
    return {
      surfaceId: fallbackSurfaceId,
      rootId: compiled.rootId,
      layout: "compact",
      components: componentsMap,
      dataModel: {},
    };
  }

  const obj = parsed as Record<string, unknown>;
  const surfaceId = typeof obj.surfaceId === "string" && obj.surfaceId.trim()
    ? obj.surfaceId.trim()
    : fallbackSurfaceId;

  // 1 & 2. Standard A2UI messages or flat components array
  if (Array.isArray(obj.messages) || Array.isArray(obj.components)) {
    const response = normalizeA2UIResponse(obj, surfaceId);
    if (!response) return null;
    const rawState = applyA2UIMessages(null, response.messages);
    if (!rawState) return null;
    const cleanComponents: Record<string, A2UIComponent> = {};
    for (const [id, comp] of Object.entries(rawState.components)) {
      const normalized = normalizeInlineLeafFields(comp as unknown as Record<string, unknown>, id);
      if (normalized) cleanComponents[id] = normalized;
    }
    if (!cleanComponents[rawState.rootId]) return null;
    return {
      ...rawState,
      layout: rawState.layout ?? "compact",
      components: cleanComponents,
    };
  }

  // 3a. Wrapped nested tree: `{ root: { type: ... }, dataModel?, title?, layout? }`
  if (obj.root && typeof obj.root === "object" && !Array.isArray(obj.root)) {
    const compiled = compileNestedTreeToComponents(obj.root);
    if (!compiled) return null;
    const componentsMap: Record<string, A2UIComponent> = {};
    for (const c of compiled.components) componentsMap[c.id] = c;
    const dataModel = obj.dataModel && typeof obj.dataModel === "object" && !Array.isArray(obj.dataModel)
      ? { ...(obj.dataModel as Record<string, unknown>) }
      : {};
    return {
      surfaceId,
      rootId: compiled.rootId,
      ...(typeof obj.title === "string" ? { title: obj.title } : {}),
      layout: obj.layout === "panel" || obj.layout === "compact" || obj.layout === "split"
        ? obj.layout
        : "compact",
      components: componentsMap,
      dataModel,
    };
  }

  // 3b. Direct nested component tree: `{ type: "Card" | "Column" | "Collapsible" | ..., children: [...] }`
  if (canonicalizeInlineA2UIType(obj.type)) {
    const { dataModel: rawDm, surfaceId: _sid, ...nodeFields } = obj;
    const compiled = compileNestedTreeToComponents(nodeFields);
    if (!compiled) return null;
    const componentsMap: Record<string, A2UIComponent> = {};
    for (const c of compiled.components) componentsMap[c.id] = c;
    const dataModel = rawDm && typeof rawDm === "object" && !Array.isArray(rawDm)
      ? { ...(rawDm as Record<string, unknown>) }
      : {};
    return {
      surfaceId,
      rootId: compiled.rootId,
      layout: "compact",
      components: componentsMap,
      dataModel,
    };
  }

  return null;
}

const A2UI_FENCE_EXTRACT_RE = /```(?:a2ui|keyline-a2ui)\s*\n([\s\S]*?)```/gi;

/**
 * Detect whether an assistant reply contains an inline A2UI scope-split / new-task suggestion card
 * (e.g. a `split_matter` / `open_new_task` action). Used by the background Overview Curator to
 * avoid polluting the current Matter's ledger with unaccepted off-topic split-pause turns.
 */
export function replyContainsScopeSplitAction(replyText?: string | null): boolean {
  if (!replyText || !replyText.includes("```")) return false;
  let match: RegExpExecArray | null;
  A2UI_FENCE_EXTRACT_RE.lastIndex = 0;
  while ((match = A2UI_FENCE_EXTRACT_RE.exec(replyText)) !== null) {
    const source = match[1]?.trim();
    if (!source) continue;
    const surface = parseInlineA2UIBlock(source, "scope-check");
    if (!surface) continue;
    for (const comp of Object.values(surface.components)) {
      if (
        (comp.type === "Button" || comp.type === "Callout" || comp.type === "EmptyState")
        && comp.action?.name
        && isNewTaskA2UIAction(comp.action.name)
      ) {
        return true;
      }
    }
  }
  return false;
}
