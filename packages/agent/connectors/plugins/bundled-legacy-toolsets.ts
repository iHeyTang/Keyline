import {providers,observeProviders,type ConnectorProvider} from "../provider-runtime.ts";
type Toolset = NonNullable<ConnectorProvider["toolset"]>;
export const bundledLegacyToolsets: Record<string,Toolset> = Object.create(null);
export const bundledLegacyAliases: Record<string,string> = Object.create(null);
observeProviders(()=>{
  for(const obj of [bundledLegacyToolsets,bundledLegacyAliases]) for(const k of Object.keys(obj)) delete obj[k];
  for(const p of providers){
    if(p.toolset) bundledLegacyToolsets[p.toolset.id]=p.toolset;
    Object.assign(bundledLegacyAliases,p.aliases);
  }
});
export function normalizeLegacyConnectorTool(name:string,args:Record<string,unknown>){
  for(const p of providers) {
    const invocation=p.normalizeTool?.(name,args);
    if(invocation) return invocation;
  }
}
export const wantsBrowserForUrl = (url:string)=>providers.every(p=>p.wantsBrowserForUrl?.(url)!==false);
