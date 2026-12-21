import { matchesWatcherFile } from "./folder-watcher.ts";
import { day, opaque } from "./proactive-policy.ts";
import type { AgentStore } from "./store.ts";
import {
  fileObject, ignoredFiles, sourceKey, triggerConfigKey, triggerKey, triggerStatusFields,
  triggerStatusValues, type triggerDecisions, type TriggerRule,
} from "./trigger-evidence.ts";
import type { TriggerPatch } from "./trigger-intent.ts";

type Mark = { object:string; taskId:string; at:number; config:string };
type Decisions = ReturnType<typeof triggerDecisions>;
const feedbackKey = (account:string,rule:TriggerRule) =>
  "local_trigger_ignore_feedback." + opaque(triggerKey(account,rule),sourceKey(rule));

function recent(store:AgentStore,key:string,now:number):Mark[] {
  const rows = store.workspace.getWorkspaceSettingJson<Mark[]>(key);
  return Array.isArray(rows) ? rows.filter(r=>r && r.at>now-30*day && r.at<=now).slice(0,128) : [];
}

// Called by explicit local ignore / resume actions only. A poll that skipped
// the same item, however often, must never look like additional user feedback.
export function recordTriggerIgnore(store:AgentStore,account:string,rule:TriggerRule,
  taskId:string|undefined,objectHash:string,ignored:boolean,now=Date.now()) {
  try {
    if (!rule.orgId || !/^[a-f0-9]{32}$/.test(objectHash)) return;
    const key = feedbackKey(account,rule);
    const rows = recent(store,key,now);
    const next = rows.filter(r=>r.object!==objectHash);
    if (ignored) {
      if (!taskId || !rule.enabled || !store.proactive.canHint(account,rule.orgId,undefined)) return;
      const config = triggerConfigKey(rule);
      if (rows.some(r=>r.object===objectHash && r.config===config)) return;
      next.unshift({object:objectHash,taskId,config,at:now});
    } else if (next.length===rows.length) return;
    if (next.length) store.workspace.setWorkspaceSettingJson(key,next.slice(0,128));
    else store.workspace.deleteWorkspaceSetting(key);
  } catch { /* Optional feedback must never block an explicit change. */ }
}

type Sample = { mark?:Mark; tokens:string[]; suffix?:string; statuses?:string[] };

// Only generic lifecycle labels can become a filename filter. Do not mine
// common fragments such as a client's name, a date, or a project number.
const labels = ["草稿","临时","备份","draft","backup"];
const statuses = triggerStatusFields.flatMap(field=>triggerStatusValues.map(value=>
  ({field,value,digest:opaque(field,value)})));

export function ignoreCandidate(store:AgentStore,rule:TriggerRule,decisions:Decisions,now:number,
  en:boolean,account:string,since:number) {
  if (!rule.enabled || !store.proactive.canHint(account,rule.orgId,undefined)) return;
  const flow = "source" in rule ? rule : undefined;
  if (flow && (!["webhook","micro_tool","feishu_bitable"].includes(flow.source.kind)
    || (flow.target.kind!=="create_matter" && flow.target.kind!=="wake_or_create_matter")
    || flow.target.projectRouteRules?.length || flow.governor.batchWindowSec
    || flow.effectPolicy.stagedActionTemplates?.length || flow.filter.packBinding?.pending
    || flow.effectPolicy.defaultWriteMode==="auto" || flow.effectPolicy.autoApproveActions?.length)) return;

  const config = triggerConfigKey(rule), source = sourceKey(rule);
  const actions = recent(store,feedbackKey(account,rule),now).filter(row=>row.at>=since && row.config===config);
  if (actions.length<3) return;
  const byObject = new Map(actions.map(mark=>[mark.object,mark]));
  const files = "source" in rule ? undefined : ignoredFiles(store,account,rule);
  const samples:Sample[] = [];
  for (const d of decisions) {
    if (d.config!==config || d.source!==source || d.at<since || d.at>now || !d.taskId || !d.object
        || d.count || d.outcome!=="dispatched") continue;
    if (flow && !d.statusDigests?.length) continue;
    const mark = byObject.get(d.object);
    const task = store.background.findTask(d.taskId);
    const valid = task && mark && d.at<=mark.at && mark.taskId===d.taskId
      && task.taskKind==="matter" && task.orgId===rule.orgId && task.projectId===rule.projectId
      && task.automationSource?.kind===(flow?"signal_flow":"watcher") && task.automationSource.ruleId===rule.id
      && task.status==="completed" && task.matterPhase==="completed" && !store.hasActiveMatterWork(task.id);
    if (files) {
      const rel = task && /^监测到新文件落地：([^\r\n]+)/m.exec(task.text)?.[1];
      if (!rel || fileObject(rel)!==d.object) return;
      const name = rel.replace(/\\/g,"/").split("/").at(-1)!.toLowerCase();
      // A substring of a different word (e.g. "drafting") cannot be excluded
      // separately by our glob syntax. Treat it as counterevidence.
      const ambiguous = /[a-z](?:draft|backup)|(?:draft|backup)[a-z]|非草稿|草稿纸/.test(name);
      samples.push({
        mark: valid && !ambiguous && files[d.object]===d.taskId ? mark : undefined,
        tokens:labels.filter(token=>name.includes(token)), suffix:d.fileType,
      });
    } else {
      const entity = valid && d.stableEntity ? store.signalFlows.findEntityByLinkedTarget("matter",d.taskId) : undefined;
      // A linked record may have changed since the task was created.
      const current = entity?.status==="ignored" && entity.sourceId===rule.id && entity.flowId===rule.id
        && opaque(entity.entityKey)===d.object && opaque(entity.lastFingerprint)===d.inputs?.[0];
      samples.push({mark:current ? mark : undefined,tokens:[],statuses:d.statusDigests});
    }
  }
  // A single counterexample (including a resumed item) suppresses the
  // proposal. Older runs of one object cannot count as independent choices.
  function propose(matching:Sample[],patch:TriggerPatch,key:string,description:(n:number)=>string) {
    if (matching.length<3 || matching.some(row=>!row.mark)) return;
    const marks = matching.map(row=>row.mark!).sort((a,b)=>b.at-a.at || actions.indexOf(a)-actions.indexOf(b));
    if (new Set(marks.map(row=>row.object)).size!==marks.length ||
        new Set(marks.map(row=>row.taskId)).size!==marks.length) return;
    return {type:"ignore" as const,patch,reason:description(marks.length),key:opaque("ignore",key),
      at:marks[0].at,taskIds:marks.map(row=>row.taskId)};
  }

  if ("source" in rule) {
    const predicates = rule.filter.fieldPredicates ?? [];
    const possible = statuses.flatMap(({field,value,digest})=>{
      if (predicates.some(p=>p.field.trim().split(".").at(-1)===field)) return [];
      if (rule.source.kind==="feishu_bitable" && rule.source.fieldNames?.length &&
          !rule.source.fieldNames.includes(field)) return [];
      const matching = samples.filter(s=>s.statuses?.includes(digest));
      const result = propose(matching,{fieldPredicates:[...predicates,{field,op:"neq",value}]},digest,
        n=>en ? `You ignored ${n} records with ${field} = ${value}. Skip that status in future?`
          : `你主动忽略了 ${n} 条「${field}」为「${value}」的记录。以后跳过这类记录？`);
      return result ? [result] : [];
    });
    // Several equally plausible fields should never be resolved by ordering.
    return possible.length===1 ? possible[0] : undefined;
  }
  const patterns = rule.globPattern?.split(/[,，\n]/).map(p=>p.trim()).filter(Boolean) ?? [];
  const named = labels.flatMap(token=>{
    if (patterns.some(p=>p.toLowerCase().includes(token))) return [];
    const globPattern = [...patterns,"!exclude:*"+token+"*"].join(",");
    if (globPattern.length>240) return [];
    const result = propose(samples.filter(s=>s.tokens.includes(token)),{globPattern},token,
      n=>en ? `You ignored ${n} files with “${token}” in their names. Skip these in future?`
        : `你主动忽略了 ${n} 个文件名包含「${token}」的文件。以后跳过这类文件？`);
    return result ? [result] : [];
  });
  if (named.length) return named.length===1 ? named[0] : undefined;
  // Never remove the last extension (an empty list means "all files"), or
  // broaden a rejected filename suggestion into excluding the whole format.
  if (patterns.some(p=>!p.startsWith("!exclude:"))) return;
  const types = [...new Set(rule.extensions.map(s=>"."+s.toLowerCase().replace(/^\./,"")))];
  if (types.length<2) return;
  const byType = types.flatMap(suffix=>{
    const matching = samples.filter(s=>s.suffix===suffix);
    if (matching.some(s=>s.tokens.length) || !/^\.[a-z0-9]{1,12}$/.test(suffix)) return [];
    const extensions = types.filter(ext=>ext!==suffix);
    if (!extensions.some(ext=>matchesWatcherFile(rule,"sample"+ext))) return [];
    const result = propose(matching,{extensions},suffix,n=>en
      ? `You ignored ${n} ${suffix} files. Stop watching this file type?`
      : `你主动忽略了 ${n} 个 ${suffix} 文件。以后跳过这个文件类型？`);
    return result ? [result] : [];
  });
  return byType.length===1 ? byType[0] : undefined;
}
