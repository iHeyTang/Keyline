import { useMemo, useState } from "react";
import { Button, Menu, type MenuGroup } from "../../packages/ui/index.js";
import type { AgentProfile, QuickAction } from "../../packages/agent/protocol.ts";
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

const CATEGORY_TABS: readonly { id: ShortcutCategoryFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "text", label: "文本" },
  { id: "image", label: "图片" },
  { id: "file", label: "文件" },
  { id: "folder", label: "文件夹" },
];

export interface ShortcutsPanelViewProps {
  playbooks: readonly QuickAction[];
  agents: readonly AgentProfile[];
  query?: string;
  onCreatePlaybook?: () => void;
  onRunPlaybook?: (playbook: QuickAction) => void;
  onEditPlaybook?: (playbook: QuickAction) => void;
  onDeletePlaybook?: (playbookId: string) => Promise<void> | void;
  onPlaybookToSchedule?: (playbook: QuickAction) => void;
}

export function ShortcutsPanelView({
  playbooks,
  agents,
  query = "",
  onCreatePlaybook,
  onRunPlaybook,
  onEditPlaybook,
  onDeletePlaybook,
  onPlaybookToSchedule,
}: ShortcutsPanelViewProps) {
  const [categoryFilter, setCategoryFilter] = useState<ShortcutCategoryFilter>("all");
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  const queryMatched = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return playbooks;
    return playbooks.filter((pb) => {
      const hay = `${pb.title} ${pb.slashSlug ?? ""} ${pb.description ?? ""} ${pb.promptTemplate ?? ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [playbooks, query]);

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

  return (
    <div className="pp-scroll tools-shortcuts-scroll">
      <div className="pp-scroll-centered pp-shortcuts-stage">
        <div className="pp-auto-section-bar">
          <span className="pp-auto-section-label">手动一键调用的常用 AI 指令 · 在对话 `/`、右键、截屏与浮窗中统一生效</span>
          {playbooks.length > 0 && (
            <span className="pp-auto-section-meta">{filteredPlaybooks.length} 条</span>
          )}
        </div>

        {playbooks.length > 0 && (
          <div className="pp-shortcuts-filters" role="tablist" aria-label="快捷指令分类">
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
                  <span>{tab.label}</span>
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
                ? `没有找到包含「${query.trim()}」的快捷指令。`
                : categoryFilter !== "all"
                  ? "该分类下暂无快捷指令。"
                  : "把常用的提问、翻译、识图或固定步骤保存为快捷指令，在对话 / 与闪派中一键调用。"}
            </p>
            {!query.trim() && categoryFilter === "all" && onCreatePlaybook && (
              <Button variant="glass" size="small" onClick={onCreatePlaybook}>
                + 新建快捷指令
              </Button>
            )}
          </div>
        ) : (
          <div className="pp-section-card pp-auto-rule-list">
            {filteredPlaybooks.map((pb, index) => {
              const pbAgent = pb.agentId ? agentsById.get(pb.agentId) : undefined;
              const summary = summarizePlaybookCopy(pb);
              const extChip = pb.acceptsInput === "file" ? formatShortcutExtensionsChip(pb.acceptExtensions) : "";
              const directRunnable = isDirectRunnableShortcut(pb);
              const isConfirming = confirmDeleteId === pb.id;
              const isDeleting = deletingId === pb.id;
              const isLast = index === filteredPlaybooks.length - 1 && filteredPlaybooks.length > 2;

              const primaryActions = [
                ...(directRunnable && onEditPlaybook
                  ? [{
                      title: "编辑",
                      onSelect: () => onEditPlaybook(pb),
                    }]
                  : []),
                ...(directRunnable && onPlaybookToSchedule
                  ? [{
                      title: "设为定时运行",
                      onSelect: () => onPlaybookToSchedule(pb),
                    }]
                  : []),
              ];
              const menuGroups: MenuGroup[] = [
                ...(primaryActions.length > 0 ? [{ actions: primaryActions }] : []),
                ...(onDeletePlaybook
                  ? [{
                      actions: [
                        {
                          title: "删除",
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
                          {extChip && (
                            <span className="pp-auto-status-chip">{extChip}</span>
                          )}
                          {pbAgent && (
                            <span className="pp-auto-badge">{pbAgent.name}</span>
                          )}
                          {!pb.showInContext && (
                            <span className="pp-auto-status-chip">仅对话</span>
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
                            取消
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
                            {isDeleting ? "删除中…" : "确认删除"}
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
                              运行
                            </Button>
                          ) : onEditPlaybook ? (
                            <Button
                              variant="glass"
                              size="small"
                              onClick={() => onEditPlaybook(pb)}
                            >
                              编辑
                            </Button>
                          ) : null}
                          {menuGroups.length > 0 && (
                            <Menu
                              open={openMenuId === pb.id}
                              onOpenChange={(next) => setOpenMenuId(next ? pb.id : null)}
                              label={`${pb.title} 更多操作`}
                              placement={isLast ? "up" : "down"}
                              align="end"
                              contentClassName="pp-auto-row-menu"
                              groups={menuGroups}
                              renderAnchor={(props) => (
                                <button
                                  {...props}
                                  className="pp-auto-more-btn"
                                  aria-label={`${pb.title} 更多操作`}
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
            })}
          </div>
        )}
      </div>
    </div>
  );
}
