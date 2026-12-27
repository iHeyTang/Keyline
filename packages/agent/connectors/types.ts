import type { ManagedNpmFailure } from "../protocol.ts";
import { legacyThreadReference, BUILTIN_CONNECTOR_PLATFORM_CATALOG } from "./plugins/bundled-catalog.ts";

export type BuiltinConnectorPlatform =
  | "feishu"
  | "dingtalk"
  | "wechat"
  | "wecom"
  | "github"
  | "webhook";

export type ExternalConnectorPlatform = `ext:${string}`;
export type ConnectorPlatform = BuiltinConnectorPlatform | ExternalConnectorPlatform;
export type ConnectorPlatformRole = "im_chat" | "account_bridge" | "feed";
export type ConnectorIdentityKind = "bot" | "user_oauth" | "feed_public";

export const BUILTIN_CONNECTOR_PLATFORMS: readonly BuiltinConnectorPlatform[] = [
  "feishu",
  "dingtalk",
  "wechat",
  "wecom",
  "github",
  "webhook",
] as const;

const BUILTIN_PLATFORM_SET = new Set<string>(BUILTIN_CONNECTOR_PLATFORMS);
export const EXTERNAL_CONNECTOR_PLATFORM_RE = /^ext:[a-z0-9][a-z0-9._-]{1,47}(?::[a-zA-Z0-9][a-zA-Z0-9._-]{0,63})?$/;

export function isBuiltinConnectorPlatform(value: string): value is BuiltinConnectorPlatform {
  return BUILTIN_PLATFORM_SET.has(value);
}

export function isExternalConnectorPlatform(value: string): value is ExternalConnectorPlatform {
  return EXTERNAL_CONNECTOR_PLATFORM_RE.test(value);
}

export function isValidConnectorPlatformId(value: string): value is ConnectorPlatform {
  return isBuiltinConnectorPlatform(value) || isExternalConnectorPlatform(value);
}

export interface DynamicConnectorPlatformRegistryEntry {
  canSendProactive?: boolean;
  platform: ConnectorPlatform;
  name: string;
  shortName: string;
  role: ConnectorPlatformRole;
  supportsRemoteApproval: boolean;
  supportsQrOnboarding: boolean;
  supportsGroups: boolean;
}

const dynamicPlatformRegistry = new Map<string, DynamicConnectorPlatformRegistryEntry>();

export function registerDynamicPlatformMetadata(entry: DynamicConnectorPlatformRegistryEntry): void {
  dynamicPlatformRegistry.set(entry.platform, entry);
}

export function unregisterDynamicPlatformMetadata(platform: string): void {
  dynamicPlatformRegistry.delete(platform);
}

export function getDynamicPlatformMetadata(platform: string): DynamicConnectorPlatformRegistryEntry | undefined {
  return dynamicPlatformRegistry.get(platform);
}

export function isImChatPlatform(platform: ConnectorPlatform): boolean {
  return platformRole(platform) === "im_chat";
}

function platformRole(platform: ConnectorPlatform) {
  return dynamicPlatformRegistry.get(platform)?.role ??
    BUILTIN_CONNECTOR_PLATFORM_CATALOG.find(m => m.platform === platform)?.role;
}

export function isAccountBridgePlatform(platform: ConnectorPlatform): boolean {
  return platformRole(platform) === "account_bridge";
}
export type ConnectorMode =
  | "interactive"
  | "observe_and_digest"
  | "draft_and_approve"
  | "tool_only";
export type ConnectorGroupPolicy = "disabled" | "mention_only" | "all_messages" | "allowlist";
export type ConnectorGroupReplyMode = "mention_only" | "smart_judge";
export type ConnectorOutboundPolicy = "require_approval" | "auto_in_allowlist" | "read_only";
export type ConnectorTrustScope = "owner" | "trusted_external" | "untrusted_external";
export type ConnectorSourceKind = "owner_dm" | "peer_dm" | "group" | "forum_thread" | "feed";
export type ConnectorEndpointStatus = "idle" | "connecting" | "connected" | "reconnecting" | "error" | "disabled";
export type TriageLevel = "P0" | "P1" | "P2" | "P3";

export interface ConnectorScopePolicy {
  allowDm: boolean;
  dmPolicy: "owner_only" | "allowlist" | "open";
  ownerCanonicalIds?: string[];
  allowSenderIds?: string[];
  groupPolicy: ConnectorGroupPolicy;
  /**
   * Reply trigger mode for allowed groups (all allowed-group messages are ingested as context):
   * - `mention_only`: only reply when explicitly @mentioned (or valid peer relay)
   * - `smart_judge`: always reply on @mention; evaluate non-@ messages to decide whether to reply
   */
  groupReplyMode?: ConnectorGroupReplyMode;
  /**
   * When enabled (default: true), attach a transient working reaction (e.g. Feishu "OnIt" / 在做了)
   * to the inbound message while the partner is working, then clear it upon completion.
   */
  typingReaction?: boolean;
  allowChatIds?: string[];
  muteChatIds?: string[];
  /** Optional peer Spaces (task_projects) this external connector is allowed to read in non-owner groups. */
  linkedProjectIds?: string[];
  subreddits?: string[];
  keywords?: string[];
  pollIntervalSec?: number;
}

export interface ConnectorRelayPolicy {
  allowInternalCollab: boolean;
  allowInGroupRelay: boolean;
  maxGroupRelayHops: number;
  cooldownMs?: number;
}

export interface ConnectorTriagePolicy {
  enabled: boolean;
  notifyOnUrgency: "P0" | "P1";
  digestScheduleId?: string;
  urgentKeywords?: string[];
  /** @deprecated Global designated channel + delay is now configured via RemoteApprovalDeliverySettings. */
  syncApprovalsToOwnerDm?: boolean;
}

export type RemoteApprovalDeliveryMode = "auto" | "disabled" | "connector";

export interface RemoteApprovalDeliverySettings {
  /**
   * - "auto": default before explicit selection — forwards only when exactly 1 eligible owner_dm connector exists (never broadcasts across 2+ bots).
   * - "disabled": desktop notifications only; never forward approvals to external IM.
   * - "connector": forward exclusively to the single selected connector (`bindingId` / `endpointId`).
   */
  mode: RemoteApprovalDeliveryMode;
  bindingId?: string;
  endpointId?: string;
  /** Delay in seconds after desktop notification before forwarding unresolved approvals (0..600, default: 15). */
  delaySeconds: number;
  /** Whether to forward newly delivered `needs_action` task handoff cards when away/unviewed on desktop (default: true). */
  syncMatterHandoffs?: boolean;
  /** Delay / idle threshold in seconds before forwarding an unviewed delivered task to mobile IM (0..1800, default: 120). */
  handoffDelaySeconds?: number;
}

export interface RemoteApprovalCandidate {
  bindingId?: string;
  endpointId: string;
  agentId?: string;
  agentName?: string;
  platform: ConnectorPlatform;
  label: string;
  enabled: boolean;
  hasOwnerDm: boolean;
  ownerChatTitle?: string;
}

export interface RemoteApprovalSettingsSnapshot {
  settings: RemoteApprovalDeliverySettings;
  effectiveCandidate: RemoteApprovalCandidate | null;
  requiresExplicitSelection: boolean;
  candidates: RemoteApprovalCandidate[];
}

export const DEFAULT_REMOTE_APPROVAL_DELAY_SECONDS = 15;
export const MAX_REMOTE_APPROVAL_DELAY_SECONDS = 600;
export const DEFAULT_REMOTE_HANDOFF_DELAY_SECONDS = 120;
export const MAX_REMOTE_HANDOFF_DELAY_SECONDS = 1_800;

export const DEFAULT_REMOTE_APPROVAL_DELIVERY_SETTINGS: RemoteApprovalDeliverySettings = {
  mode: "auto",
  delaySeconds: DEFAULT_REMOTE_APPROVAL_DELAY_SECONDS,
  syncMatterHandoffs: true,
  handoffDelaySeconds: DEFAULT_REMOTE_HANDOFF_DELAY_SECONDS,
};

export function normalizeRemoteApprovalDeliverySettings(
  input?: Partial<RemoteApprovalDeliverySettings> | null,
): RemoteApprovalDeliverySettings {
  const mode: RemoteApprovalDeliveryMode = input?.mode === "disabled" || input?.mode === "connector"
    ? input.mode
    : "auto";
  const rawDelay = typeof input?.delaySeconds === "number" && Number.isFinite(input.delaySeconds)
    ? Math.round(input.delaySeconds)
    : DEFAULT_REMOTE_APPROVAL_DELAY_SECONDS;
  const delaySeconds = Math.max(0, Math.min(MAX_REMOTE_APPROVAL_DELAY_SECONDS, rawDelay));
  const syncMatterHandoffs = input?.syncMatterHandoffs !== false;
  const rawHandoffDelay = typeof input?.handoffDelaySeconds === "number" && Number.isFinite(input.handoffDelaySeconds)
    ? Math.round(input.handoffDelaySeconds)
    : DEFAULT_REMOTE_HANDOFF_DELAY_SECONDS;
  const handoffDelaySeconds = Math.max(0, Math.min(MAX_REMOTE_HANDOFF_DELAY_SECONDS, rawHandoffDelay));
  const bindingId = typeof input?.bindingId === "string" && input.bindingId.trim()
    ? input.bindingId.trim()
    : undefined;
  const endpointId = typeof input?.endpointId === "string" && input.endpointId.trim()
    ? input.endpointId.trim()
    : undefined;
  if (mode === "connector" && !bindingId && !endpointId) {
    return { mode: "disabled", delaySeconds, syncMatterHandoffs, handoffDelaySeconds };
  }
  return {
    mode,
    delaySeconds,
    syncMatterHandoffs,
    handoffDelaySeconds,
    ...(mode === "connector" && bindingId ? { bindingId } : {}),
    ...(mode === "connector" && endpointId ? { endpointId } : {}),
  };
}

export interface ConnectorSecretPayload {
  // Feishu / Lark
  appId?: string;
  appSecret?: string;
  userAccessToken?: string;
  userRefreshToken?: string;
  userAccessTokenExpiresAt?: string;
  userRefreshTokenExpiresAt?: string;
  userOAuthScopes?: string;
  // DingTalk
  clientId?: string;
  clientSecret?: string;
  robotCode?: string;
  // Personal WeChat (iLink / ClawBot)
  botToken?: string;
  // WeCom (Enterprise WeChat AI Bot Long-Connection)
  botId?: string;
  botSecret?: string;
  // Reddit
  redditClientId?: string;
  redditClientSecret?: string;
  redditRefreshToken?: string;
  redditAccessToken?: string;
  redditUsername?: string;
  // GitHub
  githubToken?: string;
  githubRefreshToken?: string;
  githubTokenExpiresAt?: string;
  githubTokenScopes?: string;
  // Generic Webhook (Slack / Discord / WeCom / n8n / Custom HTTP)
  webhookUrl?: string;
  webhookSecret?: string;
  // Slack / Telegram
  slackBotToken?: string;
  slackAppToken?: string;
  telegramBotToken?: string;
  // Universal Email (IMAP/SMTP) & CalDAV
  imapHost?: string;
  smtpHost?: string;
  emailUsername?: string;
  emailPassword?: string;
  caldavUrl?: string;
  caldavUsername?: string;
  caldavPassword?: string;
  appPassword?: string;
  // Linear
  linearApiKey?: string;
  apiToken?: string;
  // External connector extension secrets
  [key: string]: string | undefined;
}

export interface PlatformEndpointConfig {
  domain?: string; // e.g. "https://open.feishu.cn" | "https://open.larksuite.com" | mock url
  oauthBaseUrl?: string;
  authBaseUrl?: string;
  publicBaseUrl?: string;
  useRssFallback?: boolean;
  ownerCanonicalIds?: string[];
  ownerOpenIds?: string[];
  /** Software-level owner DM destination persisted on endpoint so notifications work with 0 partner bindings. */
  ownerDmChatId?: string;
  ownerDmTitle?: string;
  ownerDmReplyContext?: Record<string, unknown>;
  userOAuthAuthorizedAt?: number;
  /** Changes on interactive authorization, never on an access-token refresh. */
  userOAuthGrantId?: string;
  userOAuthScopes?: string[];
  robotCode?: string;
  // GitHub
  githubApiBaseUrl?: string;
  githubWebBaseUrl?: string;
  githubLogin?: string;
  githubAvatarUrl?: string;
  githubAuthKind?: "pat" | "oauth" | "gh_cli";
  // Feeds / Webhooks
  subreddits?: string[];
  keywords?: string[];
  pollIntervalSec?: number;
  userAgent?: string;
  webhookUrl?: string;
  webhookFormat?: "generic" | "slack" | "discord" | "wecom";
  webhookHeaders?: Record<string, string>;
  pollUrl?: string;
  // Slack / Telegram
  slackApiBase?: string;
  telegramApiBase?: string;
  allowChatIds?: string[];
  // Universal Email & CalDAV
  imapHost?: string;
  imapPort?: number;
  imapTls?: boolean;
  smtpHost?: string;
  smtpPort?: number;
  smtpTls?: boolean;
  emailUsername?: string;
  mailbox?: string;
  caldavUrl?: string;
  caldavUsername?: string;
  // Linear
  linearApiUrl?: string;
  // External connector extension config fields
  [key: string]: unknown;
}

export interface PlatformEndpoint {
  id: string;
  platform: ConnectorPlatform;
  identityKind: ConnectorIdentityKind;
  label: string;
  enabled: boolean;
  credentialKey: string;
  hasSecret?: boolean;
  externalAppId?: string;
  externalActorId?: string;
  externalActorName?: string;
  config: PlatformEndpointConfig;
  status: ConnectorEndpointStatus;
  lastConnectedAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export type ConnectorStatusUpdate = Pick<PlatformEndpoint, "id" | "status" | "lastError" | "updatedAt">;

export interface PlatformEndpointUpsertInput {
  endpointId?: string;
  platform: ConnectorPlatform;
  identityKind?: ConnectorIdentityKind;
  label: string;
  enabled?: boolean;
  externalAppId?: string;
  config?: PlatformEndpointConfig;
  secrets?: ConnectorSecretPayload;
}

export interface PlatformEndpointBindingRef {
  bindingId: string;
  agentId: string;
  agentName: string;
  enabled: boolean;
}

export interface PlatformEndpointSummary {
  endpoint: PlatformEndpoint;
  bindings: PlatformEndpointBindingRef[];
  channelCount: number;
  hasOwnerDm: boolean;
  ownerChatTitle?: string;
  isRemoteApprovalTarget?: boolean;
  githubWatcherCount?: number;
}

export interface PartnerBinding {
  id: string;
  agentId: string;
  endpointId: string;
  enabled: boolean;
  modes: ConnectorMode[];
  scope: ConnectorScopePolicy;
  outboundPolicy: ConnectorOutboundPolicy;
  relayPolicy: ConnectorRelayPolicy;
  triagePolicy: ConnectorTriagePolicy;
  createdAt: number;
  updatedAt: number;
}

export interface PartnerConnectorRecord {
  binding: PartnerBinding;
  endpoint: PlatformEndpoint;
  channelCount: number;
  undigestedCount: number;
  /** Recently discovered external group chat names linked to this partner binding. */
  knownGroups?: string[];
}

export interface PartnerConnectorUpsertInput {
  bindingId?: string;
  endpointId?: string;
  agentId: string;
  platform: ConnectorPlatform;
  identityKind?: ConnectorIdentityKind;
  label: string;
  enabled?: boolean;
  /** When binding an existing IM endpoint already held by another partner, reassign it to this partner. */
  transferFromOtherAgent?: boolean;
  externalAppId?: string;
  config?: PlatformEndpointConfig;
  secrets?: ConnectorSecretPayload;
  modes?: ConnectorMode[];
  scope?: Partial<ConnectorScopePolicy>;
  outboundPolicy?: ConnectorOutboundPolicy;
  relayPolicy?: Partial<ConnectorRelayPolicy>;
  triagePolicy?: Partial<ConnectorTriagePolicy>;
}

export interface ExternalChannelLink {
  id: string;
  channelId: string;
  agentId: string;
  endpointId: string;
  platform: ConnectorPlatform;
  externalChatId: string;
  externalThreadId?: string;
  sourceKind: ConnectorSourceKind;
  trustScope: ConnectorTrustScope;
  externalTitle: string;
  /** Optional peer Spaces (task_projects) this external channel can read as reference context. */
  linkedProjectIds?: string[];
  metadata?: Record<string, unknown>;
  lastMessageAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface ExternalActorAlias {
  id: string;
  platform: ConnectorPlatform;
  endpointId: string;
  externalOpenId: string;
  canonicalActorId?: string;
  userId?: string;
  isOwner: boolean;
  managedAgentId?: string;
  displayName?: string;
  updatedAt: number;
}

export interface ExternalMention {
  openId?: string;
  unionId?: string;
  userId?: string;
  name?: string;
  key?: string;
  isBotSelf?: boolean;
  isAll?: boolean;
}

export type ConnectorAttachmentKind = "image" | "file" | "audio" | "video";

export interface InboundAttachment {
  kind: ConnectorAttachmentKind;
  name?: string;
  mime?: string;
  sizeBytes?: number;
  externalMediaKey?: string;
  messageId?: string;
  downloadUrl?: string;
  aesKey?: string;
  metadata?: Record<string, unknown>;
}

export interface DownloadedAttachment {
  name: string;
  mime: string;
  base64: string;
  sizeBytes: number;
}

export interface OutboundAttachment {
  kind: "image" | "file";
  name: string;
  mime: string;
  base64?: string;
  url?: string;
  sizeBytes?: number;
  artifactId?: string;
}

export interface FetchedExternalMessage {
  externalMessageId: string;
  externalChatId?: string;
  externalThreadId?: string;
  rootMessageId?: string;
  parentMessageId?: string;
  senderOpenId?: string;
  senderName?: string;
  senderType?: "user" | "bot" | "app";
  text: string;
  attachments?: InboundAttachment[];
  timestamp: number;
}

export interface ReferencedExternalContextMessage {
  role: "root" | "parent" | "thread" | "recent";
  externalMessageId: string;
  senderName?: string;
  text: string;
  timestamp: number;
  /** Names of attachments automatically downloaded from this upstream message into the current turn. */
  downloadedAttachmentNames?: string[];
  /** Total attachments declared on this upstream message. */
  declaredAttachmentCount?: number;
}

export interface NormalizedInboundEvent {
  /** Optional for existing IM and feed adapters. Version is monotonic per source/object. */
  sourceId?: string;
  resourceId?: string;
  resourceVersion?: number;
  filters?: Record<string, string | string[]>;
  externalEventId: string;
  externalMessageId?: string;
  platform: ConnectorPlatform;
  endpointId: string;
  sourceKind: ConnectorSourceKind;
  externalChatId: string;
  externalThreadId?: string;
  rootMessageId?: string;
  parentMessageId?: string;
  externalTitle?: string;
  senderOpenId?: string;
  senderCanonicalId?: string;
  senderUserId?: string;
  senderName?: string;
  senderType?: "user" | "bot" | "app";
  text: string;
  attachments?: InboundAttachment[];
  rawContent?: unknown;
  mentions: ExternalMention[];
  mentionsBotSelf: boolean;
  mentionsAll: boolean;
  replyContext?: Record<string, unknown>;
  sourceUrl?: string;
  timestamp: number;
}

export interface ExternalEventRecord {
  id: string;
  endpointId: string;
  externalEventId: string;
  channelLinkId?: string;
  sourceKind: ConnectorSourceKind;
  actorAliasId?: string;
  senderName?: string;
  text: string;
  sourceUrl?: string;
  payload: Record<string, unknown>;
  triageLevel: TriageLevel;
  triageReason?: string;
  digestedAt?: number;
  handledAt?: number;
  createdAt: number;
}

export interface GroupRelayChain {
  id: string;
  platform: ConnectorPlatform;
  externalChatId: string;
  rootHumanMessageId: string;
  lastSentExternalMsgId?: string;
  fromAgentId: string;
  toAgentId: string;
  hopCount: number;
  maxHops: number;
  visitedAgentIds: string[];
  handoffSummary?: string;
  status: "active" | "consumed" | "expired" | "cancelled";
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface RelayRuntimeContext {
  chainId: string;
  rootHumanMessageId: string;
  fromAgentId: string;
  fromAgentName?: string;
  hopCount: number;
  maxHops: number;
  remainingHops: number;
  visitedAgentIds: string[];
  handoffSummary?: string;
}

export interface OutboundMention {
  openId: string;
  name: string;
}

export type ConnectorReplyMode = "reply_message" | "reply_in_thread" | "new_topic";

export function isExternalMessageInThread(params: {
  externalThreadId?: string;
  replyContext?: Record<string, unknown>;
}): boolean {
  if (params.replyContext?.inThread === true) return true;
  return legacyThreadReference(params.replyContext, params.externalThreadId);
}

export interface OutboundTarget {
  externalChatId: string;
  externalThreadId?: string;
  replyToMessageId?: string;
  /**
   * Controls how a group reply is delivered:
   * - `reply_message`: quote-reply to `replyToMessageId` on the main group timeline
   * - `reply_in_thread`: reply inside a topic/thread attached to `replyToMessageId` (opens a thread if needed)
   * - `new_topic`: send a standalone top-level message / new topic directly to `externalChatId` without quoting
   */
  replyMode?: ConnectorReplyMode;
  /** Opt in to a verified single-target reply. Never downgrade it to a chat post. */
  strictReply?: { requestId: string; platform: ConnectorPlatform; beforeDispatch?: () => void };
  sourceKind?: ConnectorSourceKind;
  replyContext?: Record<string, unknown>;
}

export interface OutboundMessage {
  text: string;
  title?: string;
  format?: "text" | "markdown" | "card";
  /** Optional platform-native interactive card JSON payload (e.g. Feishu Card JSON 2.0). */
  cardPayload?: Record<string, unknown>;
  mentions?: OutboundMention[];
  attachments?: OutboundAttachment[];
}

export interface ConnectorCardActionEvent {
  platform: ConnectorPlatform;
  endpointId: string;
  eventId?: string;
  actionTag?: string;
  actionValue: Record<string, unknown>;
  formValue?: Record<string, unknown>;
  operatorOpenId?: string;
  operatorUnionId?: string;
  operatorUserId?: string;
  externalChatId?: string;
  externalMessageId?: string;
  externalThreadId?: string;
  token?: string;
  timestamp: number;
}

export interface ConnectorCardActionResult {
  toast?: {
    type: "success" | "info" | "warning" | "error";
    content: string;
  };
}

export interface ConnectorVerifyResult {
  ok: boolean;
  message: string;
  externalAppId?: string;
  externalActorId?: string;
  externalActorName?: string;
}

export interface ConnectorCapabilities {
  ingestion: ("push_ws" | "pull_poll")[];
  identities: ConnectorIdentityKind[];
  outbound: {
    canReply: boolean;
    canSendProactive: boolean;
    supportsThreads: boolean;
    supportsInteractiveCard: boolean;
    supportsHandoffCard?: boolean;
    maxTextChars: number;
  };
  role?: ConnectorPlatformRole;
  supportsGroups?: boolean;
  supportsRemoteApproval?: boolean;
  supportsQrOnboarding?: boolean;
  supportsChatDiscovery?: boolean;
  supportsMediaDownload?: boolean;
  supportsTypingIndicator?: boolean;
}

export type ConnectorFieldType = "text" | "url" | "number" | "boolean" | "select" | "textarea";

export interface ConnectorFieldOption {
  value: string;
  label: string;
}

export interface ConnectorFieldSpec {
  key: string;
  label: string;
  type: ConnectorFieldType;
  required?: boolean;
  defaultValue?: string | number | boolean;
  placeholder?: string;
  help?: string;
  options?: ConnectorFieldOption[];
}

export interface ConnectorSecretFieldSpec {
  key: string;
  label: string;
  required?: boolean;
  placeholder?: string;
  help?: string;
}

export type ConnectorSidecarInstallManager = "npm" | "pypi" | "homebrew";

export interface PluginSidecarInstallJob {
  jobId: string;
  slug: string;
  platform?: ConnectorPlatform;
  pluginName: string;
  pluginShortName: string;
  iconDataUrl?: string;
  command: string;
  manager: ConnectorSidecarInstallManager;
  packageName: string;
  installScope?: "global" | "managed";
  commandLine: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  logs: string[];
  startedAt: number;
  finishedAt?: number;
  error?: string;
  npmFailure?: ManagedNpmFailure;
  installedPath?: string;
  detectedVersion?: string;
}

export interface ConnectorDefaultPolicies {
  allowDm?: boolean;
  dmPolicy?: "owner_only" | "allowlist" | "open";
  groupPolicy?: ConnectorGroupPolicy;
  groupReplyMode?: ConnectorGroupReplyMode;
  outboundPolicy?: ConnectorOutboundPolicy;
  modes?: ConnectorMode[];
}

export interface PluginConnectorQrSpec {
  options?: Record<string, { enum: readonly string[]; default: string }>;
  cardTemplates?: Record<string, { title: string; description: string; [key: string]: unknown }>;
}

export interface PluginConnectorContribution {
  /** Optional sub-id when a single .kplugin contributes multiple connectors. */
  id?: string;
  /** Official reserved platform ID (e.g. `feishu`, `github`, `wechat`, `wecom`, `dingtalk`, `webhook`). Only allowed for its canonical `keyline-<id>` plugin slug. */
  platformId?: BuiltinConnectorPlatform;
  role: ConnectorPlatformRole;
  capabilities: ConnectorCapabilities;
  defaultPolicies?: ConnectorDefaultPolicies;
  configFields?: ConnectorFieldSpec[];
  secretFields?: ConnectorSecretFieldSpec[];
  identityField?: string;
  typingIndicator?: boolean;
  shortQrPoll?: boolean;
  canSendProactive?: boolean;
  pushAliases?: readonly string[];
  channelAliases?: readonly string[];
  verifySendsMessage?: boolean;
  accountOnly?: boolean;
  defaultPushTarget?: string;
  subscriptionSlug?: string;
  webhookSigningKey?: boolean;
  legacyConfigSecrets?: readonly string[];
  stripProactiveMetadataKeys?: readonly string[];
  updatableMessageIdPattern?: string;
  threadReferenceKeys?: readonly string[];
  threadIdPrefixes?: readonly string[];
  qr?: PluginConnectorQrSpec;
}

export type ConnectorSidecarSource = "managed" | "host" | "bundled";

export interface ConnectorSidecarStatus {
  configured: boolean;
  running: boolean;
  installed: boolean;
  source?: ConnectorSidecarSource;
  resolvedPath?: string;
  canAutoInstall: boolean;
  installManager?: ConnectorSidecarInstallManager;
  installPackage?: string;
  installDescription?: string;
  installJob?: PluginSidecarInstallJob;
  pid?: number;
  command?: string;
  startedAt?: number;
  restartCount: number;
  lastError?: string;
}

export interface ConnectorPlatformMeta {
  canSendProactive?: boolean;
  pushAliases?: readonly string[];
  defaultPushTarget?: string;
  verifySendsMessage?: boolean;
  identityField?: string;
  typingIndicator?: boolean;
  shortQrPoll?: boolean;
  platform: ConnectorPlatform;
  name: string;
  shortName: string;
  category: string;
  tagline: string;
  capabilities: readonly string[];
  role: ConnectorPlatformRole;
  identities?: readonly ConnectorIdentityKind[];
  /** Old clients may have native platforms. Out-of-process plugins always set this to false. */
  isBuiltin: boolean;
  /** True when the plugin supplies a declarative `ui/index.json` settings/onboarding schema. */
  hasConnectorUi?: boolean;
  /** True when the connector retains legacy top-level MCP flat config fields (official reserved platforms). */
  legacyFlatConfig?: boolean;
  channelAliases?: readonly string[];
  legacyConfigSecrets?: readonly string[];
  iconDataUrl?: string;
  supportsQrOnboarding?: boolean;
  supportsRemoteApproval?: boolean;
  supportsGroups?: boolean;
  supportsSidecar?: boolean;
  sidecarCommand?: string;
  sidecarToggleConfigKey?: string;
  sidecarInstalled?: boolean;
  sidecarSource?: ConnectorSidecarSource;
  sidecarInstall?: {
    command: string;
    manager: ConnectorSidecarInstallManager;
    packageName: string;
    description?: string;
  };
  riskLevel?: "standard" | "elevated";
  riskNotice?: string;
  pluginSlug?: string;
  pluginVersion?: string;
  pluginAuthor?: string;
  configFields?: ConnectorFieldSpec[];
  secretFields?: ConnectorSecretFieldSpec[];
  defaultPolicies?: ConnectorDefaultPolicies;
}

export interface ConnectorPluginQrBeginInput {
  config?: PlatformEndpointConfig;
  secrets?: ConnectorSecretPayload;
  options?: Record<string, unknown>;
}

export interface ConnectorPluginQrBeginResult {
  sessionId: string;
  verificationUri?: string;
  qrImageDataUrl?: string;
  userCode?: string;
  expiresInSeconds: number;
  intervalSeconds: number;
}

export interface ConnectorPluginQrPollResult {
  status: "pending" | "success" | "denied" | "expired" | "failed";
  scanned?: boolean;
  intervalSeconds?: number;
  error?: string;
  ownerOpenId?: string;
  domain?: string;
  binding?: Pick<PartnerConnectorUpsertInput, "modes" | "scope" | "outboundPolicy" | "relayPolicy" | "triagePolicy">;
  credentials?: {
    label?: string;
    identityKind?: ConnectorIdentityKind;
    externalAppId?: string;
    externalActorId?: string;
    externalActorName?: string;
    ownerOpenId?: string;
    ownerCanonicalIds?: string[];
    configPatch?: PlatformEndpointConfig;
    secretsPatch?: ConnectorSecretPayload;
  };
}

export interface DiscoveredExternalChat {
  externalChatId: string;
  title?: string;
  sourceKind: "group" | "peer_dm" | "owner_dm";
  metadata?: Record<string, unknown>;
}

/** Internal, first-party connector adapter only. Never serialize it or register it as an RPC method. */
export interface BundledConnectorContext {
  endpoint: PlatformEndpoint;
  secrets: ConnectorSecretPayload;
  saveSecrets: (patch: ConnectorSecretPayload) => Promise<void>;
  patchEndpointConfig: (patch: Partial<PlatformEndpoint["config"]>) => void;
  fetchImpl?: typeof fetch;
}

export interface ConnectorPluginContext {
  /** Optional services for in-process, trusted adapters only. */
  fetchImpl?: typeof fetch;
  saveSecrets?: (patch: ConnectorSecretPayload) => Promise<void>;
  patchEndpointConfig?: (patch: Partial<PlatformEndpointConfig>) => void;
  endpoint: PlatformEndpoint;
  secrets: ConnectorSecretPayload;
  getCursor: (cursorKey: string) => string | null;
  setCursor: (cursorKey: string, value: string) => void;
  onStatus?: (status: ConnectorEndpointStatus, detail?: string) => void;
  /** Surface partial progress only after the host has committed the healthy sources. */
  onPollWarning?: (message: string) => void;
  onChatDiscovered?: (chat: DiscoveredExternalChat) => Promise<void> | void;
  onCardAction?: (action: ConnectorCardActionEvent) => Promise<ConnectorCardActionResult | void>;
}

export interface ConnectorRemoteCards {
  approval?(params: import("./remote-approval.ts").RemoteApprovalCardParams): Record<string, unknown>;
  handoff?(params: import("./remote-task-control.ts").RemoteMatterHandoffCardParams): Record<string, unknown>;
  isMessageId?(id: string): boolean;
}

export interface ConnectorPlugin {
  /** Verification that reaches a recipient requires explicit outbound approval. */
  readonly defaultPushTarget?: string;
  readonly accountOnly?: boolean;
  readonly verifySendsMessage?: boolean;
  /** A subscription may have its own read-only identity. Never use a send test to obtain it. */
  readonly subscriptionSlug?: string;
  readonly webhookSigningKey?: boolean;
  subscriptionIdentity?(endpoint: PlatformEndpoint): {externalAppId:string; externalActorId:string};
  supportsWebhook?(slug: string, sourceId: string): boolean;
  readWebhookEvent?(ctx: ConnectorPluginContext, sourceId: string, resourceId: string,
    onUnavailable?: () => void): Promise<NormalizedInboundEvent | null>;
  previewVerification?(ctx: ConnectorPluginContext): { target: string; summary: string };
  proactiveContext?(metadata: Record<string, unknown>): Record<string, unknown>;
  readonly remoteCards?: ConnectorRemoteCards;
  readonly platform: ConnectorPlatform;
  readonly label: string;
  readonly capabilities: ConnectorCapabilities;
  verify(ctx: ConnectorPluginContext): Promise<ConnectorVerifyResult>;
  startStream?(
    ctx: ConnectorPluginContext,
    emit: (event: NormalizedInboundEvent) => Promise<void> | void,
    signal: AbortSignal,
  ): Promise<void>;
  poll?(
    ctx: ConnectorPluginContext,
    signal: AbortSignal,
  ): Promise<NormalizedInboundEvent[]>;
  send?(
    ctx: ConnectorPluginContext,
    target: OutboundTarget,
    message: OutboundMessage,
  ): Promise<{ externalMessageId: string; chunksSent: number }>;
  updateMessage?(
    ctx: ConnectorPluginContext,
    externalMessageId: string,
    message: OutboundMessage,
  ): Promise<void>;
  downloadAttachment?(
    ctx: ConnectorPluginContext,
    attachment: InboundAttachment,
  ): Promise<DownloadedAttachment | null>;
  fetchMessage?(
    ctx: ConnectorPluginContext,
    externalMessageId: string,
    options?: { externalChatId?: string; sourceKind?: ConnectorSourceKind },
  ): Promise<FetchedExternalMessage | null>;
  fetchThreadMessages?(
    ctx: ConnectorPluginContext,
    externalThreadId: string,
    options?: { externalChatId?: string; limit?: number },
  ): Promise<FetchedExternalMessage[]>;
  listChats?(
    ctx: ConnectorPluginContext,
  ): Promise<DiscoveredExternalChat[]>;
  syncChatMembers?(
    ctx: ConnectorPluginContext,
    externalChatId: string,
  ): Promise<Array<{ openId: string; unionId?: string; userId?: string; name?: string; memberType?: string }>>;
  getChatTitle?(
    ctx: ConnectorPluginContext,
    externalChatId: string,
  ): Promise<string | undefined>;
  beginTypingIndicator?(
    ctx: ConnectorPluginContext,
    target: { externalChatId: string; externalMessageId: string; replyContext?: Record<string, unknown> },
  ): Promise<string | null>;
  endTypingIndicator?(
    ctx: ConnectorPluginContext,
    target: { externalChatId: string; externalMessageId: string; handle: string; replyContext?: Record<string, unknown> },
  ): Promise<void>;
  beginQrOnboarding?(input: ConnectorPluginQrBeginInput): Promise<ConnectorPluginQrBeginResult>;
  pollQrOnboarding?(sessionId: string): Promise<ConnectorPluginQrPollResult>;
  cancelQrOnboarding?(sessionId: string): Promise<void>;
  stopEndpointRuntime?(endpointId: string): Promise<void> | void;
  getSidecarStatus?(endpointId?: string): ConnectorSidecarStatus | undefined;
  dispose?(): Promise<void> | void;
}

export const DEFAULT_SCOPE_POLICY: ConnectorScopePolicy = {
  allowDm: true,
  dmPolicy: "owner_only",
  groupPolicy: "mention_only",
  groupReplyMode: "mention_only",
  typingReaction: true,
  pollIntervalSec: 120,
};

export const DEFAULT_RELAY_POLICY: ConnectorRelayPolicy = {
  allowInternalCollab: true,
  allowInGroupRelay: true,
  maxGroupRelayHops: 2,
  cooldownMs: 3_000,
};

export const DEFAULT_TRIAGE_POLICY: ConnectorTriagePolicy = {
  enabled: true,
  notifyOnUrgency: "P0",
  syncApprovalsToOwnerDm: true,
};

export const MAX_HARD_GROUP_RELAY_HOPS = 3;

export function normalizeRelayPolicy(input?: Partial<ConnectorRelayPolicy>): ConnectorRelayPolicy {
  const requestedHops = typeof input?.maxGroupRelayHops === "number" && Number.isFinite(input.maxGroupRelayHops)
    ? Math.floor(input.maxGroupRelayHops)
    : DEFAULT_RELAY_POLICY.maxGroupRelayHops;
  return {
    allowInternalCollab: input?.allowInternalCollab ?? DEFAULT_RELAY_POLICY.allowInternalCollab,
    allowInGroupRelay: input?.allowInGroupRelay ?? DEFAULT_RELAY_POLICY.allowInGroupRelay,
    maxGroupRelayHops: Math.max(1, Math.min(MAX_HARD_GROUP_RELAY_HOPS, requestedHops)),
    cooldownMs: typeof input?.cooldownMs === "number" && input.cooldownMs >= 0
      ? Math.min(300_000, Math.floor(input.cooldownMs))
      : DEFAULT_RELAY_POLICY.cooldownMs,
  };
}

export function resolveGroupReplyMode(
  scope?: Pick<ConnectorScopePolicy, "groupPolicy" | "groupReplyMode"> | null,
): ConnectorGroupReplyMode {
  if (scope?.groupReplyMode === "smart_judge" || scope?.groupReplyMode === "mention_only") {
    return scope.groupReplyMode;
  }
  return scope?.groupPolicy === "all_messages" ? "smart_judge" : "mention_only";
}

export function normalizeScopePolicy(input?: Partial<ConnectorScopePolicy>): ConnectorScopePolicy {
  const cleanList = (arr?: unknown) => Array.isArray(arr)
    ? [...new Set(arr.filter((v): v is string => typeof v === "string").map((s) => s.trim()).filter(Boolean))]
    : undefined;
  const dmPolicy = input?.dmPolicy === "allowlist" || input?.dmPolicy === "open" || input?.dmPolicy === "owner_only"
    ? input.dmPolicy
    : DEFAULT_SCOPE_POLICY.dmPolicy;
  const groupPolicy = input?.groupPolicy === "disabled"
    || input?.groupPolicy === "mention_only"
    || input?.groupPolicy === "all_messages"
    || input?.groupPolicy === "allowlist"
    ? input.groupPolicy
    : DEFAULT_SCOPE_POLICY.groupPolicy;
  const groupReplyMode: ConnectorGroupReplyMode = input?.groupReplyMode === "smart_judge"
    || input?.groupReplyMode === "mention_only"
    ? input.groupReplyMode
    : (groupPolicy === "all_messages" ? "smart_judge" : "mention_only");
  const pollIntervalSec = typeof input?.pollIntervalSec === "number" && Number.isFinite(input.pollIntervalSec)
    ? Math.max(15, Math.min(3600, Math.floor(input.pollIntervalSec)))
    : DEFAULT_SCOPE_POLICY.pollIntervalSec;
  return {
    allowDm: input?.allowDm ?? DEFAULT_SCOPE_POLICY.allowDm,
    dmPolicy,
    ...(cleanList(input?.ownerCanonicalIds)?.length ? { ownerCanonicalIds: cleanList(input?.ownerCanonicalIds) } : {}),
    ...(cleanList(input?.allowSenderIds)?.length ? { allowSenderIds: cleanList(input?.allowSenderIds) } : {}),
    groupPolicy,
    groupReplyMode,
    typingReaction: input?.typingReaction ?? DEFAULT_SCOPE_POLICY.typingReaction,
    ...(cleanList(input?.allowChatIds)?.length ? { allowChatIds: cleanList(input?.allowChatIds) } : {}),
    ...(cleanList(input?.muteChatIds)?.length ? { muteChatIds: cleanList(input?.muteChatIds) } : {}),
    ...(cleanList(input?.linkedProjectIds)?.length ? { linkedProjectIds: cleanList(input?.linkedProjectIds) } : {}),
    ...(cleanList(input?.subreddits)?.length ? { subreddits: cleanList(input?.subreddits) } : {}),
    ...(cleanList(input?.keywords)?.length ? { keywords: cleanList(input?.keywords) } : {}),
    pollIntervalSec,
  };
}

export function normalizeTriagePolicy(input?: Partial<ConnectorTriagePolicy>): ConnectorTriagePolicy {
  const urgentKeywords = Array.isArray(input?.urgentKeywords)
    ? [...new Set(input.urgentKeywords.filter((v): v is string => typeof v === "string").map((s) => s.trim()).filter(Boolean))]
    : undefined;
  return {
    enabled: input?.enabled ?? DEFAULT_TRIAGE_POLICY.enabled,
    notifyOnUrgency: input?.notifyOnUrgency === "P1" ? "P1" : "P0",
    syncApprovalsToOwnerDm: input?.syncApprovalsToOwnerDm ?? DEFAULT_TRIAGE_POLICY.syncApprovalsToOwnerDm,
    ...(typeof input?.digestScheduleId === "string" && input.digestScheduleId.trim()
      ? { digestScheduleId: input.digestScheduleId.trim() }
      : {}),
    ...(urgentKeywords?.length ? { urgentKeywords } : {}),
  };
}
