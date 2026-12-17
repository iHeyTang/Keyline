import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button, Menu, Switch, type MenuGroup } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  FolderWatcher,
  GitHubWatcher,
  MatterSummary,
  PlatformEndpoint,
  ScheduleRunHistoryItem,
  SignalEntityState,
  SignalFlowRule,
  TaskProject,
  TaskSchedule,
} from "../../packages/agent/protocol.ts";
import type { AutomationDraft } from "../../packages/agent/automation-draft.ts";
import { analyzeAutomationOptimizationInsights } from "../../packages/agent/automation-insights.ts";
import type { PartnerConnectorRecord } from "../../packages/agent/connectors/types.ts";
import { describeScheduleRule, formatNextRunLabel } from "../shared/schedule-helpers";
import { AutomationNLComposer } from "./AutomationNLComposer";
import { CapabilityBoundaryButton } from "../shared/CapabilityBoundaryButton";
import { MATTER_PHASE_META } from "../shared/matter-phase-meta";
import { MatterStatusGlyph } from "../shared/MatterStatusGlyph";
import {
  formatWaitingSummary,
  getMatterCurrentStateLine,
  isMatterUnseen,
  resolveMatterInteractionState,
  resolveMatterSidebarStatus,
  resolveMatterStatusIconKind,
} from "../shared/matter-disposition";
import {
  buildAutomationStarterScenarios,
  countAutomationMattersByRule,
  formatAutomationRuleKindLabel,
  formatAutomationTriggerTime,
  formatGitHubReplyModeLabel,
  formatGitHubWatchEventsLabel,
  formatSignalSourceKindLabel,
  formatSignalTargetKindLabel,
  formatWatcherExtensionsLabel,
  formatWatcherFolderLabel,
  getMatterAutomationRuleKey,
  getMatterAutomationSource,
  sortUnifiedAutomationRules,
  type AutomationStageViewMode,
  type UnifiedAutomationRule,
} from "./automation-view-model";

function ClockGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="8" cy="8" r="5.8" />
      <path d="M8 4.8V8l2.2 1.4" />
    </svg>
  );
}

function FolderGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.2 4.5a1.3 1.3 0 0 1 1.3-1.3h2.8l1.3 1.5h4.9a1.3 1.3 0 0 1 1.3 1.3v5.7a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.5Z" />
    </svg>
  );
}

function GitHubGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M8 1.5a6.5 6.5 0 0 0-2.055 12.668c.325.06.444-.14.444-.312 0-.154-.006-.562-.009-1.103-1.808.393-2.19-.871-2.19-.871-.296-.752-.722-.952-.722-.952-.59-.403.045-.395.045-.395.653.046.996.67.996.67.58.994 1.522.707 1.893.541.059-.42.227-.707.413-.87-1.443-.164-2.961-.722-2.961-3.212 0-.71.254-1.29.67-1.744-.067-.165-.29-.826.063-1.721 0 0 .546-.175 1.788.666a6.23 6.23 0 0 1 1.628-.219c.552.003 1.108.075 1.628.219 1.241-.841 1.786-.666 1.786-.666.355.895.132 1.556.065 1.72.417.455.669 1.035.669 1.745 0 2.496-1.52 3.046-2.968 3.206.233.201.441.598.441 1.204 0 .869-.008 1.57-.008 1.783 0 .173.117.375.447.311A6.501 6.501 0 0 0 8 1.5Z"
      />
    </svg>
  );
}

function MoreDotsGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="3.5" cy="8" r="1.2" />
      <circle cx="8" cy="8" r="1.2" />
      <circle cx="12.5" cy="8" r="1.2" />
    </svg>
  );
}

function ChevronRightGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m6 3.8 4.2 4.2L6 12.2" />
    </svg>
  );
}

function EmptyTasksGlyph() {
  return (
    <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.5" y="2.8" width="11" height="10.4" rx="2.2" />
      <path d="M5.5 6.4h5M5.5 9.4h3.2" />
    </svg>
  );
}

function SignalFlowGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="3.3" cy="8" r="1.7" />
      <circle cx="12.7" cy="4.2" r="1.7" />
      <circle cx="12.7" cy="11.8" r="1.7" />
      <path d="M5 7.4 11 4.8M5 8.6l6 2.6" />
    </svg>
  );
}

function getRuleTitle(rule: UnifiedAutomationRule): string {
  if (rule.kind === "signal_flow") return rule.flow.title;
  if (rule.kind === "schedule") return rule.schedule.title;
  if (rule.kind === "watcher") return rule.watcher.title;
  return rule.githubWatcher.title;
}

export interface AutomationCenterViewProps {
  viewMode: AutomationStageViewMode;
  onViewModeChange: (mode: AutomationStageViewMode) => void;
  selectedRuleKey: string | null;
  onSelectRuleKey: (ruleKey: string | null) => void;
  triggeredMatters: readonly MatterSummary[];
  allScopedAutomationMatters: readonly MatterSummary[];
  loadingTriggeredMatters?: boolean;
  schedules: readonly TaskSchedule[];
  watchers: readonly FolderWatcher[];
  githubWatchers?: readonly GitHubWatcher[];
  signalFlows?: readonly SignalFlowRule[];
  agentsById: ReadonlyMap<string, AgentProfile>;
  projectsById: ReadonlyMap<string, TaskProject>;
  mattersById: Map<string, MatterSummary>;
  connectorsByBindingId: ReadonlyMap<string, PartnerConnectorRecord>;
  endpointsById?: ReadonlyMap<string, PlatformEndpoint>;
  selectedProject?: TaskProject;
  effectiveProjectFilter: string;
  activeProjectIdForCreate?: string;
  activeChannelId?: string;
  activeFilterAgent?: AgentProfile;
  searchQuery: string;
  onClearSearch: () => void;
  onClearAgentFilter: () => void;
  onToggleSchedule: (scheduleId: string, enabled: boolean) => void;
  onDeleteSchedule: (scheduleId: string) => void;
  onEditSchedule?: (schedule: TaskSchedule) => void;
  onRunScheduleNow?: (scheduleId: string) => Promise<void> | void;
  onToggleWatcher?: (watcherId: string, enabled: boolean) => void;
  onDeleteWatcher?: (watcherId: string) => void;
  onEditWatcher?: (watcher: FolderWatcher) => void;
  onScanWatcherNow?: (watcherId: string) => Promise<void> | void;
  onToggleGitHubWatcher?: (watcherId: string, enabled: boolean) => void;
  onDeleteGitHubWatcher?: (watcherId: string) => void;
  onEditGitHubWatcher?: (watcher: GitHubWatcher) => void;
  onPollGitHubWatcherNow?: (watcherId: string) => Promise<void> | void;
  onToggleSignalFlow?: (flowId: string, enabled: boolean) => void;
  onDeleteSignalFlow?: (flowId: string) => void;
  onEditSignalFlow?: (flow: SignalFlowRule) => void;
  onPollSignalFlowNow?: (flowId: string) => Promise<void> | void;
  onOpenAutomationMatter: (matterId: string) => void;
  onAutomationApplied?: (result: { kind: "schedule" | "watcher" | "signal_flow"; title: string }) => Promise<void> | void;
  onFineTuneAutomationDraft?: (draft: AutomationDraft) => void;
  hideRuleFilterBar?: boolean;
}

export function AutomationCenterView({
  viewMode,
  onViewModeChange,
  selectedRuleKey,
  onSelectRuleKey,
  triggeredMatters,
  allScopedAutomationMatters,
  loadingTriggeredMatters = false,
  schedules,
  watchers,
  githubWatchers = [],
  signalFlows = [],
  agentsById,
  projectsById,
  mattersById,
  connectorsByBindingId,
  endpointsById,
  selectedProject,
  effectiveProjectFilter,
  activeProjectIdForCreate,
  activeChannelId,
  activeFilterAgent,
  searchQuery,
  onClearSearch,
  onClearAgentFilter,
  onToggleSchedule,
  onDeleteSchedule,
  onEditSchedule,
  onRunScheduleNow,
  onToggleWatcher,
  onDeleteWatcher,
  onEditWatcher,
  onScanWatcherNow,
  onToggleGitHubWatcher,
  onDeleteGitHubWatcher,
  onEditGitHubWatcher,
  onPollGitHubWatcherNow,
  onToggleSignalFlow,
  onDeleteSignalFlow,
  onEditSignalFlow,
  onPollSignalFlowNow,
  onOpenAutomationMatter,
  onAutomationApplied,
  onFineTuneAutomationDraft,
  hideRuleFilterBar = false,
}: AutomationCenterViewProps) {
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [runningScheduleId, setRunningScheduleId] = useState<string | null>(null);
  const [scanningWatcherId, setScanningWatcherId] = useState<string | null>(null);
  const [pollingGhId, setPollingGhId] = useState<string | null>(null);
  const [pollingFlowId, setPollingFlowId] = useState<string | null>(null);
  const [flowEntities, setFlowEntities] = useState<SignalEntityState[]>([]);
  const [showFlowEntities, setShowFlowEntities] = useState(false);
  const [starterRequest, setStarterRequest] = useState<{ id: number; prompt: string } | null>(null);
  const [insightsExpanded, setInsightsExpanded] = useState(false);
  const requestSeqRef = useRef(0);

  const resolveNotifyLabel = (ref?: string): string | undefined => {
    if (!ref) return undefined;
    const byBinding = connectorsByBindingId.get(ref);
    if (byBinding) return byBinding.endpoint.label;
    return endpointsById?.get(ref)?.label;
  };

  const unifiedRules = useMemo(
    () => sortUnifiedAutomationRules(schedules, watchers, githubWatchers, signalFlows),
    [schedules, watchers, githubWatchers, signalFlows],
  );
  const rulesByKey = useMemo(
    () => new Map(unifiedRules.map((rule) => [rule.id, rule])),
    [unifiedRules],
  );
  const focusedRule = selectedRuleKey ? rulesByKey.get(selectedRuleKey) ?? null : null;

  useEffect(() => {
    if (!focusedRule || focusedRule.kind !== "signal_flow") {
      setFlowEntities([]);
      setShowFlowEntities(false);
      return;
    }
    let cancelled = false;
    void invoke<SignalEntityState[]>("agent_workspace_rpc", {
      method: "signal_flow_entities_list",
      args: { flowId: focusedRule.flow.id, limit: 50 },
    })
      .then((items) => {
        if (!cancelled) setFlowEntities(Array.isArray(items) ? items : []);
      })
      .catch(() => {
        if (!cancelled) setFlowEntities([]);
      });
    return () => { cancelled = true; };
  }, [focusedRule, pollingFlowId]);
  const enabledCount = useMemo(
    () => unifiedRules.filter((rule) => rule.enabled).length,
    [unifiedRules],
  );
  const taskCountsByRule = useMemo(
    () => countAutomationMattersByRule(allScopedAutomationMatters),
    [allScopedAutomationMatters],
  );
  const starterScenarios = useMemo(
    () => buildAutomationStarterScenarios(selectedProject?.name),
    [selectedProject?.name],
  );
  const derivedScheduleHistoryMap = useMemo(() => {
    const map: Record<string, ScheduleRunHistoryItem[]> = {};
    for (const matter of allScopedAutomationMatters) {
      const sid = matter.task.scheduleId;
      if (!sid) continue;
      const list = map[sid] ?? (map[sid] = []);
      list.push({
        id: matter.task.id,
        title: matter.task.title,
        status: matter.task.status === "queued" ? "running" : matter.task.status,
        matterPhase: matter.matterPhase,
        ...(matter.task.scheduledAt !== undefined ? { scheduledAt: matter.task.scheduledAt } : {}),
        createdAt: matter.task.createdAt,
        ...(matter.task.finishedAt !== undefined ? { finishedAt: matter.task.finishedAt } : {}),
        ...(matter.task.error ? { error: matter.task.error } : {}),
      });
    }
    return map;
  }, [allScopedAutomationMatters]);
  const optimizationInsights = useMemo(
    () => analyzeAutomationOptimizationInsights({
      schedules,
      watchers,
      githubWatchers,
      historyByScheduleId: derivedScheduleHistoryMap,
    }),
    [schedules, watchers, githubWatchers, derivedScheduleHistoryMap],
  );

  const normalizedQuery = searchQuery.trim();
  const hasFilter = Boolean(normalizedQuery || activeFilterAgent);
  const showStarterCards = unifiedRules.length === 0 && !hasFilter;

  const triggerStarterScenario = (prompt: string) => {
    requestSeqRef.current += 1;
    setStarterRequest({ id: requestSeqRef.current, prompt });
  };

  const openRuleTasks = (ruleKey: string) => {
    onSelectRuleKey(ruleKey);
    onViewModeChange("tasks");
  };

  const describeRuleSummary = (rule: UnifiedAutomationRule): {
    icon: ReactNode;
    iconKind: "schedule" | "watcher";
    subText: string;
    subTitle?: string;
    notifyLabel?: string;
    linkedProject?: TaskProject;
    ghEndpointLabel?: string;
    runAction?: { label: string; busyLabel: string; busy: boolean; disabled: boolean; run: () => void };
    onEdit?: () => void;
    onToggle?: (enabled: boolean) => void;
    onDelete?: () => void;
  } => {
    if (rule.kind === "signal_flow") {
      const f = rule.flow;
      const isPolling = pollingFlowId === f.id;
      const modeLabel = f.effectPolicy.defaultWriteMode === "stage_for_review"
        ? "写操作先存草稿"
        : f.effectPolicy.defaultWriteMode === "block_for_approval"
          ? "写操作弹窗审批"
          : "自动执行写操作";
      const subParts = [
        `${formatSignalSourceKindLabel(f.source.kind)} → ${formatSignalTargetKindLabel(f.target.kind)}`,
        modeLabel,
        `并发≤${f.governor.maxConcurrentActive}`,
        f.lastError
          ? `异常：${f.lastError.slice(0, 48)}`
          : f.triggerCount > 0
            ? `已触发 ${f.triggerCount} 次`
            : f.enabled ? "运行中" : "已暂停",
      ];
      return {
        icon: <SignalFlowGlyph />,
        iconKind: "watcher",
        subText: subParts.join(" · "),
        subTitle: f.lastError || f.description || f.title,
        linkedProject: f.projectId ? projectsById.get(f.projectId) : undefined,
        ...(onPollSignalFlowNow && f.source.kind !== "connector_event" && f.source.kind !== "webhook"
          ? {
              runAction: {
                label: "立即检测",
                busyLabel: "检测中…",
                busy: isPolling,
                disabled: isPolling || !f.enabled,
                run: () => {
                  setPollingFlowId(f.id);
                  void Promise.resolve(onPollSignalFlowNow(f.id))
                    .finally(() => setPollingFlowId((curr) => (curr === f.id ? null : curr)));
                },
              },
            }
          : {}),
        ...(onEditSignalFlow ? { onEdit: () => onEditSignalFlow(f) } : {}),
        ...(onToggleSignalFlow ? { onToggle: (enabled) => onToggleSignalFlow(f.id, enabled) } : {}),
        ...(onDeleteSignalFlow ? { onDelete: () => onDeleteSignalFlow(f.id) } : {}),
      };
    }

    if (rule.kind === "schedule") {
      const s = rule.schedule;
      const target = s.targetAgentId ? agentsById.get(s.targetAgentId) : undefined;
      const isRunningNow = runningScheduleId === s.id;
      const subParts = [
        describeScheduleRule(s),
        target ? target.name : "自动指派",
        s.enabled && s.nextAt ? `下次 ${formatNextRunLabel(s.nextAt)}` : "已暂停",
      ];
      return {
        icon: <ClockGlyph />,
        iconKind: "schedule",
        subText: subParts.join(" · "),
        notifyLabel: resolveNotifyLabel(s.notifyConnectorBindingId),
        linkedProject: s.projectId ? projectsById.get(s.projectId) : undefined,
        ...(onRunScheduleNow
          ? {
              runAction: {
                label: "立即运行",
                busyLabel: "派发中…",
                busy: isRunningNow,
                disabled: isRunningNow,
                run: () => {
                  setRunningScheduleId(s.id);
                  void Promise.resolve(onRunScheduleNow(s.id))
                    .finally(() => setRunningScheduleId((curr) => (curr === s.id ? null : curr)));
                },
              },
            }
          : {}),
        ...(onEditSchedule ? { onEdit: () => onEditSchedule(s) } : {}),
        onToggle: (enabled) => onToggleSchedule(s.id, enabled),
        onDelete: () => onDeleteSchedule(s.id),
      };
    }

    if (rule.kind === "github_watcher") {
      const gw = rule.githubWatcher;
      const target = gw.targetAgentId ? agentsById.get(gw.targetAgentId) : undefined;
      const isPolling = pollingGhId === gw.id;
      const subParts = [
        gw.repo,
        formatGitHubWatchEventsLabel(gw.events),
        formatGitHubReplyModeLabel(gw.replyMode),
        target ? target.name : "自动指派",
        gw.lastError
          ? `异常：${gw.lastError.slice(0, 48)}`
          : gw.triggerCount > 0
            ? `已处理 ${gw.triggerCount} 条动态`
            : gw.enabled ? "监听中" : "已暂停",
      ];
      return {
        icon: <GitHubGlyph />,
        iconKind: "watcher",
        subText: subParts.join(" · "),
        subTitle: gw.lastError || gw.repo,
        notifyLabel: resolveNotifyLabel(gw.notifyConnectorBindingId),
        linkedProject: gw.projectId ? projectsById.get(gw.projectId) : undefined,
        ghEndpointLabel: endpointsById?.get(gw.endpointId)?.label,
        ...(onPollGitHubWatcherNow
          ? {
              runAction: {
                label: "立即检查",
                busyLabel: "检查中…",
                busy: isPolling,
                disabled: isPolling || !gw.enabled,
                run: () => {
                  setPollingGhId(gw.id);
                  void Promise.resolve(onPollGitHubWatcherNow(gw.id))
                    .finally(() => setPollingGhId((curr) => (curr === gw.id ? null : curr)));
                },
              },
            }
          : {}),
        ...(onEditGitHubWatcher ? { onEdit: () => onEditGitHubWatcher(gw) } : {}),
        ...(onToggleGitHubWatcher ? { onToggle: (enabled) => onToggleGitHubWatcher(gw.id, enabled) } : {}),
        ...(onDeleteGitHubWatcher ? { onDelete: () => onDeleteGitHubWatcher(gw.id) } : {}),
      };
    }

    const w = rule.watcher;
    const target = w.targetAgentId ? agentsById.get(w.targetAgentId) : undefined;
    const isScanning = scanningWatcherId === w.id;
    const folderLabel = formatWatcherFolderLabel(w.folderPath);
    const extLabel = formatWatcherExtensionsLabel(w.extensions);
    const subParts = [
      `${folderLabel}（${extLabel}）`,
      target ? target.name : "自动指派",
      w.triggerCount > 0
        ? `已处理 ${w.triggerCount} 个文件`
        : w.enabled ? "等待新文件" : "已暂停",
    ];
    return {
      icon: <FolderGlyph />,
      iconKind: "watcher",
      subText: subParts.join(" · "),
      subTitle: w.folderPath,
      notifyLabel: resolveNotifyLabel(w.notifyConnectorBindingId),
      linkedProject: w.projectId ? projectsById.get(w.projectId) : undefined,
      ...(onScanWatcherNow
        ? {
            runAction: {
              label: "立即扫描",
              busyLabel: "扫描中…",
              busy: isScanning,
              disabled: isScanning || !w.enabled,
              run: () => {
                setScanningWatcherId(w.id);
                void Promise.resolve(onScanWatcherNow(w.id))
                  .finally(() => setScanningWatcherId((curr) => (curr === w.id ? null : curr)));
              },
            },
          }
        : {}),
      ...(onEditWatcher ? { onEdit: () => onEditWatcher(w) } : {}),
      ...(onToggleWatcher ? { onToggle: (enabled) => onToggleWatcher(w.id, enabled) } : {}),
      ...(onDeleteWatcher ? { onDelete: () => onDeleteWatcher(w.id) } : {}),
    };
  };

  const activeTriggeredCount = useMemo(
    () => triggeredMatters.filter((m) => resolveMatterInteractionState(m) !== "closed").length,
    [triggeredMatters],
  );

  const renderTriggeredTaskRow = (matter: MatterSummary) => {
    const owner = agentsById.get(matter.ownerAgentId);
    const matterProject = matter.task.projectId ? projectsById.get(matter.task.projectId) : undefined;
    const state = resolveMatterInteractionState(matter);
    const needsAttentionBold = state === "awaiting_approval" || isMatterUnseen(matter);
    const phaseMeta = MATTER_PHASE_META[matter.matterPhase] ?? MATTER_PHASE_META.running;
    const sidebarStatus = resolveMatterSidebarStatus(matter, phaseMeta.label);
    const statusTag = sidebarStatus.railTag;
    const triggerAt = matter.task.scheduledAt ?? matter.task.createdAt;
    const triggerTimeLabel = formatAutomationTriggerTime(triggerAt);
    const source = getMatterAutomationSource(matter);
    const ruleKey = getMatterAutomationRuleKey(matter);
    const matchedRule = ruleKey ? rulesByKey.get(ruleKey) : undefined;
    const sourceBadgeLabel = !focusedRule && source
      ? (matchedRule ? getRuleTitle(matchedRule) : formatAutomationRuleKindLabel(source.kind))
      : undefined;

    const wakeAsync = (matter.activeAsyncCommands ?? []).filter((c) => c.wakeOnComplete);
    const wakeWatches = (matter.activeWakeupWatches ?? []).filter((w) => w.status === "active");
    const hasRunningSubtask = Boolean(
      matter.subtasksPreview?.some((s) => s.status === "running" || s.status === "queued"),
    );
    const detailSnippet = (() => {
      if (matter.task.error?.trim()) return matter.task.error.trim();
      if (state === "waiting") return formatWaitingSummary(matter.waitingMeta, mattersById);
      if (state === "in_progress" && wakeAsync.length > 0 && matter.task.status !== "running" && !hasRunningSubtask) {
        return wakeAsync.length === 1
          ? `后台执行：${wakeAsync[0]!.label}（完成后自动续跑）`
          : `后台执行 ${wakeAsync.length} 项命令（完成后自动续跑）`;
      }
      if (state === "in_progress" && wakeWatches.length > 0 && matter.task.status !== "running" && !hasRunningSubtask) {
        return wakeWatches.length === 1
          ? `等待唤醒：${wakeWatches[0]!.label}（命中后自动续跑）`
          : `等待唤醒 ${wakeWatches.length} 项监听（命中后自动续跑）`;
      }
      const summary = matter.bossSummary?.trim();
      if (summary) return summary;
      return getMatterCurrentStateLine(matter);
    })();

    const metaBits = [
      triggerTimeLabel,
      owner?.name,
      matter.artifactCount > 0 ? `${matter.artifactCount} 产物` : "",
    ].filter(Boolean);

    return (
      <button
        key={matter.task.id}
        type="button"
        className="pp-auto-task-row"
        data-unseen={needsAttentionBold || undefined}
        data-closed={state === "closed" || undefined}
        onClick={() => onOpenAutomationMatter(matter.task.id)}
      >
        <span className="pp-auto-task-glyph" aria-hidden="true">
          <MatterStatusGlyph kind={resolveMatterStatusIconKind(matter)} />
        </span>

        <div className="pp-auto-task-copy">
          <div className="pp-auto-task-head">
            <span className="pp-auto-task-title">{matter.task.title}</span>
            {statusTag && (
              <span className="pp-task-rail-tag" data-tone={statusTag.tone}>{statusTag.label}</span>
            )}
            {sourceBadgeLabel && (
              <span className="pp-auto-badge pp-auto-badge-source">{sourceBadgeLabel}</span>
            )}
            {matterProject && effectiveProjectFilter === "all" && (
              <span className="pp-auto-badge pp-auto-badge-project">
                <span className="pp-project-dot-xs" style={{ background: matterProject.color }} aria-hidden="true" />
                {matterProject.name}
              </span>
            )}
          </div>
          <div className="pp-auto-task-meta-line">
            <span className="pp-auto-task-meta">{metaBits.join(" · ")}</span>
            {detailSnippet && (
              <span
                className={matter.task.error ? "pp-auto-task-err" : "pp-auto-task-summary"}
                title={detailSnippet}
              >
                {detailSnippet}
              </span>
            )}
          </div>
        </div>

        <span className="pp-auto-task-trail" aria-hidden="true">
          <ChevronRightGlyph />
        </span>
      </button>
    );
  };

  if (viewMode === "tasks") {
    const focusedSummary = focusedRule ? describeRuleSummary(focusedRule) : null;
    const focusedMenuGroups: MenuGroup[] = focusedRule && focusedSummary
      ? [
          {
            actions: [
              ...(focusedSummary.onEdit
                ? [{ title: "编辑配置", onSelect: focusedSummary.onEdit }]
                : []),
              {
                title: "管理全部规则",
                onSelect: () => onViewModeChange("config"),
              },
            ],
          },
          ...(focusedSummary.onDelete
            ? [{
                actions: [{
                  title: "删除规则",
                  destructive: true,
                  onSelect: focusedSummary.onDelete,
                }],
              }]
            : []),
        ]
      : [];

    const focusedRuleTitle = focusedRule ? getRuleTitle(focusedRule) : "";
    const focusedFocusSubText = focusedRule && focusedSummary
      ? [
          focusedRule.enabled
            ? focusedSummary.subText
            : focusedSummary.subText.replace(/\s*·\s*已暂停$/, ""),
          focusedSummary.notifyLabel ? `推送至 ${focusedSummary.notifyLabel}` : "",
        ].filter(Boolean).join(" · ")
      : "";

    return (
      <div className="pp-scroll">
        <div className="pp-scroll-centered pp-automation-stack pp-auto-clean-stack">
          {focusedRule && focusedSummary && (
            <section
              className="pp-auto-focus-card"
              data-paused={!focusedRule.enabled || undefined}
              aria-label="当前自动化规则摘要"
            >
              <div className="pp-auto-focus-lead">
                <span
                  className="pp-auto-rule-icon pp-auto-focus-icon"
                  data-kind={focusedSummary.iconKind}
                  data-active={focusedRule.enabled || undefined}
                >
                  {focusedSummary.icon}
                </span>
                <div className="pp-auto-focus-copy">
                  <div className="pp-auto-focus-head">
                    <h2 className="pp-auto-focus-title" title={focusedRuleTitle}>
                      {focusedRuleTitle}
                    </h2>
                    <div className="pp-auto-focus-badges">
                      <span className="pp-auto-badge">{formatAutomationRuleKindLabel(focusedRule.kind)}</span>
                      {!focusedRule.enabled && (
                        <span className="pp-auto-badge pp-auto-badge-paused">已暂停</span>
                      )}
                      {focusedSummary.ghEndpointLabel && (
                        <span className="pp-auto-badge">{focusedSummary.ghEndpointLabel}</span>
                      )}
                      {focusedSummary.linkedProject && effectiveProjectFilter === "all" && (
                        <span className="pp-auto-badge pp-auto-badge-project">
                          <span
                            className="pp-project-dot-xs"
                            style={{ background: focusedSummary.linkedProject.color }}
                            aria-hidden="true"
                          />
                          {focusedSummary.linkedProject.name}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="pp-auto-focus-sub" title={focusedSummary.subTitle ?? focusedFocusSubText}>
                    {focusedFocusSubText}
                  </div>
                </div>
              </div>

              <div className="pp-auto-focus-actions">
                {focusedSummary.runAction && (
                  <Button
                    variant="glass"
                    size="small"
                    disabled={focusedSummary.runAction.disabled}
                    onClick={focusedSummary.runAction.run}
                  >
                    {focusedSummary.runAction.busy ? focusedSummary.runAction.busyLabel : focusedSummary.runAction.label}
                  </Button>
                )}
                {focusedSummary.onEdit && (
                  <Button variant="text" size="small" onClick={focusedSummary.onEdit}>
                    编辑
                  </Button>
                )}
                {(focusedSummary.runAction || focusedSummary.onEdit) && (focusedSummary.onToggle || focusedMenuGroups.length > 0) && (
                  <span className="pp-auto-focus-divider" aria-hidden="true" />
                )}
                {focusedSummary.onToggle && (
                  <Switch
                    checked={focusedRule.enabled}
                    aria-label={`启停 ${focusedRuleTitle}`}
                    onChange={(e) => focusedSummary.onToggle?.(e.target.checked)}
                  />
                )}
                {focusedMenuGroups.length > 0 && (
                  <Menu
                    open={openMenuId === `focus:${focusedRule.id}`}
                    onOpenChange={(next) => setOpenMenuId(next ? `focus:${focusedRule.id}` : null)}
                    label={`${focusedRuleTitle} 更多操作`}
                    placement="down"
                    align="end"
                    contentClassName="pp-auto-row-menu"
                    groups={focusedMenuGroups}
                    renderAnchor={(props) => (
                      <button
                        {...props}
                        className="pp-auto-more-btn"
                        aria-label={`${focusedRuleTitle} 更多操作`}
                      >
                        <MoreDotsGlyph />
                      </button>
                    )}
                  />
                )}
              </div>
            </section>
          )}

          {focusedRule && focusedRule.kind === "signal_flow" && (
            <section
              style={{
                border: "1px solid var(--border)",
                borderRadius: 11,
                background: "var(--surface)",
                padding: "9px 12px",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
              aria-label="连线流实体账本"
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 12 }}>
                <span style={{ color: "var(--muted)" }}>
                  实体去重账本：已追踪 <strong>{flowEntities.length}</strong> 条外部记录（
                  {flowEntities.filter((e) => e.status === "ignored").length} 条已忽略）
                </span>
                <Button variant="text" size="small" onClick={() => setShowFlowEntities((v) => !v)}>
                  {showFlowEntities ? "收起账本" : "查看账本"}
                </Button>
              </div>
              {showFlowEntities && (
                <div style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: 240, overflowY: "auto" }}>
                  {flowEntities.length === 0 ? (
                    <div style={{ fontSize: 12, color: "var(--muted)" }}>暂无已追踪的外部实体记录。</div>
                  ) : flowEntities.map((ent) => (
                    <div
                      key={`${ent.sourceId}:${ent.entityKey}`}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "6px 8px",
                        borderRadius: 7,
                        background: "var(--bg)",
                        border: "1px solid var(--border)",
                        fontSize: 12,
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {ent.title || ent.entityKey}
                        </div>
                        <div style={{ fontSize: 11, color: "var(--muted)" }}>
                          状态：{ent.status} · 触发 {ent.triggerCount} 次
                          {ent.linkedTargetKind === "matter" && ent.linkedTargetId ? ` · 关联任务 ${ent.linkedTargetId.slice(0, 8)}` : ""}
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                        {ent.linkedTargetKind === "matter" && ent.linkedTargetId && (
                          <Button variant="glass" size="small" onClick={() => onOpenAutomationMatter(ent.linkedTargetId!)}>
                            打开任务
                          </Button>
                        )}
                        {ent.status !== "ignored" ? (
                          <Button
                            variant="glass"
                            size="small"
                            onClick={() => {
                              void invoke("agent_workspace_rpc", {
                                method: "signal_flow_entity_set_status",
                                args: { sourceId: ent.sourceId, entityKey: ent.entityKey, status: "ignored" },
                              }).then(() => {
                                setFlowEntities((prev) => prev.map((x) => (x.entityKey === ent.entityKey ? { ...x, status: "ignored" } : x)));
                              });
                            }}
                          >
                            忽略
                          </Button>
                        ) : (
                          <Button
                            variant="glass"
                            size="small"
                            onClick={() => {
                              void invoke("agent_workspace_rpc", {
                                method: "signal_flow_entity_reset",
                                args: { sourceId: ent.sourceId, entityKey: ent.entityKey },
                              }).then(() => {
                                setFlowEntities((prev) => prev.filter((x) => x.entityKey !== ent.entityKey));
                              });
                            }}
                          >
                            重置
                          </Button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {!hideRuleFilterBar && !focusedRule && unifiedRules.length > 0 && (
            <div className="pp-auto-rule-filter-bar" role="group" aria-label="按自动化规则筛选">
              <button
                type="button"
                className="pp-auto-rule-filter-pill"
                data-active="true"
                onClick={() => onSelectRuleKey(null)}
              >
                <span>全部规则</span>
                {allScopedAutomationMatters.length > 0 && (
                  <span className="pp-auto-rule-filter-count">{allScopedAutomationMatters.length}</span>
                )}
              </button>
              {unifiedRules.map((rule) => {
                const count = taskCountsByRule.get(rule.id) ?? 0;
                return (
                  <button
                    key={rule.id}
                    type="button"
                    className="pp-auto-rule-filter-pill"
                    onClick={() => onSelectRuleKey(rule.id)}
                  >
                    <span
                      className="pp-task-rail-auto-dot"
                      data-enabled={rule.enabled || undefined}
                      aria-hidden="true"
                    />
                    <span className="pp-auto-rule-filter-label">{getRuleTitle(rule)}</span>
                    {count > 0 && <span className="pp-auto-rule-filter-count">{count}</span>}
                  </button>
                );
              })}
            </div>
          )}

          <section className="pp-automation-section" aria-label="自动化拉起的任务">
            <div className="pp-auto-section-bar">
              <div className="pp-auto-section-head">
                <span className="pp-auto-section-label">
                  {focusedRule
                    ? "自动拉起的任务"
                    : selectedProject
                      ? `${selectedProject.name} 自动拉起的任务`
                      : "自动拉起的任务"}
                </span>
                {loadingTriggeredMatters && triggeredMatters.length === 0 ? (
                  <span className="pp-auto-section-meta">读取中…</span>
                ) : (
                  <span className="pp-auto-section-count">
                    {triggeredMatters.length === 0
                      ? "0 条"
                      : activeTriggeredCount > 0
                        ? `进行中 ${activeTriggeredCount} · 共 ${triggeredMatters.length} 条`
                        : `共 ${triggeredMatters.length} 条`}
                  </span>
                )}
              </div>
              <div className="pp-auto-section-trail">
                {focusedRule && unifiedRules.length > 1 && (
                  <button
                    type="button"
                    className="pp-text-link pp-auto-section-link"
                    onClick={() => onSelectRuleKey(null)}
                  >
                    查看全部自动化任务
                  </button>
                )}
                {!hideRuleFilterBar && !focusedRule && unifiedRules.length > 0 && (
                  <button
                    type="button"
                    className="pp-text-link pp-auto-section-link"
                    onClick={() => onViewModeChange("config")}
                  >
                    配置规则（{unifiedRules.length}）
                  </button>
                )}
              </div>
            </div>

            {triggeredMatters.length > 0 ? (
              <div className="pp-auto-task-list">
                {triggeredMatters.map(renderTriggeredTaskRow)}
              </div>
            ) : loadingTriggeredMatters ? (
              <div className="pp-auto-empty-card" data-compact="true">
                <div className="pp-auto-empty-desc">正在加载自动化拉起的任务…</div>
              </div>
            ) : hasFilter ? (
              <div className="pp-auto-empty-card" data-compact="true">
                <span className="pp-auto-empty-glyph" aria-hidden="true">
                  <EmptyTasksGlyph />
                </span>
                <div className="pp-auto-empty-title">
                  {normalizedQuery
                    ? `没有找到包含「${normalizedQuery}」的自动化任务`
                    : activeFilterAgent
                      ? `「${activeFilterAgent.name}」暂无自动化拉起的任务`
                      : "暂无匹配的自动化任务"}
                </div>
                <div className="pp-auto-empty-actions">
                  {normalizedQuery ? (
                    <Button variant="glass" size="small" onClick={onClearSearch}>
                      清空搜索
                    </Button>
                  ) : activeFilterAgent ? (
                    <Button variant="glass" size="small" onClick={onClearAgentFilter}>
                      查看全部伙伴
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : focusedRule && focusedSummary ? (
              <div className="pp-auto-empty-card">
                <span className="pp-auto-empty-glyph" aria-hidden="true">
                  {focusedSummary.icon}
                </span>
                <div className="pp-auto-empty-title">还没有拉起过任务</div>
                <p className="pp-auto-empty-desc">
                  {!focusedRule.enabled
                    ? "规则当前已暂停，开启后到点或命中事件会自动触发；也可以先手动试跑一次。"
                    : focusedRule.kind === "schedule"
                      ? "到点自动触发或手动运行后，每次拉起的任务与执行结果都会按时间汇总在这里。"
                      : focusedRule.kind === "watcher"
                        ? "监听文件夹出现符合条件的新文件后，自动拉起的任务与处理结果会汇总在这里。"
                        : "监听仓库出现新的 Issue 或 PR 动态后，自动拉起的任务与分析结果会汇总在这里。"}
                </p>
                <div className="pp-auto-empty-actions">
                  {!focusedRule.enabled && focusedSummary.onToggle ? (
                    <>
                      <Button variant="glass" size="small" onClick={() => focusedSummary.onToggle?.(true)}>
                        开启规则
                      </Button>
                      {focusedSummary.runAction && !focusedSummary.runAction.disabled && (
                        <Button variant="text" size="small" onClick={focusedSummary.runAction.run}>
                          {focusedSummary.runAction.busy ? focusedSummary.runAction.busyLabel : "试跑一次"}
                        </Button>
                      )}
                    </>
                  ) : focusedSummary.runAction && !focusedSummary.runAction.disabled ? (
                    <Button variant="glass" size="small" onClick={focusedSummary.runAction.run}>
                      {focusedSummary.runAction.busy ? focusedSummary.runAction.busyLabel : `${focusedSummary.runAction.label}一次`}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : unifiedRules.length === 0 ? (
              <div className="pp-auto-empty-card">
                <span className="pp-auto-empty-glyph" aria-hidden="true">
                  <EmptyTasksGlyph />
                </span>
                <div className="pp-auto-empty-title">还没有配置自动化规则</div>
                <p className="pp-auto-empty-desc">
                  配置定时执行、文件夹或 GitHub 监听后，伙伴会自动拉起任务并将全部运行记录汇总在这里。
                </p>
                <div className="pp-auto-empty-actions">
                  <Button variant="glass" size="small" onClick={() => onViewModeChange("config")}>
                    去配置自动化
                  </Button>
                </div>
              </div>
            ) : (
              <div className="pp-auto-empty-card">
                <span className="pp-auto-empty-glyph" aria-hidden="true">
                  <EmptyTasksGlyph />
                </span>
                <div className="pp-auto-empty-title">还没有自动化拉起的任务</div>
                <p className="pp-auto-empty-desc">
                  规则到点或监听到新事件后，自动拉起的任务会按时间展示在这里；也可以前往规则配置页手动试跑。
                </p>
                <div className="pp-auto-empty-actions">
                  <Button variant="glass" size="small" onClick={() => onViewModeChange("config")}>
                    前往规则配置
                  </Button>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
    );
  }

  return (
    <div className="pp-scroll">
      <div className="pp-scroll-centered pp-automation-stack pp-auto-clean-stack">
        {onAutomationApplied && onFineTuneAutomationDraft && (
          <AutomationNLComposer
            activeProjectId={activeProjectIdForCreate}
            channelId={activeChannelId}
            hideInspirationPills={showStarterCards}
            externalPromptRequest={starterRequest}
            onAutomationApplied={onAutomationApplied}
            onFineTuneAutomationDraft={onFineTuneAutomationDraft}
          />
        )}

        {optimizationInsights.length > 0 && (
          <section
            style={{
              border: "1px solid var(--border-subtle, rgba(127,127,127,0.18))",
              borderRadius: 10,
              padding: "10px 12px",
              background: "var(--surface-soft, rgba(37,99,235,0.04))",
            }}
            aria-label="自动化省流优化建议"
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                检测到 {optimizationInsights.length} 项 0-Token 省流与防打扰优化建议
              </div>
              <button
                type="button"
                className="pp-text-link"
                style={{ fontSize: 12 }}
                onClick={() => setInsightsExpanded((v) => !v)}
              >
                {insightsExpanded ? "收起" : "查看建议"}
              </button>
            </div>
            {insightsExpanded && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
                {optimizationInsights.slice(0, 6).map((ins) => (
                  <div
                    key={ins.id}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      padding: "7px 10px",
                      borderRadius: 8,
                      background: "var(--surface, #fff)",
                      border: "1px solid var(--border-subtle, rgba(127,127,127,0.14))",
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                        {ins.title}{" "}
                        <span style={{ fontSize: 11, fontWeight: 500, color: "var(--accent, #2563eb)" }}>
                          · {ins.estimatedSavingsLabel}
                        </span>
                      </div>
                      <div style={{ fontSize: 11.5, color: "var(--muted)", marginTop: 2 }}>{ins.description}</div>
                    </div>
                    {ins.targetType === "schedule" && onEditSchedule && (
                      <button
                        type="button"
                        className="pp-text-link"
                        style={{ fontSize: 12, flexShrink: 0 }}
                        onClick={() => {
                          const target = schedules.find((s) => s.id === ins.targetId);
                          if (target) onEditSchedule(target);
                        }}
                      >
                        去配置
                      </button>
                    )}
                    {ins.targetType === "folder_watcher" && onEditWatcher && (
                      <button
                        type="button"
                        className="pp-text-link"
                        style={{ fontSize: 12, flexShrink: 0 }}
                        onClick={() => {
                          const target = watchers.find((w) => w.id === ins.targetId);
                          if (target) onEditWatcher(target);
                        }}
                      >
                        去配置
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {showStarterCards ? (
          <section className="pp-auto-starter-section" aria-label="常用自动化场景">
            <div className="pp-auto-section-bar">
              <span className="pp-auto-section-label">到点自动跑或监听文件夹自动触发 · 点一下快速上手</span>
              <CapabilityBoundaryButton current="automation" />
            </div>
            <div className="pp-auto-starter-grid">
              {starterScenarios.map((scenario) => (
                <button
                  key={scenario.id}
                  type="button"
                  className="pp-auto-starter-card"
                  onClick={() => triggerStarterScenario(scenario.prompt)}
                >
                  <div className="pp-auto-starter-card-head">
                    <span className="pp-auto-rule-icon" data-kind={scenario.kind} data-active="true">
                      {scenario.kind === "schedule" ? <ClockGlyph /> : <FolderGlyph />}
                    </span>
                    <span className="pp-auto-starter-badge">{scenario.badge}</span>
                  </div>
                  <div className="pp-auto-starter-title">{scenario.title}</div>
                  <p className="pp-auto-starter-desc">{scenario.description}</p>
                  <span className="pp-auto-starter-cta">试一下 →</span>
                </button>
              ))}
            </div>
          </section>
        ) : unifiedRules.length === 0 ? (
          <div className="pp-empty-note">
            {normalizedQuery ? (
              <>
                <span>没有找到包含「{normalizedQuery}」的自动化规则。</span>
                <button type="button" className="pp-text-link pp-empty-note-action" onClick={onClearSearch}>
                  清空搜索
                </button>
              </>
            ) : activeFilterAgent ? (
              <>
                <span>「{activeFilterAgent.name}」暂无自动化规则。</span>
                <button type="button" className="pp-text-link pp-empty-note-action" onClick={onClearAgentFilter}>
                  查看全部伙伴
                </button>
              </>
            ) : null}
          </div>
        ) : (
          <section className="pp-automation-section" aria-label="自动化规则配置">
            <div className="pp-auto-section-bar">
              <span className="pp-auto-section-label">
                {selectedProject ? `${selectedProject.name} 的无人值守规则` : "全部无人值守规则"}
              </span>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
                <span className="pp-auto-section-meta">
                  {enabledCount > 0 ? `已开启 ${enabledCount} / ${unifiedRules.length}` : `${unifiedRules.length} 项（均已暂停）`}
                </span>
                <CapabilityBoundaryButton current="automation" />
              </div>
            </div>

            <div className="pp-section-card pp-auto-rule-list">
              {unifiedRules.map((rule, index) => {
                const isLast = index === unifiedRules.length - 1 && unifiedRules.length > 2;
                const menuPlacement = isLast ? "up" : "down";
                const info = describeRuleSummary(rule);
                const title = getRuleTitle(rule);
                const taskCount = taskCountsByRule.get(rule.id) ?? 0;

                const menuGroups: MenuGroup[] = [
                  {
                    actions: [
                      {
                        title: taskCount > 0 ? `查看拉起的任务（${taskCount}）` : "查看拉起的任务",
                        onSelect: () => openRuleTasks(rule.id),
                      },
                      ...(info.runAction && !info.runAction.disabled
                        ? [{
                            title: info.runAction.busy ? info.runAction.busyLabel : info.runAction.label,
                            disabled: info.runAction.disabled,
                            onSelect: info.runAction.run,
                          }]
                        : []),
                      ...(info.onEdit
                        ? [{
                            title: "编辑",
                            onSelect: info.onEdit,
                          }]
                        : []),
                    ],
                  },
                  ...(info.onDelete
                    ? [{
                        actions: [{
                          title: "删除",
                          destructive: true,
                          onSelect: info.onDelete,
                        }],
                      }]
                    : []),
                ];

                return (
                  <div key={rule.id} className="pp-schedule-row-group">
                    <div
                      className="pp-list-row pp-auto-rule-row pp-auto-rule-row-clickable"
                      data-paused={!rule.enabled || undefined}
                      role="button"
                      tabIndex={0}
                      onClick={() => openRuleTasks(rule.id)}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          openRuleTasks(rule.id);
                        }
                      }}
                    >
                      <div className="pp-row-lead">
                        <span className="pp-auto-rule-icon" data-kind={info.iconKind} data-active={rule.enabled || undefined}>
                          {info.icon}
                        </span>
                        <div className="pp-row-copy">
                          <span className="pp-row-title-line">
                            <span className="pp-row-title">{title}</span>
                            {info.ghEndpointLabel && (
                              <span className="pp-auto-badge">{info.ghEndpointLabel}</span>
                            )}
                            {info.linkedProject && effectiveProjectFilter === "all" && (
                              <span className="pp-auto-badge pp-auto-badge-project">
                                <span
                                  className="pp-project-dot-xs"
                                  style={{ background: info.linkedProject.color }}
                                  aria-hidden="true"
                                />
                                {info.linkedProject.name}
                              </span>
                            )}
                            {info.notifyLabel && (
                              <span className="pp-auto-badge">推送 · {info.notifyLabel}</span>
                            )}
                            {taskCount > 0 && (
                              <span className="pp-auto-badge">{taskCount} 条任务</span>
                            )}
                          </span>
                          <span className="pp-row-sub" title={info.subTitle ?? info.subText}>
                            {info.subText}
                          </span>
                        </div>
                      </div>

                      <div
                        className="pp-row-trail pp-auto-rule-trail"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {info.runAction?.busy && (
                          <span className="pp-auto-status-chip">{info.runAction.busyLabel}</span>
                        )}
                        {info.onToggle && (
                          <Switch
                            checked={rule.enabled}
                            aria-label={`启停 ${title}`}
                            onChange={(e) => info.onToggle?.(e.target.checked)}
                          />
                        )}
                        <Menu
                          open={openMenuId === rule.id}
                          onOpenChange={(next) => setOpenMenuId(next ? rule.id : null)}
                          label={`${title} 更多操作`}
                          placement={menuPlacement}
                          align="end"
                          contentClassName="pp-auto-row-menu"
                          groups={menuGroups}
                          renderAnchor={(props) => (
                            <button
                              {...props}
                              className="pp-auto-more-btn"
                              aria-label={`${title} 更多操作`}
                            >
                              <MoreDotsGlyph />
                            </button>
                          )}
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
