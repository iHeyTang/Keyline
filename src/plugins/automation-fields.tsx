import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import type { PlatformEndpoint, SignalSourceConfig } from "../../packages/agent/protocol.ts";
import { Button, CapsuleSelect } from "../../packages/ui/index.js";
import { useI18n } from "../shared/i18n";
import { message } from "./provider-ui";
import { sourceValue, type AutomationSourceEditor } from "./automation";

export interface AutomationFieldsProps {
  advanced?: boolean;
  source?: SignalSourceConfig;
  setSource: (next: SignalSourceConfig) => void;
  endpoints: readonly PlatformEndpoint[];
  setManualError: (message: string | null) => void;
  suggestTitle: (title: string) => void;
  addFilter: (field: string) => void;
  onInspectedFields?: (fields: string[]) => void;
}

export function AutomationFields({editor,source,advanced,setSource,endpoints,setManualError,suggestTitle,addFilter,onInspectedFields}:
  AutomationFieldsProps & {editor:AutomationSourceEditor}) {
  const {tr}=useI18n();
  const {spec}=editor;
  const value=source?.kind===spec.kind ? source : undefined;
  const options=editor.available(endpoints);
  const selected=editor.active(value,endpoints);
  const raw=sourceValue(value,spec.input);
  const [busy,setBusy]=useState(false);
  const [fields,setFields]=useState<string[]>([]);
  const revision=useRef(0);
  const identity = JSON.stringify([spec.kind,selected?.id,raw]);
  useEffect(()=>{
    setBusy(false);setFields([]);
    return ()=>{ revision.current++; };
  },[identity]);
  const update=(patch:Record<string,unknown>)=>setSource({
    kind:spec.kind,[spec.input]:"",...value,endpointId:sourceValue(value,"endpointId")||selected?.id||"",...patch,
  } as SignalSourceConfig);
  const inspect=async()=>{
    if (!spec.inspect || !selected || !raw.trim()) return;
    const id=++revision.current;
    setBusy(true);
    setManualError(null);
    try {
      const args:Record<string,unknown>={endpointId:selected.id,[spec.input]:raw.trim()};
      for (const field of spec.advanced ?? []) {
        const text=sourceValue(value,field.key).trim();
        if (text) args[field.key]=text;
      }
      const result=await invoke<Record<string,unknown> & {ok:boolean;title?:string;guidance?:{message?:string};fields?:{fieldName:string}[]}>(
        "agent_workspace_rpc",{method:spec.inspect,args});
      if (id!==revision.current) return;
      if (!result.ok) return setManualError(result.guidance?.message || tr("无法读取字段，请检查授权。","Unable to read fields. Check permissions."));
      const patch:Record<string,unknown>={};
      for (const field of spec.advanced ?? []) {
        if (!sourceValue(value,field.key) && typeof result[field.key]==="string") patch[field.key]=result[field.key];
      }
      update(patch);
      if (result.title) suggestTitle(result.title);
      const names = result.fields?.map(f=>f.fieldName) ?? [];
      setFields(names);
      onInspectedFields?.(names);
    } catch (error) {
      if (id===revision.current) setManualError(String(error));
    } finally { if (id===revision.current) setBusy(false); }
  };
  if (advanced) return spec.advanced?.length ? <div className="pp-auto-modal-grid">
    {spec.advanced.map(field=><label className="pp-onboard-field" key={field.key}>
      <span className="pp-onboard-label">{message(field.label,tr)}</span>
      <input className="pp-onboard-input" value={sourceValue(value,field.key)}
        placeholder={message(field.placeholder,tr)} onChange={e=>update({[field.key]:e.target.value})}/>
    </label>)}
  </div> : null;
  const account=tr("选择 {name} 连接","Select a {name} connection",{name:editor.name()});
  return <>
    <div className="pp-auto-trigger-input-row">
      <input className="pp-onboard-input" value={raw} placeholder={message(spec.placeholder,tr)}
        onChange={e=>update({[spec.input]:e.target.value})}/>
      {spec.inspect && <Button type="button" variant="glass" size="small" disabled={busy||!selected||!raw.trim()}
        onClick={()=>void inspect()}>{busy ? tr("探测中…","Inspecting…") : tr("探测表头","Inspect Fields")}</Button>}
    </div>
    <CapsuleSelect aria-label={account} className="pp-onboard-select" variant="compact"
      selectedLabel={selected?.label || account} value={selected?.id ?? ""}
      onChange={e=>update({endpointId:e.target.value})}>
      <option value="" disabled>{account}</option>
      {options.map(ep=><option key={ep.id} value={ep.id}>{ep.label}</option>)}
    </CapsuleSelect>
    {!!fields.length && <div className="pp-auto-field-chips">
      <span className="pp-auto-field-chips-label">{tr("点击字段添加筛选","Click a field to add a filter")}</span>
      {fields.slice(0,10).map(field=><button key={field} type="button" className="pp-auto-field-chip"
        onClick={()=>addFilter(field)}>+ {field}</button>)}
    </div>}
  </>;
}
