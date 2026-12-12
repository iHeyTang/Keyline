import { useMemo, useState } from "react";
import { Button, Menu, type MenuGroup } from "../../packages/ui/index.js";
import type { AgentProfile, QuickAction } from "../../packages/agent/protocol.ts";
import { summarizePlaybookCopy } from "./automation-view-model";

function MoreDotsGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="3.5" cy="8" r="1.2" />
      <circle cx="8" cy="8" r="1.2" />
      <circle cx="12.5" cy="8" r="1.2" />
    </svg>
  );
}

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
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  const filteredPlaybooks = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return playbooks;
    return playbooks.filter((pb) => {
      const hay = `${pb.title} ${pb.slashSlug ?? ""} ${pb.description ?? ""} ${pb.promptTemplate ?? ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [playbooks, query]);

  return (
    <div className="pp-scroll tools-shortcuts-scroll">
      <div className="pp-scroll-centered pp-shortcuts-stage">
        <div className="pp-auto-section-bar">
          <span className="pp-auto-section-label">在对话中输入 / 即可随时调用</span>
          {playbooks.length > 0 && (
            <span className="pp-auto-section-meta">{filteredPlaybooks.length} 条</span>
          )}
        </div>

        {filteredPlaybooks.length === 0 ? (
          <div className="pp-shortcuts-empty">
            <p className="pp-shortcuts-empty-copy">
              {query.trim()
                ? `没有找到包含「${query.trim()}」的快捷指令。`
                : "把常用的提问或固定步骤保存为快捷指令，在任意对话输入 / 就能一键调用。"}
            </p>
            {!query.trim() && onCreatePlaybook && (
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
              const isConfirming = confirmDeleteId === pb.id;
              const isDeleting = deletingId === pb.id;
              const isLast = index === filteredPlaybooks.length - 1 && filteredPlaybooks.length > 2;

              const menuGroups: MenuGroup[] = [
                {
                  actions: [
                    ...(onEditPlaybook
                      ? [{
                          title: "编辑",
                          onSelect: () => onEditPlaybook(pb),
                        }]
                      : []),
                    ...(onPlaybookToSchedule
                      ? [{
                          title: "设为定时运行",
                          onSelect: () => onPlaybookToSchedule(pb),
                        }]
                      : []),
                  ],
                },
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
                      <span className="pp-auto-rule-icon" data-kind="shortcut" aria-hidden="true">/</span>
                      <div className="pp-row-copy">
                        <span className="pp-row-title-line">
                          <span className="pp-row-title">{pb.title}</span>
                          {pbAgent && (
                            <span className="pp-auto-badge">{pbAgent.name}</span>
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
                          {onRunPlaybook && (
                            <Button
                              variant="glass"
                              size="small"
                              onClick={() => onRunPlaybook(pb)}
                            >
                              运行
                            </Button>
                          )}
                          {(onEditPlaybook || onPlaybookToSchedule || onDeletePlaybook) && (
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
