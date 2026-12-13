/**
 * Keyline A2UI Protocol (aligned with A2UI v1.0 declarative surface/dataModel/userAction spec).
 *
 * Strictly separates UI structure (flat adjacency list of catalog components),
 * application state (`dataModel` with JSON Pointer bindings), and user interactions (`userAction`).
 * All components render natively using Keyline's `packages/ui` design system — zero iframes, zero raw HTML/CSS.
 */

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

export interface A2UIKeyValueItem {
  label: string;
  value: string;
  mono?: boolean;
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
      type: "SplitPane";
      leftId: string;
      rightId: string;
      ratio?: number;
      direction?: "horizontal" | "vertical";
      minLeftPx?: number;
      minRightPx?: number;
    }
  | {
      type: "Card";
      title?: A2UIValue<string>;
      subtitle?: A2UIValue<string>;
      children: string[];
      padding?: "none" | "sm" | "md";
      layer?: "base" | "raised";
      grow?: boolean;
      scroll?: boolean;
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
      options: A2UIOption[];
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
      items: A2UIValue<A2UIKeyValueItem[]>;
      layout?: "inline" | "grid";
    }
  | {
      type: "CodeBlock";
      code: A2UIValue<string>;
      language?: "json" | "text" | "diff" | "plain";
      title?: A2UIValue<string>;
      meta?: A2UIValue<string>;
      copyable?: boolean;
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
      label?: string;
      placeholder?: string;
      inputType?: "text" | "search" | "number" | "password";
      mono?: boolean;
      autoFocus?: boolean;
      clearable?: boolean;
      grow?: boolean;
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
      changeAction?: A2UIActionSpec;
      debounceMs?: number;
    }
  | {
      type: "Select";
      value: A2UIValue<string>;
      label?: string;
      options: A2UIOption[];
      changeAction?: A2UIActionSpec;
    }
  | {
      type: "Switch";
      checked: A2UIValue<boolean>;
      label?: A2UIValue<string>;
      changeAction?: A2UIActionSpec;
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
      columns: A2UITableColumn[];
      rows: A2UIValue<Record<string, unknown>[]>;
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
    };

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

export type A2UIEffect =
  | { type: "toast"; tone?: "ok" | "info" | "warn" | "error"; text: string }
  | { type: "copy_text"; text: string }
  | { type: "copy_image"; base64: string }
  | { type: "save_file"; filename: string; text?: string; base64?: string }
  | { type: "open_tool"; toolId: string; initialInput?: Record<string, unknown>; pinned?: boolean }
  | { type: "open_url"; url: string }
  | { type: "send_to_partner"; text?: string; imageBase64?: string; imageName?: string }
  | {
      type: "prompt_secret";
      key: string;
      label: string;
      title?: string;
      description?: string;
      placeholder?: string;
      afterAction?: string;
    };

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
