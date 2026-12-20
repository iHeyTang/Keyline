import { observeProviders, providers } from "../provider-runtime.ts";
import type { MicroToolHostMethodSpec } from "../../micro-tool-host-api.ts";
import type { ConnectorManager } from "../connector-manager.ts";
export interface BundledMicroToolServices { [key:string]:any }
export const bundledMicroToolMethods: MicroToolHostMethodSpec[] = [];
observeProviders(()=>bundledMicroToolMethods.splice(0,Infinity,...providers.flatMap(p=>p.microTools?.methods??[])));
export function bundledMicroToolServices(manager:ConnectorManager) {
  return Object.assign({},...providers.map(p=>p.microToolServices?.(manager)));
}
export function bundledMicroToolHandler(method:string) {
  return providers.find(p=>p.microTools?.methods.some(m=>m.method===method))?.microTools?.dispatch;
}
