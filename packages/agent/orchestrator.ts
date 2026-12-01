import { randomUUID } from "node:crypto";
import type {
  ApprovalRequest, ApprovalRequestInput, ApprovalStatus, BackgroundTask, ReviewVerdict, TaskReview,
} from "./protocol.ts";
import type { AgentStore } from "./store.ts";

export interface OrchestratorCallbacks {
  onStateChange: (channelId: string) => void;
  scheduleTick: () => void;
}

export class TeamOrchestrator {
  private readonly store: AgentStore;
  private readonly callbacks: OrchestratorCallbacks;
  private readonly pendingApprovals = new Map<string, {
    resolve: (decision: "approved" | "rejected") => void;
  }>();

  constructor(store: AgentStore, callbacks: OrchestratorCallbacks) {
    this.store = store;
    this.callbacks = callbacks;
  }

  requestApproval(input: ApprovalRequestInput, signal?: AbortSignal): Promise<"approved" | "rejected"> {
    const approval = this.store.workspace.createApproval(input);
    this.callbacks.onStateChange(input.channelId);
    return new Promise<"approved" | "rejected">((resolve) => {
      const cleanup = () => {
        this.pendingApprovals.delete(approval.id);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        try { this.store.workspace.resolveApproval(approval.id, "expired", "运行已取消。"); } catch { /* already decided */ }
        this.callbacks.onStateChange(input.channelId);
        resolve("rejected");
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingApprovals.set(approval.id, {
        resolve: (decision) => {
          cleanup();
          resolve(decision);
        },
      });
    });
  }

  resolveApproval(approvalId: string, status: Exclude<ApprovalStatus, "pending">, note?: string): ApprovalRequest {
    const resolved = this.store.workspace.resolveApproval(approvalId, status, note);
    const waiter = this.pendingApprovals.get(resolved.id);
    if (waiter) waiter.resolve(status === "approved" ? "approved" : "rejected");
    this.callbacks.onStateChange(resolved.channelId);
    return resolved;
  }

  /**
   * Select runnable queued tasks whose DAG dependencies are met, respecting
   * global channel guardrails (maxParallelTasks) and per-agent maxConcurrency.
   */
  selectRunnableTasks(
    activeCounts: { total: number; byAgent: Record<string, number> },
    globalLimit = 4,
  ): { task: BackgroundTask; attachments: string[] }[] {
    const slots = Math.max(0, globalLimit - activeCounts.total);
    if (slots === 0) return [];
    const candidates = this.store.queuedBackgroundTasks();
    const chosen: { task: BackgroundTask; attachments: string[] }[] = [];
    const agentLoads: Record<string, number> = { ...activeCounts.byAgent };

    for (const candidate of candidates) {
      if (chosen.length >= slots) break;
      if (!this.store.workspace.areDependenciesMet(candidate.task.id)) continue;
      const agentId = candidate.task.assigneeAgentId ?? "agent:general";
      let maxAgent = 2;
      try {
        maxAgent = this.store.workspace.getAgent(agentId).maxConcurrency;
      } catch {
        maxAgent = 2;
      }
      if ((agentLoads[agentId] ?? 0) >= maxAgent) continue;
      agentLoads[agentId] = (agentLoads[agentId] ?? 0) + 1;
      chosen.push(candidate);
    }
    return chosen;
  }

  /**
   * When a background task completes:
   * - If it has a reviewerAgentId and has not yet been approved in the current round,
   *   create a review round and spawn a review task for the reviewer agent.
   * - Otherwise, notify downstream DAG dependents via tick!
   */
  onTaskRunFinished(taskId: string, status: "completed" | "failed" | "stopped" | "interrupted", resultText: string) {
    const task = this.store.backgroundDetail(taskId, false).task;
    const channelId = task.channelId ?? "channel:general";
    if (status !== "completed") {
      this.callbacks.onStateChange(channelId);
      return;
    }

    // Check if this completed task itself was a review task (nothing further to review).
    if (task.reviewerAgentId && task.reviewerAgentId !== task.assigneeAgentId) {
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
          fromAgentId: task.assigneeAgentId,
          toAgentId: task.reviewerAgentId,
          kind: "review_request",
          subject: `待审校（第 ${review.round} 轮）：${task.title}`,
          body: reviewPrompt,
          hopCount: review.round,
        });
        this.store.createBackgroundTask({
          requestId: `review:${task.id}:round:${review.round}`,
          title: `审校（第 ${review.round} 轮）：${task.title}`,
          text: reviewPrompt,
          channelId,
          assigneeAgentId: task.reviewerAgentId,
          creatorAgentId: task.assigneeAgentId,
          parentTaskId: task.id,
          workspaceMode: "isolated_dir",
          priority: (task.priority ?? 0) + 1,
        });
        this.callbacks.onStateChange(channelId);
        this.callbacks.scheduleTick();
        return;
      }
    }

    // Task completed without pending review — wake downstream DAG dependents.
    this.callbacks.onStateChange(channelId);
    this.callbacks.scheduleTick();
  }

  /**
   * Process a reviewer's verdict:
   * - approved: mark review approved and wake downstream DAG tasks
   * - changes_requested: if below maxReviewRounds, re-queue assignee task with review notes;
   *   if at/above maxReviewRounds, automatically escalate to human!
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
        fromAgentId: args.reviewerAgentId,
        toAgentId: task.assigneeAgentId,
        kind: "review_verdict",
        subject: `审校通过：${task.title}`,
        body: decided.summary || "审校已通过。",
        hopCount: decided.round,
      });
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
        fromAgentId: args.reviewerAgentId,
        toAgentId: task.assigneeAgentId,
        kind: "review_verdict",
        subject: `需要修改（第 ${decided.round} 轮）：${task.title}`,
        body: feedback,
        hopCount: decided.round,
      });
      this.store.requeueTaskWithFeedback(task.id, feedback);
      this.callbacks.onStateChange(channelId);
      this.callbacks.scheduleTick();
      return { review: decided, action: "requeued" };
    }

    // Escalated to human (either explicitly or because review round hit maxReviewRounds)
    const reason = `审校达到上限（第 ${decided.round} 轮）或主动升级，需要人工介入：${decided.summary}`;
    this.store.workspace.sendMail({
      channelId,
      taskId: task.id,
      fromAgentId: args.reviewerAgentId,
      kind: "status",
      subject: `已升级人工处理：${task.title}`,
      body: reason,
      hopCount: decided.round,
    });
    this.store.markTaskEscalated(task.id, reason);
    this.callbacks.onStateChange(channelId);
    return { review: decided, action: "escalated" };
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
      workspaceMode: "isolated_dir",
    });
    this.callbacks.onStateChange(channelId);
    this.callbacks.scheduleTick();
  }

  close() {
    for (const waiter of this.pendingApprovals.values()) waiter.resolve("rejected");
    this.pendingApprovals.clear();
  }
}
