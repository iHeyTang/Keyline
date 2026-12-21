import {useContext,useEffect,useRef,useState} from "react";
import {invoke} from "@tauri-apps/api/core";
import {Modal} from "../../packages/ui/index.js";
import type {TriggerInsight} from "../../packages/agent/trigger-insights.ts";
import type {TriggerRef,TriggerDetail as Detail,TriggerPlan,TriggerPreview as Preview,TriggerFields} from "../../packages/agent/trigger-revisions.ts";
import type {TriggerPatch as Patch,TriggerIntent} from "../../packages/agent/trigger-intent.ts";
import {useI18n} from "../shared/i18n";
import {formatSignalSourceKindLabel} from "./automation-view-model";
import {ProactiveActions} from "./ProactiveHelp";
import "./proactive-draft.css";
import "./schedule-revision.css";

export function triggerRequest<T>(args:object) {
  return invoke<T>("agent_workspace_rpc",{method:"trigger_revision",args});
}

type Props={target:TriggerRef;plan?:TriggerPlan;onClose:()=>void;onChanged:()=>void;
  insight?:TriggerInsight;onNever?:()=>void;onTask?:(id:string)=>void;
  sendMessage?:()=>Promise<void>;onManage?:()=>void;history?:boolean};
type Files={matched:number;scanned:number;examples:string[];excluded?:string[];limited:boolean};
const reason=(e:unknown)=>e instanceof Error?e.message:String(e);
const modes=["on_change_update_linked","on_change_new","once_per_entity","always"] as const;
const names={on_change_update_linked:["变化时续接未完成的任务","Update open task"],
  on_change_new:["变化时新建任务","New task on change"],once_per_entity:["每个对象仅一次","Once per item"],always:["每次命中都处理","Every match"]};
const clause:Record<string,string>={eq:"等于",neq:"不等于",gt:"大于",lt:"小于",in:"属于",not_in:"不属于",empty:"为空",
  not_empty:"不为空",regex:"匹配",contains:"包含",not_contains:"不包含"};
function rows(d:Detail,f:TriggerFields,en:boolean) {
  const yn=(v:boolean|undefined)=>v?en?"Yes":"是":en?"No":"否";
  const none=en?"None":"无";
  const agent=d.agents.find(a=>a.id===f.targetAgentId)?.name ?? (f.targetAgentId?(en?"Unavailable":"原伙伴不可用"):(en?"Default":"默认伙伴"));
  const entries=[
    ["名称","Name",f.title],["状态","Status",f.enabled?en?"Enabled":"已开启":en?"Paused":"已暂停"],
    ["监听位置","Folder",f.folderPath],["文件类型","Files",f.extensions && (f.extensions.map(e=>e.replace(/^\./,"").toUpperCase()).join("、")||(en?"All files":"全部文件"))],
    ["子文件夹","Subfolders",f.folderPath && yn(f.recursive)],
    ["文件名","Pattern",f.folderPath && (f.globPattern?.split(/[,，\n]+/).map(v=>v.trim().replace(/^!exclude:/i,en?"Except ":"排除 ")).join("、")||none)],
    ["字段条件","Fields",f.fieldPredicates && (f.fieldPredicates.map(p=>[p.field,en?p.op:clause[p.op]||p.op,p.value].join(" ").trim()).join("\n")||none)],
    ["内容包含","Include",f.textPattern ?? undefined],["内容排除","Exclude",f.excludePattern ?? undefined],
    ["重复处理","Repeat",f.dedupMode && names[f.dedupMode]?.[en?1:0]],
    ["合并窗口","Batch",f.batchWindowSec===undefined?undefined:f.batchWindowSec?f.batchWindowSec+(en?" s":" 秒"):none],
    ["执行伙伴","Partner",d.canDelegate?agent:undefined],["处理要求","Instructions",f.promptTemplate],
  ];
  return entries.map(([cn,english,val])=>({label:(en?english:cn)!,value:val||none,visible:!!val && val!==none}));
}

export function TriggerRevision({target,plan,onClose,onChanged,sendMessage,onManage,history,insight,onNever,onTask}:Props) {
  const {tr,isEn,locale}=useI18n();
  const actions=useContext(ProactiveActions);
  const [d,setDetail]=useState<Detail>();
  const [step,setStep]=useState<"home"|"review"|"edit"|"history"|"done">(history?"history":plan?"review":"home");
  const [intent,setIntent]=useState<TriggerIntent>(plan?.intent ?? {scope:"rule",patch:{}});
  const [version,setVersion]=useState<string>();
  const [error,setError]=useState("");
  const [receipt,setReceipt]=useState("");
  const [busy,setBusy]=useState(false);
  const [preview,setPreview]=useState<{key:string;data?:Preview;error?:string}>();
  const [files,setFiles]=useState<{key:string;data:Files}>();
  const lock=useRef(false);
  const alive=useRef(true);
  const [ref,setRef]=useState(target);
  const [reload,setReload]=useState(0);
  const [extText,setExtText]=useState<string>();
  const [batchText,setBatchText]=useState<string>();
  const [confirm,setConfirm]=useState(false);
  const [stale,setStale]=useState(false);
  useEffect(()=>{
    let live=true;
    alive.current=true;
    setDetail(undefined);setError("");setPreview(undefined);setStale(false);
    void triggerRequest<Detail>({...ref,action:"get"}).then(r=>{
      if (!live) return;
      setDetail(r);setVersion(r.history[0]?.id);
      if (!reload && plan && r.revision!==plan.revision) {
        setStale(true);setError(tr("规则已更新，请核对最新设置。","This rule changed. Review the latest version."));
      }
    }).catch(e=>{if(live)setError(reason(e));});
    return ()=>{live=false;alive.current=false;};
  },[ref,reload]);

  const past=step==="history", editing=step==="edit";
  const suggested=(!receipt && !reload && !past) ? insight : undefined;
  const patch=intent.scope==="rule"?intent.patch:{};
  const key=d && !stale && (past?!!version:step==="review" || editing && Object.keys(patch).length)
    ? JSON.stringify({...ref,insightTicket:suggested?.ticket,revision:d.revision,...(past?{scope:"rule",versionId:version}:intent)}) : "";
  useEffect(()=>{
    if (!key) return;
    let live=true;
    const timeout=window.setTimeout(()=>{
      void triggerRequest<Preview>({...JSON.parse(key),action:"preview"}).then(data=>{
        if(live)setPreview({key,data});
      }).catch(e=>{if(live)setPreview({key,error:reason(e)});});
    },120);
    return ()=>{live=false;window.clearTimeout(timeout);};
  },[key]);
  const data=key && preview?.key===key ? preview.data : undefined;
  const issue=error || (key && preview?.key===key ? preview.error : "");
  const disabled=busy || stale;
  function change(next:TriggerIntent,to:typeof step) {
    setError("");setIntent(next);setConfirm(false);setStep(to);setFiles(undefined);
  }
  function home() {setBatchText(undefined);setExtText(undefined);change({scope:"rule",patch:{}},"home");}
  const modify=(v:Patch)=>change({scope:"rule",patch:{...patch,...v}},"edit");
  async function run(fn:()=>Promise<void>) {
    if (lock.current) return;
    lock.current=true;setBusy(true);setError("");
    try { await fn(); } catch(e) {
      if (!alive.current) return;
      setError(reason(e));setConfirm(false);
      if (/已变化|已更新/.test(reason(e)))setStale(true);
    } finally {lock.current=false;if(alive.current)setBusy(false);}
  }
  const needsCheck=past || (data?.scope==="rule" && (d?.changedSinceRun || !!data?.warning ||
    data?.fields.dedupMode==="always" && d?.fields.dedupMode!=="always"));
  const save=async()=>{
    if (!data || !key || disabled) return;
    if (needsCheck && !confirm) {
      setConfirm(true);return;
    }
    await run(async()=>{
      const result=await triggerRequest<Detail>({...JSON.parse(key),action:past?"restore":"apply",confirmed:true});
      if (!alive.current) return;
      setDetail(result);setVersion(result.history[0]?.id);
      setReceipt(data.scope==="object" ? data.ignored ? tr("已忽略该对象，其他对象照常处理","Item ignored. Other items are unaffected.")
        : tr("已恢复关注，未重置处理记录","Following again. Existing records are retained.")
        : past ? tr("已恢复配置，保留当前启停状态","Restored without changing the enabled state")
        : !result.fields.enabled ? tr("已保存，规则处于暂停状态","Saved and paused") : tr("已更新原规则","Rule updated"));
      setConfirm(false);setStep("done");onChanged();actions?.saved();
    });
  };
  const close=()=>{if(!lock.current)onClose();};
  const allowMessage=sendMessage && !receipt && !past && !confirm;
  const cancel=<button type="button" className="pd-quiet" onClick={close} disabled={busy}>{tr("取消","Cancel")}</button>;
  const message=allowMessage && <button type="button" onClick={()=>void run(async()=>{await sendMessage();onClose();})}>
    {tr("作为消息发送","Send as message")}</button>;
  const retry=<button type="button" disabled={busy} onClick={()=>{home();setReload(n=>n+1);}}>{tr("查看最新设置","View latest")}</button>;
  const body=()=>{
    if (!d || stale) return <>{!issue && <div role="status">{tr("读取原规则…","Loading rule…")}</div>}
      <div className="pd-line pd-actions">{cancel}{message}{issue && retry}</div></>;
    const f=d.fields, next={...f,...patch};
    const orig=rows(d,f,isEn);
    const diffs=data?rows(d,data.fields,isEn).flatMap((r,i)=>r.value!==orig[i].value?[{...r,before:orig[i].value}]:[]):[];
    const added=suggested?.type==="correction" && f.promptTemplate &&
      data?.fields.promptTemplate?.startsWith(f.promptTemplate+"\n")
        ? data.fields.promptTemplate.slice(f.promptTemplate.length).trim() : "";
    const file=d.kind==="watcher";
    const item=file?tr("这个文件","this file"):tr("这条记录","this record");
    const object=d.object;
    const scopeLabel=object?.ignored?tr("恢复关注{item}","Follow {item}",{item}):tr("忽略{item}","Ignore {item}",{item});
    const full=onManage ?? (()=>actions?.editTrigger?.(d.kind,d.id));
    const historyBtn=<button type="button" onClick={()=>change({scope:"rule",patch:{}},"history")}>{tr("版本记录","History")}</button>;
    const origin=[d.project,file?tr("文件夹监听","Folder watcher"):formatSignalSourceKindLabel(d.source as Parameters<typeof formatSignalSourceKindLabel>[0]),d.tool,d.destination].filter(Boolean).join(" · ");
    const sampleKey=key || d.revision;
    const sample=files?.key===sampleKey?files.data:undefined;
    const sampleButton=file && <button type="button" disabled={editing && !!key && !data}
      onClick={()=>void run(async()=>{
        const results=await triggerRequest<Files>({...ref,action:"files",scope:"rule",revision:d.revision,insightTicket:suggested?.ticket,...((editing || suggested) && key?{patch}:{})});
        if (alive.current)setFiles({key:sampleKey,data:results});
      })}>{tr("预览匹配文件","Preview matching files")}</button>;
    const samples=sample && <div className="pd-preview tr-preview-files">
      {tr("当前可见的 {n} 个文件中，{m} 个符合条件。只核对文件名与路径，不会处理。","{m} matches in {n} visible files. Names and paths only. Nothing was dispatched.",{n:sample.scanned,m:sample.matched})}
      {sample.limited && tr("仅统计可读取的部分范围。","Partial results only.")}
      {!!sample.excluded?.length && <strong>{tr("仍会匹配的文件示例","Examples still matching")}</strong>}
      {sample.examples.map(v=><div key={v}>{v}</div>)}
      {!sample.examples.length && <div>{tr("无","None")}</div>}
      {!!sample.excluded?.length && <><strong>{tr("将不再匹配的文件示例","Examples excluded by this change")}</strong>
        {sample.excluded.map(v=><div key={v}>{v}</div>)}</>}
    </div>;
    if (step==="done") return <>
      <div role="status">{receipt}</div>
      <div className="pd-note">{f.enabled?tr("已开启 · 后续按当前规则处理","Enabled for subsequent events"):tr("已暂停 · 不会自动开启","Remains paused")}</div>
      <div className="pd-line pd-actions"><button type="button" className="pd-quiet" onClick={home}>{tr("查看规则","View rule")}</button>
        {d.history.length>0 && historyBtn}<button type="button" className="pd-primary" onClick={onClose}>{tr("完成","Done")}</button></div></>;
    if (step==="home") return <>
      <div className="sr-context">{origin}</div>
      {ref.taskId && <div className="pd-note">{d.count?tr("这次合并了 {n} 条记录。请在来源中选择单个对象。","This run combined {n} items. Select one at the source.",{n:d.count})
        : d.outcome==="updated_linked"?tr("本次变化续接了原任务。","This change updated the existing task.")
        : d.outcome==="error"?tr("本次处理失败。","This run failed.")
        : d.at?tr("触发于 {time}","Triggered at {time}",{time:new Date(d.at).toLocaleString(locale)})
        : tr("仅展示当前设置，早期运行没有完整的触发记录。","Current settings only. This older run lacks a full receipt.")}</div>}
      {ref.taskId && d.at && !d.changedSinceRun && !d.count && d.outcome==="dispatched" && <div className="pd-note">
        {file && d.fileType ? tr("这个 {ext} 文件符合当时的目录与文件筛选条件。","This {ext} file matched the folder and file filters.",{ext:d.fileType.slice(1).toUpperCase()})
          :tr("该记录符合触发条件，已创建任务。","This record matched and created a task.")}
      </div>}
      {d.delivery && <div className="pd-note">{tr("此规则带有本机交付授权。调整或重新开启时，请在完整设置中核对授权。","This rule has a local delivery grant. Review it in full settings before editing or re-enabling.")}</div>}
      {d.changedSinceRun && <div className="pd-note">{tr("触发后规则已修改，以下是最新设置。","These settings have changed since this run.")}</div>}
      <div className="sr-change">{orig.map((row,i)=>i && row.visible?<div key={row.label}><span>{row.label}</span><div>{row.value}</div></div>:null)}</div>
      {object && <div className="tr-object"><span>{object.label}</span>
        <button type="button" onClick={()=>change({scope:"object",ignored:!object.ignored},"review")}>{scopeLabel}</button></div>}
      {!object && !!d.ignored.length && <details><summary>{tr("已忽略的文件","Ignored files")} · {d.ignored.length}</summary>
        {d.ignored.map(v=><button key={v.taskId} type="button" onClick={()=>{home();setRef({orgId:ref.orgId,taskId:v.taskId});}}>{v.label}</button>)}</details>}
      <div className="pd-line pd-actions">
        {sampleButton}
        {!d.plugin && !d.delivery && !d.pending && historyBtn}
        <button type="button" onClick={()=>{close();full();}}>{d.plugin?tr("管理插件订阅","Manage subscription"):tr("完整设置","Full settings")}</button>
      </div>
      {samples}
      <div className="pd-line pd-actions">{cancel}
        {!d.pending && (!(d.plugin || d.delivery) || f.enabled) && <button type="button" onClick={()=>change({scope:"rule",patch:{enabled:!f.enabled}},"review")}>
          {f.enabled?tr("暂停整条规则","Pause rule"):tr("重新开启","Enable rule")}</button>}
        {!d.plugin && !d.delivery && !d.pending && <button type="button" className="pd-primary" onClick={()=>change({scope:"rule",patch:{}},"edit")}>{tr("调整同类触发","Adjust future matches")}</button>}
      </div>
    </>;
    if (past && !version) return <>
      <p>{tr("尚无旧版。调整筛选或处理要求后，本机保留最近 10 个不同配置。","No earlier versions. Up to 10 earlier settings are kept locally.")}</p>
      <div className="pd-line"><button type="button" onClick={history?close:home}>{tr("返回","Back")}</button></div>
    </>;
    return <>
      <div className="sr-context">{origin}</div>
      {suggested && !editing && !confirm && <div className="tr-basis">
        <div>{suggested.reason}</div>
        <details><summary>{tr("查看依据 · {n} 条任务","View evidence · {n} tasks",{n:suggested.evidence.length})}</summary>
          <small>{tr("核对原任务后，可在「自动化」的这条规则中继续查看建议。","After checking a task, reopen this rule in Automations to review the suggestion.")}</small>
          <div className="sr-rows">{suggested.evidence.map(row=>
            <div key={row.taskId}><button type="button" onClick={()=>onTask?.(row.taskId)}>
              {row.title} · {new Date(row.at).toLocaleString(locale)} ↗</button></div>)}</div></details>
      </div>}
      {d.changedSinceRun && <div className="pd-note">{tr("这次运行后规则已变更，请按最新设置核对。","Rule changed since this run. Review the current settings.")}</div>}
      {past && <label className="pd-field">{tr("本机版本记录","Local versions")}
        <select value={version} disabled={confirm} onChange={e=>{setError("");setVersion(e.target.value);}}>
          {d.history.map((v,i)=><option key={v.id} value={v.id}>{i===0?tr("上一版","Previous"):tr("前 {n} 版","{n} versions ago",{n:i+1})} · {new Date(v.at).toLocaleString(locale)}</option>)}
        </select></label>}
      {editing && !confirm && <>
        {f.folderPath && <>
          <label className="pd-field">{tr("文件类型，用逗号隔开","File types, comma separated")}
            <input placeholder={tr("全部文件","All files")} value={extText ?? next.extensions?.join(", ")} onChange={e=>{
              const raw=e.target.value;setExtText(raw);modify({extensions:raw.split(/[,，、\s]+/).filter(Boolean)});
            }}/></label>
          <label className="pd-field">{tr("文件名匹配","File name pattern")}
            <input value={next.globPattern ?? ""} placeholder={file?"*.pdf, !exclude:*草稿*":"*.pdf"} onChange={e=>modify({globPattern:e.target.value})}/></label>
          <div className="pd-line"><label className="pd-check"><input type="checkbox" checked={!!next.recursive}
            onChange={e=>modify({recursive:e.target.checked})}/>{tr("包含子文件夹","Include subfolders")}</label>{sampleButton}</div>
          {samples}
        </>}
        {!file && <>
          <div className="tr-fields">
            {next.fieldPredicates?.map((p,i)=>{
              const write=(change:Partial<typeof p>)=>modify({fieldPredicates:next.fieldPredicates!.map((q,j)=>i===j?{...p,...change}:q)});
              return <div key={i} className="pd-line">
                <input value={p.field} aria-label={tr("字段名称","Field")} placeholder={tr("字段名称","Field")} onChange={e=>write({field:e.target.value})}/>
                <select aria-label={tr("匹配条件","Match")} value={p.op} onChange={e=>write({op:e.target.value as typeof p.op})}>
                  {Object.keys(clause).map(op=><option key={op} value={op}>{isEn?op:clause[op]}</option>)}
                </select>
                {!["empty","not_empty"].includes(p.op) && <input aria-label={tr("匹配值","Value")} value={String(p.value ?? "")} placeholder={p.op==="in" || p.op==="not_in" ? tr("用逗号隔开","Comma separated"):tr("匹配值","Value")} onChange={e=>write({value:e.target.value})}/>}
                <button type="button" aria-label={tr("移除条件","Remove condition")} onClick={()=>modify({fieldPredicates:next.fieldPredicates!.filter((_,j)=>i!==j)})}>×</button>
              </div>;
            })}
            <button type="button" onClick={()=>modify({fieldPredicates:[...next.fieldPredicates??[],{field:"",op:"eq",value:""}]})}>
              {tr("添加字段条件","Add field condition")}</button>
            {(next.fieldPredicates?.length ?? 0)>1 && <small>{tr("同时满足全部条件","Match all conditions")}</small>}
          </div>
          <div className="pd-line">{(["textPattern","excludePattern"] as const).map(k=><label key={k} className="pd-field">
            {k==="textPattern"?tr("内容包含","Include"):tr("内容排除","Exclude")}
            <input value={next[k] ?? ""} placeholder={tr("可填正则表达式","Regex supported")} onChange={e=>modify({[k]:e.target.value})}/></label>)}</div>
          <div className="pd-line">
          {d.canDelegate && <label className="pd-field">{tr("同一对象再次出现","Repeat events")}
            <select value={next.dedupMode} onChange={e=>modify({dedupMode:e.target.value as Patch["dedupMode"]})}>
              {modes.map(m=><option value={m} key={m}>{names[m][isEn?1:0]}</option>)}</select></label>}
          {d.canBatch && <label className="pd-field">{tr("合并秒数，0 表示逐条处理","Batch seconds, 0 for separate items")}
            <input type="number" step="1" min="0" max="86400" value={batchText ?? next.batchWindowSec ?? 0}
              onChange={e=>{setBatchText(e.target.value);modify({batchWindowSec:e.target.value===""?-1:Number(e.target.value)});}}/></label>}
          </div>
        </>}
        {d.canDelegate && <>
          <label className="pd-field">{tr("处理要求","Instructions")}<textarea rows={3} value={next.promptTemplate ?? ""}
            onChange={e=>modify({promptTemplate:e.target.value})}/></label>
          <label className="pd-field">{tr("执行伙伴","Partner")}
            <select value={next.targetAgentId ?? ""} onChange={e=>modify({targetAgentId:e.target.value || undefined})}>
              {!f.targetAgentId && <option value="">{tr("默认伙伴","Default partner")}</option>}
              {d.agents.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
        </>}
      </>}
      {data && <>
        {data.scope==="object" && object?<div className="pd-preview"><b>{scopeLabel}</b>{"\n"}{object.label}{"\n"}
          {data.ignored?(file?tr("仅跳过同一目录中这个路径的文件，其他文件不受影响。","Skip only this file path."):tr("只忽略这条记录的后续变化，其他记录不受影响。","Only changes to this record are ignored.")):
            tr("从后续变化继续，不清除已处理记录。","Resume future changes without resetting processed items.")}</div>
          : <><div className="sr-change">{diffs.map(row=><div key={row.label}><span>{row.label}</span>
            <div>{added && row.label===tr("处理要求","Instructions")
              ? <>{row.before}{"\n"}<b>＋ {added}</b></> : <>{row.before} → <b>{row.value}</b></>}</div></div>)}</div>
            <div className="pd-note">{!data.fields.enabled ? tr("保存后保持暂停，已有任务不变。","Remains paused. Existing tasks are unchanged.")
              : data.newBaseline?tr("仅处理生效后的变化。已有内容先记录，不补跑。","Existing items become the baseline without replay.")
              : tr("对后续触发生效，不修改已生成的任务。","Only affects future triggers. Existing tasks stay unchanged.")}</div></>}
        {data.warning && <div className="pd-note">{data.warning}</div>}
        {data.fields.dedupMode==="always" && data.scope==="rule" && <div className="pd-note">{tr("每次命中都会处理，即使内容没有变化。","Every match is processed even when unchanged.")}</div>}
        {confirm && <div role="status">{past?tr("仅恢复上述配置。保留当前启停状态、处理记录和忽略项。","Restore only the changes shown. Keep enabled state, history and ignores."):tr("请再次确认上面的调整范围。","Confirm the scope above.")}</div>}
      </>}
      {suggested?.type==="ignore" && file && !editing && !confirm && data &&
        <><div className="pd-line">{sampleButton}</div>{samples}</>}
      {suggested && !editing && !confirm && !issue && <button type="button" className="pd-quiet tr-never" onClick={onNever}>
        {tr("这条规则不再建议此类调整","Don’t suggest this change for this rule again")}</button>}
      {key && !data && !issue && <div role="status">{tr("正在核对…","Checking…")}</div>}
      <div className="pd-line pd-actions">
        {confirm?<button type="button" className="pd-quiet" onClick={()=>setConfirm(false)}>{tr("返回","Back")}</button>
          : suggested && editing ? <button type="button" className="pd-quiet" onClick={()=>setStep("review")}>{tr("返回","Back")}</button>
          : plan && !receipt || history ? cancel : <button type="button" className="pd-quiet" onClick={home}>{tr("返回","Back")}</button>}
        {message}
        {!past && !confirm && !editing && intent.scope==="rule" && intent.patch.enabled===undefined && !d.plugin && <button type="button" onClick={()=>setStep("edit")}>{tr("修改方案","Edit changes")}</button>}
        <button type="button" className="pd-primary" disabled={!data || !!error} onClick={()=>void save()}>
          {past ? confirm?tr("确认恢复","Confirm restore"):tr("恢复此版本","Restore version")
            : data?.scope==="object"?data.ignored?tr("确认忽略","Confirm ignore"):tr("恢复关注","Follow again")
            : needsCheck && !confirm ? tr("核对更新","Review update") : tr("确认更新","Confirm update")}</button>
      </div>
    </>;
  };
  return <Modal open className="pp-org-modal sr-modal tr-modal"
    title={d?tr("「{name}」{suffix}","{name} · {suffix}",{name:d.fields.title,suffix:past?tr("版本记录","History"):tr("触发规则","Trigger rule")})
      :tr("触发规则","Trigger rule")} onCancel={close}>
    <div className="pd-draft sr-panel" onKeyDown={e=>{if(e.key!=="Tab")e.stopPropagation();}}>
      {issue && <div role="alert" className="pd-error">{issue} {!stale && d && /已变化/.test(issue) && retry}</div>}
      <fieldset disabled={busy} aria-busy={busy}>{body()}</fieldset>
    </div>
  </Modal>;
}
