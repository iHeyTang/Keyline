import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button, SegmentedCapsule } from "../../packages/ui/index.js";
import type { SaveWorkEffect } from "../../packages/agent/a2ui.ts";
import type { WorkDetail, WorkSaveInput, WorkTask } from "../../packages/agent/work-history-types.ts";
import { type WorkBinding, type ResolvedWorkFile, workFilePayload } from "../shared/work-save.ts";
import { materialDisplayNames } from "../shared/tool-materials.ts";
import { bytesToBase64 } from "../shared/tool-launcher.ts";
import { useI18n } from "../shared/i18n";
import "./save-work.css";

const rpc = <T,>(method: string, args: unknown) => invoke<T>("agent_workspace_rpc", { method, args });

export interface WorkSaveRequest {
  requestId:string;
  orgId:string;
  files:ResolvedWorkFile[];
  effect:SaveWorkEffect;
}

export function SaveWorkDialog({ request, toolId, question, binding, origin, onClose, onSaved }: {
  request: WorkSaveRequest; toolId:string; question:string; binding?:WorkBinding; origin?:string;
  onClose:()=>void; onSaved:(saved:WorkDetail)=>void;
}) {
  const {tr} = useI18n();
  const {orgId,files,effect,requestId}=request;
  const names = materialDisplayNames(files);
  const [title,setTitle]=useState(effect.title.trim().slice(0,120));
  const [query,setQuery]=useState("");
  const [existing,setExisting]=useState(!!origin);
  const [taskId,setTaskId]=useState(origin);
  const [task,setTask]=useState<WorkTask>();
  const [tasks,setTasks]=useState<WorkTask[]>([]);
  const [pending,setPending]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [saved,setSaved]=useState<WorkDetail>();
  const lock=useRef(false);
  const form=useRef<HTMLFormElement>(null);
  useEffect(()=>{
    if(!existing || saved) return;
    let live=true;
    setPending(true);
    setError("");
    const timer=window.setTimeout(async()=>{
      try {
        if(taskId) {
          const detail=await rpc<WorkDetail>("work_history_get",{orgId,taskId});
          if (detail.orgId!==orgId || detail.id!==taskId) throw Error(tr("原任务已不可用。","Task unavailable."));
          if(live) setTask(detail);
        } else {
          const list=await rpc<WorkTask[]>("work_history_search",{orgId,manual:true,query});
          if(live) setTasks(list.filter(t=>t.orgId===orgId && t.status!=="cancelled"));
        }
      } catch(e) { if(live) setError(String(e)); }
      finally { if(live) setPending(false); }
    }, taskId?0:170);
    return ()=>{live=false;window.clearTimeout(timer);};
  },[existing,taskId,orgId,query,saved]);
  const current=existing && task?.id===taskId ? task : undefined;
  const stale=!!(current && binding?.taskId===current.id && binding.updatedAt!=null && binding.updatedAt!==current.updatedAt);
  const disabled=busy || (existing ? !current || pending || stale || current.status==="cancelled" : !title.trim());
  const save=async()=>{
    if(disabled || lock.current || saved) return;
    lock.current=true;setBusy(true);setError("");
    try{
      const sameTask=binding?.taskId && binding.taskId===current?.id;
      const input: WorkSaveInput = {orgId,requestId,toolId,question,title:current?.title ?? title.trim(),
        taskId:current?.id,projectId:current ? current.projectId : binding?.projectId,
        summary:effect.summary,data:effect.data,expectedUpdatedAt:current?.updatedAt,
        materials:await workFilePayload(files, sameTask ? binding : undefined, bytesToBase64)};
      const detail=await rpc<WorkDetail>("work_history_save", input);
      setSaved(detail);onSaved(detail);
    } catch(e) {setError(String(e));} finally {lock.current=false;setBusy(false);}
  };
  const resultLabel = files.length
    ? tr("本次结果和 {n} 份材料","Result and {n} files",{n:files.length})
    : tr("本次结果","Result");
  return <div className="a2ui-secret-backdrop" role="dialog" aria-modal="true" aria-label={tr("保存到任务","Save to task")}
    onKeyDown={e=>{
      e.stopPropagation();
      if(e.key==="Escape" && !busy) onClose();
      if(e.key==="Tab") {
        const nodes=Array.from(form.current?.querySelectorAll<HTMLElement>("button:enabled,input:enabled,summary") ?? [])
          .filter(node => node.getClientRects().length);
        if(nodes.length && e.target===nodes[e.shiftKey?0:nodes.length-1]) {
          e.preventDefault();nodes[e.shiftKey?nodes.length-1:0].focus();
        }
      }
    }}>
    <form ref={form} className="a2ui-secret-sheet work-save" onSubmit={e=>{e.preventDefault();void save();}}>
      <strong className="a2ui-secret-title">{saved ? tr("已保存到「{name}」","Saved to “{name}”",{name:saved.title}) : tr("保存到任务","Save to task")}</strong>
      {saved ? <>
        <p className="a2ui-secret-desc">{tr("{result}已保存，未发送消息。","{result} saved. No message sent.",{result:resultLabel})}</p>
        <div className="a2ui-secret-actions">
          <Button type="button" size="small" variant="text" onClick={onClose}>{tr("完成","Done")}</Button>
          <Button type="button" size="small" variant="filled" autoFocus onClick={async()=>{
            try {
              await rpc("work_history_get",{orgId,taskId:saved.id});
              await invoke("agent_workspace_open",{target:{taskId:saved.id,returnOrgId:orgId,historySource:{taskId:saved.id,updatedAt:saved.updatedAt}}});
              onClose();
            } catch(e){setError(String(e));}
          }}>{tr("查看任务","View task")}</Button>
        </div>
      </> : <>
        <SegmentedCapsule className="work-save-switch" aria-label={tr("保存位置","Save destination")}>
          {[false,true].map(v=>
          <Button variant="capsule" key={String(v)} disabled={busy} aria-pressed={v===existing} onClick={()=>{setExisting(v);setError("");}}>
            {v?tr("已有任务","Existing task"):tr("新建任务","New task")}</Button>)}
        </SegmentedCapsule>
        {!existing ? <input className="a2ui-secret-input" autoFocus aria-label={tr("任务名称","Task title")} placeholder={tr("任务名称","Task title")} maxLength={120}
          value={title} disabled={busy} onChange={e=>setTitle(e.target.value)} /> :
          taskId ? <div className="work-save-target"><span>{current?.title ?? (pending?tr("读取中…","Loading…"):tr("任务不可用","Task unavailable"))}
            {current && <small>{[current.project,current.owner].filter(Boolean).join(" · ")}</small>}</span>
            <button type="button" autoFocus disabled={busy} onClick={()=>{setTask(undefined);setTaskId(undefined);setTasks([]);}}>{tr("更换","Change")}</button></div>
          : <><input className="a2ui-secret-input" type="search" autoFocus value={query}
              aria-label={tr("查找已有任务","Search tasks")} placeholder={tr("查找已有任务","Search tasks")} onChange={e=>{setTasks([]);setQuery(e.target.value);}}/>
            <div className="work-save-list">{pending ? tr("查找中…","Searching…") : !tasks.length ? tr("没有匹配的任务","No tasks found")
              :tasks.map(t=><button type="button" key={t.id} onClick={()=>setTaskId(t.id)}>{t.title}
                <small>{[t.project,t.owner,new Date(t.updatedAt).toLocaleDateString()].filter(Boolean).join(" · ")}</small></button>)}</div></>}
        <details className="work-save-details"><summary>{resultLabel}</summary>
          {!!names.length && <ul>{names.map((name,i)=><li key={i}>{name}{files[i].batch ? " · "+files[i].batch : ""}</li>)}</ul>}
          {question && <p>{question}</p>}<p>{effect.summary}</p>
          {effect.data && <details><summary>{tr("比较数据","Comparison data")}</summary><pre>{JSON.stringify(effect.data,null,2)}</pre></details>}
        </details>
        <p className="a2ui-secret-desc" role={stale ? "alert" : undefined}>{stale?tr("原任务已有更新，请重新核对材料或另存为新任务。","The task changed. Check your materials or save a new task."):
          existing?tr("保留历史版本，不发消息，不重开任务。","Keep prior versions. No message will be sent or task reopened."):
          tr("存为已完成任务，不发消息，不启动伙伴。","Save as completed without sending a message or starting an agent.")}</p>
        <div className="a2ui-secret-actions">
          <Button type="button" size="small" variant="text" disabled={busy} onClick={onClose}>{tr("取消","Cancel")}</Button>
          <Button type="submit" size="small" variant="filled" disabled={disabled}>{busy?tr("保存中…","Saving…"):tr("确认保存","Confirm save")}</Button>
        </div>
      </>}
      {error && <p role="alert" className="a2ui-secret-desc">{error}</p>}
    </form>
  </div>;
}
