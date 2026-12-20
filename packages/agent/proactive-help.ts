import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentStore } from "./store.ts";
import type { ProactiveHint, ProactiveKind, ProactiveResource, ProactiveSample } from "./proactive-types.ts";
import { day, mayOffer, opaque, readPreferences, recordReaction, type HelpPreferences } from "./proactive-policy.ts";
import { detectProactive } from "./proactive-detect.ts";

type Source = ProactiveSample & { finished:number; result:string; namesJson?:string; requestId?:string };
type Ticket = { scope:string; id:string; topic:string; kind:ProactiveKind; expires:number };
const automation = /^(?:watcher|web-watcher|github-watcher|schedule(?:-manual)?|signal(?:-flow)?|connector|webhook|external|flow|wakeup|automation|cloud-remote|topic|partner-creation):/;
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
      SELECT 1 FROM conversation_restarts marker JOIN runs anchor ON anchor.id=marker.after_run_id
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
      if (args.mode === "off" || args.mode === "smart" || args.mode === "prepare") prefs.mode = args.mode;
      if (args.reset === true) { prefs.muted = []; prefs.recent = []; }
      this.store.workspace.setWorkspaceSettingJson(scope, prefs);
      this.offered.clear();
    }
    const dismissed = prefs.recent.filter(item => item.action==="later" && now-item.at<14*day).length;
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
    // Use the actual user instruction, not the model-facing generated follow-up prompt.
    if (!run) {
      const turns = this.db.prepare(`SELECT b.id,b.request_id requestId,b.finished_at finished,b.created_at AS at,
          substr(m.body,1,3000) text,substr(a.text,-6000) result
        FROM agent_mailbox m JOIN background_tasks b ON b.id=json_extract(CASE WHEN json_valid(m.metadata_json) THEN m.metadata_json END,'$.followupTaskId')
        JOIN runs r ON r.id=b.run_id JOIN messages a ON a.id=r.assistant_id
        WHERE m.root_task_id=? AND m.kind='boss_instruction' AND b.org_id=? AND b.root_task_id=m.root_task_id
          AND b.task_kind='followup' AND b.status='completed' AND b.finished_at>=?
        ORDER BY b.finished_at DESC LIMIT 16`).all(current.id,orgId,from) as unknown as Source[];
      for (const turn of turns) history.push({...current,...turn});
      if (turns[0] && turns[0].at >= current.at) Object.assign(current,turns[0]);
    }
    return {current,history};
  }

  private inventory(orgId:string, projectId?:string): ProactiveResource[] {
    const {workspace,background} = this.store;
    const resources:ProactiveResource[] = [];
    for (const a of workspace.listAgents(false,orgId)) resources.push({kind:"partner",id:a.id,title:a.name,description:a.description});
    for (const t of workspace.listTools({enabledOnly:true})) resources.push({kind:"tool",id:t.id,slug:t.slug,title:t.title,
      description:[t.description,...(t.keywords??[])].join(" ").slice(0,600)});
    for (const c of workspace.listQuickActions()) {
      if (!c.projectId || c.projectId===projectId) resources.push({kind:"shortcut",id:c.id,title:c.title,description:c.description,projectId:c.projectId});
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

  request(args:Record<string,unknown>, account:string, now = Date.now()) {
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
      const {topic,id,kind}=ticket;
      if (!recordReaction(prefs,{id,topic,kind,at:now,action})) return null;
      this.store.workspace.setWorkspaceSettingJson(scope,prefs);
      return {ok:true};
    }
    const runId = typeof args.runId === "string" ? args.runId : undefined;
    const taskId = typeof args.taskId === "string" ? args.taskId : undefined;
    if (!!runId === !!taskId) return null;
    const inputs = this.samples(orgId,{runId,taskId},now);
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
    const suggestion = detectProactive({current,history:prior,now,locale:args.locale === "en-US" ? "en-US" : "zh-CN",
      hint:readHint(row.result),resources:this.inventory(orgId,current.projectId)});
    if (!suggestion) return null;
    const topic = opaque(current.projectId,suggestion.key);
    const id = opaque(current.id,topic);
    const kind = suggestion.kind;
    if (!mayOffer(prefs,{id,topic,kind},now)) return null;
    const ticket = randomUUID();
    this.offered.set(ticket,{scope,id,topic,kind,expires:now+day});
    if (this.offered.size>96) this.offered.delete(this.offered.keys().next().value!);
    const last = prefs.recent.filter(item => item.topic === topic).at(-1);
    const collapsed = last?.action === "collapsed" && now-last.at < day;
    return {ticket,mode:prefs.mode,collapsed,projectId:current.projectId,channelId:current.channelId,agentId:current.agentId,
      suggestion:{...suggestion,evidence:suggestion.evidence.map(e=>opaque(e))}};
  }
}
