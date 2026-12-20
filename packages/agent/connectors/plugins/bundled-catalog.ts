import type {ConnectorPlatformMeta} from "../types.ts";
import {observeProviders,providers} from "../provider-runtime.ts";

// The old name is kept for callers that still use the stable platform IDs.
export const BUILTIN_CONNECTOR_PLATFORM_CATALOG: ConnectorPlatformMeta[] = [];
observeProviders(()=>BUILTIN_CONNECTOR_PLATFORM_CATALOG.splice(0, Infinity, ...providers.map(p=>p.meta)));
export function legacyThreadReference(context?: Record<string,unknown>, id?:string) {
  return providers.some(p=>p.legacyThreadReference?.(context,id));
}
