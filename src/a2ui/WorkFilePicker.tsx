import { useLayoutEffect, useRef } from "react";
import { MAX_TOOL_FILES, MAX_TOOL_INPUT_BYTES } from "../../packages/agent/material-input.ts";
import { WorkHistoryPanel } from "../panels/WorkHistoryPanel";
import { useI18n } from "../shared/i18n";
import { readWorkMaterial } from "../shared/work-handoff";
import "./save-work.css";
import { fileDropExtensions } from "../shared/tool-file-batch.ts";

export interface PickRequest {
  orgId:string;
  limit?:number;
  extensions?:string[];
  bytes?:number;
  accept:(files:File[])=>Promise<void>;
}

/** This picker belongs to the host. A FileDrop only receives the selected payloads. */
export function WorkFilePicker({request,onClose}:{request:PickRequest;onClose:()=>void}) {
  const {tr}=useI18n();
  const active=useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const opener = document.activeElement;
    return () => {
      active.current?.abort();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({preventScroll:true});
    };
  }, []);
  const limit=Math.min(MAX_TOOL_FILES,request.limit ?? MAX_TOOL_FILES);
  const extensions=fileDropExtensions(request.extensions);
  return <div className="a2ui-secret-backdrop" role="dialog" aria-modal="true"
    onKeyDownCapture={event => {
      if (event.key !== "Tab") return;
      const controls = event.currentTarget.querySelectorAll<HTMLElement>("button:enabled, input:enabled, select:enabled");
      const last = controls.length - 1;
      if (last >= 0 && event.target === controls[event.shiftKey ? 0 : last]) {
        event.preventDefault();
        controls[event.shiftKey ? last : 0].focus();
      }
    }}
    aria-label={tr("引用历史材料","Use previous files")}>
    <div className="a2ui-secret-sheet work-save work-pick">
      <strong className="a2ui-secret-title">{tr("引用历史材料","Use previous files")}</strong>
      <p className="a2ui-secret-desc">{tr("只向当前工具提供所选文件，最多 {n} 份。","Share only checked files with the current tool, up to {n}.",{n:limit})}</p>
      <WorkHistoryPanel orgId={request.orgId} question="" items={[]} tools={[]} manual pickOnly pickLimits={{limit,extensions,bytes:request.bytes}} onClose={onClose}
        onApply={async ({task,items})=>{
          if(!items.length || items.length>limit) throw Error(tr("请选择 1 至 {n} 份文件。","Select 1 to {n} files.",{n:limit}));
          if (items.reduce((total,item)=>total+(item.size??0),0)>Math.min(request.bytes??MAX_TOOL_INPUT_BYTES,MAX_TOOL_INPUT_BYTES))
            throw Error(tr("材料过大，请减少勾选。","Too large. Choose fewer files."));
          const controller=new AbortController();
          active.current=controller;
          const files:File[]=[];
          for(const item of items) {
            if(!item.artifactId || !item.size || !item.id.startsWith("history:") ||
                extensions.length && !extensions.some(ext=>item.name.toLowerCase().endsWith("."+ext))) {
              throw Error(tr("无法使用「{name}」，请检查格式或重新选择。","Cannot use {name}. Check its format or select another file.",{name:item.name}));
            }
            const bytes=await readWorkMaterial(request.orgId,task.id,{id:item.artifactId,size:item.size},controller.signal);
            files.push(new File([new Uint8Array(bytes)],item.name,{type:item.type??item.mime}));
          }
          controller.signal.throwIfAborted();
          await request.accept(files);
          if(!controller.signal.aborted) onClose();
        }}/>
    </div>
  </div>;
}
