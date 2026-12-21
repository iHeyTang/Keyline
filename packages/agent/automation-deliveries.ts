import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { inspectAutomationPush, sendAutomationSummary, type AutomationPush } from "./connectors/automation-push.ts";
import type { ConnectorManager } from "./connectors/connector-manager.ts";
import type { AutomationDelivery, BackgroundTask, FolderWatcher, RunStatus, TaskSchedule } from "./protocol.ts";
import { scheduleEvidenceConfigKey } from "./schedule-evidence.ts";
import type { AgentStore } from "./store.ts";

export const AUTOMATION_DELIVERIES_V20 = `
  CREATE TABLE IF NOT EXISTS automation_deliveries (
    id INTEGER PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES background_tasks(id) ON DELETE CASCADE,
    run_key TEXT NOT NULL,
    schedule_id TEXT,
    target_hash TEXT,
    result_hash TEXT,
    tool_hash TEXT,
    payload TEXT,
    submitted INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    details TEXT NOT NULL,
    UNIQUE(task_id, run_key)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS automation_delivery_schedule ON automation_deliveries(schedule_id, id);
  CREATE INDEX IF NOT EXISTS automation_delivery_result ON automation_deliveries(schedule_id, target_hash, result_hash, id);
  CREATE INDEX IF NOT EXISTS automation_delivery_tool ON automation_deliveries(schedule_id, tool_hash, id);
  CREATE INDEX IF NOT EXISTS automation_delivery_pending ON automation_deliveries(status) WHERE status = 'sending';
`;

export const SCHEDULE_RUN_RESULTS_V22 = `
  CREATE TABLE IF NOT EXISTS schedule_run_results (
    task_id TEXT PRIMARY KEY REFERENCES background_tasks(id) ON DELETE CASCADE,
    run_key TEXT NOT NULL DEFAULT '',
    schedule_id TEXT NOT NULL,
    rule_revision INTEGER NOT NULL,
    config_key TEXT,
    result_hash TEXT,
    history_only INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS schedule_run_results_rule ON schedule_run_results(schedule_id);
  CREATE INDEX IF NOT EXISTS background_tasks_schedule_history_idx ON background_tasks(schedule_id, scheduled_at DESC)
    WHERE task_kind = 'matter' AND schedule_id IS NOT NULL;
`;

type Details = Pick<AutomationDelivery, "reason" | "action" | "manuallyConfirmed" | "destination" | "attempts" | "externalMessageId">;
type Row = {
  id: number; task_id: string; run_key: string; schedule_id: string | null;
  target_hash: string | null; result_hash: string | null; tool_hash: string | null;
  payload: string | null; submitted: number; status: AutomationDelivery["status"]; updated_at: number; details: string;
};
type Target = Omit<AutomationPush, "body">;
type Started = { targetHash?: string; configKey?: string };

export interface AutomationDeliveryDeps {
  manager: ConnectorManager;
  summaryTarget(requestId: string | undefined, title: string): Target | undefined;
  changed(): void;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const details = (row: Row): Details => JSON.parse(row.details);
const uncertain = { reason: "已提交给连接，但没有收到明确回执。请先在原会话核实。", action: "verify" as const };
const changed = { reason: "原通知目标或账号已变更，请核对规则。旧结果不会转发到新目标。", action: "check_target" as const };

export class AutomationDeliveries {
  private readonly db: DatabaseSync;
  private readonly store: AgentStore;
  private readonly deps: AutomationDeliveryDeps;
  private readonly started = new Map<string, Started>();

  constructor(db: DatabaseSync, store: AgentStore, deps: AutomationDeliveryDeps) {
    this.db = db;
    this.store = store;
    this.deps = deps;
    // Only the engine owns dispatch. Opening a database for inspection must not recover a live attempt.
    const interrupted = db.prepare("SELECT * FROM automation_deliveries WHERE status = 'sending'").all() as Row[];
    for (const row of interrupted) {
      this.update(row, row.submitted ? "unknown" : "failed", {
        ...details(row), ...(row.submitted ? uncertain : { reason: "应用在提交前退出，可补发原结果。" }),
      });
    }
  }

  private target(task: BackgroundTask, failed = false): Target | undefined {
    const source = task.automationSource;
    if (task.scheduleId || source?.kind === "watcher") {
      const rule = task.scheduleId ? this.store.background.schedule(task.scheduleId)
        : this.store.background.watcher(source!.ruleId);
      if (!rule.notifyConnectorBindingId || (rule.orgId && task.orgId && rule.orgId !== task.orgId) ||
          (rule.projectId ?? null) !== (task.projectId ?? null)) return;
      return {
        bindingId: rule.notifyConnectorBindingId, explicitChatId: rule.notifyExternalChatId,
        header: task.scheduleId ? `【定时任务${failed ? "异常" : "汇报"}】${rule.title}` : `【文件夹监听完成】${task.title}`,
      };
    }
    return this.deps.summaryTarget(this.store.background.taskRequestId(task.id) ?? undefined, task.title);
  }

  private inspect(task: BackgroundTask, target: Target) {
    const route = inspectAutomationPush(this.deps.manager, this.store.connectors, { ...target, body: "" });
    const bindingOrgId = route.agentId && this.store.workspace.findAgent(route.agentId)?.orgId;
    if (bindingOrgId && task.orgId && bindingOrgId !== task.orgId) {
      return { ...route, hash: undefined, destination: undefined, action: "check_target" as const, reason: "通知伙伴属于其他空间，请重新选择。" };
    }
    return { ...route, hash: this.scopedHash(task, route.targetHash) };
  }

  private scopedHash(task: BackgroundTask, targetHash?: string) {
    return targetHash ? digest(JSON.stringify([
      task.orgId, task.projectId, task.automationSource?.kind, task.automationSource?.ruleId, targetHash,
    ])) : undefined;
  }

  /** A folder tool can run before a task ID exists. Capture its route at file detection. */
  captureWatcher(watcher: FolderWatcher) {
    let hash: string | undefined;
    if (watcher.notifyConnectorBindingId) {
      try {
        hash = inspectAutomationPush(this.deps.manager, this.store.connectors, {
          bindingId: watcher.notifyConnectorBindingId, explicitChatId: watcher.notifyExternalChatId, header: "", body: "",
        }).targetHash;
      } catch { /* No verifiable target, so a new one must not receive this file. */ }
    }
    return (task: BackgroundTask) => { this.started.set(task.id, { targetHash: this.scopedHash(task, hash) }); };
  }

  /** Also protect the first dispatch when a rule or account is edited while a partner works. */
  begin(task: BackgroundTask) {
    if (!task.automationSource || this.started.has(task.id)) return;
    const capture: Started = {};
    this.started.set(task.id, capture);
    try {
      const target = this.target(task);
      capture.targetHash = target && this.inspect(task, target).hash;
    } catch { /* No verifiable delivery target. */ }
    if (!task.scheduleId) return;
    try {
      capture.configKey = this.scheduleResultConfig(task, this.store.background.schedule(task.scheduleId));
    } catch { /* Incomplete configuration evidence leaves the normal task flow intact. */ }
  }

  private scheduleResultConfig(task: BackgroundTask, schedule: TaskSchedule) {
    if (!schedule.onlyNotifyOnChange || task.orgId !== schedule.orgId || task.projectId !== schedule.projectId) return;
    const entry = this.db.prepare(`SELECT r.rule_revision FROM schedule_run_results r
      JOIN task_schedules s ON s.id = r.schedule_id AND s.result_config_revision = r.rule_revision
      WHERE r.task_id = ? AND r.schedule_id = ? AND r.config_key IS NULL AND r.history_only = 0`)
      .get(task.id, schedule.id);
    return entry && scheduleEvidenceConfigKey(this.store, schedule);
  }

  private recordScheduleResult(task: BackgroundTask, schedule: TaskSchedule, before: string | undefined, body: string) {
    if (!before || !body.trim() || task.status !== "completed" || task.matterPhase !== "completed" ||
        task.error || task.scheduledAt === undefined || before !== this.scheduleResultConfig(task, schedule)) return;
    // A matching message alone cannot establish equivalence when this run produced files.
    if (task.runId && this.store.runArtifacts(task.runId).length) return;
    const resultHash = digest(body.replace(/\r\n?/g, "\n").trim());
    const previous = this.db.prepare(`SELECT r.config_key, r.result_hash, r.rule_revision, t.status, t.matter_phase
      FROM background_tasks t LEFT JOIN schedule_run_results r
        ON r.task_id = t.id AND r.run_key = COALESCE(t.run_id, '')
      WHERE t.task_kind = 'matter' AND t.schedule_id = ? AND t.scheduled_at < ?
        AND t.request_id = 'schedule:' || t.schedule_id || ':' || t.scheduled_at
        AND NOT (COALESCE(r.history_only, 0) = 1 AND r.result_hash IS NULL)
      ORDER BY t.scheduled_at DESC, t.rowid DESC LIMIT 1`).get(schedule.id, task.scheduledAt);
    const current = this.db.prepare("SELECT rule_revision FROM schedule_run_results WHERE task_id = ?").get(task.id);
    const unchanged = previous?.status === "completed" && previous.matter_phase === "completed" &&
      previous.rule_revision === current?.rule_revision && previous.config_key === before && previous.result_hash === resultHash;
    this.db.prepare(`UPDATE schedule_run_results SET run_key = ?, config_key = ?, result_hash = ?, history_only = ?
      WHERE task_id = ? AND config_key IS NULL AND history_only = 0`)
      .run(task.runId ?? "", before, resultHash, Number(unchanged), task.id);
  }

  private find(taskId: string): Row | undefined {
    return this.db.prepare("SELECT * FROM automation_deliveries WHERE task_id = ? ORDER BY id DESC LIMIT 1")
      .get(taskId) as Row | undefined;
  }

  private update(row: Row, status: Row["status"], data: Details) {
    const revision = Math.max(Date.now(), row.updated_at + 1);
    const clear = status === "accepted" || status === "unchanged";
    const result = this.db.prepare(`UPDATE automation_deliveries SET status = ?, updated_at = ?, details = ?,
      payload = CASE WHEN ? THEN NULL ELSE payload END, submitted = 0 WHERE id = ? AND status = ? AND updated_at = ?`)
      .run(status, revision, JSON.stringify(data), Number(clear), row.id, row.status, row.updated_at);
    if (!result.changes) throw new Error("发送状态已更新，请刷新后再试。");
    return { ...row, status, updated_at: revision, details: JSON.stringify(data), submitted: 0, payload: clear ? null : row.payload };
  }

  private currentRoute(row: Row): { push: AutomationPush } | { reason: string; action?: AutomationDelivery["action"] } {
    if (!row.target_hash || !row.payload) return changed;
    try {
      const task = this.store.background.task(row.task_id);
      const target = this.target(task);
      if (!target || (task.runId ?? "") !== row.run_key) return changed;
      const route = this.inspect(task, target);
      if (route.hash !== row.target_hash) return changed;
      if (route.reason) return { reason: route.reason, action: route.action };
      if (row.schedule_id && row.result_hash && this.db.prepare(`SELECT 1 FROM automation_deliveries
        WHERE schedule_id = ? AND id > ? AND target_hash = ? AND result_hash = ?
        AND status IN ('accepted','sending','unknown') LIMIT 1`)
        .get(row.schedule_id, row.id, row.target_hash, row.result_hash)) {
        return { reason: "已有更新的任务提交过相同结果，请核对原会话。" };
      }
      const { header, body } = JSON.parse(row.payload) as Pick<AutomationPush, "header" | "body">;
      return { push: { ...target, header, body } };
    } catch { return changed; }
  }

  private receipt(row: Row): AutomationDelivery {
    const route = row.status === "failed" ? this.currentRoute(row) : undefined;
    const prior = details(row);
    const canRetry = Boolean(route && "push" in route);
    return {
      taskId: row.task_id, status: row.status, updatedAt: row.updated_at, ...prior,
      ...(route && !("push" in route) && row.target_hash ? route : {}),
      ...(canRetry && !prior.attempts && !prior.manuallyConfirmed
        ? { reason: "原通知目标已恢复，可以补发原消息。", action: undefined } : {}),
      canRetry,
    };
  }

  private checkScope(taskId: string, orgId?: string) {
    const active = this.store.workspace.getActiveOrganizationId();
    const task = this.store.background.task(taskId);
    if ((orgId && orgId !== active) || (task.orgId && task.orgId !== active)) throw new Error("请先切换到任务所属空间。");
  }

  get(taskId: string, orgId?: string) {
    this.checkScope(taskId, orgId);
    const row = this.find(taskId);
    return row ? this.receipt(row) : null;
  }

  list(tasks: BackgroundTask[]) {
    const active = this.store.workspace.getActiveOrganizationId();
    const ids = tasks.filter(task => !task.orgId || task.orgId === active).map(task => task.id);
    const receipts = new Map<string, AutomationDelivery>();
    if (!ids.length) return receipts;
    const rows = this.db.prepare(`SELECT * FROM automation_deliveries WHERE id IN (
      SELECT MAX(id) FROM automation_deliveries WHERE task_id IN (${ids.map(() => "?").join(",")}) GROUP BY task_id)`)
      .all(...ids) as Row[];
    for (const row of rows) receipts.set(row.task_id, this.receipt(row));
    return receipts;
  }

  private editable(taskId: string, orgId: string | undefined, revision: unknown, status: "unknown" | "failed") {
    this.checkScope(taskId, orgId);
    const row = this.find(taskId);
    if (!row || row.status !== status || revision !== row.updated_at) throw new Error("发送状态已更新，请刷新后再试。");
    return row;
  }

  confirm(taskId: string, orgId: string | undefined, revision: unknown, received: unknown) {
    if (typeof received !== "boolean") throw new Error("请确认原会话是否收到消息。");
    const row = this.editable(taskId, orgId, revision, "unknown");
    const next = this.update(row, received ? "accepted" : "failed", {
      ...details(row), manuallyConfirmed: true, action: undefined,
      reason: received ? "已由你核实收到。" : "已由你核实未收到，可手动补发。",
    });
    if (received) this.accepted(next);
    this.deps.changed();
    return this.receipt(next);
  }

  retry(taskId: string, orgId: string | undefined, revision: unknown) {
    const row = this.editable(taskId, orgId, revision, "failed");
    const route = this.currentRoute(row);
    if (!("push" in route)) throw new Error(route.reason);
    return this.dispatch(row, route.push);
  }

  private accepted(row: Row) {
    if (!row.schedule_id || !row.result_hash || row.result_hash.startsWith("error:")) return;
    // Older acknowledgements can arrive after a newer run or a settings change.
    try {
      const task = this.store.background.task(row.task_id);
      const target = this.target(task);
      if (!target || this.inspect(task, target).hash !== row.target_hash) return;
      if (this.db.prepare(`SELECT 1 FROM automation_deliveries WHERE schedule_id = ? AND id > ?
        AND status = 'accepted' AND result_hash IS NOT NULL AND result_hash NOT LIKE 'error:%' LIMIT 1`).get(row.schedule_id, row.id)) return;
      this.store.background.recordScheduleResultFingerprint(row.schedule_id, row.result_hash, false, Date.now());
    } catch { /* Removed rules cannot consume old acknowledgements. */ }
  }

  private async dispatch(row: Row, push: AutomationPush) {
    const previous = details(row);
    const attempt = { attempts: previous.attempts + 1, destination: previous.destination };
    const pending = this.update(row, "sending", attempt);
    let submitted = false;
    let result: Awaited<ReturnType<typeof sendAutomationSummary>>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      result = await Promise.race([
        sendAutomationSummary(this.deps.manager, this.store.connectors, push, () => {
          // Last synchronous check, after authentication and immediately before plugin.send.
          const route = this.currentRoute(pending);
          if (!("push" in route)) throw new Error(route.reason);
          const marked = this.db.prepare(`UPDATE automation_deliveries SET submitted = 1
            WHERE id = ? AND status = 'sending' AND updated_at = ? AND submitted = 0`)
            .run(pending.id, pending.updated_at);
          if (!marked.changes) throw new Error("发送状态已更新。");
          submitted = true;
        }),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 45_000); timer.unref(); }),
      ]);
    } catch {
      // Never persist exception text. Transport errors can contain URLs, tokens and request bodies.
    } finally { clearTimeout(timer); }
    let next: Row;
    if (result && result.chunksSent > 0) {
      next = this.update(pending, "accepted", { ...attempt, externalMessageId: result.externalMessageId || undefined });
      this.accepted(next);
    } else if (submitted) {
      next = this.update(pending, "unknown", { ...attempt, ...uncertain });
    } else {
      next = this.update(pending, "failed", { ...attempt, reason: "上次连接或授权检查未通过，恢复后可补发。", action: "reconnect" });
    }
    this.deps.changed();
    return this.receipt(next);
  }

  private sendPending(row: Row) {
    const route = this.currentRoute(row);
    if (!("push" in route)) return false;
    void this.dispatch(row, route.push).catch(() => { /* recovered on restart */ });
    return true;
  }

  /** On identical input, replay only an unsubmitted delivery. A human reconciliation is always explicit. */
  skipped(task: BackgroundTask, toolHash: string, retry: boolean) {
    this.started.delete(task.id);
    try {
      this.db.prepare(`UPDATE schedule_run_results SET run_key = ?, history_only = 1
        WHERE task_id = ? AND config_key IS NULL AND history_only = 0`).run(task.runId ?? "", task.id);
    } catch { /* Local visibility metadata must never block retrying the original receipt. */ }
    if (!task.scheduleId || !retry) return;
    const previous = this.db.prepare(`SELECT * FROM automation_deliveries
      WHERE schedule_id = ? AND tool_hash = ? ORDER BY id DESC LIMIT 1`).get(task.scheduleId, toolHash) as Row | undefined;
    if (previous?.status === "unknown") return "本次没有变化。上次推送结果待核实，未重复发送。";
    if (previous?.status === "failed") {
      if (!details(previous).manuallyConfirmed && this.sendPending(previous))
        return "本次没有变化，已尝试补发上次未发出的结果，进度可在原任务查看。";
      return "本次没有变化。上次结果未发出，可在原任务查看原因。";
    }
  }

  finished(taskId: string, status: RunStatus, finalText: string, output?: { hash: string; updatedAt: number }) {
    const capture = this.started.get(taskId);
    const original = capture?.targetHash;
    this.started.delete(taskId);
    const task = this.store.background.task(taskId);
    if (status !== "completed" && !(task.scheduleId && status === "failed")) return;
    const schedule = task.scheduleId ? this.store.background.schedule(task.scheduleId) : undefined;
    const target = this.target(task, status === "failed");
    const route = target ? this.inspect(task, target) : undefined;
    const moved = Boolean(capture && original !== route?.hash);
    const body = status === "failed" ? task.error || finalText || "执行失败，请在 Keyline 工作台查看详情。" : finalText;
    const resultHash = schedule ? (status === "failed" ? "error:" : "") + digest(body.replace(/\s+/g, " ").trim()).slice(0, 24) : null;
    const recordLocalResult = () => {
      if (schedule && status === "completed") {
        try { this.recordScheduleResult(task, schedule, capture?.configKey, body); }
        catch { /* Missing history evidence cannot interrupt dispatch or task completion. */ }
      }
    };
    const isAutomatic = task.scheduledAt !== undefined && schedule &&
      this.store.background.getTaskRequestId(task.id) === `schedule:${schedule.id}:${task.scheduledAt}`;
    const consumeOutput = () => {
      if (schedule && output && status === "completed" && !moved && schedule.updatedAt === output.updatedAt)
        this.store.background.recordScheduleToolOutputHash(schedule.id, output.hash, false, Date.now());
    };
    if (!target || !route) {
      recordLocalResult();
      consumeOutput();
      if (schedule && resultHash && status === "completed" && !moved) {
        const skipped = Boolean(schedule.onlyNotifyOnChange && resultHash === schedule.lastResultHash);
        this.store.background.recordScheduleResultFingerprint(schedule.id, resultHash, skipped, Date.now());
        if (skipped && !isAutomatic) this.store.workspace.dismissInboxItem(`inbox:matter:${task.id}`);
      }
      return;
    }

    const hash = moved ? original : route.hash;
    const same = resultHash && schedule && hash && !moved ?
      this.db.prepare(`SELECT * FROM automation_deliveries WHERE schedule_id = ? AND target_hash = ?
        AND result_hash = ? AND status IN ('sending','accepted','unknown','failed') ORDER BY id DESC LIMIT 1`)
        .get(schedule.id, hash, resultHash) as Row | undefined : undefined;
    const alreadyAccepted = same?.status === "accepted" && schedule?.onlyNotifyOnChange && schedule.lastResultHash === resultHash;
    const pending = same?.status === "unknown" || same?.status === "sending" ||
      (same?.status === "failed" && details(same).manuallyConfirmed);
    const skipped = alreadyAccepted || pending;
    const issue = moved ? changed : route;
    const data: Details = {
      attempts: 0, destination: moved ? undefined : route.destination,
      reason: pending ? "相同结果已提交，请先核实上次发送情况。" : alreadyAccepted ? "结果未变化，已跳过推送。" : issue.reason,
      action: skipped ? undefined : issue.action,
    };
    const payload = !skipped && hash && !moved ? JSON.stringify({ header: target.header, body: body.trim().slice(0, 3600) }) : null;
    const row = this.db.prepare(`INSERT INTO automation_deliveries
      (task_id,run_key,schedule_id,target_hash,result_hash,tool_hash,payload,status,updated_at,details)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id,run_key) DO NOTHING RETURNING *`)
      .get(task.id, task.runId ?? "", schedule?.id ?? null, hash ?? null, resultHash, output?.hash ?? null,
        payload, skipped ? "unchanged" : "failed", Date.now(), JSON.stringify(data)) as Row | undefined;
    if (!row) return;
    recordLocalResult();
    // A completed analysis can be reused only after its delivery has a durable address and body.
    if (hash) consumeOutput();
    if (alreadyAccepted && schedule && resultHash) {
      this.store.background.recordScheduleResultFingerprint(schedule.id, resultHash, true, Date.now());
      if (!isAutomatic) this.store.workspace.dismissInboxItem(`inbox:matter:${task.id}`);
    } else if (!skipped && !issue.reason) this.sendPending(row);
  }
}
