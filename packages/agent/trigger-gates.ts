import type { AgentStore } from "./store.ts";
import type { FolderWatcher, ToolRegistryRecord } from "./protocol.ts";
import { isWatcherKit, trustedKit } from "./trigger-watcher-kits.ts";
import { opaque } from "./proactive-policy.ts";
import { type TriggerRule, type triggerDecisions } from "./trigger-evidence.ts";
import { evaluateTwoStageGate } from "./automation-pipeline.ts";

export function gateAuthority(store:AgentStore,rule:FolderWatcher,tool:ToolRegistryRecord) {
  const agent=rule.targetAgentId ? store.workspace.findAgent(rule.targetAgentId)
    : store.workspace.findSecretaryAgent(rule.orgId);
  return opaque(tool.id,tool.version,tool.createdAt,tool.inputSchema,tool.permissions,tool.sourceRef,
    agent?.id,agent?.systemPrompt,agent?.runtimeProviderId,agent?.runtimeOverride,agent?.archived,
    rule.playbookId && store.workspace.findQuickActionByActionId(rule.playbookId)?.updatedAt);
}

export type GateObservation = {
  gateConfig:string;
  empty:boolean;
  skip?: "unchanged"|"empty";
};

export function observeGate(store:AgentStore,rule:FolderWatcher,tool:ToolRegistryRecord,
  account:string,toolOutputText:string,rawOutput:unknown,previousHash?:string) {
  const mode=rule.toolGateMode ?? "always";
  const result=evaluateTwoStageGate({mode:mode==="always"?"on_non_empty":mode,toolOutputText,rawOutput,previousHash});
  const wake=mode==="always" || result.shouldWakeAgent;
  // Existing on-change rules need their operational baseline even with advice off.
  if (mode==="always" && !store.proactive.canHint(account,rule.orgId,undefined)) return {wake};
  const empty=mode==="on_change" ? !evaluateTwoStageGate({mode:"on_non_empty",toolOutputText,rawOutput}).shouldWakeAgent
    : !result.shouldWakeAgent;
  const observation:GateObservation={gateConfig:gateAuthority(store,rule,tool),empty,
    skip:wake ? undefined : empty?"empty":"unchanged"};
  return {wake,hash:result.hash,observation};
}

const excluded=/逐条|每次都|每[笔份条]|独立处理|每日发送|即使|审批|催办|提醒|付款|告警|审计|回写|发给|推送|联网|实时|趋势预测|行情|节假日|限时|倒计时|风险评估|合同|诊断|天气|\{\{\s*(?:date|time|datetime)\s*\}\}|\b(?:always|each|send|alert|payment|approval|urgent|audit|reminder|forecast|deadline|today|external)\b/i;
const failed=/^(?:抱歉|请先|失败|错误|无法|暂时无法|未能|未完成|等待授权|需要你|sorry|error|failed|unable|cannot)/i;

export function gateCandidate(store:AgentStore,rule:TriggerRule,decisions:ReturnType<typeof triggerDecisions>,en:boolean) {
  if ("source" in rule || !rule.toolId || rule.notifyConnectorBindingId || rule.playbookId ||
      !rule.promptTemplate.trim() || (rule.toolGateMode??"always")!=="always" ||
      excluded.test(rule.title+"\n"+rule.promptTemplate)) return;
  const tool=store.workspace.findTool(rule.toolId);
  if (!tool?.enabled || tool.uiKind==="webview" || tool.lastError ||
      (tool.permissions.some(p=>!["fs:read","file:read","filesystem:read","storage:read"].includes(p)) &&
        !(isWatcherKit(tool.slug) && trustedKit(tool,tool.slug,rule)))) return;
  const latest=decisions[0];
  if (!latest?.object) return;
  const config=gateAuthority(store,rule,tool);
  const series=decisions.filter(row=>row.object===latest.object).slice(0,10);
  const ids:string[]=[], notes=new Map<string,string>();
  let repeated=0, blanks=0, last:string|undefined, lastConclusion:string|undefined;
  for (const d of series) {
    if (!d.taskId || !d.result || d.outcome!=="dispatched" || d.gate?.gateConfig!==config || ids.includes(d.taskId)) break;
    const request=store.background.getTaskRequestId(d.taskId);
    const t=request ? store.findBackgroundRequest(request) : undefined;
    const text=(t?.result?.text || "").trim();
    if (!t || t.id!==d.taskId || t.previousAttempts?.length || !text || failed.test(text) || t.status!=="completed" || t.error || t.matterPhase!=="completed" ||
        t.projectId!==rule.projectId || (rule.targetAgentId && (t.ownerAgentId??t.assigneeAgentId)!==rule.targetAgentId) ||
        store.workspace.listApprovals({rootTaskId:t.id,limit:1}).length ||
        store.stagedActions.list({matterId:t.id,limit:1}).length ||
        store.workspace.listMail({rootTaskId:t.id,limit:24}).some(m=>m.kind==="boss_instruction" && m.metadata?.followupTaskId)) break;
    const conclusion=opaque(text);
    // A single different conclusion on an equivalent check vetoes the offer.
    const key=d.gate.empty?"empty":d.result;
    if (notes.has(key) && notes.get(key)!==conclusion) return;
    notes.set(key,conclusion);
    if (d.gate.empty) blanks++;
    if (last===key && !d.gate.empty) repeated++;
    if (last==="empty" && conclusion!==lastConclusion) return;
    ids.push(d.taskId);
    last=key;lastConclusion=conclusion;
  }
  if (ids.length<5 || (repeated<3 && blanks<3) || (blanks>0 && notes.size>1)) return;
  const onChange=repeated>=3;
  const reason=onChange
    ? en ? "In "+ids.length+" checks of the same file, "+repeated+" repeated both the tool result and the partner’s conclusion. Ask the partner only on changes?"
      : "同一文件最近 "+ids.length+" 次检查中，有 "+repeated+" 次工具结果和伙伴结论都与上次相同。以后有变化时再请伙伴分析？"
    : en ? "The last "+blanks+" checks produced no matches and identical conclusions. Ask the partner only when there is a match?"
      : "最近 "+blanks+" 次工具都未命中，伙伴结论也相同。以后有有效结果时再请伙伴分析？";
  return {type:"gate" as const,reason,key:"participation",at:latest.at,taskIds:ids,
    patch:{toolGateMode:onChange?"on_change" as const:"on_non_empty" as const}};
}
