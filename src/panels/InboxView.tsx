import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import type {
  AgentProfile, Artifact, InboxItem, InboxItemKind, MatterDocument, MatterXray,
} from "../../packages/agent/protocol.ts";
import { extractReadableSummary, stripAgentDirectives } from "../../packages/agent/text-sanitize.ts";
import { formatDurationMs } from "../shared/matter-dag-layout";
import { AgentArtifactCard, AgentArtifactPreview, type AgentArtifactFile } from "./AgentArtifactPreview";
import { AgentMarkdown } from "./AgentMarkdown";
import { DocumentSidebar, formatRelativeDay } from "./DocumentSidebar";
import { DeskHeader } from "./DeskHeader";
import { agentCode, agentTone, DecisionCard } from "./PaperclipViews";

type InboxFilter = "pending" | "history";

const KIND_META: Record<
  InboxItemKind,
  {
    pendingLabel: string;
    resolvedLabel: string;
    tone: "warn" | "busy" | "ready";
    pendingHint: string;
  }
> = {
  decision: {
    pendingLabel: "待拍板",
    resolvedLabel: "已拍板",
    tone: "warn",
    pendingHint: "伙伴在推进过程中遇到需要你确认的事项，拍板后将继续执行。",
  },
  plan_review: {
    pendingLabel: "待审方案",
    resolvedLabel: "已审阅",
    tone: "busy",
    pendingHint: "伙伴已提交执行计划，审阅通过后将按方案推进。",
  },
  matter_completed: {
    pendingLabel: "待验收",
    resolvedLabel: "已验收",
    tone: "ready",
    pendingHint: "伙伴已交付成果，你可以直接在这里查看汇报与产物，确认后标记已阅。",
  },
};

function formatClockStamp(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  if (sameDay) return `今天 ${hh}:${mm}`;
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${month}/${day} ${hh}:${mm}`;
}

function summarizePendingKinds(items: InboxItem[]): string {
  let decisions = 0;
  let plans = 0;
  let deliveries = 0;
  for (const item of items) {
    if (item.kind === "decision") decisions += 1;
    else if (item.kind === "plan_review") plans += 1;
    else deliveries += 1;
  }
  const parts: string[] = [];
  if (decisions > 0) parts.push(`${decisions} 项待拍板`);
  if (plans > 0) parts.push(`${plans} 份待审方案`);
  if (deliveries > 0) parts.push(`${deliveries} 项待验收`);
  return parts.join(" · ");
}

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
  const [previewArtifact, setPreviewArtifact] = useState<AgentArtifactFile | null>(null);
  const [extraArtifactsByMatter, setExtraArtifactsByMatter] = useState<Record<string, Artifact[]>>({});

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
    return allItems.filter((i) => i.status === "pending");
  }, [allItems, filter]);

  const selected = useMemo(
    () => filteredItems.find((i) => i.id === selectedId) ?? filteredItems[0] ?? null,
    [filteredItems, selectedId],
  );

  const unreadDeliveries = useMemo(
    () => pendingItems.filter((item) => item.kind === "matter_completed" && item.status === "pending"),
    [pendingItems],
  );

  // If a completed matter has subtask artifacts not present directly on the root task result, load them via matter_xray.
  const selectedMatterId = selected?.kind === "matter_completed" ? selected.matter?.task.id : undefined;
  const selectedMatterArtifactCount = selected?.kind === "matter_completed" ? (selected.matter?.artifactCount ?? 0) : 0;
  const selectedDirectArtifacts = selected?.kind === "matter_completed"
    ? (selected.matter?.task.result?.artifacts ?? [])
    : [];

  useEffect(() => {
    if (!selectedMatterId) return;
    if (selectedMatterArtifactCount <= selectedDirectArtifacts.length) return;
    if (extraArtifactsByMatter[selectedMatterId]) return;
    let active = true;
    void invoke<MatterXray>("agent_workspace_rpc", {
      method: "matter_xray",
      args: { taskId: selectedMatterId },
    })
      .then((xray) => {
        if (active && Array.isArray(xray?.artifacts)) {
          setExtraArtifactsByMatter((prev) => ({ ...prev, [selectedMatterId]: xray.artifacts }));
        }
      })
      .catch(() => {});
    return () => { active = false; };
  }, [selectedMatterId, selectedMatterArtifactCount, selectedDirectArtifacts.length, extraArtifactsByMatter]);

  const selectedArtifacts = useMemo(() => {
    if (!selectedMatterId) return [];
    const merged = new Map<string, Artifact>();
    for (const art of selectedDirectArtifacts) merged.set(art.id, art);
    for (const art of extraArtifactsByMatter[selectedMatterId] ?? []) merged.set(art.id, art);
    return Array.from(merged.values());
  }, [selectedMatterId, selectedDirectArtifacts, extraArtifactsByMatter]);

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

  const handleMarkAllDeliveriesRead = async () => {
    if (dismissing || unreadDeliveries.length === 0) return;
    setDismissing(true);
    try {
      await invoke("agent_workspace_rpc", {
        method: "inbox_dismiss",
        args: { itemIds: unreadDeliveries.map((i) => i.id) },
      });
      await onRefresh();
    } finally {
      setDismissing(false);
    }
  };

  const handleOpenCompletedMatter = (item: InboxItem, matterTaskId: string) => {
    if (item.status === "pending" && item.kind === "matter_completed") {
      void invoke("agent_workspace_rpc", {
        method: "inbox_dismiss",
        args: { itemId: item.id },
      }).then(() => onRefresh()).catch(() => {});
    }
    onOpenMatter(matterTaskId);
  };

  const pendingBreakdown = useMemo(() => summarizePendingKinds(pendingItems), [pendingItems]);

  return (
    <div className="pp-view-shell">
      <DeskHeader
        title="收件箱"
        subtitle="需要你拍板、审阅方案或验收的交付会汇总在这里"
        actions={(
          <>
            {unreadDeliveries.length > 0 && (
              <Button
                variant="glass"
                disabled={dismissing}
                onClick={() => { void handleMarkAllDeliveriesRead(); }}
              >
                全部验收已读
              </Button>
            )}
            <Button variant="glass" onClick={() => { void onRefresh(); }}>刷新</Button>
          </>
        )}
      />

      <div className="pp-subnav-bar pp-inbox-subnav">
        <div className="pp-filter-tabs" role="tablist" aria-label="筛选收件箱分类">
          {([
            ["pending", "待处理", pendingItems.length],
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
        {filter === "pending" && pendingBreakdown && (
          <span className="pp-inbox-breakdown">{pendingBreakdown}</span>
        )}
      </div>

      {filteredItems.length === 0 ? (
        <div className="pp-tools-empty-stage">
          <div className="pp-inbox-empty-card">
            <div className="pp-inbox-empty-title">
              {filter === "history" ? "暂无已处理记录" : "收件箱已清空"}
            </div>
            <p className="pp-inbox-empty-desc">
              {filter === "history"
                ? "你已拍板、已审阅或已验收的事项会归档在这里，方便随时回看。"
                : "目前没有阻塞待拍板的决策或未验收交付。伙伴需要你确认或完成任务时会自动出现在这里。"}
            </p>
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
                  const isResolved = item.status === "resolved";
                  const badgeLabel = isResolved ? meta.resolvedLabel : meta.pendingLabel;
                  const cleanTitle = item.title.replace(/^(?:已交付|审阅计划)：\s*/, "");
                  const cleanSummary = extractReadableSummary(item.summary, 120)
                    || (item.kind === "matter_completed" ? "伙伴已完成交付，点击查看完整汇报" : "");
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className="pp-inbox-list-item"
                      data-selected={isSelected || undefined}
                      onClick={() => setSelectedId(item.id)}
                    >
                      <div className="pp-inbox-item-top">
                        <span
                          className="pp-inbox-kind-pill"
                          data-tone={isResolved ? "muted" : meta.tone}
                        >
                          {badgeLabel}
                        </span>
                        {agent && <span className="pp-inbox-item-agent">{agent.name}</span>}
                        <span className="pp-inbox-item-time">{formatRelativeDay(item.updatedAt)}</span>
                      </div>
                      <div className="pp-inbox-item-title">{cleanTitle}</div>
                      {cleanSummary && (
                        <div className="pp-inbox-item-excerpt">{cleanSummary}</div>
                      )}
                    </button>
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
              <div className="pp-tools-config-scroll pp-inbox-detail-scroll">
                <div className="pp-inbox-status-bar">
                  <span
                    className="pp-inbox-kind-pill"
                    data-tone={selected.approval.status === "pending" ? "warn" : "muted"}
                  >
                    {selected.approval.status === "pending" ? "待拍板" : selected.approval.status === "approved" ? "已批准" : "已驳回"}
                  </span>
                  <span className="pp-inbox-status-hint">
                    {selected.approval.status === "pending"
                      ? KIND_META.decision.pendingHint
                      : `已于 ${formatClockStamp(selected.approval.resolvedAt ?? selected.updatedAt)} 完成决策`}
                  </span>
                </div>
                {selected.approval.status === "pending" ? (
                  <DecisionCard
                    approval={selected.approval}
                    agent={agentsById.get(selected.approval.agentId)}
                    onResolve={(id, status, chosenOptionId, note) => {
                      void onResolveApproval(id, status, chosenOptionId, note);
                    }}
                    onOpenMatter={onOpenMatter}
                  />
                ) : (
                  <div className="pp-inbox-report-card">
                    <h2 className="pp-inbox-detail-title">{selected.approval.title}</h2>
                    {selected.approval.summary && (
                      <p className="pp-decision-summary">{stripAgentDirectives(selected.approval.summary)}</p>
                    )}
                    {selected.approval.chosenOptionId && (() => {
                      const chosen = selected.approval.options?.find((opt) => opt.id === selected.approval!.chosenOptionId);
                      return chosen ? (
                        <div className="pp-inbox-resolution-note">
                          <span className="pp-inbox-section-kicker">已选方案</span>
                          <p>{chosen.label}</p>
                        </div>
                      ) : null;
                    })()}
                    {selected.approval.decisionNote && (
                      <div className="pp-inbox-resolution-note">
                        <span className="pp-inbox-section-kicker">你的补充说明</span>
                        <p>{selected.approval.decisionNote}</p>
                      </div>
                    )}
                    {selected.approval.rootTaskId && (
                      <div className="pp-inbox-actions-bar">
                        <button
                          type="button"
                          className="pp-btn-primary"
                          onClick={() => onOpenMatter(selected.approval!.rootTaskId!)}
                        >
                          查看所属任务 →
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            ) : selected.kind === "matter_completed" && selected.matter ? (() => {
              const matter = selected.matter;
              const owner = agentsById.get(matter.ownerAgentId);
              const ownerName = owner?.name ?? "伙伴";
              const startedAt = matter.task.createdAt;
              const finishedAt = matter.task.finishedAt ?? matter.task.updatedAt;
              const durationMs = finishedAt > startedAt ? finishedAt - startedAt : 0;
              const rawReport = matter.task.result?.text?.trim()
                ? stripAgentDirectives(matter.task.result.text)
                : "";
              const reportMarkdown = rawReport || extractReadableSummary(matter.bossSummary, 400) || "伙伴已完成该任务。";
              const isPending = selected.status === "pending";

              return (
                <div className="pp-tools-config-scroll pp-inbox-detail-scroll">
                  <div className="pp-inbox-status-bar">
                    <span
                      className="pp-inbox-kind-pill"
                      data-tone={isPending ? "ready" : "muted"}
                    >
                      {isPending ? "待验收" : "已验收"}
                    </span>
                    <span className="pp-inbox-status-hint">
                      {isPending ? KIND_META.matter_completed.pendingHint : "该交付已标记为已阅归档"}
                    </span>
                  </div>

                  <h2 className="pp-inbox-detail-title">{matter.task.title}</h2>

                  <div className="pp-inbox-meta-strip">
                    <span className="pp-inbox-meta-chip">
                      <span
                        className="pp-avatar-xs"
                        data-tone={agentTone(owner)}
                        aria-hidden="true"
                      >
                        {owner ? agentCode(owner) : ownerName.slice(0, 1)}
                      </span>
                      <span>负责人：{ownerName}</span>
                    </span>
                    <span className="pp-inbox-meta-chip">
                      完成于 {formatClockStamp(finishedAt)}
                    </span>
                    {durationMs > 0 && (
                      <span className="pp-inbox-meta-chip pp-mono">
                        耗时 {formatDurationMs(durationMs)}
                      </span>
                    )}
                    {matter.progressTotal > 1 && (
                      <span className="pp-inbox-meta-chip pp-mono">
                        协作 {matter.progressDone}/{matter.progressTotal} 步
                      </span>
                    )}
                    {selectedArtifacts.length > 0 && (
                      <span className="pp-inbox-meta-chip">
                        {selectedArtifacts.length} 个交付文件
                      </span>
                    )}
                  </div>

                  <div className="pp-inbox-report-card">
                    <div className="pp-inbox-section-kicker">交付汇报</div>
                    <div className="pp-inbox-report-body">
                      <AgentMarkdown text={reportMarkdown} incomplete={false} onOpenLink={onOpenLink} />
                    </div>
                  </div>

                  {selectedArtifacts.length > 0 && (
                    <div className="pp-inbox-artifacts-section">
                      <div className="pp-inbox-section-kicker">
                        交付文件（{selectedArtifacts.length}）
                      </div>
                      <div className="agent-artifacts">
                        {selectedArtifacts.map((art) => (
                          <AgentArtifactCard
                            key={art.id}
                            artifact={art}
                            inlineMedia
                            onOpenPreview={setPreviewArtifact}
                          />
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="pp-inbox-actions-bar">
                    <button
                      type="button"
                      className="pp-btn-primary"
                      onClick={() => handleOpenCompletedMatter(selected, matter.task.id)}
                    >
                      {isPending ? "进入任务继续沟通 →" : "查看任务详情 →"}
                    </button>
                    {isPending && (
                      <Button
                        variant="glass"
                        disabled={dismissing}
                        onClick={() => { void handleDismiss(selected.id); }}
                      >
                        确认已阅
                      </Button>
                    )}
                  </div>
                </div>
              );
            })() : (
              <div className="pp-tools-config-scroll pp-inbox-detail-scroll">
                <h2 className="pp-inbox-detail-title">{selected.title}</h2>
                <p className="pp-decision-summary">{stripAgentDirectives(selected.summary)}</p>
                {selected.rootTaskId && (
                  <div className="pp-inbox-actions-bar">
                    <button type="button" className="pp-btn-primary" onClick={() => onOpenMatter(selected.rootTaskId!)}>
                      打开任务 →
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      )}

      {previewArtifact && (
        <Modal
          open
          className="agent-artifact-modal agent-preview-modal"
          title={previewArtifact.name}
          onCancel={() => setPreviewArtifact(null)}
        >
          <AgentArtifactPreview
            fullscreen
            artifact={previewArtifact}
            onClose={() => setPreviewArtifact(null)}
            onOpenLink={onOpenLink}
          />
        </Modal>
      )}
    </div>
  );
}
