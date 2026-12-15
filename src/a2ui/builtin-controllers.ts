import { invoke, isTauri } from "@tauri-apps/api/core";
import type {
  A2UIComponent,
  A2UIEffect,
  A2UIListItem,
  A2UIMessage,
  A2UIResponse,
  A2UIUserAction,
} from "../../packages/agent/a2ui.ts";
import { transformJson, type JsonOperation } from "../../packages/agent/json-tools.ts";
import { convertUnitBatch, evaluateSafeMathExpression, parseColorString } from "../../packages/agent/local-utilities.ts";
import { encodeQrMatrix, encodeQrSvg } from "../../packages/agent/qr-encode.ts";
import { computeTextDiff } from "../../packages/agent/text-diff.ts";

export interface BuiltinA2UIRunOptions {
  presentation?: "panel" | "inline";
}

export interface BuiltinA2UIController {
  toolId: string;
  init(initialInput?: Record<string, unknown>, options?: BuiltinA2UIRunOptions): Promise<A2UIResponse>;
  onAction(action: A2UIUserAction, options?: BuiltinA2UIRunOptions): Promise<A2UIResponse>;
  /** Optional native Tauri event name that should trigger a live refresh. */
  refreshEvent?: string;
}

/* ============================================================================
   Shared Helpers
   ============================================================================ */

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatRelativeTime(timestampMs: number): string {
  const diff = Math.max(0, Date.now() - timestampMs);
  const sec = Math.floor(diff / 1000);
  if (sec < 45) return "刚刚";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const d = new Date(timestampMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function looksLikeJson(text: string): boolean {
  const t = text.trim();
  if (t.length < 2) return false;
  if (!((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]")))) {
    return false;
  }
  try {
    JSON.parse(t);
    return true;
  } catch {
    return false;
  }
}

function looksLikeUrl(text: string): boolean {
  const t = text.trim();
  return /^https?:\/\/\S+$/i.test(t);
}

function hasNestedJsonString(value: unknown, depth = 0): boolean {
  if (depth > 5 || value == null) return false;
  if (typeof value === "string") return looksLikeJson(value);
  if (Array.isArray(value)) return value.slice(0, 40).some((item) => hasNestedJsonString(item, depth + 1));
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>)
      .slice(0, 40)
      .some((v) => hasNestedJsonString(v, depth + 1));
  }
  return false;
}

async function readHostClipboardText(): Promise<string> {
  if (isTauri()) {
    try {
      const text = await invoke<string | null>("read_clipboard_text");
      return typeof text === "string" ? text : "";
    } catch {
      return "";
    }
  }
  try {
    return await navigator.clipboard.readText();
  } catch {
    return "";
  }
}

function svgToDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

async function renderQrPngBase64(text: string, sizePx: number): Promise<string> {
  const matrix = encodeQrMatrix(text);
  const quietZone = 4;
  const totalModules = matrix.size + quietZone * 2;
  const scale = Math.max(2, Math.floor(sizePx / totalModules));
  const canvasSize = totalModules * scale;
  const canvas = document.createElement("canvas");
  canvas.width = canvasSize;
  canvas.height = canvasSize;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建二维码画布。");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvasSize, canvasSize);
  ctx.fillStyle = "#0f172a";
  for (let y = 0; y < matrix.size; y += 1) {
    for (let x = 0; x < matrix.size; x += 1) {
      if (matrix.modules[y * matrix.size + x] === 1) {
        ctx.fillRect((x + quietZone) * scale, (y + quietZone) * scale, scale, scale);
      }
    }
  }
  const dataUrl = canvas.toDataURL("image/png");
  return dataUrl.split(",")[1] ?? "";
}

/* ============================================================================
   1. 剪贴板历史 (keyline.clipboard-history)
   ============================================================================ */

interface RawClipboardItem {
  id: string;
  kind: "text" | "image";
  text?: string | null;
  width?: number | null;
  height?: number | null;
  bytes?: number | null;
  createdAt: number;
  pinned?: boolean;
}

interface ClipboardSnapshotPayload {
  recording: boolean;
  totalCount: number;
  pinnedCount?: number;
  items: RawClipboardItem[];
}

const CLIPBOARD_SURFACE = "keyline.clipboard-history";
const clipboardImageCache = new Map<string, string>();

async function loadClipboardImageBase64(recordId: string): Promise<string | null> {
  const cached = clipboardImageCache.get(recordId);
  if (cached) return cached;
  try {
    const b64 = await invoke<string>("quick_read_clipboard_image", { recordId });
    if (b64) {
      if (clipboardImageCache.size > 30) {
        const firstKey = clipboardImageCache.keys().next().value;
        if (firstKey) clipboardImageCache.delete(firstKey);
      }
      clipboardImageCache.set(recordId, b64);
      return b64;
    }
  } catch {
    // ignore
  }
  return null;
}

function buildClipboardSurface(
  snap: ClipboardSnapshotPayload,
  state: {
    query: string;
    filterKind: "all" | "pinned" | "text" | "image";
    selectedId: string;
    confirmClear: boolean;
    invokedFromGlobalShortcut?: boolean;
    selectedImageBase64?: string | null;
  },
): A2UIMessage[] {
  const allItems = snap.items;
  const visible = state.filterKind === "all"
    ? allItems
    : state.filterKind === "pinned"
      ? allItems.filter((it) => Boolean(it.pinned))
      : allItems.filter((it) => it.kind === state.filterKind);

  const selected = visible.find((it) => it.id === state.selectedId) ?? visible[0] ?? null;
  const selectedId = selected?.id ?? "";
  const selectedPinned = Boolean(selected?.pinned);

  const listItems: A2UIListItem[] = visible.map((it): A2UIListItem => {
    const pinPrefix = it.pinned ? "★ " : "";
    if (it.kind === "image") {
      const dim = it.width && it.height ? `${it.width}×${it.height}` : "图片";
      return {
        id: it.id,
        title: `${pinPrefix}图片 · ${dim}`,
        subtitle: it.bytes ? formatBytes(it.bytes) : "PNG",
        meta: it.pinned ? "已置顶" : formatRelativeTime(it.createdAt),
        icon: "image",
      };
    }
    const raw = (it.text ?? "").trim();
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const title = `${pinPrefix}${(lines[0] || "(空白文本)").slice(0, 70)}`;
    const subtitle = lines.length > 1 ? `${lines.length} 行 · ${raw.length} 字` : `${raw.length} 字`;
    return {
      id: it.id,
      title,
      subtitle,
      meta: it.pinned ? "已置顶" : formatRelativeTime(it.createdAt),
      icon: looksLikeJson(raw) ? "code" : looksLikeUrl(raw) ? "link" : "text",
    };
  });

  const selectedText = selected?.kind === "text" ? (selected.text ?? "") : "";
  const isImage = selected?.kind === "image";
  const isJson = !isImage && looksLikeJson(selectedText);
  const isUrl = !isImage && !isJson && looksLikeUrl(selectedText);
  const imageSrc = isImage && state.selectedImageBase64
    ? `data:image/png;base64,${state.selectedImageBase64}`
    : "";

  const caption = selected
    ? isImage
      ? [
          formatRelativeTime(selected.createdAt),
          selected.width && selected.height ? `${selected.width} × ${selected.height}` : "",
          selected.bytes ? formatBytes(selected.bytes) : "",
        ].filter(Boolean).join(" · ")
      : `${formatRelativeTime(selected.createdAt)} · ${selectedText.length} 字`
    : "";

  const components: A2UIComponent[] = [
    {
      id: "root",
      type: "SplitPane",
      direction: "horizontal",
      ratio: 0.38,
      leftId: "left_col",
      rightId: "right_col",
    },
    {
      id: "left_col",
      type: "Column",
      gap: "sm",
      grow: true,
      children: ["search_input", "filter_tabs", "history_list", "left_footer"],
    },
    {
      id: "search_input",
      type: "TextField",
      value: { path: "/query" },
      inputType: "search",
      placeholder: "搜索剪贴板…",
      clearable: true,
      debounceMs: 140,
      changeAction: { name: "search" },
    },
    {
      id: "filter_tabs",
      type: "Tabs",
      value: { path: "/filterKind" },
      action: { name: "filter" },
      options: [
        { value: "all", label: "全部" },
        { value: "pinned", label: snap.pinnedCount ? `置顶 (${snap.pinnedCount})` : "置顶" },
        { value: "text", label: "文本" },
        { value: "image", label: "图片" },
      ],
    },
    {
      id: "history_list",
      type: "List",
      items: { path: "/items" },
      selectedId: { path: "/selectedId" },
      selectAction: { name: "select" },
      activateAction: { name: state.invokedFromGlobalShortcut ? "paste_selected" : "copy_selected" },
      keyboardNav: true,
      emptyTitle: state.query.trim()
        ? "未找到匹配记录"
        : state.filterKind === "pinned"
          ? "还没有置顶记录"
          : "暂无剪贴板记录",
      emptyDescription: state.query.trim()
        ? undefined
        : state.filterKind === "pinned"
          ? "选中常用内容点击「置顶」，清空历史时会自动保留"
          : "复制文本或截图后会自动记录在这里",
    },
    {
      id: "left_footer",
      type: "Toolbar",
      border: "top",
      leftIds: ["rec_switch"],
      rightIds: ["clear_btn", "clear_confirm_btn", "clear_cancel_btn"],
    },
    {
      id: "rec_switch",
      type: "Switch",
      label: "自动记录",
      checked: { path: "/recording" },
      changeAction: { name: "toggle_recording" },
    },
    {
      id: "clear_btn",
      type: "Button",
      label: "清空",
      variant: "text",
      size: "small",
      action: { name: "ask_clear" },
      visible: { path: "/canAskClear" },
    },
    {
      id: "clear_confirm_btn",
      type: "Button",
      label: "清空未置顶",
      variant: "filled",
      tone: "danger",
      size: "small",
      action: { name: "confirm_clear" },
      visible: { path: "/confirmClear" },
    },
    {
      id: "clear_cancel_btn",
      type: "Button",
      label: "取消",
      variant: "text",
      size: "small",
      action: { name: "cancel_clear" },
      visible: { path: "/confirmClear" },
    },

    /* Right Detail Pane — quiet preview + 2~3 essential actions */
    {
      id: "right_col",
      type: "Column",
      gap: "sm",
      grow: true,
      children: ["detail_empty", "detail_text", "detail_image", "detail_bar"],
    },
    {
      id: "detail_empty",
      type: "EmptyState",
      icon: "clipboard",
      title: "选择左侧记录预览",
      visible: { path: "/hasNoSelection" },
    },
    {
      id: "detail_text",
      type: "CodeBlock",
      code: { path: "/detail/text" },
      language: isJson ? "json" : "plain",
      copyable: false,
      grow: true,
      visible: { path: "/detail/isText" },
    },
    {
      id: "detail_image",
      type: "ImageView",
      src: { path: "/detail/imageSrc" },
      visible: { path: "/detail/isImage" },
    },
    {
      id: "detail_bar",
      type: "Toolbar",
      border: "top",
      leftIds: ["detail_caption"],
      rightIds: [
        "btn_pin",
        "btn_send_partner",
        "btn_handoff_json",
        "btn_handoff_qr_gen",
        "btn_handoff_qr_decode",
        "btn_delete",
        "btn_copy",
        "btn_paste",
      ],
      visible: { path: "/hasSelection" },
    },
    {
      id: "detail_caption",
      type: "Text",
      text: { path: "/detail/caption" },
      variant: "caption",
    },
    {
      id: "btn_pin",
      type: "Button",
      label: selectedPinned ? "取消置顶" : "置顶",
      variant: "text",
      size: "small",
      action: { name: "toggle_pin" },
    },
    {
      id: "btn_send_partner",
      type: "Button",
      label: "交给伙伴",
      variant: "glass",
      size: "small",
      action: { name: "send_to_partner" },
    },
    {
      id: "btn_handoff_json",
      type: "Button",
      label: "JSON 工具",
      variant: "glass",
      size: "small",
      action: { name: "open_in_json" },
      visible: { path: "/detail/isJson" },
    },
    {
      id: "btn_handoff_qr_gen",
      type: "Button",
      label: "生成二维码",
      variant: "glass",
      size: "small",
      action: { name: "open_in_qr_generate" },
      visible: { path: "/detail/isUrl" },
    },
    {
      id: "btn_handoff_qr_decode",
      type: "Button",
      label: "识别二维码",
      variant: "glass",
      size: "small",
      action: { name: "open_in_qr_decode" },
      visible: { path: "/detail/isImage" },
    },
    {
      id: "btn_delete",
      type: "Button",
      label: "删除",
      variant: "text",
      tone: "danger",
      size: "small",
      action: { name: "delete_selected" },
    },
    {
      id: "btn_copy",
      type: "Button",
      label: "复制",
      variant: state.invokedFromGlobalShortcut ? "glass" : "filled",
      size: "small",
      action: { name: "copy_selected" },
    },
    {
      id: "btn_paste",
      type: "Button",
      label: "粘贴回原窗口",
      variant: "filled",
      size: "small",
      action: { name: "paste_selected" },
      visible: { path: "/canDirectPaste" },
    },
  ];

  return [
    { createSurface: { surfaceId: CLIPBOARD_SURFACE, rootId: "root", title: "剪贴板历史", layout: "split" } },
    { updateComponents: { surfaceId: CLIPBOARD_SURFACE, components } },
    {
      updateDataModel: {
        surfaceId: CLIPBOARD_SURFACE,
        value: {
          query: state.query,
          filterKind: state.filterKind,
          recording: snap.recording,
          items: listItems,
          selectedId,
          confirmClear: state.confirmClear,
          invokedFromGlobalShortcut: Boolean(state.invokedFromGlobalShortcut),
          canDirectPaste: Boolean(state.invokedFromGlobalShortcut),
          canAskClear: !state.confirmClear && snap.totalCount > (snap.pinnedCount ?? 0),
          hasSelection: Boolean(selected),
          hasNoSelection: !selected,
          detail: {
            isText: Boolean(selected && !isImage),
            isImage: Boolean(selected && isImage),
            isJson,
            isUrl,
            text: selectedText,
            imageSrc,
            imageBase64: state.selectedImageBase64 ?? "",
            caption,
          },
        },
      },
    },
  ];
}

async function fetchClipboardSnapshot(query: string): Promise<ClipboardSnapshotPayload> {
  try {
    return await invoke<ClipboardSnapshotPayload>("clipboard_history_list", {
      query: query.trim() || null,
      kind: null,
      limit: 120,
    });
  } catch {
    return { recording: true, totalCount: 0, items: [] };
  }
}

export const clipboardHistoryController: BuiltinA2UIController = {
  toolId: "keyline.clipboard-history",
  refreshEvent: "clipboard-history-changed",
  async init(initialInput = {}) {
    const query = typeof initialInput.query === "string" ? initialInput.query : "";
    const invokedFromGlobalShortcut = Boolean(initialInput.invokedFromGlobalShortcut);
    const snap = await fetchClipboardSnapshot(query);
    const first = snap.items[0];
    const selectedImageBase64 = first?.kind === "image" ? await loadClipboardImageBase64(first.id) : null;
    return {
      messages: buildClipboardSurface(snap, {
        query,
        filterKind: "all",
        selectedId: first?.id ?? "",
        confirmClear: false,
        invokedFromGlobalShortcut,
        selectedImageBase64,
      }),
    };
  },
  async onAction(action) {
    const dm = action.dataModel;
    const query = typeof dm.query === "string" ? dm.query : "";
    const filterKind = (
      dm.filterKind === "pinned" || dm.filterKind === "text" || dm.filterKind === "image"
        ? dm.filterKind
        : "all"
    ) as "all" | "pinned" | "text" | "image";
    const invokedFromGlobalShortcut = Boolean(dm.invokedFromGlobalShortcut);
    let selectedId = typeof dm.selectedId === "string" ? dm.selectedId : "";
    let confirmClear = Boolean(dm.confirmClear);
    const effects: A2UIEffect[] = [];

    if (action.actionName === "select") {
      selectedId = String(action.context.id ?? selectedId);
      confirmClear = false;
    } else if (action.actionName === "filter") {
      confirmClear = false;
    } else if (action.actionName === "ask_clear") {
      confirmClear = true;
    } else if (action.actionName === "cancel_clear") {
      confirmClear = false;
    } else if (action.actionName === "confirm_clear") {
      const removed = await invoke<number>("clipboard_history_clear");
      clipboardImageCache.clear();
      confirmClear = false;
      selectedId = "";
      effects.push({ type: "toast", tone: "ok", text: `已清空 ${removed} 条未置顶记录` });
    } else if (action.actionName === "toggle_recording") {
      const next = Boolean(action.context.checked);
      await invoke("clipboard_set_capture", { enabled: next });
      effects.push({ type: "toast", tone: "info", text: next ? "已开启自动记录" : "已暂停自动记录" });
    } else if (action.actionName === "toggle_pin") {
      if (selectedId) {
        const pinned = await invoke<boolean>("clipboard_history_toggle_pin", { recordId: selectedId });
        effects.push({ type: "toast", tone: "ok", text: pinned ? "已置顶（清空历史时会保留）" : "已取消置顶" });
      }
    } else if (action.actionName === "copy_selected") {
      const targetId = String(action.context.id ?? selectedId);
      if (targetId) {
        const copiedKind = await invoke<string>("clipboard_history_copy", { recordId: targetId });
        effects.push({ type: "toast", tone: "ok", text: copiedKind === "image" ? "已复制图片" : "已复制" });
      }
      return { messages: [], effects };
    } else if (action.actionName === "paste_selected") {
      const targetId = String(action.context.id ?? selectedId);
      if (targetId) {
        const res = await invoke<{ kind: string; pasted: boolean }>("clipboard_history_paste", { recordId: targetId });
        if (!res.pasted) {
          effects.push({
            type: "toast",
            tone: "ok",
            text: res.kind === "image" ? "已复制图片（授权辅助功能后可自动粘贴）" : "已复制（授权辅助功能后可自动粘贴）",
          });
        }
      }
      return { messages: [], effects };
    } else if (action.actionName === "send_to_partner") {
      const detail = dm.detail as { isImage?: boolean; text?: string; imageBase64?: string } | undefined;
      if (detail?.isImage && detail.imageBase64) {
        effects.push({
          type: "send_to_partner",
          text: "请帮我分析或处理这张图片：",
          imageBase64: detail.imageBase64,
          imageName: "clipboard.png",
        });
      } else if (detail?.text) {
        effects.push({
          type: "send_to_partner",
          text: detail.text,
        });
      }
      return { messages: [], effects };
    } else if (action.actionName === "delete_selected") {
      if (selectedId) {
        await invoke("clipboard_history_delete", { recordId: selectedId });
        clipboardImageCache.delete(selectedId);
        selectedId = "";
      }
    } else if (action.actionName === "open_in_json") {
      const detail = dm.detail as { text?: string } | undefined;
      if (detail?.text) {
        effects.push({
          type: "open_tool",
          toolId: "keyline.json-viewer",
          initialInput: { text: detail.text },
        });
      }
      return { messages: [], effects };
    } else if (action.actionName === "open_in_qr_generate") {
      const detail = dm.detail as { text?: string } | undefined;
      if (detail?.text) {
        effects.push({
          type: "open_tool",
          toolId: "keyline.qr-code",
          initialInput: { mode: "generate", text: detail.text.trim() },
        });
      }
      return { messages: [], effects };
    } else if (action.actionName === "open_in_qr_decode") {
      const detail = dm.detail as { imageBase64?: string } | undefined;
      if (detail?.imageBase64) {
        effects.push({
          type: "open_tool",
          toolId: "keyline.qr-code",
          initialInput: { mode: "decode", imageBase64: detail.imageBase64, imageName: "clipboard.png" },
        });
      }
      return { messages: [], effects };
    }

    const snap = await fetchClipboardSnapshot(query);
    const filtered = filterKind === "all"
      ? snap.items
      : filterKind === "pinned"
        ? snap.items.filter((it) => Boolean(it.pinned))
        : snap.items.filter((it) => it.kind === filterKind);
    const active = filtered.find((it) => it.id === selectedId) ?? filtered[0] ?? null;
    const selectedImageBase64 = active?.kind === "image" ? await loadClipboardImageBase64(active.id) : null;

    return {
      messages: buildClipboardSurface(snap, {
        query,
        filterKind,
        selectedId: active?.id ?? "",
        confirmClear,
        invokedFromGlobalShortcut,
        selectedImageBase64,
      }),
      effects,
    };
  },
};

/* ============================================================================
   2. JSON 工具 (keyline.json-viewer)
   ============================================================================ */

const JSON_SURFACE = "keyline.json-viewer";

function extractJsonInitialSource(initialInput: Record<string, unknown>): string {
  if (typeof initialInput.text === "string") return initialInput.text;
  const candidate = initialInput.data !== undefined
    ? initialInput.data
    : initialInput.json !== undefined
      ? initialInput.json
      : initialInput.value;
  if (typeof candidate === "string") return candidate;
  if (candidate !== undefined) {
    try {
      return JSON.stringify(candidate, null, 2);
    } catch {
      return "";
    }
  }
  return "";
}

function buildJsonSurface(state: {
  source: string;
  mode: "format" | "minify" | "tree" | "edit";
  expanded?: boolean;
  autoRepair?: boolean;
  inline?: boolean;
}): A2UIMessage[] {
  const hasSource = state.source.trim().length > 0;
  const op: JsonOperation = state.expanded
    ? "expand"
    : state.mode === "minify"
      ? "minify"
      : "format";
  const result = hasSource
    ? transformJson(state.source, { operation: op, indent: "2", autoRepair: Boolean(state.autoRepair) })
    : null;

  const isValid = Boolean(result?.ok);
  const hasError = Boolean(hasSource && result && !result.ok);
  const canExpandNested = Boolean(isValid && !state.expanded && hasNestedJsonString(result?.parsed));

  const errorText = result?.error
    ? `${result.error.line ? `第 ${result.error.line} 行第 ${result.error.column ?? 1} 列：` : ""}${result.error.message}`
    : "";

  if (state.inline) {
    const isEditMode = state.mode === "edit" || !hasSource;
    const inlineComponents: A2UIComponent[] = [
      {
        id: "root",
        type: "Column",
        gap: "sm",
        grow: true,
        children: ["toolbar", "error_callout", "source_input", "tree_view", "code_view"],
      },
      {
        id: "toolbar",
        type: "Toolbar",
        border: "none",
        leftIds: ["mode_tabs"],
        rightIds: ["btn_expand", "btn_repair", "btn_copy"],
      },
      {
        id: "mode_tabs",
        type: "Tabs",
        value: { path: "/mode" },
        action: { name: "update" },
        options: [
          { value: "format", label: "美化" },
          { value: "tree", label: "树形" },
          { value: "minify", label: "压缩" },
          { value: "edit", label: "源码" },
        ],
      },
      {
        id: "btn_expand",
        type: "Button",
        label: "展开嵌套 JSON",
        variant: "glass",
        size: "small",
        action: { name: "expand_nested" },
        visible: { path: "/canExpandNested" },
      },
      {
        id: "btn_repair",
        type: "Button",
        label: "一键修复",
        variant: "filled",
        size: "small",
        action: { name: "repair" },
        visible: { path: "/hasError" },
      },
      {
        id: "btn_copy",
        type: "Button",
        label: "复制",
        variant: "glass",
        size: "small",
        action: { name: "copy_output" },
        visible: { path: "/hasSource" },
      },
      {
        id: "error_callout",
        type: "Callout",
        tone: "danger",
        title: "语法错误",
        message: { path: "/errorText" },
        actionLabel: "一键修复",
        action: { name: "repair" },
        visible: { path: "/hasError" },
      },
      {
        id: "source_input",
        type: "TextArea",
        value: { path: "/source" },
        placeholder: "粘贴或输入 JSON…",
        rows: 7,
        mono: true,
        grow: true,
        debounceMs: 120,
        changeAction: { name: "update" },
        visible: { path: "/showEditor" },
      },
      {
        id: "tree_view",
        type: "JsonTree",
        data: { path: "/parsed" },
        rootLabel: "$",
        visible: { path: "/showTree" },
      },
      {
        id: "code_view",
        type: "CodeBlock",
        code: { path: "/formatted" },
        language: "json",
        copyable: false,
        grow: true,
        emptyText: "在「源码」中粘贴 JSON 即可格式化与查看",
        visible: { path: "/showCode" },
      },
    ];

    return [
      {
        createSurface: {
          surfaceId: JSON_SURFACE,
          rootId: "root",
          title: "JSON 工具",
          layout: isEditMode ? "split" : "compact",
        },
      },
      { updateComponents: { surfaceId: JSON_SURFACE, components: inlineComponents, replace: true } },
      {
        updateDataModel: {
          surfaceId: JSON_SURFACE,
          value: {
            source: state.source,
            mode: isEditMode ? "edit" : state.mode,
            hasSource,
            hasError,
            canExpandNested,
            errorText,
            formatted: result?.formatted ?? "",
            parsed: isValid ? result?.parsed : undefined,
            showEditor: isEditMode || hasError,
            showTree: !isEditMode && isValid && state.mode === "tree",
            showCode: !isEditMode && !hasError && !(isValid && state.mode === "tree"),
          },
        },
      },
    ];
  }

  const panelMode: "format" | "minify" | "tree" = state.mode === "minify" || state.mode === "tree" ? state.mode : "format";
  const components: A2UIComponent[] = [
    {
      id: "root",
      type: "Column",
      gap: "md",
      grow: true,
      children: ["toolbar", "split"],
    },
    {
      id: "toolbar",
      type: "Toolbar",
      border: "none",
      leftIds: ["mode_tabs"],
      rightIds: ["btn_expand", "btn_repair", "btn_clear"],
    },
    {
      id: "mode_tabs",
      type: "Tabs",
      value: { path: "/mode" },
      action: { name: "update" },
      options: [
        { value: "format", label: "美化" },
        { value: "minify", label: "压缩" },
        { value: "tree", label: "树形" },
      ],
    },
    {
      id: "btn_expand",
      type: "Button",
      label: "展开嵌套 JSON",
      variant: "glass",
      size: "small",
      action: { name: "expand_nested" },
      visible: { path: "/canExpandNested" },
    },
    {
      id: "btn_repair",
      type: "Button",
      label: "一键修复",
      variant: "filled",
      size: "small",
      action: { name: "repair" },
      visible: { path: "/hasError" },
    },
    {
      id: "btn_clear",
      type: "Button",
      label: "清空",
      variant: "text",
      size: "small",
      action: { name: "clear" },
      visible: { path: "/hasSource" },
    },
    {
      id: "split",
      type: "SplitPane",
      direction: "horizontal",
      ratio: 0.45,
      leftId: "source_input",
      rightId: "output_pane",
    },
    {
      id: "source_input",
      type: "TextArea",
      value: { path: "/source" },
      placeholder: "粘贴或输入 JSON…",
      mono: true,
      grow: true,
      debounceMs: 120,
      changeAction: { name: "update" },
    },
    {
      id: "output_pane",
      type: "Column",
      gap: "sm",
      grow: true,
      children: ["error_callout", "tree_view", "code_view"],
    },
    {
      id: "error_callout",
      type: "Callout",
      tone: "danger",
      title: "语法错误",
      message: { path: "/errorText" },
      actionLabel: "一键修复",
      action: { name: "repair" },
      visible: { path: "/hasError" },
    },
    {
      id: "tree_view",
      type: "JsonTree",
      data: { path: "/parsed" },
      rootLabel: "$",
      visible: { path: "/showTree" },
    },
    {
      id: "code_view",
      type: "CodeBlock",
      code: { path: "/formatted" },
      language: "json",
      copyable: true,
      grow: true,
      emptyText: "在左侧粘贴 JSON，右侧实时输出",
      visible: { path: "/showCode" },
    },
  ];

  return [
    { createSurface: { surfaceId: JSON_SURFACE, rootId: "root", title: "JSON 工具", layout: "split" } },
    { updateComponents: { surfaceId: JSON_SURFACE, components, replace: true } },
    {
      updateDataModel: {
        surfaceId: JSON_SURFACE,
        value: {
          source: state.source,
          mode: panelMode,
          hasSource,
          hasError,
          canExpandNested,
          errorText,
          formatted: result?.formatted ?? "",
          parsed: isValid ? result?.parsed : undefined,
          showTree: isValid && panelMode === "tree",
          showCode: !hasError && !(isValid && panelMode === "tree"),
        },
      },
    },
  ];
}

export const jsonToolController: BuiltinA2UIController = {
  toolId: "keyline.json-viewer",
  async init(initialInput = {}, options) {
    const inline = options?.presentation === "inline";
    let source = extractJsonInitialSource(initialInput);
    if (!source && !inline) {
      const clip = await readHostClipboardText();
      if (looksLikeJson(clip)) source = clip;
    }
    if (initialInput.operation === "expand" && source.trim()) {
      const expanded = transformJson(source, { operation: "expand", indent: "2", autoRepair: Boolean(initialInput.autoRepair) });
      if (expanded.ok && expanded.formatted) {
        source = expanded.formatted;
      }
    }
    const rawMode = typeof initialInput.mode === "string" ? initialInput.mode.trim().toLowerCase() : "";
    const mode: "format" | "minify" | "tree" | "edit" =
      rawMode === "tree"
        ? "tree"
        : rawMode === "minify" || initialInput.operation === "minify"
          ? "minify"
          : rawMode === "edit" && inline
            ? "edit"
            : "format";
    return {
      messages: buildJsonSurface({ source, mode, autoRepair: Boolean(initialInput.autoRepair), inline }),
    };
  },
  async onAction(action, options) {
    const inline = options?.presentation === "inline";
    const dm = action.dataModel;
    let source = typeof dm.source === "string" ? dm.source : "";
    const rawMode = dm.mode;
    let mode: "format" | "minify" | "tree" | "edit" =
      rawMode === "minify" || rawMode === "tree" || (inline && rawMode === "edit")
        ? rawMode
        : "format";
    const effects: A2UIEffect[] = [];

    if (action.actionName === "copy_output") {
      const op: JsonOperation = mode === "minify" ? "minify" : "format";
      const res = source.trim() ? transformJson(source, { operation: op, indent: "2" }) : null;
      const toCopy = res?.ok && res.formatted ? res.formatted : source;
      if (toCopy) {
        effects.push({ type: "copy_text", text: toCopy });
      }
      return { messages: [], effects };
    } else if (action.actionName === "clear") {
      source = "";
    } else if (action.actionName === "expand_nested") {
      const expanded = transformJson(source, { operation: "expand", indent: "2" });
      if (expanded.ok && expanded.formatted) {
        source = expanded.formatted;
        if (mode === "edit") mode = "format";
        effects.push({ type: "toast", tone: "ok", text: "已展开嵌套 JSON" });
      }
    } else if (action.actionName === "repair") {
      const repaired = transformJson(source, { operation: "format", indent: "2", autoRepair: true });
      if (repaired.ok && repaired.formatted) {
        source = repaired.formatted;
        if (mode === "edit") mode = "format";
        effects.push({ type: "toast", tone: "ok", text: "已修复并格式化" });
      } else {
        effects.push({ type: "toast", tone: "error", text: "未能自动修复，请检查语法" });
      }
    }

    return {
      messages: buildJsonSurface({ source, mode, inline }),
      effects,
    };
  },
};

/* ============================================================================
   3. 二维码 (keyline.qr-code)
   ============================================================================ */

const QR_SURFACE = "keyline.qr-code";
const QR_MAX_BYTES = 669;
const QR_DEFAULT_PNG_SIZE = 512;

async function decodeQrImageBase64(base64: string): Promise<{ results: string[]; error?: string }> {
  try {
    const results = await invoke<string[]>("decode_qr_image", { base64 });
    return { results: Array.isArray(results) ? results : [] };
  } catch (err) {
    return { results: [], error: typeof err === "string" ? err : "二维码识别失败。" };
  }
}

function buildQrSurface(state: {
  mode: "generate" | "decode";
  text: string;
  decodeImageBase64: string;
  decodeImageMime: string;
  decodeImageName: string;
  decodedItems: string[];
  decodeError: string;
  decodeAttempted: boolean;
  inline?: boolean;
  inlineEditing?: boolean;
}): A2UIMessage[] {
  const bytes = new TextEncoder().encode(state.text).length;
  let qrSrc = "";
  let qrError = "";
  if (state.mode === "generate" && state.text.trim()) {
    if (bytes > QR_MAX_BYTES) {
      qrError = `内容超出离线二维码上限（${bytes} / ${QR_MAX_BYTES} 字节）。`;
    } else {
      try {
        qrSrc = svgToDataUrl(encodeQrSvg(state.text));
      } catch (err) {
        qrError = err instanceof Error ? err.message : "生成二维码失败。";
      }
    }
  }

  const decodeImgSrc = state.decodeImageBase64
    ? `data:${state.decodeImageMime || "image/png"};base64,${state.decodeImageBase64}`
    : "";
  const decodedCombined = state.decodedItems.join("\n\n");
  const decodedPrimary = state.decodedItems[0] ?? "";
  const decodedIsUrl = looksLikeUrl(decodedPrimary);
  const decodedIsJson = looksLikeJson(decodedPrimary);

  if (state.inline && state.mode === "generate" && !state.inlineEditing && state.text.trim()) {
    const compactComponents: A2UIComponent[] = [
      {
        id: "root",
        type: "Column",
        gap: "sm",
        children: ["mode_bar", "qr_error", "inline_qr_body"],
      },
      {
        id: "mode_bar",
        type: "Toolbar",
        border: "none",
        leftIds: ["qr_tabs"],
        rightIds: ["btn_edit_text"],
      },
      {
        id: "qr_tabs",
        type: "Tabs",
        value: { path: "/mode" },
        action: { name: "switch_mode" },
        options: [
          { value: "generate", label: "生成" },
          { value: "decode", label: "识别" },
        ],
      },
      {
        id: "btn_edit_text",
        type: "Button",
        label: "编辑内容",
        variant: "glass",
        size: "small",
        action: { name: "toggle_inline_edit" },
      },
      {
        id: "qr_error",
        type: "Callout",
        tone: "danger",
        message: { path: "/qrError" },
        visible: { path: "/hasQrError" },
      },
      {
        id: "inline_qr_body",
        type: "Row",
        gap: "md",
        align: "start",
        wrap: true,
        children: ["qr_image", "inline_qr_meta"],
      },
      {
        id: "qr_image",
        type: "ImageView",
        src: { path: "/qrSrc" },
        frame: "qr",
        maxHeight: 176,
        alt: "二维码预览",
        footerIds: ["btn_copy_png", "btn_save_png"],
      },
      {
        id: "btn_copy_png",
        type: "Button",
        label: "复制图片",
        variant: "filled",
        size: "small",
        action: { name: "copy_png" },
        visible: { path: "/hasQr" },
      },
      {
        id: "btn_save_png",
        type: "Button",
        label: "保存 PNG",
        variant: "glass",
        size: "small",
        action: { name: "save_png" },
        visible: { path: "/hasQr" },
      },
      {
        id: "inline_qr_meta",
        type: "Column",
        gap: "sm",
        grow: true,
        children: ["inline_qr_code"],
      },
      {
        id: "inline_qr_code",
        type: "CodeBlock",
        title: "编码内容",
        code: { path: "/text" },
        language: "plain",
        copyable: true,
      },
    ];

    return [
      { createSurface: { surfaceId: QR_SURFACE, rootId: "root", title: "二维码", layout: "compact" } },
      { updateComponents: { surfaceId: QR_SURFACE, components: compactComponents, replace: true } },
      {
        updateDataModel: {
          surfaceId: QR_SURFACE,
          value: {
            mode: state.mode,
            inlineEditing: false,
            text: state.text,
            qrSrc,
            qrError,
            hasQr: Boolean(qrSrc),
            hasQrError: Boolean(qrError),
            decodeImageBase64: state.decodeImageBase64,
            decodeImageMime: state.decodeImageMime,
            decodeImageName: state.decodeImageName,
            decodedItems: state.decodedItems,
            decodeError: state.decodeError,
          },
        },
      },
    ];
  }

  const components: A2UIComponent[] = [
    {
      id: "root",
      type: "Column",
      gap: "md",
      grow: true,
      children: ["mode_bar", "gen_split", "dec_split"],
    },
    {
      id: "mode_bar",
      type: "Toolbar",
      border: "none",
      leftIds: ["qr_tabs"],
    },
    {
      id: "qr_tabs",
      type: "Tabs",
      value: { path: "/mode" },
      action: { name: "switch_mode" },
      options: [
        { value: "generate", label: "生成" },
        { value: "decode", label: "识别" },
      ],
    },

    /* Generate Tab */
    {
      id: "gen_split",
      type: "SplitPane",
      direction: "horizontal",
      ratio: 0.5,
      leftId: "qr_text_input",
      rightId: "gen_right",
      visible: { path: "/isGenerate" },
    },
    {
      id: "qr_text_input",
      type: "TextArea",
      value: { path: "/text" },
      placeholder: "输入链接或文字，实时生成二维码…",
      grow: true,
      debounceMs: 90,
      changeAction: { name: "update" },
    },
    {
      id: "gen_right",
      type: "Column",
      gap: "sm",
      grow: true,
      children: ["qr_error", "qr_image"],
    },
    {
      id: "qr_error",
      type: "Callout",
      tone: "danger",
      message: { path: "/qrError" },
      visible: { path: "/hasQrError" },
    },
    {
      id: "qr_image",
      type: "ImageView",
      src: { path: "/qrSrc" },
      frame: "qr",
      alt: "二维码预览",
      emptyText: "在左侧输入内容即可生成",
      footerIds: ["btn_copy_png", "btn_save_png"],
    },
    {
      id: "btn_copy_png",
      type: "Button",
      label: "复制图片",
      variant: "filled",
      size: "small",
      action: { name: "copy_png" },
      visible: { path: "/hasQr" },
    },
    {
      id: "btn_save_png",
      type: "Button",
      label: "保存 PNG",
      variant: "glass",
      size: "small",
      action: { name: "save_png" },
      visible: { path: "/hasQr" },
    },

    /* Decode Tab */
    {
      id: "dec_split",
      type: "SplitPane",
      direction: "horizontal",
      ratio: 0.5,
      leftId: "dec_drop",
      rightId: "dec_right",
      visible: { path: "/isDecode" },
    },
    {
      id: "dec_drop",
      type: "FileDrop",
      label: { path: "/decodeDropLabel" },
      accept: "image",
      pickNativeImage: true,
      previewSrc: { path: "/decodeImgSrc" },
      clearLabel: "移除",
      clearAction: { name: "clear_decode" },
      footerIds: ["dec_clip_btn"],
      action: { name: "decode_image" },
    },
    {
      id: "dec_clip_btn",
      type: "Button",
      label: "读取剪贴板图片",
      variant: "glass",
      size: "small",
      action: { name: "decode_latest_clipboard" },
    },
    {
      id: "dec_right",
      type: "Column",
      gap: "sm",
      grow: true,
      children: ["dec_err", "dec_none", "dec_wait", "dec_result_code", "dec_result_actions"],
    },
    {
      id: "dec_err",
      type: "Callout",
      tone: "danger",
      message: { path: "/decodeError" },
      visible: { path: "/hasDecodeError" },
    },
    {
      id: "dec_none",
      type: "EmptyState",
      icon: "qr",
      title: "未识别到二维码",
      visible: { path: "/hasNoQrFound" },
    },
    {
      id: "dec_wait",
      type: "EmptyState",
      icon: "qr",
      title: "识别结果将显示在这里",
      visible: { path: "/isDecodeWaiting" },
    },
    {
      id: "dec_result_code",
      type: "CodeBlock",
      code: { path: "/decodedCombined" },
      language: decodedIsJson ? "json" : "plain",
      copyable: true,
      grow: true,
      visible: { path: "/hasDecoded" },
    },
    {
      id: "dec_result_actions",
      type: "Row",
      gap: "sm",
      children: ["btn_open_url", "btn_open_json"],
      visible: { path: "/hasDecodedExtra" },
    },
    {
      id: "btn_open_url",
      type: "Button",
      label: "打开链接 ↗",
      variant: "glass",
      size: "small",
      action: { name: "open_decoded_url" },
      visible: { path: "/decodedIsUrl" },
    },
    {
      id: "btn_open_json",
      type: "Button",
      label: "在 JSON 工具打开",
      variant: "glass",
      size: "small",
      action: { name: "open_decoded_json" },
      visible: { path: "/decodedIsJson" },
    },
  ];

  return [
    { createSurface: { surfaceId: QR_SURFACE, rootId: "root", title: "二维码", layout: "split" } },
    { updateComponents: { surfaceId: QR_SURFACE, components, replace: true } },
    {
      updateDataModel: {
        surfaceId: QR_SURFACE,
        value: {
          mode: state.mode,
          inlineEditing: Boolean(state.inlineEditing),
          isGenerate: state.mode === "generate",
          isDecode: state.mode === "decode",
          text: state.text,
          qrSrc,
          qrError,
          hasQr: Boolean(qrSrc),
          hasQrError: Boolean(qrError),
          decodeImageBase64: state.decodeImageBase64,
          decodeImageMime: state.decodeImageMime,
          decodeImageName: state.decodeImageName,
          decodeImgSrc,
          decodeDropLabel: decodeImgSrc ? "点击或拖入新图片替换" : "拖入图片、点击选图或 ⌘V 粘贴",
          decodedItems: state.decodedItems,
          decodedCombined,
          decodedPrimary,
          hasDecoded: state.decodedItems.length > 0,
          hasDecodedExtra: state.decodedItems.length > 0 && (decodedIsUrl || decodedIsJson),
          decodedIsUrl,
          decodedIsJson,
          decodeError: state.decodeError,
          hasDecodeError: Boolean(state.decodeError),
          hasNoQrFound: state.decodeAttempted && !state.decodeError && state.decodedItems.length === 0,
          isDecodeWaiting: !state.decodeAttempted && !state.decodeError && state.decodedItems.length === 0,
        },
      },
    },
  ];
}

export const qrCodeController: BuiltinA2UIController = {
  toolId: "keyline.qr-code",
  async init(initialInput = {}, options) {
    const inline = options?.presentation === "inline";
    const mode = initialInput.mode === "decode" ? "decode" : "generate";
    const text = typeof initialInput.text === "string" ? initialInput.text : "";
    const imageBase64 = typeof initialInput.imageBase64 === "string" ? initialInput.imageBase64 : "";
    const imageName = typeof initialInput.imageName === "string" ? initialInput.imageName : "";
    const imageMime = typeof initialInput.imageMime === "string" ? initialInput.imageMime : "image/png";

    let decodedItems: string[] = [];
    let decodeError = "";
    let decodeAttempted = false;
    if (mode === "decode" && imageBase64) {
      decodeAttempted = true;
      const res = await decodeQrImageBase64(imageBase64);
      decodedItems = res.results;
      decodeError = res.error ?? "";
    }

    return {
      messages: buildQrSurface({
        mode,
        text,
        decodeImageBase64: imageBase64,
        decodeImageMime: imageMime,
        decodeImageName: imageName,
        decodedItems,
        decodeError,
        decodeAttempted,
        inline,
        inlineEditing: false,
      }),
    };
  },
  async onAction(action, options) {
    const inline = options?.presentation === "inline";
    const dm = action.dataModel;
    let mode = (dm.mode === "decode" ? "decode" : "generate") as "generate" | "decode";
    let inlineEditing = Boolean(dm.inlineEditing);
    const text = typeof dm.text === "string" ? dm.text : "";
    let decodeImageBase64 = typeof dm.decodeImageBase64 === "string" ? dm.decodeImageBase64 : "";
    let decodeImageMime = typeof dm.decodeImageMime === "string" ? dm.decodeImageMime : "image/png";
    let decodeImageName = typeof dm.decodeImageName === "string" ? dm.decodeImageName : "";
    let decodedItems = Array.isArray(dm.decodedItems) ? (dm.decodedItems as string[]) : [];
    let decodeError = typeof dm.decodeError === "string" ? dm.decodeError : "";
    let decodeAttempted = Boolean(decodeImageBase64);
    const effects: A2UIEffect[] = [];

    if (action.actionName === "toggle_inline_edit") {
      inlineEditing = !inlineEditing;
    } else if (action.actionName === "copy_png") {
      if (text.trim()) {
        const pngBase64 = await renderQrPngBase64(text, QR_DEFAULT_PNG_SIZE);
        effects.push({ type: "copy_image", base64: pngBase64 });
      }
      return { messages: [], effects };
    } else if (action.actionName === "save_png") {
      if (text.trim()) {
        const pngBase64 = await renderQrPngBase64(text, QR_DEFAULT_PNG_SIZE);
        effects.push({ type: "save_file", filename: "qrcode.png", base64: pngBase64 });
      }
      return { messages: [], effects };
    } else if (action.actionName === "clear_decode") {
      mode = "decode";
      decodeImageBase64 = "";
      decodeImageMime = "image/png";
      decodeImageName = "";
      decodedItems = [];
      decodeError = "";
      decodeAttempted = false;
    } else if (action.actionName === "decode_image") {
      mode = "decode";
      decodeImageBase64 = typeof action.context.base64 === "string" ? action.context.base64 : "";
      decodeImageMime = typeof action.context.mime === "string" ? action.context.mime : "image/png";
      decodeImageName = typeof action.context.name === "string" ? action.context.name : "image.png";
      decodeAttempted = true;
      if (decodeImageBase64) {
        const res = await decodeQrImageBase64(decodeImageBase64);
        decodedItems = res.results;
        decodeError = res.error ?? "";
      }
    } else if (action.actionName === "decode_latest_clipboard") {
      mode = "decode";
      const snap = await fetchClipboardSnapshot("");
      const latestImg = snap.items.find((it) => it.kind === "image");
      if (!latestImg) {
        effects.push({ type: "toast", tone: "warn", text: "剪贴板中没有图片" });
      } else {
        const b64 = await loadClipboardImageBase64(latestImg.id);
        if (b64) {
          decodeImageBase64 = b64;
          decodeImageMime = "image/png";
          decodeImageName = "剪贴板图片.png";
          decodeAttempted = true;
          const res = await decodeQrImageBase64(b64);
          decodedItems = res.results;
          decodeError = res.error ?? "";
        }
      }
    } else if (action.actionName === "open_decoded_url") {
      const primary = typeof dm.decodedPrimary === "string" ? dm.decodedPrimary : "";
      if (primary) effects.push({ type: "open_url", url: primary });
      return { messages: [], effects };
    } else if (action.actionName === "open_decoded_json") {
      const primary = typeof dm.decodedPrimary === "string" ? dm.decodedPrimary : "";
      if (primary) {
        effects.push({ type: "open_tool", toolId: "keyline.json-viewer", initialInput: { text: primary } });
      }
      return { messages: [], effects };
    }

    return {
      messages: buildQrSurface({
        mode,
        text,
        decodeImageBase64,
        decodeImageMime,
        decodeImageName,
        decodedItems,
        decodeError,
        decodeAttempted,
        inline,
        inlineEditing,
      }),
      effects,
    };
  },
};

/* ============================================================================
   4. 文本对比 (keyline.diff)
   ============================================================================ */

const DIFF_SURFACE = "keyline.diff";

function buildDiffSurface(state: {
  before: string;
  after: string;
  viewMode: "edit" | "side-by-side" | "unified";
  inline?: boolean;
}): A2UIMessage[] {
  const hasContent = Boolean(state.before || state.after);
  const diff = computeTextDiff(state.before, state.after);
  const summaryLabel = !hasContent
    ? ""
    : diff.stats.identical
      ? "完全一致"
      : `+${diff.stats.added + diff.stats.modified}  -${diff.stats.removed + diff.stats.modified}`;

  const components: A2UIComponent[] = [
    {
      id: "root",
      type: "Column",
      gap: "md",
      grow: true,
      children: ["toolbar", "inputs_only", "edit_split", "diff_full"],
    },
    {
      id: "toolbar",
      type: "Toolbar",
      border: "none",
      leftIds: ["view_tabs"],
      rightIds: ["summary_badge", "btn_swap", "btn_clear"],
    },
    {
      id: "view_tabs",
      type: "Tabs",
      value: { path: "/viewMode" },
      action: { name: "update" },
      options: [
        { value: "edit", label: "输入" },
        { value: "side-by-side", label: "并排对比" },
        { value: "unified", label: "统一视图" },
      ],
    },
    {
      id: "summary_badge",
      type: "Badge",
      label: { path: "/summaryLabel" },
      tone: diff.stats.identical ? "ok" : "accent",
      visible: { path: "/hasContent" },
    },
    {
      id: "btn_swap",
      type: "Button",
      label: "互换",
      variant: "text",
      size: "small",
      action: { name: "swap" },
      visible: { path: "/hasContent" },
    },
    {
      id: "btn_clear",
      type: "Button",
      label: "清空",
      variant: "text",
      size: "small",
      action: { name: "clear" },
      visible: { path: "/hasContent" },
    },

    /* Clean full-height inputs when empty */
    {
      id: "inputs_only",
      type: "SplitPane",
      direction: "horizontal",
      ratio: 0.5,
      leftId: "before_input",
      rightId: "after_input",
      visible: { path: "/isEditEmpty" },
    },

    /* Input View with live diff below once content is present */
    {
      id: "edit_split",
      type: "SplitPane",
      direction: "vertical",
      ratio: 0.44,
      leftId: "inputs_split",
      rightId: "diff_inline",
      visible: { path: "/isEditWithDiff" },
    },
    {
      id: "inputs_split",
      type: "SplitPane",
      direction: "horizontal",
      ratio: 0.5,
      leftId: "before_input",
      rightId: "after_input",
    },
    {
      id: "before_input",
      type: "TextArea",
      value: { path: "/before" },
      placeholder: "原文本…",
      mono: true,
      grow: true,
      debounceMs: 140,
      changeAction: { name: "update" },
    },
    {
      id: "after_input",
      type: "TextArea",
      value: { path: "/after" },
      placeholder: "新文本…",
      mono: true,
      grow: true,
      debounceMs: 140,
      changeAction: { name: "update" },
    },
    {
      id: "diff_inline",
      type: "DiffView",
      before: { path: "/before" },
      after: { path: "/after" },
      mode: "side-by-side",
      beforeLabel: "原文本",
      afterLabel: "新文本",
    },

    /* Fullscreen Diff View */
    {
      id: "diff_full",
      type: "DiffView",
      before: { path: "/before" },
      after: { path: "/after" },
      mode: { path: "/diffRenderMode" },
      beforeLabel: "原文本",
      afterLabel: "新文本",
      visible: { path: "/isDiffOnly" },
    },
  ];

  return [
    {
      createSurface: {
        surfaceId: DIFF_SURFACE,
        rootId: "root",
        title: "文本对比",
        layout: state.inline && state.viewMode !== "edit" ? "compact" : "split",
      },
    },
    { updateComponents: { surfaceId: DIFF_SURFACE, components, replace: true } },
    {
      updateDataModel: {
        surfaceId: DIFF_SURFACE,
        value: {
          before: state.before,
          after: state.after,
          viewMode: state.viewMode,
          diffRenderMode: state.viewMode === "unified" ? "unified" : "side-by-side",
          isEditEmpty: state.viewMode === "edit" && !hasContent,
          isEditWithDiff: state.viewMode === "edit" && hasContent,
          isDiffOnly: state.viewMode !== "edit",
          hasContent,
          summaryLabel,
        },
      },
    },
  ];
}

export const diffToolController: BuiltinA2UIController = {
  toolId: "keyline.diff",
  async init(initialInput = {}, options) {
    const inline = options?.presentation === "inline";
    const before = typeof initialInput.before === "string"
      ? initialInput.before
      : typeof initialInput.left === "string"
        ? initialInput.left
        : typeof initialInput.old === "string"
          ? initialInput.old
          : "";
    const after = typeof initialInput.after === "string"
      ? initialInput.after
      : typeof initialInput.right === "string"
        ? initialInput.right
        : typeof initialInput.new === "string"
          ? initialInput.new
          : "";
    const reqMode = typeof initialInput.viewMode === "string" ? initialInput.viewMode.trim().toLowerCase() : "";
    const viewMode: "edit" | "side-by-side" | "unified" =
      reqMode === "unified"
        ? "unified"
        : reqMode === "side-by-side"
          ? "side-by-side"
          : reqMode === "edit"
            ? "edit"
            : before && after
              ? "side-by-side"
              : "edit";
    return {
      messages: buildDiffSurface({ before, after, viewMode, inline }),
    };
  },
  async onAction(action, options) {
    const inline = options?.presentation === "inline";
    const dm = action.dataModel;
    let before = typeof dm.before === "string" ? dm.before : "";
    let after = typeof dm.after === "string" ? dm.after : "";
    const viewMode = (dm.viewMode === "side-by-side" || dm.viewMode === "unified" ? dm.viewMode : "edit") as "edit" | "side-by-side" | "unified";

    if (action.actionName === "swap") {
      const tmp = before;
      before = after;
      after = tmp;
    } else if (action.actionName === "clear") {
      before = "";
      after = "";
    }

    return {
      messages: buildDiffSurface({ before, after, viewMode, inline }),
    };
  },
};

/* ============================================================================
   5. 屏幕取色与色板 (keyline.color-picker)
   ============================================================================ */

const COLOR_SURFACE = "keyline.color-picker";

function buildColorSwatchSvgDataUrl(hex: string): string {
  const safe = /^#[0-9A-F]{6}$/i.test(hex) ? hex : "#2563EB";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="96" viewBox="0 0 320 96"><rect width="320" height="96" rx="14" fill="${safe}" /><text x="16" y="78" fill="#ffffff" font-family="ui-monospace, monospace" font-size="18" font-weight="600" opacity="0.92">${safe}</text></svg>`;
  return svgToDataUrl(svg);
}

function buildColorPickerSurface(colorInput: string, history: string[], inline = false): A2UIMessage[] {
  const parsed = parseColorString(colorInput);
  const effectiveHex = parsed?.hex ?? "#2563EB";
  const kvItems = parsed
    ? [
        { label: "HEX", value: parsed.hex, mono: true },
        { label: "RGB", value: parsed.rgb, mono: true },
        { label: "HSL", value: parsed.hsl, mono: true },
        { label: "白底对比度", value: `${parsed.contrastWhite}:1 (${parsed.wcagOnWhite})`, mono: true },
        { label: "黑底对比度", value: `${parsed.contrastBlack}:1 (${parsed.wcagOnBlack})`, mono: true },
        { label: "CSS 变量", value: `--brand-color: ${parsed.hex};`, mono: true },
      ]
    : [{ label: "状态", value: "请输入有效色值（如 #2563EB、rgb(37,99,235)、hsl(221,83%,53%)）" }];

  const paletteRows = (parsed?.palette ?? []).map((p) => ({
    id: p.hex,
    step: p.step,
    hex: p.hex,
    rgb: p.rgb,
  }));

  const components: A2UIComponent[] = [
    { id: "root", type: "Column", children: ["toolbar", "body"], gap: "none", padding: "none", grow: true },
    {
      id: "toolbar",
      type: "Toolbar",
      leftIds: ["input_color", "btn_sample"],
      rightIds: ["btn_copy_hex", "btn_copy_rgb", "btn_copy_hsl"],
      border: "bottom",
    },
    {
      id: "input_color",
      type: "TextField",
      value: { path: "/colorInput" },
      placeholder: "#2563EB / rgb(37, 99, 235)",
      mono: true,
      changeAction: { name: "set_color" },
      debounceMs: 60,
    },
    { id: "btn_sample", type: "Button", label: "屏幕取色", variant: "filled", action: { name: "sample_screen" } },
    { id: "btn_copy_hex", type: "Button", label: "复制 HEX", variant: "capsule", action: { name: "copy_value", context: { text: effectiveHex } } },
    { id: "btn_copy_rgb", type: "Button", label: "复制 RGB", variant: "capsule", action: { name: "copy_value", context: { text: parsed?.rgb ?? "" } } },
    { id: "btn_copy_hsl", type: "Button", label: "复制 HSL", variant: "text", action: { name: "copy_value", context: { text: parsed?.hsl ?? "" } } },
    { id: "body", type: "Column", children: ["preview_card", "palette_card"], gap: "md", padding: "md", scroll: true, grow: true },
    { id: "preview_card", type: "Card", title: "当前色值与 WCAG 可读性", children: ["swatch_img", "kv_info"], padding: "md" },
    { id: "swatch_img", type: "ImageView", src: { path: "/swatchSrc" }, alt: effectiveHex, maxHeight: 96 },
    { id: "kv_info", type: "KeyValue", items: { path: "/kvItems" }, layout: "grid" },
    { id: "palette_card", type: "Card", title: "阶梯色板（点击任一行复制 HEX）", children: ["palette_table"], padding: "md" },
    {
      id: "palette_table",
      type: "Table",
      columns: [
        { key: "step", label: "色阶", width: "120px" },
        { key: "hex", label: "HEX", mono: true },
        { key: "rgb", label: "RGB", mono: true },
      ],
      rows: { path: "/paletteRows" },
      rowAction: { name: "pick_palette_row" },
    },
  ];

  return [
    { createSurface: { surfaceId: COLOR_SURFACE, rootId: "root", title: "屏幕取色与色板", layout: inline ? "compact" : "panel" } },
    { updateComponents: { surfaceId: COLOR_SURFACE, components, replace: true } },
    {
      updateDataModel: {
        surfaceId: COLOR_SURFACE,
        value: {
          colorInput,
          swatchSrc: buildColorSwatchSvgDataUrl(effectiveHex),
          kvItems,
          paletteRows,
          history,
        },
      },
    },
  ];
}

export const colorPickerController: BuiltinA2UIController = {
  toolId: "keyline.color-picker",
  async init(initialInput = {}, options) {
    const inline = options?.presentation === "inline";
    const initialColor = typeof initialInput.color === "string" && initialInput.color.trim()
      ? initialInput.color.trim()
      : "#2563EB";
    return { messages: buildColorPickerSurface(initialColor, [initialColor], inline) };
  },
  async onAction(action, options) {
    const inline = options?.presentation === "inline";
    const dm = action.dataModel;
    const history = Array.isArray(dm.history) ? dm.history.filter((v): v is string => typeof v === "string") : [];
    let colorInput = typeof dm.colorInput === "string" ? dm.colorInput : "#2563EB";
    const effects: A2UIEffect[] = [];

    if (action.actionName === "set_color") {
      colorInput = typeof action.context.value === "string" ? action.context.value : colorInput;
    } else if (action.actionName === "sample_screen") {
      if (!isTauri()) {
        effects.push({ type: "toast", tone: "warn", text: "请在 Keyline 桌面端中使用原生屏幕取色器。" });
      } else {
        try {
          const picked = await invoke<string | null>("sample_screen_color");
          if (picked) {
            colorInput = picked.toUpperCase();
            if (!history.includes(colorInput)) history.unshift(colorInput);
            effects.push({ type: "copy_text", text: colorInput });
            effects.push({ type: "toast", tone: "ok", text: `已取色并复制 ${colorInput}` });
          }
        } catch (err) {
          effects.push({ type: "toast", tone: "error", text: typeof err === "string" ? err : "屏幕取色失败。" });
        }
      }
    } else if (action.actionName === "copy_value") {
      const text = typeof action.context.text === "string" ? action.context.text : "";
      if (text) {
        effects.push({ type: "copy_text", text });
        effects.push({ type: "toast", tone: "ok", text: `已复制 ${text}` });
      }
    } else if (action.actionName === "pick_palette_row") {
      const row = action.context.row as Record<string, unknown> | undefined;
      const hex = typeof row?.hex === "string" ? row.hex : "";
      if (hex) {
        colorInput = hex;
        effects.push({ type: "copy_text", text: hex });
        effects.push({ type: "toast", tone: "ok", text: `已复制色阶 ${hex}` });
      }
    }

    return { messages: buildColorPickerSurface(colorInput, history.slice(0, 12), inline), effects };
  },
};

/* ============================================================================
   6. 计算与单位换算 (keyline.calc-converter)
   ============================================================================ */

const CALC_SURFACE = "keyline.calc-converter";

function buildCalcSurface(state: {
  tab: "calc" | "unit" | "encode";
  expr: string;
  unitVal: string;
  unitFrom: string;
  encodeText: string;
  encodeMode: "b64_enc" | "b64_dec" | "url_enc" | "url_dec" | "ts_to_iso";
  inline?: boolean;
}): A2UIMessage[] {
  const mathRes = state.expr.trim() ? evaluateSafeMathExpression(state.expr) : null;
  const calcKv = mathRes
    ? (mathRes.ok
        ? [
            { label: "计算结果", value: mathRes.formatted, mono: true },
            { label: "十六进制 (取整)", value: `0x${Math.trunc(mathRes.value).toString(16).toUpperCase()}`, mono: true },
            { label: "科学计数", value: mathRes.value.toExponential(4), mono: true },
          ]
        : [{ label: "提示", value: mathRes.error }])
    : [{ label: "示例", value: "(1280 * 0.75) + sqrt(144) · 支持 ^ % pi e sin cos log ln", mono: true }];

  const unitNum = Number(state.unitVal);
  const unitBatch = Number.isFinite(unitNum) && state.unitVal.trim() !== ""
    ? convertUnitBatch(unitNum, state.unitFrom)
    : null;
  const unitRows = (unitBatch?.conversions ?? []).map((c) => ({
    id: c.unit,
    unit: c.unit,
    value: c.value,
  }));

  let encodedOut = "";
  const rawEnc = state.encodeText;
  if (rawEnc.trim()) {
    try {
      if (state.encodeMode === "b64_enc") encodedOut = btoa(unescape(encodeURIComponent(rawEnc)));
      else if (state.encodeMode === "b64_dec") encodedOut = decodeURIComponent(escape(atob(rawEnc.trim())));
      else if (state.encodeMode === "url_enc") encodedOut = encodeURIComponent(rawEnc);
      else if (state.encodeMode === "url_dec") encodedOut = decodeURIComponent(rawEnc);
      else if (state.encodeMode === "ts_to_iso") {
        const num = Number(rawEnc.trim());
        const ms = Math.abs(num) < 1e12 ? num * 1000 : num;
        const d = new Date(ms);
        encodedOut = Number.isNaN(d.getTime())
          ? "无效时间戳"
          : `ISO: ${d.toISOString()}\n本地: ${d.toLocaleString("zh-CN", { hour12: false })}\n秒级: ${Math.floor(d.getTime() / 1000)}`;
      }
    } catch (err) {
      encodedOut = `转换失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  const components: A2UIComponent[] = [
    { id: "root", type: "Column", children: ["toolbar", "body"], gap: "none", padding: "none", grow: true },
    { id: "toolbar", type: "Toolbar", leftIds: ["tabs"], rightIds: ["btn_now"], border: "bottom" },
    {
      id: "tabs",
      type: "Tabs",
      value: { path: "/tab" },
      options: [
        { value: "calc", label: "科学计算" },
        { value: "unit", label: "单位换算" },
        { value: "encode", label: "编码 / 时间戳" },
      ],
      action: { name: "switch_tab" },
    },
    { id: "btn_now", type: "Button", label: "当前时间戳", variant: "capsule", action: { name: "insert_now_ts" } },
    { id: "body", type: "Column", children: ["calc_box", "unit_box", "encode_box"], gap: "md", padding: "md", scroll: true, grow: true },

    { id: "calc_box", type: "Column", visible: { path: "/isCalc" }, children: ["expr_field", "calc_kv", "calc_copy_row"], gap: "sm" },
    {
      id: "expr_field",
      type: "TextField",
      label: "表达式",
      value: { path: "/expr" },
      placeholder: "例如 (1280 * 0.75) + sqrt(144)",
      mono: true,
      changeAction: { name: "refresh" },
      debounceMs: 50,
    },
    { id: "calc_kv", type: "KeyValue", items: { path: "/calcKv" }, layout: "grid" },
    { id: "calc_copy_row", type: "Row", children: ["btn_copy_calc"], gap: "sm" },
    {
      id: "btn_copy_calc",
      type: "Button",
      label: "复制结果",
      variant: "filled",
      disabled: !(mathRes && mathRes.ok),
      action: { name: "copy_text", context: { text: mathRes && mathRes.ok ? mathRes.formatted : "" } },
    },

    { id: "unit_box", type: "Column", visible: { path: "/isUnit" }, children: ["unit_row", "unit_table"], gap: "sm", grow: true },
    { id: "unit_row", type: "Row", children: ["unit_val_field", "unit_select"], gap: "sm", align: "end" },
    {
      id: "unit_val_field",
      type: "TextField",
      label: "数值",
      value: { path: "/unitVal" },
      inputType: "number",
      mono: true,
      grow: true,
      changeAction: { name: "refresh" },
      debounceMs: 50,
    },
    {
      id: "unit_select",
      type: "Select",
      label: "单位",
      value: { path: "/unitFrom" },
      options: [
        { value: "km", label: "km (千米)" },
        { value: "m", label: "m (米)" },
        { value: "mi", label: "mi (英里)" },
        { value: "kg", label: "kg (千克)" },
        { value: "lb", label: "lb (磅)" },
        { value: "gb", label: "GB (千兆字节)" },
        { value: "mb", label: "MB (兆字节)" },
        { value: "c", label: "°C (摄氏度)" },
        { value: "f", label: "°F (华氏度)" },
      ],
      changeAction: { name: "refresh" },
    },
    {
      id: "unit_table",
      type: "Table",
      columns: [
        { key: "unit", label: "目标单位", width: "160px" },
        { key: "value", label: "换算值（点击行复制）", mono: true },
      ],
      rows: { path: "/unitRows" },
      rowAction: { name: "copy_unit_row" },
    },

    { id: "encode_box", type: "Column", visible: { path: "/isEncode" }, children: ["enc_select", "enc_input", "enc_out"], gap: "sm", grow: true },
    {
      id: "enc_select",
      type: "Select",
      label: "模式",
      value: { path: "/encodeMode" },
      options: [
        { value: "b64_enc", label: "Base64 编码" },
        { value: "b64_dec", label: "Base64 解码" },
        { value: "url_enc", label: "URL 编码" },
        { value: "url_dec", label: "URL 解码" },
        { value: "ts_to_iso", label: "Unix 时间戳 → 日期" },
      ],
      changeAction: { name: "refresh" },
    },
    {
      id: "enc_input",
      type: "TextArea",
      label: "输入文本",
      value: { path: "/encodeText" },
      rows: 4,
      mono: true,
      changeAction: { name: "refresh" },
      debounceMs: 60,
    },
    { id: "enc_out", type: "CodeBlock", title: "输出", code: { path: "/encodedOut" }, copyable: true, emptyText: "输入内容后实时转换" },
  ];

  return [
    { createSurface: { surfaceId: CALC_SURFACE, rootId: "root", title: "计算与单位换算", layout: state.inline ? "compact" : "panel" } },
    { updateComponents: { surfaceId: CALC_SURFACE, components, replace: true } },
    {
      updateDataModel: {
        surfaceId: CALC_SURFACE,
        value: {
          ...state,
          isCalc: state.tab === "calc",
          isUnit: state.tab === "unit",
          isEncode: state.tab === "encode",
          calcKv,
          unitRows,
          encodedOut,
        },
      },
    },
  ];
}

export const calcConverterController: BuiltinA2UIController = {
  toolId: "keyline.calc-converter",
  async init(initialInput = {}, options) {
    const inline = options?.presentation === "inline";
    const expr = typeof initialInput.expression === "string" ? initialInput.expression : "(1280 * 0.75) + sqrt(144)";
    const unitVal = initialInput.value !== undefined ? String(initialInput.value) : "10";
    const unitFrom = typeof initialInput.unit === "string" && initialInput.unit ? initialInput.unit.toLowerCase() : "km";
    const tab = initialInput.value !== undefined && initialInput.unit ? "unit" : "calc";
    return {
      messages: buildCalcSurface({ tab, expr, unitVal, unitFrom, encodeText: "", encodeMode: "b64_enc", inline }),
    };
  },
  async onAction(action, options) {
    const inline = options?.presentation === "inline";
    const dm = action.dataModel;
    let tab = (dm.tab === "unit" || dm.tab === "encode" ? dm.tab : "calc") as "calc" | "unit" | "encode";
    const expr = typeof dm.expr === "string" ? dm.expr : "";
    const unitVal = typeof dm.unitVal === "string" ? dm.unitVal : "10";
    const unitFrom = typeof dm.unitFrom === "string" ? dm.unitFrom : "km";
    let encodeText = typeof dm.encodeText === "string" ? dm.encodeText : "";
    let encodeMode = (
      dm.encodeMode === "b64_dec" || dm.encodeMode === "url_enc" || dm.encodeMode === "url_dec" || dm.encodeMode === "ts_to_iso"
        ? dm.encodeMode
        : "b64_enc"
    ) as "b64_enc" | "b64_dec" | "url_enc" | "url_dec" | "ts_to_iso";
    const effects: A2UIEffect[] = [];

    if (action.actionName === "switch_tab" && typeof action.context.value === "string") {
      tab = action.context.value as "calc" | "unit" | "encode";
    } else if (action.actionName === "insert_now_ts") {
      tab = "encode";
      encodeMode = "ts_to_iso";
      encodeText = String(Math.floor(Date.now() / 1000));
      effects.push({ type: "copy_text", text: encodeText });
      effects.push({ type: "toast", tone: "ok", text: `已复制当前 Unix 时间戳 ${encodeText}` });
    } else if (action.actionName === "copy_text") {
      const text = typeof action.context.text === "string" ? action.context.text : "";
      if (text) {
        effects.push({ type: "copy_text", text });
        effects.push({ type: "toast", tone: "ok", text: `已复制 ${text}` });
      }
    } else if (action.actionName === "copy_unit_row") {
      const row = action.context.row as Record<string, unknown> | undefined;
      if (row && typeof row.value === "string") {
        effects.push({ type: "copy_text", text: `${row.value} ${String(row.unit ?? "")}`.trim() });
        effects.push({ type: "toast", tone: "ok", text: `已复制 ${row.value} ${String(row.unit ?? "")}` });
      }
    }

    return {
      messages: buildCalcSurface({ tab, expr, unitVal, unitFrom, encodeText, encodeMode, inline }),
      effects,
    };
  },
};

/* ============================================================================
   7. 图片压缩与转换 (keyline.image-compressor)
   ============================================================================ */

const IMG_COMPRESS_SURFACE = "keyline.image-compressor";

async function compressImageDataUrl(
  srcDataUrl: string,
  format: "webp" | "jpeg" | "png",
  qualityPct: number,
  maxWidth: number,
): Promise<{ outputDataUrl: string; outputBase64: string; width: number; height: number; outputBytes: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        let w = img.naturalWidth || img.width;
        let h = img.naturalHeight || img.height;
        if (maxWidth > 0 && w > maxWidth) {
          h = Math.max(1, Math.round((h * maxWidth) / w));
          w = maxWidth;
        }
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("无法初始化画布。");
        if (format === "jpeg") {
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, w, h);
        }
        ctx.drawImage(img, 0, 0, w, h);
        const mime = format === "png" ? "image/png" : format === "jpeg" ? "image/jpeg" : "image/webp";
        const q = Math.max(0.1, Math.min(1, qualityPct / 100));
        const outputDataUrl = canvas.toDataURL(mime, format === "png" ? undefined : q);
        const outputBase64 = outputDataUrl.split(",")[1] ?? "";
        const outputBytes = Math.floor((outputBase64.length * 3) / 4);
        resolve({ outputDataUrl, outputBase64, width: w, height: h, outputBytes });
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => reject(new Error("无法加载该图片，请确认文件格式有效。"));
    img.src = srcDataUrl;
  });
}

function buildImageCompressorSurface(state: {
  srcDataUrl: string;
  filename: string;
  origBytes: number;
  format: "webp" | "jpeg" | "png";
  quality: string;
  maxWidth: string;
  outputDataUrl: string;
  outputBase64: string;
  outputBytes: number;
  dimensions: string;
}): A2UIMessage[] {
  const savedPct = state.origBytes > 0 && state.outputBytes > 0
    ? Math.max(0, Math.round((1 - state.outputBytes / state.origBytes) * 100))
    : 0;
  const statsKv = state.outputBytes > 0
    ? [
        { label: "原图大小", value: formatBytes(state.origBytes), mono: true },
        { label: "压缩后大小", value: formatBytes(state.outputBytes), mono: true },
        { label: "输出尺寸", value: state.dimensions, mono: true },
        { label: "格式", value: state.format.toUpperCase(), mono: true },
      ]
    : [{ label: "说明", value: "拖入或选择一张图片，自动在本地完成压缩与格式转换（不上传云端）" }];

  const components: A2UIComponent[] = [
    { id: "root", type: "Column", children: ["toolbar", "body"], gap: "none", padding: "none", grow: true },
    { id: "toolbar", type: "Toolbar", leftIds: ["fmt_select", "qual_select", "width_select"], rightIds: ["btn_save"], border: "bottom" },
    {
      id: "fmt_select",
      type: "Select",
      label: "格式",
      value: { path: "/format" },
      options: [
        { value: "webp", label: "WebP（推荐）" },
        { value: "jpeg", label: "JPEG" },
        { value: "png", label: "PNG" },
      ],
      changeAction: { name: "recompress" },
    },
    {
      id: "qual_select",
      type: "Select",
      label: "质量",
      value: { path: "/quality" },
      options: [
        { value: "92", label: "高质量 92%" },
        { value: "82", label: "均衡 82%" },
        { value: "68", label: "轻量 68%" },
        { value: "50", label: "极致 50%" },
      ],
      changeAction: { name: "recompress" },
    },
    {
      id: "width_select",
      type: "Select",
      label: "最大宽度",
      value: { path: "/maxWidth" },
      options: [
        { value: "0", label: "保持原尺寸" },
        { value: "1920", label: "≤ 1920px" },
        { value: "1280", label: "≤ 1280px" },
        { value: "800", label: "≤ 800px" },
      ],
      changeAction: { name: "recompress" },
    },
    {
      id: "btn_save",
      type: "Button",
      label: "导出图片",
      variant: "filled",
      disabled: !state.outputBase64,
      action: { name: "save_output" },
    },
    { id: "body", type: "Column", children: ["drop", "progress", "stats_kv"], gap: "md", padding: "md", scroll: true, grow: true },
    {
      id: "drop",
      type: "FileDrop",
      accept: "image",
      label: "拖入图片或点击选择本地图片",
      hint: "支持 PNG / JPEG / WebP，纯本地 Canvas 处理",
      previewSrc: { path: "/outputDataUrl" },
      pickNativeImage: true,
      clearLabel: "清空图片",
      clearAction: { name: "clear" },
      action: { name: "load_image" },
    },
    {
      id: "progress",
      type: "Progress",
      visible: state.outputBytes > 0,
      value: savedPct,
      max: 100,
      label: "体积压缩率",
      detail: `节省 ${savedPct}%`,
      tone: savedPct >= 30 ? "ok" : "accent",
    },
    { id: "stats_kv", type: "KeyValue", items: { path: "/statsKv" }, layout: "grid" },
  ];

  return [
    { createSurface: { surfaceId: IMG_COMPRESS_SURFACE, rootId: "root", title: "图片压缩与转换", layout: "panel" } },
    { updateComponents: { surfaceId: IMG_COMPRESS_SURFACE, components, replace: true } },
    { updateDataModel: { surfaceId: IMG_COMPRESS_SURFACE, value: { ...state, statsKv } } },
  ];
}

export const imageCompressorController: BuiltinA2UIController = {
  toolId: "keyline.image-compressor",
  async init(initialInput = {}) {
    const format = (initialInput.format === "jpeg" || initialInput.format === "png" ? initialInput.format : "webp") as "webp" | "jpeg" | "png";
    const quality = String(typeof initialInput.quality === "number" ? initialInput.quality : 82);
    return {
      messages: buildImageCompressorSurface({
        srcDataUrl: "",
        filename: "compressed",
        origBytes: 0,
        format,
        quality,
        maxWidth: "0",
        outputDataUrl: "",
        outputBase64: "",
        outputBytes: 0,
        dimensions: "",
      }),
    };
  },
  async onAction(action) {
    const dm = action.dataModel;
    let srcDataUrl = typeof dm.srcDataUrl === "string" ? dm.srcDataUrl : "";
    let filename = typeof dm.filename === "string" ? dm.filename : "compressed";
    let origBytes = typeof dm.origBytes === "number" ? dm.origBytes : 0;
    const format = (dm.format === "jpeg" || dm.format === "png" ? dm.format : "webp") as "webp" | "jpeg" | "png";
    const quality = typeof dm.quality === "string" ? dm.quality : "82";
    const maxWidth = typeof dm.maxWidth === "string" ? dm.maxWidth : "0";
    let outputDataUrl = typeof dm.outputDataUrl === "string" ? dm.outputDataUrl : "";
    let outputBase64 = typeof dm.outputBase64 === "string" ? dm.outputBase64 : "";
    let outputBytes = typeof dm.outputBytes === "number" ? dm.outputBytes : 0;
    let dimensions = typeof dm.dimensions === "string" ? dm.dimensions : "";
    const effects: A2UIEffect[] = [];

    if (action.actionName === "clear") {
      srcDataUrl = "";
      origBytes = 0;
      outputDataUrl = "";
      outputBase64 = "";
      outputBytes = 0;
      dimensions = "";
    } else if (action.actionName === "save_output") {
      if (outputBase64) {
        const stem = filename.replace(/\.[^.]+$/, "") || "image";
        effects.push({ type: "save_file", filename: `${stem}.${format}`, base64: outputBase64 });
      }
    } else if (action.actionName === "load_image" || action.actionName === "recompress") {
      if (action.actionName === "load_image") {
        const dataUrl = typeof action.context.dataUrl === "string" ? action.context.dataUrl : "";
        const b64 = typeof action.context.base64 === "string" ? action.context.base64 : "";
        const mime = typeof action.context.mimeType === "string" ? action.context.mimeType : "image/png";
        srcDataUrl = dataUrl || (b64 ? `data:${mime};base64,${b64}` : "");
        filename = typeof action.context.name === "string" && action.context.name ? action.context.name : "image.png";
        const rawB64 = srcDataUrl.split(",")[1] ?? b64;
        origBytes = typeof action.context.size === "number" && action.context.size > 0
          ? action.context.size
          : Math.floor((rawB64.length * 3) / 4);
      }
      if (srcDataUrl) {
        try {
          const res = await compressImageDataUrl(srcDataUrl, format, Number(quality) || 82, Number(maxWidth) || 0);
          outputDataUrl = res.outputDataUrl;
          outputBase64 = res.outputBase64;
          outputBytes = res.outputBytes;
          dimensions = `${res.width} × ${res.height}`;
        } catch (err) {
          effects.push({ type: "toast", tone: "error", text: err instanceof Error ? err.message : "图片压缩失败。" });
        }
      }
    }

    return {
      messages: buildImageCompressorSurface({
        srcDataUrl, filename, origBytes, format, quality, maxWidth,
        outputDataUrl, outputBase64, outputBytes, dimensions,
      }),
      effects,
    };
  },
};

/* ============================================================================
   8. 本地文件速查 (keyline.quick-files)
   ============================================================================ */

const QUICK_FILES_SURFACE = "keyline.quick-files";

interface LocalFileHitRow {
  id: string;
  name: string;
  kind: string;
  parent: string;
  path: string;
}

function buildQuickFilesSurface(query: string, rows: LocalFileHitRow[], selectedPath: string): A2UIMessage[] {
  const components: A2UIComponent[] = [
    { id: "root", type: "Column", children: ["toolbar", "body"], gap: "none", padding: "none", grow: true },
    { id: "toolbar", type: "Toolbar", leftIds: ["search_field"], rightIds: ["btn_open", "btn_reveal", "btn_copy_path"], border: "bottom" },
    {
      id: "search_field",
      type: "TextField",
      inputType: "search",
      value: { path: "/query" },
      placeholder: "输入文件名关键词（检索桌面 / 文档 / 下载 / 代码目录）…",
      autoFocus: true,
      clearable: true,
      grow: true,
      changeAction: { name: "search" },
      submitAction: { name: "search" },
      debounceMs: 140,
    },
    { id: "btn_open", type: "Button", label: "打开", variant: "filled", disabled: !selectedPath, action: { name: "open_selected" } },
    { id: "btn_reveal", type: "Button", label: "在访达显示", variant: "capsule", disabled: !selectedPath, action: { name: "reveal_selected" } },
    { id: "btn_copy_path", type: "Button", label: "复制路径", variant: "text", disabled: !selectedPath, action: { name: "copy_selected" } },
    { id: "body", type: "Column", children: ["files_table"], gap: "sm", padding: "md", grow: true },
    {
      id: "files_table",
      type: "Table",
      columns: [
        { key: "name", label: "名称", sortable: true },
        { key: "kind", label: "类型", width: "74px", sortable: true },
        { key: "parent", label: "所在目录", mono: true, sortable: true },
      ],
      rows: { path: "/rows" },
      sortable: true,
      grow: true,
      emptyText: query.trim() ? "未找到匹配的本地文件" : "输入关键词立即搜索本机常用目录（0 Token）",
      rowAction: { name: "select_row" },
    },
  ];

  return [
    { createSurface: { surfaceId: QUICK_FILES_SURFACE, rootId: "root", title: "本地文件速查", layout: "panel" } },
    { updateComponents: { surfaceId: QUICK_FILES_SURFACE, components, replace: true } },
    { updateDataModel: { surfaceId: QUICK_FILES_SURFACE, value: { query, rows, selectedPath } } },
  ];
}

export const quickFilesController: BuiltinA2UIController = {
  toolId: "keyline.quick-files",
  async init(initialInput = {}) {
    const query = typeof initialInput.query === "string" ? initialInput.query : "";
    let rows: LocalFileHitRow[] = [];
    if (query.trim() && isTauri()) {
      try {
        const hits = await invoke<{ name: string; path: string; parent: string; isDir: boolean }[]>("quick_search_local_files", { query, limit: 30 });
        rows = hits.map((h) => ({ id: h.path, name: h.name, kind: h.isDir ? "文件夹" : "文件", parent: h.parent, path: h.path }));
      } catch { /* ignore */ }
    }
    return { messages: buildQuickFilesSurface(query, rows, rows[0]?.path ?? "") };
  },
  async onAction(action) {
    const dm = action.dataModel;
    let query = typeof dm.query === "string" ? dm.query : "";
    let rows = Array.isArray(dm.rows) ? (dm.rows as LocalFileHitRow[]) : [];
    let selectedPath = typeof dm.selectedPath === "string" ? dm.selectedPath : "";
    const effects: A2UIEffect[] = [];

    if (action.actionName === "search") {
      if (typeof action.context.value === "string") query = action.context.value;
      if (!query.trim()) {
        rows = [];
        selectedPath = "";
      } else if (isTauri()) {
        try {
          const hits = await invoke<{ name: string; path: string; parent: string; isDir: boolean }[]>("quick_search_local_files", { query, limit: 30 });
          rows = hits.map((h) => ({ id: h.path, name: h.name, kind: h.isDir ? "文件夹" : "文件", parent: h.parent, path: h.path }));
          selectedPath = rows[0]?.path ?? "";
        } catch (err) {
          effects.push({ type: "toast", tone: "error", text: typeof err === "string" ? err : "搜索本地文件失败。" });
        }
      }
    } else if (action.actionName === "select_row") {
      const row = action.context.row as Record<string, unknown> | undefined;
      if (typeof row?.path === "string") {
        selectedPath = row.path;
        effects.push({ type: "toast", tone: "info", text: `已选中：${row.path}` });
      }
    } else if (action.actionName === "copy_selected" && selectedPath) {
      effects.push({ type: "copy_text", text: selectedPath });
      effects.push({ type: "toast", tone: "ok", text: "已复制文件路径" });
    } else if ((action.actionName === "open_selected" || action.actionName === "reveal_selected") && selectedPath && isTauri()) {
      try {
        await invoke("quick_open_local_path", { path: selectedPath, reveal: action.actionName === "reveal_selected" });
      } catch (err) {
        effects.push({ type: "toast", tone: "error", text: typeof err === "string" ? err : "打开路径失败。" });
      }
    }

    return { messages: buildQuickFilesSurface(query, rows, selectedPath), effects };
  },
};

/* ============================================================================
   Registry Lookup
   ============================================================================ */

const BUILTIN_CONTROLLERS = new Map<string, BuiltinA2UIController>([
  [clipboardHistoryController.toolId, clipboardHistoryController],
  [jsonToolController.toolId, jsonToolController],
  [qrCodeController.toolId, qrCodeController],
  [diffToolController.toolId, diffToolController],
  [colorPickerController.toolId, colorPickerController],
  [calcConverterController.toolId, calcConverterController],
  [imageCompressorController.toolId, imageCompressorController],
  [quickFilesController.toolId, quickFilesController],
]);

const BUILTIN_CONTROLLER_ALIASES: Record<string, string> = {
  clipboard: "keyline.clipboard-history",
  "clipboard-history": "keyline.clipboard-history",
  json: "keyline.json-viewer",
  "json-tool": "keyline.json-viewer",
  "json-viewer": "keyline.json-viewer",
  "json_viewer": "keyline.json-viewer",
  qr: "keyline.qr-code",
  qrcode: "keyline.qr-code",
  "qr-code": "keyline.qr-code",
  diff: "keyline.diff",
  "text-diff": "keyline.diff",
  color: "keyline.color-picker",
  "color-picker": "keyline.color-picker",
  calc: "keyline.calc-converter",
  calculator: "keyline.calc-converter",
  "calc-converter": "keyline.calc-converter",
  image: "keyline.image-compressor",
  "image-compressor": "keyline.image-compressor",
  files: "keyline.quick-files",
  "quick-files": "keyline.quick-files",
};

export function getBuiltinA2UIController(toolId: string): BuiltinA2UIController | undefined {
  const direct = BUILTIN_CONTROLLERS.get(toolId);
  if (direct) return direct;
  const canonical = BUILTIN_CONTROLLER_ALIASES[toolId.trim().toLowerCase()];
  return canonical ? BUILTIN_CONTROLLERS.get(canonical) : undefined;
}
