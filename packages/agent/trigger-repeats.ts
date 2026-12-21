import { scrubDiagnosticText } from "./diagnostics-updater.ts";
import { day, opaque } from "./proactive-policy.ts";
import type { SignalFlowRule } from "./protocol.ts";
import type { AgentStore } from "./store.ts";
import { sourceKey, triggerConfigKey, type triggerDecisions, type TriggerRule } from "./trigger-evidence.ts";
import type { TriggerPatch } from "./trigger-intent.ts";

type Decisions = ReturnType<typeof triggerDecisions>;

// A stable object is necessary but insufficient. Repeated identical events can
// be intentional in an audit log, a payment workflow or a periodic reminder.
const independent = /逐(?:条|笔|个|次|单)|每(?:次|条|笔|个事件|次命中|次更新)|每一(?:次|条|笔)|分别|单独|独立|各自|分开|一事一|另(?:起|开)|另建|新(?:建|开)(?:一个)?任务|(?:不|别)(?:要|可|能|用|再)?(?:去重|合并|续接|跳过)|即使.*(?:相同|不变)|审计|留痕|告警|报警|预警|紧急|审批|催办|提醒|付款|支付|转账|退款|回写|写回|自动(?:发送|回复|提交)|\b(?:each|every|always|independent|individually|separately|separate|audit|urgent|alerts?|payments?|refunds?|reminders?|approvals?)\b/i;
const sensitive = /密码|验证码|密钥|口令|\b(?:password|authorization|credential|secret|bearer|api[_ -]?key|access[_ -]?token)\b/i;

export function canSuggestGrouping(store: AgentStore, rule: SignalFlowRule) {
  const { governor, target, filter, effectPolicy } = rule;
  if (!rule.orgId || !rule.enabled || rule.orgId !== store.workspace.getActiveOrganizationId()
    || rule.lastError || rule.consecutiveErrors || rule.id.startsWith("flow:plugin:")
    || filter.packBinding?.pending || filter.aiTriageEnabled || filter.filterToolId
    || !["always", "on_change_new"].includes(governor.dedupMode) || governor.batchWindowSec
    || (target.kind !== "create_matter" && target.kind !== "wake_or_create_matter")
    || target.projectRouteRules?.length || target.playbookId
    || (target.autonomyLevel && target.autonomyLevel !== "L1_readonly")
    || (target.safetyMode && target.safetyMode !== "readonly")
    || effectPolicy.defaultWriteMode !== "stage_for_review" || effectPolicy.stagedActionTemplates?.length
    || effectPolicy.autoApproveActions?.length || store.signalFlows.deliveryEntry("rule", rule.id)) return false;
  const instruction = [rule.title, rule.description, target.titleTemplate, target.promptTemplate,
    target.kind === "wake_or_create_matter" ? target.wakeInstructionTemplate : undefined].join("\n");
  return !independent.test(instruction) && !sensitive.test(instruction) && scrubDiagnosticText(instruction) === instruction;
}

export function successfulGroupingRoots(store: AgentStore, rule: SignalFlowRule, ids: string[]) {
  const target = rule.target;
  if (target.kind !== "create_matter" && target.kind !== "wake_or_create_matter") return false;
  // An ignore, rebind, deletion or newer unseen delivery invalidates the series.
  const entity = store.signalFlows.findEntityByLinkedTarget("matter", ids[0]);
  if (!entity || entity.flowId !== rule.id || entity.sourceId !== rule.id
    || (entity.status !== "active" && entity.status !== "completed")) return false;
  let owner = target.ownerAgentId;
  for (const id of ids) {
    const task = store.background.findTask(id);
    if (!task || task.taskKind !== "matter" || task.orgId !== rule.orgId
      || task.projectId !== (target.projectId ?? rule.projectId)
      || task.automationSource?.kind !== "signal_flow" || task.automationSource.ruleId !== rule.id
      || task.status !== "completed" || task.matterPhase !== "completed" || task.error
      || (task.disposition !== "closed" && task.disposition !== "needs_action")
      || store.hasActiveMatterWork(id) || store.workspace.listApprovals({rootTaskId:id, limit:1}).length
      || store.stagedActions.list({matterId:id, limit:1}).length) return false;
    const current = task.ownerAgentId ?? task.assigneeAgentId;
    owner ??= current;
    if (!current || current !== owner) return false;
    const result = task.result?.text || task.bossSummary;
    if (!result?.trim() || /^(?:抱歉[，, ]*)?(?:操作失败|任务失败|执行失败|请求失败|无法完成|需要你先|请先授权|等待授权|execution failed)/i.test(result.trim())) return false;
    // A later local request for independent handling vetoes the suggestion.
    // A truncated conversation is insufficient to infer that no such request exists.
    const mail = store.workspace.listMail({rootTaskId:id, limit:24});
    if (mail.length >= 24 || mail.some(m => m.kind === "boss_instruction" && !m.fromAgentId
      && m.metadata?.followupTaskId && independent.test(m.body))) return false;
    const label = task.title;
    if (independent.test(label) || sensitive.test(label) || scrubDiagnosticText(label) !== label) return false;
  }
  return entity;
}

/** The three newest independent dispatches of a single object must form two
 * verifiable links. A changed fingerprint alone says nothing about whether an
 * earlier task was open at the time. Old receipts don't get that assumption. */
export function repeatCandidate(store: AgentStore, rule: TriggerRule, decisions: Decisions, now: number, en: boolean) {
  if (!("source" in rule) || !canSuggestGrouping(store, rule)) return;
  const config = triggerConfigKey(rule), source = sourceKey(rule);
  const groups = new Map<string, Decisions>();
  for (const d of decisions) {
    if (d.config !== config || d.source !== source || d.at < now - 30 * day || d.at > now
      || !d.object || d.count || d.outcome !== "dispatched") continue;
    let group = groups.get(d.object);
    if (!group) groups.set(d.object, group = []);
    if (group.length < 3) group.push(d);
  }
  const unchanged = rule.governor.dedupMode === "always";
  for (const [object, group] of groups) {
    if (group.length !== 3 || group.some(d => !d.stableEntity || !d.taskId || !d.inputs?.[0])) continue;
    const ids = group.map(d => d.taskId!);
    if (new Set(ids).size !== 3) continue;
    if (!group.slice(0,2).every((d,i) => {
      const prior = group[i+1];
      if (d.priorTaskId !== prior.taskId || d.at < prior.at) return false;
      const same = d.inputs![0] === prior.inputs![0];
      return unchanged ? same : !same && d.priorOpen === true;
    })) continue;
    const latest = successfulGroupingRoots(store, rule, ids);
    if (!latest || opaque(latest.entityKey) !== object || opaque(latest.lastFingerprint) !== group[0].inputs![0]) continue;
    const patch: TriggerPatch = {dedupMode: unchanged ? "on_change_new" : "on_change_update_linked"};
    const reason = unchanged
      ? en ? "The same record created three tasks with unchanged data. Create a task only when the data changes?"
        : "同一条记录内容没变，却创建了 3 个任务。可以只在内容变化时新建。"
      : en ? "Two updates created separate tasks while the previous task was still open. Continue the open task instead?"
        : "同一条记录有两次更新时，原任务还没结束。可以把更新追加到未完成的任务。";
    return {type:unchanged ? "unchanged" as const : "continue" as const, patch, reason,
      at:group[0].at, taskIds:ids, key:"dedup"};
  }
}
