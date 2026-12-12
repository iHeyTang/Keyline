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
import { encodeQrMatrix, encodeQrSvg } from "../../packages/agent/qr-encode.ts";
import { computeTextDiff } from "../../packages/agent/text-diff.ts";

export interface BuiltinA2UIController {
  toolId: string;
  init(initialInput?: Record<string, unknown>): Promise<A2UIResponse>;
  onAction(action: A2UIUserAction): Promise<A2UIResponse>;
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

function buildJsonSurface(state: {
  source: string;
  mode: "format" | "minify" | "tree";
  expanded?: boolean;
  autoRepair?: boolean;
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
    { updateComponents: { surfaceId: JSON_SURFACE, components } },
    {
      updateDataModel: {
        surfaceId: JSON_SURFACE,
        value: {
          source: state.source,
          mode: state.mode,
          hasSource,
          hasError,
          canExpandNested,
          errorText,
          formatted: result?.formatted ?? "",
          parsed: isValid ? result?.parsed : undefined,
          showTree: isValid && state.mode === "tree",
          showCode: !hasError && !(isValid && state.mode === "tree"),
        },
      },
    },
  ];
}

export const jsonToolController: BuiltinA2UIController = {
  toolId: "keyline.json-viewer",
  async init(initialInput = {}) {
    let source = typeof initialInput.text === "string" ? initialInput.text : "";
    if (!source) {
      const clip = await readHostClipboardText();
      if (looksLikeJson(clip)) source = clip;
    }
    const mode = initialInput.operation === "minify" ? "minify" : "format";
    return {
      messages: buildJsonSurface({ source, mode }),
    };
  },
  async onAction(action) {
    const dm = action.dataModel;
    let source = typeof dm.source === "string" ? dm.source : "";
    const mode = (dm.mode === "minify" || dm.mode === "tree" ? dm.mode : "format") as "format" | "minify" | "tree";
    const effects: A2UIEffect[] = [];

    if (action.actionName === "clear") {
      source = "";
    } else if (action.actionName === "expand_nested") {
      const expanded = transformJson(source, { operation: "expand", indent: "2" });
      if (expanded.ok && expanded.formatted) {
        source = expanded.formatted;
        effects.push({ type: "toast", tone: "ok", text: "已展开嵌套 JSON" });
      }
    } else if (action.actionName === "repair") {
      const repaired = transformJson(source, { operation: "format", indent: "2", autoRepair: true });
      if (repaired.ok && repaired.formatted) {
        source = repaired.formatted;
        effects.push({ type: "toast", tone: "ok", text: "已修复并格式化" });
      } else {
        effects.push({ type: "toast", tone: "error", text: "未能自动修复，请检查语法" });
      }
    }

    return {
      messages: buildJsonSurface({ source, mode }),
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
    { updateComponents: { surfaceId: QR_SURFACE, components } },
    {
      updateDataModel: {
        surfaceId: QR_SURFACE,
        value: {
          mode: state.mode,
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
  async init(initialInput = {}) {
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
      }),
    };
  },
  async onAction(action) {
    const dm = action.dataModel;
    let mode = (dm.mode === "decode" ? "decode" : "generate") as "generate" | "decode";
    const text = typeof dm.text === "string" ? dm.text : "";
    let decodeImageBase64 = typeof dm.decodeImageBase64 === "string" ? dm.decodeImageBase64 : "";
    let decodeImageMime = typeof dm.decodeImageMime === "string" ? dm.decodeImageMime : "image/png";
    let decodeImageName = typeof dm.decodeImageName === "string" ? dm.decodeImageName : "";
    let decodedItems = Array.isArray(dm.decodedItems) ? (dm.decodedItems as string[]) : [];
    let decodeError = typeof dm.decodeError === "string" ? dm.decodeError : "";
    let decodeAttempted = Boolean(decodeImageBase64);
    const effects: A2UIEffect[] = [];

    if (action.actionName === "copy_png") {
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
    { createSurface: { surfaceId: DIFF_SURFACE, rootId: "root", title: "文本对比", layout: "split" } },
    { updateComponents: { surfaceId: DIFF_SURFACE, components } },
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
  async init(initialInput = {}) {
    const before = typeof initialInput.before === "string" ? initialInput.before : "";
    const after = typeof initialInput.after === "string" ? initialInput.after : "";
    const viewMode: "edit" | "side-by-side" = before && after ? "side-by-side" : "edit";
    return {
      messages: buildDiffSurface({ before, after, viewMode }),
    };
  },
  async onAction(action) {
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
      messages: buildDiffSurface({ before, after, viewMode }),
    };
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
]);

export function getBuiltinA2UIController(toolId: string): BuiltinA2UIController | undefined {
  return BUILTIN_CONTROLLERS.get(toolId);
}
