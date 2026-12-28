import { assertTriggerToolTrial, assertWatcherTool, checkWatcherToolRange, markWatcherToolInput } from "./trigger-tools.ts";
import { recordTriggerIgnore } from "./trigger-ignores.ts";
import { randomUUID } from "node:crypto";
import type { AgentStore } from "./store.ts";
import type { ConnectorManager } from "./connectors/connector-manager.ts";
import { inspectAutomationPush } from "./connectors/automation-push.ts";
import { opaque } from "./proactive-policy.ts";
import { scrubDiagnosticText } from "./diagnostics-updater.ts";
import { assertId, assertText } from "./workspace-store-mappers.ts";
import { DEFAULT_CHANNEL_ID, MAX_TEXT_BYTES, getSignalFlowTriggers, type SignalFlowRule, type SignalFieldPredicate, type SignalEntityState } from "./protocol.ts";
import { parseTriggerIntent, type TriggerPatch, type TriggerIntent } from "./trigger-intent.ts";
import { digest, fileObject, ignoredFiles, setIgnoredFile, sourceKey, triggerConfigKey, triggerDecisions,
  triggerKey, type TriggerRule } from "./trigger-evidence.ts";
import { needsAnyTriggerBaseline } from "./signal-flow-store.ts";
import { previewWatcherFiles } from "./folder-watcher.ts";

type Args=Record<string,unknown>;
type Version={id:string;at:number;fields:TriggerFields;authority:string;toolStamp?:string};
export type TriggerFields=TriggerPatch & {title:string;folderPath?:string};
export type TriggerRef={orgId:string;taskId?:string;kind?:"watcher"|"signal_flow";id?:string};
export type TriggerDetail={
  id:string; kind:"watcher"|"signal_flow"; revision:string; fields:TriggerFields;
  checks?:{at:number;label?:string;status:"empty"|"unchanged"|"dispatched"|"error"}[];
  project?:string; destination?:string; tool?:string; source:string; agents:{id:string;name:string}[];
  plugin:boolean; delivery:boolean; pending:boolean; canDelegate:boolean; canBatch:boolean; changedSinceRun:boolean;
  object?:{label:string;ignored:boolean}; fileType?:string; count?:number; outcome?:string; at?:number;
  history:{id:string;at:number}[]; ignored:{taskId:string;label:string}[];
};
export type TriggerPlan={intent:TriggerIntent;revision:string};
export type TriggerPreview={tool?:string;fields:TriggerFields; scope:"object"|"rule"; ignored?:boolean; newBaseline:boolean; warning?:string};
const bad=()=>new Error("找不到原规则，或任务已移到其他项目。请在原工作区查看。");
const stale=()=>new Error("规则或关联记录已变化，请重新打开并核对。");
const isFlow=(r:TriggerRule):r is SignalFlowRule=>"source" in r;
const isPlugin=(r:TriggerRule)=>isFlow(r) && (r.id.startsWith("flow:plugin:") ||
  (r.target.kind==="execute_action" && r.target.actionType==="plugin_action"));
const isMatter=(t:SignalFlowRule["target"])=>t.kind==="create_matter" || t.kind==="wake_or_create_matter";
const isPending=(r:TriggerRule)=>isFlow(r) && !!r.filter.packBinding?.pending;

// Persist editable fields only. Keep tokens, URLs, permissions and operational state out of versions.
function fields(r:TriggerRule):TriggerFields {
  const base={title:r.title,enabled:r.enabled};
  if (!isFlow(r)) return {...base,folderPath:r.folderPath,toolId:r.toolId??"",toolGateMode:r.toolGateMode??"always",extensions:r.extensions,recursive:!!r.recursive,
    globPattern:r.globPattern ?? "",promptTemplate:r.promptTemplate};
  const src=r.source,t=r.target;
  return {...base,
    ...(src.kind==="folder"?{extensions:src.extensions ?? [],recursive:!!src.recursive,globPattern:src.globPattern ?? "",folderPath:src.folderPath}:{}),
    fieldPredicates:r.filter.fieldPredicates ?? [],textPattern:r.filter.textPattern ?? "",excludePattern:r.filter.excludePattern ?? "",
    ...(isMatter(t)?{promptTemplate:t.promptTemplate ?? "",targetAgentId:t.ownerAgentId,
      dedupMode:r.governor.dedupMode,batchWindowSec:r.governor.batchWindowSec}:{}),
  };
}
function privateFields(data:TriggerFields) {
  const text=JSON.stringify(data);
  return scrubDiagnosticText(text)!==text || /-----BEGIN [A-Z0-9 ]*PRIVATE KEY|(?:密码|密钥|口令|验证码|password|passwd|access[_-]?token|token|secret|api[_-]?key|authorization|cookie)["']?\s*[:=：是]\s*["']?[^\s"'{}]+/i.test(text);
}
function identity(f:TriggerFields) {
  const {enabled,...rest}=f;
  return digest(rest);
}
function authority(r:TriggerRule) {
  if (!isFlow(r)) return opaque(r.channelId,r.playbookId,r.toolId,r.toolGateMode??"always",r.notifyConnectorBindingId,r.notifyExternalChatId);
  const t=r.target;
  const source=r.source.kind==="folder" ? {kind:"folder"} : r.source;
  return digest({source,...(r.triggers ? {triggers:r.triggers} : {}),target:isMatter(t)?{...t,promptTemplate:undefined,ownerAgentId:undefined}:t,
    effect:r.effectPolicy,tool:r.filter.filterToolId,binding:r.filter.packBinding});
}
function toolStamp(store:AgentStore,id:string|undefined) {
  const tool=id && store.workspace.findTool(id);
  return tool ? opaque(tool.id,tool.createdAt,tool.version,tool.inputSchema,tool.permissions,tool.sourceRef) : undefined;
}
function versions(store:AgentStore,account:string,r:TriggerRule) {
  const key="local_trigger_revisions."+triggerKey(account,r);
  const saved=store.workspace.getWorkspaceSettingJson<Version[]>(key);
  const entries=Array.isArray(saved)?saved.filter(e=>e && typeof e.id==="string" && Number.isFinite(e.at)
    && e.fields && !privateFields(e.fields)).slice(0,10):[];
  return {key,entries};
}
// Operational timestamps also change on polls. Track actual edits separately
// so reverting to a previous configuration never brings back its old evidence.
export function markTriggerBoundary(store:AgentStore,account:string,rule:TriggerRule,restored=false) {
  try {
    if (!rule.orgId) return;
    const key="local_trigger_boundary."+triggerKey(account,rule), since=Date.now();
    const previous=store.workspace.getWorkspaceSettingJson<{restoredAt?:number}>(key);
    store.workspace.setWorkspaceSettingJson(key,{since,restoredAt:restored?since:previous?.restoredAt});
  } catch { /* Feedback is optional. */ }
}
function remember(store:AgentStore,account:string,before:TriggerRule,after:TriggerRule) {
  if (!before.orgId || before.orgId!==store.workspace.getActiveOrganizationId() ||
    triggerKey(account,before)!==triggerKey(account,after) || isPlugin(before) || isPending(before) || isPending(after)) return;
  const old=fields(before),next=fields(after);
  if (identity(old)===identity(next) || privateFields(old)) return;
  const {key,entries}=versions(store,account,before);
  const entry={id:randomUUID(),at:Date.now(),fields:old,authority:authority(before),toolStamp:toolStamp(store,old.toolId)};
  const other=entries.filter(v=>identity(v.fields)!==identity(old) && identity(v.fields)!==identity(next));
  store.workspace.setWorkspaceSettingJson(key,[entry,...other].slice(0,10));
}

export function editTrigger<T extends TriggerRule>(store:AgentStore,account:string,kind:"watcher"|"signal_flow",
  id:string|undefined,base:unknown,save:()=>T) {
  if (!id) return save();
  return store.runAtomic(()=>{
    const old=kind==="watcher"?store.background.watcher(id):store.signalFlows.getFlow(id);
    if (base!==undefined && (!old || !base || typeof base!=="object" || old.orgId!==store.workspace.getActiveOrganizationId()
      || triggerConfigKey(old)!==triggerConfigKey(base as TriggerRule))) throw stale();
    const saved=save();
    if (old && (old.orgId!==saved.orgId || old.orgId && old.orgId!==store.workspace.getActiveOrganizationId())) throw bad();
    if (old) {
      if (!isFlow(old) && !isFlow(saved)) {
        checkWatcherToolRange(store,account,old,saved);
        if (old.toolId && old.toolId!==saved.toolId) markWatcherToolInput(store,account,{...old,toolId:undefined});
      }
      remember(store,account,old,saved);
      if (triggerConfigKey(old)!==triggerConfigKey(saved)) markTriggerBoundary(store,account,saved);
    }
    return saved;
  });
}

// Only use a path from the task for display when its digest matches the captured file.
function fileLabel(task:{title:string;text:string},key:string) {
  const relative = /^监测到新文件落地：([^\r\n]+)/m.exec(task.text)?.[1];
  return relative && fileObject(relative)===key ? relative : task.title;
}

function context(store:AgentStore,account:string,args:Args,manager?:ConnectorManager) {
  const ws=store.workspace,orgId=assertId(args.orgId,"工作区");
  if (ws.getActiveOrganizationId()!==orgId || ws.findOrganization(orgId)?.archived!==false) throw bad();
  const task=args.taskId!==undefined?store.background.findTask(assertId(args.taskId,"任务")):undefined;
  const origin=task?.automationSource;
  if (args.taskId!==undefined && (!task || task.orgId!==orgId || task.taskKind!=="matter" || !origin ||
    (args.id!==undefined && args.id!==origin.ruleId) || (args.kind!==undefined && args.kind!==origin.kind))) throw bad();
  const id=origin?.ruleId ?? assertId(args.id,"规则"),kind=origin?.kind ?? args.kind;
  const rule=kind==="watcher"?store.background.watcher(id):kind==="signal_flow"?store.signalFlows.getFlow(id):undefined;
  if (!rule || rule.orgId!==orgId) throw bad();
  const project=rule.projectId?ws.findProject(rule.projectId):undefined;
  if (rule.projectId && (!project || project.archived || project.orgId!==orgId)) throw bad();
  if (task && task.projectId!==rule.projectId) {
    if (!isFlow(rule) || !isMatter(rule.target) ||
       !(task.projectId===rule.target.projectId || rule.target.projectRouteRules?.some(x=>x.projectId===task.projectId))) throw bad();
    const routed=task.projectId && ws.findProject(task.projectId);
    if (!routed || routed.archived || routed.orgId!==orgId) throw bad();
  }
  const agents=ws.listAgents(false,orgId).filter(a=>a.orgId===orgId && !a.archived).map(({id,name})=>({id,name}));
  const config=fields(rule),plugin=isPlugin(rule),pending=isPending(rule);
  const grant=isFlow(rule) ? store.signalFlows.deliveryEntry<{id:string}>("rule",id) : undefined;
  const related=task?triggerDecisions(store,account,rule).filter(d=>d.taskId===task.id):[];
  const record=related[0],sameSource=record && record.source===sourceKey(rule);
  let entity:SignalEntityState|undefined;
  let object:TriggerDetail["object"];
  let fileKey:string|undefined;
  const ignored:TriggerDetail["ignored"]=[];
  if (!isFlow(rule)) {
    const files=ignoredFiles(store,account,rule);
    if (task) {
      // An explicit ignore outlives short-lived decision receipts.
      fileKey=sameSource && record?.object || Object.keys(files).find(key=>files[key]===task.id);
      if (fileKey) object={label:fileLabel(task,fileKey),ignored:!!files[fileKey]};
    }
    for (const [key,taskId] of Object.entries(files)) {
      const linked=store.background.findTask(taskId);
      if (linked && linked.orgId===orgId && linked.projectId===rule.projectId && linked.automationSource?.ruleId===rule.id)
        ignored.push({taskId,label:fileLabel(linked,key)});
    }
  } else if (task && !grant && !plugin && !pending && !record?.count && (!record || sameSource)) {
    const ent=store.signalFlows.findEntityByLinkedTarget("matter",task.id,true);
    if (ent?.flowId===rule.id && ent.sourceId===rule.id && !ent.entityKey.startsWith("batch:"+rule.id+":") && ent.status!=="queued" && ent.status!=="suppressed" &&
      (!record || (record.object===opaque(ent.entityKey) && related.every(d=>d.object===record.object && !d.count)))) {
      entity=ent;
      object={label:ent.title || task.title,ignored:ent.status==="ignored"};
    }
  }
  const {entries}=versions(store,account,rule);
  const toolId=isFlow(rule)?rule.filter.filterToolId:rule.toolId;
  const tool=toolId ? ws.findTool(toolId) : undefined;
  let destination:string|undefined,routeHash:string|undefined;
  if (!isFlow(rule) && rule.notifyConnectorBindingId && manager) {
    try {
      const route=inspectAutomationPush(manager,store.connectors,{bindingId:rule.notifyConnectorBindingId,
        explicitChatId:rule.notifyExternalChatId,body:"",header:""});
      if (!route.reason) { destination=route.destination;routeHash=route.targetHash; }
    } catch { /* Allow pausing an invalid route. */ }
  }
  const checks:TriggerDetail["checks"]=[];
  if (!isFlow(rule) && rule.toolId && !task) {
    const signature=triggerConfigKey(rule);
    const runs=triggerDecisions(store,account,rule).filter(d=>d.config===signature);
    for(const d of runs) {
      if (!d.gate?.skip && d.outcome!=="dispatched" && d.outcome!=="error") continue;
      const match=d.taskId ?? runs.find(r=>r.object===d.object && !!r.taskId)?.taskId;
      const root=match && store.background.findTask(match);
      const label=root && root.orgId===orgId && root.projectId===rule.projectId &&
        root.automationSource?.ruleId===rule.id && d.object ? fileLabel(root,d.object) : undefined;
      checks.push({at:d.at,label,status:d.gate?.skip ?? (d.outcome==="error"?"error":"dispatched")});
      if (checks.length===6) break;
    }
  }
  const detail:TriggerDetail={checks,id:rule.id,kind:isFlow(rule)?"signal_flow":"watcher",fields:config,
    plugin,delivery:!!grant,pending,project:project?.name,destination,tool:tool?.title,agents,object,ignored,
    canBatch:isFlow(rule) && isMatter(rule.target) && !rule.effectPolicy.stagedActionTemplates?.length,
    source:isFlow(rule)?rule.source.kind:"folder",canDelegate:!isFlow(rule) || isMatter(rule.target),
    revision:opaque(triggerKey(account,rule),triggerConfigKey(rule),entries[0]?.id,routeHash,tool?.version,tool?.enabled,
      agents,grant?.id,task?.id,object,entity?.lastFingerprint,record?.at,record?.object),
    changedSinceRun:!!record && record.config!==triggerConfigKey(rule),
    at:record?.at,count:record?.count,outcome:record?.outcome,fileType:record?.fileType,
    history:grant?[]:entries.filter(e=>identity(e.fields)!==identity(config)).map(({id,at})=>({id,at}))};
  return {account,detail,rule,entries,task,entity,fileKey,routeHash,fieldKeys:sameSource?record.fieldKeys:undefined};
}


const adjustable=new Set(["toolGateMode","toolId","enabled","extensions","recursive","globPattern","promptTemplate","targetAgentId",
  "fieldPredicates","textPattern","excludePattern","dedupMode","batchWindowSec"]);
function validatePatch(patch:unknown,ctx:ReturnType<typeof context>):TriggerFields {
  const {detail,rule}=ctx;
  if (!patch || typeof patch!=="object" || Array.isArray(patch)) throw new Error("请先选择调整内容。");
  const p=patch as TriggerPatch;
  for (const key of Object.keys(p)) {
    if (!adjustable.has(key) || !(key in detail.fields)) throw new Error("当前规则不支持这项调整。");
  }
  if ((p.enabled!==undefined && typeof p.enabled!=="boolean") || (p.recursive!==undefined && typeof p.recursive!=="boolean"))
    throw new Error("请选择有效的启停或子目录选项。");
  if (p.extensions!==undefined) {
    if (!Array.isArray(p.extensions) || p.extensions.length>24 || p.extensions.some(e=>typeof e!=="string" || !/^\.?[a-z0-9]{1,24}$/i.test(e)))
      throw new Error("请输入有效的文件类型，用逗号隔开。");
    p.extensions=[...new Set(p.extensions.map(e=>"."+e.replace(/^\./,"").toLowerCase()))];
  }
  if (p.toolId!==undefined && (typeof p.toolId!=="string" || p.toolId.length>180)) throw new Error("请选择有效的工具。");
  if (p.toolGateMode!==undefined && !["always","on_non_empty","on_change"].includes(p.toolGateMode))
    throw new Error("请选择伙伴参与条件。");
  if (p.targetAgentId!==undefined) assertId(p.targetAgentId,"伙伴");
  if (p.globPattern!==undefined && (typeof p.globPattern!=="string" || p.globPattern.length>240))
    throw new Error("文件名匹配条件最多 240 个字符。");
  if (p.promptTemplate!==undefined) p.promptTemplate=assertText(p.promptTemplate,"处理要求",MAX_TEXT_BYTES,
    isFlow(rule) || !!rule.toolId || !!rule.playbookId);
  for (const value of [p.textPattern,p.excludePattern]) {
    if (value!==undefined && (typeof value!=="string" || value.length>500)) throw new Error("匹配条件最多 500 个字符。");
    if (value) { try { new RegExp(value,"i"); } catch { throw new Error("内容匹配表达式无效。"); } }
  }
  if (p.fieldPredicates!==undefined) {
    if (!Array.isArray(p.fieldPredicates) || p.fieldPredicates.length>50 ||
      JSON.stringify(p.fieldPredicates).length>16000 || p.fieldPredicates.some((v:SignalFieldPredicate)=>!v ||
        typeof v.field!=="string" || !v.field.trim() || v.field.length>160 ||
        !["eq","neq","contains","not_contains","in","not_in","empty","not_empty","gt","lt","regex"].includes(v.op) ||
        (!["empty","not_empty"].includes(v.op) && (v.value==null || v.value===""))))
      throw new Error("请补全需要匹配的字段、条件和值。");
  }
  for (const v of p.fieldPredicates ?? []) {
    if ((v.op==="gt" || v.op==="lt") && (typeof v.value!=="number" && typeof v.value!=="string"
      || !String(v.value).trim() || !Number.isFinite(Number(v.value)))) throw new Error("金额或阈值必须是有效数字。");
    if (v.op==="regex") { try { new RegExp(String(v.value),"i"); } catch {throw new Error("字段的匹配表达式无效。");} }
  }
  if (p.batchWindowSec && isFlow(rule) && rule.effectPolicy.stagedActionTemplates?.length)
    throw new Error("这条规则包含逐条处理的待确认操作，不能合并。");
  if (p.dedupMode!==undefined && !["once_per_entity","on_change_new","on_change_update_linked","always"].includes(p.dedupMode))
    throw new Error("请选择有效的重复处理方式。");
  if (p.batchWindowSec!==undefined && (!Number.isInteger(p.batchWindowSec) || p.batchWindowSec<0 || p.batchWindowSec>86400))
    throw new Error("合并时间应在一天内。");
  return {...detail.fields,...p,...(p.toolId==="" ? {toolGateMode:"always" as const}:{})};
}

function candidate(rule:TriggerRule,f:TriggerFields):TriggerRule {
  const basic={title:f.title,enabled:!!f.enabled};
  const folder={folderPath:f.folderPath!,extensions:f.extensions!,recursive:!!f.recursive,globPattern:f.globPattern || undefined};
  if (!isFlow(rule)) return {...rule,...basic,...folder,promptTemplate:f.promptTemplate!,
    toolId:f.toolId || undefined,toolGateMode:f.toolId && (rule.toolGateMode || f.toolGateMode!=="always") ? f.toolGateMode : undefined};
  const next:SignalFlowRule={...rule,...basic};
  const old=fields(rule);
  if (rule.source.kind==="folder" && (old.folderPath!==f.folderPath || digest(old.extensions)!==digest(f.extensions)
    || old.recursive!==f.recursive || old.globPattern!==f.globPattern)) next.source={...rule.source,...folder};
  const filter={...rule.filter};
  if (digest(f.fieldPredicates)!==digest(old.fieldPredicates)) filter.fieldPredicates=f.fieldPredicates;
  if (old.textPattern!==f.textPattern) filter.textPattern=f.textPattern || undefined;
  if (old.excludePattern!==f.excludePattern) filter.excludePattern=f.excludePattern || undefined;
  next.filter=filter;
  if (isMatter(rule.target)) {
    next.target={...rule.target};
    if (old.promptTemplate!==f.promptTemplate) next.target.promptTemplate=f.promptTemplate;
    if (old.targetAgentId!==f.targetAgentId) next.target.ownerAgentId=f.targetAgentId;
    next.governor={...rule.governor,dedupMode:f.dedupMode!,batchWindowSec:f.batchWindowSec!};
  }
  return next;
}
type Context=ReturnType<typeof context>;
function review(store:AgentStore,ctx:Context,args:Args):TriggerPreview {
  const {detail,rule,entries}=ctx;
  if (args.revision!==detail.revision) throw stale();
  if (detail.pending) throw new Error("请先在自动化中完成本机来源配置。");
  if (detail.delivery) {
    const patch=args.patch as TriggerPatch | undefined;
    if (args.scope!=="rule" || args.versionId!==undefined || patch?.enabled!==false || Object.keys(patch).length!==1)
      throw new Error("此规则带有本机交付授权，请在完整设置中核对。");
  }
  if (args.scope==="object") {
    if (!detail.object || args.versionId || args.patch || typeof args.ignored!=="boolean") throw new Error("这次触发无法唯一定位一个对象。");
    if (detail.object.ignored===args.ignored) throw new Error(args.ignored?"已经忽略这个对象。":"已在关注这个对象。");
    return {fields:detail.fields,scope:"object",ignored:args.ignored,newBaseline:false};
  }
  if (args.scope!=="rule" || (args.versionId!==undefined && args.patch!==undefined)) throw new Error("请选择调整范围。");
  const version=args.versionId!==undefined?entries.find(e=>e.id===args.versionId):undefined;
  if (args.versionId!==undefined && !version) throw stale();
  // Legacy entries never stored the tool. They can only restore under the original authority.
  const versionedTool=version && !isFlow(rule) && version.fields.toolId!==undefined;
  const restored=versionedTool && !isFlow(rule) ? {...rule,toolId:version.fields.toolId||undefined,toolGateMode:version.fields.toolGateMode} : rule;
  if (version && (version.authority!==authority(restored) ||
      versionedTool && version.toolStamp!==toolStamp(store,version.fields.toolId)))
    throw new Error("来源、关联工具或授权已变更。请到原规则中重新核对。");
  const f=version?{...(!isFlow(rule) ? {toolId:detail.fields.toolId,toolGateMode:detail.fields.toolGateMode}:{}),
    ...version.fields,enabled:rule.enabled}:validatePatch(args.patch,ctx);
  if (!isFlow(rule)) {
    if (!f.toolId && f.toolGateMode!=="always") throw new Error("请先接入小工具。");
    if (!f.promptTemplate?.trim() && !rule.playbookId && (!f.toolId || f.toolGateMode!==detail.fields.toolGateMode))
      throw new Error("请保留伙伴的处理要求。");
    if (f.toolId && f.toolId!==rule.toolId) {
      if (rule.toolId || rule.playbookId || rule.notifyConnectorBindingId || !rule.promptTemplate.trim() ||
          f.folderPath!==rule.folderPath || digest(f.extensions)!==digest(rule.extensions) ||
          !!f.recursive!==!!rule.recursive || (f.globPattern||"")!==(rule.globPattern||""))
        throw new Error("原流程或材料范围已变化，请重新核对。");
      assertWatcherTool(store,rule,f.toolId);
      if (!version) {
        if (!args.insightTicket || typeof args.receipt!=="string") throw new Error("请先选择一份材料试用。");
        assertTriggerToolTrial(store,ctx.account,rule,f.toolId,args.receipt);
      }
    }
  }
  const changed=identity(f)!==identity(detail.fields);
  if (!changed && f.enabled===rule.enabled) throw new Error("设置没有变化。");
  if (changed && isFlow(rule) && !detail.plugin) store.signalFlows.assertCanRevise(rule.id);
  const pauseOnly=!changed && !f.enabled;
  if (detail.plugin && !pauseOnly) throw new Error("请在原插件中检查账号、订阅条件和授权。");
  if (!pauseOnly) {
    if (changed && privateFields(f)) throw new Error("设置中可能包含凭据，请在原规则中处理。");
    if (f.targetAgentId && !detail.agents.some(a=>a.id===f.targetAgentId)) throw new Error("原伙伴已不可用，请重新选择。");
    if (f.folderPath && f.folderPath!==detail.fields.folderPath) previewWatcherFiles({folderPath:f.folderPath,extensions:[],recursive:false},1);
    if (!isFlow(rule)) {
      if (rule.notifyConnectorBindingId && !ctx.routeHash) throw new Error("原通知目标不可用，请在原规则中重新选择。");
      if (rule.channelId && rule.channelId!==DEFAULT_CHANNEL_ID) {
        const ch=store.workspace.getChannel(rule.channelId);
        if (ch.archived || ch.orgId!==rule.orgId) throw new Error("原会话不可用，请检查原规则。");
      }
      if (rule.playbookId && !store.workspace.findQuickActionByActionId(rule.playbookId)) throw new Error("关联的快捷指令已不可用。");
    }
    const tools=isFlow(rule)?[rule.filter.filterToolId,
      ...getSignalFlowTriggers(rule).map(trg=>trg.source.kind==="micro_tool" && trg.source.toolId),
      rule.target.kind==="run_micro_tool" && rule.target.toolId]:[f.toolId];
    if (tools.some(id=>id && !store.workspace.findTool(id)?.enabled)) throw new Error("关联的小工具已不可用，请检查原规则。");
  }
  const next=candidate(rule,f);
  if (!isFlow(rule) && !isFlow(next)) checkWatcherToolRange(store,ctx.account,rule,next);
  const newBaseline=isFlow(rule) && isFlow(next)?needsAnyTriggerBaseline(rule,next):
    f.folderPath!==detail.fields.folderPath || digest(f.extensions)!==digest(detail.fields.extensions) ||
    f.recursive!==detail.fields.recursive || f.globPattern!==detail.fields.globPattern;
  const fieldChange=digest(f.fieldPredicates)!==digest(detail.fields.fieldPredicates);
  const unknown=fieldChange && ctx.fieldKeys && f.fieldPredicates?.find(({field})=> !field.includes(".")
    && !["title","summary","id","entityKey","eventType","sourceId","url"].includes(field)
    && !ctx.fieldKeys!.includes(opaque(field)));
  const warning=unknown ? "这次记录里没有找到「"+unknown.field+"」，请核对字段名，避免漏掉记录。"
    : fieldChange ? f.fieldPredicates?.length ? "请核对字段和阈值。缺少对应字段的记录可能被跳过。":"已移除字段限制，可能处理更多记录。"
    : f.dedupMode==="on_change_update_linked" && detail.fields.dedupMode!==f.dedupMode ?
      "仅续接仍在处理或等待的关联任务。原任务已结束时可能新建任务。" : undefined;
  return {scope:"rule",fields:f,newBaseline,warning,tool:f.toolId ? store.workspace.findTool(f.toolId)?.title : undefined};
}

function changeObject(store:AgentStore,account:string,ctx:Context,ignored:boolean) {
  const {entity,rule,fileKey,task}=ctx;
  if (!task) throw bad();
  if (entity) {
    const key="local_trigger_object."+opaque(triggerKey(account,rule),sourceKey(rule),entity.entityKey);
    if (ignored) store.workspace.setWorkspaceSettingJson(key,entity.status);
    const previous=store.workspace.getWorkspaceSettingJson<string>(key);
    if (!store.signalFlows.setEntityStatus(entity.sourceId,entity.entityKey,
        ignored?"ignored":previous==="active"?"active":"completed")) throw stale();
    if (!ignored) store.workspace.deleteWorkspaceSetting(key);
  } else if (fileKey && !isFlow(rule)) setIgnoredFile(store,account,rule,fileKey,task.id,ignored);
  else throw stale();
  recordTriggerIgnore(store,account,rule,task.id,entity ? opaque(entity.entityKey) : fileKey!,ignored);
}

export function handleTriggerRevision(store:AgentStore,args:Args,account:string,manager?:ConnectorManager) {
  const load=()=>context(store,account,args,manager);
  if (args.action==="direct") {
    if (typeof args.text!=="string" || args.text.length>350 || typeof args.taskId!=="string") return null;
    let current:Context;
    try { current=load(); } catch { return null; }
    const {detail,rule,task}=current;
    if (!task || task.matterPhase!=="completed" || task.status!=="completed" ||
      !["closed","needs_action"].includes(task.disposition ?? "") || store.hasActiveMatterWork(task.id) ||
      store.workspace.listApprovals({rootTaskId:task.id,status:"pending",limit:1}).length || detail.pending) return null;
    if (task.channelId) {
      let ch;
      try { ch=store.workspace.getChannel(task.channelId); } catch { return null; }
      if (!ch || ch.archived || ch.orgId && ch.orgId!==task.orgId || store.connectors.findChannelLinkByChannelId(ch.id)) return null;
    }
    const intent=parseTriggerIntent(rule,args.text,detail.agents);
    if (!intent || (intent.scope==="object" && !detail.object) ||
        ((detail.plugin || detail.delivery) && !(intent.scope==="rule" && intent.patch.enabled===false))) return null;
    return {intent,revision:detail.revision} satisfies TriggerPlan;
  }
  if (args.action==="get") return load().detail;
  if (args.action==="preview") return review(store,load(),args);
  if (args.action==="files") {
    const ctx=load();
    if (isFlow(ctx.rule) || ctx.detail.revision!==args.revision) throw stale();
    const f=args.patch?review(store,ctx,args).fields:ctx.detail.fields;
    return previewWatcherFiles({...ctx.rule,extensions:f.extensions!,recursive:f.recursive,globPattern:f.globPattern},6,args.patch ? ctx.rule : undefined);
  }
  if ((args.action!=="apply" && args.action!=="restore") || args.confirmed!==true ||
    (args.action==="restore")!==(args.versionId!==undefined)) throw new Error("请先核对并确认调整。");
  let feedback:{target:string;before:string;after:string}|undefined;
  const detail=store.runAtomic(()=>{
    const ctx=load();
    const plan=review(store,ctx,args), rule=ctx.rule;
    if (plan.scope==="object") changeObject(store,account,ctx,!!plan.ignored);
    else {
      const next=candidate(rule,plan.fields);
      if (identity(plan.fields)!==identity(ctx.detail.fields)) {
        const saved=isFlow(next)?store.signalFlows.upsertFlow({...next,enabled:rule.enabled}):
          store.background.updateWatcher(rule.id,next,Date.now(),{replaceConfig:true});
        remember(store,account,rule,saved);
      }
      if (rule.enabled!==next.enabled) {
        if (isFlow(rule)) store.signalFlows.setFlowEnabled(rule.id,next.enabled);
        else store.background.setWatcherEnabled(rule.id,next.enabled,Date.now());
      }
      markTriggerBoundary(store,account,rule,args.action==="restore");
    }
    const saved=load();
    if (plan.scope==="rule" && !isFlow(saved.rule) && !isFlow(rule) && saved.rule.toolId!==rule.toolId)
      markWatcherToolInput(store,account,saved.rule,args.action==="restore");
    if (args.insightTicket || args.action==="restore") {
      feedback={target:triggerKey(account,rule),before:triggerConfigKey(rule),after:triggerConfigKey(saved.rule)};
    }
    return saved.detail;
  });
  if (feedback) {
    try {
      store.proactive.revisionOutcome({...args,ticket:args.insightTicket},account,detail.revision,feedback);
    } catch { /* A feedback write cannot invalidate a successful edit. */ }
  }
  return detail;
}
