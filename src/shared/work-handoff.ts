import { invoke } from "@tauri-apps/api/core";
import type { WorkChoice } from "../panels/WorkHistoryPanel";
import type { WorkDetail } from "../../packages/agent/work-history-types.ts";
import type { ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import { readAgentArtifactBytes, readDraftAttachmentBytes } from "../panels/agent-image";
import { previousToolInput } from "./work-save";
import { tr } from "./i18n";
import { bytesToBase64, openPinnedToolWindow } from "./tool-launcher";
import { acceptsMaterial, prepareToolMaterials, type MaterialItem } from "./tool-materials";
import type { WorkspaceOpenTarget } from "../panels/workspace-window-helpers";

const rpc = <T,>(method:string,args:unknown) => invoke<T>("agent_workspace_rpc",{method,args});
const invalid = () => new Error(tr("任务或材料已变化，请重新选择。","This task or its materials changed. Select again."));

export async function readWorkMaterial(orgId:string, taskId:string, material:{id:string;size:number}, signal?:AbortSignal) {
  if (!Number.isSafeInteger(material.size) || material.size<=0 || material.size>64*1024*1024) throw invalid();
  const bytes=new Uint8Array(material.size);
  for(let offset=0;offset<bytes.length;) {
    signal?.throwIfAborted();
    const length=Math.min(bytes.length-offset,512*1024);
    const {base64}=await rpc<{base64:string}>("work_history_read",{orgId,taskId,id:material.id,offset,length});
    const chunk=atob(base64);
    if(chunk.length!==length) throw invalid();
    for(let i=0;i<length;i++) bytes[offset+i]=chunk.charCodeAt(i);
    offset+=length;
  }
  return bytes;
}

export type WorkReference = (items: MaterialItem[],text:string)=>void|Promise<void>;

export async function applyWork(choice:WorkChoice, orgId:string, scope:string|undefined, question:string,
  tools:readonly ToolRegistryRecord[], signal:AbortSignal, reference?:WorkReference) {
  const {task,action,items,previous}=choice;
  const continuing=action==="continue";
  if(task.orgId!==orgId || (continuing && task.status==="cancelled")) throw invalid();
  const check=async()=>{
    signal.throwIfAborted();
    const current=await rpc<WorkDetail>("work_history_get",{orgId,taskId:task.id});
    if(current.id!==task.id || current.orgId!==orgId || current.projectId!==task.projectId ||
        current.updatedAt!==task.updatedAt || current.status!==task.status) throw invalid();
    signal.throwIfAborted();
    return current;
  };
  const current=await check();
  const historical=[...current.materials,...current.outputs,...current.snapshots.flatMap(s=>s.materials)];
  if (items.some(i=>i.id.startsWith("history:") && !historical.some(m=>m.id===i.artifactId && !m.missing))) throw invalid();
  const read=async(item:MaterialItem):Promise<Uint8Array>=>{
    signal.throwIfAborted();
    const {artifactId,size,name,contextId,selectedText}=item;
    const mimeType=item.mime||item.type||"application/octet-stream";
    if(artifactId && size){
      const spec={id:artifactId,name,size,mimeType};
      return item.id.startsWith("history:") ? readWorkMaterial(orgId,task.id,spec,signal) : readAgentArtifactBytes(spec,signal);
    }
    if(selectedText!=null) return new TextEncoder().encode(selectedText);
    if(item.file) return new Uint8Array(await item.file.arrayBuffer());
    if(contextId) return readDraftAttachmentBytes({id:item.nativeId||item.id,contextId,name,size,mimeType},signal);
    if(item.base64) return Uint8Array.from(atob(item.base64),c=>c.charCodeAt(0));
    throw invalid();
  };
  const prompt=question.trim() || (action==="new" ? task.question?.trim() : "");
  const text=[...new Set([prompt,choice.text.trim()].filter(Boolean))].join("\n\n");
  if(action==="tool") {
    const tool=tools.find(t=>t.id===(choice.toolId??task.toolId) && t.enabled && t.hasCustomView);
    const input=tool?.materialInput;
    if(!tool || !input || items.some(i=>!acceptsMaterial(input,i))) throw invalid();
    const baseline=previous && current.snapshots.find(s=>s.id===previous.id && s.toolId===tool.id);
    if(previous && !baseline) throw invalid();
    const keylineMaterials=await prepareToolMaterials(input,items,read,bytesToBase64);
    await check();
    await openPinnedToolWindow({
      title:tool.title,toolId:tool.id,returnOrgId:orgId,returnScope:"task:"+task.id,
      workBinding:{taskId:task.id,projectId:task.projectId,updatedAt:current.updatedAt,
        materials:items.map(i=>({artifactId:i.id.startsWith("history:") ? i.artifactId:undefined,
          previousId:i.previousId,batch:i.batch}))},
      initialInput:{keylineMaterials,...(input.extractTables?{keylineExtractTables:true}:{}),
        ...(text ? {keylineQuestion:text}:{}),...previousToolInput(baseline,tool.id)},
    });
    return;
  }
  if(items.length>6) throw Error(tr("草稿最多可放 6 份附件，请减少勾选。","Choose up to six attachments for a draft."));
  if(reference && (action==="reference" || (continuing && scope==="task:"+task.id))) {
    const selected=await Promise.all(items.map(async item=>{
      if (scope || !item.id.startsWith("history:")) return item;
      const bytes = await read(item);
      return {...item,file:new File([new Uint8Array(bytes)],item.name,{type:item.type||item.mime})};
    }));
    signal.throwIfAborted();
    await reference(selected,choice.text);
    return;
  }
  const attachments:NonNullable<WorkspaceOpenTarget["attachments"]>=[];
  for(const item of items) {
    const workRelation = continuing && !item.id.startsWith("history:") && (item.previousId || item.batch)
      ? {taskId:task.id,previousId:item.previousId,batch:item.batch} : undefined;
    const common={id:crypto.randomUUID(),name:item.name,type:item.mime || item.type || "application/octet-stream",workRelation};
    if (item.artifactId && item.size && item.id.startsWith("history:")) {
      attachments.push({...common,size:item.size,artifactId:item.artifactId});
    } else {
      const bytes=await read(item);
      if(item.size!=null && item.size!==bytes.length) throw invalid();
      attachments.push({...common,base64:bytesToBase64(bytes)});
    }
  }
  await check();
  const target:WorkspaceOpenTarget={
    historySource:{taskId:task.id,updatedAt:task.updatedAt},toolHandoffId:crypto.randomUUID(),
    returnOrgId:orgId,draftText:text,attachments,
    ...(continuing ? {toolReturn:true,taskId:task.id} :
      {toolNewTask:{projectId:task.projectId},agentId:action==="new" ? task.agentId : undefined}),
  };
  await invoke("agent_workspace_open",{target});
}
