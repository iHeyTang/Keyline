import { useMemo, useRef, useState } from "react";
import { Menu, Switch, type MenuGroup } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  FolderWatcher,
  GitHubWatcher,
  MatterPhase,
  PlatformEndpoint,
  ScheduleRunHistoryItem,
  TaskProject,
  TaskSchedule,
} from "../../packages/agent/protocol.ts";
import type { AutomationDraft } from "../../packages/agent/automation-draft.ts";
import { analyzeAutomationOptimizationInsights } from "../../packages/agent/automation-insights.ts";
import type { PartnerConnectorRecord } from "../../packages/agent/connectors/types.ts";
import { describeScheduleRule, formatNextRunLabel } from "../shared/schedule-helpers";
import { AutomationNLComposer } from "./AutomationNLComposer";
import { CapabilityBoundaryButton } from "../shared/CapabilityBoundaryButton";
import {
  buildAutomationStarterScenarios,
  formatGitHubReplyModeLabel,
  formatGitHubWatchEventsLabel,
  formatWatcherExtensionsLabel,
  formatWatcherFolderLabel,
  sortUnifiedAutomationRules,
} from "./automation-view-model";

const PHASE_STATUS_LABELS: Record<MatterPhase, { label: string; tone: "ready" | "busy" | "warn" | "error" | "muted" }> = {
  triaged: { label: "已立项", tone: "busy" },
  planning: { label: "规划中", tone: "busy" },
  running: { label: "推进中", tone: "busy" },
  recovering: { label: "排查中", tone: "busy" },
  needs_boss: { label: "待确认", tone: "warn" },
  finalizing: { label: "汇总中", tone: "busy" },
  completed: { label: "已完成", tone: "ready" },
  interrupted: { label: "已中断", tone: "warn" },
  cancelled: { label: "已终止", tone: "muted" },
};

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

export interface AutomationCenterViewProps {
  schedules: readonly TaskSchedule[];
  watchers: readonly FolderWatcher[];
  githubWatchers?: readonly GitHubWatcher[];
  agentsById: ReadonlyMap<string, AgentProfile>;
  projectsById: ReadonlyMap<string, TaskProject>;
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
  onOpenMatterXray: (matterId: string) => void;
  expandedScheduleId: string | null;
  scheduleHistoryMap: Record<string, ScheduleRunHistoryItem[]>;
  loadingHistoryId: string | null;
  onToggleScheduleHistory: (scheduleId: string) => void;
  onAutomationApplied?: (result: { kind: "schedule" | "watcher"; title: string }) => Promise<void> | void;
  onFineTuneAutomationDraft?: (draft: AutomationDraft) => void;
}

export function AutomationCenterView({
  schedules,
  watchers,
  githubWatchers = [],
  agentsById,
  projectsById,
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
  onOpenMatterXray,
  expandedScheduleId,
  scheduleHistoryMap,
  loadingHistoryId,
  onToggleScheduleHistory,
  onAutomationApplied,
  onFineTuneAutomationDraft,
}: AutomationCenterViewProps) {
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [runningScheduleId, setRunningScheduleId] = useState<string | null>(null);
  const [scanningWatcherId, setScanningWatcherId] = useState<string | null>(null);
  const [pollingGhId, setPollingGhId] = useState<string | null>(null);
  const [starterRequest, setStarterRequest] = useState<{ id: number; prompt: string } | null>(null);
  const requestSeqRef = useRef(0);

  const resolveNotifyLabel = (ref?: string): string | undefined => {
    if (!ref) return undefined;
    const byBinding = connectorsByBindingId.get(ref);
    if (byBinding) return byBinding.endpoint.label;
    return endpointsById?.get(ref)?.label;
  };

  const unifiedRules = useMemo(
    () => sortUnifiedAutomationRules(schedules, watchers, githubWatchers),
    [schedules, watchers, githubWatchers],
  );
  const enabledCount = useMemo(
    () => unifiedRules.filter((rule) => rule.enabled).length,
    [unifiedRules],
  );
  const starterScenarios = useMemo(
    () => buildAutomationStarterScenarios(selectedProject?.name),
    [selectedProject?.name],
  );
  const optimizationInsights = useMemo(
    () => analyzeAutomationOptimizationInsights({
      schedules,
      watchers,
      githubWatchers,
      historyByScheduleId: scheduleHistoryMap,
    }),
    [schedules, watchers, githubWatchers, scheduleHistoryMap],
  );
  const [insightsExpanded, setInsightsExpanded] = useState(false);

  const normalizedQuery = searchQuery.trim();
  const hasFilter = Boolean(normalizedQuery || activeFilterAgent);
  const showStarterCards = unifiedRules.length === 0 && !hasFilter;

  const triggerStarterScenario = (prompt: string) => {
    requestSeqRef.current += 1;
    setStarterRequest({ id: requestSeqRef.current, prompt });
  };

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
          <section className="pp-automation-section" aria-label="自动化规则">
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

                if (rule.kind === "schedule") {
                  const s = rule.schedule;
                  const target = s.targetAgentId ? agentsById.get(s.targetAgentId) : undefined;
                  const linkedNotifyLabel = resolveNotifyLabel(s.notifyConnectorBindingId);
                  const linkedProject = s.projectId ? projectsById.get(s.projectId) : undefined;
                  const historyOpen = expandedScheduleId === s.id;
                  const historyItems = scheduleHistoryMap[s.id] ?? [];
                  const isHistoryLoading = loadingHistoryId === s.id;
                  const isRunningNow = runningScheduleId === s.id;

                  const subParts = [
                    describeScheduleRule(s),
                    target ? target.name : "自动指派",
                    s.enabled && s.nextAt ? `下次 ${formatNextRunLabel(s.nextAt)}` : "已暂停",
                  ];

                  const menuGroups: MenuGroup[] = [
                    {
                      actions: [
                        ...(onRunScheduleNow
                          ? [{
                              title: isRunningNow ? "派发中…" : "立即试跑",
                              disabled: isRunningNow,
                              onSelect: () => {
                                setRunningScheduleId(s.id);
                                void Promise.resolve(onRunScheduleNow(s.id))
                                  .finally(() => setRunningScheduleId((curr) => (curr === s.id ? null : curr)));
                              },
                            }]
                          : []),
                        {
                          title: historyOpen ? "收起运行记录" : "查看运行记录",
                          onSelect: () => onToggleScheduleHistory(s.id),
                        },
                        ...(onEditSchedule
                          ? [{
                              title: "编辑",
                              onSelect: () => onEditSchedule(s),
                            }]
                          : []),
                      ],
                    },
                    {
                      actions: [
                        {
                          title: "删除",
                          destructive: true,
                          onSelect: () => onDeleteSchedule(s.id),
                        },
                      ],
                    },
                  ];

                  return (
                    <div key={rule.id} className="pp-schedule-row-group">
                      <div className="pp-list-row pp-auto-rule-row" data-paused={!s.enabled || undefined}>
                        <div className="pp-row-lead">
                          <span className="pp-auto-rule-icon" data-kind="schedule" data-active={s.enabled || undefined}>
                            <ClockGlyph />
                          </span>
                          <div className="pp-row-copy">
                            <span className="pp-row-title-line">
                              <span className="pp-row-title">{s.title}</span>
                              {linkedProject && effectiveProjectFilter === "all" && (
                                <span className="pp-auto-badge pp-auto-badge-project">
                                  <span className="pp-project-dot-xs" style={{ background: linkedProject.color }} aria-hidden="true" />
                                  {linkedProject.name}
                                </span>
                              )}
                              {linkedNotifyLabel && (
                                <span className="pp-auto-badge">推送 · {linkedNotifyLabel}</span>
                              )}
                            </span>
                            <span className="pp-row-sub">{subParts.join(" · ")}</span>
                          </div>
                        </div>

                        <div className="pp-row-trail pp-auto-rule-trail">
                          {isRunningNow && <span className="pp-auto-status-chip">派发中…</span>}
                          <Switch
                            checked={s.enabled}
                            aria-label={`启停 ${s.title}`}
                            onChange={(e) => onToggleSchedule(s.id, e.target.checked)}
                          />
                          <Menu
                            open={openMenuId === rule.id}
                            onOpenChange={(next) => setOpenMenuId(next ? rule.id : null)}
                            label={`${s.title} 更多操作`}
                            placement={menuPlacement}
                            align="end"
                            contentClassName="pp-auto-row-menu"
                            groups={menuGroups}
                            renderAnchor={(props) => (
                              <button
                                {...props}
                                className="pp-auto-more-btn"
                                aria-label={`${s.title} 更多操作`}
                              >
                                <MoreDotsGlyph />
                              </button>
                            )}
                          />
                        </div>
                      </div>

                      {historyOpen && (
                        <div className="pp-schedule-history">
                          {isHistoryLoading ? (
                            <div className="pp-schedule-history-empty">正在读取运行记录…</div>
                          ) : historyItems.length === 0 ? (
                            <div className="pp-schedule-history-empty">
                              暂无运行记录，可在右侧「···」中点击「立即试跑」测试效果。
                            </div>
                          ) : (
                            historyItems.map((item) => {
                              const phaseInfo = item.matterPhase ? PHASE_STATUS_LABELS[item.matterPhase] : undefined;
                              const tone = phaseInfo?.tone
                                ?? (item.status === "completed" ? "ready" : item.status === "failed" ? "error" : item.status === "running" ? "busy" : "muted");
                              const statusLabel = phaseInfo?.label
                                ?? (item.status === "completed" ? "已完成" : item.status === "failed" ? "失败" : item.status === "running" ? "执行中" : "已停止");
                              return (
                                <button
                                  key={item.id}
                                  type="button"
                                  className="pp-schedule-history-row"
                                  onClick={() => onOpenMatterXray(item.id)}
                                >
                                  <span className="pp-dot" data-state={tone === "muted" ? "offline" : tone} />
                                  <span className="pp-schedule-history-time pp-mono">
                                    {new Date(item.scheduledAt ?? item.createdAt).toLocaleString("zh-CN")}
                                  </span>
                                  <span className="pp-schedule-history-status">{statusLabel}</span>
                                  {item.error && <span className="pp-schedule-history-err">{item.error}</span>}
                                  <span className="pp-schedule-history-open">查看详情 →</span>
                                </button>
                              );
                            })
                          )}
                        </div>
                      )}
                    </div>
                  );
                }

                if (rule.kind === "github_watcher") {
                  const gw = rule.githubWatcher;
                  const target = gw.targetAgentId ? agentsById.get(gw.targetAgentId) : undefined;
                  const linkedNotifyLabel = resolveNotifyLabel(gw.notifyConnectorBindingId);
                  const linkedProject = gw.projectId ? projectsById.get(gw.projectId) : undefined;
                  const linkedGhEndpoint = endpointsById?.get(gw.endpointId);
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
                  const menuGroups: MenuGroup[] = [
                    {
                      actions: [
                        ...(onPollGitHubWatcherNow && gw.enabled
                          ? [{
                              title: isPolling ? "检查中…" : "立即检查新动态",
                              disabled: isPolling,
                              onSelect: () => {
                                setPollingGhId(gw.id);
                                void Promise.resolve(onPollGitHubWatcherNow(gw.id))
                                  .finally(() => setPollingGhId((curr) => (curr === gw.id ? null : curr)));
                              },
                            }]
                          : []),
                        ...(onEditGitHubWatcher
                          ? [{
                              title: "编辑",
                              onSelect: () => onEditGitHubWatcher(gw),
                            }]
                          : []),
                      ],
                    },
                    ...(onDeleteGitHubWatcher
                      ? [{
                          actions: [
                            {
                              title: "删除",
                              destructive: true,
                              onSelect: () => onDeleteGitHubWatcher(gw.id),
                            },
                          ],
                        }]
                      : []),
                  ];
                  return (
                    <div key={rule.id} className="pp-schedule-row-group">
                      <div className="pp-list-row pp-auto-rule-row" data-paused={!gw.enabled || undefined}>
                        <div className="pp-row-lead">
                          <span className="pp-auto-rule-icon" data-kind="watcher" data-active={gw.enabled || undefined}>
                            <GitHubGlyph />
                          </span>
                          <div className="pp-row-copy">
                            <span className="pp-row-title-line">
                              <span className="pp-row-title">{gw.title}</span>
                              {linkedGhEndpoint && (
                                <span className="pp-auto-badge">{linkedGhEndpoint.label}</span>
                              )}
                              {linkedProject && effectiveProjectFilter === "all" && (
                                <span className="pp-auto-badge pp-auto-badge-project">
                                  <span className="pp-project-dot-xs" style={{ background: linkedProject.color }} aria-hidden="true" />
                                  {linkedProject.name}
                                </span>
                              )}
                              {linkedNotifyLabel && (
                                <span className="pp-auto-badge">推送 · {linkedNotifyLabel}</span>
                              )}
                            </span>
                            <span className="pp-row-sub" title={gw.lastError || gw.repo}>
                              {subParts.join(" · ")}
                            </span>
                          </div>
                        </div>

                        <div className="pp-row-trail pp-auto-rule-trail">
                          {isPolling && <span className="pp-auto-status-chip">检查中…</span>}
                          {onToggleGitHubWatcher && (
                            <Switch
                              checked={gw.enabled}
                              aria-label={`启停 ${gw.title}`}
                              onChange={(e) => onToggleGitHubWatcher(gw.id, e.target.checked)}
                            />
                          )}
                          <Menu
                            open={openMenuId === rule.id}
                            onOpenChange={(next) => setOpenMenuId(next ? rule.id : null)}
                            label={`${gw.title} 更多操作`}
                            placement={menuPlacement}
                            align="end"
                            contentClassName="pp-auto-row-menu"
                            groups={menuGroups}
                            renderAnchor={(props) => (
                              <button
                                {...props}
                                className="pp-auto-more-btn"
                                aria-label={`${gw.title} 更多操作`}
                              >
                                <MoreDotsGlyph />
                              </button>
                            )}
                          />
                        </div>
                      </div>
                    </div>
                  );
                }

                const w = rule.watcher;
                const target = w.targetAgentId ? agentsById.get(w.targetAgentId) : undefined;
                const linkedNotifyLabel = resolveNotifyLabel(w.notifyConnectorBindingId);
                const linkedProject = w.projectId ? projectsById.get(w.projectId) : undefined;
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

                const menuGroups: MenuGroup[] = [
                  {
                    actions: [
                      ...(onScanWatcherNow && w.enabled
                        ? [{
                            title: isScanning ? "扫描中…" : "立即扫描新文件",
                            disabled: isScanning,
                            onSelect: () => {
                              setScanningWatcherId(w.id);
                              void Promise.resolve(onScanWatcherNow(w.id))
                                .finally(() => setScanningWatcherId((curr) => (curr === w.id ? null : curr)));
                            },
                          }]
                        : []),
                      ...(onEditWatcher
                        ? [{
                            title: "编辑",
                            onSelect: () => onEditWatcher(w),
                          }]
                        : []),
                    ],
                  },
                  ...(onDeleteWatcher
                    ? [{
                        actions: [
                          {
                            title: "删除",
                            destructive: true,
                            onSelect: () => onDeleteWatcher(w.id),
                          },
                        ],
                      }]
                    : []),
                ];

                return (
                  <div key={rule.id} className="pp-schedule-row-group">
                    <div className="pp-list-row pp-auto-rule-row" data-paused={!w.enabled || undefined}>
                      <div className="pp-row-lead">
                        <span className="pp-auto-rule-icon" data-kind="watcher" data-active={w.enabled || undefined}>
                          <FolderGlyph />
                        </span>
                        <div className="pp-row-copy">
                          <span className="pp-row-title-line">
                            <span className="pp-row-title">{w.title}</span>
                            {linkedProject && effectiveProjectFilter === "all" && (
                              <span className="pp-auto-badge pp-auto-badge-project">
                                <span className="pp-project-dot-xs" style={{ background: linkedProject.color }} aria-hidden="true" />
                                {linkedProject.name}
                              </span>
                            )}
                            {linkedNotifyLabel && (
                              <span className="pp-auto-badge">推送 · {linkedNotifyLabel}</span>
                            )}
                          </span>
                          <span className="pp-row-sub" title={w.folderPath}>
                            {subParts.join(" · ")}
                          </span>
                        </div>
                      </div>

                      <div className="pp-row-trail pp-auto-rule-trail">
                        {isScanning && <span className="pp-auto-status-chip">扫描中…</span>}
                        {onToggleWatcher && (
                          <Switch
                            checked={w.enabled}
                            aria-label={`启停 ${w.title}`}
                            onChange={(e) => onToggleWatcher(w.id, e.target.checked)}
                          />
                        )}
                        <Menu
                          open={openMenuId === rule.id}
                          onOpenChange={(next) => setOpenMenuId(next ? rule.id : null)}
                          label={`${w.title} 更多操作`}
                          placement={menuPlacement}
                          align="end"
                          contentClassName="pp-auto-row-menu"
                          groups={menuGroups}
                          renderAnchor={(props) => (
                            <button
                              {...props}
                              className="pp-auto-more-btn"
                              aria-label={`${w.title} 更多操作`}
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
