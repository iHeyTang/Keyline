import type { DatabaseSync } from "node:sqlite";
import type { AgentStore } from "./store.ts";
import { day } from "./proactive-policy.ts";
import { usefulTurn } from "./proactive-refine-rules.ts";
import { sourceKey, triggerConfigKey, type TriggerRule, type triggerDecisions } from "./trigger-evidence.ts";
import type { TriggerPatch } from "./trigger-intent.ts";

// A repeated follow-up may be a preference about the output. It may never
// become arbitrary new instructions, or change routing, permissions or timing.
type Field = [key:string, zh:string, en:string, aliases:RegExp];
const fields:Field[] = [
  ["owner", "负责人", "owners", /负责人|责任人|经办人|执行人|\b(?:owners?|assignees?)\b/i],
  ["deadline", "截止日期", "deadlines", /截止日期|截止时间|截止日|完成期限|截止期限|\b(?:deadlines?|due dates?)\b/i],
  ["priority", "优先级", "priorities", /优先级|优先顺序|\bpriorit(?:y|ies)\b/i],
  ["source", "来源", "sources", /数据来源|信息来源|来源|\bsources?\b/i],
  ["link", "原文链接", "source links", /原文链接|来源链接|\bsource links?\b/i],
  ["conclusion", "结论", "conclusions", /结论|\bconclusions?\b/i],
  ["action", "处理建议", "recommended actions", /处理建议|解决建议|\brecommended actions?\b/i],
  ["risk", "风险条款", "risky clauses", /风险条款|高风险条款|\brisky clauses?\b/i],
  ["exception", "异常原因", "reasons for exceptions", /异常原因|异常的原因|\breasons for exceptions\b/i],
  ["yoy", "同比", "year-over-year comparisons", /同比|同比变化|同比分析|\b(?:yoy|year-over-year comparisons?)\b/i],
  ["period", "环比", "comparisons with the previous period", /环比|环比变化|环比分析|\bcomparisons? with the previous period\b/i],
  ["mistakes", "错题原因", "reasons for incorrect answers", /错题原因|出错原因|\breasons for incorrect answers\b/i],
  ["palette", "配色", "color palette", /配色|配色方案|\bcolou?r palette\b/i],
  ["font", "字体", "fonts", /字体|字体信息|\bfonts?\b/i],
  ["repro", "复现步骤", "steps to reproduce", /复现步骤|重现步骤|\bsteps to reproduce\b/i],
  ["titles", "三个备选标题", "three alternative titles", /[3三]个(?:备选)?标题|\b(?:three|3) (?:alternative )?titles\b/i],
];
const aliases = fields.map(([, , , re])=>new RegExp("^(?:"+re.source+")$", "i"));
const addition = /^(?:补充|补齐|补上|加上|加一下|附上|带上|列出|给出|给|增加|添加|注明|标注|标明|列明|写明|保留|整理)(?:一下)?(?:每(?:项|条)的?)?(.+)$/;
const postfix = /^(?:把|将)?(.+?)(?:也|都)?(?:补上|加上|列出来|列出|写上|标明|带上|补充一下)$/;
const english = /^(?:please )?(?:add|include|show|list|keep|give|provide) (?:the )?(.+)$/i;

function topics(raw:string) {
  const text = raw.normalize("NFKC").trim().replace(/[。.!]+$/,"").trim();
  const zh = text.replace(/^(?:请你|请|帮我|麻烦|记得|再|也|顺便|还要|还需)+/,"").replace(/(?:吧|一下)$/,"");
  const list = (english.exec(text) ?? addition.exec(zh) ?? postfix.exec(zh))?.[1];
  if (!list) return;
  const names = list.split(/\s*(?:和|及|、|与|,|以及|\band\b)\s*/i);
  if (names.length>4) return;
  const selected = new Set<number>();
  for (const name of names) {
    const index = aliases.findIndex(re=>re.test(name));
    if (index<0 || selected.has(index)) return;
    selected.add(index);
  }
  return fields.filter((_,i)=>selected.has(i));
}

// Select the two newest distinct roots *before* filtering for eligibility.
// A failed, automated or contradictory last instruction must never revive a
// stale pair of successes. Use only the original local mailbox body, never
// generated follow-up prompts (which also contain external content).
const turns = `WITH latest AS (
  SELECT m.rowid AS mid, m.root_task_id AS root
  FROM json_each(?) roots JOIN agent_mailbox m ON m.rowid=(
      SELECT m2.rowid FROM agent_mailbox m2
      WHERE m2.root_task_id=roots.value AND m2.kind='boss_instruction'
      ORDER BY m2.created_at DESC,m2.rowid DESC LIMIT 1)
  ORDER BY m.created_at DESC,m.rowid DESC LIMIT 2
)
SELECT t.id AS taskId, m.rowid AS mid, m.created_at AS at, b.finished_at AS finished, m.body AS text,
       substr(a.text,1,600) AS result, b.assignee_agent_id AS partner
FROM latest JOIN agent_mailbox m ON m.rowid=latest.mid
JOIN background_tasks t ON t.id=latest.root
JOIN runs base ON base.id=t.run_id AND base.background_task_id=t.id
  AND base.status='completed' AND base.rewound_at IS NULL
JOIN background_tasks b ON b.id=json_extract(CASE WHEN json_valid(m.metadata_json) THEN m.metadata_json END,'$.followupTaskId')
JOIN runs r ON r.id=b.run_id AND r.background_task_id=b.id
JOIN messages a ON a.id=r.assistant_id JOIN messages u ON u.id=r.user_id
WHERE t.org_id=? AND t.project_id IS ? AND t.task_kind='matter' AND t.schedule_id IS NULL
  AND t.partner_creation_json IS NULL AND t.status='completed' AND t.matter_phase='completed'
  AND t.disposition IN ('closed','needs_action') AND t.mode IS NOT 'foreground'
  AND t.finished_at<=m.created_at AND m.from_agent_id IS NULL AND m.artifact_ids_json='[]' AND length(m.body) BETWEEN 1 AND 120
  AND json_valid(m.metadata_json) AND json_extract(m.metadata_json,'$.triggerKind') IS NULL
  AND json_extract(m.metadata_json,'$.interveningAgentId') IS NULL AND json_extract(m.metadata_json,'$.workRelations') IS NULL
  AND json_extract(m.metadata_json,'$.deliveryMode') IN ('queue','interrupt')
  AND json_extract(m.metadata_json,'$.emptyText') IS NOT 1 AND json_extract(m.metadata_json,'$.attachmentNames') IS NULL
  AND b.root_task_id=t.id AND b.parent_task_id=t.id AND b.org_id=t.org_id AND b.project_id IS t.project_id
  AND b.task_kind='followup' AND b.schedule_id IS NULL AND b.request_id LIKE 'boss-instruct:'||t.id||':%'
  AND b.assignee_agent_id=coalesce(t.owner_agent_id,t.assignee_agent_id)
  AND b.status='completed' AND r.status='completed' AND r.rewound_at IS NULL AND r.parent_run_id IS NULL
  AND u.external_origin_json IS NULL AND u.sender_type='user' AND u.attachments='[]' AND b.finished_at>=m.created_at
  AND NOT EXISTS (SELECT 1 FROM approval_requests x WHERE (x.root_task_id=t.id OR x.task_id IN (b.id,t.id) OR x.run_id=r.id) AND x.status='pending')
  AND NOT EXISTS (SELECT 1 FROM external_channel_links x WHERE x.channel_id IN (t.channel_id,b.channel_id,m.channel_id))
  AND NOT EXISTS (SELECT 1 FROM channels x WHERE x.id IN (t.channel_id,b.channel_id) AND (x.archived=1 OR x.org_id<>t.org_id))
  AND NOT EXISTS (SELECT 1 FROM messages x WHERE x.run_id IN (t.source_run_id,t.run_id) AND x.external_origin_json IS NOT NULL AND x.role='user')
ORDER BY b.finished_at DESC,m.rowid DESC`;

type Turn = {taskId:string;mid:number;at:number;finished:number;text:string;result:string;partner:string};
const failed = /(?:无法|不能|未能|没有|还没|尚未|暂未|没法)(?:完成|补|加|提供|处理|执行|读取)|请先授权|等待授权|操作失败|任务失败|执行失败|抱歉|需要你先|请先提供|还需你|暂时无法|未成功|没能|我会在|我将会|\b(?:couldn't|cannot|unable to|failed to|could not|not yet)\b/i;

export function correctionCandidate(store:AgentStore, rule:TriggerRule, decisions:ReturnType<typeof triggerDecisions>,
  now:number, en:boolean, db:DatabaseSync) {
  if (!rule.enabled || !rule.orgId || store.workspace.getActiveOrganizationId()!==rule.orgId) return;
  const flow = "source" in rule;
  const owner = flow ? rule.target : rule;
  if ("kind" in owner && (owner.kind!=="create_matter" && owner.kind!=="wake_or_create_matter" || owner.projectRouteRules?.length)) return;
  const prompt = owner.promptTemplate?.trimEnd();
  if (!prompt || owner.playbookId || flow && rule.filter.packBinding?.pending) return;
  const config = triggerConfigKey(rule), source = sourceKey(rule);
  const roots = new Map<string,number>();
  for (const d of decisions) {
    if (!d.taskId || d.count || d.outcome!=="dispatched" || d.source!==source || d.config!==config
        || d.at>now || d.at<now-30*day || d.at<rule.createdAt) continue;
    roots.set(d.taskId,d.at);
  }
  if (roots.size<2) return;
  const projectId = "kind" in owner ? owner.projectId ?? rule.projectId : rule.projectId;
  const rows = db.prepare(turns).all(JSON.stringify([...roots.keys()]),rule.orgId,projectId??null) as unknown as Turn[];
  if (rows.length!==2 || rows[0].partner!==rows[1].partner) return;
  const [latest,previous] = rows;
  if (previous.finished>latest.at) return;
  for (const row of rows) {
    if (row.at<roots.get(row.taskId)! || row.finished>now || !row.result.trim() || !usefulTurn({...row,id:row.taskId})
      || failed.test(row.result) || store.hasActiveMatterWork(row.taskId)) return;
    const origin = store.background.findTask(row.taskId)?.automationSource;
    if (origin?.ruleId!==rule.id || origin.kind!==(flow?"signal_flow":"watcher")) return;
  }
  const current = topics(latest.text), prior = topics(previous.text);
  if (!current || !prior || current.length!==prior.length || current.some((field,i)=>field!==prior[i])) return;
  // A reversal on the newest root between the two corrections invalidates
  // the pair. Repeating an edit on one root still only counts once.
  const intervening = db.prepare(`SELECT substr(body,1,200) AS text FROM agent_mailbox
    WHERE root_task_id=? AND kind='boss_instruction' AND from_agent_id IS NULL
      AND rowid>? AND rowid<? ORDER BY rowid DESC LIMIT 12`)
    .all(latest.taskId,previous.mid,latest.mid) as unknown as {text:string}[];
  if (intervening.length===12 || intervening.some(({text})=>
    /不要|去掉|不加|取消|不用|别再|省略|删掉|不需要|不保存|只要|仅限|这次|\b(?:don't|remove|omit|never|no need|exclude|only)\b/i.test(text))) return;
  // Existing requirements, including negations, take precedence.
  if (current.some(field=>field[3].test(prompt))) return;
  const zh = current.map(field=>field[1]).join("和");
  const english = current.map(field=>field[2]).join(" and ");
  const line = /\p{Script=Han}/u.test(prompt) ? "列出"+zh+"。" : "Include "+english+".";
  return {
    type:"correction" as const, key:current.map(field=>field[0]).join("+"),
    at:latest.finished, taskIds:[latest.taskId,previous.taskId],
    patch:{promptTemplate:prompt+"\n"+line} satisfies TriggerPatch,
    reason:en ? `You asked for ${english} in two separate tasks.` : `你在两次不同的任务中都要求补充${zh}。`,
  };
}
