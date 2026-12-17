export type BuiltinConnectorPlatform =
  | "feishu"
  | "dingtalk"
  | "wechat"
  | "wecom"
  | "slack"
  | "telegram"
  | "email"
  | "caldav"
  | "notion"
  | "linear"
  | "github"
  | "reddit"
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
  "slack",
  "telegram",
  "email",
  "caldav",
  "notion",
  "linear",
  "github",
  "reddit",
  "webhook",
] as const;

const BUILTIN_PLATFORM_SET = new Set<string>(BUILTIN_CONNECTOR_PLATFORMS);
export const EXTERNAL_CONNECTOR_PLATFORM_RE = /^ext:[a-z0-9][a-z0-9._-]{1,47}$/;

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
  platform: ExternalConnectorPlatform;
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
  if (
    platform === "feishu"
    || platform === "dingtalk"
    || platform === "wechat"
    || platform === "wecom"
    || platform === "slack"
    || platform === "telegram"
  ) {
    return true;
  }
  return dynamicPlatformRegistry.get(platform)?.role === "im_chat";
}

export function isAccountBridgePlatform(platform: ConnectorPlatform): boolean {
  if (
    platform === "github"
    || platform === "email"
    || platform === "caldav"
    || platform === "notion"
    || platform === "linear"
  ) {
    return true;
  }
  return dynamicPlatformRegistry.get(platform)?.role === "account_bridge";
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
  // Notion / Linear
  notionToken?: string;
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
  // Notion / Linear
  notionApiBase?: string;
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
  if (typeof params.replyContext?.feishuThreadId === "string" && params.replyContext.feishuThreadId.trim()) return true;
  return typeof params.externalThreadId === "string" && params.externalThreadId.startsWith("omt_");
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

export type ConnectorExtensionPermission =
  | "net:localhost"
  | "net:all"
  | "fs:data"
  | "process:sidecar";

export type ConnectorSidecarInstallManager = "npm" | "pypi" | "homebrew";

export interface ConnectorExtensionSidecarInstallSpec {
  /** Allowed package manager for declarative one-click sidecar installation (never arbitrary shell). */
  manager: ConnectorSidecarInstallManager;
  /** Strictly validated package identifier (e.g. "@agent-wechat/cli"). */
  packageName: string;
  /** Optional short human-readable description shown in the one-click install card. */
  description?: string;
}

export interface ConnectorSidecarInstallJob {
  jobId: string;
  slug: string;
  platform: ExternalConnectorPlatform;
  extensionName: string;
  extensionShortName: string;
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
  installedPath?: string;
  detectedVersion?: string;
}

export interface ConnectorExtensionSidecarSpec {
  /** Executable command on PATH (e.g. "wx") or relative path inside the extension package (e.g. "bin/wx"). */
  command: string;
  args?: string[];
  /** Optional environment overrides; supports ${KEYLINE_EXT_DATA_DIR} and ${config.<key>} template tokens. */
  env?: Record<string, string>;
  /** Optional HTTP healthcheck URL (supports ${config.<key>} template tokens). */
  healthcheckUrl?: string;
  /** Startup healthcheck timeout in ms (1_000..30_000, default 10_000). */
  startupTimeoutMs?: number;
  /** Whether managed sidecar starts automatically when an endpoint starts (default true). */
  autoStart?: boolean;
  /** Optional boolean config key on the endpoint that toggles managed sidecar startup (e.g. "manageSidecar"). */
  toggleConfigKey?: string;
  /** Crash restart policy for the managed sidecar process. */
  restartPolicy?: "on-failure" | "never";
  /** Optional declarative one-click installer for missing sidecar CLIs. */
  install?: ConnectorExtensionSidecarInstallSpec;
}

export interface ConnectorExtensionRuntimeSpec {
  transport: "stdio";
  entry: string;
  permissions: ConnectorExtensionPermission[];
  sidecar?: ConnectorExtensionSidecarSpec;
}

export interface ConnectorExtensionDefaultPolicies {
  allowDm?: boolean;
  dmPolicy?: "owner_only" | "allowlist" | "open";
  groupPolicy?: ConnectorGroupPolicy;
  groupReplyMode?: ConnectorGroupReplyMode;
  outboundPolicy?: ConnectorOutboundPolicy;
  modes?: ConnectorMode[];
}

export interface ConnectorExtensionManifest {
  schemaVersion: 1;
  kind: "connector";
  slug: string;
  name: string;
  shortName?: string;
  version: string;
  author?: string;
  category: string;
  tagline: string;
  icon?: string;
  os?: ("macos" | "windows" | "linux")[];
  engines?: { keyline?: string };
  riskLevel?: "standard" | "elevated";
  riskNotice?: string;
  connector: {
    role: ConnectorPlatformRole;
    capabilities: ConnectorCapabilities;
    defaultPolicies?: ConnectorExtensionDefaultPolicies;
    configFields?: ConnectorFieldSpec[];
    secretFields?: ConnectorSecretFieldSpec[];
  };
  runtime: ConnectorExtensionRuntimeSpec;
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
  installJob?: ConnectorSidecarInstallJob;
  pid?: number;
  command?: string;
  startedAt?: number;
  restartCount: number;
  lastError?: string;
}

export interface ConnectorPlatformMeta {
  platform: ConnectorPlatform;
  name: string;
  shortName: string;
  category: string;
  tagline: string;
  capabilities: readonly string[];
  role: ConnectorPlatformRole;
  isBuiltin: boolean;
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
  extensionSlug?: string;
  extensionVersion?: string;
  extensionAuthor?: string;
  configFields?: ConnectorFieldSpec[];
  secretFields?: ConnectorSecretFieldSpec[];
  defaultPolicies?: ConnectorExtensionDefaultPolicies;
}

export interface ConnectorExtensionRecord {
  slug: string;
  platform: ExternalConnectorPlatform;
  name: string;
  shortName: string;
  version: string;
  author?: string;
  category: string;
  tagline: string;
  enabled: boolean;
  riskLevel: "standard" | "elevated";
  riskNotice?: string;
  permissions: ConnectorExtensionPermission[];
  role: ConnectorPlatformRole;
  supportsQrOnboarding: boolean;
  supportsSidecar: boolean;
  iconDataUrl?: string;
  installedAt: number;
  updatedAt: number;
  packageDir: string;
  dataDir: string;
  fileCount: number;
  totalBytes: number;
  checksumVerified: boolean;
  sidecarStatus?: ConnectorSidecarStatus;
  endpointCount?: number;
  manifest: ConnectorExtensionManifest;
}

export interface ConnectorExtensionImportPreview {
  format: "klconn-zip-v1" | "directory";
  slug: string;
  platform: ExternalConnectorPlatform;
  name: string;
  shortName: string;
  version: string;
  author?: string;
  category: string;
  tagline: string;
  role: ConnectorPlatformRole;
  permissions: ConnectorExtensionPermission[];
  os?: ("macos" | "windows" | "linux")[];
  riskLevel: "standard" | "elevated";
  riskNotice?: string;
  supportsQrOnboarding: boolean;
  supportsSidecar: boolean;
  sidecarCommand?: string;
  sidecarInstallManager?: ConnectorSidecarInstallManager;
  sidecarInstallPackage?: string;
  fileCount: number;
  totalBytes: number;
  hasChecksums: boolean;
  checksumVerified: boolean;
  iconDataUrl?: string;
  isUpgrade: boolean;
  existingVersion?: string;
}

export interface ConnectorPluginQrBeginInput {
  config?: PlatformEndpointConfig;
  secrets?: ConnectorSecretPayload;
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

export interface ConnectorPluginContext {
  endpoint: PlatformEndpoint;
  secrets: ConnectorSecretPayload;
  getCursor: (cursorKey: string) => string | null;
  setCursor: (cursorKey: string, value: string) => void;
  onStatus?: (status: ConnectorEndpointStatus, detail?: string) => void;
  onChatDiscovered?: (chat: DiscoveredExternalChat) => Promise<void> | void;
  onCardAction?: (action: ConnectorCardActionEvent) => Promise<ConnectorCardActionResult | void>;
}

export interface ConnectorPlugin {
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
