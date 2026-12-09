import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type {
  AgentProfile,
  ApprovalRequest,
  InboxItem,
  LiveRunSummary,
  MatterSummary,
  RunPhase,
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
  approvals: ApprovalRequest[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
  liveRuns?: LiveRunSummary[];
}

interface TrackedLiveRun {
  id: string;
  channelId: string;
  agentId?: string;
  phase: RunPhase;
  kind: "chat" | "task";
  backgroundTaskId?: string;
  activeToolLabel?: string;
  startedAt: number;
}

interface RecentCompletion {
  id: string;
  kind: "chat" | "task";
  title: string;
  detail: string;
  target: Record<string, unknown>;
  at: number;
}

interface PetAlertToast {
  id: string;
  kind: "completed" | "poke" | "error";
  title: string;
  detail?: string;
  target?: Record<string, unknown>;
}

const IDLE_SIZE = { width: 108, height: 126 };
const BUBBLE_SIZE = { width: 256, height: 214 };
const EXPANDED_SIZE = { width: 356, height: 438 };

type PetWindowMode = "idle" | "bubble" | "expanded";

interface PetResizeLayout {
  alignX: "left" | "center" | "right";
  alignY: "top" | "bottom";
}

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

function cleanPlainExcerpt(text: string | undefined, maxChars = 44): string {
  if (!text) return "";
  const flat = text
    .replace(/```[\s\S]*?```/g, " [代码] ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^[#>*\-\s]+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return "";
  return flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat;
}

function phaseLabel(phase: RunPhase): string {
  if (phase === "tool") return "调用工具中";
  if (phase === "answer") return "回复中";
  return "思考中";
}

function formatElapsedCompact(startedAt: number, nowMs: number): string {
  const secs = Math.max(1, Math.floor((nowMs - startedAt) / 1000));
  if (secs < 60) return `${secs} 秒`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins} 分 ${rem} 秒` : `${mins} 分钟`;
}

export function DesktopPetWindow() {
  const [petSettings, setPetSettings] = useState<DesktopPetSettingsRecord>({
    name: "Keyline",
    showOnStartup: false,
    mofli: undefined,
  });
  const [bundle, setBundle] = useState<GlobalPetBundle | null>(null);
  const [liveRunsMap, setLiveRunsMap] = useState<Record<string, TrackedLiveRun>>({});
  const [recentCompletions, setRecentCompletions] = useState<RecentCompletion[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [petLayout, setPetLayout] = useState<PetResizeLayout>({ alignX: "center", alignY: "bottom" });
  const [taskInput, setTaskInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [toast, setToast] = useState<PetAlertToast | null>(null);
  const [celebrating, setCelebrating] = useState(false);
  const [failedAlert, setFailedAlert] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const toastTimerRef = useRef<number | null>(null);
  const celebrateTimerRef = useRef<number | null>(null);
  const failedTimerRef = useRef<number | null>(null);
  const bundleThrottleRef = useRef<number | null>(null);
  const lastBundleFetchRef = useRef<number>(0);

  const prevActiveMattersRef = useRef<Map<string, string>>(new Map());
  const seenRunningIdsRef = useRef<Set<string>>(new Set());
  const notifiedRunIdsRef = useRef<Set<string>>(new Set());
  const agentsByIdRef = useRef<Map<string, AgentProfile>>(new Map());
  const mattersByIdRef = useRef<Map<string, MatterSummary>>(new Map());
  const pokeCountRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const showToast = useCallback((next: PetAlertToast, durationMs = 6000) => {
    setToast(next);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast((curr) => (curr?.id === next.id ? null : curr));
      toastTimerRef.current = null;
    }, durationMs);
  }, []);

  const triggerCelebration = useCallback((durationMs = 6500) => {
    setFailedAlert(false);
    setCelebrating(true);
    if (celebrateTimerRef.current !== null) {
      window.clearTimeout(celebrateTimerRef.current);
    }
    celebrateTimerRef.current = window.setTimeout(() => {
      setCelebrating(false);
      celebrateTimerRef.current = null;
    }, durationMs);
  }, []);

  const triggerFailureAlert = useCallback((durationMs = 5600) => {
    setCelebrating(false);
    setFailedAlert(true);
    if (failedTimerRef.current !== null) {
      window.clearTimeout(failedTimerRef.current);
    }
    failedTimerRef.current = window.setTimeout(() => {
      setFailedAlert(false);
      failedTimerRef.current = null;
    }, durationMs);
  }, []);

  const pushRecentCompletion = useCallback((entry: RecentCompletion) => {
    setRecentCompletions((prev) => [
      entry,
      ...prev.filter((item) => item.id !== entry.id),
    ].slice(0, 4));
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    if (celebrateTimerRef.current !== null) window.clearTimeout(celebrateTimerRef.current);
    if (failedTimerRef.current !== null) window.clearTimeout(failedTimerRef.current);
    if (bundleThrottleRef.current !== null) window.clearTimeout(bundleThrottleRef.current);
  }, []);

  const loadBundle = useCallback(async () => {
    lastBundleFetchRef.current = Date.now();
    try {
      const next = await workspaceRpc<GlobalPetBundle>("channel_workspace_bundle", {
        channelId: "default",
      });
      setBundle(next);
      // Reconcile authoritative liveRuns from AgentEngine (covers ALL foreground chats + background tasks)
      if (Array.isArray(next.liveRuns)) {
        const authoritative = next.liveRuns;
        setLiveRunsMap((prev) => {
          const nextMap: Record<string, TrackedLiveRun> = {};
          for (const run of authoritative) {
            seenRunningIdsRef.current.add(run.id);
            const existing = prev[run.id];
            nextMap[run.id] = {
              id: run.id,
              channelId: run.channelId,
              agentId: run.agentId,
              phase: run.phase,
              kind: run.kind,
              backgroundTaskId: run.backgroundTaskId,
              activeToolLabel: run.phase === "tool" ? existing?.activeToolLabel : undefined,
              startedAt: run.startedAt || existing?.startedAt || Date.now(),
            };
          }
          return nextMap;
        });
      }
      return next;
    } catch {
      return null;
    }
  }, []);

  const scheduleBundleSync = useCallback((immediate = false) => {
    if (immediate) {
      if (bundleThrottleRef.current !== null) {
        window.clearTimeout(bundleThrottleRef.current);
        bundleThrottleRef.current = null;
      }
      void loadBundle();
      return;
    }
    const elapsed = Date.now() - lastBundleFetchRef.current;
    if (elapsed >= 320 && bundleThrottleRef.current === null) {
      void loadBundle();
      return;
    }
    if (bundleThrottleRef.current === null) {
      bundleThrottleRef.current = window.setTimeout(() => {
        bundleThrottleRef.current = null;
        void loadBundle();
      }, Math.max(120, 320 - elapsed));
    }
  }, [loadBundle]);

  const loadPetSettings = useCallback(async () => {
    try {
      const loaded = await invoke<DesktopPetSettingsRecord>("desktop_pet_settings");
      if (loaded) setPetSettings(loaded);
    } catch {
      // ignore
    }
  }, []);

  // Process incoming Snapshot from ANY channel immediately (zero lag for live state & completion toasts)
  const handleAgentSnapshot = useCallback((snapshot: Snapshot) => {
    if (!snapshot || !Array.isArray(snapshot.runs)) return;
    let shouldRefreshImmediate = false;

    const channelId = snapshot.channelId || "default";
    const runningInSnapshot = new Map<string, TrackedLiveRun>();
    const finishedInSnapshot: {
      run: Snapshot["runs"][number];
      replyText: string;
    }[] = [];

    for (const run of snapshot.runs) {
      if (run.status === "running") {
        const runningTool = run.tools?.find((t) => t.status === "running");
        const effectivePhase: RunPhase = runningTool || run.phase === "tool"
          ? "tool"
          : run.phase === "answer"
            ? "answer"
            : "thinking";
        const isFirstSight = !seenRunningIdsRef.current.has(run.id);
        seenRunningIdsRef.current.add(run.id);
        if (isFirstSight) shouldRefreshImmediate = true;
        runningInSnapshot.set(run.id, {
          id: run.id,
          channelId: run.channelId || channelId,
          agentId: run.agentId,
          phase: effectivePhase,
          kind: run.backgroundTaskId ? "task" : "chat",
          backgroundTaskId: run.backgroundTaskId,
          activeToolLabel: runningTool ? (runningTool.label || runningTool.name) : undefined,
          startedAt: run.createdAt || Date.now(),
        });
      } else if (seenRunningIdsRef.current.has(run.id)) {
        seenRunningIdsRef.current.delete(run.id);
        shouldRefreshImmediate = true;
        const replyText = (snapshot.messages ?? [])
          .filter((m) => m.runId === run.id && m.role === "assistant" && m.text.trim())
          .map((m) => m.text)
          .join(" ");
        finishedInSnapshot.push({ run, replyText });
      }
    }

    setLiveRunsMap((prev) => {
      let changed = false;
      const next: Record<string, TrackedLiveRun> = { ...prev };

      // Upsert running runs from this snapshot
      for (const [id, entry] of runningInSnapshot.entries()) {
        const cur = next[id];
        if (
          !cur
          || cur.phase !== entry.phase
          || cur.activeToolLabel !== entry.activeToolLabel
          || cur.agentId !== entry.agentId
        ) {
          next[id] = {
            ...entry,
            startedAt: cur?.startedAt ?? entry.startedAt,
          };
          changed = true;
        }
      }

      // Remove runs from this channel that are no longer running
      for (const { run } of finishedInSnapshot) {
        if (next[run.id]) {
          delete next[run.id];
          changed = true;
        }
      }

      return changed ? next : prev;
    });

    // Trigger immediate completion / failure notifications for finished runs
    for (const { run, replyText } of finishedInSnapshot) {
      if (notifiedRunIdsRef.current.has(run.id)) continue;
      notifiedRunIdsRef.current.add(run.id);
      if (notifiedRunIdsRef.current.size > 120) {
        const first = notifiedRunIdsRef.current.values().next().value;
        if (first) notifiedRunIdsRef.current.delete(first);
      }

      const partner = run.agentId ? agentsByIdRef.current.get(run.agentId) : undefined;
      const partnerName = partner?.name ?? "Keyline 伙伴";
      const targetChannelId = run.channelId || channelId;
      const taskId = run.backgroundTaskId || run.taskId;
      const isRootMatter = Boolean(taskId && mattersByIdRef.current.has(taskId));

      if (run.status === "completed") {
        triggerCelebration(6500);
        // Root matters show their dedicated "任务已完成" toast when matterPhase -> completed
        if (!isRootMatter) {
          const excerpt = cleanPlainExcerpt(replyText, 46);
          const target: Record<string, unknown> = taskId
            ? { taskId }
            : {
                section: "chat",
                channelId: targetChannelId,
                ...(run.agentId ? { agentId: run.agentId } : {}),
              };
          const title = taskId ? `${partnerName} 已完成子任务` : `${partnerName} 已回复`;
          const detail = excerpt || (taskId ? "点击查看任务进度 →" : "点击查看回复 →");
          pushRecentCompletion({
            id: `run:${run.id}`,
            kind: taskId ? "task" : "chat",
            title,
            detail,
            target,
            at: Date.now(),
          });
          showToast({
            id: `run:${run.id}`,
            kind: "completed",
            title,
            detail,
            target,
          }, 9000);
        }
      } else if (run.status === "failed") {
        triggerFailureAlert(5600);
        const errDetail = cleanPlainExcerpt(run.error, 46) || "点击前往查看详情 →";
        const target: Record<string, unknown> = taskId
          ? { taskId }
          : {
              section: "chat",
              channelId: targetChannelId,
              ...(run.agentId ? { agentId: run.agentId } : {}),
            };
        showToast({
          id: `fail:${run.id}`,
          kind: "error",
          title: taskId ? `${partnerName} 任务执行异常` : `${partnerName} 回复异常`,
          detail: errDetail,
          target,
        }, 8500);
      }
    }

    scheduleBundleSync(shouldRefreshImmediate);
  }, [pushRecentCompletion, scheduleBundleSync, showToast, triggerCelebration, triggerFailureAlert]);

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
      listen<Snapshot>("agent-event", (event) => {
        if (mounted && event.payload) handleAgentSnapshot(event.payload);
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
    }, 5000);

    return () => {
      mounted = false;
      window.clearInterval(timer);
      unlisteners.forEach((fn) => fn());
    };
  }, [handleAgentSnapshot, loadBundle, loadPetSettings]);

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

  const agentsById = useMemo(() => {
    const map = new Map((bundle?.agents ?? []).map((a) => [a.id, a]));
    agentsByIdRef.current = map;
    return map;
  }, [bundle?.agents]);

  const mattersById = useMemo(() => {
    const map = new Map((bundle?.matters ?? []).map((m) => [m.task.id, m]));
    mattersByIdRef.current = map;
    return map;
  }, [bundle?.matters]);

  const liveRuns = useMemo(
    () => Object.values(liveRunsMap).sort((a, b) => a.startedAt - b.startedAt),
    [liveRunsMap],
  );
  const liveChatRuns = useMemo(
    () => liveRuns.filter((run) => run.kind === "chat"),
    [liveRuns],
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

  const pendingApprovals = bundle?.approvals ?? [];
  const pendingInboxItems = useMemo(
    () => (bundle?.inbox ?? []).filter((item) => item.status === "pending"),
    [bundle?.inbox],
  );
  const urgentInboxItems = useMemo(
    () => pendingInboxItems.filter((item) => item.kind === "decision" || item.kind === "plan_review"),
    [pendingInboxItems],
  );

  const totalLiveProgress = liveChatRuns.length + activeMatters.length;

  // Tick elapsed timer every second whenever any chat or task is actively running
  useEffect(() => {
    if (liveRuns.length === 0 && activeMatters.length === 0) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activeMatters.length, liveRuns.length]);

  // Celebrate & notify whenever any background Matter completes
  useEffect(() => {
    const currentMatters = bundle?.matters ?? [];
    const prevMap = prevActiveMattersRef.current;
    if (prevMap.size > 0) {
      for (const [taskId, title] of prevMap.entries()) {
        const nowMatter = currentMatters.find((m) => m.task.id === taskId);
        if (nowMatter && nowMatter.matterPhase === "completed") {
          triggerCelebration(7000);
          pushRecentCompletion({
            id: `matter:${taskId}`,
            kind: "task",
            title: "任务已完成",
            detail: title,
            target: { taskId },
            at: Date.now(),
          });
          showToast({
            id: `matter:${taskId}`,
            kind: "completed",
            title: "任务已完成",
            detail: title,
            target: { taskId },
          }, 9500);
          break;
        }
      }
    }
    const nextMap = new Map<string, string>();
    for (const m of currentMatters) {
      if (isActiveMatter(m)) nextMap.set(m.task.id, m.task.title);
    }
    prevActiveMattersRef.current = nextMap;
  }, [bundle?.matters, pushRecentCompletion, showToast, triggerCelebration]);

  // Derive live Mofli choreography scene from ALL global Keyline activity (chats + tasks + approvals + completions)
  const liveScene = useMemo<PartnerCompanionScene>(() => {
    if (pendingApprovals.length > 0 || urgentInboxItems.length > 0) return "waiting";
    if (submitting) return "loading";
    if (liveRuns.length > 0) {
      if (liveRuns.some((r) => r.phase === "tool")) return "tooling";
      if (liveRuns.some((r) => r.phase === "answer")) return "responding";
      return "thinking";
    }
    if (activeMatters.length > 0) return "tooling";
    if (celebrating) return "completed";
    if (failedAlert) return "failed";
    if (expanded && taskInput.trim().length > 0) return "typing";
    return "idle";
  }, [
    activeMatters.length,
    celebrating,
    expanded,
    failedAlert,
    liveRuns,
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
    if (liveChatRuns.length > 0) {
      const lead = liveChatRuns[0]!;
      openWorkspace({
        section: "chat",
        channelId: lead.channelId,
        ...(lead.agentId ? { agentId: lead.agentId } : {}),
      });
      return;
    }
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
    liveChatRuns,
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
    : totalLiveProgress > 0
      ? `${totalLiveProgress} 项进展中`
      : pendingInboxItems.length > 0
        ? `${pendingInboxItems.length} 项待验收`
        : celebrating
          ? "刚刚完成"
          : "待命中";

  // Compact floating bubble priority: urgent approval -> fresh completion/error/poke toast -> active live chats -> active tasks -> pending deliverables
  const compactBubble = useMemo(() => {
    if (expanded) return null;
    if (pendingApprovals.length > 0 || urgentInboxItems.length > 0) {
      const count = Math.max(pendingApprovals.length, urgentInboxItems.length);
      return {
        tone: "warn" as const,
        title: `有 ${count} 项待你拍板`,
        detail: pendingApprovals[0]?.title || urgentInboxItems[0]?.title || "点击前往收件箱处理 →",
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
    if (liveChatRuns.length > 0) {
      const lead = liveChatRuns[0]!;
      const partner = lead.agentId ? agentsById.get(lead.agentId) : undefined;
      const partnerName = partner?.name ?? "伙伴";
      const elapsed = formatElapsedCompact(lead.startedAt, nowMs);
      const others = liveChatRuns.length - 1 + activeMatters.length;
      return {
        tone: "busy" as const,
        title: `${partnerName} · ${phaseLabel(lead.phase)} · ${elapsed}`,
        detail: lead.activeToolLabel
          ? `执行 ${lead.activeToolLabel}`
          : others > 0
            ? `另有 ${others} 项进展中 · 双击查看全部`
            : "点击前往对话 →",
        onClick: () => openWorkspace({
          section: "chat",
          channelId: lead.channelId,
          ...(lead.agentId ? { agentId: lead.agentId } : {}),
        }),
      };
    }
    if (activeMatters.length > 0) {
      const first = activeMatters[0]!;
      const linkedLive = liveRuns.find((r) => r.backgroundTaskId === first.task.id);
      const owner = agentsById.get(first.ownerAgentId);
      const stepLabel = linkedLive
        ? `${phaseLabel(linkedLive.phase)} · ${formatElapsedCompact(linkedLive.startedAt, nowMs)}`
        : (MATTER_PHASE_META[first.matterPhase]?.label ?? "推进中");
      return {
        tone: "busy" as const,
        title: activeMatters.length === 1 ? first.task.title : `${activeMatters.length} 件任务推进中`,
        detail: activeMatters.length === 1
          ? `${owner ? `${owner.name} · ` : ""}${stepLabel}`
          : `${owner ? `${owner.name} 等正在处理 · ` : ""}双击查看全部进度`,
        onClick: () => openWorkspace({ taskId: first.task.id }),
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
    agentsById,
    expanded,
    liveChatRuns,
    liveRuns,
    nowMs,
    openWorkspace,
    pendingApprovals,
    pendingInboxItems.length,
    toast,
    urgentInboxItems,
  ]);

  const petWindowMode: PetWindowMode = expanded
    ? "expanded"
    : compactBubble
      ? "bubble"
      : "idle";

  // Dynamically shrink window tight to the pet body when idle so it docks flush to any screen edge
  useEffect(() => {
    let active = true;
    const dims = petWindowMode === "expanded"
      ? EXPANDED_SIZE
      : petWindowMode === "bubble"
        ? BUBBLE_SIZE
        : IDLE_SIZE;
    void invoke<PetResizeLayout>("desktop_pet_resize", {
      ...dims,
      mode: petWindowMode,
    })
      .then((layout) => {
        if (active && layout) setPetLayout(layout);
      })
      .catch(() => {});
    if (petWindowMode === "expanded") {
      window.setTimeout(() => {
        inputRef.current?.focus({ preventScroll: true });
      }, 60);
    }
    return () => {
      active = false;
    };
  }, [petWindowMode]);

  // Combine recent completions (live chat replies + completed tasks) without duplicates
  const mergedRecentCompletions = useMemo(() => {
    const seen = new Set<string>();
    const list: RecentCompletion[] = [];
    for (const item of recentCompletions) {
      seen.add(item.id);
      list.push(item);
    }
    for (const m of recentCompletedMatters) {
      const key = `matter:${m.task.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({
        id: key,
        kind: "task",
        title: m.task.title,
        detail: "已完成 · 点击查看交付 →",
        target: { taskId: m.task.id },
        at: m.task.updatedAt || m.task.createdAt,
      });
    }
    return list.slice(0, 4);
  }, [recentCompletedMatters, recentCompletions]);

  const hasHubItems =
    pendingApprovals.length > 0
    || urgentInboxItems.length > 0
    || liveChatRuns.length > 0
    || activeMatters.length > 0
    || pendingInboxItems.length > 0
    || mergedRecentCompletions.length > 0;

  const badgeTone = pendingApprovals.length > 0 || urgentInboxItems.length > 0
    ? "warn"
    : liveRuns.length > 0 || activeMatters.length > 0
      ? "busy"
      : celebrating
        ? "ready"
        : failedAlert
          ? "error"
          : null;

  return (
    <div
      className="dp-root"
      data-mode={petWindowMode}
      data-align-x={petLayout.alignX}
      data-align-y={petLayout.alignY}
      data-expanded={expanded || undefined}
    >
      {/* Expanded App-Level Keyline Mini Hub (Global Live Progress + Quick Dispatch) */}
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
                    : totalLiveProgress > 0
                      ? "busy"
                      : celebrating
                        ? "ready"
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
                当前没有进行中的对话或任务。直接在下方输入想推进的事情，Keyline 会自动分派处理。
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

                {liveChatRuns.length > 0 && (
                  <div className="dp-hub-group">
                    <div className="dp-hub-group-label">对话进行中 ({liveChatRuns.length})</div>
                    {liveChatRuns.map((run) => {
                      const partner = run.agentId ? agentsById.get(run.agentId) : undefined;
                      return (
                        <button
                          key={run.id}
                          type="button"
                          className="dp-hub-item"
                          data-tone="busy"
                          onClick={() => openWorkspace({
                            section: "chat",
                            channelId: run.channelId,
                            ...(run.agentId ? { agentId: run.agentId } : {}),
                          })}
                        >
                          <span className="dp-status-dot dp-status-dot-pulse" data-tone="busy" />
                          <div className="dp-hub-item-copy">
                            <strong>{partner?.name ?? "伙伴"} · {phaseLabel(run.phase)}</strong>
                            <span>
                              {run.activeToolLabel ? `${run.activeToolLabel} · ` : ""}
                              已进行 {formatElapsedCompact(run.startedAt, nowMs)} · 点击查看 →
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}

                {activeMatters.length > 0 && (
                  <div className="dp-hub-group">
                    <div className="dp-hub-group-label">任务推进中 ({activeMatters.length})</div>
                    {activeMatters.slice(0, 4).map((matter) => {
                      const owner = agentsById.get(matter.ownerAgentId);
                      const phase = MATTER_PHASE_META[matter.matterPhase]?.label ?? "推进中";
                      const linkedLive = liveRuns.find((r) => r.backgroundTaskId === matter.task.id);
                      return (
                        <button
                          key={matter.task.id}
                          type="button"
                          className="dp-hub-item"
                          data-tone="busy"
                          onClick={() => openWorkspace({ taskId: matter.task.id })}
                        >
                          <span className="dp-status-dot dp-status-dot-pulse" data-tone="busy" />
                          <div className="dp-hub-item-copy">
                            <strong>{matter.task.title}</strong>
                            <span>
                              {linkedLive ? phaseLabel(linkedLive.phase) : phase}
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

                {mergedRecentCompletions.length > 0 && (
                  <div className="dp-hub-group">
                    <div className="dp-hub-group-label">最近完成</div>
                    {mergedRecentCompletions.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className="dp-hub-item"
                        onClick={() => openWorkspace(item.target)}
                      >
                        <span className="dp-status-dot" data-tone="ready" />
                        <div className="dp-hub-item-copy">
                          <strong>{item.title}</strong>
                          <span>{item.detail}</span>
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

      {/* Compact Floating Global Progress / Completion Speech Bubble */}
      {!expanded && compactBubble && (
        <div className="dp-bubble-slot">
          <button
            type="button"
            className="dp-bubble"
            data-tone={compactBubble.tone}
            onClick={compactBubble.onClick}
          >
            <span className="dp-bubble-head">
              {compactBubble.tone !== "neutral" && (
                <span
                  className={`dp-status-dot${compactBubble.tone === "busy" || compactBubble.tone === "warn" ? " dp-status-dot-pulse" : ""}`}
                  data-tone={compactBubble.tone}
                  aria-hidden="true"
                />
              )}
              <span className="dp-bubble-title">{compactBubble.title}</span>
            </span>
            {compactBubble.detail && <span className="dp-bubble-detail">{compactBubble.detail}</span>}
          </button>
        </div>
      )}

      {/* Independent Keyline Mofli Pet + Live State Aura + Hover Dock */}
      <div className="dp-pet-anchor">
        <div className="dp-pet-stage" data-scene={liveScene}>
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
            title={`${petName} · 拖拽移动 · 单击查看/互动 · 双击展开全局动态与快捷派发`}
          />
          {badgeTone && (
            <span className="dp-pet-badge" data-tone={badgeTone} aria-hidden="true">
              {badgeTone === "ready" ? (
                <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M2.5 6.3 5 8.8 9.5 3.6" />
                </svg>
              ) : badgeTone === "warn" ? (
                <span>!</span>
              ) : badgeTone === "error" ? (
                <span>×</span>
              ) : (
                <span className="dp-pet-badge-dots">
                  <i />
                  <i />
                  <i />
                </span>
              )}
            </span>
          )}
        </div>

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
