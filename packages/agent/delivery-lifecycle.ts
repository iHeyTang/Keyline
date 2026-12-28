import { createHash, randomUUID } from "node:crypto";
import { canonicalJsonStringify } from "./sync-conflicts.ts";
import type { AgentStore } from "./store.ts";
import type { RunStatus, SignalFlowRule } from "./protocol.ts";
import { requireDelivery as check } from "./delivery-workspace.ts";

export function deliveryKey(...value: unknown[]) {
  return createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
}
export function ruleRevision(flow: SignalFlowRule) {
  return deliveryKey(
    flow.id,
    flow.orgId,
    flow.projectId,
    flow.source,
    flow.triggers ?? null,
    flow.filter,
    flow.target,
    flow.governor,
    flow.effectPolicy,
  );
}

export interface LocalGrant {
  id: string;
  revision: string;
  orgId: string;
  projectId: string;
  owner: string;
  principal: string;
}

export interface DeliveryRecord {
  id: string;
  flowId: string;
  grantId: string;
  taskId: string;
  stepTaskId: string;
  status: "queued" | "running" | "testing" | "delivering" | "review" | "blocked" | "done";
  message: string;
  updatedAt: number;
  nextCheck?: number;
}

// A completion is accepted only from the specific task attempt assigned by the
// rule. A wake-up, resumed conversation or cancelled dependency is not a success.
export class DeliveryLifecycle<J extends DeliveryRecord> {
  private store: AgentStore;
  private changed: () => void;
  private pending = new Map<string, AbortController>();
  private stopped = false;
  private timer?: ReturnType<typeof setInterval>;
  constructor(store: AgentStore, changed: () => void) {
    this.store = store;
    this.changed = changed;
  }

  private latest(job: J) {
    const saved = this.store.signalFlows.deliveryEntry<J>("job", job.id);
    return saved?.grantId === job.grantId && saved.status !== "done" && saved.stepTaskId === job.stepTaskId;
  }

  save(job: J, status: J["status"], message: string, notify = false) {
    if (this.stopped) return;
    Object.assign(job, { status, message, updatedAt: Date.now() });
    this.store.signalFlows.saveDeliveryEntry("job", job.id, job);
    if (!notify) return;
    const matter = this.store.background.findTask(job.taskId);
    if (!matter?.channelId || matter.closedAt || matter.matterPhase === "cancelled") return;
    this.store.workspace.sendMail({
      channelId: matter.channelId,
      taskId: job.taskId,
      rootTaskId: job.taskId,
      kind: "status",
      subject: "自动化交付",
      body: message,
      metadata: { systemNotice: "flow_delivery", deliveryId: job.id },
    });
    this.store.updateMatterMeta(job.taskId, {
      bossSummary: message.slice(0, 300),
      ...(status === "blocked" || status === "review" ? { disposition: "needs_action" as const } : {}),
    });
    this.changed();
  }

  validate(job: J) {
    const flow = this.store.signalFlows.getFlow(job.flowId);
    const grant = this.store.signalFlows.deliveryEntry<LocalGrant>("rule", job.flowId);
    check(
      !this.stopped &&
        !this.pending.get(job.id)?.signal.aborted &&
        this.latest(job) &&
        grant &&
        grant.id === job.grantId &&
        flow?.enabled &&
        grant.revision === ruleRevision(flow) &&
        grant.orgId === this.store.workspace.getActiveOrganizationId(),
      "当前规则已暂停、被修改或未在本空间授权。",
    );
    const root = this.store.background.findTask(job.taskId);
    const step = this.store.background.findTask(job.stepTaskId);
    check(
      root &&
        root.taskKind === "matter" &&
        root.orgId === grant.orgId &&
        root.projectId === grant.projectId &&
        root.assigneeAgentId === grant.owner &&
        !root.closedAt &&
        root.disposition !== "closed" &&
        root.matterPhase !== "cancelled" &&
        step?.assigneeAgentId === grant.owner &&
        (step.id === job.taskId || step.rootTaskId === job.taskId) &&
        step.projectId === grant.projectId &&
        step.orgId === grant.orgId &&
        !["failed", "stopped", "interrupted"].includes(step.status),
      "关联任务被取消、转交或中断，请人工核对。",
    );
    return { flow, root, step };
  }

  async lock(job: J, run: (signal: AbortSignal) => Promise<void>) {
    if (this.pending.has(job.id) || this.stopped || !this.latest(job)) return;
    const controller = new AbortController();
    this.pending.set(job.id, controller);
    try {
      this.validate(job);
      await run(controller.signal);
    } catch (e) {
      if (!this.stopped && this.latest(job)) {
        const text = e instanceof Error ? e.message : "未能确认交付结果。";
        this.save(job, "blocked", text.slice(0, 350), true);
      }
    } finally {
      this.pending.delete(job.id);
    }
  }

  finish(
    taskId: string,
    status: RunStatus,
    text: string,
    advance: (job: J, text: string, signal: AbortSignal) => Promise<void>,
  ) {
    if (this.stopped) return;
    const job = this.store.signalFlows.deliveryJobs<J>().find((j) => j.status === "running" && j.stepTaskId === taskId);
    if (!job || status === "running") return;
    return this.lock(job, async (signal) => {
      check(status === "completed", "本次任务未成功结束，已停止自动交付。");
      await advance(job, text, signal);
    });
  }

  start(checkReview: (j: J) => Promise<void>, recovery?: { message: string; resume: (job: J) => Promise<void> }) {
    if (this.timer || this.stopped) return;
    const scan = (restart = false) => {
      if (this.stopped) return;
      for (const job of this.store.signalFlows.deliveryJobs<J>()) {
        if (this.pending.has(job.id)) continue;
        const grant = this.store.signalFlows.deliveryEntry<LocalGrant>("rule", job.flowId);
        if (!grant || grant.id !== job.grantId || grant.orgId !== this.store.workspace.getActiveOrganizationId())
          continue;
        if (job.status === "review" && job.nextCheck && job.nextCheck <= Date.now()) {
          void checkReview(job).catch(() => {});
        } else if (restart && (job.status === "delivering" || job.status === "testing" || job.status === "queued")) {
          this.save(job, "blocked", "上次交付被中断，核对本地和远端结果后可手动重试。", true);
        } else if (job.status === "running") {
          const task = this.store.background.findTask(job.stepTaskId);
          if (!task || !["running", "queued"].includes(task.status)) {
            this.save(job, "blocked", "执行已结束，未收到可核对的交付结果，请检查任务后重试。", true);
          }
        }
      }
      if (recovery) {
        for (const job of this.store.signalFlows.blockedDeliveryJobs<J>(recovery.message)) {
          if (!this.pending.has(job.id)) void recovery.resume(job).catch(() => {});
        }
      }
    };
    scan(true);
    this.timer = setInterval(() => scan(), 30_000);
    this.timer.unref();
  }
  stopFlow(id: string) {
    for (const job of this.store.signalFlows.deliveryJobs<J>(id)) this.pending.get(job.id)?.abort();
  }
  close() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    for (const job of this.pending.values()) job.abort();
  }
}

export function newGrantId() {
  return randomUUID();
}
