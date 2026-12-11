import {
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
import type {
  AgentProfile, ApprovalRequest, Channel, Organization, QuickAction, RuntimeProviderRecord, ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import {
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
import { getClipboardImage } from "../shared/clipboard-image";
import {
  inspectClipboardPreview,
  type ClipboardPreview,
  type ClipboardQuickSuggestion,
} from "../shared/quick-tools";
import { findBuiltinTool } from "../../packages/agent/builtin-tools.ts";
import { openPinnedToolWindow, toolSupportsA2UIPanel } from "../shared/tool-launcher";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { useVoiceDictation } from "../shared/useVoiceDictation";
import { PermissionPromptBanner } from "../shared/PermissionPromptBanner";
import {
  detectSystemPermissionFromMessage,
  type SystemPermissionKind,
} from "../shared/system-permissions";
import { PartnerAvatar } from "./PartnerAvatar";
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
  name: string;
  mime: string;
  size: number;
  base64: string;
  isImage: boolean;
  textExcerpt?: string;
  truncated?: boolean;
  previewUrl?: string;
  source: "screenshot" | "paste" | "drop";
}

interface DroppedFilePayload {
  name: string;
  mime: string;
  size: number;
  base64: string;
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
  savedNote?: boolean;
}

const LAUNCHER_PEEK_TWEAK_CHIPS = ["更精简", "展开细节", "转成清单", "翻译成英文"] as const;

interface QuickChipSpec {
  id: string;
  label: string;
  actionId: string;
  kind: "peek" | "save_note" | "tool_qr_decode";
}

type DrawerKind = "partners" | "playbooks" | "tools";

interface DrawerSnapshot {
  kind: DrawerKind;
  mentions: MentionOption[];
  playbooks: QuickAction[];
  tools: ToolRegistryRecord[];
  state: "open" | "closing";
}

interface HighlightMetrics {
  top: number;
  height: number;
  visible: boolean;
  animate: boolean;
}

const MAX_ATTACHMENTS = 6;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const COMPACT_HEIGHT = 110;
const SINGLE_IMAGE_EXTRA_HEIGHT = 40;
const MULTI_FILES_EXTRA_HEIGHT = 76;
const PLAYBOOK_VARS_EXTRA_HEIGHT = 188;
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
  const buf = await file.arrayBuffer();
  const base64 = toBase64(buf);
  const mime = file.type || (/\.(png|jpe?g|gif|webp)$/i.test(file.name) ? "image/png" : "application/octet-stream");
  const isImage = /^image\/(png|jpeg|gif|webp)$/i.test(mime);
  let textExcerpt: string | undefined;
  let truncated = false;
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
  return {
    id: crypto.randomUUID(),
    name: file.name || (isImage ? "image.png" : "file"),
    mime,
    size: buf.byteLength,
    base64,
    isImage,
    textExcerpt,
    truncated,
    previewUrl: isImage ? `data:${mime};base64,${base64}` : undefined,
    source,
  };
}

function droppedToAttachment(item: DroppedFilePayload): LauncherAttachment {
  return {
    id: crypto.randomUUID(),
    name: item.name,
    mime: item.mime,
    size: item.size,
    base64: item.base64,
    isImage: item.isImage,
    textExcerpt: item.textExcerpt,
    truncated: item.truncated,
    previewUrl: item.isImage ? `data:${item.mime};base64,${item.base64}` : undefined,
    source: "drop",
  };
}

export function Launcher() {
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<LauncherAttachment[]>([]);
  const [mode, setMode] = useState<DispatchMode>("task");
  const [overview, setOverview] = useState<DispatchOverview | null>(null);
  const [selectedTarget, setSelectedTarget] = useState<{ agentId?: string; channelId?: string; label?: string }>({});
  const [manualPickerOpen, setManualPickerOpen] = useState(false);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [playbookIdx, setPlaybookIdx] = useState(0);
  const [toolIdx, setToolIdx] = useState(-1);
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
  const [dismissedClipboardSeq, setDismissedClipboardSeq] = useState<number | null>(null);
  const [instantCopied, setInstantCopied] = useState(false);
  const [footerRevealedByTab, setFooterRevealedByTab] = useState(false);
  const [resumeSyncNonce, setResumeSyncNonce] = useState(0);
  const [pendingPlaybookVars, setPendingPlaybookVars] = useState<{
    playbook: QuickAction;
    vars: string[];
    values: Record<string, string>;
    trailingBody: string;
  } | null>(null);

  const [renderedDrawer, setRenderedDrawer] = useState<DrawerSnapshot | null>(null);
  const [highlight, setHighlight] = useState<HighlightMetrics>({ top: 0, height: 0, visible: false, animate: false });

  const mainRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const peekBodyRef = useRef<HTMLDivElement>(null);
  const peekInnerRef = useRef<HTMLDivElement>(null);
  const prevPeekOpenRef = useRef(false);
  const textRef = useRef(text);
  textRef.current = text;
  const activeStreamIdRef = useRef<string | null>(null);
  const rowRefs = useRef<(HTMLElement | null)[]>([]);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const keyboardNavRef = useRef(false);
  const prevHighlightDrawerKindRef = useRef<DrawerKind | null>(null);
  const lastTargetHeightRef = useRef<number | null>(null);
  const animateResizeReadyRef = useRef(false);
  const launcherIme = useImeCompositionGuard();
  const mac = navigator.platform.startsWith("Mac");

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

  const refreshOverview = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const next = await invoke<DispatchOverview>("agent_workspace_rpc", {
        method: "channel_workspace_bundle",
        args: {},
      });
      setOverview(next);
    } catch { /* non-fatal */ }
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
          if (!paths.length) return;
          void invoke<DroppedFilePayload[]>("read_dropped_files", { paths })
            .then((loaded) => {
              if (!active || !Array.isArray(loaded) || loaded.length === 0) return;
              const items = loaded.map(droppedToAttachment);
              setAttachments((prev) => [...prev, ...items].slice(0, MAX_ATTACHMENTS));
              setFeedback(null);
              requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
            })
            .catch((err: unknown) => {
              if (!active) return;
              setFeedback({ tone: "error", text: typeof err === "string" ? err : "无法读取拖入的文件。" });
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
        size: Math.floor((shot.base64.length * 3) / 4),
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
          setAttachments([shotToAttachment(shot)]);
          setFooterRevealedByTab(false);
          setQuickPeek(null);
          setFeedback(null);
          requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
        })
        .catch(() => {});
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
      setAttachments([]);
      setRenderedDrawer(null);
      setSelectedTarget({});
      setManualPickerOpen(false);
      setPendingPlaybookVars(null);
      setQuickPeek(null);
      setFooterRevealedByTab(false);
      setDragActive(false);
      setMentionIdx(0);
      setPlaybookIdx(0);
      setToolIdx(-1);
      setFeedback(null);
      setInstantCopied(false);
      setBusy(false);
      void refreshOverview();
      void invoke<ClipboardPreview>("launcher_clipboard_preview")
        .then((preview) => {
          if (mounted) setClipboardPreview(preview ?? null);
        })
        .catch(() => {
          if (mounted) setClipboardPreview(null);
        });
      consumePendingScreenshot();
      requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    };
    let overviewTimer: number | null = null;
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
    void Promise.all([
      listen("panel-opened", resetBar).then(keep),
      listen("panel-resumed", () => {
        if (!mounted) return;
        animateResizeReadyRef.current = false;
        lastTargetHeightRef.current = null;
        setResumeSyncNonce((n) => n + 1);
        void refreshOverview();
        requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
      }).then(keep),
      listen<{ name: string; mimeType: string; base64: string }>("launcher-screenshot-captured", ({ payload }) => {
        if (!mounted || !payload?.base64) return;
        void invoke("take_pending_screenshot").catch(() => {});
        abortQuickPeekStream();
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
            ? { ...prev, ...agentPatch, status: "streaming", output: payload.text!, copied: false, savedNote: false }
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
            ? { ...prev, ...agentPatch, status: "done", output: payload.text!.trim() || prev.output || "未生成可用内容。" }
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
            ? { ...prev, ...agentPatch, status: "error", output: payload.error || "快答失败，请重试。" }
            : prev));
        }
      }).then(keep),
    ]).then(() => {
      if (mounted) {
        void refreshOverview();
        consumePendingScreenshot();
        inputRef.current?.focus({ preventScroll: true });
      }
    }).catch(() => {});
    return () => {
      mounted = false;
      if (overviewTimer !== null) {
        window.clearTimeout(overviewTimer);
        overviewTimer = null;
      }
      abortQuickPeekStream();
      listeners.forEach((fn) => fn());
    };
  }, [abortQuickPeekStream, refreshOverview]);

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

  const displayAgent = selectedAgent ?? defaultAgent;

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
            badge: p ? (p.preset?.toUpperCase() ?? "CLI") : "未绑定",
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
        title: "自动指派伙伴",
        subtitle: "由系统按任务内容匹配最合适的负责人",
        badge: "AUTO",
      });
    }
    return results;
  }, [activeAgents, manualPickerOpen, mentionQuery, overview, providersById, selectedTarget.agentId]);

  const pickerOpen = (mentionQuery !== null || manualPickerOpen) && mentionOptions.length > 0;

  // Match /Playbooks when user types leading "/"
  const slashMatch = useMemo(() => {
    if (pickerOpen || pendingPlaybookVars) return null;
    const m = text.match(/^\/([^\s]*)(?:\s+([\s\S]*))?$/u);
    if (!m) return null;
    return { query: m[1] ?? "", trailing: (m[2] ?? "").trim() };
  }, [pickerOpen, pendingPlaybookVars, text]);

  const playbookMatches = useMemo<QuickAction[]>(() => {
    if (!slashMatch) return [];
    const candidates = (overview?.quickActions ?? []).filter(
      (qa) => qa.kind === "agent_prompt" && qa.showInLauncher !== false && Boolean(qa.promptTemplate?.trim()),
    );
    return candidates
      .map((pb) => ({ pb, rank: matchPlaybookQuery(pb, slashMatch.query) }))
      .filter((item) => item.rank < Infinity)
      .sort((a, b) => a.rank - b.rank || a.pb.sortOrder - b.pb.sortOrder)
      .slice(0, 6)
      .map((item) => item.pb);
  }, [overview?.quickActions, slashMatch]);

  const playbooksDrawerOpen = Boolean(slashMatch && playbookMatches.length > 0 && !slashMatch.trailing);

  // Match Dual-Use Micro-Tools when user types a short tool keyword
  const toolMatches = useMemo<ToolRegistryRecord[]>(() => {
    if (pickerOpen || playbooksDrawerOpen || pendingPlaybookVars || quickPeek || selectedTarget.agentId || selectedTarget.channelId || attachments.length > 0) {
      return [];
    }
    const q = text.trim().toLowerCase();
    if (!q || q.startsWith("@") || q.startsWith("/") || q.length > 36) return [];
    const candidates = (overview?.tools ?? []).filter((tool) => tool.enabled && tool.showInLauncher);
    const scored: { tool: ToolRegistryRecord; rank: number }[] = [];
    for (const tool of candidates) {
      const title = tool.title.toLowerCase();
      const slug = tool.slug.toLowerCase();
      const id = tool.id.toLowerCase();
      const desc = tool.description.toLowerCase();
      const keywords = (findBuiltinTool(tool.id)?.keywords ?? []).map((k) => k.toLowerCase());
      let rank = Infinity;
      if (title === q || slug === q || keywords.includes(q)) rank = 0;
      else if (title.startsWith(q) || slug.startsWith(q) || keywords.some((k) => k.startsWith(q))) rank = 1;
      else if (title.includes(q) || slug.includes(q) || id.includes(q) || keywords.some((k) => k.includes(q))) rank = 2;
      else if (q.length >= 2 && desc.includes(q)) rank = 3;
      if (rank < Infinity) scored.push({ tool, rank });
    }
    scored.sort((a, b) => a.rank - b.rank || (b.tool.humanRunCount + b.tool.agentRunCount) - (a.tool.humanRunCount + a.tool.agentRunCount));
    return scored.slice(0, 4).map((item) => item.tool);
  }, [pickerOpen, playbooksDrawerOpen, pendingPlaybookVars, quickPeek, selectedTarget.agentId, selectedTarget.channelId, attachments.length, text, overview?.tools]);

  const toolsStripOpen = !pickerOpen && !playbooksDrawerOpen && toolMatches.length > 0;

  const enabledBuiltinIds = useMemo(() => new Set(
    (overview?.tools ?? [])
      .filter((t) => t.enabled && t.sourceKind === "builtin")
      .map((t) => t.id),
  ), [overview?.tools]);

  // 0-Token Instant Local Layer: instant math / timestamp / color / JSON / URL on typed input OR clipboard preview when empty
  const instantLocalResult = useMemo<{ source: "typed" | "clipboard"; rawText: string; item: ClipboardQuickSuggestion } | null>(() => {
    if (pickerOpen || playbooksDrawerOpen || pendingPlaybookVars || quickPeek || attachments.length > 0) {
      return null;
    }
    const matchesInstant = (hit: ClipboardQuickSuggestion | null): hit is ClipboardQuickSuggestion => {
      if (!hit) return false;
      if ((hit.kind === "math" || hit.kind === "timestamp" || hit.kind === "color" || hit.kind === "json") && hit.copyText) {
        return true;
      }
      if (hit.kind === "url" && enabledBuiltinIds.has("keyline.qr-code")) {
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
    enabledBuiltinIds,
    pendingPlaybookVars,
    pickerOpen,
    playbooksDrawerOpen,
    quickPeek,
    text,
  ]);

  const handleCopyInstantResult = useCallback(async () => {
    const copyText = instantLocalResult?.item.copyText;
    if (!copyText) return;
    try {
      await invoke("copy_text", { text: copyText });
    } catch {
      try { await navigator.clipboard.writeText(copyText); } catch { /* ignore */ }
    }
    setInstantCopied(true);
    setFeedback({ tone: "ok", text: `已复制：${copyText.slice(0, 48)}` });
    window.setTimeout(() => setInstantCopied(false), 1400);
  }, [instantLocalResult]);

  // Zero-typing chips for screenshot / image / dropped files
  const attachmentChips = useMemo<QuickChipSpec[]>(() => {
    if (attachments.length === 0 || quickPeek || pendingPlaybookVars) return [];
    const hasOnlyImages = attachments.every((a) => a.isImage);
    if (hasOnlyImages) {
      return [
        ...(enabledBuiltinIds.has("keyline.qr-code")
          ? [{ id: "qr-decode", label: "识别二维码", actionId: "qr_decode", kind: "tool_qr_decode" as const }]
          : []),
        { id: "ocr", label: "提取文字", actionId: "ocr_image", kind: "peek" },
        { id: "translate-img", label: "翻译图文", actionId: "translate_image", kind: "peek" },
        { id: "explain-img", label: "解释界面", actionId: "explain_image", kind: "peek" },
        { id: "save-note", label: "存入笔记", actionId: "save_note", kind: "save_note" },
      ];
    }
    return [
      { id: "sum-file", label: "总结文件", actionId: "summarize_file", kind: "peek" },
      { id: "explain-file", label: "解释问题", actionId: "explain_error", kind: "peek" },
      { id: "save-note", label: "存入笔记", actionId: "save_note", kind: "save_note" },
    ];
  }, [attachments, enabledBuiltinIds, pendingPlaybookVars, quickPeek]);

  useEffect(() => {
    setMentionIdx(0);
    keyboardNavRef.current = false;
  }, [mentionQuery, manualPickerOpen]);

  useEffect(() => {
    setPlaybookIdx(0);
    keyboardNavRef.current = false;
  }, [slashMatch?.query, playbooksDrawerOpen]);

  useEffect(() => {
    setToolIdx(-1);
    keyboardNavRef.current = false;
  }, [text, toolsStripOpen]);

  // Keep drawer mounted with fade-out during animated native window collapse
  useEffect(() => {
    if (pickerOpen) {
      setRenderedDrawer({ kind: "partners", mentions: mentionOptions, playbooks: [], tools: [], state: "open" });
      return;
    }
    if (playbooksDrawerOpen) {
      setRenderedDrawer({ kind: "playbooks", mentions: [], playbooks: playbookMatches, tools: [], state: "open" });
      return;
    }
    if (toolsStripOpen) {
      setRenderedDrawer({ kind: "tools", mentions: [], playbooks: [], tools: toolMatches, state: "open" });
      return;
    }
    setRenderedDrawer((prev) => (prev ? { ...prev, state: "closing" } : null));
    const timer = window.setTimeout(() => {
      setRenderedDrawer((prev) => (prev?.state === "closing" ? null : prev));
    }, DRAWER_CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [mentionOptions, pickerOpen, playbookMatches, playbooksDrawerOpen, toolMatches, toolsStripOpen]);

  // Animate native macOS window height smoothly on expand/collapse
  const singleImageAttachment = attachments.length === 1 && attachments[0]!.isImage ? attachments[0]! : null;
  const isCleanScreenshotMode = Boolean(
    singleImageAttachment
    && singleImageAttachment.source === "screenshot"
    && !text.trim()
    && !quickPeek
    && !renderedDrawer
    && !pendingPlaybookVars
    && !feedback
    && !footerRevealedByTab
    && !manualPickerOpen
    && !selectedTarget.label,
  );
  // Measure live Quick Peek reading content height so the window hugs short & long answers seamlessly
  useLayoutEffect(() => {
    if (!quickPeek) {
      setPeekContentHeight(0);
      return;
    }
    const el = peekInnerRef.current;
    if (!el) return;
    const measure = () => {
      setPeekContentHeight(Math.ceil(el.getBoundingClientRect().height));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [quickPeek?.streamId, quickPeek?.status, quickPeek?.output.length]);

  useEffect(() => {
    if (!isTauri()) return;
    const attachExtra = attachments.length === 0 || isCleanScreenshotMode
      ? 0
      : singleImageAttachment
        ? (quickPeek ? 36 : SINGLE_IMAGE_EXTRA_HEIGHT)
        : (quickPeek ? 40 : MULTI_FILES_EXTRA_HEIGHT);
    const instantExtra = instantLocalResult ? 44 : 0;
    const baseHeight = COMPACT_HEIGHT + attachExtra + instantExtra;
    let targetHeight = baseHeight;
    if (pendingPlaybookVars) {
      targetHeight = Math.min(
        MAX_EXPANDED_HEIGHT,
        baseHeight + Math.max(PLAYBOOK_VARS_EXTRA_HEIGHT, 96 + pendingPlaybookVars.vars.length * 58),
      );
    } else if (quickPeek) {
      const desiredPeek = Math.max(76, Math.min(340, peekContentHeight > 0 ? peekContentHeight + 28 : 84));
      targetHeight = Math.min(MAX_EXPANDED_HEIGHT, baseHeight + desiredPeek);
    } else if (pickerOpen) {
      targetHeight = Math.min(MAX_EXPANDED_HEIGHT, baseHeight + 36 + mentionOptions.length * 46);
    } else if (playbooksDrawerOpen) {
      targetHeight = Math.min(MAX_EXPANDED_HEIGHT, baseHeight + 36 + playbookMatches.length * 46);
    } else if (toolsStripOpen) {
      targetHeight = Math.min(MAX_EXPANDED_HEIGHT, baseHeight + 36 + toolMatches.length * 46);
    }
    const peekToggled = Boolean(quickPeek) !== prevPeekOpenRef.current;
    prevPeekOpenRef.current = Boolean(quickPeek);
    const shouldAnimate = animateResizeReadyRef.current
      && lastTargetHeightRef.current !== null
      && lastTargetHeightRef.current !== targetHeight
      && (!quickPeek || peekToggled);
    const applyHeight = (nextHeight: number, animate: boolean) => {
      lastTargetHeightRef.current = nextHeight;
      animateResizeReadyRef.current = true;
      const width = Math.max(540, Math.min(820, window.innerWidth || 640));
      void invoke("resize_launcher", { width, height: nextHeight, animate }).catch(() => {});
    };
    const frame = requestAnimationFrame(() => {
      let resolvedHeight = targetHeight;
      const isCompactLayout = !quickPeek && !pendingPlaybookVars && !pickerOpen && !playbooksDrawerOpen && !toolsStripOpen;
      if (isCompactLayout && mainRef.current) {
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
    feedback,
    instantLocalResult,
    isCleanScreenshotMode,
    mentionOptions.length,
    peekContentHeight,
    pendingPlaybookVars,
    pickerOpen,
    playbookMatches.length,
    playbooksDrawerOpen,
    quickPeek,
    resumeSyncNonce,
    singleImageAttachment,
    toolMatches.length,
    toolsStripOpen,
  ]);

  // Measure active row for single smooth sliding highlight indicator
  const activeDrawerKind = renderedDrawer?.state === "open" ? renderedDrawer.kind : null;
  const activeHighlightIdx = activeDrawerKind === "partners"
    ? mentionIdx
    : activeDrawerKind === "playbooks"
      ? playbookIdx
      : activeDrawerKind === "tools"
        ? toolIdx
        : -1;
  const activeItemCount = activeDrawerKind === "partners"
    ? (renderedDrawer?.mentions.length ?? 0)
    : activeDrawerKind === "playbooks"
      ? (renderedDrawer?.playbooks.length ?? 0)
      : activeDrawerKind === "tools"
        ? (renderedDrawer?.tools.length ?? 0)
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
    setHighlight((prev) => ({
      top: nextTop,
      height: nextHeight,
      visible: true,
      animate: sameDrawer && prev.visible,
    }));
    if (keyboardNavRef.current) {
      el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [activeDrawerKind, activeHighlightIdx, activeItemCount, renderedDrawer?.mentions, renderedDrawer?.playbooks, renderedDrawer?.tools]);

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
        setToolIdx((current) => (current === idx ? current : idx));
      }
    },
    [],
  );

  const openDesk = useCallback(async (target: Record<string, unknown> = {}) => {
    abortQuickPeekStream();
    try {
      await invoke("agent_workspace_open", { target });
    } catch (failure) {
      setFeedback({ tone: "error", text: typeof failure === "string" ? failure : "无法打开指挥台。" });
    }
  }, [abortQuickPeekStream]);

  const dismiss = useCallback(() => {
    abortQuickPeekStream();
    if (voiceRef.current.listening) {
      voiceRef.current.stop();
    }
    void invoke("dismiss_launcher").catch(() => {});
  }, [abortQuickPeekStream]);

  const handleOpenInstantTool = useCallback(async () => {
    if (!instantLocalResult) return;
    const { item, rawText } = instantLocalResult;
    try {
      if (item.kind === "json" && enabledBuiltinIds.has("keyline.json-viewer")) {
        await openPinnedToolWindow({
          toolId: "keyline.json-viewer",
          initialInput: { text: rawText || item.copyText || "" },
        });
        setText("");
        dismiss();
      } else if (item.kind === "url" && enabledBuiltinIds.has("keyline.qr-code")) {
        await openPinnedToolWindow({
          toolId: "keyline.qr-code",
          initialInput: { mode: "generate", text: rawText.trim() },
        });
        setText("");
        dismiss();
      }
    } catch {
      setFeedback({ tone: "error", text: "无法打开微工具窗口。" });
    }
  }, [dismiss, enabledBuiltinIds, instantLocalResult]);

  const launchToolInCenter = useCallback(async (tool: ToolRegistryRecord) => {
    try {
      if (toolSupportsA2UIPanel(tool)) {
        await openPinnedToolWindow({ toolId: tool.id, title: tool.title });
        dismiss();
        return;
      }
      await openDesk({ toolId: tool.id });
      dismiss();
    } catch (failure) {
      setFeedback({ tone: "error", text: typeof failure === "string" ? failure : "无法打开微工具。" });
    }
  }, [dismiss, openDesk]);

  const popOutToolWindow = useCallback(async (tool: ToolRegistryRecord) => {
    try {
      if (!toolSupportsA2UIPanel(tool)) {
        await launchToolInCenter(tool);
        return;
      }
      await openPinnedToolWindow({ toolId: tool.id, title: tool.title });
      dismiss();
    } catch (failure) {
      setFeedback({ tone: "error", text: typeof failure === "string" ? failure : "无法打开独立工具窗口。" });
    }
  }, [dismiss, launchToolInCenter]);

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
    if (leading && overview) {
      const token = leading[1];
      const matchedAgent = resolveMentionToken(overview.agents, token);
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
      label = defaultAgent?.name ?? "伙伴";
    }
    return { body, agentId, channelId, label: label ?? "伙伴", explicit };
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
      .filter((a) => a.isImage)
      .slice(0, 4)
      .map((a) => ({ name: a.name, mime: a.mime, base64: a.base64 }));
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
                text: prevPeek.prompt || "请处理附带内容。",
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
            status: "done",
            output: res?.result?.trim() || prev.output || "未生成可用内容。",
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
              : "快答失败，请检查伙伴绑定的本地 CLI / ACP 执行引擎是否已安装并完成登录。",
          }
        : prev));
    }
  }, [abortQuickPeekStream, attachments, quickPeek]);

  const saveContentToNote = useCallback(async (opts: { title?: string; text: string; image?: LauncherAttachment }) => {
    try {
      await invoke("quick_save_note", {
        title: opts.title ?? null,
        text: opts.text,
        tags: ["Keyline"],
        image: opts.image
          ? { name: opts.image.name, mime: opts.image.mime, base64: opts.image.base64 }
          : null,
      });
      setFeedback({ tone: "ok", text: "已存入「笔记」" });
      return true;
    } catch (failure) {
      setFeedback({ tone: "error", text: typeof failure === "string" ? failure : "存入笔记失败。" });
      return false;
    }
  }, []);

  const triggerAttachmentChip = useCallback(async (chip: QuickChipSpec) => {
    if (busy || attachments.length === 0) return;
    if (chip.kind === "tool_qr_decode") {
      const firstImg = attachments.find((a) => a.isImage);
      if (!firstImg) return;
      try {
        await openPinnedToolWindow({
          toolId: "keyline.qr-code",
          initialInput: {
            mode: "decode",
            imageBase64: firstImg.base64,
            imageMime: firstImg.mime || "image/png",
            imageName: firstImg.name || "截图.png",
          },
        });
        setText("");
        setAttachments([]);
        dismiss();
      } catch {
        setFeedback({ tone: "error", text: "无法打开二维码识别窗口。" });
      }
      return;
    }
    if (chip.kind === "save_note") {
      const firstImg = attachments.find((a) => a.isImage);
      const fileSummary = attachments
        .filter((a) => !a.isImage)
        .map((f) => (f.textExcerpt ? `## ${f.name}\n\n${f.textExcerpt}` : `文件：${f.name}`))
        .join("\n\n");
      const noteText = [text.trim(), fileSummary].filter(Boolean).join("\n\n")
        || (firstImg ? `截图记录：${firstImg.name}` : "快捷记录");
      const ok = await saveContentToNote({
        title: text.trim().slice(0, 48) || firstImg?.name || attachments[0]?.name,
        text: noteText,
        image: firstImg,
      });
      if (ok) {
        setText("");
        setAttachments([]);
        window.setTimeout(() => dismiss(), 700);
      }
      return;
    }
    await runQuickPeek({
      title: chip.label,
      actionId: chip.actionId,
      prompt: text.trim(),
    });
  }, [attachments, busy, dismiss, runQuickPeek, saveContentToNote, text]);

  const dispatchPayload = useCallback(async (opts: {
    body: string;
    targetMode: DispatchMode;
    agentId?: string;
    channelId?: string;
    label: string;
    explicit: boolean;
    forceOpenDesk: boolean;
  }) => {
    if ((opts.targetMode === "peek" || quickPeek) && !opts.forceOpenDesk) {
      const isFollowUp = Boolean(quickPeek && quickPeek.status === "done" && opts.body);
      await runQuickPeek({
        title: isFollowUp ? quickPeek!.title : "原地快答",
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
      const encodedAttachments = attachments.map((att) => ({
        name: att.name,
        mime: att.mime,
        base64: att.base64,
      }));

      if (opts.targetMode === "chat" || (opts.forceOpenDesk && opts.targetMode !== "task")) {
        await openDesk({
          section: "chat",
          ...(opts.agentId ? { agentId: opts.agentId } : {}),
          ...(opts.channelId ? { channelId: opts.channelId } : {}),
          draftText: opts.body,
          sendImmediately: true,
          ...(encodedAttachments.length > 0
            ? {
                attachments: encodedAttachments.map((att, idx) => ({
                  id: `dispatch-${Date.now()}-${idx}`,
                  name: att.name,
                  type: att.mime,
                  base64: att.base64,
                })),
              }
            : {}),
        });
        return;
      }

      const created = await invoke<{ task: { id: string }; ownerAgentId: string }>("agent_workspace_rpc", {
        method: "matter_create",
        args: {
          requestId: crypto.randomUUID(),
          title: opts.body.slice(0, 48) || (attachments[0] ? `处理：${attachments[0].name}` : "快捷任务"),
          text: opts.body || "请处理附带的文件或图片内容并交付结论。",
          ...(opts.channelId ? { channelId: opts.channelId } : {}),
          ...(opts.explicit && opts.agentId ? { ownerAgentId: opts.agentId } : {}),
          ...(encodedAttachments.length > 0 ? { attachments: encodedAttachments } : {}),
        },
      });
      if (opts.forceOpenDesk) {
        await openDesk({ section: "tasks", taskId: created.task.id });
        return;
      }
      const assignedName = overview?.agents.find((a) => a.id === created.ownerAgentId)?.name ?? opts.label;
      setFeedback({
        tone: "ok",
        text: opts.explicit
          ? `已交由「${assignedName}」执行`
          : `已自动指派「${assignedName}」执行`,
      });
      setText("");
      setAttachments([]);
      window.setTimeout(() => {
        dismiss();
      }, 650);
    } catch (failure) {
      setFeedback({ tone: "error", text: typeof failure === "string" ? failure : "派发失败，请重试。" });
    } finally {
      setBusy(false);
    }
  }, [attachments, dismiss, openDesk, overview?.agents, quickPeek, runQuickPeek]);

  const executePlaybook = useCallback((playbook: QuickAction, trailingBody = "", forceOpenDesk = false) => {
    const template = playbook.promptTemplate ?? "";
    const vars = extractPlaybookVariables(template);
    const trimmed = trailingBody.trim();
    if (vars.length > 1 || (vars.length === 1 && !trimmed)) {
      const init: Record<string, string> = {};
      if (vars.length === 1 && trimmed) init[vars[0]!] = trimmed;
      setPendingPlaybookVars({ playbook, vars, values: init, trailingBody: trimmed });
      setText("");
      return;
    }
    const rendered = applyPlaybookVariables(
      template,
      vars.length === 1 ? { [vars[0]!]: trimmed } : {},
      vars.length === 1 ? "" : trimmed,
    );
    const pbAgent = playbook.agentId ? activeAgents.find((a) => a.id === playbook.agentId) : undefined;
    const targetMode: DispatchMode = mode === "peek"
      ? "peek"
      : playbook.defaultMode === "task"
        ? "task"
        : "chat";
    setText("");
    setPendingPlaybookVars(null);
    void dispatchPayload({
      body: rendered,
      targetMode,
      agentId: pbAgent?.id ?? selectedTarget.agentId ?? defaultAgent?.id,
      channelId: pbAgent ? undefined : selectedTarget.channelId,
      label: pbAgent?.name ?? selectedTarget.label ?? defaultAgent?.name ?? "伙伴",
      explicit: Boolean(pbAgent || selectedTarget.agentId),
      forceOpenDesk,
    });
  }, [activeAgents, defaultAgent, dispatchPayload, mode, selectedTarget]);

  const dispatch = async (forceOpenDesk = false) => {
    if (busy) return;
    if (quickPeek && !text.trim()) {
      if (forceOpenDesk) await handleContinuePeekInDesk();
      return;
    }
    // Check if user typed `/slug arg` directly and pressed Enter
    if (slashMatch) {
      const exact = (overview?.quickActions ?? []).find(
        (qa) => qa.kind === "agent_prompt" && qa.showInLauncher !== false
          && ((qa.slashSlug ?? "").toLowerCase() === slashMatch.query.toLowerCase() || qa.title.toLowerCase() === slashMatch.query.toLowerCase()),
      ) ?? playbookMatches[0];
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
    if (!quickPeek) return;
    const promptLine = quickPeek.prompt
      ? `【我的提问】\n${quickPeek.prompt}\n\n`
      : "";
    const handoffText = `${promptLine}【闪派快答结果（${quickPeek.title}）】\n${quickPeek.output}\n\n请基于以上内容继续帮我深化或展开。`;
    await openDesk({
      section: "chat",
      ...(selectedTarget.agentId ?? quickPeek.agentId ? { agentId: selectedTarget.agentId ?? quickPeek.agentId } : {}),
      draftText: handoffText,
      sendImmediately: false,
      ...(attachments.length > 0
        ? {
            attachments: attachments.map((att, idx) => ({
              id: `peek-${Date.now()}-${idx}`,
              name: att.name,
              type: att.mime,
              base64: att.base64,
            })),
          }
        : {}),
    });
  };

  const handleDispatchPeekAsTask = async () => {
    if (!quickPeek || busy) return;
    const promptLine = quickPeek.prompt ? `原始需求：${quickPeek.prompt}\n\n` : "";
    const body = `${promptLine}【闪派快答草稿】\n${quickPeek.output}\n\n请基于以上内容作为正式后台任务继续推进并交付完整结果。`;
    const targetAgentId = selectedTarget.agentId ?? quickPeek.agentId;
    await dispatchPayload({
      body,
      targetMode: "task",
      agentId: targetAgentId,
      channelId: selectedTarget.channelId,
      label: selectedTarget.label ?? quickPeek.agentName ?? "伙伴",
      explicit: Boolean(targetAgentId),
      forceOpenDesk: false,
    });
  };

  const handleCycleOrganization = async () => {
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
      setFeedback({ tone: "ok", text: `已切换组织：${nextOrg.name}` });
      await refreshOverview();
    } catch {
      // ignore
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pastedImg = getClipboardImage(event.clipboardData);
    if (!pastedImg) return;
    event.preventDefault();
    if (!pastedImg.size || pastedImg.size > MAX_IMAGE_BYTES) {
      setFeedback({ tone: "error", text: "请粘贴不超过 16 MB 的图片。" });
      return;
    }
    void fileToAttachment(pastedImg, "paste").then((att) => {
      setAttachments((prev) => [...prev, att].slice(0, MAX_ATTACHMENTS));
      setFeedback(null);
    }).catch(() => {
      setFeedback({ tone: "error", text: "无法读取粘贴的图片。" });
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
    const files = Array.from(event.dataTransfer?.files ?? []).slice(0, MAX_ATTACHMENTS);
    if (!files.length) return;
    void Promise.all(files.map((f) => fileToAttachment(f, "drop")))
      .then((loaded) => {
        setAttachments((prev) => [...prev, ...loaded].slice(0, MAX_ATTACHMENTS));
        setFeedback(null);
      })
      .catch(() => {
        setFeedback({ tone: "error", text: "无法读取拖入的文件。" });
      });
  };

  const handlePlaybookVarsSubmit = (e?: FormEvent) => {
    e?.preventDefault();
    if (!pendingPlaybookVars) return;
    const { playbook, values, trailingBody } = pendingPlaybookVars;
    const rendered = applyPlaybookVariables(playbook.promptTemplate ?? "", values, trailingBody);
    if (!rendered.trim()) return;
    const pbAgent = playbook.agentId ? activeAgents.find((a) => a.id === playbook.agentId) : undefined;
    const targetMode: DispatchMode = mode === "peek"
      ? "peek"
      : playbook.defaultMode === "task"
        ? "task"
        : "chat";
    setPendingPlaybookVars(null);
    void dispatchPayload({
      body: rendered,
      targetMode,
      agentId: pbAgent?.id ?? selectedTarget.agentId ?? defaultAgent?.id,
      channelId: pbAgent ? undefined : selectedTarget.channelId,
      label: pbAgent?.name ?? selectedTarget.label ?? defaultAgent?.name ?? "伙伴",
      explicit: Boolean(pbAgent || selectedTarget.agentId),
      forceOpenDesk: false,
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (launcherIme.shouldIgnoreKeyDown(event)) return;
    const mod = mac ? event.metaKey : event.ctrlKey;

    if (event.key === "Escape") {
      event.preventDefault();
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
    if (toolsStripOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        keyboardNavRef.current = true;
        setToolIdx((i) => (i + 1 >= toolMatches.length ? 0 : i + 1));
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        keyboardNavRef.current = true;
        setToolIdx((i) => (i <= 0 ? -1 : i - 1));
        return;
      }
      if (event.key === "Enter" && !event.repeat && toolIdx >= 0) {
        const chosen = toolMatches[toolIdx];
        if (chosen) {
          event.preventDefault();
          if (mod && chosen.hasCustomView && chosen.sourceKind === "builtin") {
            void popOutToolWindow(chosen);
          } else {
            void launchToolInCenter(chosen);
          }
          return;
        }
      }
    }
    if (event.key === "Tab") {
      event.preventDefault();
      setFooterRevealedByTab(true);
      setMode((m) => (m === "task" ? "peek" : m === "peek" ? "chat" : "task"));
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
  const isEmptyInput = !text.trim() && attachments.length === 0;
  const isPeekStreaming = quickPeek?.status === "running" || quickPeek?.status === "streaming";

  const placeholder = quickPeek
    ? "继续追问一句…"
    : singleImageAttachment?.source === "screenshot"
      ? "问这张截图，或按 Esc 直接粘贴…"
      : attachments.length > 0
        ? "输入指令，或直接点击下方快捷处理…"
        : selectedTarget.label
          ? `给 ${selectedTarget.label} ${mode === "task" ? "交代任务" : mode === "peek" ? "原地快问" : "发消息"}…`
          : mode === "peek"
            ? "快速提问（不切窗秒答），输入 / 用常用流程…"
            : mode === "task"
              ? "交代任务，输入 @ 选伙伴、/ 用流程，或拖入文件…"
              : `给 ${displayAgent?.name ?? "伙伴"} 发消息，输入 @ 选伙伴或 / 用流程…`;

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
          <span>松手添加到当前指令（支持图片与文件）</span>
        </div>
      )}

      <div className="dispatch-input-row search-field">
        {selectedTarget.label ? (
          <div key={`chip:${selectedTarget.agentId ?? selectedTarget.label}`} className="dispatch-target-chip">
            <button
              type="button"
              className="dispatch-target-chip-main"
              title="点击切换伙伴"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setManualPickerOpen((v) => !v)}
            >
              <PartnerAvatar agent={selectedAgent} size="xs" fallbackLabel={selectedTarget.label.slice(0, 1)} />
              <span className="dispatch-target-chip-name">{selectedTarget.label}</span>
            </button>
            <Tooltip content="恢复自动指派 (Backspace)" placement="down" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="dispatch-target-chip-clear"
                aria-label="清除指定伙伴"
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
          <Tooltip content="当前自动指派伙伴 · 点击指定伙伴，或输入 @" placement="down" renderAnchor={(props) => (
            <button
              {...props}
              key="avatar-auto"
              type="button"
              className="dispatch-partner-btn"
              data-active={manualPickerOpen || undefined}
              aria-label="选择伙伴"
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
          aria-label="向伙伴交代任务、原地快问或发消息"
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
            if (manualPickerOpen) setManualPickerOpen(false);
            if (feedback) setFeedback(null);
          }}
        />

        <div className="dispatch-input-actions">
          <Tooltip content={voice.listening ? "点击停止语音输入" : "语音输入"} placement="down" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="dispatch-icon-btn"
              data-listening={voice.listening || undefined}
              aria-label={voice.listening ? "停止语音输入" : "开始语音输入"}
              aria-pressed={voice.listening}
              disabled={busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => voice.toggle()}
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="5.8" y="2.2" width="4.4" height="7.2" rx="2.2" />
                <path d="M3.5 7.8a4.5 4.5 0 0 0 9 0M8 12.3v1.8M5.8 14.1h4.4" />
              </svg>
            </button>
          )} />
          <Tooltip
            content={isEmptyInput
              ? "回车打开指挥台"
              : mode === "peek"
                ? "回车原地快答（不切窗）"
                : mode === "task"
                  ? `回车后台派单 · ${mac ? "⌘↵" : "Ctrl+↵"} 派单并打开`
                  : "回车立即进入对话"}
            placement="down"
            renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="dispatch-send-btn"
                data-ready={!isEmptyInput || undefined}
                disabled={busy}
                aria-label={isEmptyInput ? "打开指挥台" : mode === "task" ? "派发后台任务" : mode === "peek" ? "原地快答" : "发送消息"}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  if (voice.listening) voice.stop();
                  void dispatch(false);
                }}
              >
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M8 12.5V3.5M4.4 7.1 8 3.5l3.6 3.6" />
                </svg>
              </button>
            )}
          />
        </div>
      </div>

      {/* 0-Token Instant Local Result Strip (Math / Timestamp / Color / JSON / Clipboard) */}
      {instantLocalResult && (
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
              {instantLocalResult.source === "clipboard" ? `剪贴板 · ${instantLocalResult.item.badge}` : `0 Token · ${instantLocalResult.item.badge}`}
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
            {((instantLocalResult.item.kind === "json" && enabledBuiltinIds.has("keyline.json-viewer"))
              || (instantLocalResult.item.kind === "url" && enabledBuiltinIds.has("keyline.qr-code"))) && (
              <button
                type="button"
                className="dispatch-zero-chip"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { void handleOpenInstantTool(); }}
              >
                {instantLocalResult.item.kind === "json" ? "JSON 工具 ↗" : "生成二维码 ↗"}
              </button>
            )}
            {instantLocalResult.item.copyText && (
              <button
                type="button"
                className="dispatch-zero-chip"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { void handleCopyInstantResult(); }}
              >
                {instantCopied ? "✓ 已复制" : (instantLocalResult.item.copyLabel || "复制结果")}
              </button>
            )}
            {instantLocalResult.source === "clipboard" && clipboardPreview && (
              <Tooltip content="忽略此剪贴板预览" placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="dispatch-shot-rm"
                  aria-label="忽略此剪贴板预览"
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

      {/* Unified Minimal Screenshot / Attachment Strip */}
      {attachments.length > 0 && (
        <div className="dispatch-attach-region" data-clean-shot={isCleanScreenshotMode || undefined}>
          {singleImageAttachment ? (
            <div className="dispatch-shot-strip">
              <div
                className="dispatch-shot-pill"
                title={singleImageAttachment.source === "screenshot"
                  ? "截图已写入剪贴板 · 按 Esc 可直接粘贴，按 Backspace 移除"
                  : `${singleImageAttachment.name} · 按 Backspace 移除`}
              >
                <span className="dispatch-shot-thumb">
                  {singleImageAttachment.previewUrl
                    ? <img src={singleImageAttachment.previewUrl} alt="" draggable={false} />
                    : <span>图</span>}
                </span>
                <span className="dispatch-shot-label">
                  {singleImageAttachment.source === "screenshot" ? "截图" : "图片"}
                </span>
                <Tooltip content="移除图片 (Backspace)" placement="down" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="dispatch-shot-rm"
                    aria-label="移除图片"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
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
                  <div className="dispatch-zero-chips is-inline" role="toolbar" aria-label="快捷直办">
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
                <span className="dispatch-shot-copied" aria-hidden="true">已复制</span>
              )}
            </div>
          ) : (
            <>
              <div className="dispatch-files-strip" role="list" aria-label="已附带文件">
                {attachments.map((att) => (
                  <div key={att.id} className="dispatch-file-chip" role="listitem">
                    {att.previewUrl ? (
                      <img className="dispatch-file-chip-thumb" src={att.previewUrl} alt="" draggable={false} />
                    ) : (
                      <span className="dispatch-file-chip-glyph" aria-hidden="true">📄</span>
                    )}
                    <span className="dispatch-file-chip-name" title={att.name}>{att.name}</span>
                    <span className="dispatch-file-chip-size">{formatBytesCompact(att.size)}</span>
                    <Tooltip content="移除附件" placement="down" renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="dispatch-file-chip-rm"
                        aria-label={`移除 ${att.name}`}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => setAttachments((prev) => prev.filter((item) => item.id !== att.id))}
                      >
                        ×
                      </button>
                    )} />
                  </div>
                ))}
              </div>
              {attachmentChips.length > 0 && (
                <div className="dispatch-zero-chips" role="toolbar" aria-label="快捷直办">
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

      {/* Inline Playbook Variable Fill Drawer */}
      {pendingPlaybookVars && (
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
              取消 (Esc)
            </button>
          </div>
          <div className="dispatch-playbook-vars-fields">
            {pendingPlaybookVars.vars.map((v, idx) => (
              <label key={v} className="dispatch-playbook-var-row">
                <span>{v}</span>
                <input
                  type="text"
                  autoFocus={idx === 0}
                  value={pendingPlaybookVars.values[v] ?? ""}
                  placeholder={`输入 ${v}…`}
                  onCompositionStart={launcherIme.onCompositionStart}
                  onCompositionEnd={launcherIme.onCompositionEnd}
                  onBlur={launcherIme.onBlur}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setPendingPlaybookVars(null);
                      requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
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
            <button type="submit" className="dispatch-peek-primary-btn">
              立即执行 ↵
            </button>
          </div>
        </form>
      )}

      {/* Seamless Immersive Quick Peek Reading Canvas (Zero Box-in-Box) */}
      {quickPeek && !pendingPlaybookVars && (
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
                <span>正在思考…</span>
              </div>
            ) : quickPeek.status === "error" ? (
              <div className="dispatch-peek-error">{quickPeek.output}</div>
            ) : (
              <>
                <div className="dispatch-peek-md" data-streaming={quickPeek.status === "streaming" || undefined}>
                  <Markdown remarkPlugins={[remarkGfm]}>
                    {quickPeek.status === "streaming" ? remend(quickPeek.output) : quickPeek.output}
                  </Markdown>
                  {quickPeek.status === "streaming" && <span className="dispatch-peek-cursor" aria-hidden="true" />}
                </div>
                {quickPeek.status === "done" && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }} role="group" aria-label="快捷微调">
                    {LAUNCHER_PEEK_TWEAK_CHIPS.map((chip) => (
                      <button
                        key={chip}
                        type="button"
                        className="dispatch-peek-ghost-btn"
                        style={{ fontSize: 11.5, padding: "2px 9px" }}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          void runQuickPeek({
                            title: quickPeek.title,
                            actionId: quickPeek.actionId,
                            agentId: quickPeek.agentId,
                            prompt: chip,
                            isFollowUp: true,
                          });
                        }}
                      >
                        {chip}
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </section>
      )}

      {/* Animated Popover Drawer: Partners / Playbooks / Tools */}
      {renderedDrawer && !quickPeek && !pendingPlaybookVars && (
        <div
          className="dispatch-popover-list"
          data-state={renderedDrawer.state}
          role="listbox"
          aria-label={
            renderedDrawer.kind === "partners"
              ? "选择伙伴"
              : renderedDrawer.kind === "playbooks"
                ? "常用流程"
                : "匹配的小工具"
          }
        >
          <div className="dispatch-list-heading">
            <span>
              {renderedDrawer.kind === "partners"
                ? "选择伙伴"
                : renderedDrawer.kind === "playbooks"
                  ? "常用流程 · Playbooks"
                  : "小工具直达"}
            </span>
            <span className="dispatch-list-hint">
              {renderedDrawer.kind === "partners"
                ? "↑↓ 选择 · ↵ 确认"
                : renderedDrawer.kind === "playbooks"
                  ? "↑↓ 选择 · ↵ 执行"
                  : "↓ 选择 · ↵ 打开 · 默认 ↵ 派发任务"}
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
                ? renderedDrawer.playbooks.map((pb, idx) => (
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
                        <span className="dispatch-list-sub">
                          {pb.description || pb.promptTemplate?.slice(0, 64)}
                        </span>
                      </span>
                      <span className="dispatch-list-badge">{playbookSlashLabel(pb)}</span>
                    </button>
                  ))
                : renderedDrawer.tools.map((tool, idx) => (
                    <div
                      key={tool.id}
                      ref={(el) => { rowRefs.current[idx] = el; }}
                      role="option"
                      aria-selected={renderedDrawer.state === "open" && idx === toolIdx}
                      className="dispatch-list-row"
                      onMouseMove={(e) => handleRowPointerMove(e, idx, "tools")}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => { void launchToolInCenter(tool); }}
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
                          title={`弹出置顶独立窗 (${mac ? "⌘↵" : "Ctrl+↵"})`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void popOutToolWindow(tool);
                          }}
                        >
                          独立窗
                        </button>
                      )}
                      <span className="dispatch-list-badge">
                        {tool.sourceKind === "builtin" ? "A2UI 内置" : tool.sourceKind === "agent_authored" ? "伙伴自产" : "微工具"}
                      </span>
                    </div>
                  ))}
          </div>
        </div>
      )}

      {!isCleanScreenshotMode && (
      <footer className="dispatch-footer launcher-status-bar">
        {quickPeek && !pendingPlaybookVars ? (
          <>
            <div className="dispatch-footer-left dispatch-peek-bar-actions">
              {isPeekStreaming ? (
                <>
                  <span className="dispatch-peek-status-label">
                    <span className="dispatch-peek-thinking-dot" aria-hidden="true" />
                    正在回答…
                  </span>
                  <button
                    type="button"
                    className="dispatch-peek-ghost-btn is-danger"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={abortQuickPeekStream}
                  >
                    停止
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
                        <span>{quickPeek.copied ? "已复制" : "复制"}</span>
                      </button>
                      <button
                        type="button"
                        className="dispatch-peek-ghost-btn"
                        data-done={quickPeek.savedNote || undefined}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          void saveContentToNote({
                            title: quickPeek.prompt.slice(0, 48) || quickPeek.title,
                            text: quickPeek.output,
                            image: attachments.find((a) => a.isImage),
                          }).then((ok) => {
                            if (ok) setQuickPeek((prev) => (prev ? { ...prev, savedNote: true } : prev));
                          });
                        }}
                      >
                        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          {quickPeek.savedNote ? (
                            <path d="M3.5 8.5 6.5 11.5 12.5 5" />
                          ) : (
                            <>
                              <path d="M3.5 2.4h6.3l2.7 2.7v8.5a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1V3.4a1 1 0 0 1 1-1Z" />
                              <path d="M5.5 8h5M5.5 10.7h3.5" />
                            </>
                          )}
                        </svg>
                        <span>{quickPeek.savedNote ? "已存笔记" : "存入笔记"}</span>
                      </button>
                      <button
                        type="button"
                        className="dispatch-peek-ghost-btn"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => { void handleDispatchPeekAsTask(); }}
                      >
                        <span>转后台任务</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="dispatch-peek-ghost-btn"
                    title="返回 (Esc)"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setQuickPeek(null);
                      requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
                    }}
                  >
                    返回
                  </button>
                </>
              )}
            </div>
            <div className="dispatch-footer-right">
              {quickPeek.status === "done" && (
                <button
                  type="button"
                  className="dispatch-desk-btn is-peek-continue"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => { void handleContinuePeekInDesk(); }}
                >
                  <span>继续深聊</span>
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
            title="按 Tab 切换模式"
            aria-label="派发方式（按 Tab 切换）"
            onMouseDown={(e) => e.preventDefault()}
          >
            <span className="dispatch-mode-thumb" data-mode={mode} aria-hidden="true" />
            <button
              type="button"
              role="tab"
              aria-selected={mode === "task"}
              className="dispatch-mode-tab"
              onClick={() => setMode("task")}
            >
              后台任务
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "peek"}
              className="dispatch-mode-tab"
              onClick={() => setMode("peek")}
            >
              原地快答
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "chat"}
              className="dispatch-mode-tab"
              onClick={() => setMode("chat")}
            >
              立即对话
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
              <span>尚未创建伙伴 · 点击前往引导 →</span>
            </button>
          )}
          {(overview?.organizations?.length ?? 0) > 1 && (() => {
            const activeOrg = overview?.organizations?.find((o) => o.id === overview?.activeOrgId) ?? overview?.organizations?.[0];
            return activeOrg ? (
              <button
                type="button"
                className="dispatch-peek-ghost-btn"
                title={`当前组织：${activeOrg.name}（点击切换下一个组织）`}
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
                {pendingApprovals > 0 ? `${pendingApprovals} 待批` : ""}
                {pendingApprovals > 0 && activeRuns > 0 ? " · " : ""}
                {activeRuns > 0 ? `${activeRuns} 运行中` : ""}
              </span>
            </button>
          )}
          <button
            type="button"
            className="dispatch-desk-btn"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => { void openDesk({ section: "chat" }); }}
          >
            <span>指挥台</span>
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
