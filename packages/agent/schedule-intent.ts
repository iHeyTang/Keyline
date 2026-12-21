import { delegation, durationMinutes, quantity, requestEnding, revisionText, temporary, uniqueDelegate } from "./revision-language.ts";
import type { DatabaseSync } from "node:sqlite";
import type { AgentStore } from "./store.ts";
import type { TaskSchedule } from "./protocol.ts";
import type { ScheduleRevisionPatch as Patch } from "./schedule-revisions.ts";
import { scheduleEvidenceMatches } from "./schedule-evidence.ts";
import { scheduleClock } from "./background-store.ts";
import { day } from "./proactive-policy.ts";
import { editProactiveDraft } from "./proactive-draft-edit.ts";
import { hasRule, rulesFrom } from "./proactive-refine-rules.ts";

type Source = { taskId?: string; runId?: string };
type Turn = { eventId: string; rootTaskId?: string; at: number; finished: number; text: string; reply: string };
type Change = { patch: Patch; explicit: boolean };
type Suggestion = Change & {
  id: string; current: TaskSchedule; reason: string; evidence: string[]; eventId: string; rootTaskId?: string;
};

// The entire request must parse. A time in a document, a parameter in a quoted
// example or an additional work request must not divert a message into editing.
const lasting = /以后|今后|往后|从现在起|后续|每次|一直|固定|默认|\b(?:going forward|from now on|always)\b/i;
const recurring = /周末(?:就)?(?:不用|不再|不要|别|不)|每(?:个?工作日|天|日|周|星期|小时|早|晚)|\b(?:every|daily|weekly|hourly|weekdays)\b/i;
const management = /定时(?:任务)?|日程|计划任务|执行时间|运行时间|提醒时间|\bschedule\b/i;
const failed = /^(?:抱歉[,， ]*)?(?:(?:我)?(?:目前|暂时|现在)?(?:无法|不能|没法)|失败|操作失败|任务失败|执行失败|请求失败|未能|没能|请先授权|需要你先|重试|I (?:could not|couldn't|can't|cannot)|execution failed)|["']type["']\s*:\s*["'](?:schedule|action|triage)["']/i;
const changeVerb = /改成|改为|改到|改至|调整到|调整为|调到|调成|设为|暂停|停用|恢复|启用|提前|推迟|延后|\b(?:change|reschedule|pause|resume)\b/i;
const ruleWords = /^(?:请你?|麻烦|帮我|以后|往后|今后|后续|从现在起|默认|固定|把|将|这个|这条|这份|该|这项|的|时间|频率|定时任务|定时|日程|计划任务|执行时间|运行时间|提醒时间|报告|任务|规则|都|改成|改为|改到|改至|调整到|调整为|调到|调成|设为|并且|并|\s|(?:please|change|reschedule|the|schedule|to|from now on|going forward|always)\b)+/i;
const weekdayOff = /^周末(?:就)?(?:不用|不要|无需|不再|别|不)(?:再)?(?:发|发送|推送|提醒|通知|执行|运行|检查|汇总|分析)(?:我)?(?:了)?$/;
const exceptionFormat = /(?:只需|只|仅)(?:列出?|列明|保留|显示|展示|输出|报告|汇总)(?:有)?异常(?:的)?(?:数据|项|内容|情况|记录|部分|条目)?/;
const changeNotice = /^(?:(?:只|仅)?(?:在)?(?:结果|内容|数据)?(?:有|发生)?(?:变化|变动|更新)(?:的?时候?|了)?(?:才|再)?|(?:结果|内容|数据)?(?:无|没有|没|不)(?:变化|变动|更新)(?:就)?(?:不再|不用|不要|无需|别|不)(?:再)?)(通知|提醒|推送|(?:来)?打扰|发送|发给我|发|(?:让|叫|唤醒|调用)?(?:伙伴|助手|AI|大模型|模型)(?:分析|处理|工作)?|分析|处理)(?:我)?(?:了)?$/i;

function timing(value: string, current: TaskSchedule): Patch | undefined {
  if (current.cadence === "once" || /\d\s+\d/.test(value)) return;
  if (/[\u4e00-\u9fff]/.test(value)) value = value.replace(/\s+/g, "");
  value = value.replace("半个小时", "半小时").replace(/^每?周一(?:到|至|-)周五/,"工作日").replace(/^((?:每个?)?工作日|每天|每日|每周[一二三四五六日天])的?早(?=[一二三四五六七八九十0-9])/,"$1早上");
  const offset = value.match(/^(?:(?:每天|每日|工作日|每个工作日)(?:都)?)?(提前|推迟|延后)(.+)$/);
  if (offset) {
    const minutes = durationMinutes(offset[2]);
    if (!minutes) return;
    const cadence = value.startsWith("每天") || value.startsWith("每日") ? "daily" : value.includes("工作日") ? "weekdays" : undefined;
    return { ...(cadence ? {cadence} : {}), shiftMinutes: (offset[1] === "提前" ? -1 : 1) * minutes };
  }
  if (/^(每小时|每隔一小时|每隔1小时|hourly|every hour)$/i.test(value)) return { cadence: "hourly" };

  // Use the same clock parser as manual edits, but require an unambiguous
  // interval. Never take the creation UI's default time or inferred weekday.
  const parsed = value.match(/^(每个?工作日|工作日|每天|每日|每早|每晚|每?(?:周|星期)[一二三四五六日天]|weekdays?|daily|every (?:day|weekday|monday|tuesday|wednesday|thursday|friday|saturday|sunday))?\s*(?:at\s+)?((?:早上|上午|中午|下午|晚上|凌晨|傍晚)?(?:[0-9]{1,2}:[0-9]{2}(?:\s*[ap]m)?|[0-9]{1,2}\s*[ap]m|(?:[0-9]{1,2}|[零一二两三四五六七八九十]{1,3})(?:点|时)(?:半|整|一刻|三刻|[0-5]?\d分|[0-5]\d|[一二三四五]?十[一二三四五六七八九]?分)?))?$/i);
  if (!parsed || (!parsed[1] && !parsed[2]) || (!parsed[2] && /每早|每晚/.test(value))) return;
  if (!parsed[1] && current.cadence === "hourly") return;
  if (parsed[2] && /[ap]m$/i.test(parsed[2]) && !/^(?:0?[1-9]|1[012])(?::[0-5][0-9])?\s*[ap]m$/i.test(parsed[2])) return;
  // The draft parser falls back to a default clock for an invalid hour.
  // In a revision “每天八九点” must never become a silent cadence edit.
  const clock = parsed[2]?.match(/^(早上|上午|中午|下午|晚上|凌晨|傍晚)?(.+?)(点|时|:)/);
  if (clock) {
    const hour = clock[2] === "零" ? 0 : quantity(clock[2].replace(/^零(?=[一二两三四五六七八九]$)/, ""));
    const period = clock[1] ?? (parsed[1] === "每早" ? "早上" : parsed[1] === "每晚" ? "晚上" : "");
    if (hour == null || hour > 23 || (/凌晨|早上|上午/.test(period) && hour > 12)
        || (clock[3] === "时" && !/^\d+$/.test(clock[2]))) return;
  }
  const text = value.replace("每晚", "每天晚上").replace("每早", "每天早上");
  try {
    const p = editProactiveDraft("schedule", "", text);
    if (!("time" in p) && !("cadence" in p)) return;
    const { time, cadence, weekday } = p;
    if ((parsed[1] && !cadence) || (parsed[2] && !time) || (cadence === "weekly" && weekday == null)) return;
    return { ...(cadence ? { cadence: cadence as TaskSchedule["cadence"] } : {}), ...(time ? {time} : {}),
      ...(weekday != null ? {weekday} : {}) };
  } catch { return; }
}

function clause(value: string, current: TaskSchedule, store: AgentStore): Patch | undefined {
  const request = value.trim().replace(ruleWords, "");
  const partner = request.match(delegation);
  if (partner && (current.text.trim() || current.playbookId)) {
    const agents = store.workspace.listAgents(false, current.orgId)
      .filter(a => a.orgId === current.orgId && !a.archived);
    const id = uniqueDelegate(partner[1], agents);
    return id ? {targetAgentId:id} : undefined;
  }
  const text = request.replace(requestEnding, "").replace(/一下$/,"").trim();
  if (/^(?:先)?(?:暂停|停用|恢复|启用|重新开启|重新启用|pause|resume)\s*(?:这个|这条|这项|该|the |this )?(?:定时任务|定时|任务|日程|计划任务|规则|运行|schedule)?(?:了)?$/i.test(text)) {
    return { enabled: !/暂停|停用|pause/i.test(text) };
  }
  if (/^(?:仅|只)(?:在本地)?(?:发|发送|推送|通知|提醒)给?我(?:自己)?$|^(?:关闭|取消)外部(?:推送|通知)$/.test(text)) {
    return current.notifyConnectorBindingId && current.notifyExternalChatId ? { disableExternal: true } : undefined;
  }
  const mode = changeNotice.exec(text.replace(/\s+/g,""));
  if (mode || /^only notify (?:me )?on change$/i.test(text)) {
    if (mode && /分析|处理|模型|AI|伙伴|助手/i.test(mode[1])) {
      return current.toolId && (current.text.trim() || current.playbookId) ? {toolGateMode:"on_change"} : undefined;
    }
    return { onlyNotifyOnChange: true };
  }
  if (/^每次(?:都)?(?:通知|提醒|推送)(?:我)?$/.test(text)) return { onlyNotifyOnChange: false };
  if (/^每次(?:都)?(?:让)?(?:伙伴|AI|大模型)?分析$/i.test(text) && current.toolId && (current.text.trim() || current.playbookId))
    return {toolGateMode:"always"};
  // Only a small set of formatting clauses belong in the prompt. Do not
  // convert "only notify on exceptions" into an instruction to the model.
  if (current.text.trim()) {
    const anomalies = text.match(exceptionFormat)?.[0] === text;
    const format = /^(?:(?:请|再|也|要|并|记得|都)*)(?:加上|附上|补上|补充|列出|列明|标注|带上|给出|注明|增加|包含|保留)(?:每(?:项|条)(?:的)?)?(?:负责人|截止时间|截止日期|来源|原文链接|链接|优先级|处理建议|异常原因|环比|同比|结论)(?:(?:和|及|、|与)(?:负责人|截止时间|截止日期|来源|原文链接|链接|优先级|处理建议|异常原因|环比|同比|结论))*$/.test(text);
    if (anomalies || format) {
      const extra = anomalies ? "只列出异常数据" : text;
      const [rule] = rulesFrom(extra, true);
      if ((anomalies && exceptionFormat.test(current.text)) || current.text.includes(extra) || (rule && hasRule(current.text,rule))) return;
      return { text: current.text.trimEnd() + "\n" + extra + "。" };
    }
  }
  if (weekdayOff.test(text)) return current.cadence === "daily" || current.cadence === "weekdays"
    ? { cadence:"weekdays" } : undefined;
  const time = text.replace(/(?:再)?(?:执行|运行|汇总|发送|提醒我?|通知我?|发给我|推送|分析|检查|检测|发)?(?:一次|一遍)?(?:就好|就行|即可|了)?$/,"").trim();
  return timing(time, current);
}

function parse(store: AgentStore, current: TaskSchedule, raw: string): Change | undefined {
  if (!raw.trim() || raw.length > 200 || current.setupRequired?.length || temporary.test(raw) || /临时|一次就好/.test(raw)) return;
  let text = revisionText(raw);
  const title = current.title.normalize("NFKC").trim();
  const named = title.length > 1 && text.includes(title);
  if (named) {
    for (const key of ["「"+title+"」","“"+title+"”",'"'+title+'"',title]) {
      if (text.includes(key)) { text = text.replace(key, "").trim(); break; }
    }
  }
  const permanent = lasting.test(text) || management.test(text);
  const complaint = text.match(/^(?:以后)?(?:执行|运行|提醒)时间太(早|晚)了?\s*,\s*(?=改成|改为|改到|调整到|调到)/);
  if (complaint) text = text.slice(complaint[0].length);
  const patch: Patch = {};
  const parts = text.split(/[,。;!]+/).map(s=>s.trim()).filter(Boolean);
  for (const part of parts) {
    if (/^(?:以后|今后|往后|后续|从现在起|from now on|going forward)$/i.test(part)) continue;
    const next = clause(part, current, store);
    if (!next) return;
    for (const k of Object.keys(next) as (keyof Patch)[]) if (k in patch && patch[k] !== next[k]) return;
    Object.assign(patch, next);
  }
  if (complaint && !patch.time) return;
  // “先暂停一下” can refer to this conversation. Require a schedule,
  // an explicit task or a durable instruction for a persistent switch.
  if (patch.enabled !== undefined && !named && !permanent && !/任务|规则|运行/.test(text)) return;
  if (patch.time && (patch.shiftMinutes || patch.cadence === "hourly")) return;
  if (patch.time || patch.weekday != null || patch.shiftMinutes) {
    const local = new Date(scheduleClock(current.timeZone)(current.startsAt));
    const clock = local.toISOString().slice(11,16);
    if (complaint && patch.time && (complaint[1] === "早" ? patch.time <= clock : patch.time >= clock)) return;
    if (patch.time === clock) delete patch.time;
    if (current.cadence === "weekly" && patch.weekday === local.getUTCDay()) delete patch.weekday;
    if (patch.shiftMinutes) {
      if (patch.weekday != null) return;
      const minutes = local.getUTCHours()*60 + local.getUTCMinutes() + patch.shiftMinutes;
      if (minutes < 0 || minutes >= 1440 || current.cadence==="hourly" && Math.abs(patch.shiftMinutes)>=60) return;
    }
  }
  if (patch.cadence === current.cadence) delete patch.cadence;
  if (patch.enabled === current.enabled) delete patch.enabled;
  if (patch.onlyNotifyOnChange === !!current.onlyNotifyOnChange) delete patch.onlyNotifyOnChange;
  if (patch.toolGateMode === (current.toolGateMode ?? "always")) delete patch.toolGateMode;
  if (patch.targetAgentId === current.targetAgentId) delete patch.targetAgentId;
  if (Object.keys(patch).length === 0) return;
  // A format change by itself (e.g. "改成只列异常项") may concern today's
  // report. Only intercept durable wording or an explicit schedule operation.
  const explicit = permanent || recurring.test(text) || patch.onlyNotifyOnChange !== undefined ||
    patch.toolGateMode !== undefined || patch.enabled !== undefined ||
    (changeVerb.test(text) && (patch.time != null || patch.shiftMinutes != null || patch.cadence != null || patch.weekday != null));
  return { patch, explicit };
}

function localRule(store: AgentStore, orgId: string, id: string, projectId?: string) {
  if (store.workspace.getActiveOrganizationId() !== orgId) return;
  const org = store.workspace.findOrganization(orgId);
  if (!org || org.archived) return;
  if (projectId) {
    const project = store.workspace.findProject(projectId);
    if (!project || project.archived || project.orgId !== orgId) return;
  }
  let rule: TaskSchedule;
  try { rule = store.background.schedule(id); }
  catch { return; } // A historical run may outlive its schedule.
  if (rule.orgId === orgId && (rule.projectId ?? undefined) === projectId) return rule;
}

function taskRule(store: AgentStore, orgId: string, taskId: string) {
  const root = store.background.findTask(taskId);
  if (!root || root.orgId !== orgId || root.taskKind !== "matter" || !root.scheduleId ||
      root.partnerCreation || root.matterPhase !== "completed" || root.status !== "completed" ||
      !(root.disposition === "closed" || root.disposition === "needs_action") ||
      store.hasActiveMatterWork(root.id) || store.workspace.listApprovals({rootTaskId:root.id,status:"pending",limit:1}).length) return;
  if (root.channelId) {
    let channel;
    try { channel = store.workspace.getChannel(root.channelId); }
    catch { return; }
    if (channel.archived || (channel.orgId && channel.orgId !== orgId) || store.connectors.findChannelLinkByChannelId(root.channelId)) return;
  }
  return localRule(store, orgId, root.scheduleId, root.projectId);
}

/** Before sending a plain, local management request, offer a review without running the scheduled work again. */
export function scheduleDirect(store: AgentStore, orgId: string, taskId: string, text: string) {
  const current = taskRule(store,orgId,taskId);
  if (!current) return;
  const change = parse(store,current,text);
  if (change?.explicit) return {current,patch:change.patch};
}

// Take the newest instruction *before* checking eligibility. A later failed,
// cancelled, queued or automatic turn must never expose an older suggestion.
const human = `SELECT b.id AS eventId,t.id AS rootTaskId,m.created_at AS at,b.finished_at AS finished,
    m.body AS text,substr(a.text,1,600) AS reply
  FROM background_tasks t
  JOIN agent_mailbox m ON m.rowid=(
    SELECT m2.rowid FROM agent_mailbox m2 WHERE m2.root_task_id=t.id AND m2.kind='boss_instruction'
    ORDER BY m2.created_at DESC,m2.rowid DESC LIMIT 1)
  JOIN background_tasks b ON b.id=json_extract(CASE WHEN json_valid(m.metadata_json) THEN m.metadata_json END,'$.followupTaskId')
  JOIN runs r ON r.id=b.run_id AND r.background_task_id=b.id
  JOIN messages a ON a.id=r.assistant_id JOIN messages u ON u.id=r.user_id
  WHERE t.org_id=? AND t.schedule_id=? AND t.project_id IS ? AND t.task_kind='matter'
    AND t.status='completed' AND t.matter_phase='completed' AND t.disposition IN ('closed','needs_action')
    AND m.from_agent_id IS NULL AND m.artifact_ids_json='[]' AND length(m.body) BETWEEN 1 AND 200
    AND json_valid(m.metadata_json) AND json_extract(m.metadata_json,'$.triggerKind') IS NULL
    AND json_extract(m.metadata_json,'$.deliveryMode') IN ('queue','interrupt')
    AND json_extract(m.metadata_json,'$.emptyText') IS NOT 1 AND json_extract(m.metadata_json,'$.attachmentNames') IS NULL
    AND b.root_task_id=t.id AND b.parent_task_id=t.id AND b.org_id=t.org_id AND b.project_id IS t.project_id
    AND b.task_kind='followup' AND b.schedule_id IS NULL AND b.request_id LIKE 'boss-instruct:'||t.id||':%'
    AND b.status='completed' AND r.status='completed' AND r.rewound_at IS NULL AND r.parent_run_id IS NULL
    AND u.external_origin_json IS NULL AND u.sender_type='user' AND b.finished_at>=m.created_at
    AND NOT EXISTS (SELECT 1 FROM approval_requests x WHERE (x.root_task_id=t.id OR x.task_id IN (b.id,t.id) OR x.run_id=r.id) AND x.status='pending')
    AND NOT EXISTS (SELECT 1 FROM external_channel_links x WHERE x.channel_id IN (t.channel_id,b.channel_id,m.channel_id))
    AND NOT EXISTS (SELECT 1 FROM channels x WHERE x.id IN (t.channel_id,b.channel_id) AND (x.archived=1 OR x.org_id<>t.org_id))
    AND NOT EXISTS (SELECT 1 FROM messages x WHERE x.run_id IN (t.source_run_id,t.run_id) AND x.external_origin_json IS NOT NULL AND x.role='user')`;

// Direct chats have no schedule link. Require a unique title in the same project
// and a concrete editing request. Never guess by partner, topic or time alone.
function namedTurn(db: DatabaseSync, orgId:string, runId:string) {
  const turn = db.prepare(`SELECT r.id AS eventId, r.request_id AS requestId, r.created_at AS at,
      r.updated_at AS finished, t.project_id AS projectId, m.text, substr(a.text,1,600) AS reply
    FROM runs r JOIN channels c ON c.id=r.channel_id
    JOIN messages m ON m.id=r.user_id JOIN messages a ON a.id=r.assistant_id
    LEFT JOIN background_tasks t ON t.id=r.foreground_task_id
    WHERE r.id=? AND c.org_id=? AND c.archived=0 AND c.kind='direct' AND r.background_only=0
      AND r.rewound_at IS NULL AND r.parent_run_id IS NULL AND r.status='completed'
      AND m.sender_type='user' AND m.external_origin_json IS NULL AND m.attachments='[]' AND length(m.text) BETWEEN 1 AND 200
      AND (r.foreground_task_id IS NULL OR (t.org_id=c.org_id AND t.partner_creation_json IS NULL
        AND t.matter_phase IS NOT 'cancelled' AND t.schedule_id IS NULL))
      AND NOT EXISTS (SELECT 1 FROM external_channel_links x WHERE x.channel_id=c.id)
      AND NOT EXISTS (SELECT 1 FROM approval_requests x WHERE x.run_id=r.id AND x.status='pending')
      AND (r.topic_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM conversation_restarts marker JOIN runs anchor
        ON anchor.id=marker.after_run_id WHERE anchor.channel_id=c.id AND anchor.rowid>=r.rowid))`).get(runId,orgId) as
    (Turn & {projectId:string|null; requestId:string}) | undefined;
  if (!turn || /^(?:watcher|web-watcher|github-watcher|schedule(?:-manual)?|signal(?:-flow)?|connector|webhook|external|sflow|flow|ghwatch|wakeup|automation|cloud-remote|topic|partner-creation):/.test(turn.requestId)
      || !(management.test(turn.text) || (changeVerb.test(turn.text) &&
        /(?:每|工作日|周末|上午|下午|[点时:]|提前|推迟|延后|暂停|停用|恢复|启用|\b(?:daily|weekly|hourly|weekdays?|every|pause|resume)\b)/i.test(turn.text)))) return;
  const ids = db.prepare(`SELECT id FROM task_schedules WHERE org_id=? AND project_id IS ?
    AND length(trim(title))>=2 AND instr(?,trim(title))>0 LIMIT 2`).all(orgId,turn.projectId,turn.text);
  return ids.length ? {turn,id:ids.length === 1 ? String(ids[0].id) : undefined} : undefined;
}

export function isScheduleSource(db: DatabaseSync, orgId:string, source:Source) {
  return source.taskId ? !!db.prepare("SELECT 1 FROM background_tasks WHERE id=? AND org_id=? AND schedule_id IS NOT NULL")
    .get(source.taskId,orgId) : !!source.runId && !!namedTurn(db,orgId,source.runId);
}

function readChange(store:AgentStore, current:TaskSchedule, turn:Turn, now:number) {
  if (!turn.reply.trim() || failed.test(turn.reply.trim()) || turn.finished > now + 60_000 || turn.at < current.createdAt) return;
  return parse(store,current,turn.text);
}

export function scheduleSuggestion(store: AgentStore, orgId:string, source:Source, now:number, db:DatabaseSync, account="local"): Suggestion | undefined {
  if (!!source.taskId === !!source.runId) return;
  let current:TaskSchedule | undefined;
  let turn:Turn | undefined;
  if (source.taskId) {
    current = taskRule(store,orgId,source.taskId);
    if (current) turn = db.prepare(human+" AND t.id=?").get(orgId,current.id,current.projectId ?? null,source.taskId) as Turn | undefined;
  } else {
    const named = namedTurn(db,orgId,source.runId!);
    if (named?.id) {
      turn = named.turn;
      current = localRule(store,orgId,named.id,named.turn.projectId ?? undefined);
    }
  }
  if (!turn || !current || now-turn.finished > day || turn.at < current.updatedAt) return;
  const change = readChange(store,current,turn,now);
  if (!change) return;
  const evidence = [turn.eventId];
  if (!change.explicit) {
    if (!turn.rootTaskId) return;
    const baseLength = current.text.trimEnd().length;
    const previous = db.prepare(human+` AND t.id<>? AND t.updated_at>=? AND m.created_at>=? AND b.finished_at<=?
      ORDER BY m.created_at DESC LIMIT 32`).all(orgId,current.id,current.projectId ?? null,turn.rootTaskId,
        now - 45*day,now - 45*day,turn.at) as unknown as Turn[];
    for (const earlier of previous) {
      if (!earlier.rootTaskId || !scheduleEvidenceMatches(store,account,current,earlier.rootTaskId)) continue;
      const other = readChange(store,current,earlier,now);
      if (!other) continue;
      if (JSON.stringify(other.patch) !== JSON.stringify(change.patch)) {
        if (!other.patch.text || !change.patch.text || Object.keys(other.patch).length !== 1 || Object.keys(change.patch).length !== 1) return;
        const key = (text: string) => rulesFrom(text.slice(baseLength).trim(),true)[0]?.key;
        const previousKey = key(other.patch.text);
        if (!previousKey || previousKey !== key(change.patch.text)) return;
      }
      evidence.push(earlier.eventId);
      break;
    }
    if (evidence.length < 2) return;
  }
  return { ...change,id:current.id,current,evidence,eventId:turn.eventId,rootTaskId:turn.rootTaskId,
    reason:change.explicit ? "已找到原定时任务，确认后才会更改。" : "你在两次运行后提出过相同要求，可以保存到这条定时任务。" };
}
