import { TriggerInsight } from "./TriggerInsight";
import { canShareFlow } from "../../packages/agent/portable-flows.ts";
import type { RepositoryWatcher } from "../plugins/watcher.ts";
import { repositoryProvider } from "../plugins/provider-ui";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button, Menu, Switch, type MenuGroup } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import type {
  AgentProfile,
  FolderWatcher,
  MatterSummary,
  PlatformEndpoint,
  SignalEntityState,
  SignalFlowRule,
  TaskProject,
  TaskSchedule,
} from "../../packages/agent/protocol.ts";
import type { AutomationDraft } from "../../packages/agent/automation-draft.ts";
import type { AutomationTaskHistoryControls } from "./useAutomationTaskHistory";
import { TriggerRevision } from "./TriggerRevision";
import { ScheduleInsight } from "./ProactiveHelp";
import type { PartnerConnectorRecord } from "../../packages/agent/connectors/types.ts";
import { describeScheduleRule, formatNextRunLabel } from "../shared/schedule-helpers";
import { AutomationDeliveryStatus, type DeliveryControls } from "./AutomationDeliveryStatus";
import { AutomationNLComposer } from "./AutomationNLComposer";
import { CapabilityBoundaryButton } from "../shared/CapabilityBoundaryButton";
import { MATTER_PHASE_META } from "../shared/matter-phase-meta";
import { MatterStatusGlyph } from "../shared/MatterStatusGlyph";
import {
  formatWaitingSummary,
  getMatterCurrentStateLine,
  isMatterUnseen,
  isPartnerSetupPending,
  resolveMatterInteractionState,
  resolveMatterSidebarStatus,
  resolveMatterStatusIconKind,
} from "../shared/matter-disposition";
import {
  buildAutomationStarterScenarios,
  countAutomationMattersByRule,
  formatAutomationRuleKindLabel,
  formatAutomationTriggerTime,
  formatRepositoryReplyModeLabel,
  formatRepositoryWatchEventsLabel,
  formatSignalSourceKindLabel,
  formatSignalTargetKindLabel,
  formatWatcherExtensionsLabel,
  formatWatcherFolderLabel,
  getMatterAutomationRuleKey,
  getMatterAutomationSource,
  isAutomationMatterNeedsAttention,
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

function RepositoryGlyph() {
  const icon=repositoryProvider()?.icon;
  return icon ? <img width="14" height="14" src={icon} alt="" /> : <span aria-hidden="true">◈</span>;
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
  return rule.repositoryWatcher.title;
}

export interface AutomationCenterViewProps {
  orgId?: string | null;
  deliveryControls?: DeliveryControls;
  viewMode: AutomationStageViewMode;
  onViewModeChange: (mode: AutomationStageViewMode) => void;
  selectedRuleKey: string | null;
  onSelectRuleKey: (ruleKey: string | null) => void;
  triggeredMatters: readonly MatterSummary[];
  allScopedAutomationMatters: readonly MatterSummary[];
  taskHistory?: AutomationTaskHistoryControls;
  schedules: readonly TaskSchedule[];
  watchers: readonly FolderWatcher[];
  repositoryWatchers?: readonly RepositoryWatcher[];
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
  onShareSchedule?: (schedule: TaskSchedule) => void;
  onDeleteSchedule: (scheduleId: string) => void;
  onEditSchedule?: (schedule: TaskSchedule) => void;
  onRunScheduleNow?: (scheduleId: string) => Promise<void> | void;
  onToggleWatcher?: (watcherId: string, enabled: boolean) => void;
  onDeleteWatcher?: (watcherId: string) => void;
  onEditWatcher?: (watcher: FolderWatcher) => void;
  onScanWatcherNow?: (watcherId: string) => Promise<void> | void;
  onToggleRepositoryWatcher?: (watcherId: string, enabled: boolean) => void;
  onDeleteRepositoryWatcher?: (watcherId: string) => void;
  onEditRepositoryWatcher?: (watcher: RepositoryWatcher) => void;
  onPollRepositoryWatcherNow?: (watcherId: string) => Promise<void> | void;
  onToggleSignalFlow?: (flowId: string, enabled: boolean) => void;
  onDeleteSignalFlow?: (flowId: string) => void;
  onEditSignalFlow?: (flow: SignalFlowRule) => void;
  onPollSignalFlowNow?: (flowId: string) => Promise<void> | void;
  onOpenAutomationMatter: (matterId: string) => void;
  onCompleteMatters?: (rootTaskIds: readonly string[]) => Promise<void> | void;
  onAutomationApplied?: (result: { kind: "schedule" | "watcher" | "signal_flow"; title: string }) => Promise<void> | void;
  onFineTuneAutomationDraft?: (draft: AutomationDraft) => void;
  hideRuleFilterBar?: boolean;
}

export function AutomationCenterView({
  orgId,
  deliveryControls,
  viewMode,
  onViewModeChange,
  selectedRuleKey,
  onSelectRuleKey,
  triggeredMatters,
  allScopedAutomationMatters,
  taskHistory,
  schedules,
  watchers,
  repositoryWatchers = [],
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
  onShareSchedule,
  onDeleteSchedule,
  onEditSchedule,
  onRunScheduleNow,
  onToggleWatcher,
  onDeleteWatcher,
  onEditWatcher,
  onScanWatcherNow,
  onToggleRepositoryWatcher,
  onDeleteRepositoryWatcher,
  onEditRepositoryWatcher,
  onPollRepositoryWatcherNow,
  onToggleSignalFlow,
  onDeleteSignalFlow,
  onEditSignalFlow,
  onPollSignalFlowNow,
  onOpenAutomationMatter,
  onCompleteMatters,
  onAutomationApplied,
  onFineTuneAutomationDraft,
  hideRuleFilterBar = false,
}: AutomationCenterViewProps) {
  const { tr, locale, isEn } = useI18n();
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [confirmingBatchClear, setConfirmingBatchClear] = useState(false);
  const [batchClearing, setBatchClearing] = useState(false);
  useEffect(() => {
    setAttentionOnly(false);
    setConfirmingBatchClear(false);
  }, [selectedRuleKey, effectiveProjectFilter, viewMode]);
  const [updatingRecord,setUpdatingRecord]=useState<string>();
  const [recordError,setRecordError]=useState<string>();
  const [reviewRule,setReviewRule]=useState<string>();
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [runningScheduleId, setRunningScheduleId] = useState<string | null>(null);
  const [scanningWatcherId, setScanningWatcherId] = useState<string | null>(null);
  const [pollingGhId, setPollingGhId] = useState<string | null>(null);
  const [pollingFlowId, setPollingFlowId] = useState<string | null>(null);
  const [flowEntities, setFlowEntities] = useState<SignalEntityState[]>([]);
  const [showFlowEntities, setShowFlowEntities] = useState(false);

  const resolveNotifyLabel = (ref?: string): string | undefined => {
    if (!ref) return undefined;
    const byBinding = connectorsByBindingId.get(ref);
    if (byBinding) return byBinding.endpoint.label;
    return endpointsById?.get(ref)?.label;
  };

  const unifiedRules = useMemo(
    () => sortUnifiedAutomationRules(schedules, watchers, repositoryWatchers, signalFlows),
    [schedules, watchers, repositoryWatchers, signalFlows, locale],
  );
  const rulesByKey = useMemo(
    () => new Map(unifiedRules.map((rule) => [rule.id, rule])),
    [unifiedRules],
  );
  const focusedRule = selectedRuleKey ? rulesByKey.get(selectedRuleKey) ?? null : null;

  useEffect(() => {
    setShowFlowEntities(false);
    setFlowEntities([]);
    setRecordError(undefined);
  }, [selectedRuleKey,orgId]);

  async function toggleRecord(ent:SignalEntityState) {
    if (updatingRecord || focusedRule?.kind!=="signal_flow" || ent.flowId!==focusedRule.flow.id) return;
    setUpdatingRecord(ent.entityKey);
    setRecordError(undefined);
    try {
      const {entity}=await invoke<{entity:SignalEntityState|null}>("agent_workspace_rpc", {
        method:"trigger_revision",args:{action:"entity",sourceId:ent.sourceId,entityKey:ent.entityKey,
          status:ent.status==="ignored"?"completed":"ignored"},
      });
      if (!entity) throw new Error();
      setFlowEntities(prev=>prev.map(x=>x.sourceId===ent.sourceId && x.entityKey===ent.entityKey ? entity : x));
    } catch {
      setRecordError(ent.sourceId);
    } finally {
      setUpdatingRecord(undefined);
    }
  }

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
    [selectedProject?.name, locale],
  );
  const normalizedQuery = searchQuery.trim();
  const hasFilter = Boolean(normalizedQuery || activeFilterAgent);
  const showStarterCards = unifiedRules.length === 0 && !hasFilter;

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
    onShare?: () => void;
    onToggle?: (enabled: boolean) => void;
    onDelete?: () => void;
  } => {
    if (rule.kind === "signal_flow") {
      const f = rule.flow;
      const isPolling = pollingFlowId === f.id;
      const pending = f.filter.packBinding?.pending;
      const modeLabel = f.effectPolicy.defaultWriteMode === "stage_for_review"
        ? tr("写操作先存草稿", "Stage writes as drafts")
        : f.effectPolicy.defaultWriteMode === "block_for_approval"
          ? tr("写操作弹窗审批", "Prompt approval for writes")
          : tr("自动执行写操作", "Auto-execute writes");
      const subParts = [
        `${formatSignalSourceKindLabel(f.source.kind)} → ${formatSignalTargetKindLabel(f.target.kind)}`,
        pending ? tr("待配置本机来源", "Bind local source") : modeLabel,
        tr("并发≤{n}", "Concurrency ≤{n}", { n: f.governor.maxConcurrentActive }),
        f.lastError
          ? tr("异常：{err}", "Error: {err}", { err: f.lastError.slice(0, 48) })
          : f.triggerCount > 0
            ? tr("已触发 {count} 次", f.triggerCount === 1 ? "Triggered 1 time" : "Triggered {count} times", { count: f.triggerCount })
            : f.enabled ? tr("运行中", "Running") : tr("已暂停", "Paused"),
      ];
      return {
        icon: <SignalFlowGlyph />,
        iconKind: "watcher",
        subText: subParts.join(" · "),
        subTitle: f.lastError || f.description || f.title,
        linkedProject: f.projectId ? projectsById.get(f.projectId) : undefined,
        ...(!pending && onPollSignalFlowNow && f.source.kind !== "connector_event" && f.source.kind !== "webhook"
          ? {
              runAction: {
                label: tr("立即检测", "Check Now"),
                busyLabel: tr("检测中…", "Checking…"),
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
        ...(!pending && onToggleSignalFlow ? { onToggle: (enabled) => onToggleSignalFlow(f.id, enabled) } : {}),
        ...(onDeleteSignalFlow ? { onDelete: () => onDeleteSignalFlow(f.id) } : {}),
      };
    }

    if (rule.kind === "schedule") {
      const s = rule.schedule;
      const needsSetup = Boolean(s.setupRequired?.length);
      const target = s.targetAgentId ? agentsById.get(s.targetAgentId) : undefined;
      const isRunningNow = runningScheduleId === s.id;
      const subParts = [
        describeScheduleRule(s),
        s.toolId && !s.text.trim() && (!s.playbookId || s.useSavedPrompt) ? tr("只运行小工具", "Tool only")
          : target ? target.name : tr("自动指派", "Auto-assign"),
        needsSetup ? tr("待配置", "Set up required") : s.enabled && s.nextAt
          ? tr("下次 {time}", "Next: {time}", { time: formatNextRunLabel(s.nextAt) })
          : tr("已暂停", "Paused"),
      ];
      return {
        icon: <ClockGlyph />,
        iconKind: "schedule",
        subText: subParts.join(" · "),
        notifyLabel: resolveNotifyLabel(s.notifyConnectorBindingId),
        linkedProject: s.projectId ? projectsById.get(s.projectId) : undefined,
        ...(onRunScheduleNow && !needsSetup
          ? {
              runAction: {
                label: tr("立即执行", "Run now"),
                busyLabel: tr("派发中…", "Dispatching…"),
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
        ...(onShareSchedule ? { onShare: () => onShareSchedule(s) } : {}),
        ...(!needsSetup ? { onToggle: (enabled: boolean) => onToggleSchedule(s.id, enabled) } : {}),
        onDelete: () => onDeleteSchedule(s.id),
      };
    }

    if (rule.kind === "github_watcher") {
      const gw = rule.repositoryWatcher;
      const target = gw.targetAgentId ? agentsById.get(gw.targetAgentId) : undefined;
      const isPolling = pollingGhId === gw.id;
      const subParts = [
        gw.repo,
        formatRepositoryWatchEventsLabel(gw.events),
        formatRepositoryReplyModeLabel(gw.replyMode),
        target ? target.name : tr("自动指派", "Auto-assign"),
        gw.lastError
          ? tr("异常：{err}", "Error: {err}", { err: gw.lastError.slice(0, 48) })
          : gw.triggerCount > 0
            ? tr("已处理 {count} 条动态", gw.triggerCount === 1 ? "1 event processed" : "{count} events processed", { count: gw.triggerCount })
            : gw.enabled ? tr("监听中", "Watching") : tr("已暂停", "Paused"),
      ];
      return {
        icon: <RepositoryGlyph />,
        iconKind: "watcher",
        subText: subParts.join(" · "),
        subTitle: gw.lastError || gw.repo,
        notifyLabel: resolveNotifyLabel(gw.notifyConnectorBindingId),
        linkedProject: gw.projectId ? projectsById.get(gw.projectId) : undefined,
        ghEndpointLabel: endpointsById?.get(gw.endpointId)?.label,
        ...(onPollRepositoryWatcherNow
          ? {
              runAction: {
                label: tr("立即检查", "Check Now"),
                busyLabel: tr("检查中…", "Checking…"),
                busy: isPolling,
                disabled: isPolling || !gw.enabled,
                run: () => {
                  setPollingGhId(gw.id);
                  void Promise.resolve(onPollRepositoryWatcherNow(gw.id))
                    .finally(() => setPollingGhId((curr) => (curr === gw.id ? null : curr)));
                },
              },
            }
          : {}),
        ...(onEditRepositoryWatcher ? { onEdit: () => onEditRepositoryWatcher(gw) } : {}),
        ...(onToggleRepositoryWatcher ? { onToggle: (enabled) => onToggleRepositoryWatcher(gw.id, enabled) } : {}),
        ...(onDeleteRepositoryWatcher ? { onDelete: () => onDeleteRepositoryWatcher(gw.id) } : {}),
      };
    }

    const w = rule.watcher;
    const target = w.targetAgentId ? agentsById.get(w.targetAgentId) : undefined;
    const isScanning = scanningWatcherId === w.id;
    const folderLabel = formatWatcherFolderLabel(w.folderPath);
    const extLabel = formatWatcherExtensionsLabel(w.extensions);
    const subParts = [
      tr("{folder}（{ext}）", "{folder} ({ext})", { folder: folderLabel, ext: extLabel }),
      target ? target.name : tr("自动指派", "Auto-assign"),
      w.triggerCount > 0
        ? tr("已处理 {count} 个文件", w.triggerCount === 1 ? "1 file processed" : "{count} files processed", { count: w.triggerCount })
        : w.enabled ? tr("等待新文件", "Waiting for new files") : tr("已暂停", "Paused"),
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
              label: tr("立即扫描", "Scan Now"),
              busyLabel: tr("扫描中…", "Scanning…"),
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
    () => triggeredMatters.filter((m) => resolveMatterInteractionState(m) === "in_progress").length,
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
          ? tr("后台执行：{label}（完成后自动续跑）", "Running in background: {label} (auto-resumes when done)", { label: wakeAsync[0]!.label })
          : tr("后台执行 {count} 项命令（完成后自动续跑）", "Running {count} background commands (auto-resumes when done)", { count: wakeAsync.length });
      }
      if (state === "in_progress" && wakeWatches.length > 0 && matter.task.status !== "running" && !hasRunningSubtask) {
        return wakeWatches.length === 1
          ? tr("等待唤醒：{label}（命中后自动续跑）", "Waiting for wakeup: {label} (auto-resumes when matched)", { label: wakeWatches[0]!.label })
          : tr("等待唤醒 {count} 项监听（命中后自动续跑）", "Waiting for {count} wakeup watchers (auto-resumes when matched)", { count: wakeWatches.length });
      }
      const summary = matter.bossSummary?.trim();
      if (summary) return summary;
      return getMatterCurrentStateLine(matter);
    })();

    const metaBits = [
      triggerTimeLabel,
      owner?.name,
      matter.artifactCount > 0
        ? tr("{count} 产物", matter.artifactCount === 1 ? "1 artifact" : "{count} artifacts", { count: matter.artifactCount })
        : "",
    ].filter(Boolean);

    const delivery = matter.automationDelivery;
    const needsAction = delivery?.status === "failed" || delivery?.status === "unknown";
    return (
      <div className="pp-auto-task-item" key={matter.task.id}>
      <button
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
            {delivery && !needsAction && <AutomationDeliveryStatus receipt={delivery} />}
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
      {delivery && needsAction && <AutomationDeliveryStatus {...deliveryControls} receipt={delivery}
        onEdit={matchedRule ? describeRuleSummary(matchedRule).onEdit : undefined} />}
      </div>
    );
  };

  const shareActions = (rule: UnifiedAutomationRule) => (rule.kind === "schedule" && !onShareSchedule)
    || (rule.kind === "signal_flow" && canShareFlow(rule.flow)) ? [{
    title: tr("分享为套装…", "Share as a pack…"),
    onSelect: () => window.dispatchEvent(new CustomEvent("keyline:open-template-share", {
      detail: { scheduleIds: [rule.kind === "schedule" ? rule.schedule.id : rule.flow.id] },
    })),
  }] : [];

  // Keep the same composer mounted when checking runs. Scope its draft
  // to the workspace and project that generated it.
  const composer = onAutomationApplied && onFineTuneAutomationDraft && (
    <AutomationNLComposer
      key={JSON.stringify([orgId, activeProjectIdForCreate, effectiveProjectFilter])}
      visible={viewMode === "config"}
      activeProjectId={activeProjectIdForCreate}
      channelId={activeChannelId}
      onAutomationApplied={onAutomationApplied}
      onFineTuneAutomationDraft={onFineTuneAutomationDraft}
      renderStarters={showStarterCards ? generate => (
        <section className="pp-auto-starter-section" aria-label={tr("常用自动化场景", "Common automation scenarios")}>
          <div className="pp-auto-section-bar">
            <span className="pp-auto-section-label">
              {tr("选择一个示例生成草稿，确认后才会启用", "Choose an example to preview. Confirm to enable it.")}
            </span>
            <CapabilityBoundaryButton current="automation" />
          </div>
          <div className="pp-auto-starter-grid">
            {starterScenarios.map((scenario) => (
              <button
                key={scenario.id}
                type="button"
                className="pp-auto-starter-card"
                onClick={() => generate(scenario.prompt)}
              >
                <div className="pp-auto-starter-card-head">
                  <span className="pp-auto-rule-icon" data-kind={scenario.kind} data-active="true">
                    {scenario.kind === "schedule" ? <ClockGlyph /> : <FolderGlyph />}
                  </span>
                </div>
                <div className="pp-auto-starter-title">{scenario.title}<span className="pp-nl-auto-inline-tag">{scenario.badge}</span></div>
                <p className="pp-auto-starter-desc">{scenario.description}</p>
                <span className="pp-auto-starter-cta">{tr("生成草稿", "Create draft")}</span>
              </button>
            ))}
          </div>
        </section>
      ) : undefined}
    />
  );

  if (viewMode === "tasks") {
    const pending = triggeredMatters.filter(isAutomationMatterNeedsAttention);
    const reviewableCompletedIds = triggeredMatters
      .filter((m) => resolveMatterInteractionState(m) === "needs_review" && m.matterPhase === "completed" && !isPartnerSetupPending(m))
      .map((m) => m.task.id);
    const showPending = attentionOnly && pending.length > 0;
    let failures = 0;
    for (const m of triggeredMatters) {
      if (!focusedRule || (m.task.status !== "failed" && m.automationDelivery?.status !== "failed")) break;
      failures++;
    }
    const focusedSummary = focusedRule ? describeRuleSummary(focusedRule) : null;
    const needsSetup = focusedRule?.kind === "signal_flow"
      ? focusedRule.flow.filter.packBinding?.pending : focusedRule?.kind === "schedule" && Boolean(focusedRule.schedule.setupRequired?.length);
    const focusedMenuGroups: MenuGroup[] = focusedRule && focusedSummary
      ? [
          {
            actions: [
              ...(focusedSummary.onShare
                ? [{ title: tr("分享到广场 / 打包…", "Share to Marketplace / Export…"), onSelect: focusedSummary.onShare }]
                : []),
              ...shareActions(focusedRule),
              {
                title: tr("管理全部规则", "Manage All Rules"),
                onSelect: () => onViewModeChange("config"),
              },
            ],
          },
          ...(focusedSummary.onDelete
            ? [{
                actions: [{
                  title: tr("删除规则", "Delete Rule"),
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
            : focusedSummary.subText.replace(/\s*·\s*(?:已暂停|Paused|待配置|Set up required)$/, ""),
          focusedSummary.notifyLabel
            ? tr("推送至 {label}", "Notify {label}", { label: focusedSummary.notifyLabel })
            : "",
        ].filter(Boolean).join(" · ")
      : "";

    return (
      <div className="pp-scroll">
        <div className="pp-scroll-centered pp-automation-stack pp-auto-clean-stack">
          {composer}
          {focusedRule && focusedSummary && orgId && reviewRule===focusedRule.id &&
            (focusedRule.kind==="watcher" || focusedRule.kind==="signal_flow") &&
            <TriggerRevision target={{orgId,kind:focusedRule.kind,id:focusedRule.kind==="watcher"?focusedRule.watcher.id:focusedRule.flow.id}}
              onTask={onOpenAutomationMatter} onManage={focusedSummary.onEdit} onClose={()=>setReviewRule(undefined)}
              onChanged={()=>setShowFlowEntities(false)} />}
          {focusedRule && focusedSummary && (
            <section
              className="pp-auto-focus-card"
              data-paused={!focusedRule.enabled || undefined}
              aria-label={tr("当前自动化规则摘要", "Current automation rule summary")}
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
                        <span className="pp-auto-badge pp-auto-badge-paused">{needsSetup ? tr("待配置", "Setup required") : tr("已暂停", "Paused")}</span>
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
                {orgId && !needsSetup && (focusedRule.kind==="watcher" || focusedRule.kind==="signal_flow" && !focusedRule.flow.id.startsWith("flow:plugin:")) &&
                  <Button variant="text" size="small" onClick={()=>setReviewRule(focusedRule.id)}>{tr("调整与历史","Changes & history")}</Button>}
                {focusedSummary.onEdit && (
                  <Button variant={needsSetup ? "glass" : "text"} size="small" onClick={focusedSummary.onEdit}>
                    {needsSetup ? tr("补齐配置", "Finish setup") : tr("编辑", "Edit")}
                  </Button>
                )}
                {(focusedSummary.runAction || focusedSummary.onEdit) && (focusedSummary.onToggle || focusedMenuGroups.length > 0) && (
                  <span className="pp-auto-focus-divider" aria-hidden="true" />
                )}
                {focusedSummary.onToggle && (
                  <Switch
                    checked={focusedRule.enabled}
                    aria-label={tr("启停 {title}", "Toggle {title}", { title: focusedRuleTitle })}
                    onChange={(e) => focusedSummary.onToggle?.(e.target.checked)}
                  />
                )}
                {focusedMenuGroups.length > 0 && (
                  <Menu
                    open={openMenuId === `focus:${focusedRule.id}`}
                    onOpenChange={(next) => setOpenMenuId(next ? `focus:${focusedRule.id}` : null)}
                    label={tr("{title} 更多操作", "More actions for {title}", { title: focusedRuleTitle })}
                    placement="down"
                    align="end"
                    contentClassName="pp-auto-row-menu"
                    groups={focusedMenuGroups}
                    renderAnchor={(props) => (
                      <button
                        {...props}
                        className="pp-auto-more-btn"
                        aria-label={tr("{title} 更多操作", "More actions for {title}", { title: focusedRuleTitle })}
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
            <section className="pp-auto-ledger-card" aria-label={tr("来源记录", "Source records")}>
              <div className="pp-auto-ledger-head">
                <span>
                  {isEn ? (
                    <>
                      Tracking <strong>{flowEntities.length}</strong> source {flowEntities.length === 1 ? "record" : "records"} (
                      {flowEntities.filter((e) => e.status === "ignored").length} ignored)
                    </>
                  ) : (
                    <>
                      已跟踪 <strong>{flowEntities.length}</strong> 条来源记录（
                      {flowEntities.filter((e) => e.status === "ignored").length} 条已忽略）
                    </>
                  )}
                </span>
                <Button variant="text" size="small" aria-expanded={showFlowEntities} onClick={() => setShowFlowEntities((v) => !v)}>
                  {showFlowEntities ? tr("收起记录", "Hide Records") : tr("查看记录", "View Records")}
                </Button>
              </div>
              {recordError===focusedRule.flow.id && <div role="alert">
                {tr("未能更新这条记录，请重新打开后核对。","Could not update the record. Reopen the rule and check again.")}
              </div>}
              {showFlowEntities && (
                <div className="pp-auto-ledger-list">
                  {flowEntities.length === 0 ? (
                    <div className="pp-auto-ledger-empty">{tr("暂无已追踪的外部记录。", "No tracked external records yet.")}</div>
                  ) : flowEntities.map((ent) => (
                    <div key={`${ent.sourceId}:${ent.entityKey}`} className="pp-auto-ledger-row">
                      <div className="pp-auto-ledger-copy">
                        <div className="pp-auto-ledger-title">
                          {ent.title || ent.entityKey}
                        </div>
                        <div className="pp-auto-ledger-meta">
                          {tr(
                            "状态：{status} · 触发 {count} 次",
                            ent.triggerCount === 1
                              ? "Status: {status} · Triggered 1 time"
                              : "Status: {status} · Triggered {count} times",
                            { status: isEn ? ent.status : ({active:"跟进中",queued:"排队中",completed:"已完成",ignored:"已忽略",suppressed:"已跳过"})[ent.status], count: ent.triggerCount },
                          )}
                          {ent.linkedTargetKind === "matter" && ent.linkedTargetId
                            ? tr(" · 关联任务 {id}", " · Linked task {id}", { id: ent.linkedTargetId.slice(0, 8) })
                            : ""}
                        </div>
                      </div>
                      <div className="pp-auto-ledger-actions">
                        {ent.linkedTargetKind === "matter" && ent.linkedTargetId && (
                          <Button variant="glass" size="small" onClick={() => onOpenAutomationMatter(ent.linkedTargetId!)}>
                            {tr("打开任务", "Open Task")}
                          </Button>
                        )}
                        <Button variant="glass" size="small" disabled={!!updatingRecord} onClick={()=>void toggleRecord(ent)}>
                          {ent.status==="ignored" ? tr("恢复关注","Follow again") : tr("忽略","Ignore")}
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {!hideRuleFilterBar && !focusedRule && unifiedRules.length > 0 && (
            <div className="pp-auto-rule-filter-bar" role="group" aria-label={tr("按自动化规则筛选", "Filter by automation rule")}>
              <button
                type="button"
                className="pp-auto-rule-filter-pill"
                data-active="true"
                onClick={() => onSelectRuleKey(null)}
              >
                <span>{tr("全部规则", "All Rules")}</span>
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

          <section className="pp-automation-section" aria-label={tr("自动化拉起的任务", "Automation-triggered tasks")}>
            <div className="pp-auto-section-bar">
              <div className="pp-auto-section-head">
                <span className="pp-auto-section-label">
                  {focusedRule
                    ? tr("自动拉起的任务", "Triggered Tasks")
                    : selectedProject
                      ? tr("{name} 自动拉起的任务", "{name} Triggered Tasks", { name: selectedProject.name })
                      : tr("自动拉起的任务", "Triggered Tasks")}
                </span>
                {taskHistory?.loading && triggeredMatters.length === 0 ? (
                  <span className="pp-auto-section-meta">{tr("读取中…", "Loading…")}</span>
                ) : (
                  <span className="pp-auto-section-count">
                    {taskHistory?.hasOlder
                      ? activeTriggeredCount > 0
                        ? tr("进行中 {active} · 已加载 {count} 条", "{active} active · {count} loaded", {
                            active: activeTriggeredCount,
                            count: triggeredMatters.length,
                          })
                        : tr("已加载 {count} 条", "{count} loaded", { count: triggeredMatters.length })
                      : triggeredMatters.length === 0
                      ? tr("0 条", "0 tasks")
                      : activeTriggeredCount > 0
                        ? tr("进行中 {active} · 共 {total} 条", "{active} active · {total} total", {
                            active: activeTriggeredCount,
                            total: triggeredMatters.length,
                          })
                        : tr("共 {total} 条", triggeredMatters.length === 1 ? "1 task" : "{total} tasks", {
                            total: triggeredMatters.length,
                          })}
                  </span>
                )}
              </div>
              <div className="pp-auto-section-trail">
                {onCompleteMatters && reviewableCompletedIds.length > 0 && (
                  <button
                    type="button"
                    className="pp-task-rail-automated-clear-btn"
                    data-confirming={confirmingBatchClear || undefined}
                    disabled={batchClearing}
                    title={tr(
                      "将 {count} 项已完成的运行结果标记为已完成（不影响待确认与推进中的任务）",
                      "Mark {count} completed runs as done (keeps approvals and active runs)",
                      { count: reviewableCompletedIds.length },
                    )}
                    onBlur={() => setConfirmingBatchClear(false)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape" && confirmingBatchClear) {
                        e.preventDefault();
                        setConfirmingBatchClear(false);
                      }
                    }}
                    onClick={() => {
                      if (!confirmingBatchClear) {
                        setConfirmingBatchClear(true);
                        return;
                      }
                      setBatchClearing(true);
                      setConfirmingBatchClear(false);
                      void Promise.resolve(onCompleteMatters(reviewableCompletedIds)).finally(() => setBatchClearing(false));
                    }}
                  >
                    {confirmingBatchClear
                      ? tr("确认完成 {count} 项", "Confirm {count}", { count: reviewableCompletedIds.length })
                      : tr("全部确认", "Clear all")}
                  </button>
                )}
                {pending.length > 0 && <button type="button" className="pp-text-link pp-auto-section-link"
                  aria-pressed={showPending} onClick={() => setAttentionOnly(!showPending)}>
                  {showPending ? tr("返回全部记录", "Show all runs")
                    : failures >= 2 ? tr("连续 {count} 次失败 · 查看待处理", "{count} consecutive failures · Review", { count: failures })
                    : tr("待处理 {count} 条", "Needs attention ({count})", { count: pending.length })}
                </button>}
                {focusedRule && unifiedRules.length > 1 && (
                  <button
                    type="button"
                    className="pp-text-link pp-auto-section-link"
                    onClick={() => onSelectRuleKey(null)}
                  >
                    {tr("查看全部自动化任务", "View All Automation Tasks")}
                  </button>
                )}
                {!hideRuleFilterBar && !focusedRule && unifiedRules.length > 0 && (
                  <button
                    type="button"
                    className="pp-text-link pp-auto-section-link"
                    onClick={() => onViewModeChange("config")}
                  >
                    {tr("配置规则（{count}）", "Configure Rules ({count})", { count: unifiedRules.length })}
                  </button>
                )}
              </div>
            </div>

            {orgId && !hasFilter && !showPending && !needsSetup && !reviewRule && !showFlowEntities && !updatingRecord && focusedRule?.enabled &&
              (focusedRule.kind==="watcher" || focusedRule.kind==="signal_flow") &&
              <TriggerInsight key={focusedRule.id} kind={focusedRule.kind} orgId={orgId}
                id={focusedRule.kind==="watcher"?focusedRule.watcher.id:focusedRule.flow.id}
                onTask={onOpenAutomationMatter}/>}
            {focusedRule?.kind === "schedule" && !hasFilter && !showPending &&
              <ScheduleInsight orgId={orgId} ids={[focusedRule.schedule.id]} onTask={onOpenAutomationMatter}/>}
            {triggeredMatters.length > 0 ? (
              <div className="pp-auto-task-list">
                {(showPending ? pending : triggeredMatters).map(renderTriggeredTaskRow)}
              </div>
            ) : taskHistory?.loading ? (
              <div className="pp-auto-empty-card" data-compact="true">
                <div className="pp-auto-empty-desc">{tr("正在加载自动化拉起的任务…", "Loading automation-triggered tasks…")}</div>
              </div>
            ) : taskHistory?.error === "initial" ? null : hasFilter ? (
              <div className="pp-auto-empty-card" data-compact="true">
                <span className="pp-auto-empty-glyph" aria-hidden="true">
                  <EmptyTasksGlyph />
                </span>
                <div className="pp-auto-empty-title">
                  {taskHistory?.hasOlder
                    ? tr("已加载的运行记录中没有匹配项。", "No matches in the loaded runs.")
                    : normalizedQuery
                    ? tr("没有找到包含「{query}」的自动化任务", 'No automation tasks matching "{query}"', { query: normalizedQuery })
                    : activeFilterAgent
                      ? tr("「{name}」暂无自动化拉起的任务", 'No automation tasks for "{name}" yet', { name: activeFilterAgent.name })
                      : tr("暂无匹配的自动化任务", "No matching automation tasks")}
                </div>
                <div className="pp-auto-empty-actions">
                  {normalizedQuery ? (
                    <Button variant="glass" size="small" onClick={onClearSearch}>
                      {tr("清空搜索", "Clear Search")}
                    </Button>
                  ) : activeFilterAgent ? (
                    <Button variant="glass" size="small" onClick={onClearAgentFilter}>
                      {tr("查看全部伙伴", "View All Partners")}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : focusedRule && focusedSummary ? (
              <div className="pp-auto-empty-card">
                <span className="pp-auto-empty-glyph" aria-hidden="true">
                  {focusedSummary.icon}
                </span>
                <div className="pp-auto-empty-title">{tr("还没有拉起过任务", "No tasks triggered yet")}</div>
                <p className="pp-auto-empty-desc">
                  {needsSetup
                    ? tr("请先补齐导入的配置，保存后再开启。", "Complete the imported settings and save before enabling.")
                    : !focusedRule.enabled && focusedRule.kind !== "schedule"
                    ? tr("规则已暂停。开启后，符合条件的新事件会触发任务。", "Paused. Enable this rule to handle matching events.")
                    : !focusedRule.enabled
                    ? tr(
                        "规则已暂停。手动执行会实际运行，并可能按设置发送通知。可在编辑中预览配置。",
                        "Paused. A manual run may send notifications. Preview settings in the editor.",
                      )
                    : focusedRule.kind === "schedule"
                      ? tr(
                          "到点自动触发或手动运行后，每次拉起的任务与执行结果都会按时间汇总在这里。",
                          "Once triggered on schedule or run manually, each task and its results will appear here chronologically.",
                        )
                      : focusedRule.kind === "signal_flow"
                      ? !focusedRule.flow.seeded && "seedExisting" in focusedRule.flow.source && focusedRule.flow.source.seedExisting
                        ? tr("首次检测只记录现有数据，不触发任务。之后符合条件的事件会显示在这里。", "The first check records existing items without starting tasks. Subsequent matching events will appear here.")
                        : tr("符合条件的事件触发任务后，任务和执行结果会显示在这里。", "Tasks and results will appear here when matching events trigger this rule.")
                      : focusedRule.kind === "watcher"
                        ? tr(
                            "监听文件夹出现符合条件的新文件后，自动拉起的任务与处理结果会汇总在这里。",
                            "When matching new files appear in the watched folder, triggered tasks and results will appear here.",
                          )
                        : tr(
                            "监听仓库出现新的 Issue 或 PR 动态后，自动拉起的任务与分析结果会汇总在这里。",
                            "When new Issues or PR activity appear in the watched repository, triggered tasks and analysis will appear here.",
                          )}
                </p>
                {!needsSetup && !focusedRule.enabled && focusedSummary.onToggle && (
                  <div className="pp-auto-empty-actions">
                    <Button variant="glass" size="small" onClick={() => focusedSummary.onToggle?.(true)}>
                      {tr("开启规则", "Enable Rule")}
                    </Button>
                  </div>
                )}
              </div>
            ) : unifiedRules.length === 0 ? (
              <div className="pp-auto-empty-card">
                <span className="pp-auto-empty-glyph" aria-hidden="true">
                  <EmptyTasksGlyph />
                </span>
                <div className="pp-auto-empty-title">{tr("还没有配置自动化规则", "No automation rules configured yet")}</div>
                <p className="pp-auto-empty-desc">
                  {tr(
                    "配置定时执行、文件夹或插件监听后，伙伴会自动拉起任务并将全部运行记录汇总在这里。",
                    "Configure schedules, folder watchers, or plugin watchers so Partners can automatically trigger tasks and collect all run records here.",
                  )}
                </p>
                <div className="pp-auto-empty-actions">
                  <Button variant="glass" size="small" onClick={() => onViewModeChange("config")}>
                    {tr("去配置自动化", "Configure Automations")}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="pp-auto-empty-card">
                <span className="pp-auto-empty-glyph" aria-hidden="true">
                  <EmptyTasksGlyph />
                </span>
                <div className="pp-auto-empty-title">{tr("还没有自动化拉起的任务", "No automation-triggered tasks yet")}</div>
                <p className="pp-auto-empty-desc">
                  {tr(
                    "定时或事件触发的任务会按时间列在这里。你也可以在规则配置页立即执行。",
                    "Scheduled and event-triggered tasks appear here in time order. You can also run a rule now from Rule Configuration.",
                  )}
                </p>
                <div className="pp-auto-empty-actions">
                  <Button variant="glass" size="small" onClick={() => onViewModeChange("config")}>
                    {tr("前往规则配置", "Go to Rule Configuration")}
                  </Button>
                </div>
              </div>
            )}
            {taskHistory && (taskHistory.hasOlder || taskHistory.error) && (
              <div className="pp-auto-history-footer">
                {taskHistory.error && <span className="pp-auto-section-meta" role="status">
                  {taskHistory.error === "older"
                    ? tr("加载更早的运行记录失败。", "Could not load earlier runs.")
                    : tr("加载运行记录失败。", "Could not load runs.")}
                </span>}
                <Button variant="glass" size="small"
                  disabled={taskHistory.loading || taskHistory.loadingOlder}
                  onClick={taskHistory.error ? taskHistory.retry : taskHistory.loadOlder}>
                  {taskHistory.loadingOlder
                    ? tr("正在加载…", "Loading…")
                    : taskHistory.error
                      ? tr("重试", "Retry")
                      : tr("加载更早的运行记录", "Load earlier runs")}
                </Button>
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
        {composer}

        {!hasFilter && <ScheduleInsight orgId={orgId} ids={schedules.filter(s=>s.enabled).map(s=>s.id).sort()}
          onTask={onOpenAutomationMatter}/>}

        {showStarterCards ? null : unifiedRules.length === 0 ? (
          <div className="pp-empty-note">
            {normalizedQuery ? (
              <>
                <span>{tr("没有找到包含「{query}」的自动化规则。", 'No automation rules matching "{query}".', { query: normalizedQuery })}</span>
                <button type="button" className="pp-text-link pp-empty-note-action" onClick={onClearSearch}>
                  {tr("清空搜索", "Clear Search")}
                </button>
              </>
            ) : activeFilterAgent ? (
              <>
                <span>{tr("「{name}」暂无自动化规则。", 'No automation rules for "{name}" yet.', { name: activeFilterAgent.name })}</span>
                <button type="button" className="pp-text-link pp-empty-note-action" onClick={onClearAgentFilter}>
                  {tr("查看全部伙伴", "View All Partners")}
                </button>
              </>
            ) : null}
          </div>
        ) : (
          <section className="pp-automation-section" aria-label={tr("自动化规则配置", "Automation rule configuration")}>
            <div className="pp-auto-section-bar">
              <span className="pp-auto-section-label">
                {selectedProject
                  ? tr("{name} 的自动化规则", "Automation rules for {name}", { name: selectedProject.name })
                  : tr("全部自动化规则", "All automation rules")}
              </span>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
                <span className="pp-auto-section-meta">
                  {enabledCount > 0
                    ? tr("已开启 {enabled} / {total}", "{enabled} / {total} enabled", { enabled: enabledCount, total: unifiedRules.length })
                    : tr("{total} 项（均已暂停）", "{total} (all paused)", { total: unifiedRules.length })}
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
                        title: taskCount > 0
                          ? tr("查看拉起的任务（{count}）", "View Triggered Tasks ({count})", { count: taskCount })
                          : tr("查看拉起的任务", "View Triggered Tasks"),
                        onSelect: () => openRuleTasks(rule.id),
                      },
                      ...(info.runAction && !info.runAction.disabled
                        ? [{
                            title: info.runAction.busy ? info.runAction.busyLabel : info.runAction.label,
                            disabled: info.runAction.disabled,
                            onSelect: info.runAction.run,
                          }]
                        : []),
                      ...(info.onShare
                        ? [{ title: tr("分享到广场 / 打包…", "Share to Marketplace / Export…"), onSelect: info.onShare }]
                        : []),
                      ...(info.onEdit
                        ? [{
                            title: tr("编辑", "Edit"),
                            onSelect: info.onEdit,
                          }]
                        : []),
                      ...shareActions(rule),
                    ],
                  },
                  ...(info.onDelete
                    ? [{
                        actions: [{
                          title: tr("删除", "Delete"),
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
                              <span className="pp-auto-badge">{tr("推送 · {label}", "Notify · {label}", { label: info.notifyLabel })}</span>
                            )}
                            {taskCount > 0 && (
                              <span className="pp-auto-badge">
                                {tr("{count} 条任务", taskCount === 1 ? "1 task" : "{count} tasks", { count: taskCount })}
                              </span>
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
                        {rule.kind === "schedule" && Boolean(rule.schedule.setupRequired?.length) && info.onEdit && (
                          <Button variant="glass" size="small" onClick={info.onEdit}>{tr("补齐配置", "Finish setup")}</Button>
                        )}
                        {info.onToggle && (
                          <Switch
                            checked={rule.enabled}
                            aria-label={tr("启停 {title}", "Toggle {title}", { title })}
                            onChange={(e) => info.onToggle?.(e.target.checked)}
                          />
                        )}
                        <Menu
                          open={openMenuId === rule.id}
                          onOpenChange={(next) => setOpenMenuId(next ? rule.id : null)}
                          label={tr("{title} 更多操作", "More actions for {title}", { title })}
                          placement={menuPlacement}
                          align="end"
                          contentClassName="pp-auto-row-menu"
                          groups={menuGroups}
                          renderAnchor={(props) => (
                            <button
                              {...props}
                              className="pp-auto-more-btn"
                              aria-label={tr("{title} 更多操作", "More actions for {title}", { title })}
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
