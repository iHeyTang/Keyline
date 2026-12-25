import { triggerInsight, type InsightRef, type TriggerInsight } from "./trigger-insights.ts";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentStore } from "./store.ts";
import type { ConnectorManager } from "./connectors/connector-manager.ts";
import type { TaskSchedule } from "./protocol.ts";
import { scheduleEvidenceMatches } from "./schedule-evidence.ts";
import { handleScheduleRevision, type ScheduleRevisionPatch } from "./schedule-revisions.ts";
import { scheduleSuggestion, isScheduleSource } from "./schedule-intent.ts";
import type { ProactiveHint, ProactiveKind, ProactiveResource, ProactiveSample, ProactiveSuggestion } from "./proactive-types.ts";
import { day, mayOffer, opaque, readPreferences, recordReaction, type HelpPreferences } from "./proactive-policy.ts";
import { withOrigins } from "./proactive-origin.ts";
import { detectProactiveRefinement } from "./proactive-refine.ts";
import { detectProactive } from "./proactive-detect.ts";

type Source = ProactiveSample & { finished:number; result:string; namesJson?:string; requestId?:string };
type Ticket = {
  scope:string; id:string; topic:string; kind:ProactiveKind | "trigger"; expires:number;
  trigger?:InsightRef; manual?:boolean;
  intent?: "reuse" | "revise"; target?:string;
};
const automation = /^(?:watcher|web-watcher|github-watcher|ghwatch|sflow|schedule(?:-manual)?|signal(?:-flow)?|connector|webhook|external|flow|wakeup|automation|cloud-remote|topic|partner-creation):/;
const kinds = new Set(["shortcut","partner","skill","tool","watcher","schedule"]);
const privateText = /(?:-----BEGIN [A-Z ]*PRIVATE KEY|\bBearer\s+\S+|\bsk-[\w-]{12,}|(?:口令|密钥|验证码|密码|password|secret|access[_ -]?token|API[_ -]?key)\s*[:=：是]\s*\S+)/i;
const manualCard = /["']type["']\s*:\s*["'](?:schedule|playbook|micro_tool|partner_creation|triage|action|connector_qr)["']/i;
const blockedReply = /^(?:抱歉[，, ]*)?(?:操作失败|任务失败|执行失败|请求失败|无法完成|需要你先|请先授权|等待授权|I (?:could not|couldn't|can't|cannot) (?:access|complete|read)|execution failed)/i;

// Optional semantic hint from the current partner's *completed* answer. It can
// describe a preview only. IDs, code, documents and destinations never come from it.
function readHint(text: string): ProactiveHint | undefined {
  const source = /```keyline-card\s*\n([^\x60]{1,3500})```\s*$/i.exec(text)?.[1];
  if (!source) return;
  try {
    const raw = JSON.parse(source);
    if (raw?.type !== "proactive" || !kinds.has(raw.kind)) return;
    const clean = (s:unknown, n:number) => typeof s === "string" && !privateText.test(s)
      ? s.trim().replace(/[\u0000-\u0009\u000b-\u001f]/g," ").slice(0,n) : "";
    const title = clean(raw.title,60), brief = clean(raw.brief,1200);
    if (!title || !brief) return;
    return {kind:raw.kind,title,brief,reason:clean(raw.reason,160),
      cadence:clean(raw.cadence,12),time:clean(raw.time,5)};
  } catch { return; }
}

function normalize(s: Source): ProactiveSample | undefined {
  if (!s.text?.trim() || privateText.test(s.text) || automation.test(s.requestId || "")) return;
  let names: string[] = [];
  try {
    const files = JSON.parse(s.namesJson || "[]");
    names = files.map((f:unknown) => typeof f === "string" ? f : (f as {name?:string})?.name)
      .filter((n:unknown) => typeof n === "string").slice(0,10);
  } catch { /* Corrupt attachment metadata is not evidence. */ }
  return {id:s.id, text:s.text.trim(), at:s.at, names, agentId:s.agentId || undefined, taskId:s.taskId || undefined,
    conversationId:s.conversationId || undefined, channelId:s.channelId || undefined, projectId:s.projectId || undefined, toolId:s.toolId || undefined};
}

const chat = `SELECT r.id, r.created_at AS at, r.updated_at finished, r.request_id requestId, r.agent_id agentId,
  coalesce(r.topic_id,r.channel_id) conversationId, r.channel_id channelId, t.project_id projectId, r.foreground_task_id taskId,
  substr(m.text,1,3000) text, m.attachments namesJson, substr(a.text,-6000) result
  FROM runs r JOIN messages m ON m.id=r.user_id JOIN messages a ON a.id=r.assistant_id
  JOIN channels c ON c.id=r.channel_id AND c.archived=0 AND c.kind='direct' AND c.org_id=?
  LEFT JOIN background_tasks t ON t.id=r.foreground_task_id
  WHERE r.background_only=0 AND r.rewound_at IS NULL AND r.status='completed'
    AND NOT EXISTS (SELECT 1 FROM external_channel_links l WHERE l.channel_id=c.id)
    AND (r.topic_id IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM conversation_restarts marker CROSS JOIN runs anchor ON anchor.id=marker.after_run_id
      WHERE anchor.channel_id=r.channel_id AND anchor.rowid>=r.rowid))
    AND m.sender_type='user' AND m.external_origin_json IS NULL AND r.parent_run_id IS NULL
    AND (r.foreground_task_id IS NULL OR (t.org_id=c.org_id AND t.partner_creation_json IS NULL
      AND t.matter_phase IS NOT 'cancelled' AND t.schedule_id IS NULL))
    AND (t.project_id IS NULL OR EXISTS (SELECT 1 FROM task_projects p WHERE p.id=t.project_id AND p.org_id=c.org_id AND p.archived=0))
    AND NOT EXISTS (SELECT 1 FROM approval_requests q WHERE q.run_id=r.id AND q.status='pending')
    AND NOT EXISTS (SELECT 1 FROM background_tasks b WHERE b.source_run_id=r.id AND b.mode IS NOT 'foreground')`;

const tasks = `SELECT t.id, t.id AS taskId, coalesce(s.saved_at,t.created_at) AS at, t.request_id requestId, t.owner_agent_id agentId,
  t.channel_id channelId, t.project_id projectId, s.tool_id toolId,
  coalesce(s.saved_at,t.finished_at,t.updated_at) finished,
  substr(coalesce(nullif(s.question,''),t.text),1,3000) text,
  substr(coalesce(s.summary,nullif(a.text,''),t.boss_summary,''),-6000) result,
  (SELECT json_group_array(f.name) FROM work_history_inputs i JOIN artifacts f ON f.id=i.artifact_id
    WHERE i.task_id=t.id AND f.org_id=t.org_id AND (s.id IS NULL OR i.origin=s.id)) namesJson
  FROM background_tasks t
  LEFT JOIN runs r ON r.id=t.run_id
  LEFT JOIN messages a ON a.id=r.assistant_id
  LEFT JOIN work_history_snapshots s ON s.id=(SELECT id FROM work_history_snapshots WHERE task_id=t.id ORDER BY saved_at DESC LIMIT 1)
  WHERE t.org_id=? AND t.task_kind='matter' AND t.schedule_id IS NULL AND t.partner_creation_json IS NULL
    AND t.mode IS NOT 'foreground' AND t.status='completed' AND t.matter_phase='completed'
    AND t.disposition IN ('closed','needs_action')
    AND NOT EXISTS (SELECT 1 FROM approval_requests q WHERE (q.root_task_id=t.id OR q.task_id=t.id) AND q.status='pending')
    AND (t.project_id IS NULL OR EXISTS (SELECT 1 FROM task_projects p WHERE p.id=t.project_id AND p.org_id=t.org_id AND p.archived=0))
    AND NOT EXISTS (SELECT 1 FROM external_channel_links l WHERE l.channel_id=t.channel_id)
    AND NOT EXISTS (SELECT 1 FROM channels c WHERE c.id=t.channel_id AND (c.archived=1 OR c.org_id<>t.org_id))
    AND NOT EXISTS (SELECT 1 FROM messages m WHERE (m.run_id=t.source_run_id OR m.run_id=t.run_id)
      AND m.external_origin_json IS NOT NULL AND m.role='user')`;

// Only query in response to the active foreground surface. No polling, model
// invocation, filesystem reads or scanning of external conversations.
export class ProactiveHelp {
  private readonly offered = new Map<string, Ticket>();
  private readonly db: DatabaseSync;
  private readonly store: AgentStore;
  constructor(db: DatabaseSync, store: AgentStore) {
    this.db = db;
    this.store = store;
  }

  canHint(account: string, orgId: string | undefined, requestId: string | undefined): boolean {
    if (!orgId || automation.test(requestId ?? "") || orgId !== this.store.workspace.getActiveOrganizationId()) return false;
    const scope = "local_help." + opaque(account, orgId);
    return this.store.workspace.getWorkspaceSettingJson<HelpPreferences>(scope)?.mode !== "off";
  }

  settings(args:Record<string, unknown>, account:string, now = Date.now()) {
    const orgId = this.store.workspace.getActiveOrganizationId();
    if (!orgId || (args.orgId && args.orgId !== orgId)) return null;
    const scope = "local_help."+opaque(account, orgId);
    const prefs = readPreferences(this.store.workspace.getWorkspaceSettingJson<HelpPreferences>(scope),now);
    if (args.mode !== undefined || args.reset === true) {
      if (args.orgId !== orgId || args.scope !== scope) throw Error("工作区已切换，请重新打开设置。");
      if (args.mode === "off" || args.mode === "smart" || args.mode === "prepare") {
        if (prefs.mode === "off" && args.mode !== "off") prefs.triggerAfter = now;
        prefs.mode = args.mode;
      }
      if (args.reset === true) { prefs.muted = []; prefs.recent = []; }
      this.store.workspace.setWorkspaceSettingJson(scope, prefs);
      this.offered.clear();
    }
    const dismissed = prefs.recent.filter(item => item.action==="later" && now-(item.dismissedAt ?? item.at)<14*day).length;
    return {orgId,scope,mode:prefs.mode,muted:prefs.muted.length+dismissed};
  }

  private samples(orgId:string, target:{runId?:string;taskId?:string}, now:number) {
    const run = target.runId;
    const current = this.db.prepare(run ? chat+" AND r.id=?" : tasks+" AND t.id=?")
      .get(orgId,run || target.taskId!) as Source | undefined;
    if (!current || (run && now-current.finished>day) || !normalize(current)) return;
    const from = now - 45*day;
    const group = current.projectId ?? null;
    const history = [
      ...this.db.prepare(chat+" AND t.project_id IS ? AND r.created_at>=? AND r.created_at<=? ORDER BY r.created_at DESC LIMIT 64")
        .all(orgId,group,from,now),
      ...this.db.prepare(tasks+" AND t.project_id IS ? AND t.updated_at>=? ORDER BY t.updated_at DESC LIMIT 64")
        .all(orgId,group,from),
    ] as unknown as Source[];
    // The model-facing followup task contains generated instructions, old
    // answers and document context. Only the human mailbox entry is evidence.
    // Resolve followups for the bounded set of already eligible roots so a
    // correction on another independent task can be recognised as repeated.
    const roots = new Map(history.filter(s => s.taskId === s.id && !!normalize(s)).map(s => [s.id,s]));
    if (!run && !roots.has(current.id)) {
      roots.set(current.id,current);
      history.push(current);
    }
    if (roots.size) {
      const turns = this.db.prepare(`SELECT b.id,b.request_id requestId,b.root_task_id taskId,
          b.finished_at finished,b.created_at AS at,b.assignee_agent_id agentId,
          CASE WHEN b.request_id LIKE 'boss-instruct:%'
            AND json_extract(m.metadata_json,'$.triggerKind') IS NULL
            AND json_extract(m.metadata_json,'$.deliveryMode') IN ('queue','interrupt')
            AND json_extract(m.metadata_json,'$.emptyText') IS NOT 1
            THEN substr(m.body,1,3000) ELSE '' END text,
          substr(a.text,-6000) result
        FROM agent_mailbox m
        JOIN background_tasks b ON b.id=json_extract(CASE WHEN json_valid(m.metadata_json) THEN m.metadata_json END,'$.followupTaskId')
        JOIN runs r ON r.id=b.run_id JOIN messages a ON a.id=r.assistant_id
        WHERE m.root_task_id IN (SELECT value FROM json_each(?))
          AND m.kind='boss_instruction' AND m.from_agent_id IS NULL
          AND b.root_task_id=m.root_task_id AND b.org_id=? AND b.project_id IS ?
          AND b.task_kind='followup' AND b.status='completed' AND b.schedule_id IS NULL
          AND b.finished_at>=? AND b.finished_at<=? AND r.status='completed' AND r.rewound_at IS NULL
        ORDER BY m.root_task_id IS ? DESC,b.finished_at DESC,m.rowid DESC LIMIT 96`)
        .all(JSON.stringify([...roots.keys()]),orgId,group,from,now,run ? null : current.id) as unknown as Source[];
      let latest: Source | undefined;
      for (const turn of turns) {
        const root = roots.get(turn.taskId!);
        if (!root || turn.at < root.at) continue;
        const sample = {...root,...turn,agentId:turn.agentId || root.agentId};
        if (!run && root.id === current.id) latest ??= sample;
        history.push(sample);
      }
      if (latest) return {current:latest, history};
    }
    return {current,history};
  }

  private inventory(orgId:string, projectId?:string): ProactiveResource[] {
    const {workspace,background} = this.store;
    const resources:ProactiveResource[] = [];
    const agents = workspace.listAgents(false,orgId).filter(a => a.orgId === orgId && !a.archived);
    for (const a of agents) resources.push({kind:"partner",id:a.id,title:a.name,description:a.description,
      input:a.systemPrompt,editable:true});
    for (const t of workspace.listTools({enabledOnly:true})) resources.push({kind:"tool",id:t.id,slug:t.slug,title:t.title,
      description:[t.description,...(t.keywords??[])].join(" ").slice(0,600)});
    for (const c of workspace.listQuickActions()) {
      if (c.kind !== "agent_prompt" || !c.promptTemplate || (c.projectId && c.projectId !== projectId)) continue;
      if (c.agentId && !agents.some(a => a.id === c.agentId)) continue;
      if (c.channelId && !this.db.prepare("SELECT 1 FROM channels WHERE id=? AND org_id=? AND archived=0")
        .get(c.channelId, orgId)) continue;
      resources.push({kind:"shortcut",id:c.id,title:c.title,description:c.description,projectId:c.projectId,
        slug:c.slashSlug,agentId:c.agentId,input:c.promptTemplate,editable:!c.isBuiltin});
    }
    // Avoid hydrating skill packages or reading documents to identify duplicates.
    for (const row of this.db.prepare("SELECT id,name,description FROM agent_skills WHERE enabled=1").all())
      resources.push({kind:"skill",id:String(row.id),title:String(row.name),description:String(row.description ?? "")});
    for (const s of background.schedules(undefined,orgId)) {
      if ((s.projectId??undefined)===projectId) resources.push({kind:"schedule",id:s.id,title:s.title,
        description:s.text,toolId:s.toolId,enabled:s.enabled,projectId});
    }
    for (const w of background.listWatchers(orgId)) {
      if ((w.projectId??undefined)===projectId) resources.push({kind:"watcher",id:w.id,title:w.title,
        description:w.promptTemplate,toolId:w.toolId,enabled:w.enabled,projectId});
    }
    return resources;
  }

  // These receipts share the existing per-account retention and reset policy.
  // Opening an editor or attempting a trial never counts as applying a change.
  revisionOutcome(args: Record<string,unknown>, account:string, revision?:string,
    trigger?:{target:string;before:string;after:string}) {
    const orgId = this.store.workspace.getActiveOrganizationId();
    if (!orgId || args.orgId !== orgId) return;
    const now = Date.now();
    const scope = "local_help."+opaque(account,orgId);
    const prefs = readPreferences(this.store.workspace.getWorkspaceSettingJson<HelpPreferences>(scope),now);
    if (prefs.mode === "off") return;
    const ticket = typeof args.ticket==="string" ? this.offered.get(args.ticket) : undefined;
    const target = trigger?.target ?? opaque(args.kind,args.id);
    if (args.action === "restore") {
      const applied = [...prefs.recent].reverse().find(r=>r.target===target && !r.restoredAt &&
        (trigger ? r.appliedConfig===trigger.before : r.appliedRevision===args.revision));
      if (!applied) return;
      applied.restoredAt = now;
    } else {
      if (!ticket || ticket.scope !== scope || ticket.intent !== "revise" || ticket.target !== target
          || ticket.expires < now || (args.action!=="trial" && args.action!=="apply")) return;
      const {id,topic,kind,intent} = ticket;
      if (!recordReaction(prefs,{id,topic,kind,intent,target,manual:ticket.manual,at:now,action:args.action==="trial"?"tried":"saved"})) return;
      const item = prefs.recent.find(r=>r.id===id)!;
      if (args.action==="trial") item.comparedAt=now;
      else { item.appliedAt=now; item.appliedRevision=revision; if (trigger) item.appliedConfig=trigger.after; }
    }
    this.store.workspace.setWorkspaceSettingJson(scope,prefs);
  }

  // All automatic suggestions share the same quiet periods, including the automation center.
  // The patch and the user correction stay out of the preference ledger.
  scheduleOffer(account:string, current:TaskSchedule, revision:string, patch:ScheduleRevisionPatch,
    reason:string, eventId:string, explicit:boolean, evidence:string[], now:number, locale?:unknown) {
    const orgId = this.store.workspace.getActiveOrganizationId();
    if (!orgId || current.orgId !== orgId) return null;
    const scope = "local_help."+opaque(account,orgId);
    const prefs = readPreferences(this.store.workspace.getWorkspaceSettingJson<HelpPreferences>(scope),now);
    const kind = "schedule";
    const target = opaque(kind,current.id);
    const topic = opaque("schedule-change",current.id);
    const id = opaque(eventId,topic);
    if (!mayOffer(prefs,{id,topic,kind},now)) return null;
    const ticket = randomUUID();
    this.offered.set(ticket,{scope,id,topic,kind,expires:now+day,intent:"revise",target});
    if (this.offered.size>96) this.offered.delete(this.offered.keys().next().value!);
    const last = prefs.recent.filter(item => item.topic===topic).at(-1);
    const collapsed = last?.action === "collapsed" && now-last.at < day;
    const description = locale !== "en-US" ? reason
      : explicit ? "Review the new settings before changing this schedule."
      : evidence.length ? "You made similar requests on different runs of this schedule."
      : "Recent runs repeated results. Check which ones would change.";
    return { ticket, mode:prefs.mode, collapsed, projectId:current.projectId,
      schedule:{ revision,patch,explicit },
      suggestion: { kind, intent:"revise", existingId:current.id, title:current.title, key:topic,
        reason:description,brief:"",evidence:evidence.map(item => opaque(item)) } satisfies ProactiveSuggestion };
  }

  private triggerOffer(ref:InsightRef, account:string, prefs:HelpPreferences, scope:string, now:number,
    en:boolean, manager?:ConnectorManager,manual=false):TriggerInsight|null {
    if (ref.taskId!==undefined && (!ref.taskId || typeof ref.taskId!=="string")) return null;
    try {
      const item=triggerInsight(this.store,this.db,account,ref,now,en,prefs.triggerAfter ?? 0,manager);
      if (!item || prefs.mode==="off") return null;
      const {eventId:id,topic,target,...suggestion}=item;
      const kind="trigger";
      if (!mayOffer(prefs,{id,topic,kind,manual},now)) return null;
      // Returning to a task is not a new opportunity. The same suggestion remains
      // reachable from its rule until the user dismisses it, at no extra cost.
      if (!manual && prefs.recent.some(r=>r.id===id && (ref.taskId || r.manual))) return null;
      const ticket=randomUUID();
      this.offered.set(ticket,{scope,id,topic,kind,expires:now+day,intent:"revise",target,trigger:ref,manual});
      if (this.offered.size>96) this.offered.delete(this.offered.keys().next().value!);
      return {ticket,mode:prefs.mode,...suggestion};
    } catch { return null; }
  }

  // Recheck attribution as well as the editable revision. A new correction,
  // re-follow or a dismissal in another window can invalidate a suggested edit.
  validateTriggerOffer(args:Record<string,unknown>,account:string,manager?:ConnectorManager) {
    const ticket=typeof args.insightTicket==="string" && this.offered.get(args.insightTicket);
    const now=Date.now(), scope="local_help."+opaque(account,args.orgId);
    const prefs=readPreferences(this.store.workspace.getWorkspaceSettingJson(scope),now);
    const stale=()=>new Error("规则或建议依据已变化，请查看最新设置。");
    if (!ticket || !ticket.trigger || ticket.expires<now || ticket.scope!==scope ||
        ticket.trigger.id!==args.id || ticket.trigger.kind!==args.kind ||
        !mayOffer(prefs,ticket,now)) throw stale();
    const item=triggerInsight(this.store,this.db,account,ticket.trigger,now,false,prefs.triggerAfter ?? 0,manager);
    if (!item || item.eventId!==ticket.id || item.plan.revision!==args.revision) throw stale();
    const field=item.type==="handoff" ? "targetAgentId" : item.type==="batch" ? "batchWindowSec"
      : item.type==="gate" ? "toolGateMode" : undefined;
    if (field && (args.scope!=="rule" || !args.patch || Object.keys(args.patch).length!==1 ||
        !Object.hasOwn(args.patch,field))) throw stale();
    if (item.type==="handoff" && item.plan.intent.scope==="rule" &&
        (args.patch as {targetAgentId?:string}|undefined)?.targetAgentId!==item.plan.intent.patch.targetAgentId)
      throw new Error("请从原规则的完整设置中选择其他伙伴。");
    if (item.type==="tool" && args.action!=="try_tool" && args.action!=="save_tool") {
      const patch=args.patch as Record<string,unknown>|undefined;
      if (!item.tool || !patch?.toolId || Object.keys(patch).length!==1 ||
          (patch.toolId!==item.tool.existingId && !item.tool.options?.some(o=>o.id===patch.toolId))) throw stale();
    }
    return item;
  }

  request(args:Record<string,unknown>, account:string, now = Date.now(), manager?:ConnectorManager) {
    const orgId = this.store.workspace.getActiveOrganizationId();
    if (!orgId || orgId !== args.orgId) return null;
    const scope = "local_help."+opaque(account,orgId);
    const prefs = readPreferences(this.store.workspace.getWorkspaceSettingJson<HelpPreferences>(scope),now);
    if (prefs.mode === "off") return null;
    if (typeof args.ticket === "string") {
      const ticket = this.offered.get(args.ticket);
      const action = args.action;
      if (!ticket || ticket.scope !== scope || ticket.expires < now ||
        (action !== "shown" && action !== "later" && action !== "never" && action !== "tried" && action !== "collapsed" && action !== "saved")) return null;
      const {topic,id,kind,intent,target}=ticket;
      if (ticket.trigger && action==="saved") return null; // Only a successful host apply counts.
      if (!recordReaction(prefs,{id,topic,kind,intent,target,manual:ticket.manual,at:now,action})) return null;
      this.store.workspace.setWorkspaceSettingJson(scope,prefs);
      return {ok:true};
    }
    if (args.action==="trigger_insight") {
      if ((args.kind!=="watcher" && args.kind!=="signal_flow") || typeof args.id!=="string") return null;
      return this.triggerOffer({orgId,id:args.id,kind:args.kind,taskId:args.taskId as string|undefined},
        account,prefs,scope,now,args.locale==="en-US",manager,args.manual===true && !args.taskId);
    }
    const runId = typeof args.runId === "string" ? args.runId : undefined;
    const taskId = typeof args.taskId === "string" ? args.taskId : undefined;
    if (!!runId === !!taskId) return null;
    const source = {runId,taskId};
    const proposed = scheduleSuggestion(this.store,orgId,source,now,this.db,account);
    if (proposed) {
      const { current,patch,reason,explicit,evidence,eventId,rootTaskId } = proposed;
      if (rootTaskId && !scheduleEvidenceMatches(this.store,account,current,rootTaskId)) return null;
      try {
        const detail = handleScheduleRevision(this.store,{action:"get",orgId,id:current.id},account,manager);
        if ("current" in detail) return this.scheduleOffer(account,current,detail.revision,patch,reason,eventId,explicit,evidence,now,args.locale);
      } catch { /* An incomplete, moved or sensitive configuration cannot be suggested. */ }
      return null;
    }
    if (isScheduleSource(this.db,orgId,source)) return null;
    const inputs = this.samples(orgId,source,now);
    if (!inputs) return null;
    const {current:row,history} = inputs;
    if (now-row.finished > day || row.finished > now + 60_000 || !row.result?.trim() || manualCard.test(row.result)
        || blockedReply.test(row.result.trim())) return null;
    const current = normalize(row);
    if (!current) return null;
    const result = row.result.replace(/```keyline-card[\s\S]*?```/gi,"").trim();
    if (!result) return null;
    // Do not feed past answers, raw attachments, executable instructions or account secrets to the matcher.
    if (!privateText.test(result)) current.result = result.slice(0,1600);
    const prior = history.filter(h => h.id !== current.id && h.at <= current.at && h.result && !blockedReply.test(h.result.trim()))
      .map(normalize).filter((h):h is ProactiveSample => !!h).sort((a,b)=>a.at-b.at);
    const resources = this.inventory(orgId,current.projectId);
    // Attribute actual later completed work only, never a click on "open".
    const used = (kind:ProactiveKind,id:string) => {
      const target = opaque(kind,id);
      const latest = prefs.recent.filter(r => r.target===target).at(-1);
      if (!latest || latest.usedAt || latest.restoredAt || (latest.appliedAt ?? latest.at) >= current.at
          || (!latest.appliedAt && (latest.intent!=="reuse" || latest.action!=="tried"))) return;
      latest.usedAt = row.finished;
      this.store.workspace.setWorkspaceSettingJson(scope,prefs);
    };
    if (current.agentId) used("partner",current.agentId);
    if (current.toolId) used("tool",current.toolId);
    const prepared = withOrigins({current,history:prior,now,locale:args.locale === "en-US" ? "en-US" : "zh-CN",
      hint:readHint(row.result),resources}, id => used("shortcut",id));
    if (!prepared) return null;
    const suggestion = detectProactiveRefinement(prepared) ?? (prepared.current.shortcutId ? undefined : detectProactive(prepared));
    if (!suggestion) return null;
    const existing = suggestion.existingId && resources.find(r => r.kind===suggestion.kind && r.id===suggestion.existingId);
    if (suggestion.intent && (!existing || (suggestion.intent==="revise" && !existing.editable))) return null;
    const topic = opaque(current.projectId,suggestion.key);
    const id = opaque(current.id,topic);
    const kind = suggestion.kind;
    if (!mayOffer(prefs,{id,topic,kind},now)) return null;
    const ticket = randomUUID();
    this.offered.set(ticket,{scope,id,topic,kind,expires:now+day,intent:suggestion.intent,
      target:existing ? opaque(kind,existing.id) : undefined});
    if (this.offered.size>96) this.offered.delete(this.offered.keys().next().value!);
    const last = prefs.recent.filter(item => item.topic === topic).at(-1);
    const collapsed = last?.action === "collapsed" && now-last.at < day;
    return {ticket,mode:prefs.mode,collapsed,projectId:existing && suggestion.intent === "revise" ? existing.projectId : current.projectId,channelId:current.channelId,agentId:current.agentId,
      suggestion:{...suggestion,evidence:suggestion.evidence.map(e=>opaque(e))}};
  }
}
