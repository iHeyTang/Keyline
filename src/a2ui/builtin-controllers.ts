import { invoke, isTauri } from "@tauri-apps/api/core";
import type {
  A2UIComponent,
  A2UIEffect,
  A2UIListItem,
  A2UIMessage,
  A2UIResponse,
  A2UIUserAction,
} from "../../packages/agent/a2ui.ts";
import type { ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import { tr } from "../shared/i18n.ts";
import { findToolForTrigger } from "../shared/tool-triggers";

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

interface HandoffToolTargets {
  jsonToolId?: string;
  qrGenToolId?: string;
  qrDecodeToolId?: string;
}

const CLIPBOARD_SURFACE = "keyline.clipboard-history";
const clipboardImageCache = new Map<string, string>();

async function resolveInstalledHandoffTargets(): Promise<HandoffToolTargets> {
  if (!isTauri()) return {};
  try {
    const tools = await invoke<ToolRegistryRecord[]>("agent_workspace_rpc", {
      method: "tools_list",
      args: { enabledOnly: true },
    });
    if (!Array.isArray(tools)) return {};
    const jsonTool = findToolForTrigger(tools, "json");
    const qrGenTool = findToolForTrigger(tools, "qr_generate") ?? findToolForTrigger(tools, "url");
    const qrDecodeTool = findToolForTrigger(tools, "qr_decode");
    return {
      ...(jsonTool ? { jsonToolId: jsonTool.id } : {}),
      ...(qrGenTool ? { qrGenToolId: qrGenTool.id } : {}),
      ...(qrDecodeTool ? { qrDecodeToolId: qrDecodeTool.id } : {}),
    };
  } catch {
    return {};
  }
}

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
    handoffTargets?: HandoffToolTargets;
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
  const targets = state.handoffTargets ?? {};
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
      visible: { path: "/detail/canHandoffJson" },
    },
    {
      id: "btn_handoff_qr_gen",
      type: "Button",
      label: tr("生成二维码", "Create QR"),
      variant: "glass",
      size: "small",
      action: { name: "open_in_qr_generate" },
      visible: { path: "/detail/canHandoffQrGen" },
    },
    {
      id: "btn_handoff_qr_decode",
      type: "Button",
      label: tr("识别二维码", "Scan QR"),
      variant: "glass",
      size: "small",
      action: { name: "open_in_qr_decode" },
      visible: { path: "/detail/canHandoffQrDecode" },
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
          handoffTargets: targets,
          detail: {
            isText: Boolean(selected && !isImage),
            isImage: Boolean(selected && isImage),
            isJson,
            isUrl,
            canHandoffJson: isJson && Boolean(targets.jsonToolId),
            canHandoffQrGen: isUrl && Boolean(targets.qrGenToolId),
            canHandoffQrDecode: isImage && Boolean(targets.qrDecodeToolId),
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
    const [snap, handoffTargets] = await Promise.all([
      fetchClipboardSnapshot(query),
      resolveInstalledHandoffTargets(),
    ]);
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
        handoffTargets,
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
    const storedTargets = (dm.handoffTargets && typeof dm.handoffTargets === "object"
      ? dm.handoffTargets
      : {}) as HandoffToolTargets;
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
      const targetId = storedTargets.jsonToolId || (await resolveInstalledHandoffTargets()).jsonToolId;
      if (detail?.text && targetId) {
        effects.push({
          type: "open_tool",
          toolId: targetId,
          initialInput: { text: detail.text },
        });
      } else {
        effects.push({ type: "toast", tone: "info", text: tr("请先在模板广场安装「JSON 工具」小工具", "Please install the \"JSON Viewer\" Micro-Tool from the Marketplace first") });
      }
      return { messages: [], effects };
    } else if (action.actionName === "open_in_qr_generate") {
      const detail = dm.detail as { text?: string } | undefined;
      const targetId = storedTargets.qrGenToolId || (await resolveInstalledHandoffTargets()).qrGenToolId;
      if (detail?.text && targetId) {
        effects.push({
          type: "open_tool",
          toolId: targetId,
          initialInput: { mode: "generate", text: detail.text.trim() },
        });
      } else {
        effects.push({ type: "toast", tone: "info", text: tr("请先在模板广场安装「二维码」小工具", "Please install the \"QR Code\" Micro-Tool from the Marketplace first") });
      }
      return { messages: [], effects };
    } else if (action.actionName === "open_in_qr_decode") {
      const detail = dm.detail as { imageBase64?: string } | undefined;
      const targetId = storedTargets.qrDecodeToolId || (await resolveInstalledHandoffTargets()).qrDecodeToolId;
      if (detail?.imageBase64 && targetId) {
        effects.push({
          type: "open_tool",
          toolId: targetId,
          initialInput: { mode: "decode", imageBase64: detail.imageBase64, imageName: "clipboard.png" },
        });
      } else {
        effects.push({ type: "toast", tone: "info", text: tr("请先在模板广场安装「二维码」小工具", "Please install the \"QR Code\" Micro-Tool from the Marketplace first") });
      }
      return { messages: [], effects };
    }

    const [snap, handoffTargets] = await Promise.all([
      fetchClipboardSnapshot(query),
      action.actionName === "refresh" ? resolveInstalledHandoffTargets() : Promise.resolve(storedTargets),
    ]);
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
        handoffTargets,
      }),
      effects,
    };
  },
};

/* ============================================================================
   Registry Lookup
   ============================================================================ */

const BUILTIN_CONTROLLERS = new Map<string, BuiltinA2UIController>([
  [clipboardHistoryController.toolId, clipboardHistoryController],
]);

const BUILTIN_CONTROLLER_ALIASES: Record<string, string> = {
  clipboard: "keyline.clipboard-history",
  "clipboard-history": "keyline.clipboard-history",
};

export function getBuiltinA2UIController(toolId: string): BuiltinA2UIController | undefined {
  const direct = BUILTIN_CONTROLLERS.get(toolId);
  if (direct) return direct;
  const canonical = BUILTIN_CONTROLLER_ALIASES[toolId.trim().toLowerCase()];
  return canonical ? BUILTIN_CONTROLLERS.get(canonical) : undefined;
}
