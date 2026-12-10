import { invoke } from "@tauri-apps/api/core";
import type {
  A2UIComponent,
  A2UIEffect,
  A2UIKeyValueItem,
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

async function readHostClipboardText(): Promise<string> {
  try {
    const preview = await invoke<{ kind: string; text?: string } | null>("launcher_clipboard_preview");
    if (preview?.kind === "text" && preview.text) return preview.text;
  } catch {
    // ignore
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
}

interface ClipboardSnapshotPayload {
  recording: boolean;
  totalCount: number;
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
    filterKind: "all" | "text" | "image";
    selectedId: string;
    confirmClear: boolean;
    selectedImageBase64?: string | null;
  },
): A2UIMessage[] {
  const allItems = snap.items;
  const textCount = allItems.filter((it) => it.kind === "text").length;
  const imageCount = allItems.filter((it) => it.kind === "image").length;
  const visible = state.filterKind === "all"
    ? allItems
    : allItems.filter((it) => it.kind === state.filterKind);

  const selected = visible.find((it) => it.id === state.selectedId) ?? visible[0] ?? null;
  const selectedId = selected?.id ?? "";

  const listItems: A2UIListItem[] = visible.map((it) => {
    if (it.kind === "image") {
      const dim = it.width && it.height ? `${it.width} × ${it.height}` : "图片";
      const sizeStr = it.bytes ? formatBytes(it.bytes) : "PNG";
      return {
        id: it.id,
        title: `屏幕截图 / 图片 (${dim})`,
        subtitle: sizeStr,
        meta: formatRelativeTime(it.createdAt),
        icon: "image",
      };
    }
    const raw = (it.text ?? "").trim();
    const firstLine = raw.replace(/\s+/g, " ").slice(0, 120) || "（空白文本）";
    const isJson = looksLikeJson(raw);
    return {
      id: it.id,
      title: firstLine,
      subtitle: `${raw.length} 字符${isJson ? " · JSON" : ""}`,
      meta: formatRelativeTime(it.createdAt),
      icon: isJson ? "code" : "text",
    };
  });

  const detailMeta: A2UIKeyValueItem[] = [];
  let detailIsText = false;
  let detailIsImage = false;
  let detailIsJson = false;
  let detailText = "";
  let detailImageSrc = "";
  let detailImageBase64 = "";

  if (selected) {
    if (selected.kind === "text") {
      detailIsText = true;
      detailText = selected.text ?? "";
      detailIsJson = looksLikeJson(detailText);
      const lines = detailText ? detailText.split(/\r?\n/).length : 0;
      detailMeta.push(
        { label: "类型", value: detailIsJson ? "JSON 文本" : "纯文本" },
        { label: "字数", value: `${detailText.length} 字符`, mono: true },
        { label: "行数", value: `${lines} 行`, mono: true },
        { label: "时间", value: formatRelativeTime(selected.createdAt) },
      );
    } else {
      detailIsImage = true;
      detailImageBase64 = state.selectedImageBase64 ?? "";
      detailImageSrc = detailImageBase64 ? `data:image/png;base64,${detailImageBase64}` : "";
      detailMeta.push(
        { label: "类型", value: "PNG 图片" },
        ...(selected.width && selected.height
          ? [{ label: "分辨率", value: `${selected.width} × ${selected.height}`, mono: true }]
          : []),
        ...(selected.bytes ? [{ label: "体积", value: formatBytes(selected.bytes), mono: true }] : []),
        { label: "时间", value: formatRelativeTime(selected.createdAt) },
      );
    }
  }

  const components: A2UIComponent[] = [
    { id: "root", type: "Column", gap: "none", grow: true, children: ["toolbar", "split"] },
    {
      id: "toolbar",
      type: "Toolbar",
      border: "bottom",
      leftIds: ["search", "filterTabs"],
      rightIds: ["recordingSwitch", "refreshBtn", "clearBtn", "confirmClearBtn", "cancelClearBtn"],
    },
    {
      id: "search",
      type: "TextField",
      inputType: "search",
      placeholder: "搜索剪贴板历史…",
      value: { path: "/query" },
      autoFocus: true,
      clearable: true,
      debounceMs: 100,
      changeAction: { name: "search" },
    },
    {
      id: "filterTabs",
      type: "Tabs",
      value: { path: "/filterKind" },
      options: [
        { value: "all", label: "全部", count: allItems.length },
        { value: "text", label: "文本", count: textCount },
        { value: "image", label: "图片", count: imageCount },
      ],
      action: { name: "filter" },
    },
    {
      id: "recordingSwitch",
      type: "Switch",
      checked: { path: "/recording" },
      label: snap.recording ? "正在记录" : "已暂停",
      changeAction: { name: "toggle_recording" },
    },
    {
      id: "refreshBtn",
      type: "Button",
      label: "刷新",
      variant: "glass",
      action: { name: "refresh" },
    },
    {
      id: "clearBtn",
      type: "Button",
      label: "清空",
      variant: "text",
      tone: "danger",
      visible: { path: "/showClearBtn" },
      disabled: allItems.length === 0,
      action: { name: "ask_clear" },
    },
    {
      id: "confirmClearBtn",
      type: "Button",
      label: "确认清空",
      variant: "filled",
      tone: "danger",
      visible: { path: "/confirmClear" },
      action: { name: "confirm_clear" },
    },
    {
      id: "cancelClearBtn",
      type: "Button",
      label: "取消",
      variant: "text",
      visible: { path: "/confirmClear" },
      action: { name: "cancel_clear" },
    },
    {
      id: "split",
      type: "SplitPane",
      ratio: 0.4,
      leftId: "listPane",
      rightId: "detailPane",
    },
    {
      id: "listPane",
      type: "Column",
      gap: "none",
      grow: true,
      children: ["historyList"],
    },
    {
      id: "historyList",
      type: "List",
      items: { path: "/listItems" },
      selectedId: { path: "/selectedId" },
      keyboardNav: true,
      emptyTitle: state.query ? "没有匹配的剪贴板记录" : "剪贴板历史还是空的",
      emptyDescription: snap.recording
        ? "在系统任意位置复制文本或图片，这里会自动记录（0 Token 本地存储）。"
        : "后台记录已暂停，开启右上角开关即可自动记录复制内容。",
      selectAction: { name: "select" },
      activateAction: { name: "copy_selected" },
    },
    {
      id: "detailPane",
      type: "Column",
      gap: "md",
      padding: "md",
      grow: true,
      children: selected
        ? ["detailMeta", "detailTextBlock", "detailImageView", "detailActions"]
        : ["detailEmpty"],
    },
    {
      id: "detailEmpty",
      type: "EmptyState",
      icon: "clipboard",
      title: "选择左侧任意记录查看详情",
      description: "支持 ↑ / ↓ 快速切换，按 Enter 或双击立即回填到系统剪贴板。",
    },
    {
      id: "detailMeta",
      type: "KeyValue",
      items: { path: "/detail/meta" },
      layout: "inline",
    },
    {
      id: "detailTextBlock",
      type: "CodeBlock",
      visible: { path: "/detail/isText" },
      code: { path: "/detail/text" },
      language: detailIsJson ? "json" : "text",
      title: detailIsJson ? "JSON 文本预览" : "文本预览",
      copyable: true,
      grow: true,
    },
    {
      id: "detailImageView",
      type: "ImageView",
      visible: { path: "/detail/isImage" },
      src: { path: "/detail/imageSrc" },
      alt: "剪贴板图片",
      maxHeight: 360,
      emptyText: "正在加载图片预览…",
    },
    {
      id: "detailActions",
      type: "Row",
      gap: "sm",
      wrap: true,
      justify: "between",
      children: ["detailPrimaryActions", "detailDangerActions"],
    },
    {
      id: "detailPrimaryActions",
      type: "Row",
      gap: "sm",
      wrap: true,
      children: [
        "copySelectedBtn",
        "saveNoteBtn",
        "openJsonBtn",
        "decodeQrBtn",
        "saveImageBtn",
      ],
    },
    {
      id: "detailDangerActions",
      type: "Row",
      gap: "sm",
      children: ["deleteSelectedBtn"],
    },
    {
      id: "copySelectedBtn",
      type: "Button",
      label: detailIsImage ? "复制图片 (↵)" : "复制到剪贴板 (↵)",
      variant: "filled",
      action: { name: "copy_selected" },
    },
    {
      id: "saveNoteBtn",
      type: "Button",
      label: "存为笔记",
      variant: "glass",
      visible: { path: "/detail/isText" },
      action: { name: "save_note" },
    },
    {
      id: "openJsonBtn",
      type: "Button",
      label: "用 JSON 工具打开 ↗",
      variant: "capsule",
      visible: { path: "/detail/isJson" },
      action: { name: "open_in_json" },
    },
    {
      id: "decodeQrBtn",
      type: "Button",
      label: "识别二维码 ↗",
      variant: "capsule",
      visible: { path: "/detail/isImage" },
      action: { name: "open_in_qr" },
    },
    {
      id: "saveImageBtn",
      type: "Button",
      label: "保存 PNG",
      variant: "glass",
      visible: { path: "/detail/isImage" },
      action: { name: "save_image" },
    },
    {
      id: "deleteSelectedBtn",
      type: "Button",
      label: "删除",
      variant: "text",
      tone: "danger",
      action: { name: "delete_selected" },
    },
  ];

  return [
    { createSurface: { surfaceId: CLIPBOARD_SURFACE, rootId: "root", title: "剪贴板历史", layout: "split" } },
    { updateComponents: { surfaceId: CLIPBOARD_SURFACE, components, replace: true } },
    {
      updateDataModel: {
        surfaceId: CLIPBOARD_SURFACE,
        value: {
          query: state.query,
          filterKind: state.filterKind,
          recording: snap.recording,
          selectedId,
          confirmClear: state.confirmClear,
          showClearBtn: !state.confirmClear,
          listItems,
          rawItems: visible,
          detail: {
            isText: detailIsText,
            isImage: detailIsImage,
            isJson: detailIsJson,
            text: detailText,
            imageSrc: detailImageSrc,
            imageBase64: detailImageBase64,
            meta: detailMeta,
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
    const snap = await fetchClipboardSnapshot(query);
    const first = snap.items[0];
    const selectedImageBase64 = first?.kind === "image" ? await loadClipboardImageBase64(first.id) : null;
    return {
      messages: buildClipboardSurface(snap, {
        query,
        filterKind: "all",
        selectedId: first?.id ?? "",
        confirmClear: false,
        selectedImageBase64,
      }),
    };
  },
  async onAction(action) {
    const dm = action.dataModel;
    const query = typeof dm.query === "string" ? dm.query : "";
    const filterKind = (dm.filterKind === "text" || dm.filterKind === "image" ? dm.filterKind : "all") as "all" | "text" | "image";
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
      effects.push({ type: "toast", tone: "ok", text: `已清空 ${removed} 条剪贴板历史` });
    } else if (action.actionName === "toggle_recording") {
      const next = Boolean(action.context.checked);
      await invoke("clipboard_set_capture", { enabled: next });
      effects.push({ type: "toast", tone: "info", text: next ? "已开启后台剪贴板记录" : "已暂停后台剪贴板记录" });
    } else if (action.actionName === "copy_selected") {
      const targetId = String(action.context.id ?? selectedId);
      if (targetId) {
        const copiedKind = await invoke<string>("clipboard_history_copy", { recordId: targetId });
        effects.push({ type: "toast", tone: "ok", text: copiedKind === "image" ? "已复制图片到剪贴板" : "已复制文本到剪贴板" });
      }
      return { messages: [], effects };
    } else if (action.actionName === "delete_selected") {
      if (selectedId) {
        await invoke("clipboard_history_delete", { recordId: selectedId });
        clipboardImageCache.delete(selectedId);
        selectedId = "";
        effects.push({ type: "toast", tone: "ok", text: "已删除该条记录" });
      }
    } else if (action.actionName === "save_note") {
      const detail = dm.detail as { text?: string } | undefined;
      if (detail?.text?.trim()) {
        effects.push({
          type: "save_note",
          text: detail.text.trim(),
          tags: ["剪贴板"],
        });
      }
      return { messages: [], effects };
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
    } else if (action.actionName === "open_in_qr") {
      const detail = dm.detail as { imageBase64?: string } | undefined;
      if (detail?.imageBase64) {
        effects.push({
          type: "open_tool",
          toolId: "keyline.qr-code",
          initialInput: { mode: "decode", imageBase64: detail.imageBase64, imageName: "clipboard.png" },
        });
      }
      return { messages: [], effects };
    } else if (action.actionName === "save_image") {
      const detail = dm.detail as { imageBase64?: string } | undefined;
      if (detail?.imageBase64) {
        effects.push({
          type: "save_file",
          filename: `clipboard-${Date.now()}.png`,
          base64: detail.imageBase64,
        });
      }
      return { messages: [], effects };
    }

    const snap = await fetchClipboardSnapshot(query);
    const filtered = filterKind === "all" ? snap.items : snap.items.filter((it) => it.kind === filterKind);
    const active = filtered.find((it) => it.id === selectedId) ?? filtered[0] ?? null;
    const selectedImageBase64 = active?.kind === "image" ? await loadClipboardImageBase64(active.id) : null;

    return {
      messages: buildClipboardSurface(snap, {
        query,
        filterKind,
        selectedId: active?.id ?? "",
        confirmClear,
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
const JSON_SAMPLE = `{
  "product": "Keyline",
  "engine": "0-Token A2UI Micro-Tool",
  "features": ["实时格式化", "嵌套字符串展开", "语法容错修复", "树形路径复制"],
  "nestedPayload": "{\\"status\\":\\"ready\\",\\"latencyMs\\":2}",
  "meta": { "version": "1.0", "zeroToken": true }
}`;

function buildJsonSurface(state: {
  source: string;
  mode: "format" | "minify" | "expand" | "tree";
  indent: "2" | "4" | "tab";
  autoRepair?: boolean;
}): A2UIMessage[] {
  const op: JsonOperation = state.mode === "minify" ? "minify" : state.mode === "expand" ? "expand" : "format";
  const analysis = transformJson(state.source, {
    operation: op,
    indent: state.indent,
    autoRepair: state.autoRepair,
  });

  const inputBytes = new TextEncoder().encode(state.source).length;
  const inputLines = state.source ? state.source.split(/\r?\n/).length : 0;

  const statsItems: A2UIKeyValueItem[] = analysis.stats
    ? [
        { label: "结构", value: `${analysis.stats.rootType}${analysis.stats.entryCount ? ` (${analysis.stats.entryCount} 项)` : ""}` },
        { label: "深度", value: `${analysis.stats.depth} 层`, mono: true },
        { label: "行数", value: `${analysis.stats.lines} 行`, mono: true },
        { label: "体积", value: formatBytes(analysis.stats.bytes), mono: true },
      ]
    : [];

  const hasError = !analysis.ok && Boolean(analysis.error);
  const errorMessage = analysis.error
    ? (analysis.error.line
        ? `第 ${analysis.error.line} 行、第 ${analysis.error.column ?? 1} 列：${analysis.error.message}`
        : analysis.error.message)
    : "";
  const hasRepairNotice = Boolean(analysis.repaired && analysis.repairNotes?.length);
  const isTreeMode = state.mode === "tree" && analysis.ok && state.source.trim().length > 0;
  const showCodeOutput = !hasError && !isTreeMode;

  const components: A2UIComponent[] = [
    { id: "root", type: "Column", gap: "none", grow: true, children: ["toolbar", "split"] },
    {
      id: "toolbar",
      type: "Toolbar",
      border: "bottom",
      leftIds: ["modeTabs", "indentSelect"],
      rightIds: ["pasteBtn", "sampleBtn", "clearBtn"],
    },
    {
      id: "modeTabs",
      type: "Tabs",
      value: { path: "/mode" },
      options: [
        { value: "format", label: "美化" },
        { value: "minify", label: "压缩" },
        { value: "expand", label: "展开嵌套" },
        { value: "tree", label: "树形" },
      ],
      action: { name: "recompute" },
    },
    {
      id: "indentSelect",
      type: "Select",
      label: "缩进",
      value: { path: "/indent" },
      options: [
        { value: "2", label: "2 空格" },
        { value: "4", label: "4 空格" },
        { value: "tab", label: "Tab" },
      ],
      changeAction: { name: "recompute" },
    },
    { id: "pasteBtn", type: "Button", label: "粘贴", variant: "glass", action: { name: "paste" } },
    { id: "sampleBtn", type: "Button", label: "示例", variant: "text", action: { name: "sample" } },
    { id: "clearBtn", type: "Button", label: "清空", variant: "text", action: { name: "clear" } },
    { id: "split", type: "SplitPane", ratio: 0.46, leftId: "leftPane", rightId: "rightPane" },
    {
      id: "leftPane",
      type: "Column",
      gap: "sm",
      padding: "md",
      grow: true,
      children: ["sourceInput"],
    },
    {
      id: "sourceInput",
      type: "TextArea",
      label: "原始输入",
      meta: { path: "/inputMeta" },
      value: { path: "/source" },
      placeholder: "粘贴或输入 JSON / JSONC / 带注释对象，实时 0 Token 解析…",
      mono: true,
      grow: true,
      debounceMs: 80,
      changeAction: { name: "recompute" },
    },
    {
      id: "rightPane",
      type: "Column",
      gap: "sm",
      padding: "md",
      grow: true,
      children: ["statsRow", "repairCallout", "errorCallout", "outputCode", "outputTree", "outputActions"],
    },
    {
      id: "statsRow",
      type: "KeyValue",
      visible: { path: "/hasStats" },
      items: { path: "/stats" },
      layout: "inline",
    },
    {
      id: "repairCallout",
      type: "Callout",
      visible: { path: "/hasRepairNotice" },
      tone: "ok",
      title: "已自动容错修复",
      message: { path: "/repairSummary" },
    },
    {
      id: "errorCallout",
      type: "Callout",
      visible: { path: "/hasError" },
      tone: "danger",
      title: "JSON 语法错误",
      message: { path: "/errorMessage" },
      actionLabel: "尝试容错修复",
      action: { name: "repair" },
    },
    {
      id: "outputCode",
      type: "CodeBlock",
      visible: { path: "/showCodeOutput" },
      code: { path: "/formatted" },
      language: "json",
      title: state.mode === "minify" ? "压缩结果" : state.mode === "expand" ? "展开嵌套结果" : "格式化结果",
      copyable: true,
      grow: true,
      emptyText: "在左侧输入或粘贴 JSON，右侧实时输出",
    },
    {
      id: "outputTree",
      type: "JsonTree",
      visible: { path: "/isTreeMode" },
      data: { path: "/parsed" },
      rootLabel: "$",
    },
    {
      id: "outputActions",
      type: "Row",
      gap: "sm",
      justify: "end",
      visible: { path: "/hasOutput" },
      children: ["copyOutputBtn", "saveJsonBtn", "sendDiffBtn"],
    },
    { id: "copyOutputBtn", type: "Button", label: "复制结果", variant: "filled", action: { name: "copy_output" } },
    { id: "saveJsonBtn", type: "Button", label: "保存 .json", variant: "glass", action: { name: "save_json" } },
    { id: "sendDiffBtn", type: "Button", label: "发往文本对比 ↗", variant: "capsule", action: { name: "send_diff" } },
  ];

  return [
    { createSurface: { surfaceId: JSON_SURFACE, rootId: "root", title: "JSON 工具", layout: "split" } },
    { updateComponents: { surfaceId: JSON_SURFACE, components, replace: true } },
    {
      updateDataModel: {
        surfaceId: JSON_SURFACE,
        value: {
          source: state.source,
          mode: state.mode,
          indent: state.indent,
          inputMeta: state.source ? `${inputLines} 行 · ${formatBytes(inputBytes)}` : "等待输入",
          formatted: analysis.formatted,
          parsed: analysis.parsed,
          stats: statsItems,
          hasStats: statsItems.length > 0,
          hasOutput: Boolean(analysis.ok && analysis.formatted),
          hasError,
          errorMessage,
          hasRepairNotice,
          repairSummary: (analysis.repairNotes ?? []).join("；"),
          isTreeMode,
          showCodeOutput,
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
    const mode = initialInput.operation === "minify" || initialInput.operation === "expand"
      ? initialInput.operation
      : "format";
    return {
      messages: buildJsonSurface({ source, mode, indent: "2" }),
    };
  },
  async onAction(action) {
    const dm = action.dataModel;
    let source = typeof dm.source === "string" ? dm.source : "";
    const mode = (dm.mode === "minify" || dm.mode === "expand" || dm.mode === "tree" ? dm.mode : "format") as "format" | "minify" | "expand" | "tree";
    const indent = (dm.indent === "4" || dm.indent === "tab" ? dm.indent : "2") as "2" | "4" | "tab";
    let autoRepair = false;
    const effects: A2UIEffect[] = [];

    if (action.actionName === "paste") {
      const clip = await readHostClipboardText();
      if (clip) {
        source = clip;
      } else {
        effects.push({ type: "toast", tone: "warn", text: "剪贴板中没有文本内容" });
      }
    } else if (action.actionName === "sample") {
      source = JSON_SAMPLE;
    } else if (action.actionName === "clear") {
      source = "";
    } else if (action.actionName === "repair") {
      autoRepair = true;
      const repaired = transformJson(source, { operation: "format", indent, autoRepair: true });
      if (repaired.ok && repaired.formatted) {
        source = repaired.formatted;
        effects.push({ type: "toast", tone: "ok", text: "已修复并格式化 JSON" });
      } else {
        effects.push({ type: "toast", tone: "error", text: "未能自动修复该段内容，请检查语法" });
      }
    } else if (action.actionName === "copy_output") {
      const formatted = typeof dm.formatted === "string" ? dm.formatted : "";
      if (formatted) effects.push({ type: "copy_text", text: formatted });
      return { messages: [], effects };
    } else if (action.actionName === "save_json") {
      const formatted = typeof dm.formatted === "string" ? dm.formatted : "";
      if (formatted) effects.push({ type: "save_file", filename: "formatted.json", text: formatted });
      return { messages: [], effects };
    } else if (action.actionName === "send_diff") {
      const formatted = typeof dm.formatted === "string" ? dm.formatted : "";
      effects.push({
        type: "open_tool",
        toolId: "keyline.diff",
        initialInput: { before: source, after: formatted },
      });
      return { messages: [], effects };
    }

    return {
      messages: buildJsonSurface({ source, mode, indent, autoRepair }),
      effects,
    };
  },
};

/* ============================================================================
   3. 二维码 (keyline.qr-code)
   ============================================================================ */

const QR_SURFACE = "keyline.qr-code";
const QR_MAX_BYTES = 669;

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
  size: "256" | "512" | "1024";
  decodeImageBase64: string;
  decodeImageMime: string;
  decodeImageName: string;
  decodedItems: string[];
  decodeError: string;
  decodeAttempted: boolean;
}): A2UIMessage[] {
  const bytes = new TextEncoder().encode(state.text).length;
  let qrSvg = "";
  let qrSrc = "";
  let qrError = "";
  if (state.mode === "generate" && state.text.trim()) {
    if (bytes > QR_MAX_BYTES) {
      qrError = `内容长度为 ${bytes} 字节，超出离线二维码单码上限（${QR_MAX_BYTES} 字节）。`;
    } else {
      try {
        qrSvg = encodeQrSvg(state.text);
        qrSrc = svgToDataUrl(qrSvg);
      } catch (err) {
        qrError = err instanceof Error ? err.message : "生成二维码失败。";
      }
    }
  }

  const decodedPrimary = state.decodedItems[0] ?? "";
  const decodedCombined = state.decodedItems.length > 1
    ? state.decodedItems.map((item, i) => `#${i + 1}\n${item}`).join("\n\n")
    : decodedPrimary;
  const decodePreviewSrc = state.decodeImageBase64
    ? `data:${state.decodeImageMime || "image/png"};base64,${state.decodeImageBase64}`
    : "";

  const isGenerate = state.mode === "generate";
  const isDecode = !isGenerate;

  const components: A2UIComponent[] = [
    { id: "root", type: "Column", gap: "none", grow: true, children: ["toolbar", "genSplit", "decSplit"] },
    {
      id: "toolbar",
      type: "Toolbar",
      border: "bottom",
      leftIds: ["modeTabs"],
      rightIds: ["sizeSelect", "pasteTextBtn", "clearTextBtn", "decodeClipImgBtn"],
    },
    {
      id: "modeTabs",
      type: "Tabs",
      value: { path: "/mode" },
      options: [
        { value: "generate", label: "生成二维码" },
        { value: "decode", label: "识别二维码" },
      ],
      action: { name: "switch_mode" },
    },
    {
      id: "sizeSelect",
      type: "Select",
      label: "导出尺寸",
      visible: { path: "/isGenerate" },
      value: { path: "/size" },
      options: [
        { value: "256", label: "256 × 256" },
        { value: "512", label: "512 × 512" },
        { value: "1024", label: "1024 × 1024" },
      ],
      changeAction: { name: "update_text" },
    },
    {
      id: "pasteTextBtn",
      type: "Button",
      label: "粘贴剪贴板",
      variant: "glass",
      visible: { path: "/isGenerate" },
      action: { name: "paste_text" },
    },
    {
      id: "clearTextBtn",
      type: "Button",
      label: "清空",
      variant: "text",
      visible: { path: "/isGenerate" },
      action: { name: "clear_text" },
    },
    {
      id: "decodeClipImgBtn",
      type: "Button",
      label: "识别最新剪贴板图片",
      variant: "glass",
      visible: { path: "/isDecode" },
      action: { name: "decode_latest_clipboard" },
    },

    // --- Generate Mode ---
    {
      id: "genSplit",
      type: "SplitPane",
      visible: { path: "/isGenerate" },
      ratio: 0.48,
      leftId: "genLeft",
      rightId: "genRight",
    },
    {
      id: "genLeft",
      type: "Column",
      gap: "sm",
      padding: "md",
      grow: true,
      children: ["qrInput", "qrErrorBox"],
    },
    {
      id: "qrInput",
      type: "TextArea",
      label: "编码内容（纯本地生成，绝不上传网络）",
      meta: { path: "/byteMeta" },
      value: { path: "/text" },
      placeholder: "输入网址、Wi-Fi 配置或任意文本，右侧即时生成高清二维码…",
      grow: true,
      debounceMs: 60,
      changeAction: { name: "update_text" },
    },
    {
      id: "qrErrorBox",
      type: "Callout",
      visible: { path: "/hasQrError" },
      tone: "danger",
      message: { path: "/qrError" },
    },
    {
      id: "genRight",
      type: "Column",
      gap: "md",
      padding: "md",
      grow: true,
      children: ["qrPreview", "genActions"],
    },
    {
      id: "qrPreview",
      type: "ImageView",
      src: { path: "/qrSrc" },
      frame: "qr",
      alt: "生成的二维码",
      caption: { path: "/qrCaption" },
      emptyText: "在左侧输入文本或链接即可离线生成二维码",
    },
    {
      id: "genActions",
      type: "Row",
      gap: "sm",
      justify: "center",
      visible: { path: "/hasQr" },
      children: ["copyPngBtn", "savePngBtn", "saveSvgBtn"],
    },
    { id: "copyPngBtn", type: "Button", label: "复制图片", variant: "filled", action: { name: "copy_png" } },
    { id: "savePngBtn", type: "Button", label: "保存 PNG", variant: "glass", action: { name: "save_png" } },
    { id: "saveSvgBtn", type: "Button", label: "保存 SVG", variant: "capsule", action: { name: "save_svg" } },

    // --- Decode Mode ---
    {
      id: "decSplit",
      type: "SplitPane",
      visible: { path: "/isDecode" },
      ratio: 0.46,
      leftId: "decLeft",
      rightId: "decRight",
    },
    {
      id: "decLeft",
      type: "Column",
      gap: "sm",
      padding: "md",
      grow: true,
      children: ["qrDrop"],
    },
    {
      id: "qrDrop",
      type: "FileDrop",
      accept: "image",
      pickNativeImage: true,
      label: state.decodeImageName ? `已加载：${state.decodeImageName}` : "拖入图片、点击选择，或按 ⌘V 粘贴截图",
      hint: "使用本机 CoreImage 引擎离线解码，支持倾斜与反色二维码",
      previewSrc: { path: "/decodePreviewSrc" },
      action: { name: "decode_image" },
    },
    {
      id: "decRight",
      type: "Column",
      gap: "md",
      padding: "md",
      grow: true,
      children: ["decErrorCallout", "decEmptyCallout", "decWaiting", "decResultBlock", "decActions"],
    },
    {
      id: "decErrorCallout",
      type: "Callout",
      visible: { path: "/hasDecodeError" },
      tone: "danger",
      title: "识别失败",
      message: { path: "/decodeError" },
    },
    {
      id: "decEmptyCallout",
      type: "Callout",
      visible: { path: "/hasNoQrFound" },
      tone: "warn",
      title: "未检测到二维码",
      message: "请尝试更清晰的截图或确保二维码区域完整无遮挡。",
    },
    {
      id: "decWaiting",
      type: "EmptyState",
      visible: { path: "/isDecodeWaiting" },
      icon: "qr",
      title: "等待图片输入",
      description: "拖入二维码图片、按 ⌘V 粘贴截图，或点右上角直接识别最近复制的剪贴板图片。",
    },
    {
      id: "decResultBlock",
      type: "CodeBlock",
      visible: { path: "/hasDecoded" },
      code: { path: "/decodedCombined" },
      language: looksLikeJson(decodedPrimary) ? "json" : "text",
      title: state.decodedItems.length > 1 ? `识别结果（共 ${state.decodedItems.length} 个）` : "识别结果",
      copyable: true,
      grow: true,
    },
    {
      id: "decActions",
      type: "Row",
      gap: "sm",
      wrap: true,
      visible: { path: "/hasDecoded" },
      children: ["copyDecodedBtn", "openDecodedUrlBtn", "openDecodedJsonBtn"],
    },
    { id: "copyDecodedBtn", type: "Button", label: "复制识别内容", variant: "filled", action: { name: "copy_decoded" } },
    {
      id: "openDecodedUrlBtn",
      type: "Button",
      label: "在浏览器打开 ↗",
      variant: "capsule",
      visible: { path: "/decodedIsUrl" },
      action: { name: "open_decoded_url" },
    },
    {
      id: "openDecodedJsonBtn",
      type: "Button",
      label: "用 JSON 工具打开 ↗",
      variant: "capsule",
      visible: { path: "/decodedIsJson" },
      action: { name: "open_decoded_json" },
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
          isGenerate,
          isDecode,
          text: state.text,
          size: state.size,
          byteMeta: `${bytes} / ${QR_MAX_BYTES} B`,
          qrSvg,
          qrSrc,
          qrCaption: qrSrc ? `ECC-M · 导出尺寸 ${state.size}×${state.size}px` : "",
          hasQr: Boolean(qrSrc),
          qrError,
          hasQrError: Boolean(qrError),
          decodeImageBase64: state.decodeImageBase64,
          decodeImageMime: state.decodeImageMime,
          decodeImageName: state.decodeImageName,
          decodePreviewSrc,
          decodedItems: state.decodedItems,
          decodedCombined,
          decodedPrimary,
          hasDecoded: state.decodedItems.length > 0,
          decodedIsUrl: looksLikeUrl(decodedPrimary),
          decodedIsJson: looksLikeJson(decodedPrimary),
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
        size: "512",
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
    let text = typeof dm.text === "string" ? dm.text : "";
    const size = (dm.size === "256" || dm.size === "1024" ? dm.size : "512") as "256" | "512" | "1024";
    let decodeImageBase64 = typeof dm.decodeImageBase64 === "string" ? dm.decodeImageBase64 : "";
    let decodeImageMime = typeof dm.decodeImageMime === "string" ? dm.decodeImageMime : "image/png";
    let decodeImageName = typeof dm.decodeImageName === "string" ? dm.decodeImageName : "";
    let decodedItems = Array.isArray(dm.decodedItems) ? (dm.decodedItems as string[]) : [];
    let decodeError = typeof dm.decodeError === "string" ? dm.decodeError : "";
    let decodeAttempted = Boolean(decodeImageBase64);
    const effects: A2UIEffect[] = [];

    if (action.actionName === "paste_text") {
      const clip = await readHostClipboardText();
      if (clip) text = clip;
      else effects.push({ type: "toast", tone: "warn", text: "剪贴板中没有文本内容" });
    } else if (action.actionName === "clear_text") {
      text = "";
    } else if (action.actionName === "copy_png") {
      if (text.trim()) {
        const pngBase64 = await renderQrPngBase64(text, Number(size));
        effects.push({ type: "copy_image", base64: pngBase64 });
      }
      return { messages: [], effects };
    } else if (action.actionName === "save_png") {
      if (text.trim()) {
        const pngBase64 = await renderQrPngBase64(text, Number(size));
        effects.push({ type: "save_file", filename: `qrcode-${size}px.png`, base64: pngBase64 });
      }
      return { messages: [], effects };
    } else if (action.actionName === "save_svg") {
      const svg = typeof dm.qrSvg === "string" ? dm.qrSvg : "";
      if (svg) effects.push({ type: "save_file", filename: "qrcode.svg", text: svg });
      return { messages: [], effects };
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
        if (decodedItems.length > 0) {
          effects.push({ type: "toast", tone: "ok", text: `成功识别 ${decodedItems.length} 个二维码` });
        }
      }
    } else if (action.actionName === "decode_latest_clipboard") {
      mode = "decode";
      const snap = await fetchClipboardSnapshot("");
      const latestImg = snap.items.find((it) => it.kind === "image");
      if (!latestImg) {
        effects.push({ type: "toast", tone: "warn", text: "剪贴板历史中没有图片记录" });
      } else {
        const b64 = await loadClipboardImageBase64(latestImg.id);
        if (b64) {
          decodeImageBase64 = b64;
          decodeImageMime = "image/png";
          decodeImageName = "最新剪贴板图片.png";
          decodeAttempted = true;
          const res = await decodeQrImageBase64(b64);
          decodedItems = res.results;
          decodeError = res.error ?? "";
          if (decodedItems.length > 0) {
            effects.push({ type: "toast", tone: "ok", text: `成功识别 ${decodedItems.length} 个二维码` });
          }
        }
      }
    } else if (action.actionName === "copy_decoded") {
      const combined = typeof dm.decodedCombined === "string" ? dm.decodedCombined : "";
      if (combined) effects.push({ type: "copy_text", text: combined });
      return { messages: [], effects };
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
        size,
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
  ignoreWhitespace: boolean;
  changesOnly: boolean;
}): A2UIMessage[] {
  const result = computeTextDiff(state.before, state.after, {
    ignoreWhitespace: state.ignoreWhitespace,
  });
  const hasAnyText = Boolean(state.before || state.after);
  const { added, removed, modified, identical, totalBeforeLines, totalAfterLines } = result.stats;

  const isEdit = state.viewMode === "edit";
  const isFullDiff = !isEdit;
  const diffDisplayMode = state.viewMode === "unified" ? "unified" : "side-by-side";

  const components: A2UIComponent[] = [
    { id: "root", type: "Column", gap: "none", grow: true, children: ["toolbar", "editSplit", "fullDiffWrap"] },
    {
      id: "toolbar",
      type: "Toolbar",
      border: "bottom",
      leftIds: ["viewTabs", "ignoreWsSwitch", "changesOnlySwitch"],
      rightIds: ["statIdentical", "statAdded", "statRemoved", "statMod", "swapBtn", "clearBtn", "copyPatchBtn"],
    },
    {
      id: "viewTabs",
      type: "Tabs",
      value: { path: "/viewMode" },
      options: [
        { value: "edit", label: "对照编辑" },
        { value: "side-by-side", label: "并排差异" },
        { value: "unified", label: "统一补丁" },
      ],
      action: { name: "recompute" },
    },
    {
      id: "ignoreWsSwitch",
      type: "Switch",
      checked: { path: "/ignoreWhitespace" },
      label: "忽略空白",
      changeAction: { name: "recompute" },
    },
    {
      id: "changesOnlySwitch",
      type: "Switch",
      checked: { path: "/changesOnly" },
      label: "仅看变更",
      changeAction: { name: "recompute" },
    },
    {
      id: "statIdentical",
      type: "Badge",
      visible: { path: "/showIdenticalBadge" },
      label: "完全一致",
      tone: "ok",
    },
    {
      id: "statAdded",
      type: "Badge",
      visible: { path: "/showAddedBadge" },
      label: { path: "/addedLabel" },
      tone: "ok",
    },
    {
      id: "statRemoved",
      type: "Badge",
      visible: { path: "/showRemovedBadge" },
      label: { path: "/removedLabel" },
      tone: "danger",
    },
    {
      id: "statMod",
      type: "Badge",
      visible: { path: "/showModBadge" },
      label: { path: "/modLabel" },
      tone: "accent",
    },
    { id: "swapBtn", type: "Button", label: "交换", variant: "glass", action: { name: "swap" } },
    { id: "clearBtn", type: "Button", label: "清空", variant: "text", action: { name: "clear" } },
    {
      id: "copyPatchBtn",
      type: "Button",
      label: "复制 Diff",
      variant: "capsule",
      disabled: !result.unified,
      action: { name: "copy_patch" },
    },
    // Contained Edit + Live Diff Split
    {
      id: "editSplit",
      type: "SplitPane",
      visible: { path: "/isEdit" },
      direction: "vertical",
      ratio: 0.44,
      leftId: "inputsSplit",
      rightId: "liveDiffWrap",
    },
    {
      id: "inputsSplit",
      type: "SplitPane",
      ratio: 0.5,
      leftId: "beforePane",
      rightId: "afterPane",
    },
    {
      id: "beforePane",
      type: "Column",
      gap: "xs",
      padding: "sm",
      grow: true,
      children: ["beforeInput"],
    },
    {
      id: "beforeInput",
      type: "TextArea",
      label: "原文本 (Before)",
      meta: { path: "/beforeMeta" },
      value: { path: "/before" },
      placeholder: "粘贴修改前的文本…",
      mono: true,
      grow: true,
      debounceMs: 90,
      changeAction: { name: "recompute" },
    },
    {
      id: "afterPane",
      type: "Column",
      gap: "xs",
      padding: "sm",
      grow: true,
      children: ["afterInput"],
    },
    {
      id: "afterInput",
      type: "TextArea",
      label: "新文本 (After)",
      meta: { path: "/afterMeta" },
      value: { path: "/after" },
      placeholder: "粘贴修改后的文本…",
      mono: true,
      grow: true,
      debounceMs: 90,
      changeAction: { name: "recompute" },
    },
    {
      id: "liveDiffWrap",
      type: "Column",
      gap: "none",
      padding: "sm",
      grow: true,
      children: ["liveDiffView"],
    },
    {
      id: "liveDiffView",
      type: "DiffView",
      before: { path: "/before" },
      after: { path: "/after" },
      mode: "side-by-side",
      ignoreWhitespace: { path: "/ignoreWhitespace" },
      changesOnly: { path: "/changesOnly" },
      beforeLabel: "原文本",
      afterLabel: "新文本",
    },
    // Full-screen Diff mode
    {
      id: "fullDiffWrap",
      type: "Column",
      visible: { path: "/isFullDiff" },
      gap: "none",
      padding: "sm",
      grow: true,
      children: ["fullDiffView"],
    },
    {
      id: "fullDiffView",
      type: "DiffView",
      before: { path: "/before" },
      after: { path: "/after" },
      mode: { path: "/diffDisplayMode" },
      ignoreWhitespace: { path: "/ignoreWhitespace" },
      changesOnly: { path: "/changesOnly" },
      beforeLabel: "原文本",
      afterLabel: "新文本",
    },
  ];

  return [
    { createSurface: { surfaceId: DIFF_SURFACE, rootId: "root", title: "文本对比", layout: "split" } },
    { updateComponents: { surfaceId: DIFF_SURFACE, components, replace: true } },
    {
      updateDataModel: {
        surfaceId: DIFF_SURFACE,
        value: {
          before: state.before,
          after: state.after,
          viewMode: state.viewMode,
          diffDisplayMode,
          isEdit,
          isFullDiff,
          ignoreWhitespace: state.ignoreWhitespace,
          changesOnly: state.changesOnly,
          beforeMeta: `${totalBeforeLines} 行`,
          afterMeta: `${totalAfterLines} 行`,
          unified: result.unified,
          showIdenticalBadge: hasAnyText && identical,
          showAddedBadge: added > 0,
          addedLabel: `+${added} 新增`,
          showRemovedBadge: removed > 0,
          removedLabel: `-${removed} 删除`,
          showModBadge: modified > 0,
          modLabel: `~${modified} 修改`,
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
    const viewMode = before && after ? "side-by-side" : "edit";
    return {
      messages: buildDiffSurface({
        before,
        after,
        viewMode,
        ignoreWhitespace: Boolean(initialInput.ignoreWhitespace),
        changesOnly: false,
      }),
    };
  },
  async onAction(action) {
    const dm = action.dataModel;
    let before = typeof dm.before === "string" ? dm.before : "";
    let after = typeof dm.after === "string" ? dm.after : "";
    const viewMode = (dm.viewMode === "side-by-side" || dm.viewMode === "unified" ? dm.viewMode : "edit") as "edit" | "side-by-side" | "unified";
    const ignoreWhitespace = Boolean(dm.ignoreWhitespace);
    const changesOnly = Boolean(dm.changesOnly);
    const effects: A2UIEffect[] = [];

    if (action.actionName === "swap") {
      [before, after] = [after, before];
      effects.push({ type: "toast", tone: "info", text: "已交换左右文本" });
    } else if (action.actionName === "clear") {
      before = "";
      after = "";
    } else if (action.actionName === "copy_patch") {
      const unified = typeof dm.unified === "string" ? dm.unified : "";
      if (unified) effects.push({ type: "copy_text", text: unified });
      return { messages: [], effects };
    }

    return {
      messages: buildDiffSurface({ before, after, viewMode, ignoreWhitespace, changesOnly }),
      effects,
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
