import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button, CapsuleSelect } from "../../packages/ui/index.js";
import type { PlatformEndpoint, PlatformEndpointSummary, PlatformEndpointUpsertInput } from "../../packages/agent/protocol.ts";
import { tr, useI18n } from "../shared/i18n";
import { endpointModel } from "./connector-model";
import { message, type ProviderEntry, type ProviderEndpoint, type ProviderField } from "./provider-ui";

type Scope = "settings" | "partner";
interface Fields {
  fields: Record<string,string>;
  onChange(patch:Record<string,string>):void;
}

function CredentialField({field,scope,fields,onChange,stored}:Fields & {field:ProviderField;scope:Scope;stored?:boolean}) {
  const {tr:t} = useI18n();
  const settings = scope === "settings";
  const secret = field.secret && !field.plain;
  const value = fields[field.key] ?? "";
  const id = "connector-" + field.key;
  const choices = settings && field.choices;
  return <div className={settings ? "pp-onboard-field" : "pp-set-row"}>
    <label htmlFor={id} className={settings ? "pp-onboard-label" : "pp-set-label"}>
      {message(field.label,t)}
      {stored && secret && <span className="pp-onboard-optional">{t("留空保留现有密钥","Leave blank to keep existing secret")}</span>}
    </label>
    {choices ? <CapsuleSelect id={id} className="pp-onboard-select" value={value}
      selectedLabel={message(choices.find(item=>item.value===value)?.label ?? field.label,t)}
      onChange={event=>onChange({[field.key]:event.target.value})}>
      {choices.map(option=><option key={option.value} value={option.value}>{message(option.label,t)}</option>)}
    </CapsuleSelect> : <input id={id} className={settings ? "pp-onboard-input" : "pp-set-input pp-set-input-mono"}
      type={secret ? "password" : "text"} value={value}
      placeholder={secret && stored ? t("已保存（留空不变）","Saved (leave blank to keep)") :
        field.placeholder ? message(field.placeholder,t) : field.value}
      onChange={event=>onChange({[field.key]:event.target.value,...field.onChange})} />}
    {field.description && <span className="pp-set-desc">{message(field.description,t)}{" "}
      {field.link?.startsWith("https://") && field.linkTitle && <button type="button" className="pp-text-link"
        onClick={()=>void invoke("agent_open_link",{url:field.link}).catch(()=>{})}>{message(field.linkTitle,t)}</button>}
    </span>}
  </div>;
}

export function chatFields(entry:ProviderEntry,spec:ProviderEndpoint) {
  const model = endpointModel(entry,spec);
  function RegionPicker({scope,value,onChange}:{scope:Scope;value:string;onChange(value:string):void}) {
    const { tr:t }=useI18n();
    const options=entry.ui.qr?.regions;
    if (!options?.length) return null;
    const current = options.find(option=>option.value===value) ?? options[0];
    const settings = scope === "settings";
    return <div className={settings ? "pp-set-pills" : "pp-set-inline-actions"}>
      {options.map(option => <button key={option.value} type="button" className={settings ? "pp-set-pill" : "pp-set-inline-btn"}
        aria-pressed={option===current} data-active={!settings && option===current || undefined}
        onClick={()=>onChange(option.value)}>{message(option[scope],t)}</button>)}
    </div>;
  }
  function Credentials({fields,scope,onChange,hasExistingSecret}:Fields & {scope:Scope;hasExistingSecret:boolean}) {
    return <>{spec.fields.filter(field=>!field.hidden && (scope==="settings" || !field.partnerAdvanced))
      .map(field=><CredentialField key={field.key} field={field} scope={scope} fields={fields} onChange={onChange} stored={hasExistingSecret}/>)}</>;
  }
  function AdvancedFields({fields,onChange,ownerIds,onOwnerIds}:Fields & {ownerIds:string;onOwnerIds(ids:string):void}) {
    const {tr:t}=useI18n();
    return <>
      {spec.fields.filter(field=>field.partnerAdvanced && !field.hidden).map(field=>
        <CredentialField key={field.key} field={field} scope="partner" fields={fields} onChange={onChange}/>)}
      {spec.ownerLabel && <div className="pp-set-row">
        <div className="pp-set-copy">
          <label className="pp-set-label" htmlFor="conn-owner-ids">{message(spec.ownerLabel,t)}</label>
          <span className="pp-set-desc">{t("用于识别本人私聊与跨渠道查历史","Used to recognize owner DMs and look up cross-channel history")}</span>
        </div>
        <input id="conn-owner-ids" className="pp-set-input pp-set-input-mono" value={ownerIds}
          onChange={event=>onOwnerIds(event.target.value)}/>
      </div>}
    </>;
  }
  return {...model,RegionPicker,Credentials,AdvancedFields};
}

type AccountDraft = Parameters<ReturnType<typeof endpointModel>["endpointInput"]>[0] & {hasExistingSecret:boolean};
type CredentialsProps = {
  form:AccountDraft;
  saving:boolean;
  workspaceRpc<T>(method:string,args:Record<string,unknown>):Promise<T>;
  onChange(patch:Record<string,string>):void;
  onImport(saved:PlatformEndpoint):Promise<void>;
  onError(error:unknown):void;
};

export function accountFields(entry:ProviderEntry,spec:ProviderEndpoint) {
  const model=endpointModel(entry,spec);
  function Credentials({form,saving,workspaceRpc,onChange,onImport,onError}:CredentialsProps) {
    const {tr:t}=useI18n();
    const [status,setStatus]=useState<{authenticated?:boolean;message?:string}>();
    const [importing,setImporting]=useState(false);
    useEffect(()=>{
      if (!spec.inspect) return;
      let cancelled=false;
      void workspaceRpc<typeof status>(spec.inspect,{}).then(result=>{
        if (!cancelled) setStatus(result);
      }).catch(()=>{});
      return ()=>{cancelled=true;};
    },[workspaceRpc]);
    const importAccount=async()=>{
      if (!spec.import || importing) return;
      setImporting(true);
      onError(null);
      try {
        const saved=await workspaceRpc<PlatformEndpoint>(spec.import,{
          ...(form.endpointId ? {endpointId:form.endpointId} : {}),...(form.label.trim() ? {label:form.label.trim()} : {}),
        });
        await onImport(saved);
      } catch(error) { onError(error); } finally { setImporting(false); }
    };
    return <>
      {status?.authenticated && spec.import && spec.importLabel && <div className="pp-set-card">
        <div className="pp-set-row">
          <div className="pp-set-copy">
            <span className="pp-set-label">{message(spec.importLabel,t)}</span>
            <span className="pp-set-desc">{status.message}</span>
          </div>
          <Button variant="filled" size="small" disabled={importing||saving} onClick={()=>void importAccount()}>
            {importing ? t("导入中…","Importing…") : t("一键导入","One-Click Import")}
          </Button>
        </div>
      </div>}
      {spec.fields.filter(field=>!field.hidden).map(field=>
        <CredentialField key={field.key} field={field} scope="settings" fields={form.pluginFields} onChange={onChange} stored={form.hasExistingSecret}/>)}
    </>;
  }
  const countOf=(item:PlatformEndpointSummary)=>spec.count ? Number((item as unknown as Record<string,unknown>)[spec.count]) || 0 : 0;
  function LiveStats({item}:{item:PlatformEndpointSummary}) {
    const {tr:t}=useI18n();
    const count=countOf(item);
    return <>
      {spec.shareBridge && <span className="pp-conn-live-stat">· {t("全部伙伴可用（桥接工具）","Available to all Partners (Bridge Tool)")}</span>}
      {spec.stats && count>0 && <span className="pp-conn-live-stat">· {message(spec.stats,t,{count})}</span>}
    </>;
  }
  return {...model,Credentials,LiveStats,
    endpointInput:(form:AccountDraft,t:typeof tr)=>model.endpointInput(form,[],t),
    actorHandle:(ep:PlatformEndpoint)=>spec.actor ? String(ep.config[spec.actor] ?? "") : undefined,
    description:(t:typeof tr)=>spec.description && message(spec.description,t),
    syncLabel:(t:typeof tr)=>t("验证","Verify"),
    deleteNotice:(item:PlatformEndpointSummary,t:typeof tr)=>spec.deleteNotice && countOf(item)>0
      ? message(spec.deleteNotice,t,{count:countOf(item)}) : null,
    validate(payload:PlatformEndpointUpsertInput,t:typeof tr){
      if (!payload.endpointId) for (const field of spec.fields) {
        if (field.requiredOnCreate && !(field.secret ? payload.secrets : payload.config)?.[field.key]) throw new Error(message(field.requiredOnCreate,t));
      }
    },
  };
}
