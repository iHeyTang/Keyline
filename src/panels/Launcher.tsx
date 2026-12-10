import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { Button, SegmentedCapsule } from "../../packages/ui/index.js";
import type {
  AgentProfile, ApprovalRequest, Channel, RuntimeProviderRecord, ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import {
  findTrailingMentionQuery,
  matchAgentMentionQuery,
  resolveMentionToken,
} from "../../packages/agent/agent-mention.ts";

const DEFAULT_AGENT_ID = "agent:general";
const DEFAULT_CHANNEL_ID = "channel:general";
import { getClipboardImage } from "../shared/clipboard-image";
import { loadRegisteredExtensions, matchExtensionInput, openExtensionWithInput } from "../extensions/registry";
import { ShortcutKeys } from "../shared/ShortcutKeys";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { useVoiceDictation } from "../shared/useVoiceDictation";
import { AgentGlyph } from "./AgentGlyph";
import "./launcher.css";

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
  kind: "agent" | "channel";
  id: string;
  slug?: string;
  title: string;
  subtitle: string;
  badge: string;
  agentId?: string;
  channelId?: string;
}

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const COMPACT_HEIGHT = 116;
const EXPANDED_HEIGHT = 330;

function toBase64(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(text);
}

function ImageChip({ image, onRemove }: { image: File; onRemove: () => void }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const next = URL.createObjectURL(image);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [image]);
  return (
    <button type="button" className="dispatch-image-chip" title="点击移除图片" onClick={onRemove}>
      {url ? <img src={url} alt="" draggable={false} /> : <span>图</span>}
    </button>
  );
}

export function Launcher() {
  const [text, setText] = useState("");
  const [image, setImage] = useState<File>();
  const [mode, setMode] = useState<"task" | "chat">("task");
  const [overview, setOverview] = useState<DispatchOverview | null>(null);
  const [selectedTarget, setSelectedTarget] = useState<{ agentId?: string; channelId?: string; label?: string }>({});
  const [mentionIdx, setMentionIdx] = useState(0);
  const [toolIdx, setToolIdx] = useState(-1);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const textRef = useRef(text);
  textRef.current = text;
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
          setFeedback({ tone: "ok", text: "截图已复制，可直接提问或按 Esc 粘贴使用" });
          requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
        })
        .catch(() => {});
    };
    const resetBar = () => {
      if (!mounted) return;
      setText("");
      setImage(undefined);
      setSelectedTarget({});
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
        // Clear pending buffer in Rust so subsequent panel opens don't re-apply it
        void invoke("take_pending_screenshot").catch(() => {});
        setImage(decodeShotFile(payload));
        setFeedback({ tone: "ok", text: "截图已复制，可直接提问或按 Esc 粘贴使用" });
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

  // Parse trailing @mention token (Chinese name or pinyin) for interactive picker
  const trailingMention = useMemo(() => findTrailingMentionQuery(text), [text]);
  const mentionQuery = trailingMention ? trailingMention.query : null;

  const providersById = useMemo(
    () => new Map((overview?.providers ?? []).map((p) => [p.id, p])),
    [overview?.providers],
  );

  const mentionOptions = useMemo<MentionOption[]>(() => {
    if (mentionQuery === null || !overview) return [];
    const ranked: { option: MentionOption; rank: number }[] = [];
    for (const ag of overview.agents) {
      if (ag.archived) continue;
      const rank = matchAgentMentionQuery(ag, mentionQuery);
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
            agentId: ag.id,
          },
        });
      }
    }
    ranked.sort((a, b) => a.rank - b.rank);
    return ranked.slice(0, 6).map((item) => item.option);
  }, [mentionQuery, overview, providersById]);

  const pickerOpen = mentionQuery !== null && mentionOptions.length > 0;

  // Match Dual-Use Micro-Tools when user types a short tool keyword (without hijacking normal Secretary dispatch)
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
  }, [mentionQuery]);

  useEffect(() => {
    setToolIdx(-1);
  }, [text, toolsStripOpen]);

  // Resize compact 1-line floating bar smoothly when @ picker or tool strip opens/closes
  useEffect(() => {
    if (!isTauri()) return;
    const targetHeight = pickerOpen
      ? EXPANDED_HEIGHT
      : toolsStripOpen
        ? Math.min(EXPANDED_HEIGHT, COMPACT_HEIGHT + 34 + toolMatches.length * 46)
        : COMPACT_HEIGHT;
    const width = Math.max(640, Math.min(820, window.innerWidth || 680));
    void invoke("resize_launcher", { width, height: targetHeight }).catch(() => {});
  }, [pickerOpen, toolsStripOpen, toolMatches.length]);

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
    const cleaned = trailingMention
      ? `${text.slice(0, trailingMention.start)}${text.slice(trailingMention.end)}`.trim()
      : text.trim();
    setText(cleaned ? `${cleaned} ` : "");
    setSelectedTarget({ agentId: opt.agentId, channelId: opt.channelId, label: opt.title });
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
      const fallback = overview?.agents.find((a) => a.id === overview.secretaryAgentId || a.isSecretary)
        ?? overview?.agents[0];
      agentId = fallback?.id ?? DEFAULT_AGENT_ID;
      channelId = DEFAULT_CHANNEL_ID;
      label = fallback?.name ?? "智能体";
    }
    return { body, agentId, channelId, label: label ?? "智能体", explicit };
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

      // Text task dispatch -> uses matter_create so unspecified recipient triggers automatic smart owner routing!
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
            ? `已交由「${assignedName}」负责执行`
            : `已自动指派「${assignedName}」负责执行`,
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
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (launcherIme.shouldIgnoreKeyDown(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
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
        setMentionIdx((i) => (i + 1) % mentionOptions.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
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
        setToolIdx((i) => (i + 1 >= toolMatches.length ? 0 : i + 1));
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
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
      void dispatch(openAfter);
    }
  };

  const activeRuns = overview?.activeRunCounts.total ?? 0;
  const pendingApprovals = overview?.approvals.length ?? 0;
  const isEmptyInput = !text.trim() && !image;

  return (
    <main className="launcher dispatch-bar" onKeyDown={handleKeyDown}>
      <div className="dispatch-input-row search-field">
        <button type="button" className="dispatch-glyph-btn"
          title={`打开 Keyline 指挥台 (${mac ? "⌘↵" : "Ctrl+↵"})`}
          aria-label="打开 Keyline 指挥台"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => { void openDesk({ section: "chat" }); }}>
          <AgentGlyph size={21} />
        </button>
        {selectedTarget.label && (
          <button type="button" className="dispatch-target-pill" title="点击清除指定对象"
            onClick={() => setSelectedTarget({})}>
            {selectedTarget.label} ×
          </button>
        )}
        {image && <ImageChip image={image} onRemove={() => setImage(undefined)} />}
        <input
          ref={inputRef}
          value={text}
          aria-label="向 AI 团队下达指令"
          placeholder={selectedTarget.label
            ? `给 ${selectedTarget.label} 下达指令…`
            : "交代任务、输入 @选择伙伴，或搜小工具名直达…"}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          onCompositionStart={launcherIme.onCompositionStart}
          onCompositionEnd={launcherIme.onCompositionEnd}
          onBlur={launcherIme.onBlur}
          onPaste={handlePaste}
          onChange={(e) => {
            setText(e.target.value);
            if (feedback) setFeedback(null);
          }}
        />
        <button
          type="button"
          className="dispatch-quick-icon-btn"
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
        <button type="button" className="dispatch-submit-btn" disabled={busy}
          onClick={() => {
            if (voice.listening) voice.stop();
            void dispatch(false);
          }}>
          {isEmptyInput ? "进入指挥台" : mode === "task" ? "派单" : "发送"} <ShortcutKeys keys={["↵"]} aria-hidden />
        </button>
      </div>

      {pickerOpen && (
        <div className="dispatch-mentions" role="listbox" aria-label="选择目标智能体或群聊">
          {mentionOptions.map((opt, idx) => (
            <button key={opt.id} type="button" role="option" aria-selected={idx === mentionIdx}
              className="dispatch-mention-row"
              onMouseEnter={() => setMentionIdx(idx)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pickMention(opt)}>
              <AgentGlyph size={16} />
              <span className="dispatch-mention-copy">
                <span className="dispatch-mention-title">{opt.title}</span>
                {opt.subtitle && <span className="dispatch-mention-sub">{opt.subtitle}</span>}
              </span>
              <span className="dispatch-mention-badge">{opt.badge}</span>
            </button>
          ))}
        </div>
      )}

      {toolsStripOpen && (
        <div className="dispatch-mentions dispatch-tools-strip" role="listbox" aria-label="匹配的小工具（按 ↓ 选择）">
          <div className="dispatch-tools-heading">
            <span>小工具直达</span>
            <span className="dispatch-tools-hint">按 ↓ 选择 · ↵ 打开运行 · 默认 ↵ 派发任务</span>
          </div>
          {toolMatches.map((tool, idx) => (
            <div
              key={tool.id}
              role="option"
              aria-selected={idx === toolIdx}
              className="dispatch-mention-row dispatch-tool-row"
              onMouseEnter={() => setToolIdx(idx)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => { void launchToolInCenter(tool); }}
            >
              <span className="dispatch-tool-icon" aria-hidden="true">
                {tool.sourceKind === "agent_authored" ? "✦" : tool.sourceKind === "community_package" ? "◈" : "⌘"}
              </span>
              <span className="dispatch-mention-copy">
                <span className="dispatch-mention-title">{tool.title}</span>
                <span className="dispatch-mention-sub">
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
              <span className="dispatch-mention-badge">
                {tool.sourceKind === "builtin" ? "内置" : tool.sourceKind === "agent_authored" ? "伙伴自产" : "微工具"}
              </span>
            </div>
          ))}
        </div>
      )}

      <footer className="dispatch-footer launcher-status-bar">
        <div className="dispatch-footer-left">
          <SegmentedCapsule aria-label="派发方式（按 Tab 切换）" onMouseDown={(e) => e.preventDefault()}>
            <Button variant="capsule" aria-pressed={mode === "task"} onClick={() => setMode("task")}>
              后台派单
            </Button>
            <Button variant="capsule" aria-pressed={mode === "chat"} onClick={() => setMode("chat")}>
              立即对话
            </Button>
          </SegmentedCapsule>
          <span className="dispatch-tab-hint">Tab</span>
          {feedback && (
            <span className="dispatch-feedback" data-tone={feedback.tone} role="status">{feedback.text}</span>
          )}
        </div>
        <div className="dispatch-footer-right">
          {(activeRuns > 0 || pendingApprovals > 0) && (
            <Button variant="glass"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => { void openDesk({ section: "tasks" }); }}>
              {pendingApprovals > 0 ? `${pendingApprovals} 待批` : ""}
              {pendingApprovals > 0 && activeRuns > 0 ? " · " : ""}
              {activeRuns > 0 ? `${activeRuns} 运行中` : ""}
            </Button>
          )}
          <Button variant="glass"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => { void openDesk({ section: "chat" }); }}>
            指挥台 <ShortcutKeys keys={[mac ? "⌘" : "Ctrl", "↵"]} aria-hidden />
          </Button>
        </div>
      </footer>
    </main>
  );
}
