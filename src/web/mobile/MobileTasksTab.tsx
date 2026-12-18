import { useMemo, useState } from "react";
import { useI18n } from "../../shared/i18n.ts";
import {
  describeMobileMatterStatus,
  filterMobileMatters,
  findProjectName,
  formatMobileTime,
  resolveAgentAvatarEmoji,
  type MobileTaskFilter,
} from "./mobile-helpers.ts";
import {
  CheckIcon,
  ChevronDownIcon,
  MobileAvatar,
  MobileBottomSheet,
  MobileNavBar,
  PlusIcon,
  SearchIcon,
  TasksTabIcon,
} from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

export function MobileTasksTab({
  store,
  onOpenMatter,
  onOpenNewTask,
  onOpenOrgSwitcher,
}: {
  store: MobileWorkspaceStore;
  onOpenMatter: (taskId: string) => void;
  onOpenNewTask: (projectId?: string) => void;
  onOpenOrgSwitcher: () => void;
}) {
  const { tr } = useI18n();
  const [filter, setFilter] = useState<MobileTaskFilter>("all");
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const [showSearch, setShowSearch] = useState(false);
  const [query, setQuery] = useState("");
  const [projectSheetOpen, setProjectSheetOpen] = useState(false);

  const activeProjects = useMemo(
    () => store.projects.filter((p) => !p.archived),
    [store.projects],
  );

  const { items, counts } = useMemo(
    () =>
      filterMobileMatters({
        matters: store.matters,
        filter,
        projectId: projectFilter,
        query,
        agentsById: store.agentsById,
      }),
    [store.matters, filter, projectFilter, query, store.agentsById],
  );

  const pendingApprovalsByMatter = useMemo(() => {
    const map = new Map<string, number>();
    for (const ap of store.pendingApprovals) {
      const key = ap.rootTaskId || ap.taskId;
      if (key) map.set(key, (map.get(key) ?? 0) + 1);
    }
    return map;
  }, [store.pendingApprovals]);

  const filterChips: Array<{ id: MobileTaskFilter; label: string; count: number }> = [
    { id: "all", label: tr("全部", "All"), count: counts.all },
    { id: "my_turn", label: tr("待处理", "My Turn"), count: counts.my_turn },
    { id: "in_progress", label: tr("进行中", "Running"), count: counts.in_progress },
    { id: "waiting", label: tr("搁置", "Waiting"), count: counts.waiting },
    { id: "closed", label: tr("已完成", "Done"), count: counts.closed },
  ];

  const selectedProjectLabel = projectFilter === "all"
    ? tr("全部项目", "All Projects")
    : projectFilter === "unassigned"
      ? tr("未归属", "Unassigned")
      : findProjectName(activeProjects, projectFilter) ?? tr("项目", "Project");

  return (
    <>
      <MobileNavBar
        left={
          store.activeOrg ? (
            <button
              type="button"
              className="m-org-pill-btn"
              onClick={onOpenOrgSwitcher}
              aria-label={tr("切换工作空间", "Switch workspace")}
            >
              <span className="m-org-dot" style={{ background: store.activeOrg.color || "var(--m-accent)" }} />
              <span>{store.activeOrg.name}</span>
              <ChevronDownIcon />
            </button>
          ) : null
        }
        title={tr("任务", "Tasks")}
        right={
          <>
            <button
              type="button"
              className="m-nav-icon-btn"
              aria-label={tr("搜索任务", "Search tasks")}
              onClick={() => {
                setShowSearch((prev) => {
                  if (prev) setQuery("");
                  return !prev;
                });
              }}
            >
              <SearchIcon />
            </button>
            <button
              type="button"
              className="m-nav-icon-btn is-accent"
              aria-label={tr("新建任务", "New task")}
              onClick={() => onOpenNewTask(projectFilter)}
            >
              <PlusIcon />
            </button>
          </>
        }
      />

      {showSearch && (
        <div className="m-search-wrap">
          <div className="m-search-box">
            <SearchIcon />
            <input
              type="search"
              placeholder={tr("搜索任务标题、摘要或伙伴", "Search tasks or partners")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoFocus
            />
            {query && (
              <button
                type="button"
                className="m-search-clear"
                aria-label={tr("清空", "Clear")}
                onClick={() => setQuery("")}
              >
                ×
              </button>
            )}
          </div>
        </div>
      )}

      <div className="m-chip-rail" role="tablist" aria-label={tr("任务筛选", "Task filters")}>
        {activeProjects.length > 0 && (
          <button
            type="button"
            className={`m-chip${projectFilter !== "all" ? " is-active" : ""}`}
            onClick={() => setProjectSheetOpen(true)}
          >
            <span>{selectedProjectLabel}</span>
            <ChevronDownIcon />
          </button>
        )}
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

      <div className="m-scroll">
        <div className="m-tab-scroll-pad">
          {store.loading ? (
            <div className="m-empty">
              <span className="m-spinner" />
              <p>{tr("正在同步云端任务…", "Syncing tasks…")}</p>
            </div>
          ) : items.length === 0 ? (
            <div className="m-empty">
              <div className="m-empty-icon">
                <TasksTabIcon active />
              </div>
              <h3>
                {query
                  ? tr("没有匹配的任务", "No matching tasks")
                  : filter === "my_turn"
                    ? tr("当前没有待处理的任务", "Nothing needs your attention")
                    : tr("还没有任务", "No Tasks Yet")}
              </h3>
              <p>
                {tr(
                  "点击右上角「+」即可随时布置任务，即使电脑休眠也会排队并在上线后自动执行。",
                  "Tap + to create a task anytime. Even if your desktop is asleep, it queues and runs once online.",
                )}
              </p>
              <button
                type="button"
                className="m-btn m-btn-primary m-btn-sm"
                style={{ marginTop: 6 }}
                onClick={() => onOpenNewTask(projectFilter)}
              >
                <PlusIcon />
                <span>{tr("新建任务", "New Task")}</span>
              </button>
            </div>
          ) : (
            items.map((matter) => {
              const ownerId = matter.ownerAgentId || matter.task.ownerAgentId || "";
              const owner = store.agentsById.get(ownerId);
              const pendingCount = Math.max(
                matter.pendingDecisionCount ?? 0,
                pendingApprovalsByMatter.get(matter.task.id) ?? 0,
              );
              const status = describeMobileMatterStatus(matter, pendingCount);
              const projectName = findProjectName(activeProjects, matter.task.projectId);
              const updatedAt = matter.lastDeliveredAt ?? matter.task.updatedAt ?? matter.task.createdAt;

              return (
                <button
                  key={matter.task.id}
                  type="button"
                  className="m-task-card"
                  onClick={() => onOpenMatter(matter.task.id)}
                >
                  <div className="m-task-card-top">
                    <div className="m-task-card-badges">
                      {status.unseen && <span className="m-unseen-dot" aria-label={tr("未读更新", "Unread")} />}
                      <span className={`m-pill is-${status.tone}`}>
                        {status.state === "in_progress" && <span className="m-live-dot is-busy" />}
                        {status.label}
                      </span>
                      {projectName && <span className="m-pill is-muted">{projectName}</span>}
                    </div>
                    <span className="m-cell-time">{formatMobileTime(updatedAt)}</span>
                  </div>

                  <h3 className="m-task-title">{matter.task.title || tr("未命名任务", "Untitled Task")}</h3>

                  {(matter.bossSummary || matter.task.text) && (
                    <p className="m-task-summary">{matter.bossSummary || matter.task.text}</p>
                  )}

                  <div className="m-task-foot">
                    <div className="m-task-owner">
                      {owner && (
                        <MobileAvatar
                          name={owner.name}
                          emoji={resolveAgentAvatarEmoji(owner)}
                          color={owner.avatar?.color}
                          size="sm"
                        />
                      )}
                      <span>{owner?.name ?? tr("默认伙伴", "Default Partner")}</span>
                    </div>
                    <div className="m-task-meta-pills">
                      {matter.subtaskCount > 0 && (
                        <span>
                          {tr("{done}/{total} 子任务", "{done}/{total} subtasks", {
                            done: matter.progressDone,
                            total: matter.progressTotal || matter.subtaskCount,
                          })}
                        </span>
                      )}
                      {matter.artifactCount > 0 && (
                        <span>
                          📎 {matter.artifactCount}
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      <MobileBottomSheet
        open={projectSheetOpen}
        title={tr("按项目筛选", "Filter by Project")}
        onClose={() => setProjectSheetOpen(false)}
      >
        <button
          type="button"
          className={`m-action-item${projectFilter === "all" ? " is-selected" : ""}`}
          onClick={() => {
            setProjectFilter("all");
            setProjectSheetOpen(false);
          }}
        >
          <span>{tr("全部项目", "All Projects")}</span>
          {projectFilter === "all" && <CheckIcon />}
        </button>
        <button
          type="button"
          className={`m-action-item${projectFilter === "unassigned" ? " is-selected" : ""}`}
          onClick={() => {
            setProjectFilter("unassigned");
            setProjectSheetOpen(false);
          }}
        >
          <span>{tr("未归属项目", "Unassigned")}</span>
          {projectFilter === "unassigned" && <CheckIcon />}
        </button>
        {activeProjects.map((proj) => (
          <button
            key={proj.id}
            type="button"
            className={`m-action-item${projectFilter === proj.id ? " is-selected" : ""}`}
            onClick={() => {
              setProjectFilter(proj.id);
              setProjectSheetOpen(false);
            }}
          >
            <span>{proj.name}</span>
            {projectFilter === proj.id && <CheckIcon />}
          </button>
        ))}
      </MobileBottomSheet>
    </>
  );
}
