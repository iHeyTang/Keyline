import { analyzeAutomationOptimizationInsights, type ScheduleObservation } from "./automation-insights.ts";
import { evaluateTwoStageGate } from "./automation-pipeline.ts";
import { day, opaque } from "./proactive-policy.ts";
import type { AutomationDeliveries } from "./automation-deliveries.ts";
import type { BackgroundTask, RunStatus, TaskSchedule } from "./protocol.ts";
import type { AgentStore } from "./store.ts";

interface Evidence {
  taskId: string;
  at: number;
  config: string;
  run: string;
  result: string;
  tool?: string;
  empty?: boolean;
}

type DeliveryReader = Pick<AutomationDeliveries, "list">;
type Capture = Pick<Evidence, "config" | "empty"> & { key: string; orgId: string; scheduleId: string };
const started = new WeakMap<AgentStore, Map<string, Capture>>();
const limit = 30;
const localize = (en: boolean) => (zh: string, english: string) => en ? english : zh;

export interface ScheduleSimulation {
  sampleCount: number;
  note: string;
  rows: {
    taskId: string;
    at: number;
    effect: "unchanged" | "less_notify" | "less_analysis" | "possible_miss" | "unknown";
    reason: string;
  }[];
  fewerNotifications?: number;
  fewerAnalyses?: number;
  possibleMisses?: number;
}

function scope(account: string, schedule: TaskSchedule) {
  return "local_schedule_samples." + opaque(account, schedule.orgId, schedule.id, schedule.createdAt);
}

// Exclude the mutable run cursor, last result hashes and updatedAt, which also
// change after a regular successful dispatch or delivery acknowledgement.
function definition(s: TaskSchedule) {
  return [s.id, s.orgId, s.createdAt, s.projectId, s.title, s.text, s.channelId,
    s.workflowMode, s.requireApprovalOnWrite, s.playbookId, s.useSavedPrompt, s.variableValues,
    s.toolId, s.toolInputJson, s.notifyConnectorBindingId, s.notifyExternalChatId, s.packRuleId, s.setupRequired];
}

export function scheduleEvidenceConfigKey(store: AgentStore, s: TaskSchedule) {
  const ws = store.workspace;
  const playbook = s.playbookId && !s.useSavedPrompt ? ws.findQuickActionByActionId(s.playbookId) : undefined;
  const tool = s.toolId ? ws.findTool(s.toolId) : undefined;
  const agentId = (s.channelId ? ws.getChannel(s.channelId).primaryAgentId : undefined) ?? ws.findPrimaryPartner(s.orgId)?.id;
  const agent = agentId ? ws.findAgent(agentId) : undefined;
  const binding = s.notifyConnectorBindingId ? store.connectors.getBinding(s.notifyConnectorBindingId) : undefined;
  const endpoint = s.notifyConnectorBindingId ? store.connectors.getEndpoint(binding?.endpointId ?? s.notifyConnectorBindingId) : undefined;
  return opaque(definition(s), s.startsAt, s.timeZone, s.cadence, s.enabled, s.toolGateMode, !!s.onlyNotifyOnChange,
    playbook?.updatedAt, agentId, agent?.systemPrompt, agent?.runtimeProviderId, agent?.runtimeOverride, agent?.archived,
    tool?.createdAt, tool?.version, tool?.inputSchema, tool?.enabled,
    binding?.id, binding?.updatedAt, endpoint?.createdAt, endpoint?.externalAppId, endpoint?.externalActorId,
    endpoint?.config.ownerDmChatId, endpoint?.config.ownerOpenIds, endpoint?.config.ownerCanonicalIds,
    endpoint?.config.userOAuthGrantId, endpoint?.config.webhookUrl, endpoint?.config.robotCode);
}

function read(store: AgentStore, key: string) {
  const items = store.workspace.getWorkspaceSettingJson<Evidence[]>(key);
  const earliest = Date.now() - 60 * day;
  return Array.isArray(items) ? items.filter(e => e && typeof e.taskId === "string" && Number.isFinite(e.at)
    && e.at >= earliest && typeof e.config === "string" && typeof e.run === "string" && typeof e.result === "string")
    .slice(0, limit) : [];
}

/** The capture is disposable. Never block a scheduled run or delivery to collect metrics. */
export function beginScheduleEvidence(store: AgentStore, account: string, task: BackgroundTask, schedule: TaskSchedule) {
  try {
    const { orgId } = schedule;
    if (!orgId || task.scheduleId !== schedule.id || task.orgId !== orgId || task.projectId !== schedule.projectId
        || !store.proactive.canHint(account, orgId, undefined)) return;
    const inflight = started.get(store) ?? new Map<string, Capture>();
    inflight.set(task.id, { key: scope(account, schedule), orgId, scheduleId: schedule.id, config: scheduleEvidenceConfigKey(store, schedule) });
    if (inflight.size > 128) inflight.delete(inflight.keys().next().value!);
    started.set(store, inflight);
  } catch { /* The corresponding run cannot be replayed. */ }
}

export function noteScheduleTool(store: AgentStore, taskId: string, toolOutputText: string, rawOutput: unknown) {
  try {
    const capture = started.get(store)?.get(taskId);
    if (capture) {
      capture.empty = !evaluateTwoStageGate({ mode: "on_non_empty", toolOutputText, rawOutput }).shouldWakeAgent;
    }
  } catch { /* Do not try to infer empty outputs from the digest. */ }
}

export function finishScheduleEvidence(
  store: AgentStore, account: string, taskId: string, status: RunStatus, finalText: string, toolHash?: string,
) {
  const capture = started.get(store)?.get(taskId);
  if (!capture) return;
  started.get(store)?.delete(taskId);
  try {
    if (status !== "completed" || !finalText.trim() || !store.proactive.canHint(account, capture.orgId, undefined)) return;
    const current = store.background.schedule(capture.scheduleId);
    const { key, config, empty } = capture;
    if (key !== scope(account, current)) return;
    const task = store.background.task(taskId);
    if (task.orgId !== capture.orgId || task.scheduleId !== current.id || task.status !== "completed") return;
    // Match the whitespace normalization used by AutomationDeliveries.finished.
    // Never retain prompts, outputs, parameter values, chat addresses or headers.
    const entry: Evidence = {
      taskId, at: task.scheduledAt ?? task.createdAt, config, run: opaque(task.runId),
      result: opaque(key, finalText.replace(/\s+/g, " ").trim()),
      ...(toolHash && typeof empty === "boolean" ? { tool: opaque(key, toolHash), empty } : {}),
    };
    const items = read(store, key).filter(item => item.taskId !== taskId);
    store.workspace.setWorkspaceSettingJson(key, [entry, ...items].slice(0, limit));
  } catch { /* Missing local history must not fail a completed task. */ }
}

/** Old tasks have no capture. A known, different source must never receive the old correction. */
export function scheduleEvidenceMatches(store: AgentStore, account: string, current: TaskSchedule, rootTaskId: string) {
  const item = read(store, scope(account, current)).find(entry => entry.taskId === rootTaskId);
  if (!item) return true;
  try { return item.config === scheduleEvidenceConfigKey(store, current); }
  catch { return false; }
}

function recent(store: AgentStore, account: string, deliveries: DeliveryReader, schedule: TaskSchedule): Evidence[] {
  const { orgId, id } = schedule;
  if (!orgId || !store.proactive.canHint(account, orgId, undefined)) return [];
  const items = read(store, scope(account, schedule));
  if (!items.length) return [];
  let config: string;
  try { config = scheduleEvidenceConfigKey(store, schedule); }
  catch { return []; } // A deleted channel or dependency should not hide other schedules.

  const tasks = store.background.scheduleHistory(id, limit);
  const receipts = schedule.notifyConnectorBindingId ? deliveries.list(tasks) : undefined;
  const samples: Evidence[] = [];
  // Never bridge a failed run, a manually forced check, a changed rule, a missing
  // capture or an unconfirmed push. Such a gap could have changed the baseline.
  for (const task of tasks) {
    const item = items.find(entry => entry.taskId === task.id);
    if (!item || item.config !== config || item.run !== opaque(task.runId) || !item.result ||
        task.orgId !== orgId || task.projectId !== schedule.projectId || task.status !== "completed" ||
        task.matterPhase !== "completed" || task.error || task.scheduledAt !== item.at ||
        store.background.getTaskRequestId(task.id) !== `schedule:${id}:${item.at}` ||
        (receipts && receipts.get(task.id)?.status !== "accepted")) break;
    samples.push(item);
  }
  return samples.reverse();
}

function replay(samples: Evidence[], gate: boolean, notify: boolean, en = false): ScheduleSimulation {
  const tr = localize(en);
  const result: ScheduleSimulation = { sampleCount: samples.length, rows: [],
    note: tr("仅回看当前配置下连续成功的自动检查，实际运行结果可能不同。",
      "Only consecutive successful checks with these settings are compared. Future results can differ.") };
  if (samples.length < 3) return { ...result, note: tr("至少需要 3 次可核对的连续自动检查。手动运行、失败或缺少回执的记录不参与比较。",
    "At least 3 consecutive verified automatic checks are needed. Manual runs, failures and missing receipts interrupt the comparison.") };
  if (gate && samples.some(s => !s.tool || typeof s.empty !== "boolean")) {
    return { ...result, note: tr("缺少可核对的工具结果，无法判断哪些分析会被跳过。", "Missing tool results prevent a reliable analysis comparison.") };
  }
  let lastRetained: string | undefined;
  let fewerAnalyses = 0, fewerNotifications = 0, possibleMisses = 0;
  for (const [i, item] of samples.entries()) {
    const row = { taskId: item.taskId, at: item.at };
    const previous = samples[i - 1];
    if (gate && (item.empty || (previous && item.tool === previous.tool))) {
      if (item.result !== lastRetained) {
        possibleMisses++;
        result.rows.push({ ...row, effect: "possible_miss", reason: item.empty
          ? tr("工具返回空结果，但当时有分析结论。请检查跳过是否合适。",
            "The tool returned no data, but the partner produced a result. Check before skipping.")
          : tr("工具结果相同，伙伴结论却变了。跳过分析可能遗漏信息。",
            "The tool returned unchanged data but the analysis changed. Skipping could miss information.") });
      } else {
        result.rows.push({ ...row, effect: "less_analysis", reason: item.empty
          ? tr("工具返回空结果，当时的分析结论也没有变化。", "The tool returned no data and the analysis was unchanged.")
          : tr("工具结果与上次相同，可以少一次分析。", "Tool output was unchanged. One less analysis.") });
      }
      fewerAnalyses++;
      continue;
    }
    if (notify && item.result === lastRetained) {
      fewerNotifications++;
      result.rows.push({ ...row, effect: "less_notify", reason: tr("处理结果相同，仍检查和处理，无需重复提醒。",
        "Same result. Checks and processing continue without another notification.") });
    } else {
      result.rows.push({ ...row, effect: "unchanged", reason: !i ? tr("首条记录，作为比较基准。",
        "First result used as a baseline.") : tr("按原方式处理。", "No change.") });
    }
    lastRetained = item.result;
  }
  return { ...result, ...(gate ? { fewerAnalyses, possibleMisses } : {}), ...(notify ? { fewerNotifications } : {}) };
}

export function simulateSchedule(
  store: AgentStore, account: string, deliveries: DeliveryReader, current: TaskSchedule, candidate: TaskSchedule, locale?: unknown,
): ScheduleSimulation {
  const en = locale === "en-US";
  const tr = localize(en);
  const none = (note: string): ScheduleSimulation => ({ sampleCount: 0, rows: [], note });
  if (candidate.id !== current.id || candidate.orgId !== current.orgId || !current.orgId ||
      store.workspace.getActiveOrganizationId() !== current.orgId) return none(tr("请重新打开原规则。", "Reopen the original schedule."));
  if (!store.proactive.canHint(account, current.orgId, undefined)) return none(tr("主动建议已关闭，未使用运行记录。",
    "Suggestions are off. No history was used."));
  if (!candidate.enabled) return none(tr("规则将处于暂停状态。不会补跑或重新发送历史结果。",
    "The schedule will be paused. No previous results will be rerun or resent."));
  if (!current.enabled) return none(tr("启用后按当前时间表检查，不补跑历史任务。",
    "When enabled, checks resume on schedule without running missed tasks."));
  if (opaque(definition(current)) !== opaque(definition(candidate))) {
    return none(tr("处理内容、来源或目标改变后，过去的结果不能用于推算。未执行工具或发送消息。",
      "Changed instructions, sources or destinations prevent a reliable comparison. No tools ran and no messages were sent."));
  }
  const samples = recent(store, account, deliveries, current);
  const gate = !!current.toolId && current.toolGateMode !== "on_change" && candidate.toolGateMode === "on_change";
  const notify = !current.onlyNotifyOnChange && !!candidate.onlyNotifyOnChange;
  if (current.timeZone !== candidate.timeZone || current.startsAt !== candidate.startsAt || current.cadence !== candidate.cadence) {
    if (current.timeZone !== candidate.timeZone || candidate.cadence !== "weekdays" || current.cadence !== "daily" || samples.length < 3)
      return none(tr("执行时间改变后无法重建当时的数据。请核对下次执行时间。", "There is no historical data for the new time. Check the next scheduled run."));
    const weekday = new Intl.DateTimeFormat("en-US", { timeZone: candidate.timeZone, weekday: "short" });
    const rows: ScheduleSimulation["rows"] = samples.map(({taskId, at}) => {
      const weekend = ["Sat", "Sun"].includes(weekday.format(at));
      return weekend ? { taskId, at, effect: "possible_miss", reason: tr("这次检查在周末，改为工作日后不再执行。",
        "A weekday schedule would skip this weekend check.") }
        : { taskId, at, effect: "unknown", reason: tr("仍在工作日检查，无法推算改时后的数据。",
          "Checks continue on weekdays. The result at a new time is unknown.") };
    });
    return { sampleCount: samples.length, rows, possibleMisses: rows.filter(r => r.effect === "possible_miss").length,
      note: tr("按规则所在时区回看已检查的日期，仅核对会跳过的周末。", "Only checks that fall on a weekend in the schedule’s time zone are flagged.") };
  }
  if ((!gate && current.toolGateMode !== candidate.toolGateMode) || (current.onlyNotifyOnChange && !candidate.onlyNotifyOnChange))
    return none(tr("过去跳过的处理无法重建，请核对新的检查和通知方式。", "Skipped steps cannot be reconstructed. Check the new settings."));
  if (gate && !current.text.trim() && (!current.playbookId || current.useSavedPrompt)) return none(tr("这条规则只运行工具，没有伙伴分析可供比较。",
    "This tool-only schedule has no partner analysis to compare."));
  if (!gate && !notify) return none(tr("没有可用历史结果验证的变化。", "No changes can be simulated from past results."));
  return replay(samples, gate, notify, en);
}

export function scheduleInsights(store: AgentStore, account: string, deliveries: DeliveryReader, locale?: unknown) {
  const orgId = store.workspace.getActiveOrganizationId();
  if (!orgId || !store.proactive.canHint(account, orgId, undefined)) return [];
  // Legacy personal schedules have no org ID. Limit them to static, non-editing
  // hints and only when there is a single possible workspace.
  const single = store.workspace.listOrganizations(true).length === 1;
  const schedules = store.listTaskSchedules().filter(s => {
    if (s.orgId !== orgId && (s.orgId || !single)) return false;
    if (!s.projectId) return true;
    const project = store.workspace.findProject(s.projectId);
    return project && !project.archived && project.orgId === orgId;
  });
  const observations = new Map<string, ScheduleObservation>();
  for (const s of schedules) {
    if (!s.enabled || s.setupRequired?.length || s.cadence === "once") continue;
    const samples = recent(store, account, deliveries, s);
    if (!samples.length) continue;
    const notifications = !s.onlyNotifyOnChange ? replay(samples, false, true) : undefined;
    const analysis = s.toolId && (s.text.trim() || (s.playbookId && !s.useSavedPrompt)) && (s.toolGateMode ?? "always") === "always"
      ? replay(samples, true, false) : undefined;
    observations.set(s.id, {
      sampleCount: samples.length, duplicateNotifications: notifications?.fewerNotifications,
      duplicateAnalyses: analysis?.fewerAnalyses, possibleMisses: analysis?.possibleMisses,
    });
  }
  return analyzeAutomationOptimizationInsights({ schedules, observations, locale });
}
