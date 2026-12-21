import type { DatabaseSync } from "node:sqlite";
import type { AgentStore } from "./store.ts";
import type { ConnectorManager } from "./connectors/connector-manager.ts";
import { day, opaque } from "./proactive-policy.ts";
import { digest, sourceKey, triggerConfigKey, triggerDecisions, triggerKey } from "./trigger-evidence.ts";
import { handleTriggerRevision, type TriggerPlan } from "./trigger-revisions.ts";
import { batchCandidate } from "./trigger-batches.ts";
import { gateCandidate } from "./trigger-gates.ts";
import { handoffCandidate } from "./trigger-handoffs.ts";
import { toolCandidate, type TriggerTool } from "./trigger-tools.ts";
import { correctionCandidate } from "./trigger-corrections.ts";
import { repeatCandidate } from "./trigger-repeats.ts";
import { ignoreCandidate } from "./trigger-ignores.ts";
import type { TriggerPatch } from "./trigger-intent.ts";

export type InsightRef = {orgId:string; kind:"watcher" | "signal_flow"; id:string; taskId?:string};
export type TriggerInsight = {
  ticket:string;
  mode:"smart"|"prepare";
  type:"correction"|"ignore"|"unchanged"|"continue"|"gate"|"batch"|"handoff"|"tool";
  tool?:TriggerTool;
  title:string;
  reason:string;
  basis?:string;
  evidence:{taskId:string;title:string;at:number}[];
  plan:TriggerPlan;
};
type Candidate = Pick<TriggerInsight,"type"|"reason"|"tool"|"basis"> & {
  key:string; at:number; taskIds:string[]; patch:TriggerPatch;
};

// Only the foreground workspace can ask for one particular rule. No external
// reads, model calls, directory scans or dry-runs are needed to make an offer.
export function triggerInsight(store:AgentStore, db:DatabaseSync, account:string, ref:InsightRef,
  now:number, en:boolean, after:number, manager?:ConnectorManager) {
  const {orgId,kind,id,taskId}=ref;
  if (typeof id!=="string" || !id || orgId!==store.workspace.getActiveOrganizationId()) return;
  const rule=kind==="watcher" ? store.background.watcher(id) : kind==="signal_flow" ? store.signalFlows.getFlow(id) : undefined;
  if (!rule?.enabled || rule.orgId!==orgId) return;
  if ("source" in rule) {
    const t=rule.target;
    if ((t.kind!=="create_matter" && t.kind!=="wake_or_create_matter") || t.projectRouteRules?.length ||
        rule.filter.packBinding?.pending || rule.effectPolicy.stagedActionTemplates?.length ||
        rule.governor.batchWindowSec || rule.id.startsWith("flow:plugin:") ||
        store.signalFlows.deliveryEntry("rule",id) || rule.consecutiveErrors) return;
    store.signalFlows.assertCanRevise(id);
  }
  const config=triggerConfigKey(rule),source=sourceKey(rule),target=triggerKey(account,rule);
  const boundary=store.workspace.getWorkspaceSettingJson<{since:number;restoredAt?:number}>("local_trigger_boundary."+target);
  if (boundary?.restoredAt && now-boundary.restoredAt < 30*day) return;
  const since=Math.max(now-30*day,after,boundary?.since ?? 0,rule.createdAt);
  const decisions=triggerDecisions(store,account,rule).filter(d=>d.at>=since && d.at<=now+60_000
    && d.config===config && d.source===source && d.taskId && !d.count);
  if (decisions.length<2 || (taskId && !decisions.some(d=>d.taskId===taskId))) return;
  const eligible=(key:string)=>{
    const t=store.background.findTask(key);
    if (!t || t.orgId!==orgId || t.projectId!==rule.projectId || t.taskKind!=="matter" ||
        t.automationSource?.kind!==kind || t.automationSource.ruleId!==id || t.partnerCreation || t.error ||
        t.status!=="completed" || t.matterPhase!=="completed" || !["closed","needs_action"].includes(t.disposition ?? "") ||
        store.hasActiveMatterWork(t.id) || store.workspace.listApprovals({rootTaskId:key,status:"pending",limit:1}).length ||
        store.stagedActions.list({matterId:key,status:["staged","executing","failed"],limit:1}).length) return;
    if (t.channelId) {
      const ch=store.workspace.getChannel(t.channelId);
      if (ch.archived || ch.orgId && ch.orgId!==orgId || store.connectors.findChannelLinkByChannelId(ch.id)) return;
    }
    return t;
  };
  if (!eligible(decisions[0].taskId!)) return;
  const candidate:Candidate | undefined =
    correctionCandidate(store,rule,decisions,now,en,db) ??
    ignoreCandidate(store,rule,decisions,now,en,account,since) ??
    repeatCandidate(store,rule,decisions,now,en) ??
    batchCandidate(store,rule,decisions,now,en) ??
    gateCandidate(store,rule,decisions,en) ??
    handoffCandidate(store,rule,decisions,now,en,account,since,db) ??
    toolCandidate(store,rule,decisions,now,en,account,since);
  if (!candidate || candidate.at<since || candidate.at>now+60_000 ||
      now-candidate.at>(taskId?day:7*day) || (taskId && candidate.taskIds[0]!==taskId)) return;
  const evidence:TriggerInsight["evidence"]=[];
  for (const key of new Set(candidate.taskIds)) {
    const row=decisions.find(d=>d.taskId===key), task=eligible(key);
    if (!row || !task) return;
    evidence.push({taskId:key,title:task.title,at:row.at});
  }
  if (evidence.length<2) return;
  const base={orgId,kind,id};
  const detail=handleTriggerRevision(store,{...base,action:"get"},account,manager);
  if (!detail || !("revision" in detail) || !("fields" in detail) || detail.delivery || detail.plugin || detail.pending) return;
  const plan:TriggerPlan={revision:detail.revision,intent:{scope:"rule",patch:candidate.patch}};
  // Check the exact same constraints as a human edit, without applying it.
  // A new tool only becomes a valid patch after a trial and explicit save.
  if (!candidate.tool) handleTriggerRevision(store,{...base,...plan.intent,revision:plan.revision,action:"preview"},account,manager);
  const topic=opaque("trigger-change",target,candidate.type,candidate.key);
  const eventId=opaque(topic,config,candidate.at,candidate.taskIds,candidate.tool?.kind ?? digest(candidate.patch));
  return {eventId,topic,target,plan,tool:candidate.tool,reason:candidate.reason,basis:candidate.basis,type:candidate.type,title:rule.title,evidence};
}
