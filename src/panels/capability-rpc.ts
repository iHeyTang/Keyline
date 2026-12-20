import { invoke } from "@tauri-apps/api/core";
import type { BrowserWorkspaceSnapshot } from "../../packages/agent/protocol.ts";
import type { CapabilitySite, McpLocalOptions,
  CapabilityGrant, CapabilityInput, CapabilityReceipt, CapabilitySnapshot,
} from "../../packages/agent/plugins/capability-types.ts";

export interface ConversationScope {
  taskId?: string;
  channelId?: string;
  agentId?: string;
}
export interface SubscriptionState {
  enabled: boolean;
  url?: string;
  verified?: boolean;
  pendingRemoval?: boolean;
  verificationToken?: string;
  usesSigningKey?: boolean;
  supportsHistory?: boolean;
  history?: { receipt: string; receivedAt: number; acknowledged: boolean; attempts: number; replays: number }[];
  lastSyncAt?: number;
  pending: number;
  failed: number;
}

function call<T>(method: string, args: object) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

type Target = { slug: string; endpointId: string };
export type FlowTarget = Target & { agentId: string; channelId: string; actionId: string; sourceId:string };
type FlowStatus = { enabled: boolean; id?: string; filters?:Record<string,string>; delivery?: "summary" | "matter" };

export const capabilities = {
  skill: (slug:string,skillId:string,agentId:string,enabled:boolean) =>
    call("plugin_capability_skill",{slug,skillId,agentId,enabled}),
  list: (scope: ConversationScope & {includeLocalChannels?:boolean; includeIcons?:boolean; panel?:{slug:string;id:string}}) => call<CapabilitySnapshot>("plugin_capability_list", scope),
  dismissReminders: (slug:string, agentId:string) => call("plugin_capability_dismiss_reminders",{slug,agentId}),
  grant: (grant: CapabilityGrant, enabled: boolean) =>
    call("plugin_capability_grant", { ...grant, enabled }),
  run: (scope: ConversationScope, target: Target, actionId: string, input: CapabilityInput, requestId: string, panel?:{id:string; revision:string}) =>
    call<CapabilityReceipt>("plugin_capability_invoke", { ...scope, ...target, actionId, input, requestId, ...(panel ? {panel} : {}) }),
  decide: (id: string, approve: boolean, browserSubject?:string) => call<CapabilityReceipt>("plugin_capability_decide", { id, approve, browserSubject }),
  refresh: (id: string) => call<CapabilityReceipt>("plugin_capability_refresh", { id }),
  auth: (slug: string, account: string, disconnect = false) =>
    call<{ url?: string }>("plugin_capability_auth", { slug, account, disconnect }),
  detectMcp: (slug: string, account: string) =>
    call<McpLocalOptions>("plugin_capability_auth", { slug, account, operation: "detect" }),
  reuseMcp: (slug: string, account: string, server: string) =>
    call("plugin_capability_auth", { slug, account, operation: "reuse", server }),
  testMcp: (slug: string, account: string) =>
    call<{ toolCount: number; accountLabel?: string }>("plugin_capability_auth", { slug, account, operation: "test" }),
  sites: (scope:ConversationScope) => call<CapabilitySite[]>("plugin_capability_list",{...scope,sitesOnly:true,includeIcons:true}),
  openSite: (scope:ConversationScope,siteKey:string,startTabId?:string) =>
    call<BrowserWorkspaceSnapshot>("plugin_capability_open",{...scope,siteKey,startTabId}),
  open: (scope: ConversationScope, id: string, artifact=false, linkId?:string) =>
    call<{ tabId: string }>("plugin_capability_open", { ...scope, id, artifact, linkId }),
  matterResource: (scope: ConversationScope, id: string, operation: "link" | "refresh" | "unlink") =>
    call<{ok:true}>("plugin_capability_reference", { ...scope, id, operation }),
  reference: (scope: ConversationScope, id: string, partId?:string) =>
    call<{ title?: string; text: string; url?: string; resourceId?:string; version?:string; partId?:string }>("plugin_capability_reference", { ...scope, id, partId }),
  subscription: (target: Target, sourceId: string, op: "status" | "enable" | "disable" | "verify" | "sync" | "history" | "replay", receipt?: string) =>
    call<SubscriptionState>("plugin_capability_subscription", { ...target, sourceId, op, receipt }),
  flowStatus: (target: FlowTarget) => call<FlowStatus>("plugin_capability_flow_status", target),
  setFlow: (target: FlowTarget, enabled: boolean, title: string, filters:Record<string,string>, delivery?: FlowStatus["delivery"]) =>
    call<FlowStatus>("plugin_capability_flow_upsert", {
      ...target, enabled, title, filters, delivery,
    }),
};
