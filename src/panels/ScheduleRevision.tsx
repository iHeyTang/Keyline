import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ScheduleRevisionPatch as Patch, ScheduleRevisionDetail as Detail, ScheduleRevisionPreview } from "../../packages/agent/schedule-revisions.ts";
import type { ScheduleSimulation } from "../../packages/agent/schedule-evidence.ts";
import { nextRun, ruleClock, scheduleChanges, timing, weekdays } from "../shared/schedule-revision";
import { RevisionSelect } from "./RevisionSelect";
import { useI18n } from "../shared/i18n";
import "./proactive-draft.css";
import "./schedule-revision.css";

export type ScheduleProposal = { revision:string; patch:Patch; explicit?:boolean; changedSinceRun?:boolean };
type Preview = ScheduleRevisionPreview & { simulation:ScheduleSimulation };
type Props = {
  id:string;
  orgId:string;
  proposal?:ScheduleProposal;
  ticket?:string;
  onChanged:(data:Detail)=>void;
  onClose:()=>void;
  onBusy?:(value:boolean)=>void;
  onTitle?:(title:string)=>void;
  onTask?:(id:string)=>void;
  alternative?:ReactNode;
  busy?:boolean;
};

export function scheduleRequest<T>(args:object) {
  return invoke<T>("agent_workspace_rpc",{method:"schedule_revision",args});
}
const errorText=(e:unknown)=>e instanceof Error ? e.message : String(e);

function Simulation({simulation:s,zone,onTask}:{simulation:ScheduleSimulation;zone:string;onTask?:Props["onTask"]}) {
  const {tr,locale}=useI18n();
  if (!s.rows.length) return <small className="pd-note">{s.note}</small>;
  return <details className="sr-evidence" open={!!s.possibleMisses || undefined}>
    <summary>{tr("模拟最近 {n} 次运行", "Simulate {n} recent runs",{n:s.sampleCount})}
      {s.fewerNotifications!=null && tr(" · 少提醒 {n} 次"," · {n} fewer notifications",{n:s.fewerNotifications})}
      {s.fewerAnalyses!=null && tr(" · 少分析 {n} 次"," · {n} fewer analyses",{n:s.fewerAnalyses})}
      {!!s.possibleMisses && <strong>{tr(" · 可能遗漏 {n} 次"," · {n} possible misses",{n:s.possibleMisses})}</strong>}
    </summary>
    <div className="sr-rows">
      {s.note && <small>{s.note}</small>}
      {s.rows.map(r=>{
        const at=new Date(r.at).toLocaleString(locale,{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit",hourCycle:"h23",timeZone:zone});
        return <div key={r.taskId} data-effect={r.effect}>
          {onTask ? <button type="button" title={tr("打开原任务","Open run")} onClick={()=>onTask(r.taskId)}>{at}</button> : <time>{at}</time>}
          <span>{r.reason}</span>
        </div>;
      })}
    </div>
  </details>;
}

export function ScheduleRevision(props:Props) {
  const {id,orgId,proposal,ticket,onChanged,onClose,onBusy,onTask}=props;
  const {tr,locale,isEn}=useI18n();
  const [detail,setDetail]=useState<Detail>();
  const [reload,retry]=useState(0);
  const [loadError,setLoadError]=useState("");
  const [patch,setPatch]=useState<Patch>(proposal?.patch ?? {});
  const [version,setVersion]=useState<string>();
  const [history,setHistory]=useState(!proposal);
  const [receipt,setReceipt]=useState<"apply"|"restore">();
  const [checked,setChecked]=useState<{key:string;preview?:Preview;error?:string}>();
  const [error,setError]=useState("");
  const [saving,setSaving]=useState(false);
  const lock=useRef(false);
  const live=useRef(true);
  const [edit,setEdit]=useState(false);
  const [confirm,setConfirm]=useState(false);
  useEffect(()=>{
    let active=true;
    live.current=true;
    setLoadError("");
    void scheduleRequest<Detail>({id,orgId,action:"get"}).then(d=>{
      if (!active) return;
      setDetail(d);
      props.onTitle?.(d.current.title);
      setVersion(d.history[0]?.id);
      if (!reload && proposal && proposal.revision!==d.revision) {
        setLoadError(tr("规则已变化，请先核对最新版。","This schedule changed. Check the latest settings."));
      }
    }).catch(e=>{if(active)setLoadError(errorText(e));});
    return ()=>{active=false;live.current=false;};
  },[id,orgId,reload]);
  const key=detail && (!receipt || history) && (!history || version)
    ? JSON.stringify({orgId,id,locale,revision:detail.revision,...(history?{versionId:version}:{patch})}) : "";
  useEffect(()=>{
    if (!key || loadError) return;
    let active=true;
    const timer=window.setTimeout(()=>{
      void scheduleRequest<Preview>({...JSON.parse(key),action:"preview"}).then(preview=>{
        if(active)setChecked({key,preview});
      }).catch(e=>{if(active)setChecked({key,error:errorText(e)});});
    },120);
    return ()=>{active=false;clearTimeout(timer);};
  },[key,loadError]);
  const busy=saving || !!props.busy;
  const close=<button type="button" className="pd-quiet" disabled={busy} onClick={onClose}>{tr("取消","Cancel")}</button>;
  // A complete prompt or an automatic proposal must be generated from the new
  // settings. Reapplying the old body here would undo a concurrent edit.
  const refresh=!history && (ticket || patch.text!==undefined)
    ? <span>{tr("请关闭后根据最新规则重新提出调整。","Close and request changes against the latest settings.")}</span>
    : <button type="button" onClick={()=>{
    setChecked(undefined);setConfirm(false);setDetail(undefined);setError("");setEdit(false);retry(v=>v+1);
  }}>{tr("载入最新版","Reload latest")}</button>;
  if (loadError || !detail) return <div className="pd-draft sr-panel">{loadError
    ? <><div role="alert" className="pd-error">{loadError}</div><div className="pd-line">{close}{refresh}</div></>
    : <span role="status">{tr("正在读取定时规则…","Loading schedule…")}</span>}</div>;
  const {current,agents}=detail;
  if (receipt && !history) return <div className="pd-draft sr-panel">
    <div role="status">{receipt==="restore" ? tr("已恢复配置，未补跑或重发","Settings restored without replaying any runs")
      : !current.enabled ? tr("已保存，规则保持暂停","Saved and paused")
      : tr("已更新原定时任务","Schedule updated")}
      {current.enabled && <div className="pd-note">{tr("下次执行","Next run")} · {nextRun(current,isEn)}</div>}
    </div>
    <div className="pd-line pd-actions">
      {!!detail.history.length && <button type="button" className="pd-quiet" onClick={()=>{setConfirm(false);setHistory(true);}}>
        {tr("查看或恢复旧版","Review or restore")}
      </button>}
      <button type="button" className="pd-primary" onClick={onClose}>{tr("完成","Done")}</button>
    </div>
  </div>;
  if (history && !version) return <div className="pd-draft sr-panel">
    <p>{tr("还没有旧版。修改并保存后，本机会保留最近 10 个不同的配置。","No earlier versions. Up to 10 distinct configurations are kept locally.")}</p>
    <div className="pd-line"><button type="button" onClick={onClose}>{tr("返回","Back")}</button></div>
  </div>;
  const preview=checked?.key===key ? checked.preview : undefined;
  const issue=error || (checked?.key===key ? checked.error : "");
  const next=preview?.candidate;
  const diffs=preview ? scheduleChanges(detail,preview,isEn) : [];
  const clock=ruleClock(current);
  const cadence=patch.cadence ?? current.cadence;
  const correct=(change:Patch)=>{setError("");setConfirm(false);setPatch({...patch,...change});};
  const who=agents.find(a=>a.id===current.targetAgentId)?.name;
  const destination=detail.destination || (current.notifyConnectorBindingId ? tr("外部通知","External notifications") : tr("仅 Keyline","Keyline only"));
  const secondary=[detail.projectName,detail.toolName,who,destination].filter(Boolean).join(" · ");
  const changedSinceRun=!history && (proposal?.changedSinceRun || reload>0);
  const mustConfirm=history || changedSinceRun || !!preview?.simulation.possibleMisses || !!patch.disableExternal;
  const save=async()=>{
    if (!preview || busy || lock.current || !key) return;
    if (mustConfirm && !confirm) {setConfirm(true);return;}
    const action=history?"restore":"apply";
    lock.current=true;setSaving(true);onBusy?.(true);setError("");
    try {
      const data=await scheduleRequest<Detail>({...JSON.parse(key),ticket,action,confirmed:true});
      if (!live.current) return;
      props.onTitle?.(data.current.title);
      setReceipt(action);setDetail(data);setHistory(false);setVersion(data.history[0]?.id);
      setChecked(undefined);setConfirm(false);setEdit(false);
      onChanged(data);
    } catch(e) {
      if(live.current){setError(errorText(e));setConfirm(false);}
    } finally {
      lock.current=false;onBusy?.(false);if(live.current)setSaving(false);
    }
  };
  return <div className="pd-draft sr-panel" onKeyDown={e=>{
    if(e.key!=="Tab")e.stopPropagation();
    if(e.key==="Escape" && !e.nativeEvent.isComposing && !busy){
      e.preventDefault();if(confirm)setConfirm(false);else if(edit)setEdit(false);else onClose();
    }
  }}>
    <fieldset disabled={busy} aria-busy={busy}>
      <div className="sr-context">{secondary}</div>
      {changedSinceRun && <div role="status" className="pd-note">{tr("规则已修改，以下调整以最新版为准。请核对后再确认。","The schedule has changed. Review the latest settings before confirming.")}</div>}
      {history && <label className="pd-field">{tr("本机版本记录","Local history")}
        <RevisionSelect value={version} disabled={confirm} onChange={e=>{setVersion(e.target.value);setError("");}}>
          {detail.history.map((v,i)=><option key={v.id} value={v.id}>
            {i?tr("前 {n} 版","{n} revisions ago",{n:i+1}):tr("上一版","Previous")} · {new Date(v.at).toLocaleString(locale)}
          </option>)}
        </RevisionSelect>
      </label>}
      {edit && !history && !confirm && <>
        <div className="pd-line">
          <label className="pd-field">{tr("重复方式","Repeat")}
            <RevisionSelect value={cadence} onChange={e=>correct({cadence:e.target.value as Patch["cadence"],weekday:undefined})}>
              {current.cadence==="once" && <option value="once">{tr("单次","Once")}</option>}
              <option value="hourly">{tr("每小时","Hourly")}</option><option value="daily">{tr("每天","Daily")}</option>
              <option value="weekdays">{tr("工作日","Weekdays")}</option><option value="weekly">{tr("每周","Weekly")}</option>
            </RevisionSelect>
          </label>
          {cadence==="weekly" && <label className="pd-field">{tr("星期","Day")}<RevisionSelect value={patch.weekday ?? clock.weekday}
            onChange={e=>correct({weekday:Number(e.target.value),shiftMinutes:undefined})}>
            {weekdays(isEn).map((name,i)=><option key={name} value={i}>{name}</option>)}
          </RevisionSelect></label>}
          <label className="pd-field">{tr("执行时间","Time")}
            <input type="time" value={patch.time ?? (patch.shiftMinutes && next ? ruleClock(next).time : clock.time)}
              onChange={e=>correct({time:e.target.value,shiftMinutes:undefined})}/>
          </label>
        </div>
        <label className="pd-field">{tr("执行要求","Instructions")}
          <textarea rows={3} value={patch.text ?? current.text} onChange={e=>correct({text:e.target.value})}/>
        </label>
        {!!(patch.text ?? current.text).trim() && <label className="pd-field">{tr("执行伙伴","Partner")}
          <RevisionSelect value={patch.targetAgentId ?? current.targetAgentId ?? ""} onChange={e=>correct({targetAgentId:e.target.value||undefined})}>
            {!current.targetAgentId && <option value="">{tr("默认伙伴","Default partner")}</option>}
            {agents.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}
          </RevisionSelect>
        </label>}
        {current.toolId && <label className="pd-field">{tr("小工具检查后何时继续处理","When to continue after checking")}
          <RevisionSelect value={patch.toolGateMode ?? current.toolGateMode ?? "always"}
            onChange={e=>correct({toolGateMode:e.target.value as Patch["toolGateMode"]})}>
            <option value="always">{tr("每次处理","Every check")}</option>
            <option value="on_non_empty">{tr("工具有结果时","If there is a result")}</option>
            <option value="on_change">{tr("工具结果变化时","Only if the tool result changes")}</option>
          </RevisionSelect>
        </label>}
        <label className="pd-check"><input type="checkbox" checked={!!(patch.onlyNotifyOnChange ?? current.onlyNotifyOnChange)}
          onChange={e=>correct({onlyNotifyOnChange:e.target.checked})}/>{tr("仅在最终结果有变化时提醒","Notify only when the final result changes")}</label>
        {current.notifyConnectorBindingId && <label className="pd-check"><input type="checkbox" checked={!!patch.disableExternal}
          onChange={e=>correct({disableExternal:e.target.checked})}/>{tr("停用外部推送，仅在 Keyline 查看","Disable external notifications")}</label>}
      </>}
      {preview && next && <>
        <div className="sr-change" aria-live="polite">
          {diffs.map(d=><div key={d.label}>
            <span>{d.label}</span><div><span>{d.before}</span><span className="sr-arrow" aria-hidden="true"> → </span><b>{d.after}</b></div>
          </div>)}
          {!diffs.some(d=>d.label===tr("执行时间","Schedule")) &&
            <div><span>{tr("执行时间","Schedule")}</span><div>{timing(next,isEn)}</div></div>}
          <div><span>{tr("下次执行","Next run")}</span><div>{nextRun(next,isEn)} {next.enabled && next.timeZone}</div></div>
        </div>
        {patch.onlyNotifyOnChange && !patch.toolGateMode && !history && (!ticket || !proposal?.patch.onlyNotifyOnChange) && <div className="pd-note">
          {tr("仍按原频率检查和处理，只减少相同结果的提醒。","Checks and processing continue. Repeated notifications are suppressed.")}
        </div>}
        {next.enabled && (next.onlyNotifyOnChange || next.toolGateMode==="on_change") && preview.resetsBaseline && <div className="pd-note">{tr("下次执行会重新建立比较基准，可能收到一次新提醒。","The next run establishes a new baseline and may notify you once.")}</div>}
        {(!history || !!preview.simulation.rows.length) && <Simulation simulation={preview.simulation} zone={current.timeZone} onTask={onTask}/>}
        {confirm && <div role="status">{history
          ? tr("仅恢复配置，保留执行记录和当前启停状态。不补跑或重发。","Restore settings only. Keep run history and enabled state. No replay.")
          : patch.disableExternal ? tr("后续结果只保留在 Keyline，不再推送到原会话。","Future results will stay in Keyline.")
          : changedSinceRun && !preview.simulation.possibleMisses ? tr("确认后将更新当前规则。","Confirmation updates the current schedule.")
          : tr("请核对会减少的处理或通知。确认后对后续运行生效。","Review the missed analyses or notifications. Changes affect future runs.")}</div>}
      </>}
      {!issue && !preview && <div role="status">{tr("正在核对调整…","Checking changes…")}</div>}
      {issue && <div className="pd-error" role="alert">{issue} {/刷新/.test(issue) && refresh}</div>}
      <div className="pd-line pd-actions">
        {!confirm && !receipt && props.alternative && <div className="sr-send">{props.alternative}</div>}
        {confirm ? <button type="button" className="pd-quiet" onClick={()=>setConfirm(false)}>{tr("返回","Back")}</button>
          : receipt ? <button type="button" className="pd-quiet" onClick={()=>setHistory(false)}>{tr("返回","Back")}</button>:close}
        {!history && !confirm && <button type="button" onClick={()=>setEdit(!edit)}>
          {edit ? tr("收起编辑","Hide editor") : tr("修改方案","Edit changes")}</button>}
        <button type="button" className="pd-primary" disabled={!preview || !!error} onClick={()=>void save()}>
          {saving ? tr("保存中…","Saving…") : history ? confirm ? tr("确认恢复","Confirm restore") : tr("恢复此版本","Restore this version")
            : mustConfirm && !confirm ? tr("核对更新","Review update") : tr("确认更新","Confirm update")}
        </button>
      </div>
    </fieldset>
  </div>;
}
