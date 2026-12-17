import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  AgentProfile,
  BackgroundTask,
  FolderWatcher,
  GitHubWatcher,
  MatterSummary,
  PlatformEndpoint,
  SignalFlowRule,
  SignalFlowRuleInput,
  TaskProject,
  TaskSchedule,
  ToolRegistryRecord,
} from "../../packages/agent/protocol.ts";
import type { AutomationDraft } from "../../packages/agent/automation-draft.ts";
import type { PartnerConnectorRecord } from "../../packages/agent/connectors/types.ts";
import { Button, Menu, SegmentedCapsule, Tooltip } from "../../packages/ui/index.js";
import { resolveMatterInteractionState } from "../shared/matter-disposition";
import { AutomationCenterView } from "./AutomationCenterView";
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
  parseAutomationRuleKey,
  partitionAutomationRulesForSidebar,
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
import { solveSplitPaneWidths, useContainerWidth } from "./pane-layout";

export interface AutomationsLaunchRequest {
  ruleKey?: string | null;
  viewMode?: AutomationStageViewMode;
  nonce: number;
}

export interface AutomationsWorkspaceViewProps {
  orgId?: string | null;
  matters: readonly MatterSummary[];
  agents: readonly AgentProfile[];
  projects: readonly TaskProject[];
  schedules: readonly TaskSchedule[];
  watchers: readonly FolderWatcher[];
  githubWatchers?: readonly GitHubWatcher[];
  signalFlows?: readonly SignalFlowRule[];
  tools?: readonly ToolRegistryRecord[];
  connectors?: readonly PartnerConnectorRecord[];
  endpoints?: readonly PlatformEndpoint[];
  activeChannelId?: string;
  revealListSeq?: number;
  launchRequest?: AutomationsLaunchRequest | null;
  onConsumeLaunchRequest?: () => void;
  selectedMatterId?: string | null;
  onSelectMatter?: (matterId: string | null) => void;
  onOpenMatterXray: (matterId: string) => void;
  renderMatterDetail?: (
    matterId: string,
    opts: {
      sidebarToggle?: ReactNode;
      headerActions?: ReactNode;
      fallbackMatter?: MatterSummary;
      onBack?: () => void;
    },
  ) => ReactNode;
  onCreateSchedule: (projectId?: string) => void;
  onEditSchedule?: (schedule: TaskSchedule) => void;
  onRunScheduleNow?: (
    scheduleId: string,
    opts?: { skipNavigate?: boolean },
  ) => Promise<BackgroundTask | void> | void;
  onToggleSchedule: (scheduleId: string, enabled: boolean) => void;
  onDeleteSchedule: (scheduleId: string) => void;
  onCreateWatcher?: (projectId?: string) => void;
  onEditWatcher?: (watcher: FolderWatcher) => void;
  onToggleWatcher?: (watcherId: string, enabled: boolean) => void;
  onDeleteWatcher?: (watcherId: string) => void;
  onScanWatcherNow?: (watcherId: string) => Promise<void> | void;
  onCreateGitHubWatcher?: (projectId?: string) => void;
  onEditGitHubWatcher?: (watcher: GitHubWatcher) => void;
  onToggleGitHubWatcher?: (watcherId: string, enabled: boolean) => void;
  onDeleteGitHubWatcher?: (watcherId: string) => void;
  onPollGitHubWatcherNow?: (watcherId: string) => Promise<void> | void;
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
  agents,
  projects,
  schedules,
  watchers,
  githubWatchers = [],
  signalFlows = [],
  tools = [],
  connectors = [],
  endpoints = [],
  activeChannelId,
  revealListSeq = 0,
  launchRequest,
  onConsumeLaunchRequest,
  selectedMatterId = null,
  onSelectMatter,
  onOpenMatterXray,
  renderMatterDetail,
  onCreateSchedule,
  onEditSchedule,
  onRunScheduleNow,
  onToggleSchedule,
  onDeleteSchedule,
  onCreateWatcher,
  onEditWatcher,
  onToggleWatcher,
  onDeleteWatcher,
  onScanWatcherNow,
  onCreateGitHubWatcher,
  onEditGitHubWatcher,
  onToggleGitHubWatcher,
  onDeleteGitHubWatcher,
  onPollGitHubWatcherNow,
  onSignalFlowsChanged,
  onAutomationApplied,
  onFineTuneAutomationDraft,
}: AutomationsWorkspaceViewProps) {
  const totalRuleCount = schedules.length + watchers.length + githubWatchers.length + signalFlows.length;
  const [flowEditorOpen, setFlowEditorOpen] = useState(false);
  const [editingFlow, setEditingFlow] = useState<SignalFlowRule | SignalFlowRuleInput | null>(null);
  const [viewMode, setViewMode] = useState<AutomationStageViewMode>(() => (
    launchRequest?.viewMode
    ?? (launchRequest?.ruleKey ? "tasks" : resolveInitialAutomationStageView(totalRuleCount))
  ));
  const [selectedRuleKey, setSelectedRuleKey] = useState<string | null>(() => launchRequest?.ruleKey ?? null);
  const [detailMatterId, setDetailMatterId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [collapsedProjectIds, setCollapsedProjectIds] = useState<string[]>([]);
  const [headerCreateMenuOpen, setHeaderCreateMenuOpen] = useState(false);
  const [railCreateMenuOpen, setRailCreateMenuOpen] = useState(false);
  const [fetchedScopeMatters, setFetchedScopeMatters] = useState<MatterSummary[]>([]);
  const [fetchedRuleMatters, setFetchedRuleMatters] = useState<MatterSummary[]>([]);
  const [loadingMatters, setLoadingMatters] = useState(false);
  const [fetchNonce, setFetchNonce] = useState(0);

  const rail = useDeskListSidebar({
    openStorageKey: "keyline.paperclip.automationRailOpen",
    defaultWidth: 256,
  });
  const prevRevealSeqRef = useRef(revealListSeq);
  useEffect(() => {
    if (revealListSeq !== prevRevealSeqRef.current) {
      prevRevealSeqRef.current = revealListSeq;
      rail.setOpen(true);
    }
  }, [revealListSeq, rail]);

  const lastLaunchNonceRef = useRef<number | null>(launchRequest?.nonce ?? null);
  useEffect(() => {
    if (!launchRequest) return;
    if (launchRequest.nonce === lastLaunchNonceRef.current) return;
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
  }, [launchRequest, totalRuleCount, onSelectMatter, onConsumeLaunchRequest]);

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
  const archivedProjectIds = useMemo(
    () => new Set(projects.filter((p) => p.archived).map((p) => p.id)),
    [projects],
  );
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
    () => sortUnifiedAutomationRules(schedules, watchers, githubWatchers, signalFlows),
    [schedules, watchers, githubWatchers, signalFlows],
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
  const sidebarPartition = useMemo(
    () => partitionAutomationRulesForSidebar({
      rules: filteredRules,
      projects,
      includeArchivedDisabled: Boolean(normalizedQuery),
    }),
    [filteredRules, projects, normalizedQuery],
  );

  const focusedRule = useMemo(
    () => (selectedRuleKey ? allUnifiedRules.find((r) => r.id === selectedRuleKey) ?? null : null),
    [selectedRuleKey, allUnifiedRules],
  );
  const focusedRuleTitle = focusedRule ? getUnifiedAutomationRuleTitle(focusedRule) : null;
  const focusedRuleProject = useMemo(() => {
    if (!focusedRule) return undefined;
    const pid = getUnifiedAutomationRuleProjectId(focusedRule);
    return pid ? projectsById.get(pid) : undefined;
  }, [focusedRule, projectsById]);

  useEffect(() => {
    if (selectedRuleKey && !focusedRule) {
      setSelectedRuleKey(null);
      setDetailMatterId(null);
    }
  }, [selectedRuleKey, focusedRule]);

  const prevOrgIdRef = useRef<string | null>(orgId);
  useEffect(() => {
    if (prevOrgIdRef.current === orgId) return;
    prevOrgIdRef.current = orgId;
    setSelectedRuleKey(null);
    setDetailMatterId(null);
    setSearchQuery("");
    setViewMode(resolveInitialAutomationStageView(totalRuleCount));
  }, [orgId, totalRuleCount]);

  useEffect(() => {
    let cancelled = false;
    const parsedRule = parseAutomationRuleKey(selectedRuleKey);
    setLoadingMatters(true);
    const scopeReq = invoke<MatterSummary[]>("agent_workspace_rpc", {
      method: "automation_tasks_list",
      args: { ...(orgId ? { orgId } : {}), limit: 120 },
    }).catch(() => [] as MatterSummary[]);
    const ruleReq = parsedRule
      ? invoke<MatterSummary[]>("agent_workspace_rpc", {
          method: "automation_tasks_list",
          args: {
            ...(orgId ? { orgId } : {}),
            ruleKind: parsedRule.kind,
            ruleId: parsedRule.ruleId,
            limit: 80,
          },
        }).catch(() => [] as MatterSummary[])
      : Promise.resolve([] as MatterSummary[]);

    void Promise.all([scopeReq, ruleReq]).then(([scopeItems, ruleItems]) => {
      if (cancelled) return;
      setFetchedScopeMatters(Array.isArray(scopeItems) ? scopeItems : []);
      setFetchedRuleMatters(Array.isArray(ruleItems) ? ruleItems : []);
      setLoadingMatters(false);
    });

    return () => {
      cancelled = true;
    };
  }, [orgId, selectedRuleKey, fetchNonce, matters.length]);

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
      [...fetchedScopeMatters, ...fetchedRuleMatters],
    ),
    [matters, fetchedScopeMatters, fetchedRuleMatters],
  );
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
      if (!map.has(m.task.id)) map.set(m.task.id, m);
    }
    return map;
  }, [mattersById, mergedAutomationMatters]);
  const taskCountsByRule = useMemo(
    () => countAutomationMattersByRule(mergedAutomationMatters),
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

  const pollGitHubWatcherInWorkspace = useCallback(async (watcherId: string) => {
    if (!onPollGitHubWatcherNow) return;
    await Promise.resolve(onPollGitHubWatcherNow(watcherId));
    setFetchNonce((n) => n + 1);
  }, [onPollGitHubWatcherNow]);

  const pollSignalFlowInWorkspace = useCallback(async (flowId: string) => {
    await invoke("agent_workspace_rpc", { method: "signal_flow_poll_now", args: { flowId } });
    await Promise.resolve(onSignalFlowsChanged?.());
    setFetchNonce((n) => n + 1);
  }, [onSignalFlowsChanged]);

  const toggleSignalFlowInWorkspace = useCallback((flowId: string, enabled: boolean) => {
    void invoke("agent_workspace_rpc", { method: "signal_flow_set_enabled", args: { flowId, enabled } })
      .then(() => onSignalFlowsChanged?.());
  }, [onSignalFlowsChanged]);

  const deleteSignalFlowInWorkspace = useCallback((flowId: string) => {
    void invoke("agent_workspace_rpc", { method: "signal_flow_delete", args: { flowId } })
      .then(() => onSignalFlowsChanged?.());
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
    return signalFlows.filter((f) => {
      if (!allowedIds.has(f.id)) return false;
      if (!normalizedQuery && f.projectId && archivedProjectIds.has(f.projectId) && !f.enabled) return false;
      return true;
    });
  }, [signalFlows, filteredRules, normalizedQuery, archivedProjectIds]);

  const stageSchedules = useMemo(() => {
    const allowedIds = new Set(
      filteredRules.filter((r) => r.kind === "schedule").map((r) => r.schedule.id),
    );
    return schedules.filter((s) => {
      if (!allowedIds.has(s.id)) return false;
      if (!normalizedQuery && s.projectId && archivedProjectIds.has(s.projectId) && !s.enabled) return false;
      return true;
    });
  }, [schedules, filteredRules, normalizedQuery, archivedProjectIds]);

  const stageWatchers = useMemo(() => {
    const allowedIds = new Set(
      filteredRules.filter((r) => r.kind === "watcher").map((r) => r.watcher.id),
    );
    return watchers.filter((w) => {
      if (!allowedIds.has(w.id)) return false;
      if (!normalizedQuery && w.projectId && archivedProjectIds.has(w.projectId) && !w.enabled) return false;
      return true;
    });
  }, [watchers, filteredRules, normalizedQuery, archivedProjectIds]);

  const stageGitHubWatchers = useMemo(() => {
    const allowedIds = new Set(
      filteredRules.filter((r) => r.kind === "github_watcher").map((r) => r.githubWatcher.id),
    );
    return githubWatchers.filter((gw) => {
      if (!allowedIds.has(gw.id)) return false;
      if (!normalizedQuery && gw.projectId && archivedProjectIds.has(gw.projectId) && !gw.enabled) return false;
      return true;
    });
  }, [githubWatchers, filteredRules, normalizedQuery, archivedProjectIds]);

  const createMenuGroups = useMemo(() => [{
    actions: [
      {
        title: "可组合连线流（飞书表格 / 群消息 / 微工具 / Webhook）",
        onSelect: () => {
          setEditingFlow(null);
          setFlowEditorOpen(true);
        },
      },
      {
        title: "定时执行",
        onSelect: () => onCreateSchedule(undefined),
      },
      ...(onCreateWatcher ? [{
        title: "文件夹有新文件时",
        onSelect: () => onCreateWatcher(undefined),
      }] : []),
      ...(onCreateGitHubWatcher ? [{
        title: "GitHub 仓库有新 Issue / PR 时",
        onSelect: () => onCreateGitHubWatcher(undefined),
      }] : []),
    ],
  }], [onCreateSchedule, onCreateWatcher, onCreateGitHubWatcher]);

  const sidebarToggle = (
    <DeskListSidebarToggle
      open={rail.open}
      onToggle={rail.toggle}
      label="自动化列表"
    />
  );

  const renderRailRuleRow = (rule: UnifiedAutomationRule) => {
    const title = getUnifiedAutomationRuleTitle(rule);
    const subtitle = formatAutomationRuleRailSubtitle(rule);
    const isActive = viewMode === "tasks" && selectedRuleKey === rule.id;
    const runMeta = rule.kind === "signal_flow"
      ? (rule.flow.source.kind !== "connector_event" && rule.flow.source.kind !== "webhook"
        ? { label: "立即检测", run: () => { void pollSignalFlowInWorkspace(rule.flow.id); } }
        : null)
      : rule.kind === "schedule"
        ? (onRunScheduleNow ? { label: "立即运行", run: () => { void runScheduleInWorkspace(rule.schedule.id, { focusRule: true }); } } : null)
        : rule.kind === "watcher"
          ? (onScanWatcherNow ? { label: "立即扫描", run: () => { void scanWatcherInWorkspace(rule.watcher.id); } } : null)
          : (onPollGitHubWatcherNow ? { label: "立即检查", run: () => { void pollGitHubWatcherInWorkspace(rule.githubWatcher.id); } } : null);
    const count = taskCountsByRule.get(rule.id) ?? 0;

    return (
      <DeskRailItem
        key={rule.id}
        icon={<RuleKindGlyph kind={rule.kind} />}
        label={title}
        subtitle={subtitle}
        active={isActive}
        muted={!rule.enabled}
        ariaCurrent={isActive ? "page" : undefined}
        title={`${title}（${subtitle}${count > 0 ? ` · ${count} 条记录` : ""}）`}
        onClick={() => {
          setSelectedRuleKey(rule.id);
          setViewMode("tasks");
          closeMatterDetail();
        }}
        trailing={(
          <span
            className="pp-task-rail-auto-dot"
            data-enabled={rule.enabled || undefined}
            aria-hidden="true"
          />
        )}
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

  const hasVisibleSidebarRules = sidebarPartition.globalRules.length > 0 || sidebarPartition.projectGroups.length > 0;
  const allTasksOverviewActive = viewMode === "tasks" && !selectedRuleKey;

  return (
    <div className="pp-view-shell">
      {!detailMatterId && (
        <DeskHeader
          leading={sidebarToggle}
          title={
            viewMode === "config"
              ? "自动化配置"
              : focusedRuleTitle ?? "自动化"
          }
          badge={
            viewMode === "tasks" && focusedRuleTitle && focusedRuleProject ? (
              <span className="pp-phase-pill">
                <span className="pp-project-dot-xs" style={{ background: focusedRuleProject.color }} aria-hidden="true" />
                <span>{focusedRuleProject.name}</span>
              </span>
            ) : undefined
          }
          actions={(
            <div className="pp-header-action-group">
              <SegmentedCapsule aria-label="自动化视图模式">
                <Button
                  variant="capsule"
                  aria-pressed={viewMode === "tasks"}
                  onClick={() => {
                    setViewMode("tasks");
                    closeMatterDetail();
                  }}
                >
                  运行任务
                </Button>
                <Button
                  variant="capsule"
                  aria-pressed={viewMode === "config"}
                  onClick={() => {
                    setViewMode("config");
                    closeMatterDetail();
                  }}
                >
                  规则配置
                </Button>
              </SegmentedCapsule>
              {(onCreateWatcher || onCreateGitHubWatcher) ? (
                <Menu
                  open={headerCreateMenuOpen}
                  onOpenChange={setHeaderCreateMenuOpen}
                  label="新建自动化规则"
                  placement="down"
                  align="end"
                  contentClassName="pp-auto-create-menu"
                  groups={createMenuGroups}
                  renderAnchor={(props) => (
                    <Button {...props} variant="glass">+ 新建</Button>
                  )}
                />
              ) : (
                <Button variant="glass" onClick={() => onCreateSchedule(undefined)}>+ 新建</Button>
              )}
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
          ariaLabel="自动化规则列表"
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
                    aria-label="搜索自动化规则或任务"
                    placeholder="搜索规则或任务…"
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                  {searchQuery && (
                    <Tooltip content="清空搜索" placement="down" renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="pp-chat-search-clear"
                        aria-label="清空搜索"
                        onClick={() => setSearchQuery("")}
                      >
                        ×
                      </button>
                    )} />
                  )}
                </label>

                {(onCreateWatcher || onCreateGitHubWatcher) ? (
                  <Menu
                    open={railCreateMenuOpen}
                    onOpenChange={setRailCreateMenuOpen}
                    label="新建自动化规则"
                    placement="down"
                    align="end"
                    contentClassName="pp-auto-create-menu"
                    groups={createMenuGroups}
                    renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="pp-task-rail-filter-trigger pp-task-rail-create-btn"
                        title="新建自动化规则"
                        aria-label="新建自动化规则"
                      >
                        <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" aria-hidden="true">
                          <path d="M8 3.2v9.6M3.2 8h9.6" />
                        </svg>
                      </button>
                    )}
                  />
                ) : (
                  <Tooltip content="新建定时任务" placement="down" renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="pp-task-rail-filter-trigger pp-task-rail-create-btn"
                      aria-label="新建定时任务"
                      onClick={() => onCreateSchedule(undefined)}
                    >
                      <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" aria-hidden="true">
                        <path d="M8 3.2v9.6M3.2 8h9.6" />
                      </svg>
                    </button>
                  )} />
                )}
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
              label="全部自动任务"
              active={allTasksOverviewActive}
              ariaCurrent={allTasksOverviewActive ? "page" : undefined}
              trailing={(
                <>
                  {runningAutomationCount > 0 && (
                    <span
                      className="pp-nav-live-dot"
                      data-status="running"
                      title={`${runningAutomationCount} 项运行中`}
                      aria-label={`${runningAutomationCount} 项运行中`}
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
            <>
              {sidebarPartition.globalRules.length > 0 && (
                <div className="pp-rail-group" data-separated="true">
                  <DeskRailSectionHeader
                    title="全局规则"
                    count={sidebarPartition.globalRules.length}
                  />
                  <div className="pp-rail-list">
                    {sidebarPartition.globalRules.map(renderRailRuleRow)}
                  </div>
                </div>
              )}

              {sidebarPartition.projectGroups.map(({ project, rules }, idx) => {
                const isSearching = Boolean(normalizedQuery);
                const expanded = isSearching || !collapsedProjectIds.includes(project.id);
                const hasActiveChild = viewMode === "tasks"
                  && rules.some((r) => r.id === selectedRuleKey);
                const separated = idx === 0 && sidebarPartition.globalRules.length === 0;
                return (
                  <div
                    key={project.id}
                    className="pp-rail-group"
                    data-separated={separated || undefined}
                  >
                    <DeskRailSectionHeader
                      title={project.name}
                      count={rules.length}
                      collapsible
                      expanded={expanded}
                      hasActiveChild={hasActiveChild}
                      leading={(
                        <span
                          className="pp-project-dot-xs"
                          style={{ background: project.color }}
                          aria-hidden="true"
                        />
                      )}
                      onToggle={() => {
                        setCollapsedProjectIds((prev) => (
                          prev.includes(project.id)
                            ? prev.filter((id) => id !== project.id)
                            : [...prev, project.id]
                        ));
                      }}
                    />
                    {expanded && (
                      <div className="pp-rail-list">
                        {rules.map(renderRailRuleRow)}
                      </div>
                    )}
                  </div>
                );
              })}
            </>
          ) : normalizedQuery ? (
            <div className="pp-task-rail-empty">
              <span>没有匹配的规则</span>
              <button
                type="button"
                className="pp-text-link"
                onClick={() => setSearchQuery("")}
              >
                清空搜索
              </button>
            </div>
          ) : (
            <div className="pp-task-rail-empty">
              <span>还没有自动化规则</span>
              <button
                type="button"
                className="pp-text-link"
                onClick={() => {
                  setViewMode("config");
                  closeMatterDetail();
                }}
              >
                去配置规则
              </button>
            </div>
          )}
        </DeskListSidebar>

        <section
          className="pp-tasks-md-stage"
          aria-label={detailMatterId ? "自动化任务详情" : (viewMode === "config" ? "自动化配置" : "自动化运行任务")}
        >
          {detailMatterId && renderMatterDetail ? (() => {
            const backLabel = focusedRuleTitle ?? "自动化";
            const detailIndex = triggeredMatters.findIndex((m) => m.task.id === detailMatterId);
            const prevMatter = detailIndex > 0 ? triggeredMatters[detailIndex - 1] : undefined;
            const nextMatter = detailIndex >= 0 && detailIndex < triggeredMatters.length - 1
              ? triggeredMatters[detailIndex + 1]
              : undefined;
            const automationDetailLeading = (
              <div className="pp-auto-detail-leading">
                {sidebarToggle}
                <Tooltip content={`返回「${backLabel}」任务列表 (Esc)`} placement="down" delay="slow" renderAnchor={(props) => (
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
                  <div className="pp-queue-stepper" aria-label="自动化运行记录切换">
                    <button
                      type="button"
                      className="pp-queue-stepper-btn"
                      disabled={!prevMatter}
                      title="较新一次运行"
                      aria-label="较新一次运行"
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
                      title="较早一次运行"
                      aria-label="较早一次运行"
                      onClick={() => { if (nextMatter) openMatterDetail(nextMatter.task.id); }}
                    >
                      ↓
                    </button>
                  </div>
                )}
              </div>
            );
            return renderMatterDetail(detailMatterId, {
              sidebarToggle: automationDetailLeading,
              fallbackMatter: automationMattersById.get(detailMatterId),
              onBack: closeMatterDetail,
            });
          })() : (
            <AutomationCenterView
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
              hideRuleFilterBar
              triggeredMatters={triggeredMatters}
              allScopedAutomationMatters={allScopedAutomationMatters}
              loadingTriggeredMatters={loadingMatters}
              schedules={stageSchedules}
              watchers={stageWatchers}
              githubWatchers={stageGitHubWatchers}
              signalFlows={stageSignalFlows}
              agentsById={agentsById}
              projectsById={projectsById}
              mattersById={automationMattersById}
              connectorsByBindingId={connectorsByBindingId}
              endpointsById={endpointsById}
              effectiveProjectFilter="all"
              activeChannelId={activeChannelId}
              searchQuery={searchQuery}
              onClearSearch={() => setSearchQuery("")}
              onClearAgentFilter={() => {}}
              onToggleSchedule={onToggleSchedule}
              onDeleteSchedule={onDeleteSchedule}
              onEditSchedule={onEditSchedule}
              onRunScheduleNow={onRunScheduleNow ? (scheduleId) => runScheduleInWorkspace(scheduleId) : undefined}
              onToggleWatcher={onToggleWatcher}
              onDeleteWatcher={onDeleteWatcher}
              onEditWatcher={onEditWatcher}
              onScanWatcherNow={onScanWatcherNow ? (watcherId) => scanWatcherInWorkspace(watcherId) : undefined}
              onToggleGitHubWatcher={onToggleGitHubWatcher}
              onDeleteGitHubWatcher={onDeleteGitHubWatcher}
              onEditGitHubWatcher={onEditGitHubWatcher}
              onPollGitHubWatcherNow={onPollGitHubWatcherNow ? (watcherId) => pollGitHubWatcherInWorkspace(watcherId) : undefined}
              onToggleSignalFlow={toggleSignalFlowInWorkspace}
              onDeleteSignalFlow={deleteSignalFlowInWorkspace}
              onEditSignalFlow={(flow) => {
                setEditingFlow(flow);
                setFlowEditorOpen(true);
              }}
              onPollSignalFlowNow={pollSignalFlowInWorkspace}
              onOpenAutomationMatter={openMatterDetail}
              onAutomationApplied={onAutomationApplied}
              onFineTuneAutomationDraft={handleFineTuneDraftInWorkspace}
            />
          )}
        </section>
      </div>
      <SignalFlowEditorModal
        open={flowEditorOpen}
        initialFlow={editingFlow}
        projects={projects}
        agents={agents}
        endpoints={endpoints}
        tools={tools}
        onClose={() => {
          setFlowEditorOpen(false);
          setEditingFlow(null);
        }}
        onSaved={async () => {
          await Promise.resolve(onSignalFlowsChanged?.());
          setFetchNonce((n) => n + 1);
        }}
      />
    </div>
  );
}
