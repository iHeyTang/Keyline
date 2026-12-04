import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import type {
  AgentProfile, InboxItem, InboxItemKind, MatterDocument,
} from "../../packages/agent/protocol.ts";
import { DocumentSidebar, formatRelativeDay } from "./DocumentSidebar";
import { DeskHeader } from "./DeskHeader";
import { DecisionCard } from "./PaperclipViews";

type InboxFilter = "pending" | InboxItemKind | "history";

const KIND_META: Record<InboxItemKind, { label: string; dot: "warn" | "busy" | "ready" }> = {
  decision: { label: "待拍板", dot: "warn" },
  plan_review: { label: "待批计划", dot: "busy" },
  matter_completed: { label: "已交付", dot: "ready" },
};

export function InboxView({
  pendingItems,
  agents,
  onRefresh,
  onResolveApproval,
  onOpenMatter,
  onOpenLink,
}: {
  pendingItems: InboxItem[];
  agents: AgentProfile[];
  onRefresh: () => Promise<void> | void;
  onResolveApproval: (approvalId: string, status: "approved" | "rejected", chosenOptionId?: string, note?: string) => Promise<void> | void;
  onOpenMatter: (rootTaskId: string) => void;
  onOpenLink: (url: string) => void;
}) {
  const [filter, setFilter] = useState<InboxFilter>("pending");
  const [allItems, setAllItems] = useState<InboxItem[]>(pendingItems);
  const [selectedId, setSelectedId] = useState<string>("");
  const [dismissing, setDismissing] = useState(false);

  const agentsById = useMemo(
    () => new Map(agents.map((a) => [a.id, a])),
    [agents],
  );

  useEffect(() => {
    if (filter !== "history") {
      setAllItems(pendingItems);
      return;
    }
    let active = true;
    void invoke<InboxItem[]>("agent_workspace_rpc", {
      method: "inbox_list",
      args: { includeResolved: true },
    })
      .then((list) => {
        if (active && Array.isArray(list)) setAllItems(list);
      })
      .catch(() => {
        if (active) setAllItems(pendingItems);
      });
    return () => { active = false; };
  }, [filter, pendingItems]);

  const filteredItems = useMemo(() => {
    if (filter === "history") return allItems.filter((i) => i.status === "resolved");
    if (filter === "pending") return allItems.filter((i) => i.status === "pending");
    return allItems.filter((i) => i.status === "pending" && i.kind === filter);
  }, [allItems, filter]);

  const selected = useMemo(
    () => filteredItems.find((i) => i.id === selectedId) ?? filteredItems[0] ?? null,
    [filteredItems, selectedId],
  );

  const counts = useMemo(() => ({
    pending: pendingItems.length,
    decision: pendingItems.filter((i) => i.kind === "decision").length,
    plan_review: pendingItems.filter((i) => i.kind === "plan_review").length,
    matter_completed: pendingItems.filter((i) => i.kind === "matter_completed").length,
  }), [pendingItems]);

  const handleDismiss = async (itemId: string) => {
    if (dismissing) return;
    setDismissing(true);
    try {
      await invoke("agent_workspace_rpc", {
        method: "inbox_dismiss",
        args: { itemId },
      });
      await onRefresh();
    } finally {
      setDismissing(false);
    }
  };

  return (
    <div className="pp-view-shell">
      <DeskHeader
        title="收件箱"
        actions={<Button variant="glass" onClick={() => { void onRefresh(); }}>刷新</Button>}
      />

      <div className="pp-subnav-bar">
        <div className="pp-filter-tabs" role="tablist" aria-label="筛选收件箱分类">
          {([
            ["pending", "待处理", counts.pending],
            ["decision", "决策", counts.decision],
            ["plan_review", "计划", counts.plan_review],
            ["matter_completed", "交付", counts.matter_completed],
            ["history", "已处理", 0],
          ] as const).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              role="tab"
              className="pp-filter-tab"
              aria-selected={filter === key}
              onClick={() => setFilter(key)}
            >
              <span>{label}</span>
              {count > 0 && <span className="pp-filter-count">{count}</span>}
            </button>
          ))}
        </div>
      </div>

      {filteredItems.length === 0 ? (
        <div className="pp-tools-empty-stage">
          <div className="pp-empty-note">
            {filter === "history" ? "暂无已处理记录。" : "暂无待处理事项。"}
          </div>
        </div>
      ) : (
        <div className="pp-tools-split">
          <section className="pp-stage pp-tools-catalog" aria-label="收件箱列表">
            <div className="pp-scroll" data-tight="true">
              <div className="pp-section-card">
                {filteredItems.map((item) => {
                  const isSelected = selected?.id === item.id;
                  const meta = KIND_META[item.kind];
                  const agent = item.agentId ? agentsById.get(item.agentId) : undefined;
                  return (
                    <div
                      key={item.id}
                      className="pp-list-row pp-tool-row"
                      data-selected={isSelected || undefined}
                      onClick={() => setSelectedId(item.id)}
                    >
                      <div className="pp-row-lead">
                        <span
                          className="pp-dot"
                          data-state={item.status === "resolved" ? "offline" : meta.dot}
                        />
                        <div className="pp-row-copy">
                          <span className="pp-row-title">{item.title}</span>
                          <span className="pp-row-sub">
                            {agent ? `${agent.name} · ` : ""}
                            {item.summary}
                          </span>
                        </div>
                      </div>
                      <div className="pp-row-trail">
                        <span className="pp-matter-time">{formatRelativeDay(item.updatedAt)}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>

          <section className="pp-tools-workspace" aria-label="收件箱处理面板">
            {!selected ? null : selected.kind === "plan_review" && selected.document ? (
              <DocumentSidebar
                documents={[selected.document]}
                activeDocId={selected.document.id}
                agentsById={agentsById}
                defaultChannelId={selected.channelId}
                defaultRootTaskId={selected.rootTaskId}
                embedded
                onSelectDoc={() => {}}
                onDocumentChanged={async (_doc: MatterDocument) => {
                  await onRefresh();
                }}
                onOpenLink={onOpenLink}
              />
            ) : selected.kind === "decision" && selected.approval ? (
              <div className="pp-tools-config-scroll">
                <div className="pp-inbox-detail-head">
                  <h2 className="pp-insp-title">{selected.title}</h2>
                  <span className="pp-matter-time">{formatRelativeDay(selected.updatedAt)}</span>
                </div>
                <DecisionCard
                  approval={selected.approval}
                  agent={agentsById.get(selected.approval.agentId)}
                  onResolve={(id, status, chosenOptionId, note) => {
                    void onResolveApproval(id, status, chosenOptionId, note);
                  }}
                  onOpenMatter={onOpenMatter}
                />
              </div>
            ) : selected.kind === "matter_completed" && selected.matter ? (
              <div className="pp-tools-config-scroll">
                <div className="pp-inbox-detail-head">
                  <h2 className="pp-insp-title">{selected.matter.task.title}</h2>
                  <span className="pp-phase-pill" data-tone="ready">已交付</span>
                </div>
                <p className="pp-decision-summary">
                  {selected.matter.bossSummary || selected.matter.task.result?.text || "已完成该任务。"}
                </p>
                <div className="pp-insp-group">
                  <div className="pp-kv-row">
                    <span className="pp-kv-key">负责人</span>
                    <span className="pp-kv-val">{agentsById.get(selected.matter.ownerAgentId)?.name ?? "智能体"}</span>
                  </div>
                  {selected.matter.progressTotal > 1 && (
                    <div className="pp-kv-row">
                      <span className="pp-kv-key">进度</span>
                      <span className="pp-kv-val pp-mono">
                        {selected.matter.progressDone}/{selected.matter.progressTotal}
                      </span>
                    </div>
                  )}
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="pp-btn-primary"
                    onClick={() => onOpenMatter(selected.matter!.task.id)}
                  >
                    查看详情 →
                  </button>
                  {selected.status === "pending" && (
                    <Button
                      variant="glass"
                      disabled={dismissing}
                      onClick={() => { void handleDismiss(selected.id); }}
                    >
                      标记已阅
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <div className="pp-tools-config-scroll">
                <h2 className="pp-insp-title">{selected.title}</h2>
                <p className="pp-decision-summary">{selected.summary}</p>
                {selected.rootTaskId && (
                  <button type="button" className="pp-btn-primary" onClick={() => onOpenMatter(selected.rootTaskId!)}>
                    打开任务 →
                  </button>
                )}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
