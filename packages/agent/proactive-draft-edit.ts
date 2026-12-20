import { draftAutomationLocally } from "./automation-draft.ts";

// Local edits only. An instruction cannot change the recipient, attach new
// material, expand a scope, enable a rule, send a message or commit this draft.
export function editProactiveDraft(kind: string, body: string, raw: string) {
  const change = raw.trim();
  if (!change || change.length > 400) throw new Error("请用一句话说明要改的地方。");
  const rename = change.match(/^(?:请|帮我)?(?:改名(?:为|叫)?|(?:名字|名称)改(?:成|为)|就叫|rename(?: to)?\s+)([^，。；\n]{1,80})[。.]?$/i);
  if (rename?.[1]?.trim()) return { title: rename[1].trim() };
  const replace = change.match(/^(?:把|将)?[「“"]?([^「」“”"]{1,100}?)[」”"]?(?:替换为|换成|改成|改为)[「“"]?([^「」“”"]{1,200})[」”"]?$/);
  if (replace?.[1] && body.includes(replace[1])) return { body: body.replaceAll(replace[1], () => replace[2]) };
  const drop = change.match(/^(?:去掉|删除|删掉|移除)(?:第)?(\d+)(?:条|项)(?:要求|规范|标准)?[。.]?$/);
  if (kind === "skill" && drop) {
    const rules = body.split("\n").filter(s => s.trim());
    const index = Number(drop[1]) - 1;
    if (index < 0 || index >= rules.length || rules.length < 2) throw new Error("请检查条目编号，至少要保留一项。");
    return { body: rules.filter((_, i) => i !== index).join("\n") };
  }
  let extra = change;
  const patch: { cadence?: string; time?: string; weekday?: number; body?: string; extensions?: string } = {};
  const [first, ...other] = change.split(/[，,；;。]/);
  if (kind === "schedule" && /每周|每月|每天|每日|工作日|(?:周|星期)[一二三四五六日天]|[\d一二三四五六七八九十两](?:点|时|[:：]\d)|\b(daily|monthly|weekly|weekdays?|every|am|pm)\b/i.test(first)) {
    if (/每月|每小时|每隔|隔周|周末|monthly|hourly|biweekly|(?:不要|别|取消|暂停|不再)/i.test(first)) throw new Error("请直接选择适用的频率和时间。");
    const normalized = first.replace(/((?:周|星期|礼拜)[一二三四五六日天])\s*(?=[\d一二三四五六七八九十两]{1,3}(?:[:：]|点|时))/g, "$1的");
    const clocks = [...normalized.matchAll(/(?:\d+[:：]\d+|[\d一二三四五六七八九十两]+[点时](?:半|一刻|三刻|整|[零\d一二三四五六七八九十两]+分)?|\d+\s*(?:am|pm)\b)/gi)];
    const clock = clocks[0];
    if (clocks.length > 1 || clock && (/^\d+[:：]/.test(clock[0]) && !/^(?:[01]?\d|2[0-3])[:：][0-5]\d$/.test(clock[0])
      || /^(?:2[4-9]|[3-9]\d|\d{3,}|二十[四五六七八九]|[三四五六七八九]十)[点时]/.test(clock[0])
      || /[点时](?:[6-9]\d|\d{3,})分/.test(clock[0]))) throw new Error("请选择一个有效时间。");
    const parsed = draftAutomationLocally(normalized, { agents: [], projects: [], playbooks: [], connectors: [], externalChannelLinks: [] }).schedule;
    if (!parsed || (parsed.weekdays?.length ?? 0) > 1 || parsed.cadence === "hourly") throw new Error("请直接选择适用的频率和时间。");
    if (parsed.cadence !== "once" && /每周|每天|每日|工作日|(?:周|星期)[一二三四五六日天]|\b(daily|weekly|weekdays?|every)\b/i.test(first)) patch.cadence = parsed.cadence;
    if (parsed.weekdays?.length) patch.weekday = parsed.weekdays[0];
    if (clock) {
      patch.time = [parsed.hour, parsed.minute].map(n => String(n).padStart(2, "0")).join(":");
    }
    if (!Object.keys(patch).length) throw new Error("请直接选择适用的频率和时间。");
    const tail = clock ? normalized.slice(clock.index! + clock[0].length).trim() : "";
    extra = [tail && /^(?:再|加|并|补充|检查|统计|整理|汇总|比较|分析|核对|优先|只|列出|按|输出)/.test(tail) ? tail : "", ...other].filter(Boolean).join("，");
  }
  if (kind === "watcher" && /^(?:只(?:接收|看|监听|处理|要)|后缀(?:改为|改成)|only)\s*\.?[a-z0-9]{1,12}(?:\s*(?:[,，、和 ]|and)\s*\.?[a-z0-9]{1,12})*(?:文件)?$/i.test(change)) {
    patch.extensions = (change.replace(/^(?:only)|\band\b/gi, "").match(/[a-z0-9]+/gi) ?? []).join(", ").toLowerCase();
    return patch;
  }
  const add = extra.trim().replace(/^(?:再加(?:上|一句|一条)?[，,]?|增加(?:一条)?|加上|补充(?:一条)?[，,]?|add\s+)[:：\s]*/i, "").trim();
  if (add) {
    patch.body = [body.trim(), add].filter(Boolean).join("\n");
    if (patch.body.length > 4000) throw new Error("内容过长，请精简后再试。");
  }
  if (!Object.keys(patch).length) throw new Error("请具体描述要修改的内容。");
  return patch;
}
