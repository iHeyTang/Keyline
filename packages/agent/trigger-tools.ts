import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type DetectedWatcherFile, expandWatchFolderPath, matchesWatcherFile } from "./folder-watcher.ts";
import { MICRO_TOOL_PACKAGES_DIR_NAME, MICRO_TOOL_SOURCES_DIR_NAME, readMicroToolManifest, testMicroToolDraft } from "./micro-tool-runner.ts";
import { day, opaque } from "./proactive-policy.ts";
import type { BackgroundTask, FolderWatcher, ToolRegistryRecord } from "./protocol.ts";
import type { AgentStore } from "./store.ts";
import { fileObject, ignoredFiles, sourceKey, triggerConfigKey, triggerKey, triggerDecisions, type TriggerRule } from "./trigger-evidence.ts";
import { type FileToolKind, fileToolKind, fileToolTemplate } from "./trigger-tool-templates.ts";

import { isWatcherKit, kitKind, kitSpec, runWatcherKit, trustedKit, type WatcherKit } from "./trigger-watcher-kits.ts";
export { isWatcherKit,runWatcherKit };
type Operation = FileToolKind|WatcherKit;
const operation=(rule:FolderWatcher)=>fileToolKind(rule)??kitKind(rule);

export type TriggerTool = {
  kind:Operation;
  title:string;
  description:string;
  existingId?:string;
  version?:string;
  options?:{id:string;title:string;version:string}[];
};
type Decisions = ReturnType<typeof triggerDecisions>;
const stale = () => new Error("规则、样本或小工具已变化，请重新打开建议并试用。");
const maxBytes = 128_000;
const names:Record<FileToolKind,string[]> = {
  "csv-total":["csv"],"dedupe-lines":["txt","log"],"pretty-json":["json"],
};
const fits=(rule:FolderWatcher,kind:FileToolKind)=>rule.extensions.length===1 &&
  names[kind].includes(rule.extensions[0].replace(/^\./,"").toLowerCase());

// Prompting or tool names alone never grant a package the contents of watched
// files. Only exact local templates with no permissions or interactive UI qualify.
function trusted(record:ToolRegistryRecord,kind:Operation,rule:FolderWatcher) {
  if (isWatcherKit(kind)) {
    const kit=trustedKit(record,kind,rule);
    return kit ? {stamp:kit.stamp,spec:undefined} : undefined;
  }
  const dir=record.packageDir;
  if (!dir || !record.enabled || !fits(rule,kind) || record.permissions.length || record.hasCustomView ||
      record.uiKind && record.uiKind!=="schema" || record.pluginSlug || record.materialInput ||
      record.sourceKind!=="agent_authored" && record.sourceKind!=="community_package" ||
      record.projectId && record.projectId!==rule.projectId) return;
  const candidates=[false,true].map(en=>fileToolTemplate(kind,en))
    .filter(spec=>isDeepStrictEqual(spec.inputSchema,record.inputSchema));
  if (!candidates.length) return;
  try {
    if (!lstatSync(dir).isDirectory()) return;
    const manifest=readMicroToolManifest(dir);
    if (manifest.slug!==record.slug || manifest.version!==record.version || manifest.permissions.length ||
        manifest.headless===false || manifest.exec || manifest.ui!=="schema" || manifest.view ||
        manifest.entry!=="command.mjs" || manifest.id!==record.id || !isDeepStrictEqual(manifest.inputSchema,record.inputSchema)) return;
    const file=join(dir,manifest.entry);
    const info=lstatSync(file);
    if (!info.isFile() || info.size>120_000) return;
    const code=readFileSync(file,"utf8").trim();
    for (const spec of candidates) {
      if (code===spec.code)
        return {spec,stamp:opaque(record.id,record.version,record.createdAt,code,record.title)};
    }
  } catch { /* Stale packages and missing files cannot be offered. */ }
}

function inScope(store:AgentStore,rule:FolderWatcher) {
  if (!rule.orgId || rule.orgId!==store.workspace.getActiveOrganizationId() || rule.notifyConnectorBindingId ||
      rule.notifyExternalChatId || rule.playbookId) return false;
  if (rule.projectId) {
    const project=store.workspace.findProject(rule.projectId);
    if (!project || project.archived || project.orgId!==rule.orgId) return false;
  }
  return true;
}

function trustedStamp(record:ToolRegistryRecord,rule:FolderWatcher) {
  if (isWatcherKit(record.slug)) return trustedKit(record,record.slug,rule)?.stamp;
  for (const kind of Object.keys(names) as FileToolKind[]) {
    const stamp=trusted(record,kind,rule)?.stamp;
    if (stamp) return stamp;
  }
}
export function assertWatcherTool(store:AgentStore,watcher:FolderWatcher,toolId:string,version?:string) {
  const record=store.workspace.findTool(toolId);
  if (!record || record.id!==toolId || version!==undefined && version!==record.version || !inScope(store,watcher)
      || !trustedStamp(record,watcher)) throw stale();
}

// Being installed or previously linked via a path-only API is not permission
// to receive file contents. Only the explicit trial→attach transaction grants
// this, and restoration cannot introduce a grant for a different scope.
type Grant = {id:string;stamp:string};
type Grants = {active?:Grant;approved:Grant[]};
function grantKey(account:string,watcher:FolderWatcher) {
  return "local_file_tool."+triggerKey(account,watcher);
}
function inputRange(watcher:FolderWatcher) {
  const extensions=[...new Set(watcher.extensions.map(e=>e.replace(/^\./,"").toLowerCase()))].sort();
  return opaque(watcher.orgId,watcher.projectId,sourceKey(watcher),extensions,watcher.globPattern??"",!!watcher.recursive,
    watcher.notifyConnectorBindingId,watcher.notifyExternalChatId,watcher.playbookId);
}
export function checkWatcherToolRange(store:AgentStore,account:string,before:FolderWatcher,after:FolderWatcher) {
  if (!before.toolId || before.toolId!==after.toolId || inputRange(before)===inputRange(after)) return;
  const active=store.workspace.getWorkspaceSettingJson<Grants>(grantKey(account,before))?.active;
  if (active?.id===before.toolId)
    throw new Error("请先解除小工具关联，再更改监听范围。新范围需要重新试用后才能接入。");
}
const invalidGrant=()=>new Error("小工具、监听目录或权限已变化。请解除关联并重新试用。");
function grantStamp(record:ToolRegistryRecord,watcher:FolderWatcher) {
  const stamp=trustedStamp(record,watcher);
  if (!stamp) throw invalidGrant();
  try {
    return opaque(stamp,inputRange(watcher),realpathSync(expandWatchFolderPath(watcher.folderPath)));
  } catch { throw invalidGrant(); }
}
export function markWatcherToolInput(store:AgentStore,account:string,watcher:FolderWatcher,restore=false) {
  const key=grantKey(account,watcher);
  const previous=store.workspace.getWorkspaceSettingJson<Grants>(key);
  const approved=previous?.approved??[];
  const id=watcher.toolId;
  if (!id) {
    if (previous?.active) store.workspace.setWorkspaceSettingJson(key,{approved});
    return;
  }
  if (restore && !approved.some(g=>g.id===id)) return;
  const stamp=grantStamp(store.workspace.getTool(id),watcher);
  if (restore && !approved.some(g=>g.id===id && g.stamp===stamp)) throw invalidGrant();
  const active={id,stamp};
  store.workspace.setWorkspaceSettingJson(key,{active,approved:[active,...approved.filter(g=>g.stamp!==stamp)].slice(0,12)});
}

function decode(bytes:Buffer) {
  const invalid=()=>new Error("请选择不超过 32,000 个字符的 UTF-8 文本文件。");
  if (!bytes.length || bytes.length>maxBytes) throw invalid();
  let text:string;
  try { text=new TextDecoder("utf-8",{fatal:true}).decode(bytes); }
  catch { throw invalid(); }
  if (!text.trim() || text.includes("\0") || text.length>32_000) throw invalid();
  return text;
}

// Preserve the old path-only contract for all other tools. Recheck identity
// after the watch debounce to avoid reading a replacement or a linked file.
export function watcherToolText(record:ToolRegistryRecord,event:DetectedWatcherFile,store:AgentStore,account:string) {
  const {watcher,relativePath}=event;
  const active=store.workspace.getWorkspaceSettingJson<Grants>(grantKey(account,watcher))?.active;
  if (!active || watcher.toolId!==record.id || active.id!==record.id) return;
  if (!inScope(store,watcher) || active.stamp!==grantStamp(record,watcher)) throw invalidGrant();
  const dir=expandWatchFolderPath(watcher.folderPath);
  if (!matchesWatcherFile(watcher,relativePath) || !dir || resolve(event.filePath)!==resolve(dir,relativePath)
    || realpathSync(event.filePath)!==join(realpathSync(dir),relativePath) || !lstatSync(event.filePath).isFile()) throw stale();
  const fd=openSync(event.filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st=fstatSync(fd);
    if (!st.isFile() || st.size!==event.size || st.mtimeMs!==event.mtimeMs) throw stale();
    if (st.size>maxBytes) throw new Error("请选择不超过 32,000 个字符的 UTF-8 文本文件。");
    return decode(readFileSync(fd));
  } finally { closeSync(fd); }
}

const failed=/^(?:失败|错误|无法|请先|未能|抱歉|请提供|需要你|failed|error|sorry|unable|cannot)/i;

// A repeated step may be in the rule itself, or in a single, explicit local
// follow-up on each file. Never mine generated prompts, reviews or @ mentions.
function requestedStep(store:AgentStore,rule:FolderWatcher,task:BackgroundTask) {
  const mail=store.workspace.listMail({rootTaskId:task.id,limit:24});
  if (mail.length>=24) return;
  const instructions=mail.filter(m=>m.kind==="boss_instruction");
  if (!instructions.length) return {kind:operation(rule),at:task.finishedAt,followup:false};
  const [m]=instructions;
  const meta=m.metadata, id=meta?.followupTaskId;
  if (instructions.length!==1 || typeof id!=="string" || !meta || m.fromAgentId || m.artifactIds.length ||
      m.channelId!==task.channelId || m.toAgentId!==task.ownerAgentId || !task.finishedAt || m.createdAt<task.finishedAt ||
      !["queue","interrupt"].includes(String(meta.deliveryMode)) || meta.triggerKind || meta.workRelations ||
      meta.interveningAgentId || meta.attachmentNames || meta.emptyText || m.body.length>100 ||
      /@|[?？“”"\n]|仅此|今天|这份|这回|本周|再说|参考|示例|例如|以后|\b(?:only|example|today|this time)\b/i.test(m.body) ||
      !store.background.getTaskRequestId(id)?.startsWith("boss-instruct:"+task.id+":")) return;
  const {task:step,run,messages}=store.backgroundDetail(id,false);
  const user=messages.find(row=>row.role==="user");
  const result=step.result?.text.trim();
  if (step.taskKind!=="followup" || step.status!=="completed" || step.error || step.previousAttempts?.length ||
      step.assigneeAgentId!==task.ownerAgentId || step.rootTaskId!==task.id || step.parentTaskId!==task.id ||
      step.channelId!==task.channelId || step.projectId!==task.projectId || step.orgId!==task.orgId ||
      !step.finishedAt || step.finishedAt<m.createdAt || !run || run.status!=="completed" || run.parentRunId ||
      run.agentId!==task.ownerAgentId || !user || user.externalOrigin || user.attachments.length ||
      user.senderType!=="user" || user.mentions?.length || !result || failed.test(result)) return;
  const kind=operation({...rule,promptTemplate:m.body});
  if (!kind || operation({...rule,promptTemplate:rule.promptTemplate+"\n"+m.body})!==kind) return;
  return {kind,at:step.finishedAt,followup:true};
}

// Only successful independent files from the current rule are evidence.
// Merely reading three spreadsheets does not determine a computation.
export function toolCandidate(store:AgentStore,rule:TriggerRule,decisions:Decisions,now:number,
  en:boolean,account:string,since:number) {
  if ("source" in rule || !rule.enabled || rule.toolId || !inScope(store,rule) ||
      !store.proactive.canHint(account,rule.orgId,undefined)) return;
  if (!rule.extensions.length || rule.extensions.some(ext=>!/^\.?(?:csv|tsv|txt|log|json)$/i.test(ext))) return;
  const config=triggerConfigKey(rule),source=sourceKey(rule),ignored=ignoredFiles(store,account,rule);
  const examples=decisions.filter(d=>d.config===config && d.source===source && d.at>=Math.max(now-30*day,since)
    && d.at<=now && d.taskId).slice(0,3);
  if (examples.length!==3 || new Set(examples.map(d=>d.object)).size!==3) return;
  const proof:{taskId:string;at:number}[]=[];
  let kind:Operation|undefined,followup:boolean|undefined;
  let owner=rule.targetAgentId;
  for (const d of examples) {
    if (d.outcome!=="dispatched" || !d.taskId || !d.object || ignored[d.object] || proof.some(row=>row.taskId===d.taskId)) return;
    const request=store.background.getTaskRequestId(d.taskId);
    if (!request?.startsWith("watcher:"+rule.id+":")) return;
    const t=store.findBackgroundRequest(request);
    const rel=t && /^监测到新文件落地：([^\r\n]+)/m.exec(t.text)?.[1];
    const result=(t?.result?.text || t?.bossSummary || "").trim();
    if (!t || t.id!==d.taskId || t.taskKind!=="matter" || t.orgId!==rule.orgId || t.projectId!==rule.projectId ||
        t.automationSource?.kind!=="watcher" || t.automationSource.ruleId!==rule.id ||
        t.status!=="completed" || t.matterPhase!=="completed" || t.error || !result ||
        failed.test(result) || t.previousAttempts?.length ||
        !rel || fileObject(rel)!==d.object || !matchesWatcherFile(rule,rel) || t.attachmentIds?.length!==1 ||
        store.hasActiveMatterWork(t.id) || store.workspace.listApprovals({rootTaskId:t.id,limit:1}).length ||
        store.stagedActions.list({matterId:t.id,limit:1}).length) return;
    const requestStep=requestedStep(store,rule,t);
    if (!requestStep?.kind || !requestStep.at || requestStep.at<d.at || requestStep.at>now ||
        kind && requestStep.kind!==kind || followup!==undefined && followup!==requestStep.followup) return;
    kind=requestStep.kind;
    followup=requestStep.followup;
    const agent=t.ownerAgentId??t.assigneeAgentId;
    owner??=agent;
    if (!owner || agent!==owner) return;
    try {
      const a=store.artifact(t.attachmentIds[0],rule.orgId);
      if (!a.size || a.size>maxBytes || a.name!==basename(rel)) return;
    } catch { return; }
    proof.push({taskId:t.id,at:requestStep.at});
  }
  if (!kind) return;
  const taskIds=proof.sort((a,b)=>b.at-a.at).map(p=>p.taskId);
  const spec=isWatcherKit(kind)?kitSpec(kind,en):fileToolTemplate(kind,en);
  const all=store.workspace.listTools();
  const options=all.filter(record=>!record.lastError && trusted(record,kind!,rule))
    .map(({id,title,version})=>({id,title,version}));
  if (!options.length) {
    if (isWatcherKit(kind)) return;
    const titles=[false,true].map(lang=>fileToolTemplate(kind,lang).title.toLowerCase());
    if (all.some(record=>titles.includes(record.title.normalize("NFKC").trim().toLowerCase()))) return;
  }
  const match=options.length===1?options[0]:undefined;
  const tool:TriggerTool={kind,title:match?.title ?? spec.title,description:spec.description,
    ...(match?{existingId:match.id,version:match.version}:options.length?{options}:{})};
  const reason=en
    ? "The last three files needed the same step. "+(options.length?"Try an installed tool":"Try a local draft")+" for “"+spec.title+"” before partner analysis?"
    : "最近 3 份文件都要做「"+spec.title+"」。"+(options.length?"可以先用已有工具处理，再请伙伴分析。":"可以试用本地工具草稿，处理后仍由伙伴分析。");
  return {type:"tool" as const,reason,tool,key:kind,at:proof[0].at,taskIds,patch:match?{toolId:match.id}:{}};
}

// Receipts are short-lived, in-memory and scoped to the reviewed configuration.
// Never keep sample bytes or tool output here.
type Trial = { expires:number; scope:string; kind:Operation; en:boolean; id?:string; stamp?:string };
const trials=new WeakMap<AgentStore,Map<string,Trial>>();
const scope=(account:string,rule:FolderWatcher,ids:string[])=>opaque(account,triggerConfigKey(rule),ids);
function current(store:AgentStore,account:string,watcher:FolderWatcher,en:boolean) {
  const actual=store.background.watcher(watcher.id);
  if (triggerConfigKey(actual)!==triggerConfigKey(watcher)) throw stale();
  const offer=toolCandidate(store,actual,triggerDecisions(store,account,actual),Date.now(),en,account,actual.createdAt);
  if (!offer) throw stale();
  return offer;
}
function cached(store:AgentStore,account:string,watcher:FolderWatcher,receipt:unknown) {
  const trial=typeof receipt==="string" ? trials.get(store)?.get(receipt) : undefined;
  if (!trial || trial.expires<Date.now()) throw stale();
  const offer=current(store,account,watcher,trial.en);
  if (trial.scope!==scope(account,watcher,offer.taskIds) || trial.kind!==offer.tool.kind) throw stale();
  return {trial,offer};
}

export async function trialTriggerTool(store:AgentStore,account:string,watcher:FolderWatcher,tool:TriggerTool,
  sampleTaskId:unknown,en:boolean) {
  const {taskIds,tool:proposal}=current(store,account,watcher,en);
  if (tool.kind!==proposal.kind || typeof sampleTaskId!=="string" || !taskIds.includes(sampleTaskId)) throw stale();
  const id=tool.existingId;
  const choice=proposal.options?.find(o=>o.id===id);
  if (proposal.options ? !choice : id!==proposal.existingId) throw stale();
  const record=id?store.workspace.findTool(id):undefined;
  const selected=record && trusted(record,proposal.kind,watcher);
  if (id && (!selected || record?.version!==(choice?.version??proposal.version) || tool.version && record.version!==tool.version))
    throw stale();
  const here=scope(account,watcher,taskIds);
  const attachment=store.background.task(sampleTaskId).attachmentIds![0];
  // Use the immutable attachment saved with this task, never a renderer-supplied
  // path or a later version of the file at the same location.
  const text=decode(store.readArtifactBytes(attachment,maxBytes));
  let output:string;
  if (isWatcherKit(proposal.kind)) {
    if (!record || !selected) throw stale();
    const {output:res}=await runWatcherKit(record,text,watcher);
    if (proposal.kind==="purchase-comparison" && res.stats?.some(([key,count])=>key==="可比组" && count==="0"))
      throw Error("请使用至少两家供应商对相同商品、数量和单位的完整报价。");
    output=[res.heading,res.stats?.map(([label,value])=>label+" "+value).join(" · "),res.detail].filter(Boolean).join("\n");
  } else {
    const spec=selected?.spec ?? fileToolTemplate(proposal.kind,en);
    const result=await testMicroToolDraft({...spec,slug:"file-step-"+proposal.kind,
      permissions:[],input:{text},timeoutMs:5000});
    if (typeof result.output!=="string" || !result.output.trim() || result.output.length>64000 ||
        result.artifacts.length || result.clipboardText || result.a2ui) throw stale();
    output=result.output;
  }
  const next=current(store,account,watcher,en);
  if (scope(account,watcher,next.taskIds)!==here || next.tool.kind!==proposal.kind ||
      id && trusted(store.workspace.getTool(id),proposal.kind,watcher)?.stamp!==selected?.stamp) throw stale();
  const bucket=trials.get(store)??new Map<string,Trial>();
  trials.set(store,bucket);
  for (const [key,trial] of bucket) if (trial.expires<Date.now() || trial.scope===here) bucket.delete(key);
  while (bucket.size>=24) bucket.delete(bucket.keys().next().value!);
  const receipt=randomUUID();
  bucket.set(receipt,{scope:here,expires:Date.now()+30*60_000,kind:proposal.kind,id,stamp:selected?.stamp,en});
  return {output,receipt};
}

export async function saveTriggerTool(store:AgentStore,account:string,watcher:FolderWatcher,tool:TriggerTool,
  receipt:unknown,en:boolean,publish:(input:Record<string,unknown>)=>unknown) {
  const {trial,offer}=cached(store,account,watcher,receipt);
  if (trial.id || isWatcherKit(trial.kind) || trial.en!==en || trial.kind!==tool.kind || offer.tool.existingId || offer.tool.options) throw stale();
  const spec=fileToolTemplate(trial.kind,en);
  const slug="personal-"+randomUUID();
  if (store.workspace.findTool(slug) || [MICRO_TOOL_PACKAGES_DIR_NAME,MICRO_TOOL_SOURCES_DIR_NAME].some(dir=>
    lstatSync(join(store.dataDir,dir,slug),{throwIfNoEntry:false}))) throw stale();
  const record=await publish({...spec,slug,permissions:[],showInLauncher:true}) as ToolRegistryRecord;
  const installed=store.workspace.getTool(record.id);
  const saved=trusted(installed,trial.kind,watcher);
  if (!saved?.spec || saved.spec.code!==spec.code || installed.slug!==slug) throw stale();
  trial.id=installed.id;
  trial.stamp=saved.stamp;
  return {toolId:installed.id};
}

export function assertTriggerToolTrial(store:AgentStore,account:string,watcher:FolderWatcher,toolId:string,receipt:unknown) {
  const {trial}=cached(store,account,watcher,receipt);
  if (!trial.id || trial.id!==toolId || !trial.stamp ||
      trusted(store.workspace.getTool(trial.id),trial.kind,watcher)?.stamp!==trial.stamp) throw stale();
}
