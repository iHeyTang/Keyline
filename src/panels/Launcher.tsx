import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Tooltip } from "../../packages/ui/index.js";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remend from "remend";

const LAUNCHER_REMARK_PLUGINS = [remarkGfm];

const QuickPeekMarkdown = memo(function QuickPeekMarkdown({
  output,
  streaming,
}: {
  output: string;
  streaming: boolean;
}) {
  return (
    <Markdown remarkPlugins={LAUNCHER_REMARK_PLUGINS}>
      {streaming ? remend(output) : output}
    </Markdown>
  );
});
import { stageFileViaTauriChunks } from "./workspace-window-helpers";
import { DraftAttachmentPreview, FileTypeIcon } from "./AgentArtifactPreview";
import { detectArtifactPreviewKind, inferPreviewMimeType } from "./artifact-preview-model";
import type {
  AgentProfile, ApprovalRequest, Channel, MatterSummary, Organization, QuickAction, RuntimeProviderRecord, TaskProject, ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import { reconcileValue } from "../shared/structural-share";
import { completedQuickPeek, launcherShortcutMode, resolveTaskDestination, taskDispatchRequest, unfilledShortcutFields, type TaskDestination } from "../shared/task-dispatch";
import {
  filterPlaybooksForProject,
  matchProjectFromDesktopContext,
  selectPlaybooksForFlash,
  selectToolsForLauncher,
} from "../shared/capability-scope";
import {
  extractMentionTokens,
  findTrailingMentionQuery,
  matchAgentMentionQuery,
  resolveMentionToken,
} from "../../packages/agent/agent-mention.ts";
import {
  applyPlaybookVariables,
  extractPlaybookVariables,
  matchPlaybookQuery,
  playbookSlashLabel,
} from "../../packages/agent/composer-commands.ts";
import {
  getClipboardFiles,
  insertPlainTextIntoEditable,
  resolvePastedContent,
  type ClipboardFilesResult,
} from "../shared/clipboard-files";
import {
  inspectClipboardPreview,
  type ClipboardPreview,
  type ClipboardQuickSuggestion,
} from "../shared/quick-tools";
import {
  rankLocalHits,
  shouldQueryLocalDesktop,
  type LauncherAppItem,
  type LauncherFileItem,
  type LauncherLocalHit,
  type LauncherSystemAction,
  type LauncherSystemIconKind,
} from "../shared/launcher-local-search";
import { findBuiltinTool } from "../../packages/agent/builtin-tools.ts";
import { findToolForTrigger } from "../shared/tool-triggers";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { useVoiceDictation } from "../shared/useVoiceDictation";
import { PermissionPromptBanner } from "../shared/PermissionPromptBanner";
import {
  detectSystemPermissionFromMessage,
  type SystemPermissionKind,
} from "../shared/system-permissions";
import { PartnerAvatar } from "./PartnerAvatar";
import { DesktopReferences } from "./DesktopReferences";
import { CapabilitySuggestion } from "./CapabilitySuggestion";
import { ToolMaterialPicker } from "./ToolMaterialPicker";
import { matchesMaterials, type MaterialItem } from "../shared/tool-materials";
import { useI18n } from "../shared/i18n";
import { shouldHandleLauncherKey } from "./launcher-keys";
import "./launcher.css";

type DispatchMode = "task" | "peek" | "chat";

interface DispatchOverview {
  organizations?: Organization[];
  activeOrgId?: string | null;
  channels: Channel[];
  agents: AgentProfile[];
  secretaryAgentId?: string;
  providers: RuntimeProviderRecord[];
  approvals: ApprovalRequest[];
  projects?: TaskProject[];
  matters?: MatterSummary[];
  quickActions?: QuickAction[];
  tools?: ToolRegistryRecord[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
}

interface MentionOption {
  kind: "auto" | "agent" | "channel";
  id: string;
  title: string;
  subtitle: string;
  badge: string;
  agent?: AgentProfile;
  agentId?: string;
  channelId?: string;
}

interface LauncherAttachment {
  id: string;
  contextId?: string;
  nativeId?: string;
  name: string;
  mime: string;
  size: number;
  base64?: string;
  isImage: boolean;
  textExcerpt?: string;
  truncated?: boolean;
  previewUrl?: string;
  selectedText?: string;
  source: "screenshot" | "paste" | "drop";
}

interface DroppedFilePayload {
  contextId: string;
  id: string;
  name: string;
  mime: string;
  size: number;
  base64?: string;
  isImage: boolean;
  textExcerpt?: string;
  truncated?: boolean;
}

interface QuickStreamEvent {
  streamId: string;
  actionId?: string;
  agentId?: string;
  agentName?: string;
  type: "delta" | "done" | "error" | "aborted";
  delta?: string;
  text?: string;
  error?: string;
}

interface QuickPeekState {
  streamId: string;
  title: string;
  actionId: string;
  agentId?: string;
  agentName?: string;
  prompt: string;
  displayPrompt: string;
  status: "running" | "streaming" | "done" | "error";
  output: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  copied?: boolean;
}

const LAUNCHER_PEEK_TWEAK_CHIPS = [
  { id: "concise", zh: "更精简", en: "More concise" },
  { id: "details", zh: "展开细节", en: "Expand details" },
  { id: "checklist", zh: "转成清单", en: "Turn into checklist" },
  { id: "translate-en", zh: "翻译成英文", en: "Translate to English" },
] as const;

interface QuickChipSpec {
  id: string;
  label: string;
  actionId: string;
  kind: "peek" | "tool_qr_decode" | "material";
}

type DrawerKind = "partners" | "playbooks" | "local";

type LocalDrawerEntry =
  | { kind: "app"; id: string; app: LauncherAppItem; strong: boolean }
  | { kind: "system"; id: string; action: LauncherSystemAction; strong: boolean }
  | { kind: "tool"; id: string; tool: ToolRegistryRecord }
  | { kind: "file"; id: string; file: LauncherFileItem }
  | { kind: "ai_fallback"; id: string; query: string };

interface DrawerSnapshot {
  kind: DrawerKind;
  mentions: MentionOption[];
  playbooks: QuickAction[];
  localEntries: LocalDrawerEntry[];
  hasDesktopHits: boolean;
  strongPrimaryMatch: boolean;
  state: "open" | "closing";
}

function renderSystemActionIcon(kind: LauncherSystemIconKind) {
  switch (kind) {
    case "screenshot":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.5 5.2V3.5a1 1 0 0 1 1-1h1.7M10.8 2.5h1.7a1 1 0 0 1 1 1v1.7M13.5 10.8v1.7a1 1 0 0 1-1 1h-1.7M5.2 13.5H3.5a1 1 0 0 1-1-1v-1.7" />
          <circle cx="8" cy="8" r="2.1" />
        </svg>
      );
    case "appearance":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 2.5a5.5 5.5 0 0 1 0 11Z" fill="currentColor" stroke="none" />
        </svg>
      );
    case "lock":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3.4" y="7" width="9.2" height="6.5" rx="1.6" />
          <path d="M5.4 7V5.2a2.6 2.6 0 0 1 5.2 0V7" />
        </svg>
      );
    case "settings":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="8" cy="8" r="2.2" />
          <path d="M8 2.4v1.4M8 12.2v1.4M2.4 8h1.4M12.2 8h1.4M4 4l1 1M11 11l1 1M12 4l-1 1M5 11l-1 1" />
        </svg>
      );
    case "trash":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.8 4.4h10.4M6.2 4.4V3.1a.9.9 0 0 1 .9-.9h1.8a.9.9 0 0 1 .9.9v1.3" />
          <path d="M4.2 4.4 4.8 12.6a1.1 1.1 0 0 0 1.1 1h4.2a1.1 1.1 0 0 0 1.1-1l.6-8.2" />
        </svg>
      );
    case "desk":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2.5" y="2.8" width="11" height="10.4" rx="2" />
          <path d="M6.2 2.8v10.4" />
        </svg>
      );
    case "preferences":
      return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 4.8h10M3 8h10M3 11.2h10" />
          <circle cx="5.6" cy="4.8" r="1.2" fill="var(--dl-surface)" />
          <circle cx="10.4" cy="8" r="1.2" fill="var(--dl-surface)" />
          <circle cx="6.8" cy="11.2" r="1.2" fill="var(--dl-surface)" />
        </svg>
      );
  }
}

interface HighlightMetrics {
  top: number;
  height: number;
  visible: boolean;
  animate: boolean;
}

const MAX_ATTACHMENTS = 6;
const MAX_IMAGE_PREVIEW_BYTES = 8 * 1024 * 1024;
const COMPACT_HEIGHT = 110;
const SINGLE_IMAGE_EXTRA_HEIGHT = 40;
const MULTI_FILES_EXTRA_HEIGHT = 76;
const PLAYBOOK_VARS_EXTRA_HEIGHT = 162;
const MAX_EXPANDED_HEIGHT = 472;
const DRAWER_CLOSE_MS = 200;

function toBase64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(text);
}

function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function fileToAttachment(file: File, source: "paste" | "drop"): Promise<LauncherAttachment> {
  const mime = inferPreviewMimeType({ name: file.name, mimeType: file.type });
  const isImage = /^image\/(png|jpeg|gif|webp)$/i.test(mime);
  let contextId: string | undefined;
  let nativeId: string | undefined;
  let base64: string | undefined;
  let textExcerpt: string | undefined;
  let truncated = false;

  if (isTauri()) {
    const staged = await stageFileViaTauriChunks(file);
    contextId = staged.contextId;
    nativeId = staged.id;
    if (isImage && file.size <= MAX_IMAGE_PREVIEW_BYTES) {
      base64 = toBase64(await file.arrayBuffer());
    } else if (!isImage) {
      const prefix = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer());
      let hasNul = false;
      for (let i = 0; i < Math.min(prefix.length, 4096); i += 1) {
        if (prefix[i] === 0) {
          hasNul = true;
          break;
        }
      }
      if (!hasNul) {
        try {
          const decoded = new TextDecoder("utf-8", { fatal: false }).decode(prefix);
          textExcerpt = decoded.slice(0, 14_000);
          truncated = file.size > 64 * 1024 || decoded.length > 14_000;
        } catch { /* binary */ }
      }
    }
  } else {
    const buf = await file.arrayBuffer();
    base64 = toBase64(buf);
    if (!isImage && buf.byteLength <= 256 * 1024) {
      const view = new Uint8Array(buf);
      let hasNul = false;
      for (let i = 0; i < Math.min(view.length, 4096); i += 1) {
        if (view[i] === 0) {
          hasNul = true;
          break;
        }
      }
      if (!hasNul) {
        try {
          const decoded = new TextDecoder("utf-8", { fatal: true }).decode(view);
          textExcerpt = decoded.slice(0, 14_000);
          truncated = decoded.length > 14_000;
        } catch { /* binary */ }
      }
    }
  }

  return {
    id: crypto.randomUUID(),
    ...(contextId ? { contextId, nativeId } : {}),
    name: file.name || (isImage ? "image.png" : "file"),
    mime,
    size: file.size,
    selectedText: (file as File & { selectedText?: string }).selectedText,
    base64,
    isImage,
    textExcerpt,
    truncated,
    previewUrl: isImage && base64 ? `data:${mime};base64,${base64}` : undefined,
    source,
  };
}

function droppedToAttachment(item: DroppedFilePayload): LauncherAttachment {
  return {
    id: crypto.randomUUID(),
    contextId: item.contextId,
    nativeId: item.id,
    name: item.name,
    mime: item.mime,
    size: item.size,
    base64: item.base64,
    isImage: item.isImage,
    textExcerpt: item.textExcerpt,
    truncated: item.truncated,
    previewUrl: item.isImage && item.base64 ? `data:${item.mime};base64,${item.base64}` : undefined,
    source: "drop",
  };
}

export function Launcher() {
  const { tr } = useI18n();
  const trRef = useRef(tr);
  trRef.current = tr;
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<LauncherAttachment[]>([]);
  const [materialPicker, setMaterialPicker] = useState<{ toolId?: string; pending?: MaterialItem[] }>();
  const [referenceHeight, setReferenceHeight] = useState(0);
  const [referenceSession, setReferenceSession] = useState(0);
  const [suggestionHeight, setSuggestionHeight] = useState(0);
  const [searchHistory,setSearchHistory] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [suggesting, setSuggesting] = useState(false);
  const [materialHeight, setMaterialHeight] = useState(0);
  const attachmentState = useRef({ attachments, materialPicker });
  attachmentState.current = { attachments, materialPicker };
  const [previewAttachmentId, setPreviewAttachmentId] = useState<string | null>(null);
  const [mode, setMode] = useState<DispatchMode>("task");
  const [modeChosen, setModeChosen] = useState(false);
  const chooseMode = (value: DispatchMode) => {
    setMode(value);
    setModeChosen(true);
  };
  const [overview, setOverview] = useState<DispatchOverview | null>(null);
  const [selectedTarget, setSelectedTarget] = useState<{ agentId?: string; channelId?: string; label?: string }>({});
  const [destination, setDestination] = useState<TaskDestination>({});
  const [draftOrgId, setDraftOrgId] = useState<string>();
  const [manualPickerOpen, setManualPickerOpen] = useState(false);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [playbookIdx, setPlaybookIdx] = useState(0);
  const [localIdx, setLocalIdx] = useState(-1);
  const [appCatalog, setAppCatalog] = useState<LauncherAppItem[]>([]);
  const [localFiles, setLocalFiles] = useState<LauncherFileItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [feedback, setFeedback] = useState<{
    tone: "ok" | "error";
    text: string;
    permissionKind?: SystemPermissionKind;
  } | null>(null);
  const [quickPeek, setQuickPeek] = useState<QuickPeekState | null>(null);
  const [peekContentHeight, setPeekContentHeight] = useState(0);
  const [clipboardPreview, setClipboardPreview] = useState<ClipboardPreview | null>(null);
  const [frontmostCtx, setFrontmostCtx] = useState<{
    appName: string;
    appId: string;
    windowTitle?: string | null;
    pageUrl?: string | null;
    documentPath?: string | null;
  } | null>(null);
  const [dismissedClipboardSeq, setDismissedClipboardSeq] = useState<number | null>(null);
  const [instantCopied, setInstantCopied] = useState(false);
  const [footerRevealedByTab, setFooterRevealedByTab] = useState(false);
  const [resumeSyncNonce, setResumeSyncNonce] = useState(0);
  const [pendingPlaybookVars, setPendingPlaybookVars] = useState<{
    playbook: QuickAction;
    vars: string[];
    values: Record<string, string>;
    trailingBody: string;
    forceOpenDesk: boolean;
  } | null>(null);

  const [renderedDrawer, setRenderedDrawer] = useState<DrawerSnapshot | null>(null);
  const [highlight, setHighlight] = useState<HighlightMetrics>({ top: 0, height: 0, visible: false, animate: false });

  const mainRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const variableInputs = useRef<(HTMLInputElement | null)[]>([]);
  const peekBodyRef = useRef<HTMLDivElement>(null);
  const peekInnerRef = useRef<HTMLDivElement>(null);
  const prevPeekOpenRef = useRef(false);
  const textRef = useRef(text);
  textRef.current = text;
  const hasDraftRef = useRef(false);
  const activeStreamIdRef = useRef<string | null>(null);
  const rowRefs = useRef<(HTMLElement | null)[]>([]);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const keyboardNavRef = useRef(false);
  const prevHighlightDrawerKindRef = useRef<DrawerKind | null>(null);
  const lastTargetHeightRef = useRef<number | null>(null);
  const animateResizeReadyRef = useRef(false);
  const fileSearchSeqRef = useRef(0);
  const catalogLoadedRef = useRef(false);
  const catalogRetryTimerRef = useRef<number | null>(null);
  const selectedLocalIdRef = useRef<string | null>(null);
  const launcherIme = useImeCompositionGuard();
  const mac = navigator.platform.startsWith("Mac");
  const windows = document.documentElement.dataset.desktopPlatform === "windows";

  const abortQuickPeekStream = useCallback(() => {
    const sid = activeStreamIdRef.current;
    if (!sid) return;
    activeStreamIdRef.current = null;
    void invoke("agent_workspace_rpc", {
      method: "context_quick_abort",
      args: { streamId: sid },
    }).catch(() => {});
  }, []);

  const voice = useVoiceDictation({
    getCurrentText: () => textRef.current,
    onTextChange: (next) => {
      setText(next);
      if (feedback) setFeedback(null);
    },
  });

  const voiceRef = useRef(voice);
  voiceRef.current = voice;

  useEffect(() => {
    const stopVoiceOnHide = () => {
      if (document.hidden && voiceRef.current.listening) {
        voiceRef.current.stop();
      }
    };
    const stopVoiceOnBlur = () => {
      if (voiceRef.current.listening) {
        voiceRef.current.stop();
      }
    };
    document.addEventListener("visibilitychange", stopVoiceOnHide);
    window.addEventListener("blur", stopVoiceOnBlur);
    return () => {
      document.removeEventListener("visibilitychange", stopVoiceOnHide);
      window.removeEventListener("blur", stopVoiceOnBlur);
    };
  }, []);

  useEffect(() => {
    if (voice.error) {
      setFeedback({
        tone: "error",
        text: voice.error,
        permissionKind: voice.permissionKind ?? detectSystemPermissionFromMessage(voice.error) ?? undefined,
      });
    }
  }, [voice.error, voice.permissionKind]);

  const overviewInFlightRef = useRef<Promise<void> | null>(null);
  const overviewPendingRef = useRef(false);

  const refreshOverview = useCallback(async () => {
    if (!isTauri()) return;
    if (overviewInFlightRef.current) {
      overviewPendingRef.current = true;
      return overviewInFlightRef.current;
    }
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        const next = await invoke<DispatchOverview>("agent_workspace_rpc", {
          method: "channel_workspace_bundle",
          args: {},
        });
        setOverview((prev) => (prev ? reconcileValue(prev, next) : next));
      } catch { /* non-fatal */ } finally {
        if (overviewInFlightRef.current === task) {
          overviewInFlightRef.current = null;
          if (overviewPendingRef.current) {
            overviewPendingRef.current = false;
            void refreshOverview();
          }
        }
      }
    })();
    overviewInFlightRef.current = task;
    return task;
  }, []);

  const refreshAppCatalog = useCallback(async (allowRetry = true) => {
    if (!isTauri()) return;
    try {
      const list = await invoke<LauncherAppItem[] | null>("app_catalog");
      if (Array.isArray(list)) {
        catalogLoadedRef.current = true;
        if (catalogRetryTimerRef.current !== null) {
          window.clearTimeout(catalogRetryTimerRef.current);
          catalogRetryTimerRef.current = null;
        }
        setAppCatalog(list);
      } else if (list === null && allowRetry && catalogRetryTimerRef.current === null) {
        catalogRetryTimerRef.current = window.setTimeout(() => {
          catalogRetryTimerRef.current = null;
          if (!catalogLoadedRef.current) {
            void refreshAppCatalog(false);
          }
        }, 900);
      }
    } catch { /* non-fatal */ }
  }, []);

  const appendAttachments = useCallback((originals: LauncherAttachment[], added: LauncherAttachment[]) => {
    const current = attachmentState.current;
    if (current.attachments !== originals || current.materialPicker || originals.length + added.length > MAX_ATTACHMENTS) {
      setFeedback({ tone: "error", text: trRef.current("附件已变更，请重新添加。", "Attachments changed. Please add the files again.") });
      return;
    }
    const next = [...originals, ...added];
    current.attachments = next;
    setAttachments(next);
    setFeedback(null);
  }, []);

  // Native Tauri file drag-and-drop into Launcher
  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    let unlisten: UnlistenFn | undefined;
    void getCurrentWindow()
      .onDragDropEvent((event) => {
        if (!active) return;
        const payload = event.payload;
        if (payload.type === "enter" || payload.type === "over") {
          setDragActive(true);
        } else if (payload.type === "leave") {
          setDragActive(false);
        } else if (payload.type === "drop") {
          setDragActive(false);
          const paths = payload.paths ?? [];
          if (!paths.length || attachmentState.current.materialPicker) return;
          const originals = attachmentState.current.attachments;
          const dropped = paths.map(path => ({
            id: crypto.randomUUID(), path, name: path.split(/[\\/]/).pop() || path,
          }));
          if (paths.length + originals.length > MAX_ATTACHMENTS) {
            setPreviewAttachmentId(null);
            setFeedback(null);
            setMaterialPicker({ pending: dropped });
            return;
          }
          void invoke<DroppedFilePayload[]>("read_dropped_files", { paths })
            .then((loaded) => {
              if (!active) return;
              if (loaded.length !== paths.length) throw trRef.current("未能读取所有文件。", "Unable to read all files.");
              appendAttachments(originals, loaded.map(droppedToAttachment));
              requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
            })
            .catch((err: unknown) => {
              if (!active || attachmentState.current.attachments !== originals || attachmentState.current.materialPicker) return;
              setPreviewAttachmentId(null);
              setMaterialPicker({ pending: dropped });
              setFeedback({ tone: "error", text: typeof err === "string" ? err : trRef.current("无法读取拖入的文件。", "Unable to read the dropped file.") });
            });
        }
      })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let mounted = true;
    const listeners: UnlistenFn[] = [];
    const shotToAttachment = (shot: { name: string; mimeType: string; base64: string }): LauncherAttachment => {
      const mime = shot.mimeType || "image/png";
      return {
        id: crypto.randomUUID(),
        name: shot.name || "screenshot.png",
        mime,
        size: Math.floor((shot.base64.replace(/=+$/, "").length * 3) / 4),
        base64: shot.base64,
        isImage: true,
        previewUrl: `data:${mime};base64,${shot.base64}`,
        source: "screenshot",
      };
    };
    const consumePendingScreenshot = () => {
      void invoke<{ name: string; mimeType: string; base64: string } | null>("take_pending_screenshot")
        .then((shot) => {
          if (!mounted || !shot?.base64) return;
          setMaterialPicker(undefined);
          setAttachments([shotToAttachment(shot)]);
          setFooterRevealedByTab(false);
          setQuickPeek(null);
          setFeedback(null);
          requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
        })
        .catch(() => {});
    };
    let contextRequest = 0;
    const refreshFrontmostContext = () => {
      const request = ++contextRequest;
      void invoke<typeof frontmostCtx>("launcher_frontmost_context")
        .catch(() => null)
        .then((ctx) => {
          if (mounted && request === contextRequest) setFrontmostCtx(ctx ?? null);
        });
    };
    const resetBar = () => {
      if (!mounted) return;
      abortQuickPeekStream();
      if (voiceRef.current.listening) {
        voiceRef.current.stop();
      }
      animateResizeReadyRef.current = false;
      lastTargetHeightRef.current = null;
      lastPointerRef.current = null;
      keyboardNavRef.current = false;
      setText("");
      setMaterialPicker(undefined);
      setSearchHistory(false);
      setAttachments([]);
      setRenderedDrawer(null);
      setSelectedTarget({});
      setDestination({});
      setDraftOrgId(undefined);
      setModeChosen(false);
      setFrontmostCtx(null);
      setReferenceSession(n => n + 1);
      setManualPickerOpen(false);
      setPendingPlaybookVars(null);
      setQuickPeek(null);
      setFooterRevealedByTab(false);
      setDragActive(false);
      setMentionIdx(0);
      setPlaybookIdx(0);
      setLocalIdx(-1);
      selectedLocalIdRef.current = null;
      fileSearchSeqRef.current += 1;
      setLocalFiles([]);
      setFeedback(null);
      setInstantCopied(false);
      setBusy(false);
      void refreshOverview();
      if (!catalogLoadedRef.current) {
        void refreshAppCatalog(true);
      }
      void invoke<ClipboardPreview>("launcher_clipboard_preview")
        .then((preview) => {
          if (mounted) setClipboardPreview(preview ?? null);
        })
        .catch(() => {
          if (mounted) setClipboardPreview(null);
        });
      refreshFrontmostContext();
      consumePendingScreenshot();
      requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    };
    let overviewTimer: number | null = null;
    let hiddenWarmupTimer: number | null = null;
    let lastOverviewSyncAt = 0;
    const scheduleOverviewRefresh = () => {
      if (document.hidden) return;
      const now = Date.now();
      const elapsed = now - lastOverviewSyncAt;
      if (elapsed >= 350 && overviewTimer === null) {
        lastOverviewSyncAt = now;
        void refreshOverview();
        return;
      }
      if (overviewTimer === null) {
        overviewTimer = window.setTimeout(() => {
          overviewTimer = null;
          if (!mounted || document.hidden) return;
          lastOverviewSyncAt = Date.now();
          void refreshOverview();
        }, Math.max(150, 350 - elapsed));
      }
    };
    const keep = (fn: UnlistenFn) => (mounted ? listeners.push(fn) : fn());
    const cancelHiddenWarmup = () => {
      if (hiddenWarmupTimer !== null) {
        window.clearTimeout(hiddenWarmupTimer);
        hiddenWarmupTimer = null;
      }
    };
    void Promise.all([
      listen("panel-opened", () => {
        cancelHiddenWarmup();
        resetBar();
      }).then(keep),
      listen("panel-resumed", () => {
        if (!mounted) return;
        cancelHiddenWarmup();
        animateResizeReadyRef.current = false;
        lastTargetHeightRef.current = null;
        setResumeSyncNonce((n) => n + 1);
        void refreshOverview();
        // A resumed draft still belongs to the app/document it was captured from.
        if (!hasDraftRef.current) refreshFrontmostContext();
        if (!catalogLoadedRef.current) {
          void refreshAppCatalog(true);
        }
        requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
      }).then(keep),
      listen("catalog-ready", () => {
        if (!mounted) return;
        void refreshAppCatalog(false);
      }).then(keep),
      listen<{ name: string; mimeType: string; base64: string }>("launcher-screenshot-captured", ({ payload }) => {
        if (!mounted || !payload?.base64) return;
        void invoke("take_pending_screenshot").catch(() => {});
        abortQuickPeekStream();
        setMaterialPicker(undefined);
        setAttachments([shotToAttachment(payload)]);
        setFooterRevealedByTab(false);
        setQuickPeek(null);
        setFeedback(null);
        requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
      }).then(keep),
      listen("agent-event", scheduleOverviewRefresh).then(keep),
      listen<QuickStreamEvent>("quick-stream", ({ payload }) => {
        if (!mounted || !payload?.streamId || payload.streamId !== activeStreamIdRef.current) return;
        const agentPatch = {
          ...(payload.agentId ? { agentId: payload.agentId } : {}),
          ...(payload.agentName ? { agentName: payload.agentName } : {}),
        };
        if (payload.type === "delta" && typeof payload.text === "string") {
          setQuickPeek((prev) => (prev && prev.streamId === payload.streamId
            ? { ...prev, ...agentPatch, status: "streaming", output: payload.text!, copied: false }
            : prev));
          requestAnimationFrame(() => {
            const el = peekBodyRef.current;
            if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 96) {
              el.scrollTop = el.scrollHeight;
            }
          });
        } else if (payload.type === "done" && typeof payload.text === "string") {
          activeStreamIdRef.current = null;
          setQuickPeek((prev) => (prev && prev.streamId === payload.streamId
            ? { ...prev, ...agentPatch, ...completedQuickPeek(payload.text, prev) }
            : prev));
        } else if (payload.type === "aborted") {
          activeStreamIdRef.current = null;
          setQuickPeek((prev) => {
            if (!prev || prev.streamId !== payload.streamId) return prev;
            const partial = payload.text?.trim() || prev.output;
            return partial ? { ...prev, ...agentPatch, status: "done", output: partial } : null;
          });
        } else if (payload.type === "error") {
          activeStreamIdRef.current = null;
          setQuickPeek((prev) => (prev && prev.streamId === payload.streamId
            ? { ...prev, ...agentPatch, status: "error", output: payload.error || trRef.current("快答失败，请重试。", "Quick peek failed. Please try again.") }
            : prev));
        }
      }).then(keep),
    ]).then(() => {
      if (!mounted) return;
      if (!document.hidden) {
        void refreshOverview();
        void refreshAppCatalog(true);
        refreshFrontmostContext();
        consumePendingScreenshot();
        inputRef.current?.focus({ preventScroll: true });
      } else {
        // Hidden at cold boot: defer warm-up past first paint so workspace startup stays silky,
        // while still pre-warming the app catalog & overview before first Cmd+Space open.
        hiddenWarmupTimer = window.setTimeout(() => {
          hiddenWarmupTimer = null;
          if (!mounted) return;
          if (!catalogLoadedRef.current) void refreshAppCatalog(true);
          void refreshOverview();
        }, 2_500);
      }
    }).catch(() => {});
    return () => {
      mounted = false;
      cancelHiddenWarmup();
      if (overviewTimer !== null) {
        window.clearTimeout(overviewTimer);
        overviewTimer = null;
      }
      if (catalogRetryTimerRef.current !== null) {
        window.clearTimeout(catalogRetryTimerRef.current);
        catalogRetryTimerRef.current = null;
      }
      abortQuickPeekStream();
      listeners.forEach((fn) => fn());
    };
  }, [abortQuickPeekStream, refreshAppCatalog, refreshOverview]);

  const activeAgents = useMemo(
    () => (overview?.agents ?? []).filter((a) => !a.archived),
    [overview?.agents],
  );

  const defaultAgent = useMemo(
    () => activeAgents.find((a) => a.id === overview?.secretaryAgentId || a.isSecretary) ?? activeAgents[0] ?? null,
    [activeAgents, overview?.secretaryAgentId],
  );

  const selectedAgent = useMemo(
    () => (selectedTarget.agentId ? activeAgents.find((a) => a.id === selectedTarget.agentId) ?? null : null),
    [activeAgents, selectedTarget.agentId],
  );

  // Parse trailing @mention token (Chinese name or pinyin) for interactive picker
  const trailingMention = useMemo(() => findTrailingMentionQuery(text), [text]);
  const mentionQuery = trailingMention ? trailingMention.query : null;

  const providersById = useMemo(
    () => new Map((overview?.providers ?? []).map((p) => [p.id, p])),
    [overview?.providers],
  );

  const mentionOptions = useMemo<MentionOption[]>(() => {
    const query = mentionQuery !== null ? mentionQuery : manualPickerOpen ? "" : null;
    if (query === null || !overview) return [];
    const ranked: { option: MentionOption; rank: number }[] = [];
    for (const ag of activeAgents) {
      const rank = matchAgentMentionQuery(ag, query);
      if (rank < Infinity) {
        const p = providersById.get(ag.runtimeProviderId);
        ranked.push({
          rank,
          option: {
            kind: "agent",
            id: `ag:${ag.id}`,
            title: ag.name,
            subtitle: ag.roleTitle || ag.description,
            badge: p ? (p.preset?.toUpperCase() ?? "CLI") : tr("未绑定", "Unbound"),
            agent: ag,
            agentId: ag.id,
          },
        });
      }
    }
    ranked.sort((a, b) => a.rank - b.rank);
    const results = ranked.slice(0, 6).map((item) => item.option);
    if (manualPickerOpen && mentionQuery === null && selectedTarget.agentId) {
      results.unshift({
        kind: "auto",
        id: "auto:route",
        title: tr("自动指派伙伴", "Auto-assign partner"),
        subtitle: tr("由系统按任务内容匹配最合适的负责人", "Automatically match the best partner for this task"),
        badge: "AUTO",
      });
    }
    return results;
  }, [activeAgents, manualPickerOpen, mentionQuery, overview, providersById, selectedTarget.agentId, tr]);

  const pickerOpen = (mentionQuery !== null || manualPickerOpen) && mentionOptions.length > 0;

  // Match /Playbooks when user types leading "/"
  const slashMatch = useMemo(() => {
    if (pickerOpen || pendingPlaybookVars) return null;
    const m = text.match(/^\/([^\s]*)(?:\s+([\s\S]*))?$/u);
    if (!m) return null;
    return { query: m[1] ?? "", trailing: (m[2] ?? "").trim() };
  }, [pickerOpen, pendingPlaybookVars, text]);

  const projectsById = useMemo(
    () => new Map((overview?.projects ?? []).map((p) => [p.id, p])),
    [overview?.projects],
  );

  const matchedDesktopProject = useMemo(
    () => matchProjectFromDesktopContext(frontmostCtx, overview?.projects ?? []),
    [frontmostCtx, overview?.projects],
  );

  const activeDesktopProjectId = destination.projectId ?? matchedDesktopProject?.project.id ?? null;

  const playbookMatches = useMemo<QuickAction[]>(() => {
    if (!slashMatch) return [];
    const eligible = selectPlaybooksForFlash(
      (overview?.quickActions ?? []).filter(
        (qa) => qa.kind === "agent_prompt" && qa.showInContext !== false && qa.showInLauncher !== false && Boolean(qa.promptTemplate?.trim()),
      ),
      overview?.projects ?? [],
      {
        query: slashMatch.query,
        activeProjectId: activeDesktopProjectId,
        appName: frontmostCtx?.appName,
        appId: frontmostCtx?.appId,
        pageUrl: frontmostCtx?.pageUrl,
      },
    );
    return eligible
      .map((pb, idx) => ({ pb, rank: matchPlaybookQuery(pb, slashMatch.query), idx }))
      .filter((item) => item.rank < Infinity)
      .sort((a, b) => {
        const aProj = activeDesktopProjectId && a.pb.projectId === activeDesktopProjectId ? 0 : 1;
        const bProj = activeDesktopProjectId && b.pb.projectId === activeDesktopProjectId ? 0 : 1;
        return a.rank - b.rank || aProj - bProj || a.pb.sortOrder - b.pb.sortOrder || a.idx - b.idx;
      })
      .slice(0, 6)
      .map((item) => item.pb);
  }, [activeDesktopProjectId, frontmostCtx?.appId, frontmostCtx?.appName, frontmostCtx?.pageUrl, overview?.projects, overview?.quickActions, slashMatch]);

  const playbooksDrawerOpen = Boolean(slashMatch && playbookMatches.length > 0 && !slashMatch.trailing);
  const shortcutToRun = pendingPlaybookVars?.playbook ?? (
    playbooksDrawerOpen ? playbookMatches[playbookIdx] ?? playbookMatches[0] : slashMatch?.trailing ? playbookMatches[0] : undefined
  );
  const mentionedAgentId = useMemo(() => {
    if (!text.includes("@") || quickPeek || shortcutToRun) return undefined;
    const ids = new Set(extractMentionTokens(text, activeAgents)
      .map((token) => resolveMentionToken(activeAgents, token)?.id).filter(Boolean));
    // Preserve multiple @mentions for the existing parallel dispatch path.
    return ids.size === 1 ? [...ids][0] : undefined;
  }, [activeAgents, quickPeek, shortcutToRun, text]);
  const resolveRoute = useCallback((shortcut?: QuickAction, selectedAgentId?: string) => resolveTaskDestination({
    orgId: overview?.activeOrgId,
    projects: overview?.projects ?? [],
    matters: overview?.matters,
    agents: activeAgents,
    matchedProjectId: activeDesktopProjectId,
    selection: destination,
    shortcut,
    selectedAgentId: selectedAgentId ?? (shortcut ? undefined : mentionedAgentId),
  }), [activeAgents, activeDesktopProjectId, destination, mentionedAgentId, overview]);
  const taskRoute = resolveRoute(shortcutToRun, selectedTarget.agentId ?? quickPeek?.agentId);
  const effectiveMode = shortcutToRun ? launcherShortcutMode(mode, shortcutToRun, destination, modeChosen) : mode;
  const taskMode = effectiveMode === "task";
  const displayAgent = selectedAgent ?? (taskMode || shortcutToRun ? taskRoute.agent : undefined) ?? defaultAgent;
  const missingVars = pendingPlaybookVars ? unfilledShortcutFields(pendingPlaybookVars.vars, pendingPlaybookVars.values) : [];
  const hasDraft = Boolean(text.trim() || attachments.length || materialPicker || pendingPlaybookVars || quickPeek);
  hasDraftRef.current = hasDraft;
  useEffect(() => {
    if (hasDraft && overview?.activeOrgId) {
      setDraftOrgId((prev) => prev ?? overview.activeOrgId ?? undefined);
    } else if (!hasDraft) {
      setDraftOrgId(undefined);
    }
  }, [hasDraft, overview?.activeOrgId]);
  const draftOrgChanged = Boolean(draftOrgId && draftOrgId !== overview?.activeOrgId);

  // Match installed tools by keyword and usage.
  const toolMatches = useMemo<ToolRegistryRecord[]>(() => {
    if (pickerOpen || playbooksDrawerOpen || pendingPlaybookVars || quickPeek || selectedTarget.agentId || selectedTarget.channelId || attachments.length > 0) {
      return [];
    }
    const q = text.trim().toLowerCase();
    if (!q || q.startsWith("@") || q.startsWith("/") || q.length > 36) return [];
    const candidates = selectToolsForLauncher(overview?.tools ?? [], {
      query: q,
      appName: frontmostCtx?.appName,
      appId: frontmostCtx?.appId,
      pageUrl: frontmostCtx?.pageUrl,
    });
    const scored: { tool: ToolRegistryRecord; rank: number }[] = [];
    for (const tool of candidates) {
      const title = tool.title.toLowerCase();
      const slug = tool.slug.toLowerCase();
      const id = tool.id.toLowerCase();
      const desc = tool.description.toLowerCase();
      const keywords = [...(tool.keywords ?? []), ...(findBuiltinTool(tool.id)?.keywords ?? [])].map((k) => k.toLowerCase());
      let rank = Infinity;
      if (title === q || slug === q || keywords.includes(q)) rank = 0;
      else if (title.startsWith(q) || slug.startsWith(q) || keywords.some((k) => k.startsWith(q))) rank = 1;
      else if (title.includes(q) || slug.includes(q) || id.includes(q) || keywords.some((k) => k.includes(q))) rank = 2;
      else if (q.length >= 2 && desc.includes(q)) rank = 3;
      if (rank < Infinity) scored.push({ tool, rank });
    }
    scored.sort((a, b) => {
      return a.rank - b.rank || (b.tool.humanRunCount + b.tool.agentRunCount) - (a.tool.humanRunCount + a.tool.agentRunCount);
    });
    return scored.slice(0, 4).map((item) => item.tool);
  }, [frontmostCtx?.appId, frontmostCtx?.appName, frontmostCtx?.pageUrl, pickerOpen, playbooksDrawerOpen, pendingPlaybookVars, quickPeek, selectedTarget.agentId, selectedTarget.channelId, attachments.length, text, overview?.tools]);

  const jsonTriggerTool = useMemo(() => findToolForTrigger(overview?.tools, "json"), [overview?.tools]);
  const qrGenTriggerTool = useMemo(
    () => findToolForTrigger(overview?.tools, "qr_generate") ?? findToolForTrigger(overview?.tools, "url"),
    [overview?.tools],
  );
  const qrDecodeTriggerTool = useMemo(() => findToolForTrigger(overview?.tools, "qr_decode"), [overview?.tools]);

  // 0-Token Instant Local Layer: instant math / timestamp / color / JSON / URL on typed input OR clipboard preview when empty
  const instantLocalResult = useMemo<{ source: "typed" | "clipboard"; rawText: string; item: ClipboardQuickSuggestion } | null>(() => {
    if (pickerOpen || playbooksDrawerOpen || pendingPlaybookVars || quickPeek || attachments.length > 0) {
      return null;
    }
    const matchesInstant = (hit: ClipboardQuickSuggestion | null): hit is ClipboardQuickSuggestion => {
      if (!hit) return false;
      if ((hit.kind === "math" || hit.kind === "unit" || hit.kind === "datetime" || hit.kind === "decode" || hit.kind === "timestamp" || hit.kind === "color" || hit.kind === "json") && hit.copyText) {
        return true;
      }
      if (hit.kind === "url" && qrGenTriggerTool) {
        return true;
      }
      return false;
    };
    const clean = text.trim();
    if (clean) {
      if (clean.startsWith("@") || clean.startsWith("/")) return null;
      const hit = inspectClipboardPreview({ sequence: 0, kind: "text", text: clean });
      if (matchesInstant(hit)) {
        return { source: "typed", rawText: clean, item: hit };
      }
      return null;
    }
    if (clipboardPreview && clipboardPreview.sequence !== dismissedClipboardSeq) {
      const hit = inspectClipboardPreview(clipboardPreview);
      if (matchesInstant(hit)) {
        return { source: "clipboard", rawText: clipboardPreview.text ?? "", item: hit };
      }
    }
    return null;
  }, [
    attachments.length,
    clipboardPreview,
    dismissedClipboardSeq,
    qrGenTriggerTool,
    pendingPlaybookVars,
    pickerOpen,
    playbooksDrawerOpen,
    quickPeek,
    text,
  ]);

  // Show shortcuts for the matched desktop project.
  const matchedProjectQuickStrip = useMemo(() => {
    if (
      !matchedDesktopProject
      || text.trim().length > 0
      || pickerOpen
      || playbooksDrawerOpen
      || pendingPlaybookVars
      || quickPeek
      || attachments.length > 0
      || instantLocalResult
    ) {
      return null;
    }
    const project = matchedDesktopProject.project;
    const projectPlaybookCount = filterPlaybooksForProject(
      (overview?.quickActions ?? []).filter((qa) => qa.kind === "agent_prompt" && qa.showInContext !== false && qa.showInLauncher !== false),
      project.id,
    ).length;
    if (projectPlaybookCount === 0) return null;
    return {
      project,
      reason: matchedDesktopProject.reason,
      playbookCount: projectPlaybookCount,
    };
  }, [
    attachments.length,
    instantLocalResult,
    matchedDesktopProject,
    overview?.quickActions,
    pendingPlaybookVars,
    pickerOpen,
    playbooksDrawerOpen,
    quickPeek,
    text,
  ]);

  // Unified Desktop Entry: local apps (0ms) + system actions (0ms) + debounced local file search (150ms)
  const localQueryEligible = useMemo(
    () => shouldQueryLocalDesktop(text, {
      hasAttachments: attachments.length > 0,
      pickerOpen,
      playbooksDrawerOpen,
      quickPeekOpen: Boolean(quickPeek),
      hasSelectedTarget: Boolean(selectedTarget.agentId || selectedTarget.channelId),
      pendingPlaybookVars: Boolean(pendingPlaybookVars),
      hasInstantLocalResult: Boolean(instantLocalResult && instantLocalResult.source === "typed"),
    }),
    [
      attachments.length,
      instantLocalResult,
      pendingPlaybookVars,
      pickerOpen,
      playbooksDrawerOpen,
      quickPeek,
      selectedTarget.agentId,
      selectedTarget.channelId,
      text,
    ],
  );

  useEffect(() => {
    const trimmed = text.trim();
    if (!isTauri() || !localQueryEligible || trimmed.length < 2) {
      fileSearchSeqRef.current += 1;
      setLocalFiles((prev) => (prev.length > 0 ? [] : prev));
      return;
    }
    const seq = ++fileSearchSeqRef.current;
    const timer = window.setTimeout(() => {
      void invoke<LauncherFileItem[]>("launcher_search_files", { query: trimmed, limit: 6 })
        .then((hits) => {
          if (fileSearchSeqRef.current === seq) {
            setLocalFiles(Array.isArray(hits) ? hits : []);
          }
        })
        .catch(() => {
          if (fileSearchSeqRef.current === seq) {
            setLocalFiles([]);
          }
        });
    }, 150);
    return () => window.clearTimeout(timer);
  }, [localQueryEligible, text]);

  const rankedLocal = useMemo(() => {
    if (!localQueryEligible) {
      return { hits: [] as LauncherLocalHit[], strongPrimaryMatch: false, primaryHit: null };
    }
    return rankLocalHits({
      apps: appCatalog,
      files: localFiles,
      query: text,
      isMac: mac,
      maxApps: 4,
      maxFiles: 4,
      maxSystem: 3,
      maxTotal: 6,
    });
  }, [appCatalog, localFiles, localQueryEligible, mac, text]);

  const localDrawerEntries = useMemo<LocalDrawerEntry[]>(() => {
    if (pickerOpen || playbooksDrawerOpen || pendingPlaybookVars || quickPeek) {
      return [];
    }
    const strongDesktop: LocalDrawerEntry[] = [];
    const secondaryDesktop: LocalDrawerEntry[] = [];
    const fileEntries: LocalDrawerEntry[] = [];
    for (const hit of rankedLocal.hits) {
      if (hit.kind === "app") {
        const entry: LocalDrawerEntry = { kind: "app", id: hit.id, app: hit.app, strong: hit.strong };
        if (hit.strong) strongDesktop.push(entry);
        else secondaryDesktop.push(entry);
      } else if (hit.kind === "system") {
        const entry: LocalDrawerEntry = { kind: "system", id: hit.id, action: hit.action, strong: hit.strong };
        if (hit.strong) strongDesktop.push(entry);
        else secondaryDesktop.push(entry);
      } else {
        fileEntries.push({ kind: "file", id: hit.id, file: hit.file });
      }
    }
    const toolEntries: LocalDrawerEntry[] = toolMatches.slice(0, 3).map((tool) => ({
      kind: "tool",
      id: `tool:${tool.id}`,
      tool,
    }));
    const merged = [...strongDesktop, ...toolEntries, ...secondaryDesktop, ...fileEntries].slice(0, 6);
    if (merged.length === 0) return [];
    const trimmed = text.trim();
    if (rankedLocal.hits.length > 0 && trimmed) {
      merged.push({ kind: "ai_fallback", id: "ai:fallback", query: trimmed });
    }
    return merged;
  }, [
    pendingPlaybookVars,
    pickerOpen,
    playbooksDrawerOpen,
    quickPeek,
    rankedLocal.hits,
    text,
    toolMatches,
  ]);

  const hasDesktopHits = rankedLocal.hits.length > 0;
  const localDrawerOpen = !pickerOpen && !playbooksDrawerOpen && !pendingPlaybookVars && !quickPeek && localDrawerEntries.length > 0;

  const handleCopyInstantResult = useCallback(async () => {
    const copyText = instantLocalResult?.item.copyText;
    if (!copyText) return;
    try {
      await invoke("copy_text", { text: copyText });
    } catch {
      try { await navigator.clipboard.writeText(copyText); } catch { /* ignore */ }
    }
    setInstantCopied(true);
    setFeedback({ tone: "ok", text: tr("已复制：{text}", "Copied: {text}", { text: copyText.slice(0, 48) }) });
    window.setTimeout(() => setInstantCopied(false), 1400);
  }, [instantLocalResult, tr]);

  const materialItems = materialPicker?.pending ?? attachments;
  const materialTools = useMemo(() => materialItems.length && !draftOrgChanged
    ? selectToolsForLauncher(overview?.tools ?? [], {
        appId: frontmostCtx?.appId, appName: frontmostCtx?.appName, pageUrl: frontmostCtx?.pageUrl,
      }).filter(tool => matchesMaterials(tool, materialItems))
    : [], [materialItems, draftOrgChanged, overview?.tools, frontmostCtx]);
  const closeMaterialPicker = () => {
    setMaterialPicker(undefined);
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  };

  // Zero-typing chips for screenshot / image / dropped files
  const attachmentChips = useMemo<QuickChipSpec[]>(() => {
    if (attachments.length === 0 || quickPeek || pendingPlaybookVars) return [];
    const tool = materialTools[0];
    const materialChips: QuickChipSpec[] = tool && !suggesting ? [{
      id: "tool-materials", kind: "material", actionId: materialTools.length === 1 ? tool.id : "",
      label: tr("用工具打开…", "Open with…"),
    }] : [];
    const hasOnlyImages = attachments.every((a) => a.isImage);
    if (hasOnlyImages) {
      return [
        ...materialChips,
        ...(qrDecodeTriggerTool && attachments.length === 1
          ? [{ id: "qr-decode", label: tr("识别二维码", "Scan QR code"), actionId: "qr_decode", kind: "tool_qr_decode" as const }]
          : []),
        { id: "ocr", label: tr("提取文字", "Extract text"), actionId: "ocr_image", kind: "peek" },
        { id: "translate-img", label: tr("翻译图文", "Translate image"), actionId: "translate_image", kind: "peek" },
        { id: "explain-img", label: tr("解释界面", "Explain screen"), actionId: "explain_image", kind: "peek" },
      ];
    }
    return [
      ...materialChips,
      { id: "sum-file", label: tr("总结文件", "Summarize file"), actionId: "summarize_file", kind: "peek" },
      { id: "explain-file", label: tr("解释问题", "Explain issue"), actionId: "explain_error", kind: "peek" },
    ];
  }, [attachments, materialTools, suggesting, qrDecodeTriggerTool, pendingPlaybookVars, quickPeek, tr]);

  useEffect(() => {
    setMentionIdx(0);
    keyboardNavRef.current = false;
  }, [mentionQuery, manualPickerOpen]);

  useEffect(() => {
    setPlaybookIdx(0);
    keyboardNavRef.current = false;
  }, [slashMatch?.query, playbooksDrawerOpen]);

  useEffect(() => {
    const nextIdx = localDrawerOpen && rankedLocal.strongPrimaryMatch ? 0 : -1;
    setLocalIdx(nextIdx);
    selectedLocalIdRef.current = nextIdx >= 0 ? (localDrawerEntries[nextIdx]?.id ?? null) : null;
    keyboardNavRef.current = false;
  }, [text, rankedLocal.strongPrimaryMatch, localDrawerOpen]);

  // Preserve highlighted row by ID if async file search appends/shifts entries for the same query
  useEffect(() => {
    if (!localDrawerOpen) {
      selectedLocalIdRef.current = null;
      return;
    }
    const targetId = selectedLocalIdRef.current;
    if (!targetId) return;
    const foundIdx = localDrawerEntries.findIndex((entry) => entry.id === targetId);
    if (foundIdx >= 0 && foundIdx !== localIdx) {
      setLocalIdx(foundIdx);
    } else if (foundIdx === -1 && localIdx >= localDrawerEntries.length) {
      setLocalIdx(localDrawerEntries.length - 1);
    }
  }, [localDrawerEntries, localDrawerOpen, localIdx]);

  // Keep drawer mounted with fade-out during animated native window collapse
  useEffect(() => {
    if (pickerOpen) {
      setRenderedDrawer({
        kind: "partners",
        mentions: mentionOptions,
        playbooks: [],
        localEntries: [],
        hasDesktopHits: false,
        strongPrimaryMatch: false,
        state: "open",
      });
      return;
    }
    if (playbooksDrawerOpen) {
      setRenderedDrawer({
        kind: "playbooks",
        mentions: [],
        playbooks: playbookMatches,
        localEntries: [],
        hasDesktopHits: false,
        strongPrimaryMatch: false,
        state: "open",
      });
      return;
    }
    if (localDrawerOpen) {
      setRenderedDrawer({
        kind: "local",
        mentions: [],
        playbooks: [],
        localEntries: localDrawerEntries,
        hasDesktopHits,
        strongPrimaryMatch: rankedLocal.strongPrimaryMatch,
        state: "open",
      });
      return;
    }
    setRenderedDrawer((prev) => (prev ? { ...prev, state: "closing" } : null));
    const timer = window.setTimeout(() => {
      setRenderedDrawer((prev) => (prev?.state === "closing" ? null : prev));
    }, DRAWER_CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [
    hasDesktopHits,
    localDrawerEntries,
    localDrawerOpen,
    mentionOptions,
    pickerOpen,
    playbookMatches,
    playbooksDrawerOpen,
    rankedLocal.strongPrimaryMatch,
  ]);

  // Animate native macOS window height smoothly on expand/collapse
  const previewAttachment = useMemo(
    () => (previewAttachmentId ? attachments.find((a) => a.id === previewAttachmentId) ?? null : null),
    [attachments, previewAttachmentId],
  );
  useEffect(() => {
    if (previewAttachmentId && !previewAttachment) {
      setPreviewAttachmentId(null);
    }
  }, [previewAttachment, previewAttachmentId]);

  const singleImageAttachment = attachments.length === 1 && attachments[0]!.isImage ? attachments[0]! : null;
  const isCleanScreenshotMode = Boolean(
    singleImageAttachment && !materialPicker
    && singleImageAttachment.source === "screenshot"
    && !text.trim()
    && !previewAttachment
    && !quickPeek
    && !renderedDrawer
    && !pendingPlaybookVars
    && !feedback
    && !footerRevealedByTab
    && !manualPickerOpen
    && !selectedTarget.label,
  );
  const showDestination = Boolean(
    !materialPicker && (quickPeek ? quickPeek.status === "done" : taskMode)
    && !isCleanScreenshotMode && !previewAttachment && !instantLocalResult
    && (taskRoute.projects.length || taskRoute.matters.length || taskRoute.error || activeAgents.length || pendingPlaybookVars)
    && (text.trim() || pendingPlaybookVars || attachments.length || quickPeek || destination.taskId),
  );
  const routeError = showDestination && taskRoute.error;
  const continuingTask = showDestination && Boolean(taskRoute.matter);
  const onDestinationChanged = () => {
    setFeedback(null);
    if (pendingPlaybookVars) {
      const index = pendingPlaybookVars.vars.indexOf(missingVars[0] ?? "");
      variableInputs.current[index]?.focus();
    } else {
      inputRef.current?.focus({ preventScroll: true });
    }
  };
  // Measure live Quick Peek reading content height so the window hugs short & long answers seamlessly.
  // Keep ResizeObserver alive across streaming chunks instead of tearing down on every token.
  const peekOpen = Boolean(quickPeek);
  useLayoutEffect(() => {
    if (!peekOpen) {
      setPeekContentHeight(0);
      return;
    }
    const el = peekInnerRef.current;
    if (!el) return;
    let rafId = 0;
    const measure = () => {
      rafId = 0;
      const next = Math.ceil(el.getBoundingClientRect().height);
      setPeekContentHeight((prev) => (prev === next ? prev : next));
    };
    measure();
    const observer = new ResizeObserver(() => {
      if (rafId === 0) rafId = requestAnimationFrame(measure);
    });
    observer.observe(el);
    return () => {
      if (rafId !== 0) cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [peekOpen, quickPeek?.streamId]);

  const lastResumeSyncNonceRef = useRef(resumeSyncNonce);
  useEffect(() => {
    if (!isTauri()) return;
    const forceSync = resumeSyncNonce !== lastResumeSyncNonceRef.current;
    lastResumeSyncNonceRef.current = resumeSyncNonce;
    const attachExtra = reviewing || attachments.length === 0 || isCleanScreenshotMode
      ? 0
      : singleImageAttachment
        ? (peekOpen || previewAttachment ? 36 : SINGLE_IMAGE_EXTRA_HEIGHT)
        : (peekOpen || previewAttachment ? 40 : MULTI_FILES_EXTRA_HEIGHT);
    const instantExtra = instantLocalResult ? 44 : 0;
    const projectStripExtra = matchedProjectQuickStrip ? 40 : 0;
    const baseHeight = COMPACT_HEIGHT + referenceHeight + suggestionHeight + attachExtra + instantExtra + projectStripExtra + (showDestination ? 32 : 0) + (routeError ? 24 : 0);
    let targetHeight = baseHeight;
    if (previewAttachment) {
      targetHeight = MAX_EXPANDED_HEIGHT;
    } else if (pendingPlaybookVars) {
      targetHeight = Math.min(
        MAX_EXPANDED_HEIGHT,
        baseHeight - 64 + Math.max(PLAYBOOK_VARS_EXTRA_HEIGHT, 104 + pendingPlaybookVars.vars.length * 58),
      );
    } else if (peekOpen) {
      const desiredPeek = Math.max(76, Math.min(340, peekContentHeight > 0 ? peekContentHeight + 28 : 84));
      targetHeight = Math.min(MAX_EXPANDED_HEIGHT, baseHeight + desiredPeek);
    } else if (pickerOpen) {
      targetHeight = Math.min(MAX_EXPANDED_HEIGHT, baseHeight + 36 + mentionOptions.length * 46);
    } else if (playbooksDrawerOpen) {
      targetHeight = Math.min(MAX_EXPANDED_HEIGHT, baseHeight + 36 + playbookMatches.length * 46);
    } else if (localDrawerOpen) {
      const fallbackGap = hasDesktopHits ? 8 : 0;
      targetHeight = Math.min(MAX_EXPANDED_HEIGHT, baseHeight + 36 + localDrawerEntries.length * 46 + fallbackGap);
    }
    const peekToggled = peekOpen !== prevPeekOpenRef.current;
    prevPeekOpenRef.current = peekOpen;
    const shouldAnimate = animateResizeReadyRef.current
      && lastTargetHeightRef.current !== null
      && lastTargetHeightRef.current !== targetHeight
      && (!peekOpen || peekToggled);
    const applyHeight = (nextHeight: number, animate: boolean) => {
      if (!forceSync && lastTargetHeightRef.current === nextHeight) {
        animateResizeReadyRef.current = true;
        return;
      }
      lastTargetHeightRef.current = nextHeight;
      animateResizeReadyRef.current = true;
      const width = Math.max(540, Math.min(820, window.innerWidth || 640));
      void invoke("resize_launcher", { width, height: nextHeight, animate }).catch(() => {});
    };
    const frame = requestAnimationFrame(() => {
      let resolvedHeight = targetHeight;
      const isCompactLayout = !previewAttachment && !peekOpen && !pendingPlaybookVars && !pickerOpen && !playbooksDrawerOpen && !localDrawerOpen;
      if ((materialPicker || isCompactLayout) && mainRef.current) {
        let naturalHeight = 0;
        for (const child of Array.from(mainRef.current.children)) {
          if (child instanceof HTMLElement && !child.classList.contains("dispatch-drop-overlay")) {
            naturalHeight += child.offsetHeight;
          }
        }
        if (naturalHeight > 0) {
          resolvedHeight = Math.max(COMPACT_HEIGHT, Math.min(MAX_EXPANDED_HEIGHT, Math.ceil(naturalHeight)));
        }
      }
      applyHeight(resolvedHeight, shouldAnimate);
    });
    return () => cancelAnimationFrame(frame);
  }, [
    attachments.length,
    materialPicker,
    materialHeight,
    suggestionHeight,
    reviewing,
    referenceHeight,
    materialTools.length,
    feedback,
    hasDesktopHits,
    instantLocalResult,
    isCleanScreenshotMode,
    localDrawerEntries.length,
    localDrawerOpen,
    matchedProjectQuickStrip,
    mentionOptions.length,
    peekContentHeight,
    peekOpen,
    pendingPlaybookVars,
    pickerOpen,
    playbookMatches.length,
    playbooksDrawerOpen,
    previewAttachment,
    resumeSyncNonce,
    routeError,
    showDestination,
    singleImageAttachment,
  ]);

  // Measure active row for single smooth sliding highlight indicator
  const activeDrawerKind = renderedDrawer?.state === "open" ? renderedDrawer.kind : null;
  const activeHighlightIdx = activeDrawerKind === "partners"
    ? mentionIdx
    : activeDrawerKind === "playbooks"
      ? playbookIdx
      : activeDrawerKind === "local"
        ? localIdx
        : -1;
  const activeItemCount = activeDrawerKind === "partners"
    ? (renderedDrawer?.mentions.length ?? 0)
    : activeDrawerKind === "playbooks"
      ? (renderedDrawer?.playbooks.length ?? 0)
      : activeDrawerKind === "local"
        ? (renderedDrawer?.localEntries.length ?? 0)
        : 0;

  useLayoutEffect(() => {
    if (!activeDrawerKind || activeHighlightIdx < 0 || activeHighlightIdx >= activeItemCount) {
      prevHighlightDrawerKindRef.current = activeDrawerKind;
      setHighlight((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }
    const el = rowRefs.current[activeHighlightIdx];
    if (!el) return;
    const sameDrawer = prevHighlightDrawerKindRef.current === activeDrawerKind;
    prevHighlightDrawerKindRef.current = activeDrawerKind;
    const nextTop = el.offsetTop;
    const nextHeight = el.offsetHeight;
    setHighlight((prev) => {
      const nextAnimate = sameDrawer && prev.visible;
      if (
        prev.visible
        && prev.top === nextTop
        && prev.height === nextHeight
        && prev.animate === nextAnimate
      ) {
        return prev;
      }
      return {
        top: nextTop,
        height: nextHeight,
        visible: true,
        animate: nextAnimate,
      };
    });
    if (keyboardNavRef.current) {
      el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [activeDrawerKind, activeHighlightIdx, activeItemCount, renderedDrawer?.mentions, renderedDrawer?.playbooks, renderedDrawer?.localEntries]);

  const handleRowPointerMove = useCallback(
    (event: MouseEvent<HTMLElement>, idx: number, kind: DrawerKind) => {
      const prev = lastPointerRef.current;
      if (!prev) {
        lastPointerRef.current = { x: event.clientX, y: event.clientY };
        return;
      }
      if (Math.abs(event.clientX - prev.x) < 2 && Math.abs(event.clientY - prev.y) < 2) {
        return;
      }
      lastPointerRef.current = { x: event.clientX, y: event.clientY };
      keyboardNavRef.current = false;
      if (kind === "partners") {
        setMentionIdx((current) => (current === idx ? current : idx));
      } else if (kind === "playbooks") {
        setPlaybookIdx((current) => (current === idx ? current : idx));
      } else {
        selectedLocalIdRef.current = renderedDrawer?.localEntries[idx]?.id ?? null;
        setLocalIdx((current) => (current === idx ? current : idx));
      }
    },
    [renderedDrawer?.localEntries],
  );

  const openDesk = useCallback(async (target: Record<string, unknown> = {}) => {
    abortQuickPeekStream();
    try {
      await invoke("agent_workspace_open", { target });
    } catch (failure) {
      setFeedback({ tone: "error", text: typeof failure === "string" ? failure : tr("无法打开指挥台。", "Unable to open Workspace.") });
    }
  }, [abortQuickPeekStream, tr]);

  const dismiss = useCallback(() => {
    abortQuickPeekStream();
    setPreviewAttachmentId(null);
    if (voiceRef.current.listening) {
      voiceRef.current.stop();
    }
    void invoke("dismiss_launcher").catch(() => {});
  }, [abortQuickPeekStream]);

  const handleOpenInstantTool = useCallback(async () => {
    if (!instantLocalResult) return;
    const { item, rawText } = instantLocalResult;
    try {
      if (item.kind === "json" && jsonTriggerTool) {
        await openPinnedToolWindow({
          toolId: jsonTriggerTool.id,
          title: jsonTriggerTool.title,
          initialInput: { text: rawText || item.copyText || "" },
        });
        setText("");
        dismiss();
      } else if (item.kind === "url" && qrGenTriggerTool) {
        await openPinnedToolWindow({
          toolId: qrGenTriggerTool.id,
          title: qrGenTriggerTool.title,
          initialInput: { mode: "generate", text: rawText.trim() },
        });
        setText("");
        dismiss();
      }
    } catch {
      setFeedback({ tone: "error", text: tr("无法打开小工具窗口。", "Unable to open micro-tool window.") });
    }
  }, [dismiss, instantLocalResult, jsonTriggerTool, qrGenTriggerTool, tr]);

  const launchToolInCenter = useCallback(async (tool: ToolRegistryRecord) => {
    try {
      if (toolSupportsA2UIPanel(tool)) {
        await openPinnedToolWindow({
          toolId: tool.id,
          title: tool.title,
        });
        dismiss();
        return;
      }
      await openDesk({ toolId: tool.id });
      dismiss();
    } catch (failure) {
      setFeedback({ tone: "error", text: typeof failure === "string" ? failure : tr("无法打开小工具。", "Unable to open micro-tool.") });
    }
  }, [dismiss, openDesk, tr]);

  const popOutToolWindow = useCallback(async (tool: ToolRegistryRecord) => {
    try {
      if (!toolSupportsA2UIPanel(tool)) {
        await launchToolInCenter(tool);
        return;
      }
      await openPinnedToolWindow({
        toolId: tool.id,
        title: tool.title,
      });
      dismiss();
    } catch (failure) {
      setFeedback({ tone: "error", text: typeof failure === "string" ? failure : tr("无法打开独立工具窗口。", "Unable to open standalone tool window.") });
    }
  }, [dismiss, launchToolInCenter, tr]);

  const pickMention = (opt: MentionOption) => {
    if (trailingMention) {
      const cleaned = `${text.slice(0, trailingMention.start)}${text.slice(trailingMention.end)}`.trim();
      setText(cleaned ? `${cleaned} ` : "");
    }
    setManualPickerOpen(false);
    if (opt.kind === "auto") {
      setSelectedTarget({});
    } else {
      setSelectedTarget({ agentId: opt.agentId, channelId: opt.channelId, label: opt.title });
    }
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  };

  const resolveRecipient = (rawText: string) => {
    let body = rawText.trim();
    let agentId = selectedTarget.agentId;
    let channelId = selectedTarget.channelId;
    let label = selectedTarget.label;
    let explicit = Boolean(agentId || channelId);

    const leading = body.match(/^@([^\s@,，。！？!?:：;；()（）[\]【】]+)(?:\s+([\s\S]*))?$/u);
    if (leading && overview && (mode !== "task" || quickPeek)) {
      const token = leading[1];
      const matchedAgent = resolveMentionToken(activeAgents, token);
      if (matchedAgent) {
        agentId = matchedAgent.id;
        channelId = undefined;
        label = matchedAgent.name;
        body = (leading[2] ?? "").trim();
        explicit = true;
      }
    }
    if (!agentId && !channelId) {
      agentId = defaultAgent?.id;
      channelId = undefined;
      label = defaultAgent?.name ?? tr("伙伴", "Partner");
    }
    return { body, agentId, channelId, label: label ?? tr("伙伴", "Partner"), explicit };
  };

  const runQuickPeek = useCallback(async (opts: {
    title: string;
    actionId: string;
    prompt: string;
    customPrompt?: string;
    agentId?: string;
    isFollowUp?: boolean;
  }) => {
    abortQuickPeekStream();
    const streamId = crypto.randomUUID();
    const images = attachments
      .filter((a) => a.isImage && a.base64)
      .slice(0, 4)
      .map((a) => ({ name: a.name, mime: a.mime, base64: a.base64! }));
    const files = attachments
      .filter((a) => !a.isImage)
      .slice(0, 4)
      .map((a) => ({
        name: a.name,
        mime: a.mime,
        sizeBytes: a.size,
        ...(a.textExcerpt ? { textExcerpt: a.textExcerpt, truncated: a.truncated } : { binary: true }),
      }));

    const prevPeek = opts.isFollowUp ? quickPeek : null;
    const nextHistory = prevPeek && prevPeek.output.trim()
      ? [...prevPeek.history, { role: "assistant" as const, content: prevPeek.output.trim() }]
      : [];

    activeStreamIdRef.current = streamId;
    setFeedback(null);
    setQuickPeek({
      streamId,
      title: opts.title,
      actionId: opts.actionId,
      prompt: prevPeek ? prevPeek.prompt : opts.prompt,
      displayPrompt: opts.prompt.trim() || opts.title,
      status: "running",
      output: "",
      history: nextHistory,
    });
    setText("");

    try {
      const res = await invoke<{ result: string; aborted?: boolean; agentId?: string; agentName?: string }>("agent_workspace_rpc", {
        method: "context_quick_run",
        args: {
          streamId,
          actionId: opts.actionId,
          ...(opts.agentId ?? prevPeek?.agentId ? { agentId: opts.agentId ?? prevPeek?.agentId } : {}),
          ...(prevPeek
            ? {
                text: prevPeek.prompt || tr("请处理附带内容。", "Please process the attached content."),
                followUp: {
                  previousOutput: prevPeek.output,
                  instruction: opts.prompt,
                  history: nextHistory,
                },
              }
            : {
                ...(opts.prompt ? { text: opts.prompt } : {}),
              }),
          ...(opts.customPrompt ? { customPrompt: opts.customPrompt } : {}),
          ...(images.length > 0 ? { images } : {}),
          ...(files.length > 0 ? { files } : {}),
        },
      });
      if (activeStreamIdRef.current === streamId) activeStreamIdRef.current = null;
      if (res?.aborted) return;
      setQuickPeek((prev) => (prev && prev.streamId === streamId
        ? {
            ...prev,
            ...(res?.agentId ? { agentId: res.agentId } : {}),
            ...(res?.agentName ? { agentName: res.agentName } : {}),
            ...completedQuickPeek(res?.result, prev),
            history: opts.isFollowUp
              ? [...nextHistory, { role: "user", content: opts.prompt }]
              : prev.history,
          }
        : prev));
    } catch (failure) {
      if (activeStreamIdRef.current === streamId) activeStreamIdRef.current = null;
      setQuickPeek((prev) => (prev && prev.streamId === streamId
        ? {
            ...prev,
            status: "error",
            output: typeof failure === "string"
              ? failure
              : tr("快答失败，请检查伙伴绑定的本地 CLI / ACP 执行引擎是否已安装并完成登录。", "Quick peek failed. Check that the partner's local CLI / ACP runtime is installed and signed in."),
          }
        : prev));
    }
  }, [abortQuickPeekStream, attachments, quickPeek, tr]);

  const triggerAttachmentChip = useCallback(async (chip: QuickChipSpec) => {
    if (busy || attachments.length === 0) return;
    if (chip.kind === "material") {
      setPreviewAttachmentId(null);
      setMaterialPicker({ toolId: chip.actionId });
      return;
    }
    if (chip.kind === "tool_qr_decode") {
      const firstImg = attachments.find((a) => a.isImage && a.base64);
      if (!firstImg?.base64 || !qrDecodeTriggerTool) return;
      try {
        await openPinnedToolWindow({
          toolId: qrDecodeTriggerTool.id,
          title: qrDecodeTriggerTool.title,
          initialInput: {
            mode: "decode",
            imageBase64: firstImg.base64,
            imageMime: firstImg.mime || "image/png",
            imageName: firstImg.name || tr("截图.png", "screenshot.png"),
          },
        });
        setText("");
        setAttachments([]);
        dismiss();
      } catch {
        setFeedback({ tone: "error", text: tr("无法打开二维码识别窗口。", "Unable to open QR scanner window.") });
      }
      return;
    }
    await runQuickPeek({
      title: chip.label,
      actionId: chip.actionId,
      prompt: text.trim(),
    });
  }, [attachments, busy, dismiss, qrDecodeTriggerTool, runQuickPeek, text, tr]);

  const dispatchPayload = useCallback(async (opts: {
    body: string;
    targetMode: DispatchMode;
    agentId?: string;
    channelId?: string;
    shortcut?: QuickAction;
    convertPeek?: boolean;
    label: string;
    explicit: boolean;
    forceOpenDesk: boolean;
  }) => {
    if (draftOrgChanged) {
      setFeedback({ tone: "error", text: tr("工作区已切换，请返回原工作区或清空草稿。", "Workspace changed. Return to the original workspace or clear the draft.") });
      return;
    }
    if ((opts.targetMode === "peek" || (quickPeek && !opts.convertPeek)) && !opts.forceOpenDesk) {
      const isFollowUp = Boolean(quickPeek && quickPeek.status === "done" && opts.body);
      if (opts.shortcut?.projectId && !opts.shortcut.isBuiltin && destination.projectId === undefined) {
        setDestination({ projectId: opts.shortcut.projectId });
      }
      setPendingPlaybookVars(null);
      await runQuickPeek({
        title: isFollowUp ? quickPeek!.title : tr("原地快答", "Quick Peek"),
        actionId: isFollowUp ? quickPeek!.actionId : "quick_peek",
        prompt: opts.body,
        ...(opts.explicit && opts.agentId ? { agentId: opts.agentId } : {}),
        isFollowUp,
      });
      return;
    }

    setBusy(true);
    setFeedback(null);
    setManualPickerOpen(false);
    try {
      const deskAttachments = attachments.map((att, idx) => (
        att.contextId && att.nativeId
          ? {
              id: att.nativeId,
              name: att.name,
              type: att.mime,
              contextId: att.contextId,
            }
          : {
              id: `dispatch-${Date.now()}-${idx}`,
              name: att.name,
              type: att.mime,
              base64: att.base64 ?? "",
            }
      ));
      const rpcAttachments = attachments.map((att) => (
        att.contextId && att.nativeId
          ? { contextId: att.contextId, id: att.nativeId }
          : { name: att.name, mime: att.mime, base64: att.base64 ?? "" }
      ));

      if (opts.targetMode === "chat" || (opts.forceOpenDesk && opts.targetMode !== "task")) {
        await openDesk({
          section: "chat",
          ...(opts.agentId ? { agentId: opts.agentId } : {}),
          ...(opts.channelId ? { channelId: opts.channelId } : {}),
          draftText: opts.body,
          sendImmediately: true,
          ...(deskAttachments.length > 0 ? { attachments: deskAttachments } : {}),
        });
        setPendingPlaybookVars(null);
        return;
      }

      const route = resolveRoute(opts.shortcut, opts.explicit ? opts.agentId : undefined);
      const rpc = taskDispatchRequest(route, {
        orgId: overview?.activeOrgId,
        channelId: opts.channelId,
        title: opts.body.slice(0, 48) || (attachments[0] ? tr("处理：{name}", "Process: {name}", { name: attachments[0].name }) : tr("快捷任务", "Quick Task")),
        text: opts.body || tr("请处理附带的文件或图片内容并交付结论。", "Please process the attached files or images and deliver the results."),
        attachments: rpcAttachments,
      });
      const created = await invoke<{ task?: { id: string }; ownerAgentId?: string }>("agent_workspace_rpc", rpc);
      const taskId = route.matter?.task.id ?? created.task?.id;
      setPendingPlaybookVars(null);
      setQuickPeek(null);
      setDestination({});
      setSelectedTarget({});
      setText("");
      setAttachments([]);
      if (opts.forceOpenDesk) {
        await openDesk({ section: "tasks", taskId });
        return;
      }
      const assignedName = route.agent?.name ?? overview?.agents.find((a) => a.id === created.ownerAgentId)?.name ?? opts.label;
      setFeedback({
        tone: "ok",
        text: route.matter
          ? tr("已排队交给{owner} · {title}", "Queued for {owner} · {title}", { owner: assignedName, title: route.matter.task.title })
          : route.agent
          ? tr("已交由「{name}」执行", 'Assigned to "{name}"', { name: assignedName })
          : tr("已自动指派「{name}」执行", 'Auto-assigned to "{name}"', { name: assignedName }),
      });
      window.setTimeout(() => {
        if (!hasDraftRef.current) dismiss();
      }, 650);
    } catch (failure) {
      setFeedback({ tone: "error", text: failure instanceof Error ? failure.message : typeof failure === "string" ? failure : tr("派发失败，请重试。", "Dispatch failed. Please try again.") });
    } finally {
      setBusy(false);
    }
  }, [attachments, destination.projectId, dismiss, draftOrgChanged, openDesk, overview, quickPeek, resolveRoute, runQuickPeek, tr]);

  const dispatchPlaybook = (playbook: QuickAction, body: string, forceOpenDesk: boolean) => {
    const targetMode = launcherShortcutMode(mode, playbook, destination, modeChosen);
    const agent = selectedAgent ?? (targetMode === "task" ? undefined :
      activeAgents.find((a) => a.id === playbook.agentId)
      ?? activeAgents.find((a) => a.id === projectsById.get(playbook.projectId ?? "")?.defaultAgentId));
    void dispatchPayload({
      body,
      targetMode,
      shortcut: playbook,
      agentId: agent?.id ?? selectedTarget.agentId ?? defaultAgent?.id,
      channelId: agent ? undefined : selectedTarget.channelId,
      label: agent?.name ?? selectedTarget.label ?? defaultAgent?.name ?? tr("伙伴", "Partner"),
      explicit: Boolean(agent || selectedTarget.agentId),
      forceOpenDesk,
    });
  };

  const executePlaybook = (playbook: QuickAction, trailingBody = "", forceOpenDesk = false) => {
    const template = playbook.promptTemplate ?? "";
    const vars = extractPlaybookVariables(template);
    const trimmed = trailingBody.trim();
    if (vars.length > 1 || (vars.length === 1 && !trimmed)) {
      setPendingPlaybookVars({ playbook, vars, values: {}, trailingBody: trimmed, forceOpenDesk });
      return;
    }
    const rendered = applyPlaybookVariables(
      template,
      vars.length === 1 ? { [vars[0]!]: trimmed } : {},
      vars.length === 1 ? "" : trimmed,
    );
    dispatchPlaybook(playbook, rendered, forceOpenDesk);
  };

  const dispatch = async (forceOpenDesk = false) => {
    if (busy || materialPicker || reviewing) return;
    if (pendingPlaybookVars) {
      handlePlaybookVarsSubmit();
      return;
    }
    if (quickPeek && !text.trim()) {
      if (forceOpenDesk) await handleContinuePeekInDesk();
      return;
    }
    if (!quickPeek && routeError) return;
    // Check if user typed `/slug arg` directly and pressed Enter
    if (slashMatch) {
      const exact = shortcutToRun;
      if (exact && (slashMatch.trailing || playbooksDrawerOpen)) {
        executePlaybook(exact, slashMatch.trailing, forceOpenDesk);
        return;
      }
    }
    const { body, agentId, channelId, label, explicit } = resolveRecipient(text);
    if (!body && attachments.length === 0) {
      await openDesk({ section: "tasks" });
      return;
    }
    await dispatchPayload({
      body,
      targetMode: mode,
      agentId,
      channelId,
      label,
      explicit,
      forceOpenDesk,
    });
  };

  const handleContinuePeekInDesk = async () => {
    if (quickPeek?.status !== "done") return;
    const promptLine = quickPeek.prompt
      ? `${tr("【我的提问】", "[My Question]")}\n${quickPeek.prompt}\n\n`
      : "";
    const handoffHeader = tr(
      "【闪派快答结果（{title}）】",
      "[Quick Dispatch Result ({title})]",
      { title: quickPeek.title },
    );
    const handoffFooter = tr(
      "请基于以上内容继续帮我深化或展开。",
      "Please expand and build on the above.",
    );
    const handoffText = `${promptLine}${handoffHeader}\n${quickPeek.output}\n\n${handoffFooter}`;
    await openDesk({
      section: "chat",
      ...(selectedTarget.agentId ?? quickPeek.agentId ? { agentId: selectedTarget.agentId ?? quickPeek.agentId } : {}),
      draftText: handoffText,
      sendImmediately: false,
      ...(attachments.length > 0
        ? {
            attachments: attachments.map((att, idx) => (
              att.contextId && att.nativeId
                ? {
                    id: att.nativeId,
                    name: att.name,
                    type: att.mime,
                    contextId: att.contextId,
                  }
                : {
                    id: `peek-${Date.now()}-${idx}`,
                    name: att.name,
                    type: att.mime,
                    base64: att.base64 ?? "",
                  }
            )),
          }
        : {}),
    });
  };

  const handleDispatchPeekAsTask = async () => {
    if (quickPeek?.status !== "done" || busy) return;
    const promptLine = quickPeek.prompt ? `${tr("原始需求：", "Original request: ")}${quickPeek.prompt}\n\n` : "";
    const body = `${promptLine}${tr("【闪派快答草稿】", "[Quick Dispatch Draft]")}\n${quickPeek.output}\n\n${tr("请基于以上内容作为正式后台任务继续推进并交付完整结果。", "Please continue this as a background task and deliver the complete result.")}`;
    const targetAgentId = selectedTarget.agentId ?? quickPeek.agentId;
    await dispatchPayload({
      body,
      targetMode: "task",
      convertPeek: true,
      agentId: targetAgentId,
      channelId: selectedTarget.channelId,
      label: selectedTarget.label ?? quickPeek.agentName ?? tr("伙伴", "Partner"),
      explicit: Boolean(targetAgentId),
      forceOpenDesk: false,
    });
  };

  const handleCycleOrganization = async () => {
    if (hasDraft && !draftOrgChanged) {
      setFeedback({ tone: "error", text: tr("请先发送或清空当前草稿，再切换工作区。", "Send or clear the draft before switching workspaces.") });
      return;
    }
    const orgs = overview?.organizations ?? [];
    if (orgs.length < 2) return;
    const currentIdx = orgs.findIndex((o) => o.id === overview?.activeOrgId);
    const nextOrg = orgs[(currentIdx + 1) % orgs.length];
    if (!nextOrg) return;
    try {
      await invoke("agent_workspace_rpc", {
        method: "organization_set_active",
        args: { orgId: nextOrg.id },
      });
      setSelectedTarget({});
      setDestination({});
      setFeedback({ tone: "ok", text: tr("已切换到「{name}」", "Switched to {name}", { name: nextOrg.name }) });
      await refreshOverview();
    } catch {
      // ignore
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const domFiles = getClipboardFiles(event.clipboardData);
    const attachDomFiles = (files: File[]) => {
      if (files.some((file) => !file.size)) {
        setFeedback({ tone: "error", text: tr("不能添加空文件。", "Cannot add empty files.") });
        return;
      }
      if (materialPicker) return;
      if (attachments.length + files.length > MAX_ATTACHMENTS) {
        setFeedback({ tone: "error", text: tr("最多添加 {n} 个附件，请移除部分文件。", "Remove a file first. Limit: {n}.", { n: MAX_ATTACHMENTS }) });
        return;
      }
      void Promise.all(files.map((file) => fileToAttachment(file, "paste"))).then((loaded) => {
        appendAttachments(attachments, loaded);
      }).catch(() => {
        setFeedback({ tone: "error", text: tr("无法读取粘贴的文件。", "Unable to read the pasted file.") });
      });
    };

    if (!isTauri()) {
      if (!domFiles.length) return;
      event.preventDefault();
      attachDomFiles(domFiles);
      return;
    }

    event.preventDefault();
    const targetEl = event.currentTarget;
    const plainText = event.clipboardData.getData("text/plain");
    const originals = attachments;
    const remaining = Math.max(0, MAX_ATTACHMENTS - originals.length);
    void resolvePastedContent({
      isTauri: true,
      limit: remaining,
      domFiles,
      plainText,
      readNativeClipboardFiles: (limit) =>
        invoke<ClipboardFilesResult>("agent_read_clipboard_files", { limit }),
    }).then((outcome) => {
      if (outcome.kind === "native_files") {
        if (materialPicker) return;
        appendAttachments(originals, outcome.files.map((item) => ({ ...droppedToAttachment(item), source: "paste" as const })));
      } else if (outcome.kind === "error") {
        setFeedback({ tone: "error", text: outcome.message });
      } else if (outcome.kind === "dom_files") {
        attachDomFiles(outcome.files);
      } else if (outcome.kind === "text") {
        insertPlainTextIntoEditable(targetEl, outcome.text, (nextText) => {
          setText(nextText);
        });
      }
    });
  };

  const handleHtmlDragOver = (event: DragEvent<HTMLElement>) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    setDragActive(true);
  };

  const handleHtmlDragLeave = (event: DragEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragActive(false);
  };

  const handleHtmlDrop = (event: DragEvent<HTMLElement>) => {
    if (isTauri()) return; // Tauri native onDragDropEvent handles OS file paths cleanly
    event.preventDefault();
    setDragActive(false);
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (!files.length || materialPicker) return;
    if (files.length + attachments.length > MAX_ATTACHMENTS) {
      setPreviewAttachmentId(null);
      setMaterialPicker({ pending: files.map(file => ({ id: crypto.randomUUID(), name: file.name, file })) });
      return;
    }
    void Promise.all(files.map((f) => fileToAttachment(f, "drop")))
      .then((loaded) => {
        appendAttachments(attachments, loaded);
      })
      .catch(() => {
        setFeedback({ tone: "error", text: tr("无法读取拖入的文件。", "Unable to read the dropped file.") });
      });
  };

  const handlePlaybookVarsSubmit = (e?: FormEvent) => {
    e?.preventDefault();
    if (!pendingPlaybookVars || busy || launcherIme.isComposing() || routeError) return;
    if (missingVars.length) {
      variableInputs.current[pendingPlaybookVars.vars.indexOf(missingVars[0]!)]?.focus();
      return;
    }
    const { playbook, values, trailingBody } = pendingPlaybookVars;
    const rendered = applyPlaybookVariables(playbook.promptTemplate ?? "", values, trailingBody);
    if (!rendered.trim()) return;
    dispatchPlaybook(playbook, rendered, pendingPlaybookVars.forceOpenDesk);
  };

  const executeLocalEntry = async (entry: LocalDrawerEntry, mod: boolean) => {
    if (busy) return;
    if (entry.kind === "app") {
      try {
        await invoke("launch_app", { id: entry.app.id });
        setText("");
        setLocalFiles([]);
      } catch (failure) {
        setFeedback({ tone: "error", text: typeof failure === "string" ? failure : tr("无法启动该应用。", "Unable to launch this app.") });
      }
      return;
    }
    if (entry.kind === "file") {
      try {
        await invoke("launcher_open_path", { path: entry.file.path, reveal: mod });
        setText("");
        setLocalFiles([]);
      } catch (failure) {
        setFeedback({
          tone: "error",
          text: typeof failure === "string"
            ? failure
            : (mod
                ? (mac
                    ? tr("无法在访达中定位该路径。", "Unable to reveal this path in Finder.")
                    : tr("无法在访达中定位该路径。", "Unable to reveal this path in Explorer."))
                : tr("无法打开该本地文件。", "Unable to open this local file.")),
        });
      }
      return;
    }
    if (entry.kind === "system") {
      if (entry.action.id === "open_desk") {
        setText("");
        setLocalFiles([]);
        await openDesk({ section: "tasks" });
        return;
      }
      if (entry.action.id === "open_preferences") {
        setText("");
        setLocalFiles([]);
        await openDesk({ section: "settings" });
        return;
      }
      try {
        await invoke("launcher_run_system_action", { actionId: entry.action.id });
        setText("");
        setLocalFiles([]);
      } catch (failure) {
        setFeedback({ tone: "error", text: typeof failure === "string" ? failure : tr("无法执行该系统动作。", "Unable to run this system action.") });
      }
      return;
    }
    if (entry.kind === "tool") {
      if (mod && toolSupportsA2UIPanel(entry.tool)) {
        await popOutToolWindow(entry.tool);
      } else {
        await launchToolInCenter(entry.tool);
      }
      return;
    }
    await dispatch(mod);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (materialPicker) {
      if (event.key === "Escape") { event.preventDefault(); closeMaterialPicker(); }
      return;
    }
    if (event.target instanceof HTMLSelectElement) return;
    if (!shouldHandleLauncherKey(event, launcherIme, windows, event.target === inputRef.current)) return;
    const mod = mac ? event.metaKey : event.ctrlKey;

    if (event.key === "Escape") {
      event.preventDefault();
      if (previewAttachment) {
        setPreviewAttachmentId(null);
        requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
        return;
      }
      if (pendingPlaybookVars) {
        setPendingPlaybookVars(null);
        requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
        return;
      }
      if (quickPeek) {
        if (quickPeek.status === "running" || quickPeek.status === "streaming") {
          abortQuickPeekStream();
        } else {
          setQuickPeek(null);
          requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
        }
        return;
      }
      if (manualPickerOpen) {
        setManualPickerOpen(false);
        return;
      }
      dismiss();
      return;
    }

    if (pendingPlaybookVars) return;
    if (previewAttachment && (event.target as HTMLElement | null)?.closest?.(".dispatch-attach-preview")) return;

    // ⌘1~4 triggers zero-typing attachment quick chips when visible
    if (mod && attachmentChips.length > 0 && ["1", "2", "3", "4"].includes(event.key)) {
      const idx = Number(event.key) - 1;
      const chip = attachmentChips[idx];
      if (chip) {
        event.preventDefault();
        void triggerAttachmentChip(chip);
        return;
      }
    }

    if (mod && event.key === ",") {
      event.preventDefault();
      void openDesk({ section: "settings" });
      return;
    }
    if (
      mod
      && event.key.toLowerCase() === "c"
      && quickPeek?.status === "done"
      && quickPeek.output
      && !text
      && !window.getSelection()?.toString()
    ) {
      event.preventDefault();
      void invoke("copy_text", { text: quickPeek.output })
        .then(() => setQuickPeek((prev) => (prev ? { ...prev, copied: true } : prev)))
        .catch(() => {});
      return;
    }
    if (pickerOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        keyboardNavRef.current = true;
        setMentionIdx((i) => (i + 1) % mentionOptions.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        keyboardNavRef.current = true;
        setMentionIdx((i) => (i - 1 + mentionOptions.length) % mentionOptions.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const opt = mentionOptions[mentionIdx];
        if (opt) pickMention(opt);
        return;
      }
    }
    if (playbooksDrawerOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        keyboardNavRef.current = true;
        setPlaybookIdx((i) => (i + 1) % playbookMatches.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        keyboardNavRef.current = true;
        setPlaybookIdx((i) => (i - 1 + playbookMatches.length) % playbookMatches.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const chosen = playbookMatches[playbookIdx];
        if (chosen) executePlaybook(chosen, slashMatch?.trailing ?? "", mod);
        return;
      }
    }
    if (localDrawerOpen) {
      const total = localDrawerEntries.length;
      const fallbackIdx = localDrawerEntries.findIndex((entry) => entry.kind === "ai_fallback");
      if (event.key === "ArrowDown") {
        event.preventDefault();
        keyboardNavRef.current = true;
        setLocalIdx((i) => {
          const next = i + 1 >= total ? 0 : i + 1;
          selectedLocalIdRef.current = localDrawerEntries[next]?.id ?? null;
          return next;
        });
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        keyboardNavRef.current = true;
        setLocalIdx((i) => {
          const next = i <= 0 ? (rankedLocal.strongPrimaryMatch ? total - 1 : -1) : i - 1;
          selectedLocalIdRef.current = next >= 0 ? (localDrawerEntries[next]?.id ?? null) : null;
          return next;
        });
        return;
      }
      if (event.key === "Tab") {
        if (localIdx >= 0 && localDrawerEntries[localIdx]?.kind !== "ai_fallback") {
          event.preventDefault();
          keyboardNavRef.current = true;
          setFooterRevealedByTab(true);
          const next = fallbackIdx >= 0 ? fallbackIdx : -1;
          selectedLocalIdRef.current = next >= 0 ? (localDrawerEntries[next]?.id ?? null) : null;
          setLocalIdx(next);
          return;
        }
      }
      if (event.key === "Enter" && !event.repeat && localIdx >= 0) {
        const chosen = localDrawerEntries[localIdx];
        if (chosen) {
          event.preventDefault();
          if (voice.listening) voice.stop();
          void executeLocalEntry(chosen, mod);
          return;
        }
      }
    }
    if (event.key === "Tab") {
      event.preventDefault();
      setFooterRevealedByTab(true);
      chooseMode(effectiveMode === "task" ? "peek" : effectiveMode === "peek" ? "chat" : "task");
      return;
    }
    if (event.key === "Backspace" && !text && attachments.length > 0) {
      event.preventDefault();
      setAttachments((prev) => prev.slice(0, -1));
      return;
    }
    if (event.key === "Backspace" && !text && (selectedTarget.agentId || selectedTarget.channelId)) {
      event.preventDefault();
      setSelectedTarget({});
      return;
    }
    if (event.key === "Enter" && !event.repeat) {
      event.preventDefault();
      if (voice.listening) voice.stop();
      void dispatch(mod);
    }
  };

  const activeRuns = overview?.activeRunCounts.total ?? 0;
  const pendingApprovals = overview?.approvals.length ?? 0;
  const isEmptyInput = !pendingPlaybookVars && !text.trim() && attachments.length === 0;
  const isPeekStreaming = quickPeek?.status === "running" || quickPeek?.status === "streaming";
  const activeLocalEntry = renderedDrawer?.kind === "local" && localIdx >= 0
    ? renderedDrawer.localEntries[localIdx] ?? null
    : null;

  const placeholder = quickPeek
    ? tr("继续追问一句…", "Ask a follow-up...")
    : singleImageAttachment?.source === "screenshot"
      ? tr("问这张截图，或按 Esc 直接粘贴…", "Ask about this screenshot, or press Esc to paste...")
      : attachments.length > 0
        ? tr("输入指令，或直接点击下方快捷处理…", "Enter instructions, or pick a quick action below...")
        : selectedTarget.label
          ? (mode === "task"
              ? tr("给 {name} 交代任务…", "Assign a task to {name}...", { name: selectedTarget.label })
              : mode === "peek"
                ? tr("给 {name} 原地快问…", "Quick ask {name}...", { name: selectedTarget.label })
                : tr("给 {name} 发消息…", "Message {name}...", { name: selectedTarget.label }))
          : mode === "peek"
            ? tr("搜应用、文件或快速提问，输入 / 用常用流程…", "Search apps, files, or ask quickly — type / for quick actions...")
            : mode === "task"
              ? tr("搜应用、文件或交代任务，输入 @ 选伙伴、/ 用流程…", "Search apps, files, or assign a task — @ partner, / quick action...")
              : tr("搜应用、文件或给 {name} 发消息…", "Search apps, files, or message {name}...", { name: displayAgent?.name ?? tr("伙伴", "Partner") });

  return (
    <main
      ref={mainRef}
      className="launcher dispatch-bar"
      data-drag-active={dragActive || undefined}
      onKeyDown={handleKeyDown}
      onDragOver={handleHtmlDragOver}
      onDragLeave={handleHtmlDragLeave}
      onDrop={handleHtmlDrop}
    >
      {dragActive && (
        <div className="dispatch-drop-overlay" aria-hidden="true">
          <span>{tr("松手添加到当前指令（支持图片与文件）", "Drop to attach to this prompt (images & files)")}</span>
        </div>
      )}

      {!materialPicker && !pendingPlaybookVars && <div className="dispatch-input-row search-field">
        {selectedTarget.label && !showDestination ? (
          <div key={`chip:${selectedTarget.agentId ?? selectedTarget.label}`} className="dispatch-target-chip">
            <button
              type="button"
              className="dispatch-target-chip-main"
              title={tr("点击切换伙伴", "Click to switch partner")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setManualPickerOpen((v) => !v)}
            >
              <PartnerAvatar agent={selectedAgent} size="xs" fallbackLabel={selectedTarget.label.slice(0, 1)} />
              <span className="dispatch-target-chip-name">{selectedTarget.label}</span>
            </button>
            <Tooltip content={tr("恢复自动指派 (Backspace)", "Reset to auto-assign (Backspace)")} placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="dispatch-target-chip-clear"
                aria-label={tr("清除指定伙伴", "Clear selected partner")}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setSelectedTarget({})}
              >
                <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                  <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" />
                </svg>
              </button>
            )} />
          </div>
        ) : (
          <Tooltip content={tr("当前自动指派伙伴 · 点击指定伙伴，或输入 @", "Auto-assigning partner · Click to pick, or type @")} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              key="avatar-auto"
              type="button"
              className="dispatch-partner-btn"
              data-active={manualPickerOpen || undefined}
              aria-label={tr("选择伙伴", "Select partner")}
              aria-haspopup="listbox"
              aria-expanded={manualPickerOpen}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setManualPickerOpen((v) => !v)}
            >
              <PartnerAvatar
                agent={displayAgent}
                size="sm"
                fallbackLabel={displayAgent?.name?.slice(0, 1) ?? "K"}
              />
            </button>
          )} />
        )}

        <input
          ref={inputRef}
          className="dispatch-input"
          value={text}
          readOnly={busy || !!materialPicker}
          aria-label={tr("向伙伴交代任务、原地快问或发消息", "Assign a task, quick ask, or message a partner")}
          placeholder={placeholder}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          onCompositionStart={launcherIme.onCompositionStart}
          onCompositionEnd={launcherIme.onCompositionEnd}
          onBlur={launcherIme.onBlur}
          onPaste={handlePaste}
          onChange={(e) => {
            setText(e.target.value);
            if (!e.target.value.trim() && !attachments.length && !quickPeek) {
              setDestination({});
              setModeChosen(false);
            }
            if (manualPickerOpen) setManualPickerOpen(false);
            if (feedback) setFeedback(null);
          }}
        />

        <div className="dispatch-input-actions">
          {voice.supported && <Tooltip content={voice.listening ? tr("点击停止语音输入", "Click to stop voice input") : tr("语音输入", "Voice input")} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="dispatch-icon-btn"
              data-listening={voice.listening || undefined}
              aria-label={voice.listening ? tr("停止语音输入", "Stop voice input") : tr("开始语音输入", "Start voice input")}
              aria-pressed={voice.listening}
              disabled={busy || Boolean(pendingPlaybookVars)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => voice.toggle()}
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="5.8" y="2.2" width="4.4" height="7.2" rx="2.2" />
                <path d="M3.5 7.8a4.5 4.5 0 0 0 9 0M8 12.3v1.8M5.8 14.1h4.4" />
              </svg>
            </button>
          )} />}
          <Tooltip
            content={isEmptyInput
              ? tr("回车打开指挥台", "Enter to open Workspace")
              : !quickPeek && continuingTask
                ? tr("追加到原任务，当前工作不会被打断", "Queue in the existing task without interrupting work")
              : effectiveMode === "peek"
                ? tr("回车原地快答（不切窗）", "Enter for Quick Peek (stay in place)")
                : taskMode
                  ? tr("回车后台派单 · {shortcut} 派单并打开", "Enter to dispatch task · {shortcut} dispatch & open", { shortcut: mac ? "⌘↵" : "Ctrl+↵" })
                  : tr("回车立即进入对话", "Enter to start chat")}
            placement="down"
            renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="dispatch-send-btn"
                data-ready={!isEmptyInput || undefined}
                data-continuing={(!quickPeek && !isEmptyInput && continuingTask) || undefined}
                disabled={busy || reviewing || !!materialPicker || Boolean(!quickPeek && routeError)}
                aria-label={
                  isEmptyInput
                    ? tr("打开指挥台", "Open Workspace")
                    : !quickPeek && continuingTask
                      ? tr("追加到原任务", "Queue in this task")
                    : taskMode
                      ? tr("派发后台任务", "Dispatch background task")
                      : effectiveMode === "peek"
                        ? tr("原地快答", "Quick Peek")
                        : tr("发送消息", "Send message")
                }
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  if (voice.listening) voice.stop();
                  void dispatch(false);
                }}
              >
                {!quickPeek && !isEmptyInput && continuingTask && <span>{tr("追加", "Queue")}</span>}
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M8 12.5V3.5M4.4 7.1 8 3.5l3.6 3.6" />
                </svg>
              </button>
            )}
          />
        </div>
      </div>}

      {!materialPicker && !pendingPlaybookVars && !quickPeek && !previewAttachment && !pickerOpen && !playbooksDrawerOpen
        && !isCleanScreenshotMode && !draftOrgChanged && !instantLocalResult && <>
        {!localDrawerOpen && !reviewing && <DesktopReferences key={referenceSession} launcher context={frontmostCtx} existing={attachments}
          remaining={MAX_ATTACHMENTS - attachments.length} disabled={busy} onResize={setReferenceHeight}
          onAttach={async (files, native) => {
            const loaded = await Promise.all(files.map(file => fileToAttachment(file, "drop")));
            appendAttachments(attachments, [...loaded, ...native.map(droppedToAttachment)]);
            inputRef.current?.focus({ preventScroll: true });
          }} />}
        {overview && !busy && !localDrawerOpen && !slashMatch && !selectedTarget.agentId && !selectedTarget.channelId
          && !mentionedAgentId && (searchHistory || attachments.length > 0 || text.trim().length > 1) && (
          <CapabilitySuggestion
            key={JSON.stringify([referenceSession, overview.activeOrgId, destination.taskId, ...attachments.map(a => a.id)])}
            origin="launcher" projectId={taskRoute.project?.id}
            historyMode={searchHistory ? "search":undefined}
            onHistoryClose={()=>setSearchHistory(false)}
            onReference={async (items,addition)=>{
              const selected=await Promise.all(items.map(async item=>{
                const existing=attachments.find(a=>a.id===item.id);
                if(existing) return existing;
                if(!item.file) throw new Error(tr("无法引用，请重新选择材料。","Select the materials again."));
                return fileToAttachment(item.file,"drop");
              }));
              if (attachmentState.current.attachments!==attachments) throw new Error(tr("材料已变化，请重新选择。","Materials changed. Select again."));
              setAttachments(selected);
              if(addition) setText(current=>[current,addition].filter(Boolean).join("\n\n"));
            }}
            question={text} items={attachments} tools={selectToolsForLauncher(overview.tools ?? [], {
              appId: frontmostCtx?.appId, appName: frontmostCtx?.appName, pageUrl: frontmostCtx?.pageUrl,
            })}
            agents={activeAgents} projectAgentId={taskRoute.project?.defaultAgentId ?? undefined}
            appName={frontmostCtx?.appName} appId={frontmostCtx?.appId} url={frontmostCtx?.pageUrl ?? undefined}
            returnOrgId={overview.activeOrgId ?? undefined}
            returnScope={destination.taskId ? "task:" + destination.taskId : undefined}
            onAgent={destination.taskId ? undefined : agent => {
              setSelectedTarget({ agentId: agent.id, label: agent.name });
              inputRef.current?.focus({ preventScroll: true });
            }}
            onResize={setSuggestionHeight} onVisible={setSuggesting} onReview={setReviewing}
            onMore={materialTools.length > 1 ? () => setMaterialPicker({}) : undefined}
            onClose={() => inputRef.current?.focus({ preventScroll: true })}
          />
        )}
      </>}

      {/* 0-Token Instant Local Result Strip (Math / Timestamp / Color / JSON / Clipboard) */}
      {!materialPicker && instantLocalResult && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            padding: "6px 14px",
            borderTop: "1px solid var(--keyline-border, rgba(128,128,128,0.14))",
            background: "rgba(99, 102, 241, 0.06)",
            fontSize: 12,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
            <span
              style={{
                flexShrink: 0,
                padding: "1px 6px",
                borderRadius: 999,
                fontSize: 10.5,
                fontWeight: 600,
                background: "rgba(99, 102, 241, 0.16)",
                color: "var(--keyline-accent, #6366f1)",
              }}
            >
              {instantLocalResult.source === "clipboard"
                ? tr("剪贴板 · {badge}", "Clipboard · {badge}", { badge: instantLocalResult.item.badge })
                : tr("本地直算 · {badge}", "Instant · {badge}", { badge: instantLocalResult.item.badge })}
            </span>
            {instantLocalResult.item.swatch && (
              <span
                aria-hidden="true"
                style={{
                  width: 14,
                  height: 14,
                  borderRadius: 4,
                  flexShrink: 0,
                  background: instantLocalResult.item.swatch,
                  border: "1px solid rgba(128,128,128,0.35)",
                }}
              />
            )}
            <span
              style={{
                fontWeight: 600,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
              title={instantLocalResult.item.title}
            >
              {instantLocalResult.item.title}
            </span>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {((instantLocalResult.item.kind === "json" && Boolean(jsonTriggerTool))
              || (instantLocalResult.item.kind === "url" && Boolean(qrGenTriggerTool))) && (
              <button
                type="button"
                className="dispatch-zero-chip"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { void handleOpenInstantTool(); }}
              >
                {instantLocalResult.item.kind === "json" ? tr("JSON 工具 ↗", "JSON Tool ↗") : tr("生成二维码 ↗", "QR Code ↗")}
              </button>
            )}
            {instantLocalResult.item.copyText && (
              <button
                type="button"
                className="dispatch-zero-chip"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { void handleCopyInstantResult(); }}
              >
                {instantCopied ? tr("✓ 已复制", "✓ Copied") : (instantLocalResult.item.copyLabel || tr("复制结果", "Copy result"))}
              </button>
            )}
            {instantLocalResult.source === "clipboard" && clipboardPreview && (
              <Tooltip content={tr("忽略此剪贴板预览", "Dismiss clipboard preview")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="dispatch-shot-rm"
                  aria-label={tr("忽略此剪贴板预览", "Dismiss clipboard preview")}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setDismissedClipboardSeq(clipboardPreview.sequence)}
                >
                  ×
                </button>
              )} />
            )}
          </div>
        </div>
      )}

      {/* Matched Desktop Project Quick Actions */}
      {!materialPicker && matchedProjectQuickStrip && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            padding: "6px 14px",
            borderTop: "1px solid var(--keyline-border, rgba(128,128,128,0.14))",
            background: "color-mix(in srgb, var(--keyline-surface-control, rgba(128,128,128,0.08)) 68%, transparent)",
            fontSize: 12,
          }}
        >
          <div
            style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, flexShrink: 0 }}
            title={tr(
              "当前窗口已自动匹配项目「{name}」（{reason}）",
              'Auto-matched project "{name}" for active window ({reason})',
              { name: matchedProjectQuickStrip.project.name, reason: matchedProjectQuickStrip.reason },
            )}
          >
            <span
              style={{
                width: 7,
                height: 7,
                borderRadius: "50%",
                background: matchedProjectQuickStrip.project.color,
                flexShrink: 0,
              }}
              aria-hidden="true"
            />
            <span style={{ fontWeight: 600, color: "var(--keyline-text-primary)" }}>
              {matchedProjectQuickStrip.project.name}
            </span>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, overflow: "hidden" }}>
            {matchedProjectQuickStrip.playbookCount > 0 && (
              <button
                type="button"
                className="dispatch-zero-chip"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setText("/");
                  setPlaybookIdx(0);
                  requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
                }}
              >
                {tr(
                  "/ {count} 条指令",
                  matchedProjectQuickStrip.playbookCount === 1 ? "/ {count} action" : "/ {count} actions",
                  { count: matchedProjectQuickStrip.playbookCount },
                )}
              </button>
            )}
          </div>
        </div>
      )}

      {materialPicker && (
        <ToolMaterialPicker
          items={materialItems}
          tools={materialTools}
          toolId={materialPicker.toolId}
          projectId={taskRoute.project?.id}
          question={text}
          returnScope={destination.taskId ? "task:" + destination.taskId : undefined}
          returnOrgId={overview?.activeOrgId ?? undefined}
          onResize={setMaterialHeight}
          onCancel={closeMaterialPicker}
          onDone={() => { setFeedback(null); closeMaterialPicker(); }}
          note={draftOrgChanged
            ? tr("工作区已切换，请返回原工作区或取消。", "Workspace changed. Return to the original workspace or cancel.")
            : materialPicker.pending && feedback?.tone === "error" ? feedback.text : undefined}
          attach={materialPicker.pending && !draftOrgChanged ? {
            max: MAX_ATTACHMENTS - attachments.length,
            submit: async (selected, signal) => {
              const paths = selected.flatMap(i => i.path ? [i.path] : []);
              const added = paths.length
                ? (await invoke<DroppedFilePayload[]>("read_dropped_files", { paths })).map(droppedToAttachment)
                : await Promise.all(selected.map(i => fileToAttachment(i.file!, "drop")));
              signal.throwIfAborted();
              if (added.length !== selected.length) throw new Error(tr("未能读取所有文件。", "Unable to read all files."));
              setAttachments([...attachments, ...added]);
              setFeedback(null);
            },
          } : undefined}
        />
      )}
      {/* Unified Minimal Screenshot / Attachment Strip */}
      {!materialPicker && !reviewing && attachments.length > 0 && (
        <div className="dispatch-attach-region" data-clean-shot={isCleanScreenshotMode || undefined}>
          {singleImageAttachment ? (
            <div className="dispatch-shot-strip">
              <div
                className="dispatch-shot-pill"
                data-preview-active={previewAttachmentId === singleImageAttachment.id || undefined}
                title={singleImageAttachment.source === "screenshot"
                  ? tr("点击预览截图 · 截图已写入剪贴板 · 按 Backspace 移除", "Click to preview screenshot · Copied to clipboard · Backspace to remove")
                  : tr("点击预览 {name} · 按 Backspace 移除", "Click to preview {name} · Backspace to remove", { name: singleImageAttachment.name })}
              >
                <button
                  type="button"
                  className="dispatch-shot-preview-btn"
                  aria-label={singleImageAttachment.source === "screenshot"
                    ? tr("预览截图", "Preview screenshot")
                    : tr("预览{name}", "Preview {name}", { name: singleImageAttachment.name })}
                  aria-pressed={previewAttachmentId === singleImageAttachment.id}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setPreviewAttachmentId((curr) => (curr === singleImageAttachment.id ? null : singleImageAttachment.id));
                  }}
                >
                  <span className="dispatch-shot-thumb">
                    {singleImageAttachment.previewUrl
                      ? <img src={singleImageAttachment.previewUrl} alt="" draggable={false} />
                      : <span>{tr("图", "IMG")}</span>}
                  </span>
                  <span className="dispatch-shot-label">
                    {singleImageAttachment.source === "screenshot" ? tr("截图", "Screenshot") : tr("图片", "Image")}
                  </span>
                </button>
                <Tooltip content={tr("移除图片 (Backspace)", "Remove image (Backspace)")} placement="down" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="dispatch-shot-rm"
                    aria-label={tr("移除图片", "Remove image")}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => {
                      e.stopPropagation();
                      setPreviewAttachmentId(null);
                      setAttachments([]);
                      requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
                    }}
                  >
                    ×
                  </button>
                )} />
              </div>

              {attachmentChips.length > 0 && (
                <>
                  <span className="dispatch-shot-sep" aria-hidden="true" />
                  <div className="dispatch-zero-chips is-inline" role="toolbar" aria-label={tr("快捷直办", "Quick actions")}>
                    {attachmentChips.map((chip, idx) => (
                      <button
                        key={chip.id}
                        type="button"
                        className="dispatch-zero-chip"
                        disabled={busy}
                        title={`${chip.label} (${mac ? `⌘${idx + 1}` : `Ctrl+${idx + 1}`})`}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => { void triggerAttachmentChip(chip); }}
                      >
                        {chip.label}
                      </button>
                    ))}
                  </div>
                </>
              )}

              {isCleanScreenshotMode && (
                <span className="dispatch-shot-copied" aria-hidden="true">{tr("已复制", "Copied")}</span>
              )}
            </div>
          ) : (
            <>
              <div className="dispatch-files-strip" role="list" aria-label={tr("已附带文件", "Attached files")}>
                {attachments.map((att) => {
                  const attKind = detectArtifactPreviewKind({ name: att.name, mimeType: att.mime });
                  const isPreviewing = previewAttachmentId === att.id;
                  return (
                    <div
                      key={att.id}
                      className="dispatch-file-chip"
                      data-preview-active={isPreviewing || undefined}
                      role="listitem"
                    >
                      <button
                        type="button"
                        className="dispatch-file-chip-main"
                        title={tr("点击预览 {name}", "Click to preview {name}", { name: att.name })}
                        aria-label={tr("预览 {name}", "Preview {name}", { name: att.name })}
                        aria-pressed={isPreviewing}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          setPreviewAttachmentId((curr) => (curr === att.id ? null : att.id));
                        }}
                      >
                        {att.previewUrl ? (
                          <img className="dispatch-file-chip-thumb" src={att.previewUrl} alt="" draggable={false} />
                        ) : (
                          <span className="dispatch-file-chip-glyph" aria-hidden="true">
                            <FileTypeIcon kind={attKind} />
                          </span>
                        )}
                        <span className="dispatch-file-chip-name">{att.name}</span>
                        <span className="dispatch-file-chip-size">{formatBytesCompact(att.size)}</span>
                      </button>
                      <Tooltip content={tr("移除附件", "Remove attachment")} placement="down" renderAnchor={(props) => (
                        <button
                          {...props}
                          type="button"
                          className="dispatch-file-chip-rm"
                          aria-label={tr("移除 {name}", "Remove {name}", { name: att.name })}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => {
                            e.stopPropagation();
                            setPreviewAttachmentId((curr) => (curr === att.id ? null : curr));
                            setAttachments((prev) => prev.filter((item) => item.id !== att.id));
                          }}
                        >
                          ×
                        </button>
                      )} />
                    </div>
                  );
                })}
              </div>
              {attachmentChips.length > 0 && (
                <div className="dispatch-zero-chips" role="toolbar" aria-label={tr("快捷直办", "Quick actions")}>
                  {attachmentChips.map((chip, idx) => (
                    <button
                      key={chip.id}
                      type="button"
                      className="dispatch-zero-chip"
                      disabled={busy}
                      title={`${chip.label} (${mac ? `⌘${idx + 1}` : `Ctrl+${idx + 1}`})`}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => { void triggerAttachmentChip(chip); }}
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Inline Attachment Preview Drawer */}
      {previewAttachment && (
        <section className="dispatch-attach-preview" aria-label={tr("预览附件 {name}", "Preview attachment {name}", { name: previewAttachment.name })}>
          <DraftAttachmentPreview
            compact
            target={{
              id: previewAttachment.id,
              nativeId: previewAttachment.nativeId,
              contextId: previewAttachment.contextId,
              name: previewAttachment.name,
              type: previewAttachment.mime,
              size: previewAttachment.size,
              base64: previewAttachment.base64,
              previewUrl: previewAttachment.previewUrl,
              textExcerpt: previewAttachment.textExcerpt,
              truncated: previewAttachment.truncated,
            }}
            onClose={() => {
              setPreviewAttachmentId(null);
              requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
            }}
            onOpenLink={(url) => {
              void invoke("agent_open_link", { url }).catch(() => {});
            }}
          />
        </section>
      )}

      {/* Inline Playbook Variable Fill Drawer */}
      {!materialPicker && pendingPlaybookVars && !previewAttachment && (
        <form className="dispatch-playbook-vars" onSubmit={handlePlaybookVarsSubmit}>
          <div className="dispatch-playbook-vars-head">
            <span className="dispatch-playbook-vars-title">
              {playbookSlashLabel(pendingPlaybookVars.playbook)} · {pendingPlaybookVars.playbook.title}
            </span>
            <button
              type="button"
              className="dispatch-peek-link"
              onClick={() => {
                setPendingPlaybookVars(null);
                requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
              }}
            >
              {tr("取消 (Esc)", "Cancel (Esc)")}
            </button>
          </div>
          <div className="dispatch-playbook-vars-fields">
            {pendingPlaybookVars.vars.map((v, idx) => (
              <label key={v} className="dispatch-playbook-var-row">
                <span>{v}</span>
                <input
                  type="text"
                  ref={input => { variableInputs.current[idx] = input; }}
                  autoFocus={idx === 0}
                  value={Object.hasOwn(pendingPlaybookVars.values, v) ? pendingPlaybookVars.values[v] : ""}
                  disabled={busy}
                  required
                  placeholder={tr("输入 {name}…", "Enter {name}...", { name: v })}
                  onCompositionStart={launcherIme.onCompositionStart}
                  onCompositionEnd={launcherIme.onCompositionEnd}
                  onBlur={launcherIme.onBlur}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter") return;
                    if (launcherIme.shouldIgnoreKeyDown(e)) {
                      e.preventDefault();
                      e.stopPropagation();
                      return;
                    }
                    if (e.repeat || idx < pendingPlaybookVars.vars.length - 1) {
                      e.preventDefault();
                      if (!e.repeat) variableInputs.current[idx + 1]?.focus();
                    }
                  }}
                  onChange={(e) => {
                    const val = e.target.value;
                    setPendingPlaybookVars((prev) => (prev
                      ? { ...prev, values: { ...prev.values, [v]: val } }
                      : null));
                  }}
                />
              </label>
            ))}
          </div>
          <div className="dispatch-playbook-vars-foot">
            <span role="status">
              {missingVars.length > 0
                ? tr("还需填写 {n} 项", "{n} left to fill", { n: missingVars.length })
                : !taskMode && displayAgent?.name}
            </span>
            <button type="submit" disabled={busy || !!missingVars.length || !!routeError} className="dispatch-peek-primary-btn">
              {continuingTask ? tr("追加到原任务 ↵", "Queue in this task ↵")
                : taskMode ? tr("派发任务 ↵", "Dispatch task ↵")
                : effectiveMode === "peek" ? tr("原地快答 ↵", "Quick peek ↵") : tr("发送消息 ↵", "Send message ↵")}
            </button>
          </div>
        </form>
      )}

      {/* Seamless Immersive Quick Peek Reading Canvas (Zero Box-in-Box) */}
      {!materialPicker && quickPeek && !pendingPlaybookVars && !previewAttachment && (
        <section ref={peekBodyRef} className="dispatch-peek-canvas" aria-label={quickPeek.title}>
          <div ref={peekInnerRef} className="dispatch-peek-inner">
            {(quickPeek.displayPrompt || quickPeek.agentName) && (
              <div className="dispatch-peek-eyebrow">
                {quickPeek.agentName ? `${quickPeek.agentName} · ` : ""}{quickPeek.displayPrompt}
              </div>
            )}
            {quickPeek.status === "running" && !quickPeek.output ? (
              <div className="dispatch-peek-loading" role="status">
                <span className="dispatch-peek-thinking-dot" aria-hidden="true" />
                <span>{tr("正在思考…", "Thinking...")}</span>
              </div>
            ) : quickPeek.status === "error" ? (
              <div className="dispatch-peek-error">{quickPeek.output}</div>
            ) : (
              <>
                <div className="dispatch-peek-md" data-streaming={quickPeek.status === "streaming" || undefined}>
                  <QuickPeekMarkdown
                    output={quickPeek.output}
                    streaming={quickPeek.status === "streaming"}
                  />
                  {quickPeek.status === "streaming" && <span className="dispatch-peek-cursor" aria-hidden="true" />}
                </div>
                {quickPeek.status === "done" && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }} role="group" aria-label={tr("快捷微调", "Quick refine")}>
                    {LAUNCHER_PEEK_TWEAK_CHIPS.map((chip) => {
                      const chipLabel = tr(chip.zh, chip.en);
                      return (
                        <button
                          key={chip.id}
                          type="button"
                          className="dispatch-peek-ghost-btn"
                          style={{ fontSize: 11.5, padding: "2px 9px" }}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            void runQuickPeek({
                              title: quickPeek.title,
                              actionId: quickPeek.actionId,
                              agentId: quickPeek.agentId,
                              prompt: chipLabel,
                              isFollowUp: true,
                            });
                          }}
                        >
                          {chipLabel}
                        </button>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        </section>
      )}

      {/* Animated Popover Drawer: Partners / Playbooks / Unified Local Desktop + Tools */}
      {!materialPicker && renderedDrawer && !quickPeek && !pendingPlaybookVars && !previewAttachment && (
        <div
          className="dispatch-popover-list"
          data-state={renderedDrawer.state}
          role="listbox"
          aria-label={
            renderedDrawer.kind === "partners"
              ? tr("选择伙伴", "Select partner")
              : renderedDrawer.kind === "playbooks"
                ? tr("常用流程", "Quick Actions")
                : renderedDrawer.hasDesktopHits
                  ? tr("本机直达与工具", "Apps, files & micro-tools")
                  : tr("匹配的小工具", "Matching micro-tools")
          }
        >
          <div className="dispatch-list-heading">
            <span>
              {renderedDrawer.kind === "partners"
                ? tr("选择伙伴", "Select Partner")
                : renderedDrawer.kind === "playbooks"
                  ? (matchedDesktopProject
                      ? tr("快捷指令 · 已优先展示 {name}", "Quick Actions · Prioritizing {name}", { name: matchedDesktopProject.project.name })
                      : tr("快捷指令", "Quick Actions"))
                  : renderedDrawer.hasDesktopHits
                    ? tr("本机直达", "Local Search")
                    : tr("小工具直达", "Micro-Tools")}
            </span>
            <span className="dispatch-list-hint">
              {renderedDrawer.kind === "partners"
                ? tr("↑↓ 选择 · ↵ 确认", "↑↓ Select · ↵ Confirm")
                : renderedDrawer.kind === "playbooks"
                  ? tr("↑↓ 选择 · ↵ 执行", "↑↓ Select · ↵ Run")
                  : activeLocalEntry?.kind === "file"
                    ? tr("↵ 打开 · {shortcut} 定位", "↵ Open · {shortcut} Reveal", { shortcut: mac ? "⌘↵" : "Ctrl+↵" })
                    : renderedDrawer.strongPrimaryMatch && localIdx === 0
                      ? tr("↵ 立即打开 · Tab 交给伙伴", "↵ Open · Tab Hand to Partner")
                      : tr("↓ 选择 · ↵ 打开 · 默认 ↵ 交给伙伴", "↓ Select · ↵ Open · Default ↵ Hand to Partner")}
            </span>
          </div>

          <div className="dispatch-list-items">
            <div
              className="dispatch-list-highlight"
              data-visible={highlight.visible || undefined}
              data-animate={highlight.animate || undefined}
              style={{
                transform: `translate3d(0, ${highlight.top}px, 0)`,
                height: `${highlight.height}px`,
              }}
              aria-hidden="true"
            />

            {renderedDrawer.kind === "partners"
              ? renderedDrawer.mentions.map((opt, idx) => (
                  <button
                    key={opt.id}
                    ref={(el) => { rowRefs.current[idx] = el; }}
                    type="button"
                    role="option"
                    aria-selected={renderedDrawer.state === "open" && idx === mentionIdx}
                    className="dispatch-list-row"
                    onMouseMove={(e) => handleRowPointerMove(e, idx, "partners")}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => pickMention(opt)}
                  >
                    {opt.kind === "auto" ? (
                      <span className="dispatch-auto-glyph" aria-hidden="true">
                        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M8 2.2 9.4 6l3.8 1.4-3.8 1.4L8 12.6 6.6 8.8 2.8 7.4 6.6 6Z" />
                        </svg>
                      </span>
                    ) : (
                      <PartnerAvatar agent={opt.agent} size="xs" fallbackLabel={opt.title.slice(0, 1)} />
                    )}
                    <span className="dispatch-list-copy">
                      <span className="dispatch-list-title">{opt.title}</span>
                      {opt.subtitle && <span className="dispatch-list-sub">{opt.subtitle}</span>}
                    </span>
                    <span className="dispatch-list-badge">{opt.badge}</span>
                  </button>
                ))
              : renderedDrawer.kind === "playbooks"
                ? renderedDrawer.playbooks.map((pb, idx) => {
                    const pbProj = pb.projectId ? projectsById.get(pb.projectId) : undefined;
                    return (
                      <button
                        key={pb.id}
                        ref={(el) => { rowRefs.current[idx] = el; }}
                        type="button"
                        role="option"
                        aria-selected={renderedDrawer.state === "open" && idx === playbookIdx}
                        className="dispatch-list-row"
                        onMouseMove={(e) => handleRowPointerMove(e, idx, "playbooks")}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => executePlaybook(pb, slashMatch?.trailing ?? "", false)}
                      >
                        <span className="dispatch-tool-icon" aria-hidden="true">/</span>
                        <span className="dispatch-list-copy">
                          <span className="dispatch-list-title">{pb.title}</span>
                          <span className="dispatch-list-sub" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                            {pbProj && (
                              <>
                                <span style={{ width: 6, height: 6, borderRadius: "50%", background: pbProj.color, flexShrink: 0 }} aria-hidden="true" />
                                <span>{pbProj.name} · </span>
                              </>
                            )}
                            <span>{pb.description || pb.promptTemplate?.slice(0, 64)}</span>
                          </span>
                        </span>
                        <span className="dispatch-list-badge">{playbookSlashLabel(pb)}</span>
                      </button>
                    );
                  })
                : renderedDrawer.localEntries.map((entry, idx) => {
                    const selected = renderedDrawer.state === "open" && idx === localIdx;
                    if (entry.kind === "app") {
                      const eng = entry.app.englishName || entry.app.alias || "";
                      const showEng = eng && eng.toLowerCase() !== entry.app.name.toLowerCase();
                      const subtitle = [showEng ? eng : "", entry.app.location ?? ""].filter(Boolean).join(" · ");
                      return (
                        <button
                          key={entry.id}
                          ref={(el) => { rowRefs.current[idx] = el; }}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          className="dispatch-list-row"
                          onMouseMove={(e) => handleRowPointerMove(e, idx, "local")}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => { void executeLocalEntry(entry, false); }}
                        >
                          <span className="dispatch-local-icon is-app" aria-hidden="true">
                            {entry.app.icon ? (
                              <img src={entry.app.icon} alt="" draggable={false} />
                            ) : (
                              <span>{entry.app.name.slice(0, 1).toUpperCase()}</span>
                            )}
                          </span>
                          <span className="dispatch-list-copy">
                            <span className="dispatch-list-title">{entry.app.name}</span>
                            {subtitle && <span className="dispatch-list-sub">{subtitle}</span>}
                          </span>
                          {selected && entry.strong ? (
                            <kbd className="dispatch-kbd" aria-hidden="true">↵</kbd>
                          ) : (
                            <span className="dispatch-list-badge">{tr("应用", "App")}</span>
                          )}
                        </button>
                      );
                    }
                    if (entry.kind === "system") {
                      return (
                        <button
                          key={entry.id}
                          ref={(el) => { rowRefs.current[idx] = el; }}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          className="dispatch-list-row"
                          onMouseMove={(e) => handleRowPointerMove(e, idx, "local")}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => { void executeLocalEntry(entry, false); }}
                        >
                          <span className="dispatch-local-icon is-system" aria-hidden="true">
                            {renderSystemActionIcon(entry.action.iconKind)}
                          </span>
                          <span className="dispatch-list-copy">
                            <span className="dispatch-list-title">{entry.action.title}</span>
                            <span className="dispatch-list-sub">{entry.action.subtitle}</span>
                          </span>
                          {selected && entry.strong ? (
                            <kbd className="dispatch-kbd" aria-hidden="true">↵</kbd>
                          ) : (
                            <span className="dispatch-list-badge">{entry.action.badge}</span>
                          )}
                        </button>
                      );
                    }
                    if (entry.kind === "file") {
                      const extLabel = entry.file.isDir
                        ? "DIR"
                        : (entry.file.ext ? entry.file.ext.slice(0, 4).toUpperCase() : "");
                      return (
                        <div
                          key={entry.id}
                          ref={(el) => { rowRefs.current[idx] = el; }}
                          role="option"
                          aria-selected={selected}
                          className="dispatch-list-row"
                          onMouseMove={(e) => handleRowPointerMove(e, idx, "local")}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => { void executeLocalEntry(entry, false); }}
                        >
                          <span className="dispatch-local-icon is-file" data-dir={entry.file.isDir || undefined} aria-hidden="true">
                            {entry.file.isDir ? (
                              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M2.2 4.5a1.2 1.2 0 0 1 1.2-1.2h3l1.4 1.4h4.8a1.2 1.2 0 0 1 1.2 1.2v5.8a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2Z" />
                              </svg>
                            ) : extLabel ? (
                              <span className="dispatch-file-ext-tag">{extLabel}</span>
                            ) : (
                              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M4 2.4h5.4L12.6 5.6v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" />
                                <path d="M9.4 2.4v3.2h3.2" />
                              </svg>
                            )}
                          </span>
                          <span className="dispatch-list-copy">
                            <span className="dispatch-list-title">{entry.file.name}</span>
                            <span className="dispatch-list-sub" title={entry.file.path}>
                              {entry.file.parentLabel}
                            </span>
                          </span>
                          <button
                            type="button"
                            className="dispatch-tool-pin-btn"
                            title={mac
                              ? tr("在访达中显示 (⌘↵)", "Reveal in Finder (⌘↵)")
                              : tr("在资源管理器中定位 (Ctrl+↵)", "Reveal in Explorer (Ctrl+↵)")}
                            onClick={(e) => {
                              e.stopPropagation();
                              void executeLocalEntry(entry, true);
                            }}
                          >
                            {mac ? tr("访达", "Finder") : tr("定位", "Reveal")}
                          </button>
                          <span className="dispatch-list-badge">
                            {entry.file.isDir ? tr("文件夹", "Folder") : (extLabel || tr("文件", "File"))}
                          </span>
                        </div>
                      );
                    }
                    if (entry.kind === "tool") {
                      const tool = entry.tool;
                      return (
                        <div
                          key={entry.id}
                          ref={(el) => { rowRefs.current[idx] = el; }}
                          role="option"
                          aria-selected={selected}
                          className="dispatch-list-row"
                          onMouseMove={(e) => handleRowPointerMove(e, idx, "local")}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => { void executeLocalEntry(entry, false); }}
                        >
                          <span className="dispatch-tool-icon" aria-hidden="true">
                            {tool.sourceKind === "agent_authored" ? "✦" : tool.sourceKind === "community_package" ? "◈" : "⌘"}
                          </span>
                          <span className="dispatch-list-copy">
                            <span className="dispatch-list-title">{tool.title}</span>
                            <span className="dispatch-list-sub">
                              {tool.description || tool.slug}
                            </span>
                          </span>
                          {toolSupportsA2UIPanel(tool) && (
                            <button
                              type="button"
                              className="dispatch-tool-pin-btn"
                              title={tr("弹出置顶独立窗 ({shortcut})", "Pop out pinned window ({shortcut})", { shortcut: mac ? "⌘↵" : "Ctrl+↵" })}
                              onClick={(e) => {
                                e.stopPropagation();
                                void popOutToolWindow(tool);
                              }}
                            >
                              {tr("独立窗", "Pop Out")}
                            </button>
                          )}
                          <span className="dispatch-list-badge">
                            {tool.sourceKind === "builtin"
                              ? tr("内置工具", "Built-in")
                              : tool.sourceKind === "agent_authored"
                                ? tr("自定义工具", "Custom")
                                : tr("小工具", "Micro-Tool")}
                          </span>
                        </div>
                      );
                    }
                    return (
                      <button
                        key={entry.id}
                        ref={(el) => { rowRefs.current[idx] = el; }}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className="dispatch-list-row is-ai-fallback"
                        onMouseMove={(e) => handleRowPointerMove(e, idx, "local")}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => { void executeLocalEntry(entry, false); }}
                      >
                        <PartnerAvatar
                          agent={displayAgent}
                          size="xs"
                          fallbackLabel={displayAgent?.name?.slice(0, 1) ?? "K"}
                        />
                        <span className="dispatch-list-copy">
                          <span className="dispatch-list-title">
                            {tr("交给伙伴处理「{query}」", 'Ask partner about "{query}"', { query: entry.query })}
                          </span>
                          <span className="dispatch-list-sub">
                            {displayAgent?.name ?? tr("自动指派", "Auto-assign")} · {mode === "task" ? tr("后台任务", "Background Task") : mode === "peek" ? tr("原地快答", "Quick Peek") : tr("立即对话", "Chat Now")}
                          </span>
                        </span>
                        <kbd className="dispatch-kbd" aria-hidden="true">
                          {selected || localIdx === -1 ? "↵" : "Tab"}
                        </kbd>
                      </button>
                    );
                  })}
          </div>
        </div>
      )}

      {showDestination && (
        <div className="dispatch-destination">
          {(taskRoute.projects.length > 0 || taskRoute.projectId) && (
            <select
              aria-label={tr("任务所属项目", "Task project")}
              disabled={busy}
              value={taskRoute.projectId}
              title={taskRoute.project?.name ?? tr("不归入项目", "No project")}
              onChange={(e) => {
                setDestination({ projectId: e.target.value });
                onDestinationChanged();
              }}
            >
              <option value="">{tr("不归入项目", "No project")}</option>
              {taskRoute.projectId && !taskRoute.project && (
                <option disabled value={taskRoute.projectId}>{tr("项目不可用", "Project unavailable")}</option>
              )}
              {taskRoute.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          )}
          {(taskRoute.matters.length > 0 || destination.taskId || overview?.activeOrgId) && (
            <select
              className="dispatch-destination-task"
              aria-label={tr("新建任务或继续最近任务", "New task or continue a recent task")}
              disabled={busy}
              value={destination.taskId ?? ""}
              title={taskRoute.matter ? tr("继续「{title}」，追加要求将排队执行", "Queue in {title}", { title: taskRoute.matter.task.title }) : tr("新任务", "New task")}
              onChange={(e) => {
                if (e.target.value==="__history__") {setSearchHistory(true);return;}
                setDestination({ projectId: taskRoute.projectId, taskId: e.target.value || undefined });
                onDestinationChanged();
              }}
            >
              <option value="">{tr("新任务", "New task")}</option>
              {destination.taskId && !taskRoute.matter && (
                <option disabled value={destination.taskId}>{tr("任务不可用", "Task unavailable")}</option>
              )}
              {!selectedTarget.agentId && !selectedTarget.channelId && !mentionedAgentId && !slashMatch && !quickPeek && !pendingPlaybookVars &&
                <option value="__history__">{tr("查找历史工作…","Search work history…")}</option>}
              <optgroup label={tr("继续最近任务", "Continue recent task")}>
                {taskRoute.matters.map((m) => (
                  <option key={m.task.id} value={m.task.id}>
                    {destination.taskId === m.task.id ? tr("继续 · {title}", "Continue · {title}", { title: m.task.title }) : m.task.title}
                  </option>
                ))}
              </optgroup>
            </select>
          )}
          {(activeAgents.length > 0 || selectedTarget.agentId) && (
            <select
              className="dispatch-destination-partner"
              aria-label={continuingTask ? tr("选择本次处理伙伴", "Choose partner for this instruction") : tr("选择负责伙伴", "Choose partner")}
              title={continuingTask ? tr("仅指定本次处理伙伴，不更换原负责人", "Only for this instruction. The task owner stays the same.") : tr("选择负责伙伴", "Choose partner")}
              disabled={busy}
              value={selectedTarget.agentId ?? ""}
              onChange={(e) => {
                const agent = activeAgents.find((a) => a.id === e.target.value);
                setSelectedTarget(agent ? { agentId: agent.id, label: agent.name } : {});
                onDestinationChanged();
              }}
            >
              <option value="">{selectedTarget.agentId
                ? tr("恢复自动指派", "Reset to auto-assign")
                : taskRoute.agent ? tr("默认 · {name}", "Default · {name}", { name: taskRoute.agent.name })
                : tr("自动指派", "Auto-assign")}</option>
              {selectedTarget.agentId && !selectedAgent && <option value={selectedTarget.agentId} disabled>{tr("伙伴不可用", "Unavailable partner")}</option>}
              {activeAgents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          )}
        </div>
      )}
      {routeError && <div className="dispatch-destination-error" role="alert">{routeError}</div>}
      {!isCleanScreenshotMode && !materialPicker && (
      <footer className="dispatch-footer launcher-status-bar">
        {quickPeek && !pendingPlaybookVars ? (
          <>
            <div className="dispatch-footer-left dispatch-peek-bar-actions">
              {isPeekStreaming ? (
                <>
                  <span className="dispatch-peek-status-label">
                    <span className="dispatch-peek-thinking-dot" aria-hidden="true" />
                    {tr("正在回答…", "Answering...")}
                  </span>
                  <button
                    type="button"
                    className="dispatch-peek-ghost-btn is-danger"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={abortQuickPeekStream}
                  >
                    {tr("停止", "Stop")}
                  </button>
                </>
              ) : (
                <>
                  {quickPeek.status === "done" && (
                    <>
                      <button
                        type="button"
                        className="dispatch-peek-ghost-btn"
                        data-done={quickPeek.copied || undefined}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          void invoke("copy_text", { text: quickPeek.output })
                            .then(() => setQuickPeek((prev) => (prev ? { ...prev, copied: true } : prev)))
                            .catch(() => {});
                        }}
                      >
                        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          {quickPeek.copied ? (
                            <path d="M3.5 8.5 6.5 11.5 12.5 5" />
                          ) : (
                            <>
                              <rect x="5.2" y="5.2" width="7.8" height="8.2" rx="1.6" />
                              <path d="M10.5 5.2V3.8A1.4 1.4 0 0 0 9.1 2.4H4.2A1.4 1.4 0 0 0 2.8 3.8v5.4a1.4 1.4 0 0 0 1.4 1.4h1" />
                            </>
                          )}
                        </svg>
                        <span>{quickPeek.copied ? tr("已复制", "Copied") : tr("复制", "Copy")}</span>
                      </button>
                      <button
                        type="button"
                        className="dispatch-peek-ghost-btn"
                        onMouseDown={(e) => e.preventDefault()}
                        disabled={busy || !!routeError}
                        onClick={() => { void handleDispatchPeekAsTask(); }}
                      >
                        <span>{continuingTask ? tr("追加到原任务", "Queue in this task") : tr("转后台任务", "Send to Task")}</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="dispatch-peek-ghost-btn"
                    title={tr("返回 (Esc)", "Back (Esc)")}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setQuickPeek(null);
                      requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
                    }}
                  >
                    {tr("返回", "Back")}
                  </button>
                </>
              )}
            </div>
            <div className="dispatch-footer-right">
              {feedback && (
                <span className="dispatch-feedback" data-tone={feedback.tone} role="status" title={feedback.text}>
                  {feedback.text}
                </span>
              )}
              {quickPeek.status === "done" && (
                <button
                  type="button"
                  className="dispatch-desk-btn is-peek-continue"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => { void handleContinuePeekInDesk(); }}
                >
                  <span>{tr("继续深聊", "Continue in Chat")}</span>
                  <kbd className="dispatch-kbd" aria-hidden="true">{mac ? "⌘↵" : "Ctrl↵"}</kbd>
                </button>
              )}
            </div>
          </>
        ) : (
        <>
        <div className="dispatch-footer-left">
          <div
            className="dispatch-mode-tabs"
            role="tablist"
            title={tr("按 Tab 切换模式", "Press Tab to switch mode")}
            aria-label={tr("派发方式（按 Tab 切换）", "Dispatch mode (Tab to switch)")}
            onMouseDown={(e) => e.preventDefault()}
          >
            <span className="dispatch-mode-thumb" data-mode={effectiveMode} aria-hidden="true" />
            <button
              type="button"
              role="tab"
              aria-selected={taskMode}
              className="dispatch-mode-tab"
              onClick={() => chooseMode("task")}
            >
              {tr("后台任务", "Task")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveMode === "peek"}
              className="dispatch-mode-tab"
              onClick={() => chooseMode("peek")}
            >
              {tr("原地快答", "Quick Peek")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={effectiveMode === "chat"}
              className="dispatch-mode-tab"
              onClick={() => chooseMode("chat")}
            >
              {tr("立即对话", "Chat")}
            </button>
          </div>
          {feedback && (feedback.permissionKind || detectSystemPermissionFromMessage(feedback.text)) ? (
            <PermissionPromptBanner
              variant="compact"
              kind={(feedback.permissionKind ?? detectSystemPermissionFromMessage(feedback.text))!}
              onDismiss={() => {
                setFeedback(null);
                voice.clearError();
              }}
            />
          ) : feedback ? (
            <span key={feedback.text} className="dispatch-feedback" data-tone={feedback.tone} role="status">
              <span className="dispatch-feedback-dot" aria-hidden="true" />
              {feedback.text}
            </span>
          ) : null}
        </div>

        <div className="dispatch-footer-right">
          {overview && overview.agents.length === 0 && (
            <button
              type="button"
              className="dispatch-live-pill"
              data-urgent="true"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => { void openDesk({ section: "chat" }); }}
            >
              <span>{tr("尚未创建伙伴 · 点击前往引导 →", "No partners yet · Start setup →")}</span>
            </button>
          )}
          {(overview?.organizations?.length ?? 0) > 1 && (() => {
            const activeOrg = overview?.organizations?.find((o) => o.id === overview?.activeOrgId) ?? overview?.organizations?.[0];
            return activeOrg ? (
              <button
                type="button"
                className="dispatch-peek-ghost-btn"
                title={tr("当前工作区「{name}」（点击切换）", "Current workspace · {name} (click to switch)", { name: activeOrg.name })}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { void handleCycleOrganization(); }}
              >
                <span>{activeOrg.name}</span>
              </button>
            ) : null;
          })()}
          {(activeRuns > 0 || pendingApprovals > 0) && (
            <button
              type="button"
              className="dispatch-live-pill"
              data-urgent={pendingApprovals > 0 || undefined}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                void openDesk({ section: pendingApprovals > 0 ? "inbox" : "tasks" });
              }}
            >
              <span className="dispatch-live-dot" aria-hidden="true" />
              <span>
                {pendingApprovals > 0 ? tr("{count} 待批", "{count} pending", { count: pendingApprovals }) : ""}
                {pendingApprovals > 0 && activeRuns > 0 ? " · " : ""}
                {activeRuns > 0 ? tr("{count} 运行中", "{count} running", { count: activeRuns }) : ""}
              </span>
            </button>
          )}
          <button
            type="button"
            className="dispatch-desk-btn"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => { void openDesk({ section: "chat" }); }}
          >
            <span>{tr("指挥台", "Workspace")}</span>
            <kbd className="dispatch-kbd" aria-hidden="true">{mac ? "⌘↵" : "Ctrl↵"}</kbd>
          </button>
        </div>
        </>
        )}
      </footer>
      )}
    </main>
  );
}
