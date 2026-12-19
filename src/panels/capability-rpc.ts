import { invoke } from "@tauri-apps/api/core";
import type {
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
  lastSyncAt?: number;
  pending: number;
  failed: number;
}

function call<T>(method: string, args: object) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

type Target = { slug: string; endpointId: string };
export type FlowTarget = Target & { agentId: string; channelId: string; actionId: string };
type FlowStatus = { enabled: boolean; id?: string };

export const capabilities = {
  list: (scope: ConversationScope) => call<CapabilitySnapshot>("plugin_capability_list", scope),
  grant: (grant: CapabilityGrant, enabled: boolean) =>
    call("plugin_capability_grant", { ...grant, enabled }),
  run: (scope: ConversationScope, target: Target, actionId: string, input: CapabilityInput, requestId: string) =>
    call<CapabilityReceipt>("plugin_capability_invoke", { ...scope, ...target, actionId, input, requestId }),
  decide: (id: string, approve: boolean) => call<CapabilityReceipt>("plugin_capability_decide", { id, approve }),
  refresh: (id: string) => call<CapabilityReceipt>("plugin_capability_refresh", { id }),
  auth: (slug: string, account: string, disconnect = false) =>
    call<{ url?: string }>("plugin_capability_auth", { slug, account, disconnect }),
  open: (scope: ConversationScope, id: string) => call<{ tabId: string }>("plugin_capability_open", { ...scope, id }),
  reference: (scope: ConversationScope, id: string) =>
    call<{ title?: string; text: string; url?: string }>("plugin_capability_reference", { ...scope, id }),
  subscription: (target: Target, sourceId: string, op: "status" | "enable" | "disable" | "verify" | "sync") =>
    call<SubscriptionState>("plugin_capability_subscription", { ...target, sourceId, op }),
  flowStatus: (target: FlowTarget) => call<FlowStatus>("plugin_capability_flow_status", target),
  setPageFlow: (target: FlowTarget, enabled: boolean, title: string) =>
    call<FlowStatus>("plugin_capability_flow_upsert", {
      ...target, enabled, title, paramsTemplate: { pageId: "{{payload.externalMessageId}}" },
    }),
};
