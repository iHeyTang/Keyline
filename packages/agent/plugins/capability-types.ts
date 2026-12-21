/** JSON contracts shared with the desktop. Credentials never cross this interface. */
export type CapabilityRisk = "read" | "write" | "send" | "delete" | "paid";
export type CapabilityInput = Record<string, unknown>;
export interface CapabilityAccount {
  id: string;
  title: string;
  connectorId?: string;
  mcpUrl?: string;
  mcpDiscovery?: boolean;
  mcpTimeoutSeconds?: number;
  mcpPlan?: import("./capability-mcp-plan.ts").McpPlan;
}
export interface CapabilityResource {
  id: string;
  title: string;
  account: string;
  hosts?: string[];
  /** Opt in to UUID normalization, optionally from the final path segment on declared hosts. */
  idFormat?: "uuid";
  view?: { id:string; title:string; section:string; actions:string[]; panelEntry?:string };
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
  editor?: "fields";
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
  remoteTool?: boolean;
}
export interface CapabilityEventSource {
  id: string;
  title: string;
  resource: string;
  actionId?: string;
  paramsTemplate?: Record<string,string>;
  filters?: {key:string; title:string; required?:boolean; idFormat?:"uuid"}[];
  /** The approved read action provides a semantic fingerprint and local summary. */
  changeDigest?: boolean;
  delivery: ("poll" | "webhook" | "stream")[];
}
export interface CapabilityWebApp {
  id: string;
  title: string;
  account: string;
  origins: string[];
  /** Optional shortcut and allowed tenant domains. Only declared MCP fields can produce web links. */
  homeUrl?: string;
  hosts?: string[];
  urlKeys?: string[];
  /** Read-only references never establish the target of a later write. */
  referenceResources?: string[];
  /** Stateful discovery servers can bind writes to a resource selected by a previous call. */
  sessionTarget?: { query: string; keys: string[]; selectors: string[] };
}
export interface CapabilitySite {
  key: string;
  title: string;
  iconDataUrl?: string;
  homeUrl: string;
  accountLabel?: string;
}
export interface CapabilityWebLink {
  id: string;
  title: string;
  url: string;
  resource?: string;
}
export interface CapabilitySkillDeclaration {
  id:string;
  path:string;
  title?:string;
  summary?:string;
  actionIds?:string[];
}
export interface CapabilityDeclarations {
  skills?: CapabilitySkillDeclaration[];
  accounts: CapabilityAccount[];
  actions: CapabilityAction[];
  resources: CapabilityResource[];
  eventSources: CapabilityEventSource[];
  webApps: CapabilityWebApp[];
}
export interface McpLocalOptions {
  sources: {provider:"codex";name:string}[];
  unavailable?: boolean;
}
export interface CapabilityIdentity {
  source?: "keyline" | "codex";
  sourceName?: string;
  accountLabel?: string;
  reauthorize?: boolean;
  homeUrl?: string;
  parentEndpointId?: string;
  authorization?: {kind:"qr"; platform:string; flow:string; method:string; endpointId:string; additionalScopes?:string[]; additionalLabel?:string};
  account: string;
  endpointId: string;
  title: string;
  connected: boolean;
  pending?: boolean;
  error?: string;
}
export interface CapabilityPlugin extends CapabilityDeclarations {
  iconDataUrl?: string;
  replacesLegacyAccess?: boolean;
  pendingActions?: string[];
  pendingGrants?: CapabilityGrant[];
  skillChoices?: { id:string; title:string; description:string; summary?:string; enabled:boolean; actionIds?:string[] }[];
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
  links?: CapabilityWebLink[];
  change?: { fingerprint:string; summary:string };
  title?: string;
  url?: string;
  subject?: string;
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
  source: "panel" | "agent" | "automation" | "cli";
  suspended?: boolean;
  showChange?: boolean;
  canLink?: boolean;
  requiresBrowserIdentity?: boolean;
  reference?: {resourceId:string;version?:string;partId?:string;linked?:"manual"|"flow";fingerprint?:string};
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
  /** Sent only on a desktop request for this particular pinned view. */
  panel?: { slug: string; viewId: string; html: string; revisions: Record<string,string> };
  localChannels?: {id:string;title:string}[];
  plugins: CapabilityPlugin[];
  grants: CapabilityGrant[];
  receipts: CapabilityReceipt[];
}
