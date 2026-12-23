import { migrateOfficialConnectorSlug } from "./official-slug-migration.ts";
import type { AgentStore } from "../store.ts";
import type { CapabilityRuntime } from "./capability-runtime.ts";

export interface PluginPreferences {
  disabled: Array<{slug:string;agentId:string;id:string}>;
  // A backup is not authority to operate a remote account. No endpoint IDs,
  // credentials, resource selectors, document bodies or receipts are exported.
  access: Array<{slug:string;agentId:string;actionId:string;accountKey:string}>;
  managed: Array<{slug:string;agentId:string}>;
}

const active = new WeakMap<AgentStore, {runtime:CapabilityRuntime; refresh:()=>void}>();
const pendingKey = "imported_plugin_preferences";

export function attachPluginPreferences(store:AgentStore, runtime:CapabilityRuntime, refresh:()=>void) {
  active.set(store,{runtime,refresh});
  const pending = store.workspace?.getWorkspaceSettingJson?.<PluginPreferences>(pendingKey);
  if (pending) {
    runtime.mergePreferences(pending);
    store.workspace.deleteWorkspaceSetting(pendingKey);
  }
  return () => { if (active.get(store)?.runtime === runtime) active.delete(store); };
}

export function exportPluginPreferences(store:AgentStore, agents:string[]) {
  return active.get(store)?.runtime.preferences(agents)
    ?? store.workspace.getWorkspaceSettingJson<PluginPreferences>(pendingKey) ?? undefined;
}

export function importPluginPreferences(store:AgentStore, data:PluginPreferences, agents:Map<string,string>) {
  const mapped:PluginPreferences = {disabled:[],access:[],managed:[]};
  const valid = (v:unknown):v is string => typeof v === "string" && /^[a-zA-Z0-9._-]{1,160}$/.test(v);
  for (const kind of ["disabled","access","managed"] as const) {
    const rows = data?.[kind];
    if (!Array.isArray(rows)) continue;
    for (const row of rows.slice(0,10000)) {
      const agentId = agents.get(row?.agentId);
      if (!agentId || !valid(row.slug)) continue;
      const slug = migrateOfficialConnectorSlug(row.slug);
      if (kind === "disabled" && "id" in row && valid(row.id)) mapped.disabled.push({slug,agentId,id:row.id});
      if (kind === "managed") mapped.managed.push({slug,agentId});
      if (kind === "access" && "actionId" in row && valid(row.actionId) && "accountKey" in row && typeof row.accountKey === "string" && /^[0-9a-f]{64}$/.test(row.accountKey)) {
        mapped.access.push({slug,agentId,actionId:row.actionId,accountKey:row.accountKey});
      }
    }
  }
  if (!mapped.disabled.length && !mapped.managed.length && !mapped.access.length) return 0;
  const host = active.get(store);
  if (host) {
    host.runtime.mergePreferences(mapped);
    host.refresh();
  } else {
    store.workspace.setWorkspaceSettingJson(pendingKey,mapped);
  }
  return mapped.access.length;
}
