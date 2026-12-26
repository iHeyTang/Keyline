import { useMemo, useRef, useState, type ReactNode } from "react";
import type { MatterSummary } from "../../../packages/agent/protocol.ts";
import { PartnerAvatar } from "../../panels/PartnerAvatar.tsx";
import { TaskProjectHeading, TaskProjectLabel } from "../../panels/TaskProjectLabel.tsx";
import { countPendingChatApprovalsByChannel } from "../../shared/approval-presentation.ts";
import { useI18n } from "../../shared/i18n.ts";
import { WorkspaceLoading } from "../../shared/WorkspaceLoading.tsx";
import { resolveMatterSidebarStatus } from "../../shared/matter-disposition.ts";
import { matterAttention, pendingByMatter, type MatterAttentionTarget } from "../../shared/matter-attention.ts";
import { MatterStatusGlyph } from "../../shared/MatterStatusGlyph.tsx";
import {
  buildMobilePartnerRows,
  filterMobileMatters,
  formatMobileTime,
  isMobileChannelUnread,
  mobileCardSummary,
  normalizeMobileNewTaskProjectId,
  type MobileTaskFilter,
} from "./mobile-helpers.ts";
import {
  MobileLegacyChatsSheet,
  MobilePartnerProfileSheet,
} from "./MobilePartnerProfileSheet.tsx";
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
  const [selectedPartnerId, setSelectedPartnerId] = useState<string | null>(null);
  const [legacySheetOpen, setLegacySheetOpen] = useState(false);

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
  const hasActiveAgents = useMemo(
    () => (store.agents ?? []).some((a) => !a.archived),
    [store.agents],
  );

  const {
    chiefPartner,
    specialists,
    partners,
    externalChannels,
    legacyLocalChannels,
  } = useMemo(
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

  const squadRows = useMemo(
    () => (chiefPartner ? [chiefPartner, ...specialists] : specialists),
    [chiefPartner, specialists],
  );

  const selectedPartner = useMemo(() => {
    if (!selectedPartnerId) return null;
    if (chiefPartner?.agent.id === selectedPartnerId) return chiefPartner;
    return specialists.find((row) => row.agent.id === selectedPartnerId)
      ?? partners.find((row) => row.agent.id === selectedPartnerId)
      ?? null;
  }, [selectedPartnerId, chiefPartner, specialists, partners]);

  const externalPendingApprovals = useMemo(
    () => externalChannels.reduce((sum, ch) => sum + (pendingByChannel.get(ch.id) ?? 0), 0),
    [externalChannels, pendingByChannel],
  );
  const externalHasUnread = useMemo(
    () => externalChannels.some((ch) => isMobileChannelUnread(ch)),
    [externalChannels],
  );
  const legacyHasUnread = useMemo(
    () => legacyLocalChannels.some((ch) => isMobileChannelUnread(ch)),
    [legacyLocalChannels],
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

  const anySheetOpen = projectSheetOpen
    || (automatedSheetOpen && automatedItems.length > 0)
    || Boolean(selectedPartner)
    || (legacySheetOpen && legacyLocalChannels.length > 0);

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
    ? tr("全部项目", "All Projects")
    : projectFilter === "unassigned"
      ? tr("未归属", "Unassigned")
      : projectsById.get(projectFilter)?.name ?? tr("项目", "Project");
  const selectProject = (id: string) => {
    setProjectFilter(id);
    setProjectSheetOpen(false);
  };

  const renderMatterRow = (matter: MatterSummary, closeAutomatedSheet = false) => {
    const ownerId = matter.ownerAgentId || matter.task.ownerAgentId || "";
    const owner = store.agentsById.get(ownerId);
    const approval = pendingApprovalsByMatter.get(matter.task.id);
    const attention = matterAttention(matter, approval);
    const summary = mobileCardSummary(attention?.text || matter.bossSummary || "") || matter.task.text;
    const pendingCount = Math.max(matter.pendingDecisionCount ?? 0, approval ? 1 : 0);
    const phaseFallback = matter.task.status === "queued" ? tr("排队中", "Queued") : tr("推进中", "Running");
    const sidebarStatus = resolveMatterSidebarStatus(matter, phaseFallback, {
      pendingApprovalCount: pendingCount,
    });
    const showRecord = !store.workstationOnline && !matter.task.cloudQueued && sidebarStatus.statusTone === "busy";
    const project = matter.task.projectId ? projectsById.get(matter.task.projectId) : undefined;
    const updatedAt = matter.lastDeliveredAt ?? matter.task.updatedAt ?? matter.task.createdAt;

    return (
      <div
        key={matter.task.id}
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

          <div className="m-task-foot">
            <div className="m-task-owner">
              {projectFilter === "all" && project && <TaskProjectLabel project={project} />}
              <PartnerAvatar agent={owner} size="xs" />
              <span>{owner?.name ?? tr("默认伙伴", "Default Partner")}</span>
            </div>
            {showRecord ? <span className="m-pill is-muted">{tr("上次记录", "Saved record")}</span> : sidebarStatus.railTag && (
              <span className={`m-pill is-${sidebarStatus.railTag.tone}`}>
                {sidebarStatus.railTag.label}
              </span>
            )}
          </div>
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
            <button
              type="button"
              className="m-nav-icon-btn is-primary"
              aria-label={tr("新建任务", "New task")}
              onClick={() => onOpenNewTask(normalizeMobileNewTaskProjectId(projectFilter))}
            >
              <PlusIcon circled />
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

        {hasActiveAgents && (
          <div
            className="m-squad-strip"
            role="region"
            aria-label={tr("伙伴小队与外部消息", "Partner squad and external messages")}
          >
            {squadRows.map((row) => {
              const { agent, isChief, liveStatus } = row;
              return (
                <button
                  key={agent.id}
                  type="button"
                  className={`m-squad-chip m-squad-avatar-chip${isChief ? " is-chief" : ""}${liveStatus.isBusy ? " is-busy" : ""}`}
                  data-chief={isChief || undefined}
                  data-busy={liveStatus.isBusy || undefined}
                  aria-label={isChief
                    ? tr("{name} · 首席搭档", "{name} · Chief of Staff", { name: agent.name })
                    : agent.name}
                  aria-haspopup="dialog"
                  aria-expanded={selectedPartnerId === agent.id}
                  onClick={() => setSelectedPartnerId(agent.id)}
                >
                  <PartnerAvatar
                    agent={agent}
                    size="xs"
                    animated={liveStatus.isBusy}
                    scene={liveStatus.avatarScene}
                    dotState={liveStatus.isBusy ? "busy" : undefined}
                  />
                  <span className="m-squad-chip-name">{agent.name}</span>
                  {isChief && (
                    <span className="m-squad-chief-mark" aria-hidden="true">★</span>
                  )}
                </button>
              );
            })}

            {externalChannels.length > 0 && (
              <button
                type="button"
                className={`m-squad-ext-pill${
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
                <ExternalMessagesIcon />
                <span className="m-squad-ext-label">{tr("外部消息", "External")}</span>
                {externalPendingApprovals > 0 ? (
                  <span className="m-squad-pill-badge is-warn">
                    {externalPendingApprovals > 99 ? "99+" : externalPendingApprovals}
                  </span>
                ) : externalHasUnread ? (
                  <span className="m-unread-dot" aria-label={tr("有未读外部消息", "Unread external messages")} />
                ) : (
                  <span className="m-squad-ext-count">{externalChannels.length}</span>
                )}
              </button>
            )}

            {legacyLocalChannels.length > 0 && (
              <button
                type="button"
                className="m-squad-legacy-pill"
                aria-haspopup="dialog"
                aria-expanded={legacySheetOpen}
                onClick={() => setLegacySheetOpen(true)}
              >
                <span>{tr("历史私聊 ({n})", "Legacy ({n})", { n: legacyLocalChannels.length })}</span>
                {legacyHasUnread && (
                  <span className="m-unread-dot" aria-label={tr("有未读历史私聊", "Unread legacy chat")} />
                )}
              </button>
            )}
          </div>
        )}

        <div className="m-task-filters">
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
            <p>
              {store.workstationOnline
                ? tr("点击右上角「+」新建任务。", "Tap + to create a task.")
                : tr("新任务将排队，等这台电脑上线后执行。", "New tasks will wait for this computer to come online.")}
            </p>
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

      <MobilePartnerProfileSheet
        partner={selectedPartner}
        store={store}
        onClose={() => setSelectedPartnerId(null)}
        onStartTask={(agentId) => onOpenNewTask(normalizeMobileNewTaskProjectId(projectFilter), agentId)}
        onOpenChat={onOpenChat}
      />

      <MobileLegacyChatsSheet
        open={legacySheetOpen}
        channels={legacyLocalChannels}
        store={store}
        onClose={() => setLegacySheetOpen(false)}
        onOpenChat={onOpenChat}
      />

      <MobileBottomSheet
        open={projectSheetOpen}
        title={tr("按项目筛选", "Filter by Project")}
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
              {tr("全部项目", "All Projects")}
            </span>
          </ProjectFilterOption>
          <ProjectFilterOption selected={projectFilter === "unassigned"} onSelect={() => selectProject("unassigned")}>
            <span className="m-project-filter-name">
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">
                <path d="M2.5 10.5 5 4.5h10l2.5 6v4.5a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1Z" />
                <path d="M2.5 10.5H7l1 2h4l1-2h4.5" />
              </svg>
              {tr("未归属项目", "Unassigned")}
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
