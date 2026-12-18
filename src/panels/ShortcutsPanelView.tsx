import { useMemo, useState } from "react";
import { Button, Menu, type MenuGroup } from "../../packages/ui/index.js";
import type { AgentProfile, QuickAction, TaskProject } from "../../packages/agent/protocol.ts";
import { partitionPlaybooksByScope } from "../shared/capability-scope";
import { useI18n } from "../shared/i18n";
import {
  classifyShortcutCategory,
  formatShortcutExtensionsChip,
  isDirectRunnableShortcut,
  summarizePlaybookCopy,
  type ShortcutCategoryFilter,
} from "./automation-view-model";

function MoreDotsGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="3.5" cy="8" r="1.2" />
      <circle cx="8" cy="8" r="1.2" />
      <circle cx="12.5" cy="8" r="1.2" />
    </svg>
  );
}

function ShortcutRowGlyph({ pb }: { pb: QuickAction }) {
  const category = classifyShortcutCategory(pb);
  if (category === "image") {
    return (
      <span className="pp-auto-rule-icon" data-kind="shortcut-image" aria-hidden="true">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2" />
          <circle cx="5.8" cy="6.3" r="1.1" />
          <path d="m2.8 11.4 3.1-2.8 2.4 2.1 2.2-2.2 2.7 2.9" />
        </svg>
      </span>
    );
  }
  if (category === "file") {
    return (
      <span className="pp-auto-rule-icon" data-kind="shortcut-file" aria-hidden="true">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <path d="M4.2 2.2h4.9l2.9 2.9v8.7a1.2 1.2 0 0 1-1.2 1.2H4.2A1.2 1.2 0 0 1 3 13.8V3.4a1.2 1.2 0 0 1 1.2-1.2Z" />
          <path d="M9 2.2v3h3" />
          <path d="M5.5 8.5h5M5.5 11.2h3.4" />
        </svg>
      </span>
    );
  }
  if (category === "folder") {
    return (
      <span className="pp-auto-rule-icon" data-kind="shortcut-folder" aria-hidden="true">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.2 4.2a1.4 1.4 0 0 1 1.4-1.4h2.9l1.3 1.4h4.6a1.4 1.4 0 0 1 1.4 1.4v6.2a1.4 1.4 0 0 1-1.4 1.4H3.6a1.4 1.4 0 0 1-1.4-1.4V4.2Z" />
        </svg>
      </span>
    );
  }
  return (
    <span className="pp-auto-rule-icon" data-kind="shortcut" aria-hidden="true">/</span>
  );
}

const CATEGORY_TABS: readonly { id: ShortcutCategoryFilter; zh: string; en: string }[] = [
  { id: "all", zh: "全部", en: "All" },
  { id: "text", zh: "文本", en: "Text" },
  { id: "image", zh: "图片", en: "Image" },
  { id: "file", zh: "文件", en: "File" },
  { id: "folder", zh: "文件夹", en: "Folder" },
];

export interface ShortcutsPanelViewProps {
  playbooks: readonly QuickAction[];
  projects?: readonly TaskProject[];
  agents: readonly AgentProfile[];
  query?: string;
  /** When provided, renders scoped exclusively for this project's quick actions. */
  scopeProject?: TaskProject | null;
  onCreatePlaybook?: () => void;
  onRunPlaybook?: (playbook: QuickAction) => void;
  onEditPlaybook?: (playbook: QuickAction) => void;
  onDeletePlaybook?: (playbookId: string) => Promise<void> | void;
  onPlaybookToSchedule?: (playbook: QuickAction) => void;
  onMovePlaybookProject?: (playbookId: string, targetProjectId: string | null) => Promise<void> | void;
  onOpenProjectShortcuts?: (projectId: string) => void;
  onSharePlaybook?: (playbook: QuickAction) => void;
}

export function ShortcutsPanelView({
  playbooks,
  projects = [],
  agents,
  query = "",
  scopeProject = null,
  onCreatePlaybook,
  onRunPlaybook,
  onEditPlaybook,
  onDeletePlaybook,
  onPlaybookToSchedule,
  onMovePlaybookProject,
  onOpenProjectShortcuts,
  onSharePlaybook,
}: ShortcutsPanelViewProps) {
  const { tr, isEn } = useI18n();
  const [categoryFilter, setCategoryFilter] = useState<ShortcutCategoryFilter>("all");
  const [projectGroupExpanded, setProjectGroupExpanded] = useState(false);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const projectsById = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects]);

  const partitioned = useMemo(
    () => (scopeProject ? null : partitionPlaybooksByScope(playbooks, projects)),
    [playbooks, projects, scopeProject],
  );

  const primaryPlaybooks = useMemo(
    () => (scopeProject ? playbooks : (partitioned?.globalPlaybooks ?? playbooks)),
    [playbooks, partitioned, scopeProject],
  );

  const activeProjectPlaybooks = useMemo(
    () => (scopeProject ? [] : (partitioned?.activeProjectPlaybooks ?? [])),
    [partitioned, scopeProject],
  );

  const matchQuery = (pb: QuickAction, q: string) => {
    const projName = pb.projectId ? (projectsById.get(pb.projectId)?.name ?? "") : "";
    const hay = `${pb.title} ${pb.slashSlug ?? ""} ${pb.description ?? ""} ${pb.promptTemplate ?? ""} ${projName}`.toLowerCase();
    return hay.includes(q);
  };

  const queryMatched = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return primaryPlaybooks;
    return primaryPlaybooks.filter((pb) => matchQuery(pb, q));
  }, [primaryPlaybooks, query, projectsById]);

  const matchedProjectPlaybooks = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return activeProjectPlaybooks;
    return activeProjectPlaybooks.filter((pb) => matchQuery(pb, q));
  }, [activeProjectPlaybooks, query, projectsById]);

  const categoryCounts = useMemo(() => {
    const counts: Record<ShortcutCategoryFilter, number> = {
      all: queryMatched.length,
      text: 0,
      image: 0,
      file: 0,
      folder: 0,
    };
    for (const pb of queryMatched) {
      counts[classifyShortcutCategory(pb)] += 1;
    }
    return counts;
  }, [queryMatched]);

  const filteredPlaybooks = useMemo(() => {
    if (categoryFilter === "all") return queryMatched;
    return queryMatched.filter((pb) => classifyShortcutCategory(pb) === categoryFilter);
  }, [categoryFilter, queryMatched]);

  const showProjectSection = !scopeProject && matchedProjectPlaybooks.length > 0;
  const projectSectionOpen = Boolean(query.trim()) || projectGroupExpanded;

  const renderShortcutRow = (pb: QuickAction, index: number, total: number, showProjectBadge: boolean) => {
    const pbAgent = pb.agentId ? agentsById.get(pb.agentId) : undefined;
    const pbProject = pb.projectId ? projectsById.get(pb.projectId) : undefined;
    const summary = summarizePlaybookCopy(pb);
    const extChip = pb.acceptsInput === "file" ? formatShortcutExtensionsChip(pb.acceptExtensions) : "";
    const directRunnable = isDirectRunnableShortcut(pb);
    const isConfirming = confirmDeleteId === pb.id;
    const isDeleting = deletingId === pb.id;
    const isLast = index === total - 1 && total > 2;

    const primaryActions = [
      ...(directRunnable && onEditPlaybook
        ? [{
            title: tr("编辑", "Edit"),
            onSelect: () => onEditPlaybook(pb),
          }]
        : []),
      ...(directRunnable && onPlaybookToSchedule
        ? [{
            title: tr("设为定时运行", "Schedule Recurring Run"),
            onSelect: () => onPlaybookToSchedule(pb),
          }]
        : []),
      ...(!pb.isBuiltin && onSharePlaybook
        ? [{
            title: tr("一键分享到广场 / 打包", "Share to Marketplace / Package"),
            onSelect: () => onSharePlaybook(pb),
          }]
        : []),
    ];

    const scopeActions = !pb.isBuiltin && onMovePlaybookProject
      ? [
          ...(pb.projectId
            ? [{
                title: tr("设为日常通用", "Move to General"),
                onSelect: () => { void onMovePlaybookProject(pb.id, null); },
              }]
            : []),
          ...activeProjects
            .filter((p) => p.id !== pb.projectId)
            .map((p) => ({
              title: tr("移入项目「{name}」", 'Move to Project "{name}"', { name: p.name }),
              onSelect: () => { void onMovePlaybookProject(pb.id, p.id); },
            })),
        ]
      : [];

    const menuGroups: MenuGroup[] = [
      ...(primaryActions.length > 0 ? [{ actions: primaryActions }] : []),
      ...(scopeActions.length > 0 ? [{ actions: scopeActions }] : []),
      ...(onDeletePlaybook
        ? [{
            actions: [
              {
                title: tr("删除", "Delete"),
                destructive: true,
                onSelect: () => setConfirmDeleteId(pb.id),
              },
            ],
          }]
        : []),
    ];

    return (
      <div key={pb.id} className="pp-schedule-row-group">
        <div className="pp-list-row pp-auto-rule-row">
          <div className="pp-row-lead">
            <ShortcutRowGlyph pb={pb} />
            <div className="pp-row-copy">
              <span className="pp-row-title-line">
                <span className="pp-row-title">{pb.title}</span>
                {showProjectBadge && pbProject && (
                  <button
                    type="button"
                    className="pp-shortcut-project-chip"
                    title={onOpenProjectShortcuts
                      ? tr("归属项目：{name}（点击查看项目快捷指令）", "Project: {name} (click to open project quick actions)", { name: pbProject.name })
                      : tr("归属项目：{name}", "Project: {name}", { name: pbProject.name })}
                    onClick={() => {
                      if (onOpenProjectShortcuts) onOpenProjectShortcuts(pbProject.id);
                    }}
                  >
                    <span className="pp-project-dot-xs" style={{ background: pbProject.color }} aria-hidden="true" />
                    <span>{pbProject.name}</span>
                  </button>
                )}
                {extChip && (
                  <span className="pp-auto-status-chip">{extChip}</span>
                )}
                {pb.matchApps && pb.matchApps.length > 0 && (
                  <span
                    className="pp-auto-status-chip"
                    title={tr("仅在以下应用中自动出现：{apps}", "Auto-appears only in: {apps}", { apps: pb.matchApps.join(isEn ? ", " : "、") })}
                  >
                    {tr("限 {apps}", "Only {apps}", { apps: pb.matchApps.slice(0, 2).join(isEn ? ", " : "、") })}{pb.matchApps.length > 2 ? ` +${pb.matchApps.length - 2}` : ""}
                  </span>
                )}
                {pb.matchUrlPatterns && pb.matchUrlPatterns.length > 0 && (
                  <span
                    className="pp-auto-status-chip"
                    title={tr("仅在匹配以下网址时自动出现：{patterns}", "Auto-appears only when matching URLs: {patterns}", { patterns: pb.matchUrlPatterns.join(isEn ? ", " : "、") })}
                  >
                    {pb.matchUrlPatterns[0]}{pb.matchUrlPatterns.length > 1 ? ` +${pb.matchUrlPatterns.length - 1}` : ""}
                  </span>
                )}
                {pbAgent && (
                  <span className="pp-auto-badge">{pbAgent.name}</span>
                )}
                {!pb.showInContext && (
                  <span className="pp-auto-status-chip">{tr("仅对话", "Chat Only")}</span>
                )}
              </span>
              <span className="pp-row-sub">{summary}</span>
            </div>
          </div>

          <div className="pp-row-trail pp-auto-rule-trail">
            {isConfirming ? (
              <span className="pp-playbook-delete-confirm">
                <button
                  type="button"
                  className="pp-text-link"
                  disabled={isDeleting}
                  onClick={() => setConfirmDeleteId(null)}
                >
                  {tr("取消", "Cancel")}
                </button>
                <button
                  type="button"
                  className="pp-text-link"
                  data-destructive="true"
                  disabled={isDeleting}
                  onClick={() => {
                    if (!onDeletePlaybook) return;
                    setDeletingId(pb.id);
                    void Promise.resolve(onDeletePlaybook(pb.id))
                      .finally(() => {
                        setDeletingId((curr) => (curr === pb.id ? null : curr));
                        setConfirmDeleteId((curr) => (curr === pb.id ? null : curr));
                      });
                  }}
                >
                  {isDeleting ? tr("删除中…", "Deleting…") : tr("确认删除", "Confirm Delete")}
                </button>
              </span>
            ) : (
              <>
                {directRunnable && onRunPlaybook ? (
                  <Button
                    variant="glass"
                    size="small"
                    onClick={() => onRunPlaybook(pb)}
                  >
                    {tr("运行", "Run")}
                  </Button>
                ) : onEditPlaybook ? (
                  <Button
                    variant="glass"
                    size="small"
                    onClick={() => onEditPlaybook(pb)}
                  >
                    {tr("编辑", "Edit")}
                  </Button>
                ) : null}
                {menuGroups.length > 0 && (
                  <Menu
                    open={openMenuId === pb.id}
                    onOpenChange={(next) => setOpenMenuId(next ? pb.id : null)}
                    label={tr("{title} 更多操作", "More actions for {title}", { title: pb.title })}
                    placement={isLast ? "up" : "down"}
                    align="end"
                    contentClassName="pp-auto-row-menu"
                    groups={menuGroups}
                    renderAnchor={(props) => (
                      <button
                        {...props}
                        className="pp-auto-more-btn"
                        aria-label={tr("{title} 更多操作", "More actions for {title}", { title: pb.title })}
                      >
                        <MoreDotsGlyph />
                      </button>
                    )}
                  />
                )}
              </>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="pp-scroll tools-shortcuts-scroll">
      <div className="pp-scroll-centered pp-shortcuts-stage">
        <div className="pp-auto-section-bar">
          <span className="pp-auto-section-label">
            {scopeProject
              ? tr("仅「{name}」使用的快捷指令 · 在项目内输入 / 或命中本项目窗口时优先展示", 'Quick Actions for "{name}" only · Prioritized when typing / in this project or matching its window', { name: scopeProject.name })
              : tr("日常通用的快捷指令 · 在对话 `/` 和闪派中一键调用", "General Quick Actions · Trigger with one click via `/` in chat or Quick Dispatch")}
          </span>
          {primaryPlaybooks.length > 0 && (
            <span className="pp-auto-section-meta">{tr("{count} 条", filteredPlaybooks.length === 1 ? "{count} item" : "{count} items", { count: filteredPlaybooks.length })}</span>
          )}
        </div>

        {primaryPlaybooks.length > 0 && (
          <div className="pp-shortcuts-filters" role="tablist" aria-label={tr("快捷指令分类", "Quick Action categories")}>
            {CATEGORY_TABS.map((tab) => {
              const count = categoryCounts[tab.id];
              const active = categoryFilter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="pp-shortcuts-filter-pill"
                  data-active={active || undefined}
                  onClick={() => setCategoryFilter(tab.id)}
                >
                  <span>{tr(tab.zh, tab.en)}</span>
                  {count > 0 && <span className="pp-shortcuts-filter-count">{count}</span>}
                </button>
              );
            })}
          </div>
        )}

        {filteredPlaybooks.length === 0 ? (
          <div className="pp-shortcuts-empty">
            <p className="pp-shortcuts-empty-copy">
              {query.trim()
                ? (scopeProject
                  ? tr("没有找到包含「{query}」的项目快捷指令。", 'No project Quick Actions matching "{query}".', { query: query.trim() })
                  : tr("没有找到包含「{query}」的通用快捷指令。", 'No general Quick Actions matching "{query}".', { query: query.trim() }))
                : categoryFilter !== "all"
                  ? tr("该分类下暂无快捷指令。", "No Quick Actions in this category yet.")
                  : scopeProject
                    ? tr("为「{name}」沉淀专属高频 AI 指令（如按项目规范梳理需求、生成发版清单），在项目内输入 / 优先展示。", 'Save dedicated AI Quick Actions for "{name}" (such as organizing specs by project conventions or generating release checklists). Prioritized when typing / inside this project.', { name: scopeProject.name })
                    : tr("把常用的提问、翻译、识图或固定步骤保存为快捷指令，在对话 / 与闪派中一键调用。", "Save frequent prompts, translations, image analyses, or repeatable workflows as Quick Actions to trigger with one click via / in chat or Quick Dispatch.")}
            </p>
            {!query.trim() && categoryFilter === "all" && onCreatePlaybook && (
              <Button variant="glass" size="small" onClick={onCreatePlaybook}>
                {scopeProject ? tr("+ 新建项目快捷指令", "+ New Project Quick Action") : tr("+ 新建快捷指令", "+ New Quick Action")}
              </Button>
            )}
          </div>
        ) : (
          <div className="pp-section-card pp-auto-rule-list">
            {filteredPlaybooks.map((pb, index) => renderShortcutRow(pb, index, filteredPlaybooks.length, false))}
          </div>
        )}

        {showProjectSection && (
          <div className="pp-shortcuts-project-section">
            <button
              type="button"
              className="pp-shortcuts-project-toggle"
              aria-expanded={projectSectionOpen}
              onClick={() => setProjectGroupExpanded((v) => !v)}
            >
              <svg
                className="pp-task-rail-chevron"
                data-expanded={projectSectionOpen || undefined}
                width="10"
                height="10"
                viewBox="0 0 12 12"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M4.3 2.5 7.8 6 4.3 9.5" />
              </svg>
              <span>{tr("项目专属指令", "Project-Specific Quick Actions")}</span>
              <span className="pp-project-rail-count" data-muted="true">{matchedProjectPlaybooks.length}</span>
              <span className="pp-shortcuts-project-hint">{tr("仅在对应项目内优先展示，可随时移回日常通用", "Prioritized only inside their project; can be moved back to General anytime")}</span>
            </button>

            {projectSectionOpen && (
              <div className="pp-section-card pp-auto-rule-list">
                {matchedProjectPlaybooks.map((pb, index) => (
                  renderShortcutRow(pb, index, matchedProjectPlaybooks.length, true)
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
