import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AgentProfile, ApprovalRequest, Channel, RuntimeProviderRecord, ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import {
  findTrailingMentionQuery,
  matchAgentMentionQuery,
  resolveMentionToken,
} from "../../packages/agent/agent-mention.ts";
import { getClipboardImage } from "../shared/clipboard-image";
import { loadRegisteredExtensions, matchExtensionInput, openExtensionWithInput } from "../extensions/registry";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { useVoiceDictation } from "../shared/useVoiceDictation";
import { PartnerAvatar } from "./PartnerAvatar";
import "./launcher.css";

const DEFAULT_AGENT_ID = "agent:general";
const DEFAULT_CHANNEL_ID = "channel:general";

interface DispatchOverview {
  channels: Channel[];
  agents: AgentProfile[];
  secretaryAgentId?: string;
  providers: RuntimeProviderRecord[];
  approvals: ApprovalRequest[];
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

interface DrawerSnapshot {
  kind: "partners" | "tools";
  mentions: MentionOption[];
  tools: ToolRegistryRecord[];
  state: "open" | "closing";
}

interface AttachmentSnapshot {
  image: File;
  source: "screenshot" | "paste" | null;
  state: "open" | "closing";
}

interface HighlightMetrics {
  top: number;
  height: number;
  visible: boolean;
  animate: boolean;
}

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const COMPACT_HEIGHT = 110;
const ATTACHMENT_EXTRA_HEIGHT = 54;
const MAX_EXPANDED_HEIGHT = 356;
const DRAWER_CLOSE_MS = 200;

function toBase64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(text);
}

function ImageAttachmentBar({
  image,
  source,
  state,
  onRemove,
}: {
  image: File;
  source: "screenshot" | "paste" | null;
  state: "open" | "closing";
  onRemove: () => void;
}) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const next = URL.createObjectURL(image);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [image]);

  const hint = source === "screenshot"
    ? "已写入剪贴板 · 可直接提问，或按 Esc 去别处粘贴"
    : "已附带图片 · 回车即可发送给伙伴";

  return (
    <div className="dispatch-attachment-bar" data-state={state}>
      <div className="dispatch-attachment-thumb">
        {url ? <img src={url} alt="" draggable={false} /> : <span>图</span>}
      </div>
      <div className="dispatch-attachment-meta">
        <span className="dispatch-attachment-name">{image.name || "screenshot.png"}</span>
        <span className="dispatch-attachment-hint">{hint}</span>
      </div>
      <button
        type="button"
        className="dispatch-attachment-remove"
        title="移除图片 (Backspace)"
        aria-label="移除图片"
        onMouseDown={(e) => e.preventDefault()}
        onClick={onRemove}
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
          <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" />
        </svg>
      </button>
    </div>
  );
}

export function Launcher() {
  const [text, setText] = useState("");
  const [image, setImage] = useState<File>();
  const [imageSource, setImageSource] = useState<"screenshot" | "paste" | null>(null);
  const [mode, setMode] = useState<"task" | "chat">("task");
  const [overview, setOverview] = useState<DispatchOverview | null>(null);
  const [selectedTarget, setSelectedTarget] = useState<{ agentId?: string; channelId?: string; label?: string }>({});
  const [manualPickerOpen, setManualPickerOpen] = useState(false);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [toolIdx, setToolIdx] = useState(-1);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const [renderedDrawer, setRenderedDrawer] = useState<DrawerSnapshot | null>(null);
  const [renderedAttachment, setRenderedAttachment] = useState<AttachmentSnapshot | null>(null);
  const [highlight, setHighlight] = useState<HighlightMetrics>({ top: 0, height: 0, visible: false, animate: false });

  const inputRef = useRef<HTMLInputElement>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const rowRefs = useRef<(HTMLElement | null)[]>([]);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const keyboardNavRef = useRef(false);
  const prevHighlightDrawerKindRef = useRef<"partners" | "tools" | null>(null);
  const lastTargetHeightRef = useRef<number | null>(null);
  const animateResizeReadyRef = useRef(false);
  const launcherIme = useImeCompositionGuard();
  const mac = navigator.platform.startsWith("Mac");

  const voice = useVoiceDictation({
    getCurrentText: () => textRef.current,
    onTextChange: (next) => {
      setText(next);
      if (feedback) setFeedback(null);
    },
  });

  useEffect(() => {
    if (voice.error) {
      setFeedback({ tone: "error", text: voice.error });
    }
  }, [voice.error]);

  // Keep extension matcher bridge alive for Agent MCP/plugin capability queries
  useEffect(() => {
    if (!isTauri()) return;
    const requests = new Set<AbortController>();
    const listening = listen<{ id: string; extensionId: string; input: string }>("agent-extension-match", ({ payload }) => {
      const controller = new AbortController();
      requests.add(controller);
      const timeout = setTimeout(() => controller.abort(), 6500);
      void matchExtensionInput(payload.extensionId, payload.input, controller.signal).then(
        (result) => invoke("agent_extension_match_reply", { id: payload.id, result }),
        (error: unknown) => invoke("agent_extension_match_reply", {
          id: payload.id, error: error instanceof Error ? error.message.slice(0, 240) : "无法匹配此能力。",
        }),
      ).catch(console.error).finally(() => {
        requests.delete(controller);
        clearTimeout(timeout);
      });
    });
    return () => {
      for (const req of requests) req.abort();
      void listening.then((unlisten) => unlisten());
    };
  }, []);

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

  useEffect(() => {
    if (!isTauri()) return;
    let mounted = true;
    const listeners: UnlistenFn[] = [];
    const decodeShotFile = (shot: { name: string; mimeType: string; base64: string }): File => {
      const bin = atob(shot.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return new File([bytes], shot.name || "screenshot.png", { type: shot.mimeType || "image/png" });
    };
    const consumePendingScreenshot = () => {
      void invoke<{ name: string; mimeType: string; base64: string } | null>("take_pending_screenshot")
        .then((shot) => {
          if (!mounted || !shot?.base64) return;
          setImage(decodeShotFile(shot));
          setImageSource("screenshot");
          setFeedback(null);
          requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
        })
        .catch(() => {});
    };
    const resetBar = () => {
      if (!mounted) return;
      animateResizeReadyRef.current = false;
      lastTargetHeightRef.current = null;
      lastPointerRef.current = null;
      keyboardNavRef.current = false;
      setText("");
      setImage(undefined);
      setImageSource(null);
      setRenderedAttachment(null);
      setRenderedDrawer(null);
      setSelectedTarget({});
      setManualPickerOpen(false);
      setMentionIdx(0);
      setToolIdx(-1);
      setFeedback(null);
      setBusy(false);
      void refreshOverview();
      consumePendingScreenshot();
      requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    };
    const keep = (fn: UnlistenFn) => (mounted ? listeners.push(fn) : fn());
    void Promise.all([
      listen("panel-opened", resetBar).then(keep),
      listen<{ name: string; mimeType: string; base64: string }>("launcher-screenshot-captured", ({ payload }) => {
        if (!mounted || !payload?.base64) return;
        void invoke("take_pending_screenshot").catch(() => {});
        setImage(decodeShotFile(payload));
        setImageSource("screenshot");
        setFeedback(null);
        requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
      }).then(keep),
      listen("agent-event", () => { void refreshOverview(); }).then(keep),
    ]).then(() => {
      if (mounted) {
        void refreshOverview();
        consumePendingScreenshot();
        inputRef.current?.focus({ preventScroll: true });
      }
    }).catch(() => {});
    return () => {
      mounted = false;
      listeners.forEach((fn) => fn());
    };
  }, [refreshOverview]);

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
            badge: p && p.kind !== "builtin_api" ? (p.preset?.toUpperCase() ?? "CLI") : "CLI",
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

  // Match Dual-Use Micro-Tools when user types a short tool keyword
  const toolMatches = useMemo<ToolRegistryRecord[]>(() => {
    if (pickerOpen || selectedTarget.agentId || selectedTarget.channelId || image) return [];
    const q = text.trim().toLowerCase();
    if (!q || q.startsWith("@") || q.length > 36) return [];
    const candidates = (overview?.tools ?? []).filter((tool) => tool.enabled && tool.showInLauncher);
    const scored: { tool: ToolRegistryRecord; rank: number }[] = [];
    for (const tool of candidates) {
      const title = tool.title.toLowerCase();
      const slug = tool.slug.toLowerCase();
      const id = tool.id.toLowerCase();
      const desc = tool.description.toLowerCase();
      let rank = Infinity;
      if (title === q || slug === q) rank = 0;
      else if (title.startsWith(q) || slug.startsWith(q)) rank = 1;
      else if (title.includes(q) || slug.includes(q) || id.includes(q)) rank = 2;
      else if (q.length >= 2 && desc.includes(q)) rank = 3;
      if (rank < Infinity) scored.push({ tool, rank });
    }
    scored.sort((a, b) => a.rank - b.rank || (b.tool.humanRunCount + b.tool.agentRunCount) - (a.tool.humanRunCount + a.tool.agentRunCount));
    return scored.slice(0, 4).map((item) => item.tool);
  }, [pickerOpen, selectedTarget.agentId, selectedTarget.channelId, image, text, overview?.tools]);

  const toolsStripOpen = !pickerOpen && toolMatches.length > 0;

  useEffect(() => {
    setMentionIdx(0);
    keyboardNavRef.current = false;
  }, [mentionQuery, manualPickerOpen]);

  useEffect(() => {
    setToolIdx(-1);
    keyboardNavRef.current = false;
  }, [text, toolsStripOpen]);

  // Keep drawer mounted with fade-out during animated native window collapse
  useEffect(() => {
    if (pickerOpen) {
      setRenderedDrawer({ kind: "partners", mentions: mentionOptions, tools: [], state: "open" });
      return;
    }
    if (toolsStripOpen) {
      setRenderedDrawer({ kind: "tools", mentions: [], tools: toolMatches, state: "open" });
      return;
    }
    setRenderedDrawer((prev) => (prev ? { ...prev, state: "closing" } : null));
    const timer = window.setTimeout(() => {
      setRenderedDrawer((prev) => (prev?.state === "closing" ? null : prev));
    }, DRAWER_CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [mentionOptions, pickerOpen, toolMatches, toolsStripOpen]);

  // Keep attachment bar mounted briefly while fading out on removal
  useEffect(() => {
    if (image) {
      setRenderedAttachment({ image, source: imageSource, state: "open" });
      return;
    }
    setRenderedAttachment((prev) => (prev ? { ...prev, state: "closing" } : null));
    const timer = window.setTimeout(() => {
      setRenderedAttachment((prev) => (prev?.state === "closing" ? null : prev));
    }, DRAWER_CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [image, imageSource]);

  // Animate native macOS window height smoothly on expand/collapse
  useEffect(() => {
    if (!isTauri()) return;
    const baseHeight = COMPACT_HEIGHT + (image ? ATTACHMENT_EXTRA_HEIGHT : 0);
    const targetHeight = pickerOpen
      ? Math.min(MAX_EXPANDED_HEIGHT, baseHeight + 36 + mentionOptions.length * 46)
      : toolsStripOpen
        ? Math.min(MAX_EXPANDED_HEIGHT, baseHeight + 36 + toolMatches.length * 46)
        : baseHeight;
    const shouldAnimate = animateResizeReadyRef.current
      && lastTargetHeightRef.current !== null
      && lastTargetHeightRef.current !== targetHeight;
    lastTargetHeightRef.current = targetHeight;
    animateResizeReadyRef.current = true;
    const width = Math.max(540, Math.min(820, window.innerWidth || 640));
    void invoke("resize_launcher", { width, height: targetHeight, animate: shouldAnimate }).catch(() => {});
  }, [image, mentionOptions.length, pickerOpen, toolMatches.length, toolsStripOpen]);

  // Measure active row for single smooth sliding highlight indicator
  const activeDrawerKind = renderedDrawer?.state === "open" ? renderedDrawer.kind : null;
  const activeHighlightIdx = activeDrawerKind === "partners"
    ? mentionIdx
    : activeDrawerKind === "tools"
      ? toolIdx
      : -1;
  const activeItemCount = activeDrawerKind === "partners"
    ? (renderedDrawer?.mentions.length ?? 0)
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
  }, [activeDrawerKind, activeHighlightIdx, activeItemCount, renderedDrawer?.mentions, renderedDrawer?.tools]);

  const handleRowPointerMove = useCallback(
    (event: MouseEvent<HTMLElement>, idx: number, kind: "partners" | "tools") => {
      const prev = lastPointerRef.current;
      if (!prev) {
        // Seed pointer position on the first event so a stationary cursor under
        // a newly expanded drawer never steals keyboard selection.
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
      } else {
        setToolIdx((current) => (current === idx ? current : idx));
      }
    },
    [],
  );

  const openDesk = useCallback(async (target: Record<string, unknown> = {}) => {
    try {
      await invoke("agent_workspace_open", { target });
    } catch (failure) {
      setFeedback({ tone: "error", text: typeof failure === "string" ? failure : "无法打开指挥台。" });
    }
  }, []);

  const dismiss = useCallback(() => {
    void invoke("dismiss_launcher").catch(() => {});
  }, []);

  const launchToolInCenter = useCallback(async (tool: ToolRegistryRecord) => {
    try {
      const [ext] = await loadRegisteredExtensions(tool.id);
      if (ext) {
        const launch = await openExtensionWithInput(ext, { query: "" }).pinnedLaunch();
        await invoke("open_pinned_extension", { launch });
        void invoke("agent_workspace_rpc", {
          method: "tool_record_human_run",
          args: { toolId: tool.id },
        }).catch(() => {});
        dismiss();
        return;
      }
      await invoke("show_extension_manager");
      dismiss();
    } catch (failure) {
      setFeedback({ tone: "error", text: typeof failure === "string" ? failure : "无法打开扩展工具。" });
    }
  }, [dismiss]);

  const popOutToolWindow = useCallback(async (tool: ToolRegistryRecord) => {
    try {
      const [ext] = await loadRegisteredExtensions(tool.id);
      if (!ext) {
        await launchToolInCenter(tool);
        return;
      }
      const launch = await openExtensionWithInput(ext, { query: "" }).pinnedLaunch();
      await invoke("open_pinned_extension", { launch });
      void invoke("agent_workspace_rpc", {
        method: "tool_record_human_run",
        args: { toolId: tool.id },
      }).catch(() => {});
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
      agentId = defaultAgent?.id ?? DEFAULT_AGENT_ID;
      channelId = DEFAULT_CHANNEL_ID;
      label = defaultAgent?.name ?? "伙伴";
    }
    return { body, agentId, channelId, label: label ?? "伙伴", explicit };
  };

  const dispatch = async (forceOpenDesk = false) => {
    if (busy) return;
    const { body, agentId, channelId, label, explicit } = resolveRecipient(text);
    if (!body && !image) {
      await openDesk({ section: "tasks" });
      return;
    }
    setBusy(true);
    setFeedback(null);
    setManualPickerOpen(false);
    try {
      const encodedAttachments = image ? [{
        name: image.name,
        mime: image.type || "image/png",
        base64: toBase64(await image.arrayBuffer()),
      }] : [];

      if (mode === "chat" || (forceOpenDesk && mode !== "task")) {
        await openDesk({
          section: "chat",
          ...(agentId ? { agentId } : {}),
          ...(channelId ? { channelId } : {}),
          draftText: body,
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

      // Text task dispatch -> uses matter_create so unspecified recipient triggers automatic smart owner routing
      if (encodedAttachments.length === 0) {
        const created = await invoke<{ task: { id: string }; ownerAgentId: string }>("agent_workspace_rpc", {
          method: "matter_create",
          args: {
            requestId: crypto.randomUUID(),
            title: body.slice(0, 48) || "快捷任务",
            text: body,
            ...(channelId ? { channelId } : {}),
            ...(explicit && agentId ? { ownerAgentId: agentId } : {}),
          },
        });
        if (forceOpenDesk) {
          await openDesk({ section: "tasks", taskId: created.task.id });
          return;
        }
        const assignedName = overview?.agents.find((a) => a.id === created.ownerAgentId)?.name ?? label;
        setFeedback({
          tone: "ok",
          text: explicit
            ? `已交由「${assignedName}」执行`
            : `已自动指派「${assignedName}」执行`,
        });
        setText("");
        window.setTimeout(() => {
          dismiss();
        }, 650);
        return;
      }

      // Attachment-backed task dispatch
      const created = await invoke<{ id: string }>("agent_task_submit", {
        request: {
          requestId: crypto.randomUUID(),
          title: body.slice(0, 48) || (image ? `图片任务 (${image.name})` : "快捷派单"),
          text: body || "请处理附带的图片内容。",
          attachments: encodedAttachments,
          ...(channelId ? { channelId } : {}),
          ...(agentId ? { assigneeAgentId: agentId } : {}),
        },
      });
      if (forceOpenDesk) {
        await openDesk({ section: "tasks", taskId: created.id });
        return;
      }
      setFeedback({ tone: "ok", text: `已派发给「${label}」后台执行` });
      setText("");
      setImage(undefined);
      setImageSource(null);
      window.setTimeout(() => {
        dismiss();
      }, 650);
    } catch (failure) {
      setFeedback({ tone: "error", text: typeof failure === "string" ? failure : "派发失败，请重试。" });
    } finally {
      setBusy(false);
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
    setImage(pastedImg);
    setImageSource("paste");
    setFeedback(null);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (launcherIme.shouldIgnoreKeyDown(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (manualPickerOpen) {
        setManualPickerOpen(false);
        return;
      }
      dismiss();
      return;
    }
    if ((mac ? event.metaKey : event.ctrlKey) && event.key === ",") {
      event.preventDefault();
      void openDesk({ section: "settings" });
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
          if ((mac ? event.metaKey : event.ctrlKey) && chosen.hasCustomView && chosen.sourceKind === "builtin") {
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
      setMode((m) => (m === "task" ? "chat" : "task"));
      return;
    }
    if (event.key === "Backspace" && !text && image) {
      event.preventDefault();
      setImage(undefined);
      setImageSource(null);
      return;
    }
    if (event.key === "Backspace" && !text && (selectedTarget.agentId || selectedTarget.channelId)) {
      event.preventDefault();
      setSelectedTarget({});
      return;
    }
    if (event.key === "Enter" && !event.repeat) {
      event.preventDefault();
      const openAfter = mac ? event.metaKey : event.ctrlKey;
      if (voice.listening) voice.stop();
      void dispatch(openAfter);
    }
  };

  const activeRuns = overview?.activeRunCounts.total ?? 0;
  const pendingApprovals = overview?.approvals.length ?? 0;
  const isEmptyInput = !text.trim() && !image;

  const placeholder = image
    ? "针对这张图片提问或交代任务…"
    : selectedTarget.label
      ? `给 ${selectedTarget.label} ${mode === "task" ? "交代任务" : "发消息"}…`
      : mode === "task"
        ? "交代任务，输入 @ 指定伙伴，或搜索小工具…"
        : `给 ${displayAgent?.name ?? "伙伴"} 发消息，输入 @ 切换伙伴…`;

  return (
    <main className="launcher dispatch-bar" onKeyDown={handleKeyDown}>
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
            <button
              type="button"
              className="dispatch-target-chip-clear"
              title="恢复自动指派 (Backspace)"
              aria-label="清除指定伙伴"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setSelectedTarget({})}
            >
              <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" />
              </svg>
            </button>
          </div>
        ) : (
          <button
            key="avatar-auto"
            type="button"
            className="dispatch-partner-btn"
            data-active={manualPickerOpen || undefined}
            title="当前自动指派伙伴 · 点击指定伙伴，或输入 @"
            aria-label="选择伙伴"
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
        )}

        <input
          ref={inputRef}
          className="dispatch-input"
          value={text}
          aria-label="向伙伴交代任务或发消息"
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
          <button
            type="button"
            className="dispatch-icon-btn"
            data-listening={voice.listening || undefined}
            title={voice.listening ? "点击停止语音输入" : "语音输入"}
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
          <button
            type="button"
            className="dispatch-send-btn"
            data-ready={!isEmptyInput || undefined}
            disabled={busy}
            aria-label={isEmptyInput ? "打开指挥台" : mode === "task" ? "派发后台任务" : "发送消息"}
            title={isEmptyInput
              ? "回车打开指挥台"
              : mode === "task"
                ? `回车后台派单 · ${mac ? "⌘↵" : "Ctrl+↵"} 派单并打开`
                : "回车立即进入对话"}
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
        </div>
      </div>

      {renderedAttachment && (
        <ImageAttachmentBar
          image={renderedAttachment.image}
          source={renderedAttachment.source}
          state={renderedAttachment.state}
          onRemove={() => {
            setImage(undefined);
            setImageSource(null);
            requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
          }}
        />
      )}

      {renderedDrawer && (
        <div
          className="dispatch-popover-list"
          data-state={renderedDrawer.state}
          role="listbox"
          aria-label={renderedDrawer.kind === "partners" ? "选择伙伴" : "匹配的小工具"}
        >
          <div className="dispatch-list-heading">
            <span>{renderedDrawer.kind === "partners" ? "选择伙伴" : "小工具直达"}</span>
            <span className="dispatch-list-hint">
              {renderedDrawer.kind === "partners"
                ? "↑↓ 选择 · ↵ 确认"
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
                    {tool.hasCustomView && tool.sourceKind === "builtin" && (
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
                      {tool.sourceKind === "builtin" ? "内置" : tool.sourceKind === "agent_authored" ? "伙伴自产" : "微工具"}
                    </span>
                  </div>
                ))}
          </div>
        </div>
      )}

      <footer className="dispatch-footer launcher-status-bar">
        <div className="dispatch-footer-left">
          <div
            className="dispatch-mode-tabs"
            role="tablist"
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
              aria-selected={mode === "chat"}
              className="dispatch-mode-tab"
              onClick={() => setMode("chat")}
            >
              立即对话
            </button>
          </div>
          <kbd className="dispatch-kbd" aria-hidden="true">Tab</kbd>
          {feedback && (
            <span key={feedback.text} className="dispatch-feedback" data-tone={feedback.tone} role="status">
              <span className="dispatch-feedback-dot" aria-hidden="true" />
              {feedback.text}
            </span>
          )}
        </div>

        <div className="dispatch-footer-right">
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
      </footer>
    </main>
  );
}
