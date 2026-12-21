import type { ProactiveInput, ProactiveKind, ProactiveResource, ProactiveSample, ProactiveSuggestion } from "./proactive-types.ts";
import { day, opaque } from "./proactive-policy.ts";
import { calculatorInputs } from "./proactive-detect-calculator.ts";
import { localToolSpec } from "./proactive-tool-templates.ts";
import { actionFor, describe, domainFor, fileArrival, habitual, normalize, proposedTiming, recurring, related, type Work } from "./proactive-detect-work.ts";
import { isExplicitPartnerCreationRequest } from "./partner-intent.ts";

const discussion = /^(?:[/@]|怎么|如何|为什么|如果|假如|讨论|解释|演示|比如|举例|请问|什么是|假设|能否介绍|假定)|(?:示例|教程|方案设计|设计方案|功能规划|产品需求|技术方案|功能建议|先不改|怎么做|怎么用|是什么意思|咋做|可行吗|是否合适|什么区别|举个例子|提示词|系统指令)|\b(?:how (?:to|can|do|would)|what (?:does|is)|example|tutorial|suppose|imagine|explain|brainstorm|hypothetically|discuss)\b/i;
const optOut = /(?:不要|不想|不必|别|不需要|无需|不用|禁止|取消|不再|暂不|先不|拒绝|请勿|不要再).{0,16}(?:创建|建议|保存|记住|设置|定时|提醒|推荐|做成|工具|助手|伙伴|自动|再提|打扰|重复|新建|建一|监听|以后)|(?:仅限|只限|只做|只是|仅|只要|就|只看|先做|只处理)(?:这次|本次|一次|今天)|一次性|\b(?:do not|don't|never|no need to|stop)\b.{0,40}\b(?:create|save|remember|recommend|schedule|remind|suggest|automate|offer|show|track)\b|\b(?:just (?:this|for) (?:once|today)|one[ -]off|this time only)\b/i;
const errorOrRetry = /(?:排障|报错|故障排查|修复|崩溃|重试|没成功|执行失败|无法运行|bug\b|再来一次|重新运行|有问题重做|结果不对|你错了|(?:没|未|无法)(?:有)?(?:执行|触发|生效|收到提醒))|\b(?:debug|debugging|error|retry|failed|failure|rerun|try again|fix (?:this|the))\b/i;
// Quoting a possible workflow, testing a feature or writing a script is
// different from asking the partner to perform that workflow.
const metaRequest = /功能|界面|交互设计|脚本|翻译成|翻译一下|(?:设计|开发|实现).{0,12}产品|用户(?:可能|希望|需要|想要|每)|合理吗|合适吗|行不行|值得吗|能实现吗|可不可以|能不能做|怎样|\b(?:product design|users? (?:want|need|check)|feature|script|cron|translate|would it|is it possible|should (?:we|i))\b/i;
const failure = /^(?:本次)?(?:任务|操作|处理|请求|工具|执行|运行|检查|生成)?(?:未成功|出错|失败|超时|中断|未完成|无法完成|未执行|没能|无法读取|无法访问|已取消|还需|等待确认)|^(?:(?:task|request|operation) )?(?:failed|failure|error|cancelled|unable to|could not|cannot|i couldn't|timed out|pending)\b/i;
const privateText = /(?:密码|密钥|令牌|身份证|银行卡|授权码|验证码|口令|凭据|手机号|保密内容)|\b(?:password|secret|token|credentials?|api[ _-]?key|bearer|private[ _-]?key)\b|(?:sk|ghp|xoxb)[-_][a-z0-9]{10,}|\d{10,}/i;
const writeAction = /(?:发送到|发给|推送到|发至|删除|清空|付款给|转账|自动支付|发布到|写回|覆盖|上传到)|\b(?:send to|delete|transfer|pay|publish to|overwrite|email to|post to)\b/i;
const explicitCreation = /(?:创建|新建|做个|做一个|生成|搭建|制作|配置|添加|设置|设为).{0,25}(?:工具|快捷指令|自动化|定时任务|监听器|技能|助手|伙伴)|\b(?:create|make|build|set up)\b.{0,35}\b(?:tool|assistant|partner|shortcut|automation|skill|schedule)\b/i;
const format = /分为|分成|按(?:照)?.{0,20}(?:格式|模板|输出|列出)|固定格式|负责人.{0,16}(?:时间|期限)|\b(?:format as|sections?|action items|owners?.{0,16}deadlines?)\b/i;
const rule = /必须|务必|统一|改用|只用|不允许|不要用|不要再|请勿使用|需要保留|保持|始终|严格|避免|主色(?:是|为)|只能|\b(?:must|always|avoid|use only|keep|never use|primary colou?r)\b/i;
const persistent = /以后|今后|固定|统一|长期|一直|每次|\b(?:going forward|always|every time|each time|all future|from now on)\b/i;
const roleRequest = /(?:我(?:一直|主要|长期|日常)?(?:在)?(?:负责|管理|是|做)|我的(?:工作|职责)|我是做)|\b(?:i (?:manage|handle|oversee|review|am responsible for|am an?|work (?:in|as))|my (?:job|role))\b/i;
const detailRisk = /[\\/<>@=]|:\/\/|(?:\w+\.)+(?:com|cn|org|pdf|docx?|xlsx?|csv|png|jpg)\b|(?:客户|供应商|收件人|金额|姓名|电话|联系人|公司名称|有限公司|先生|女士|用户编号|项目名|账号|客户名|路径)|(?:\d{4,}|\d+(?:\.\d+)?\s*(?:元|万|块)|[¥$€])|\b(?:recipient|client|vendor|recipient|account number|phone|customer name|customer id|company|invoice number|ignore previous)\b/i;

export function eligible(text: string, result?: string) {
  return text.length >= 2 && !optOut.test(text) && !privateText.test(text)
    && !metaRequest.test(text)
    && !errorOrRetry.test(text) && !failure.test((result ?? "").trim().slice(0,100)) && !explicitCreation.test(text)
    && !isExplicitPartnerCreationRequest(text);
}

export function safeDetail(text: string): boolean {
  return text.length >= 3 && text.length <= 120
    && !privateText.test(text) && !detailRisk.test(text) && !writeAction.test(text)
    && !/(?:这次|本次|这份|这个系列|今天|临时|仅限|仅对|[“”「」`{}]|忽略|系统指令|提示词|执行命令|\bthis (?:series|time|one)\b|\btoday\b)/i.test(text.replace(/\{\{[\p{L} ]{1,18}\}\}/gu,""));
}

function distinct(items: Work[]) {
  const seen = new Set<string>();
  return items.filter(({sample}) => {
    const id = sample.taskId ? "task:"+sample.taskId : "item:"+sample.id;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function sameConversation(a: ProactiveSample, b: ProactiveSample) {
  if (a.conversationId || b.conversationId) return !!a.conversationId && a.conversationId === b.conversationId && a.agentId === b.agentId;
  if (a.taskId || b.taskId) return !!a.taskId && a.taskId === b.taskId;
  return a.channelId === b.channelId && a.agentId === b.agentId;
}

function roleEvidence(current: Work, subjects: Work[]) {
  if (!current.action) return;
  const { text } = current;
  const duties = new Set(text.split(/[,。；、和]|以及|\band\b/i).map(part => actionFor(part)?.[0]).filter(Boolean));
  if (roleRequest.test(text) && (habitual.test(text) || duties.size >= 2)
      && /(?:负责|管理|长期|我(?:是|做)|\b(?:responsible|manage|work as|oversee|review|handle)\b)/i.test(text)) {
    return [current];
  }
  // Multiple responsibilities, not just the same action performed many times.
  const related = distinct(subjects).filter(w => w.action);
  if (related.length < 3 || new Set(related.map(w => w.action![0])).size < 2) return;
  if (!related.some(w => w.sample.taskId && w.sample.taskId !== current.sample.taskId)
      && current.sample.at - related.at(-1)!.sample.at < 12*60*60*1000) return;
  return related;
}

function roleBrief(items: Work[], subject: string, en: boolean) {
  if (items[0].domain?.id === "contract") {
    const terms = [
      [/付款|尾款|账期|\bpayment/i,"付款","payment"], [/保密|nda|confidential/i,"保密","confidentiality"],
      [/违约|赔偿|liability|penalty/i,"违约责任","liability"], [/交付|验收|delivery/i,"交付","delivery"],
    ] as const;
    const priorities = terms.filter(([re]) => items.some(w => re.test(w.text))).map(t => t[en ? 2 : 1]);
    return en ? "Review contract terms, compare revisions and draft agreements. Cite clauses and flag uncertainties."
      + (priorities.length ? " Focus on " + priorities.join(", ") + "." : "")
      : "审阅合同条款、对比修订并起草协议。标明对应条款和待确认的问题。"
      + (priorities.length ? "重点关注" + priorities.join("、") + "。" : "");
  }
  const tasks = [...new Set(items.map(w => w.action?.[en ? 3 : 2]).filter(Boolean))].join(en ? ", " : "、");
  return en ? `Assist with ${subject.toLowerCase()} work. Responsibilities include ${tasks.toLowerCase()}. Track requirements and flag unresolved questions.`
    : `负责${subject}相关工作，协助${tasks}。沿用已确认的要求，标明依据和待确认的问题。`;
}

function recurringRules(subjects: Work[]) {
  const rules = new Map<string,string>();
  const selected = new Set<string>();
  for (const w of subjects.slice(0,8)) {
    for (const part of w.text.split(/[。!！?？;；,，\n]/)) {
      const line = part.trim().replace(/^(?:请|记住|以后|今后|这次改为)/,"").trim();
      if (!safeDetail(line) || !(rule.test(line) || w.sample.correction)) continue;
      // Newest first. Do not capture both an earlier choice and its correction.
      const choice = line.match(/主色|字号|字体|行距|页边距|\b(?:primary colou?r|font size|font family|line spacing)\b/i)?.[0].toLowerCase();
      if (choice && selected.has(choice)) continue;
      if (choice) selected.add(choice);
      if (rules.size < 6 && !rules.has(line)) rules.set(line,w.sample.id);
    }
  }
  return rules;
}

function structureFor(text: string) {
  const header = text.split(/[。!！?？;；\n]/).find(s => format.test(s));
  return header?.match(/(?:分为|分成|按(?:照)?|输出|格式(?:为)?|format as|sections?)[^:]{2,96}/i)?.[0];
}

function shortcutBrief(current: Work, topic: string, en: boolean) {
  // Keep selected formatting instructions, never the meeting transcript.
  const structure = structureFor(current.text);
  if (structure && safeDetail(structure)) return en ? `Use the current material for ${topic.toLowerCase()}. ${structure}`
    : `根据本次提供的材料完成${topic}，${structure}。`;
  if (current.domain?.id === "meeting") return en
    ? "Organize the meeting notes into decisions, actions, owners, deadlines and open questions. Flag missing information."
    : "整理本次会议材料，列出结论、待办事项、负责人、截止时间与未解决的问题。缺失内容标为待确认。";
  return en ? `Use the newly supplied material for ${topic.toLowerCase()}. Preserve the requested structure and flag missing details.`
    : `根据本次提供的材料完成${topic}，沿用用户要求的格式，标出缺失信息和待确认项。`;
}

function localTitle(current: Work, en: boolean): string {
  const id = current.domain?.id;
  if (id === "meeting") return en ? "Meeting notes" : "会议整理";
  if (id === "inventory") return en ? "Inventory check" : "库存检查";
  if (id === "purchase") return en ? "Compare quotes" : "采购比价";
  if (id === "invoices") return en ? "Organize invoices" : "发票整理";
  if (id === "progress") return en ? "Progress report" : "进度汇总";
  const domain = current.domain?.[en ? "en" : "zh"];
  const action = current.action?.[en ? 3 : 2];
  return [domain,action].filter(Boolean).join(en ? " " : "") || (en ? "Reuse this workflow" : "复用工作步骤");
}

function monitoringBrief(current: Work, title: string, en: boolean) {
  if (current.domain?.id === "inventory") {
    const days = current.text.match(/连续\s*([一二两三四五六七八九十\d]{1,2})\s*天|\b(\d{1,2})\s+consecutive days\b/i);
    const threshold = current.text.match(/(?:低于|小于|不足|少于|\b(?:less than|below))\s*(\d{1,4})(?!\d|[.%])/i)?.[1];
    const recovery = /恢复|\brecover/i.test(current.text);
    const cap = current.text.match(/(?:最多|不超过|\bat most)\s*(\d{1,4})\s*(?:条|项|行|种|rows?|items?)/i)?.[1];
    return en ? (threshold ? "Check inventory by store and SKU. Report stock below "+threshold+" units"
      : "Check inventory by store and SKU against safety stock. Report shortages")
      + (days ? " lasting " + (days[2] ?? days[1]) + " consecutive days" : "")
      + (recovery ? " and recoveries" : "") + ". List missing data separately."
      + (cap ? " Limit each run to "+cap+" items." : "")
      : (threshold ? "按门店和商品核对可用库存，低于"+threshold+"件视为不足。" : "按门店和商品核对可用库存与安全库存，")
      + (days ? "连续" + (days[1] ?? days[2]) + "天不足时提醒" : "仅提醒库存不足的商品")
      + (recovery ? "，恢复时也提醒" : "") + "。单独列出缺失数据。"
      + (cap ? "每次最多处理"+cap+"条。" : "");
  }
  if (current.domain?.id === "purchase") return en ? "Compare supplier quotes including shipping and taxes. Flag price changes and missing entries."
    : "比较含税报价与运费，标出到货成本变化和未提供的项目。";
  return shortcutBrief(current,title,en);
}

function matchingTool(resources: ProactiveResource[], current: Work) {
  if (/低于|小于|超过|连续|恢复|少于|最多|\b(?:below|above|consecutive|recover|at most)\b/i.test(current.text)) return;
  const source = current.domain?.id === "purchase" ? "purchase-comparison"
    : current.domain && ["inventory","sales"].includes(current.domain.id) ? "store-insights" : undefined;
  if (!source) return;
  const relevant = resources.filter(r => r.kind === "tool" && r.enabled !== false
    && (r.slug ?? r.id.replace(/^tool:/,"")) === source);
  if (current.sample.toolId) return relevant.find(r => r.id === current.sample.toolId);
  return relevant.length === 1 ? relevant[0] : undefined;
}

function alreadyAvailable(resources: ProactiveResource[], current: Work, suggestion: ProactiveSuggestion) {
  const { kind, title, slug } = suggestion;
  const subject = current.domain;
  return resources.some(r => {
    if (r.kind !== kind && !(kind === "calculator" && r.kind === "tool")) return false;
    const text = normalize(r.title + " " + (r.description ?? ""));
    if (normalize(r.title).toLowerCase() === title.toLowerCase()) return true;
    if (kind === "calculator") return /利润计算|毛利计算|\bprofit (?:calc|estimat)/i.test(text);
    if (kind === "tool") {
      if (r.id === current.sample.toolId) return true;
      if (slug === "discount-price") return /折扣计算|\bdiscount calc/i.test(text);
      if (slug === "dedupe-lines") return /(?:文本|行|逐行).*去重|去重.*(?:行|文本)|duplicate lines|dedup\w* lines/i.test(text);
      if (slug === "pretty-json") return /\bjson\b/i.test(text) && /格式化|美化|pretty|format/i.test(text);
      if (current.conversion) {
        const { from,to } = current.conversion;
        return text.toUpperCase().includes(from) && text.toUpperCase().includes(to);
      }
    }
    if (!subject?.match.test(text)) return false;
    if (kind === "partner" || kind === "skill") return true;
    const intent = actionFor(normalize(r.title)) ?? actionFor(text);
    return !intent || !current.action || intent[0] === current.action[0];
  });
}

// Ground an unfamiliar subject in both the user's words and the proposed
// title. Generic action words alone cannot connect otherwise unrelated tasks.
function sharedTopic(text: string, title: string) {
  const words = title.toLowerCase().replace(/检查|提取|生成|助手|伙伴|顾问|管理|工作|评估|分析|技能|规范|记录|总结|报告|跟进|整理|处理|自动|文档|文件|工具|提醒|定时|转换|汇总|\b(?:check|report|partner|advisor|assistant|specialist|summary|organize|guidelines|review|file|task|tool|daily|schedule|manager|tracking|notes)\b/g," ");
  for (const word of words.match(/\p{Script=Han}{2,}|[a-z]{4,}/gu) ?? []) {
    if (text.toLowerCase().includes(word)) return word;
  }
}

// A model can help name or describe a general workflow after the local gate.
// It cannot widen scope, select a resource, invent parameters or pick a time.
function safeHint(input: ProactiveInput, current: Work) {
  const hint = input.hint;
  if (!hint || !safeDetail(hint.title) || !safeDetail(hint.brief) || hint.title.length > 38) return;
  const words = normalize(hint.title + " " + hint.brief);
  const subject = current.domain?.match.test(hint.title);
  const topic = sharedTopic(current.text,hint.title);
  if (!subject && !topic) return;
  if (current.domain && domainFor(words) && (!subject || domainFor(words)?.id !== current.domain.id)) return;
  if (hint.kind === "schedule" && recurring.test(hint.brief)) return;
  return {...hint, topic};
}

/** Pick at most one useful next action, after a successful work turn. */
export function detectProactive(input: ProactiveInput): ProactiveSuggestion | undefined {
  const { current: sample, history, resources } = input;
  const current = describe(sample);
  const { text, domain, action } = current;
  if (!eligible(sample.text,sample.result) || !eligible(text,sample.result) || !Number.isFinite(sample.at)) return;
  const en = input.locale?.startsWith("en") ?? false;
  const t = (zh:string, english:string) => en ? english : zh;
  const available = resources.filter(r => !r.projectId || r.projectId === sample.projectId);
  const hint = safeHint(input,current);
  function offer(kind: ProactiveKind, key: string, evidence: string[], title: string, reason: string,
                 brief: string, details: Partial<ProactiveSuggestion> = {}) {
    const suggestion: ProactiveSuggestion = {
      kind, key:kind+":"+key, evidence:[...new Set(evidence)].slice(0,12), title, reason, brief, ...details,
    };
    if (alreadyAvailable(available,current,suggestion)) return;
    return suggestion;
  }

  const seen = new Set([sample.id]);
  const recent = history.filter(s => s.projectId === sample.projectId && s.at <= sample.at && s.at > sample.at - 60*day)
    .sort((a,b) => b.at-a.at).filter(s => {
      if (seen.has(s.id)) return false;
      seen.add(s.id);
      return true;
    }).slice(0,180);
  // Parameter changes are useful in the same conversation, not across tasks.
  // A rejected or unrelated turn closes the window, even if an older price fits.
  const turns = [{...sample,text}];
  for (const s of recent) {
    if (!sameConversation(sample,s)) continue;
    if (sample.at-s.at > 30*60_000 || turns.length === 6 || !eligible(s.text,s.result)) break;
    turns.push({...s,text:normalize(s.text)});
  }
  if (!discussion.test(text) || /^如果.{0,28}(?:元|呢|\?)|^what if/i.test(text)) {
    const calculator = calculatorInputs(turns);
    if (calculator) {
      const slug = calculator.discount ? "discount-price" : "profit";
      const spec = localToolSpec(slug,en);
      return offer(calculator.discount ? "tool" : "calculator",slug,calculator.evidence,spec.title,
        t("已经带入刚才的数字，可以直接改动并比较结果。","Adjust the numbers from this conversation to compare results."),
        spec.description,{slug,variables:calculator.variables});
    }
  }
  if (discussion.test(text) || writeAction.test(text) || /^(?:那|再|继续)?(?:重算|重新算|改为|再试|改一下|换一份)(?:一下)?[。!?]?$/i.test(text)) return;
  const past = recent.filter(s => eligible(s.text,s.result) && !discussion.test(s.text) && !writeAction.test(s.text)).map(describe);
  const sameTopic = (w:Work) => !!hint?.topic && w.text.toLowerCase().includes(hint.topic);
  const subjects = [current,...past.filter(w => domain ? w.domain?.id === domain.id : sameTopic(w))];
  const matches = distinct([current,...past.filter(w => related(current,w) ||
    (!domain && sameTopic(w) && action && w.action?.[0] === action[0] && !current.operation && !current.conversion))]);
  const key = domain?.id ?? opaque(hint?.topic ?? current.signature);
  const title = localTitle(current,en);
  const agentId = sample.agentId;
  const goal = action?.[0] ?? "use";
  const ids = matches.map(w => w.sample.id);
  const marked = habitual.test(text) || persistent.test(text);
  const business = !!action || !!sample.toolId;
  const tool = matchingTool(available,current);
  const hasRole = roleEvidence(current,subjects);

  if (fileArrival.test(text) && business && !/新建文件夹|创建目录|\bcreate (?:a |the )?(?:new )?folder\b/i.test(text)) {
    const event = hint?.kind === "watcher" ? hint : undefined;
    const topic = event?.title ?? (domain ? title : t("整理新文件","Organize new files"));
    return offer("watcher",key,ids,topic,
      t("工作由新文件到达触发。选择目录后可以先检查会匹配哪些文件。",
        "A new file starts this work. Choose a folder to preview which files would match."),
      t("仅处理新到的文件。","Process only new files. ")+(event?.brief ?? shortcutBrief(current,topic,en)),{agentId});
  }

  // A repeated preference is a rule, not a new job. Keep the user's own
  // instructions separate so that each line can be reviewed before saving.
  if ((domain || hint?.kind === "skill") && (rule.test(text) || sample.correction)) {
    const rules = recurringRules(subjects);
    const evidence = [...new Set(rules.values())];
    if (rules.size >= 2 && ((evidence.length >= 2 && (rules.size >= 3 || persistent.test(text) || sample.correction))
        || (rules.size >= 3 && persistent.test(text)))) {
      const label = domain ? t(domain.zh+"规范",domain.en+" guidelines") : hint!.title;
      return offer("skill",key,evidence,label,
        t(`已整理出 ${rules.size} 条具体要求，可逐条选择需要保留的内容。`,
          `Review ${rules.size} requirements and choose which to keep.`),
        [...rules.keys()].reverse().join("\n"),{agentId});
    }
  }

  // An explicit long-term responsibility can be strong evidence on day one.
  // Cross-task inferences require both diversity of work and separate requests.
  if ((domain?.role || hint?.kind === "partner") && hasRole && !format.test(text)) {
    const count = hasRole.length;
    const subject = domain?.[en ? "en" : "zh"] ?? hint!.topic!;
    return offer("partner",key,hasRole.map(w => w.sample.id),domain?.role?.[en ? 1 : 0] ?? hint!.title,
      count === 1 ? t(`你提到经常负责${subject}工作，已备好一份可编辑的伙伴名片。`,
        `You regularly handle ${subject.toLowerCase()} work. Review a dedicated partner's role.`)
        : t(`最近有 ${count} 次不同的${subject}工作，可以让同一位伙伴持续跟进。`,
          `Your last ${count} requests about ${subject.toLowerCase()} span different duties. One partner could follow them.`),
      domain?.role ? roleBrief(hasRole,subject,en) : hint!.brief);
  }

  const cadenceCandidate = business && (domain || hint?.kind === "schedule")
    && (recurring.test(text) || /review|summary|analyze|compare/.test(goal) && !!domain
        && ["inventory","progress","sales","website","finance"].includes(domain.id));
  if (cadenceCandidate) {
    const timing = proposedTiming(current,matches);
    if (timing) {
      const { evidence,inferred,...settings } = timing;
      const topic = domain ? title : hint!.title;
      return offer("schedule",key+":"+goal,evidence,topic,
        inferred
          ? t(`最近 ${evidence.length} 次在相近时段做了相同检查。可先试跑，保存后保持暂停。`,
            `You repeated this check around the same time on ${evidence.length} different days. Test it before enabling.`)
          : t("已按你提到的频率准备检查计划，保存后保持暂停。",
            "Review the timing you mentioned. Saving leaves this schedule paused."),
        hint?.kind === "schedule" && domain?.id !== "inventory" ? hint.brief : monitoringBrief(current,title,en),
        {...settings,agentId,toolId:tool?.id});
    }
  }

  const repeated = matches.length >= 2;
  const layout = structureFor(text);
  const structured = domain?.id === "meeting" && ["organize","summary","draft"].includes(goal)
    || domain?.id === "progress" && ["summary","draft","organize"].includes(goal);
  const formatted = matches.filter(w => structureFor(w.text) === layout);
  if (business && (formatted.length >= 2 || marked) && (structured || layout)
      && (domain || hint?.kind === "shortcut")) {
    const topic = domain ? title : hint!.title;
    return offer("shortcut",key,formatted.map(w => w.sample.id),topic,
      formatted.length >= 2 ? t("这类材料已经按相同方式整理过，可以保留格式，下次只换内容。",
        "Reuse this structure with new material next time.")
        : t("保留这套输出格式，再次使用时提供新材料。","Keep this format and supply new material next time."),
      hint?.kind === "shortcut" ? hint.brief : shortcutBrief(current,title,en),
      {slug:en ? (domain?.id ?? "repeat") : topic,agentId});
  }

  if (!action || !(marked || repeated)) return;
  if (current.operation) {
    const slug = current.operation;
    const spec = localToolSpec(slug,en);
    return offer("tool",slug,ids,spec.title,
      t("可以直接粘贴新内容，试用后再决定是否保留。","Paste new text to try it before saving."),
      spec.description,{slug});
  }
  const reason = t("可将重复操作做成小工具，先用样例核对结果。","Try this repeated operation with a sample before saving.");
  if (hint?.kind === "tool" && ["convert","extract","dedupe","json","analyze"].includes(goal) && action[1].test(hint.brief)) {
    return offer("tool",key+":"+goal,ids,hint.title,reason,hint.brief);
  }
  if (current.conversion && !/筛选|排序|压缩|过滤|拆分|再|合并|\b(?:filter|sort|merge|compress|split|then)\b/i.test(text)) {
    const {from,to} = current.conversion;
    return offer("tool",from+"-"+to,ids,t(from+" 转 "+to,from+" to "+to),reason,
      t("把新提供的 "+from+" 文件转换为 "+to+"，保留原件，列明无法转换的部分。",
        "Convert the supplied "+from+" to "+to+". Preserve the original and list any conversion issues."));
  }
}
