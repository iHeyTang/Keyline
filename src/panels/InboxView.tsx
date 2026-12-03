import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState } from "react";
import { Button, SegmentedCapsule } from "../../packages/ui/index.js";
import type {
  AgentProfile, InboxItem, InboxItemKind, MatterDocument,
} from "../../packages/agent/protocol.ts";
import { DocumentSidebar, formatRelativeDay } from "./DocumentSidebar";
import { agentCode, agentTone, DecisionCard } from "./PaperclipViews";

type InboxFilter = "pending" | InboxItemKind | "history";

const KIND_META: Record<InboxItemKind, { label: string; tone: "warn" | "busy" | "ok" }> = {
  decision: { label: "待拍板", tone: "warn" },
  plan_review: { label: "待批计划", tone: "busy" },
  matter_completed: { label: "已交付", tone: "ok" },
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

  // Sync live pending items; fetch full history when "history" tab is opened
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
      <div className="pp-tools-split">
        {/* Left Inbox Feed */}
        <section className="pp-stage pp-tools-catalog" aria-label="待你处理收件箱">
          <header className="pp-pane-head">
            <div className="pp-header-drag" data-tauri-drag-region aria-hidden="true" />
            <div className="pp-pane-head-copy">
              <h1 className="pp-pane-head-title">待办收件箱</h1>
              <p className="pp-pane-head-sub">
                只汇总需要你拍板的决策、待审计划与已完成交付，零子任务噪音
              </p>
            </div>
            <div className="pp-pane-head-actions">
              <Button variant="glass" onClick={() => { void onRefresh(); }}>刷新</Button>
            </div>
          </header>

          <div className="pp-tools-toolbar">
            <SegmentedCapsule aria-label="筛选收件箱分类">
              <Button variant="capsule" aria-pressed={filter === "pending"} onClick={() => setFilter("pending")}>
                待处理 {counts.pending > 0 ? counts.pending : ""}
              </Button>
              <Button variant="capsule" aria-pressed={filter === "decision"} onClick={() => setFilter("decision")}>
                决策 {counts.decision > 0 ? counts.decision : ""}
              </Button>
              <Button variant="capsule" aria-pressed={filter === "plan_review"} onClick={() => setFilter("plan_review")}>
                计划 {counts.plan_review > 0 ? counts.plan_review : ""}
              </Button>
              <Button variant="capsule" aria-pressed={filter === "matter_completed"} onClick={() => setFilter("matter_completed")}>
                交付 {counts.matter_completed > 0 ? counts.matter_completed : ""}
              </Button>
              <Button variant="capsule" aria-pressed={filter === "history"} onClick={() => setFilter("history")}>
                已处理
              </Button>
            </SegmentedCapsule>
          </div>

          <div className="pp-scroll">
            {filteredItems.length === 0 ? (
              <div className="pp-section-card">
                <div className="pp-empty-note" style={{ padding: "28px 16px" }}>
                  {filter === "history"
                    ? "暂无已处理的历史收件箱记录。"
                    : "全部清空！当前没有需要你拍板或审阅的事项，专家团正在后台安静推进。"}
                </div>
              </div>
            ) : (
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
                        <span className="pp-conv-avatar" data-size="sm" data-tone={agentTone(agent)} aria-hidden="true">
                          <span>{agent ? agentCode(agent) : "PM"}</span>
                        </span>
                        <div className="pp-row-copy">
                          <div className="pp-tool-title-line">
                            <span className="pp-row-title">{item.title}</span>
                            <span className="pp-doc-status-chip" data-tone={item.status === "resolved" ? "muted" : meta.tone}>
                              {item.status === "resolved" ? "已处理" : meta.label}
                            </span>
                          </div>
                          <span className="pp-row-sub">
                            {agent ? `${agent.name} · ` : ""}
                            {item.summary}
                          </span>
                        </div>
                      </div>
                      <div className="pp-row-trail">
                        <span className="pp-mono" style={{ fontSize: 11, color: "var(--keyline-text-secondary)" }}>
                          {formatRelativeDay(item.updatedAt)}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* Right Detail / Action Pane */}
        <section className="pp-tools-workspace" aria-label="收件箱处理面板">
          {!selected ? (
            <div className="pp-tools-empty-stage">
              <div className="pp-empty-note">点击左侧待办项即可直接审阅计划、拍板决策或验收交付成果。</div>
            </div>
          ) : selected.kind === "plan_review" && selected.document ? (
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
                <h2 className="pp-tools-ws-title">{selected.title}</h2>
                <span className="pp-mono pp-tool-ver">{formatRelativeDay(selected.updatedAt)}</span>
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
                <h2 className="pp-tools-ws-title">{selected.matter.task.title}</h2>
                <span className="pp-doc-status-chip" data-tone="ok">已完成交付</span>
              </div>
              <div className="pp-xray-card">
                <div className="pp-insp-heading">负责人交付摘要</div>
                <p className="pp-decision-summary" style={{ marginTop: 6 }}>
                  {selected.matter.bossSummary || selected.matter.task.result?.text || "负责人已完成该事项。"}
                </p>
                <div className="pp-kv-row" style={{ marginTop: 12 }}>
                  <span className="pp-kv-key">牵头负责人</span>
                  <span className="pp-kv-val">{agentsById.get(selected.matter.ownerAgentId)?.name ?? "总控"}</span>
                </div>
                <div className="pp-kv-row">
                  <span className="pp-kv-key">推进进度</span>
                  <span className="pp-kv-val pp-mono">
                    {selected.matter.progressDone}/{selected.matter.progressTotal} 步
                  </span>
                </div>
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="pp-btn-primary"
                  onClick={() => onOpenMatter(selected.matter!.task.id)}
                >
                  查看完整交付与复盘 →
                </button>
                {selected.status === "pending" && (
                  <Button
                    variant="glass"
                    disabled={dismissing}
                    onClick={() => { void handleDismiss(selected.id); }}
                  >
                    标记已阅（移出待办）
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <div className="pp-tools-empty-stage">
              <div className="pp-empty-note">该条目内容暂不可用。</div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
