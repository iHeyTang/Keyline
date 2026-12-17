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
import { getIntlLocale, tr } from "../shared/i18n.ts";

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
  if (sec < 45) return tr("刚刚", "Just now");
  const min = Math.floor(sec / 60);
  if (min < 60) return tr("{min} 分钟前", "{min}m ago", { min });
  const hr = Math.floor(min / 60);
  if (hr < 24) return tr("{hr} 小时前", "{hr}h ago", { hr });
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
  if (!ctx) throw new Error(tr("无法创建二维码画布。", "Unable to initialize QR code canvas."));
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
      const dim = it.width && it.height ? `${it.width}×${it.height}` : tr("图片", "Image");
      return {
        id: it.id,
        title: tr("{pinPrefix}图片 · {dim}", "{pinPrefix}Image · {dim}", { pinPrefix, dim }),
        subtitle: it.bytes ? formatBytes(it.bytes) : "PNG",
        meta: it.pinned ? tr("已置顶", "Pinned") : formatRelativeTime(it.createdAt),
        icon: "image",
      };
    }
    const raw = (it.text ?? "").trim();
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const title = `${pinPrefix}${(lines[0] || tr("(空白文本)", "(Empty text)")).slice(0, 70)}`;
    const subtitle = lines.length > 1
      ? tr("{lines} 行 · {chars} 字", "{lines} lines · {chars} chars", { lines: lines.length, chars: raw.length })
      : tr("{chars} 字", "{chars} chars", { chars: raw.length });
    return {
      id: it.id,
      title,
      subtitle,
      meta: it.pinned ? tr("已置顶", "Pinned") : formatRelativeTime(it.createdAt),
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
      : tr("{time} · {chars} 字", "{time} · {chars} chars", {
          time: formatRelativeTime(selected.createdAt),
          chars: selectedText.length,
        })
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
      placeholder: tr("搜索剪贴板…", "Search clipboard…"),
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
        { value: "all", label: tr("全部", "All") },
        {
          value: "pinned",
          label: snap.pinnedCount
            ? tr("置顶 ({count})", "Pinned ({count})", { count: snap.pinnedCount })
            : tr("置顶", "Pinned"),
        },
        { value: "text", label: tr("文本", "Text") },
        { value: "image", label: tr("图片", "Images") },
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
        ? tr("未找到匹配记录", "No matching items")
        : state.filterKind === "pinned"
          ? tr("还没有置顶记录", "No pinned items yet")
          : tr("暂无剪贴板记录", "No clipboard history yet"),
      emptyDescription: state.query.trim()
        ? undefined
        : state.filterKind === "pinned"
          ? tr("选中常用内容点击「置顶」，清空历史时会自动保留", 'Select frequent items and click "Pin" to keep them when clearing history')
          : tr("复制文本或截图后会自动记录在这里", "Copied text and screenshots will appear here automatically"),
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
      label: tr("自动记录", "Auto-Record"),
      checked: { path: "/recording" },
      changeAction: { name: "toggle_recording" },
    },
    {
      id: "clear_btn",
      type: "Button",
      label: tr("清空", "Clear"),
      variant: "text",
      size: "small",
      action: { name: "ask_clear" },
      visible: { path: "/canAskClear" },
    },
    {
      id: "clear_confirm_btn",
      type: "Button",
      label: tr("清空未置顶", "Clear Unpinned"),
      variant: "filled",
      tone: "danger",
      size: "small",
      action: { name: "confirm_clear" },
      visible: { path: "/confirmClear" },
    },
    {
      id: "clear_cancel_btn",
      type: "Button",
      label: tr("取消", "Cancel"),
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
      title: tr("选择左侧记录预览", "Select an item to preview"),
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
      label: selectedPinned ? tr("取消置顶", "Unpin") : tr("置顶", "Pin"),
      variant: "text",
      size: "small",
      action: { name: "toggle_pin" },
    },
    {
      id: "btn_send_partner",
      type: "Button",
      label: tr("交给伙伴", "Send to Partner"),
      variant: "glass",
      size: "small",
      action: { name: "send_to_partner" },
    },
    {
      id: "btn_handoff_json",
      type: "Button",
      label: tr("JSON 工具", "JSON Tool"),
      variant: "glass",
      size: "small",
      action: { name: "open_in_json" },
      visible: { path: "/detail/isJson" },
    },
    {
      id: "btn_handoff_qr_gen",
      type: "Button",
      label: tr("生成二维码", "Create QR"),
      variant: "glass",
      size: "small",
      action: { name: "open_in_qr_generate" },
      visible: { path: "/detail/isUrl" },
    },
    {
      id: "btn_handoff_qr_decode",
      type: "Button",
      label: tr("识别二维码", "Scan QR"),
      variant: "glass",
      size: "small",
      action: { name: "open_in_qr_decode" },
      visible: { path: "/detail/isImage" },
    },
    {
      id: "btn_delete",
      type: "Button",
      label: tr("删除", "Delete"),
      variant: "text",
      tone: "danger",
      size: "small",
      action: { name: "delete_selected" },
    },
    {
      id: "btn_copy",
      type: "Button",
      label: tr("复制", "Copy"),
      variant: state.invokedFromGlobalShortcut ? "glass" : "filled",
      size: "small",
      action: { name: "copy_selected" },
    },
    {
      id: "btn_paste",
      type: "Button",
      label: tr("粘贴回原窗口", "Paste to Previous App"),
      variant: "filled",
      size: "small",
      action: { name: "paste_selected" },
      visible: { path: "/canDirectPaste" },
    },
  ];

  return [
    { createSurface: { surfaceId: CLIPBOARD_SURFACE, rootId: "root", title: tr("剪贴板历史", "Clipboard History"), layout: "split" } },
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
      effects.push({
        type: "toast",
        tone: "ok",
        text: tr("已清空 {count} 条未置顶记录", "Cleared {count} unpinned items", { count: removed }),
      });
    } else if (action.actionName === "toggle_recording") {
      const next = Boolean(action.context.checked);
      await invoke("clipboard_set_capture", { enabled: next });
      effects.push({
        type: "toast",
        tone: "info",
        text: next ? tr("已开启自动记录", "Auto-record enabled") : tr("已暂停自动记录", "Auto-record paused"),
      });
    } else if (action.actionName === "toggle_pin") {
      if (selectedId) {
        const pinned = await invoke<boolean>("clipboard_history_toggle_pin", { recordId: selectedId });
        effects.push({
          type: "toast",
          tone: "ok",
          text: pinned
            ? tr("已置顶（清空历史时会保留）", "Pinned (kept when clearing history)")
            : tr("已取消置顶", "Unpinned"),
        });
      }
    } else if (action.actionName === "copy_selected") {
      const targetId = String(action.context.id ?? selectedId);
      if (targetId) {
        const copiedKind = await invoke<string>("clipboard_history_copy", { recordId: targetId });
        effects.push({
          type: "toast",
          tone: "ok",
          text: copiedKind === "image" ? tr("已复制图片", "Image copied") : tr("已复制", "Copied"),
        });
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
            text: res.kind === "image"
              ? tr("已复制图片（授权辅助功能后可自动粘贴）", "Image copied (grant Accessibility permission to auto-paste)")
              : tr("已复制（授权辅助功能后可自动粘贴）", "Copied (grant Accessibility permission to auto-paste)"),
          });
        }
      }
      return { messages: [], effects };
    } else if (action.actionName === "send_to_partner") {
      const detail = dm.detail as { isImage?: boolean; text?: string; imageBase64?: string } | undefined;
      if (detail?.isImage && detail.imageBase64) {
        effects.push({
          type: "send_to_partner",
          text: tr("请帮我分析或处理这张图片：", "Please help me analyze or process this image:"),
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
    ? `${result.error.line ? tr("第 {line} 行第 {col} 列：", "Line {line}, Col {col}: ", { line: result.error.line, col: result.error.column ?? 1 }) : ""}${result.error.message}`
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
          { value: "format", label: tr("美化", "Format") },
          { value: "tree", label: tr("树形", "Tree") },
          { value: "minify", label: tr("压缩", "Minify") },
          { value: "edit", label: tr("源码", "Source") },
        ],
      },
      {
        id: "btn_expand",
        type: "Button",
        label: tr("展开嵌套 JSON", "Expand Nested JSON"),
        variant: "glass",
        size: "small",
        action: { name: "expand_nested" },
        visible: { path: "/canExpandNested" },
      },
      {
        id: "btn_repair",
        type: "Button",
        label: tr("一键修复", "Auto-Repair"),
        variant: "filled",
        size: "small",
        action: { name: "repair" },
        visible: { path: "/hasError" },
      },
      {
        id: "btn_copy",
        type: "Button",
        label: tr("复制", "Copy"),
        variant: "glass",
        size: "small",
        action: { name: "copy_output" },
        visible: { path: "/hasSource" },
      },
      {
        id: "error_callout",
        type: "Callout",
        tone: "danger",
        title: tr("语法错误", "Syntax Error"),
        message: { path: "/errorText" },
        actionLabel: tr("一键修复", "Auto-Repair"),
        action: { name: "repair" },
        visible: { path: "/hasError" },
      },
      {
        id: "source_input",
        type: "TextArea",
        value: { path: "/source" },
        placeholder: tr("粘贴或输入 JSON…", "Paste or enter JSON…"),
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
        emptyText: tr("在「源码」中粘贴 JSON 即可格式化与查看", 'Paste JSON in "Source" to format and inspect'),
        visible: { path: "/showCode" },
      },
    ];

    return [
      {
        createSurface: {
          surfaceId: JSON_SURFACE,
          rootId: "root",
          title: tr("JSON 工具", "JSON Tool"),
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
        { value: "format", label: tr("美化", "Format") },
        { value: "minify", label: tr("压缩", "Minify") },
        { value: "tree", label: tr("树形", "Tree") },
      ],
    },
    {
      id: "btn_expand",
      type: "Button",
      label: tr("展开嵌套 JSON", "Expand Nested JSON"),
      variant: "glass",
      size: "small",
      action: { name: "expand_nested" },
      visible: { path: "/canExpandNested" },
    },
    {
      id: "btn_repair",
      type: "Button",
      label: tr("一键修复", "Auto-Repair"),
      variant: "filled",
      size: "small",
      action: { name: "repair" },
      visible: { path: "/hasError" },
    },
    {
      id: "btn_clear",
      type: "Button",
      label: tr("清空", "Clear"),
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
      placeholder: tr("粘贴或输入 JSON…", "Paste or enter JSON…"),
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
      title: tr("语法错误", "Syntax Error"),
      message: { path: "/errorText" },
      actionLabel: tr("一键修复", "Auto-Repair"),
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
      emptyText: tr("在左侧粘贴 JSON，右侧实时输出", "Paste JSON on the left for live output"),
      visible: { path: "/showCode" },
    },
  ];

  return [
    { createSurface: { surfaceId: JSON_SURFACE, rootId: "root", title: tr("JSON 工具", "JSON Tool"), layout: "split" } },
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
        effects.push({ type: "toast", tone: "ok", text: tr("已展开嵌套 JSON", "Expanded nested JSON") });
      }
    } else if (action.actionName === "repair") {
      const repaired = transformJson(source, { operation: "format", indent: "2", autoRepair: true });
      if (repaired.ok && repaired.formatted) {
        source = repaired.formatted;
        if (mode === "edit") mode = "format";
        effects.push({ type: "toast", tone: "ok", text: tr("已修复并格式化", "Repaired and formatted") });
      } else {
        effects.push({ type: "toast", tone: "error", text: tr("未能自动修复，请检查语法", "Unable to auto-repair; please check syntax") });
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
    return { results: [], error: typeof err === "string" ? err : tr("二维码识别失败。", "Failed to decode QR code.") };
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
      qrError = tr("内容超出离线二维码上限（{bytes} / {max} 字节）。", "Content exceeds offline QR code limit ({bytes} / {max} bytes).", {
        bytes,
        max: QR_MAX_BYTES,
      });
    } else {
      try {
        qrSrc = svgToDataUrl(encodeQrSvg(state.text));
      } catch (err) {
        qrError = err instanceof Error ? err.message : tr("生成二维码失败。", "Failed to generate QR code.");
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
          { value: "generate", label: tr("生成", "Generate") },
          { value: "decode", label: tr("识别", "Decode") },
        ],
      },
      {
        id: "btn_edit_text",
        type: "Button",
        label: tr("编辑内容", "Edit Content"),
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
        alt: tr("二维码预览", "QR Code Preview"),
        footerIds: ["btn_copy_png", "btn_save_png"],
      },
      {
        id: "btn_copy_png",
        type: "Button",
        label: tr("复制图片", "Copy Image"),
        variant: "filled",
        size: "small",
        action: { name: "copy_png" },
        visible: { path: "/hasQr" },
      },
      {
        id: "btn_save_png",
        type: "Button",
        label: tr("保存 PNG", "Save PNG"),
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
        title: tr("编码内容", "Encoded Content"),
        code: { path: "/text" },
        language: "plain",
        copyable: true,
      },
    ];

    return [
      { createSurface: { surfaceId: QR_SURFACE, rootId: "root", title: tr("二维码", "QR Code"), layout: "compact" } },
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
        { value: "generate", label: tr("生成", "Generate") },
        { value: "decode", label: tr("识别", "Decode") },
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
      placeholder: tr("输入链接或文字，实时生成二维码…", "Enter a URL or text to generate a QR code…"),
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
      alt: tr("二维码预览", "QR Code Preview"),
      emptyText: tr("在左侧输入内容即可生成", "Enter content on the left to generate"),
      footerIds: ["btn_copy_png", "btn_save_png"],
    },
    {
      id: "btn_copy_png",
      type: "Button",
      label: tr("复制图片", "Copy Image"),
      variant: "filled",
      size: "small",
      action: { name: "copy_png" },
      visible: { path: "/hasQr" },
    },
    {
      id: "btn_save_png",
      type: "Button",
      label: tr("保存 PNG", "Save PNG"),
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
      clearLabel: tr("移除", "Remove"),
      clearAction: { name: "clear_decode" },
      footerIds: ["dec_clip_btn"],
      action: { name: "decode_image" },
    },
    {
      id: "dec_clip_btn",
      type: "Button",
      label: tr("读取剪贴板图片", "Use Clipboard Image"),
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
      title: tr("未识别到二维码", "No QR code found"),
      visible: { path: "/hasNoQrFound" },
    },
    {
      id: "dec_wait",
      type: "EmptyState",
      icon: "qr",
      title: tr("识别结果将显示在这里", "Decoded content will appear here"),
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
      label: tr("打开链接 ↗", "Open Link ↗"),
      variant: "glass",
      size: "small",
      action: { name: "open_decoded_url" },
      visible: { path: "/decodedIsUrl" },
    },
    {
      id: "btn_open_json",
      type: "Button",
      label: tr("在 JSON 工具打开", "Open in JSON Tool"),
      variant: "glass",
      size: "small",
      action: { name: "open_decoded_json" },
      visible: { path: "/decodedIsJson" },
    },
  ];

  return [
    { createSurface: { surfaceId: QR_SURFACE, rootId: "root", title: tr("二维码", "QR Code"), layout: "split" } },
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
          decodeDropLabel: decodeImgSrc
            ? tr("点击或拖入新图片替换", "Click or drop a new image to replace")
            : tr("拖入图片、点击选图或 ⌘V 粘贴", "Drop an image, click to browse, or press ⌘V"),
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
        effects.push({ type: "toast", tone: "warn", text: tr("剪贴板中没有图片", "No image in clipboard") });
      } else {
        const b64 = await loadClipboardImageBase64(latestImg.id);
        if (b64) {
          decodeImageBase64 = b64;
          decodeImageMime = "image/png";
          decodeImageName = tr("剪贴板图片.png", "clipboard-image.png");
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
      ? tr("完全一致", "Identical")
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
        { value: "edit", label: tr("输入", "Input") },
        { value: "side-by-side", label: tr("并排对比", "Side by Side") },
        { value: "unified", label: tr("统一视图", "Unified") },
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
      label: tr("互换", "Swap"),
      variant: "text",
      size: "small",
      action: { name: "swap" },
      visible: { path: "/hasContent" },
    },
    {
      id: "btn_clear",
      type: "Button",
      label: tr("清空", "Clear"),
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
      placeholder: tr("原文本…", "Original text…"),
      mono: true,
      grow: true,
      debounceMs: 140,
      changeAction: { name: "update" },
    },
    {
      id: "after_input",
      type: "TextArea",
      value: { path: "/after" },
      placeholder: tr("新文本…", "Modified text…"),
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
      beforeLabel: tr("原文本", "Original"),
      afterLabel: tr("新文本", "Modified"),
    },

    /* Fullscreen Diff View */
    {
      id: "diff_full",
      type: "DiffView",
      before: { path: "/before" },
      after: { path: "/after" },
      mode: { path: "/diffRenderMode" },
      beforeLabel: tr("原文本", "Original"),
      afterLabel: tr("新文本", "Modified"),
      visible: { path: "/isDiffOnly" },
    },
  ];

  return [
    {
      createSurface: {
        surfaceId: DIFF_SURFACE,
        rootId: "root",
        title: tr("文本对比", "Text Diff"),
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

function localizeColorStepLabel(step: string): string {
  if (step === "100 (最浅)") return tr("100 (最浅)", "100 (Lightest)");
  if (step === "200 (浅)") return tr("200 (浅)", "200 (Light)");
  if (step === "300 (偏浅)") return tr("300 (偏浅)", "300 (Lighter)");
  if (step === "500 (基准)") return tr("500 (基准)", "500 (Base)");
  if (step === "700 (偏深)") return tr("700 (偏深)", "700 (Darker)");
  if (step === "900 (最深)") return tr("900 (最深)", "900 (Darkest)");
  return step;
}

function buildColorPickerSurface(colorInput: string, history: string[], inline = false): A2UIMessage[] {
  const parsed = parseColorString(colorInput);
  const effectiveHex = parsed?.hex ?? "#2563EB";
  const kvItems = parsed
    ? [
        { label: "HEX", value: parsed.hex, mono: true },
        { label: "RGB", value: parsed.rgb, mono: true },
        { label: "HSL", value: parsed.hsl, mono: true },
        { label: tr("白底对比度", "Contrast on White"), value: `${parsed.contrastWhite}:1 (${parsed.wcagOnWhite})`, mono: true },
        { label: tr("黑底对比度", "Contrast on Black"), value: `${parsed.contrastBlack}:1 (${parsed.wcagOnBlack})`, mono: true },
        { label: tr("CSS 变量", "CSS Variable"), value: `--brand-color: ${parsed.hex};`, mono: true },
      ]
    : [{
        label: tr("状态", "Status"),
        value: tr(
          "请输入有效色值（如 #2563EB、rgb(37,99,235)、hsl(221,83%,53%)）",
          "Enter a valid color (e.g. #2563EB, rgb(37,99,235), hsl(221,83%,53%))",
        ),
      }];

  const paletteRows = (parsed?.palette ?? []).map((p) => ({
    id: p.hex,
    step: localizeColorStepLabel(p.step),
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
    { id: "btn_sample", type: "Button", label: tr("屏幕取色", "Pick from Screen"), variant: "filled", action: { name: "sample_screen" } },
    { id: "btn_copy_hex", type: "Button", label: tr("复制 HEX", "Copy HEX"), variant: "capsule", action: { name: "copy_value", context: { text: effectiveHex } } },
    { id: "btn_copy_rgb", type: "Button", label: tr("复制 RGB", "Copy RGB"), variant: "capsule", action: { name: "copy_value", context: { text: parsed?.rgb ?? "" } } },
    { id: "btn_copy_hsl", type: "Button", label: tr("复制 HSL", "Copy HSL"), variant: "text", action: { name: "copy_value", context: { text: parsed?.hsl ?? "" } } },
    { id: "body", type: "Column", children: ["preview_card", "palette_card"], gap: "md", padding: "md", scroll: true, grow: true },
    { id: "preview_card", type: "Card", title: tr("当前色值与 WCAG 可读性", "Current Color & WCAG Contrast"), children: ["swatch_img", "kv_info"], padding: "md" },
    { id: "swatch_img", type: "ImageView", src: { path: "/swatchSrc" }, alt: effectiveHex, maxHeight: 96 },
    { id: "kv_info", type: "KeyValue", items: { path: "/kvItems" }, layout: "grid" },
    { id: "palette_card", type: "Card", title: tr("阶梯色板（点击任一行复制 HEX）", "Color Scale (click a row to copy HEX)"), children: ["palette_table"], padding: "md" },
    {
      id: "palette_table",
      type: "Table",
      columns: [
        { key: "step", label: tr("色阶", "Shade"), width: "120px" },
        { key: "hex", label: "HEX", mono: true },
        { key: "rgb", label: "RGB", mono: true },
      ],
      rows: { path: "/paletteRows" },
      rowAction: { name: "pick_palette_row" },
    },
  ];

  return [
    { createSurface: { surfaceId: COLOR_SURFACE, rootId: "root", title: tr("屏幕取色与色板", "Color Picker & Palette"), layout: inline ? "compact" : "panel" } },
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
        effects.push({
          type: "toast",
          tone: "warn",
          text: tr("请在 Keyline 桌面端中使用原生屏幕取色器。", "Use the native screen color picker in the Keyline desktop app."),
        });
      } else {
        try {
          const picked = await invoke<string | null>("sample_screen_color");
          if (picked) {
            colorInput = picked.toUpperCase();
            if (!history.includes(colorInput)) history.unshift(colorInput);
            effects.push({ type: "copy_text", text: colorInput });
            effects.push({
              type: "toast",
              tone: "ok",
              text: tr("已取色并复制 {color}", "Picked and copied {color}", { color: colorInput }),
            });
          }
        } catch (err) {
          effects.push({
            type: "toast",
            tone: "error",
            text: typeof err === "string" ? err : tr("屏幕取色失败。", "Failed to sample screen color."),
          });
        }
      }
    } else if (action.actionName === "copy_value") {
      const text = typeof action.context.text === "string" ? action.context.text : "";
      if (text) {
        effects.push({ type: "copy_text", text });
        effects.push({ type: "toast", tone: "ok", text: tr("已复制 {text}", "Copied {text}", { text }) });
      }
    } else if (action.actionName === "pick_palette_row") {
      const row = action.context.row as Record<string, unknown> | undefined;
      const hex = typeof row?.hex === "string" ? row.hex : "";
      if (hex) {
        colorInput = hex;
        effects.push({ type: "copy_text", text: hex });
        effects.push({ type: "toast", tone: "ok", text: tr("已复制色阶 {hex}", "Copied shade {hex}", { hex }) });
      }
    }

    return { messages: buildColorPickerSurface(colorInput, history.slice(0, 12), inline), effects };
  },
};

/* ============================================================================
   6. 计算与单位换算 (keyline.calc-converter)
   ============================================================================ */

const CALC_SURFACE = "keyline.calc-converter";

function localizeMathError(error: string): string {
  if (error === "请输入数学表达式") return tr("请输入数学表达式", "Enter a math expression");
  if (error === "表达式过长") return tr("表达式过长", "Expression is too long");
  if (error === "除数不能为 0") return tr("除数不能为 0", "Division by zero");
  if (error === "表达式不完整") return tr("表达式不完整", "Incomplete expression");
  if (error === "缺少右括号 )") return tr("缺少右括号 )", "Missing closing parenthesis )");
  if (error === "计算结果溢出或无定义") return tr("计算结果溢出或无定义", "Result overflowed or is undefined");
  if (error === "表达式语法错误") return tr("表达式语法错误", "Expression syntax error");
  if (error.startsWith("无效数字：")) {
    return tr("无效数字：{token}", "Invalid number: {token}", { token: error.slice("无效数字：".length) });
  }
  if (error.startsWith("不支持的字符：")) {
    return tr("不支持的字符：{token}", "Unsupported character: {token}", { token: error.slice("不支持的字符：".length) });
  }
  const fnParenMatch = /^函数 (.+) 缺少右括号$/.exec(error);
  if (fnParenMatch) {
    return tr("函数 {fn} 缺少右括号", "Function {fn} is missing closing parenthesis", { fn: fnParenMatch[1] });
  }
  if (error.startsWith("不支持的函数：")) {
    return tr("不支持的函数：{fn}", "Unsupported function: {fn}", { fn: error.slice("不支持的函数：".length) });
  }
  if (error.startsWith("未知标识符：")) {
    return tr("未知标识符：{id}", "Unknown identifier: {id}", { id: error.slice("未知标识符：".length) });
  }
  if (error.startsWith("意外符号：")) {
    return tr("意外符号：{tok}", "Unexpected token: {tok}", { tok: error.slice("意外符号：".length) });
  }
  if (error.startsWith("表达式结尾有多余内容：")) {
    return tr("表达式结尾有多余内容：{tok}", "Unexpected trailing token: {tok}", { tok: error.slice("表达式结尾有多余内容：".length) });
  }
  return error;
}

function localizeConvertedUnitLabel(unit: string): string {
  if (unit === "斤") return tr("斤", "jin (500g)");
  if (unit === "°C (摄氏)") return tr("°C (摄氏)", "°C (Celsius)");
  if (unit === "°F (华氏)") return tr("°F (华氏)", "°F (Fahrenheit)");
  if (unit === "K (开尔文)") return tr("K (开尔文)", "K (Kelvin)");
  return unit;
}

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
            { label: tr("计算结果", "Result"), value: mathRes.formatted, mono: true },
            { label: tr("十六进制 (取整)", "Hex (Integer)"), value: `0x${Math.trunc(mathRes.value).toString(16).toUpperCase()}`, mono: true },
            { label: tr("科学计数", "Scientific"), value: mathRes.value.toExponential(4), mono: true },
          ]
        : [{ label: tr("提示", "Hint"), value: localizeMathError(mathRes.error) }])
    : [{
        label: tr("示例", "Example"),
        value: tr(
          "(1280 * 0.75) + sqrt(144) · 支持 ^ % pi e sin cos log ln",
          "(1280 * 0.75) + sqrt(144) · Supports ^ % pi e sin cos log ln",
        ),
        mono: true,
      }];

  const unitNum = Number(state.unitVal);
  const unitBatch = Number.isFinite(unitNum) && state.unitVal.trim() !== ""
    ? convertUnitBatch(unitNum, state.unitFrom)
    : null;
  const unitRows = (unitBatch?.conversions ?? []).map((c) => ({
    id: c.unit,
    unit: localizeConvertedUnitLabel(c.unit),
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
          ? tr("无效时间戳", "Invalid timestamp")
          : tr("ISO: {iso}\n本地: {local}\n秒级: {sec}", "ISO: {iso}\nLocal: {local}\nSeconds: {sec}", {
              iso: d.toISOString(),
              local: d.toLocaleString(getIntlLocale(), { hour12: false }),
              sec: Math.floor(d.getTime() / 1000),
            });
      }
    } catch (err) {
      encodedOut = tr("转换失败：{error}", "Conversion failed: {error}", {
        error: err instanceof Error ? err.message : String(err),
      });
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
        { value: "calc", label: tr("科学计算", "Calculator") },
        { value: "unit", label: tr("单位换算", "Unit Converter") },
        { value: "encode", label: tr("编码 / 时间戳", "Encode / Timestamp") },
      ],
      action: { name: "switch_tab" },
    },
    { id: "btn_now", type: "Button", label: tr("当前时间戳", "Now Timestamp"), variant: "capsule", action: { name: "insert_now_ts" } },
    { id: "body", type: "Column", children: ["calc_box", "unit_box", "encode_box"], gap: "md", padding: "md", scroll: true, grow: true },

    { id: "calc_box", type: "Column", visible: { path: "/isCalc" }, children: ["expr_field", "calc_kv", "calc_copy_row"], gap: "sm" },
    {
      id: "expr_field",
      type: "TextField",
      label: tr("表达式", "Expression"),
      value: { path: "/expr" },
      placeholder: tr("例如 (1280 * 0.75) + sqrt(144)", "e.g. (1280 * 0.75) + sqrt(144)"),
      mono: true,
      changeAction: { name: "refresh" },
      debounceMs: 50,
    },
    { id: "calc_kv", type: "KeyValue", items: { path: "/calcKv" }, layout: "grid" },
    { id: "calc_copy_row", type: "Row", children: ["btn_copy_calc"], gap: "sm" },
    {
      id: "btn_copy_calc",
      type: "Button",
      label: tr("复制结果", "Copy Result"),
      variant: "filled",
      disabled: !(mathRes && mathRes.ok),
      action: { name: "copy_text", context: { text: mathRes && mathRes.ok ? mathRes.formatted : "" } },
    },

    { id: "unit_box", type: "Column", visible: { path: "/isUnit" }, children: ["unit_row", "unit_table"], gap: "sm", grow: true },
    { id: "unit_row", type: "Row", children: ["unit_val_field", "unit_select"], gap: "sm", align: "end" },
    {
      id: "unit_val_field",
      type: "TextField",
      label: tr("数值", "Value"),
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
      label: tr("单位", "Unit"),
      value: { path: "/unitFrom" },
      options: [
        { value: "km", label: tr("km (千米)", "km (Kilometers)") },
        { value: "m", label: tr("m (米)", "m (Meters)") },
        { value: "mi", label: tr("mi (英里)", "mi (Miles)") },
        { value: "kg", label: tr("kg (千克)", "kg (Kilograms)") },
        { value: "lb", label: tr("lb (磅)", "lb (Pounds)") },
        { value: "gb", label: tr("GB (千兆字节)", "GB (Gigabytes)") },
        { value: "mb", label: tr("MB (兆字节)", "MB (Megabytes)") },
        { value: "c", label: tr("°C (摄氏度)", "°C (Celsius)") },
        { value: "f", label: tr("°F (华氏度)", "°F (Fahrenheit)") },
      ],
      changeAction: { name: "refresh" },
    },
    {
      id: "unit_table",
      type: "Table",
      columns: [
        { key: "unit", label: tr("目标单位", "Target Unit"), width: "160px" },
        { key: "value", label: tr("换算值（点击行复制）", "Converted Value (click row to copy)"), mono: true },
      ],
      rows: { path: "/unitRows" },
      rowAction: { name: "copy_unit_row" },
    },

    { id: "encode_box", type: "Column", visible: { path: "/isEncode" }, children: ["enc_select", "enc_input", "enc_out"], gap: "sm", grow: true },
    {
      id: "enc_select",
      type: "Select",
      label: tr("模式", "Mode"),
      value: { path: "/encodeMode" },
      options: [
        { value: "b64_enc", label: tr("Base64 编码", "Base64 Encode") },
        { value: "b64_dec", label: tr("Base64 解码", "Base64 Decode") },
        { value: "url_enc", label: tr("URL 编码", "URL Encode") },
        { value: "url_dec", label: tr("URL 解码", "URL Decode") },
        { value: "ts_to_iso", label: tr("Unix 时间戳 → 日期", "Unix Timestamp → Date") },
      ],
      changeAction: { name: "refresh" },
    },
    {
      id: "enc_input",
      type: "TextArea",
      label: tr("输入文本", "Input"),
      value: { path: "/encodeText" },
      rows: 4,
      mono: true,
      changeAction: { name: "refresh" },
      debounceMs: 60,
    },
    {
      id: "enc_out",
      type: "CodeBlock",
      title: tr("输出", "Output"),
      code: { path: "/encodedOut" },
      copyable: true,
      emptyText: tr("输入内容后实时转换", "Enter text for live conversion"),
    },
  ];

  return [
    { createSurface: { surfaceId: CALC_SURFACE, rootId: "root", title: tr("计算与单位换算", "Calculator & Converter"), layout: state.inline ? "compact" : "panel" } },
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
      effects.push({
        type: "toast",
        tone: "ok",
        text: tr("已复制当前 Unix 时间戳 {ts}", "Copied current Unix timestamp {ts}", { ts: encodeText }),
      });
    } else if (action.actionName === "copy_text") {
      const text = typeof action.context.text === "string" ? action.context.text : "";
      if (text) {
        effects.push({ type: "copy_text", text });
        effects.push({ type: "toast", tone: "ok", text: tr("已复制 {text}", "Copied {text}", { text }) });
      }
    } else if (action.actionName === "copy_unit_row") {
      const row = action.context.row as Record<string, unknown> | undefined;
      if (row && typeof row.value === "string") {
        effects.push({ type: "copy_text", text: `${row.value} ${String(row.unit ?? "")}`.trim() });
        effects.push({
          type: "toast",
          tone: "ok",
          text: tr("已复制 {value} {unit}", "Copied {value} {unit}", { value: row.value, unit: String(row.unit ?? "") }),
        });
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
        if (!ctx) throw new Error(tr("无法初始化画布。", "Unable to initialize canvas."));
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
    img.onerror = () => reject(new Error(tr("无法加载该图片，请确认文件格式有效。", "Unable to load image. Please verify the file format.")));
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
        { label: tr("原图大小", "Original Size"), value: formatBytes(state.origBytes), mono: true },
        { label: tr("压缩后大小", "Compressed Size"), value: formatBytes(state.outputBytes), mono: true },
        { label: tr("输出尺寸", "Output Dimensions"), value: state.dimensions, mono: true },
        { label: tr("格式", "Format"), value: state.format.toUpperCase(), mono: true },
      ]
    : [{
        label: tr("说明", "Info"),
        value: tr(
          "拖入或选择一张图片，自动在本地完成压缩与格式转换（不上传云端）",
          "Drop or select an image to compress and convert locally (never uploaded)",
        ),
      }];

  const components: A2UIComponent[] = [
    { id: "root", type: "Column", children: ["toolbar", "body"], gap: "none", padding: "none", grow: true },
    { id: "toolbar", type: "Toolbar", leftIds: ["fmt_select", "qual_select", "width_select"], rightIds: ["btn_save"], border: "bottom" },
    {
      id: "fmt_select",
      type: "Select",
      label: tr("格式", "Format"),
      value: { path: "/format" },
      options: [
        { value: "webp", label: tr("WebP（推荐）", "WebP (Recommended)") },
        { value: "jpeg", label: "JPEG" },
        { value: "png", label: "PNG" },
      ],
      changeAction: { name: "recompress" },
    },
    {
      id: "qual_select",
      type: "Select",
      label: tr("质量", "Quality"),
      value: { path: "/quality" },
      options: [
        { value: "92", label: tr("高质量 92%", "High 92%") },
        { value: "82", label: tr("均衡 82%", "Balanced 82%") },
        { value: "68", label: tr("轻量 68%", "Light 68%") },
        { value: "50", label: tr("极致 50%", "Compact 50%") },
      ],
      changeAction: { name: "recompress" },
    },
    {
      id: "width_select",
      type: "Select",
      label: tr("最大宽度", "Max Width"),
      value: { path: "/maxWidth" },
      options: [
        { value: "0", label: tr("保持原尺寸", "Original Size") },
        { value: "1920", label: "≤ 1920px" },
        { value: "1280", label: "≤ 1280px" },
        { value: "800", label: "≤ 800px" },
      ],
      changeAction: { name: "recompress" },
    },
    {
      id: "btn_save",
      type: "Button",
      label: tr("导出图片", "Export Image"),
      variant: "filled",
      disabled: !state.outputBase64,
      action: { name: "save_output" },
    },
    { id: "body", type: "Column", children: ["drop", "progress", "stats_kv"], gap: "md", padding: "md", scroll: true, grow: true },
    {
      id: "drop",
      type: "FileDrop",
      accept: "image",
      label: tr("拖入图片或点击选择本地图片", "Drop an image or click to choose a local file"),
      hint: tr("支持 PNG / JPEG / WebP，纯本地 Canvas 处理", "Supports PNG / JPEG / WebP — processed locally with Canvas"),
      previewSrc: { path: "/outputDataUrl" },
      pickNativeImage: true,
      clearLabel: tr("清空图片", "Clear Image"),
      clearAction: { name: "clear" },
      action: { name: "load_image" },
    },
    {
      id: "progress",
      type: "Progress",
      visible: state.outputBytes > 0,
      value: savedPct,
      max: 100,
      label: tr("体积压缩率", "Size Reduction"),
      detail: tr("节省 {pct}%", "Saved {pct}%", { pct: savedPct }),
      tone: savedPct >= 30 ? "ok" : "accent",
    },
    { id: "stats_kv", type: "KeyValue", items: { path: "/statsKv" }, layout: "grid" },
  ];

  return [
    { createSurface: { surfaceId: IMG_COMPRESS_SURFACE, rootId: "root", title: tr("图片压缩与转换", "Image Compressor & Converter"), layout: "panel" } },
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
          effects.push({
            type: "toast",
            tone: "error",
            text: err instanceof Error ? err.message : tr("图片压缩失败。", "Image compression failed."),
          });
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
      placeholder: tr("输入文件名关键词（检索桌面 / 文档 / 下载 / 代码目录）…", "Search filename keywords (Desktop / Documents / Downloads / Code)…"),
      autoFocus: true,
      clearable: true,
      grow: true,
      changeAction: { name: "search" },
      submitAction: { name: "search" },
      debounceMs: 140,
    },
    { id: "btn_open", type: "Button", label: tr("打开", "Open"), variant: "filled", disabled: !selectedPath, action: { name: "open_selected" } },
    { id: "btn_reveal", type: "Button", label: tr("在访达显示", "Reveal in Finder"), variant: "capsule", disabled: !selectedPath, action: { name: "reveal_selected" } },
    { id: "btn_copy_path", type: "Button", label: tr("复制路径", "Copy Path"), variant: "text", disabled: !selectedPath, action: { name: "copy_selected" } },
    { id: "body", type: "Column", children: ["files_table"], gap: "sm", padding: "md", grow: true },
    {
      id: "files_table",
      type: "Table",
      columns: [
        { key: "name", label: tr("名称", "Name"), sortable: true },
        { key: "kind", label: tr("类型", "Type"), width: "74px", sortable: true },
        { key: "parent", label: tr("所在目录", "Location"), mono: true, sortable: true },
      ],
      rows: { path: "/rows" },
      sortable: true,
      grow: true,
      emptyText: query.trim()
        ? tr("未找到匹配的本地文件", "No matching local files found")
        : tr("输入关键词立即搜索本机常用目录（0 Token）", "Type keywords to search common local folders instantly (0 tokens)"),
      rowAction: { name: "select_row" },
    },
  ];

  return [
    { createSurface: { surfaceId: QUICK_FILES_SURFACE, rootId: "root", title: tr("本地文件速查", "Quick Local Files"), layout: "panel" } },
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
        rows = hits.map((h) => ({
          id: h.path,
          name: h.name,
          kind: h.isDir ? tr("文件夹", "Folder") : tr("文件", "File"),
          parent: h.parent,
          path: h.path,
        }));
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
          rows = hits.map((h) => ({
            id: h.path,
            name: h.name,
            kind: h.isDir ? tr("文件夹", "Folder") : tr("文件", "File"),
            parent: h.parent,
            path: h.path,
          }));
          selectedPath = rows[0]?.path ?? "";
        } catch (err) {
          effects.push({
            type: "toast",
            tone: "error",
            text: typeof err === "string" ? err : tr("搜索本地文件失败。", "Failed to search local files."),
          });
        }
      }
    } else if (action.actionName === "select_row") {
      const row = action.context.row as Record<string, unknown> | undefined;
      if (typeof row?.path === "string") {
        selectedPath = row.path;
        effects.push({ type: "toast", tone: "info", text: tr("已选中：{path}", "Selected: {path}", { path: row.path }) });
      }
    } else if (action.actionName === "copy_selected" && selectedPath) {
      effects.push({ type: "copy_text", text: selectedPath });
      effects.push({ type: "toast", tone: "ok", text: tr("已复制文件路径", "File path copied") });
    } else if ((action.actionName === "open_selected" || action.actionName === "reveal_selected") && selectedPath && isTauri()) {
      try {
        await invoke("quick_open_local_path", { path: selectedPath, reveal: action.actionName === "reveal_selected" });
      } catch (err) {
        effects.push({
          type: "toast",
          tone: "error",
          text: typeof err === "string" ? err : tr("打开路径失败。", "Failed to open path."),
        });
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
