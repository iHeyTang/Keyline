import { useMemo, useRef, useState } from "react";
import { Menu, Switch, type MenuGroup } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  FolderWatcher,
  MatterPhase,
  ScheduleRunHistoryItem,
  TaskProject,
  TaskSchedule,
} from "../../packages/agent/protocol.ts";
import type { AutomationDraft } from "../../packages/agent/automation-draft.ts";
import type { PartnerConnectorRecord } from "../../packages/agent/connectors/types.ts";
import { describeScheduleRule, formatNextRunLabel } from "../shared/schedule-helpers";
import { AutomationNLComposer } from "./AutomationNLComposer";
import { CapabilityBoundaryButton } from "../shared/CapabilityBoundaryButton";
import {
  buildAutomationStarterScenarios,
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
  agentsById: ReadonlyMap<string, AgentProfile>;
  projectsById: ReadonlyMap<string, TaskProject>;
  connectorsByBindingId: ReadonlyMap<string, PartnerConnectorRecord>;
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
  agentsById,
  projectsById,
  connectorsByBindingId,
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
  const [starterRequest, setStarterRequest] = useState<{ id: number; prompt: string } | null>(null);
  const requestSeqRef = useRef(0);

  const unifiedRules = useMemo(
    () => sortUnifiedAutomationRules(schedules, watchers),
    [schedules, watchers],
  );
  const enabledCount = useMemo(
    () => unifiedRules.filter((rule) => rule.enabled).length,
    [unifiedRules],
  );
  const starterScenarios = useMemo(
    () => buildAutomationStarterScenarios(selectedProject?.name),
    [selectedProject?.name],
  );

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
                  const linkedConnector = s.notifyConnectorBindingId
                    ? connectorsByBindingId.get(s.notifyConnectorBindingId)
                    : undefined;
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
                              {linkedConnector && (
                                <span className="pp-auto-badge">推送 · {linkedConnector.endpoint.label}</span>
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

                const w = rule.watcher;
                const target = w.targetAgentId ? agentsById.get(w.targetAgentId) : undefined;
                const linkedConnector = w.notifyConnectorBindingId
                  ? connectorsByBindingId.get(w.notifyConnectorBindingId)
                  : undefined;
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
                            {linkedConnector && (
                              <span className="pp-auto-badge">推送 · {linkedConnector.endpoint.label}</span>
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
