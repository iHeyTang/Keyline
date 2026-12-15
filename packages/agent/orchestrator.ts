import { randomUUID } from "node:crypto";
import {
  DEFAULT_CHANNEL_ID, boundText,
  type ApprovalDecisionResult, type ApprovalRequest, type ApprovalRequestInput, type ApprovalStatus,
  type BackgroundTask, type DecisionOption, type DecisionQuestionKind, type DecisionReversibility,
  type MatterHandoffBrief, type MatterInstructionDeliveryMode, type MatterPhase,
  type MatterSummary, type ReviewVerdict, type SecretFulfilledMeta, type Send, type TaskReview,
} from "./protocol.ts";
import { inferDecisionQuestionKind, normalizeStructuredDecisionOptions } from "./autonomy-protocol.ts";
import type { AgentStore } from "./store.ts";
import {
  buildHeuristicHandoffBrief,
  clipHandoffText,
  enrichHandoffBriefFromReply,
  extractInlineHandoffBrief,
  guardHandoffBriefReadiness,
} from "./handoff-brief.ts";
import { buildLedgerDecisionFromApproval, reconcileLedgerAfterTurn } from "./matter-ledger.ts";
import { formatSecretGuidanceMarkdown } from "./approval-links.ts";
import { extractReadableSummary } from "./text-sanitize.ts";

export interface OrchestratorCallbacks {
  onStateChange: (channelId: string) => void;
  scheduleTick: () => void;
  isRunActive?: (runId: string) => boolean;
  getActiveAsyncCommandsForMatter?: (rootTaskId: string) => Array<{ jobId: string; label: string }>;
  onApprovalCreated?: (approval: ApprovalRequest) => void;
  onApprovalResolved?: (approval: ApprovalRequest, meta?: { source?: "desktop" | "mobile"; resumedLiveRun?: boolean }) => void;
  onMatterDelivered?: (matter: MatterSummary) => void;
}

const CROSS_TURN_RESUMABLE_APPROVAL_KINDS = new Set<ApprovalRequest["actionKind"]>([
  "owner_escalation",
  "browser_takeover",
  "secret_input",
  "capability_grant",
]);

const DEFAULT_ESCALATION_OPTIONS: DecisionOption[] = [
  { id: "retry", label: "补充要求后重试", description: "保留当前负责人与分工，重新执行阻塞步骤", tone: "primary", recommended: true },
  { id: "reassign", label: "更换伙伴重做", description: "由牵头负责人或备用伙伴接手该步骤", tone: "default" },
  { id: "skip", label: "跳过此步骤继续", description: "跳过当前阻塞项并放行下游依赖任务", tone: "default" },
  { id: "cancel", label: "终止此事项", description: "停止推进并保留已完成阶段的成果", tone: "destructive" },
];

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
        this.handleMatterDecisionResolved(resolved, status, note, chosenOptionId, extra?.rememberedPreference);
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
      .find((f) => f.status === "completed" && f.result?.text?.trim());
    const previousConclusion = latestCompletedFollowup?.result?.text?.trim() || matter.result?.text?.trim() || "";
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
      handoffBrief: {
        currentState: summary,
        readiness: "needs_next_step",
        highlights: [],
        riskFlags: [],
        nextActions: [],
        generatedAt: now,
        source: "heuristic",
      },
    });
  }

  private handleMatterDecisionResolved(
    resolved: ApprovalRequest,
    status: Exclude<ApprovalStatus, "pending">,
    note?: string,
    chosenOptionId?: string,
    rememberedPreference?: { scope: string; key: string; value: string },
  ) {
    const rootId = resolved.rootTaskId!;
    const matter = this.store.background.findTask(rootId);
    if (!matter) return;
    const ownerAgentId = matter.ownerAgentId ?? matter.assigneeAgentId ?? this.store.workspace.getSecretaryAgent().id;
    const targetAgentId = this.resolveContinuationAssignee(resolved.agentId, ownerAgentId);
    const choice = chosenOptionId?.trim()
      || (status === "rejected" && resolved.actionKind === "owner_escalation" ? "cancel" : "retry");
    const chosenLabel = resolved.options?.find((o) => o.id === choice)?.label ?? (status === "approved" ? "批准继续" : "驳回/终止");

    this.store.workspace.sendMail({
      channelId: resolved.channelId,
      taskId: resolved.taskId ?? rootId,
      rootTaskId: rootId,
      toAgentId: targetAgentId,
      kind: "boss_instruction",
      subject: `老板已拍板：${chosenLabel}`,
      body: [
        `针对决策卡「${resolved.title}」，老板选择了「${chosenLabel}」(${choice})。`,
        ...(note?.trim() ? [`老板补充说明：${note.trim()}`] : []),
      ].join("\n"),
      metadata: {
        approvalId: resolved.id,
        status,
        chosenOptionId: choice,
        chosenLabel,
        decisionTitle: resolved.title,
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

      const bossSummary = resolved.actionKind === "browser_takeover"
        ? (note?.trim()
          ? `已完成网页接管（${boundText(note.trim(), 90)}），伙伴正在继续执行`
          : "已完成网页接管，伙伴正在继续执行")
        : resolved.actionKind === "secret_input"
          ? `已安全保存「${boundText(resolved.title, 90)}」，伙伴正在继续执行`
          : `已开通「${boundText(resolved.title, 90)}」，伙伴正在继续执行`;

      if (resolved.taskId && resolved.taskId !== rootId) {
        const target = this.store.background.findTask(resolved.taskId);
        if (target && target.taskKind === "subtask" && (target.status === "failed" || target.status === "stopped" || target.status === "interrupted")) {
          this.store.cancelQueuedRecoveries(rootId, bossSummary, target.id);
          const feedback = resolved.actionKind === "browser_takeover"
            ? [
                `用户已在内置浏览器完成人工接管（「${resolved.title}」）并点击「已完成，交还伙伴继续」。`,
                ...(tabId ? [`关联页签：${tabId}${tabUrl ? `（${tabUrl}）` : ""}`] : []),
                ...(note?.trim() ? [`用户补充说明：${note.trim()}`] : []),
                `第一步请先调用 browser_snapshot 确认最新登录态与页面内容，再直接继续完成剩余操作。`,
              ].join("\n")
            : [
                `${bossSummary}。`,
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
            handoffBrief: null,
            bossSummary,
          });
          this.callbacks.scheduleTick();
          return;
        }
      }

      const { previousConclusion, docs } = this.buildMatterContinuationContext(rootId, matter);
      const continuationPrompt = resolved.actionKind === "browser_takeover"
        ? [
            `用户已完成你在内置浏览器中发起的人工接管请求（「${resolved.title}」），并点击了「已完成，交还伙伴继续」。`,
            ...(reasonLabel ? [`- 接管类型：${reasonLabel}`] : []),
            ...(resolved.summary?.trim() ? [`- 原接管说明：${resolved.summary.trim()}`] : []),
            ...(tabId ? [`- 浏览器页签 tabId：${tabId}`] : []),
            ...(tabUrl ? [`- 发起接管时页面：${tabTitle ? `${tabTitle}（${tabUrl}）` : tabUrl}`] : []),
            ...(note?.trim() ? [`- 用户补充说明：${note.trim()}`] : []),
            `---`,
            `原始任务要求：\n${boundText(matter.text, 2_000)}`,
            ...(previousConclusion ? [`上一轮进展摘要：\n${boundText(previousConclusion, 2_400)}`] : []),
            ...(docs.length > 0
              ? [`当前任务关联文档：\n${docs.map((d) => `- ${d.title}（docKey: ${d.docKey}, kind: ${d.kind}, status: ${d.status}）`).join("\n")}`]
              : []),
            `请立即继续执行任务：**第一步必须先调用 \`browser_snapshot\`（优先使用 ${tabId ? `tabId: "${tabId}"` : "当前任务页签"}；若该页签已关闭则调用 \`browser_list_tabs\` 或重新打开）确认最新登录态与页面内容**，然后直接承接后续步骤并完成交付；切勿重复发起已完成的登录/接管请求，也不要仅作口头说明就结束本轮。`,
          ].join("\n\n")
        : resolved.actionKind === "secret_input"
          ? [
              `用户已通过 Keyline 机密盲填卡完成「${resolved.title}」的安全配置，凭据已安全保存并按配置注入（切勿再次索要该凭据）。`,
              ...(resolved.summary?.trim() ? [`- 原配置说明：${resolved.summary.trim()}`] : []),
              `---`,
              `原始任务要求：\n${boundText(matter.text, 2_000)}`,
              ...(previousConclusion ? [`上一轮进展摘要：\n${boundText(previousConclusion, 2_400)}`] : []),
              `请直接承接最新凭据配置继续完成剩余步骤并输出最终交付。`,
            ].join("\n\n")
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
        handoffBrief: null,
        bossSummary,
      });
      this.callbacks.scheduleTick();
      return;
    }

    if (choice === "cancel") {
      const closedAt = Date.now();
      this.store.cancelQueuedRecoveries(rootId, "事项已终止");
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
      this.store.cancelQueuedRecoveries(rootId, "已按老板决定跳过该步骤", resolved.taskId);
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
      this.store.cancelQueuedRecoveries(rootId, "已按老板决定改派执行伙伴", resolved.taskId);
      const target = this.store.background.findTask(resolved.taskId);
      const fallbackId = typeof resolved.detail?.fallbackAgentId === "string" && resolved.detail.fallbackAgentId
        ? resolved.detail.fallbackAgentId
        : (target?.assigneeAgentId !== ownerAgentId ? ownerAgentId : "agent:coder");
      let nextAssignee = ownerAgentId;
      try {
        nextAssignee = this.store.workspace.getAgent(fallbackId).id;
      } catch {
        nextAssignee = ownerAgentId;
      }
      this.store.reassignBackgroundTask(
        resolved.taskId,
        nextAssignee,
        `老板拍板更换执行人继续处理。${note?.trim() ? `补充说明：${note.trim()}` : ""}`,
      );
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

    // Default ("retry" or standard approval): reset recovery budget and resume work.
    this.store.updateMatterMeta(rootId, {
      recoveryAttempts: 0,
      matterPhase: "running",
      disposition: "in_progress",
      waitingMeta: null,
      bossSummary: note?.trim()
        ? `已按你的指示继续推进：${boundText(note.trim(), 110)}`
        : `已收到你的拍板（${chosenLabel}），负责人正在继续推进`,
    });
    if (resolved.taskId) {
      const target = this.store.background.findTask(resolved.taskId);
      if (target && (target.status === "failed" || target.status === "stopped" || target.status === "interrupted")) {
        this.store.cancelQueuedRecoveries(rootId, "已按老板决定重试该步骤", target.id);
        const feedback = [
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
      const decisionPrompt = [
        `针对任务「${matter.title}」（rootTaskId: ${rootId}）的决策卡「${resolved.title}」，老板已拍板：`,
        `- 老板选择：${chosenLabel}（optionId: ${choice}）`,
        ...(note?.trim() ? [`- 老板补充说明：${note.trim()}`] : []),
        ...(rememberedPreference
          ? [`- 老板已勾选「记住此偏好」（${rememberedPreference.key}: ${rememberedPreference.value}），后续同类情况请直接按此推进，无需再次请示。`]
          : []),
        `---`,
        `原始任务要求：\n${boundText(matter.text, 2_000)}`,
        ...(docs.length > 0
          ? [`当前任务关联文档：\n${docs.map((d) => `- ${d.title}（docKey: ${d.docKey}, kind: ${d.kind}, status: ${d.status}）`).join("\n")}`]
          : []),
        `请直接承接老板拍板结果继续推进剩余步骤，切勿重复创建已建好的伙伴或重做已完成步骤；如需再次等待老板提供外部信息，请调用 team_escalate_to_boss 后立刻结束本轮。`,
      ].join("\n\n");
      this.store.createBackgroundTask({
        ...(matter.orgId ? { orgId: matter.orgId } : {}),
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
   * Boss sends an ad-hoc instruction / follow-up message to a Matter's Lead Owner from the Task detail pane.
   */
  instructMatter(
    rootTaskId: string,
    instruction: string,
    attachments: Send["attachments"] = [],
    options?: {
      deliveryMode?: MatterInstructionDeliveryMode;
      deferTick?: boolean;
      priorityBoost?: number;
      triggerMeta?: Record<string, unknown>;
      assigneeAgentId?: string;
      titlePrefix?: string;
      requestId?: string;
      promptLead?: string;
      bossSummary?: string;
    },
  ) {
    const cleanText = instruction.trim();
    const safeAttachments = Array.isArray(attachments) ? attachments : [];
    if (!cleanText && safeAttachments.length === 0) throw new Error("补充指示不能为空。");
    const attachmentNames = safeAttachments.map((att) => (typeof att === "string" ? att : att.name)).filter(Boolean);
    const displayBody = cleanText
      || (attachmentNames.length > 0 ? `附上 ${attachmentNames.join("、")}，请结合这些文件继续推进。` : "请结合附件继续推进。");
    const target = this.store.background.task(rootTaskId);
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const matter = this.store.backgroundDetail(rootId, false).task;
    const channelId = matter.channelId ?? DEFAULT_CHANNEL_ID;
    const ownerAgentId = options?.assigneeAgentId?.trim()
      || matter.ownerAgentId
      || matter.assigneeAgentId
      || this.store.workspace.getSecretaryAgent().id;

    const existingFollowups = this.store.listFollowupsForMatter(rootId, false);
    const latestCompletedFollowup = [...existingFollowups]
      .reverse()
      .find((f) => f.status === "completed" && f.result?.text?.trim());
    const previousConclusion = latestCompletedFollowup?.result?.text?.trim() || matter.result?.text?.trim() || "";
    const docs = this.store.workspace.listDocuments({ rootTaskId: rootId });

    const promptSections = [
      options?.promptLead?.trim() || `用户针对任务「${matter.title}」（rootTaskId: ${rootId}）发来新的跟进消息或补充要求：`,
      displayBody,
      ...(attachmentNames.length > 0 ? [`随本次消息附带的附件：${attachmentNames.join("、")}`] : []),
      `---`,
      `原始任务要求：\n${boundText(matter.text, 2_400)}`,
      ...(previousConclusion
        ? [`上一轮交付结论摘要：\n${boundText(previousConclusion, 3_200)}`]
        : []),
      ...(docs.length > 0
        ? [`当前任务关联文档：\n${docs.map((d) => `- ${d.title}（docKey: ${d.docKey}, kind: ${d.kind}, status: ${d.status}）`).join("\n")}`]
        : []),
      `请你作为任务负责人直接响应用户的最新消息：若可独立完成，直接执行并输出更新后的完整回复；若因缺少 Keyline 宿主权限（如微工具与扩展 extensions、伙伴管理 partner_admin 等）无法按用户要求交付，必须第一时间调用 boss_request_capability 向主人弹出原生一键开通卡（严禁擅自降级改做独立 HTML 网页或源码 ZIP 压缩包）；若需要用户录入令牌、API Key、密码或钥匙串凭据，必须直接调用 boss_request_secret 在 Keyline 输入框上方弹出内置机密盲填卡（严禁打开 Terminal 终端、创建 .command/脚本弹窗或让用户手动开「钥匙串访问」）；若需拆分步骤或请其他伙伴协助，可调用 team_plan_subtasks / team_handoff / team_send_mail / team_retry_subtask；若历史上存在已失效或被新步骤取代的失败/中断子任务，可调用 team_skip_subtask 标记关闭；如需更新计划或报告文档请调用 matter_doc_write。`,
    ];

    const followup = this.store.createBackgroundTask({
      ...(matter.orgId ? { orgId: matter.orgId } : {}),
      requestId: options?.requestId?.trim() || `boss-instruct:${rootId}:${randomUUID().slice(0, 8)}`,
      title: `${options?.titlePrefix?.trim() || "跟进响应"}：${matter.title}`,
      text: promptSections.join("\n\n"),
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
      subject: `${options?.titlePrefix?.trim() || "补充指示"}：${matter.title}`,
      body: mailBody,
      ...(followupArtifactIds.length > 0 ? { artifactIds: followupArtifactIds } : {}),
      metadata: {
        ...(options?.triggerMeta ?? {}),
        followupTaskId: followup.id,
        ...(options?.deliveryMode ? { deliveryMode: options.deliveryMode } : {}),
        ...(attachmentNames.length > 0 ? { attachmentNames } : {}),
        ...(followupArtifactIds.length > 0 && !cleanText ? { emptyText: true } : {}),
      },
    }, followup.createdAt);

    // If the root matter was previously interrupted/failed/stopped, cleanly close its stale
    // interrupted status because this follow-up turn is now taking over execution on the Matter.
    const supersedeStaleRoot = matter.status === "interrupted" || matter.status === "failed" || matter.status === "stopped";
    this.store.updateMatterMeta(rootId, {
      ...(supersedeStaleRoot ? { status: "completed" as const, error: null, finishedAt: matter.finishedAt ?? followup.createdAt } : {}),
      matterPhase: "running",
      disposition: "in_progress",
      waitingMeta: null,
      closedAt: null,
      handoffBrief: null,
      bossSummary: options?.bossSummary?.trim() || `已收到你的指示：${boundText(displayBody, 100)}`,
    });

    if (!options?.deferTick) {
      this.callbacks.onStateChange(channelId);
      this.callbacks.scheduleTick();
    }
    return this.store.getMatterXray(rootId);
  }

  /**
   * Retry a matter from the same workspace/context using a different runtime provider
   * (and optionally another partner), preserving prior conversation turns for comparison.
   */
  retryMatterWithRuntime(params: {
    rootTaskId: string;
    runtimeProviderId?: string;
    agentId?: string;
    instruction?: string;
    deferTick?: boolean;
  }) {
    const target = this.store.background.task(params.rootTaskId);
    const rootId = target.taskKind === "matter" ? target.id : (target.rootTaskId ?? target.id);
    const matter = this.store.backgroundDetail(rootId, false).task;
    const channelId = matter.channelId ?? DEFAULT_CHANNEL_ID;
    const assigneeAgentId = params.agentId?.trim()
      ? this.store.workspace.getAgent(params.agentId.trim()).id
      : (matter.ownerAgentId ?? matter.assigneeAgentId ?? this.store.workspace.getSecretaryAgent().id);
    const targetProvider = params.runtimeProviderId?.trim()
      ? this.store.workspace.getProvider(params.runtimeProviderId.trim())
      : undefined;
    const providerLabel = targetProvider?.name ?? "指定引擎";
    const userNote = params.instruction?.trim();

    const docs = this.store.workspace.listDocuments({ rootTaskId: rootId });
    const promptSections = [
      `用户要求换用「${providerLabel}」重新推进任务「${matter.title}」（rootTaskId: ${rootId}）。`,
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
      title: `换引擎重做（${providerLabel}）：${matter.title}`,
      text: promptSections.join("\n\n"),
      channelId,
      assigneeAgentId,
      parentTaskId: rootId,
      rootTaskId: rootId,
      taskKind: "followup",
      workspaceMode: matter.workspaceMode ?? "isolated_dir",
      ...(matter.workspacePath ? { workspacePath: matter.workspacePath } : {}),
      ...(targetProvider ? { runtimeProviderId: targetProvider.id } : {}),
      priority: (matter.priority ?? 0) + 5,
    });

    const summaryLine = userNote
      ? `换用「${providerLabel}」重做：${boundText(userNote, 120)}`
      : `换用「${providerLabel}」基于同一上下文重新推进`;

    this.store.workspace.sendMail({
      channelId,
      taskId: rootId,
      rootTaskId: rootId,
      toAgentId: assigneeAgentId,
      kind: "boss_instruction",
      subject: `换引擎重做（${providerLabel}）`,
      body: summaryLine,
      metadata: {
        triggerKind: "retry_with_runtime",
        followupTaskId: followup.id,
        retryRuntimeProviderId: targetProvider?.id,
        retryRuntimeName: providerLabel,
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
      handoffBrief: null,
      bossSummary: boundText(summaryLine, 120),
    });

    if (!params.deferTick) {
      this.callbacks.onStateChange(channelId);
      this.callbacks.scheduleTick();
    }
    return this.store.getMatterXray(rootId);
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
      ? boundText(params.recommendation.replace(/\s+/g, " ").trim(), 220)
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
      handoffBrief: buildHeuristicHandoffBrief({
        bossSummary: params.summary || params.title,
        matterPhase: "needs_boss",
        now,
      }),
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
    const channelId = matter.channelId ?? failedTask.channelId ?? DEFAULT_CHANNEL_ID;
    const ownerAgentId = matter.ownerAgentId ?? matter.assigneeAgentId ?? this.store.workspace.getSecretaryAgent().id;
    const { attempts, maxAttempts, exceeded } = this.store.incrementMatterRecoveryAttempts(matter.id);

    this.store.workspace.sendMail({
      channelId,
      taskId: failedTask.id,
      rootTaskId: matter.id,
      fromAgentId: failedTask.assigneeAgentId,
      toAgentId: ownerAgentId,
      kind: "failure_report",
      subject: `子步骤受阻（第 ${attempts}/${maxAttempts} 次自救）：${failedTask.title}`,
      body: `子任务「${failedTask.title}」（taskId: ${failedTask.id}）未能顺利完成。\n原因：${reason}`,
      metadata: { failedTaskId: failedTask.id, attempt: attempts, maxAttempts, error: reason },
    });

    if (exceeded) {
      this.escalateMatterToBoss({
        rootTaskId: matter.id,
        taskId: failedTask.id,
        ownerAgentId,
        title: `「${matter.title}」在「${failedTask.title}」受阻，待你拍板`,
        summary: `负责人在内部已完成 ${maxAttempts} 次自救仍无法自动恢复。最后一次失败原因：${boundText(reason, 280)}`,
      });
      return;
    }

    this.store.updateMatterMeta(matter.id, {
      matterPhase: "recovering",
      bossSummary: `负责人正在排查「${boundText(failedTask.title, 48)}」的异常并尝试恢复（${attempts}/${maxAttempts}）`,
    });

    const recoveryPrompt = [
      `你是事项「${matter.title}」（rootTaskId: ${matter.id}）的牵头负责人，请内部排查并恢复以下受阻子任务（切勿直接向老板报错，当前为第 ${attempts}/${maxAttempts} 次内部自救）：`,
      `- 受阻子任务：${failedTask.title}（taskId: ${failedTask.id}）`,
      `- 原执行伙伴：${failedTask.assigneeAgentId ?? "未指定"}`,
      `- 失败/阻塞原因：${reason}`,
      `可用处理手段：`,
      `1. 调用 team_retry_subtask（可补充更清晰的要求，或通过 reassignToAgentId 换一位更合适的伙伴重做）；`,
      `2. 调用 team_plan_subtasks 调整拆解方案，或对已无需执行/已被取代的子步骤调用 team_skip_subtask 跳过关闭；`,
      `3. 仅当确实需要老板提供业务决策或授权时，调用 team_escalate_to_boss 整理成 1 张带选项的决策卡呈报；若缺少 Keyline 宿主权限（如微工具 extensions、伙伴管理 partner_admin），调用 boss_request_capability 弹卡请老板一键开通（不要私自做降级替代品）；若是需要老板录入 API Key、令牌、密码等机密凭据，必须调用 boss_request_secret 弹出本机机密盲填卡直存钥匙串（绝不让老板贴进聊天框或手动开钥匙串访问）。`,
    ].join("\n");

    this.store.createBackgroundTask({
      requestId: `recovery:${failedTask.id}:${attempts}:${randomUUID().slice(0, 8)}`,
      title: `负责人内部排查：${failedTask.title}`,
      text: recoveryPrompt,
      channelId,
      assigneeAgentId: ownerAgentId,
      creatorAgentId: failedTask.assigneeAgentId,
      parentTaskId: matter.id,
      rootTaskId: matter.id,
      taskKind: "recovery",
      workspaceMode: "isolated_dir",
      priority: (failedTask.priority ?? 0) + 5,
    });

    this.callbacks.onStateChange(channelId);
    this.callbacks.scheduleTick();
  }

  private syncMatterAfterSubtaskProgress(rootTaskId: string, latestNote: string) {
    const updated = this.store.recomputeMatterProgress(rootTaskId);
    if (!updated || updated.taskKind !== "matter") return;
    if (updated.matterPhase === "cancelled") return;
    const subtasks = this.store.listSubtasksForMatter(rootTaskId, false).filter((s) => s.taskKind === "subtask");
    const pendingDecisions = this.store.workspace.listApprovals({ rootTaskId, status: "pending", limit: 1 });
    if (pendingDecisions.length > 0) return;

    const hasActiveFollowups = this.store.listFollowupsForMatter(rootTaskId, true)
      .some((f) => f.status === "queued" || f.status === "running");
    const hasActiveReviews = this.store.hasActiveReviews(rootTaskId);
    const activeAsyncCommands = this.callbacks.getActiveAsyncCommandsForMatter?.(rootTaskId) ?? [];
    const rootRunning = updated.status === "running";

    if (
      subtasks.length > 0
      && subtasks.every((s) => s.status === "completed")
      && !hasActiveFollowups
      && !hasActiveReviews
      && activeAsyncCommands.length === 0
      && !rootRunning
    ) {
      this.store.cancelQueuedRecoveries(rootTaskId, "全部子步骤已完成，取消冗余排查");
      const finalizeRequestId = `finalize:${rootTaskId}`;
      const alreadyFinalized = this.store.background.hasTaskByRequestId(finalizeRequestId);
      const owner = updated.assigneeAgentId ? this.store.workspace.findAgent(updated.assigneeAgentId) : undefined;
      const ownerProvider = owner?.runtimeProviderId
        ? this.store.workspace.findProvider(owner.runtimeProviderId)
        : undefined;

      if (
        owner
        && ownerProvider?.available
        && !alreadyFinalized
        && updated.matterPhase !== "finalizing"
        && updated.matterPhase !== "completed"
      ) {
        const subtaskDigest = subtasks.map((sub, idx) => {
          const assignee = sub.assigneeAgentId ? this.store.workspace.findAgent(sub.assigneeAgentId) : undefined;
          const resultSummary = sub.result?.text?.trim() ? boundText(sub.result.text.trim(), 900) : "已完成（无额外文本摘要）";
          return `${idx + 1}. 「${sub.title}」（负责人：${assignee?.name ?? sub.assigneeAgentId ?? "伙伴"}）\n${resultSummary}`;
        }).join("\n\n");
        const synthesisPrompt = [
          `你负责的事项「${updated.title}」的全部 ${subtasks.length} 项子步骤均已完成，现在进入最终收官汇总阶段（finalizing）。`,
          `原始需求：\n${updated.text}`,
          `各子步骤成果汇总：\n${subtaskDigest}`,
          `请检查共享工作区中的交付物，整合全部子步骤成果，为用户输出一份结构清晰、可直接落地的最终完整交付报告（如有产物文件请明确指出路径）。`,
        ].join("\n\n");
        const channelId = updated.channelId ?? "channel:general";
        this.store.updateMatterMeta(rootTaskId, {
          matterPhase: "finalizing",
          bossSummary: `全部 ${subtasks.length} 项子步骤已完成，${owner.name} 正在汇总最终交付`,
        });
        this.store.workspace.sendMail({
          channelId,
          taskId: rootTaskId,
          rootTaskId,
          toAgentId: owner.id,
          kind: "status",
          subject: `进入最终汇总：${updated.title}`,
          body: `全部 ${subtasks.length} 项子步骤已完成（最近完成：${latestNote}），请汇总最终交付。`,
          metadata: { systemNotice: "finalizing", subtaskCount: subtasks.length },
        });
        this.store.createBackgroundTask({
          requestId: finalizeRequestId,
          title: `最终汇总交付：${updated.title}`,
          text: synthesisPrompt,
          channelId,
          assigneeAgentId: owner.id,
          creatorAgentId: owner.id,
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
   * 3-layer zero-overhead handoff brief:
   *  1. Fresh `agent_tool` report from `matter_report_handoff` during this turn
   *  2. Trailing `keyline-handoff` JSON block stripped from `resultText`
   *  3. 0-Token deterministic heuristic brief
   * Also wakes any `waiting` matters that depend on this Matter.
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
    },
  ) {
    const now = Date.now();
    const matter = this.store.background.findTask(rootTaskId);
    if (!matter) return;
    const ownerAgentId = matter.ownerAgentId ?? matter.assigneeAgentId;
    const orgAgents = this.store.workspace.listAgents(false, matter.orgId).filter((a) => !a.archived);
    const reviewer = orgAgents.find((a) =>
      a.id !== ownerAgentId
      && (a.slug.toLowerCase().includes("review") || /审校|复核|qa|review/i.test(`${a.name} ${a.roleTitle ?? ""}`)),
    );

    const turnTaskId = opts.sourceTaskId ?? rootTaskId;
    const persistedLedger = matter.workingLedger;
    const baseLedger = persistedLedger ?? this.store.getEffectiveMatterWorkingLedger(rootTaskId);
    const agentPatchedInTurn = Boolean(
      persistedLedger
      && persistedLedger.turnDeltas.some((d) => d.taskId === turnTaskId && d.at >= (opts.runStartedAt ?? 0)),
    );
    const matterDocs = this.store.workspace.listDocuments({ rootTaskId });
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
    const effectiveLedger = nextWorkingLedger ?? baseLedger;

    const existingBrief = matter.handoffBrief;
    const hasFreshToolBrief = Boolean(
      existingBrief
      && existingBrief.source === "agent_tool"
      && existingBrief.generatedAt >= (opts.runStartedAt ?? 0),
    );
    const inlineParsed = opts.resultText ? extractInlineHandoffBrief(opts.resultText, now).brief : null;
    const baseBrief: MatterHandoffBrief = hasFreshToolBrief
      ? existingBrief!
      : (inlineParsed ?? buildHeuristicHandoffBrief({
          resultText: opts.resultText,
          bossSummary: opts.summaryFallback ?? matter.bossSummary,
          matterPhase: opts.matterPhase,
          hasArtifacts: Boolean(matter.result?.artifacts?.length),
          reviewerAgentId: reviewer?.id,
          reviewerName: reviewer?.name,
          now,
        }));
    const enrichedBrief = enrichHandoffBriefFromReply(baseBrief, opts.resultText);
    const brief = guardHandoffBriefReadiness(enrichedBrief, {
      workingLedger: effectiveLedger,
      matterPhase: opts.matterPhase,
      resultText: opts.resultText,
    });

    this.store.updateMatterMeta(rootTaskId, {
      matterPhase: opts.matterPhase,
      disposition: "needs_action",
      lastDeliveredAt: now,
      waitingMeta: null,
      closedAt: null,
      handoffBrief: brief,
      ...(nextWorkingLedger ? { workingLedger: nextWorkingLedger } : {}),
      bossSummary: brief.currentState,
      ...(opts.status !== undefined ? { status: opts.status } : {}),
      ...(opts.error !== undefined ? { error: opts.error } : {}),
      ...(opts.finishedAt !== undefined ? { finishedAt: opts.finishedAt } : {}),
    });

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
          state: depTask.handoffBrief?.currentState || depTask.bossSummary || "已完成",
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
        const nextState = clipHandoffText(`你等待的任务${depTitles}已完成，可以继续推进`, 100);
        const prevBrief = waitingMatter.handoffBrief;
        const wokeBrief: MatterHandoffBrief = {
          currentState: nextState,
          readiness: "needs_next_step",
          readinessReason: `前置任务${depTitles}已就绪，可立即继续或审阅`,
          ...(prevBrief?.highlights?.length ? { highlights: prevBrief.highlights } : {}),
          nextActions: prevBrief?.nextActions?.length
            ? prevBrief.nextActions
            : [
                {
                  id: "continue-after-dep",
                  label: "继续推进本任务",
                  kind: "followup",
                  prompt: `前置等待的任务${depTitles}已完成（${depContextLines.join("；")}），请直接承接并继续推进本任务。`,
                  tone: "primary",
                },
              ],
          source: "heuristic",
          generatedAt: now,
        };
        this.store.updateMatterMeta(waitingMatter.id, {
          disposition: "needs_action",
          lastDeliveredAt: now,
          waitingMeta: null,
          handoffBrief: wokeBrief,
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
          ? clipHandoffText(`提醒到期（${meta.reason.trim()}），可继续处理本任务`, 100)
          : "已到约定提醒时间，可继续处理本任务";
        const prevBrief = waitingMatter.handoffBrief;
        const wokeBrief: MatterHandoffBrief = {
          currentState: nextState,
          readiness: prevBrief?.readiness ?? "needs_next_step",
          readinessReason: "搁置提醒已到期，已重新浮回待处理队列",
          ...(prevBrief?.highlights?.length ? { highlights: prevBrief.highlights } : {}),
          nextActions: prevBrief?.nextActions ?? [],
          source: prevBrief?.source ?? "heuristic",
          generatedAt: now,
        };
        this.store.updateMatterMeta(waitingMatter.id, {
          disposition: "needs_action",
          lastDeliveredAt: now,
          waitingMeta: null,
          handoffBrief: wokeBrief,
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

    for (const candidate of candidates) {
      if (!this.store.workspace.areDependenciesMet(candidate.task.id)) continue;
      // Enforce strict single-flight execution for lead-owner turns (matter / followup / recovery)
      // within the same Matter so root + follow-ups never race, duplicate agents, or fight over UI.
      const kind = candidate.task.taskKind ?? "matter";
      const isLeadTurn = kind === "matter" || kind === "followup" || kind === "recovery";
      const rootKey = kind === "matter" ? candidate.task.id : (candidate.task.rootTaskId ?? candidate.task.id);
      if (isLeadTurn && rootKey) {
        if (chosenMatterRoots.has(rootKey) || this.store.hasActiveMatterTurn(rootKey)) continue;
      }
      if (isLeadTurn && rootKey) {
        chosenMatterRoots.add(rootKey);
      }
      chosen.push(candidate);
    }
    return chosen;
  }

  private markMatterInterrupted(rootId: string, summary: string, resultText?: string) {
    const now = Date.now();
    const brief = buildHeuristicHandoffBrief({
      resultText,
      bossSummary: summary,
      matterPhase: "interrupted",
      now,
    });
    this.store.updateMatterMeta(rootId, {
      matterPhase: "interrupted",
      disposition: "needs_action",
      lastDeliveredAt: now,
      waitingMeta: null,
      closedAt: null,
      handoffBrief: brief,
      bossSummary: summary,
    });
  }

  /**
   * When a background task finishes:
   * - On failure/interruption of a subtask -> route to Lead Owner Recovery Loop (never directly spam Boss!)
   * - On completion with reviewer -> spawn review task (tagged taskKind='review', same rootTaskId)
   * - On completion -> rollup parent Matter progress and wake downstream DAG dependents!
   */
  onTaskRunFinished(taskId: string, status: "completed" | "failed" | "stopped" | "interrupted", resultText: string) {
    if (!this.store.background.findTask(taskId)) return;
    const task = this.store.backgroundDetail(taskId, false).task;
    const channelId = task.channelId ?? "channel:general";
    const rootId = task.taskKind === "matter" ? task.id : (task.rootTaskId ?? task.id);
    const isSubtask = task.taskKind === "subtask" && rootId !== task.id;
    const isFollowup = task.taskKind === "followup" && rootId !== task.id;
    const isRecovery = task.taskKind === "recovery";
    const isMatter = task.taskKind === "matter" || rootId === task.id;

    if (status !== "completed") {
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
              "应用关闭或重启导致步骤中断，已有进展已保留，可继续运行",
              isFollowup ? (resultText || task.result?.text) : undefined,
            );
          }
        }
        return;
      }
      if (isSubtask && (status === "failed" || status === "interrupted")) {
        this.triggerOwnerRecovery(rootId, task, task.error || `任务状态异常（${status}）`);
        return;
      }
      if (isSubtask && status === "stopped") {
        const matter = this.store.background.findTask(rootId);
        const pendingDecisions = this.store.workspace.listApprovals({ rootTaskId: rootId, status: "pending", limit: 1 });
        if (matter && pendingDecisions.length === 0 && !this.store.hasActiveMatterWork(rootId, task.id)) {
          if (matter.matterPhase && matter.matterPhase !== "completed" && matter.matterPhase !== "cancelled") {
            this.store.updateMatterMeta(rootId, {
              matterPhase: "cancelled",
              bossSummary: "已停止子步骤",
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
          if (status === "stopped") {
            if (!otherActive) {
              this.store.updateMatterMeta(rootId, {
                matterPhase: "cancelled",
                bossSummary: "已停止当前跟进",
              });
            } else {
              this.store.updateMatterMeta(rootId, {
                matterPhase: "running",
                bossSummary: "已切入你的最新补充要求，正在执行…",
              });
            }
          } else if (status === "interrupted") {
            this.markMatterInterrupted(
              rootId,
              task.error || "跟进运行已中断，已有进展已保留，可继续运行",
              resultText || task.result?.text,
            );
          } else {
            const pendingDecisions = this.store.workspace.listApprovals({ rootTaskId: rootId, status: "pending", limit: 1 });
            if (pendingDecisions.length > 0) {
              this.store.updateMatterMeta(rootId, {
                matterPhase: "needs_boss",
                disposition: "needs_action",
              });
            } else {
              this.escalateMatterToBoss({
                rootTaskId: rootId,
                taskId: task.id,
                ownerAgentId: matter.ownerAgentId ?? matter.assigneeAgentId ?? this.store.workspace.getSecretaryAgent().id,
                title: `「${matter.title}」跟进执行受阻，待你拍板`,
                summary: task.error || `跟进响应未能顺利完成（${status}）`,
              });
              this.callbacks.scheduleTick();
              return;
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
        if (matter && status === "stopped") {
          if (!hasLiveWork && matter.matterPhase === "recovering") {
            this.store.updateMatterMeta(rootId, {
              matterPhase: "cancelled",
              bossSummary: "已停止内部排查",
            });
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
          this.escalateMatterToBoss({
            rootTaskId: rootId,
            taskId: task.id,
            ownerAgentId: matter.ownerAgentId ?? matter.assigneeAgentId ?? this.store.workspace.getSecretaryAgent().id,
            title: `「${matter.title}」负责人排查失败，待你拍板`,
            summary: task.error || "牵头负责人在内部自救时执行中断，请确认下一步方案。",
          });
        } else {
          this.callbacks.onStateChange(channelId);
        }
        return;
      }
      if (isMatter) {
        if (status === "stopped") {
          const hasPendingFollowup = this.store.listFollowupsForMatter(task.id, true)
            .some((f) => f.status === "queued" || f.status === "running");
          if (hasPendingFollowup) {
            this.store.updateMatterMeta(task.id, {
              matterPhase: "running",
              bossSummary: "已切入你的最新补充要求，正在执行…",
            });
            this.callbacks.onStateChange(channelId);
            this.callbacks.scheduleTick();
            return;
          }
          this.store.updateMatterMeta(task.id, { matterPhase: "cancelled", bossSummary: "已停止该事项" });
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
            this.escalateMatterToBoss({
              rootTaskId: task.id,
              taskId: task.id,
              ownerAgentId: task.ownerAgentId ?? task.assigneeAgentId ?? this.store.workspace.getSecretaryAgent().id,
              title: `「${task.title}」执行受阻，待你拍板`,
              summary: task.error || `执行未能顺利完成（${status}）`,
            });
            return;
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
      && task.reviewerAgentId
      && task.reviewerAgentId !== task.assigneeAgentId
    ) {
      const reviews = this.store.workspace.listReviews(task.id);
      const latest = reviews.at(-1);
      if (!latest || latest.verdict !== "approved") {
        const review = this.store.workspace.createReview({
          taskId: task.id,
          reviewerAgentId: task.reviewerAgentId,
        });
        const reviewPrompt = [
          `请审校任务「${task.title}」（taskId: ${task.id}，第 ${review.round} 轮，上限 ${task.maxReviewRounds ?? 3} 轮）。`,
          `原始需求：\n${task.text}`,
          `提交结果：\n${resultText}`,
          `请通过 MCP 工具 team_submit_review 提交裁决（approved / changes_requested / escalated）。`,
        ].join("\n\n");
        this.store.workspace.sendMail({
          channelId,
          taskId: task.id,
          rootTaskId: rootId,
          fromAgentId: task.assigneeAgentId,
          toAgentId: task.reviewerAgentId,
          kind: "review_request",
          subject: `待审校（第 ${review.round} 轮）：${task.title}`,
          body: reviewPrompt,
          hopCount: review.round,
          metadata: { systemReviewDispatch: true, round: review.round, reviewId: review.id },
        });
        this.store.createBackgroundTask({
          requestId: `review:${task.id}:round:${review.round}`,
          title: `审校（第 ${review.round} 轮）：${task.title}`,
          text: reviewPrompt,
          channelId,
          assigneeAgentId: task.reviewerAgentId,
          creatorAgentId: task.assigneeAgentId,
          parentTaskId: task.id,
          rootTaskId: rootId,
          taskKind: "review",
          workspaceMode: "isolated_dir",
          priority: (task.priority ?? 0) + 1,
        });
        this.callbacks.onStateChange(channelId);
        this.callbacks.scheduleTick();
        return;
      }
    }

    // Roll up Matter progress cleanly.
    if (isSubtask) {
      this.syncMatterAfterSubtaskProgress(rootId, `已完成「${task.title}」`);
    } else if (isMatter) {
      const subtasks = this.store.listSubtasksForMatter(task.id, false).filter((s) => s.taskKind === "subtask");
      const pendingDecisions = this.store.workspace.listApprovals({ rootTaskId: task.id, status: "pending", limit: 1 });
      const hasLiveWork = this.store.hasActiveMatterWork(task.id, task.id);
      const hasActiveRecovery = this.store.hasActiveRecovery(task.id, task.id);
      const activeAsyncCommands = this.callbacks.getActiveAsyncCommandsForMatter?.(task.id) ?? [];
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
        const activeSubtasks = subtasks.some((s) => s.status === "queued" || s.status === "running");
        this.store.updateMatterMeta(task.id, {
          matterPhase: hasActiveRecovery && task.matterPhase === "recovering" ? "recovering" : "running",
          disposition: "in_progress",
          bossSummary: activeSubtasks && subtasks.length > 0
            ? `已拆分为 ${subtasks.length} 项协作步骤（已完成 ${done}/${subtasks.length}）`
            : "正在继续处理你的补充指示",
        });
      } else if (activeAsyncCommands.length > 0) {
        this.store.updateMatterMeta(task.id, {
          matterPhase: "running",
          disposition: "in_progress",
          bossSummary: activeAsyncCommands.length === 1
            ? `正在后台执行命令：${activeAsyncCommands[0]!.label}（完成后自动续跑）`
            : `正在后台执行 ${activeAsyncCommands.length} 项命令（完成后自动续跑）`,
        });
      } else {
        this.finalizeMatterDelivery(task.id, {
          resultText,
          matterPhase: "completed",
          error: null,
          runStartedAt: task.createdAt,
          sourceTaskId: task.id,
        });
      }
    } else if (isFollowup) {
      const matter = this.store.background.findTask(rootId);
      const pendingDecisions = this.store.workspace.listApprovals({ rootTaskId: rootId, status: "pending", limit: 1 });
      if (matter && matter.matterPhase !== "cancelled" && pendingDecisions.length === 0) {
        const hasLiveWork = this.store.hasActiveMatterWork(rootId, task.id);
        const activeAsyncCommands = this.callbacks.getActiveAsyncCommandsForMatter?.(rootId) ?? [];
        const summaryLine = extractReadableSummary(resultText, 140) || "已完成跟进并更新交付";
        if (!hasLiveWork && activeAsyncCommands.length === 0) {
          this.finalizeMatterDelivery(rootId, {
            resultText,
            summaryFallback: summaryLine,
            matterPhase: "completed",
            ...(matter.status === "completed" ? { error: null } : {}),
            runStartedAt: task.createdAt,
            sourceTaskId: task.id,
          });
        } else {
          this.store.updateMatterMeta(rootId, {
            matterPhase: "running",
            disposition: "in_progress",
            bossSummary: !hasLiveWork && activeAsyncCommands.length > 0
              ? (activeAsyncCommands.length === 1
                ? `正在后台执行命令：${activeAsyncCommands[0]!.label}（完成后自动续跑）`
                : `正在后台执行 ${activeAsyncCommands.length} 项命令（完成后自动续跑）`)
              : summaryLine,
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
        const summaryLine = extractReadableSummary(resultText, 140) || "负责人已完成排查并恢复推进";
        if (hasLiveWork || activeAsyncCommands.length > 0) {
          this.store.updateMatterMeta(rootId, {
            matterPhase: "running",
            disposition: "in_progress",
            bossSummary: !hasLiveWork && activeAsyncCommands.length > 0
              ? (activeAsyncCommands.length === 1
                ? `正在后台执行命令：${activeAsyncCommands[0]!.label}（完成后自动续跑）`
                : `正在后台执行 ${activeAsyncCommands.length} 项命令（完成后自动续跑）`)
              : summaryLine,
          });
        } else {
          const blocked = this.store.hasBlockedQueuedSubtask(rootId);
          if (blocked.blocked) {
            this.escalateMatterToBoss({
              rootTaskId: rootId,
              taskId: task.id,
              ownerAgentId: matter.ownerAgentId ?? matter.assigneeAgentId ?? this.store.workspace.getSecretaryAgent().id,
              title: `「${matter.title}」排查后仍有步骤被前置异常阻塞，待你拍板`,
              summary: summaryLine,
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
    const reviewRecord = existing ?? this.store.workspace.createReview({
      taskId: task.id,
      reviewerAgentId: args.reviewerAgentId,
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
   * Launch an independent 1-click dual-engine cross-review for a Matter or subtask.
   * Automatically selects a reviewer running on a different runtime engine preset (when available)
   * and executes the review strictly in `readonly` safety mode.
   */
  startCrossReview(args: {
    rootTaskId: string;
    targetTaskId?: string;
    reviewerAgentId?: string;
    reviewerProviderId?: string;
    focusNote?: string;
  }): {
    review: TaskReview;
    reviewTask: BackgroundTask;
    implementerProviderName: string;
    reviewerProviderId: string;
    reviewerProviderName: string;
    reviewerAgentId: string;
    crossEngine: boolean;
  } {
    const rootTask = this.store.backgroundDetail(args.rootTaskId, false).task;
    const targetTask = args.targetTaskId && args.targetTaskId !== args.rootTaskId
      ? this.store.backgroundDetail(args.targetTaskId, false).task
      : rootTask;
    const channelId = targetTask.channelId ?? rootTask.channelId ?? DEFAULT_CHANNEL_ID;
    const implementerAgentId = targetTask.assigneeAgentId ?? rootTask.ownerAgentId ?? this.store.workspace.getSecretaryAgent().id;
    let implementerAgent;
    try {
      implementerAgent = this.store.workspace.getAgent(implementerAgentId);
    } catch {
      implementerAgent = this.store.workspace.getSecretaryAgent();
    }
    const allProviders = this.store.workspace.listProviders();
    const availableProviders = allProviders.filter((p) => p.available);
    const implementerProviderId = targetTask.runtimeProviderId || implementerAgent.runtimeProviderId;
    const implementerProvider = allProviders.find((p) => p.id === implementerProviderId);

    let reviewerProvider = args.reviewerProviderId
      ? allProviders.find((p) => p.id === args.reviewerProviderId)
      : undefined;
    if (!reviewerProvider) {
      // Prefer an available engine from a DIFFERENT preset family for true cross-engine review
      reviewerProvider = availableProviders.find(
        (p) => p.id !== implementerProvider?.id && (!implementerProvider?.preset || p.preset !== implementerProvider.preset),
      )
        ?? availableProviders.find((p) => p.id !== implementerProvider?.id)
        ?? implementerProvider
        ?? availableProviders[0]
        ?? allProviders[0];
    }
    if (!reviewerProvider) {
      throw new Error("当前没有可用的执行引擎可用于双引擎交叉评审，请先在「设置 → 执行引擎」安装至少一个引擎。");
    }

    const activeAgents = this.store.workspace.listAgents(false, rootTask.orgId);
    let reviewerAgent = args.reviewerAgentId
      ? activeAgents.find((a) => a.id === args.reviewerAgentId)
      : undefined;
    if (!reviewerAgent) {
      reviewerAgent = activeAgents.find(
        (a) => a.id !== implementerAgent.id && a.runtimeProviderId === reviewerProvider!.id,
      )
        ?? activeAgents.find((a) => a.id !== implementerAgent.id && /review|审|质检|qa|架构|安全/i.test(`${a.name} ${a.roleTitle ?? ""}`))
        ?? activeAgents.find((a) => a.id !== implementerAgent.id)
        ?? implementerAgent;
    }

    const crossEngine = Boolean(
      implementerProvider
      && reviewerProvider.id !== implementerProvider.id
      && reviewerProvider.preset !== implementerProvider.preset,
    );
    const review = this.store.workspace.createReview({
      taskId: targetTask.id,
      reviewerAgentId: reviewerAgent.id,
    });
    const implementerLabel = implementerProvider?.name ?? implementerProviderId ?? "主引擎";
    const resultExcerpt = boundText(
      targetTask.result?.text?.trim() || targetTask.bossSummary?.trim() || "(暂无文本汇总，请直接检查工作区代码与 git diff)",
      4_000,
    );
    const reviewPrompt = [
      `你正在以独立审校身份执行「${crossEngine ? "双引擎交叉评审" : "独立只读评审"}」（第 ${review.round} 轮，严格只读模式）。`,
      `- 待审任务：「${targetTask.title}」（taskId: ${targetTask.id}）`,
      `- 原执行伙伴：${implementerAgent.name}（执行引擎：${implementerLabel}）`,
      `- 当前评审引擎：${reviewerProvider.name}（只读模式，禁止修改代码或文件）`,
      ...(args.focusNote?.trim() ? [`- 老板特别关注的检查点：${args.focusNote.trim()}`] : []),
      `原始目标：\n${boundText(targetTask.text, 2_500)}`,
      `原实现交付摘要：\n${resultExcerpt}`,
      [
        "评审要求：",
        "1. 重点审查逻辑漏洞、边界条件、安全隐患、回归风险、未覆盖测试与需求偏离；如工作区为 Git 仓库，请先查看 `git diff` / 变更文件核实。",
        "2. 保持客观克制，区分阻塞级问题（Blocker）与优化建议（Suggestion）。",
        "3. 完成审校后，请务必调用 MCP 工具 `team_submit_review` 提交正式裁决（`approved` / `changes_requested` / `escalated`）并附上结构化 `issues` 列表。",
      ].join("\n"),
    ].join("\n\n");

    this.store.workspace.sendMail({
      channelId,
      taskId: targetTask.id,
      rootTaskId: rootTask.id,
      fromAgentId: implementerAgent.id,
      toAgentId: reviewerAgent.id,
      kind: "review_request",
      subject: `${crossEngine ? "双引擎交叉评审" : "独立只读评审"}（第 ${review.round} 轮）：${implementerLabel} → ${reviewerProvider.name}`,
      body: reviewPrompt,
      hopCount: review.round,
      metadata: {
        systemReviewDispatch: true,
        reviewId: review.id,
        round: review.round,
        crossEngine,
        implementerProviderId: implementerProvider?.id,
        implementerProviderName: implementerLabel,
        reviewerProviderId: reviewerProvider.id,
        reviewerProviderName: reviewerProvider.name,
      },
    });

    const reviewTask = this.store.createBackgroundTask({
      requestId: `cross-review:${targetTask.id}:r${review.round}:${randomUUID().slice(0, 8)}`,
      orgId: rootTask.orgId,
      projectId: rootTask.projectId,
      title: `${crossEngine ? "双引擎评审" : "独立评审"}（${reviewerProvider.name}）：${targetTask.title}`,
      text: reviewPrompt,
      channelId,
      assigneeAgentId: reviewerAgent.id,
      creatorAgentId: implementerAgent.id,
      parentTaskId: targetTask.id,
      rootTaskId: rootTask.id,
      taskKind: "review",
      workspaceMode: targetTask.workspacePath ? "shared" : "isolated_dir",
      workspacePath: targetTask.workspacePath,
      executionSafetyMode: "readonly",
      runtimeProviderId: reviewerProvider.id,
      priority: (targetTask.priority ?? 0) + 2,
    });

    this.store.updateMatterMeta(rootTask.id, {
      matterPhase: "running",
      disposition: "in_progress",
      bossSummary: `已启动${crossEngine ? "双引擎交叉评审" : "独立只读评审"}（${implementerLabel} → ${reviewerProvider.name}）`,
    });
    this.callbacks.onStateChange(channelId);
    this.callbacks.scheduleTick();

    return {
      review,
      reviewTask,
      implementerProviderName: implementerLabel,
      reviewerProviderId: reviewerProvider.id,
      reviewerProviderName: reviewerProvider.name,
      reviewerAgentId: reviewerAgent.id,
      crossEngine,
    };
  }

  onMailSent(mailId: string, channelId: string, toAgentId?: string, autoWake = false) {
    if (!autoWake || !toAgentId) {
      this.callbacks.onStateChange(channelId);
      return;
    }
    const mail = this.store.workspace.listMail({ channelId, toAgentId, limit: 50 }).find((m) => m.id === mailId);
    if (!mail) return;
    this.store.createBackgroundTask({
      requestId: `mail:${mail.id}:${randomUUID().slice(0, 8)}`,
      title: `响应协作消息：${mail.subject}`,
      text: `收到来自 ${mail.fromAgentId ?? "用户"} 的协作消息（kind: ${mail.kind}）：\n\n${mail.body}`,
      channelId,
      assigneeAgentId: toAgentId,
      creatorAgentId: mail.fromAgentId,
      parentTaskId: mail.taskId,
      rootTaskId: mail.rootTaskId,
      taskKind: mail.rootTaskId ? "subtask" : "matter",
      workspaceMode: "isolated_dir",
    });
    this.callbacks.onStateChange(channelId);
    this.callbacks.scheduleTick();
  }

  close() {
    this.closed = true;
    for (const waiter of this.pendingApprovals.values()) waiter.resolve({ status: "rejected" });
    this.pendingApprovals.clear();
  }
}
