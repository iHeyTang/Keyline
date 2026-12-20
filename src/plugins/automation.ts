import type { PlatformEndpoint, SignalSourceConfig, SignalSourceKind } from "../../packages/agent/protocol.ts";
import { tr } from "../shared/i18n.ts";
import { message, onProviderChange, providers, type ProviderAutomation, type ProviderEntry } from "./provider-ui.ts";

export function sourceValue(source: SignalSourceConfig | undefined, key:string):string {
  const value = (source as Record<string,unknown> | undefined)?.[key];
  return typeof value === "string" ? value : "";
}

function editor(entry:ProviderEntry, spec:ProviderAutomation) {
  const {kind,input} = spec;
  const available=(endpoints:readonly PlatformEndpoint[]) => endpoints.filter(ep=>ep.platform===entry.platform && ep.enabled);
  const active=(source:SignalSourceConfig|undefined, endpoints:readonly PlatformEndpoint[])=>{
    const options=available(endpoints);
    const id=source?.kind===kind && sourceValue(source,"endpointId");
    return id ? options.find(ep=>ep.id===id) : options.length===1 ? options[0] : undefined;
  };
  const starter=spec.starter;
  return {
    kind,spec,active,available,
    name:()=>message(entry.ui.name),
    label:()=>message(spec.label),
    inspiration:spec.inspiration ? ()=>message(spec.inspiration!) : undefined,
    starter:starter ? ()=>({
      id:starter.id,kind:"signal_flow" as const,badge:tr("连线流","Signal Flow"),
      title:message(starter.title),description:message(starter.description),prompt:message(starter.prompt),
    }) : undefined,
    hasAdvanced:(source?:SignalSourceConfig)=>source?.kind===kind &&
      Boolean(spec.advanced?.some(field=>sourceValue(source,field.key).trim())),
    titleHint:(source:SignalSourceConfig)=>spec.titleHint && source.kind===kind ? sourceValue(source,input) : "",
    validate(source?:SignalSourceConfig,endpoints?:readonly PlatformEndpoint[]) {
      const raw=source?.kind===kind && sourceValue(source,input).trim();
      if (!raw || (spec.format==="slugPath" && !/^[\w.-]+\/[\w.-]+$/.test(raw))) return message(spec.invalid);
      if (endpoints && !active(source,endpoints)) {
        return tr("请选择已启用的 {name} 账号。","Select an enabled {name} account.",{name:message(entry.ui.name)});
      }
      return null;
    },
    build(source:SignalSourceConfig|undefined, pollIntervalSec:number,seedExisting:boolean,endpoints?:readonly PlatformEndpoint[]):SignalSourceConfig {
      const existing = source?.kind===kind ? source : undefined;
      const selected = active(existing,endpoints ?? []);
      const values:Record<string,unknown> = {...spec.defaults,...existing,kind,
        [input]:sourceValue(existing,input).trim(),
        endpointId: endpoints ? selected?.id ?? "" : sourceValue(existing,"endpointId") || undefined,
        pollIntervalSec:Math.max(spec.minPoll,pollIntervalSec),seedExisting,
      };
      for (const field of spec.advanced ?? []) values[field.key]=sourceValue(existing,field.key).trim() || undefined;
      return values as unknown as SignalSourceConfig;
    },
  };
}
export type AutomationSourceEditor = ReturnType<typeof editor>;
export let automationSources:AutomationSourceEditor[] = [];
onProviderChange(()=>{
  automationSources=providers().flatMap(item=>item.ui.automation ? [editor(item,item.ui.automation)] : []);
});
export const automationSource=(kind:SignalSourceKind)=>automationSources.find(source=>source.kind===kind);
