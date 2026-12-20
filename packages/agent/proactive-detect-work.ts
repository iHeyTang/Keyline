import { draftAutomationLocally } from "./automation-draft.ts";
import type { ProactiveSample, ProactiveSuggestion } from "./proactive-types.ts";

// Domain clues group different responsibilities. They never by themselves
// justify introducing a new partner, a tool, or a recurring commitment.
interface Domain {
  id: string;
  match: RegExp;
  zh: string;
  en: string;
  role?: [string, string];
}

const domains: Domain[] = [
  { id:"contract", match:/合同|协议|付款条款|违约|法务|保密条款|\b(?:contracts?|agreements?|nda|legal|payment terms|liability)\b/i,
    zh:"合同", en:"Contracts", role:["合同事务顾问","Contract advisor"] },
  { id:"meeting", match:/会议|开会|纪要|\bmeetings?\b/i, zh:"会议", en:"Meeting" },
  { id:"inventory", match:/库存|缺货|补货|安全线|\b(?:inventory|stock|shortages?|restock\w*)\b/i,
    zh:"库存", en:"Inventory", role:["库存管理伙伴","Inventory specialist"] },
  { id:"invoices", match:/发票|票据|报销|\b(?:invoices?|receipts?|reimbursement)\b/i,
    zh:"发票", en:"Invoices", role:["票据管理伙伴","Invoicing specialist"] },
  { id:"purchase", match:/供应商|采购|比价|报价|\b(?:suppliers?|vendors?|procurement|quotes?|quotations?)\b/i,
    zh:"采购报价", en:"Quotes", role:["采购伙伴","Procurement specialist"] },
  { id:"brand", match:/品牌|主色|配色|封面|渐变|产品图|海报|宣传图|设计稿|视觉规范|\b(?:brand(?:ing)?|cover|gradients?|product images?|posters?)\b/i,
    zh:"品牌设计", en:"Brand design", role:["品牌设计伙伴","Brand designer"] },
  { id:"sales", match:/销售|营收|营业额|门店经营|独立站|电商|\b(?:sales|revenue|e-commerce)\b/i,
    zh:"销售", en:"Sales", role:["经营分析伙伴","Sales analyst"] },
  { id:"finance", match:/财务|预算|对账|账单|税务|\b(?:finance|financial|accounting|budgets?|taxes|reconciliation)\b/i,
    zh:"财务", en:"Finance", role:["财务分析伙伴","Financial analyst"] },
  { id:"development", match:/代码|研发|构建|合并请求|单元测试|部署|\b(?:builds?|code|commits?|deployments?|pull requests?)\b/i,
    zh:"研发", en:"Development", role:["研发伙伴","Engineering partner"] },
  { id:"progress", match:/项目进度|工作进展|周报|日报|\b(?:project status|progress|status reports?)\b/i, zh:"工作进展", en:"Progress" },
  { id:"content", match:/文章|文案|稿件|短视频|公众号|\b(?:articles?|copywriting|videos?|editorial)\b/i,
    zh:"内容", en:"Content", role:["内容策划伙伴","Content editor"] },
  { id:"support", match:/客服|工单|投诉|客户反馈|\b(?:support tickets?|complaints?|customer (?:service|feedback))\b/i,
    zh:"客户反馈", en:"Customer feedback", role:["客户服务伙伴","Customer support specialist"] },
  { id:"people", match:/简历|招聘|面试|\b(?:hiring|recruitment|resumes?|interviews?)\b/i,
    zh:"招聘", en:"Recruiting", role:["招聘伙伴","Recruiting specialist"] },
  { id:"education", match:/教案|授课|备课|课堂|课程|试卷|\b(?:lessons?|teaching|classroom|coursework)\b/i,
    zh:"教学", en:"Teaching", role:["教学伙伴","Teaching assistant"] },
  { id:"website", match:/网站|网页|竞品|\b(?:websites?|web pages?|competitors?)\b/i, zh:"网页变化", en:"Website updates" },
];

const actions = [
  ["dedupe", /去重|删除重复|移除重复|\b(?:dedup\w*|remove duplicates?|remove duplicate lines)\b/i, "去重", "Deduplication"],
  ["json", /(?:美化|格式化|缩进).{0,12}json|json.{0,12}(?:美化|格式化|缩进)|\b(?:pretty[- ]?print|format|indent)\s+(?:this |the )?json\b/i, "JSON 格式化", "Format JSON"],
  ["convert", /转换|转成|转为|合并文件|压缩|\b(?:convert|compress|resize|merge)\b/i, "转换", "Conversion"],
  ["extract", /提取|抽取|\bextract\b/i, "提取", "Extraction"],
  ["compare", /比较|比价|对比|比对|修订|差异|变化|\b(?:compare|diff|revisions?|changes?|revised)\b/i, "对比", "Comparison"],
  ["draft", /起草|撰写|拟一|拟定|写一|编写|制作|策划|\b(?:draft|write|prepare|compose|produce)\b/i, "起草", "Drafting"],
  ["review", /检查|查看|看看|查询|查一下|核对|审查|审核|评审|审阅|审一下|不太有利|问题|风险|异常|监控|巡检|过一遍|\b(?:review|check|verify|inspect|monitor|risks?|issues?)\b/i, "检查", "Check"],
  ["organize", /整理|处理|归档|分类|\b(?:organize|organise|file|classify|archive|process)\b/i, "整理", "Organization"],
  ["summary", /汇总|总结|简报|周报|日报|报告|\b(?:summari[zs]e|summary|report)\b/i, "汇总", "Summary"],
  ["analyze", /分析|研究|统计|评估|计算|\b(?:analy[zs]e|assess|research|count|calculate)\b/i, "分析", "Analysis"],
  ["edit", /调整|修改|优化|润色|改写|\b(?:edit|rewrite|revise|polish)\b/i, "修改", "Editing"],
  ["remind", /提醒|通知|\b(?:remind|notify|alert)\b/i, "提醒", "Reminder"],
] as const;

export const normalize = (value: string) => value.slice(0, 1600).normalize("NFKC").trim();
export const actionFor = (text: string) => actions.find(([,re]) => re.test(text));
export const domainFor = (text: string) => domains.find(d => d.match.test(text));
export const habitual = /经常|反复|常常|有时还要|总(?:得|要|是)|每次|每天|每周|每个?工作日|每月|日常|长期|一直要|\b(?:frequently|regularly|daily|weekly|every (?:day|week|time)|often|keep having to|repeatedly)\b/i;
export const recurring = /每(?:个?工作日|天|日|早|晚|周|星期|礼拜|月)|\b(?:daily|weekly|monthly|weekdays?|(?:each|every) (?:morning|evening|day|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/i;
const unsupportedTiming = /每(?:月|周末|隔|小时|季|年)|隔天|每\d|\b(?:monthly|hourly|biweekly|alternate days|weekends?)\b/i;
const twoTimes = /(?:早晚|上午.*下午|[一二三四五六日天]\s*[、,和及到至]\s*(?:周|星期)?[一二三四五六日天])|\b(?:morning and evening|twice|and (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/i;
export const fileArrival = /(?:放进|放入|丢进|拖到|存到|新增|保存到|收到|新(?:建|增|的)?).{0,18}(?:文件夹|目录|文件).{0,18}(?:后|就|自动)|(?:目录|文件夹).{0,25}(?:新|放入|收到|上传|出现|拖入|添加)|每次.{0,12}(?:新文件|收到新?发票)|\b(?:when(?:ever)?|every time|on arrival of)\b.{0,80}\b(?:folder|directory|new files?)\b/i;

// Avoid putting a simpler local template in place of a multi-step operation.
// Only the instruction line matters. Pasted data can itself contain commands.
function operationFor(text: string, goal?: string): "dedupe-lines" | "pretty-json" | undefined {
  const instruction = text.split(/\n/)[0];
  if (goal === "dedupe" && /按行|逐行|重复行|文本行|每行|duplicate lines|dedup\w* (?:the )?lines/i.test(instruction)
      && !/排序|筛选|过滤|忽略|合并|去空|去掉空|按列|保留最后|保留末|不区分|csv|excel|表格|计数|统计|提取|转成|\b(?:sort|filter|trim|merge|last|blank|case|count|extract)\b/i.test(instruction)) {
    return "dedupe-lines";
  }
  if (goal === "json" && !/压缩|转成|转换|去重|提取|排序|清洗|过滤|删除|四个?空格|4个?空格|\b(?:minify|convert|sort|filter|remove|four|4 spaces)\b/i.test(instruction)) {
    return "pretty-json";
  }
}

const formats = /(?<![a-z0-9])(?:csv|xlsx?|xls|excel|docx?|word|pdf|pptx?|png|jpe?g|webp|svg|json|markdown|html|yaml|tsv|mp3|wav|mp4)(?![a-z0-9])/gi;
function conversionFor(text: string, goal?: string) {
  if (goal !== "convert") return;
  const pair = text.split(/\n/)[0].match(formats);
  if (pair?.length !== 2 || !/(?:转成|转换成|转换为|转为|convert .{1,20} to )/i.test(text)) return;
  const [from, to] = pair.map(s => s.toUpperCase());
  if (from === to) return;
  return { from, to };
}

export function describe(sample: ProactiveSample) {
  const text = normalize(sample.text);
  const domain = domainFor(text) ?? domainFor((sample.names ?? []).slice(0,6).join(" ").slice(0,400));
  const action = actionFor(text);
  const signature = text.toLowerCase().split(/[\n:]/)[0]
    .replace(/今天|今日|这次|最新|帮我|请|再来|\b(?:please|today|now|latest|this)\b/g,"")
    .replace(/[\s\p{N}\p{P}]+/gu,"").slice(0,80);
  return { sample, text, domain, action, signature,
    operation:operationFor(text,action?.[0]), conversion:conversionFor(text,action?.[0]) };
}
export type Work = ReturnType<typeof describe>;

export function related(a: Work, b: Work) {
  if (a.sample.toolId && b.sample.toolId && a.sample.toolId !== b.sample.toolId) return false;
  if (a.operation || b.operation) return a.operation === b.operation;
  if (a.conversion || b.conversion) return a.conversion?.from === b.conversion?.from && a.conversion?.to === b.conversion?.to;
  if (a.domain?.id !== b.domain?.id) return false;
  if (a.signature.length >= 4 && a.signature === b.signature) return true;
  if (!a.domain || !a.action || !b.action) return false;
  return a.action[0] === b.action[0];
}

const day = 86_400_000;
const dateParts = (at: number) => {
  const d = new Date(at);
  // Use local calendar dates. Elapsed hours vary during daylight saving changes.
  return { day: Date.UTC(d.getFullYear(),d.getMonth(),d.getDate()) / day, weekday: d.getDay(), minutes: d.getHours()*60 + d.getMinutes() };
};
function timeLabel(minutes: number) {
  return [Math.floor(minutes/60), minutes%60].map(n => String(n).padStart(2,"0")).join(":");
}
type Timing = Pick<ProactiveSuggestion,"cadence"|"weekday"|"time"|"evidence"> & { inferred: boolean };

export function proposedTiming(current: Work, relatedWork: Work[]): Timing | undefined {
  const { text, sample } = current;
  if (unsupportedTiming.test(text) || twoTimes.test(text) || fileArrival.test(text)) return;
  if (recurring.test(text)) {
    // "Summarize the daily report" describes a document, not a recurrence.
    if (/(?:这份|看下|整理|汇总|分析|本次).{0,4}每日(?:报告|数据|记录|销售)|(?:今天|这次).{0,8}每天的|\b(?:the|this|yesterday.s) (?:daily|weekly) (?:report|data|log)\b/i.test(text)) return;
    if (/每(?:天|周)(?:都)?(?:有|要|需要|得).{0,10}(?:多[份个条张]|[几多]十|许多|很多|不少|大量)|\b(?:several|dozens|many|hundreds)\b/i.test(text)) return;
    const scheduledPart = text.split(/[,。;\n]/).find(part => recurring.test(part));
    const scheduledAction = scheduledPart && actionFor(scheduledPart);
    if (scheduledAction && scheduledAction[0] !== current.action?.[0]) return;
    // Separate the clock from e.g. 周五 16:30. The general parser also accepts
    // compact lists of weekday numbers, so it would see Fri, Mon, Sat here.
    const timingText = text.replace(/((?:周|星期|礼拜)[一二三四五六日天])\s*[, ]?\s*(?=\d{1,2}(?::|点))/g, "$1的");
    const parsed = draftAutomationLocally(timingText, {
      agents:[], projects:[], playbooks:[], connectors:[], externalChannelLinks:[], nowMs:sample.at,
    }).schedule;
    if (!parsed || parsed.cadence === "once" || parsed.cadence === "hourly" || (parsed.weekdays?.length ?? 0) > 1) return;
    return { cadence:parsed.cadence, weekday:parsed.weekdays?.[0], time:timeLabel(parsed.hour*60+parsed.minute),
      evidence:[sample.id], inferred:false };
  }
  // Separate days, separate requests. Never count retries inside one task
  // or assume the weekday from a couple of edits of the same document.
  const dates = new Map<number, Work>();
  for (const item of relatedWork) {
    const day = dateParts(item.sample.at).day;
    if (!dates.has(day)) dates.set(day,item);
  }
  const last = [...dates.values()].slice(0, 5);
  if (last.length < 3) return;
  const parts = last.map(item => dateParts(item.sample.at));
  const gaps = parts.slice(1).map((item,i) => parts[i].day-item.day);
  const weekly = gaps[0] === 7 && gaps[1] === 7;
  const weekdays = gaps.length >= 3 && gaps.slice(0,3).includes(3)
    && gaps.slice(0,3).every((gap,i) => gap === (parts[i].weekday === 1 ? 3 : 1))
    && parts.slice(0,4).every(p => p.weekday >= 1 && p.weekday <= 5);
  if (!weekly && !weekdays && !(gaps[0] === 1 && gaps[1] === 1)) return;
  let count = weekdays ? 4 : 3;
  while (!weekdays && count < parts.length && gaps[count-1] === (weekly ? 7 : 1)) count++;
  const minutes = parts.slice(0,count).map(p => p.minutes).sort((a,b) => a-b);
  if (minutes.at(-1)!-minutes[0] > 120) return;
  return {
    cadence: weekly ? "weekly" : weekdays ? "weekdays" : "daily",
    weekday: weekly ? parts[0].weekday : undefined,
    time:timeLabel(minutes[Math.floor(count/2)]),
    evidence:last.slice(0,count).map(item => item.sample.id),
    inferred:true,
  };
}
