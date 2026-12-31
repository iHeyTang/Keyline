import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Tooltip } from "../../packages/ui/index.js";
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type CSSProperties, type DragEvent, type FormEvent } from "react";
import type {
  AgentProfile,
  ApprovalRequest,
  DecisionOption,
  InboxItem,
  LiveRunSummary,
  MatterSummary,
  Organization,
  RunPhase,
  Snapshot,
} from "../../packages/agent/protocol.ts";
import {
  resolvePartnerMofliConfig,
  selectPrimaryPartner,
  type DesktopPetSettingsRecord,
  type PartnerCompanionScene,
} from "./mofli-partner";
import { MATTER_PHASE_META } from "../shared/matter-phase-meta";
import { reconcileValue } from "../shared/structural-share";
import { PartnerAvatar } from "./PartnerAvatar";
import { DraftAttachmentPreview } from "./AgentArtifactPreview";
import { inferPreviewMimeType } from "./artifact-preview-model";
import { stageFileViaTauriChunks } from "./workspace-window-helpers";
import {
  getClipboardFiles,
  insertPlainTextIntoEditable,
  resolvePastedContent,
  type ClipboardFilesResult,
} from "../shared/clipboard-files";
import { useImeCompositionGuard } from "../shared/useImeGuard";
import { useVoiceDictation } from "../shared/useVoiceDictation";
import { PermissionPromptBanner } from "../shared/PermissionPromptBanner";
import {
  canMarkMatterComplete,
  computeTasksNavBadgeSummary,
  isActionableUrgentInboxItem,
  resolveMatterInteractionState,
} from "../shared/matter-disposition";
import {
  formatApprovalDisplayTitle,
  isRejectApprovalOption,
  requiresFullApprovalDetails,
  resolveApprovalSideChatParentTaskId,
} from "../shared/approval-presentation";
import { detectSystemPermissionFromMessage } from "../shared/system-permissions";
import { tr as i18nTr, useI18n } from "../shared/i18n";
import {
  DESKTOP_PET_DEFAULT_SIZE,
  buildApprovalNotificationPayload,
  buildApprovalNotificationTarget,
  buildMatterTransitionNotification,
  clampDesktopPetSize,
  dismissPetBubble,
  dismissPetBubblesMatching,
  enqueuePetBubble,
  extractBubbleApprovalId,
  extractBubbleTaskId,
  reconcilePetBubbleQueue,
  resolveApprovalDisplayOptions,
  resolveDesktopPetCompactSize,
  resolvePetBubbleActionHint,
  resolvePetBubbleAutoDismissMs,
  resolvePetBubbleBackgroundAutoDismissMs,
  resolvePetBubbleWindowSize,
  resolvePetExpandedWindowSize,
  type DesktopPetDismissCriteria,
  type DesktopPetNotificationPayload,
  type TrackedMatterNotificationState,
} from "./desktop-pet-bubble";
import "./desktop-pet.css";

interface GlobalPetBundle {
  organizations?: Organization[];
  activeOrgId: string | null;
  secretaryAgentId?: string | null;
  sideChatChannels?: { id: string; title?: string; parentTaskId?: string }[];
  agents: AgentProfile[];
  matters: MatterSummary[];
  inbox: InboxItem[];
  approvals: ApprovalRequest[];
  activeRunCounts: { total: number; byAgent: Record<string, number> };
  liveRuns?: LiveRunSummary[];
  activeAsyncCommands?: { jobId: string; rootTaskId?: string; wakeOnComplete: boolean }[];
  activeAsyncSubagents?: { jobId: string; rootTaskId?: string; wakeOnComplete: boolean }[];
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

interface DroppedFeedFile {
  contextId?: string;
  id?: string;
  name: string;
  mime: string;
  size: number;
  base64?: string;
  isImage: boolean;
  textExcerpt?: string;
}

interface DroppedFeedState {
  files: DroppedFeedFile[];
  text?: string;
}

type PetWindowMode = "idle" | "bubble" | "expanded";

interface PetResizeLayoutPayload {
  alignX: "left" | "center" | "right";
  alignY: "top" | "bottom";
  petOffsetX: number;
}

interface PetResizeLayout extends PetResizeLayoutPayload {
  mode: PetWindowMode;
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
  if (!cleaned) return i18nTr("桌面快速任务", "Quick Desktop Task");
  return cleaned.length > 36 ? `${cleaned.slice(0, 36)}…` : cleaned;
}

function cleanPlainExcerpt(text: string | undefined, maxChars = 44): string {
  if (!text) return "";
  const flat = text
    .replace(/```[\s\S]*?```/g, i18nTr(" [代码] ", " [Code] "))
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
  if (phase === "tool") return i18nTr("处理中", "Working");
  if (phase === "answer") return i18nTr("回复中", "Replying");
  return i18nTr("思考中", "Thinking");
}

function localizeMatterPhaseLabel(phase: MatterSummary["matterPhase"]): string {
  switch (phase) {
    case "triaged":
    case "planning":
    case "running": return i18nTr("推进中", "In Progress");
    case "recovering": return i18nTr("排查中", "Recovering");
    case "needs_boss": return i18nTr("待确认", "Needs Decision");
    case "finalizing": return i18nTr("汇总中", "Finalizing");
    case "completed": return i18nTr("已完成", "Completed");
    case "stopped": return i18nTr("已停止", "Stopped");
    case "interrupted": return i18nTr("已中断", "Interrupted");
    case "cancelled": return i18nTr("已终止", "Cancelled");
    default: {
      const meta = MATTER_PHASE_META[phase as keyof typeof MATTER_PHASE_META];
      return i18nTr(meta?.label ?? "推进中", "In Progress");
    }
  }
}

function formatElapsedCompact(startedAt: number, nowMs: number): string {
  const secs = Math.max(1, Math.floor((nowMs - startedAt) / 1000));
  if (secs < 60) return i18nTr("{secs} 秒", "{secs}s", { secs });
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0
    ? i18nTr("{mins} 分 {rem} 秒", "{mins}m {rem}s", { mins, rem })
    : i18nTr("{mins} 分钟", "{mins}m", { mins });
}

export function DesktopPetWindow() {
  const { tr } = useI18n();
  const useSvgSurface = (window as Window & { __KEYLINE_PET_USE_SVG__?: true }).__KEYLINE_PET_USE_SVG__;
  const [petSettings, setPetSettings] = useState<DesktopPetSettingsRecord>({
    showOnStartup: true,
    bubbleNotifications: true,
    size: DESKTOP_PET_DEFAULT_SIZE,
  });
  const [petSettingsLoaded, setPetSettingsLoaded] = useState(false);
  const [bundle, setBundle] = useState<GlobalPetBundle | null>(null);
  const [liveRunsMap, setLiveRunsMap] = useState<Record<string, TrackedLiveRun>>({});
  const [recentCompletions, setRecentCompletions] = useState<RecentCompletion[]>([]);
  const [bubbleQueue, setBubbleQueue] = useState<DesktopPetNotificationPayload[]>([]);
  const [bubbleHovered, setBubbleHovered] = useState(false);
  const [bubbleStackFanned, setBubbleStackFanned] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [petLayout, setPetLayout] = useState<PetResizeLayout>({
    mode: "idle",
    alignX: "center",
    alignY: "bottom",
    petOffsetX: 0,
  });
  const prevPetModeRef = useRef<PetWindowMode>("idle");
  const rootRef = useRef<HTMLDivElement>(null);
  const lastWinHitRectsSigRef = useRef("");
  const [taskInput, setTaskInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [dispatchError, setDispatchError] = useState("");
  const [statusNotice, setStatusNotice] = useState("");
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null);
  const [actingBubbleTaskId, setActingBubbleTaskId] = useState<string | null>(null);
  const [bundleCompleteSeq, setBundleCompleteSeq] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [droppedFeed, setDroppedFeed] = useState<DroppedFeedState | null>(null);
  const [previewDropFileKey, setPreviewDropFileKey] = useState<string | null>(null);

  useEffect(() => {
    setPreviewDropFileKey(null);
  }, [droppedFeed]);
  const [celebrating, setCelebrating] = useState(false);
  const [failedAlert, setFailedAlert] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const celebrateTimerRef = useRef<number | null>(null);
  const failedTimerRef = useRef<number | null>(null);
  const bundleThrottleRef = useRef<number | null>(null);
  const lastBundleFetchRef = useRef<number>(0);

  const prevMattersStateRef = useRef<Map<string, TrackedMatterNotificationState>>(new Map());
  const mattersHydratedRef = useRef(false);
  const seenRunningIdsRef = useRef<Set<string>>(new Set());
  const notifiedRunIdsRef = useRef<Set<string>>(new Set());
  const seenApprovalIdsRef = useRef<Set<string>>(new Set());
  const approvalsHydratedRef = useRef(false);
  const agentsByIdRef = useRef<Map<string, AgentProfile>>(new Map());
  const mattersByIdRef = useRef<Map<string, MatterSummary>>(new Map());
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const bubbleQueueRef = useRef(bubbleQueue);
  bubbleQueueRef.current = bubbleQueue;
  const resolvingApprovalIdRef = useRef(resolvingApprovalId);
  resolvingApprovalIdRef.current = resolvingApprovalId;
  const pendingApprovalsCountRef = useRef(0);
  const bubbleEnabledRef = useRef(petSettings.bubbleNotifications !== false);
  bubbleEnabledRef.current = petSettings.bubbleNotifications !== false;
  const bubbleRemainingMsRef = useRef<{ id: string; remainingMs: number } | null>(null);
  const backgroundRemainingMsRef = useRef<Map<string, number>>(new Map());
  const bundleStartSeqRef = useRef(0);
  const bubbleFreshSeqRef = useRef<Map<string, number>>(new Map());
  const inputRef = useRef<HTMLInputElement>(null);
  const taskInputRef = useRef(taskInput);
  taskInputRef.current = taskInput;
  const [pttState, setPttState] = useState<{ active: boolean; autoSend: boolean }>({
    active: false,
    autoSend: true,
  });
  const pttStopTimerRef = useRef<number | null>(null);
  const petIme = useImeCompositionGuard();

  const petVoice = useVoiceDictation({
    getCurrentText: () => taskInputRef.current,
    onTextChange: (next) => {
      setTaskInput(next);
      if (dispatchError) setDispatchError("");
    },
  });
  const petVoiceRef = useRef(petVoice);
  petVoiceRef.current = petVoice;

  useEffect(() => {
    if (petVoice.error) setDispatchError(petVoice.error);
  }, [petVoice.error]);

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

  const bundleInFlightRef = useRef(false);
  const bundlePendingRef = useRef(false);
  const petMountedRef = useRef(true);
  const lastPetSnapshotSigRef = useRef("");

  useEffect(() => {
    petMountedRef.current = true;
    return () => {
      petMountedRef.current = false;
      if (celebrateTimerRef.current !== null) window.clearTimeout(celebrateTimerRef.current);
      if (failedTimerRef.current !== null) window.clearTimeout(failedTimerRef.current);
      if (bundleThrottleRef.current !== null) window.clearTimeout(bundleThrottleRef.current);
    };
  }, []);

  const loadBundle = useCallback(async () => {
    if (bundleInFlightRef.current) {
      bundlePendingRef.current = true;
      return null;
    }
    bundleInFlightRef.current = true;
    const fetchSeq = bundleStartSeqRef.current + 1;
    bundleStartSeqRef.current = fetchSeq;
    lastBundleFetchRef.current = Date.now();
    try {
      const next = await workspaceRpc<GlobalPetBundle>("channel_workspace_bundle", {
        channelId: "default",
        hud: true,
      });
      if (!petMountedRef.current) return null;
      setBundle((prev) => (prev ? reconcileValue(prev, next) : next));
      setBundleCompleteSeq(fetchSeq);
      // Reconcile authoritative liveRuns from AgentEngine (covers ALL foreground chats + background tasks)
      if (Array.isArray(next.liveRuns)) {
        const authoritative = next.liveRuns;
        setLiveRunsMap((prev) => {
          if (authoritative.length === 0 && Object.keys(prev).length === 0) {
            return prev;
          }
          const nextMap: Record<string, TrackedLiveRun> = {};
          let changed = Object.keys(prev).length !== authoritative.length;
          for (const run of authoritative) {
            seenRunningIdsRef.current.add(run.id);
            const existing = prev[run.id];
            const entry: TrackedLiveRun = {
              id: run.id,
              channelId: run.channelId,
              agentId: run.agentId,
              phase: run.phase,
              kind: run.kind,
              backgroundTaskId: run.backgroundTaskId,
              activeToolLabel: run.phase === "tool" ? existing?.activeToolLabel : undefined,
              startedAt: run.startedAt || existing?.startedAt || Date.now(),
            };
            if (
              !existing
              || existing.phase !== entry.phase
              || existing.agentId !== entry.agentId
              || existing.channelId !== entry.channelId
              || existing.kind !== entry.kind
              || existing.activeToolLabel !== entry.activeToolLabel
            ) {
              changed = true;
            }
            nextMap[run.id] = entry;
          }
          return changed ? nextMap : prev;
        });
      }
      return next;
    } catch {
      return null;
    } finally {
      bundleInFlightRef.current = false;
      if (bundlePendingRef.current && petMountedRef.current) {
        bundlePendingRef.current = false;
        void loadBundle();
      }
    }
  }, []);

  const petVisibleRef = useRef(true);

  const scheduleBundleSync = useCallback((immediate = false, minIntervalMs = 320) => {
    if (!petVisibleRef.current || document.hidden) return;
    if (immediate) {
      if (bundleThrottleRef.current !== null) {
        window.clearTimeout(bundleThrottleRef.current);
        bundleThrottleRef.current = null;
      }
      void loadBundle();
      return;
    }
    const elapsed = Date.now() - lastBundleFetchRef.current;
    if (elapsed >= minIntervalMs && bundleThrottleRef.current === null) {
      void loadBundle();
      return;
    }
    if (bundleThrottleRef.current === null) {
      bundleThrottleRef.current = window.setTimeout(() => {
        bundleThrottleRef.current = null;
        if (!petVisibleRef.current || document.hidden) return;
        void loadBundle();
      }, Math.max(120, minIntervalMs - elapsed));
    }
  }, [loadBundle]);

  const loadPetSettings = useCallback(async () => {
    try {
      const loaded = await invoke<DesktopPetSettingsRecord>("desktop_pet_settings");
      if (loaded) setPetSettings(loaded);
    } catch {
      // ignore
    } finally {
      setPetSettingsLoaded(true);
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
      const partnerName = partner?.name ?? i18nTr("Keyline 伙伴", "Keyline Partner");
      const targetChannelId = run.channelId || channelId;
      const taskId = run.backgroundTaskId || run.taskId;
      const isRootMatter = Boolean(taskId && mattersByIdRef.current.has(taskId));

      if (run.status === "completed") {
        triggerCelebration(6500);
        if (!isRootMatter) {
          const excerpt = cleanPlainExcerpt(replyText, 46);
          const target: Record<string, unknown> = taskId
            ? { taskId }
            : {
                section: "chat",
                channelId: targetChannelId,
                ...(run.agentId ? { agentId: run.agentId } : {}),
              };
          const title = taskId
            ? i18nTr("{name} 已完成子任务", "{name} completed a subtask", { name: partnerName })
            : i18nTr("{name} 已回复", "{name} replied", { name: partnerName });
          const detail = excerpt || (taskId
            ? i18nTr("点击查看任务 →", "Click to view task →")
            : i18nTr("点击查看回复 →", "Click to view reply →"));
          pushRecentCompletion({
            id: `run:${run.id}`,
            kind: taskId ? "task" : "chat",
            title,
            detail,
            target,
            at: Date.now(),
          });
          if (!taskId) {
            void invoke("desktop_notify", {
              id: `chat-reply:${run.id}`,
              title,
              body: excerpt || i18nTr("点击查看伙伴回复", "Click to view Partner reply"),
              target,
            }).catch(() => {});
          }
        }
      } else if (run.status === "failed") {
        triggerFailureAlert(5600);
      }
    }

    const runsSig = (snapshot.runs ?? [])
      .map((r) => `${r.id}:${r.status}:${r.phase ?? ""}:${r.tools?.length ?? 0}`)
      .join(",");
    const tasksSig = (snapshot.tasks ?? [])
      .slice(0, 12)
      .map((t) => `${t.id}:${t.status}:${t.title}`)
      .join(",");
    const snapshotSig = `${channelId}|m:${snapshot.messages?.length ?? 0}|r:${runsSig}|bg:${tasksSig}`;
    const hasRunningInSnapshot = (snapshot.runs ?? []).some((r) => r.status === "running");
    const isIdleMetadataBroadcast = !shouldRefreshImmediate
      && !hasRunningInSnapshot
      && Boolean(lastPetSnapshotSigRef.current)
      && snapshotSig === lastPetSnapshotSigRef.current;
    const isPureTextDelta = !shouldRefreshImmediate
      && hasRunningInSnapshot
      && Boolean(lastPetSnapshotSigRef.current)
      && snapshotSig === lastPetSnapshotSigRef.current;
    lastPetSnapshotSigRef.current = snapshotSig;
    const hasUrgentOrQueued = bubbleQueueRef.current.length > 0 || pendingApprovalsCountRef.current > 0;
    scheduleBundleSync(
      shouldRefreshImmediate || isIdleMetadataBroadcast,
      isPureTextDelta && !hasUrgentOrQueued ? 3_500 : 800,
    );
  }, [pushRecentCompletion, scheduleBundleSync, triggerCelebration, triggerFailureAlert]);

  const showTransientNotice = useCallback((msg: string) => {
    setStatusNotice(msg);
    window.setTimeout(() => {
      setStatusNotice((curr) => (curr === msg ? "" : curr));
    }, 2600);
  }, []);

  const handleIncomingPetNotification = useCallback((payload: DesktopPetNotificationPayload) => {
    if (!payload || !payload.id || !payload.title) return;
    if (payload.tone === "ready") {
      triggerCelebration(5200);
    } else if (payload.tone === "error") {
      triggerFailureAlert(5600);
    }
    bubbleFreshSeqRef.current.set(payload.id, bundleStartSeqRef.current + 1);
    scheduleBundleSync(true);
    if (expandedRef.current) {
      showTransientNotice(
        payload.subtitle ? `${payload.title} · ${payload.subtitle}` : payload.title,
      );
      return;
    }
    if (!bubbleEnabledRef.current) return;
    setBubbleQueue((prev) => enqueuePetBubble(prev, payload));
  }, [scheduleBundleSync, showTransientNotice, triggerCelebration, triggerFailureAlert]);

  // Load independent app-level desktop pet settings + listen for live updates & global agent events
  useEffect(() => {
    let mounted = true;
    void loadPetSettings();
    void loadBundle();

    const unlisteners: (() => void)[] = [];
    void Promise.all([
      listen<DesktopPetSettingsRecord>("desktop-pet-config", (event) => {
        if (!mounted || !event.payload) return;
        setPetSettings(event.payload);
        setPetSettingsLoaded(true);
        if (event.payload.bubbleNotifications === false) {
          setBubbleQueue([]);
        }
      }),
      listen<DesktopPetNotificationPayload>("desktop-pet-notify", (event) => {
        if (mounted && event.payload) handleIncomingPetNotification(event.payload);
      }),
      listen<DesktopPetDismissCriteria>("desktop-pet-dismiss", (event) => {
        if (!mounted || !event.payload) return;
        setBubbleQueue((prev) => dismissPetBubblesMatching(prev, event.payload));
      }),
      listen<Snapshot>("agent-event", (event) => {
        if (mounted && event.payload) handleAgentSnapshot(event.payload);
      }),
      listen<{ visible: boolean }>("desktop-pet-state", (event) => {
        if (mounted && event.payload?.visible) {
          petVisibleRef.current = true;
          void loadPetSettings();
          void loadBundle();
        } else if (mounted && event.payload && !event.payload.visible) {
          petVisibleRef.current = false;
          if (bundleThrottleRef.current !== null) {
            window.clearTimeout(bundleThrottleRef.current);
            bundleThrottleRef.current = null;
          }
          setBubbleQueue([]);
        }
      }),
    ]).then((list) => {
      if (mounted) unlisteners.push(...list);
      else list.forEach((fn) => fn());
    });

    // Calm 10s safety sync while expanded or while bubbles are visible so out-of-band views/resolutions always reconcile.
    const timer = window.setInterval(() => {
      if (
        petVisibleRef.current
        && !document.hidden
        && (expandedRef.current || bubbleQueueRef.current.length > 0)
      ) {
        void loadBundle();
      }
    }, 10_000);

    return () => {
      mounted = false;
      window.clearInterval(timer);
      unlisteners.forEach((fn) => fn());
    };
  }, [handleAgentSnapshot, handleIncomingPetNotification, loadBundle, loadPetSettings]);

  const activeBubble = !expanded && bubbleQueue.length > 0 ? bubbleQueue[0]! : null;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (expanded) {
        e.preventDefault();
        setExpanded(false);
      } else if (bubbleStackFanned) {
        e.preventDefault();
        setBubbleStackFanned(false);
      } else if (activeBubble) {
        e.preventDefault();
        setBubbleQueue((prev) => dismissPetBubble(prev, activeBubble.id));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeBubble, bubbleStackFanned, expanded]);

  const primaryPartner = useMemo(
    () => selectPrimaryPartner(bundle?.agents, bundle?.secretaryAgentId),
    [bundle?.agents, bundle?.secretaryAgentId],
  );
  const petName = primaryPartner?.name?.trim() || "Keyline";
  const petIdentity = useMemo(
    () => primaryPartner ?? { name: petName },
    [primaryPartner, petName],
  );
  const petMofli = useMemo(
    () => resolvePartnerMofliConfig(petIdentity),
    [petIdentity],
  );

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
  pendingApprovalsCountRef.current = pendingApprovals.length;
  const pendingInboxItems = useMemo(
    () => (bundle?.inbox ?? []).filter((item) => item.status === "pending"),
    [bundle?.inbox],
  );
  const urgentInboxItems = useMemo(
    () => pendingInboxItems.filter(isActionableUrgentInboxItem),
    [pendingInboxItems],
  );
  const tasksNavBadge = useMemo(
    () => computeTasksNavBadgeSummary(bundle?.matters ?? [], pendingInboxItems),
    [bundle?.matters, pendingInboxItems],
  );

  const activeDirectAsyncCount = useMemo(
    () => (bundle?.activeAsyncCommands ?? []).filter((c) => !c.rootTaskId && c.wakeOnComplete).length
      + (bundle?.activeAsyncSubagents ?? []).filter((s) => !s.rootTaskId && s.wakeOnComplete).length,
    [bundle?.activeAsyncCommands, bundle?.activeAsyncSubagents],
  );
  const totalLiveProgress = liveChatRuns.length + activeMatters.length + activeDirectAsyncCount;

  // Keep macOS menu bar tray status synchronized even when main Command Center is closed
  useEffect(() => {
    const urgentCount = Math.max(pendingApprovals.length, urgentInboxItems.length);
    void invoke("tray_update_status", {
      activeCount: totalLiveProgress,
      urgentCount,
      pendingInboxCount: tasksNavBadge.total,
    }).catch(() => {});
  }, [pendingApprovals.length, tasksNavBadge.total, totalLiveProgress, urgentInboxItems.length]);

  // Tick elapsed timer ONLY while the expanded Mini Hub is open (keeps compact pet 100% jitter-free)
  useEffect(() => {
    if (!expanded || (liveRuns.length === 0 && activeMatters.length === 0)) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activeMatters.length, expanded, liveRuns.length]);

  // Celebrate & send native system notification whenever any background Matter completes / needs boss / fails
  useEffect(() => {
    if (!bundle) return;
    const currentMatters = bundle.matters ?? [];
    const prevMap = prevMattersStateRef.current;
    if (mattersHydratedRef.current) {
      for (const nowMatter of currentMatters) {
        const before = prevMap.get(nowMatter.task.id);
        const notification = buildMatterTransitionNotification(before, nowMatter);
        if (!notification) continue;
        if (notification.id.startsWith("matter-done:")) {
          triggerCelebration(7000);
          pushRecentCompletion({
            id: `matter:${nowMatter.task.id}`,
            kind: "task",
            title: i18nTr("任务已完成", "Task Completed"),
            detail: nowMatter.task.title,
            target: { taskId: nowMatter.task.id },
            at: Date.now(),
          });
        } else if (notification.id.startsWith("matter-failed:")) {
          triggerFailureAlert(5600);
        }
        void invoke("desktop_notify", notification).catch(() => {});
      }
    }
    const nextMap = new Map<string, TrackedMatterNotificationState>();
    for (const m of currentMatters) {
      nextMap.set(m.task.id, { phase: m.matterPhase, status: m.task.status });
    }
    prevMattersStateRef.current = nextMap;
    mattersHydratedRef.current = true;
  }, [bundle, pushRecentCompletion, triggerCelebration, triggerFailureAlert]);

  // Map every live status directly onto Mofli's native expressive states & rim cues (no external status pill)
  const rawLiveScene = useMemo<PartnerCompanionScene>(() => {
    if (pendingApprovals.length > 0 || urgentInboxItems.length > 0) return "waiting";
    if (submitting) return "loading";
    if (liveRuns.length > 0) {
      if (liveRuns.some((r) => r.phase === "tool")) return "tooling";
      if (liveRuns.some((r) => r.phase === "answer")) return "responding";
      return "thinking";
    }
    if (activeMatters.length > 0) return "tooling";
    if (failedAlert) return "failed";
    if (celebrating || tasksNavBadge.total > 0) return "completed";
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
    tasksNavBadge.total,
    urgentInboxItems.length,
  ]);

  const [liveScene, setLiveScene] = useState<PartnerCompanionScene>(rawLiveScene);
  useEffect(() => {
    const busySubScenes = new Set<PartnerCompanionScene>(["thinking", "tooling", "responding"]);
    // Apply immediate transitions when entering/leaving busy state; settle rapid sub-phase switches smoothly
    if (!busySubScenes.has(liveScene) || !busySubScenes.has(rawLiveScene)) {
      setLiveScene(rawLiveScene);
      return;
    }
    if (rawLiveScene === liveScene) return;
    const timer = window.setTimeout(() => setLiveScene(rawLiveScene), 450);
    return () => window.clearTimeout(timer);
  }, [liveScene, rawLiveScene]);

  const openWorkspace = useCallback((target?: Record<string, unknown>) => {
    void invoke("agent_workspace_open", { target: target ?? null }).catch(() => {});
  }, []);

  const handleStartDragging = useCallback(() => {
    void getCurrentWindow().startDragging().catch(() => {});
  }, []);

  // Native Tauri drag-and-drop files straight onto the Desktop Pet
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    void getCurrentWindow()
      .onDragDropEvent((event) => {
        if (!active) return;
        const payload = event.payload;
        if (payload.type === "enter" || payload.type === "over") {
          setDragOver(true);
        } else if (payload.type === "leave") {
          setDragOver(false);
        } else if (payload.type === "drop") {
          setDragOver(false);
          const paths = payload.paths ?? [];
          if (!paths.length) return;
          void invoke<DroppedFeedFile[]>("read_dropped_files", { paths })
            .then((files) => {
              if (!active || !Array.isArray(files) || files.length === 0) return;
              setDroppedFeed({ files });
              setDispatchError("");
              setStatusNotice("");
              setExpanded(true);
            })
            .catch((err: unknown) => {
              if (!active) return;
              setDispatchError(typeof err === "string" ? err : i18nTr("无法读取拖入的文件。", "Unable to read the dropped file."));
              setExpanded(true);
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

  const handleResolveApprovalInline = useCallback(async (
    approval: ApprovalRequest,
    status: "approved" | "rejected",
    chosenOptionId?: string,
  ): Promise<boolean> => {
    if (resolvingApprovalId) return false;
    setResolvingApprovalId(approval.id);
    setDispatchError("");
    try {
      await workspaceRpc("approval_resolve", {
        approvalId: approval.id,
        status,
        ...(chosenOptionId ? { chosenOptionId } : {}),
      });
      setBubbleQueue((prev) => dismissPetBubblesMatching(prev, { approvalId: approval.id }));
      await loadBundle();
      const matterTitle = approval.rootTaskId ? mattersById.get(approval.rootTaskId)?.task.title : undefined;
      const displayTitle = formatApprovalDisplayTitle(approval, { contextTitle: matterTitle });
      if (status === "approved") {
        triggerCelebration(3000);
        showTransientNotice(
          chosenOptionId === "approve_and_auto_send"
            ? i18nTr("已发送并开启自动发送", "Sent and enabled auto-send")
            : i18nTr("已批准：{title}", "Approved: {title}", { title: displayTitle.slice(0, 20) }),
        );
      } else {
        showTransientNotice(i18nTr("已拒绝：{title}", "Rejected: {title}", { title: displayTitle.slice(0, 20) }));
      }
      return true;
    } catch (failure) {
      setDispatchError(typeof failure === "string" ? failure : i18nTr("处理审批失败，请前往「任务」操作。", "Failed to process approval. Please handle it in Tasks."));
      triggerFailureAlert(3800);
      return false;
    } finally {
      setResolvingApprovalId(null);
    }
  }, [loadBundle, mattersById, resolvingApprovalId, showTransientNotice, triggerCelebration, triggerFailureAlert]);

  const handleCompleteMatterInline = useCallback(async (
    matter: MatterSummary,
    bubbleId?: string,
  ): Promise<boolean> => {
    if (actingBubbleTaskId) return false;
    const taskId = matter.task.id;
    setActingBubbleTaskId(taskId);
    setDispatchError("");
    try {
      await workspaceRpc("matter_set_disposition", {
        taskId,
        disposition: "closed",
      });
      setBubbleQueue((prev) => dismissPetBubblesMatching(prev, {
        taskId,
        ...(bubbleId ? { ids: [bubbleId] } : {}),
      }));
      await loadBundle();
      triggerCelebration(2800);
      showTransientNotice(i18nTr("已完成：{title}", "Completed: {title}", { title: matter.task.title.slice(0, 18) }));
      return true;
    } catch (failure) {
      setDispatchError(typeof failure === "string" ? failure : i18nTr("标记完成失败，请前往「任务」操作。", "Failed to mark complete. Please handle it in Tasks."));
      triggerFailureAlert(3600);
      return false;
    } finally {
      setActingBubbleTaskId(null);
    }
  }, [actingBubbleTaskId, loadBundle, showTransientNotice, triggerCelebration, triggerFailureAlert]);

  const handleRetryMatterInline = useCallback(async (
    taskId: string,
    bubbleId?: string,
  ): Promise<boolean> => {
    if (actingBubbleTaskId) return false;
    setActingBubbleTaskId(taskId);
    setDispatchError("");
    try {
      await invoke("agent_task_retry", { taskId });
      setBubbleQueue((prev) => dismissPetBubblesMatching(prev, {
        taskId,
        ...(bubbleId ? { ids: [bubbleId] } : {}),
      }));
      await loadBundle();
      showTransientNotice(i18nTr("已重新开始执行", "Restarted execution"));
      return true;
    } catch (failure) {
      setDispatchError(typeof failure === "string" ? failure : i18nTr("重试失败，请前往「任务」查看。", "Retry failed. Please check in Tasks."));
      triggerFailureAlert(3600);
      return false;
    } finally {
      setActingBubbleTaskId(null);
    }
  }, [actingBubbleTaskId, loadBundle, showTransientNotice, triggerFailureAlert]);

  const handlePetDropTextOrLink = useCallback((event: DragEvent<HTMLDivElement>) => {
    const dt = event.dataTransfer;
    if (!dt) return;
    // Let Tauri native handler deal with OS files
    if (dt.types.includes("Files")) return;
    const droppedText = (dt.getData("text/uri-list") || dt.getData("text/plain") || "").trim();
    if (!droppedText) return;
    event.preventDefault();
    setDragOver(false);
    setDroppedFeed({ files: [], text: droppedText.slice(0, 12_000) });
    setDispatchError("");
    setStatusNotice("");
    setExpanded(true);
  }, []);

  const handleDroppedFeedAction = useCallback(async (
    kind: "smart" | "summarize" | "translate",
    customInstruction?: string,
  ) => {
    if (!droppedFeed || submitting) return;
    setSubmitting(true);
    setDispatchError("");
    try {
      const attachments = droppedFeed.files.map((f) => (
        f.contextId && f.id
          ? { contextId: f.contextId, id: f.id }
          : { name: f.name, mime: f.mime, base64: f.base64 ?? "" }
      ));
      const prefix = customInstruction?.trim()
        ? customInstruction.trim()
        : kind === "summarize"
          ? i18nTr(
              "请提炼以下内容的核心要点、关键信息与可行动结论：",
              "Please extract the core points, key information, and actionable conclusions from the following content:",
            )
          : kind === "translate"
            ? i18nTr(
                "请自动识别以下内容的语种，默认将其翻译为自然、准确、流畅的简体中文（除非明确指定其他目标语言）：",
                "Please detect the language of the following content and translate it into natural, accurate, fluent English (unless another target language is explicitly specified):",
              )
            : i18nTr(
                "请分析处理以下内容并交付清晰结论：",
                "Please analyze and handle the following content and deliver clear conclusions:",
              );
      const body = droppedFeed.text ? `${prefix}\n\n${droppedFeed.text}` : prefix;
      const titleSource = customInstruction?.trim()
        || droppedFeed.text
        || droppedFeed.files.map((f) => f.name).slice(0, 2).join(i18nTr("、", ", "))
        || i18nTr("桌宠投喂任务", "Desktop Pet Drop Task");

      await workspaceRpc<MatterSummary>("matter_create", {
        ...(bundle?.activeOrgId ? { orgId: bundle.activeOrgId } : {}),
        requestId: crypto.randomUUID(),
        title: deriveQuickTaskTitle(titleSource),
        autoTitle: true,
        text: body,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      setDroppedFeed(null);
      setTaskInput("");
      await loadBundle();
      triggerCelebration(3200);
      showTransientNotice(i18nTr("已自动指派伙伴在后台处理", "Assigned to a Partner in the background"));
    } catch (failure) {
      setDispatchError(typeof failure === "string" ? failure : i18nTr("处理投喂内容失败，请重试。", "Failed to process dropped content. Please try again."));
      triggerFailureAlert(3800);
    } finally {
      setSubmitting(false);
    }
  }, [bundle?.activeOrgId, droppedFeed, loadBundle, showTransientNotice, submitting, triggerCelebration, triggerFailureAlert]);

  const handlePetTap = useCallback(() => {
    if (pendingApprovals.length > 0 || urgentInboxItems.length > 0) {
      setExpanded(true);
      return;
    }
    if (tasksNavBadge.total > 0) {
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
    if (activeMatters.length > 0) {
      openWorkspace({ taskId: activeMatters[0]!.task.id });
      return;
    }
    setExpanded(true);
  }, [
    activeMatters,
    expanded,
    liveChatRuns,
    openWorkspace,
    pendingApprovals.length,
    tasksNavBadge.total,
    urgentInboxItems.length,
  ]);

  const dispatchQuickTaskText = useCallback(async (rawText: string) => {
    const text = rawText.trim();
    if (!text || submitting) return;
    setSubmitting(true);
    setDispatchError("");
    setTaskInput("");
    try {
      await workspaceRpc<MatterSummary>("matter_create", {
        ...(bundle?.activeOrgId ? { orgId: bundle.activeOrgId } : {}),
        requestId: crypto.randomUUID(),
        title: deriveQuickTaskTitle(text),
        autoTitle: true,
        text,
      });
      await loadBundle();
      triggerCelebration(3200);
    } catch (failure) {
      setTaskInput(text);
      setDispatchError(typeof failure === "string" ? failure : i18nTr("请确认 Keyline 中至少有一位就绪伙伴", "Please make sure at least one Partner is ready in Keyline."));
      triggerFailureAlert(4000);
    } finally {
      setSubmitting(false);
    }
  }, [bundle?.activeOrgId, loadBundle, submitting, triggerCelebration, triggerFailureAlert]);

  const dispatchQuickTaskRef = useRef(dispatchQuickTaskText);
  dispatchQuickTaskRef.current = dispatchQuickTaskText;

  // Global Push-to-Talk listener: hold modifier key anywhere on desktop to talk directly to Desktop Pet
  useEffect(() => {
    let mounted = true;
    const sub = listen<{ phase: "start" | "stop"; autoSend?: boolean }>("desktop-pet-ptt", (event) => {
      if (!mounted || !event.payload) return;
      const { phase, autoSend = true } = event.payload;
      if (pttStopTimerRef.current !== null) {
        window.clearTimeout(pttStopTimerRef.current);
        pttStopTimerRef.current = null;
      }
      if (phase === "start") {
        setExpanded(true);
        setDispatchError("");
        setPttState({ active: true, autoSend });
        if (!petVoiceRef.current.listening) {
          petVoiceRef.current.start();
        }
        window.setTimeout(() => { inputRef.current?.focus(); }, 60);
      } else {
        setPttState({ active: false, autoSend });
        if (petVoiceRef.current.listening) {
          petVoiceRef.current.stop();
        }
        if (autoSend) {
          pttStopTimerRef.current = window.setTimeout(() => {
            pttStopTimerRef.current = null;
            const spoken = taskInputRef.current.trim();
            if (spoken) {
              void dispatchQuickTaskRef.current(spoken);
            }
          }, 380);
        }
      }
    });
    void sub.catch(() => {});
    return () => {
      mounted = false;
      if (pttStopTimerRef.current !== null) {
        window.clearTimeout(pttStopTimerRef.current);
        pttStopTimerRef.current = null;
      }
      void sub.then((fn) => fn()).catch(() => {});
    };
  }, []);

  const handleDispatchTask = async (event: FormEvent) => {
    event.preventDefault();
    if (petIme.isComposing()) return;
    if (petVoice.listening) petVoice.stop();
    const text = taskInput.trim();
    if (droppedFeed) {
      await handleDroppedFeedAction("smart", text || undefined);
      return;
    }
    await dispatchQuickTaskText(text);
  };

  // Global status pill in expanded header
  const hubStatusText = pendingApprovals.length > 0 || urgentInboxItems.length > 0
    ? tr("{count} 项待拍板", "{count} Needs Decision", { count: Math.max(pendingApprovals.length, urgentInboxItems.length) })
    : totalLiveProgress > 0
      ? tr("{count} 项进展中", "{count} In Progress", { count: totalLiveProgress })
      : tasksNavBadge.total > 0
        ? tr("{count} 项待处理", "{count} Pending", { count: tasksNavBadge.total })
        : celebrating
          ? tr("刚刚完成", "Just Completed")
          : tr("待命中", "Ready");

  // Notify newly arrived approvals even when main Command Center is closed (deduped in Rust),
  // and authoritatively reconcile queued bubbles against live approvals & viewed/closed/resumed matters.
  useEffect(() => {
    const seen = seenApprovalIdsRef.current;
    if (approvalsHydratedRef.current) {
      for (const ap of pendingApprovals) {
        if (seen.has(ap.id)) continue;
        const agent = agentsById.get(ap.agentId);
        const sideChatMap = new Map((bundle?.sideChatChannels ?? []).map((c) => [c.id, c]));
        const sideChatParentId = resolveApprovalSideChatParentTaskId(ap, sideChatMap);
        const matterTitle = (ap.rootTaskId ? mattersById.get(ap.rootTaskId)?.task.title?.trim() : undefined)
          || (sideChatParentId ? mattersById.get(sideChatParentId)?.task.title?.trim() : undefined);
        const payload = buildApprovalNotificationPayload(ap, {
          agentName: agent?.name,
          matterTitle,
          channelsById: sideChatMap,
        });
        void invoke("desktop_notify", payload).catch(() => {});
      }
    }
    for (const ap of pendingApprovals) {
      seen.add(ap.id);
    }
    if (bundle) {
      approvalsHydratedRef.current = true;
      setBubbleQueue((prev) => reconcilePetBubbleQueue({
        queue: prev,
        mattersById,
        liveApprovals: pendingApprovals,
        seenLiveApprovalIds: seen,
        bundleCompleteSeq,
        bubbleFreshSeqById: bubbleFreshSeqRef.current,
      }));
    }
  }, [agentsById, bundle, bundleCompleteSeq, mattersById, pendingApprovals]);

  // Clear pending bubbles once user expands the full Mini Hub
  useEffect(() => {
    if (expanded) {
      setBubbleQueue([]);
      setBubbleHovered(false);
      setBubbleStackFanned(false);
    }
  }, [expanded]);

  useEffect(() => {
    if (bubbleQueue.length <= 1) {
      setBubbleStackFanned(false);
    }
    if (bubbleQueue.length === 0) {
      setBubbleHovered(false);
    }
    const activeIds = new Set(bubbleQueue.map((b) => b.id));
    for (const id of bubbleFreshSeqRef.current.keys()) {
      if (!activeIds.has(id)) bubbleFreshSeqRef.current.delete(id);
    }
  }, [bubbleQueue]);

  // Guard against missed onMouseLeave events on transparent floating macOS windows so hover never freezes timers.
  useEffect(() => {
    if (bubbleQueue.length === 0) return;
    const clearHover = () => setBubbleHovered(false);
    const onWindowBlur = () => {
      setBubbleHovered(false);
      if (!resolvingApprovalIdRef.current) {
        setBubbleStackFanned(false);
      }
    };
    const onVisibility = () => {
      if (document.hidden) {
        setBubbleHovered(false);
        setBubbleStackFanned(false);
      }
    };
    document.addEventListener("mouseleave", clearHover);
    window.addEventListener("blur", onWindowBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("mouseleave", clearHover);
      window.removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [bubbleQueue.length]);

  const resolveBubbleApproval = useCallback(
    (bubble: DesktopPetNotificationPayload | null): ApprovalRequest | null => {
      if (!bubble) return null;
      const approvalId = extractBubbleApprovalId(bubble);
      if (approvalId) {
        return pendingApprovals.find((ap) => ap.id === approvalId) ?? null;
      }
      if (bubble.kind === "decision") {
        const taskId = extractBubbleTaskId(bubble);
        if (taskId) {
          return pendingApprovals.find((ap) => ap.rootTaskId === taskId || ap.taskId === taskId) ?? null;
        }
      }
      return null;
    },
    [pendingApprovals],
  );

  const bubbleHasActionRow = useCallback(
    (bubble: DesktopPetNotificationPayload | null): boolean => {
      if (!bubble) return false;
      if (resolveBubbleApproval(bubble)) return true;
      if (bubble.kind === "decision") return true;
      if (bubble.kind === "task_failed" && Boolean(extractBubbleTaskId(bubble))) return true;
      return false;
    },
    [resolveBubbleApproval],
  );

  const activeBubbleHasInlineActions = useMemo(
    () => bubbleHasActionRow(activeBubble),
    [activeBubble, bubbleHasActionRow],
  );

  const anyBubbleHasInlineActions = useMemo(
    () => bubbleQueue.some((b) => bubbleHasActionRow(b)),
    [bubbleHasActionRow, bubbleQueue],
  );

  const activeBubbleAutoDismissMs = useMemo(
    () => (activeBubble ? resolvePetBubbleAutoDismissMs(activeBubble) : null),
    [activeBubble],
  );

  // Synchronized pause-on-hover auto-dismiss for non-sticky pet bubbles
  useEffect(() => {
    if (!activeBubble || activeBubbleAutoDismissMs === null) {
      bubbleRemainingMsRef.current = null;
      return;
    }
    if (bubbleRemainingMsRef.current?.id !== activeBubble.id) {
      bubbleRemainingMsRef.current = {
        id: activeBubble.id,
        remainingMs: activeBubbleAutoDismissMs,
      };
    }
    if (bubbleHovered || bubbleStackFanned || resolvingApprovalId !== null || actingBubbleTaskId !== null) return;
    const remaining = Math.max(120, bubbleRemainingMsRef.current.remainingMs);
    const startedAt = Date.now();
    const activeId = activeBubble.id;
    const timer = window.setTimeout(() => {
      bubbleRemainingMsRef.current = null;
      setBubbleQueue((prev) => dismissPetBubble(prev, activeId));
    }, remaining);
    return () => {
      window.clearTimeout(timer);
      if (bubbleRemainingMsRef.current?.id === activeId) {
        bubbleRemainingMsRef.current = {
          id: activeId,
          remainingMs: Math.max(0, remaining - (Date.now() - startedAt)),
        };
      }
    };
  }, [actingBubbleTaskId, activeBubble, activeBubbleAutoDismissMs, bubbleHovered, bubbleStackFanned, resolvingApprovalId]);

  // Prevent head-of-line blocking: non-sticky routine bubbles sitting behind a sticky approval
  // still auto-expire on a gentler timer when unhovered and collapsed.
  useEffect(() => {
    const activeIds = new Set(bubbleQueue.map((b) => b.id));
    for (const id of backgroundRemainingMsRef.current.keys()) {
      if (!activeIds.has(id)) backgroundRemainingMsRef.current.delete(id);
    }
    if (!activeBubble || activeBubbleAutoDismissMs !== null || bubbleQueue.length <= 1) {
      return;
    }
    const backgroundNonSticky = bubbleQueue
      .slice(1)
      .map((b) => ({ bubble: b, ttl: resolvePetBubbleBackgroundAutoDismissMs(b) }))
      .filter((entry): entry is { bubble: DesktopPetNotificationPayload; ttl: number } => entry.ttl !== null);
    if (backgroundNonSticky.length === 0) return;

    for (const { bubble, ttl } of backgroundNonSticky) {
      if (!backgroundRemainingMsRef.current.has(bubble.id)) {
        backgroundRemainingMsRef.current.set(bubble.id, ttl);
      }
    }
    if (bubbleHovered || bubbleStackFanned || resolvingApprovalId !== null || actingBubbleTaskId !== null) {
      return;
    }

    let soonestId: string | null = null;
    let soonestMs = Number.POSITIVE_INFINITY;
    for (const { bubble } of backgroundNonSticky) {
      const rem = backgroundRemainingMsRef.current.get(bubble.id) ?? 0;
      if (rem < soonestMs) {
        soonestMs = rem;
        soonestId = bubble.id;
      }
    }
    if (!soonestId) return;

    const waitMs = Math.max(120, soonestMs);
    const startedAt = Date.now();
    const expiringId = soonestId;
    const trackedIds = backgroundNonSticky.map((e) => e.bubble.id);
    const timer = window.setTimeout(() => {
      const elapsed = Date.now() - startedAt;
      for (const id of trackedIds) {
        if (id === expiringId) {
          backgroundRemainingMsRef.current.delete(id);
        } else {
          const cur = backgroundRemainingMsRef.current.get(id);
          if (cur !== undefined) {
            backgroundRemainingMsRef.current.set(id, Math.max(0, cur - elapsed));
          }
        }
      }
      setBubbleQueue((prev) => dismissPetBubble(prev, expiringId));
    }, waitMs);

    return () => {
      window.clearTimeout(timer);
      const elapsed = Date.now() - startedAt;
      for (const id of trackedIds) {
        const cur = backgroundRemainingMsRef.current.get(id);
        if (cur !== undefined) {
          backgroundRemainingMsRef.current.set(id, Math.max(0, cur - elapsed));
        }
      }
    };
  }, [actingBubbleTaskId, activeBubble, activeBubbleAutoDismissMs, bubbleHovered, bubbleQueue, bubbleStackFanned, resolvingApprovalId]);

  const petSize = clampDesktopPetSize(petSettings.size);
  const petCompactSize = useMemo(() => resolveDesktopPetCompactSize(petSize), [petSize]);

  useEffect(() => {
    const rootStyle = document.documentElement.style;
    rootStyle.setProperty("--dp-pet-size", `${petCompactSize.petSize}px`);
    rootStyle.setProperty("--dp-pet-anchor-w", `${petCompactSize.anchorWidth}px`);
    rootStyle.setProperty("--dp-pet-compact-w", `${petCompactSize.width}px`);
  }, [petCompactSize.anchorWidth, petCompactSize.petSize, petCompactSize.width]);

  const petWindowMode: PetWindowMode = expanded
    ? "expanded"
    : activeBubble
      ? "bubble"
      : "idle";
  const bubbleHasInlineActions = bubbleStackFanned ? anyBubbleHasInlineActions : activeBubbleHasInlineActions;
  const targetWindowSize = useMemo(() => {
    if (petWindowMode === "expanded") return resolvePetExpandedWindowSize(petSize);
    if (petWindowMode === "bubble") {
      return resolvePetBubbleWindowSize({
        queueLength: bubbleQueue.length,
        hasInlineActions: bubbleHasInlineActions,
        fanned: bubbleStackFanned,
        petSize,
      });
    }
    return { width: petCompactSize.width, height: petCompactSize.height };
  }, [
    bubbleHasInlineActions,
    bubbleQueue.length,
    bubbleStackFanned,
    petCompactSize.height,
    petCompactSize.width,
    petSize,
    petWindowMode,
  ]);

  // Keep the compact desktop pet pinned at its exact screen coordinates across idle ↔ bubble ↔ expanded
  useEffect(() => {
    if (!petSettingsLoaded && petWindowMode === "idle") return;
    let active = true;
    let rafId: number | null = null;
    let focusTimer: number | null = null;
    const prevMode = prevPetModeRef.current;
    const dims = targetWindowSize;

    const commitLayout = (layout: PetResizeLayoutPayload, mode: PetWindowMode) => {
      const offsetX = Number.isFinite(layout.petOffsetX) ? layout.petOffsetX : 0;
      document.documentElement.style.setProperty("--dp-pet-offset-x", `${offsetX}px`);
      setPetLayout({
        mode,
        alignX: layout.alignX,
        alignY: layout.alignY,
        petOffsetX: offsetX,
      });
    };

    const runResize = async () => {
      try {
        // Pre-apply target horizontal pet offset before expanding from compact idle:
        // CSS clamp(0px, var(--dp-pet-offset-x), calc(100vw - var(--dp-pet-compact-w))) stays 0px
        // while compact and snaps to exact petOffsetX on compositor frame 0 when the window widens atomically.
        if (prevMode === "idle" && petWindowMode !== "idle") {
          const planned = await invoke<PetResizeLayoutPayload>("desktop_pet_resize", {
            ...dims,
            mode: petWindowMode,
            dryRun: true,
          });
          if (!active) return;
          if (planned) {
            const plannedOffset = Number.isFinite(planned.petOffsetX) ? planned.petOffsetX : 0;
            document.documentElement.style.setProperty("--dp-pet-offset-x", `${plannedOffset}px`);
            await new Promise<void>((resolve) => {
              rafId = window.requestAnimationFrame(() => {
                rafId = null;
                resolve();
              });
            });
            if (!active) return;
          }
        }
        const settled = await invoke<PetResizeLayoutPayload>("desktop_pet_resize", {
          ...dims,
          mode: petWindowMode,
        });
        if (!active) return;
        prevPetModeRef.current = petWindowMode;
        if (settled) {
          commitLayout(settled, petWindowMode);
        }
        if (petWindowMode === "expanded") {
          focusTimer = window.setTimeout(() => {
            inputRef.current?.focus({ preventScroll: true });
          }, 60);
        }
      } catch {
        // Ignore transient resize races
      }
    };

    void runResize();
    return () => {
      active = false;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (focusTimer !== null) window.clearTimeout(focusTimer);
    };
  }, [petSettingsLoaded, petWindowMode, targetWindowSize]);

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
        detail: tr("已完成 · 点击查看交付 →", "Completed · Click to view deliverables →"),
        target: { taskId: m.task.id },
        at: m.task.updatedAt || m.task.createdAt,
      });
    }
    return list.slice(0, 4);
  }, [recentCompletedMatters, recentCompletions, tr]);

  const hasHubItems =
    Boolean(droppedFeed)
    || pendingApprovals.length > 0
    || urgentInboxItems.length > 0
    || liveChatRuns.length > 0
    || activeMatters.length > 0
    || tasksNavBadge.total > 0
    || mergedRecentCompletions.length > 0;

  const popoverVisible = petWindowMode !== "idle" && petLayout.mode === petWindowMode;

  // Report interactive bounding rectangles on Windows so transparent surroundings stay click-through.
  useEffect(() => {
    if (!isTauri() || !/^win/i.test(navigator.platform)) return;
    const root = rootRef.current;
    if (!root) return;

    const pushHitRects = () => {
      const rects: Array<{ x: number; y: number; width: number; height: number }> = [];
      const selectors = [
        ".dp-pet-stage",
        ".dp-hover-dock",
        ".dp-popover-slot > *",
      ];
      for (const selector of selectors) {
        root.querySelectorAll<HTMLElement>(selector).forEach((el) => {
          const style = window.getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden") return;
          const r = el.getBoundingClientRect();
          if (r.width > 1 && r.height > 1) {
            rects.push({
              x: Math.max(0, r.left),
              y: Math.max(0, r.top),
              width: r.width,
              height: r.height,
            });
          }
        });
      }
      const sig = rects
        .map((r) => `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}`)
        .join("|");
      if (sig === lastWinHitRectsSigRef.current) return;
      lastWinHitRectsSigRef.current = sig;
      void invoke("desktop_pet_set_hit_rects", { rects }).catch(() => {});
    };

    let rafId = window.requestAnimationFrame(pushHitRects);
    const schedule = () => {
      window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(pushHitRects);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(root);
    return () => {
      window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [bubbleQueue.length, bubbleStackFanned, expanded, petLayout, petSize, petWindowMode, popoverVisible]);

  return (
    <div
      ref={rootRef}
      className="dp-root"
      data-mode={petWindowMode}
      data-align-x={petLayout.alignX}
      data-align-y={petLayout.alignY}
      data-expanded={expanded || undefined}
      data-drag-over={dragOver || undefined}
      style={{
        "--dp-pet-size": `${petCompactSize.petSize}px`,
        "--dp-pet-anchor-w": `${petCompactSize.anchorWidth}px`,
        "--dp-pet-compact-w": `${petCompactSize.width}px`,
        "--dp-pet-offset-x": `${petLayout.petOffsetX}px`,
      } as CSSProperties}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.length) {
          e.preventDefault();
          if (!dragOver) setDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
      }}
      onDrop={handlePetDropTextOrLink}
    >
      {/* Unified Adaptive Popover Host (shared positioning for Notification Bubble & Mini Hub) */}
      {popoverVisible && (
        <div className="dp-popover-slot" data-kind={petWindowMode}>
          {/* Compact Floating Notification Bubble Stack (macOS-style layered deck + fan-out) */}
          {!expanded && activeBubble && (() => {
            const isFanned = bubbleStackFanned && bubbleQueue.length > 1;
            const visibleBubbles = isFanned ? bubbleQueue : bubbleQueue.slice(0, 3);
            const queuedExtra = bubbleQueue.length - 1;

            const renderBubbleCard = (
              bubble: DesktopPetNotificationPayload,
              stackIndex: number,
            ) => {
              const isFront = isFanned || stackIndex === 0;
              const ap = resolveBubbleApproval(bubble);
              const bubbleTaskId = extractBubbleTaskId(bubble);
              const bubbleMatter = bubbleTaskId ? (mattersById.get(bubbleTaskId) ?? null) : null;
              const busyAp = ap ? resolvingApprovalId === ap.id : false;
              const busyTask = bubbleTaskId ? actingBubbleTaskId === bubbleTaskId : false;
              const approvalOpts: DecisionOption[] = ap ? resolveApprovalDisplayOptions(ap) : [];
              const hasActionRow = bubbleHasActionRow(bubble);
              const resolvedTarget = ap
                ? buildApprovalNotificationTarget(ap)
                : (bubble.target ?? (bubbleTaskId ? { taskId: bubbleTaskId } : undefined));
              const bodyExcerpt = cleanPlainExcerpt(bubble.body, 96) || bubble.body;
              const openBubbleTarget = () => {
                setBubbleQueue((prev) => dismissPetBubblesMatching(prev, {
                  ids: [bubble.id],
                  ...(ap ? { approvalId: ap.id } : {}),
                  ...(!ap && bubbleTaskId ? { taskId: bubbleTaskId } : {}),
                }));
                openWorkspace(resolvedTarget);
              };
              const canCompleteMatter = Boolean(
                bubbleMatter && canMarkMatterComplete(resolveMatterInteractionState(bubbleMatter)),
              );
              const canRetryMatter = Boolean(
                bubbleTaskId && (
                  bubble.kind === "task_failed"
                  || bubbleMatter?.task.status === "failed"
                  || bubbleMatter?.matterPhase === "interrupted"
                ),
              );

              if (!isFront) {
                return (
                  <button
                    key={bubble.id}
                    type="button"
                    className="dp-bubble-card dp-bubble-card-behind"
                    data-tone={bubble.tone}
                    data-stack-index={stackIndex}
                    aria-label={tr("展开其余 {count} 条提醒", "Expand {count} more notifications", { count: queuedExtra })}
                    onClick={() => setBubbleStackFanned(true)}
                  >
                    <div className="dp-bubble-behind-ghost" aria-hidden="true">
                      <span className="dp-status-dot" data-tone={bubble.tone} />
                      <span className="dp-bubble-title">{bubble.title}</span>
                    </div>
                  </button>
                );
              }

              return (
                <section
                  key={bubble.id}
                  className="dp-bubble-card"
                  data-tone={bubble.tone}
                  data-stack-index={isFanned ? undefined : 0}
                  data-has-actions={hasActionRow ? "true" : undefined}
                  role={bubble.tone === "error" || bubble.tone === "warn" ? "alert" : "status"}
                  aria-label={bubble.title}
                >
                  <div className="dp-bubble-head">
                    <span className="dp-status-dot" data-tone={bubble.tone} />
                    <strong className="dp-bubble-title">{bubble.title}</strong>
                    {!isFanned && queuedExtra > 0 && (
                      <button
                        type="button"
                        className="dp-bubble-queue-pill"
                        title={tr("点击展开全部 {count} 条提醒", "Click to expand all {count} notifications", { count: bubbleQueue.length })}
                        aria-label={tr("展开全部 {count} 条提醒", "Expand all {count} notifications", { count: bubbleQueue.length })}
                        onClick={() => setBubbleStackFanned(true)}
                      >
                        +{queuedExtra}
                      </button>
                    )}
                    <button
                      type="button"
                      className="dp-bubble-close"
                      aria-label={tr("关闭提醒", "Dismiss notification")}
                      onClick={() => setBubbleQueue((prev) => dismissPetBubble(prev, bubble.id))}
                    >
                      <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                        <path d="M3 3 9 9M9 3 3 9" />
                      </svg>
                    </button>
                  </div>

                  {ap ? (
                    <div className="dp-bubble-body-static">
                      {bubble.subtitle && (
                        <div className="dp-bubble-subtitle">{bubble.subtitle}</div>
                      )}
                      <p className="dp-bubble-text">{bodyExcerpt}</p>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="dp-bubble-body-btn"
                      onClick={openBubbleTarget}
                    >
                      {bubble.subtitle && (
                        <div className="dp-bubble-subtitle">{bubble.subtitle}</div>
                      )}
                      {bodyExcerpt && <p className="dp-bubble-text">{bodyExcerpt}</p>}
                    </button>
                  )}

                  {ap ? (
                    <div className="dp-bubble-actions">
                      {requiresFullApprovalDetails(ap) ? (
                        <button type="button" className="dp-inline-btn is-primary" onClick={openBubbleTarget}>
                          {tr("查看详情 →", "Review Details →")}
                        </button>
                      ) : ap.actionKind === "secret_input" ? (
                        <>
                          <button
                            type="button"
                            className="dp-inline-btn is-primary"
                            disabled={busyAp}
                            onClick={openBubbleTarget}
                          >
                            {tr("前往安全录入 →", "Enter Securely →")}
                          </button>
                          <button
                            type="button"
                            className="dp-inline-btn is-danger"
                            disabled={busyAp}
                            onClick={() => { void handleResolveApprovalInline(ap, "rejected", "cancel"); }}
                          >
                            {busyAp ? tr("处理中…", "Working…") : tr("暂不配置", "Not Now")}
                          </button>
                        </>
                      ) : ap.actionKind === "browser_takeover" ? (
                        <>
                          <button
                            type="button"
                            className="dp-inline-btn is-primary"
                            disabled={busyAp}
                            onClick={openBubbleTarget}
                          >
                            {tr("接管网页 →", "Take Over Page →")}
                          </button>
                          <button
                            type="button"
                            className="dp-inline-btn"
                            disabled={busyAp}
                            onClick={() => { void handleResolveApprovalInline(ap, "approved", "resume"); }}
                          >
                            {busyAp ? tr("处理中…", "Working…") : tr("已完成继续", "Done, Continue")}
                          </button>
                          <button
                            type="button"
                            className="dp-inline-btn is-danger"
                            disabled={busyAp}
                            onClick={() => { void handleResolveApprovalInline(ap, "rejected", "cancel"); }}
                          >
                            {tr("停止", "Stop")}
                          </button>
                        </>
                      ) : approvalOpts.length > 0 ? (
                        <>
                          {approvalOpts.map((opt) => {
                            const rejectOpt = isRejectApprovalOption(opt);
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                className={`dp-inline-btn${opt.tone === "primary" && !rejectOpt ? " is-primary" : rejectOpt ? " is-danger" : ""}`}
                                disabled={busyAp}
                                onClick={() => {
                                  void handleResolveApprovalInline(
                                    ap,
                                    rejectOpt ? "rejected" : "approved",
                                    opt.id,
                                  );
                                }}
                              >
                                {busyAp ? tr("处理中…", "Working…") : opt.label}
                              </button>
                            );
                          })}
                          <button
                            type="button"
                            className="dp-inline-link"
                            onClick={openBubbleTarget}
                          >
                            {tr("详情 →", "Details →")}
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="dp-inline-btn is-primary"
                            disabled={busyAp}
                            onClick={() => { void handleResolveApprovalInline(ap, "approved"); }}
                          >
                            {busyAp ? tr("处理中…", "Working…") : tr("批准", "Approve")}
                          </button>
                          <button
                            type="button"
                            className="dp-inline-btn is-danger"
                            disabled={busyAp}
                            onClick={() => { void handleResolveApprovalInline(ap, "rejected"); }}
                          >
                            {tr("拒绝", "Reject")}
                          </button>
                          <button
                            type="button"
                            className="dp-inline-link"
                            onClick={openBubbleTarget}
                          >
                            {tr("详情 →", "Details →")}
                          </button>
                        </>
                      )}
                    </div>
                  ) : bubble.kind === "decision" ? (
                    <div className="dp-bubble-actions">
                      <button
                        type="button"
                        className="dp-inline-btn is-primary"
                        disabled={busyTask}
                        onClick={openBubbleTarget}
                      >
                        {tr("立即处理 →", "Handle Now →")}
                      </button>
                      {canRetryMatter && bubbleTaskId && (
                        <button
                          type="button"
                          className="dp-inline-btn"
                          disabled={busyTask}
                          onClick={() => { void handleRetryMatterInline(bubbleTaskId, bubble.id); }}
                        >
                          {busyTask ? tr("处理中…", "Working…") : tr("重试", "Retry")}
                        </button>
                      )}
                      {canCompleteMatter && bubbleMatter && (
                        <button
                          type="button"
                          className="dp-inline-btn"
                          disabled={busyTask}
                          onClick={() => { void handleCompleteMatterInline(bubbleMatter, bubble.id); }}
                        >
                          {busyTask ? tr("处理中…", "Working…") : tr("标记完成", "Mark Complete")}
                        </button>
                      )}
                      <button
                        type="button"
                        className="dp-inline-link"
                        onClick={() => setBubbleQueue((prev) => dismissPetBubble(prev, bubble.id))}
                      >
                        {tr("知道了", "Got It")}
                      </button>
                    </div>
                  ) : bubble.kind === "task_failed" && bubbleTaskId ? (
                    <div className="dp-bubble-actions">
                      <button
                        type="button"
                        className="dp-inline-btn is-primary"
                        disabled={busyTask}
                        onClick={() => { void handleRetryMatterInline(bubbleTaskId, bubble.id); }}
                      >
                        {busyTask ? tr("重试中…", "Retrying…") : tr("重试", "Retry")}
                      </button>
                      <button
                        type="button"
                        className="dp-inline-btn"
                        disabled={busyTask}
                        onClick={openBubbleTarget}
                      >
                        {tr("查看原因 →", "View Reason →")}
                      </button>
                      <button
                        type="button"
                        className="dp-inline-link"
                        onClick={() => setExpanded(true)}
                      >
                        {tr("展开面板", "Expand")}
                      </button>
                    </div>
                  ) : (
                    <div className="dp-bubble-foot">
                      <button
                        type="button"
                        className="dp-bubble-foot-action"
                        onClick={openBubbleTarget}
                      >
                        {resolvePetBubbleActionHint(bubble)}
                      </button>
                      <button
                        type="button"
                        className="dp-bubble-foot-muted"
                        onClick={() => setExpanded(true)}
                      >
                        {tr("展开面板", "Expand")}
                      </button>
                    </div>
                  )}

                  {!isFanned && stackIndex === 0 && activeBubbleAutoDismissMs !== null && (
                    <div className="dp-bubble-timer" aria-hidden="true">
                      <span
                        key={bubble.id}
                        className="dp-bubble-timer-bar"
                        style={{
                          animationDuration: `${activeBubbleAutoDismissMs}ms`,
                          animationPlayState: bubbleHovered || resolvingApprovalId !== null || actingBubbleTaskId !== null ? "paused" : "running",
                        }}
                      />
                    </div>
                  )}
                </section>
              );
            };

            return (
              <div
                className="dp-bubble-stack"
                data-stack-depth={visibleBubbles.length}
                data-fanned={isFanned ? "true" : "false"}
                onMouseEnter={() => setBubbleHovered(true)}
                onMouseLeave={() => setBubbleHovered(false)}
                onPointerLeave={() => setBubbleHovered(false)}
              >
                {isFanned && (
                  <div className="dp-bubble-stack-bar">
                    <span className="dp-bubble-stack-count">
                      {tr("{count} 条提醒", "{count} notifications", { count: bubbleQueue.length })}
                    </span>
                    <div className="dp-bubble-stack-bar-actions">
                      <button
                        type="button"
                        className="dp-bubble-stack-btn"
                        onClick={() => setBubbleStackFanned(false)}
                      >
                        {tr("收起堆叠", "Collapse Stack")}
                      </button>
                      <button
                        type="button"
                        className="dp-bubble-stack-btn"
                        onClick={() => {
                          setBubbleStackFanned(false);
                          setBubbleQueue([]);
                        }}
                      >
                        {tr("全部清除", "Clear All")}
                      </button>
                    </div>
                  </div>
                )}
                <div className="dp-bubble-stack-deck">
                  {visibleBubbles.map((bubble, idx) => renderBubbleCard(bubble, idx))}
                </div>
              </div>
            );
          })()}

          {/* Expanded App-Level Keyline Mini Hub (Global Live Progress + Quick Dispatch) */}
          {expanded && (
        <section className="dp-mini-card" aria-label={tr("Keyline 桌面动态与快捷任务", "Keyline Desktop Activity & Quick Tasks")}>
          <header className="dp-mini-head" data-tauri-drag-region="">
            <div className="dp-mini-brand">
              <span className="dp-mini-partner-name">{petName}</span>
              {(bundle?.organizations?.length ?? 0) > 1 && bundle?.activeOrgId && (() => {
                const activeOrg = bundle.organizations?.find((o) => o.id === bundle.activeOrgId);
                return activeOrg ? (
                  <span
                    className="dp-mini-status-pill"
                    data-tone="neutral"
                    title={tr("当前生效组织：{name}", "Active workspace organization: {name}", { name: activeOrg.name })}
                  >
                    {activeOrg.name}
                  </span>
                ) : null;
              })()}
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
              <Tooltip content={tr("桌宠形象与设置", "Desktop Pet Appearance & Settings")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="dp-mini-icon-btn"
                  aria-label={tr("桌宠设置", "Desktop Pet Settings")}
                  onClick={() => openWorkspace({ section: "settings", settingsPage: "desktop-pet" })}
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="8" cy="8" r="2.1" />
                    <path d="M8 2.3v1.4m0 8.6v1.4M2.3 8h1.4m8.6 0h1.4M4 4l1 1m6 6 1 1M12 4l-1 1m-6 6-1 1" />
                  </svg>
                </button>
              )} />
              <Tooltip content={tr("打开 Keyline 指挥台", "Open Keyline Workspace")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="dp-mini-icon-btn"
                  aria-label={tr("打开 Keyline 指挥台", "Open Keyline Workspace")}
                  onClick={() => openWorkspace()}
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M6.8 3.2H4a1.2 1.2 0 0 0-1.2 1.2V12A1.2 1.2 0 0 0 4 13.2h7.6a1.2 1.2 0 0 0 1.2-1.2V9.2" />
                    <path d="M9.5 2.8h3.7v3.7M13.2 2.8 7.6 8.4" />
                  </svg>
                </button>
              )} />
              <Tooltip content={tr("收起面板 (Esc)", "Collapse panel (Esc)")} placement="down" renderAnchor={(props) => (
                <button
                  {...props}
                  type="button"
                  className="dp-mini-icon-btn"
                  aria-label={tr("收起面板", "Collapse panel")}
                  onClick={() => setExpanded(false)}
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                    <path d="M3.5 8h9" />
                  </svg>
                </button>
              )} />
            </div>
          </header>

          <div className="dp-mini-feed">
            {statusNotice && (
              <div className="dp-mini-notice" role="status">{statusNotice}</div>
            )}

            {droppedFeed && (
              <div className="dp-drop-card" aria-label={tr("桌宠快捷投喂", "Desktop Pet Quick Drop")}>
                <div className="dp-drop-card-head">
                  <span className="dp-drop-card-title">
                    {droppedFeed.files.length > 0
                      ? (droppedFeed.files.length === 1
                        ? tr("已接收 {count} 个文件", "Received {count} file", { count: droppedFeed.files.length })
                        : tr("已接收 {count} 个文件", "Received {count} files", { count: droppedFeed.files.length }))
                      : tr("已接收拖入内容", "Received dropped content")}
                  </span>
                  <Tooltip content={tr("清除投喂内容", "Clear dropped content")} placement="down" renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="dp-drop-clear-btn"
                      aria-label={tr("清除投喂内容", "Clear dropped content")}
                      onClick={() => setDroppedFeed(null)}
                    >
                      ×
                    </button>
                  )} />
                </div>
                <div className="dp-drop-card-preview">
                  {droppedFeed.files.length > 0 ? (
                    <>
                      <div className="dp-drop-files">
                        {droppedFeed.files.map((f, i) => {
                          const fileKey = `${f.id ?? f.name}-${i}`;
                          const isPreviewing = previewDropFileKey === fileKey;
                          return (
                            <button
                              key={fileKey}
                              type="button"
                              className="dp-drop-file-pill"
                              data-active={isPreviewing || undefined}
                              aria-pressed={isPreviewing}
                              title={tr("点击预览 {name}", "Click to preview {name}", { name: f.name })}
                              onClick={() => {
                                setPreviewDropFileKey((curr) => (curr === fileKey ? null : fileKey));
                              }}
                            >
                              {f.isImage ? "🖼" : "📄"} {f.name}
                            </button>
                          );
                        })}
                      </div>
                      {(() => {
                        if (!previewDropFileKey) return null;
                        const activeFile = droppedFeed.files.find(
                          (f, i) => `${f.id ?? f.name}-${i}` === previewDropFileKey,
                        );
                        if (!activeFile) return null;
                        return (
                          <div className="dp-drop-file-preview-box">
                            <DraftAttachmentPreview
                              compact
                              target={{
                                id: activeFile.id ?? previewDropFileKey,
                                nativeId: activeFile.id,
                                contextId: activeFile.contextId,
                                name: activeFile.name,
                                type: activeFile.mime,
                                size: activeFile.size,
                                base64: activeFile.base64,
                                previewUrl: activeFile.isImage && activeFile.base64
                                  ? `data:${activeFile.mime};base64,${activeFile.base64}`
                                  : undefined,
                                textExcerpt: activeFile.textExcerpt,
                              }}
                              onClose={() => setPreviewDropFileKey(null)}
                              onOpenLink={(url) => {
                                void invoke("agent_open_link", { url }).catch(() => {});
                              }}
                            />
                          </div>
                        );
                      })()}
                    </>
                  ) : (
                    <p className="dp-drop-text-excerpt">{cleanPlainExcerpt(droppedFeed.text, 120)}</p>
                  )}
                </div>
                <div className="dp-drop-actions">
                  <button
                    type="button"
                    className="dp-inline-btn is-primary"
                    disabled={submitting}
                    onClick={() => { void handleDroppedFeedAction("smart", taskInput); }}
                  >
                    {tr("智能派单", "Smart Dispatch")}
                  </button>
                  <button
                    type="button"
                    className="dp-inline-btn"
                    disabled={submitting}
                    onClick={() => { void handleDroppedFeedAction("summarize"); }}
                  >
                    {droppedFeed.files.some((f) => f.isImage) ? tr("解析图片", "Analyze Image") : tr("提炼要点", "Summarize")}
                  </button>
                  <button
                    type="button"
                    className="dp-inline-btn"
                    disabled={submitting}
                    onClick={() => { void handleDroppedFeedAction("translate"); }}
                  >
                    {tr("翻译", "Translate")}
                  </button>
                </div>
              </div>
            )}

            {!hasHubItems ? (
              <div className="dp-mini-empty">
                {tr(
                  "当前没有进行中的对话或任务。直接在下方输入，或把文件/图片/文字拖给我就地处理。",
                  "No active chats or tasks right now. Type below or drop files, images, or text here to handle immediately.",
                )}
              </div>
            ) : (
              <>
                {pendingApprovals.length > 0 && (
                  <div className="dp-hub-group">
                    <div className="dp-hub-group-label">
                      {tr("待你拍板 ({count})", "Needs Decision ({count})", { count: pendingApprovals.length })}
                    </div>
                    {pendingApprovals.slice(0, 2).map((ap) => {
                      const requester = ap.agentId ? agentsById.get(ap.agentId) : undefined;
                      const matterTitle = ap.rootTaskId ? mattersById.get(ap.rootTaskId)?.task.title?.trim() : undefined;
                      const displayTitle = formatApprovalDisplayTitle(ap, { contextTitle: matterTitle });
                      const busyAp = resolvingApprovalId === ap.id;
                      const opts: DecisionOption[] = resolveApprovalDisplayOptions(ap);
                      const apTarget = buildApprovalNotificationTarget(ap);
                      return (
                        <div key={ap.id} className="dp-approval-card">
                          <div className="dp-approval-head">
                            <span className="dp-status-dot" data-tone="warn" />
                            <div className="dp-approval-copy">
                              <strong>{displayTitle}</strong>
                              <span>
                                {[
                                  requester?.name,
                                  matterTitle,
                                  cleanPlainExcerpt(ap.summary, 68) || tr("等待你的确认", "Waiting for your confirmation"),
                                ].filter(Boolean).join(" · ")}
                              </span>
                            </div>
                          </div>
                          <div className="dp-approval-actions">
                            {requiresFullApprovalDetails(ap) ? (
                              <button type="button" className="dp-inline-btn is-primary" onClick={() => openWorkspace(apTarget)}>
                                {tr("查看详情 →", "Review Details →")}
                              </button>
                            ) : ap.actionKind === "secret_input" ? (
                              <>
                                <button
                                  type="button"
                                  className="dp-inline-btn is-primary"
                                  disabled={busyAp}
                                  onClick={() => openWorkspace(apTarget)}
                                >
                                  {tr("前往安全录入 →", "Enter Securely →")}
                                </button>
                                <button
                                  type="button"
                                  className="dp-inline-btn is-danger"
                                  disabled={busyAp}
                                  onClick={() => { void handleResolveApprovalInline(ap, "rejected", "cancel"); }}
                                >
                                  {busyAp ? tr("处理中…", "Working…") : tr("暂不配置", "Not Now")}
                                </button>
                              </>
                            ) : ap.actionKind === "browser_takeover" ? (
                              <>
                                <button
                                  type="button"
                                  className="dp-inline-btn is-primary"
                                  disabled={busyAp}
                                  onClick={() => openWorkspace(apTarget)}
                                >
                                  {tr("接管网页 →", "Take Over Page →")}
                                </button>
                                <button
                                  type="button"
                                  className="dp-inline-btn"
                                  disabled={busyAp}
                                  onClick={() => { void handleResolveApprovalInline(ap, "approved", "resume"); }}
                                >
                                  {busyAp ? tr("处理中…", "Working…") : tr("已完成继续", "Done, Continue")}
                                </button>
                                <button
                                  type="button"
                                  className="dp-inline-btn is-danger"
                                  disabled={busyAp}
                                  onClick={() => { void handleResolveApprovalInline(ap, "rejected", "cancel"); }}
                                >
                                  {tr("停止", "Stop")}
                                </button>
                              </>
                            ) : opts.length > 0 ? (
                              <>
                                {opts.map((opt) => {
                                  const rejectOpt = isRejectApprovalOption(opt);
                                  return (
                                    <button
                                      key={opt.id}
                                      type="button"
                                      className={`dp-inline-btn${opt.tone === "primary" && !rejectOpt ? " is-primary" : rejectOpt ? " is-danger" : ""}`}
                                      disabled={busyAp}
                                      onClick={() => {
                                        void handleResolveApprovalInline(
                                          ap,
                                          rejectOpt ? "rejected" : "approved",
                                          opt.id,
                                        );
                                      }}
                                    >
                                      {busyAp ? tr("处理中…", "Working…") : opt.label}
                                    </button>
                                  );
                                })}
                                <button
                                  type="button"
                                  className="dp-inline-link"
                                  onClick={() => openWorkspace(apTarget)}
                                >
                                  {tr("详情 →", "Details →")}
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  className="dp-inline-btn is-primary"
                                  disabled={busyAp}
                                  onClick={() => { void handleResolveApprovalInline(ap, "approved"); }}
                                >
                                  {busyAp ? tr("处理中…", "Working…") : tr("批准", "Approve")}
                                </button>
                                <button
                                  type="button"
                                  className="dp-inline-btn is-danger"
                                  disabled={busyAp}
                                  onClick={() => { void handleResolveApprovalInline(ap, "rejected"); }}
                                >
                                  {tr("拒绝", "Reject")}
                                </button>
                                <button
                                  type="button"
                                  className="dp-inline-link"
                                  onClick={() => openWorkspace(apTarget)}
                                >
                                  {tr("详情 →", "Details →")}
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    {pendingApprovals.length > 2 && (
                      <button
                        type="button"
                        className="dp-hub-item"
                        data-tone="warn"
                        onClick={() => openWorkspace({ section: "inbox" })}
                      >
                        <span className="dp-status-dot" data-tone="warn" />
                        <div className="dp-hub-item-copy">
                          <strong>
                            {pendingApprovals.length - 2 === 1
                              ? tr("还有 {count} 项待拍板审批", "{count} more approval needs decision", { count: pendingApprovals.length - 2 })
                              : tr("还有 {count} 项待拍板审批", "{count} more approvals need decision", { count: pendingApprovals.length - 2 })}
                          </strong>
                          <span>{tr("点击打开「任务 · 待我处理」集中处理 →", "Open Tasks · My Turn to handle all →")}</span>
                        </div>
                      </button>
                    )}
                  </div>
                )}

                {pendingApprovals.length === 0 && urgentInboxItems.length > 0 && (() => {
                  const firstUrgent = urgentInboxItems[0];
                  const urgentTarget: Record<string, unknown> = firstUrgent?.rootTaskId
                    ? { taskId: firstUrgent.rootTaskId }
                    : firstUrgent?.channelId
                      ? { section: "chat", channelId: firstUrgent.channelId }
                      : { section: "inbox" };
                  return (
                    <div className="dp-hub-group">
                      <div className="dp-hub-group-label">{tr("待你审阅", "Pending Review")}</div>
                      <button
                        type="button"
                        className="dp-hub-item"
                        data-tone="warn"
                        onClick={() => openWorkspace(urgentTarget)}
                      >
                        <span className="dp-status-dot" data-tone="warn" />
                        <div className="dp-hub-item-copy">
                          <strong>
                            {firstUrgent?.title || (urgentInboxItems.length === 1
                              ? tr("有 {count} 份方案待审阅", "{count} plan pending review", { count: urgentInboxItems.length })
                              : tr("有 {count} 份方案待审阅", "{count} plans pending review", { count: urgentInboxItems.length }))}
                          </strong>
                          <span>{tr("点击前往处理 →", "Click to handle →")}</span>
                        </div>
                      </button>
                    </div>
                  );
                })()}

                {liveChatRuns.length > 0 && (
                  <div className="dp-hub-group">
                    <div className="dp-hub-group-label">
                      {tr("对话进行中 ({count})", "Active Chats ({count})", { count: liveChatRuns.length })}
                    </div>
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
                            <strong>{partner?.name ?? tr("伙伴", "Partner")} · {phaseLabel(run.phase)}</strong>
                            <span>
                              {run.activeToolLabel ? `${run.activeToolLabel} · ` : ""}
                              {tr("已进行 {elapsed} · 点击查看 →", "Elapsed {elapsed} · Click to view →", {
                                elapsed: formatElapsedCompact(run.startedAt, nowMs),
                              })}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}

                {activeMatters.length > 0 && (
                  <div className="dp-hub-group">
                    <div className="dp-hub-group-label">
                      {tr("任务推进中 ({count})", "Tasks In Progress ({count})", { count: activeMatters.length })}
                    </div>
                    {activeMatters.slice(0, 4).map((matter) => {
                      const owner = agentsById.get(matter.ownerAgentId);
                      const hasMainTurnWork = matter.task.status === "running"
                        || Boolean(matter.subtasksPreview?.some((s) => s.status === "running" || s.status === "queued"));
                      const waitingOnSubagent = !hasMainTurnWork
                        && Boolean(matter.activeAsyncSubagents?.some((s) => s.wakeOnComplete));
                      const waitingOnAsync = !hasMainTurnWork
                        && !waitingOnSubagent
                        && Boolean(matter.activeAsyncCommands?.some((c) => c.wakeOnComplete));
                      const waitingOnWatch = !hasMainTurnWork
                        && !waitingOnSubagent
                        && !waitingOnAsync
                        && Boolean(matter.activeWakeupWatches?.some((w) => w.status === "active"));
                      const phase = waitingOnSubagent
                        ? tr("子代理执行中", "Sub-agent Running")
                        : waitingOnAsync
                          ? tr("后台执行中", "Running in Background")
                          : waitingOnWatch
                            ? tr("等待唤醒中", "Waiting to Resume")
                            : localizeMatterPhaseLabel(matter.matterPhase);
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
                              {matter.progressTotal > 1
                                ? ` · ${tr("子任务 {done}/{total}", "Subtasks {done}/{total}", {
                                    done: matter.progressDone,
                                    total: matter.progressTotal,
                                  })}`
                                : ""}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}

                {(tasksNavBadge.unseenCount + tasksNavBadge.viewedPendingCount) > 0 && (
                  <div className="dp-hub-group">
                    <div className="dp-hub-group-label">{tr("待我处理", "My Turn")}</div>
                    <button
                      type="button"
                      className="dp-hub-item"
                      data-tone="ready"
                      onClick={() => openWorkspace({ section: "inbox" })}
                    >
                      <span className="dp-status-dot" data-tone="ready" />
                      <div className="dp-hub-item-copy">
                        <strong>
                          {(tasksNavBadge.unseenCount + tasksNavBadge.viewedPendingCount) === 1
                            ? tr("{count} 项任务待你确认或完成", "{count} task awaits your review or completion", {
                                count: tasksNavBadge.unseenCount + tasksNavBadge.viewedPendingCount,
                              })
                            : tr("{count} 项任务待你确认或完成", "{count} tasks await your review or completion", {
                                count: tasksNavBadge.unseenCount + tasksNavBadge.viewedPendingCount,
                              })}
                        </strong>
                        <span>
                          {tasksNavBadge.viewedPendingCount > 0
                            ? tr("含 {count} 项已看未处理 · 打开「任务」处理 →", "Includes {count} viewed & pending · Open Tasks →", {
                                count: tasksNavBadge.viewedPendingCount,
                              })
                            : tr("打开「任务 · 待我处理」→", "Open Tasks · My Turn →")}
                        </span>
                      </div>
                    </button>
                  </div>
                )}

                {mergedRecentCompletions.length > 0 && (
                  <div className="dp-hub-group">
                    <div className="dp-hub-group-label">{tr("最近完成", "Recently Completed")}</div>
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

          {(() => {
            const petPermKind = petVoice.permissionKind ?? detectSystemPermissionFromMessage(dispatchError);
            if (petPermKind) {
              return (
                <div className="dp-mini-perm-wrap">
                  <PermissionPromptBanner
                    variant="compact"
                    kind={petPermKind}
                    onDismiss={() => {
                      setDispatchError("");
                      petVoice.clearError();
                    }}
                  />
                </div>
              );
            }
            if (dispatchError) {
              return <div className="dp-mini-error" role="alert">{dispatchError}</div>;
            }
            if (pttState.active) {
              return (
                <div className="dp-mini-notice" role="status">
                  🎙 {tr("正在聆听…", "Listening…")} {pttState.autoSend ? tr("松开按键自动派发任务", "Release key to dispatch task") : tr("松开按键结束录音", "Release key to stop recording")}
                </div>
              );
            }
            return null;
          })()}
          <form className="dp-mini-composer" onSubmit={(e) => { void handleDispatchTask(e); }}>
            <input
              ref={inputRef}
              type="text"
              className="dp-mini-input"
              value={taskInput}
              disabled={submitting}
              placeholder={droppedFeed
                ? tr("针对投喂内容补充说明，回车派发…", "Add instructions for dropped content, press Enter to dispatch…")
                : tr("快速交代一件新任务，回车派发…", "Quickly assign a new task, press Enter to dispatch…")}
              onChange={(e) => {
                setTaskInput(e.target.value);
                if (dispatchError) setDispatchError("");
              }}
              onPaste={(e: ClipboardEvent<HTMLInputElement>) => {
                if (submitting) return;
                const domFiles = getClipboardFiles(e.clipboardData);
                const attachDomFiles = (files: File[]) => {
                  if (files.some((file) => file.size <= 0)) {
                    setDispatchError(i18nTr("不能添加空文件。", "Cannot add empty files."));
                    return;
                  }
                  const existingCount = droppedFeed?.files.length ?? 0;
                  if (existingCount + files.length > 6) {
                    setDispatchError(i18nTr("每次最多添加 6 个附件。", "You can attach up to 6 files at a time."));
                    return;
                  }
                  void Promise.all(files.map(async (file): Promise<DroppedFeedFile> => {
                    const mime = inferPreviewMimeType({ name: file.name, mimeType: file.type });
                    const isImage = /^image\/(png|jpeg|gif|webp)$/i.test(mime);
                    const staged = await stageFileViaTauriChunks(file);
                    return {
                      contextId: staged.contextId,
                      id: staged.id,
                      name: staged.name || file.name || "attachment",
                      mime,
                      size: file.size,
                      isImage,
                    };
                  })).then((loaded) => {
                    setDroppedFeed((prev) => ({
                      text: prev?.text,
                      files: [...(prev?.files ?? []), ...loaded].slice(0, 6),
                    }));
                    setDispatchError("");
                    setStatusNotice("");
                    setExpanded(true);
                  }).catch(() => {
                    setDispatchError(i18nTr("无法读取粘贴的文件。", "Unable to read the pasted file."));
                  });
                };

                if (!isTauri()) {
                  if (!domFiles.length) return;
                  e.preventDefault();
                  attachDomFiles(domFiles);
                  return;
                }

                e.preventDefault();
                const targetEl = e.currentTarget;
                const plainText = e.clipboardData.getData("text/plain");
                const remaining = Math.max(0, 6 - (droppedFeed?.files.length ?? 0));
                void resolvePastedContent({
                  isTauri: true,
                  limit: remaining,
                  domFiles,
                  plainText,
                  readNativeClipboardFiles: (limit) =>
                    invoke<ClipboardFilesResult>("agent_read_clipboard_files", { limit }),
                }).then((outcome) => {
                  if (outcome.kind === "native_files") {
                    setDroppedFeed((prev) => ({
                      text: prev?.text,
                      files: [...(prev?.files ?? []), ...outcome.files].slice(0, 6),
                    }));
                    setDispatchError("");
                    setStatusNotice("");
                    setExpanded(true);
                  } else if (outcome.kind === "error") {
                    setDispatchError(outcome.message);
                  } else if (outcome.kind === "dom_files") {
                    attachDomFiles(outcome.files);
                  } else if (outcome.kind === "text") {
                    insertPlainTextIntoEditable(targetEl, outcome.text, (nextText) => {
                      setTaskInput(nextText);
                      if (dispatchError) setDispatchError("");
                    });
                  }
                });
              }}
              onCompositionStart={petIme.onCompositionStart}
              onCompositionEnd={petIme.onCompositionEnd}
              onBlur={petIme.onBlur}
              onKeyDown={(e) => {
                petIme.shouldIgnoreKeyDown(e, { keys: ["Enter"] });
              }}
            />
            {petVoice.supported && <Tooltip content={petVoice.listening ? tr("点击停止语音输入", "Click to stop voice input") : tr("语音输入", "Voice input")} placement="up" renderAnchor={(props) => (
              <button
                {...props}
                type="button"
                className="dp-mini-mic-btn"
                data-listening={petVoice.listening || undefined}
                aria-label={petVoice.listening ? tr("停止语音输入", "Stop voice input") : tr("语音输入", "Voice input")}
                disabled={submitting}
                onClick={() => petVoice.toggle()}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="5.8" y="2.2" width="4.4" height="7.2" rx="2.2" />
                  <path d="M3.5 7.8a4.5 4.5 0 0 0 9 0M8 12.3v1.8M5.8 14.1h4.4" />
                </svg>
              </button>
            )} />}
            <Tooltip content={tr("派发后台任务 (Enter)", "Dispatch background task (Enter)")} placement="up" renderAnchor={(props) => (
              <button
                {...props}
                type="submit"
                className="dp-mini-send-btn"
                disabled={submitting || (!taskInput.trim() && !droppedFeed)}
                aria-label={tr("派发任务", "Dispatch task")}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M8 12.5V3.5M4.2 7.3 8 3.5l3.8 3.8" />
                </svg>
              </button>
            )} />
          </form>
        </section>
          )}
        </div>
      )}

      {/* Independent Keyline Mofli Pet (Pure Native States & Cues) + Hover Dock */}
      <div className="dp-pet-anchor">
        {dragOver && (
          <div className="dp-drag-badge" aria-hidden="true">{tr("松手交给我", "Drop it here")}</div>
        )}
        <div
          className="dp-pet-stage"
          data-scene={liveScene}
          data-celebrating={celebrating || undefined}
          data-drag-over={dragOver || undefined}
        >
          <PartnerAvatar
            agent={petIdentity}
            mofliConfig={petMofli}
            size="pet"
            interactive
            liveSurfaceMode={useSvgSurface ? "none" : undefined}
            windowGaze
            scene={liveScene}
            onPetTap={handlePetTap}
            onPetDoubleClick={() => setExpanded((v) => !v)}
            onWindowDragStart={handleStartDragging}
            title={tr("{name} · {status} · 单击展开 · 拖拽移动", "{name} · {status} · Click to expand · Drag to move", {
              name: petName,
              status: hubStatusText,
            })}
          />
        </div>

        <div className="dp-hover-dock" role="toolbar" aria-label={tr("Keyline 桌宠操作", "Keyline Desktop Pet Actions")}>
          <Tooltip content={expanded ? tr("收起动态", "Collapse Activity") : tr("任务动态", "Task Activity")} placement="up" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="dp-dock-btn"
              data-active={expanded || undefined}
              aria-label={expanded ? tr("收起任务动态", "Collapse task activity") : tr("任务动态与快捷交代", "Task activity & quick dispatch")}
              onClick={() => setExpanded((v) => !v)}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M8.7 2.2 4.2 8.7h3.6l-.5 5.1 4.5-6.5H8.2l.5-5.1Z" />
              </svg>
            </button>
          )} />
          <Tooltip content={tr("打开指挥台", "Open Workspace")} placement="up" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="dp-dock-btn"
              aria-label={tr("打开 Keyline 指挥台", "Open Keyline Workspace")}
              onClick={() => openWorkspace()}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M6.8 3.2H4a1.2 1.2 0 0 0-1.2 1.2V12A1.2 1.2 0 0 0 4 13.2h7.6a1.2 1.2 0 0 0 1.2-1.2V9.2" />
                <path d="M9.5 2.8h3.7v3.7M13.2 2.8 7.6 8.4" />
              </svg>
            </button>
          )} />
          <Tooltip content={tr("桌宠设置", "Desktop Pet Settings")} placement="up" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="dp-dock-btn"
              aria-label={tr("桌宠设置", "Desktop Pet Settings")}
              onClick={() => openWorkspace({ section: "settings", settingsPage: "desktop-pet" })}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="8" cy="8" r="2.1" />
                <path d="M8 2.3v1.4m0 8.6v1.4M2.3 8h1.4m8.6 0h1.4M4 4l1 1m6 6 1 1M12 4l-1 1m-6 6-1 1" />
              </svg>
            </button>
          )} />
          <Tooltip content={tr("隐藏桌宠", "Hide Desktop Pet")} placement="up" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="dp-dock-btn"
              aria-label={tr("隐藏桌宠", "Hide Desktop Pet")}
              onClick={() => { void invoke("desktop_pet_hide").catch(() => {}); }}
            >
              <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" aria-hidden="true">
                <path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8" />
              </svg>
            </button>
          )} />
        </div>
      </div>
    </div>
  );
}
