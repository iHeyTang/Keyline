import { useMemo, useState, type ReactNode } from "react";
import type {
  ApprovalRequest,
  Artifact,
  MatterDocument,
  MatterRunSummary,
} from "../../../packages/agent/protocol.ts";
import { PartnerAvatar } from "../../panels/PartnerAvatar.tsx";
import { useI18n } from "../../shared/i18n.ts";
import { dedupeTurnArtifacts } from "../../shared/matter-artifacts.ts";
import type { MatterRunTraceSegment, MatterThreadModel } from "../../shared/matter-thread-order.ts";
import { hasSubsequentConversationAfter, type SystemNoticeTone } from "../../shared/matter-thread-presentation.ts";
import { mergeWikiUpdateReceipts, type WikiUpdateReceipt } from "../../shared/matter-thread-receipts.ts";
import { MobileExecutionTrace, type MobileTraceProps } from "./MobileExecutionTrace.tsx";
import { formatMobileTime, type MobileCollaborationGroup } from "./mobile-helpers.ts";
import { MobileBottomSheet, MobileMarkdown, MobileRecoveryCard } from "./MobilePrimitives.tsx";
import type { MobileWorkspaceStore } from "./mobile-workspace-store.ts";

function noticeTonePillClass(tone: SystemNoticeTone): string {
  switch (tone) {
    case "ready": return "is-ready";
    case "warn": return "is-warn";
    case "error": return "is-danger";
    case "purple": return "is-purple";
    case "accent": return "is-accent";
    case "muted":
    default:
      return "is-muted";
  }
}

export function MobileParallelCollabRow({
  group,
  agentsById,
  runsByTask,
  matterDocs,
  artifactsById,
  entryDocsById,
  entryApprovalsById,
  inlineWikiReceiptsByEntryId,
  wikiLatestSeqByPath,
  wikiMatterSeqsByPath,
  pendingDecisions,
  entries,
  workstationOnline,
  executionTrace,
  renderArtifactChips,
  renderInlineDocs,
  renderWikiReceiptsList,
  onOpenLink,
  onRetryTask,
}: {
  group: MobileCollaborationGroup;
  agentsById: MobileWorkspaceStore["agentsById"];
  runsByTask?: Record<string, MatterRunSummary>;
  matterDocs: readonly MatterDocument[];
  artifactsById: ReadonlyMap<string, Artifact>;
  entryDocsById?: ReadonlyMap<string, readonly MatterDocument[]>;
  entryApprovalsById?: ReadonlyMap<string, readonly ApprovalRequest[]>;
  inlineWikiReceiptsByEntryId?: ReadonlyMap<string, readonly WikiUpdateReceipt[]>;
  wikiLatestSeqByPath?: ReadonlyMap<string, number>;
  wikiMatterSeqsByPath?: ReadonlyMap<string, readonly number[]>;
  pendingDecisions?: readonly ApprovalRequest[];
  entries: readonly MatterThreadModel["entries"][number][];
  workstationOnline: boolean;
  executionTrace: (run?: MatterRunSummary, segment?: MatterRunTraceSegment, entryId?: string) => MobileTraceProps;
  renderArtifactChips: (arts: readonly Artifact[]) => ReactNode;
  renderInlineDocs: (docs: readonly MatterDocument[] | undefined) => ReactNode;
  renderWikiReceiptsList?: (receipts: readonly WikiUpdateReceipt[]) => ReactNode;
  onOpenLink?: (href: string) => void;
  onRetryTask?: (targetTaskId: string) => Promise<void> | void;
}) {
  const { tr } = useI18n();
  const [sheetOpen, setSheetOpen] = useState(false);

  const hasPendingApproval = useMemo(
    () => Boolean(
      pendingDecisions?.some((ap) => (
        ap.status === "pending"
        && group.steps.some((step) => Boolean(step.taskId && ap.taskId === step.taskId))
      ))
      || group.steps.some((step) => entryApprovalsById?.get(step.entry.id)?.some((ap) => ap.status === "pending")),
    ),
    [group.steps, pendingDecisions, entryApprovalsById],
  );

  const participants = useMemo(
    () => group.participantAgentIds.map((id) => ({ id, agent: agentsById.get(id) })),
    [group.participantAgentIds, agentsById],
  );
  const runningAgentIds = useMemo(() => {
    const set = new Set<string>();
    for (const s of group.subtaskSteps) {
      if ((s.status === "running" || s.status === "queued") && s.agentId) {
        set.add(s.agentId);
      }
    }
    return set;
  }, [group.subtaskSteps]);

  const incompleteSteps = useMemo(
    () => group.subtaskSteps.filter(
      (s) => s.status === "failed" || s.status === "interrupted" || s.status === "stopped",
    ),
    [group.subtaskSteps],
  );

  const hoistedDocs = useMemo(() => {
    const seen = new Set<string>();
    const out: MatterDocument[] = [];
    for (const step of group.steps) {
      const list = entryDocsById?.get(step.entry.id);
      if (!list?.length) continue;
      for (const doc of list) {
        if (seen.has(doc.id)) continue;
        seen.add(doc.id);
        out.push(doc);
      }
    }
    return out;
  }, [group.steps, entryDocsById]);

  const hoistedArtifacts = useMemo(() => {
    const seen = new Set<string>();
    const out: Artifact[] = [];
    for (const step of group.steps) {
      if (!step.artifactIds.length) continue;
      const deduped = dedupeTurnArtifacts(
        step.artifactIds
          .map((id) => artifactsById.get(id))
          .filter((a): a is Artifact => Boolean(a)),
        { replyText: step.body || step.title, matterDocs },
      );
      for (const art of deduped) {
        if (seen.has(art.id)) continue;
        seen.add(art.id);
        out.push(art);
      }
    }
    return out;
  }, [group.steps, artifactsById, matterDocs]);

  const hoistedWikiReceipts = useMemo(() => {
    if (!inlineWikiReceiptsByEntryId) return [];
    const collected: WikiUpdateReceipt[] = [];
    for (const step of group.steps) {
      const list = inlineWikiReceiptsByEntryId.get(step.entry.id);
      if (list?.length) collected.push(...list);
    }
    const merged = mergeWikiUpdateReceipts(collected, wikiLatestSeqByPath, wikiMatterSeqsByPath);
    return merged ? [merged] : [];
  }, [group.steps, inlineWikiReceiptsByEntryId, wikiLatestSeqByPath, wikiMatterSeqsByPath]);

  const { counts, phase } = group;
  const activeCount = counts.running + counts.queued;
  const blockedCount = counts.failed + counts.interrupted + counts.stopped;
  const participantNames = participants
    .slice(0, 3)
    .map((p) => p.agent?.name ?? p.id)
    .join("、");

  const primaryHeadline = counts.total > 0
    ? phase === "running"
      ? tr("{n} 位伙伴并行协作中", "{n} specialists collaborating", { n: Math.max(1, participants.length) })
      : phase === "incomplete"
        ? tr("协作分工 · {blocked} 项受阻", "Parallel work · {blocked} blocked", { blocked: blockedCount })
        : tr("并行协作完成 · {total} 项子步骤", "Parallel work · {total} substeps", { total: counts.total })
    : tr("内部协同记录 ({n})", "Internal collaboration ({n})", { n: group.steps.length });

  const statusParts: string[] = [];
  if (counts.total > 0) {
    if (phase === "running") {
      statusParts.push(tr("{done}/{total} 已完成", "{done}/{total} done", { done: counts.completed, total: counts.total }));
      if (activeCount > 0) {
        statusParts.push(tr("{n} 进行中", "{n} active", { n: activeCount }));
      }
    } else if (phase === "incomplete") {
      statusParts.push(tr("{done}/{total} 已完成", "{done}/{total} done", { done: counts.completed, total: counts.total }));
    }
  }
  if (participantNames) statusParts.push(participantNames);
  const secondaryHeadline = statusParts.join(" · ");

  return (
    <div
      className="m-msg-row is-assistant m-autowork-row m-collab-work-row"
      data-collab-phase={phase}
      data-stream-role="collab"
    >
      <div className="m-bubble-assistant m-collab-card">
        <button
          type="button"
          className="m-autowork-trigger m-collab-trigger"
          aria-haspopup="dialog"
          aria-expanded={sheetOpen}
          data-running={phase === "running" || undefined}
          onClick={() => setSheetOpen(true)}
        >
          {phase === "running" && <span className="m-autowork-dot" aria-hidden="true" />}
          {participants.length > 0 && (
            <span className="m-collab-avatar-stack" aria-hidden="true">
              {participants.slice(0, 4).map((p) => (
                <span key={p.id} className="m-collab-avatar-item">
                  <PartnerAvatar
                    agent={p.agent}
                    size="xs"
                    animated={runningAgentIds.has(p.id)}
                  />
                </span>
              ))}
              {participants.length > 4 && (
                <span className="m-collab-avatar-more">+{participants.length - 4}</span>
              )}
            </span>
          )}
          <span className="m-autowork-headline">
            <span className="m-autowork-primary">{primaryHeadline}</span>
            {secondaryHeadline && <span className="m-autowork-secondary"> · {secondaryHeadline}</span>}
          </span>
          {hasPendingApproval ? (
            <span className="m-pill is-warn">{tr("待审批", "Approval")}</span>
          ) : phase === "incomplete" ? (
            <span className="m-pill is-warn">{tr("需留意", "Check")}</span>
          ) : null}
          <span className="m-sys-notice-chev" aria-hidden="true">›</span>
        </button>

        {phase === "incomplete" && incompleteSteps.length > 0 && (
          <div className="m-collab-alert-list" role="status">
            {incompleteSteps.map((step) => {
              const stepAgent = step.agentId ? agentsById.get(step.agentId) : undefined;
              const linkedRun = step.taskId ? runsByTask?.[step.taskId] : undefined;
              const errText = step.error?.trim() || linkedRun?.error?.trim();
              const statusLabel = step.status === "failed"
                ? tr("执行失败", "Failed")
                : step.status === "interrupted"
                  ? tr("已中断", "Interrupted")
                  : tr("已停止", "Stopped");
              return (
                <div key={step.entry.id} className="m-collab-alert-strip" data-status={step.status}>
                  <div className="m-collab-alert-copy">
                    <div className="m-collab-alert-head">
                      <span className={`m-pill ${step.status === "failed" ? "is-danger" : "is-warn"}`}>{statusLabel}</span>
                      <strong className="m-collab-alert-actor">
                        {stepAgent?.name ?? step.agentId ?? tr("伙伴", "Partner")}
                      </strong>
                      {step.title && <span className="m-collab-alert-title">{step.title}</span>}
                    </div>
                    {errText && <span className="m-collab-alert-err">{errText}</span>}
                  </div>
                  {step.taskId && onRetryTask && (
                    <button
                      type="button"
                      className="m-btn m-btn-secondary m-btn-sm m-collab-alert-retry"
                      disabled={!workstationOnline}
                      onClick={() => { void onRetryTask(step.taskId!); }}
                    >
                      {tr("重试", "Retry")}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {renderArtifactChips(hoistedArtifacts)}
        {renderInlineDocs(hoistedDocs)}
        {renderWikiReceiptsList?.(hoistedWikiReceipts)}
      </div>

      <MobileBottomSheet
        open={sheetOpen}
        tall
        title={tr("协作执行过程", "Parallel Collaboration")}
        subtitle={secondaryHeadline ? `${primaryHeadline} · ${secondaryHeadline}` : primaryHeadline}
        onClose={() => setSheetOpen(false)}
      >
        {sheetOpen && (
          <ol className="m-autowork-timeline m-collab-timeline is-sheet" aria-label={tr("并行协作明细", "Parallel collaboration details")}>
            {group.steps.map((step) => {
              const stepAgent = step.agentId ? agentsById.get(step.agentId) : undefined;
              const toAgent = step.toAgentId ? agentsById.get(step.toAgentId) : undefined;
              const isLive = step.kind === "subtask" && (step.status === "running" || step.status === "queued");
              const isFailed = step.kind === "subtask" && step.status === "failed";
              const isInterrupted = step.kind === "subtask" && step.status === "interrupted";
              const isStopped = step.kind === "subtask" && step.status === "stopped";
              const isIncomplete = isFailed || isInterrupted || isStopped;
              const linkedRun = step.kind === "subtask" && step.taskId ? runsByTask?.[step.taskId] : undefined;
              const stepDocs = entryDocsById?.get(step.entry.id);
              const stepArts = dedupeTurnArtifacts(
                step.artifactIds
                  .map((id) => artifactsById.get(id))
                  .filter((a): a is Artifact => Boolean(a)),
                { replyText: step.body || step.title, matterDocs },
              );
              const stepLabel = step.presentation.kind === "system_notice"
                ? step.presentation.label
                : step.title;
              const stepTime = formatMobileTime(step.at);
              return (
                <li key={step.entry.id} className="m-autowork-tl-step" data-live={isLive || undefined}>
                  <span
                    className="m-autowork-glyph"
                    data-state={isLive ? "live" : isIncomplete ? "warn" : "done"}
                    aria-hidden="true"
                  >
                    {isLive ? <span className="m-autowork-dot" /> : isIncomplete ? "!" : "✓"}
                  </span>
                  <div className="m-autowork-step-content">
                    {linkedRun ? (
                      <MobileExecutionTrace
                        key={linkedRun.runId}
                        presentation="inline"
                        {...executionTrace(linkedRun, step.entry.runSegment, step.entry.id)}
                      >
                        {({ trigger, detail }) => (
                          <>
                            <div className="m-autowork-step-head m-collab-step-head">
                              {stepAgent && <PartnerAvatar agent={stepAgent} size="xs" />}
                              <strong className="m-collab-step-actor">{stepAgent?.name ?? step.agentId ?? tr("伙伴", "Partner")}</strong>
                              {stepLabel && <span className="m-collab-step-title">{stepLabel}</span>}
                              {step.presentation.kind === "agent_message" && step.presentation.badge && (
                                <span className={`m-pill ${noticeTonePillClass(step.presentation.badge.tone)}`}>
                                  {step.presentation.badge.label}
                                </span>
                              )}
                              {trigger}
                              {!isLive && stepTime && <time className="m-autowork-time-label">{stepTime}</time>}
                            </div>
                            {detail}
                          </>
                        )}
                      </MobileExecutionTrace>
                    ) : (
                      <div className="m-autowork-step-head m-collab-step-head">
                        {stepAgent && <PartnerAvatar agent={stepAgent} size="xs" />}
                        {(stepAgent || step.agentId) && (
                          <strong className="m-collab-step-actor">{stepAgent?.name ?? step.agentId}</strong>
                        )}
                        {toAgent && <span className="m-thread-to-chip">→ {toAgent.name}</span>}
                        {stepLabel && <span className="m-collab-step-title">{stepLabel}</span>}
                        {step.presentation.kind === "agent_message" && step.presentation.badge && (
                          <span className={`m-pill ${noticeTonePillClass(step.presentation.badge.tone)}`}>
                            {step.presentation.badge.label}
                          </span>
                        )}
                        {!isLive && stepTime && <time className="m-autowork-time-label">{stepTime}</time>}
                      </div>
                    )}
                    {step.body && (
                      <div className="m-autowork-step-body">
                        <MobileMarkdown
                          text={step.body}
                          streaming={isLive}
                          superseded={hasSubsequentConversationAfter(entries, step.entryIndex)}
                          onOpenLink={onOpenLink}
                        />
                      </div>
                    )}
                    {!step.body && isLive && (
                      <div className="m-collab-step-live">
                        <span className="m-spinner is-sm" />
                        <span>{step.status === "queued" ? tr("排队中…", "Queued…") : tr("执行中…", "Running…")}</span>
                      </div>
                    )}
                    {isIncomplete && step.taskId && (
                      <MobileRecoveryCard
                        status={isFailed ? "failed" : isInterrupted ? "interrupted" : "stopped"}
                        error={step.error ?? linkedRun?.error}
                        canRetry={workstationOnline && Boolean(onRetryTask)}
                        onRetry={onRetryTask ? () => onRetryTask(step.taskId!) : undefined}
                      />
                    )}
                    {renderArtifactChips(stepArts)}
                    {renderInlineDocs(stepDocs)}
                    {renderWikiReceiptsList?.(inlineWikiReceiptsByEntryId?.get(step.entry.id) ?? [])}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </MobileBottomSheet>
    </div>
  );
}
