import { signalSourceIdentity } from "./signal-flow-store.ts";
import { opaque, day } from "./proactive-policy.ts";
import { canonicalJsonStringify } from "./sync-conflicts.ts";
import type { FolderWatcher, SignalFlowRule } from "./protocol.ts";
import { gateAuthority, type GateObservation } from "./trigger-gates.ts";
import type { AgentStore } from "./store.ts";
import type { SignalDecision } from "./signal-flow-engine.ts";
import type { DetectedWatcherFile } from "./folder-watcher.ts";
import { expandWatchFolderPath } from "./folder-watcher.ts";

export type TriggerRule = FolderWatcher | SignalFlowRule;
type Decision = {
  at:number;
  taskId?:string;
  config:string;
  source:string;
  object?:string;
  outcome:string;
  reason:string;
  count?:number;
  // Neither raw event bodies nor file paths are retained here.
  inputs?:string[];
  fileType?:string;
  fieldKeys?:string[];
  statusDigests?:string[];
  stableEntity?:boolean;
  priorTaskId?:string;
  priorOpen?:boolean;
  result?:string;
  gate?:GateObservation;
};

export const digest = (input:unknown) => opaque(canonicalJsonStringify(input));
export function triggerConfigKey(rule:TriggerRule) {
  if ("source" in rule) {
    const { updatedAt,lastTriggeredAt,triggerCount,createdAt,seeded,cursor,lastEventTitle,lastError,lastPolledAt,consecutiveErrors,triggerStates,...config }=rule;
    return digest({createdAt,...config});
  }
  const {updatedAt,lastTriggeredAt,triggerCount,lastFileName,...config}=rule;
  return digest(config);
}

export function triggerKey(account:string,rule:TriggerRule) {
  return opaque(account,rule.orgId,rule.projectId,rule.id,rule.createdAt);
}

// Only a stable source may carry a per-object preference across edits.
export function sourceKey(rule:TriggerRule) {
  if (!("source" in rule)) return opaque("watcher",expandWatchFolderPath(rule.folderPath));
  if (Array.isArray(rule.triggers) && rule.triggers.length > 1) {
    const keys = rule.triggers
      .map((t) => t.source.kind === "folder" ? opaque("folder", expandWatchFolderPath(t.source.folderPath)) : signalSourceIdentity(t.source))
      .sort();
    return opaque("multi", ...keys);
  }
  const src=rule.source;
  if (src.kind==="folder") return opaque("folder",expandWatchFolderPath(src.folderPath));
  return signalSourceIdentity(src);
}

function evidenceKey(account:string,rule:TriggerRule) {
  return "local_trigger_decisions."+triggerKey(account,rule);
}
export function triggerDecisions(store:AgentStore,account:string,rule:TriggerRule):Decision[] {
  const rows=store.workspace.getWorkspaceSettingJson<Decision[]>(evidenceKey(account,rule));
  return Array.isArray(rows) ? rows.filter(r=>r && r.at>Date.now()-60*day).slice(0,128) : [];
}
function write(store:AgentStore,account:string,rule:TriggerRule,d:Decision) {
  if (!rule.orgId) return;
  const records=triggerDecisions(store,account,rule);
  // Repeated unchanged polls shouldn't crowd out actual deliveries.
  const same=(r:Decision)=>!r.taskId && !d.taskId && r.object===d.object && r.outcome===d.outcome
    && r.config===d.config && r.reason===d.reason;
  if (!d.gate && records.some(r=>same(r) && d.at-r.at<3600000)) return;
  const next=[d,...records.filter(r=>!same(r))];
  let other=0;
  store.workspace.setWorkspaceSettingJson(evidenceKey(account,rule),
    next.filter(r=>r.taskId || ++other<=48).slice(0,128));
}

// Only recognize a small vocabulary of terminal states. Omit arbitrary field values.
export const triggerStatusFields = ["状态","客户状态","订单状态","处理状态","跟进阶段","问题状态","status"];
export const triggerStatusValues = ["已成交","已完成","已取消","已关闭","已处理","已退款","已解决","closed","completed","cancelled","canceled","resolved","refunded"];
function terminalStates(payload:Record<string,unknown>) {
  const digests:string[]=[];
  for (const field of triggerStatusFields) {
    const raw=payload[field];
    if (typeof raw!=="string" || raw.length>48) continue;
    const value=raw.trim().toLowerCase();
    if (triggerStatusValues.includes(value)) digests.push(opaque(field,value));
  }
  return digests.length ? digests : undefined;
}

export function captureSignalDecision(store:AgentStore,account:string,d:SignalDecision) {
  try {
    const {flow,signal,batch,taskId,outcome,at}=d;
    const object=signal.payload.fields;
    const payload=object && typeof object==="object" && !Array.isArray(object)?object as Record<string,unknown>:signal.payload;
    const single=taskId && !batch?.length && outcome==="dispatched" && store.proactive.canHint(account,flow.orgId,undefined);
    const fieldKeys=Object.keys(payload)
      .slice(0,64).map(field=>opaque(field));
    const fields=flow.filter.fieldPredicates?.map(p=>opaque(p.field,p.op,p.value)) ?? [];
    // Store only structured decision codes, never free-form connector errors or payload values.
    const reason=outcome==="skipped" ?
      (/忽略|ignore/i.test(d.reason)?"ignored":/重复|去重|未变|unchanged|duplicate/i.test(d.reason)?"duplicate":
        /工具|tool/i.test(d.reason)?"tool":/冷却|cooldown/i.test(d.reason)?"cooldown":"filter") : outcome;
    write(store,account,flow,{at,taskId,fieldKeys:taskId && !batch?.length ? fieldKeys : undefined,config:triggerConfigKey(flow),source:sourceKey(flow),outcome,reason,
      ...(single ? {statusDigests:terminalStates(payload),stableEntity:d.stableEntity,
        priorTaskId:d.priorTaskId,priorOpen:d.priorOpen} : {}),
      object:batch?.length ? undefined : opaque(signal.entityKey),count:batch?.length,
      inputs:batch?.length ? batch.slice(0,64).map(s=>opaque(s.entityKey,s.fingerprint)) : [opaque(signal.fingerprint),...fields.slice(0,24)]});
  } catch { /* Receipts must not block dispatch. */ }
}

export function fileObject(relativePath:string) { return opaque(relativePath.replace(/\\/g,"/")); }
export function captureFileDecision(store:AgentStore,account:string,event:DetectedWatcherFile,
  outcome:"ignored"|"dispatched"|"tool"|"error"|"duplicate",taskId?:string,result?:string,gate?:GateObservation) {
  try {
    const {watcher,relativePath,signature}=event;
    write(store,account,watcher,{at:Date.now(),taskId,config:triggerConfigKey(watcher),source:sourceKey(watcher),
      outcome,reason:outcome,object:fileObject(relativePath),inputs:[opaque(signature)],
      fileType:/\.[a-z0-9]{1,12}$/i.exec(relativePath)?.[0].toLowerCase(),result,gate});
  } catch { /* Best effort only. */ }
}

export function previousFileResult(store:AgentStore,account:string,event:DetectedWatcherFile) {
  const object=fileObject(event.relativePath);
  const config=triggerConfigKey(event.watcher);
  const rule=event.watcher;
  const tool=rule.toolId && store.workspace.findTool(rule.toolId);
  if (!tool) return;
  const boundary=store.workspace.getWorkspaceSettingJson<{since:number}>("local_trigger_boundary."+triggerKey(account,rule));
  const latest=triggerDecisions(store,account,rule).find(d=>d.object===object &&
    d.at>(boundary?.since??0) && d.gate?.skip!=="unchanged");
  if (!latest?.taskId || !latest.result || latest.config!==config || latest.gate?.gateConfig!==gateAuthority(store,rule,tool)) return;
  const task=store.background.findTask(latest.taskId);
  if (task?.status==="completed" && task.matterPhase==="completed" && !task.error) return latest.result;
}

function ignoredKey(account:string,w:FolderWatcher) {
  return "local_trigger_ignored."+opaque(triggerKey(account,w),sourceKey(w));
}
export function ignoredFiles(store:AgentStore,account:string,w:FolderWatcher) {
  return store.workspace.getWorkspaceSettingJson<Record<string,string>>(ignoredKey(account,w)) ?? {};
}
export function setIgnoredFile(store:AgentStore,account:string,w:FolderWatcher,object:string,taskId:string,ignored:boolean) {
  const files=ignoredFiles(store,account,w);
  if (ignored) files[object]=taskId;
  else delete files[object];
  store.workspace.setWorkspaceSettingJson(ignoredKey(account,w),files);
}
export function skipIgnoredFile(store:AgentStore,account:string,event:DetectedWatcherFile) {
  if (!ignoredFiles(store,account,event.watcher)[fileObject(event.relativePath)]) return false;
  captureFileDecision(store,account,event,"ignored");
  return true;
}
