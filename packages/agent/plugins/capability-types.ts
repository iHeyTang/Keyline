/** JSON contracts shared with the desktop. Credentials never cross this interface. */
export type CapabilityRisk = "read" | "write" | "send" | "delete" | "paid";
export type CapabilityInput = Record<string, unknown>;
export interface CapabilityAccount {
  id: string;
  title: string;
  connectorId?: string;
  mcpUrl?: string;
  mcpPlan?: {
    doctor: string;
    target: string;
    projectKey: string;
    requestKey: string;
    taskKey: string;
    projectUrl?: string;
    scopes?: readonly string[];
  };
}
export interface CapabilityResource {
  id: string;
  title: string;
  account: string;
  hosts?: string[];
}
export interface CapabilityField {
  type: "string" | "number" | "boolean" | "object" | "array" | "integer";
  title?: string;
  description?: string;
  enum?: unknown[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
  items?: Record<string, unknown>;
}
export interface CapabilityAction {
  id: string;
  title: string;
  description?: string;
  account: string;
  resource?: string;
  resourceKey?: string;
  risk: CapabilityRisk;
  handler: string;
  expose: ("panel" | "agent" | "automation")[];
  inputSchema: {
    type: "object";
    properties: Record<string, CapabilityField>;
    required?: string[];
    additionalProperties?: boolean;
  };
  followUp?: string;
  previewAction?: string;
}
export interface CapabilityEventSource {
  id: string;
  title: string;
  resource: string;
  delivery: ("poll" | "webhook" | "stream")[];
}
export interface CapabilityWebApp {
  id: string;
  title: string;
  account: string;
  origins: string[];
}
export interface CapabilityDeclarations {
  accounts: CapabilityAccount[];
  actions: CapabilityAction[];
  resources: CapabilityResource[];
  eventSources: CapabilityEventSource[];
  webApps: CapabilityWebApp[];
}
export interface CapabilityIdentity {
  feishuOAuthEndpointId?: string;
  account: string;
  endpointId: string;
  title: string;
  connected: boolean;
  pending?: boolean;
  error?: string;
}
export interface CapabilityPlugin extends CapabilityDeclarations {
  slug: string;
  name: string;
  version: string;
  identities: CapabilityIdentity[];
}
export interface CapabilityGrant {
  slug: string;
  endpointId: string;
  agentId: string;
  actionId: string;
  projectId?: string;
  resourceId?: string;
}
export interface CapabilityResult {
  data: unknown;
  title?: string;
  url?: string;
  remoteId?: string;
  status?: "running" | "success" | "failed";
  nextInput?: CapabilityInput;
}
export interface CapabilityReceipt {
  id: string;
  slug: string;
  actionId: string;
  endpointId: string;
  agentId?: string;
  channelId?: string;
  taskId?: string;
  projectId?: string;
  source: "panel" | "agent" | "automation";
  before?: unknown;
  risk: CapabilityRisk;
  input: CapabilityInput;
  status: "pending" | "running" | "success" | "failed" | "unknown" | "rejected";
  createdAt: number;
  updatedAt: number;
  approvedAt?: number;
  expiresAt?: number;
  result?: CapabilityResult;
  error?: string;
}
export interface CapabilitySnapshot {
  plugins: CapabilityPlugin[];
  grants: CapabilityGrant[];
  receipts: CapabilityReceipt[];
}
