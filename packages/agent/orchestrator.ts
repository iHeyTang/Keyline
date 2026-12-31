import { isAutomaticTurn } from "./turn-context.ts";
import { progressText } from "./run-progress.ts";
import { randomUUID } from "node:crypto";
import {
  CROSS_TURN_RESUMABLE_APPROVAL_KINDS, DECLINE_PROPOSALS_OPTION_ID, DEFAULT_CHANNEL_ID, boundText, isCustomDecisionOptionId, isLockedRuntimePauseError, normalizeReasoningEffort,
  type ApprovalDecisionResult, type ApprovalRequest, type ApprovalRequestInput, type ApprovalStatus,
  type AgentProfile, type BackgroundTask, type DecisionOption, type DecisionQuestionKind, type DecisionReversibility,
  type MatterInstructionDeliveryMode, type MatterPhase,
  type MatterSummary, type MatterXray, type ReasoningEffortLevel, type ReviewVerdict, type SecretFulfilledMeta, type Send, type TaskReview,
} from "./protocol.ts";
import { formatActiveWakeupBossSummary } from "./async-wakeup-manager.ts";
import { inferDecisionQuestionKind, normalizeStructuredDecisionOptions } from "./autonomy-protocol.ts";
import { parseMatterReviewInstruction } from "./composer-commands.ts";
import {
  buildIndependentVerifyUserPrompt,
  INDEPENDENT_VERIFY_MAX_DELIVERABLE_CHARS,
  type IndependentVerifyCheckedDoc,
  type IndependentVerifyCheckedPath,
} from "./independent-verify.ts";
import type { AgentStore } from "./store.ts";
import type { BackgroundTaskInput } from "./background-store.ts";
import {
  buildMatterRelayChain,
  computeMatterRelayWaveState,
  findPendingRelayReturn,
  findRelayInfoForTask,
  findRelayUserInstruction,
  formatRelayHopGuidance,
  isAsyncFollowupRequestId,
  isDirectMentionFanoutRequestId,
  isFreshContextRequestId,
  isRelayTaskRequestId,
  MATTER_RELAY_INTENT_LABELS,
  normalizeMatterContextMode,
  resolveMatterRelayContextMode,
  type MatterContextMode,
  type MatterRelayIntent,
  type MatterRelayWaveState,
} from "./matter-relay.ts";
import { buildLedgerDecisionFromApproval, reconcileLedgerAfterTurn } from "./matter-ledger.ts";
import { resetExecutionTrackForNewUserWave } from "./working-routines.ts";
import { formatSecretGuidanceMarkdown } from "./approval-links.ts";
import { extractReadableSummary } from "./text-sanitize.ts";
import { currentHandoffMail, handoffExcerpt, INLINE_HANDOFF_BYTES } from "./handoff-brief.ts";
import {
  FOLLOWUP_DOCS_HEADER, OWNER_FOLLOWUP_GUIDANCE, followupDigest, followupRequirement,
  formatRecentGroupReplies, ownerFollowupLead,
} from "./group-followup.ts";

function handoffSection(subject: string, summary: string) {
  return `## 交接主题与内容\n主题：${subject}\n\n${summary}`;
}

export function parseStructuredReviewVerdictFromText(rawText: string): {
  verdict: Exclude<ReviewVerdict, "pending">;
  summary: string;
  issues: string[];
} {
  const text = (rawText ?? "").trim();
  if (!text) {
    return { verdict: "approved", summary: "独立复核已完成", issues: [] };
  }
  const lower = text.toLowerCase();
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const issues: string[] = [];
  const negatedFindingRe =
    /(?:(?:^|[\s，,；;：:（(])(?:无|没有|未发现|不存在|未见|暂无|不涉及|无需)[^，,。；;\n]{0,18}(?:风险|问题|缺陷|漏洞|遗漏|错误|不一致|缺失|隐患|修改)|\b(?:no|zero|without)\s+(?:significant\s+|major\s+|critical\s+|blocking\s+|known\s+)?(?:risk|issue|bug|defect|problem|error|regression|missing)s?\b)/i;
  for (const line of lines) {
    const bulletMatch = line.match(/^(?:[-*•]|\d+[.)、])\s+(?:\*\*|\[)?(.+)$/);
    if (!bulletMatch) continue;
    if (negatedFindingRe.test(line)) continue;
    const item = bulletMatch[1]!.replace(/^\s*(?:高风险|中风险|风险|问题|缺陷|blocker|major|critical|bug|issue|warning)[:：\]\*\s-]*/i, (m) => m.trim() ? `${m.trim()} ` : "").trim();
    if (
      item.length >= 4
      && /(?:风险|问题|缺陷|漏洞|遗漏|错误|未通过|需修改|建议修改|不一致|缺失|blocker|critical|major|bug|issue|risk|missing|fail|broken|wrong)/i.test(line)
    ) {
      const cleaned = boundText(line.replace(/^(?:[-*•]|\d+[.)、])\s+/, ""), 220);
      if (!issues.includes(cleaned)) issues.push(cleaned);
      if (issues.length >= 8) break;
    }
  }
  const explicitEscalated = /(?:需老板拍板|升级裁决|升级人工|escalated|重大分歧)/i.test(lower);
  const explicitNeedsChanges = /(?:结论|裁决|verdict|结论总结)[^。\n]{0,24}(?:不予通过|暂不通过|无法通过|不能通过|尚未通过|不通过|未通过|打回|需修改|需要修改|存在风险|有风险|changes_requested|reject|needs?\s+revision|not\s+approved|not\s+pass)/i.test(text)
    || /(?:发现\s*[1-9]\d*\s*(?:个|处|项)(?:高风险|严重|阻断|关键)?(?:问题|风险|缺陷|漏洞))/i.test(text);
  const explicitApproved = !explicitNeedsChanges && /(?:结论|裁决|verdict|结论总结)[^。\n]{0,24}(?:(?<![不未无暂能予])通过|无明显风险|未发现(?:严重|阻断|高|明显)?(?:风险|问题)|可以直接采用|(?<!not\s)approved|\blgtm\b|(?<!not\s)pass(?:ed)?)/i.test(text);

  let verdict: Exclude<ReviewVerdict, "pending"> = "approved";
  if (explicitEscalated) {
    verdict = "escalated";
  } else if (explicitNeedsChanges || (!explicitApproved && issues.length > 0)) {
    verdict = "changes_requested";
  }
  const summary = extractReadableSummary(text, 220)
    || (verdict === "approved"
      ? "独立复核通过，未发现阻断性问题。"
      : verdict === "escalated"
        ? "独立复核存在需老板拍板的分歧或风险。"
        : `发现 ${Math.max(1, issues.length)} 项需关注的问题或风险。`);
  return { verdict, summary, issues };
}

export function matterForExecution(task: BackgroundTask): BackgroundTask {
  return task;
}

export interface OrchestratorCallbacks {
  hasAvailableRuntime?: (agent: AgentProfile) => boolean;
  onStateChange: (channelId: string) => void;
  scheduleTick: () => void;
  isRunActive?: (runId: string) => boolean;
  stopActiveRecoveries?: (
    rootTaskId: string,
    reason: string,
    opts?: { failedTaskId?: string; excludeTaskId?: string },
  ) => number;
  getActiveAsyncCommandsForMatter?: (rootTaskId: string) => Array<{ jobId: string; label: string; taskId?: string }>;
  getActiveAsyncSubagentsForMatter?: (rootTaskId: string) => Array<{ jobId: string; providerName: string; title: string; taskId?: string }>;
  getActiveWakeupWatchesForMatter?: (rootTaskId: string) => Array<{
    watchId: string;
    label: string;
    kind: string;
    status?: string;
    taskId?: string;
    triggers?: ReadonlyArray<{ status?: string }>;
  }>;
  onMatterCompletedForWatchers?: (completedMatterId: string) => void;
  onApprovalCreated?: (approval: ApprovalRequest) => void;
  onApprovalResolved?: (approval: ApprovalRequest, meta?: { source?: "desktop" | "mobile"; resumedLiveRun?: boolean }) => void;
  onSubtaskCompleted?: (params: { rootTaskId: string; subtask: BackgroundTask; resultText: string }) => void;
  onMatterDelivered?: (matter: MatterSummary) => void;
}

const DEFAULT_ESCALATION_OPTIONS: DecisionOption[] = [
  { id: "retry", label: "重试该步骤", description: "保留当前负责人，重新执行这一步", tone: "primary", recommended: true },
  { id: "skip", label: "跳过此步骤继续", description: "跳过当前阻塞项，继续推进后续步骤", tone: "default" },
  { id: "cancel", label: "结束此任务", description: "停止推进并保留已完成阶段的成果", tone: "destructive" },
];

function buildBlockedSubtaskOptions(hasDownstreamDependents: boolean): DecisionOption[] {
  return [
    { id: "retry", label: "重试该步骤", description: "保留当前负责人，重新执行这一步", tone: "primary", recommended: true },
    ...(hasDownstreamDependents
      ? [{ id: "skip", label: "跳过此步骤继续", description: "跳过当前阻塞项，继续推进后续步骤", tone: "default" as const }]
      : []),
    { id: "cancel", label: "结束此任务", description: "停止推进并保留已完成阶段的成果", tone: "destructive" },
  ];
}

export class TeamOrchestrator {
  private readonly store: AgentStore;
  private readonly callbacks: OrchestratorCallbacks;
  private closed = false;
  private readonly pendingApprovals = new Map<string, {
    runId?: string;
    actionKind: ApprovalRequest["actionKind"];
    detached?: boolean;
    resolve: (decision: ApprovalDecisionResult) => void;
  }>();

  constructor(store: AgentStore, callbacks: OrchestratorCallbacks) {
    this.store = store;
    this.callbacks = callbacks;
  }

  requestApprovalDecision(
    input: ApprovalRequestInput,
    signal?: AbortSignal,
    onCreated?: (approval: ApprovalRequest) => void,
  ): Promise<ApprovalDecisionResult> {
    const actionUrl = typeof input.detail?.actionUrl === "string" && input.detail.actionUrl.trim()
      ? input.detail.actionUrl.trim()
      : undefined;
    const actionLabel = typeof input.detail?.actionLabel === "string" && input.detail.actionLabel.trim()
      ? input.detail.actionLabel.trim()
      : undefined;
    const isDirectSecretGuidance = input.actionKind === "secret_input"
      && !input.rootTaskId
      && Boolean(input.runId && this.store.hasRun(input.runId));
    const directSecretGuidanceBody = isDirectSecretGuidance
      ? formatSecretGuidanceMarkdown({
          title: input.title,
          summary: input.summary,
          actionUrl,
          actionLabel,
          includeTitle: true,
        })
      : "";
    const directGuidanceMessageId = directSecretGuidanceBody ? randomUUID() : undefined;

    const approvalInput: ApprovalRequestInput = directGuidanceMessageId
      ? {
          ...input,
          detail: {
            ...(input.detail ?? {}),
            guidanceMessageId: directGuidanceMessageId,
          },
        }
      : input;

    const approval = this.store.workspace.createApproval(approvalInput);
    onCreated?.(approval);
    if (approval.actionKind === "secret_input") {
      if (approval.rootTaskId) {
        const matterGuidanceBody = formatSecretGuidanceMarkdown({
          summary: approval.summary,
          actionUrl,
          actionLabel,
        });
        if (matterGuidanceBody) {
          try {
            this.store.workspace.sendMail({
              channelId: approval.channelId,
              rootTaskId: approval.rootTaskId,
              taskId: approval.taskId ?? approval.rootTaskId,
              fromAgentId: approval.agentId,
              kind: "status",
              subject: approval.title,
              body: matterGuidanceBody,
              metadata: {
                guidanceForApprovalId: approval.id,
                actionKind: "secret_input",
                ...(actionUrl ? { actionUrl } : {}),
                ...(actionLabel ? { actionLabel } : {}),
              },
            });
          } catch {
            // Best-effort guidance delivery; never block the secret approval itself.
          }
        }
      } else if (directGuidanceMessageId && approval.runId && directSecretGuidanceBody) {
        try {
          this.store.saveAssistant(approval.runId, directGuidanceMessageId, directSecretGuidanceBody);
        } catch {
          // Best-effort guidance delivery; never block the secret approval itself.
        }
      }
    }
    if (approval.rootTaskId) {
      this.store.updateMatterMeta(approval.rootTaskId, {
        matterPhase: "needs_boss",
        disposition: "needs_action",
        lastDeliveredAt: Date.now(),
        waitingMeta: null,
        bossSummary: approval.actionKind === "secret_input"
          ? `待安全配置：${boundText(approval.title, 120)}`
          : approval.actionKind === "capability_grant"
            ? `待授权开通：${boundText(approval.title, 120)}`
            : approval.actionKind === "browser_takeover"
              ? `等待网页接管：${boundText(approval.title.replace(/^网页需要你接管[:：]\s*/, ""), 120)}`
              : `待你拍板：${boundText(approval.title, 120)}`,
      });
    }
    this.callbacks.onStateChange(input.channelId);
    this.callbacks.onApprovalCreated?.(approval);
    return new Promise<ApprovalDecisionResult>((resolve) => {
      const cleanup = () => {
        this.pendingApprovals.delete(approval.id);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        try {
          const expired = this.store.workspace.resolveApproval(approval.id, "expired", "运行已取消。");
          this.callbacks.onApprovalResolved?.(expired, { source: "desktop" });
        } catch { /* already decided */ }
        this.callbacks.onStateChange(input.channelId);
        resolve({ status: "rejected", note: "运行已取消。" });
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingApprovals.set(approval.id, {
        runId: approval.runId,
        actionKind: approval.actionKind,
        detached: false,
        resolve: (decision) => {
          cleanup();
          resolve(decision);
        },
      });
    });
  }

  hasWaiter(approvalId: string): boolean {
    return this.pendingApprovals.has(approvalId);
  }

  hasLiveWaiter(approvalId: string): boolean {
    const waiter = this.pendingApprovals.get(approvalId);
    if (!waiter || waiter.detached) return false;
    if (waiter.runId && this.callbacks.isRunActive && !this.callbacks.isRunActive(waiter.runId)) {
      return false;
    }
    return true;
  }

  getPendingApprovalTitleForRun(runId: string): string | undefined {
    for (const [approvalId, waiter] of this.pendingApprovals.entries()) {
      if (waiter.runId !== runId || waiter.detached) continue;
      const ap = this.store.workspace.getApproval(approvalId);
      if (ap && ap.status === "pending") return ap.title;
    }
    return undefined;
  }

  /**
   * Detaches in-memory approval waiters for a broker-hosted run that is surviving a planned restart.
   * Crucially, this leaves the SQLite approval rows in `pending` state so the new engine can reattach
   * live waiters to the exact same cards and deliver the user's decision back to the still-running process.
   */
  detachRunApprovalsForRestart(runId: string): string[] {
    if (!runId) return [];
    const matched: Array<[string, { runId?: string; actionKind: ApprovalRequest["actionKind"]; detached?: boolean; resolve: (decision: ApprovalDecisionResult) => void }]> = [];
    for (const entry of this.pendingApprovals.entries()) {
      if (entry[1].runId === runId && !entry[1].detached) {
        matched.push(entry);
      }
    }
    const ids: string[] = [];
    for (const [approvalId, waiter] of matched) {
      ids.push(approvalId);
      this.pendingApprovals.delete(approvalId);
      waiter.resolve({ status: "rejected", detached: true, detachedForRestart: true });
    }
    return ids;
  }

  /**
   * Re-attaches a live approval waiter to an existing SQLite approval row after a broker-backed restart.
   * If the user already decided the approval before reattach completed, resolves immediately with that decision.
   */
  reattachApprovalWaiter(
    approvalId: string,
    runId: string,
    signal?: AbortSignal,
  ): Promise<ApprovalDecisionResult> {
    const existing = this.store.workspace.getApproval(approvalId);
    if (!existing) {
      return Promise.resolve({ status: "rejected", detached: true, note: "审批记录不存在。" });
    }
    if (existing.status !== "pending") {
      return Promise.resolve({
        status: existing.status === "approved" ? "approved" : "rejected",
        ...(existing.chosenOptionId ? { chosenOptionId: existing.chosenOptionId } : {}),
        ...(existing.decisionNote ? { note: existing.decisionNote } : {}),
      });
    }
    return new Promise<ApprovalDecisionResult>((resolve) => {
      const cleanup = () => {
        this.pendingApprovals.delete(existing.id);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        try {
          const expired = this.store.workspace.resolveApproval(existing.id, "expired", "运行已取消。");
          this.callbacks.onApprovalResolved?.(expired, { source: "desktop" });
        } catch { /* already decided */ }
        this.callbacks.onStateChange(existing.channelId);
        resolve({ status: "rejected", note: "运行已取消。" });
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingApprovals.set(existing.id, {
        runId,
        actionKind: existing.actionKind,
        detached: false,
        resolve: (decision) => {
          cleanup();
          resolve(decision);
        },
      });
    });
  }

  /**
   * Called when a runtime run finishes so pending approval waiters tied to that run never
   * masquerade as a live blocked run after the child process has already exited.
   */
  onRunEnded(runId: string, status: "completed" | "failed" | "stopped" | "interrupted") {
    if (!runId) return;
    const matched: Array<[string, { runId?: string; actionKind: ApprovalRequest["actionKind"]; detached?: boolean; resolve: (decision: ApprovalDecisionResult) => void }]> = [];
    for (const entry of this.pendingApprovals.entries()) {
      if (entry[1].runId === runId) matched.push(entry);
    }
    if (matched.length === 0) return;

    const at = Date.now();
    for (const [approvalId, waiter] of matched) {
      if (status !== "stopped" && CROSS_TURN_RESUMABLE_APPROVAL_KINDS.has(waiter.actionKind)) {
        // Keep the approval pending so the user can finish logging in / entering secrets / granting capabilities;
        // resolving it later will see `detached = true` and trigger a fresh continuation turn.
        waiter.detached = true;
        continue;
      }
      const note = status === "stopped" ? "运行已停止。" : "原运行已结束。";
      try {
        const expired = this.store.workspace.resolveApproval(approvalId, "expired", note, at);
        this.callbacks.onApprovalResolved?.(expired, { source: "desktop", resumedLiveRun: false });
      } catch { /* already resolved */ }
      waiter.resolve({ status: "rejected", detached: true, note });
    }
  }

  requestApproval(input: ApprovalRequestInput, signal?: AbortSignal): Promise<"approved" | "rejected"> {
    return this.requestApprovalDecision(input, signal).then((decision) => decision.status);
  }

  /**
   * Persists a non-blocking pending approval card (e.g. project disambiguation on `matter_create`)
   * without leaving an orphaned unawaited Promise waiter in `pendingApprovals`.
   */
  createDetachedApproval(input: ApprovalRequestInput): ApprovalRequest {
    const approval = this.store.workspace.createApproval(input);
    if (approval.rootTaskId) {
      this.store.updateMatterMeta(approval.rootTaskId, {
        matterPhase: "needs_boss",
        disposition: "needs_action",
        lastDeliveredAt: Date.now(),
        waitingMeta: null,
        bossSummary: `待你拍板：${boundText(approval.title, 120)}`,
      });
    }
    this.callbacks.onStateChange(input.channelId);
    this.callbacks.onApprovalCreated?.(approval);
    return approval;
  }

  /**
   * Resolves a detached pre-execution approval (such as `projectAssignDisambiguation`) cleanly
   * without invoking `handleMatterDecisionResolved` or spawning duplicate continuation followups.
   */
  resolveDetachedApproval(
    approvalId: string,
    status: Exclude<ApprovalStatus, "pending">,
    note?: string,
    chosenOptionId?: string,
    source: "desktop" | "mobile" = "desktop",
  ): ApprovalRequest {
    const resolved = this.store.workspace.resolveApproval(approvalId, status, note, Date.now(), chosenOptionId);
    this.pendingApprovals.delete(resolved.id);
    this.callbacks.onStateChange(resolved.channelId);
    this.callbacks.onApprovalResolved?.(resolved, { source, resumedLiveRun: false });
    return resolved;
  }

  resolveApproval(
    approvalId: string,
    status: Exclude<ApprovalStatus, "pending">,
    note?: string,
    chosenOptionId?: string,
    source: "desktop" | "mobile" = "desktop",
    extra?: {
      rememberedPreference?: { scope: string; key: string; value: string };
      secretFulfilled?: SecretFulfilledMeta;
    },
  ): ApprovalRequest {
    const resolved = this.store.workspace.resolveApproval(approvalId, status, note, Date.now(), chosenOptionId);
    const waiter = this.pendingApprovals.get(resolved.id);
    const isLiveWaiter = Boolean(
      waiter
      && !waiter.detached
      && (!resolved.runId || !this.callbacks.isRunActive || this.callbacks.isRunActive(resolved.runId)),
    );
    if (waiter) {
      waiter.resolve({
        status: status === "approved" ? "approved" : "rejected",
        ...(resolved.chosenOptionId ? { chosenOptionId: resolved.chosenOptionId } : {}),
        ...(resolved.decisionNote ? { note: resolved.decisionNote } : {}),
        ...(!isLiveWaiter ? { detached: true } : {}),
        ...(extra?.rememberedPreference ? { rememberedPreference: extra.rememberedPreference } : {}),
        ...(extra?.secretFulfilled ? { secretFulfilled: extra.secretFulfilled } : {}),
      });
    }

    if (resolved.rootTaskId) {
      if (status === "approved" || status === "rejected") {
        const decEntry = buildLedgerDecisionFromApproval(resolved);
        if (decEntry) {
          try {
            this.store.patchMatterWorkingLedger(
              resolved.rootTaskId,
              { addDecisions: [decEntry] },
              {
                source: "auto",
                sourceTaskId: resolved.taskId ?? resolved.rootTaskId,
                now: Date.now(),
              },
            );
          } catch {
            // Non-fatal: decision capture into working ledger should never block approval flow
          }
        }
      }
      if (isLiveWaiter && resolved.actionKind !== "owner_escalation") {
        // Live runtime / tool permission / blind secret / browser takeover decision: resume the paused
        // turn without mutating or cancelling the parent Matter as if it were an owner escalation decision.
        const remaining = this.store.workspace.listApprovals({
          rootTaskId: resolved.rootTaskId,
          status: "pending",
          limit: 1,
        });
        if (remaining.length === 0) {
          const isSecret = resolved.actionKind === "secret_input";
          const isCapability = resolved.actionKind === "capability_grant";
          const isBrowserTakeover = resolved.actionKind === "browser_takeover";
          this.store.updateMatterMeta(resolved.rootTaskId, {
            matterPhase: "running",
            disposition: "in_progress",
            waitingMeta: null,
            bossSummary: status === "approved"
              ? (isSecret
                ? `已安全保存「${boundText(resolved.title, 90)}」，继续执行中`
                : isCapability
                  ? `已开通「${boundText(resolved.title, 90)}」，正在加载能力并继续执行`
                  : isBrowserTakeover
                    ? "已完成网页接管，伙伴正在继续执行"
                    : `已批准「${boundText(resolved.title, 90)}」，继续执行中`)
              : (isSecret
                ? `已取消「${boundText(resolved.title, 90)}」配置，伙伴正在调整`
                : isCapability
                  ? `暂未开通「${boundText(resolved.title, 90)}」，伙伴已停止操作`
                  : isBrowserTakeover
                    ? "已停止当前网页操作，伙伴正在调整"
                    : `已拒绝「${boundText(resolved.title, 90)}」，伙伴正在调整执行方案`),
          });
        }
      } else {
        this.handleMatterDecisionResolved(
          resolved,
          status,
          note,
          chosenOptionId,
          extra?.rememberedPreference,
          extra?.secretFulfilled,
        );
      }
    }

    this.callbacks.onStateChange(resolved.channelId);
    this.callbacks.onApprovalResolved?.(resolved, { source, resumedLiveRun: isLiveWaiter });
    return resolved;
  }

  cancelPendingApprovalsForMatter(rootTaskId: string): boolean {
    const pending = this.store.workspace.listApprovals({ status: "pending", limit: 100 })
      .filter((ap) => ap.rootTaskId === rootTaskId || ap.taskId === rootTaskId);
    if (pending.length === 0) return false;
    const at = Date.now();
    for (const ap of pending) {
      try {
        const expired = this.store.workspace.resolveApproval(ap.id, "expired", "任务已停止。", at);
        this.callbacks.onApprovalResolved?.(expired, { source: "desktop" });
      } catch { /* already resolved */ }
      const waiter = this.pendingApprovals.get(ap.id);
      if (waiter) waiter.resolve({ status: "rejected", note: "任务已停止。" });
    }
    return true;
  }

  private resolveContinuationAssignee(preferredAgentId: string | undefined, fallbackOwnerId: string): string {
    if (preferredAgentId) {
      const found = this.store.workspace.findAgent(preferredAgentId);
      if (found && !found.archived) return found.id;
    }
    return fallbackOwnerId;
  }

  private buildMatterContinuationContext(rootId: string, matter: BackgroundTask) {
    const existingFollowups = this.store.listFollowupsForMatter(rootId, false);
    const latestCompletedFollowup = [...existingFollowups]
      .reverse()
      .find((f) => f.status === "completed" && f.result?.text && progressText(f.result.text));
    const previousConclusion = progressText(latestCompletedFollowup?.result?.text) || progressText(matter.result?.text);
    const docs = this.store.workspace.listDocuments({ rootTaskId: rootId });
    return { previousConclusion, docs };
  }

  private finalizeDetachedApprovalPause(rootId: string, summary: string) {
    const remaining = this.store.workspace.listApprovals({ rootTaskId: rootId, status: "pending", limit: 1 });
    if (remaining.length > 0 || this.store.hasActiveMatterWork(rootId)) return;
    const now = Date.now();
    this.store.updateMatterMeta(rootId, {
      matterPhase: "completed",
      disposition: "needs_action",
      lastDeliveredAt: now,
      waitingMeta: null,
      closedAt: null,
      bossSummary: summary,
    });
  }

  private handleMatterDecisionResolved(
    resolved: ApprovalRequest,
    status: Exclude<ApprovalStatus, "pending">,
    note?: string,
    chosenOptionId?: string,
    rememberedPreference?: { scope: string; key: string; value: string },
    secretFulfilled?: SecretFulfilledMeta,
  ) {
    const rootId = resolved.rootTaskId!;
    const root = this.store.background.findTask(rootId);
    if (!root) return;
    const matter = matterForExecution(root);
    const ownerAgentId = matter.assigneeAgentId ?? this.store.workspace.getPrimaryPartner(matter.orgId).id;
    const targetAgentId = this.resolveContinuationAssignee(resolved.agentId, ownerAgentId);
    const choice = chosenOptionId?.trim()
      || (status === "rejected" && resolved.actionKind === "owner_escalation" ? "cancel" : "retry");
    const isCustomDecision = isCustomDecisionOptionId(choice);
    const declinedProposals = resolved.actionKind === "owner_escalation" && choice === DECLINE_PROPOSALS_OPTION_ID;
    const chosenLabel = isCustomDecision
      ? "自定义指示"
      : (resolved.options?.find((o) => o.id === choice)?.label ?? (status === "approved" ? "批准继续" : "驳回/终止"));

    this.store.workspace.sendMail({
      channelId: resolved.channelId,
      taskId: resolved.taskId ?? rootId,
      rootTaskId: rootId,
      toAgentId: targetAgentId,
      kind: "boss_instruction",
      subject: isCustomDecision ? "老板已自定义拍板" : `老板已拍板：${chosenLabel}`,
      body: isCustomDecision
        ? [
            `针对决策卡「${resolved.title}」，老板未采用预设选项，直接给出自定义指示：`,
            ...(note?.trim() ? [note.trim()] : ["（未附具体说明）"]),
          ].join("\n")
        : [
            `针对决策卡「${resolved.title}」，老板选择了「${chosenLabel}」(${choice})。`,
            ...(note?.trim() ? [`老板补充说明：${note.trim()}`] : []),
          ].join("\n"),
      metadata: {
        approvalId: resolved.id,
        status,
        chosenOptionId: choice,
        chosenLabel,
        decisionTitle: resolved.title,
        ...(isCustomDecision ? { customInput: true } : {}),
        ...(note?.trim() ? { decisionNote: note.trim() } : {}),
      },
    });

    // Detached interactive approvals (`browser_takeover`, `secret_input`, `capability_grant`):
    // When the originating run already exited before the user completed the step, approving must
    // automatically kick off a continuation run, while cancelling must NOT cancel the entire Matter.
    if (
      resolved.actionKind === "browser_takeover"
      || resolved.actionKind === "secret_input"
      || resolved.actionKind === "capability_grant"
    ) {
      const approved = status === "approved" && choice !== "cancel";
      if (!approved) {
        const pausedSummary = resolved.actionKind === "browser_takeover"
          ? (note?.trim() ? `已停止当前网页操作：${boundText(note.trim(), 100)}` : "已停止当前网页操作，可补充指示继续或结案")
          : resolved.actionKind === "secret_input"
            ? `已取消「${boundText(resolved.title, 90)}」配置，可补充指示继续或结案`
            : `暂未开通「${boundText(resolved.title, 90)}」，可补充指示或调整方案`;
        this.finalizeDetachedApprovalPause(rootId, pausedSummary);
        return;
      }

      const detail = resolved.detail ?? {};
      const tabId = typeof detail.tabId === "string" && detail.tabId.trim() ? detail.tabId.trim() : undefined;
      const tabUrl = typeof detail.url === "string" && detail.url.trim() ? detail.url.trim() : undefined;
      const tabTitle = typeof detail.title === "string" && detail.title.trim() ? detail.title.trim() : undefined;
      const reasonLabel = typeof detail.reasonLabel === "string" && detail.reasonLabel.trim() ? detail.reasonLabel.trim() : undefined;

      const isEphemeralSecret = resolved.actionKind === "secret_input"
        && (secretFulfilled?.targetKind === "ephemeral_secret"
          || (detail.target && typeof detail.target === "object" && (detail.target as { kind?: unknown }).kind === "ephemeral_secret"));
      const ephemeralFileLines = isEphemeralSecret && secretFulfilled?.secretFiles
        ? Object.entries(secretFulfilled.secretFiles).map(([k, p]) => `- ${k}: \`${p}\``)
        : [];
      const ephemeralTtlText = isEphemeralSecret && typeof secretFulfilled?.expiresInSeconds === "number" && secretFulfilled.expiresInSeconds > 0
        ? (secretFulfilled.expiresInSeconds >= 60 && secretFulfilled.expiresInSeconds % 60 === 0
          ? `${secretFulfilled.expiresInSeconds / 60} 分钟`
          : `${secretFulfilled.expiresInSeconds} 秒`)
        : undefined;

      const bossSummary = resolved.actionKind === "browser_takeover"
        ? (note?.trim()
          ? `已完成网页接管（${boundText(note.trim(), 90)}），伙伴正在继续执行`
          : "已完成网页接管，伙伴正在继续执行")
        : resolved.actionKind === "secret_input"
          ? (isEphemeralSecret
            ? `已安全提交「${boundText(resolved.title, 90)}」（仅本次使用），伙伴正在继续执行`
            : `已安全保存「${boundText(resolved.title, 90)}」，伙伴正在继续执行`)
          : `已开通「${boundText(resolved.title, 90)}」，伙伴正在继续执行`;

      if (resolved.taskId && resolved.taskId !== rootId) {
        const target = this.store.background.findTask(resolved.taskId);
        if (target && target.taskKind === "subtask" && (target.status === "failed" || target.status === "stopped" || target.status === "interrupted")) {
          this.cancelOrStopRecoveries(rootId, bossSummary, { failedTaskId: target.id });
          const feedback = resolved.actionKind === "browser_takeover"
            ? [
                `用户已在内置浏览器完成人工接管（「${resolved.title}」）并点击「已完成，交还伙伴继续」。`,
                ...(tabId ? [`关联页签：${tabId}${tabUrl ? `（${tabUrl}）` : ""}`] : []),
                ...(note?.trim() ? [`用户补充说明：${note.trim()}`] : []),
                `第一步请先调用 browser_snapshot 确认最新登录态与页面内容，再直接继续完成剩余操作。`,
              ].join("\n")
            : [
                `${bossSummary}。`,
                ...(ephemeralFileLines.length > 0
                  ? [
                      `临时安全文件路径（请在命令内直接读取，严禁打印明文到终端，用完即删${ephemeralTtlText ? `，约 ${ephemeralTtlText}后自动销毁` : ""}）：`,
                      ...ephemeralFileLines,
                    ]
                  : []),
                ...(note?.trim() ? [`用户补充说明：${note.trim()}`] : []),
                `请直接承接最新状态继续执行。`,
              ].join("\n");
          this.store.requeueTaskWithFeedback(target.id, feedback);
          this.store.updateMatterMeta(rootId, {
            recoveryAttempts: 0,
            matterPhase: "running",
            disposition: "in_progress",
            waitingMeta: null,
            closedAt: null,
            bossSummary,
          });
          this.callbacks.scheduleTick();
          return;
        }
      }

      const { previousConclusion, docs } = this.buildMatterContinuationContext(rootId, matter);
      // This continuation receives a new task ID. Browser tabs remain bound to
      // the original task even when the matter and assignee are unchanged.
      const continuationPrompt = resolved.actionKind === "browser_takeover"
        ? [
            `用户已完成你在内置浏览器中发起的人工接管请求（「${resolved.title}」），并点击了「已完成，交还伙伴继续」。`,
            ...(reasonLabel ? [`- 接管类型：${reasonLabel}`] : []),
            ...(resolved.summary?.trim() ? [`- 原接管说明：${resolved.summary.trim()}`] : []),
            ...(tabUrl ? [`- 发起接管时页面：${tabTitle ? `${tabTitle}（${tabUrl}）` : tabUrl}`] : []),
            ...(note?.trim() ? [`- 用户补充说明：${note.trim()}`] : []),
            `---`,
            `原始任务要求：\n${boundText(matter.text, 2_000)}`,
            ...(previousConclusion ? [`上一轮进展摘要：\n${boundText(previousConclusion, 2_400)}`] : []),
            ...(docs.length > 0
              ? [`当前任务关联文档：\n${docs.map((d) => `- ${d.title}（docKey: ${d.docKey}, kind: ${d.kind}, status: ${d.status}）`).join("\n")}`]
              : []),
            '原页签归上一任务所有。先用 `browser_tabs({action:"list"})` 查看本任务可用的页签。若没有目标页签，用 `browser_open` 打开已确认安全的入口页，不传旧 tabId。',
            '用 `browser_snapshot` 核对当前登录态和用户已完成的操作，再继续剩余步骤。不要重复提交或再次发起已完成的登录、接管请求。',
          ].join("\n\n")
        : resolved.actionKind === "secret_input"
          ? (isEphemeralSecret
            ? [
                `用户已通过 Keyline 机密盲填卡临时提交「${resolved.title}」所需凭据（仅本次使用${ephemeralTtlText ? `，约 ${ephemeralTtlText}后自动销毁` : ""}，切勿再次索要该凭据）。`,
                ...(ephemeralFileLines.length > 0
                  ? [`临时安全文件路径（请在命令内直接读取，严禁打印明文到终端，用完即删）：\n${ephemeralFileLines.join("\n")}`]
                  : []),
                ...(resolved.summary?.trim() ? [`- 原配置说明：${resolved.summary.trim()}`] : []),
                `---`,
                `原始任务要求：\n${boundText(matter.text, 2_000)}`,
                ...(previousConclusion ? [`上一轮进展摘要：\n${boundText(previousConclusion, 2_400)}`] : []),
                `请直接使用上述临时安全文件继续完成剩余步骤并输出最终交付。`,
              ].join("\n\n")
            : [
                `用户已通过 Keyline 机密盲填卡完成「${resolved.title}」的安全配置，凭据已安全保存并按配置注入（切勿再次索要该凭据）。`,
                ...(resolved.summary?.trim() ? [`- 原配置说明：${resolved.summary.trim()}`] : []),
                `---`,
                `原始任务要求：\n${boundText(matter.text, 2_000)}`,
                ...(previousConclusion ? [`上一轮进展摘要：\n${boundText(previousConclusion, 2_400)}`] : []),
                `请直接承接最新凭据配置继续完成剩余步骤并输出最终交付。`,
              ].join("\n\n"))
          : [
              `用户已批准开通「${resolved.title}」权限，新能力已在当前会话生效。`,
              ...(resolved.summary?.trim() ? [`- 原申请说明：${resolved.summary.trim()}`] : []),
              ...(note?.trim() ? [`- 用户补充说明：${note.trim()}`] : []),
              `---`,
              `原始任务要求：\n${boundText(matter.text, 2_000)}`,
              ...(previousConclusion ? [`上一轮进展摘要：\n${boundText(previousConclusion, 2_400)}`] : []),
              `请直接使用新开通的能力继续完成剩余步骤并输出最终交付。`,
            ].join("\n\n");

      const prefix = resolved.actionKind === "browser_takeover"
        ? "takeover"
        : resolved.actionKind === "secret_input"
          ? "secret"
          : "capability";
      const titlePrefix = resolved.actionKind === "browser_takeover"
        ? "承接网页接管"
        : resolved.actionKind === "secret_input"
          ? "承接安全配置"
          : "承接权限开通";

      this.store.createBackgroundTask({
        ...(matter.orgId ? { orgId: matter.orgId } : {}),
        requestId: `${prefix}:${resolved.id}`,
        title: `${titlePrefix}：${resolved.title}`,
        text: continuationPrompt,
        channelId: resolved.channelId,
        assigneeAgentId: targetAgentId,
        parentTaskId: rootId,
        rootTaskId: rootId,
        taskKind: "followup",
        workspaceMode: matter.workspaceMode ?? "isolated_dir",
        ...(matter.workspacePath ? { workspacePath: matter.workspacePath } : {}),
        priority: (matter.priority ?? 0) + 6,
      });

      this.store.updateMatterMeta(rootId, {
        recoveryAttempts: 0,
        matterPhase: "running",
        disposition: "in_progress",
        waitingMeta: null,
        closedAt: null,
        bossSummary,
      });
      this.callbacks.scheduleTick();
      return;
    }

    if (choice === "cancel") {
      const closedAt = Date.now();
      this.cancelOrStopRecoveries(rootId, "事项已终止");
      this.store.updateMatterMeta(rootId, {
        matterPhase: "cancelled",
        disposition: "closed",
        closedAt,
        waitingMeta: null,
        status: "stopped",
        finishedAt: closedAt,
        bossSummary: note?.trim() ? `已终止：${boundText(note.trim(), 120)}` : "已按你的决定终止该事项",
      });
      this.wakeDependentMatters(rootId);
      return;
    }

    if (choice === "skip" && resolved.taskId && resolved.taskId !== rootId) {
      this.cancelOrStopRecoveries(rootId, "已按老板决定跳过该步骤", { failedTaskId: resolved.taskId });
      this.store.skipBackgroundTask(resolved.taskId, note?.trim() || "已按老板决定跳过该步骤");
      this.store.updateMatterMeta(rootId, {
        recoveryAttempts: 0,
        matterPhase: "running",
        disposition: "in_progress",
        waitingMeta: null,
        bossSummary: "已跳过阻塞步骤，继续推进剩余协作",
      });
      this.syncMatterAfterSubtaskProgress(rootId, "已跳过阻塞步骤");
      this.callbacks.scheduleTick();
      return;
    }

    if (choice === "reassign" && resolved.taskId && resolved.taskId !== rootId) {
      this.cancelOrStopRecoveries(rootId, "已按老板决定改派执行伙伴", { failedTaskId: resolved.taskId });
      const target = this.store.background.findTask(resolved.taskId);
      if (target && target.status !== "running") {
        const fallbackId = typeof resolved.detail?.fallbackAgentId === "string" && resolved.detail.fallbackAgentId
          ? resolved.detail.fallbackAgentId
          : (target.assigneeAgentId !== ownerAgentId ? ownerAgentId : "agent:coder");
        const nextAssignee = this.store.workspace.findResolvedAgent(fallbackId, matter.orgId)?.id ?? ownerAgentId;
        this.store.reassignBackgroundTask(
          resolved.taskId,
          nextAssignee,
          `老板拍板更换执行人继续处理。${note?.trim() ? `补充说明：${note.trim()}` : ""}`,
        );
      }
      this.store.updateMatterMeta(rootId, {
        recoveryAttempts: 0,
        matterPhase: "running",
        disposition: "in_progress",
        waitingMeta: null,
        bossSummary: "已更换执行伙伴并重启该步骤",
      });
      this.callbacks.scheduleTick();
      return;
    }

    // Default ("retry", custom decision, or standard approval): reset recovery budget and resume work.
    this.store.updateMatterMeta(rootId, {
      recoveryAttempts: 0,
      matterPhase: "running",
      disposition: "in_progress",
      waitingMeta: null,
      bossSummary: note?.trim()
        ? (isCustomDecision
          ? `已按你的自定义指示继续推进：${boundText(note.trim(), 110)}`
          : `已按你的指示继续推进：${boundText(note.trim(), 110)}`)
        : `已收到你的拍板（${chosenLabel}），负责人正在继续推进`,
    });
    if (resolved.taskId && !declinedProposals) {
      const target = this.store.background.findTask(resolved.taskId);
      if (target && (target.status === "failed" || target.status === "stopped" || target.status === "interrupted")) {
        this.cancelOrStopRecoveries(rootId, "已按老板决定重试该步骤", { failedTaskId: target.id });
        const feedback = isCustomDecision
          ? [
              `针对决策卡「${resolved.title}」，老板未采用预设方案，直接给出自定义指示，请严格按老板指示执行：`,
              ...(note?.trim() ? [note.trim()] : ["（请根据最新上下文推进）"]),
            ].join("\n")
          : [
              `老板已拍板（${chosenLabel}），请继续执行并解决此前阻塞。`,
              ...(note?.trim() ? [`老板补充说明：${note.trim()}`] : []),
            ].join("\n");
        this.store.requeueTaskWithFeedback(target.id, feedback);
        this.callbacks.scheduleTick();
        return;
      }
    }
    // When an agent escalated mid-run (so the target task is already completed or wrapping up),
    // automatically enqueue a serialized follow-up turn carrying the Boss's exact decision so execution never stalls.
    if (resolved.actionKind === "owner_escalation") {
      const docs = this.store.workspace.listDocuments({ rootTaskId: rootId });
      const recentDigest = this.buildRecentGroupTurnsDigest(rootId, matter);
      const decisionPrompt = [
        `针对任务「${matter.title}」（rootTaskId: ${rootId}）的决策卡「${resolved.title}」，老板已拍板：`,
        ...(isCustomDecision
          ? [
              `- 老板选择：未采用预设选项，直接按老板自定义指示处理（optionId: ${choice}）`,
              ...(note?.trim() ? [`- 老板自定义指示：${note.trim()}`] : []),
            ]
          : [
              `- 老板选择：${chosenLabel}（optionId: ${choice}）`,
              ...(note?.trim() ? [`- 老板补充说明：${note.trim()}`] : []),
            ]),
        ...(rememberedPreference
          ? [`- 老板已勾选「记住此偏好」（${rememberedPreference.key}: ${rememberedPreference.value}），后续同类情况请直接按此推进，无需再次请示。`]
          : []),
        `---`,
        `原始任务要求：\n${boundText(matter.text, 2_000)}`,
        ...(recentDigest
          ? [`近期任务群聊进展与双方意见摘要：\n${boundText(recentDigest, 3_000)}`]
          : []),
        ...(docs.length > 0
          ? [`当前任务关联文档：\n${docs.map((d) => `- ${d.title}（docKey: ${d.docKey}, kind: ${d.kind}, status: ${d.status}）`).join("\n")}`]
          : []),
        declinedProposals
          ? "跳过本卡所涉改动及全部预设方案，只继续任务中其他已获授权的工作。若无剩余工作，汇报本项已跳过。"
          : isCustomDecision
          ? `请严格以老板自定义指示为准继续推进（若老板提出了疑问或推翻了此前约束，请直接回应并按老板要求执行），切勿重复创建已建好的伙伴或重做已完成步骤；如需再次等待老板提供外部信息，请调用 team_escalate_to_boss 后立刻结束本轮。`
          : `请直接承接老板拍板结果继续推进剩余步骤，切勿重复创建已建好的伙伴或重做已完成步骤；如需再次等待老板提供外部信息，请调用 team_escalate_to_boss 后立刻结束本轮。`,
      ].join("\n\n");
      this.store.createBackgroundTask({
        ...(matter.orgId ? { orgId: matter.orgId } : {}),
        ...(matter.projectId ? { projectId: matter.projectId } : {}),
        requestId: `decision:${resolved.id}`,
        title: `承接拍板：${resolved.title}`,
        text: decisionPrompt,
        channelId: resolved.channelId,
        assigneeAgentId: ownerAgentId,
        parentTaskId: rootId,
        rootTaskId: rootId,
        taskKind: "followup",
        workspaceMode: matter.workspaceMode ?? "isolated_dir",
        ...(matter.workspacePath ? { workspacePath: matter.workspacePath } : {}),
        priority: (matter.priority ?? 0) + 5,
      });
    }
    this.callbacks.scheduleTick();
  }

  /**
   * Collect recent completed turns across lead followups, subtasks, and independent reviews
   * so every subsequent group-chat reply sees what other participating partners just said.
   */
  private buildRecentGroupTurnsDigest(
    rootId: string, matter: BackgroundTask,
    relay?: { fromAgentId: string; summary: string; returnedTaskId?: string },
    maxRootChars = 3_200,
  ): string {
    const followups = this.store.listFollowupsForMatter(rootId, false);
    const subtasksAndReviews = this.store.listSubtasksForMatter(rootId, false);
    const completedTurns: {
      task: BackgroundTask;
      at: number;
      speaker: string;
      tag?: string;
      text: string;
    }[] = [];

    const agentLabel = (id?: string) => {
      if (!id) return "伙伴";
      return this.store.workspace.findAgent(id)?.name ?? id;
    };

    for (const f of followups) {
      if (f.status === "completed" && f.result?.text && progressText(f.result.text)) {
        completedTurns.push({
          task: f,
          at: f.finishedAt ?? f.updatedAt ?? f.createdAt,
          speaker: agentLabel(f.assigneeAgentId ?? matter.assigneeAgentId),
          text: f.result.text.trim(),
        });
      }
    }
    for (const sub of subtasksAndReviews) {
      if (sub.status === "completed" && sub.result?.text && progressText(sub.result.text)) {
        completedTurns.push({
          task: sub,
          at: sub.finishedAt ?? sub.updatedAt ?? sub.createdAt,
          speaker: agentLabel(sub.assigneeAgentId),
          tag: sub.taskKind === "review" ? "复核" : `子步骤：${sub.title}`,
          text: sub.result.text.trim(),
        });
      }
    }

    completedTurns.sort((a, b) => a.at - b.at);
    const redundant = (task: BackgroundTask, text: string) => relay && (
      task.id === relay.returnedTaskId || (task.assigneeAgentId === relay.fromAgentId && text === relay.summary)
    );
    if (completedTurns.length === 0) {
      const reply = progressText(matter.result?.text);
      return reply && !redundant(matter, reply) ? boundText(reply, maxRootChars) : "";
    }
    const recent = completedTurns.slice(-3).filter(entry => !redundant(entry.task, entry.text));
    return formatRecentGroupReplies(recent);
  }

  /**
   * Boss sends an ad-hoc instruction / follow-up message to a Matter's Lead Owner (or @mentioned partner)
   * from the Task detail pane.
   */
  instructMatter(...args: Parameters<TeamOrchestrator["enqueueMatterInstruction"]>) {
    return this.store.getMatterXray(this.enqueueMatterInstruction(...args));
  }

  // The composer reads its page after the scheduler has attached the new run.
  // Avoid materializing the entire conversation before that tick.
  enqueueMatterInstruction(
    rootTaskId: string,
    instruction: string,
    attachments: Send["attachments"] = [],
    options?: {
      deliveryMode?: MatterInstructionDeliveryMode;
      deferTick?: boolean;
      priorityBoost?: number;
      startPartnerContinuation?: boolean;
      triggerMeta?: Record<string, unknown>;
      asyncSourceTaskId?: string;
      assigneeAgentId?: string;
      titlePrefix?: string;
      requestId?: string;
      promptLead?: string;
      executionSafetyMode?: "readonly";
      bossSummary?: string;
      contextMode?: MatterContextMode;
      runtimeProviderId?: string;
      runtimeModel?: string;
      reasoningEffort?: ReasoningEffortLevel;
      returnToProviderId?: string;
      returnToModel?: string;
      returnToReasoningEffort?: ReasoningEffortLevel;
    },
  ) {
    const cleanText = instruction.trim();
    const safeAttachments = Array.isArray(attachments) ? attachments : [];
    if (!cleanText && safeAttachments.length === 0) throw new Error("补充指示不能为空。");
    const attachmentNames = safeAttachments
      .map((att) => (typeof att === "string" ? att : "artifactId" in att ? att.artifactId : att.name))
      .filter(Boolean);
    const displayBody = cleanText
      || (attachmentNames.length > 0 ? `附上 ${attachmentNames.join("、")}，请结合这些文件继续推进。` : "请结合附件继续推进。");
    const target = this.store.background.task(rootTaskId);
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const matter = matterForExecution(this.store.backgroundDetail(rootId, false).task);
    const priorDisposition = matter.disposition;
    const channelId = matter.channelId ?? DEFAULT_CHANNEL_ID;
    const resolvedMatterOwner = this.store.workspace.resolveAgent(matter.assigneeAgentId, matter.orgId);
    const matterOwnerId = resolvedMatterOwner.id;
    const explicitAssigneeId = options?.assigneeAgentId?.trim();
    const explicitAssignee = explicitAssigneeId
      ? this.store.workspace.findAgent(explicitAssigneeId)
      : undefined;
    const ownerAgentId = explicitAssignee && !explicitAssignee.archived
      ? explicitAssignee.id
      : explicitAssigneeId
        ? this.store.workspace.resolveAgent(explicitAssigneeId, matter.orgId).id
        : matterOwnerId;
    const isInterveningPartner = ownerAgentId !== matterOwnerId;
    const matterOwnerProfile = this.store.workspace.findAgent(matterOwnerId);
    const assigneeProfile = isInterveningPartner
      ? this.store.workspace.findAgent(ownerAgentId)
      : matterOwnerProfile;
    const matterOwnerName = matterOwnerProfile?.name ?? matterOwnerId;
    const assigneeName = assigneeProfile?.name ?? ownerAgentId;
    const asyncSourceTaskId = options?.asyncSourceTaskId;
    const resumedRelay = asyncSourceTaskId && asyncSourceTaskId !== rootId
      ? findPendingRelayReturn(this.store.workspace.listMatterRelayMail(rootId), asyncSourceTaskId, ownerAgentId)
      : undefined;
    const returnTo = resumedRelay?.returnToAgentId && this.store.workspace.findAgent(resumedRelay.returnToAgentId);

    const contextMode = normalizeMatterContextMode(options?.contextMode) ?? "continue";
    const isCleanContext = contextMode === "clean";
    const oneShotProviderId = options?.runtimeProviderId?.trim() || undefined;
    const oneShotModel = options?.runtimeModel?.trim() || undefined;
    const oneShotEffort = normalizeReasoningEffort(options?.reasoningEffort);
    const returnToProviderId = options?.returnToProviderId?.trim() && options.returnToProviderId.trim() !== oneShotProviderId
      ? options.returnToProviderId.trim()
      : undefined;
    const returnToModel = returnToProviderId ? (options?.returnToModel?.trim() || undefined) : undefined;
    const returnToReasoningEffort = returnToProviderId
      ? normalizeReasoningEffort(options?.returnToReasoningEffort)
      : undefined;
    const returnToProvider = returnToProviderId
      ? this.store.workspace.findProvider(returnToProviderId)
      : undefined;
    const returnToProviderLabel = returnToProvider
      ? (returnToModel ? `${returnToProvider.name} · ${returnToModel}` : returnToProvider.name)
      : returnToProviderId;

    const previousConclusion = isCleanContext ? "" : this.buildRecentGroupTurnsDigest(rootId, matter);
    const docs = this.store.workspace.listDocuments({ rootTaskId: rootId });
    const titlePrefix = options?.titlePrefix?.trim() || (isInterveningPartner ? `${assigneeName}介入` : "跟进响应");
    const mailSubjectPrefix = options?.titlePrefix?.trim() || (isInterveningPartner ? `协作介入（${assigneeName}）` : "补充指示");

    const promptSections = [
      options?.promptLead?.trim() || (isInterveningPartner
        ? `用户邀请你在任务「${matter.title}」（rootTaskId: ${rootId}，原负责人：${matterOwnerName}）中介入，协助完成以下具体事项：`
        : ownerFollowupLead(matter)),
      displayBody,
      ...(attachmentNames.length > 0 ? [`随本次消息附带的附件：${attachmentNames.join("、")}`] : []),
      ...(isCleanContext
        ? ["本轮采用干净上下文（不携带此前对话过程与讨论包袱，也不覆盖主会话），请直接基于原始任务目标、当前工作区与文档、以及上述用户指令独立判断并完成本轮处理。"]
        : []),
      ...(returnToProviderId
        ? [`本轮为单轮跨引擎切入。你完成本步并输出清晰结论后，系统会自动将你的完整结论交回主引擎「${returnToProviderLabel}」续接原会话继续处理（无需手动交回，也无需面向用户发推进卡）。`]
        : []),
      `---`,
      followupRequirement(matter),
      ...(previousConclusion
        ? [followupDigest(previousConclusion)]
        : []),
      ...(docs.length > 0
        ? [`${FOLLOWUP_DOCS_HEADER}${docs.map((d) => `- ${d.title}（docKey: ${d.docKey}, kind: ${d.kind}, status: ${d.status}）`).join("\n")}`]
        : []),
      resumedRelay && returnTo
        ? `继续完成原交接「${resumedRelay.subject}」。${resumedRelay.nextAction ?? ""}本步完成后系统会自动交回「${returnTo.name}」，无需手动交回。请直接向该伙伴说明结果、依据和待办。`
        : returnToProviderId
        ? `请清晰说明你的结论、依据、未核实项与建议动作，交由系统自动回传给主引擎「${returnToProviderLabel}」续接处理。`
        : isInterveningPartner
        ? `你是被用户叫来在本任务群聊中介入协助的伙伴（原任务负责人为「${matterOwnerName}」）。请基于上述任务背景、最新进展、工作区与文档，直接完成用户点名交给你的工作。用户只要求检查时，说明发现、依据和未能核实的部分，不要自行修改或再次转交。用户已授权修正时，说明改动与验证结果。若因缺少 Keyline 宿主权限（如小工具与扩展 extensions、伙伴管理 partner_admin 等）无法按用户要求交付，必须第一时间调用 boss_request_capability 向主人弹出原生一键开通卡（严禁擅自降级改做独立 HTML 网页或源码 ZIP 压缩包）；若需要用户录入令牌、API Key、密码或钥匙串凭据，必须直接调用 boss_request_secret 在 Keyline 输入框上方弹出内置机密盲填卡（严禁打开 Terminal 终端、创建 .command/脚本弹窗或让用户手动开「钥匙串访问」）；如需更新计划或报告文档请调用 matter_doc_write。`
        : OWNER_FOLLOWUP_GUIDANCE,
    ];

    const baseRequestId = options?.requestId?.trim() || `boss-instruct:${rootId}:${randomUUID().slice(0, 8)}`;
    const followupRequestId = isCleanContext && !isFreshContextRequestId(baseRequestId)
      ? (baseRequestId.startsWith(`boss-instruct:${rootId}:user:`)
        ? `boss-instruct:${rootId}:user:clean:${randomUUID().slice(0, 8)}`
        : `boss-instruct:${rootId}:clean:${randomUUID().slice(0, 8)}`)
      : baseRequestId;

    const followup = this.store.createBackgroundTask({
      ...(matter.orgId ? { orgId: matter.orgId } : {}),
      ...(matter.projectId ? { projectId: matter.projectId } : {}),
      ...(options?.executionSafetyMode ? { executionSafetyMode: options.executionSafetyMode } : {}),
      ...(oneShotProviderId ? { runtimeProviderId: oneShotProviderId } : {}),
      ...(oneShotModel ? { runtimeModel: oneShotModel } : {}),
      ...(oneShotEffort ? { reasoningEffort: oneShotEffort } : {}),
      ...(oneShotProviderId || oneShotModel || oneShotEffort
        ? {
            runtimeRoutingMeta: {
              source: "manual",
              ...(returnToProviderId ? { fromProviderId: returnToProviderId } : {}),
              decidedAt: Date.now(),
            },
          }
        : {}),
      requestId: followupRequestId,
      title: `${titlePrefix}：${matter.title}`,
      text: options?.executionSafetyMode === "readonly"
        ? [options.promptLead, displayBody, previousConclusion, "仅在本事项中汇报，不要派单、写入、申请权限或对外发送。"].filter(Boolean).join("\n\n")
        : promptSections.join("\n\n"),
      ...(safeAttachments.length > 0 ? { attachments: safeAttachments } : {}),
      channelId,
      assigneeAgentId: ownerAgentId,
      parentTaskId: rootId,
      rootTaskId: rootId,
      taskKind: "followup",
      workspaceMode: matter.workspaceMode ?? "isolated_dir",
      ...(matter.workspacePath ? { workspacePath: matter.workspacePath } : {}),
      priority: (matter.priority ?? 0) + 4 + (options?.priorityBoost ?? 0),
    });

    const followupArtifactIds = followup.attachmentIds ?? [];
    const mailBody = followupArtifactIds.length > 0
      ? (cleanText || displayBody)
      : (attachmentNames.length > 0 && cleanText
        ? `${cleanText}\n\n[附件：${attachmentNames.join("、")}]`
        : displayBody);

    this.store.workspace.sendMail({
      channelId,
      taskId: rootId,
      rootTaskId: rootId,
      toAgentId: ownerAgentId,
      kind: "boss_instruction",
      subject: `${mailSubjectPrefix}：${matter.title}`,
      body: mailBody,
      ...(followupArtifactIds.length > 0 ? { artifactIds: followupArtifactIds } : {}),
      metadata: {
        ...(options?.triggerMeta ?? {}),
        ...(asyncSourceTaskId ? { asyncSourceTaskId } : {}),
        followupTaskId: followup.id,
        ...(!options?.assigneeAgentId?.trim() ? { followMatterOwner: true } : {}),
        ...(priorDisposition === "closed" || priorDisposition === "waiting" ? { priorDisposition } : {}),
        ...(isInterveningPartner ? { interveningAgentId: ownerAgentId } : {}),
        ...(options?.deliveryMode ? { deliveryMode: options.deliveryMode } : {}),
        ...(isCleanContext ? { contextMode: "clean", freshContext: true } : {}),
        ...(oneShotProviderId ? { oneShotProviderId, relayToProviderId: oneShotProviderId } : {}),
        ...(oneShotModel ? { relayToModel: oneShotModel } : {}),
        ...(returnToProviderId ? { returnToProviderId } : {}),
        ...(returnToModel ? { returnToModel } : {}),
        ...(returnToReasoningEffort ? { returnToReasoningEffort } : {}),
        ...(attachmentNames.length > 0 ? { attachmentNames } : {}),
        ...(followupArtifactIds.length > 0 && !cleanText ? { emptyText: true } : {}),
      },
    }, followup.createdAt);

    const triggerKind = typeof options?.triggerMeta?.triggerKind === "string"
      ? options.triggerMeta.triggerKind
      : undefined;
    const isSystemAutoTrigger = isAutomaticTurn(triggerKind);
    if (matter.waitingMeta?.lockedRuntimeTaskId && isSystemAutoTrigger && triggerKind !== "retry_with_runtime") {
      // Keep the callback in the conversation and queue until the user resumes the lead.
      this.callbacks.onStateChange(channelId);
      return rootId;
    }
    const resetLedgerForUserWave = !isSystemAutoTrigger && matter.workingLedger?.executionTrack
      ? {
          ...matter.workingLedger,
          executionTrack: resetExecutionTrackForNewUserWave(matter.workingLedger.executionTrack, followup.createdAt),
          updatedAt: followup.createdAt,
        }
      : undefined;

    // If the root matter was previously interrupted/failed/stopped, cleanly close its stale
    // interrupted status because this follow-up turn is now taking over execution on the Matter.
    const supersedeStaleRoot = matter.status === "interrupted" || matter.status === "failed" || matter.status === "stopped";
    this.store.updateMatterMeta(rootId, {
      ...(supersedeStaleRoot ? { status: "completed" as const, error: null, finishedAt: matter.finishedAt ?? followup.createdAt } : {}),
      ...(resetLedgerForUserWave ? { workingLedger: resetLedgerForUserWave } : {}),
      matterPhase: "running",
      disposition: "in_progress",
      waitingMeta: null,
      closedAt: null,
      bossSummary: options?.bossSummary?.trim()
        || (isInterveningPartner
          ? `已请「${assigneeName}」介入：${boundText(displayBody, 90)}`
          : `已收到你的指示：${boundText(displayBody, 100)}`),
    });

    if (!options?.deferTick) {
      this.callbacks.onStateChange(channelId);
      this.callbacks.scheduleTick();
    }
    return rootId;
  }

  /**
   * Zero-hop parallel fan-out when the user explicitly @mentions 2+ partners in a Matter
   * (either in the initial `matter_create` prompt or in a follow-up `matter_instruct`).
   * Launches independent concurrent `subtask` turns for every mentioned partner without
   * waiting for the lead owner to decompose steps first; once all mentioned partners finish,
   * `syncMatterAfterSubtaskProgress` automatically triggers a lead-owner final synthesis turn.
   */
  dispatchDirectMentionFanout(params: {
    rootTaskId: string;
    threadPage?: { before?: string };
    mentionedAgentIds: readonly string[];
    rawUserText: string;
    reviewFocus?: string;
    attachments?: Send["attachments"];
    deliveryMode?: MatterInstructionDeliveryMode;
    triggerMeta?: Record<string, unknown>;
    isInitialMatterCreate?: boolean;
    deferTick?: boolean;
  }): { xray: MatterXray; fanoutBatchId: string; tasks: BackgroundTask[] } {
    const target = this.store.background.task(params.rootTaskId);
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const matter = matterForExecution(this.store.backgroundDetail(rootId, false).task);
    const channelId = matter.channelId ?? DEFAULT_CHANNEL_ID;
    const cleanText = params.rawUserText.trim();
    // Initial uploads already belong to the root. Follow-up uploads are consumed once
    // by the first task, then shared by ID (staged files cannot be moved twice).
    const batchAttachments = params.isInitialMatterCreate ? matter.attachmentIds ?? [] : params.attachments ?? [];
    const attachmentNames = batchAttachments.map((att) => {
      if (typeof att === "string") return this.store.artifact(att, matter.orgId).name;
      return "artifactId" in att ? this.store.artifact(att.artifactId, matter.orgId).name : att.name;
    });
    const displayBody = cleanText
      || (attachmentNames.length > 0 ? `附上 ${attachmentNames.join("、")}，请各位结合这些文件并行给出判断。` : "请并行给出各自视角的判断。");

    const uniqueIds = [...new Set(params.mentionedAgentIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) {
      return { xray: this.store.getMatterXray(rootId, params.threadPage), fanoutBatchId: "", tasks: [] };
    }

    const partnerProfiles = uniqueIds
      .map((id) => this.store.workspace.findAgent(id))
      .filter((a): a is NonNullable<typeof a> => Boolean(a));
    if (batchAttachments.length && (partnerProfiles.length !== uniqueIds.length
      || partnerProfiles.some((profile) => profile.archived || profile.orgId !== matter.orgId))) {
      throw new Error("仅可将附件分发给当前组织中可用的伙伴。");
    }
    this.addMatterCollaborators(rootId, ...uniqueIds);
    const fanoutBatchId = randomUUID().slice(0, 8);
    const priorDisposition = matter.disposition;
    const partnerNamesLabel = partnerProfiles.map((p) => `「${p.name}」`).join("、");
    const previousConclusion = params.isInitialMatterCreate ? "" : this.buildRecentGroupTurnsDigest(rootId, matter);
    const docs = this.store.workspace.listDocuments({ rootTaskId: rootId });
    const now = Date.now();

    const explicitReview = params.reviewFocus !== undefined;
    const mayResume = !params.isInitialMatterCreate && !explicitReview;
    const priorSubtasks = mayResume ? this.store.listSubtasksForMatter(rootId, false) : [];
    const priorFollowups = mayResume ? this.store.listFollowupsForMatter(rootId, false) : [];
    const createdTasks: BackgroundTask[] = [];
    for (let idx = 0; idx < uniqueIds.length; idx += 1) {
      const agentId = uniqueIds[idx]!;
      const profile = this.store.workspace.findAgent(agentId);
      const partnerName = profile?.name ?? agentId;
      const peerLabels = partnerProfiles
        .filter((p) => p.id !== agentId)
        .map((p) => `「${p.name}」`)
        .join("、");
      const hasPriorRun = mayResume && Boolean(
        this.store.workspace.getActiveSession(channelId, agentId, rootId)
        || matter.assigneeAgentId === agentId
        || priorSubtasks.some((s) => s.assigneeAgentId === agentId)
        || priorFollowups.some((f) => f.assigneeAgentId === agentId),
      );
      const sessionMarker = explicitReview ? "fresh" : hasPriorRun ? "continue" : "clean";

      const promptSections = [
        `用户在本任务「${matter.title}」（rootTaskId: ${rootId}）中同时点名了 ${partnerNamesLabel}，请你作为「${partnerName}」按用户分工直接完成自己的部分：`,
        explicitReview
          ? `请在本次新会话中对照原始要求和材料自行核实，报告问题、依据与未核实项。只做检查，不修改、不再派单。\n${params.reviewFocus}`
          : displayBody,
        ...(attachmentNames.length > 0 ? [`随本次消息附带的附件：${attachmentNames.join("、")}`] : []),
        ...(peerLabels
          ? [
            `【并行协同说明】${peerLabels} 也已收到本次请求，正在并行处理。请根据本次材料给出自己的成果或判断，标明关键依据和未核实之处。只要求检查时不动原件。不要替同伴作答或向同批伙伴重复派单。全部回复后，系统会自动交由任务负责人汇总。`,
          ]
          : []),
        `---`,
        ...(!params.isInitialMatterCreate ? [`原始任务要求：\n${boundText(matter.text, 2_000)}`] : []),
        ...(previousConclusion
          ? [`近期讨论与交付摘要：\n${boundText(previousConclusion, 3_200)}`]
          : []),
        ...(docs.length > 0
          ? [`当前任务关联文档：\n${docs.map((d) => `- ${d.title}（docKey: ${d.docKey}, kind: ${d.kind}, status: ${d.status}）`).join("\n")}`]
          : []),
      ];

      const attachments = createdTasks[0]?.attachmentIds ?? batchAttachments;
      const sub = this.store.createBackgroundTask({
        ...(matter.orgId ? { orgId: matter.orgId } : {}),
        ...(matter.projectId ? { projectId: matter.projectId } : {}),
        requestId: `fanout:${fanoutBatchId}:${sessionMarker}:${agentId}`,
        title: `${partnerName}并行视角：${boundText(matter.title, 48)}`,
        text: promptSections.join("\n\n"),
        ...(attachments.length ? { attachments } : {}),
        channelId,
        assigneeAgentId: agentId,
        parentTaskId: rootId,
        rootTaskId: rootId,
        taskKind: "subtask",
        workspaceMode: matter.workspaceMode ?? "isolated_dir",
        ...(matter.workspacePath ? { workspacePath: matter.workspacePath } : {}),
        priority: (matter.priority ?? 0) + 6,
      });
      createdTasks.push(sub);
    }

    if (!params.isInitialMatterCreate) {
      const sharedAttachmentIds = createdTasks[0]?.attachmentIds ?? [];
      const mailBody = sharedAttachmentIds.length > 0
        ? (cleanText || displayBody)
        : (attachmentNames.length > 0 && cleanText
          ? `${cleanText}\n\n[附件：${attachmentNames.join("、")}]`
          : displayBody);
      this.store.workspace.sendMail({
        channelId,
        taskId: rootId,
        rootTaskId: rootId,
        kind: "boss_instruction",
        subject: `并行征询（${partnerNamesLabel}）：${matter.title}`,
        body: mailBody,
        ...(sharedAttachmentIds.length > 0 ? { artifactIds: sharedAttachmentIds } : {}),
        metadata: {
          ...(params.triggerMeta ?? {}),
          directMentionFanout: true,
          fanoutBatchId,
          mentionedAgentIds: uniqueIds,
          fanoutTaskIds: createdTasks.map((t) => t.id),
          ...(priorDisposition === "closed" || priorDisposition === "waiting" ? { priorDisposition } : {}),
          ...(params.deliveryMode ? { deliveryMode: params.deliveryMode } : {}),
          ...(attachmentNames.length > 0 ? { attachmentNames } : {}),
        },
      }, now);
    }

    const supersedeRoot = Boolean(params.isInitialMatterCreate)
      || matter.status === "interrupted"
      || matter.status === "failed"
      || matter.status === "stopped";
    this.store.recomputeMatterProgress(rootId);
    this.store.updateMatterMeta(rootId, {
      ...(supersedeRoot ? { status: "completed" as const, error: null, finishedAt: matter.finishedAt ?? now } : {}),
      matterPhase: "running",
      disposition: "in_progress",
      waitingMeta: null,
      closedAt: null,
      bossSummary: `已并行唤醒 ${partnerNamesLabel} 各自作答`,
    });

    if (!params.deferTick) {
      this.callbacks.onStateChange(channelId);
      this.callbacks.scheduleTick();
    }
    return {
      xray: this.store.getMatterXray(rootId, params.threadPage),
      fanoutBatchId,
      tasks: createdTasks,
    };
  }

  private cancelOrStopRecoveries(
    rootTaskId: string,
    reason: string,
    opts?: { failedTaskId?: string; excludeTaskId?: string },
  ): number {
    if (this.callbacks.stopActiveRecoveries) {
      return this.callbacks.stopActiveRecoveries(rootTaskId, reason, opts);
    }
    return this.store.cancelQueuedRecoveries(rootTaskId, reason, opts?.failedTaskId);
  }

  private addMatterCollaborators(_rootTaskId: string, ..._agentIds: (string | undefined)[]) {
    // Single-partner architecture: no multi-partner collaborator list to persist.
  }

  getMatterRelayWaveState(rootTaskId: string, mails = this.store.workspace.listMatterRelayMail(rootTaskId)): MatterRelayWaveState {
    const matter = this.store.background.task(rootTaskId);
    const channelId = matter.channelId ?? DEFAULT_CHANNEL_ID;
    const channel = this.store.workspace.getChannel(channelId);
    return computeMatterRelayWaveState({
      matter,
      mails,
      maxHops: channel.guardrails.maxHops,
    });
  }

  /** Compact only the exact generated section, leaving retries, user text and persisted tasks intact. */
  handoffPrompt(
    task: BackgroundTask, agentId: string, prompt: string,
    readTool: () => "team_read_mail" | "keyline_toolset_read" | undefined,
  ): string {
    if (task.taskKind !== "subtask" || task.assigneeAgentId !== agentId
      || Buffer.byteLength(task.text) <= INLINE_HANDOFF_BYTES || !prompt.includes(task.text)) return prompt;
    const mail = currentHandoffMail(this.store.workspace, {
      channelId: task.channelId, taskId: task.id, rootTaskId: task.rootTaskId, agentId,
    });
    if (!mail) return prompt;
    const action = mail.metadata?.nextAction;
    const suffix = typeof action === "string" && action ? `\n\n下一步期望动作：${action}` : "";
    const summary = suffix && mail.body.endsWith(suffix) ? mail.body.slice(0, -suffix.length) : mail.body;
    const excerpt = handoffExcerpt(summary);
    if (excerpt === summary) return prompt;
    const section = handoffSection(mail.subject, summary);
    if (!task.text.includes(section) || prompt.indexOf(section) !== prompt.lastIndexOf(section)) return prompt;
    const tool = readTool();
    if (!tool) return prompt;
    const call = tool === "team_read_mail" ? "team_read_mail({currentHandoff:true})"
      : 'keyline_toolset_read({tool:"team_read_mail",input:{currentHandoff:true}})';
    const note = `【交接节选】涉及授权、执行边界或缺失细节，先用 ${call} 核对原文，后续页传 page=nextPage。`;
    return prompt.replace(section, () => handoffSection(mail.subject, note + "\n" + excerpt));
  }

  /**
   * First-class self-organizing turn relay inside a Matter:
   * passes context + turn ownership to another execution engine (or partner),
   * with per-wave hop budget, per-engine session isolation/resume, and optional
   * automatic return callback (`returnToProviderId` / `returnToAgentId`).
   */
  dispatchMatterHandoff(params: {
    channelId?: string;
    rootTaskId: string;
    sourceTaskId?: string;
    projectId?: string;
    transferOwnership?: boolean;
    fromAgentId: string;
    toAgentId?: string;
    fromProviderId?: string;
    toProviderId?: string;
    toModel?: string;
    toReasoningEffort?: ReasoningEffortLevel;
    subject: string;
    summary: string;
    nextAction?: string;
    intent: MatterRelayIntent;
    contextMode?: MatterContextMode;
    freshContext?: boolean;
    returnToAgentId?: string;
    returnToProviderId?: string;
    returnToModel?: string;
    returnToReasoningEffort?: ReasoningEffortLevel;
    artifactIds?: string[];
    autoWake?: boolean;
    autoReturn?: boolean;
    deferTick?: boolean;
  }) {
    const target = this.store.background.task(params.rootTaskId);
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const matter = matterForExecution(this.store.backgroundDetail(rootId, false).task);
    const channelId = params.channelId?.trim() || matter.channelId || DEFAULT_CHANNEL_ID;
    const fromAgent = this.store.workspace.getAgent(params.fromAgentId);
    const toAgent = this.store.workspace.getAgent(params.toAgentId?.trim() || params.fromAgentId);
    if (toAgent.archived) {
      throw new Error(`目标伙伴「${toAgent.name}」已归档，无法接收交接。`);
    }
    if ((params.projectId || params.transferOwnership) && (matter.taskKind !== "matter" || !matter.orgId || channelId !== matter.channelId
      || fromAgent.orgId !== matter.orgId || toAgent.orgId !== matter.orgId)) {
      if (params.transferOwnership) throw new Error("只能将当前任务交接给同一工作空间的伙伴。");
      throw new Error("仅可在当前任务及其所在空间内补充项目归属。");
    }

    const fromProviderId = params.fromProviderId?.trim()
      || (params.sourceTaskId ? this.store.background.findTask(params.sourceTaskId)?.runtimeProviderId : undefined)
      || matter.runtimeProviderId
      || fromAgent.runtimeProviderId;
    const toProvider = params.toProviderId?.trim()
      ? this.store.workspace.getProvider(params.toProviderId.trim())
      : (toAgent.id !== fromAgent.id ? this.store.workspace.findProvider(toAgent.runtimeProviderId) : undefined);
    const toProviderId = toProvider?.id;
    const toModel = params.toModel?.trim() || undefined;
    const toReasoningEffort = normalizeReasoningEffort(params.toReasoningEffort);
    const isCrossEngineSameAgent = Boolean(
      toAgent.id === fromAgent.id
      && toProviderId
      && toProviderId !== fromProviderId,
    );
    const isSelfSameEngine = toAgent.id === fromAgent.id && !isCrossEngineSameAgent;

    const targetHasPriorRunInMatter = Boolean(
      this.store.workspace.getActiveSession(channelId, toAgent.id, rootId, toProviderId)
      || (!isCrossEngineSameAgent && (
        matter.assigneeAgentId === toAgent.id
        || this.store.listSubtasksForMatter(rootId, false).some((s) => s.assigneeAgentId === toAgent.id)
        || this.store.listFollowupsForMatter(rootId, false).some((f) => f.assigneeAgentId === toAgent.id)
      )),
    );
    const contextMode = resolveMatterRelayContextMode({
      explicitContextMode: params.contextMode,
      explicitFreshContext: params.freshContext,
      intent: params.intent,
      targetHasPriorRunInMatter,
      selfHandoff: isSelfSameEngine,
    });
    const freshContext = contextMode === "clean";
    const isolateSession = freshContext && (
      params.contextMode === "clean" || params.freshContext === true || isSelfSameEngine
    );
    if (isSelfSameEngine && !freshContext) {
      throw new Error("目标引擎与当前引擎相同，不能把球传给自己。请指定其他已就绪引擎（targetEngine / runtimeProviderId），或确需新会话时指定 contextMode='clean'。");
    }

    const returnToAgent = params.returnToAgentId?.trim()
      ? this.store.workspace.getAgent(params.returnToAgentId.trim())
      : undefined;
    if (returnToAgent?.archived) {
      throw new Error(`指定的回传伙伴「${returnToAgent.name}」已归档，无法自动回传。`);
    }
    const returnToProvider = params.returnToProviderId?.trim()
      ? this.store.workspace.getProvider(params.returnToProviderId.trim())
      : undefined;
    const effectiveReturnToProviderId = returnToProvider && returnToProvider.id !== toProviderId
      ? returnToProvider.id
      : undefined;
    const effectiveReturnToModel = effectiveReturnToProviderId ? (params.returnToModel?.trim() || undefined) : undefined;
    const effectiveReturnToEffort = effectiveReturnToProviderId
      ? normalizeReasoningEffort(params.returnToReasoningEffort)
      : undefined;
    const effectiveReturnToId = returnToAgent && (returnToAgent.id !== toAgent.id || Boolean(effectiveReturnToProviderId))
      ? returnToAgent.id
      : (effectiveReturnToProviderId ? fromAgent.id : undefined);

    const autoWake = params.autoWake !== false;
    if (params.transferOwnership && (fromAgent.archived || matter.matterPhase === "cancelled"
      || fromAgent.id === toAgent.id || params.returnToAgentId || params.returnToProviderId
      || (params.intent !== "collaborate" && params.intent !== "revision"))) {
      throw new Error("移交负责人适用于活跃任务的协作或修改交接，请选择另一位伙伴并省略自动回传。");
    }
    const waveMails = this.store.workspace.listMatterRelayMail(rootId);
    const waveState = this.getMatterRelayWaveState(rootId, waveMails);

    if (autoWake && waveState.nextHop > waveState.maxHops) {
      throw new Error(
        `本轮协同接力已达上限（${waveState.usedHops}/${waveState.maxHops} 跳），不可继续传球。请直接收口交付当前共识结论，或调用 team_escalate_to_boss 将双方分歧与推荐方案交给老板拍板。`,
      );
    }

    const hop = autoWake ? waveState.nextHop : 0;
    const remainingHops = autoWake ? Math.max(0, waveState.maxHops - hop) : waveState.remainingHops;
    const subject = params.subject.trim();
    const summary = params.summary.trim();
    const nextAction = params.nextAction?.trim() || undefined;
    const artifactIds = this.store.matterHandoffArtifacts(matter, { ...params, toAgentId: toAgent.id, channelId, autoWake });
    const intentLabel = MATTER_RELAY_INTENT_LABELS[params.intent];
    const fromProviderRecord = fromProviderId ? this.store.workspace.findProvider(fromProviderId) : undefined;
    const fromEngineLabel = fromProviderRecord?.name ?? fromProviderId;
    const toEngineLabel = toProvider
      ? (toModel ? `${toProvider.name} · ${toModel}` : toProvider.name)
      : undefined;
    const returnToEngineLabel = returnToProvider
      ? (effectiveReturnToModel ? `${returnToProvider.name} · ${effectiveReturnToModel}` : returnToProvider.name)
      : undefined;

    let wakeTask: BackgroundTaskInput | undefined;
    if (autoWake) {
      const docs = this.store.workspace.listDocuments({ rootTaskId: rootId, limit: 5 });
      const relayChain = buildMatterRelayChain({
        mails: waveMails,
        waveId: waveState.waveId,
        sourceTaskId: params.sourceTaskId,
        currentFromAgentId: fromAgent.id,
        currentToAgentId: toAgent.id,
        resolveAgentName: (id) => this.store.workspace.findAgent(id)?.name ?? id,
      });
      const relayHeader = formatRelayHopGuidance({
        hop,
        maxHops: waveState.maxHops,
        intent: params.intent,
        fromAgentName: fromAgent.name,
        fromAgentId: fromAgent.id,
        toAgentId: toAgent.id,
        ...(isCrossEngineSameAgent && fromEngineLabel ? { fromEngineLabel } : {}),
        ...(isCrossEngineSameAgent && toEngineLabel ? { toEngineLabel } : {}),
        relayChain,
        ...(effectiveReturnToId ? { returnToAgentId: effectiveReturnToId, returnToAgentName: returnToAgent?.name } : {}),
        ...(effectiveReturnToProviderId ? { returnToProviderId: effectiveReturnToProviderId, returnToEngineLabel } : {}),
      });

      const instruction = findRelayUserInstruction(waveMails, params.sourceTaskId);
      const latestRequest = instruction ? [`## 本轮用户要求\n${boundText(instruction, 2_000)}`] : [];
      let targetPrompt: string;
      if (params.intent === "review") {
        const reviewUserPrompt = buildIndependentVerifyUserPrompt({
          objective: boundText(matter.text, 4_000) || matter.title,
          deliverable: boundText(summary, 16_000),
          documents: docs.slice(0, 3),
        });
        targetPrompt = [
          relayHeader,
          ...latestRequest,
          `## 交接主题\n${boundText(subject, 500)}`,
          ...(nextAction ? [`## 伙伴建议核查的重点\n${boundText(nextAction, 2_000)}`] : []),
          reviewUserPrompt,
        ].join("\n\n");
      } else {
        const recentDigest = isolateSession ? undefined : this.buildRecentGroupTurnsDigest(rootId, matter, {
          fromAgentId: fromAgent.id, summary, returnedTaskId: params.autoReturn ? params.sourceTaskId : undefined,
        });
        const sections = [
          relayHeader,
          ...(params.transferOwnership
            ? ["你已接任这件主任务的负责人。接手整个任务，直接向用户交付，并继续响应用户在此任务里的后续消息。"]
            : []),
          ...latestRequest,
          handoffSection(subject, summary),
          ...(nextAction ? [`## 期望你完成的动作\n${nextAction}`] : []),
          `---`,
          ...(instruction && instruction === matter.text.trim() ? [] : [`原始任务要求：\n${boundText(matter.text, 2_000)}`]),
          ...(recentDigest ? [`任务群聊近期发言摘要：\n${boundText(recentDigest, 3_600)}`] : []),
          ...(docs.length > 0
            ? [`当前任务关联文档：\n${docs.map((d) => `- ${d.title}（docKey: ${d.docKey}, kind: ${d.kind}, status: ${d.status}）`).join("\n")}`]
            : []),
        ];
        targetPrompt = sections.join("\n\n");
      }

      const taskTitlePrefix = params.intent === "review"
        ? "核查"
        : params.intent === "revision"
          ? "修改"
          : params.intent === "report_back"
            ? "汇报"
            : "协助";
      const requestId = `relay:${params.intent}${isolateSession ? ":fresh" : ""}:${randomUUID().slice(0, 8)}`;

      wakeTask = {
        ...(matter.orgId ? { orgId: matter.orgId } : {}),
        ...(matter.projectId ? { projectId: matter.projectId } : {}),
        requestId,
        title: `${taskTitlePrefix}：${boundText(subject, 88)}`,
        text: targetPrompt,
        ...(artifactIds.length ? { attachments: artifactIds } : {}),
        channelId,
        assigneeAgentId: toAgent.id,
        parentTaskId: params.sourceTaskId ?? rootId,
        rootTaskId: rootId,
        taskKind: params.intent === "review" ? "review" : "subtask",
        workspaceMode: matter.workspaceMode ?? "shared",
        ...(matter.workspacePath ? { workspacePath: matter.workspacePath } : {}),
        ...(toProviderId ? { runtimeProviderId: toProviderId } : {}),
        ...(toModel ? { runtimeModel: toModel } : {}),
        ...(toReasoningEffort ? { reasoningEffort: toReasoningEffort } : {}),
        ...(toProviderId || toModel || toReasoningEffort
          ? {
              runtimeRoutingMeta: {
                source: "handoff",
                ...(fromProviderId ? { fromProviderId } : {}),
                decidedAt: Date.now(),
              },
            }
          : {}),
        priority: (matter.priority ?? 0) + 5,
      };
    }

    const mailBody = nextAction ? `${summary}\n\n下一步期望动作：${nextAction}` : summary;
    const { mail, wokenTask, assignedProject, nextOwnerId } = this.store.commitMatterHandoff({
      rootTaskId: rootId,
      projectId: params.projectId,
      transferOwnership: params.transferOwnership,
      wakeTask,
      mail: {
        channelId,
        taskId: params.sourceTaskId ?? rootId,
        rootTaskId: rootId,
        fromAgentId: fromAgent.id,
        toAgentId: toAgent.id,
        kind: params.intent === "review" ? "review_request" : "handoff",
        subject,
        body: mailBody,
        artifactIds,
        hopCount: hop,
        metadata: {
          ...(autoWake ? { matterRelay: true } : {}),
          relayIntent: params.intent,
          contextMode,
          ...(autoWake ? { relayHop: hop, relayMaxHops: waveState.maxHops, relayWaveId: waveState.waveId } : {}),
          relayFromAgentId: fromAgent.id,
          relayToAgentId: toAgent.id,
          ...(fromProviderId ? { relayFromProviderId: fromProviderId } : {}),
          ...(toProviderId ? { relayToProviderId: toProviderId } : {}),
          ...(toModel ? { relayToModel: toModel } : {}),
          ...(params.sourceTaskId ? { sourceTaskId: params.sourceTaskId } : {}),
          ...(freshContext ? { freshContext: true } : {}),
          ...(nextAction ? { nextAction } : {}),
          ...(effectiveReturnToId ? { returnToAgentId: effectiveReturnToId } : {}),
          ...(effectiveReturnToProviderId ? { returnToProviderId: effectiveReturnToProviderId } : {}),
          ...(effectiveReturnToModel ? { returnToModel: effectiveReturnToModel } : {}),
          ...(effectiveReturnToEffort ? { returnToReasoningEffort: effectiveReturnToEffort } : {}),
          ...(params.autoReturn ? { autoReturn: true } : {}),
          ...(params.intent === "review" && autoWake && isolateSession ? { independentReview: true } : {}),
        },
      },
    });

    this.addMatterCollaborators(rootId, fromAgent.id, toAgent.id, effectiveReturnToId);

    const recipientLabel = isCrossEngineSameAgent && toEngineLabel ? toEngineLabel : toAgent.name;
    const senderLabel = isCrossEngineSameAgent && fromEngineLabel ? fromEngineLabel : fromAgent.name;

    if (autoWake && wokenTask && matter.matterPhase !== "cancelled") {
      const supersedeStaleRoot = matter.status === "interrupted" || matter.status === "failed" || matter.status === "stopped"
        || Boolean(nextOwnerId && matter.status === "queued");
      this.store.updateMatterMeta(rootId, {
        ...(supersedeStaleRoot ? { status: "completed" as const, error: null, finishedAt: matter.finishedAt ?? wokenTask.createdAt } : {}),
        matterPhase: "running",
        disposition: "in_progress",
        waitingMeta: null,
        closedAt: null,
        bossSummary: params.autoReturn
          ? `「${senderLabel}」已交回「${recipientLabel}」继续处理`
          : `「${recipientLabel}」正在处理：${boundText(subject, 80)}`,
      });
    }

    if (!params.deferTick) {
      this.callbacks.onStateChange(channelId);
      if (autoWake) this.callbacks.scheduleTick();
    }

    const returnHint = effectiveReturnToProviderId && isCrossEngineSameAgent
      ? `对方引擎完成后会自动回传给「${returnToEngineLabel ?? effectiveReturnToProviderId}」续跑原会话收尾。`
      : effectiveReturnToId && returnToAgent
        ? `对方完成后会自动回传给「${returnToAgent.name}」收尾。`
        : "";
    return {
      ok: true,
      mail,
      ...(wokenTask ? { wokenTaskId: wokenTask.id } : {}),
      ...(assignedProject ? { assignedProjectId: assignedProject.id } : {}),
      ...(nextOwnerId ? { ownerAgentId: nextOwnerId } : {}),
      relayIntent: params.intent,
      contextMode,
      hopCount: hop,
      maxHops: waveState.maxHops,
      remainingHops,
      ...(toProviderId ? { runtimeProviderId: toProviderId } : {}),
      ...(toModel ? { runtimeModel: toModel } : {}),
      ...(effectiveReturnToId ? { returnToAgentId: effectiveReturnToId } : {}),
      ...(effectiveReturnToProviderId ? { returnToProviderId: effectiveReturnToProviderId } : {}),
      message: nextOwnerId
        ? `「${toAgent.name}」已接任任务负责人。${autoWake ? "对方将直接推进，" : ""}后续未点名的消息将由对方接收。请简短告知用户并结束本轮。`
        : autoWake
        ? `已将球权传给「${recipientLabel}」（${intentLabel} · 第 ${hop}/${waveState.maxHops} 跳，剩余 ${remainingHops} 跳）。${returnHint}无需等待，请简短告知用户并立即结束本轮，由对方继续推进并发言。`
        : `已记录向「${recipientLabel}」的交接信息（未唤醒）。`,
    };
  }

  /**
   * Dispatch a visible, clean-context independent review turn (`taskKind: "review"`) into the
   * Matter's group-chat stream so the reviewer partner joins under their own avatar & name,
   * executes with their normal capabilities (unless `readOnly: true` is explicitly requested),
   * and posts structured findings directly in the thread.
   */
  dispatchMatterReview(params: {
    rootTaskId: string;
    threadPage?: { before?: string };
    sourceTaskId?: string;
    reviewerAgentId: string;
    callerProviderId?: string;
    reviewerProviderId?: string;
    resolvedReviewerProviderId?: string;
    reasoningEffort?: ReasoningEffortLevel;
    requestedBy: "boss" | "agent";
    callerAgentId?: string;
    returnToAgentId?: string;
    objective?: string;
    deliverable?: string;
    focusPoints?: string;
    targetPaths?: readonly IndependentVerifyCheckedPath[];
    documentIds?: readonly string[];
    readOnly?: boolean;
    rawUserText?: string;
    attachments?: Send["attachments"];
    triggerMeta?: Record<string, unknown>;
    deferTick?: boolean;
  }): {
    reviewTask: BackgroundTask;
    xray: MatterXray;
    checkedDocuments: IndependentVerifyCheckedDoc[];
    checkedPaths: string[];
    hopCount?: number;
    maxHops?: number;
    remainingHops?: number;
  } {
    const target = this.store.background.task(params.rootTaskId);
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const matter = matterForExecution(this.store.backgroundDetail(rootId, false).task);
    const channelId = matter.channelId ?? DEFAULT_CHANNEL_ID;
    const reviewer = this.store.workspace.resolveAgent(params.reviewerAgentId, matter.orgId);
    if (reviewer.archived) {
      throw new Error(`指定的复核伙伴「${reviewer.name}」已归档，无法执行复核。`);
    }

    const returnToAgent = params.returnToAgentId?.trim()
      ? this.store.workspace.findResolvedAgent(params.returnToAgentId.trim(), matter.orgId)
      : undefined;
    if (returnToAgent?.archived) {
      throw new Error(`指定的回传伙伴「${returnToAgent.name}」已归档，无法自动回传。`);
    }
    const effectiveReturnToId = returnToAgent && returnToAgent.id !== reviewer.id
      ? returnToAgent.id
      : undefined;

    const waveState = this.getMatterRelayWaveState(rootId);
    if (params.requestedBy === "agent" && waveState.nextHop > waveState.maxHops) {
      throw new Error(
        `本轮协同接力已达上限（${waveState.usedHops}/${waveState.maxHops} 跳），不可继续发起复核接力。请直接收口交付当前共识结论，或调用 team_escalate_to_boss 将双方分歧交给老板拍板。`,
      );
    }
    const relayHop = params.requestedBy === "agent" ? waveState.nextHop : undefined;
    const remainingHops = relayHop !== undefined ? Math.max(0, waveState.maxHops - relayHop) : waveState.maxHops;

    const loadedDocs = params.documentIds && params.documentIds.length > 0
      ? params.documentIds.map((docId) => this.store.workspace.getDocument(docId))
      : this.store.workspace.listDocuments({ rootTaskId: rootId, limit: 3 });
    const checkedPaths = params.targetPaths ? [...params.targetPaths] : [];

    let effectiveDeliverable = params.deliverable?.trim() || undefined;
    if (!effectiveDeliverable) {
      const digest = this.buildRecentGroupTurnsDigest(rootId, matter, undefined, INDEPENDENT_VERIFY_MAX_DELIVERABLE_CHARS);
      if (digest) effectiveDeliverable = boundText(digest, INDEPENDENT_VERIFY_MAX_DELIVERABLE_CHARS);
    }

    const producedArtifacts = (() => {
      try {
        return this.store.getMatterXray(rootId).artifacts.slice(0, 16).map((art) => ({
          id: art.id,
          name: art.name,
          mimeType: art.mimeType,
          sizeBytes: art.size,
        }));
      } catch {
        return [];
      }
    })();

    const objective = params.objective?.trim() || boundText(matter.text, 4_000) || matter.title;
    const focusPoints = params.focusPoints?.trim() || undefined;
    const baseReviewPrompt = buildIndependentVerifyUserPrompt({
      objective,
      deliverable: effectiveDeliverable,
      focusPoints,
      documents: loadedDocs,
      ...(producedArtifacts.length > 0 ? { artifacts: producedArtifacts } : {}),
      checkedPaths,
    });
    const callerAgent = params.callerAgentId ? this.store.workspace.findAgent(params.callerAgentId) : undefined;
    const reviewPrompt = relayHop !== undefined
      ? [
          formatRelayHopGuidance({
            hop: relayHop,
            maxHops: waveState.maxHops,
            intent: "review",
            fromAgentName: callerAgent?.name,
            fromAgentId: params.callerAgentId,
            ...(effectiveReturnToId ? { returnToAgentId: effectiveReturnToId, returnToAgentName: returnToAgent?.name } : {}),
          }),
          baseReviewPrompt,
        ].join("\n\n")
      : baseReviewPrompt;

    const safeAttachments = Array.isArray(params.attachments) ? params.attachments : [];
    const attachmentNames = safeAttachments
      .map((att) => (typeof att === "string" ? att : "artifactId" in att ? att.artifactId : att.name))
      .filter(Boolean);
    const requestPrefix = params.requestedBy === "boss" ? "boss-review" : "independent-review";
    const reviewTitle = `独立复核：${matter.title}`;

    const reviewTask = this.store.createBackgroundTask({
      ...(matter.orgId ? { orgId: matter.orgId } : {}),
      ...(matter.projectId ? { projectId: matter.projectId } : {}),
      requestId: `${requestPrefix}:${rootId}:${randomUUID().slice(0, 8)}`,
      title: reviewTitle,
      text: reviewPrompt,
      ...(safeAttachments.length > 0 ? { attachments: safeAttachments } : {}),
      channelId,
      assigneeAgentId: reviewer.id,
      ...(params.callerAgentId ? { creatorAgentId: params.callerAgentId } : {}),
      parentTaskId: params.sourceTaskId ?? rootId,
      rootTaskId: rootId,
      taskKind: "review",
      workspaceMode: matter.workspaceMode ?? "shared",
      ...(matter.workspacePath ? { workspacePath: matter.workspacePath } : {}),
      ...(params.readOnly === true ? { executionSafetyMode: "readonly" as const } : {}),
      ...(params.reviewerProviderId?.trim() ? { runtimeProviderId: params.reviewerProviderId.trim() } : {}),
      ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort } : {}),
      priority: (matter.priority ?? 0) + 5,
    });

    const reviewArtifactIds = reviewTask.attachmentIds ?? [];
    if (params.requestedBy === "boss") {
      const rawDisplay = params.rawUserText?.trim()
        || (focusPoints ? `/review ${focusPoints}` : "/review");
      const mailBody = reviewArtifactIds.length > 0
        ? rawDisplay
        : (attachmentNames.length > 0 && rawDisplay
          ? `${rawDisplay}\n\n[附件：${attachmentNames.join("、")}]`
          : rawDisplay);
      this.store.workspace.sendMail({
        channelId,
        taskId: rootId,
        rootTaskId: rootId,
        toAgentId: reviewer.id,
        kind: "boss_instruction",
        subject: `独立复核（${reviewer.name}）：${matter.title}`,
        body: mailBody,
        ...(reviewArtifactIds.length > 0 ? { artifactIds: reviewArtifactIds } : {}),
        metadata: {
          ...(params.triggerMeta ?? {}),
          reviewTaskId: reviewTask.id,
          wokenTaskId: reviewTask.id,
          interveningAgentId: reviewer.id,
          reviewMode: true,
          ...(attachmentNames.length > 0 ? { attachmentNames } : {}),
        },
      }, reviewTask.createdAt);
    } else {
      const relayToProviderId = params.reviewerProviderId?.trim() || params.resolvedReviewerProviderId?.trim() || reviewer.runtimeProviderId;
      this.store.workspace.sendMail({
        channelId,
        taskId: reviewTask.id,
        rootTaskId: rootId,
        ...(params.callerAgentId ? { fromAgentId: params.callerAgentId } : {}),
        toAgentId: reviewer.id,
        kind: "review_request",
        subject: `邀请「${reviewer.name}」进群独立复核`,
        body: focusPoints || boundText(objective, 320),
        hopCount: relayHop ?? 1,
        metadata: {
          matterRelay: true,
          relayIntent: "review",
          contextMode: "clean",
          relayHop: relayHop ?? 1,
          relayMaxHops: waveState.maxHops,
          relayWaveId: waveState.waveId,
          ...(params.callerAgentId ? { relayFromAgentId: params.callerAgentId } : {}),
          relayToAgentId: reviewer.id,
          ...(params.callerProviderId?.trim() ? { relayFromProviderId: params.callerProviderId.trim() } : {}),
          ...(relayToProviderId ? { relayToProviderId } : {}),
          ...(params.sourceTaskId ? { sourceTaskId: params.sourceTaskId } : {}),
          wokenTaskId: reviewTask.id,
          freshContext: true,
          ...(effectiveReturnToId ? { returnToAgentId: effectiveReturnToId } : {}),
          systemReviewDispatch: true,
          independentReview: true,
          reviewTaskId: reviewTask.id,
        },
      }, reviewTask.createdAt);
    }

    this.addMatterCollaborators(rootId, reviewer.id, params.callerAgentId, effectiveReturnToId);

    const supersedeStaleRoot = matter.status === "interrupted" || matter.status === "failed" || matter.status === "stopped";
    this.store.updateMatterMeta(rootId, {
      ...(supersedeStaleRoot ? { status: "completed" as const, error: null, finishedAt: matter.finishedAt ?? reviewTask.createdAt } : {}),
      matterPhase: "running",
      disposition: "in_progress",
      waitingMeta: null,
      closedAt: null,
      bossSummary: `「${reviewer.name}」正在处理${focusPoints ? `：${boundText(focusPoints, 80)}` : ""}`,
    });

    if (!params.deferTick) {
      this.callbacks.onStateChange(channelId);
      this.callbacks.scheduleTick();
    }

    return {
      reviewTask,
      xray: this.store.getMatterXray(rootId, params.threadPage),
      checkedDocuments: loadedDocs.map((d) => ({
        id: d.id,
        title: d.title,
        kind: d.kind,
        currentRevision: d.currentRevision,
      })),
      checkedPaths: checkedPaths.map((p) => p.resolved),
      ...(relayHop !== undefined ? { hopCount: relayHop, maxHops: waveState.maxHops, remainingHops } : {}),
    };
  }

  /**
   * Retry a matter from the same workspace/context using a different runtime provider
   * (and/or model / reasoning effort), preserving prior conversation turns for comparison.
   */
  retryMatterWithRuntime(params: {
    rootTaskId: string;
    threadPage?: { before?: string };
    runtimeProviderId?: string;
    runtimeModel?: string;
    agentId?: string;
    instruction?: string;
    sourceTurnText?: string;
    sourceProviderId?: string;
    sourceModel?: string;
    reasoningEffort?: string;
    deferTick?: boolean;
  }) {
    const target = this.store.background.task(params.rootTaskId);
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const matter = matterForExecution(this.store.backgroundDetail(rootId, false).task);
    const channelId = matter.channelId ?? DEFAULT_CHANNEL_ID;
    const assigneeAgentId = this.store.workspace.resolveAgent(
      params.agentId?.trim() || matter.assigneeAgentId,
      matter.orgId,
    ).id;
    const targetProvider = params.runtimeProviderId?.trim()
      ? this.store.workspace.getProvider(params.runtimeProviderId.trim())
      : undefined;
    const cleanModel = params.runtimeModel?.trim() || undefined;
    const providerLabel = targetProvider?.name ?? "指定引擎";
    const targetLabel = cleanModel ? `${providerLabel} · ${cleanModel}` : providerLabel;
    const userNote = params.instruction?.trim();
    const pausedTaskId = matter.waitingMeta?.lockedRuntimeTaskId;
    const switchesLockedPrimary = Boolean(pausedTaskId && (targetProvider || cleanModel)
      && assigneeAgentId === this.store.workspace.resolveAgent(matter.assigneeAgentId, matter.orgId).id);
    const interruptedInstruction = switchesLockedPrimary && pausedTaskId !== rootId
      ? this.store.workspace.recentMatterInstructions(rootId)
        .find((message) => message.metadata?.followupTaskId === pausedTaskId)?.body
      : undefined;
    const sourceTurnText = params.sourceTurnText?.trim() || interruptedInstruction;
    const docs = this.store.workspace.listDocuments({ rootTaskId: rootId });
    const promptSections = sourceTurnText
      ? [
          `用户要求换用「${targetLabel}」重新回答本轮问题（保留原回复供对比，rootTaskId: ${rootId}）。`,
          `本轮需要重新回答的内容：\n${boundText(sourceTurnText, 3_600)}`,
          ...(userNote ? [`用户补充要求：\n${userNote}`] : []),
          `---`,
          `原始任务背景：\n${boundText(matter.text, 2_000)}`,
          ...(docs.length > 0
            ? [`当前任务关联文档：\n${docs.map((d) => `- ${d.title}（docKey: ${d.docKey}, kind: ${d.kind}, status: ${d.status}）`).join("\n")}`]
            : []),
          `请基于当前工作区和上下文独立思考并给出更清晰、更高质量的回答；如涉及文件修改请先核对现状再动手。`,
        ]
      : [
          `用户要求换用「${targetLabel}」重新推进任务「${matter.title}」（rootTaskId: ${rootId}）。`,
          ...(userNote ? [`用户补充要求：\n${userNote}`] : []),
          `---`,
          `原始任务要求：\n${boundText(matter.text, 3_600)}`,
          ...(docs.length > 0
            ? [`当前任务关联文档：\n${docs.map((d) => `- ${d.title}（docKey: ${d.docKey}, kind: ${d.kind}, status: ${d.status}）`).join("\n")}`]
            : []),
          `请基于当前工作区和原始需求独立思考并高质量完成交付；不要照搬上一轮有缺陷的方案，如需修改现有文件请先检查现状再动手。`,
        ];

    const followup = this.store.createBackgroundTask({
      ...(matter.orgId ? { orgId: matter.orgId } : {}),
      ...(matter.projectId ? { projectId: matter.projectId } : {}),
      requestId: `retry-runtime:${rootId}:${randomUUID().slice(0, 8)}`,
      title: `换引擎重答（${targetLabel}）：${matter.title}`,
      text: promptSections.join("\n\n"),
      channelId,
      assigneeAgentId,
      parentTaskId: rootId,
      rootTaskId: rootId,
      taskKind: "followup",
      workspaceMode: matter.workspaceMode ?? "isolated_dir",
      ...(matter.workspacePath ? { workspacePath: matter.workspacePath } : {}),
      ...(targetProvider ? { runtimeProviderId: targetProvider.id } : {}),
      ...(cleanModel ? { runtimeModel: cleanModel } : {}),
      ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort as ReasoningEffortLevel } : {}),
      runtimeRoutingMeta: {
        source: "manual",
        reason: "reanswer",
        ...(params.sourceProviderId?.trim() ? { fromProviderId: params.sourceProviderId.trim() } : {}),
        ...(params.sourceModel?.trim() ? { fromModel: params.sourceModel.trim() } : {}),
        decidedAt: Date.now(),
      },
      priority: (matter.priority ?? 0) + 5,
    });
    if (switchesLockedPrimary) {
      this.store.setMatterRuntime(rootId, {
        ...(targetProvider ? { runtimeProviderId: targetProvider.id } : {}),
        runtimeModel: cleanModel ?? null,
        reasoningEffort: normalizeReasoningEffort(params.reasoningEffort) ?? null,
        runtimeRoutingMeta: { source: "manual", lockModel: true, decidedAt: Date.now() },
      });
    }

    const summaryLine = userNote
      ? `换用「${targetLabel}」重答：${boundText(userNote, 120)}`
      : `换用「${targetLabel}」重答本轮（保留原回复供对比）`;

    this.store.workspace.sendMail({
      channelId,
      taskId: rootId,
      rootTaskId: rootId,
      toAgentId: assigneeAgentId,
      kind: "boss_instruction",
      subject: `换引擎重答（${targetLabel}）`,
      body: summaryLine,
      metadata: {
        triggerKind: "retry_with_runtime",
        followupTaskId: followup.id,
        retryRuntimeProviderId: targetProvider?.id,
        ...(cleanModel ? { retryRuntimeModel: cleanModel } : {}),
        retryRuntimeName: targetLabel,
        ...(userNote ? { customInstruction: userNote } : {}),
      },
    }, followup.createdAt);

    const supersedeStaleRoot = matter.status === "interrupted" || matter.status === "failed" || matter.status === "stopped";
    this.store.updateMatterMeta(rootId, {
      ...(supersedeStaleRoot ? { status: "completed" as const, error: null, finishedAt: matter.finishedAt ?? followup.createdAt } : {}),
      matterPhase: "running",
      disposition: "in_progress",
      waitingMeta: null,
      closedAt: null,
      bossSummary: boundText(summaryLine, 120),
    });

    if (!params.deferTick) {
      this.callbacks.onStateChange(channelId);
      this.callbacks.scheduleTick();
    }
    return this.store.getMatterXray(rootId, params.threadPage);
  }

  /**
   * Emit a structured Boss Decision Card when recovery is exhausted or owner explicitly escalates.
   */
  escalateMatterToBoss(params: {
    rootTaskId: string;
    taskId?: string;
    ownerAgentId: string;
    title: string;
    summary: string;
    attempted?: string[];
    options?: DecisionOption[];
    questionKind?: DecisionQuestionKind;
    recommendation?: string;
    reversibility?: DecisionReversibility;
    preferenceKey?: string;
    detail?: Record<string, unknown>;
  }): ApprovalRequest {
    const matter = this.store.background.task(params.rootTaskId);
    const channelId = matter.channelId ?? DEFAULT_CHANNEL_ID;
    const failedTask = params.taskId ? this.store.background.findTask(params.taskId) : undefined;

    // Collect past recovery attempts from mailbox if not explicitly provided.
    const attempted = params.attempted?.length
      ? params.attempted
      : this.store.workspace.listMail({ rootTaskId: matter.id, limit: 40 })
          .filter((m) => m.kind === "failure_report" || m.kind === "recovery_action")
          .slice(-5)
          .map((m) => `${m.subject}：${boundText(m.body.replace(/\s+/g, " "), 140)}`);

    const normalizedCustom = normalizeStructuredDecisionOptions(params.options, {
      questionKind: params.questionKind,
      inferRecommended: true,
    });
    const options = normalizedCustom.length > 0 ? normalizedCustom : DEFAULT_ESCALATION_OPTIONS;
    const questionKind = inferDecisionQuestionKind(options, params.questionKind);
    const recommendation = params.recommendation?.trim()
      ? boundText(params.recommendation.replace(/\s+/g, " ").trim(), 600)
      : undefined;
    const preferenceKey = params.preferenceKey?.trim()
      ? params.preferenceKey.trim().slice(0, 80)
      : undefined;

    const approval = this.store.workspace.createApproval({
      channelId,
      taskId: params.taskId ?? matter.id,
      rootTaskId: matter.id,
      ...(failedTask?.runId ? { runId: failedTask.runId } : {}),
      agentId: params.ownerAgentId,
      actionKind: "owner_escalation",
      title: params.title,
      summary: params.summary,
      attempted,
      options,
      detail: {
        rootTaskId: matter.id,
        failedTaskId: params.taskId,
        questionKind,
        ...(recommendation ? { recommendation } : {}),
        ...(params.reversibility ? { reversibility: params.reversibility } : {}),
        ...(preferenceKey ? { preferenceKey } : {}),
        ...(params.detail ?? {}),
      },
    });

    this.store.workspace.sendMail({
      channelId,
      taskId: params.taskId ?? matter.id,
      rootTaskId: matter.id,
      fromAgentId: params.ownerAgentId,
      kind: "escalation",
      subject: `呈报老板拍板：${params.title}`,
      body: params.summary,
      metadata: { approvalId: approval.id, attempted, optionIds: options.map((o) => o.id) },
    });

    const now = Date.now();
    this.store.updateMatterMeta(matter.id, {
      matterPhase: "needs_boss",
      disposition: "needs_action",
      lastDeliveredAt: now,
      waitingMeta: null,
      bossSummary: `待你拍板：${boundText(params.summary || params.title, 120)}`,
    });

    this.callbacks.onStateChange(channelId);
    this.callbacks.onApprovalCreated?.(approval);
    return approval;
  }

  /**
   * Owner Recovery Loop: catch subtask failures/timeouts/review escalations before bothering the Boss!
   */
  triggerOwnerRecovery(rootTaskId: string, failedTask: BackgroundTask, reason: string) {
    const matter = this.store.background.findTask(rootTaskId);
    if (!matter || matter.matterPhase === "cancelled") return;
    const latestFailed = this.store.background.findTask(failedTask.id);
    if (!latestFailed || (latestFailed.status !== "failed" && latestFailed.status !== "interrupted")) {
      return;
    }
    // Supersede any stale queued/running recovery for the same failed subtask before recording the new attempt.
    this.cancelOrStopRecoveries(matter.id, "已有更新一轮内部排查接管", { failedTaskId: latestFailed.id });
    const channelId = matter.channelId ?? latestFailed.channelId ?? DEFAULT_CHANNEL_ID;
    const ownerAgentId = matter.assigneeAgentId ?? this.store.workspace.getPrimaryPartner(matter.orgId).id;
    const { attempts, maxAttempts, exceeded } = this.store.incrementMatterRecoveryAttempts(matter.id);

    this.store.workspace.sendMail({
      channelId,
      taskId: latestFailed.id,
      rootTaskId: matter.id,
      fromAgentId: latestFailed.assigneeAgentId,
      toAgentId: ownerAgentId,
      kind: "failure_report",
      subject: `子步骤执行受阻，正在排查恢复（第 ${attempts}/${maxAttempts} 次）：${latestFailed.title}`,
      body: `子任务「${latestFailed.title}」（taskId: ${latestFailed.id}）未能顺利完成。\n原因：${reason}`,
      metadata: { failedTaskId: latestFailed.id, attempt: attempts, maxAttempts, error: reason },
    });

    if (exceeded) {
      const blocked = this.store.hasBlockedQueuedSubtask(matter.id);
      const hasOtherActiveWork = this.store.hasActiveMatterWork(matter.id, latestFailed.id);
      const hasDownstreamDependents = blocked.blocked;
      if (!hasDownstreamDependents && !hasOtherActiveWork) {
        // Standalone subtask with no blocked downstream steps: surface the lightweight recovery card
        // instead of emitting a heavy approval card into the Boss approval queue.
        this.markMatterInterrupted(
          matter.id,
          boundText(reason || "子步骤未能顺利完成，可直接重试或切换引擎。", 280),
        );
        this.callbacks.onStateChange(channelId);
        return;
      }
      const failedSubtaskTitle = latestFailed.id !== matter.id
        && latestFailed.title.trim()
        && latestFailed.title.trim() !== matter.title.trim()
        ? latestFailed.title.trim()
        : "";
      this.escalateMatterToBoss({
        rootTaskId: matter.id,
        taskId: latestFailed.id,
        ownerAgentId,
        title: failedSubtaskTitle
          ? `子步骤「${failedSubtaskTitle}」受阻，待你确认`
          : "子步骤受阻，待你确认",
        summary: `已自动排查 ${maxAttempts} 次仍未恢复。最近一次失败原因：${boundText(reason, 280)}`,
        options: buildBlockedSubtaskOptions(hasDownstreamDependents),
        detail: { recoveryEscalation: true },
      });
      return;
    }

    this.store.updateMatterMeta(matter.id, {
      matterPhase: "recovering",
      bossSummary: `负责人正在排查「${boundText(latestFailed.title, 48)}」的异常并尝试恢复（${attempts}/${maxAttempts}）`,
    });

    const recoveryPrompt = [
      `你是事项「${matter.title}」（rootTaskId: ${matter.id}）的牵头负责人，请内部排查并恢复以下受阻子任务（切勿直接向老板报错，当前为第 ${attempts}/${maxAttempts} 次自动排查恢复）：`,
      `- 受阻子任务：${latestFailed.title}（taskId: ${latestFailed.id}）`,
      `- 原执行伙伴：${latestFailed.assigneeAgentId ?? "未指定"}`,
      `- 失败/阻塞原因：${reason}`,
      `执行纪律：本轮仅做轻量调度排查，请先核实该子步骤最新状态（若已被重试、正在运行或已完成，直接结束本轮，切勿重复操作）；调用 team_retry_subtask / team_skip_subtask 后请立即结束本轮排查，严禁自己同时重做同一子步骤或重复发起 team_handoff / independent_verify。`,
      `可用处理手段：`,
      `1. 调用 team_retry_subtask（可补充更清晰的要求，或通过 reassignToAgentId 换一位更合适的伙伴重做）；`,
      `2. 调用 team_plan_subtasks 调整拆解方案，或对已无需执行/已被取代的子步骤调用 team_skip_subtask 跳过关闭；`,
      `3. 仅当确实需要老板提供业务决策或授权时，调用 team_escalate_to_boss 整理成 1 张带选项的决策卡呈报；若缺少 Keyline 宿主权限（如小工具 extensions、伙伴管理 partner_admin），调用 boss_request_capability 弹卡请老板一键开通（不要私自做降级替代品）；若是需要老板录入 API Key、令牌、密码等机密凭据，必须调用 boss_request_secret 弹出本机机密盲填卡（一次性/临时密码用 ephemeral_secret，持久密钥存对应目标；绝不让老板贴进聊天框或手动开钥匙串访问）。`,
    ].join("\n");

    this.store.createBackgroundTask({
      requestId: `recovery:${latestFailed.id}:${attempts}:${randomUUID().slice(0, 8)}`,
      title: `负责人内部排查：${latestFailed.title}`,
      text: recoveryPrompt,
      channelId,
      assigneeAgentId: ownerAgentId,
      parentTaskId: matter.id,
      rootTaskId: matter.id,
      taskKind: "recovery",
      workspaceMode: "isolated_dir",
      priority: (latestFailed.priority ?? 0) + 5,
    });

    this.callbacks.onStateChange(channelId);
    this.callbacks.scheduleTick();
  }

  private static readonly MAX_WAVE_CONVERGENCE_ROUNDS = 3;

  private resolveWaveSynthesisPlan(rootTaskId: string, updated: BackgroundTask, subtasks: BackgroundTask[]) {
    const waveMails = this.store.workspace.listMatterRelayMail(rootTaskId);
    const waveState = this.getMatterRelayWaveState(rootTaskId, waveMails);
    const waveBossMail = waveState.waveId !== rootTaskId
      ? waveMails.find((m) => m.id === waveState.waveId)
      : undefined;
    const waveFanoutTaskIds = waveBossMail?.metadata?.directMentionFanout === true
      && Array.isArray(waveBossMail.metadata.fanoutTaskIds)
      ? new Set(
        waveBossMail.metadata.fanoutTaskIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0),
      )
      : undefined;
    const waveFinalizePrefix = waveState.waveId === rootTaskId
      ? `finalize:${rootTaskId}`
      : `finalize:${rootTaskId}:${waveState.waveId}`;
    const finalizingMails = waveMails.filter((m) => m.metadata?.systemNotice === "finalizing");
    const priorWaveFinalizingMails = finalizingMails.filter((m) => m.metadata?.waveId === waveState.waveId);
    const priorWaveFinalizeTasks = this.store.listFollowupsForMatter(rootTaskId, false).filter((f) => {
      const reqId = this.store.background.getTaskRequestId(f.id) ?? "";
      return reqId === waveFinalizePrefix || reqId.startsWith(`${waveFinalizePrefix}:r`);
    });
    const convergenceRound = priorWaveFinalizeTasks.length + 1;
    const finalizeRequestId = convergenceRound === 1
      ? waveFinalizePrefix
      : `${waveFinalizePrefix}:r${convergenceRound}`;
    // A new user turn starts a new convergence round, but must not make a
    // subtask that was already included in a Matter summary eligible again.
    const alreadySynthesizedIds = new Set<string>();
    let lastLegacyFinalizingAt = 0;
    for (const mail of finalizingMails) {
      const ids = mail.metadata?.synthesizedSubtaskIds;
      if (!Array.isArray(ids)) {
        // Legacy notices did not persist the step IDs. A result that finished
        // after the notice can still be new even if the step was created earlier.
        lastLegacyFinalizingAt = Math.max(lastLegacyFinalizingAt, mail.createdAt);
        continue;
      }
      for (const id of ids) {
        if (typeof id === "string" && id.trim()) alreadySynthesizedIds.add(id.trim());
      }
    }

    const plannedSubtasks = subtasks.filter((s) => {
      const reqId = this.store.background.getTaskRequestId(s.id);
      if (isRelayTaskRequestId(reqId)) return false;
      // For non-fanout follow-up waves, never accidentally pull prior waves' @multi-mention fanout tasks.
      if (waveState.waveId !== rootTaskId && !waveFanoutTaskIds && isDirectMentionFanoutRequestId(reqId)) {
        return false;
      }
      return true;
    });
    const wavePlannedSubtasks = waveFanoutTaskIds && waveFanoutTaskIds.size > 0
      ? plannedSubtasks.filter((s) => {
        if (waveFanoutTaskIds.has(s.id)) return true;
        const reqId = this.store.background.getTaskRequestId(s.id);
        return !isDirectMentionFanoutRequestId(reqId) && s.createdAt >= waveState.waveStartedAt;
      })
      : plannedSubtasks.filter((s) => s.createdAt >= waveState.waveStartedAt - 1_000);

    const candidatePool = wavePlannedSubtasks.length > 0 ? wavePlannedSubtasks : plannedSubtasks;
    const synthesisSubtasks = candidatePool.filter((s) =>
      !alreadySynthesizedIds.has(s.id) && (s.finishedAt ?? s.createdAt) > lastLegacyFinalizingAt
    );

    const isFanoutWave = synthesisSubtasks.length > 0
      && synthesisSubtasks.every((s) => isDirectMentionFanoutRequestId(this.store.background.getTaskRequestId(s.id)));
    const priorRoundWasFanout = priorWaveFinalizingMails.some(
      (m) => m.metadata?.directMentionFanoutSynthesis === true,
    );
    const isRoundtableSynthesis = isFanoutWave || priorRoundWasFanout;
    const alreadyFinalized = this.store.background.hasTaskByRequestId(finalizeRequestId);
    const withinConvergenceCap = convergenceRound <= TeamOrchestrator.MAX_WAVE_CONVERGENCE_ROUNDS;
    const ownerId = updated.assigneeAgentId;
    const owner = ownerId ? this.store.workspace.findAgent(ownerId) : undefined;
    const ownerHasAvailableProvider = owner && (
      this.callbacks.hasAvailableRuntime?.(owner)
      ?? Boolean(this.store.workspace.findProvider(owner.runtimeProviderId)?.available)
    );
    const canTrigger = Boolean(
      synthesisSubtasks.length > 0
      && withinConvergenceCap
      && owner
      && ownerHasAvailableProvider
      && !alreadyFinalized,
    );

    return {
      waveState,
      waveBossMail,
      synthesisSubtasks,
      convergenceRound,
      maxConvergenceRounds: TeamOrchestrator.MAX_WAVE_CONVERGENCE_ROUNDS,
      finalizeRequestId,
      isFanoutWave,
      isRoundtableSynthesis,
      owner,
      canTrigger,
    };
  }

  private syncMatterAfterSubtaskProgress(rootTaskId: string, latestNote: string) {
    const updated = this.store.recomputeMatterProgress(rootTaskId);
    if (!updated || updated.taskKind !== "matter") return;
    if (updated.matterPhase === "cancelled" || updated.waitingMeta?.lockedRuntimeTaskId) return;
    const subtasks = this.store.listSubtasksForMatter(rootTaskId, false).filter((s) => s.taskKind === "subtask");
    const pendingDecisions = this.store.workspace.listApprovals({ rootTaskId, status: "pending", limit: 1 });
    if (pendingDecisions.length > 0) return;

    const hasActiveFollowups = this.store.listFollowupsForMatter(rootTaskId, true)
      .some((f) => f.status === "queued" || f.status === "running");
    const hasActiveReviews = this.store.hasActiveReviews(rootTaskId);
    const activeAsyncCommands = this.callbacks.getActiveAsyncCommandsForMatter?.(rootTaskId) ?? [];
    const activeAsyncSubagents = this.callbacks.getActiveAsyncSubagentsForMatter?.(rootTaskId) ?? [];
    const activeWakeupWatches = this.callbacks.getActiveWakeupWatchesForMatter?.(rootTaskId) ?? [];
    const rootRunning = updated.status === "running";

    if (
      subtasks.length > 0
      && subtasks.every((s) => s.status === "completed")
      && !hasActiveFollowups
      && !hasActiveReviews
      && activeAsyncCommands.length === 0
      && activeAsyncSubagents.length === 0
      && activeWakeupWatches.length === 0
      && !rootRunning
    ) {
      this.cancelOrStopRecoveries(rootTaskId, "全部子步骤已完成，取消冗余排查");
      const plan = this.resolveWaveSynthesisPlan(rootTaskId, updated, subtasks);
      const {
        waveState,
        waveBossMail,
        synthesisSubtasks,
        convergenceRound,
        maxConvergenceRounds,
        finalizeRequestId,
        isRoundtableSynthesis,
        owner,
        canTrigger,
      } = plan;

      if (
        canTrigger
        && owner
        && updated.matterPhase !== "finalizing"
        && updated.matterPhase !== "completed"
      ) {
        const digestLimit = isRoundtableSynthesis ? 1_400 : 900;
        const subtaskDigest = synthesisSubtasks.map((sub, idx) => {
          const assignee = sub.assigneeAgentId ? this.store.workspace.findAgent(sub.assigneeAgentId) : undefined;
          const resultSummary = sub.result?.text?.trim()
            ? boundText(sub.result.text.trim(), digestLimit)
            : "已完成（无额外文本摘要）";
          return isRoundtableSynthesis
            ? `${idx + 1}. 伙伴「${assignee?.name ?? sub.assigneeAgentId ?? "伙伴"}」（${sub.title}）\n${resultSummary}`
            : `${idx + 1}. 「${sub.title}」（负责人：${assignee?.name ?? sub.assigneeAgentId ?? "伙伴"}）\n${resultSummary}`;
        }).join("\n\n");
        const question = parseMatterReviewInstruction(waveBossMail?.body?.trim() || updated.text);
        const fanoutQuestion = question.isReview
          ? `只汇总本次检查结果，不修改或再次分派。\n${question.focusText}`
          : question.focusText;
        const canDeepenFurther = convergenceRound < maxConvergenceRounds && waveState.remainingHops > 0;
        const remainingDeepenRounds = Math.max(0, maxConvergenceRounds - convergenceRound);

        const synthesisPrompt = isRoundtableSynthesis
          ? [
            convergenceRound === 1
              ? `你在事项「${updated.title}」中牵头统筹。用户同时点名了 ${synthesisSubtasks.length} 位伙伴并行作答，目前第 1 轮全部伙伴已发表完毕，现在进入收敛裁决阶段（第 1/${maxConvergenceRounds} 轮）。`
              : `你在事项「${updated.title}」中牵头统筹。你发起的第 ${convergenceRound} 轮定向补充（共 ${synthesisSubtasks.length} 项）已全部完成，现在进入第 ${convergenceRound}/${maxConvergenceRounds} 轮收敛裁决阶段。`,
            ...(waveBossMail
              ? [`原始任务背景：\n${boundText(updated.text, 1_500)}`, `本轮用户追问：\n${fanoutQuestion}`]
              : [`用户原始问题：\n${fanoutQuestion}`]),
            `本轮各伙伴回复汇总：\n${subtaskDigest}`,
            question.isReview
              ? "合并重复意见，列明问题、依据和未核实范围。不要重新发起检查。"
              : canDeepenFurther
              ? [
                `请直接交付用户要的结果，合并重复意见，保留关键依据、产物位置和未核实之处。意见不同时说明取舍和建议。用户只要求检查时，不要修改或安排返工。`,
                `仅当关键证据缺失或结论冲突会影响交付时，才通过 \`team_handoff\` 或 \`team_plan_subtasks\` 请相关伙伴补充具体疑点和依据，避免重复检查。本轮最多还可自主深化 ${remainingDeepenRounds} 轮。需要用户决定的取舍直接交给用户。`,
                `若形成可复用的项目决策，按权限通过 \`project_wiki_write\` 记录依据。`,
              ].join("\n\n")
              : [
                `当前已达本波次收敛轮次上限（第 ${convergenceRound}/${maxConvergenceRounds} 轮），不再发起子步骤或交接。请基于已有证据直接交付结果，说明未核实的问题和必要取舍。`,
              ].join("\n\n"),
          ].join("\n\n")
          : [
            `你负责的事项「${updated.title}」的全部 ${synthesisSubtasks.length} 项子步骤均已完成，现在进入最终收官汇总阶段（finalizing）。`,
            `原始需求：\n${updated.text}`,
            `各子步骤成果汇总：\n${subtaskDigest}`,
            `请检查共享工作区中的交付物，整合全部子步骤成果，为用户输出一份结构清晰、可直接落地的最终完整交付报告（如有产物文件请明确指出路径）。`,
          ].join("\n\n");
        const channelId = updated.channelId ?? "channel:general";
        this.store.updateMatterMeta(rootTaskId, {
          matterPhase: "finalizing",
          bossSummary: isRoundtableSynthesis
            ? (convergenceRound === 1
              ? `全部 ${synthesisSubtasks.length} 位伙伴已完成并行回复，${owner.name} 正在收敛并汇总结论`
              : `第 ${convergenceRound} 轮 ${synthesisSubtasks.length} 项定向补充已完成，${owner.name} 正在收敛最终结论`)
            : `全部 ${synthesisSubtasks.length} 项子步骤已完成，${owner.name} 正在汇总最终交付`,
        });
        this.store.workspace.sendMail({
          channelId,
          taskId: rootTaskId,
          rootTaskId,
          toAgentId: owner.id,
          kind: "status",
          subject: isRoundtableSynthesis
            ? (convergenceRound === 1
              ? `进入多方意见汇总：${updated.title}`
              : `进入第 ${convergenceRound} 轮意见收敛：${updated.title}`)
            : `进入最终汇总：${updated.title}`,
          body: isRoundtableSynthesis
            ? (convergenceRound === 1
              ? `全部 ${synthesisSubtasks.length} 位被点名伙伴已完成并行作答（最近完成：${latestNote}），请判断是否收敛并输出最终结论。`
              : `第 ${convergenceRound} 轮 ${synthesisSubtasks.length} 项定向补充/交锋已完成（最近完成：${latestNote}），请收敛最终结论。`)
            : `全部 ${synthesisSubtasks.length} 项子步骤已完成（最近完成：${latestNote}），请汇总最终交付。`,
          metadata: {
            systemNotice: "finalizing",
            subtaskCount: synthesisSubtasks.length,
            waveId: waveState.waveId,
            convergenceRound,
            maxConvergenceRounds,
            synthesizedSubtaskIds: synthesisSubtasks.map((s) => s.id),
            ...(isRoundtableSynthesis ? { directMentionFanoutSynthesis: true } : {}),
          },
        });
        this.store.createBackgroundTask({
          ...(updated.orgId ? { orgId: updated.orgId } : {}),
          ...(updated.projectId ? { projectId: updated.projectId } : {}),
          requestId: finalizeRequestId,
          title: isRoundtableSynthesis
            ? (convergenceRound === 1
              ? `汇总多方意见：${updated.title}`
              : `第 ${convergenceRound} 轮多方意见收敛：${updated.title}`)
            : `最终汇总交付：${updated.title}`,
          text: synthesisPrompt,
          channelId,
          assigneeAgentId: owner.id,
          parentTaskId: rootTaskId,
          rootTaskId,
          taskKind: "followup",
          workspaceMode: updated.workspaceMode ?? "shared",
          ...(updated.workspacePath ? { workspacePath: updated.workspacePath } : {}),
          priority: (updated.priority ?? 0) + 10,
        });
        this.callbacks.onStateChange(channelId);
        this.callbacks.scheduleTick();
      } else {
        this.finalizeMatterDelivery(rootTaskId, {
          matterPhase: "completed",
          status: "completed",
          error: null,
          finishedAt: updated.finishedAt ?? Date.now(),
          summaryFallback: updated.matterPhase === "completed" && updated.bossSummary
            ? updated.bossSummary
            : boundText(latestNote || `全部 ${subtasks.length} 项步骤已完成并汇总交付`, 140),
        });
      }
    } else if (subtasks.length > 0) {
      const done = updated.progressDone ?? 0;
      const total = updated.progressTotal ?? subtasks.length;
      const hasActiveChildren = this.store.hasActiveChildWork(rootTaskId);
      if (hasActiveChildren || rootRunning) {
        if (
          updated.matterPhase !== "needs_boss"
          && updated.matterPhase !== "recovering"
          && updated.matterPhase !== "finalizing"
        ) {
          this.store.updateMatterMeta(rootTaskId, {
            matterPhase: "running",
            disposition: "in_progress",
            bossSummary: `已完成 ${done}/${total} 项步骤 · ${boundText(latestNote, 96)}`,
          });
        }
      } else {
        // Zero live/runnable tasks remain across the Matter tree. Never leave matterPhase stuck in 'running'.
        const blocked = this.store.hasBlockedQueuedSubtask(rootTaskId);
        if (blocked.blocked) {
          const blockedPhase: MatterPhase = !blocked.hasFailed && blocked.hasInterrupted ? "interrupted" : "needs_boss";
          this.finalizeMatterDelivery(rootTaskId, {
            matterPhase: blockedPhase,
            summaryFallback: `已完成 ${done}/${total} 项步骤，剩余步骤因前置异常暂未继续`,
          });
        } else if (updated.matterPhase !== "needs_boss" && updated.matterPhase !== "interrupted") {
          this.finalizeMatterDelivery(rootTaskId, {
            matterPhase: "completed",
            ...(updated.status === "queued" ? { status: "completed" as const, finishedAt: Date.now() } : {}),
            ...(updated.status === "completed" || updated.status === "queued" ? { error: null } : {}),
            summaryFallback: updated.matterPhase === "completed" && updated.bossSummary
              ? updated.bossSummary
              : boundText(latestNote || `已完成 ${done}/${total} 项步骤并收尾`, 140),
          });
        }
      }
    }
  }

  /**
   * Finalize a Matter turn when the ball returns to the user (delivered / interrupted / blocked):
   * syncs explicit working ledger updates, extracts a crisp 1-line task-list summary from the
   * reply, wakes dependent waiting matters, and notifies delivery hooks (including Overview Curator).
   */
  private finalizeMatterDelivery(
    rootTaskId: string,
    opts: {
      resultText?: string;
      summaryFallback?: string;
      matterPhase: MatterPhase;
      status?: BackgroundTask["status"];
      error?: string | null;
      finishedAt?: number;
      runStartedAt?: number;
      sourceTaskId?: string;
      beforeDelivery?: () => void;
    },
  ) {
    const now = Date.now();
    const matter = this.store.background.findTask(rootTaskId);
    if (!matter) return;

    const turnTaskId = opts.sourceTaskId ?? rootTaskId;
    const persistedLedger = matter.workingLedger;
    const baseLedger = persistedLedger ?? this.store.getEffectiveMatterWorkingLedger(rootTaskId);
    const agentPatchedInTurn = Boolean(
      persistedLedger
      && persistedLedger.turnDeltas.some((d) => d.taskId === turnTaskId && d.at >= (opts.runStartedAt ?? 0)),
    );
    const matterDocs = this.store.workspace.listDocuments({ rootTaskId });
    if (opts.matterPhase === "completed") {
      try {
        this.store.observeDelivery(rootTaskId, turnTaskId, opts.resultText ?? "", matterDocs);
      } catch (error) {
        // Diagnostics must never block delivery or cause a retry of a completed side effect.
        console.warn("Delivery observation unavailable", error instanceof Error ? error.name : "unknown");
      }
    }
    const reconciledLedger = reconcileLedgerAfterTurn({
      existing: baseLedger,
      resultText: opts.resultText,
      sourceTaskId: turnTaskId,
      now,
      agentPatchedInTurn,
      documents: matterDocs,
    });
    const nextWorkingLedger = reconciledLedger.changed && reconciledLedger.ledger
      ? (() => {
          const { derived: _unused, ...clean } = reconciledLedger.ledger;
          return clean;
        })()
      : undefined;

    const bossSummary = extractReadableSummary(opts.resultText, 120)
      || extractReadableSummary(opts.summaryFallback, 120)
      || extractReadableSummary(matter.bossSummary, 120)
      || (opts.matterPhase === "interrupted"
        ? "应用关闭或重启导致本次运行中断，已有进展已保留"
        : opts.matterPhase === "needs_boss"
          ? "遇到关键决策或阻塞，等待你的确认"
          : (matter.result?.artifacts?.length ? "本轮交付已完成并生成产物文件" : "本轮交付已完成"));

    this.store.updateMatterMeta(rootTaskId, {
      matterPhase: opts.matterPhase,
      disposition: "needs_action",
      lastDeliveredAt: now,
      waitingMeta: null,
      closedAt: null,
      ...(nextWorkingLedger ? { workingLedger: nextWorkingLedger } : {}),
      bossSummary,
      ...(opts.status !== undefined ? { status: opts.status } : {}),
      ...(opts.error !== undefined ? { error: opts.error } : {}),
      ...(opts.finishedAt !== undefined ? { finishedAt: opts.finishedAt } : {}),
    });

    opts.beforeDelivery?.();
    if (opts.matterPhase === "completed") {
      this.wakeDependentMatters(rootTaskId);
    }
    try {
      const updatedMatter = this.store.getMatterXray(rootTaskId).matter;
      this.callbacks.onMatterDelivered?.(updatedMatter);
    } catch {
      // Non-fatal notification hook
    }
  }

  /**
   * Wake any `waiting` matters whose dependency list (`waitForMatterIds`) is now satisfied
   * because `completedMatterId` was delivered (`needs_action`) or closed (`closed`).
   */
  wakeDependentMatters(completedMatterId: string): string[] {
    try {
      this.callbacks.onMatterCompletedForWatchers?.(completedMatterId);
    } catch { /* non-fatal */ }
    const waitingList = this.store.listWaitingMatters();
    if (waitingList.length === 0) return [];
    const wokenIds: string[] = [];
    const now = Date.now();

    for (const waitingMatter of waitingList) {
      if (waitingMatter.id === completedMatterId) continue;
      const meta = waitingMatter.waitingMeta;
      const deps = meta?.waitForMatterIds ?? [];
      if (!deps.includes(completedMatterId)) continue;

      const depSummaries = deps.map((depId) => {
        const depTask = this.store.background.findTask(depId);
        if (!depTask) return { id: depId, title: depId, ready: true, state: "已删除或完成" };
        const ready = depTask.disposition === "needs_action"
          || depTask.disposition === "closed"
          || depTask.matterPhase === "completed"
          || depTask.matterPhase === "cancelled";
        return {
          id: depId,
          title: depTask.title,
          ready,
          state: depTask.bossSummary || "已完成",
        };
      });

      const satisfied = meta?.waitMode === "any"
        ? depSummaries.some((d) => d.ready)
        : depSummaries.every((d) => d.ready);
      if (!satisfied) continue;

      wokenIds.push(waitingMatter.id);
      const depTitles = depSummaries.filter((d) => d.ready).map((d) => `「${d.title}」`).join("、");
      const depContextLines = depSummaries
        .filter((d) => d.ready)
        .map((d) => `- 「${d.title}」：${d.state}`);

      if (meta?.onWakeAction === "auto_resume") {
        const instruction = [
          meta.autoResumePrompt?.trim() || `前置等待的任务${depTitles}已完成，请结合最新结论自动继续推进本任务。`,
          ...(depContextLines.length > 0 ? [`前置任务最新结论：\n${depContextLines.join("\n")}`] : []),
        ].join("\n\n");
        this.instructMatter(waitingMatter.id, instruction, [], {
          triggerMeta: {
            triggerKind: "auto_resume_dependency",
            triggerLabel: `前置任务${depTitles}已完成，已自动续跑`,
          },
        });
      } else {
        const nextState = boundText(`你等待的任务${depTitles}已完成，可以继续推进`, 120);
        this.store.updateMatterMeta(waitingMatter.id, {
          disposition: "needs_action",
          lastDeliveredAt: now,
          waitingMeta: null,
          bossSummary: nextState,
        });
        this.callbacks.onStateChange(waitingMatter.channelId ?? DEFAULT_CHANNEL_ID);
      }
    }
    return wokenIds;
  }

  /**
   * Wake any `waiting` matters whose scheduled `wakeAt` reminder timestamp has arrived.
   */
  wakeDueWaitingMatters(now = Date.now()): string[] {
    const waitingList = this.store.listWaitingMatters();
    if (waitingList.length === 0) return [];
    const wokenIds: string[] = [];

    for (const waitingMatter of waitingList) {
      const meta = waitingMatter.waitingMeta;
      if (!meta?.wakeAt || meta.wakeAt > now) continue;
      wokenIds.push(waitingMatter.id);

      if (meta.onWakeAction === "auto_resume") {
        const prompt = meta.autoResumePrompt?.trim()
          || (meta.reason?.trim()
            ? `已到约定时间（备注：${meta.reason.trim()}），请继续推进本任务。`
            : "已到约定时间，请继续推进本任务。");
        this.instructMatter(waitingMatter.id, prompt, [], {
          triggerMeta: {
            triggerKind: "auto_resume_schedule",
            triggerLabel: meta.reason?.trim()
              ? `提醒到期（${meta.reason.trim()}），已自动续跑`
              : "提醒到期，已自动续跑",
          },
        });
      } else {
        const nextState = meta.reason?.trim()
          ? boundText(`提醒到期（${meta.reason.trim()}），可继续处理本任务`, 120)
          : "已到约定提醒时间，可继续处理本任务";
        this.store.updateMatterMeta(waitingMatter.id, {
          disposition: "needs_action",
          lastDeliveredAt: now,
          waitingMeta: null,
          bossSummary: nextState,
        });
        this.callbacks.onStateChange(waitingMatter.channelId ?? DEFAULT_CHANNEL_ID);
      }
    }
    return wokenIds;
  }

  /**
   * Select all runnable queued tasks whose DAG dependencies are met.
   * Cross-task concurrency is uncapped across distinct Matters and partners;
   * strict single-flight serialization is preserved per Matter (lead-owner turns).
   */
  selectRunnableTasks(
    _activeCounts?: { total: number; byAgent: Record<string, number> },
    _globalLimit?: number,
  ): { task: BackgroundTask; attachments: string[] }[] {
    const candidates = this.store.queuedBackgroundTasks(200);
    const chosen: { task: BackgroundTask; attachments: string[] }[] = [];
    const chosenMatterRoots = new Set<string>();
    const chosenMatterAgents = new Set<string>();
    const chosenReadOnlyCounts = new Map<string, number>();
    const MAX_PARALLEL_READONLY_SUBTASKS_PER_AGENT = 4;

    for (const candidate of candidates) {
      if (!this.store.workspace.areDependenciesMet(candidate.task.id)) continue;
      // Enforce strict single-flight execution for lead-owner turns (matter / followup / recovery)
      // within the same Matter, AND single-flight per (Matter, Agent) for mutating turns.
      // Read-only independent exploration/research subtasks may run concurrently (up to cap)
      // even for the same specialist, while distinct Matters in the same Space always run in
      // parallel without cross-Matter directory serialization.
      const kind = candidate.task.taskKind ?? "matter";
      const isLeadTurn = kind === "matter" || kind === "followup" || kind === "recovery";
      const isParallelReadOnlySubtask = kind === "subtask"
        && candidate.task.executionSafetyMode === "readonly";
      const rootKey = kind === "matter" ? candidate.task.id : (candidate.task.rootTaskId ?? candidate.task.id);
      if (rootKey && this.store.workspace.hasPendingProjectDisambiguation(rootKey)) {
        continue;
      }
      const channelId = candidate.task.channelId ?? "channel:general";
      const directAssigneeId = candidate.task.assigneeAgentId?.trim() || undefined;
      let fallbackOwnerAgentId: string | undefined;
      if (!directAssigneeId && rootKey && rootKey !== candidate.task.id) {
        fallbackOwnerAgentId = this.store.background.findTask(rootKey)?.assigneeAgentId?.trim() || undefined;
      }
      let fallbackPrimaryAgentId: string | undefined;
      if (!directAssigneeId && !fallbackOwnerAgentId) {
        try {
          fallbackPrimaryAgentId = this.store.workspace.getChannel(channelId).primaryAgentId?.trim() || undefined;
        } catch {
          fallbackPrimaryAgentId = undefined;
        }
      }
      const effectiveAgentId = directAssigneeId
        ?? fallbackOwnerAgentId
        ?? fallbackPrimaryAgentId
        ?? "agent:general";
      const matterAgentKey = rootKey && effectiveAgentId ? `${rootKey}::${effectiveAgentId}` : "";
      if (isLeadTurn && rootKey) {
        if (chosenMatterRoots.has(rootKey) || this.store.hasActiveMatterTurn(rootKey)) continue;
      }
      if (matterAgentKey) {
        if (isParallelReadOnlySubtask) {
          const activeRo = this.store.background.countRunningReadOnlySubtasks(rootKey, effectiveAgentId);
          const plannedRo = chosenReadOnlyCounts.get(matterAgentKey) ?? 0;
          if (
            chosenMatterAgents.has(matterAgentKey)
            || this.store.background.hasActiveMutatingMatterAgentTurn(rootKey, effectiveAgentId)
            || activeRo + plannedRo >= MAX_PARALLEL_READONLY_SUBTASKS_PER_AGENT
          ) {
            continue;
          }
          chosenReadOnlyCounts.set(matterAgentKey, plannedRo + 1);
        } else {
          if (
            chosenMatterAgents.has(matterAgentKey)
            || (chosenReadOnlyCounts.get(matterAgentKey) ?? 0) > 0
            || this.store.hasActiveMatterAgentTurn(rootKey, effectiveAgentId)
          ) {
            continue;
          }
          chosenMatterAgents.add(matterAgentKey);
        }
      }
      if (isLeadTurn && rootKey) {
        chosenMatterRoots.add(rootKey);
      }
      chosen.push(candidate);
    }
    return chosen;
  }

  private markMatterInterrupted(rootId: string, summary: string, _resultText?: string, lockedRuntimeTaskId?: string) {
    const now = Date.now();
    this.store.updateMatterMeta(rootId, {
      matterPhase: "interrupted",
      disposition: "needs_action",
      lastDeliveredAt: now,
      waitingMeta: lockedRuntimeTaskId ? { lockedRuntimeTaskId, setAt: now } : null,
      closedAt: null,
      bossSummary: summary,
    });
  }

  private markMatterTurnStopped(rootId: string, summary: string) {
    const now = Date.now();
    this.store.updateMatterMeta(rootId, {
      matterPhase: "stopped",
      disposition: "needs_action",
      lastDeliveredAt: now,
      lastViewedAt: now,
      waitingMeta: null,
      closedAt: null,
      bossSummary: summary,
    });
  }

  /**
   * When a background task finishes:
   * - On failure/interruption of a subtask -> route to Lead Owner Recovery Loop (never directly spam Boss!)
   * - On completion with reviewer -> spawn review task (tagged taskKind='review', same rootTaskId)
   * - On completion -> rollup parent Matter progress and wake downstream DAG dependents!
   */
  onTaskRunFinished(
    taskId: string, status: "completed" | "failed" | "stopped" | "interrupted", resultText: string, beforeDelivery?: () => void,
  ) {
    if (!this.store.background.findTask(taskId)) return;
    const task = this.store.backgroundDetail(taskId, false).task;
    const channelId = task.channelId ?? "channel:general";
    const rootId = task.taskKind === "matter" ? task.id : (task.rootTaskId ?? task.id);
    const isSubtask = task.taskKind === "subtask" && rootId !== task.id;
    const isReview = task.taskKind === "review" && rootId !== task.id;
    const isFollowup = task.taskKind === "followup" && rootId !== task.id;
    const isRecovery = task.taskKind === "recovery";
    const isMatter = task.taskKind === "matter" || rootId === task.id;

    if (status === "failed" && task.error && isLockedRuntimePauseError(task.error)) {
      this.markMatterInterrupted(rootId, task.error, resultText, task.id);
      this.callbacks.onStateChange(channelId);
      return;
    }

    if (status !== "completed") {
      if (status === "stopped") {
        const existingRoot = this.store.background.findTask(rootId);
        if (existingRoot?.matterPhase === "cancelled") {
          // Explicit task termination already cancelled this Matter; never overwrite back to stopped/needs_action.
          this.callbacks.onStateChange(channelId);
          return;
        }
      }
      if (status === "interrupted" && this.closed) {
        if (isMatter) {
          this.markMatterInterrupted(
            task.id,
            task.error || "应用关闭或重启导致任务中断，已有进展已保留，可继续运行",
            resultText || task.result?.text,
          );
        } else {
          const root = this.store.background.findTask(rootId);
          if (root && root.matterPhase !== "completed" && root.matterPhase !== "cancelled") {
            this.markMatterInterrupted(
              root.id,
              task.error || "应用关闭或重启导致步骤中断，已有进展已保留，可继续运行",
              isFollowup ? (resultText || task.result?.text) : undefined,
            );
          }
        }
        return;
      }
      if (isSubtask && status === "interrupted") {
        // An `interrupted` subtask comes from shutdown / planned update restart (not a business failure).
        // Never trigger the owner failure recovery loop or emit a `failure_report` divider for it.
        const root = this.store.background.findTask(rootId);
        if (root && root.matterPhase !== "completed" && root.matterPhase !== "cancelled") {
          const hasRunningSibling = this.store.listSubtasksForMatter(root.id, true)
            .some((s) => s.id !== task.id && s.status === "running");
          if (!hasRunningSibling) {
            this.markMatterInterrupted(
              root.id,
              task.error || "应用关闭或重启导致步骤中断，已有进展已保留，可继续运行",
            );
          }
        }
        this.callbacks.onStateChange(channelId);
        return;
      }
      if (isSubtask && status === "failed") {
        // If this subtask already handed off to a live/completed downstream relay or review child
        // during its run before exiting abnormally, the baton is already in flight — do NOT spawn
        // an owner recovery loop that would retry the subtask and duplicate the downstream dispatch.
        const runStartedAt = task.runId ? (this.store.getRunCreatedAt(task.runId) ?? task.createdAt) : task.createdAt;
        if (this.store.hasDispatchedRelayChildSince(rootId, task.id, runStartedAt)) {
          const matter = this.store.background.findTask(rootId);
          if (matter && matter.matterPhase !== "cancelled") {
            const hasLiveWork = this.store.hasActiveMatterWork(rootId, task.id);
            const activeAsyncCommands = this.callbacks.getActiveAsyncCommandsForMatter?.(rootId) ?? [];
            const activeAsyncSubagents = this.callbacks.getActiveAsyncSubagentsForMatter?.(rootId) ?? [];
            const activeWakeupWatches = this.callbacks.getActiveWakeupWatchesForMatter?.(rootId) ?? [];
            if (hasLiveWork || activeAsyncCommands.length > 0 || activeAsyncSubagents.length > 0 || activeWakeupWatches.length > 0) {
              this.store.updateMatterMeta(rootId, {
                matterPhase: "running",
                disposition: "in_progress",
              });
            }
          }
          this.callbacks.onStateChange(channelId);
          this.callbacks.scheduleTick();
          return;
        }
        this.triggerOwnerRecovery(rootId, task, task.error || `任务状态异常（${status}）`);
        return;
      }
      if (isSubtask && status === "stopped") {
        const matter = this.store.background.findTask(rootId);
        const pendingDecisions = this.store.workspace.listApprovals({ rootTaskId: rootId, status: "pending", limit: 1 });
        const activeAsyncCommands = this.callbacks.getActiveAsyncCommandsForMatter?.(rootId) ?? [];
        const activeAsyncSubagents = this.callbacks.getActiveAsyncSubagentsForMatter?.(rootId) ?? [];
        const activeWakeupWatches = this.callbacks.getActiveWakeupWatchesForMatter?.(rootId) ?? [];
        if (
          matter
          && pendingDecisions.length === 0
          && !this.store.hasActiveMatterWork(rootId, task.id)
          && activeAsyncCommands.length === 0
          && activeAsyncSubagents.length === 0
          && activeWakeupWatches.length === 0
        ) {
          if (matter.matterPhase && matter.matterPhase !== "completed" && matter.matterPhase !== "cancelled") {
            this.markMatterTurnStopped(rootId, "已停止子步骤");
          }
        }
        this.callbacks.onStateChange(channelId);
        this.callbacks.scheduleTick();
        return;
      }
      if (isReview) {
        const matter = this.store.background.findTask(rootId);
        const pendingDecisions = this.store.workspace.listApprovals({ rootTaskId: rootId, status: "pending", limit: 1 });
        const hasLiveWork = this.store.hasActiveMatterWork(rootId, task.id);
        const activeAsyncCommands = this.callbacks.getActiveAsyncCommandsForMatter?.(rootId) ?? [];
        const activeAsyncSubagents = this.callbacks.getActiveAsyncSubagentsForMatter?.(rootId) ?? [];
        const activeWakeupWatches = this.callbacks.getActiveWakeupWatchesForMatter?.(rootId) ?? [];
        if (matter && matter.matterPhase !== "cancelled" && pendingDecisions.length === 0 && !hasLiveWork && activeAsyncCommands.length === 0 && activeAsyncSubagents.length === 0 && activeWakeupWatches.length === 0) {
          const reviewerName = task.assigneeAgentId
            ? (this.store.workspace.findAgent(task.assigneeAgentId)?.name ?? task.assigneeAgentId)
            : "复核伙伴";
          if (status === "stopped") {
            this.markMatterTurnStopped(rootId, `已停止「${reviewerName}」的复核`);
          } else if (status === "interrupted") {
            this.markMatterInterrupted(
              rootId,
              task.error || `「${reviewerName}」的复核已中断，可点击重试`,
              resultText || task.result?.text,
            );
          } else {
            this.finalizeMatterDelivery(rootId, {
              matterPhase: "completed",
              summaryFallback: `「${reviewerName}」复核执行受阻：${boundText(task.error || "可重试或更换复核伙伴", 90)}`,
              sourceTaskId: task.id,
            });
          }
        }
        this.callbacks.onStateChange(channelId);
        this.callbacks.scheduleTick();
        return;
      }
      if (isFollowup) {
        const matter = this.store.background.findTask(rootId);
        if (matter) {
          const otherActive = this.store.hasActiveMatterWork(rootId, task.id);
          const pendingDecisions = this.store.workspace.listApprovals({ rootTaskId: rootId, status: "pending", limit: 1 });
          const activeAsyncCommands = this.callbacks.getActiveAsyncCommandsForMatter?.(rootId) ?? [];
          const activeAsyncSubagents = this.callbacks.getActiveAsyncSubagentsForMatter?.(rootId) ?? [];
          const activeWakeupWatches = this.callbacks.getActiveWakeupWatchesForMatter?.(rootId) ?? [];
          if (status === "stopped") {
            if (pendingDecisions.length > 0) {
              this.store.updateMatterMeta(rootId, {
                matterPhase: "needs_boss",
                disposition: "needs_action",
              });
            } else if (otherActive) {
              const hasQueuedFollowup = this.store.listFollowupsForMatter(rootId, true)
                .some((f) => f.id !== task.id && (f.status === "queued" || f.status === "running"));
              this.store.updateMatterMeta(rootId, {
                matterPhase: "running",
                disposition: "in_progress",
                ...(hasQueuedFollowup ? { bossSummary: "已切入你的最新补充要求，正在执行…" } : {}),
              });
            } else if (activeAsyncCommands.length > 0 || activeAsyncSubagents.length > 0 || activeWakeupWatches.length > 0) {
              this.store.updateMatterMeta(rootId, {
                matterPhase: "running",
                disposition: "in_progress",
              });
            } else {
              this.markMatterTurnStopped(rootId, "已停止当前回复");
            }
          } else if (status === "interrupted") {
            this.markMatterInterrupted(
              rootId,
              task.error || "跟进运行已中断，已有进展已保留，可继续运行",
              resultText || task.result?.text,
            );
          } else {
            if (pendingDecisions.length > 0) {
              this.store.updateMatterMeta(rootId, {
                matterPhase: "needs_boss",
                disposition: "needs_action",
              });
            } else {
              // Follow-up execution failure uses the lightweight RuntimeRecoveryCard / MobileRecoveryCard
              // (Retry / Switch Engine / direct reply in composer) without polluting Approvals.
              this.markMatterInterrupted(
                rootId,
                task.error || `跟进未能顺利完成（${status}），可直接重试或切换引擎`,
                resultText || task.result?.text,
              );
            }
          }
        }
        this.callbacks.onStateChange(channelId);
        this.callbacks.scheduleTick();
        return;
      }
      if (isRecovery && rootId !== task.id) {
        const matter = this.store.background.findTask(rootId);
        const hasLiveWork = this.store.hasActiveMatterWork(rootId, task.id);
        const activeAsyncCommands = this.callbacks.getActiveAsyncCommandsForMatter?.(rootId) ?? [];
        const activeAsyncSubagents = this.callbacks.getActiveAsyncSubagentsForMatter?.(rootId) ?? [];
        const activeWakeupWatches = this.callbacks.getActiveWakeupWatchesForMatter?.(rootId) ?? [];
        const pendingDecisions = this.store.workspace.listApprovals({ rootTaskId: rootId, status: "pending", limit: 1 });
        if (matter && status === "stopped") {
          if (!hasLiveWork && activeAsyncCommands.length === 0 && activeAsyncSubagents.length === 0 && activeWakeupWatches.length === 0 && pendingDecisions.length === 0 && matter.matterPhase === "recovering") {
            this.markMatterTurnStopped(rootId, "已停止内部排查");
          }
          this.callbacks.onStateChange(channelId);
          return;
        }
        if (matter && status === "interrupted") {
          if (!hasLiveWork && matter.matterPhase !== "completed" && matter.matterPhase !== "cancelled") {
            this.markMatterInterrupted(
              rootId,
              task.error || "内部排查运行已中断，已有进展已保留，可继续运行",
            );
          }
          this.callbacks.onStateChange(channelId);
          return;
        }
        if (matter && ((matter.recoveryAttempts ?? 0) >= (matter.maxRecoveryAttempts ?? 3) || !hasLiveWork)) {
          const blocked = this.store.hasBlockedQueuedSubtask(rootId);
          if (blocked.blocked) {
            this.escalateMatterToBoss({
              rootTaskId: rootId,
              taskId: task.id,
              ownerAgentId: matter.assigneeAgentId ?? this.store.workspace.getPrimaryPartner(matter.orgId).id,
              title: "子步骤受阻，待你确认",
              summary: task.error || "自动排查未能解除后续步骤阻塞，请确认重试或跳过。",
              options: buildBlockedSubtaskOptions(true),
              detail: { recoveryEscalation: true },
            });
          } else {
            this.markMatterInterrupted(
              rootId,
              task.error || "自动排查未能完成，可直接重试或继续补充指示",
            );
            this.callbacks.onStateChange(channelId);
          }
        } else {
          this.callbacks.onStateChange(channelId);
        }
        return;
      }
      if (isMatter) {
        if (status === "stopped") {
          const pendingDecisions = this.store.workspace.listApprovals({ rootTaskId: task.id, status: "pending", limit: 1 });
          const hasPendingFollowup = this.store.listFollowupsForMatter(task.id, true)
            .some((f) => f.status === "queued" || f.status === "running");
          const hasOtherActiveWork = this.store.hasActiveMatterWork(task.id, task.id);
          const activeAsyncCommands = this.callbacks.getActiveAsyncCommandsForMatter?.(task.id) ?? [];
          const activeAsyncSubagents = this.callbacks.getActiveAsyncSubagentsForMatter?.(task.id) ?? [];
          const activeWakeupWatches = this.callbacks.getActiveWakeupWatchesForMatter?.(task.id) ?? [];
          if (pendingDecisions.length > 0) {
            this.store.updateMatterMeta(task.id, {
              matterPhase: "needs_boss",
              disposition: "needs_action",
            });
          } else if (hasPendingFollowup) {
            this.store.updateMatterMeta(task.id, {
              matterPhase: "running",
              disposition: "in_progress",
              bossSummary: "已切入你的最新补充要求，正在执行…",
            });
            this.callbacks.onStateChange(channelId);
            this.callbacks.scheduleTick();
            return;
          } else if (hasOtherActiveWork || activeAsyncCommands.length > 0 || activeAsyncSubagents.length > 0 || activeWakeupWatches.length > 0) {
            this.store.updateMatterMeta(task.id, {
              matterPhase: "running",
              disposition: "in_progress",
            });
          } else {
            this.markMatterTurnStopped(task.id, "已停止当前回复");
          }
        } else if (status === "interrupted") {
          this.markMatterInterrupted(
            task.id,
            task.error || "应用关闭或重启导致任务中断，已有进展已保留，可继续运行",
            resultText || task.result?.text,
          );
        } else {
          const pendingDecisions = this.store.workspace.listApprovals({ rootTaskId: task.id, status: "pending", limit: 1 });
          if (pendingDecisions.length > 0) {
            this.store.updateMatterMeta(task.id, {
              matterPhase: "needs_boss",
              disposition: "needs_action",
            });
          } else {
            // Root matter execution failure surfaces the lightweight RuntimeRecoveryCard / MobileRecoveryCard
            // (Retry / Switch Engine / direct reply in composer) without creating an approval card.
            this.markMatterInterrupted(
              task.id,
              task.error || `执行未能顺利完成（${status}），可直接重试或切换引擎`,
              resultText || task.result?.text,
            );
          }
        }
        this.callbacks.onStateChange(channelId);
        return;
      }
      this.callbacks.onStateChange(channelId);
      return;
    }

    // Check if this completed task itself needs review (skip review/recovery/followup tasks).
    if (
      task.taskKind !== "review"
      && task.taskKind !== "recovery"
      && task.taskKind !== "followup"
      && task.reviewerRuntimeProviderId
    ) {
      const reviews = this.store.workspace.listReviews(task.id);
      const latest = reviews.at(-1);
      if (!latest || latest.verdict !== "approved") {
        const provider = this.store.workspace.findProvider(task.reviewerRuntimeProviderId);
        const reviewerLabel = [provider?.name || task.reviewerRuntimeProviderId, task.reviewerModel].filter(Boolean).join(" · ");
        const review = this.store.workspace.createReview({
          taskId: task.id,
          reviewerRuntimeProviderId: task.reviewerRuntimeProviderId,
          reviewerModel: task.reviewerModel,
          reviewerLabel,
        });
        const reviewPrompt = [
          `请独立复核任务「${task.title}」（taskId: ${task.id}，第 ${review.round} 轮，上限 ${task.maxReviewRounds ?? 3} 轮）。`,
          `原始需求：\n${task.text}`,
          `提交结果：\n${resultText}`,
          `请通过 MCP 工具 team_submit_review 提交裁决（approved / changes_requested / escalated）。`,
        ].join("\n\n");
        const primaryPartnerId = task.assigneeAgentId ?? this.store.workspace.getPrimaryPartner(task.orgId).id;
        this.store.workspace.sendMail({
          channelId,
          taskId: task.id,
          rootTaskId: rootId,
          fromAgentId: primaryPartnerId,
          toAgentId: primaryPartnerId,
          kind: "review_request",
          subject: `待跨引擎复核（第 ${review.round} 轮）：${task.title}`,
          body: reviewPrompt,
          hopCount: review.round,
          metadata: { systemReviewDispatch: true, round: review.round, reviewId: review.id },
        });
        this.store.createBackgroundTask({
          requestId: `review:${task.id}:round:${review.round}`,
          title: `复核（第 ${review.round} 轮）：${task.title}`,
          text: reviewPrompt,
          channelId,
          assigneeAgentId: primaryPartnerId,
          runtimeProviderId: task.reviewerRuntimeProviderId,
          parentTaskId: task.id,
          rootTaskId: rootId,
          taskKind: "review",
          workspaceMode: task.workspacePath ? "shared" : "isolated_dir",
          ...(task.workspacePath ? { workspacePath: task.workspacePath } : {}),
          priority: (task.priority ?? 0) + 1,
        });
        this.callbacks.onStateChange(channelId);
        this.callbacks.scheduleTick();
        return;
      }
    }

    // Roll up Matter progress cleanly.
    if (isSubtask) {
      const handledByRelay = this.maybeHandleRelayTurnCompletion(rootId, task, resultText);
      if (!handledByRelay) {
        this.syncMatterAfterSubtaskProgress(rootId, `已完成「${task.title}」`);
      }
      try {
        this.callbacks.onSubtaskCompleted?.({ rootTaskId: rootId, subtask: task, resultText });
      } catch {
        // Non-fatal subtask completion hook
      }
    } else if (isMatter) {
      const subtasks = this.store.listSubtasksForMatter(task.id, false).filter((s) => s.taskKind === "subtask");
      const pendingDecisions = this.store.workspace.listApprovals({ rootTaskId: task.id, status: "pending", limit: 1 });
      const hasLiveWork = this.store.hasActiveMatterWork(task.id, task.id);
      const hasActiveRecovery = this.store.hasActiveRecovery(task.id, task.id);
      const activeAsyncCommands = this.callbacks.getActiveAsyncCommandsForMatter?.(task.id) ?? [];
      const activeAsyncSubagents = this.callbacks.getActiveAsyncSubagentsForMatter?.(task.id) ?? [];
      const activeWakeupWatches = this.callbacks.getActiveWakeupWatchesForMatter?.(task.id) ?? [];
      this.store.recomputeMatterProgress(task.id);
      if (pendingDecisions.length > 0) {
        // Never overwrite an active Boss Decision Card back to running/completed when the escalating run wraps up.
        this.store.updateMatterMeta(task.id, {
          matterPhase: "needs_boss",
          disposition: "needs_action",
          lastDeliveredAt: Date.now(),
        });
      } else if (hasLiveWork) {
        const done = subtasks.filter((s) => s.status === "completed").length;
        const activeSubtasks = subtasks.filter((s) => s.status === "queued" || s.status === "running");
        const hasPlannedActive = activeSubtasks.some(
          (s) => !isRelayTaskRequestId(this.store.background.getTaskRequestId(s.id)),
        );
        const existingMatter = this.store.background.findTask(task.id);
        this.store.updateMatterMeta(task.id, {
          matterPhase: hasActiveRecovery && task.matterPhase === "recovering" ? "recovering" : "running",
          disposition: "in_progress",
          ...(hasPlannedActive && subtasks.length > 0
            ? { bossSummary: `已拆分为 ${subtasks.length} 项协作步骤（已完成 ${done}/${subtasks.length}）` }
            : existingMatter?.bossSummary
              ? {}
              : { bossSummary: "正在由协同伙伴继续推进" }),
        });
      } else if (activeAsyncSubagents.length > 0) {
        this.store.updateMatterMeta(task.id, {
          matterPhase: "running",
          disposition: "in_progress",
          bossSummary: activeAsyncSubagents.length === 1
            ? `正在后台执行 ${activeAsyncSubagents[0]!.providerName} 子代理：${activeAsyncSubagents[0]!.title}（完成后自动续跑）`
            : `正在后台执行 ${activeAsyncSubagents.length} 个跨引擎子代理（完成后自动续跑）`,
        });
      } else if (activeAsyncCommands.length > 0) {
        this.store.updateMatterMeta(task.id, {
          matterPhase: "running",
          disposition: "in_progress",
          bossSummary: activeAsyncCommands.length === 1
            ? `正在后台执行命令：${activeAsyncCommands[0]!.label}（完成后自动续跑）`
            : `正在后台执行 ${activeAsyncCommands.length} 项命令（完成后自动续跑）`,
        });
      } else if (activeWakeupWatches.length > 0) {
        this.store.updateMatterMeta(task.id, {
          matterPhase: "running",
          disposition: "in_progress",
          bossSummary: formatActiveWakeupBossSummary(activeWakeupWatches),
        });
      } else {
        this.finalizeMatterDelivery(task.id, {
          resultText,
          matterPhase: "completed",
          error: null,
          runStartedAt: task.createdAt,
          sourceTaskId: task.id,
          beforeDelivery,
        });
      }
    } else if (isReview) {
      const reviewTargetTaskId = task.parentTaskId ?? rootId;
      const existingReviews = this.store.workspace.listReviews(reviewTargetTaskId);
      const pendingReview = [...existingReviews]
        .reverse()
        .find((r) => r.verdict === "pending" && (!task.runtimeProviderId || !r.reviewerRuntimeProviderId || r.reviewerRuntimeProviderId === task.runtimeProviderId));

      if (pendingReview) {
        // Bug #3 fix: a formal review finished without calling `team_submit_review`.
        // Never silently close the Matter as `completed` while a formal review verdict is missing!
        const reviewerName = task.assigneeAgentId
          ? (this.store.workspace.findAgent(task.assigneeAgentId)?.name ?? task.assigneeAgentId)
          : "复核伙伴";
        const parsed = parseStructuredReviewVerdictFromText(resultText);
        const summary = parsed.summary
          || `「${reviewerName}」已完成审校分析，但未调用 team_submit_review 提交正式裁决，请确认意见。`;
        this.store.workspace.decideReview(
          pendingReview.id,
          "escalated",
          summary,
          parsed.issues.length > 0 ? parsed.issues : ["审校伙伴未提交正式裁决，需老板拍板确认"],
        );
        this.escalateMatterToBoss({
          rootTaskId: rootId,
          taskId: reviewTargetTaskId,
          ownerAgentId: task.assigneeAgentId ?? this.store.workspace.getSecretaryAgent().id,
          title: `审校未正式落槌，待你确认（${reviewerName}）`,
          summary,
          options: [
            { id: "retry", label: "重新审校", description: "让审校伙伴按规范提交正式结论", tone: "primary", recommended: true },
            { id: "skip", label: "跳过审校继续", description: "直接放行当前交付成果", tone: "default" },
            { id: "cancel", label: "结束此任务", description: "停止推进并保留已完成成果", tone: "destructive" },
          ],
          detail: { recoveryEscalation: true },
        });
        this.callbacks.onStateChange(channelId);
        this.callbacks.scheduleTick();
        return;
      }

      // For ad-hoc / Boss-triggered independent verify turns that don't have a formal task_reviews row yet,
      // persist a structured verdict card onto `task_reviews` so Desktop, Cloud PC, and Mobile can render
      // one-click 「按意见修订 / 忽略采用」 actions cleanly.
      const reqId = this.store.background.getTaskRequestId(task.id) ?? "";
      const isAdHocVerify = reqId.startsWith("boss-review:") || reqId.startsWith("independent-review:");
      if (isAdHocVerify && task.assigneeAgentId) {
        const alreadyRecorded = existingReviews.some((r) => r.reviewRunId && task.runId && r.reviewRunId === task.runId);
        if (!alreadyRecorded) {
          try {
            const parsed = parseStructuredReviewVerdictFromText(resultText);
            const reviewerProv = task.runtimeProviderId
              ? this.store.workspace.findProvider(task.runtimeProviderId)
              : undefined;
            const created = this.store.workspace.createReview({
              taskId: reviewTargetTaskId,
              ...(task.runtimeProviderId ? { reviewerRuntimeProviderId: task.runtimeProviderId } : {}),
              reviewerLabel: reviewerProv?.name ?? "跨引擎复核",
              ...(task.runId ? { reviewRunId: task.runId } : {}),
            });
            this.store.workspace.decideReview(
              created.id,
              parsed.verdict,
              parsed.summary || extractReadableSummary(resultText, 240) || "独立复核已完成",
              parsed.issues,
            );
          } catch {
            // Non-fatal: keep normal review turn display even if structured record fails
          }
        }
      }

      this.maybeHandleRelayTurnCompletion(rootId, task, resultText, { treatAsReview: true });
    } else if (isFollowup && !this.maybeHandleRelayTurnCompletion(rootId, task, resultText)) {
      const matter = this.store.background.findTask(rootId);
      const pendingDecisions = this.store.workspace.listApprovals({ rootTaskId: rootId, status: "pending", limit: 1 });
      if (matter && matter.matterPhase !== "cancelled" && pendingDecisions.length === 0) {
        const hasLiveWork = this.store.hasActiveMatterWork(rootId, task.id);
        const activeAsyncCommands = this.callbacks.getActiveAsyncCommandsForMatter?.(rootId) ?? [];
        const activeAsyncSubagents = this.callbacks.getActiveAsyncSubagentsForMatter?.(rootId) ?? [];
        const activeWakeupWatches = this.callbacks.getActiveWakeupWatchesForMatter?.(rootId) ?? [];
        const summaryLine = extractReadableSummary(resultText, 140) || "已完成跟进并更新交付";
        if (!hasLiveWork && activeAsyncCommands.length === 0 && activeAsyncSubagents.length === 0 && activeWakeupWatches.length === 0) {
          // Guard against the race where subtasks spawned during this followup already finished
          // before this followup turn exited: trigger the next convergence round instead of closing early.
          const allSubtasks = this.store.listSubtasksForMatter(rootId, false).filter((s) => s.taskKind === "subtask");
          const pendingSynthesis = allSubtasks.length > 0
            && allSubtasks.every((s) => s.status === "completed")
            && this.resolveWaveSynthesisPlan(rootId, matter, allSubtasks).canTrigger;
          if (pendingSynthesis) {
            if (matter.matterPhase === "finalizing") {
              this.store.updateMatterMeta(rootId, { matterPhase: "running", disposition: "in_progress" });
            }
            this.syncMatterAfterSubtaskProgress(rootId, summaryLine);
          } else {
            this.finalizeMatterDelivery(rootId, {
              resultText,
              summaryFallback: summaryLine,
              matterPhase: "completed",
              ...(matter.status === "completed" ? { error: null } : {}),
              runStartedAt: task.createdAt,
              sourceTaskId: task.id,
            });
          }
        } else {
          const keepRelaySummary = Boolean(
            hasLiveWork
            && matter.bossSummary
            && (
              matter.bossSummary.includes("正在处理")
              || matter.bossSummary.includes("已交回")
              || matter.bossSummary.includes("接力")
              || matter.bossSummary.includes("已邀请")
            ),
          );
          this.store.updateMatterMeta(rootId, {
            matterPhase: "running",
            disposition: "in_progress",
            ...(!keepRelaySummary
              ? {
                bossSummary: !hasLiveWork && activeAsyncSubagents.length > 0
                  ? (activeAsyncSubagents.length === 1
                    ? `正在后台执行 ${activeAsyncSubagents[0]!.providerName} 子代理：${activeAsyncSubagents[0]!.title}（完成后自动续跑）`
                    : `正在后台执行 ${activeAsyncSubagents.length} 个跨引擎子代理（完成后自动续跑）`)
                  : (!hasLiveWork && activeAsyncCommands.length > 0
                    ? (activeAsyncCommands.length === 1
                      ? `正在后台执行命令：${activeAsyncCommands[0]!.label}（完成后自动续跑）`
                      : `正在后台执行 ${activeAsyncCommands.length} 项命令（完成后自动续跑）`)
                    : (!hasLiveWork && activeWakeupWatches.length > 0
                      ? formatActiveWakeupBossSummary(activeWakeupWatches)
                      : summaryLine)),
              }
              : {}),
          });
        }
      }
    } else if (isRecovery && rootId !== task.id) {
      const matter = this.store.background.findTask(rootId);
      const pendingDecisions = this.store.workspace.listApprovals({ rootTaskId: rootId, status: "pending", limit: 1 });
      if (matter && matter.matterPhase === "recovering" && pendingDecisions.length === 0) {
        this.store.workspace.sendMail({
          channelId,
          taskId: task.id,
          rootTaskId: rootId,
          fromAgentId: task.assigneeAgentId,
          kind: "recovery_action",
          subject: `负责人排查完成：${task.title}`,
          body: boundText(resultText || "已完成排查并调整后续步骤。", 2_000),
        });
        const hasLiveWork = this.store.hasActiveMatterWork(rootId, task.id);
        const activeAsyncCommands = this.callbacks.getActiveAsyncCommandsForMatter?.(rootId) ?? [];
        const activeAsyncSubagents = this.callbacks.getActiveAsyncSubagentsForMatter?.(rootId) ?? [];
        const activeWakeupWatches = this.callbacks.getActiveWakeupWatchesForMatter?.(rootId) ?? [];
        const summaryLine = extractReadableSummary(resultText, 140) || "负责人已完成排查并恢复推进";
        if (hasLiveWork || activeAsyncCommands.length > 0 || activeAsyncSubagents.length > 0 || activeWakeupWatches.length > 0) {
          this.store.updateMatterMeta(rootId, {
            matterPhase: "running",
            disposition: "in_progress",
            bossSummary: !hasLiveWork && activeAsyncSubagents.length > 0
              ? (activeAsyncSubagents.length === 1
                ? `正在后台执行 ${activeAsyncSubagents[0]!.providerName} 子代理：${activeAsyncSubagents[0]!.title}（完成后自动续跑）`
                : `正在后台执行 ${activeAsyncSubagents.length} 个跨引擎子代理（完成后自动续跑）`)
              : (!hasLiveWork && activeAsyncCommands.length > 0
                ? (activeAsyncCommands.length === 1
                  ? `正在后台执行命令：${activeAsyncCommands[0]!.label}（完成后自动续跑）`
                  : `正在后台执行 ${activeAsyncCommands.length} 项命令（完成后自动续跑）`)
                : (!hasLiveWork && activeWakeupWatches.length > 0
                  ? formatActiveWakeupBossSummary(activeWakeupWatches)
                  : summaryLine)),
          });
        } else {
          const blocked = this.store.hasBlockedQueuedSubtask(rootId);
          if (blocked.blocked) {
            this.escalateMatterToBoss({
              rootTaskId: rootId,
              taskId: task.id,
              ownerAgentId: matter.assigneeAgentId ?? this.store.workspace.getPrimaryPartner(matter.orgId).id,
              title: "仍有后续步骤被阻塞，待你确认",
              summary: summaryLine,
              options: buildBlockedSubtaskOptions(true),
              detail: { recoveryEscalation: true },
            });
          } else {
            this.finalizeMatterDelivery(rootId, {
              resultText,
              summaryFallback: summaryLine,
              matterPhase: "completed",
              ...(matter.status === "queued" ? { status: "completed" as const, finishedAt: Date.now() } : {}),
              ...(matter.status === "completed" || matter.status === "queued" ? { error: null } : {}),
              runStartedAt: task.createdAt,
              sourceTaskId: task.id,
            });
          }
        }
      }
    }

    // Task completed without pending review — wake downstream DAG dependents.
    this.callbacks.onStateChange(channelId);
    this.callbacks.scheduleTick();
  }

  /**
   * Process a reviewer's verdict:
   * - approved: mark review approved, update Matter progress, and wake downstream DAG tasks
   * - changes_requested: if below maxReviewRounds, re-queue assignee task with review notes;
   * - escalated: if subtask of a Matter, route through Owner Recovery Loop first!
   *   If standalone top-level task, preserve direct escalation marking.
   */
  submitReview(args: {
    taskId: string;
    reviewerAgentId: string;
    verdict: Exclude<ReviewVerdict, "pending">;
    summary: string;
    issues: string[];
  }): { review: TaskReview; action: "approved" | "requeued" | "escalated" } {
    const task = this.store.backgroundDetail(args.taskId, false).task;
    const channelId = task.channelId ?? "channel:general";
    const rootId = task.taskKind === "matter" ? task.id : (task.rootTaskId ?? task.id);
    const existing = this.store.workspace.listReviews(task.id).find((r) => r.verdict === "pending");
    const reviewerProviderId = task.reviewerRuntimeProviderId ?? task.runtimeProviderId;
    const reviewerProv = reviewerProviderId ? this.store.workspace.findProvider(reviewerProviderId) : undefined;
    const reviewRecord = existing ?? this.store.workspace.createReview({
      taskId: task.id,
      ...(reviewerProviderId ? { reviewerRuntimeProviderId: reviewerProviderId } : {}),
      ...(task.reviewerModel ? { reviewerModel: task.reviewerModel } : {}),
      reviewerLabel: [reviewerProv?.name || reviewerProviderId, task.reviewerModel].filter(Boolean).join(" · ") || "跨引擎复核",
    });
    const decided = this.store.workspace.decideReview(reviewRecord.id, args.verdict, args.summary, args.issues);

    if (decided.verdict === "approved") {
      this.store.workspace.sendMail({
        channelId,
        taskId: task.id,
        rootTaskId: rootId,
        fromAgentId: args.reviewerAgentId,
        toAgentId: task.assigneeAgentId,
        kind: "review_verdict",
        subject: `审校通过：${task.title}`,
        body: decided.summary || "审校已通过。",
        hopCount: decided.round,
        metadata: { reviewId: decided.id, round: decided.round, verdict: decided.verdict },
      });
      if (task.taskKind === "subtask" && rootId !== task.id) {
        this.syncMatterAfterSubtaskProgress(rootId, `审校通过「${task.title}」`);
      } else if (task.taskKind === "matter") {
        this.finalizeMatterDelivery(task.id, {
          summaryFallback: boundText(decided.summary || "已通过质量审校并完成交付", 140),
          matterPhase: "completed",
        });
      }
      this.callbacks.onStateChange(channelId);
      this.callbacks.scheduleTick();
      return { review: decided, action: "approved" };
    }

    if (decided.verdict === "changes_requested") {
      const feedback = [
        `审校第 ${decided.round} 轮打回修改：${decided.summary}`,
        ...(decided.issues.length ? [`问题清单：\n- ${decided.issues.join("\n- ")}`] : []),
      ].join("\n\n");
      this.store.workspace.sendMail({
        channelId,
        taskId: task.id,
        rootTaskId: rootId,
        fromAgentId: args.reviewerAgentId,
        toAgentId: task.assigneeAgentId,
        kind: "review_verdict",
        subject: `需要修改（第 ${decided.round} 轮）：${task.title}`,
        body: feedback,
        hopCount: decided.round,
        metadata: { reviewId: decided.id, round: decided.round, verdict: decided.verdict },
      });
      this.store.requeueTaskWithFeedback(task.id, feedback);
      this.callbacks.onStateChange(channelId);
      this.callbacks.scheduleTick();
      return { review: decided, action: "requeued" };
    }

    // Escalated (either explicitly or because review round hit maxReviewRounds)
    const reason = `审校达到上限（第 ${decided.round} 轮）或主动升级，需要人工介入：${decided.summary}`;
    this.store.markTaskEscalated(task.id, reason);

    if (task.taskKind === "subtask" && rootId !== task.id) {
      this.triggerOwnerRecovery(rootId, this.store.backgroundDetail(task.id, false).task, reason);
      return { review: decided, action: "escalated" };
    }

    this.store.workspace.sendMail({
      channelId,
      taskId: task.id,
      rootTaskId: rootId,
      fromAgentId: args.reviewerAgentId,
      kind: "status",
      subject: `已升级人工处理：${task.title}`,
      body: reason,
      hopCount: decided.round,
      metadata: { reviewId: decided.id, round: decided.round, verdict: decided.verdict, systemNotice: "review_escalated" },
    });
    if (task.taskKind === "matter") {
      this.finalizeMatterDelivery(task.id, {
        summaryFallback: `审校未通过，待你确认：${boundText(decided.summary || reason, 110)}`,
        matterPhase: "needs_boss",
      });
    }
    this.callbacks.onStateChange(channelId);
    return { review: decided, action: "escalated" };
  }

  /**
   * Handle a relay subtask, a review, or their host-triggered continuation:
   * - Respect pending boss escalations or newly dispatched downstream relays/subtasks.
   * - If the incoming relay declared `returnToAgentId` (and the partner didn't hand off further),
   *   automatically return control to `returnToAgentId` within the wave hop budget.
   * - Otherwise finalize Matter delivery cleanly so the user immediately receives the conclusion.
   * Returns `false` for non-relay planned subtasks so they roll through DAG `syncMatterAfterSubtaskProgress`.
   */
  private maybeHandleRelayTurnCompletion(
    rootId: string,
    task: BackgroundTask,
    resultText: string,
    opts?: { treatAsReview?: boolean },
  ): boolean {
    const isReview = Boolean(opts?.treatAsReview || task.taskKind === "review");
    const reqId = this.store.background.getTaskRequestId(task.id);
    const isFollowup = task.taskKind === "followup";
    const mails = this.store.workspace.listMatterRelayMail(rootId);
    const relayInfo = findRelayInfoForTask(mails, task.id);
    const taskAgent = task.assigneeAgentId ? this.store.workspace.findAgent(task.assigneeAgentId) : undefined;
    const currentTaskProviderId = task.runtimeProviderId
      ?? (task.runId ? (() => {
        try { return this.store.backgroundDetail(task.id, false).run?.runtimeProviderId; } catch { return undefined; }
      })() : undefined)
      ?? relayInfo?.toProviderId
      ?? taskAgent?.runtimeProviderId;
    const pendingReturn = findPendingRelayReturn(mails, task.id, task.assigneeAgentId, currentTaskProviderId);
    if (isFollowup && !isAsyncFollowupRequestId(reqId) && !pendingReturn) return false;
    const isRelayTurn = isFollowup ? Boolean(pendingReturn) : isReview || Boolean(relayInfo) || isRelayTaskRequestId(reqId);
    if (!isRelayTurn) return false;

    this.store.recomputeMatterProgress(rootId);
    const matter = this.store.background.findTask(rootId);
    if (!matter || matter.matterPhase === "cancelled") return true;

    const pendingDecisions = this.store.workspace.listApprovals({ rootTaskId: rootId, status: "pending", limit: 1 });
    if (pendingDecisions.length > 0) {
      this.store.updateMatterMeta(rootId, {
        matterPhase: "needs_boss",
        disposition: "needs_action",
        lastDeliveredAt: Date.now(),
      });
      return true;
    }

    const hasLiveWork = this.store.hasActiveMatterWork(rootId, task.id);
    const activeAsyncCommands = this.callbacks.getActiveAsyncCommandsForMatter?.(rootId) ?? [];
    const activeAsyncSubagents = this.callbacks.getActiveAsyncSubagentsForMatter?.(rootId) ?? [];
    const activeWakeupWatches = this.callbacks.getActiveWakeupWatchesForMatter?.(rootId) ?? [];
    const actorName = task.assigneeAgentId
      ? (this.store.workspace.findAgent(task.assigneeAgentId)?.name ?? task.assigneeAgentId)
      : (isReview ? "复核伙伴" : "协同伙伴");

    // The scheduler serializes replies to a busy caller. Parallel relays and
    // unrelated watches keep the Matter open but must not swallow this return.
    const waitingForTurn = pendingReturn && hasLiveWork && [
      ...this.store.background.listRunningConversationTaskIds(rootId),
      ...this.store.background.listQueuedConversationTaskIds(rootId),
    ].some(id => {
      if (id === task.id || id === pendingReturn.sourceTaskId) return false;
      if (pendingReturn.includesTask(id)) return true;
      // Preserve the existing guard for planned work, recovery and user turns.
      return !findRelayInfoForTask(mails, id) && !isAsyncFollowupRequestId(this.store.background.getTaskRequestId(id));
    });
    const hasCrossEngineReturn = Boolean(
      pendingReturn?.returnToProviderId
      && pendingReturn.returnToProviderId !== currentTaskProviderId,
    );
    const hasCrossAgentReturn = Boolean(
      pendingReturn?.returnToAgentId
      && pendingReturn.returnToAgentId !== task.assigneeAgentId,
    );
    if (
      pendingReturn
      && (hasCrossEngineReturn || hasCrossAgentReturn)
      && !waitingForTurn
      && ![...activeAsyncCommands, ...activeAsyncSubagents, ...activeWakeupWatches].some(work => !work.taskId || pendingReturn.includesTask(work.taskId))
    ) {
      const returnTargetId = pendingReturn!.returnToAgentId ?? task.assigneeAgentId ?? matter.assigneeAgentId;
      const returnTarget = returnTargetId ? this.store.workspace.findAgent(returnTargetId) : undefined;
      const senderId = task.assigneeAgentId ?? matter.assigneeAgentId;
      const returnProvider = pendingReturn!.returnToProviderId
        ? this.store.workspace.findProvider(pendingReturn!.returnToProviderId)
        : undefined;
      const canDispatchEngineReturn = hasCrossEngineReturn && Boolean(returnProvider) && Boolean(senderId) && Boolean(returnTarget && !returnTarget.archived);
      const canDispatchAgentReturn = hasCrossAgentReturn && Boolean(returnTarget && !returnTarget.archived) && Boolean(senderId && senderId !== returnTarget!.id);
      if (canDispatchEngineReturn || canDispatchAgentReturn) {
        const waveState = this.getMatterRelayWaveState(rootId, mails);
        if (waveState.nextHop <= waveState.maxHops) {
          const report = resultText?.trim() || "已完成委托事项。";
          // Keep room for the relay header and next action under the 32 KiB mail limit.
          // Longer replies remain available on the original conversation step.
          const returned = Buffer.byteLength(report) <= 30_000
            ? report
            : `【节选，完整汇报见原步骤 ${task.id}】\n${handoffExcerpt(report)}`;
          const currentProviderLabel = currentTaskProviderId
            ? (this.store.workspace.findProvider(currentTaskProviderId)?.name ?? currentTaskProviderId)
            : actorName;
          const returnSummary = canDispatchEngineReturn && !canDispatchAgentReturn
            ? `执行引擎「${currentProviderLabel}」已完成委托步骤，以下为执行结论。\n\n${returned}`
            : `伙伴「${actorName}」已完成你委托的事项，以下为任务群聊汇报。\n\n${returned}`;
          this.dispatchMatterHandoff({
            channelId: task.channelId ?? matter.channelId ?? DEFAULT_CHANNEL_ID,
            rootTaskId: rootId,
            sourceTaskId: task.id,
            fromAgentId: senderId!,
            toAgentId: returnTarget!.id,
            ...(currentTaskProviderId ? { fromProviderId: currentTaskProviderId } : {}),
            ...(pendingReturn!.returnToProviderId ? { toProviderId: pendingReturn!.returnToProviderId } : {}),
            ...(pendingReturn!.returnToModel ? { toModel: pendingReturn!.returnToModel } : {}),
            ...(pendingReturn!.returnToReasoningEffort ? { toReasoningEffort: pendingReturn!.returnToReasoningEffort } : {}),
            subject: `回传结果：${boundText(pendingReturn!.subject || task.title, 72)}`,
            summary: returnSummary,
            nextAction: "请结合上述回传结论核实并继续推进后续处理、修改或向用户完成收口交付；若外部已触达且需等待审批通过、对方回复或状态变化，优先调用 `wakeup_watch_create` 挂载合适的长周期异步唤醒监听（轮询/外部消息订阅/回调信号/定时复检），命中后自动唤醒续跑；仅在实在找不到任何可检测、可订阅或可复检机制时，才汇报触达详情并在末尾推进卡中设置 waitMatter。",
            intent: "report_back",
            contextMode: "continue",
            freshContext: false,
            autoWake: true,
            autoReturn: true,
            deferTick: true,
          });
          return true;
        }
      }
    }

    if (hasLiveWork || activeAsyncCommands.length > 0 || activeAsyncSubagents.length > 0 || activeWakeupWatches.length > 0) {
      this.store.updateMatterMeta(rootId, {
        matterPhase: "running",
        disposition: "in_progress",
        ...(!hasLiveWork && activeAsyncSubagents.length > 0
          ? {
            bossSummary: activeAsyncSubagents.length === 1
              ? `正在后台执行 ${activeAsyncSubagents[0]!.providerName} 子代理：${activeAsyncSubagents[0]!.title}（完成后自动续跑）`
              : `正在后台执行 ${activeAsyncSubagents.length} 个跨引擎子代理（完成后自动续跑）`,
          }
          : !hasLiveWork && activeAsyncCommands.length === 0 && activeWakeupWatches.length > 0
          ? {
            bossSummary: formatActiveWakeupBossSummary(activeWakeupWatches),
          }
          : (!matter.bossSummary || matter.bossSummary.includes("已邀请")
            ? { bossSummary: `${actorName}已完成本步，协同仍在继续推进` }
            : {})),
      });
      return true;
    }

    const summaryLine = extractReadableSummary(resultText, 120)
      || `「${actorName}」已完成处理`;
    this.finalizeMatterDelivery(rootId, {
      resultText,
      summaryFallback: summaryLine,
      matterPhase: "completed",
      ...(matter.status === "completed" ? { error: null } : {}),
      runStartedAt: task.createdAt,
      sourceTaskId: task.id,
    });
    return true;
  }

  onMailSent(mailId: string, channelId: string, toAgentId?: string, autoWake = false) {
    if (!autoWake || !toAgentId) {
      this.callbacks.onStateChange(channelId);
      return;
    }
    const mail = this.store.workspace.listMail({ channelId, toAgentId, limit: 50 }).find((m) => m.id === mailId);
    if (!mail) return;
    const rootMatter = mail.rootTaskId ? this.store.background.findTask(mail.rootTaskId) : undefined;
    const fromName = mail.fromAgentId
      ? (this.store.workspace.findAgent(mail.fromAgentId)?.name ?? mail.fromAgentId)
      : "用户";
    const recentDigest = rootMatter ? this.buildRecentGroupTurnsDigest(rootMatter.id, rootMatter) : undefined;
    const docs = rootMatter ? this.store.workspace.listDocuments({ rootTaskId: rootMatter.id, limit: 5 }) : [];
    const promptSections = [
      `收到来自「${fromName}」${mail.fromAgentId ? `(agentId: ${mail.fromAgentId})` : ""}的协作消息（kind: ${mail.kind}）：`,
      `主题：${mail.subject}\n\n${mail.body}`,
      ...(rootMatter ? [`---`, `原始任务要求：\n${boundText(matterForExecution(rootMatter).text, 2_000)}`] : []),
      ...(recentDigest ? [`任务群聊近期发言摘要：\n${boundText(recentDigest, 3_200)}`] : []),
      ...(docs.length > 0
        ? [`当前任务关联文档：\n${docs.map((d) => `- ${d.title}（docKey: ${d.docKey}, kind: ${d.kind}, status: ${d.status}）`).join("\n")}`]
        : []),
    ];
    this.store.createBackgroundTask({
      ...(rootMatter?.orgId ? { orgId: rootMatter.orgId } : {}),
      ...(rootMatter?.projectId ? { projectId: rootMatter.projectId } : {}),
      requestId: `mail:${mail.id}:${randomUUID().slice(0, 8)}`,
      title: `响应协作消息：${mail.subject}`,
      text: promptSections.join("\n\n"),
      ...(rootMatter?.taskKind === "matter" && mail.artifactIds.length ? { attachments: mail.artifactIds } : {}),
      channelId,
      assigneeAgentId: toAgentId,
      parentTaskId: mail.taskId,
      rootTaskId: mail.rootTaskId,
      taskKind: mail.rootTaskId ? "subtask" : "matter",
      workspaceMode: rootMatter?.workspaceMode ?? (mail.rootTaskId ? "shared" : "isolated_dir"),
      ...(rootMatter?.workspacePath ? { workspacePath: rootMatter.workspacePath } : {}),
    });
    if (rootMatter && rootMatter.matterPhase !== "cancelled") {
      this.addMatterCollaborators(rootMatter.id, toAgentId, mail.fromAgentId);
      const targetName = this.store.workspace.findAgent(toAgentId)?.name ?? toAgentId;
      this.store.updateMatterMeta(rootMatter.id, {
        matterPhase: "running",
        disposition: "in_progress",
        waitingMeta: null,
        closedAt: null,
        bossSummary: `已邀请「${targetName}」接手：${boundText(mail.subject, 80)}`,
      });
    }
    this.callbacks.onStateChange(channelId);
    this.callbacks.scheduleTick();
  }

  close() {
    this.closed = true;
    for (const waiter of this.pendingApprovals.values()) waiter.resolve({ status: "rejected" });
    this.pendingApprovals.clear();
  }
}
