import { providers,observeProviders } from "../provider-runtime.ts";
import { bundledCapabilityProviders } from "./bundled-capabilities.ts";
import type { ConnectorManager } from "../connector-manager.ts";
import type { McpRunGrant, McpToolContext } from "../../mcp/types.ts";
export const bundledLegacyProviders: any[] = [];
observeProviders(()=>bundledLegacyProviders.splice(0,Infinity,...providers.flatMap(p=>p.tools?[p.tools]:[])));
export function bundledConnectorCallbacks(context:{runtime:(id:string)=>unknown;connectors:ConnectorManager;workspace:object;saveServer:(input:any)=>unknown;changed:()=>void}){
  return Object.assign({},...providers.map(p=>p.callbacks?.({...context,runtime:()=>context.runtime(p.meta.platform)})));
}
export function bundledStagedCallbacks(manager:ConnectorManager){
  return Object.assign({},...providers.map(p=>p.stagedCallbacks?.(manager)));
}
export function bundledSignalCallbacks(manager:ConnectorManager){
  return Object.assign({},...providers.map(p=>p.signalCallbacks?.(manager)));
}
export function legacyActionDisabled(ctx: McpToolContext, grant: McpRunGrant, provider:{slug:string}) {
  return (grant.externalTrustScope ?? "owner") === "owner" &&
    ctx.callbacks.managesProvider?.(provider.slug, grant.agentId) === true;
}

export function activeLegacyProviders(ctx: McpToolContext, grant: McpRunGrant) {
  return bundledLegacyProviders.filter(p => !legacyActionDisabled(ctx, grant, p));
}

export function bundledConnectorRpc(method:string) {
  return providers.find(p=>p.rpc?.methods.includes(method))?.rpc;
}

export function allowPartnerServer(server:{id:string;args?:readonly string[]}, managed:(slug:string)=>boolean) {
  return !bundledCapabilityProviders.some(p=>p.legacy?.ownsServer?.(server) && managed(p.slug));
}

export function legacyReplyDisabled(platform:string|undefined, managed:(slug:string)=>boolean) {
  return bundledLegacyProviders.some(p=>p.platform === platform && managed(p.slug));
}
