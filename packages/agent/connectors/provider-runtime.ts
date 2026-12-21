import type { ConnectorPlugin, ConnectorPlatformMeta } from "./types.ts";
import type { BundledQrProvider } from "./plugins/bundled-qr.ts";
import type { CapabilityBinding } from "../plugins/capability-runtime.ts";
import type { ConnectorManager } from "./connector-manager.ts";
import type { LegacyConnectorGuidance } from "./plugins/bundled-capabilities.ts";
import type { McpToolsetId } from "../mcp/types.ts";

// One Agent process owns one data directory. Only verified packages ever enter
// this table. Regular ext: plugins continue to use the out-of-process adapter.
type Hook = (...args: any[]) => any;
export interface ConnectorProvider {
  plugin: ConnectorPlugin;
  legacySkills?: readonly import("../skills.ts").AgentSkill[];
  meta: ConnectorPlatformMeta;
  ui?: Record<string, unknown>;
  accounts?: new (deps:object) => object;
  accountMethods?:readonly string[];
  runtimeMethods?:readonly string[];
  runtime?: new (...args:any[]) => any;
  exports: Record<string, any>;
  capability?: {
    slug:string;
    bind:(manager:ConnectorManager)=>CapabilityBinding;
    legacy?:LegacyConnectorGuidance;
    /** Opt in to polling a fixed object through an authorised read, without an IM binding. */
    pollInput?:(sourceId:string, filters:Record<string,string>)=>Record<string,string>;
  };
  qr?: BundledQrProvider;
  // Public configuration fields accepted in the legacy credentials object.
  legacyConfigSecrets?: readonly string[];
  legacyThreadReference?: (context?:Record<string,unknown>,id?:string)=>boolean;
  channelAliases?:string[];
  workflow?: {poll:Hook; dispatch:Hook; interval:Hook; seed?:Hook};
  draft?: {inspect:Hook; source:Hook; writeBack?:Hook};
  callbacks?:Hook;
  stagedCallbacks?:Hook;
  signalCallbacks?:Hook;
  rpc?: {methods:readonly string[];setupMethods:readonly string[];slug:string;call:Hook};
  microTools?: { methods:readonly any[];dispatch:Hook };
  microToolServices?:Hook;
  microToolArgs?: Record<string, readonly string[]>;
  tools?:any;
  syncEntity?: import("../store.ts").SyncTombstoneEntityType;
  readOnlyTools?: readonly string[];
  hiddenInReadOnly?: readonly string[];
  actionLabels?: Record<string, string>;
  toolset?: {id:McpToolsetId;summary:string;matches:(text:string,urls:string)=>boolean;skillHint?:string};
  aliases?: Record<string,string>;
  normalizeTool?:Hook;
  wantsBrowserForUrl?:(url:string)=>boolean;
}
export const providers: ConnectorProvider[] = [];
const observers = new Set<() => void>();
export function observeProviders(fn:()=>void) {
  observers.add(fn);
  fn();
  return () => { observers.delete(fn); };
}
export function replaceProvider(id:string, next?:ConnectorProvider) {
  const was = providers.findIndex(p=>p.meta.platform===id);
  if (was !== -1) providers.splice(was,1);
  if (next) providers.push(next);
  if (next || was !== -1) for (const fn of observers) fn();
}
export function providerExports(id:string) {
  const installed = providers.find(p=>p.meta.platform===id);
  if (!installed) throw new Error("请先安装并启用连接器插件 "+id);
  return installed.exports;
}
export function providerUI() {
  return providers.map(({meta,ui})=>({platform:meta.platform,iconDataUrl:meta.iconDataUrl,ui:ui ?? {}}));
}

/** Replace, never append, the optional callbacks exposed to an engine service. */
export function connectorHooks(target:object) {
  const installed = new Set<string>();
  return (hooks:Record<string,unknown>)=>{
    for(const name of installed) Reflect.deleteProperty(target,name);
    installed.clear();
    for(const [name,fn] of Object.entries(hooks)){
      if(name in target || typeof fn!=="function") continue;
      Object.defineProperty(target,name,{configurable:true,enumerable:true,value:fn});
      installed.add(name);
    }
  };
}
