import type { RepositoryWatcher } from "../plugins/watcher.ts";
import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  AgentProfile,
  BackgroundTask,
  FolderWatcher,
  MatterSummary,
  PlatformEndpoint,
  RuntimeProviderRecord,
  SignalFlowRule,
  SignalFlowRuleInput,
  TaskProject,
  TaskSchedule,
  ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import type { AutomationDraft } from "../../packages/agent/automation-draft.ts";
import type { PartnerConnectorRecord } from "../../packages/agent/connectors/types.ts";
import { CapabilityPanel } from "./CapabilityPanel";
import { Button, Modal, SegmentedCapsule, Tooltip } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import {
  computeAutomationRuleActivityMap,
  formatProjectNavStatusSummary,
  resolveMatterInteractionState,
} from "../shared/matter-disposition";
import { MatterStatusGlyph } from "../shared/MatterStatusGlyph";
import { AutomationDeliveryStatus, type DeliveryControls } from "./AutomationDeliveryStatus";
import { AutomationCenterView } from "./AutomationCenterView";
import { useAutomationTaskHistory } from "./useAutomationTaskHistory";
import { SignalFlowEditorModal } from "./SignalFlowEditorModal";
import {
  countAutomationMattersByRule,
  filterAutomationTriggeredMatters,
  filterUnifiedAutomationRules,
  formatAutomationRuleKey,
  formatAutomationRuleRailSubtitle,
  getUnifiedAutomationRuleProjectId,
  getUnifiedAutomationRuleTitle,
  mergeAutomationTriggeredMatters,
  resolveInitialAutomationStageView,
  sortUnifiedAutomationRules,
  type AutomationStageViewMode,
  type UnifiedAutomationRule,
} from "./automation-view-model";
import { DeskHeader } from "./DeskHeader";
import {
  DeskListSidebar,
  DeskListSidebarToggle,
  DeskRailItem,
  DeskRailSectionHeader,
  useDeskListSidebar,
} from "./DeskListSidebar";
import { isMobileWebViewport } from "../shared/mobile-web";
import { solveSplitPaneWidths, useContainerWidth } from "./pane-layout";

export interface AutomationsLaunchRequest {
  editFlowId?: string;
  ruleKey?: string | null;
  viewMode?: AutomationStageViewMode;
  nonce: number;
}

export interface AutomationsWorkspaceViewProps {
  orgId?: string | null;
  matters: readonly MatterSummary[];
  recentBackgroundTasks: readonly BackgroundTask[];
  agents: readonly AgentProfile[];
  projects: readonly TaskProject[];
  schedules: readonly TaskSchedule[];
  watchers: readonly FolderWatcher[];
  repositoryWatchers?: readonly RepositoryWatcher[];
  signalFlows?: readonly SignalFlowRule[];
  tools?: readonly ToolRegistryRecord[];
  connectors?: readonly PartnerConnectorRecord[];
  endpoints?: readonly PlatformEndpoint[];
  providers?: readonly RuntimeProviderRecord[];
  activeChannelId?: string;
  revealListSeq?: number;
  launchRequest?: AutomationsLaunchRequest | null;
  onConsumeLaunchRequest?: () => void;
  selectedMatterId?: string | null;
  onSelectMatter?: (matterId: string | null) => void;
  onOpenMatterXray: (matterId: string) => void;
  onCompleteMatters?: (rootTaskIds: readonly string[]) => Promise<void> | void;
  renderMatterDetail?: (
    matterId: string,
    opts: {
      sidebarToggle?: ReactNode;
      headerActions?: ReactNode;
      fallbackMatter?: MatterSummary;
      onBack?: () => void;
    },
  ) => ReactNode;
  onDiscover?: () => void;
  onSetupSource?: (page: "plugins" | "connectors") => void;
  onOpenRuntimeSettings?: () => void;
  onShareSchedule?: (schedule: TaskSchedule) => void;
  onCreateSchedule: () => void;
  onEditSchedule?: (schedule: TaskSchedule) => void;
  onRunScheduleNow?: (
    scheduleId: string,
    opts?: { skipNavigate?: boolean },
  ) => Promise<BackgroundTask | void> | void;
  onToggleSchedule: (scheduleId: string, enabled: boolean) => void;
  onDeleteSchedule: (scheduleId: string) => void;
  onEditWatcher?: (watcher: FolderWatcher) => void;
  onToggleWatcher?: (watcherId: string, enabled: boolean) => void;
  onDeleteWatcher?: (watcherId: string) => void;
  onScanWatcherNow?: (watcherId: string) => Promise<void> | void;
  onEditRepositoryWatcher?: (watcher: RepositoryWatcher) => void;
  onToggleRepositoryWatcher?: (watcherId: string, enabled: boolean) => void;
  onDeleteRepositoryWatcher?: (watcherId: string) => void;
  onPollRepositoryWatcherNow?: (watcherId: string) => Promise<void> | void;
  onSignalFlowsChanged?: () => Promise<void> | void;
  onAutomationApplied?: (result: { kind: "schedule" | "watcher" | "signal_flow"; title: string }) => Promise<void> | void;
  onFineTuneAutomationDraft?: (draft: AutomationDraft) => void;
}

function RuleKindGlyph({ kind }: { kind: UnifiedAutomationRule["kind"] }) {
  if (kind === "signal_flow") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="3.3" cy="8" r="1.7" />
        <circle cx="12.7" cy="4.2" r="1.7" />
        <circle cx="12.7" cy="11.8" r="1.7" />
        <path d="M5 7.4 11 4.8M5 8.6l6 2.6" />
      </svg>
    );
  }
  if (kind === "schedule") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12.6 8A4.6 4.6 0 1 1 11.2 4.7L12.8 6.2" />
        <path d="M12.8 3.2v3h-3" />
      </svg>
    );
  }
  if (kind === "watcher") {
    return (
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2.2 4.6A1.3 1.3 0 0 1 3.5 3.3h2.6l1.3 1.3h5.1a1.3 1.3 0 0 1 1.3 1.3v5.5a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3V4.6Z" />
      </svg>
    );
  }
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="5" cy="4" r="1.6" />
      <circle cx="5" cy="12" r="1.6" />
      <circle cx="11.5" cy="6.2" r="1.6" />
      <path d="M5 5.6v4.8M11.5 7.8c0 2-1.8 2.8-4.9 2.8" />
    </svg>
  );
}

export function AutomationsWorkspaceView({
  orgId = null,
  matters,
  recentBackgroundTasks,
  agents,
  projects,
  schedules,
  watchers,
  repositoryWatchers = [],
  signalFlows = [],
  tools = [],
  connectors = [],
  endpoints = [],
  providers = [],
  activeChannelId,
  revealListSeq = 0,
  launchRequest,
  onConsumeLaunchRequest,
  selectedMatterId = null,
  onSelectMatter,
  onOpenMatterXray,
  onCompleteMatters,
  renderMatterDetail,
  onDiscover,
  onSetupSource,
  onOpenRuntimeSettings,
  onShareSchedule,
  onCreateSchedule,
  onEditSchedule,
  onRunScheduleNow,
  onToggleSchedule,
  onDeleteSchedule,
  onEditWatcher,
  onToggleWatcher,
  onDeleteWatcher,
  onScanWatcherNow,
  onEditRepositoryWatcher,
  onToggleRepositoryWatcher,
  onDeleteRepositoryWatcher,
  onPollRepositoryWatcherNow,
  onSignalFlowsChanged,
  onAutomationApplied,
  onFineTuneAutomationDraft,
}: AutomationsWorkspaceViewProps) {
  const { tr } = useI18n();
  const totalRuleCount = schedules.length + watchers.length + repositoryWatchers.length + signalFlows.length;
  const [flowFailure, setFlowFailure] = useState("");
  const [flowEditorOpen, setFlowEditorOpen] = useState(false);
  const [editingFlow, setEditingFlow] = useState<SignalFlowRule | SignalFlowRuleInput | null>(null);
  const pluginBinding = editingFlow?.target.kind === "execute_action" &&
    editingFlow.target.actionType === "plugin_action" ? editingFlow.target.plugin : undefined;
  const [viewMode, setViewMode] = useState<AutomationStageViewMode>(() => (
    launchRequest?.viewMode
    ?? (launchRequest?.ruleKey ? "tasks" : resolveInitialAutomationStageView(totalRuleCount))
  ));
  const [selectedRuleKey, setSelectedRuleKey] = useState<string | null>(() => launchRequest?.ruleKey ?? null);
  const [detailMatterId, setDetailMatterId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [fetchNonce, setFetchNonce] = useState(0);

  const rail = useDeskListSidebar({
    openStorageKey: "keyline.paperclip.automationRailOpen",
    defaultWidth: 256,
  });
  const prevRevealSeqRef = useRef(revealListSeq);
  useEffect(() => {
    if (revealListSeq !== prevRevealSeqRef.current) {
      prevRevealSeqRef.current = revealListSeq;
      if (!isMobileWebViewport()) {
        rail.setOpen(true);
      }
    }
  }, [revealListSeq, rail]);

  const lastLaunchNonceRef = useRef<number | null>(null);
  useEffect(() => {
    if (!launchRequest) return;
    if (launchRequest.nonce === lastLaunchNonceRef.current) return;
    if (launchRequest.editFlowId) {
      const flow = signalFlows.find(f => f.id === launchRequest.editFlowId);
      if (!flow) return;
      setEditingFlow(flow);
      setFlowEditorOpen(true);
    }
    lastLaunchNonceRef.current = launchRequest.nonce;
    if (launchRequest.ruleKey !== undefined) {
      setSelectedRuleKey(launchRequest.ruleKey ?? null);
    }
    if (launchRequest.viewMode) {
      setViewMode(launchRequest.viewMode);
    } else if (launchRequest.ruleKey) {
      setViewMode("tasks");
    } else {
      setViewMode(resolveInitialAutomationStageView(totalRuleCount));
    }
    setDetailMatterId(null);
    onSelectMatter?.(null);
    onConsumeLaunchRequest?.();
  }, [launchRequest, signalFlows, totalRuleCount, onSelectMatter, onConsumeLaunchRequest]);

  const [layoutRef, layoutWidth] = useContainerWidth<HTMLDivElement>();
  const paneLayout = useMemo(
    () => solveSplitPaneWidths({
      containerWidth: layoutWidth,
      centerMin: 400,
      left: {
        open: rail.open,
        desired: rail.width,
        min: 210,
        max: 380,
      },
    }),
    [layoutWidth, rail.open, rail.width],
  );

  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const agentNamesById = useMemo(() => new Map(agents.map((a) => [a.id, a.name])), [agents]);
  const projectsById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const projectNamesById = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);
  const validProjectIds = useMemo(() => new Set(projects.map((p) => p.id)), [projects]);
  const connectorsByBindingId = useMemo(
    () => new Map(connectors.map((c) => [c.binding.id, c])),
    [connectors],
  );
  const endpointsById = useMemo(
    () => new Map(endpoints.map((ep) => [ep.id, ep])),
    [endpoints],
  );
  const mattersById = useMemo(
    () => new Map(matters.map((m) => [m.task.id, m])),
    [matters],
  );

  const allUnifiedRules = useMemo(
    () => sortUnifiedAutomationRules(schedules, watchers, repositoryWatchers, signalFlows),
    [schedules, watchers, repositoryWatchers, signalFlows],
  );
  const normalizedQuery = searchQuery.trim();
  const filteredRules = useMemo(
    () => filterUnifiedAutomationRules({
      rules: allUnifiedRules,
      query: searchQuery,
      projectsById,
      agentNamesById,
    }),
    [allUnifiedRules, searchQuery, projectsById, agentNamesById],
  );

  const focusedRule = useMemo(
    () => (selectedRuleKey ? allUnifiedRules.find((r) => r.id === selectedRuleKey) ?? null : null),
    [selectedRuleKey, allUnifiedRules],
  );
  const focusedRuleTitle = focusedRule ? getUnifiedAutomationRuleTitle(focusedRule) : null;

  useEffect(() => {
    if (selectedRuleKey && !focusedRule) {
      setSelectedRuleKey(null);
      setDetailMatterId(null);
    }
  }, [selectedRuleKey, focusedRule]);

  const historyScope = { orgId, schedules, recentTasks: recentBackgroundTasks, refreshNonce: fetchNonce };
  const scopeHistory = useAutomationTaskHistory({ ...historyScope, limit: 120 });
  const ruleHistory = useAutomationTaskHistory({
    ...historyScope,
    enabled: Boolean(focusedRule),
    ruleKey: focusedRule?.id,
    limit: 80,
  });
  const deliveryControls: DeliveryControls = {
    orgId, onSetupSource,
    onDeliveryChange(receipt) {
      scopeHistory.applyDelivery(receipt);
      ruleHistory.applyDelivery(receipt);
      setFetchNonce(n => n + 1);
    },
  };
  const prevOrgIdRef = useRef<string | null>(orgId);
  useEffect(() => {
    if (prevOrgIdRef.current === orgId) return;
    prevOrgIdRef.current = orgId;
    setSelectedRuleKey(null);
    setDetailMatterId(null);
    setSearchQuery("");
    setViewMode(resolveInitialAutomationStageView(totalRuleCount));
  }, [orgId, totalRuleCount]);

  const ruleTitlesByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of allUnifiedRules) {
      map.set(r.id, getUnifiedAutomationRuleTitle(r));
    }
    return map;
  }, [allUnifiedRules]);

  const mergedAutomationMatters = useMemo(
    () => mergeAutomationTriggeredMatters(
      matters,
      [...scopeHistory.items, ...ruleHistory.items],
    ),
    [matters, scopeHistory.items, ruleHistory.items],
  );
  // Live task updates arrive separately from channel receipts. Refresh on
  // completion, and only poll while the channel is still accepting a message.
  const latestFinish = matters.reduce((latest, m) => m.task.automationSource && m.task.finishedAt
    ? Math.max(latest, m.task.finishedAt) : latest, 0);
  useEffect(() => {
    if (!latestFinish) return;
    const timer = window.setTimeout(() => setFetchNonce(n => n + 1), 450);
    return () => window.clearTimeout(timer);
  }, [latestFinish]);
  const sending = mergedAutomationMatters.some(m => m.automationDelivery?.status === "sending");
  useEffect(() => {
    if (!sending) return;
    const timer = window.setInterval(() => setFetchNonce(n => n + 1), 3000);
    return () => window.clearInterval(timer);
  }, [sending]);
  const allScopedAutomationMatters = useMemo(
    () => filterAutomationTriggeredMatters({
      matters: mergedAutomationMatters,
      selectedRuleKey: null,
      projectFilter: "all",
      validProjectIds,
      searchQuery,
      ruleTitlesByKey,
      agentNamesById,
      projectNamesById,
    }),
    [mergedAutomationMatters, validProjectIds, searchQuery, ruleTitlesByKey, agentNamesById, projectNamesById],
  );
  const triggeredMatters = useMemo(
    () => filterAutomationTriggeredMatters({
      matters: allScopedAutomationMatters,
      selectedRuleKey: focusedRule?.id ?? null,
    }),
    [allScopedAutomationMatters, focusedRule],
  );
  const automationMattersById = useMemo(() => {
    const map = new Map<string, MatterSummary>(mattersById);
    for (const m of mergedAutomationMatters) {
      map.set(m.task.id, m);
    }
    return map;
  }, [mattersById, mergedAutomationMatters]);
  const taskCountsByRule = useMemo(
    () => countAutomationMattersByRule(mergedAutomationMatters),
    [mergedAutomationMatters],
  );
  const ruleActivityMap = useMemo(
    () => computeAutomationRuleActivityMap(mergedAutomationMatters),
    [mergedAutomationMatters],
  );
  const runningAutomationCount = useMemo(
    () => mergedAutomationMatters.filter((m) => resolveMatterInteractionState(m) === "in_progress").length,
    [mergedAutomationMatters],
  );

  const prevSelectedMatterIdRef = useRef<string | null>(selectedMatterId);
  useEffect(() => {
    const prev = prevSelectedMatterIdRef.current;
    prevSelectedMatterIdRef.current = selectedMatterId;
    if (detailMatterId && prev === detailMatterId && selectedMatterId === null) {
      setDetailMatterId(null);
      setFetchNonce((n) => n + 1);
    }
  }, [selectedMatterId, detailMatterId]);

  const openMatterDetail = useCallback((matterId: string) => {
    if (renderMatterDetail && onSelectMatter) {
      setDetailMatterId(matterId);
      onSelectMatter(matterId);
    } else {
      onOpenMatterXray(matterId);
    }
  }, [renderMatterDetail, onSelectMatter, onOpenMatterXray]);

  const closeMatterDetail = useCallback(() => {
    setDetailMatterId(null);
    onSelectMatter?.(null);
  }, [onSelectMatter]);

  const runScheduleInWorkspace = useCallback(async (
    scheduleId: string,
    opts?: { focusRule?: boolean },
  ) => {
    if (!onRunScheduleNow) return;
    const created = await Promise.resolve(onRunScheduleNow(scheduleId, { skipNavigate: true }));
    setFetchNonce((n) => n + 1);
    if (opts?.focusRule) {
      setSelectedRuleKey(formatAutomationRuleKey("schedule", scheduleId));
      setViewMode("tasks");
    }
    if (created && typeof created === "object" && "id" in created && created.id) {
      openMatterDetail(created.id);
    }
  }, [onRunScheduleNow, openMatterDetail]);

  const scanWatcherInWorkspace = useCallback(async (watcherId: string) => {
    if (!onScanWatcherNow) return;
    await Promise.resolve(onScanWatcherNow(watcherId));
    setFetchNonce((n) => n + 1);
  }, [onScanWatcherNow]);

  const pollRepositoryWatcherInWorkspace = useCallback(async (watcherId: string) => {
    if (!onPollRepositoryWatcherNow) return;
    await Promise.resolve(onPollRepositoryWatcherNow(watcherId));
    setFetchNonce((n) => n + 1);
  }, [onPollRepositoryWatcherNow]);

  const pollSignalFlowInWorkspace = useCallback(async (flowId: string) => {
    await invoke("agent_workspace_rpc", { method: "signal_flow_poll_now", args: { flowId } });
    await Promise.resolve(onSignalFlowsChanged?.());
    setFetchNonce((n) => n + 1);
  }, [onSignalFlowsChanged]);

  const toggleSignalFlowInWorkspace = useCallback((flowId: string, enabled: boolean) => {
    setFlowFailure("");
    const flow = signalFlows.find(f => f.id === flowId);
    if (enabled && flow?.filter.packBinding?.pending) {
      setEditingFlow(flow);
      setFlowEditorOpen(true);
      return;
    }
    if (enabled && flow?.target.kind === "execute_action" && flow.target.actionType === "plugin_action") {
      // Re-enabling requires a fresh authorization check and a review of the
      // original event filters. Only the plugin management RPC may do this.
      setEditingFlow(flow);
      setFlowEditorOpen(true);
      return;
    }
    void invoke("agent_workspace_rpc", { method: "signal_flow_set_enabled", args: { flowId, enabled } })
      .then(() => onSignalFlowsChanged?.()).catch(e => setFlowFailure(String(e)));
  }, [onSignalFlowsChanged, signalFlows]);

  const deleteSignalFlowInWorkspace = useCallback((flowId: string) => {
    setFlowFailure("");
    void invoke("agent_workspace_rpc", { method: "signal_flow_delete", args: { flowId } })
      .then(() => onSignalFlowsChanged?.()).catch(e => setFlowFailure(String(e)));
  }, [onSignalFlowsChanged]);

  const handleFineTuneDraftInWorkspace = useCallback((draft: AutomationDraft) => {
    if (draft.kind === "signal_flow" && draft.signalFlow) {
      setEditingFlow(draft.signalFlow);
      setFlowEditorOpen(true);
      return;
    }
    onFineTuneAutomationDraft?.(draft);
  }, [onFineTuneAutomationDraft]);

  const stageSignalFlows = useMemo(() => {
    const allowedIds = new Set(
      filteredRules.filter((r) => r.kind === "signal_flow").map((r) => r.flow.id),
    );
    return signalFlows.filter((f) => allowedIds.has(f.id));
  }, [signalFlows, filteredRules]);

  const stageSchedules = useMemo(() => {
    const allowedIds = new Set(
      filteredRules.filter((r) => r.kind === "schedule").map((r) => r.schedule.id),
    );
    return schedules.filter((s) => allowedIds.has(s.id));
  }, [schedules, filteredRules]);

  const stageWatchers = useMemo(() => {
    const allowedIds = new Set(
      filteredRules.filter((r) => r.kind === "watcher").map((r) => r.watcher.id),
    );
    return watchers.filter((w) => allowedIds.has(w.id));
  }, [watchers, filteredRules]);

  const stageRepositoryWatchers = useMemo(() => {
    const allowedIds = new Set(
      filteredRules.filter((r) => r.kind === "github_watcher").map((r) => r.repositoryWatcher.id),
    );
    return repositoryWatchers.filter((gw) => allowedIds.has(gw.id));
  }, [repositoryWatchers, filteredRules]);

  const openUnifiedCreateModal = useCallback(() => {
    setEditingFlow(null);
    setFlowEditorOpen(true);
  }, []);

  const sidebarToggle = (
    <DeskListSidebarToggle
      open={rail.open}
      onToggle={rail.toggle}
      label={tr("自动化列表", "Automations list")}
    />
  );

  const renderRailRuleRow = (rule: UnifiedAutomationRule) => {
    const title = getUnifiedAutomationRuleTitle(rule);
    const subtitle = rule.kind === "signal_flow" && rule.flow.filter.packBinding?.pending
      ? tr("待配置本机来源", "Bind local source") : formatAutomationRuleRailSubtitle(rule);
    const isActive = viewMode === "tasks" && selectedRuleKey === rule.id;
    const runMeta = rule.kind === "signal_flow"
      ? (rule.flow.source.kind !== "connector_event" && rule.flow.source.kind !== "webhook"
        ? { label: tr("立即检测", "Check Now"), run: () => { void pollSignalFlowInWorkspace(rule.flow.id); } }
        : null)
      : rule.kind === "schedule"
        ? (onRunScheduleNow ? { label: tr("立即运行", "Run Now"), run: () => { void runScheduleInWorkspace(rule.schedule.id, { focusRule: true }); } } : null)
        : rule.kind === "watcher"
          ? (onScanWatcherNow ? { label: tr("立即扫描", "Scan Now"), run: () => { void scanWatcherInWorkspace(rule.watcher.id); } } : null)
          : (onPollRepositoryWatcherNow ? { label: tr("立即检查", "Check Now"), run: () => { void pollRepositoryWatcherInWorkspace(rule.repositoryWatcher.id); } } : null);
    const count = taskCountsByRule.get(rule.id) ?? 0;
    const activity = ruleActivityMap.get(rule.id);
    const activityDetail = formatProjectNavStatusSummary(activity);
    const linkedProjectId = getUnifiedAutomationRuleProjectId(rule);
    const linkedProjectName = linkedProjectId ? projectsById.get(linkedProjectId)?.name : undefined;
    const tooltipMeta = [
      activityDetail,
      subtitle,
      linkedProjectName ? tr("关联空间：{name}", "Linked Space: {name}", { name: linkedProjectName }) : "",
      !activityDetail && count > 0
        ? tr("{count} 条记录", count === 1 ? "{count} run" : "{count} runs", { count })
        : "",
    ].filter(Boolean).join(" · ");

    return (
      <DeskRailItem
        key={rule.id}
        icon={activity ? <MatterStatusGlyph kind={activity.iconKind} /> : <RuleKindGlyph kind={rule.kind} />}
        label={title}
        subtitle={subtitle}
        active={isActive}
        muted={!rule.enabled && !activity}
        ariaCurrent={isActive ? "page" : undefined}
        title={tooltipMeta ? `${title}（${tooltipMeta}）` : title}
        onClick={() => {
          setSelectedRuleKey(rule.id);
          setViewMode("tasks");
          closeMatterDetail();
        }}
        trailing={activity && activity.total > 0 ? (
          <span className="pp-rail-section-count">{activity.total}</span>
        ) : undefined}
        hoverActions={rule.enabled && runMeta ? (
          <Tooltip content={runMeta.label} placement="up" delay="slow" renderAnchor={(props) => (
            <button
              {...props}
              type="button"
              className="pp-rail-action-btn"
              aria-label={`${runMeta.label} ${title}`}
              onClick={(e) => {
                e.stopPropagation();
                runMeta.run();
              }}
            >
              <svg width="11.5" height="11.5" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <path d="M4.6 3.1a.6.6 0 0 1 .9-.5l7.4 4.9a.6.6 0 0 1 0 1l-7.4 4.9a.6.6 0 0 1-.9-.5V3.1Z" />
              </svg>
            </button>
          )} />
        ) : undefined}
      />
    );
  };

  const hasVisibleSidebarRules = filteredRules.length > 0;
  const allTasksOverviewActive = viewMode === "tasks" && !selectedRuleKey;

  return (
    <div className="pp-view-shell">
      {!detailMatterId && (
        <DeskHeader
          leading={sidebarToggle}
          title={
            viewMode === "config"
              ? tr("自动化配置", "Automation Settings")
              : focusedRuleTitle ?? tr("自动化", "Automations")
          }
          actions={(
            <div className="pp-header-action-group">
              <SegmentedCapsule aria-label={tr("自动化视图模式", "Automation view mode")}>
                <Button
                  variant="capsule"
                  aria-pressed={viewMode === "tasks"}
                  onClick={() => {
                    setViewMode("tasks");
                    closeMatterDetail();
                  }}
                >
                  {tr("运行任务", "Task Runs")}
                </Button>
                <Button
                  variant="capsule"
                  aria-pressed={viewMode === "config"}
                  onClick={() => {
                    setViewMode("config");
                    closeMatterDetail();
                  }}
                >
                  {tr("规则配置", "Rules")}
                </Button>
              </SegmentedCapsule>
              {onDiscover && (
                <Button variant="text" size="small" onClick={onDiscover}>{tr("去广场发现", "Discover")}</Button>
              )}
              <Button variant="glass" onClick={openUnifiedCreateModal}>{tr("+ 新建", "+ New")}</Button>
            </div>
          )}
        />
      )}

      <div ref={layoutRef} className="pp-tasks-split-layout">
        <DeskListSidebar
          open={rail.open}
          width={paneLayout.leftWidth}
          minWidth={210}
          maxWidth={paneLayout.maxLeft}
          resizing={rail.resizing}
          onResizeWidth={rail.setWidth}
          onResetWidth={rail.resetWidth}
          onResizingChange={rail.setResizing}
          onRequestClose={() => rail.setOpen(false)}
          ariaLabel={tr("自动化规则列表", "Automation rules list")}
          header={(
            <div className="pp-task-rail-header">
              <div className="pp-task-rail-search-row">
                <label className="pp-chat-search">
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                    <circle cx="7.2" cy="7.2" r="4.6" />
                    <path d="m10.7 10.7 2.8 2.8" />
                  </svg>
                  <input
                    type="text"
                    value={searchQuery}
                    aria-label={tr("搜索自动化规则或任务", "Search automation rules or tasks")}
                    placeholder={tr("搜索规则或任务…", "Search rules or tasks…")}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                  {searchQuery && (
                    <Tooltip content={tr("清空搜索", "Clear search")} placement="down" renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="pp-chat-search-clear"
                        aria-label={tr("清空搜索", "Clear search")}
                        onClick={() => setSearchQuery("")}
                      >
                        ×
                      </button>
                    )} />
                  )}
                </label>

                <Tooltip content={tr("新建自动化", "New Automation")} placement="down" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pp-task-rail-filter-trigger pp-task-rail-create-btn"
                    aria-label={tr("新建自动化", "New Automation")}
                    onClick={openUnifiedCreateModal}
                  >
                    <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" aria-hidden="true">
                      <path d="M8 3.2v9.6M3.2 8h9.6" />
                    </svg>
                  </button>
                )} />
              </div>
            </div>
          )}
        >
          <div className="pp-rail-group">
            <DeskRailItem
              icon={(
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12.6 8A4.6 4.6 0 1 1 11.2 4.7L12.8 6.2" />
                  <path d="M12.8 3.2v3h-3" />
                </svg>
              )}
              label={tr("全部自动任务", "All Automated Tasks")}
              active={allTasksOverviewActive}
              ariaCurrent={allTasksOverviewActive ? "page" : undefined}
              trailing={(
                <>
                  {runningAutomationCount > 0 && (
                    <span
                      className="pp-nav-live-dot"
                      data-status="running"
                      title={tr("{count} 项运行中", "{count} running", { count: runningAutomationCount })}
                      aria-label={tr("{count} 项运行中", "{count} running", { count: runningAutomationCount })}
                    />
                  )}
                  {mergedAutomationMatters.length > 0 && (
                    <span className="pp-rail-section-count">
                      {mergedAutomationMatters.length}
                    </span>
                  )}
                </>
              )}
              onClick={() => {
                setSelectedRuleKey(null);
                setViewMode("tasks");
                closeMatterDetail();
              }}
            />
          </div>

          {hasVisibleSidebarRules ? (
            <div className="pp-rail-group" data-separated="true">
              <DeskRailSectionHeader
                title={tr("自动化规则", "Automation Rules")}
                count={filteredRules.length}
              />
              <div className="pp-rail-list">
                {filteredRules.map(renderRailRuleRow)}
              </div>
            </div>
          ) : normalizedQuery ? (
            <div className="pp-task-rail-empty">
              <span>{tr("没有匹配的规则", "No matching rules")}</span>
              <button
                type="button"
                className="pp-text-link"
                onClick={() => setSearchQuery("")}
              >
                {tr("清空搜索", "Clear search")}
              </button>
            </div>
          ) : (
            <div className="pp-task-rail-empty">
              <span>{tr("还没有自动化规则", "No automation rules yet")}</span>
              <button
                type="button"
                className="pp-text-link"
                onClick={() => {
                  setViewMode("config");
                  closeMatterDetail();
                }}
              >
                {tr("去配置规则", "Configure Rules")}
              </button>
            </div>
          )}
        </DeskListSidebar>

        <section
          className="pp-tasks-md-stage"
          aria-label={detailMatterId
            ? tr("自动化任务详情", "Automation task details")
            : (viewMode === "config" ? tr("自动化配置", "Automation settings") : tr("自动化运行任务", "Automated task runs"))}
        >
          {detailMatterId && renderMatterDetail ? (() => {
            const backLabel = focusedRuleTitle ?? tr("自动化", "Automations");
            const detailIndex = triggeredMatters.findIndex((m) => m.task.id === detailMatterId);
            const prevMatter = detailIndex > 0 ? triggeredMatters[detailIndex - 1] : undefined;
            const nextMatter = detailIndex >= 0 && detailIndex < triggeredMatters.length - 1
              ? triggeredMatters[detailIndex + 1]
              : undefined;
            const automationDetailLeading = (
              <div className="pp-auto-detail-leading">
                {sidebarToggle}
                <Tooltip content={tr("返回「{label}」任务列表 (Esc)", 'Back to "{label}" task list (Esc)', { label: backLabel })} placement="down" delay="slow" renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="pp-auto-back-btn"
                    onClick={closeMatterDetail}
                  >
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M9.8 3.6 5.4 8l4.4 4.4" />
                    </svg>
                    <span className="pp-auto-back-label">{backLabel}</span>
                  </button>
                )} />
                {detailIndex >= 0 && triggeredMatters.length > 1 && (
                  <div className="pp-queue-stepper" aria-label={tr("自动化运行记录切换", "Switch between automation runs")}>
                    <button
                      type="button"
                      className="pp-queue-stepper-btn"
                      disabled={!prevMatter}
                      title={tr("较新一次运行", "Newer run")}
                      aria-label={tr("较新一次运行", "Newer run")}
                      onClick={() => { if (prevMatter) openMatterDetail(prevMatter.task.id); }}
                    >
                      ↑
                    </button>
                    <span className="pp-queue-stepper-count pp-mono">
                      {detailIndex + 1}/{triggeredMatters.length}
                    </span>
                    <button
                      type="button"
                      className="pp-queue-stepper-btn"
                      disabled={!nextMatter}
                      title={tr("较早一次运行", "Older run")}
                      aria-label={tr("较早一次运行", "Older run")}
                      onClick={() => { if (nextMatter) openMatterDetail(nextMatter.task.id); }}
                    >
                      ↓
                    </button>
                  </div>
                )}
              </div>
            );
            const selected = automationMattersById.get(detailMatterId);
            const rule = selected?.task.scheduleId ? schedules.find(item => item.id === selected.task.scheduleId) : undefined;
            return <>
              {selected?.automationDelivery && <AutomationDeliveryStatus key={detailMatterId} detail
                {...deliveryControls} receipt={selected.automationDelivery}
                onEdit={rule && onEditSchedule ? () => onEditSchedule(rule) : undefined} />}
              {renderMatterDetail(detailMatterId, {
              sidebarToggle: automationDetailLeading,
              fallbackMatter: automationMattersById.get(detailMatterId),
              onBack: closeMatterDetail,
            })}</>;
          })() : (
            <AutomationCenterView
              orgId={orgId}
              deliveryControls={deliveryControls}
              viewMode={viewMode}
              onViewModeChange={(mode) => {
                setViewMode(mode);
                closeMatterDetail();
              }}
              selectedRuleKey={focusedRule?.id ?? null}
              onSelectRuleKey={(ruleKey) => {
                setSelectedRuleKey(ruleKey);
                closeMatterDetail();
              }}
              triggeredMatters={triggeredMatters}
              allScopedAutomationMatters={allScopedAutomationMatters}
              taskHistory={focusedRule ? ruleHistory.controls : scopeHistory.controls}
              schedules={stageSchedules}
              watchers={stageWatchers}
              repositoryWatchers={stageRepositoryWatchers}
              signalFlows={stageSignalFlows}
              agentsById={agentsById}
              projectsById={projectsById}
              mattersById={automationMattersById}
              connectorsByBindingId={connectorsByBindingId}
              endpointsById={endpointsById}
              activeChannelId={activeChannelId}
              searchQuery={searchQuery}
              onClearSearch={() => setSearchQuery("")}
              onToggleSchedule={onToggleSchedule}
              onShareSchedule={onShareSchedule}
              onDeleteSchedule={onDeleteSchedule}
              onEditSchedule={onEditSchedule}
              onRunScheduleNow={onRunScheduleNow ? (scheduleId) => runScheduleInWorkspace(scheduleId) : undefined}
              onToggleWatcher={onToggleWatcher}
              onDeleteWatcher={onDeleteWatcher}
              onEditWatcher={onEditWatcher}
              onScanWatcherNow={onScanWatcherNow ? (watcherId) => scanWatcherInWorkspace(watcherId) : undefined}
              onToggleRepositoryWatcher={onToggleRepositoryWatcher}
              onDeleteRepositoryWatcher={onDeleteRepositoryWatcher}
              onEditRepositoryWatcher={onEditRepositoryWatcher}
              onPollRepositoryWatcherNow={onPollRepositoryWatcherNow ? (watcherId) => pollRepositoryWatcherInWorkspace(watcherId) : undefined}
              onToggleSignalFlow={toggleSignalFlowInWorkspace}
              onDeleteSignalFlow={deleteSignalFlowInWorkspace}
              onEditSignalFlow={(flow) => {
                setEditingFlow(flow);
                setFlowEditorOpen(true);
              }}
              onPollSignalFlowNow={pollSignalFlowInWorkspace}
              onOpenAutomationMatter={openMatterDetail}
              onCompleteMatters={onCompleteMatters}
              onAutomationApplied={onAutomationApplied}
              onFineTuneAutomationDraft={handleFineTuneDraftInWorkspace}
            />
          )}
        </section>
      </div>
      {flowFailure && <Modal open title={tr("自动化操作失败", "Automation failed")}
        onCancel={() => setFlowFailure("")}><p role="alert">{flowFailure}</p></Modal>}
      {pluginBinding ? (
        <Modal open={flowEditorOpen} className="pp-org-modal pp-auto-form-modal"
          title={editingFlow?.title || tr("管理插件订阅", "Manage plugin subscription")}
          onCancel={() => {
            setFlowEditorOpen(false);
            setEditingFlow(null);
            void Promise.resolve(onSignalFlowsChanged?.()).catch(e => setFlowFailure(String(e)));
          }}>
          <CapabilityPanel grantsOnly agentId={pluginBinding.agentId}
            agentName={agentNamesById.get(pluginBinding.agentId) ?? pluginBinding.agentId}
            flowBinding={pluginBinding} />
        </Modal>
      ) : <SignalFlowEditorModal
        open={flowEditorOpen}
        initialMode={editingFlow ? "manual" : "ai"}
        initialFlow={editingFlow}
        onSetupSource={onSetupSource}
        orgId={orgId}
        activeChannelId={activeChannelId}
        projects={projects}
        agents={agents}
        endpoints={endpoints}
        providers={providers}
        onOpenRuntimeSettings={onOpenRuntimeSettings}
        tools={tools}
        onClose={() => {
          setFlowEditorOpen(false);
          setEditingFlow(null);
        }}
        onSaved={async () => {
          await Promise.resolve(onSignalFlowsChanged?.());
          setFetchNonce((n) => n + 1);
        }}
        onAutomationApplied={async (res) => {
          await Promise.resolve(onAutomationApplied?.(res));
          await Promise.resolve(onSignalFlowsChanged?.());
          setFetchNonce((n) => n + 1);
        }}
        onFineTuneExternalDraft={(draft) => {
          onFineTuneAutomationDraft?.(draft);
        }}
        onSwitchToSchedule={() => onCreateSchedule()}
        onOpenMatter={(matterId) => onOpenMatterXray(matterId)}
      />}
    </div>
  );
}
