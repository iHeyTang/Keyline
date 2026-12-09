import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type {
  AgentProfile,
  ApprovalRequest,
  Channel,
  InboxItem,
  MatterSummary,
  Run,
  Snapshot,
} from "../../packages/agent/protocol.ts";
import { buildRunExecutionTrace, summarizeExecutionTrace } from "../../packages/agent/execution-trace.ts";
import { AgentMarkdown } from "./AgentMarkdown";
import { findCanonicalDirectChannel } from "./chat-channel-model";
import { derivePartnerCompanionScene } from "./mofli-partner";
import { PartnerAvatar } from "./PartnerAvatar";
import "./desktop-pet.css";

interface PetWorkspaceBundle {
  channelId: string;
  activeOrgId: string | null;
  secretaryAgentId: string;
  agents: AgentProfile[];
  channels: Channel[];
  matters: MatterSummary[];
  inbox: InboxItem[];
  pendingApprovals: ApprovalRequest[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
  snapshot: Snapshot;
}

const COMPACT_SIZE = { width: 264, height: 256 };
const EXPANDED_SIZE = { width: 356, height: 458 };
const STORAGE_AGENT_KEY = "keyline.desktopPet.agentId";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function isActiveMatter(matter: MatterSummary): boolean {
  return (
    matter.matterPhase === "triaged"
    || matter.matterPhase === "planning"
    || matter.matterPhase === "running"
    || matter.matterPhase === "recovering"
    || matter.matterPhase === "finalizing"
  );
}

interface PetAlertToast {
  id: string;
  kind: "completed" | "poke" | "error";
  title: string;
  detail?: string;
  target?: Record<string, unknown>;
}

export function DesktopPetWindow() {
  const [bundle, setBundle] = useState<PetWorkspaceBundle | null>(null);
  const [preferredAgentId, setPreferredAgentId] = useState<string>(() => {
    try {
      return localStorage.getItem(STORAGE_AGENT_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const [channelId, setChannelId] = useState<string>("default");
  const [expanded, setExpanded] = useState(false);
  const [inputText, setInputText] = useState("");
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [toast, setToast] = useState<PetAlertToast | null>(null);
  const [celebrating, setCelebrating] = useState(false);
  const [partnerMenuOpen, setPartnerMenuOpen] = useState(false);

  const toastTimerRef = useRef<number | null>(null);
  const celebrateTimerRef = useRef<number | null>(null);
  const prevRunningRunIdRef = useRef<string | null>(null);
  const prevActiveMatterIdsRef = useRef<Map<string, string>>(new Map());
  const pokeCountRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const feedRef = useRef<HTMLDivElement>(null);

  const showToast = useCallback((next: PetAlertToast, durationMs = 5500) => {
    setToast(next);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast((curr) => (curr?.id === next.id ? null : curr));
      toastTimerRef.current = null;
    }, durationMs);
  }, []);

  const triggerCelebration = useCallback((durationMs = 5200) => {
    setCelebrating(true);
    if (celebrateTimerRef.current !== null) {
      window.clearTimeout(celebrateTimerRef.current);
    }
    celebrateTimerRef.current = window.setTimeout(() => {
      setCelebrating(false);
      celebrateTimerRef.current = null;
    }, durationMs);
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    if (celebrateTimerRef.current !== null) window.clearTimeout(celebrateTimerRef.current);
  }, []);

  const persistAgentId = useCallback((agentId: string) => {
    setPreferredAgentId(agentId);
    try {
      localStorage.setItem(STORAGE_AGENT_KEY, agentId);
    } catch {
      // ignore
    }
  }, []);

  const loadBundle = useCallback(async (targetChannelId?: string) => {
    const cid = targetChannelId ?? channelId;
    try {
      const next = await workspaceRpc<PetWorkspaceBundle>("channel_workspace_bundle", {
        channelId: cid,
      });
      setBundle(next);
      return next;
    } catch {
      return null;
    }
  }, [channelId]);

  // Receive initial agent hint from Rust when opened from Workspace
  useEffect(() => {
    let mounted = true;
    void invoke<string | null>("desktop_pet_take_agent")
      .then((agentId) => {
        if (mounted && agentId) persistAgentId(agentId);
      })
      .catch(() => {});

    const unlisteners: (() => void)[] = [];
    void Promise.all([
      listen<string>("desktop-pet-agent", (event) => {
        if (mounted && typeof event.payload === "string" && event.payload.trim()) {
          persistAgentId(event.payload.trim());
        }
      }),
      listen<Snapshot>("agent-event", () => {
        if (mounted) void loadBundle();
      }),
      listen<{ visible: boolean }>("desktop-pet-state", (event) => {
        if (mounted && event.payload?.visible) {
          void loadBundle();
        }
      }),
    ]).then((list) => {
      if (mounted) unlisteners.push(...list);
      else list.forEach((fn) => fn());
    });

    return () => {
      mounted = false;
      unlisteners.forEach((fn) => fn());
    };
  }, [loadBundle, persistAgentId]);

  // Initial load + gentle 6s background refresh so matter/inbox updates appear promptly
  useEffect(() => {
    void loadBundle(channelId);
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadBundle(channelId);
    }, 6000);
    return () => window.clearInterval(timer);
  }, [channelId, loadBundle]);

  // Sync window size smoothly whenever expanded toggles (bottom-center anchored in Rust)
  useEffect(() => {
    const dims = expanded ? EXPANDED_SIZE : COMPACT_SIZE;
    void invoke("desktop_pet_resize", dims).catch(() => {});
    if (expanded) {
      window.setTimeout(() => {
        inputRef.current?.focus({ preventScroll: true });
      }, 60);
    } else {
      setPartnerMenuOpen(false);
    }
  }, [expanded]);

  // Collapse on Escape in expanded mode
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && expanded) {
        e.preventDefault();
        setExpanded(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded]);

  const activeAgents = useMemo(
    () => (bundle?.agents ?? []).filter((a) => !a.archived),
    [bundle?.agents],
  );

  const activePartner = useMemo(() => {
    if (activeAgents.length === 0) return undefined;
    if (preferredAgentId) {
      const found = activeAgents.find((a) => a.id === preferredAgentId);
      if (found) return found;
    }
    if (bundle?.secretaryAgentId) {
      const sec = activeAgents.find((a) => a.id === bundle.secretaryAgentId);
      if (sec) return sec;
    }
    return activeAgents.find((a) => a.isSecretary) ?? activeAgents[0];
  }, [activeAgents, bundle?.secretaryAgentId, preferredAgentId]);

  // Ensure direct channel is synced to the currently active desktop partner
  useEffect(() => {
    if (!bundle || !activePartner) return;
    const canonical = findCanonicalDirectChannel(bundle.channels, activePartner.id);
    if (canonical) {
      if (canonical.id !== channelId) setChannelId(canonical.id);
      return;
    }
    // Create canonical direct channel on demand if missing
    void workspaceRpc<Channel>("channel_upsert", {
      kind: "direct",
      title: activePartner.name,
      primaryAgentId: activePartner.id,
      ...(bundle.activeOrgId ? { orgId: bundle.activeOrgId } : {}),
    })
      .then((created) => {
        if (created?.id) setChannelId(created.id);
      })
      .catch(() => {});
  }, [activePartner, bundle, channelId]);

  const runningRun = useMemo<Run | undefined>(
    () => bundle?.snapshot.runs.find((r) => r.status === "running"),
    [bundle?.snapshot.runs],
  );

  const activeMatters = useMemo(
    () => (bundle?.matters ?? []).filter(isActiveMatter),
    [bundle?.matters],
  );

  const pendingApprovals = bundle?.pendingApprovals ?? [];
  const pendingInboxCount = useMemo(
    () => (bundle?.inbox ?? []).filter((item) => item.status === "pending").length,
    [bundle?.inbox],
  );
  const urgentInboxCount = useMemo(
    () => (bundle?.inbox ?? []).filter((item) => item.status === "pending" && (item.kind === "decision" || item.kind === "plan_review")).length,
    [bundle?.inbox],
  );

  // Detect newly completed direct run or background matter and celebrate on desktop!
  useEffect(() => {
    const prevRunId = prevRunningRunIdRef.current;
    if (runningRun) {
      prevRunningRunIdRef.current = runningRun.id;
    } else if (prevRunId) {
      prevRunningRunIdRef.current = null;
      const finished = bundle?.snapshot.runs.find((r) => r.id === prevRunId);
      if (finished?.status === "completed") {
        triggerCelebration(5200);
        if (!expanded) {
          showToast({
            id: `run:${finished.id}`,
            kind: "completed",
            title: `${activePartner?.name ?? "伙伴"} 已回复`,
            detail: "点击展开查看",
          }, 7000);
        }
      }
    }
  }, [activePartner?.name, bundle?.snapshot.runs, expanded, runningRun, showToast, triggerCelebration]);

  useEffect(() => {
    const currentMatters = bundle?.matters ?? [];
    const prevMap = prevActiveMatterIdsRef.current;
    if (prevMap.size > 0) {
      for (const [taskId, title] of prevMap.entries()) {
        const nowMatter = currentMatters.find((m) => m.task.id === taskId);
        if (nowMatter && nowMatter.matterPhase === "completed") {
          triggerCelebration(6000);
          showToast({
            id: `matter:${taskId}`,
            kind: "completed",
            title: `任务已完成`,
            detail: title,
            target: { section: "tasks", matterId: taskId },
          }, 9000);
          break;
        }
      }
    }
    const nextMap = new Map<string, string>();
    for (const m of currentMatters) {
      if (isActiveMatter(m)) nextMap.set(m.task.id, m.task.title);
    }
    prevActiveMatterIdsRef.current = nextMap;
  }, [bundle?.matters, showToast, triggerCelebration]);

  // Recent messages for GPT-Mini quick feed
  const recentMessages = useMemo(() => {
    const msgs = (bundle?.snapshot.messages ?? []).filter((m) => m.text.trim().length > 0);
    return msgs.slice(-4);
  }, [bundle?.snapshot.messages]);

  useEffect(() => {
    if (expanded && feedRef.current) {
      feedRef.current.scrollTop = feedRef.current.scrollHeight;
    }
  }, [expanded, recentMessages, runningRun?.id, runningRun?.updatedAt]);

  const activeRunReplies = useMemo(() => {
    if (!runningRun || !bundle) return [];
    return bundle.snapshot.messages.filter(
      (m) => m.runId === runningRun.id && m.role === "assistant" && m.text.trim().length > 0,
    );
  }, [bundle, runningRun]);

  const liveScene = useMemo(() => {
    if (pendingApprovals.length > 0 || urgentInboxCount > 0) return "waiting" as const;
    if (runningRun) {
      return derivePartnerCompanionScene({
        run: runningRun,
        finalReplyText: activeRunReplies.map((m) => m.text).join("\n\n"),
        hasVisibleReply: activeRunReplies.length > 0,
        sending,
      });
    }
    if (activeMatters.length > 0) return "tooling" as const;
    if (celebrating) return "completed" as const;
    if (sending) return "loading" as const;
    if (expanded && inputText.trim().length > 0) return "typing" as const;
    return "idle" as const;
  }, [
    activeMatters.length,
    activeRunReplies,
    celebrating,
    expanded,
    inputText,
    pendingApprovals.length,
    runningRun,
    sending,
    urgentInboxCount,
  ]);

  const liveRunningLabel = useMemo(() => {
    if (!runningRun) return null;
    const trace = buildRunExecutionTrace(runningRun, undefined, activeRunReplies.map((m) => m.text).join("\n\n"));
    return summarizeExecutionTrace(runningRun, trace, Date.now(), { includeDuration: false }) || "正在处理…";
  }, [activeRunReplies, runningRun]);

  const openWorkspace = useCallback((target?: Record<string, unknown>) => {
    void invoke("agent_workspace_open", { target: target ?? null }).catch(() => {});
  }, []);

  const handleOpenLink = useCallback((href: string) => {
    void invoke("agent_open_link", { url: href }).catch(() => {});
  }, []);

  const handleCyclePartner = useCallback(() => {
    if (activeAgents.length <= 1 || !activePartner) return;
    const idx = activeAgents.findIndex((a) => a.id === activePartner.id);
    const next = activeAgents[(idx + 1) % activeAgents.length]!;
    persistAgentId(next.id);
    showToast({
      id: `switch:${next.id}:${Date.now()}`,
      kind: "poke",
      title: `已切换到 ${next.name}`,
      detail: next.roleTitle || next.description || undefined,
    }, 2400);
  }, [activeAgents, activePartner, persistAgentId, showToast]);

  const handlePetTap = useCallback(() => {
    if (pendingApprovals.length > 0 || urgentInboxCount > 0) {
      openWorkspace({ section: "inbox" });
      return;
    }
    if (expanded) return;
    const partnerName = activePartner?.name ?? "伙伴";
    const lines = [
      `${partnerName} 在岗，双击我可以快速聊聊～`,
      activeMatters.length > 0
        ? `当前有 ${activeMatters.length} 件任务推进中`
        : "有什么灵感或待办，随时交代我",
      "按住我可以拖到桌面任意角落哦",
    ];
    const text = lines[pokeCountRef.current % lines.length]!;
    pokeCountRef.current += 1;
    showToast({
      id: `poke:${Date.now()}`,
      kind: "poke",
      title: text,
    }, 2800);
  }, [activeMatters.length, activePartner?.name, expanded, openWorkspace, pendingApprovals.length, showToast, urgentInboxCount]);

  const handleStartDragging = useCallback(() => {
    void getCurrentWindow().startDragging().catch(() => {});
  }, []);

  const handleSendQuickMessage = async (event: FormEvent) => {
    event.preventDefault();
    const text = inputText.trim();
    if (!text || sending || runningRun) return;
    setSending(true);
    setInputText("");
    try {
      await invoke("agent_send", {
        request: {
          requestId: crypto.randomUUID(),
          text,
          attachments: [],
          channelId,
          mentions: activePartner ? [activePartner.id] : [],
        },
      });
      await loadBundle(channelId);
    } catch (failure) {
      setInputText(text);
      showToast({
        id: `err:${Date.now()}`,
        kind: "error",
        title: "发送失败",
        detail: typeof failure === "string" ? failure : "请确认该伙伴的执行引擎已就绪",
      }, 4000);
    } finally {
      setSending(false);
    }
  };

  const handleStopRun = async () => {
    if (!runningRun || stopping) return;
    setStopping(true);
    try {
      await invoke("agent_stop", { runId: runningRun.id });
      await loadBundle(channelId);
    } finally {
      setStopping(false);
    }
  };

  // Compact floating bubble priority: urgent approval -> toast -> live run/task status
  const compactBubble = useMemo(() => {
    if (expanded) return null;
    if (pendingApprovals.length > 0 || urgentInboxCount > 0) {
      const count = Math.max(pendingApprovals.length, urgentInboxCount);
      return {
        tone: "warn" as const,
        title: `有 ${count} 项待你拍板`,
        detail: "点击前往收件箱处理 →",
        onClick: () => openWorkspace({ section: "inbox" }),
      };
    }
    if (toast) {
      return {
        tone: toast.kind === "completed" ? ("ready" as const) : toast.kind === "error" ? ("error" as const) : ("neutral" as const),
        title: toast.title,
        detail: toast.detail,
        onClick: () => {
          if (toast.target) openWorkspace(toast.target);
          else if (toast.kind === "completed") setExpanded(true);
          setToast(null);
        },
      };
    }
    if (runningRun) {
      return {
        tone: "busy" as const,
        title: `${activePartner?.name ?? "伙伴"} · ${liveRunningLabel}`,
        detail: "点击查看进度",
        onClick: () => setExpanded(true),
      };
    }
    if (activeMatters.length > 0) {
      const first = activeMatters[0]!;
      return {
        tone: "busy" as const,
        title: activeMatters.length === 1 ? first.task.title : `${activeMatters.length} 件任务推进中`,
        detail: "查看任务详情 →",
        onClick: () => openWorkspace({ section: "tasks", matterId: first.task.id }),
      };
    }
    if (pendingInboxCount > 0) {
      return {
        tone: "ready" as const,
        title: `${pendingInboxCount} 项成果待验收`,
        detail: "打开收件箱 →",
        onClick: () => openWorkspace({ section: "inbox" }),
      };
    }
    return null;
  }, [
    activeMatters,
    activePartner?.name,
    expanded,
    liveRunningLabel,
    openWorkspace,
    pendingApprovals.length,
    pendingInboxCount,
    runningRun,
    toast,
    urgentInboxCount,
  ]);

  return (
    <div className="dp-root" data-expanded={expanded || undefined}>
      {/* Expanded GPT-Mini Quick Chat Card (grows upward cleanly above pet) */}
      {expanded && (
        <section className="dp-mini-card" aria-label="桌面快捷对话">
          <header className="dp-mini-head" data-tauri-drag-region="">
            <div className="dp-mini-partner-wrap">
              <button
                type="button"
                className="dp-mini-partner-btn"
                onClick={() => setPartnerMenuOpen((v) => !v)}
                disabled={activeAgents.length <= 1}
                title={activeAgents.length > 1 ? "切换桌面伙伴" : undefined}
              >
                <span className="dp-mini-partner-name">{activePartner?.name ?? "伙伴"}</span>
                {activeAgents.length > 1 && (
                  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="m4.5 6.5 3.5 3.5 3.5-3.5" />
                  </svg>
                )}
              </button>
              {partnerMenuOpen && activeAgents.length > 1 && (
                <div className="dp-mini-partner-menu" role="menu">
                  {activeAgents.map((ag) => (
                    <button
                      key={ag.id}
                      type="button"
                      role="menuitem"
                      className="dp-mini-partner-item"
                      data-active={ag.id === activePartner?.id || undefined}
                      onClick={() => {
                        persistAgentId(ag.id);
                        setPartnerMenuOpen(false);
                      }}
                    >
                      <PartnerAvatar agent={ag} size="xs" />
                      <span>{ag.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="dp-mini-head-actions">
              <button
                type="button"
                className="dp-mini-icon-btn"
                title="在指挥台打开完整对话"
                aria-label="在指挥台打开"
                onClick={() => openWorkspace({
                  section: "chat",
                  channelId,
                  ...(activePartner ? { agentId: activePartner.id } : {}),
                })}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M6.8 3.2H4a1.2 1.2 0 0 0-1.2 1.2V12A1.2 1.2 0 0 0 4 13.2h7.6a1.2 1.2 0 0 0 1.2-1.2V9.2" />
                  <path d="M9.5 2.8h3.7v3.7M13.2 2.8 7.6 8.4" />
                </svg>
              </button>
              <button
                type="button"
                className="dp-mini-icon-btn"
                title="收起对话窗 (Esc)"
                aria-label="收起对话窗"
                onClick={() => setExpanded(false)}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                  <path d="M3.5 8h9" />
                </svg>
              </button>
            </div>
          </header>

          {(pendingApprovals.length > 0 || activeMatters.length > 0) && (
            <button
              type="button"
              className="dp-mini-status-strip"
              data-tone={pendingApprovals.length > 0 ? "warn" : "busy"}
              onClick={() => openWorkspace(
                pendingApprovals.length > 0
                  ? { section: "inbox" }
                  : { section: "tasks", matterId: activeMatters[0]!.task.id },
              )}
            >
              <span className="dp-status-dot" data-tone={pendingApprovals.length > 0 ? "warn" : "busy"} />
              <span className="dp-mini-status-text">
                {pendingApprovals.length > 0
                  ? `有 ${pendingApprovals.length} 项审批待确认`
                  : `${activeMatters.length} 件后台任务推进中`}
              </span>
              <span className="dp-mini-status-arrow">→</span>
            </button>
          )}

          <div className="dp-mini-feed" ref={feedRef}>
            {recentMessages.length === 0 && !runningRun ? (
              <div className="dp-mini-empty">
                直接发句话给 {activePartner?.name ?? "伙伴"}，或者随时交代后台任务。
              </div>
            ) : (
              <>
                {recentMessages.map((msg) => (
                  <div key={msg.id} className="dp-mini-msg" data-role={msg.role}>
                    {msg.role === "assistant" ? (
                      <AgentMarkdown text={msg.text} incomplete={runningRun?.id === msg.runId} onOpenLink={handleOpenLink} />
                    ) : (
                      <span>{msg.text}</span>
                    )}
                  </div>
                ))}
                {runningRun && activeRunReplies.length === 0 && (
                  <div className="dp-mini-live-line" role="status">
                    <span className="dp-status-dot" data-tone="busy" />
                    <span>{liveRunningLabel}</span>
                  </div>
                )}
              </>
            )}
          </div>

          <form className="dp-mini-composer" onSubmit={(e) => { void handleSendQuickMessage(e); }}>
            <input
              ref={inputRef}
              type="text"
              className="dp-mini-input"
              value={inputText}
              disabled={sending}
              placeholder={`给 ${activePartner?.name ?? "伙伴"} 发消息…`}
              onChange={(e) => setInputText(e.target.value)}
            />
            {runningRun ? (
              <button
                type="button"
                className="dp-mini-send-btn"
                data-stop="true"
                disabled={stopping}
                aria-label="停止"
                title="停止"
                onClick={() => { void handleStopRun(); }}
              >
                <svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                  <rect x="2" y="2" width="8" height="8" rx="1.6" />
                </svg>
              </button>
            ) : (
              <button
                type="submit"
                className="dp-mini-send-btn"
                disabled={sending || !inputText.trim()}
                aria-label="发送"
                title="发送 (Enter)"
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M8 12.5V3.5M4.2 7.3 8 3.5l3.8 3.8" />
                </svg>
              </button>
            )}
          </form>
        </section>
      )}

      {/* Compact Floating Task / Greeting Speech Bubble (when not expanded) */}
      {!expanded && (
        <div className="dp-bubble-slot">
          {compactBubble && (
            <button
              type="button"
              className="dp-bubble"
              data-tone={compactBubble.tone}
              onClick={compactBubble.onClick}
            >
              <span className="dp-bubble-title">{compactBubble.title}</span>
              {compactBubble.detail && <span className="dp-bubble-detail">{compactBubble.detail}</span>}
            </button>
          )}
        </div>
      )}

      {/* Anchored Interactive Floating Mofli Pet + Hover Pill Dock */}
      <div className="dp-pet-anchor">
        <PartnerAvatar
          agent={activePartner}
          size="pet"
          interactive
          windowGaze
          scene={liveScene}
          onPetTap={handlePetTap}
          onPetDoubleClick={() => setExpanded((v) => !v)}
          onWindowDragStart={handleStartDragging}
          title={`${activePartner?.name ?? "伙伴"} · 拖拽移动 · 点击互动 · 双击快捷对话`}
        />

        <div className="dp-hover-dock" role="toolbar" aria-label="桌面伙伴操作">
          <button
            type="button"
            className="dp-dock-btn"
            data-active={expanded || undefined}
            title={expanded ? "收起快捷对话" : "快捷对话"}
            aria-label={expanded ? "收起快捷对话" : "快捷对话"}
            onClick={() => setExpanded((v) => !v)}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 4.2A1.7 1.7 0 0 1 4.7 2.5h6.6A1.7 1.7 0 0 1 13 4.2v4.6a1.7 1.7 0 0 1-1.7 1.7H6.8L3.8 13v-2.5H4.7A1.7 1.7 0 0 1 3 8.8V4.2Z" />
            </svg>
          </button>
          <button
            type="button"
            className="dp-dock-btn"
            title="打开 Keyline 指挥台"
            aria-label="打开指挥台"
            onClick={() => openWorkspace({
              section: "chat",
              channelId,
              ...(activePartner ? { agentId: activePartner.id } : {}),
            })}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M6.8 3.2H4a1.2 1.2 0 0 0-1.2 1.2V12A1.2 1.2 0 0 0 4 13.2h7.6a1.2 1.2 0 0 0 1.2-1.2V9.2" />
              <path d="M9.5 2.8h3.7v3.7M13.2 2.8 7.6 8.4" />
            </svg>
          </button>
          {activeAgents.length > 1 && (
            <button
              type="button"
              className="dp-dock-btn"
              title="切换桌面伙伴"
              aria-label="切换伙伴"
              onClick={handleCyclePartner}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 5.8h9.2L9.8 3.4M13 10.2H3.8l2.4 2.4" />
              </svg>
            </button>
          )}
          <button
            type="button"
            className="dp-dock-btn"
            title="隐藏桌面伙伴"
            aria-label="隐藏桌面伙伴"
            onClick={() => { void invoke("desktop_pet_hide").catch(() => {}); }}
          >
            <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" aria-hidden="true">
              <path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}
