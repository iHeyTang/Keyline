import type { TaskSchedule } from "../../packages/agent/protocol.ts";
import type { ScheduleRevisionDetail, ScheduleRevisionPreview } from "../../packages/agent/schedule-revisions.ts";

// Use the schedule's own wall clock, including when the user is travelling.
export function ruleClock(s:TaskSchedule) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone:s.timeZone, hourCycle:"h23",
    weekday:"short", hour:"2-digit", minute:"2-digit" }).formatToParts(s.startsAt);
  const part = (key:string) => parts.find(p=>p.type===key)?.value ?? "";
  return { time:part("hour")+":"+part("minute"), weekday:["Sun","Mon","Tue","Wed","Thu","Fri","Sat"].indexOf(part("weekday")) };
}

export function nextRun(s:TaskSchedule,en:boolean) {
  if (!s.enabled) return en ? "Paused" : "已暂停";
  if (s.nextAt == null) return en ? "No further runs" : "暂无下次执行";
  if (s.nextAt <= Date.now()) return en ? "Due now" : "已到执行时间";
  return new Intl.DateTimeFormat(en ? "en-US" : "zh-CN",{timeZone:s.timeZone,month:"short",day:"numeric",
    weekday:"short",hour:"2-digit",minute:"2-digit",hourCycle:"h23",year:"numeric"}).format(s.nextAt);
}

export const weekdays = (en:boolean) => en ? ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"]
  : ["周日","周一","周二","周三","周四","周五","周六"];

export function timing(s:TaskSchedule,en:boolean) {
  const {time,weekday}=ruleClock(s);
  if (s.cadence==="hourly") return en ? "Hourly at :"+time.slice(-2) : "每小时 "+time.slice(-2)+" 分";
  if (s.cadence==="once") return new Intl.DateTimeFormat(en?"en-US":"zh-CN",{
    timeZone:s.timeZone,year:"numeric",month:"2-digit",day:"2-digit"}).format(s.startsAt)+" "+time;
  const interval = s.cadence==="weekdays" ? en?"Weekdays":"工作日"
    : s.cadence==="weekly" ? (en?"Every ":"每")+weekdays(en)[weekday] : en?"Daily":"每天";
  return interval+" "+time;
}

export function scheduleChanges(data:ScheduleRevisionDetail, preview:ScheduleRevisionPreview,en:boolean) {
  const a=data.current,b=preview.candidate;
  const entries:{label:string,before:string,after:string}[]=[];
  const pair=(cn:string, english:string, before:string, after:string, force=false)=>{
    if(before!==after || force) entries.push({label:en?english:cn,before,after});
  };
  const flag=(state:boolean)=>state ? en?"Active":"运行中" : en?"Paused":"暂停";
  const agent=(s:TaskSchedule)=>s.toolId && !s.text && (!s.playbookId || s.useSavedPrompt) ? en?"Tool only":"只运行小工具"
    : data.agents.find(p=>p.id===s.targetAgentId)?.name || (s.targetAgentId ? en?"Unavailable":"原伙伴不可用" : en?"Default":"默认伙伴");
  const gate=(s:TaskSchedule)=>!s.toolId ? "—" : s.toolGateMode==="on_change" ? en?"When changed":"工具结果变化时"
    : s.toolGateMode==="on_non_empty" ? en?"If nonempty":"工具有结果时" : en?"Always":"每次";
  const notify=(s:TaskSchedule)=>s.onlyNotifyOnChange ? en?"Changes only":"仅结果变化时" : en?"Every result":"每次有结果";
  const route=(s:TaskSchedule,desc?:string)=>s.notifyConnectorBindingId ? desc||(en?"External delivery":"外部推送") : en?"Keyline only":"仅在 Keyline 查看";
  const none = en?"None":"无";
  pair("名称","Name",a.title,b.title);
  pair("状态","Status",flag(a.enabled),flag(b.enabled));
  pair("执行时间","Schedule",timing(a,en),timing(b,en));
  pair("时区","Time zone",a.timeZone,b.timeZone);
  pair("执行伙伴","Partner",agent(a),agent(b),a.targetAgentId!==b.targetAgentId);
  if (a.text && b.text.startsWith(a.text+"\n")) {
    pair("新增要求","Added instruction",none,b.text.slice(a.text.length).trim());
  } else pair("执行要求","Instructions",a.text||none,b.text||none);
  pair("通知方式","Notify",notify(a),notify(b));
  pair("通知对象","Destination",route(a,data.destination),route(b,preview.destination),
    a.notifyExternalChatId!==b.notifyExternalChatId || a.notifyConnectorBindingId!==b.notifyConnectorBindingId);
  pair("处理条件","Process",gate(a),gate(b));
  pair("小工具","Tool",a.toolId ?? none,b.toolId ?? none);
  pair("工具输入","Tool input",a.toolInputJson || none,b.toolInputJson || none);
  pair("快捷指令","Shortcut",a.playbookId || none,b.playbookId || none);
  pair("指令变量","Inputs",JSON.stringify(a.variableValues ?? {}),JSON.stringify(b.variableValues ?? {}));
  if (a.playbookId || b.playbookId) pair("指令来源","Prompt",a.useSavedPrompt ? en?"Saved":"保存的内容" : en?"Linked":"跟随指令",
    b.useSavedPrompt ? en?"Saved":"保存的内容" : en?"Linked":"跟随指令");
  pair("协作方式","Workflow",a.workflowMode ?? "single",b.workflowMode ?? "single");
  return entries;
}
