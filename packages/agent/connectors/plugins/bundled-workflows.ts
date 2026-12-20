import type { SignalFlowRule } from "../../protocol.ts";
import { providers } from "../provider-runtime.ts";

// Legacy callback keys stay in the wire protocol; the package owns their implementation.
export interface BundledSignalDeps { [key:string]: any }
export interface BundledStagedDeps { [key:string]: any }
export function bundledPollInterval(source:SignalFlowRule["source"]): number|null {
  for(const p of providers) {
    const value=p.workflow?.interval(source);
    if(value!=null) return value;
  }
  return null;
}
export function bundledSeedExisting(source:SignalFlowRule["source"]) {
  return providers.some(p=>p.workflow?.seed?.(source));
}
export function pollBundledSource(flow:SignalFlowRule,deps:BundledSignalDeps,helpers:object) {
  for(const p of providers) {
    const value=p.workflow?.poll(flow,deps,helpers);
    if(value!==undefined) return value;
  }
}
export function dispatchBundledAction(...args:unknown[]){
  for(const p of providers) {
    const value=p.workflow?.dispatch(...args);
    if(value!==undefined) return value;
  }
}
