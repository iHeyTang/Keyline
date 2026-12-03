import { useEffect, useMemo, useState } from "react";
import { Button, Modal, SegmentedCapsule } from "../../packages/ui/index.js";
import type {
  AgentProfile, ApprovalRequest, Artifact, BackgroundTask,
  MatterDocument, MatterPhase, MatterSummary, MatterTimelineItem, MatterXray,
} from "../../packages/agent/protocol.ts";
import { collectDagLineage, computeMatterDagLayout, formatDurationMs } from "../shared/matter-dag-layout";
import { AgentArtifactCard, AgentArtifactPreview } from "./AgentArtifactPreview";
import { AgentMarkdown } from "./AgentMarkdown";
import { DocumentSidebar, InlineDocAttachmentCard, InlinePlanSidebarButton } from "./DocumentSidebar";
import {
  agentCode, agentTone, DecisionCard, MATTER_PHASE_META, type CliLogEntry,
} from "./PaperclipViews";

export type XrayTab = "overview" | "dag" | "handoff";

type HandoffCategory = "all" | "handoff" | "comms" | "review" | "recovery";

const exactClockFormatter = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function formatThreadTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return exactClockFormatter.format(ts);
}

const SUBTASK_STATUS_META: Record<BackgroundTask["status"], { label: string; tone: "ready" | "busy" | "warn" | "error" | "muted" }> = {
  completed: { label: "已完成", tone: "ready" },
  running: { label: "执行中", tone: "busy" },
  queued: { label: "等待前置", tone: "muted" },
  failed: { label: "受阻", tone: "error" },
  interrupted: { label: "中断", tone: "warn" },
  stopped: { label: "已停止", tone: "muted" },
};

const TIMELINE_SUBKIND_META: Record<string, { label: string; tone: "accent" | "ready" | "warn" | "purple" | "error" | "muted" }> = {
  handoff: { label: "产物交接", tone: "accent" },
  delegate: { label: "任务委派", tone: "accent" },
  question: { label: "内部求助", tone: "purple" },
  answer: { label: "内部答复", tone: "purple" },
  review_request: { label: "提交审校", tone: "purple" },
  review_verdict: { label: "审校结论", tone: "purple" },
  approved: { label: "审校通过", tone: "ready" },
  changes_requested: { label: "打回修改", tone: "warn" },
  escalated: { label: "升级处理", tone: "warn" },
  pending: { label: "待处理", tone: "warn" },
  rejected: { label: "已驳回", tone: "error" },
  status: { label: "进度同步", tone: "muted" },
  failure_report: { label: "异常回报", tone: "warn" },
  recovery_action: { label: "负责人自救", tone: "accent" },
  escalation: { label: "呈报老板", tone: "warn" },
  boss_instruction: { label: "老板指示", tone: "warn" },
  completed: { label: "完成里程碑", tone: "ready" },
};

function matchesHandoffCategory(ev: MatterTimelineItem, cat: HandoffCategory): boolean {
  if (cat === "all") return true;
  if (cat === "handoff") return ev.subKind === "handoff" || ev.kind === "subtask_event";
  if (cat === "comms") return ev.subKind === "delegate" || ev.subKind === "question" || ev.subKind === "answer" || ev.subKind === "status";
  if (cat === "review") return ev.kind === "review" || ev.subKind === "review_request" || ev.subKind === "review_verdict";
  if (cat === "recovery") {
    return ev.kind === "decision"
      || ev.subKind === "failure_report"
      || ev.subKind === "recovery_action"
      || ev.subKind === "escalation"
      || ev.subKind === "boss_instruction";
  }
  return true;
}

function isActiveMatterPhase(phase: MatterPhase): boolean {
  return phase === "triaged" || phase === "planning" || phase === "running"
    || phase === "recovering" || phase === "finalizing";
}

export function MatterXrayView({
  xray,
  fallbackMatter,
  agents,
  approvals,
  logsByRun,
  initialTab = "overview",
  onBack,
  onRefresh,
  onResolveApproval,
  onInstructMatter,
  onStopTask,
  onRetryTask,
  onLoadLogs,
  onOpenLink,
}: {
  xray?: MatterXray;
  fallbackMatter?: MatterSummary;
  agents: AgentProfile[];
  approvals: ApprovalRequest[];
  logsByRun: Record<string, CliLogEntry[]>;
  initialTab?: XrayTab;
  onBack: () => void;
  onRefresh: (rootTaskId: string) => void;
  onResolveApproval: (id: string, status: "approved" | "rejected", chosenOptionId?: string, note?: string) => void;
  onInstructMatter: (rootTaskId: string, instruction: string) => Promise<void> | void;
  onStopTask: (taskId: string) => void;
  onRetryTask: (taskId: string) => void;
  onLoadLogs: (runId: string) => void;
  onOpenLink: (url: string) => void;
}) {
  const [tab, setTab] = useState<XrayTab>(initialTab);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [dagCompact, setDagCompact] = useState(false);
  const [subtaskFilter, setSubtaskFilter] = useState<"all" | "active" | "completed" | "blocked">("all");
  const [handoffCategory, setHandoffCategory] = useState<HandoffCategory>("all");
  const [participantFilter, setParticipantFilter] = useState<string>("all");
  const [timelineTaskFilter, setTimelineTaskFilter] = useState<string | null>(null);
  const [instructionText, setInstructionText] = useState("");
  const [instructing, setInstructing] = useState(false);
  const [previewArtifact, setPreviewArtifact] = useState<Artifact | null>(null);
  const [docSidebarOpen, setDocSidebarOpen] = useState(false);
  const [activeDocId, setActiveDocId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const matter = xray?.matter ?? fallbackMatter;
  const matterId = matter?.task.id;

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab, matterId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || previewArtifact) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      e.preventDefault();
      onBack();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onBack, previewArtifact]);

  const agentsById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const subtasks = useMemo(() => xray?.subtasks ?? [], [xray?.subtasks]);
  const edges = useMemo(() => xray?.edges ?? [], [xray?.edges]);
  const timeline = useMemo(() => xray?.timeline ?? [], [xray?.timeline]);
  const artifacts = useMemo(() => xray?.artifacts ?? matter?.task.result?.artifacts ?? [], [xray?.artifacts, matter?.task.result?.artifacts]);
  const artifactsById = useMemo(() => new Map(artifacts.map((a) => [a.id, a])), [artifacts]);
  const runsByTask = xray?.runsByTask ?? {};
  const reviewsByTask = xray?.reviewsByTask ?? {};
  const subtaskById = useMemo(() => new Map(subtasks.map((s) => [s.id, s])), [subtasks]);

  const pendingDecisions = useMemo(() => {
    if (!matterId) return [];
    const fromXray = xray?.decisions.filter((d) => d.status === "pending");
    if (fromXray) return fromXray;
    return approvals.filter((a) => a.rootTaskId === matterId || a.taskId === matterId);
  }, [matterId, xray?.decisions, approvals]);

  const dagLayout = useMemo(() => computeMatterDagLayout(subtasks, edges), [subtasks, edges]);
  const effectiveSelectedNodeId = selectedNodeId && subtaskById.has(selectedNodeId)
    ? selectedNodeId
    : (dagLayout.nodes[0]?.id ?? null);
  const activeNodeLayout = useMemo(
    () => dagLayout.nodes.find((n) => n.id === effectiveSelectedNodeId) ?? null,
    [dagLayout.nodes, effectiveSelectedNodeId],
  );
  const lineage = useMemo(
    () => collectDagLineage(selectedNodeId && subtaskById.has(selectedNodeId) ? selectedNodeId : null, dagLayout.edges),
    [selectedNodeId, subtaskById, dagLayout.edges],
  );

  const filteredSubtasks = useMemo(() => dagLayout.nodes.filter((n) => {
    const st = n.task.status;
    if (subtaskFilter === "active") return st === "running" || st === "queued";
    if (subtaskFilter === "completed") return st === "completed";
    if (subtaskFilter === "blocked") return st === "failed" || st === "interrupted" || st === "stopped";
    return true;
  }), [dagLayout.nodes, subtaskFilter]);

  // Build dynamic participant filter chips from timeline records
  const participants = useMemo(() => {
    const ids = new Set<string>();
    let hasBoss = false;
    for (const ev of timeline) {
      if (ev.fromAgentId) ids.add(ev.fromAgentId);
      else hasBoss = true;
      if (ev.toAgentId) ids.add(ev.toAgentId);
    }
    const list: { id: string; label: string; agent?: AgentProfile }[] = [];
    if (hasBoss) list.push({ id: "__boss__", label: "你（老板）" });
    for (const id of ids) {
      const ag = agentsById.get(id);
      list.push({ id, label: ag?.name ?? id, agent: ag });
    }
    return list;
  }, [timeline, agentsById]);

  const filteredTimeline = useMemo(() => timeline.filter((ev) => {
    if (!matchesHandoffCategory(ev, handoffCategory)) return false;
    if (timelineTaskFilter && ev.taskId !== timelineTaskFilter) return false;
    if (participantFilter === "__boss__") return !ev.fromAgentId;
    if (participantFilter !== "all") {
      return ev.fromAgentId === participantFilter || ev.toAgentId === participantFilter;
    }
    return true;
  }), [timeline, handoffCategory, timelineTaskFilter, participantFilter]);

  const threadTimeline = useMemo(
    () => [...timeline].sort((a, b) => a.at - b.at),
    [timeline],
  );

  if (!matter) {
    return (
      <div className="pp-view-shell">
        <section className="pp-xray-shell">
          <header className="pp-pane-head">
            <div className="pp-header-drag" data-tauri-drag-region aria-hidden="true" />
            <div className="pp-pane-head-actions">
              <Button variant="glass" onClick={onBack}>← 返回任务</Button>
            </div>
          </header>
          <div className="pp-empty-note">正在读取事项透视详情…</div>
        </section>
      </div>
    );
  }

  const owner = agentsById.get(matter.ownerAgentId);
  const phaseMeta = MATTER_PHASE_META[matter.matterPhase] ?? MATTER_PHASE_META.running;
  const pct = matter.progressTotal > 0
    ? Math.round((matter.progressDone / matter.progressTotal) * 100)
    : (matter.matterPhase === "completed" ? 100 : 0);
  const collaborators = matter.collaboratorIds.map((id) => agentsById.get(id)).filter((a): a is AgentProfile => Boolean(a));
  const rootRun = runsByTask[matter.task.id];

  const sendInstruction = async () => {
    if (!instructionText.trim() || instructing) return;
    setInstructing(true);
    try {
      await onInstructMatter(matter.task.id, instructionText.trim());
      setInstructionText("");
    } finally {
      setInstructing(false);
    }
  };

  const openNodeInDag = (taskId: string) => {
    setSelectedNodeId(taskId);
    setTab("dag");
  };

  const openTaskInHandoff = (taskId: string) => {
    setTimelineTaskFilter(taskId);
    setHandoffCategory("all");
    setParticipantFilter("all");
    setTab("handoff");
  };

  const matterDocs = xray?.documents ?? [];
  const openMatterDoc = (doc: MatterDocument) => {
    setActiveDocId(doc.id);
    setDocSidebarOpen(true);
  };

  const handleCopyText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((curr) => (curr === id ? null : curr));
      }, 1500);
    } catch { /* ignore clipboard failures */ }
  };

  return (
    <div className="pp-view-shell">
      <div className="pp-xray-split-wrap" data-doc-open={docSidebarOpen || undefined}>
      <section className="pp-xray-shell" aria-label={`任务详情：${matter.task.title}`}>
        {/* Full-Width In-Panel Header with Back Button + 3-Tab Switcher */}
        <header className="pp-pane-head pp-xray-head">
          <div className="pp-header-drag" data-tauri-drag-region aria-hidden="true" />
          <div className="pp-xray-head-lead">
            <Button variant="glass" onClick={onBack} title="返回任务列表 (Esc)">
              ← 返回
            </Button>
            <span className="pp-conv-avatar" data-size="sm" data-tone={agentTone(owner)} aria-hidden="true">
              <span>{owner ? agentCode(owner) : "PM"}</span>
            </span>
            <div className="pp-pane-head-copy">
              <div className="pp-xray-title-row">
                <h1 className="pp-pane-head-title">{matter.task.title}</h1>
                <span className="pp-phase-pill" data-tone={phaseMeta.tone}>
                  <span className="pp-dot" data-state={phaseMeta.tone === "muted" ? "offline" : phaseMeta.tone} />
                  <span>{phaseMeta.label}</span>
                </span>
              </div>
              <p className="pp-pane-head-sub">
                牵头负责人：{owner?.name ?? matter.ownerAgentId}
                {collaborators.length > 0 ? ` · +${collaborators.length} 位协助` : ""}
                {` · 总进度 ${matter.progressDone}/${matter.progressTotal} (${pct}%)`}
                {rootRun ? ` · 耗时 ${formatDurationMs(rootRun.durationMs)}` : ""}
              </p>
            </div>
          </div>

          <div className="pp-pane-head-actions">
            <SegmentedCapsule aria-label="任务详情视角切换">
              <Button variant="capsule" aria-pressed={tab === "overview"} onClick={() => setTab("overview")}>
                对话与进展
              </Button>
              <Button variant="capsule" aria-pressed={tab === "dag"} onClick={() => setTab("dag")}>
                子任务与依赖 ({subtasks.length})
              </Button>
              <Button variant="capsule" aria-pressed={tab === "handoff"} onClick={() => setTab("handoff")}>
                协作与 Handoff ({timeline.length})
              </Button>
            </SegmentedCapsule>
            <Button
              variant="glass"
              aria-pressed={docSidebarOpen}
              onClick={() => setDocSidebarOpen((v) => !v)}
            >
              {docSidebarOpen ? "收起文档" : `文档 (${matterDocs.length})`}
            </Button>
            <Button variant="glass" onClick={() => onRefresh(matter.task.id)}>刷新</Button>
          </div>
        </header>

        {/* ============================================================
            TAB 1: Paperclip Live Task Thread + Properties Rail
            ============================================================ */}
        {tab === "overview" && (
          <div className="pp-xray-thread-layout">
            {/* Main Column: Live Conversational Task Thread + Pinned Composer */}
            <div className="pp-task-thread-col">
              <div className="pp-task-thread-stream" role="region" aria-label="任务对话与进展记录">
                <div className="pp-task-thread-inner">
                  {pendingDecisions.length > 0 && (
                    <div className="pp-decision-stack">
                      {pendingDecisions.map((ap) => (
                        <DecisionCard
                          key={ap.id}
                          approval={ap}
                          agent={agentsById.get(ap.agentId)}
                          onResolve={onResolveApproval}
                        />
                      ))}
                    </div>
                  )}

                  {matterDocs.length > 0 && (
                    <div className="pp-inline-doc-stack" aria-label="任务关联的计划与文档">
                      {matterDocs.map((doc) => (
                        doc.kind === "plan" ? (
                          <InlinePlanSidebarButton
                            key={doc.id}
                            doc={doc}
                            active={docSidebarOpen && activeDocId === doc.id}
                            onOpen={openMatterDoc}
                          />
                        ) : (
                          <InlineDocAttachmentCard
                            key={doc.id}
                            doc={doc}
                            active={docSidebarOpen && activeDocId === doc.id}
                            onOpen={openMatterDoc}
                          />
                        )
                      ))}
                    </div>
                  )}

                  {/* Initial Task Brief as Right-Aligned Tahoe Blue Bubble */}
                  <article className="pp-user-msg-wrap" aria-label="初始任务交代">
                    <div className="pp-chat-user-bubble">
                      <p className="pp-user-bubble-text">{matter.task.text}</p>
                    </div>
                    <time className="pp-msg-rel-time">{formatThreadTime(matter.task.createdAt)}</time>
                  </article>

                  {/* Lead Owner Current Progress Summary (when no timeline updates exist yet) */}
                  {threadTimeline.length === 0 && !matter.task.result?.text && (
                    <article className="pp-assistant-msg" aria-label={owner?.name ?? "牵头负责人"}>
                      <div className="pp-assistant-header">
                        <span className="pp-conv-avatar" data-size="xs" data-tone={agentTone(owner)} aria-hidden="true">
                          <span>{owner ? agentCode(owner) : "PM"}</span>
                        </span>
                        <strong className="pp-assistant-name">{owner?.name ?? matter.ownerAgentId}</strong>
                        <span className="pp-phase-pill" data-tone={phaseMeta.tone}>
                          <span>{phaseMeta.label}</span>
                        </span>
                      </div>
                      <div className="pp-assistant-body">
                        <AgentMarkdown text={matter.bossSummary} incomplete={isActiveMatterPhase(matter.matterPhase)} onOpenLink={onOpenLink} />
                      </div>
                      <div className="pp-assistant-foot">
                        <time className="pp-msg-rel-time">{formatThreadTime(matter.task.updatedAt)}</time>
                      </div>
                    </article>
                  )}

                  {/* Chronological Thread Stream (Boss Instructions + Agent Updates / Handoffs / Reviews) */}
                  {threadTimeline.map((ev) => {
                    const isBossMsg = ev.subKind === "boss_instruction" || !ev.fromAgentId;
                    if (isBossMsg) {
                      return (
                        <article key={ev.id} className="pp-user-msg-wrap" aria-label="你的补充指示">
                          <div className="pp-chat-user-bubble">
                            <p className="pp-user-bubble-text">{ev.body || ev.title}</p>
                          </div>
                          <time className="pp-msg-rel-time">{formatThreadTime(ev.at)}</time>
                        </article>
                      );
                    }
                    const fromAgent = ev.fromAgentId ? agentsById.get(ev.fromAgentId) : owner;
                    const toAgent = ev.toAgentId ? agentsById.get(ev.toAgentId) : undefined;
                    const kindMeta = TIMELINE_SUBKIND_META[ev.subKind] ?? { label: ev.subKind, tone: "muted" as const };
                    const linkedArtifacts = (ev.artifactIds ?? [])
                      .map((id) => artifactsById.get(id))
                      .filter((a): a is Artifact => Boolean(a));
                    const bodyText = ev.body || ev.title;
                    return (
                      <article key={ev.id} className="pp-assistant-msg" aria-label={fromAgent?.name ?? "专家"}>
                        <div className="pp-assistant-header">
                          <span className="pp-conv-avatar" data-size="xs" data-tone={agentTone(fromAgent)} aria-hidden="true">
                            <span>{fromAgent ? agentCode(fromAgent) : "AI"}</span>
                          </span>
                          <strong className="pp-assistant-name">{fromAgent?.name ?? ev.fromAgentId ?? "专家"}</strong>
                          {toAgent && (
                            <span className="pp-thread-to-chip">→ {toAgent.name}</span>
                          )}
                          <span className="pp-handoff-kind-pill" data-tone={kindMeta.tone}>
                            {kindMeta.label}
                          </span>
                        </div>
                        {ev.title && ev.body && ev.title !== ev.body && (
                          <div className="pp-thread-item-title">{ev.title}</div>
                        )}
                        <div className="pp-assistant-body">
                          <AgentMarkdown text={bodyText} incomplete={false} onOpenLink={onOpenLink} />
                        </div>
                        {linkedArtifacts.length > 0 && (
                          <div className="pp-handoff-artifacts">
                            {linkedArtifacts.map((art) => (
                              <button key={art.id} type="button" className="pp-xray-mini-btn"
                                onClick={() => setPreviewArtifact(art)}>
                                📎 {art.name}
                              </button>
                            ))}
                          </div>
                        )}
                        <div className="pp-assistant-foot">
                          <time className="pp-msg-rel-time">{formatThreadTime(ev.at)}</time>
                          <div className="pp-assistant-actions">
                            <button
                              type="button"
                              className="pp-msg-action-btn"
                              onClick={() => { void handleCopyText(ev.id, bodyText); }}
                            >
                              {copiedId === ev.id ? "已复制" : "复制"}
                            </button>
                            {ev.taskId && subtaskById.has(ev.taskId) && (
                              <button
                                type="button"
                                className="pp-msg-action-btn"
                                onClick={() => openNodeInDag(ev.taskId!)}
                              >
                                查看子任务
                              </button>
                            )}
                          </div>
                        </div>
                      </article>
                    );
                  })}

                  {/* Final Lead Owner Delivery Report */}
                  {matter.task.result?.text && (
                    <article className="pp-assistant-msg pp-thread-final-report" aria-label={`${owner?.name ?? "牵头负责人"}最终汇报`}>
                      <div className="pp-assistant-header">
                        <span className="pp-conv-avatar" data-size="xs" data-tone={agentTone(owner)} aria-hidden="true">
                          <span>{owner ? agentCode(owner) : "PM"}</span>
                        </span>
                        <strong className="pp-assistant-name">{owner?.name ?? matter.ownerAgentId}</strong>
                        <span className="pp-handoff-kind-pill" data-tone="ready">最终交付汇报</span>
                      </div>
                      <div className="pp-assistant-body">
                        <AgentMarkdown text={matter.task.result.text} incomplete={false} onOpenLink={onOpenLink} />
                      </div>
                      <div className="pp-assistant-foot">
                        <time className="pp-msg-rel-time">{formatThreadTime(matter.task.updatedAt)}</time>
                        <div className="pp-assistant-actions">
                          <button
                            type="button"
                            className="pp-msg-action-btn"
                            onClick={() => { void handleCopyText("final-report", matter.task.result?.text ?? ""); }}
                          >
                            {copiedId === "final-report" ? "已复制" : "复制正文"}
                          </button>
                        </div>
                      </div>
                    </article>
                  )}
                </div>
              </div>

              {/* Live Pinned Thread Composer */}
              {matter.matterPhase !== "cancelled" && (
                <div className="pp-task-thread-composer">
                  <div className="pp-task-composer-shell">
                    <textarea
                      rows={2}
                      className="pp-task-composer-input"
                      value={instructionText}
                      placeholder={`直接回复 ${owner?.name ?? "牵头负责人"}，补充约束、追问进度或调整方向（Enter 发送，Shift+Enter 换行）…`}
                      onChange={(e) => setInstructionText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          void sendInstruction();
                        }
                      }}
                    />
                    <div className="pp-task-composer-bar">
                      <span className="pp-task-composer-hint">
                        发送后会立即唤醒牵头负责人 {owner?.name ?? "总控"} 跟进
                      </span>
                      <button
                        type="button"
                        className="pp-btn-primary"
                        disabled={!instructionText.trim() || instructing}
                        onClick={() => { void sendInstruction(); }}
                      >
                        {instructing ? "传达中…" : "发送指示"}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Right Properties Rail: Owner, Progress, Deliverables & Quick X-Ray Jumps */}
            <aside className="pp-task-props-rail" aria-label="任务属性与产物">
              <div className="pp-xray-card">
                <div className="pp-section-label">
                  <span>任务属性</span>
                  <span className="pp-mono">{matter.progressDone}/{matter.progressTotal} ({pct}%)</span>
                </div>
                <div className="pp-progress-bar" style={{ height: 6, marginBottom: 10 }}>
                  <div className="pp-progress-fill" data-tone={phaseMeta.tone} style={{ width: `${pct}%` }} />
                </div>
                <div className="pp-kv-row">
                  <span className="pp-kv-key">牵头负责人</span>
                  <span className="pp-kv-val">{owner?.name ?? matter.ownerAgentId}</span>
                </div>
                <div className="pp-kv-row">
                  <span className="pp-kv-key">协助专家</span>
                  <span className="pp-kv-val">
                    {collaborators.length > 0 ? collaborators.map((ag) => ag.name).join("、") : "负责人独立推进"}
                  </span>
                </div>
                <div className="pp-kv-row">
                  <span className="pp-kv-key">子任务总数</span>
                  <span className="pp-kv-val pp-mono">{matter.subtaskCount} 项</span>
                </div>
                <div className="pp-kv-row">
                  <span className="pp-kv-key">内部自救计数</span>
                  <span className="pp-kv-val pp-mono">
                    {matter.task.recoveryAttempts ?? 0} / {matter.task.maxRecoveryAttempts ?? 3} 次
                  </span>
                </div>
                <div className="pp-insp-callout" style={{ marginTop: 10 }}>
                  {matter.bossSummary}
                </div>
                <div className="pp-insp-actions" style={{ marginTop: 10, marginBottom: 0 }}>
                  {isActiveMatterPhase(matter.matterPhase) && (
                    <Button variant="glass" data-destructive="" onClick={() => onStopTask(matter.task.id)}>
                      停止任务
                    </Button>
                  )}
                  {(matter.matterPhase === "cancelled" || matter.task.status === "failed" || matter.task.status === "stopped") && (
                    <button type="button" className="pp-btn-primary" onClick={() => onRetryTask(matter.task.id)}>
                      重启推进
                    </button>
                  )}
                </div>
              </div>

              <div className="pp-xray-card">
                <div className="pp-section-label">
                  <span>交付产物</span>
                  <span className="pp-mono">{artifacts.length} 项</span>
                </div>
                {artifacts.length === 0 ? (
                  <div className="pp-empty-note" style={{ textAlign: "left", padding: "4px 2px" }}>
                    暂未生成文件型交付产物；专家发布后将自动汇总于此。
                  </div>
                ) : (
                  <div className="pp-xray-list">
                    {artifacts.map((art) => (
                      <AgentArtifactCard key={art.id} artifact={art} onOpenPreview={() => setPreviewArtifact(art)} />
                    ))}
                  </div>
                )}
              </div>

              <div className="pp-xray-card">
                <div className="pp-section-label"><span>幕后透视</span></div>
                <div className="pp-xray-jump-stack">
                  <button type="button" className="pp-xray-jump-tile" onClick={() => setTab("dag")}>
                    <div>
                      <div className="pp-row-title">子任务与 DAG 依赖图</div>
                      <div className="pp-row-sub">
                        {subtasks.length} 项子任务 · {edges.length} 条依赖边 · {dagLayout.layerCount || 1} 层拓扑
                      </div>
                    </div>
                    <span className="pp-inline-matter-link">展开 →</span>
                  </button>
                  <button type="button" className="pp-xray-jump-tile" onClick={() => setTab("handoff")}>
                    <div>
                      <div className="pp-row-title">协作与 Handoff 实录</div>
                      <div className="pp-row-sub">
                        {timeline.length} 条交接、审校、自救与决策记录
                      </div>
                    </div>
                    <span className="pp-inline-matter-link">展开 →</span>
                  </button>
                </div>
              </div>
            </aside>
          </div>
        )}

        {/* ============================================================
            TAB 2: Interactive Subtask Tree & DAG Dependency Graph
            ============================================================ */}
        {tab === "dag" && (
          <div className="pp-xray-dag-layout">
            <div className="pp-xray-dag-stage">
              <div className="pp-dag-canvas-card">
                <div className="pp-dag-toolbar">
                  <div className="pp-dag-legend">
                    <span className="pp-dag-legend-item"><span className="pp-dot" data-state="ready" />已完成</span>
                    <span className="pp-dag-legend-item"><span className="pp-dot" data-state="busy" />执行中</span>
                    <span className="pp-dag-legend-item"><span className="pp-dot" data-state="offline" />等待前置</span>
                    <span className="pp-dag-legend-item"><span className="pp-dot" data-state="error" />受阻</span>
                    <span className="pp-dag-legend-item pp-dag-legend-dash">虚线：质量审校</span>
                  </div>
                  <div className="pp-dag-toolbar-actions">
                    {selectedNodeId && (
                      <button type="button" className="pp-text-link" onClick={() => setSelectedNodeId(null)}>
                        清除高亮
                      </button>
                    )}
                    <Button variant="glass" size="small" onClick={() => setDagCompact((v) => !v)}>
                      {dagCompact ? "标准视图 (100%)" : "紧凑视图 (85%)"}
                    </Button>
                  </div>
                </div>

                {dagLayout.nodes.length === 0 ? (
                  <div className="pp-dag-empty">
                    <div className="pp-dag-single-node">
                      <span className="pp-conv-avatar" data-size="sm" data-tone={agentTone(owner)} aria-hidden="true">
                        <span>{owner ? agentCode(owner) : "PM"}</span>
                      </span>
                      <div>
                        <div className="pp-row-title">{matter.task.title}</div>
                        <div className="pp-row-sub">
                          当前由 {owner?.name ?? "牵头负责人"} 单步直接推进，尚未拆分为多阶段子任务。
                        </div>
                      </div>
                      <span className="pp-phase-pill" data-tone={phaseMeta.tone}>{phaseMeta.label}</span>
                    </div>
                  </div>
                ) : (
                  <div className="pp-dag-scroll">
                    <div
                      className="pp-dag-canvas"
                      style={{
                        width: dagLayout.width,
                        height: dagLayout.height,
                        transform: dagCompact ? "scale(0.85)" : undefined,
                        transformOrigin: "top left",
                      }}
                    >
                      <svg
                        className="pp-dag-svg"
                        width={dagLayout.width}
                        height={dagLayout.height}
                        viewBox={`0 0 ${dagLayout.width} ${dagLayout.height}`}
                        aria-hidden="true"
                      >
                        <defs>
                          <marker id="pp-dag-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                            <path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="currentColor" />
                          </marker>
                        </defs>
                        {dagLayout.edges.map((edge) => {
                          const hasFocus = Boolean(selectedNodeId && subtaskById.has(selectedNodeId));
                          const isActive = lineage.edgeKeys.has(edge.key);
                          return (
                            <path
                              key={edge.key}
                              d={edge.path}
                              className="pp-dag-edge"
                              data-kind={edge.kind}
                              data-active={isActive || undefined}
                              data-dimmed={(hasFocus && !isActive) || undefined}
                              markerEnd="url(#pp-dag-arrow)"
                            />
                          );
                        })}
                      </svg>

                      {dagLayout.nodes.map((node) => {
                        const sub = node.task;
                        const assignee = sub.assigneeAgentId ? agentsById.get(sub.assigneeAgentId) : undefined;
                        const stMeta = SUBTASK_STATUS_META[sub.status] ?? SUBTASK_STATUS_META.queued;
                        const runInfo = runsByTask[sub.id];
                        const reviews = reviewsByTask[sub.id] ?? [];
                        const isSelected = activeNodeLayout?.id === node.id;
                        const hasFocus = Boolean(selectedNodeId && subtaskById.has(selectedNodeId));
                        const isRelated = node.id === selectedNodeId || lineage.upstream.has(node.id) || lineage.downstream.has(node.id);
                        const duration = formatDurationMs(
                          runInfo?.durationMs ?? (sub.finishedAt ? sub.finishedAt - sub.createdAt : undefined),
                        );

                        return (
                          <button
                            key={node.id}
                            type="button"
                            className="pp-dag-node"
                            style={{ left: node.x, top: node.y, width: node.width, height: node.height }}
                            data-status={stMeta.tone}
                            data-kind={sub.taskKind ?? "subtask"}
                            data-selected={isSelected || undefined}
                            data-related={(hasFocus && isRelated && node.id !== selectedNodeId) || undefined}
                            data-dimmed={(hasFocus && !isRelated) || undefined}
                            onClick={() => {
                              setSelectedNodeId(node.id);
                              if (runInfo?.runId && runInfo.cliLogCount > 0 && !logsByRun[runInfo.runId]) {
                                onLoadLogs(runInfo.runId);
                              }
                            }}
                          >
                            <div className="pp-dag-node-top">
                              <span className="pp-dot" data-state={stMeta.tone === "muted" ? "offline" : stMeta.tone} />
                              <span className="pp-mono">
                                {sub.taskKind === "review" ? "QA 审校" : `L${node.layer + 1}`}
                              </span>
                              {reviews.length > 0 && (
                                <span className="pp-dag-review-pill">审校 {reviews.length} 轮</span>
                              )}
                              {duration && <span className="pp-mono" style={{ marginLeft: "auto" }}>{duration}</span>}
                            </div>
                            <div className="pp-dag-node-title">{sub.title}</div>
                            <div className="pp-dag-node-foot">
                              <span className="pp-dag-node-agent">
                                <span className="pp-dag-mini-av" data-tone={agentTone(assignee)} aria-hidden="true">
                                  {assignee ? agentCode(assignee) : "AG"}
                                </span>
                                <span>{assignee?.name ?? "专家"}</span>
                              </span>
                              <span className="pp-dag-node-status" data-tone={stMeta.tone}>{stMeta.label}</span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Structured Subtask Checklist Underneath DAG */}
              {dagLayout.nodes.length > 0 && (
                <div className="pp-xray-sublist-wrap">
                  <div className="pp-toolbar-inline" style={{ marginBottom: 8 }}>
                    <SegmentedCapsule aria-label="按子任务状态筛选">
                      {([
                        ["all", `全部 (${dagLayout.nodes.length})`],
                        ["active", "执行/排队"],
                        ["completed", "已完成"],
                        ["blocked", "受阻"],
                      ] as const).map(([key, label]) => (
                        <Button key={key} variant="capsule" aria-pressed={subtaskFilter === key}
                          onClick={() => setSubtaskFilter(key)}>
                          {label}
                        </Button>
                      ))}
                    </SegmentedCapsule>
                    <span className="pp-mono">点击任意项在右侧检视输入、输出与工具调用</span>
                  </div>

                  <div className="pp-section-card">
                    {filteredSubtasks.length === 0 ? (
                      <div className="pp-empty-note">当前筛选条件下暂无子任务。</div>
                    ) : (
                      filteredSubtasks.map((node) => {
                        const sub = node.task;
                        const assignee = sub.assigneeAgentId ? agentsById.get(sub.assigneeAgentId) : undefined;
                        const stMeta = SUBTASK_STATUS_META[sub.status] ?? SUBTASK_STATUS_META.queued;
                        const runInfo = runsByTask[sub.id];
                        const duration = formatDurationMs(
                          runInfo?.durationMs ?? (sub.finishedAt ? sub.finishedAt - sub.createdAt : undefined),
                        );
                        return (
                          <button
                            key={sub.id}
                            type="button"
                            className="pp-list-row"
                            aria-selected={activeNodeLayout?.id === node.id}
                            onClick={() => setSelectedNodeId(node.id)}
                          >
                            <div className="pp-row-lead">
                              <span className="pp-dot" data-state={stMeta.tone === "muted" ? "offline" : stMeta.tone} />
                              <span className="pp-mono">L{node.layer + 1}</span>
                              <div className="pp-row-copy">
                                <span className="pp-row-title">{sub.title}</span>
                                <span className="pp-row-sub">
                                  {assignee?.name ?? "专家"}
                                  {node.upstreamIds.length > 0
                                    ? ` · 前置：${node.upstreamIds.map((id) => subtaskById.get(id)?.title).filter(Boolean).join("、")}`
                                    : " · 起点步骤"}
                                </span>
                              </div>
                            </div>
                            <div className="pp-row-trail">
                              {duration && <span className="pp-mono">{duration}</span>}
                              <span className="pp-phase-pill" data-tone={stMeta.tone === "error" ? "warn" : stMeta.tone}>
                                {stMeta.label}
                              </span>
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Right Subtask Detail Drawer */}
            {activeNodeLayout && (() => {
              const sub = activeNodeLayout.task;
              const assignee = sub.assigneeAgentId ? agentsById.get(sub.assigneeAgentId) : undefined;
              const stMeta = SUBTASK_STATUS_META[sub.status] ?? SUBTASK_STATUS_META.queued;
              const runInfo = runsByTask[sub.id];
              const subReviews = reviewsByTask[sub.id] ?? [];
              const subArtifacts = sub.result?.artifacts ?? [];
              const subLogs = runInfo?.runId ? logsByRun[runInfo.runId] : undefined;
              const duration = formatDurationMs(
                runInfo?.durationMs ?? (sub.finishedAt ? sub.finishedAt - sub.createdAt : undefined),
              );

              return (
                <aside className="pp-xray-node-drawer" aria-label="子任务详情">
                  <div className="pp-insp-top">
                    <span className="pp-phase-pill" data-tone={stMeta.tone === "error" ? "warn" : stMeta.tone}>
                      <span className="pp-dot" data-state={stMeta.tone === "muted" ? "offline" : stMeta.tone} />
                      <span>{stMeta.label}</span>
                    </span>
                    <span className="pp-mono">
                      {sub.taskKind === "review" ? "质量审校" : `拓扑 L${activeNodeLayout.layer + 1}`}
                      {duration ? ` · ${duration}` : ""}
                    </span>
                  </div>
                  <h3 className="pp-insp-title">{sub.title}</h3>

                  <div className="pp-insp-group">
                    <div className="pp-kv-row">
                      <span className="pp-kv-key">执行专家</span>
                      <span className="pp-kv-val">{assignee?.name ?? sub.assigneeAgentId ?? "未指定"}</span>
                    </div>
                    {runInfo?.runtimeKind && (
                      <div className="pp-kv-row">
                        <span className="pp-kv-key">执行引擎</span>
                        <span className="pp-kv-val pp-mono">{runInfo.runtimeKind}</span>
                      </div>
                    )}
                    <div className="pp-kv-row">
                      <span className="pp-kv-key">工具调用</span>
                      <span className="pp-kv-val pp-mono">{runInfo?.tools.length ?? 0} 次</span>
                    </div>
                  </div>

                  {(activeNodeLayout.upstreamIds.length > 0 || activeNodeLayout.downstreamIds.length > 0) && (
                    <div className="pp-insp-group">
                      <div className="pp-insp-heading">依赖关系跳转</div>
                      {activeNodeLayout.upstreamIds.length > 0 && (
                        <div className="pp-dep-chip-group">
                          <span className="pp-kv-key">前置依赖：</span>
                          {activeNodeLayout.upstreamIds.map((id) => (
                            <button key={id} type="button" className="pp-xray-mini-btn" onClick={() => setSelectedNodeId(id)}>
                              ← {subtaskById.get(id)?.title ?? id.slice(0, 8)}
                            </button>
                          ))}
                        </div>
                      )}
                      {activeNodeLayout.downstreamIds.length > 0 && (
                        <div className="pp-dep-chip-group">
                          <span className="pp-kv-key">解锁下游：</span>
                          {activeNodeLayout.downstreamIds.map((id) => (
                            <button key={id} type="button" className="pp-xray-mini-btn" onClick={() => setSelectedNodeId(id)}>
                              {subtaskById.get(id)?.title ?? id.slice(0, 8)} →
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  <div className="pp-insp-group">
                    <div className="pp-insp-heading">任务指令</div>
                    <div className="pp-insp-callout" style={{ marginTop: 0 }}>{sub.text}</div>
                  </div>

                  {sub.result?.text && (
                    <div className="pp-insp-group">
                      <div className="pp-insp-heading">执行结果</div>
                      <div className="pp-insp-callout" style={{ marginTop: 0 }}>{sub.result.text}</div>
                    </div>
                  )}

                  {sub.error && (
                    <div className="pp-insp-group">
                      <div className="pp-insp-heading">异常/备注</div>
                      <div className="pp-insp-callout keyline-error-text" style={{ marginTop: 0 }}>{sub.error}</div>
                    </div>
                  )}

                  {subArtifacts.length > 0 && (
                    <div className="pp-insp-group">
                      <div className="pp-insp-heading">步骤产物 ({subArtifacts.length})</div>
                      {subArtifacts.map((art) => (
                        <AgentArtifactCard key={art.id} artifact={art} onOpenPreview={() => setPreviewArtifact(art)} />
                      ))}
                    </div>
                  )}

                  {subReviews.length > 0 && (
                    <div className="pp-insp-group">
                      <div className="pp-insp-heading">质量审校记录 ({subReviews.length})</div>
                      {subReviews.map((rev) => (
                        <div key={rev.id} className="pp-xray-event" style={{ marginTop: 6 }}>
                          <div className="pp-xray-subtask-top">
                            <span className="pp-mono">第 {rev.round} 轮 · {TIMELINE_SUBKIND_META[rev.verdict]?.label ?? rev.verdict}</span>
                            <span className="pp-mono">{exactClockFormatter.format(rev.decidedAt ?? rev.createdAt)}</span>
                          </div>
                          {rev.summary && <div className="pp-xray-event-body">{rev.summary}</div>}
                          {rev.issues.length > 0 && (
                            <ul className="pp-xray-issues">
                              {rev.issues.map((issue, idx) => <li key={idx}>{issue}</li>)}
                            </ul>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {runInfo && runInfo.tools.length > 0 && (
                    <details className="pp-xray-disclosure">
                      <summary>原始工具调用明细 ({runInfo.tools.length})</summary>
                      <div className="pp-xray-body">
                        {runInfo.tools.map((tool) => (
                          <div key={tool.id} className="pp-xray-tool-item">
                            <div className="pp-xray-subtask-top">
                              <span className="pp-mono">{tool.label || tool.name}</span>
                              <span className="pp-mono">{tool.status}</span>
                            </div>
                            {tool.error && <div className="pp-xray-event-body keyline-error-text">{tool.error}</div>}
                            {tool.output && <pre className="pp-xray-tool-pre">{tool.output}</pre>}
                          </div>
                        ))}
                      </div>
                    </details>
                  )}

                  {runInfo && (runInfo.cliLogCount > 0 || (runInfo.runtimeKind && runInfo.runtimeKind !== "builtin_api")) && (
                    <details
                      className="pp-xray-disclosure"
                      onToggle={(e) => {
                        if (e.currentTarget.open && !subLogs) onLoadLogs(runInfo.runId);
                      }}
                    >
                      <summary>终端 / CLI 运行日志 ({runInfo.cliLogCount || (subLogs?.length ?? "按需加载")})</summary>
                      <div className="pp-xray-body">
                        {subLogs ? (
                          subLogs.length > 0 ? (
                            <pre className="pp-log-box">
                              {subLogs.slice(-80).map((l) => `[${l.stream}] ${l.line}`).join("\n")}
                            </pre>
                          ) : <div className="pp-empty-note" style={{ padding: 6 }}>暂无终端日志</div>
                        ) : <div className="pp-empty-note" style={{ padding: 6 }}>正在读取日志…</div>}
                      </div>
                    </details>
                  )}

                  <div className="pp-insp-foot">
                    <Button variant="glass" onClick={() => openTaskInHandoff(sub.id)}>
                      在协作实录中查看此步骤 →
                    </Button>
                  </div>
                </aside>
              );
            })()}
          </div>
        )}

        {/* ============================================================
            TAB 3: Agent-to-Agent Communication & Handoff Timeline
            ============================================================ */}
        {tab === "handoff" && (
          <div className="pp-scroll">
            <div className="pp-handoff-toolbar">
              <SegmentedCapsule aria-label="按协作记录类型筛选">
                {([
                  ["all", `全部 (${timeline.length})`],
                  ["handoff", "交接 Handoff"],
                  ["comms", "委派与沟通"],
                  ["review", "质量审校"],
                  ["recovery", "自救与拍板"],
                ] as const).map(([key, label]) => (
                  <Button key={key} variant="capsule" aria-pressed={handoffCategory === key}
                    onClick={() => setHandoffCategory(key)}>
                    {label}
                  </Button>
                ))}
              </SegmentedCapsule>

              {timelineTaskFilter && (
                <button type="button" className="pp-xray-filter-chip" onClick={() => setTimelineTaskFilter(null)}>
                  <span>步骤：{subtaskById.get(timelineTaskFilter)?.title ?? timelineTaskFilter.slice(0, 8)}</span>
                  <span>×</span>
                </button>
              )}
            </div>

            {participants.length > 1 && (
              <div className="pp-handoff-participants" role="group" aria-label="按参与角色筛选">
                <button
                  type="button"
                  className="pp-participant-pill"
                  aria-pressed={participantFilter === "all"}
                  onClick={() => setParticipantFilter("all")}
                >
                  全部成员
                </button>
                {participants.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className="pp-participant-pill"
                    aria-pressed={participantFilter === p.id}
                    onClick={() => setParticipantFilter(participantFilter === p.id ? "all" : p.id)}
                  >
                    {p.agent && (
                      <span className="pp-dag-mini-av" data-tone={agentTone(p.agent)} aria-hidden="true">
                        {agentCode(p.agent)}
                      </span>
                    )}
                    <span>{p.label}</span>
                  </button>
                ))}
              </div>
            )}

            {filteredTimeline.length === 0 ? (
              <div className="pp-xray-card">
                <div className="pp-empty-note">当前筛选条件下暂无 Agent 协作或 Handoff 记录。</div>
              </div>
            ) : (
              <div className="pp-handoff-stream">
                {filteredTimeline.map((ev) => {
                  const fromAgent = ev.fromAgentId ? agentsById.get(ev.fromAgentId) : undefined;
                  const toAgent = ev.toAgentId ? agentsById.get(ev.toAgentId) : undefined;
                  const fromName = ev.fromAgentId ? (fromAgent?.name ?? ev.fromAgentId) : "你（老板）";
                  const toName = ev.toAgentId ? (toAgent?.name ?? ev.toAgentId) : undefined;
                  const kindMeta = TIMELINE_SUBKIND_META[ev.subKind] ?? { label: ev.subKind, tone: "muted" as const };
                  const linkedSub = ev.taskId ? subtaskById.get(ev.taskId) : undefined;
                  const nextAction = typeof ev.metadata?.nextAction === "string" ? ev.metadata.nextAction : undefined;
                  const issues = Array.isArray(ev.metadata?.issues)
                    ? ev.metadata.issues.filter((x): x is string => typeof x === "string")
                    : [];
                  const chosenOptionId = typeof ev.metadata?.chosenOptionId === "string" ? ev.metadata.chosenOptionId : undefined;
                  const linkedRun = ev.taskId ? runsByTask[ev.taskId] : undefined;
                  const linkedLogs = linkedRun?.runId ? logsByRun[linkedRun.runId] : undefined;

                  return (
                    <article key={ev.id} className="pp-handoff-card" data-tone={kindMeta.tone}>
                      <div className="pp-handoff-spine-dot" data-tone={kindMeta.tone} aria-hidden="true" />
                      <div className="pp-handoff-card-head">
                        <div className="pp-handoff-actors">
                          <span className="pp-handoff-actor">
                            <span className="pp-dag-mini-av" data-tone={fromAgent ? agentTone(fromAgent) : "general"} aria-hidden="true">
                              {fromAgent ? agentCode(fromAgent) : "你"}
                            </span>
                            <strong>{fromName}</strong>
                          </span>
                          {toName && (
                            <>
                              <span className="pp-handoff-arrow" aria-hidden="true">→</span>
                              <span className="pp-handoff-actor">
                                <span className="pp-dag-mini-av" data-tone={toAgent ? agentTone(toAgent) : "coordinator"} aria-hidden="true">
                                  {toAgent ? agentCode(toAgent) : "AG"}
                                </span>
                                <strong>{toName}</strong>
                              </span>
                            </>
                          )}
                          <span className="pp-handoff-kind-pill" data-tone={kindMeta.tone}>{kindMeta.label}</span>
                          {chosenOptionId && <span className="pp-mono">选项：{chosenOptionId}</span>}
                        </div>

                        <div className="pp-handoff-meta">
                          {linkedSub && (
                            <button type="button" className="pp-xray-mini-btn" onClick={() => openNodeInDag(linkedSub.id)}>
                              步骤：{linkedSub.title}
                            </button>
                          )}
                          <time className="pp-mono">{exactClockFormatter.format(ev.at)}</time>
                        </div>
                      </div>

                      <div className="pp-handoff-title">{ev.title}</div>
                      {ev.body && <div className="pp-handoff-body">{ev.body}</div>}

                      {nextAction && (
                        <div className="pp-handoff-next">
                          <span>交接下游动作：</span>
                          <strong>{nextAction}</strong>
                        </div>
                      )}

                      {issues.length > 0 && (
                        <ul className="pp-xray-issues">
                          {issues.map((issue, idx) => <li key={idx}>{issue}</li>)}
                        </ul>
                      )}

                      {ev.artifactIds && ev.artifactIds.length > 0 && (
                        <div className="pp-handoff-artifacts">
                          {ev.artifactIds.map((artId) => {
                            const art = artifactsById.get(artId);
                            if (!art) return <span key={artId} className="pp-xray-mini-chip">产物 {artId.slice(0, 8)}</span>;
                            return (
                              <button key={art.id} type="button" className="pp-xray-mini-btn" onClick={() => setPreviewArtifact(art)}>
                                📎 {art.name}
                              </button>
                            );
                          })}
                        </div>
                      )}

                      {linkedRun && (linkedRun.tools.length > 0 || linkedRun.cliLogCount > 0) && (
                        <details
                          className="pp-handoff-raw-details"
                          onToggle={(e) => {
                            if (e.currentTarget.open && linkedRun.cliLogCount > 0 && !linkedLogs) {
                              onLoadLogs(linkedRun.runId);
                            }
                          }}
                        >
                          <summary>
                            展开底层执行日志（{linkedRun.tools.length} 次工具调用{linkedRun.cliLogCount > 0 ? ` · ${linkedRun.cliLogCount} 行 CLI 输出` : ""}）
                          </summary>
                          <div className="pp-xray-body">
                            {linkedRun.tools.map((tool) => (
                              <div key={tool.id} className="pp-xray-tool-item">
                                <div className="pp-xray-subtask-top">
                                  <span className="pp-mono">{tool.label || tool.name}</span>
                                  <span className="pp-mono">{tool.status}</span>
                                </div>
                                {tool.output && <pre className="pp-xray-tool-pre">{tool.output}</pre>}
                              </div>
                            ))}
                            {linkedLogs && linkedLogs.length > 0 && (
                              <pre className="pp-log-box">
                                {linkedLogs.slice(-60).map((l) => `[${l.stream}] ${l.line}`).join("\n")}
                              </pre>
                            )}
                          </div>
                        </details>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </section>

      {docSidebarOpen && (
        <DocumentSidebar
          documents={matterDocs}
          activeDocId={activeDocId}
          agentsById={agentsById}
          defaultChannelId={matter.task.channelId}
          defaultRootTaskId={matter.task.id}
          onSelectDoc={setActiveDocId}
          onClose={() => setDocSidebarOpen(false)}
          onDocumentChanged={(saved) => {
            setActiveDocId(saved.id);
            onRefresh(matter.task.id);
          }}
          onOpenLink={onOpenLink}
        />
      )}
      </div>

      <Modal open={Boolean(previewArtifact)} title={previewArtifact?.name ?? ""}
        onCancel={() => setPreviewArtifact(null)}>
        {previewArtifact && <AgentArtifactPreview artifact={previewArtifact} onOpenLink={onOpenLink} />}
      </Modal>
    </div>
  );
}
