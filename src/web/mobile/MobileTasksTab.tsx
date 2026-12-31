import { useMemo, useRef, useState, type ReactNode } from "react";
import type { DeviceScopedApproval, DeviceScopedMatter } from "../../shared/device-bundle-cache.ts";
import { TaskProjectHeading, TaskProjectLabel } from "../../panels/TaskProjectLabel.tsx";
import {
  APPROVAL_ACTION_KIND_LABELS,
  countPendingChatApprovalsByChannel,
  extractApprovalDetailSummary,
  formatApprovalDisplayTitle,
} from "../../shared/approval-presentation.ts";
import { useI18n } from "../../shared/i18n.ts";
import { WorkspaceLoading } from "../../shared/WorkspaceLoading.tsx";
import { resolveMatterSidebarStatus } from "../../shared/matter-disposition.ts";
import { matterAttention, pendingByMatter, type MatterAttentionTarget } from "../../shared/matter-attention.ts";
import { MatterStatusGlyph } from "../../shared/MatterStatusGlyph.tsx";
import { MobileApprovalCard } from "./MobileApprovalCard.tsx";
import {
  buildMobilePartnerRows,
  filterMobileMatters,
  formatMobileTime,
  isMobileChannelUnread,
  mobileCardSummary,
  normalizeMobileNewTaskProjectId,
  type MobileTaskFilter,
} from "./mobile-helpers.ts";
import type { MobileChatTarget } from "./MobilePartnersTab.tsx";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalMessagesIcon,
  MobileBottomSheet,
  MobileNavBar,
  PlusIcon,
  SearchIcon,
  TasksTabIcon,
} from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";
import "./mobile-project-filter.css";

function ProjectFilterOption({ selected, onSelect, children }: {
  selected: boolean;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <button type="button" className="m-project-filter-option" aria-pressed={selected} onClick={onSelect}>
      {children}
      {selected && <span className="m-project-filter-check" aria-hidden="true"><CheckIcon /></span>}
    </button>
  );
}

export function MobileTasksTab({
  store,
  attentionCounts,
  onOpenMatter,
  onOpenNewTask,
  onOpenChat,
  onOpenExternalChannels,
  leading,
}: {
  store: MobileWorkspaceStore;
  attentionCounts: string;
  onOpenMatter: (taskId: string, target?: MatterAttentionTarget) => void;
  onOpenNewTask: (projectId?: string, ownerAgentId?: string) => void;
  onOpenChat?: (target: MobileChatTarget) => void;
  onOpenExternalChannels?: () => void;
  leading: ReactNode;
}) {
  const { tr } = useI18n();
  const [filter, setFilter] = useState<MobileTaskFilter>("all");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [showSearch, setShowSearch] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [projectSheetOpen, setProjectSheetOpen] = useState(false);
  const [automatedSheetOpen, setAutomatedSheetOpen] = useState(false);
  const [approvalSheetOpen, setApprovalSheetOpen] = useState(false);
  const [selectedApprovalId, setSelectedApprovalId] = useState<string | null>(null);

  const activeProjects = useMemo(
    () => (store.projects ?? []).filter((p) => !p.archived),
    [store.projects],
  );
  const projectsById = useMemo(() => new Map((store.projects ?? []).map((p) => [p.id, p])), [store.projects]);

  const pendingApprovalsByMatter = useMemo(() => pendingByMatter(store.pendingApprovals ?? []), [store.pendingApprovals]);
  const pendingByChannel = useMemo(
    () => countPendingChatApprovalsByChannel(store.pendingApprovals ?? []),
    [store.pendingApprovals],
  );

  const { externalChannels } = useMemo(
    () =>
      buildMobilePartnerRows({
        agents: store.agents ?? [],
        channels: store.channels ?? [],
        approvals: store.pendingApprovals ?? [],
        liveRuns: store.liveRuns ?? [],
        activeAsyncCommands: store.activeAsyncCommands ?? [],
        activeRunCountsByAgent: store.activeRunCountsByAgent,
        matters: store.matters ?? [],
        secretaryAgentId: store.secretaryAgentId,
        providers: store.providers,
        legacyMigratableChannelIds: store.legacyMigratableChannelIds,
      }),
    [
      store.agents,
      store.channels,
      store.pendingApprovals,
      store.liveRuns,
      store.activeAsyncCommands,
      store.activeRunCountsByAgent,
      store.matters,
      store.secretaryAgentId,
      store.providers,
      store.legacyMigratableChannelIds,
    ],
  );

  const externalPendingApprovals = useMemo(
    () => externalChannels.reduce((sum, ch) => sum + (pendingByChannel.get(ch.id) ?? 0), 0),
    [externalChannels, pendingByChannel],
  );
  const externalHasUnread = useMemo(
    () => externalChannels.some((ch) => isMobileChannelUnread(ch)),
    [externalChannels],
  );

  const { items, automatedItems, automatedSummary, counts } = useMemo(
    () =>
      filterMobileMatters({
        matters: store.matters,
        filter,
        projectId: projectFilter,
        query,
        agentsById: store.agentsById,
        pendingApprovalsByMatter,
      }),
    [store.matters, filter, projectFilter, query, store.agentsById, pendingApprovalsByMatter],
  );

  const pendingApprovals = store.pendingApprovals ?? [];
  const activeApproval = useMemo(() => {
    if (!approvalSheetOpen || pendingApprovals.length === 0) return null;
    if (selectedApprovalId) {
      return pendingApprovals.find((a) => a.id === selectedApprovalId) ?? pendingApprovals[0] ?? null;
    }
    return pendingApprovals.length === 1 ? pendingApprovals[0] ?? null : null;
  }, [approvalSheetOpen, pendingApprovals, selectedApprovalId]);

  const anySheetOpen = projectSheetOpen
    || (automatedSheetOpen && automatedItems.length > 0)
    || (approvalSheetOpen && pendingApprovals.length > 0);

  const filterChips: Array<{ id: MobileTaskFilter; label: string; count: number }> = [
    { id: "all", label: tr("全部", "All"), count: counts.all },
    { id: "my_turn", label: tr("待处理", "My Turn"), count: counts.my_turn },
    { id: "in_progress", label: store.workstationOnline ? tr("进行中", "Running") : tr("未完成", "Open"), count: counts.in_progress },
    { id: "waiting", label: tr("搁置", "Waiting"), count: counts.waiting },
    { id: "closed", label: tr("已完成", "Done"), count: counts.closed },
  ];

  const hasQuery = Boolean(query.trim());
  const filtered = hasQuery || projectFilter !== "all" || filter !== "all";
  const selectedProjectLabel = projectFilter === "all"
    ? tr("全部空间", "All Spaces")
    : projectFilter === "unassigned"
      ? tr("未归属", "Unassigned")
      : projectsById.get(projectFilter)?.name ?? tr("空间", "Space");
  const selectProject = (id: string) => {
    setProjectFilter(id);
    setProjectSheetOpen(false);
  };

  const showDeviceTag = Boolean(store.isAllDevicesMode && (store.workstations?.length ?? 0) > 1);
  const renderMatterRow = (matter: DeviceScopedMatter, closeAutomatedSheet = false) => {
    const approval = pendingApprovalsByMatter.get(matter.task.id);
    const attention = matterAttention(matter, approval);
    const summary = mobileCardSummary(attention?.text || matter.bossSummary || "") || matter.task.text;
    const pendingCount = Math.max(matter.pendingDecisionCount ?? 0, approval ? 1 : 0);
    const phaseFallback = matter.task.status === "queued" ? tr("排队中", "Queued") : tr("推进中", "Running");
    const sidebarStatus = resolveMatterSidebarStatus(matter, phaseFallback, {
      pendingApprovalCount: pendingCount,
    });
    const isOfflineMatter = Boolean(matter.sourceDeviceOffline) || !store.workstationOnline;
    const showRecord = isOfflineMatter && !matter.task.cloudQueued && sidebarStatus.statusTone === "busy";
    const project = matter.task.projectId ? projectsById.get(matter.task.projectId) : undefined;
    const showProject = projectFilter === "all" && Boolean(project);
    const deviceLabel = showDeviceTag ? matter.sourceDeviceName : undefined;
    const showFoot = showProject || Boolean(deviceLabel) || showRecord || Boolean(sidebarStatus.railTag);
    const updatedAt = matter.lastDeliveredAt ?? matter.task.updatedAt ?? matter.task.createdAt;

    return (
      <div
        key={`${matter.sourceDeviceId ?? ""}:${matter.task.id}`}
        className="m-flat-row is-task"
        data-attention-target={attention?.target?.kind}
        onClick={() => {
          if (closeAutomatedSheet) setAutomatedSheetOpen(false);
          onOpenMatter(matter.task.id, attention?.target);
        }}
      >
        <span className="m-task-glyph-col">
          <MatterStatusGlyph kind={showRecord ? "waiting" : sidebarStatus.iconKind} />
        </span>

        <div className="m-cell-body">
          <div className="m-cell-top" style={{ alignItems: "flex-start" }}>
            <button type="button" className="m-task-title">{matter.task.title || tr("未命名任务", "Untitled Task")}</button>
            <span className="m-cell-time">{formatMobileTime(updatedAt)}</span>
          </div>

          {summary && summary.trim() !== matter.task.title?.trim() && <p className="m-task-summary">{summary}</p>}

          {showFoot && (
            <div className="m-task-foot">
              <div className="m-task-owner">
                {deviceLabel && (
                  <span className={`m-task-device-tag${matter.sourceDeviceOffline ? " is-offline" : ""}`}>
                    {matter.sourceDeviceOffline
                      ? tr("{name} · 离线缓存", "{name} · Cached", { name: deviceLabel })
                      : deviceLabel}
                  </span>
                )}
                {showProject && project && <TaskProjectLabel project={project} />}
              </div>
              {showRecord ? <span className="m-pill is-muted">{tr("离线缓存", "Cached")}</span> : sidebarStatus.railTag && (
                <span className={`m-pill is-${sidebarStatus.railTag.tone}`}>
                  {sidebarStatus.railTag.label}
                </span>
              )}
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <>
      <MobileNavBar
        left={leading}
        title={tr("任务", "Tasks")}
        subtitle={attentionCounts}
        right={
          <>
            <button
              type="button"
              className="m-nav-icon-btn"
              aria-label={tr("搜索任务", "Search tasks")}
              onClick={() => {
                if (showSearch) setQuery("");
                setShowSearch(!showSearch);
              }}
            >
              <SearchIcon />
            </button>
            <button type="button" className="m-nav-icon-btn m-task-create"
              aria-label={tr("新建任务", "New task")}
              disabled={!store.anyWorkstationOnline}
              onClick={() => onOpenNewTask(normalizeMobileNewTaskProjectId(projectFilter))}>
              <PlusIcon />
            </button>
          </>
        }
      />

      <div className="m-tasks-content" inert={anySheetOpen}>
        {showSearch && (
          <div className="m-search-wrap">
            <div className="m-search-box">
              <SearchIcon />
              <input
                ref={searchRef}
                type="search"
                aria-label={tr("搜索任务", "Search tasks")}
                placeholder={tr("搜索任务标题、摘要或伙伴", "Search tasks or partners")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                autoFocus
              />
              {query && (
                <button
                  type="button"
                  className="m-search-clear"
                  aria-label={tr("清空搜索", "Clear search")}
                  onClick={() => {
                    setQuery("");
                    searchRef.current?.focus();
                  }}
                >
                  ×
                </button>
              )}
            </div>
          </div>
        )}

        {pendingApprovals.length > 0 && (
          <div className="m-approval-pin-wrap">
            <button
              type="button"
              className="m-approval-pin"
              aria-haspopup="dialog"
              aria-expanded={approvalSheetOpen}
              onClick={() => {
                setSelectedApprovalId(pendingApprovals.length === 1 ? pendingApprovals[0]!.id : null);
                setApprovalSheetOpen(true);
              }}
            >
              <span className="m-approval-pin-dot" aria-hidden="true" />
              <span className="m-approval-pin-copy">
                <strong className="m-approval-pin-title">
                  {tr("{n} 项待审批", "{n} Pending Approval", { n: pendingApprovals.length })}
                </strong>
                <span className="m-approval-pin-sub">
                  {formatApprovalDisplayTitle(pendingApprovals[0]!)}
                </span>
              </span>
              <span className="m-approval-pin-cta">
                {tr("处理", "Review")}
                <ChevronRightIcon />
              </span>
            </button>
          </div>
        )}

        <div className="m-task-filters">
          {(activeProjects.length > 0 || externalChannels.length > 0) && (
            <div className="m-task-filter-tools">
            {activeProjects.length > 0 && (
              <button
                type="button"
                aria-haspopup="dialog"
                aria-expanded={projectSheetOpen}
                className={`m-chip m-task-project-filter${projectFilter !== "all" ? " is-active" : ""}`}
                onClick={() => setProjectSheetOpen(true)}
              >
                <span>{selectedProjectLabel}</span>
                <ChevronDownIcon />
              </button>
            )}
            {externalChannels.length > 0 && (
              <button
                type="button"
                className={`m-ext-inbox-chip${
                  externalPendingApprovals > 0
                    ? " is-warn"
                    : externalHasUnread
                      ? " is-unread"
                      : ""
                }`}
                data-unread={externalHasUnread || undefined}
                aria-label={tr("外部消息 ({n})", "External Messages ({n})", { n: externalChannels.length })}
                onClick={() => onOpenExternalChannels?.()}
              >
                <span className="m-ext-inbox-chip-pill">
                  <ExternalMessagesIcon />
                  <span className="m-ext-inbox-label">{tr("外部消息", "External")}</span>
                  {externalPendingApprovals > 0 ? (
                    <span className="m-ext-inbox-badge is-warn">
                      {externalPendingApprovals > 99 ? "99+" : externalPendingApprovals}
                    </span>
                  ) : externalHasUnread ? (
                    <span className="m-unread-dot" aria-label={tr("有未读外部消息", "Unread external messages")} />
                  ) : null}
                </span>
              </button>
            )}
            </div>
          )}
          <div className="m-chip-rail" role="tablist" aria-label={tr("任务筛选", "Task filters")}>
            {filterChips.map((chip) => (
              <button
                key={chip.id}
                type="button"
                role="tab"
                aria-selected={filter === chip.id}
                className={`m-chip${filter === chip.id ? " is-active" : ""}`}
                onClick={() => setFilter(chip.id)}
              >
                <span>{chip.label}</span>
                {chip.count > 0 && <span className="m-chip-count">{chip.count}</span>}
              </button>
            ))}
          </div>
        </div>

      {store.loading ? (
        <WorkspaceLoading label={tr("正在读取任务", "Loading tasks")} />
      ) : items.length === 0 && automatedItems.length === 0 ? (
        <div className="m-empty">
          <div className="m-empty-icon">
            <TasksTabIcon active />
          </div>
          <h3>
            {!hasQuery && filter === "my_turn" ? tr("当前没有待处理的任务", "Nothing needs your attention")
              : filtered ? tr("没有匹配的任务", "No matching tasks")
              : !store.workstationOnline ? tr("暂无可查看的任务", "No tasks available offline")
              : tr("还没有任务", "No Tasks Yet")}
          </h3>
          {hasQuery ? (
            <p>{tr("换个关键词试试。", "Try another search term.")}</p>
          ) : filtered ? (
            <button
              type="button"
              className="m-btn m-btn-secondary m-btn-sm"
              onClick={() => {
                setFilter("all");
                setProjectFilter("all");
              }}
            >
              {tr("清空筛选", "Clear filters")}
            </button>
          ) : (
            <>
              <p>
                {store.workstationOnline
                  ? tr("点击底部「+」或下方按钮发起新任务。", "Tap + below to create a task.")
                  : tr("电脑上线后可新建并执行任务。", "Connect a computer to create and run tasks.")}
              </p>
              {store.workstationOnline && (
                <button
                  type="button"
                  className="m-btn m-btn-primary m-btn-sm"
                  onClick={() => onOpenNewTask(normalizeMobileNewTaskProjectId(projectFilter))}
                >
                  <PlusIcon />
                  <span>{tr("新建任务", "New Task")}</span>
                </button>
              )}
            </>
          )}
        </div>
      ) : (
        <>
          {items.length > 0 && (
            <div className="m-flat-list">
              {items.map((matter) => renderMatterRow(matter))}
            </div>
          )}
          {automatedItems.length > 0 && (
            <section className="m-auto-fold" aria-label={tr("自动化执行记录", "Automated task runs")}>
              <button
                type="button"
                className="m-auto-fold-trigger"
                aria-haspopup="dialog"
                aria-expanded={automatedSheetOpen}
                onClick={() => setAutomatedSheetOpen(true)}
              >
                <span className="m-auto-fold-title">
                  {tr("自动化执行 ({n})", "Automated Runs ({n})", { n: automatedItems.length })}
                </span>
                <span className="m-auto-fold-badges">
                  {automatedSummary.urgentCount > 0 && (
                    <span className="m-pill is-warn">
                      {tr("{n} 待处理", "{n} urgent", { n: automatedSummary.urgentCount })}
                    </span>
                  )}
                  {automatedSummary.newReplyCount > 0 && (
                    <span className="m-pill is-ready">
                      {tr("{n} 新交付", "{n} new", { n: automatedSummary.newReplyCount })}
                    </span>
                  )}
                  {automatedSummary.inProgressCount > 0 && (
                    <span className="m-pill is-busy">
                      {tr("{n} 运行中", "{n} running", { n: automatedSummary.inProgressCount })}
                    </span>
                  )}
                </span>
                <ChevronRightIcon />
              </button>
            </section>
          )}
        </>
      )}
      </div>

      <MobileBottomSheet
        open={approvalSheetOpen && pendingApprovals.length > 0}
        tall
        title={activeApproval
          ? tr("审批详情", "Approval Details")
          : tr("待审批（{n}）", "Pending Approvals ({n})", { n: pendingApprovals.length })}
        onClose={() => {
          setApprovalSheetOpen(false);
          setSelectedApprovalId(null);
        }}
      >
        {activeApproval ? (
          <>
            {pendingApprovals.length > 1 && (
              <button
                type="button"
                className="m-approval-sheet-back"
                onClick={() => setSelectedApprovalId(null)}
              >
                {tr("← 返回全部待审批（{n}）", "← All pending approvals ({n})", { n: pendingApprovals.length })}
              </button>
            )}
            <MobileApprovalCard
              key={activeApproval.id}
              approval={activeApproval}
              store={store}
              inSheet
              onOpenMatter={(taskId) => {
                setApprovalSheetOpen(false);
                setSelectedApprovalId(null);
                onOpenMatter(taskId);
              }}
              onResolved={() => {
                setSelectedApprovalId(null);
                if (pendingApprovals.length <= 1) setApprovalSheetOpen(false);
              }}
            />
          </>
        ) : (
          <div className="m-flat-list m-auto-fold-list">
            {pendingApprovals.map((ap: DeviceScopedApproval) => {
              const detail = extractApprovalDetailSummary(ap);
              const title = formatApprovalDisplayTitle(ap);
              const kindLabel = APPROVAL_ACTION_KIND_LABELS[ap.actionKind] ?? ap.actionKind;
              const isSecret = ap.actionKind === "secret_input";
              const preview = mobileCardSummary(ap.summary || detail.instantSummary || detail.reason || "") || detail.command || "";
              return (
                <button
                  key={`${ap.sourceDeviceId ?? ""}:${ap.id}`}
                  type="button"
                  className="m-flat-row is-approval"
                  onClick={() => setSelectedApprovalId(ap.id)}
                >
                  <div className="m-cell-body">
                    <div className="m-cell-top">
                      <span className="m-cell-title">{title}</span>
                      <span className="m-cell-time">{formatMobileTime(ap.createdAt)}</span>
                    </div>
                    {preview && <div className="m-cell-sub m-approval-row-preview">{preview}</div>}
                    <div className="m-approval-row-meta">
                      <span className={`m-pill ${isSecret ? "is-danger" : "is-warn"}`}>{kindLabel}</span>
                      {showDeviceTag && ap.sourceDeviceName && (
                        <span className="m-task-device-tag">{ap.sourceDeviceName}</span>
                      )}
                    </div>
                  </div>
                  <ChevronRightIcon />
                </button>
              );
            })}
          </div>
        )}
      </MobileBottomSheet>

      <MobileBottomSheet
        open={automatedSheetOpen && automatedItems.length > 0}
        tall
        title={tr("自动化执行", "Automated Runs")}
        subtitle={tr("共 {n} 条定时或自动化任务", "{n} automated runs", { n: automatedItems.length })}
        onClose={() => setAutomatedSheetOpen(false)}
      >
        <div className="m-flat-list m-auto-fold-list">
          {automatedItems.map((matter) => renderMatterRow(matter, true))}
        </div>
      </MobileBottomSheet>

      <MobileBottomSheet
        open={projectSheetOpen}
        title={tr("按空间筛选", "Filter by Space")}
        panelClassName="m-project-filter-sheet"
        onClose={() => setProjectSheetOpen(false)}
      >
        <div className="m-project-filter-scopes">
          <ProjectFilterOption selected={projectFilter === "all"} onSelect={() => selectProject("all")}>
            <span className="m-project-filter-name">
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                <rect x="3" y="3" width="5.5" height="5.5" rx="1" />
                <rect x="11.5" y="3" width="5.5" height="5.5" rx="1" />
                <rect x="3" y="11.5" width="5.5" height="5.5" rx="1" />
                <rect x="11.5" y="11.5" width="5.5" height="5.5" rx="1" />
              </svg>
              {tr("全部空间", "All Spaces")}
            </span>
          </ProjectFilterOption>
          <ProjectFilterOption selected={projectFilter === "unassigned"} onSelect={() => selectProject("unassigned")}>
            <span className="m-project-filter-name">
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">
                <path d="M2.5 10.5 5 4.5h10l2.5 6v4.5a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1Z" />
                <path d="M2.5 10.5H7l1 2h4l1-2h4.5" />
              </svg>
              {tr("未归属空间", "Unassigned")}
            </span>
          </ProjectFilterOption>
        </div>
        {activeProjects.length > 0 && (
          <div className="m-project-filter-projects">
            {activeProjects.map((project) => (
              <ProjectFilterOption
                key={project.id}
                selected={projectFilter === project.id}
                onSelect={() => selectProject(project.id)}
              >
                <TaskProjectHeading project={project} />
              </ProjectFilterOption>
            ))}
          </div>
        )}
      </MobileBottomSheet>
    </>
  );
}
