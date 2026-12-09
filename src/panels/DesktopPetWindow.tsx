import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type {
  AgentProfile,
  ApprovalRequest,
  InboxItem,
  MatterSummary,
  Snapshot,
} from "../../packages/agent/protocol.ts";
import {
  resolveDesktopPetMofli,
  type DesktopPetSettingsRecord,
} from "../settings/DesktopPetSettings";
import type { PartnerCompanionScene } from "./mofli-partner";
import { MATTER_PHASE_META } from "./PaperclipViews";
import { PartnerAvatar } from "./PartnerAvatar";
import "./desktop-pet.css";

interface GlobalPetBundle {
  activeOrgId: string | null;
  agents: AgentProfile[];
  matters: MatterSummary[];
  inbox: InboxItem[];
  pendingApprovals: ApprovalRequest[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
}

const COMPACT_SIZE = { width: 264, height: 256 };
const EXPANDED_SIZE = { width: 356, height: 438 };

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

function deriveQuickTaskTitle(text: string): string {
  const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? text.trim();
  const cleaned = firstLine.replace(/^[#>*\-\d.\s]+/, "").trim();
  if (!cleaned) return "桌面快速任务";
  return cleaned.length > 36 ? `${cleaned.slice(0, 36)}…` : cleaned;
}

interface PetAlertToast {
  id: string;
  kind: "completed" | "poke" | "error";
  title: string;
  detail?: string;
  target?: Record<string, unknown>;
}

export function DesktopPetWindow() {
  const [petSettings, setPetSettings] = useState<DesktopPetSettingsRecord>({
    name: "Keyline",
    showOnStartup: false,
    mofli: undefined,
  });
  const [bundle, setBundle] = useState<GlobalPetBundle | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [taskInput, setTaskInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [toast, setToast] = useState<PetAlertToast | null>(null);
  const [celebrating, setCelebrating] = useState(false);

  const toastTimerRef = useRef<number | null>(null);
  const celebrateTimerRef = useRef<number | null>(null);
  const prevActiveMattersRef = useRef<Map<string, string>>(new Map());
  const prevBusyTotalRef = useRef<number>(0);
  const pokeCountRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);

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

  const triggerCelebration = useCallback((durationMs = 5600) => {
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

  const loadBundle = useCallback(async () => {
    try {
      const next = await workspaceRpc<GlobalPetBundle>("channel_workspace_bundle", {
        channelId: "default",
      });
      setBundle(next);
      return next;
    } catch {
      return null;
    }
  }, []);

  const loadPetSettings = useCallback(async () => {
    try {
      const loaded = await invoke<DesktopPetSettingsRecord>("desktop_pet_settings");
      if (loaded) setPetSettings(loaded);
    } catch {
      // ignore
    }
  }, []);

  // Load independent app-level desktop pet settings + listen for live updates & global agent events
  useEffect(() => {
    let mounted = true;
    void loadPetSettings();
    void loadBundle();

    const unlisteners: (() => void)[] = [];
    void Promise.all([
      listen<DesktopPetSettingsRecord>("desktop-pet-config", (event) => {
        if (mounted && event.payload) setPetSettings(event.payload);
      }),
      listen<Snapshot>("agent-event", () => {
        if (mounted) void loadBundle();
      }),
      listen<{ visible: boolean }>("desktop-pet-state", (event) => {
        if (mounted && event.payload?.visible) {
          void loadPetSettings();
          void loadBundle();
        }
      }),
    ]).then((list) => {
      if (mounted) unlisteners.push(...list);
      else list.forEach((fn) => fn());
    });

    const timer = window.setInterval(() => {
      if (!document.hidden) void loadBundle();
    }, 6000);

    return () => {
      mounted = false;
      window.clearInterval(timer);
      unlisteners.forEach((fn) => fn());
    };
  }, [loadBundle, loadPetSettings]);

  // Resize smoothly (bottom-center anchored in Rust so pet never shifts position)
  useEffect(() => {
    const dims = expanded ? EXPANDED_SIZE : COMPACT_SIZE;
    void invoke("desktop_pet_resize", dims).catch(() => {});
    if (expanded) {
      window.setTimeout(() => {
        inputRef.current?.focus({ preventScroll: true });
      }, 60);
    }
  }, [expanded]);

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

  const petMofli = useMemo(
    () => resolveDesktopPetMofli(petSettings.mofli),
    [petSettings.mofli],
  );
  const petName = petSettings.name?.trim() || "Keyline";

  const agentsById = useMemo(
    () => new Map((bundle?.agents ?? []).map((a) => [a.id, a])),
    [bundle?.agents],
  );

  const activeMatters = useMemo(
    () => (bundle?.matters ?? []).filter(isActiveMatter),
    [bundle?.matters],
  );

  const recentCompletedMatters = useMemo(
    () => (bundle?.matters ?? [])
      .filter((m) => m.matterPhase === "completed")
      .slice(0, 3),
    [bundle?.matters],
  );

  const pendingApprovals = bundle?.pendingApprovals ?? [];
  const pendingInboxItems = useMemo(
    () => (bundle?.inbox ?? []).filter((item) => item.status === "pending"),
    [bundle?.inbox],
  );
  const urgentInboxItems = useMemo(
    () => pendingInboxItems.filter((item) => item.kind === "decision" || item.kind === "plan_review"),
    [pendingInboxItems],
  );
  const activeRunTotal = bundle?.activeRunCounts.total ?? 0;

  // Celebrate whenever any background task finishes or global busy runs complete
  useEffect(() => {
    const currentMatters = bundle?.matters ?? [];
    const prevMap = prevActiveMattersRef.current;
    if (prevMap.size > 0) {
      for (const [taskId, title] of prevMap.entries()) {
        const nowMatter = currentMatters.find((m) => m.task.id === taskId);
        if (nowMatter && nowMatter.matterPhase === "completed") {
          triggerCelebration(6000);
          showToast({
            id: `matter:${taskId}`,
            kind: "completed",
            title: "任务已完成",
            detail: title,
            target: { taskId },
          }, 9000);
          break;
        }
      }
    }
    const nextMap = new Map<string, string>();
    for (const m of currentMatters) {
      if (isActiveMatter(m)) nextMap.set(m.task.id, m.task.title);
    }
    prevActiveMattersRef.current = nextMap;
  }, [bundle?.matters, showToast, triggerCelebration]);

  useEffect(() => {
    if (prevBusyTotalRef.current > 0 && activeRunTotal === 0 && activeMatters.length === 0) {
      triggerCelebration(4200);
    }
    prevBusyTotalRef.current = activeRunTotal;
  }, [activeMatters.length, activeRunTotal, triggerCelebration]);

  const liveScene = useMemo<PartnerCompanionScene>(() => {
    if (pendingApprovals.length > 0 || urgentInboxItems.length > 0) return "waiting";
    if (submitting) return "loading";
    if (activeMatters.length > 0) return "tooling";
    if (activeRunTotal > 0) return "thinking";
    if (celebrating) return "completed";
    if (expanded && taskInput.trim().length > 0) return "typing";
    return "idle";
  }, [
    activeMatters.length,
    activeRunTotal,
    celebrating,
    expanded,
    pendingApprovals.length,
    submitting,
    taskInput,
    urgentInboxItems.length,
  ]);

  const openWorkspace = useCallback((target?: Record<string, unknown>) => {
    void invoke("agent_workspace_open", { target: target ?? null }).catch(() => {});
  }, []);

  const handleStartDragging = useCallback(() => {
    void getCurrentWindow().startDragging().catch(() => {});
  }, []);

  const handlePetTap = useCallback(() => {
    if (pendingApprovals.length > 0 || urgentInboxItems.length > 0) {
      openWorkspace({ section: "inbox" });
      return;
    }
    if (expanded) return;
    const lines = [
      activeMatters.length > 0
        ? `当前有 ${activeMatters.length} 件任务推进中，双击查看进度`
        : `${petName} 随时待命，双击我可以直接交代任务～`,
      pendingInboxItems.length > 0
        ? `收件箱有 ${pendingInboxItems.length} 项更新等你查看`
        : "目前没有待处理提醒，专心做事吧",
      "按住我可以拖到桌面任意角落哦",
    ];
    const text = lines[pokeCountRef.current % lines.length]!;
    pokeCountRef.current += 1;
    showToast({
      id: `poke:${Date.now()}`,
      kind: "poke",
      title: text,
    }, 2800);
  }, [
    activeMatters.length,
    expanded,
    openWorkspace,
    pendingApprovals.length,
    pendingInboxItems.length,
    petName,
    showToast,
    urgentInboxItems.length,
  ]);

  const handleDispatchTask = async (event: FormEvent) => {
    event.preventDefault();
    const text = taskInput.trim();
    if (!text || submitting) return;
    setSubmitting(true);
    setTaskInput("");
    try {
      const created = await workspaceRpc<MatterSummary>("matter_create", {
        ...(bundle?.activeOrgId ? { orgId: bundle.activeOrgId } : {}),
        requestId: crypto.randomUUID(),
        title: deriveQuickTaskTitle(text),
        text,
      });
      await loadBundle();
      showToast({
        id: `dispatched:${created.task.id}`,
        kind: "completed",
        title: "已派发后台任务",
        detail: created.task.title,
        target: { taskId: created.task.id },
      }, 4500);
    } catch (failure) {
      setTaskInput(text);
      showToast({
        id: `err:${Date.now()}`,
        kind: "error",
        title: "派发失败",
        detail: typeof failure === "string" ? failure : "请确认 Keyline 中至少有一位就绪伙伴",
      }, 4200);
    } finally {
      setSubmitting(false);
    }
  };

  // Global status pill in expanded header
  const hubStatusText = pendingApprovals.length > 0 || urgentInboxItems.length > 0
    ? `${Math.max(pendingApprovals.length, urgentInboxItems.length)} 项待拍板`
    : activeMatters.length > 0
      ? `${activeMatters.length} 件任务进行中`
      : activeRunTotal > 0
        ? `${activeRunTotal} 项运行中`
        : pendingInboxItems.length > 0
          ? `${pendingInboxItems.length} 项待验收`
          : "待命中";

  // Compact floating bubble priority: urgent approval -> toast -> active tasks -> active runs -> pending deliverables
  const compactBubble = useMemo(() => {
    if (expanded) return null;
    if (pendingApprovals.length > 0 || urgentInboxItems.length > 0) {
      const count = Math.max(pendingApprovals.length, urgentInboxItems.length);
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
    if (activeMatters.length > 0) {
      const first = activeMatters[0]!;
      return {
        tone: "busy" as const,
        title: activeMatters.length === 1 ? first.task.title : `${activeMatters.length} 件任务推进中`,
        detail: activeMatters.length === 1
          ? (MATTER_PHASE_META[first.matterPhase]?.label ?? "推进中") + " · 点击查看 →"
          : "双击查看全部任务进度",
        onClick: () => openWorkspace({ taskId: first.task.id }),
      };
    }
    if (activeRunTotal > 0) {
      return {
        tone: "busy" as const,
        title: `Keyline 正在处理 ${activeRunTotal} 项请求`,
        detail: "打开指挥台查看 →",
        onClick: () => openWorkspace({ section: "chat" }),
      };
    }
    if (pendingInboxItems.length > 0) {
      return {
        tone: "ready" as const,
        title: `${pendingInboxItems.length} 项成果待验收`,
        detail: "打开收件箱 →",
        onClick: () => openWorkspace({ section: "inbox" }),
      };
    }
    return null;
  }, [
    activeMatters,
    activeRunTotal,
    expanded,
    openWorkspace,
    pendingApprovals.length,
    pendingInboxItems.length,
    toast,
    urgentInboxItems.length,
  ]);

  const hasHubItems =
    pendingApprovals.length > 0
    || urgentInboxItems.length > 0
    || activeMatters.length > 0
    || pendingInboxItems.length > 0
    || recentCompletedMatters.length > 0;

  return (
    <div className="dp-root" data-expanded={expanded || undefined}>
      {/* Expanded App-Level Keyline Mini Hub (Global Task Radar + Quick Dispatch) */}
      {expanded && (
        <section className="dp-mini-card" aria-label="Keyline 桌面动态与快捷任务">
          <header className="dp-mini-head" data-tauri-drag-region="">
            <div className="dp-mini-brand">
              <span className="dp-mini-partner-name">{petName}</span>
              <span
                className="dp-mini-status-pill"
                data-tone={
                  pendingApprovals.length > 0 || urgentInboxItems.length > 0
                    ? "warn"
                    : activeMatters.length > 0 || activeRunTotal > 0
                      ? "busy"
                      : "neutral"
                }
              >
                {hubStatusText}
              </span>
            </div>

            <div className="dp-mini-head-actions">
              <button
                type="button"
                className="dp-mini-icon-btn"
                title="桌宠形象与设置"
                aria-label="桌宠设置"
                onClick={() => openWorkspace({ section: "settings", settingsPage: "desktop-pet" })}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="8" cy="8" r="2.1" />
                  <path d="M8 2.3v1.4m0 8.6v1.4M2.3 8h1.4m8.6 0h1.4M4 4l1 1m6 6 1 1M12 4l-1 1m-6 6-1 1" />
                </svg>
              </button>
              <button
                type="button"
                className="dp-mini-icon-btn"
                title="打开 Keyline 指挥台"
                aria-label="打开 Keyline 指挥台"
                onClick={() => openWorkspace()}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M6.8 3.2H4a1.2 1.2 0 0 0-1.2 1.2V12A1.2 1.2 0 0 0 4 13.2h7.6a1.2 1.2 0 0 0 1.2-1.2V9.2" />
                  <path d="M9.5 2.8h3.7v3.7M13.2 2.8 7.6 8.4" />
                </svg>
              </button>
              <button
                type="button"
                className="dp-mini-icon-btn"
                title="收起面板 (Esc)"
                aria-label="收起面板"
                onClick={() => setExpanded(false)}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                  <path d="M3.5 8h9" />
                </svg>
              </button>
            </div>
          </header>

          <div className="dp-mini-feed">
            {!hasHubItems ? (
              <div className="dp-mini-empty">
                当前没有待处理提醒或后台任务。直接在下方输入想推进的事情，Keyline 会自动分派处理。
              </div>
            ) : (
              <>
                {(pendingApprovals.length > 0 || urgentInboxItems.length > 0) && (
                  <div className="dp-hub-group">
                    <div className="dp-hub-group-label">待你拍板</div>
                    <button
                      type="button"
                      className="dp-hub-item"
                      data-tone="warn"
                      onClick={() => openWorkspace({ section: "inbox" })}
                    >
                      <span className="dp-status-dot" data-tone="warn" />
                      <div className="dp-hub-item-copy">
                        <strong>
                          {pendingApprovals[0]?.title
                            || urgentInboxItems[0]?.title
                            || `有 ${Math.max(pendingApprovals.length, urgentInboxItems.length)} 项审批待确认`}
                        </strong>
                        <span>点击前往收件箱确认 →</span>
                      </div>
                    </button>
                  </div>
                )}

                {activeMatters.length > 0 && (
                  <div className="dp-hub-group">
                    <div className="dp-hub-group-label">推进中 ({activeMatters.length})</div>
                    {activeMatters.slice(0, 4).map((matter) => {
                      const owner = agentsById.get(matter.ownerAgentId);
                      const phase = MATTER_PHASE_META[matter.matterPhase]?.label ?? "推进中";
                      return (
                        <button
                          key={matter.task.id}
                          type="button"
                          className="dp-hub-item"
                          data-tone="busy"
                          onClick={() => openWorkspace({ taskId: matter.task.id })}
                        >
                          <span className="dp-status-dot" data-tone="busy" />
                          <div className="dp-hub-item-copy">
                            <strong>{matter.task.title}</strong>
                            <span>
                              {phase}
                              {owner ? ` · ${owner.name}` : ""}
                              {matter.progressTotal > 0 ? ` · ${matter.progressDone}/${matter.progressTotal}` : ""}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}

                {pendingInboxItems.length > urgentInboxItems.length && (
                  <div className="dp-hub-group">
                    <div className="dp-hub-group-label">待验收交付</div>
                    <button
                      type="button"
                      className="dp-hub-item"
                      data-tone="ready"
                      onClick={() => openWorkspace({ section: "inbox" })}
                    >
                      <span className="dp-status-dot" data-tone="ready" />
                      <div className="dp-hub-item-copy">
                        <strong>{pendingInboxItems.length - urgentInboxItems.length} 项任务成果待查阅</strong>
                        <span>打开收件箱验收 →</span>
                      </div>
                    </button>
                  </div>
                )}

                {activeMatters.length === 0 && recentCompletedMatters.length > 0 && (
                  <div className="dp-hub-group">
                    <div className="dp-hub-group-label">最近完成</div>
                    {recentCompletedMatters.map((matter) => (
                      <button
                        key={matter.task.id}
                        type="button"
                        className="dp-hub-item"
                        onClick={() => openWorkspace({ taskId: matter.task.id })}
                      >
                        <span className="dp-status-dot" data-tone="ready" />
                        <div className="dp-hub-item-copy">
                          <strong>{matter.task.title}</strong>
                          <span>已完成 · 点击查看交付 →</span>
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>

          <form className="dp-mini-composer" onSubmit={(e) => { void handleDispatchTask(e); }}>
            <input
              ref={inputRef}
              type="text"
              className="dp-mini-input"
              value={taskInput}
              disabled={submitting}
              placeholder="快速交代一件新任务，回车派发…"
              onChange={(e) => setTaskInput(e.target.value)}
            />
            <button
              type="submit"
              className="dp-mini-send-btn"
              disabled={submitting || !taskInput.trim()}
              aria-label="派发任务"
              title="派发后台任务 (Enter)"
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M8 12.5V3.5M4.2 7.3 8 3.5l3.8 3.8" />
              </svg>
            </button>
          </form>
        </section>
      )}

      {/* Compact Floating Global Task / Greeting Speech Bubble */}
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

      {/* Independent Keyline Mofli Pet + Software-Level Hover Dock */}
      <div className="dp-pet-anchor">
        <PartnerAvatar
          agent={{ name: petName }}
          mofliConfig={petMofli}
          size="pet"
          interactive
          windowGaze
          scene={liveScene}
          onPetTap={handlePetTap}
          onPetDoubleClick={() => setExpanded((v) => !v)}
          onWindowDragStart={handleStartDragging}
          title={`${petName} · 拖拽移动 · 单击互动 · 双击展开任务动态与快捷派发`}
        />

        <div className="dp-hover-dock" role="toolbar" aria-label="Keyline 桌宠操作">
          <button
            type="button"
            className="dp-dock-btn"
            data-active={expanded || undefined}
            title={expanded ? "收起任务动态" : "任务动态与快捷交代"}
            aria-label={expanded ? "收起任务动态" : "任务动态与快捷交代"}
            onClick={() => setExpanded((v) => !v)}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M8.7 2.2 4.2 8.7h3.6l-.5 5.1 4.5-6.5H8.2l.5-5.1Z" />
            </svg>
          </button>
          <button
            type="button"
            className="dp-dock-btn"
            title="打开 Keyline 指挥台"
            aria-label="打开 Keyline 指挥台"
            onClick={() => openWorkspace()}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M6.8 3.2H4a1.2 1.2 0 0 0-1.2 1.2V12A1.2 1.2 0 0 0 4 13.2h7.6a1.2 1.2 0 0 0 1.2-1.2V9.2" />
              <path d="M9.5 2.8h3.7v3.7M13.2 2.8 7.6 8.4" />
            </svg>
          </button>
          <button
            type="button"
            className="dp-dock-btn"
            title="定制桌宠形象与设置"
            aria-label="桌宠设置"
            onClick={() => openWorkspace({ section: "settings", settingsPage: "desktop-pet" })}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="8" cy="8" r="2.1" />
              <path d="M8 2.3v1.4m0 8.6v1.4M2.3 8h1.4m8.6 0h1.4M4 4l1 1m6 6 1 1M12 4l-1 1m-6 6-1 1" />
            </svg>
          </button>
          <button
            type="button"
            className="dp-dock-btn"
            title="隐藏桌宠"
            aria-label="隐藏桌宠"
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
