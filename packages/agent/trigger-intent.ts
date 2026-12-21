import { delegation, durationMinutes, quantity, requestEnding, revisionText, temporary, uniqueDelegate } from "./revision-language.ts";
import type { FolderWatcher, SignalDedupMode, SignalFieldPredicate, SignalFlowRule } from "./protocol.ts";

type Rule = FolderWatcher | SignalFlowRule;
type Agent = { id: string; name: string };
type Folder = Pick<FolderWatcher, "recursive" | "globPattern"> & { extensions?: string[] };

export type TriggerPatch = {
  enabled?: boolean;
  extensions?: string[];
  recursive?: boolean;
  globPattern?: string;
  promptTemplate?: string;
  targetAgentId?: string;
  toolId?: string;
  toolGateMode?: import("./protocol.ts").AutomationToolGateMode;
  fieldPredicates?: SignalFieldPredicate[];
  textPattern?: string;
  excludePattern?: string;
  dedupMode?: SignalDedupMode;
  batchWindowSec?: number;
};

export type TriggerIntent =
  | { scope: "object"; ignored: boolean }
  | { scope: "rule"; patch: TriggerPatch };

const lasting = /^(?:以后|今后|往后|后续|从现在起|接下来每次|每次|默认|from now on\b|going forward\b|always\b)(?:都)?[,\s]*/i;
const polite = /^(?:请你?|麻烦你?|帮我|please\b)\s*/i;
const include = /^(?:仅|只)(?:需|要)?(?:处理|跟进|接收|监听|监控|关注|看|检查|保留|分析|筛选|匹配)\s*/;
const exclude = /^(?:排除|忽略|跳过|过滤掉|(?:不用|不要|不再|别再|不)(?:再)?(?:处理|监听|跟进|接收|关注|看|检查))\s*/;
const fileTypes = new Set("pdf doc docx xls xlsx xlsm ppt pptx csv tsv zip rar 7z txt md rtf json xml html log eml jpg jpeg png gif bmp tif tiff webp svg heic psd mp3 wav aac m4a mp4 webm mov avi mkv".split(" "));

// Unquoted literals can accidentally absorb an additional request after the
// condition. Reject compound/ambiguous fragments rather than silently accepting
// them as a filename, member name or status.
const compound = /然后|以及|并|和|还要|再把|或|除外|以外|发给|发送|推送|转给|执行|改成|修改|暂停|启用|改为|忽略|指令|不要|保存|通知我|帮我|请你|不含|不超过|删除|给我|也要|取消|重新|接着|(?:再|就|还|也|同时|记得)(?:通知|提醒|发送|发给|转发|汇总)|\b(?:and|or|then|ignore|send|run|also)\b/i;

const existingTypes = (folder: Folder) =>
  (folder.extensions ?? []).map(s=>s.startsWith(".") ? s.toLowerCase() : "." + s.toLowerCase());

function fileExtensions(input: string): string[] | undefined {
  const names = input.toLowerCase().trim().replace(/(?:格式的?|的)?文件$|\s+files?$/, "").trim()
    .split(/\s*(?:[,、和及与或]| and | or )\s*/);
  // Unknown formats must be written as explicit suffixes. "发票", "word"
  // and other semantic categories cannot be translated into a file extension.
  if (!names.length || names.length > 16 || names.some(n => !fileTypes.has(n) && !/^\.[a-z0-9]{1,10}$/.test(n))) return;
  return [...new Set(names.map(n => n.startsWith(".") ? n : "." + n))];
}

function excludeGlob(folder: Folder, patterns: string[]): TriggerPatch | undefined {
  const current = (folder.globPattern ?? "").split(/[,，\n]/).map(p=>p.trim()).filter(Boolean);
  const missing = patterns.map(p => "!exclude:" + p).filter(p => !current.includes(p));
  const globPattern = current.concat(missing).join(",");
  if (missing.length && globPattern.length <= 240) return { globPattern };
}

function adjustFolder(folder: Folder, flow: SignalFlowRule | undefined, text: string): TriggerPatch | undefined {
  if (/^(?:不要|不用|别|不再|不)(?:再)?(?:监听|看|包含|包括|监控|扫描|处理)子(?:文件夹|目录)$|^仅监听当前目录$|^exclude subfolders$/i.test(text)) {
    return { recursive:false };
  }
  if (/^(?:也|同时)?(?:监听|看|包含|包括|监控|扫描|处理)子(?:文件夹|目录)$|^include subfolders$/i.test(text)) {
    return { recursive:true };
  }
  const negative = exclude.test(text);
  const name = text.replace(negative ? exclude : include, "").replace(/^only (?:watch|process)\s+/i, "");
  if (name === text) return;

  const directory = name.match(/^(?:名为|名字是|名称为)[「“"]?([\p{L}\p{N}_ .-]{1,64}?)[」”"]?的子(?:目录|文件夹)$/u);
  if (directory && negative && !flow && folder.recursive && !directory[1].startsWith(".") && !compound.test(directory[1])) {
    return excludeGlob(folder, ["**/" + directory[1] + "/**"]);
  }
  // “文件名包含发票的 PDF” binds both the name and extension. In a
  // negative command both conditions must apply to the same excluded file.
  const namedType = name.match(/^文件名(?:中)?(?:包含|含有|带有|含)[「“"]?([\p{L}\p{N}_ .-]{1,64}?)[」”"]?的\s*(\.?[A-Za-z0-9]+)(?:文件)?$/u);
  if (namedType) {
    const type = fileExtensions(namedType[2]);
    if (!type || compound.test(namedType[1]) || !namedType[1].trim()) return;
    if (negative) return flow ? undefined : excludeGlob(folder, ["*" + namedType[1].trim() + "*" + type[0]]);
    const mask = adjustFolder(folder,flow,"只处理文件名包含「" + namedType[1] + "」的文件");
    return mask && { ...mask,extensions:type };
  }
  const filename = name.match(/^文件名(?:中)?(?:包含|含有|带有|含)[「“"]?([\p{L}\p{N}_ .-]{1,64}?)[」”"]?(?:的文件)?$/u);
  if (filename) {
    const token = filename[1].trim();
    if (!token || compound.test(token) || (!/[」”"]/.test(name) && token.includes("的"))) return;
    if (flow) return condition(flow, { field:"fileName", op:negative ? "not_contains" : "contains", value:token });
    const pattern = "*" + token + "*";
    if (negative) return excludeGlob(folder, [pattern]);
    // Combining two positive globs would broaden the scope (they are OR-ed).
    const previous = (folder.globPattern ?? "").split(/[,，\n]/).map(p=>p.trim()).filter(Boolean);
    if (previous.some(p => !p.startsWith("!exclude:")) || previous.includes("!exclude:" + pattern)) return;
    const globPattern = [pattern, ...previous].join(",");
    if (globPattern.length <= 240) return { globPattern };
    return;
  }
  const requested = fileExtensions(name);
  if (!requested) return;
  const existing = existingTypes(folder);
  if (negative && !existing.length) {
    return flow ? undefined : excludeGlob(folder, requested.map(n=>"*" + n));
  }
  const extensions = negative ? existing.filter(n=>!requested.includes(n)) : requested;
  // An empty list means every file, not "no files".
  if (extensions.length) {
    if (!flow && folder.globPattern?.split(/[,，\n]/).some(p=>extensions.some(n=>p.trim().toLowerCase()==="!exclude:*"+n))) return;
    return { extensions };
  }
}

function condition(flow: SignalFlowRule, next: SignalFieldPredicate): TriggerPatch | undefined {
  const predicates = flow.filter.fieldPredicates ?? [];
  const fields = flow.source.kind === "feishu_bitable" ? flow.source.fieldNames : undefined;
  if (fields?.length && next.field !== "title" && !fields.includes(next.field)) return;
  const same = predicates.filter(p=>p.field === next.field || p.field === "fields." + next.field);
  // Never drop an existing filter or silently turn a range into a different one.
  if (same.length === 0) return { fieldPredicates:[...predicates,next] };
  if (same.length !== 1 || same[0].op !== next.op || String(same[0].value) === String(next.value)) return;
  if (next.op !== "gt" && next.op !== "lt" && next.op !== "eq") return;
  return { fieldPredicates:predicates.map(p=>p === same[0] ? {...p, value:next.value} : p) };
}

// A named setting is itself a durable instruction. Other wording still
// needs a lasting prefix, e.g. “以后五分钟合并一次”.
function batchWindow(flow: SignalFlowRule, text: string, namedOnly: boolean): TriggerPatch | undefined {
  if ((flow.target.kind !== "create_matter" && flow.target.kind !== "wake_or_create_matter") ||
      flow.target.projectRouteRules?.length || flow.effectPolicy?.stagedActionTemplates?.length) return;
  const current = flow.governor.batchWindowSec;
  const request = text.replace(requestEnding, "");
  const setting = request.match(/^(?:把|将)?(?:批量)?(?:合并|聚合)(?:时间|时长|间隔|窗口)\s*(?:太(久|长|短)了?\s*,?\s*)?(?:改成|改为|调整为|调成|设为|设置为)\s*(.+)$/);
  let duration = setting?.[2];
  if (!setting && !namedOnly) {
    const group = request.match(/^(?:把|将)?(.{1,12}?)\s*内(?:的)?(?:新到的?|新增的?)?(?:事件|消息|记录|文件)?(?:都)?(?:合并|汇总|聚合)(?:为一条任务|成一个任务|处理)?$/);
    // “每五分钟汇总一次” could mean a schedule, not grouping incoming events.
    const every = request.match(/^(?:每隔?|隔)?\s*(.{1,12}?)\s*(?:(?:合并|聚合)(?:处理)?一次|攒一批)$/);
    duration = group?.[1] ?? every?.[1];
  }
  const minutes = duration && durationMinutes(duration);
  if (!minutes || minutes > 1440) return;
  const seconds = minutes * 60;
  if (seconds === current || (setting?.[1] && (!current || (setting[1] === "短" ? seconds < current : seconds > current)))) return;
  return {batchWindowSec:seconds};
}

function adjustFlow(flow: SignalFlowRule, text: string): TriggerPatch | undefined {
  const matter = flow.target.kind === "create_matter" || flow.target.kind === "wake_or_create_matter";
  if (matter) {
    let dedupMode: SignalDedupMode | undefined;
    if (/^同一(?:条|个|份)?(?:记录|文件|对象|事件)(?:有)?(?:更新|变化|变更)(?:时|后|了)?(?:就|只|直接)?(?:续接|更新|继续|沿用|追加到)原(?:来(?:的)?)?任务$/.test(text)) dedupMode = "on_change_update_linked";
    if (/^(?:同一(?:条|个|份)?(?:记录|文件|对象|事件)|每(?:条|个|份)(?:记录|文件|对象|事件))只(?:触发|处理|跟进|建任务)一次$/.test(text)) dedupMode = "once_per_entity";
    if (/^(?:同一(?:条|个|份)?(?:记录|文件|对象|事件)|每次)(?:有)?(?:更新|变化|变更)(?:时|后|了)?(?:都|就)?(?:新建任务|建新任务)$/.test(text)) dedupMode = "on_change_new";
    if (dedupMode) return dedupMode === flow.governor.dedupMode ? undefined : { dedupMode };
    const batch = batchWindow(flow,text,false);
    if (batch) return batch;
    if (/^(?:取消|关闭|停止)(?:批量|事件)?(?:合并|聚合)$/.test(text) && flow.governor.batchWindowSec) return { batchWindowSec:0 };
  }

  const omitted = text.match(/^(.*的(?:客户|订单|记录|工单))(?:不用|不要|不再|别再)(?:再)?(?:跟进|处理|关注)(?:了)?$/);
  const negative = !!omitted || exclude.test(text);
  const phrase = omitted?.[1] ?? text.replace(negative ? exclude : include, "");
  if (phrase === text) return;
  const matchText = phrase.match(/^(消息|标题|内容)(?:中)?(?:包含|含有|含|带有)[「“"]?([\p{L}\d_ .+-]{1,40}?)[」”"]?(?:的(?:消息|记录|内容|事件))?$/u);
  if (matchText && !compound.test(matchText[2]) && !(flow.source.kind === "folder" && matchText[1] === "内容")) {
    const value = matchText[2].trim();
    if (!value) return;
    const field = matchText[1] === "标题" ? "title" : matchText[1] === "消息" ? "text" : undefined;
    if (field) {
      if (field === "text" && flow.source.kind !== "connector_event") return;
      return condition(flow, {field, op:negative ? "not_contains" : "contains", value});
    }
    // All-content filters are regexes in the engine. Treat user text as a literal.
    const pattern = value.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
    if (negative) return !flow.filter.excludePattern ? {excludePattern:pattern} : undefined;
    return !flow.filter.textPattern ? {textPattern:pattern} : undefined;
  }

  if (!["feishu_bitable","webhook","micro_tool"].includes(flow.source.kind)) return;
  const amount = phrase.match(/^(金额|订单金额|预计金额|合同金额|采购金额|退款金额|销售额|价格|数量|库存|销量|阅读量|互动量|报价|分数|评分)(大于|超过|高于|低于|小于|>|<)\s*([\d,.一二三四五六七八九十两百千万]+)\s*元?(?:的(?:订单|记录|客户|工单|商品|合同|报价|条目|数据))?$/);
  if (amount && !negative) {
    const value = quantity(amount[3]);
    if (value !== undefined) return condition(flow, {field:amount[1],op:/低于|小于|</.test(amount[2]) ? "lt" : "gt",value});
  }
  if (negative && flow.source.kind === "feishu_bitable") {
    const short = phrase.match(/^(已成交|已完成|已取消|已关闭|已处理|已退款|已解决)的(客户|订单|工单|记录)$/);
    const names = flow.source.fieldNames?.filter(field=>field === "状态" || field === short?.[2]+"状态");
    if (short && names?.length === 1) return condition(flow,{field:names[0],op:"neq",value:short[1]});
  }
  const state = phrase.match(/^(状态|客户状态|订单状态|处理状态|跟进阶段|优先级|问题状态|负责人)(?:为|是|等于|=)[「“"]?([\p{L}\d_-]{1,24}?)[」”"]?(?:的(?:订单|客户|记录|任务|工单|条目|数据))?$/u);
  if (state && !compound.test(state[2]) && !state[2].includes("的") && !/^(?:我|本人|自己|我自己)$/.test(state[2])) {
    return condition(flow, {field:state[1],op:negative ? "neq" : "eq",value:state[2]});
  }
}

function objectIntent(text: string, folder: boolean): TriggerIntent | undefined {
  const name = folder ? "(?:这个|这份|该|当前)(?:文件|文档)" : "(?:这一条|这条|这个|该|当前)(?:记录|对象|事件|消息|条目)";
  const request = text.replace(lasting,"");
  const action = request.replace(new RegExp("^"+name+"|"+name+"(?:了)?$"), "");
  if (action === request) return;
  const verb = action.replace(lasting, "").replace(/了$/, "");
  if (/^(?:重新关注|重新跟进|恢复关注|恢复处理|恢复跟进|取消忽略)$/.test(verb)) {
    return {scope:"object",ignored:false};
  }
  const persistent = request !== text || lasting.test(action) || /^(?:不再|不用再|别再|不要再)/.test(verb);
  if (verb === "忽略" || (persistent && /^(?:不再|不用再?|别再?|不要再?|不)(?:跟进|处理|关注|监听|管)$/.test(verb))) {
    return {scope:"object",ignored:true};
  }
}

function adjustment(rule: Rule, request: string, agents: readonly Agent[]): TriggerPatch | undefined {
  const flow = "source" in rule ? rule : undefined;
  const target = flow?.target;
  if (target && target.kind !== "create_matter" && target.kind !== "wake_or_create_matter") return;

  const folder = "folderPath" in rule ? rule : rule.source.kind === "folder" ? rule.source : undefined;
  const text = request.replace(requestEnding, "");
  // Never guess whether a trailing word is part of a free-form literal.
  // Quotes or the trailing noun in “包含退款的消息就行” delimit the value.
  if (text !== request && /含|带有|状态|跟进阶段|优先级|负责人/.test(text)
      && !/(?:[」”"]|的(?:文件|消息|记录|内容|事件|订单|客户|任务|工单|条目|数据))$/.test(text)
      && (include.test(text) || exclude.test(text))) return;
  const scoped = folder && adjustFolder(folder, flow, text);
  if (scoped) return scoped;
  if (flow) {
    const change = adjustFlow(flow,text);
    if (change) return change;
  }

  const owner = "folderPath" in rule ? rule : target;
  if (!owner || (!flow && !owner.promptTemplate?.trim() && !owner.playbookId) || target?.projectRouteRules?.length) return;
  const currentAgentId = "folderPath" in rule ? rule.targetAgentId : target?.ownerAgentId;
  const delegate = request.match(delegation);
  if (delegate) {
    const id = uniqueDelegate(delegate[1], agents);
    if (id && id !== currentAgentId) return {targetAgentId:id};
  }
  if (/^(?:(?:加上|附上|补上|标注|列出|给出|保留)(?:负责人|截止时间|截止日期|来源|原文链接|优先级|处理建议|异常原因|结论)(?:(?:和|及|、|与)(?:负责人|截止时间|截止日期|来源|原文链接|优先级|处理建议|异常原因|结论))*|只列出异常数据)$/.test(text)) {
    const old = owner.promptTemplate?.trimEnd();
    if (old && !old.includes(text)) return {promptTemplate:old + "\n" + text + "。"};
  }
}

/**
 * Only called for locally authored messages. Every clause must be an explicit
 * rule change. Unclear intent leaves the original message on the normal path.
 */
export function parseTriggerIntent(rule: Rule, text: string, agents: readonly Agent[]): TriggerIntent | undefined {
  if (!text || text.length > 240) return;
  const raw = revisionText(text);
  if (!raw || temporary.test(raw)) return;
  const plugin = "source" in rule && (rule.id.startsWith("flow:plugin:") ||
    (rule.target.kind === "execute_action" && rule.target.actionType === "plugin_action"));
  const folder = "folderPath" in rule ? rule : rule.source.kind === "folder" ? rule.source : undefined;

  const body = raw.replace(lasting, "").replace(polite, "");
  const toggle = body.replace(requestEnding, "").match(/^(?:先)?(暂停|停用|恢复|启用|重新开启|重新启用|关闭|开启|pause|resume)\s*(?:这条|这个|这项|该|当前|整个|整条|this |the )?(?:文件夹监听|事件触发规则|监听规则|自动化规则|触发规则|自动化|规则|监听|watcher|rule|automation)$/i);
  if (toggle) {
    const enabled = !/^(?:暂停|停用|关闭|pause)$/i.test(toggle[1]);
    if (rule.enabled !== enabled && !(enabled && (plugin || ("source" in rule && rule.filter.packBinding?.pending)))) {
      return {scope:"rule",patch:{enabled}};
    }
    return;
  }
  if (plugin || ("source" in rule && rule.filter.packBinding?.pending)) return;
  const object = objectIntent(raw.replace(requestEnding, ""),!!folder);
  if (object) return object;
  if ("source" in rule) {
    const batch = batchWindow(rule, body, true);
    if (batch) return {scope:"rule",patch:batch};
  }
  const request = body.replace(/^(?:把|将)?(?:(?:这条|这个|这项|该|当前)(?:监听规则|触发规则|规则|监听|自动化))(?:调整为|改成|改为|设为|设置为)/, "");
  if (request === body && !lasting.test(raw)) return;
  const patch: TriggerPatch = {};
  // Only a complete positive list of file types makes “其他的不用管”
  // redundant. Never swallow a second instruction or a named exception.
  const types = folder && include.test(request)
    ? request.replace(/\s*[,;。]?\s*(?:其他|其它|别的|其余)(?:的)?(?:文件|格式)?(?:都)?(?:不用|不要|无需|不)(?:再)?(?:管|处理|看)(?:了)?$/, "")
    : request;
  const command = types !== request && fileExtensions(types.replace(include,"").replace(requestEnding,"")) ? types : request;
  const parts = command.split(/(?:[;。]|,(?!\s*\.?[a-z0-9]))\s*/i);
  for (const part of parts) {
    const next = adjustment(rule, part.trim(), agents);
    if (!next || Object.keys(next).some(k=>k in patch)) return;
    Object.assign(patch,next);
  }
  if (folder) {
    if (patch.recursive === !!folder.recursive) delete patch.recursive;
    if (patch.extensions && patch.globPattern?.split(",").some(mask=>patch.extensions!.some(ext=>mask.toLowerCase()==="!exclude:*"+ext))) return;
    const original = existingTypes(folder);
    if (patch.extensions?.length === original.length && patch.extensions.every(e=>original.includes(e))) delete patch.extensions;
  }
  return Object.keys(patch).length ? {scope:"rule",patch} : undefined;
}
