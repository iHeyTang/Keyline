import { createHash, randomUUID } from "node:crypto";
import type { ApprovalRequest, MatterDisposition, MatterSummary } from "../protocol.ts";
import type { ConnectorEventObservation } from "../async-wakeup-manager.ts";
import { ExternalConnectorPluginAdapter } from "./external-connector-adapter.ts";
import { CapabilityWebhooks, type CapabilityCloud } from "../plugins/capability-events.ts";
import { connectorPrincipal } from "./connector-inbox.ts";
import { ConnectorStore } from "./connector-store.ts";
import { FeishuAccounts } from "./plugins/feishu-accounts.ts";
import { MAX_CONNECTOR_ATTACHMENTS_PER_MESSAGE, MAX_CONNECTOR_MEDIA_BYTES } from "./media-utils.ts";
import { platformDisplayName } from "./outbound-renderer.ts";
import { BUILTIN_CONNECTOR_PLATFORM_CATALOG } from "./platform-catalog.ts";
import { dingtalkPlugin } from "./plugins/dingtalk-plugin.ts";
import { feishuPlugin } from "./plugins/feishu-plugin.ts";
import { githubPlugin } from "./plugins/github-plugin.ts";
import { wechatPlugin } from "./plugins/wechat-plugin.ts";
import { webhookPlugin } from "./plugins/webhook-plugin.ts";
import { wecomPlugin } from "./plugins/wecom-plugin.ts";
import { GitHubAccounts } from "./plugins/github-accounts.ts";
import {
  APPROVAL_CARD_ACTION,
  formatRemoteApprovalPrompt,
  formatRemoteApprovalResolutionNotice,
  parseOwnerApprovalReply,
  type PendingRemoteApprovalRef,
} from "./remote-approval.ts";
import {
  MATTER_HANDOFF_CARD_ACTION,
  buildRemoteHandoffOptions,
  formatRemoteDigestSummary,
  formatRemoteMatterHandoffPrompt,
  formatRemoteMatterHandoffResolutionNotice,
  formatRemotePlateSummary,
  getDesktopIdleSeconds,
  parseOwnerHandoffReply,
  parseOwnerRemoteCommand,
  type PendingRemoteMatterHandoffRef,
  type RemoteHandoffOption,
  type RemoteMatterHandoffResolutionKind,
} from "./remote-task-control.ts";
import { renderInlineBlocksForExternalText, type ResolvedExternalToolEmbed } from "../text-sanitize.ts";
import { buildCrossPlatformDigest, triageInboundEvent } from "./triage-engine.ts";
import {
  DEFAULT_REMOTE_APPROVAL_DELIVERY_SETTINGS,
  MAX_HARD_GROUP_RELAY_HOPS,
  isBuiltinConnectorPlatform,
  isExternalConnectorPlatform,
  isExternalMessageInThread,
  normalizeRemoteApprovalDeliverySettings,
  registerDynamicPlatformMetadata,
  resolveGroupReplyMode,
  unregisterDynamicPlatformMetadata,
  type ConnectorCardActionEvent,
  type ConnectorCardActionResult,
  type ConnectorEndpointStatus,
  type ConnectorPlatform,
  type ConnectorPlatformMeta,
  type ConnectorPlugin,
  type ConnectorPluginContext,
  type ConnectorReplyMode,
  type ConnectorSecretPayload,
  type BundledConnectorContext,
  type ConnectorSidecarStatus,
  type ConnectorSourceKind,
  type ConnectorStatusUpdate,
  type ConnectorTrustScope,
  type ConnectorVerifyResult,
  type DiscoveredExternalChat,
  type DownloadedAttachment,
  type ExternalChannelLink,
  type ExternalEventRecord,
  type FetchedExternalMessage,
  type InboundAttachment,
  type NormalizedInboundEvent,
  type OutboundAttachment,
  type OutboundMessage,
  type OutboundTarget,
  type PartnerBinding,
  type PartnerConnectorRecord,
  type PartnerConnectorUpsertInput,
  type PlatformEndpoint,
  type PlatformEndpointSummary,
  type PlatformEndpointUpsertInput,
  type ReferencedExternalContextMessage,
  type RelayRuntimeContext,
  type RemoteApprovalCandidate,
  type RemoteApprovalDeliverySettings,
  type RemoteApprovalSettingsSnapshot,
  type TriageLevel,
} from "./types.ts";

export interface SameGroupPeerInfo {
  agentId: string;
  agentName: string;
  endpointId: string;
  peerOpenIdInViewerApp?: string;
  canRelayInGroup: boolean;
}

export interface ConnectorTriggerPayload {
  channelId: string;
  agentId: string;
  binding: PartnerBinding;
  endpoint: PlatformEndpoint;
  channelLink: ExternalChannelLink;
  event: NormalizedInboundEvent;
  eventRecord: ExternalEventRecord;
  /** Whether the inbound message sender matched the workspace owner (distinct from channel trustScope). */
  senderIsOwner?: boolean;
  relayContext?: RelayRuntimeContext;
  sameGroupPeers: SameGroupPeerInfo[];
  /** Recent prior events observed in this group channel (for ambient group context). */
  recentGroupEvents?: ExternalEventRecord[];
  /** Referenced upstream messages (quoted parent, thread root, same-thread replies, or recent attachment-bearing messages). */
  referencedContextMessages?: ReferencedExternalContextMessage[];
  /** Optional explanation when woken via `smart_judge` group reply mode. */
  smartJudgeReason?: string;
  /** Downloaded inbound media/file attachments from the external IM message (including auto-fetched context attachments). */
  attachments?: DownloadedAttachment[];
}

export interface ConnectorGroupReplyJudgeRequest {
  agentId: string;
  channelId: string;
  chatTitle: string;
  event: NormalizedInboundEvent;
  triageLevel: TriageLevel;
  isOwner: boolean;
  recentEvents: ExternalEventRecord[];
  sameGroupPeers: SameGroupPeerInfo[];
}

export interface ConnectorManagerDeps {
  store: ConnectorStore;
  getAgentName: (agentId: string) => string;
  getAgentOrgId: (agentId: string) => string | undefined;
  ensureChannelRecord: (input: {
    id: string;
    orgId?: string;
    title: string;
    description: string;
    primaryAgentId: string;
  }) => void;
  hostSecretGet?: (key: string) => Promise<string | null>;
  hostSecretSet?: (key: string, value: string) => Promise<void>;
  hostSecretDelete?: (key: string) => Promise<void>;
  onTriggerPartnerTurn: (payload: ConnectorTriggerPayload) => Promise<{
    replyText?: string;
    alreadySentExternally?: boolean;
    replyMode?: ConnectorReplyMode;
    replyModeReason?: string;
    attachments?: OutboundAttachment[];
  } | void>;
  /**
   * Called in `smart_judge` group reply mode for non-@ group messages to decide
   * whether the partner should jump in and reply or stay silent.
   */
  onJudgeGroupReply?: (request: ConnectorGroupReplyJudgeRequest) => Promise<{ reply: boolean; reason?: string }>;
  onRequestExternalSendApproval: (input: {
    channelId: string;
    agentId: string;
    title: string;
    summary: string;
    detail: Record<string, unknown>;
  }) => Promise<void> | void;
  /**
   * Resolves a pending Keyline approval when the owner replies on their mobile IM DM.
   */
  onResolveApproval?: (
    approvalId: string,
    status: "approved" | "rejected",
    note?: string,
    chosenOptionId?: string,
    source?: "desktop" | "mobile",
  ) => Promise<ApprovalRequest | unknown> | ApprovalRequest | unknown;
  /**
   * Reads artifact bytes by artifactId when hydrating deferred outbound attachments (e.g. after approval).
   */
  readOutboundAttachmentBytes?: (artifactId: string) => Buffer | null;
  /**
   * Reads the global remote-approval forwarding settings (single designated channel + delay).
   */
  getRemoteApprovalSettings?: () => RemoteApprovalDeliverySettings;
  /**
   * Reads the latest persisted approval state so delayed forwarding skips approvals already decided on desktop.
   */
  getApproval?: (approvalId: string) => ApprovalRequest | null;
  /**
   * Optional remote task control hooks for away-from-desk handoff forwarding & mobile DM commands.
   */
  getMatterSummary?: (rootTaskId: string) => MatterSummary | null;
  listMattersForRemote?: () => MatterSummary[];
  onSetMatterDisposition?: (
    rootTaskId: string,
    disposition: MatterDisposition,
    note?: string,
    source?: "desktop" | "mobile",
  ) => Promise<unknown> | unknown;
  /** Optional hook to preview & execute staged side-effect actions attached to a Matter from interactive cards. */
  getMatterStagedActionsPreview?: (rootTaskId: string) => string[];
  onApproveStagedActionsForMatter?: (
    rootTaskId: string,
    source?: "desktop" | "mobile",
  ) => Promise<{ executedCount: number; failedCount: number }>;
  onInstructMatter?: (
    rootTaskId: string,
    instruction: string,
    source?: "desktop" | "mobile",
  ) => Promise<unknown> | unknown;
  onCreateMobileTask?: (params: {
    text: string;
    agentId?: string;
    attachments?: DownloadedAttachment[];
  }) => Promise<{ title: string; ownerName?: string; taskId: string }>;
  onStopMatter?: (query: string) => Promise<{ stoppedTitle?: string; message: string }>;
  getDesktopIdleSeconds?: () => Promise<number | null>;
  /** Optional count of active GitHub repository watchers per endpointId for Connections UI summaries. */
  getGitHubWatcherCountForEndpoint?: (endpointId: string) => number;
  /** Optional resolver for persisted A2UI inline tool embeds so external channels get readable Markdown fallbacks. */
  resolveToolEmbed?: (embedId: string) => ResolvedExternalToolEmbed | undefined;
  /**
   * Milliseconds per configured delay second (defaults to 1000; overridable in unit tests).
   */
  remoteApprovalDelayUnitMs?: number;
  onEndpointStatusChange?: (update: ConnectorStatusUpdate) => void;
  onNotifyUser?: (notice: {
    kind: "connector_status" | "connector_alert" | "connector_digest";
    agentId?: string;
    endpointId?: string;
    platform?: ConnectorPlatform;
    channelId?: string;
    title: string;
    body: string;
    urgency?: string;
  }) => void;
  /** Real-time hook fired for every non-self-echo inbound connector event (used by durable AsyncWakeup subscriptions). */
  onCapabilityResourceUnavailable?: (endpointId:string, resourceId:string) => void;
  onInboundEventObserved?: (obs: ConnectorEventObservation) => void | Promise<void>;
  getCapabilityCloud?: () => CapabilityCloud;
  plugins?: ConnectorPlugin[];
  fetchImpl?: typeof fetch;
}

interface ConnectorTestParams {
  bindingId?: string;
  endpointId?: string;
  platform?: ConnectorPlatform;
  config?: PlatformEndpoint["config"];
  secrets?: ConnectorSecretPayload;
  externalAppId?: string;
  verificationKey?: string;
}

type PendingSendApproval = Parameters<ConnectorManagerDeps["onRequestExternalSendApproval"]>[0];
type DeliveryCheckpoint = {
  bindingId: string;
  scope: string;
  stage: "turn" | "approval" | "sending";
  approval?: PendingSendApproval;
};

interface RunningEndpoint {
  endpointId: string;
  abort: AbortController;
  timer?: NodeJS.Timeout;
}

interface RemoteApprovalDelivery {
  bindingId?: string;
  principal: string;
  approvalId: string;
  shortCode: string;
  approval: ApprovalRequest;
  agentName?: string;
  matterTitle?: string;
  endpointId: string;
  platform: ConnectorPlatform;
  externalChatId: string;
  externalThreadId?: string;
  externalMessageId?: string;
  isInteractiveCard?: boolean;
  replyContext?: Record<string, unknown>;
  createdAt: number;
}

interface OwnerDmDestination {
  endpointId: string;
  externalChatId: string;
  externalThreadId?: string;
  externalTitle?: string;
  metadata?: Record<string, unknown>;
}

const REMOTE_APPROVAL_TTL_MS = 48 * 60 * 60 * 1000;

function formatReplyModeApprovalTag(mode?: ConnectorReplyMode): string {
  if (mode === "reply_in_thread") return "（话题回复）";
  if (mode === "new_topic") return "（群内新话题）";
  return "";
}

function normalizeReplyMode(value: unknown): ConnectorReplyMode | undefined {
  return value === "reply_message" || value === "reply_in_thread" || value === "new_topic"
    ? value
    : undefined;
}

function stableChannelId(platform: ConnectorPlatform, endpointId: string, externalChatId: string, externalThreadId?: string): string {
  const digest = createHash("sha256")
    .update(`${platform}:${endpointId}:${externalChatId}:${externalThreadId ?? ""}`)
    .digest("hex")
    .slice(0, 14);
  return `ext:${platform}:${digest}`;
}

interface RemoteMatterHandoffDelivery {
  bindingId?: string;
  principal: string;
  rootTaskId: string;
  shortCode: string;
  taskTitle: string;
  matterPhase?: MatterSummary["matterPhase"];
  bossSummary?: string;
  agentName?: string;
  options: RemoteHandoffOption[];
  endpointId: string;
  platform: ConnectorPlatform;
  externalChatId: string;
  externalThreadId?: string;
  externalMessageId?: string;
  isInteractiveCard?: boolean;
  replyContext?: Record<string, unknown>;
  deliveredAt: number;
  createdAt: number;
}

export const DEFAULT_CONNECTOR_PLUGINS: readonly ConnectorPlugin[] = [
  feishuPlugin,
  dingtalkPlugin,
  wechatPlugin,
  wecomPlugin,
  githubPlugin,
  webhookPlugin,
];

export class ConnectorManager {
  readonly store: ConnectorStore;
  private readonly githubAccounts: GitHubAccounts;
  private readonly deps: ConnectorManagerDeps;
  private readonly plugins = new Map<ConnectorPlatform, ConnectorPlugin>();
  private readonly platformMeta = new Map<ConnectorPlatform, ConnectorPlatformMeta>();
  private readonly webhooks: CapabilityWebhooks;
  private readonly removalTimer: NodeJS.Timeout;
  private readonly polling = new Map<string, { result: Promise<number>; signal?: AbortSignal }>();
  private readonly running = new Map<string, RunningEndpoint>();
  private readonly memorySecrets = new Map<string, ConnectorSecretPayload>();
  private readonly lastRelayAtByChat = new Map<string, number>();
  private readonly channelTriggerQueue = new Map<string, Promise<void>>();
  private readonly verifyingAccounts = new Set<string>();
  private readonly identityRetryAt = new Map<string, number>();
  private readonly chatTitleCache = new Map<string, { title?: string; checkedAt: number }>();
  private readonly resolvingRemoteApprovals = new Set<string>();
  private readonly remoteApprovalsById = new Map<string, RemoteApprovalDelivery[]>();
  private readonly pendingApprovalTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private nextRemoteApprovalSeq = 1;
  private readonly remoteHandoffsByTaskId = new Map<string, RemoteMatterHandoffDelivery>();
  private readonly pendingHandoffTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private nextRemoteHandoffSeq = 1;
  private readonly feishuAccounts: FeishuAccounts;
  private closed = false;

  constructor(deps: ConnectorManagerDeps) {
    this.store = deps.store;
    this.githubAccounts = new GitHubAccounts({
      store:this.store, fetchImpl:deps.fetchImpl,
      loadSecrets:key => this.loadSecrets(key),
      saveSecrets:(key,patch) => this.saveSecrets(key,patch),
      confirm:ep => this.assertDispatchCurrent(ep,this.getPlugin(ep.platform)),
    });
    this.webhooks = new CapabilityWebhooks(deps.store.inbox, () => deps.getCapabilityCloud?.());
    this.deps = deps;
    // Uninstalled/disabled plugins have no poll loop. Offline removals still
    // need to finish when the original Cloud account becomes available again.
    this.removalTimer = setInterval(() => {
      if (!this.closed) void this.webhooks.retryRemovals().catch(() => {});
    }, 60_000);
    this.removalTimer.unref();
    this.feishuAccounts = new FeishuAccounts({
      store: this.store,
      getAgentName: id => deps.getAgentName(id),
      context: endpoint => this.buildWorkspaceContext(endpoint),
      fetchImpl: deps.fetchImpl,
    });
    const defaults: ConnectorPlugin[] = deps.plugins ?? [...DEFAULT_CONNECTOR_PLUGINS];
    for (const builtinMeta of BUILTIN_CONNECTOR_PLATFORM_CATALOG) {
      this.platformMeta.set(builtinMeta.platform, builtinMeta);
    }
    for (const plugin of defaults) {
      this.plugins.set(plugin.platform, plugin);
    }
  }

  registerPlugin(plugin: ConnectorPlugin, meta?: ConnectorPlatformMeta): void {
    this.plugins.set(plugin.platform, plugin);
    if (meta) {
      this.platformMeta.set(plugin.platform, meta);
      if (isExternalConnectorPlatform(plugin.platform)) {
        registerDynamicPlatformMetadata({
          platform: plugin.platform,
          name: meta.name,
          shortName: meta.shortName,
          role: meta.role,
          canSendProactive: plugin.capabilities.outbound.canSendProactive,
          supportsRemoteApproval: Boolean(meta.supportsRemoteApproval),
          supportsQrOnboarding: Boolean(meta.supportsQrOnboarding),
          supportsGroups: Boolean(meta.supportsGroups),
        });
      }
    }
  }

  async unregisterPlugin(platform: ConnectorPlatform, options?: { preserveSubscriptions?: boolean }): Promise<void> {
    const endpoints = this.store.listEndpoints(platform);
    for (const ep of endpoints) {
      this.stopEndpoint(ep.id);
      if (ep.enabled) {
        this.setEndpointStatus(ep.id, "error", `连接器插件 ${platform} 已停用或卸载。`);
      }
    }
    const existing = this.plugins.get(platform);
    this.plugins.delete(platform);
    if (!options?.preserveSubscriptions) {
      await Promise.allSettled(endpoints.map(ep => this.webhooks.revoke(ep.id)));
    }
    this.platformMeta.delete(platform);
    if (isExternalConnectorPlatform(platform)) {
      unregisterDynamicPlatformMetadata(platform);
    }
    if (existing?.dispose) {
      try {
        await existing.dispose();
      } catch {
        // Ignore plugin disposal errors
      }
    }
  }

  hasPlatform(platform: string): platform is ConnectorPlatform {
    return this.plugins.has(platform as ConnectorPlatform);
  }

  tryGetPlugin(platform: ConnectorPlatform): ConnectorPlugin | undefined {
    return this.plugins.get(platform);
  }

  getPlatformMeta(platform: ConnectorPlatform): ConnectorPlatformMeta | undefined {
    return this.platformMeta.get(platform);
  }

  listPlatformCatalog(options?: { includeSidecarProbe?: boolean }): ConnectorPlatformMeta[] {
    const includeSidecarProbe = options?.includeSidecarProbe !== false;
    const builtinOrder = BUILTIN_CONNECTOR_PLATFORM_CATALOG.map((item) => item.platform);
    const ordered: ConnectorPlatformMeta[] = [];
    for (const platform of builtinOrder) {
      const meta = this.platformMeta.get(platform);
      if (meta && this.plugins.has(platform)) ordered.push(this.plugins.get(platform)?.verifySendsMessage ? { ...meta, verifySendsMessage: true } : meta);
    }
    const externals = [...this.platformMeta.values()]
      .filter((item) => !item.isBuiltin && this.plugins.has(item.platform))
      .map((item) => {
        if (!includeSidecarProbe || !item.supportsSidecar) return item;
        const sidecarStatus = this.plugins.get(item.platform)?.getSidecarStatus?.();
        if (!sidecarStatus) return item;
        return {
          ...item,
          sidecarInstalled: sidecarStatus.installed,
          sidecarSource: sidecarStatus.source,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    return [...ordered, ...externals];
  }

  supportsRemoteApproval(platform: ConnectorPlatform): boolean {
    const meta = this.platformMeta.get(platform);
    if (meta?.supportsRemoteApproval !== undefined) return meta.supportsRemoteApproval;
    const plugin = this.plugins.get(platform);
    if (!plugin) return false;
    if (plugin.capabilities.supportsRemoteApproval !== undefined) {
      return plugin.capabilities.supportsRemoteApproval;
    }
    return plugin.capabilities.role === "im_chat" && plugin.capabilities.outbound.canReply;
  }

  getPlatformSidecarStatus(platform: ConnectorPlatform, endpointId?: string): ConnectorSidecarStatus | undefined {
    return this.plugins.get(platform)?.getSidecarStatus?.(endpointId);
  }

  getPlugin(platform: ConnectorPlatform): ConnectorPlugin {
    const plugin = this.plugins.get(platform);
    if (!plugin) throw new Error(`不支持的连接平台：${platform}`);
    return plugin;
  }

  private async loadSecrets(credentialKey: string): Promise<ConnectorSecretPayload> {
    if (this.deps.hostSecretGet) {
      try {
        const raw = await this.deps.hostSecretGet(credentialKey);
        if (raw) {
          const parsed = JSON.parse(raw) as ConnectorSecretPayload;
          if (parsed && typeof parsed === "object") return parsed;
        }
      } catch {
        // Fall through to memory cache when host keychain is unavailable (e.g. headless test)
      }
    }
    return { ...(this.memorySecrets.get(credentialKey) ?? {}) };
  }

  private async saveSecrets(credentialKey: string, patch: ConnectorSecretPayload): Promise<void> {
    const existing = await this.loadSecrets(credentialKey);
    const merged: ConnectorSecretPayload = { ...existing };
    for (const [k, v] of Object.entries(patch)) {
      if (typeof v === "string" && v.trim().length > 0) {
        (merged as Record<string, string>)[k] = v.trim();
      }
    }
    if (this.deps.hostSecretSet) {
      try {
        await this.deps.hostSecretSet(credentialKey, JSON.stringify(merged));
      } catch {
        throw new Error("无法保存连接凭据，请检查系统钥匙串权限后重试。");
      }
    }
    // Legacy headless hosts have no secret store. Never cache a rejected write.
    this.memorySecrets.set(credentialKey, merged);
  }

  private async persistEndpointSecrets(input: PlatformEndpointUpsertInput): Promise<string | undefined> {
    if (!input.secrets || !Object.values(input.secrets).some(v => typeof v === "string" && v.trim())) {
      return input.endpointId;
    }
    const id = input.endpointId?.trim() || `ep:${input.platform}:${randomUUID().slice(0, 8)}`;
    const previous = this.store.getEndpoint(id);
    if (previous && previous.platform !== input.platform) throw new Error("不能跨平台替换已有账号。");
    await this.saveSecrets(previous?.credentialKey ?? `connector:${id}`, input.secrets);
    return id;
  }

  private async deleteSecrets(credentialKey: string): Promise<void> {
    this.memorySecrets.delete(credentialKey);
    if (this.deps.hostSecretDelete) {
      try {
        await this.deps.hostSecretDelete(credentialKey);
      } catch {
        // Ignore keychain cleanup error
      }
    }
  }

  private async hasStoredSecrets(endpoint: PlatformEndpoint): Promise<boolean> {
    const secrets = await this.loadSecrets(endpoint.credentialKey);
    return Object.values(secrets).some((v) => typeof v === "string" && v.trim().length > 0);
  }

  private async buildPluginContext(
    endpoint: PlatformEndpoint,
    overrideSecrets?: ConnectorSecretPayload,
    signal?: AbortSignal,
  ): Promise<ConnectorPluginContext> {
    const stored = await this.loadSecrets(endpoint.credentialKey);
    const merged: ConnectorSecretPayload = { ...stored };
    if (overrideSecrets) {
      for (const [k, v] of Object.entries(overrideSecrets)) {
        if (typeof v === "string" && v.trim().length > 0) {
          (merged as Record<string, string>)[k] = v.trim();
        }
      }
    }
    return {
      endpoint,
      secrets: merged,
      getCursor: (cursorKey) => this.store.getCursor(endpoint.id, cursorKey),
      setCursor: (cursorKey, value) => this.store.setCursor(endpoint.id, cursorKey, value),
      onStatus: (status, detail) => {
        if (!signal?.aborted) this.setEndpointStatus(endpoint.id, status, detail);
      },
      onChatDiscovered: (chat) => {
        void this.registerDiscoveredChat(endpoint.id, chat);
      },
      onCardAction: async (action) => {
        if (action.endpointId !== endpoint.id || action.platform !== endpoint.platform) return;
        this.assertDispatchCurrent(endpoint, this.getPlugin(endpoint.platform));
        return this.handleCardAction(action);
      },
    };
  }

  /** Host only. Do not expose raw endpoint operations through plugin_rpc. */
  async invokeCapability(endpointId: string, platform: string, params: Record<string, unknown>): Promise<unknown> {
    const endpoint = this.store.getEndpoint(endpointId);
    if (this.closed || !endpoint?.enabled || endpoint.platform !== platform) throw new Error("账号与平台不匹配或已停用。");
    const plugin = this.getPlugin(endpoint.platform);
    if (!(plugin instanceof ExternalConnectorPluginAdapter)) throw new Error("该连接未提供能力调用。");
    const ctx = await this.buildPluginContext(endpoint);
    const latest = this.store.getEndpoint(endpoint.id);
    if (this.closed || !latest?.enabled || latest.platform !== platform || latest.externalActorId !== endpoint.externalActorId ||
        latest.externalAppId !== endpoint.externalAppId || this.plugins.get(endpoint.platform) !== plugin) {
      throw new Error("调用前连接已失效。");
    }
    return plugin.invokeCapability(ctx, params);
  }

  async capabilitySubscription(args: Record<string, unknown>) {
    const { slug, sourceId, endpointId, op } = args;
    if (typeof slug !== "string" || typeof sourceId !== "string" || typeof endpointId !== "string") {
      throw new Error("请指定插件、事件源与账号。");
    }
    const endpoint = this.store.getEndpoint(endpointId);
    if (this.closed || !endpoint) throw new Error("账号已失效。");
    const plugin = this.getPlugin(endpoint.platform);
    if (!plugin.readWebhookEvent || !plugin.supportsWebhook?.(slug, sourceId)) {
      throw new Error("此账号不支持所选事件源。");
    }
    const status = () => ({ ...this.webhooks.status(endpointId, sourceId),
      ...(plugin.webhookSigningKey ? { usesSigningKey: true } : {}),
      ...(plugin.webhookHistory ? { supportsHistory: true } : {}) });
    if (op === "status") return status();
    if (op === "disable") {
      await this.webhooks.revoke(endpointId, sourceId);
      return status();
    }
    if (!endpoint.enabled) throw new Error("请启用此账号。");
    const existing = this.store.inbox.webhook(endpointId, sourceId);
    if (existing && plugin.subscriptionIdentity) {
      const identity = plugin.subscriptionIdentity(endpoint);
      if (existing.workspace !== identity.externalAppId || existing.actor !== identity.externalActorId) {
        throw new Error("订阅源已变更，请停用原订阅后重新启用。");
      }
    }
    switch (op) {
      case "enable": {
        let principal = plugin.subscriptionIdentity?.(endpoint);
        if (!principal) {
          if (plugin.verifySendsMessage) throw new Error("订阅需要独立的只读身份校验。");
          const verified = await plugin.verify(await this.buildPluginContext(endpoint));
          if (!verified.ok || !verified.externalAppId || !verified.externalActorId || !this.store.getEndpoint(endpointId)?.enabled) {
            throw new Error("请先校验当前账号的工作区身份。");
          }
          this.checkCapabilityIdentity(endpoint, verified);
          this.store.updateEndpointIdentity(endpointId, verified);
          principal = { externalAppId: verified.externalAppId, externalActorId: verified.externalActorId };
        }
        await this.webhooks.subscribe({ ...endpoint, ...principal }, slug, sourceId);
        const latest = this.store.getEndpoint(endpointId);
        if (this.closed || !latest?.enabled || this.plugins.get(endpoint.platform) !== plugin ||
            JSON.stringify(latest.config) !== JSON.stringify(endpoint.config)) {
          await this.webhooks.revoke(endpointId, sourceId);
          throw new Error("账号或插件已停用。");
        }
        break;
      }
      case "verify":
        return { ...status(), ...await this.webhooks.verify(endpointId, sourceId) };
      case "history":
      case "replay": {
        if (!plugin.webhookHistory) throw new Error("此订阅没有重放记录。");
        const history = await this.webhooks.history(endpointId, sourceId,
          op === "replay" ? String(args.receipt || "") : undefined);
        return { ...status(), history };
      }
      case "sync":
        this.store.inbox.retryNow(endpointId);
        await this.pollEndpointOnce(endpointId);
        break;
      default:
        throw new Error("未知订阅操作。");
    }
    return status();
  }

  private setEndpointStatus(endpointId: string, status: ConnectorEndpointStatus, error?: string) {
    const ep = this.store.getEndpoint(endpointId);
    if (!ep) return;
    const updatedAt = Date.now();
    const lastError = status === "connected" ? undefined : error || undefined;
    this.store.updateEndpointStatus(endpointId, status, lastError, updatedAt);
    // A stream can repeatedly report connected. Keep its heartbeat in storage only.
    if (ep.status !== status || ep.lastError !== lastError) {
      this.deps.onEndpointStatusChange?.({ id: endpointId, status, lastError, updatedAt });
    }
    this.deps.onNotifyUser?.({
      kind: "connector_status",
      endpointId,
      platform: ep.platform,
      title: `${ep.label} 状态更新`,
      body: error ? `${status}: ${error}` : status,
    });
  }

  async listPartnerConnectors(agentId?: string): Promise<PartnerConnectorRecord[]> {
    const records = this.store.listPartnerConnectors(agentId);
    return Promise.all(records.map(async (record) => ({
      ...record,
      endpoint: {
        ...record.endpoint,
        hasSecret: await this.hasStoredSecrets(record.endpoint),
      },
    })));
  }

  async listEndpointSummaries(platform?: ConnectorPlatform): Promise<PlatformEndpointSummary[]> {
    const endpoints = this.store.listEndpoints(platform);
    const remoteSnap = this.getRemoteApprovalSettingsSnapshot();
    const activeRemoteEndpointId = remoteSnap.effectiveCandidate?.endpointId
      ?? (remoteSnap.settings.mode === "connector" ? remoteSnap.settings.endpointId : undefined);
    return Promise.all(endpoints.map(async (endpoint) => {
      const bindings = this.store.listBindingsForEndpoint(endpoint.id).map((b) => ({
        bindingId: b.id,
        agentId: b.agentId,
        agentName: this.deps.getAgentName(b.agentId),
        enabled: b.enabled,
      }));
      const links = this.store.listChannelLinksForEndpoint(endpoint.id);
      const ownerDest = this.resolveOwnerDmForEndpoint(endpoint, links);
      const githubWatcherCount = this.deps.getGitHubWatcherCountForEndpoint?.(endpoint.id) ?? 0;
      return {
        endpoint: {
          ...endpoint,
          hasSecret: await this.hasStoredSecrets(endpoint),
        },
        bindings,
        channelCount: links.length,
        hasOwnerDm: Boolean(ownerDest),
        ...(ownerDest?.externalTitle ? { ownerChatTitle: ownerDest.externalTitle } : {}),
        isRemoteApprovalTarget: Boolean(activeRemoteEndpointId && activeRemoteEndpointId === endpoint.id),
        ...(githubWatcherCount > 0 ? { githubWatcherCount } : {}),
      };
    }));
  }

  private checkCapabilityIdentity(endpoint: PlatformEndpoint, verified: ConnectorVerifyResult) {
    if ((endpoint.externalAppId && endpoint.externalAppId !== verified.externalAppId) ||
        (endpoint.externalActorId && endpoint.externalActorId !== verified.externalActorId)) {
      throw new Error("账号身份发生变化，请添加独立连接，原有会话与授权不能转移。");
    }
  }

  private isPersonalConnector(plugin: ConnectorPlugin) {
    return plugin instanceof ExternalConnectorPluginAdapter && plugin.capabilities.role === "im_chat" &&
      plugin.capabilities.identities.length === 1 && plugin.capabilities.identities[0] === "user_oauth";
  }

  private async checkPersonalAccount(plugin: ConnectorPlugin, ctx: ConnectorPluginContext) {
    if (!this.isPersonalConnector(plugin)) return;
    const { endpoint } = ctx;
    const verified = await plugin.verify(ctx);
    if (!verified.ok) throw new Error("无法确认个人账号，请重新连接。");
    this.checkCapabilityIdentity(endpoint, verified);
    this.assertDispatchCurrent(endpoint, plugin);
  }

  private async checkEndpointChange(input: PlatformEndpointUpsertInput) {
    const previous = input.endpointId && this.store.getEndpoint(input.endpointId);
    if (previous && (previous.externalActorId || previous.externalAppId)) {
      const adapter = this.plugins.get(previous.platform);
      if (adapter instanceof ExternalConnectorPluginAdapter && (adapter.usesCapabilityAccounts || this.isPersonalConnector(adapter))) {
        if (previous.platform !== input.platform || (input.externalAppId && input.externalAppId !== previous.externalAppId)) {
          throw new Error("更换平台或账号时请添加独立连接。");
        }
        if (input.secrets || Object.entries(input.config ?? {}).some(([k,v]) => JSON.stringify(previous.config[k]) !== JSON.stringify(v))) {
          // Never persist candidate credentials before proving they belong to
          // the account holding the existing grants, inbox and cursor.
          const candidate = { ...previous, config: { ...previous.config, ...input.config } };
          const verified = await adapter.verify(await this.buildPluginContext(candidate, input.secrets));
          if (!verified.ok) throw new Error("无法确认新凭据的账号身份，保留原连接。");
          this.checkCapabilityIdentity(previous, verified);
        }
      }
    }
  }

  async upsertEndpoint(input: PlatformEndpointUpsertInput): Promise<PlatformEndpoint> {
    await this.checkEndpointChange(input);
    const existing = input.endpointId && this.store.getEndpoint(input.endpointId);
    if (existing && existing.platform === input.platform && existing.enabled &&
        input.enabled !== false && this.plugins.get(existing.platform)?.accountOnly) {
      // Keep the active credentials and identity together until the candidate verifies.
      await this.verifyAccount(existing, input);
      const updated = this.store.getEndpoint(existing.id);
      if (!updated) throw new Error("原连接已移除。");
      return { ...updated, hasSecret: await this.hasStoredSecrets(updated) };
    }
    // Publish the new configuration only after the host has accepted its credentials.
    const endpointId = await this.persistEndpointSecrets(input);
    const saved = this.store.upsertEndpoint({ ...input, endpointId });
    if (saved.enabled && this.plugins.get(saved.platform)?.accountOnly) {
      this.store.updateEndpointStatus(saved.id, "connecting");
    }
    let refreshed = this.store.getEndpoint(saved.id) ?? saved;
    if (refreshed.enabled) {
      if (this.plugins.get(refreshed.platform)?.accountOnly) await this.verifyAccount(refreshed);
      else if (!refreshed.externalActorId) await this.restartEndpoint(refreshed.id);
      else void this.restartEndpoint(refreshed.id);
    } else {
      this.stopEndpoint(refreshed.id);
      await this.webhooks.revoke(refreshed.id).catch(() => {});
      this.setEndpointStatus(refreshed.id, "disabled");
    }
    refreshed = this.store.getEndpoint(saved.id) ?? refreshed;
    const hasSecret = await this.hasStoredSecrets(refreshed);
    return { ...refreshed, hasSecret };
  }

  async toggleEndpoint(endpointId: string, enabled: boolean): Promise<PlatformEndpoint> {
    const updated = this.store.setEndpointEnabled(endpointId, enabled);
    if (enabled) {
      if (this.plugins.get(updated.platform)?.accountOnly) await this.verifyAccount(updated);
      else void this.restartEndpoint(updated.id);
    } else {
      this.stopEndpoint(updated.id);
      await this.webhooks.revoke(updated.id).catch(() => {});
      this.setEndpointStatus(updated.id, "disabled");
    }
    const refreshed = this.store.getEndpoint(endpointId) ?? updated;
    return {
      ...refreshed,
      hasSecret: await this.hasStoredSecrets(refreshed),
    };
  }

  async deleteEndpoint(endpointId: string): Promise<{ ok: boolean }> {
    const existing = this.store.getEndpoint(endpointId);
    if (!existing) return { ok: true };
    await this.webhooks.revoke(existing.id);
    this.stopEndpoint(existing.id);
    const { deletedEndpointId, credentialKey } = this.store.deleteEndpoint(existing.id);
    if (deletedEndpointId && credentialKey) {
      await this.deleteSecrets(credentialKey);
    }
    return { ok: true };
  }

  private async verifyAccount(endpoint: PlatformEndpoint, input?: PlatformEndpointUpsertInput) {
    if (this.verifyingAccounts.has(endpoint.id)) {
      if (input) throw new Error("该账号正在验证，请稍后重试。");
      return { ok: false, eventsIngested: 0, message: "该账号正在验证。" };
    }
    if (!endpoint.enabled) throw new Error("该账号已停用。");
    this.verifyingAccounts.add(endpoint.id);
    this.store.updateEndpointStatus(endpoint.id, "connecting");
    try {
      const plugin = this.getPlugin(endpoint.platform);
      const candidate = input ? {
        ...endpoint, config: { ...endpoint.config, ...input.config },
        externalAppId: input.externalAppId ?? endpoint.externalAppId,
      } : endpoint;
      const credentials: ConnectorSecretPayload = { ...input?.secrets };
      const config: PlatformEndpoint["config"] = {};
      const verified = await plugin.verify({
        ...await this.buildPluginContext(candidate, input?.secrets), fetchImpl: this.deps.fetchImpl,
        saveSecrets: async patch => { Object.assign(credentials, patch); },
        patchEndpointConfig: patch => { Object.assign(config, patch); },
      });
      const checkCurrent = () => {
        const current = this.store.getEndpoint(endpoint.id);
        if (this.closed || this.plugins.get(endpoint.platform) !== plugin || !current?.enabled ||
            current.status !== "connecting" || current.credentialKey !== endpoint.credentialKey ||
            connectorPrincipal(current) !== connectorPrincipal(endpoint)) throw new Error("原连接已失效。");
      };
      checkCurrent();
      if (verified.ok) {
        if (Object.keys(credentials).length) {
          await this.saveSecrets(endpoint.credentialKey, credentials);
          checkCurrent();
        }
        if (input) this.store.upsertEndpoint(input);
        if (Object.keys(config).length) this.store.patchEndpointConfig(endpoint.id, config);
        this.store.updateEndpointIdentity(endpoint.id, {
          ...(verified.externalActorId ? { externalActorId: verified.externalActorId } : {}),
          ...(verified.externalActorName ? { externalActorName: verified.externalActorName } : {}),
        });
      }
      this.setEndpointStatus(endpoint.id, verified.ok ? "connected" : "error", verified.ok ? undefined : verified.message);
      return {ok:verified.ok, eventsIngested:0, message:verified.message};
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!this.closed && this.store.getEndpoint(endpoint.id)?.enabled) this.setEndpointStatus(endpoint.id, "error",message);
      return {ok:false,eventsIngested:0,message};
    } finally {
      this.verifyingAccounts.delete(endpoint.id);
    }
  }

  async syncEndpointNow(endpointId: string): Promise<{ ok: boolean; eventsIngested: number; chatsSynced?: number; message: string }> {
    const endpoint = this.store.getEndpoint(endpointId);
    if (!endpoint) throw new Error("未找到对应的平台连接。");
    const plugin = this.getPlugin(endpoint.platform);
    if (plugin.accountOnly) return this.verifyAccount(endpoint);
    if (plugin.poll) {
      const count = await this.pollEndpointOnce(endpoint.id);
      return { ok: true, eventsIngested: count, message: `已同步拉取 ${count} 条新动态` };
    }
    let chatsSynced = 0;
    if (plugin.listChats) {
      const res = await this.syncJoinedChats(endpoint.id);
      chatsSynced = res.discoveredCount;
    }
    if (endpoint.enabled) {
      await this.restartEndpoint(endpoint.id);
    }
    return {
      ok: true,
      eventsIngested: 0,
      ...(plugin.listChats ? { chatsSynced } : {}),
      message: plugin.listChats && chatsSynced > 0
        ? `已同步 ${chatsSynced} 个群聊并触发长连接重连`
        : "已触发长连接重连",
    };
  }

  async upsertPartnerConnector(input: PartnerConnectorUpsertInput): Promise<PartnerConnectorRecord> {
    const binding = input.bindingId ? this.store.getBinding(input.bindingId) : undefined;
    if (input.bindingId && (!binding || (input.endpointId && binding.endpointId !== input.endpointId))) {
      throw new Error("连接绑定失效，请重新选择账号。");
    }
    await this.checkEndpointChange({...input, endpointId:input.endpointId ?? binding?.endpointId});
    const { requestedEndpointId } = this.store.validateBindingTarget(input);
    const endpointId = await this.persistEndpointSecrets({ ...input, endpointId: requestedEndpointId });
    const saved = this.store.upsertPartnerConnector({ ...input, endpointId });
    if (saved.endpoint.enabled && this.plugins.get(saved.endpoint.platform)?.accountOnly) {
      this.store.updateEndpointStatus(saved.endpoint.id, "connecting");
    }
    const refreshed = this.store.getEndpoint(saved.endpoint.id) ?? saved.endpoint;
    const hasSecret = await this.hasStoredSecrets(refreshed);
    if (refreshed.enabled) {
      // Resolve first-use identity before callers can request an approval.
      if (!refreshed.externalActorId) await this.restartEndpoint(refreshed.id);
      else void this.restartEndpoint(refreshed.id);
    } else {
      this.stopEndpoint(refreshed.id);
    }
    return {
      ...saved,
      endpoint: { ...refreshed, hasSecret },
    };
  }

  async refreshEndpointAfterBlindSecretSave(endpointId: string): Promise<void> {
    const endpoint = this.store.getEndpoint(endpointId);
    if (!endpoint) return;
    if (endpoint.enabled && this.plugins.get(endpoint.platform)?.accountOnly) this.store.updateEndpointStatus(endpointId, "connecting");
    this.memorySecrets.delete(endpoint.credentialKey);
    const hasSecret = await this.hasStoredSecrets(endpoint);
    if (endpoint.enabled && hasSecret) {
      void this.restartEndpoint(endpoint.id);
    }
  }

  async toggleBinding(bindingId: string, enabled: boolean): Promise<PartnerConnectorRecord> {
    const record = this.store.setBindingEnabled(bindingId, enabled);
    if (enabled && record.endpoint.enabled && !this.running.has(record.endpoint.id)) {
      void this.restartEndpoint(record.endpoint.id);
    }
    return {
      ...record,
      endpoint: {
        ...record.endpoint,
        hasSecret: await this.hasStoredSecrets(record.endpoint),
      },
    };
  }

  async deleteBinding(bindingId: string): Promise<{ ok: boolean }> {
    const binding = this.store.getBinding(bindingId);
    if (!binding) return { ok: true };
    // Unbind partner without deleting the software-level endpoint or keychain secrets
    this.store.deleteBinding(bindingId);
    return { ok: true };
  }

  private async prepareConnectorTest(params: ConnectorTestParams) {
    let endpoint: PlatformEndpoint | undefined;
    if (params.bindingId) {
      const b = this.store.getBinding(params.bindingId);
      if (b) endpoint = this.store.getEndpoint(b.endpointId);
    } else if (params.endpointId) {
      endpoint = this.store.getEndpoint(params.endpointId);
    }
    if (((params.bindingId || params.endpointId) && !endpoint) ||
        (params.endpointId && endpoint?.id !== params.endpointId) ||
        (endpoint && params.platform && params.platform !== endpoint.platform)) throw new Error("测试连接与所选账号不匹配。");
    const platform = endpoint?.platform ?? params.platform;
    if (!platform) throw new Error("请指定要测试的平台类型。");
    const ephemeralEndpoint: PlatformEndpoint = endpoint
      ? {
        ...endpoint,
        ...(params.externalAppId ? { externalAppId: params.externalAppId } : {}),
        config: { ...endpoint.config, ...(params.config ?? {}) },
      }
      : {
        id: "ep:test",
        platform,
        identityKind: this.getPlatformMeta(platform)?.identities?.[0] ?? "bot",
        label: "测试连接",
        enabled: true,
        credentialKey: "connector:ep:test",
        ...(params.externalAppId ? { externalAppId: params.externalAppId } : {}),
        config: params.config ?? {},
        status: "idle",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
    const plugin = this.getPlugin(platform);
    if (plugin.verifySendsMessage && endpoint &&
        (!endpoint.enabled || (params.bindingId && !this.store.getBinding(params.bindingId)?.enabled))) {
      throw new Error("该连接已停用，请启用后再试发。");
    }
    const ctx = await this.buildPluginContext(ephemeralEndpoint, params.secrets);
    let preview;
    if (plugin.verifySendsMessage) {
      if (endpoint) this.assertDispatchCurrent(endpoint, plugin);
      const { target, summary } = plugin.previewVerification?.(ctx) ?? { target: ephemeralEndpoint.label, summary: "连接测试消息" };
      // Compare an opaque digest internally, never include raw URLs or credentials in prompts.
      const verificationKey = createHash("sha256").update(JSON.stringify([
        connectorPrincipal(ephemeralEndpoint), endpoint?.updatedAt, ephemeralEndpoint.config, ctx.secrets, target, summary,
      ])).digest("hex");
      preview = { target, summary, verificationKey };
    }
    return { ctx, endpoint, plugin, preview };
  }

  async previewConnectorTest(params: ConnectorTestParams) {
    const { preview } = await this.prepareConnectorTest(params);
    if (!preview) throw new Error("连接测试能力已变更。");
    return preview;
  }

  async testConnector(params: ConnectorTestParams): Promise<ConnectorVerifyResult> {
    const { ctx, endpoint, plugin, preview } = await this.prepareConnectorTest(params);
    if (params.verificationKey && params.verificationKey !== preview?.verificationKey) {
      throw new Error("连接测试目标已变更，请重新确认试发。");
    }
    if (endpoint && plugin.verifySendsMessage) {
      this.assertDispatchCurrent(endpoint, plugin);
      if (params.bindingId && !this.store.getBinding(params.bindingId)?.enabled) throw new Error("绑定已停用。");
    }
    const result = await plugin.verify(ctx);
    if (result.ok && endpoint && !params.config && !params.secrets && !params.externalAppId &&
        this.store.getEndpoint(endpoint.id)?.updatedAt === endpoint.updatedAt) {
      if (plugin instanceof ExternalConnectorPluginAdapter && (plugin.usesCapabilityAccounts || this.isPersonalConnector(plugin))) {
        try { this.checkCapabilityIdentity(endpoint, result); }
        catch (err) {
          if (!params.secrets && !params.config && !params.externalAppId) await this.toggleEndpoint(endpoint.id, false);
          return { ok: false, message: (err as Error).message };
        }
      }
      this.store.updateEndpointIdentity(endpoint.id, {
        ...(result.externalAppId ? { externalAppId: result.externalAppId } : {}),
        ...(result.externalActorId ? { externalActorId: result.externalActorId } : {}),
        ...(result.externalActorName ? { externalActorName: result.externalActorName } : {}),
      });
    }
    return result;
  }

  startAllEnabled() {
    if (this.closed) return;
    const endpoints = this.store.listEndpoints();
    for (const ep of endpoints) {
      if (ep.enabled) {
        void this.startEndpoint(ep.id);
      }
    }
  }

  async onSystemWake() {
    if (this.closed) return;
    const endpoints = this.store.listEndpoints();
    for (const ep of endpoints) {
      if (!ep.enabled) continue;
      await this.restartEndpoint(ep.id);
    }
  }

  async syncNow(bindingId: string): Promise<{ ok: boolean; eventsIngested: number; chatsSynced?: number; message: string }> {
    const binding = this.store.getBinding(bindingId);
    if (!binding) {
      // Allow passing an endpointId directly for software-level sync
      const ep = this.store.getEndpoint(bindingId);
      if (ep) return this.syncEndpointNow(ep.id);
      throw new Error(`未找到连接绑定：${bindingId}`);
    }
    return this.syncEndpointNow(binding.endpointId);
  }

  /**
   * Registers a chat discovered via real-time membership events (e.g. Feishu
   * `im.chat.member.bot.added_v1` / `im.chat.updated_v1`) or via `plugin.listChats`
   * without waiting for the first message or triggering any partner turn.
   */
  async registerDiscoveredChat(endpointId: string, chat: DiscoveredExternalChat): Promise<number> {
    if (this.closed) return 0;
    const chatId = chat.externalChatId?.trim();
    if (!chatId) return 0;
    const endpoint = this.store.getEndpoint(endpointId);
    if (!endpoint?.enabled || !this.store.matchesChatOrigin(endpoint)) return 0;
    const bindings = this.store.listBindingsForEndpoint(endpointId).filter((b) => b.enabled);
    if (!bindings.length) return 0;

    const platLabel = platformDisplayName(endpoint.platform);
    const rawName = chat.title?.trim();
    const formattedFromEvent = rawName
      ? (rawName.startsWith(`[${platLabel}]`) ? rawName : `[${platLabel}] ${rawName}`)
      : undefined;

    let changedCount = 0;
    for (const binding of bindings) {
      if (chat.sourceKind === "group") {
        if (binding.scope.groupPolicy === "disabled") continue;
        if (
          binding.scope.groupPolicy === "allowlist"
          && !(binding.scope.allowChatIds ?? []).includes(chatId)
        ) {
          continue;
        }
      }

      const channelId = stableChannelId(endpoint.platform, endpoint.id, chatId, "");
      const existingLink = this.store.findChannelLinkByExternal(endpoint.id, chatId, "")
        ?? this.store.findChannelLinkByChannelId(channelId);
      const existingTitle = existingLink?.externalTitle?.trim();
      const title = formattedFromEvent
        || (existingTitle && !this.isPlaceholderExternalTitle(existingTitle) ? existingTitle : undefined)
        || `[${platLabel}] 群聊 ${chatId.slice(0, 12)}`;

      const orgId = this.deps.getAgentOrgId(binding.agentId);
      this.deps.ensureChannelRecord({
        id: channelId,
        orgId,
        title,
        description: `${platLabel} 外部独立对话 (${endpoint.label})`,
        primaryAgentId: binding.agentId,
      });

      const mergedMetadata: Record<string, unknown> = {
        ...(existingLink?.metadata ?? {}),
        ...(chat.metadata ?? {}),
      };
      // Discovery proves membership only. A provider calling a DM "owner_dm"
      // does not authorize its participant to approve operations.
      const discoveredKind = chat.sourceKind === "owner_dm" ? "peer_dm" : chat.sourceKind;
      const trustScope: ConnectorTrustScope = existingLink?.trustScope ??
        (discoveredKind === "group" ? "trusted_external" : "untrusted_external");
      const lastMessageAt = existingLink?.lastMessageAt ?? Date.now();

      this.store.upsertChannelLink({
        channelId,
        agentId: binding.agentId,
        endpointId: endpoint.id,
        platform: endpoint.platform,
        externalChatId: chatId,
        sourceKind: existingLink?.sourceKind ?? discoveredKind,
        trustScope,
        externalTitle: title,
        metadata: mergedMetadata,
        lastMessageAt,
      });

      if (!existingLink || existingLink.externalTitle !== title) {
        changedCount += 1;
        this.deps.onNotifyUser?.({
          kind: "connector_status",
          endpointId: endpoint.id,
          platform: endpoint.platform,
          agentId: binding.agentId,
          channelId,
          title,
          body: "",
        });
      }
    }
    return changedCount;
  }

  /**
   * Pulls the full list of groups the bot currently belongs to (for platforms exposing
   * `plugin.listChats`, e.g. Feishu `/open-apis/im/v1/chats`) and registers any missing
   * or renamed groups immediately.
   */
  async syncJoinedChats(endpointId: string): Promise<{ discoveredCount: number; changedCount: number }> {
    if (this.closed) return { discoveredCount: 0, changedCount: 0 };
    const endpoint = this.store.getEndpoint(endpointId);
    if (!endpoint?.enabled) return { discoveredCount: 0, changedCount: 0 };
    const plugin = this.plugins.get(endpoint.platform);
    if (!plugin?.listChats) return { discoveredCount: 0, changedCount: 0 };
    const hasEnabled = this.store.listBindingsForEndpoint(endpointId).some((b) => b.enabled);
    if (!hasEnabled) return { discoveredCount: 0, changedCount: 0 };

    try {
      const ctx = await this.buildPluginContext(endpoint);
      await this.checkPersonalAccount(plugin, ctx);
      this.assertDispatchCurrent(endpoint, plugin);
      const chats = await plugin.listChats(ctx);
      this.assertDispatchCurrent(endpoint, plugin);
      let changedCount = 0;
      for (const chat of chats) {
        if (this.closed) break;
        changedCount += await this.registerDiscoveredChat(endpointId, chat);
      }
      return { discoveredCount: chats.length, changedCount };
    } catch {
      return { discoveredCount: 0, changedCount: 0 };
    }
  }

  async syncChatsForTarget(params: {
    agentId?: string;
    bindingId?: string;
    endpointId?: string;
  }): Promise<{ discoveredCount: number; changedCount: number }> {
    const endpointIds = new Set<string>();
    if (params.endpointId?.trim()) {
      endpointIds.add(params.endpointId.trim());
    } else if (params.bindingId?.trim()) {
      const b = this.store.getBinding(params.bindingId.trim());
      if (b?.enabled) endpointIds.add(b.endpointId);
    } else if (params.agentId?.trim()) {
      for (const b of this.store.listBindingsForAgent(params.agentId.trim())) {
        if (b.enabled) endpointIds.add(b.endpointId);
      }
    } else {
      for (const ep of this.store.listEndpoints()) {
        if (this.store.listBindingsForEndpoint(ep.id).some((b) => b.enabled)) {
          endpointIds.add(ep.id);
        }
      }
    }

    let discoveredCount = 0;
    let changedCount = 0;
    for (const epId of endpointIds) {
      const res = await this.syncJoinedChats(epId);
      discoveredCount += res.discoveredCount;
      changedCount += res.changedCount;
    }
    return { discoveredCount, changedCount };
  }

  async restartEndpoint(endpointId: string) {
    this.stopEndpoint(endpointId);
    await this.startEndpoint(endpointId);
  }

  stopEndpoint(endpointId: string) {
    const running = this.running.get(endpointId);
    if (running) {
      this.running.delete(endpointId);
      if (running.timer) clearTimeout(running.timer);
      running.abort.abort();
    }
    const endpoint = this.store.getEndpoint(endpointId);
    const plugin = endpoint ? this.plugins.get(endpoint.platform) : undefined;
    if (plugin?.stopEndpointRuntime) {
      void Promise.resolve(plugin.stopEndpointRuntime(endpointId)).catch(() => {});
    }
  }

  close() {
    this.closed = true;
    clearInterval(this.removalTimer);
    for (const timer of this.pendingApprovalTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingApprovalTimers.clear();
    for (const timer of this.pendingHandoffTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingHandoffTimers.clear();
    for (const id of [...this.running.keys()]) {
      this.stopEndpoint(id);
    }
    for (const plugin of this.plugins.values()) {
      if (plugin.dispose) {
        void Promise.resolve(plugin.dispose()).catch(() => {});
      }
    }
  }

  async startEndpoint(endpointId: string) {
    if (this.closed || this.running.has(endpointId)) return;
    const endpoint = this.store.getEndpoint(endpointId);
    if (!endpoint) return;
    if (!endpoint.enabled) {
      this.setEndpointStatus(endpointId, "disabled");
      return;
    }
    if (this.plugins.get(endpoint.platform)?.accountOnly) {
      await this.verifyAccount(endpoint);
      return;
    }

    const plugin = this.plugins.get(endpoint.platform);
    if (!plugin) {
      this.setEndpointStatus(
        endpointId,
        "error",
        isExternalConnectorPlatform(endpoint.platform)
          ? `未安装或已停用连接器扩展（${endpoint.platform}），请在「外部连接」中重新启用或导入。`
          : !isBuiltinConnectorPlatform(endpoint.platform)
            ? `「${endpoint.platform}」缺少对应连接器，请在模板广场安装相应的 .kplugin 插件后重新配置。`
            : `不支持的连接平台：${endpoint.platform}`,
      );
      return;
    }
    const abort = new AbortController();
    const state: RunningEndpoint = { endpointId, abort };
    this.running.set(endpointId, state);

    // Ensure bot identity is resolved once (crucial for self-echo & peer-bot LoopGuard!)
    const capabilityAdapter = plugin instanceof ExternalConnectorPluginAdapter && (plugin.usesCapabilityAccounts || this.isPersonalConnector(plugin));
    if (!plugin.verifySendsMessage && (!endpoint.externalActorId || capabilityAdapter)) {
      try {
        const ctx = await this.buildPluginContext(endpoint);
        const verified = await plugin.verify(ctx);
        if (this.closed || state.abort.signal.aborted || this.running.get(endpointId) !== state) return;
        if (verified.ok) {
          if (capabilityAdapter) {
            try { this.checkCapabilityIdentity(endpoint, verified); }
            catch {
              await this.toggleEndpoint(endpoint.id, false);
              return;
            }
          }
          this.store.updateEndpointIdentity(endpoint.id, {
            ...(verified.externalAppId ? { externalAppId: verified.externalAppId } : {}),
            ...(verified.externalActorId ? { externalActorId: verified.externalActorId } : {}),
            ...(verified.externalActorName ? { externalActorName: verified.externalActorName } : {}),
          });
        }
      } catch {
        // Non-fatal: startStream/poll loop will report detailed connection error
      }
    }

    if (this.closed || state.abort.signal.aborted || this.running.get(endpointId) !== state) return;
    if (plugin.startStream) {
      void this.runStreamLoop(endpointId, plugin, state);
    }
    if (plugin.poll) {
      void this.runPollLoop(endpointId, state);
    }
    if (plugin.listChats) {
      void this.syncJoinedChats(endpointId).then(() => {
        if (plugin.getChatTitle && !this.closed) {
          void this.backfillPlaceholderGroupTitles(endpointId);
        }
      });
    } else if (plugin.getChatTitle) {
      void this.backfillPlaceholderGroupTitles(endpointId);
    }
  }

  /**
   * Proactively resolves real group names for pre-existing placeholder links
   * (e.g. `[飞书] 群聊 oc_09354df36`) when an endpoint connects on startup so
   * users see actual group names without waiting for the next inbound message.
   */
  async backfillPlaceholderGroupTitles(endpointId: string): Promise<number> {
    if (this.closed) return 0;
    const endpoint = this.store.getEndpoint(endpointId);
    if (!endpoint) return 0;
    const links = this.store.listChannelLinksForEndpoint(endpointId);
    const platLabel = platformDisplayName(endpoint.platform);
    let updatedCount = 0;
    for (const link of links) {
      if (this.closed) break;
      if (link.sourceKind !== "group") continue;
      if (!this.isPlaceholderExternalTitle(link.externalTitle)) continue;
      const resolved = await this.resolveGroupTitle(endpoint, link.externalChatId, link.externalTitle);
      if (!resolved || this.isPlaceholderExternalTitle(resolved) || resolved === link.externalTitle) {
        continue;
      }
      const orgId = this.deps.getAgentOrgId(link.agentId);
      this.deps.ensureChannelRecord({
        id: link.channelId,
        orgId,
        title: resolved,
        description: `${platLabel} 外部独立对话 (${endpoint.label})`,
        primaryAgentId: link.agentId,
      });
      this.store.upsertChannelLink({
        channelId: link.channelId,
        agentId: link.agentId,
        endpointId: link.endpointId,
        platform: link.platform,
        externalChatId: link.externalChatId,
        ...(link.externalThreadId ? { externalThreadId: link.externalThreadId } : {}),
        sourceKind: link.sourceKind,
        trustScope: link.trustScope,
        externalTitle: resolved,
        metadata: link.metadata,
        lastMessageAt: link.lastMessageAt,
      });
      this.deps.onNotifyUser?.({
        kind: "connector_status",
        endpointId: endpoint.id,
        platform: endpoint.platform,
        agentId: link.agentId,
        channelId: link.channelId,
        title: resolved,
        body: "",
      });
      updatedCount += 1;
    }
    return updatedCount;
  }

  private isPlaceholderExternalTitle(title?: string | null): boolean {
    const trimmed = (title ?? "").trim();
    if (!trimmed) return true;
    return /^(?:\[[^\]]+\]\s*)?(?:群聊\s+(?:oc_|chat_)?[a-zA-Z0-9_-]{4,}|(?:ou_|on_|oc_)[a-zA-Z0-9_-]{4,})$/i.test(trimmed);
  }

  private async runStreamLoop(endpointId: string, plugin: ConnectorPlugin, state: RunningEndpoint) {
    let attempt = 0;
    while (!this.closed && !state.abort.signal.aborted && this.running.get(endpointId) === state) {
      const endpoint = this.store.getEndpoint(endpointId);
      if (!endpoint) break;
      let periodicSyncTimer: NodeJS.Timeout | undefined;
      try {
        if (attempt > 0 && plugin.listChats) {
          // Catch up on any groups the bot joined while disconnected or sleeping
          void this.syncJoinedChats(endpointId);
        }
        if (plugin.listChats) {
          periodicSyncTimer = setInterval(() => {
            if (!this.closed && !state.abort.signal.aborted) {
              void this.syncJoinedChats(endpointId);
            }
          }, 90_000);
          periodicSyncTimer.unref?.();
        }
        const ctx = await this.buildPluginContext(endpoint, undefined, state.abort.signal);
        await this.checkPersonalAccount(plugin, ctx);
        if (state.abort.signal.aborted) break;
        await plugin.startStream!(ctx, async (event) => {
          if (this.closed || state.abort.signal.aborted || this.running.get(endpointId) !== state ||
              this.plugins.get(endpoint.platform) !== plugin || event.endpointId !== endpointId ||
              event.platform !== endpoint.platform) return;
          const current = this.store.getEndpoint(endpointId);
          if (!current?.enabled || this.outboundPrincipal(current) !== this.outboundPrincipal(endpoint)) return;
          await this.handleInboundEvent(event);
        }, state.abort.signal);
        attempt = 0;
      } catch (err) {
        if (state.abort.signal.aborted || this.closed) break;
        const msg = err instanceof Error ? err.message : String(err);
        attempt += 1;
        this.setEndpointStatus(endpointId, attempt > 3 ? "error" : "reconnecting", msg);
      } finally {
        if (periodicSyncTimer) {
          clearInterval(periodicSyncTimer);
        }
      }
      if (state.abort.signal.aborted || this.closed) break;
      const delayMs = Math.min(60_000, 1_500 * Math.pow(2, Math.min(attempt, 5)));
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          state.abort.signal.removeEventListener("abort", onAbort);
          resolve();
        }, delayMs);
        state.timer = timer;
        state.abort.signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  private async runPollLoop(endpointId: string, state: RunningEndpoint) {
    while (!this.closed && !state.abort.signal.aborted && this.running.get(endpointId) === state) {
      try {
        await this.pollEndpointOnce(endpointId, state.abort.signal);
        this.setEndpointStatus(endpointId, "connected");
      } catch (err) {
        if (state.abort.signal.aborted || this.closed) break;
        const msg = err instanceof Error ? err.message : String(err);
        this.setEndpointStatus(endpointId, "error", msg);
      }
      if (state.abort.signal.aborted || this.closed) break;
      const bindings = this.store.listBindingsForEndpoint(endpointId).filter((b) => b.enabled);
      const minSec = bindings.reduce(
        (acc, b) => Math.min(acc, b.scope.pollIntervalSec ?? 120),
        120,
      );
      const delayMs = Math.max(15_000, minSec * 1000);
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          state.abort.signal.removeEventListener("abort", onAbort);
          resolve();
        }, delayMs);
        state.timer = timer;
        state.abort.signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  async pollEndpointOnce(endpointId: string, signal?: AbortSignal): Promise<number> {
    // Manual refresh and scheduled polls must never race to overwrite the same cursor.
    const busy = this.polling.get(endpointId);
    if (busy && !busy.signal?.aborted) return busy.result;
    const result = this.receiveEndpointBatch(endpointId, signal);
    this.polling.set(endpointId, { result, signal });
    try {
      return await result;
    } finally {
      if (this.polling.get(endpointId)?.result === result) this.polling.delete(endpointId);
    }
  }

  private async receiveEndpointBatch(endpointId: string, signal?: AbortSignal): Promise<number> {
    const endpoint = this.store.getEndpoint(endpointId);
    if (this.closed || !endpoint?.enabled || signal?.aborted) return 0;
    const plugin = this.getPlugin(endpoint.platform);
    if (!plugin.poll) return 0;
    let lease: { valid(): boolean; failed: boolean } | undefined;
    const active = () => {
      if (this.closed || signal?.aborted || this.plugins.get(endpoint.platform) !== plugin) return false;
      const latest = this.store.getEndpoint(endpointId);
      return Boolean(latest?.enabled && latest.platform === endpoint.platform &&
        latest.externalAppId === endpoint.externalAppId && latest.externalActorId === endpoint.externalActorId &&
        (!plugin.subscriptionIdentity || JSON.stringify(latest.config) === JSON.stringify(endpoint.config)));
    };
    const inbox = this.store.inbox;
    let ingested = 0;
    let failed = false;
    const drain = async () => {
      for (const row of inbox.pending(endpointId)) {
        if (!active() || (lease && !lease.valid())) break;
        try {
          const { _principal, _delivery, ...event } = JSON.parse(row.payload) as NormalizedInboundEvent & {
            _principal?: string; _delivery?: DeliveryCheckpoint;
          };
          if (event.endpointId !== endpointId || event.platform !== endpoint.platform ||
              (_principal !== undefined && _principal !== connectorPrincipal(endpoint))) {
            throw new Error("收件箱账号已变更。");
          }
          // Delivery may have succeeded remotely. Never resend on an unknown result.
          if (_delivery?.stage === "sending") throw new Error("请先核对原消息的发送结果。");
          if (_delivery) {
            const binding = this.store.getBinding(_delivery.bindingId);
            if (!binding?.enabled || binding.endpointId !== endpointId ||
                this.bindingScope(endpoint, binding) !== _delivery.scope) {
              throw new Error("重试所用绑定已变更。");
            }
          }
          if (!inbox.isCurrent(event)) {
            inbox.complete(endpointId, row.event_id);
            continue;
          }
          const processed = await this.handleInboundEvent(event, {
            alreadyObserved: Boolean(row.observed),
            delivery: _delivery,
            checkpoint: value => inbox.checkpoint(endpointId, row.event_id, value),
            flowDelivery: inbox.flowDelivery(endpointId, row.event_id),
            observed: () => inbox.observe(endpointId, row.event_id),
          });
          if (processed) ingested++;
          inbox.complete(endpointId, row.event_id);
        } catch {
          if (!active()) break;
          failed = true;
          inbox.retry(endpointId, row.event_id, row.attempts);
        }
      }
    };
    // A second device must not bypass a cloud lease conflict via a local
    // fallback poll. Unsubscribed connectors make no cloud requests.
    const ctx = await this.buildPluginContext(endpoint);
    if (!active()) return ingested;
    if (inbox.webhook(endpointId)) {
      const slug = plugin.subscriptionSlug ?? plugin.platform.split(":")[1];
      lease = await this.webhooks.receive(endpoint, active, async (source, id) => {
        if (!plugin.readWebhookEvent || !plugin.supportsWebhook?.(slug, source)) throw new Error("插件已停用事件源。");
        return plugin.readWebhookEvent(ctx, source, id, () => {
          if (active()) this.deps.onCapabilityResourceUnavailable?.(endpointId, id);
        });
      }, plugin.subscriptionIdentity?.(endpoint));
    }
    // Recover committed events even if the next platform poll will fail.
    await drain();
    if (!active() || (lease && !lease.valid())) return ingested;
    const cursors = new Map<string, string>();
    await this.checkPersonalAccount(plugin, ctx);
    if (!active()) return ingested;
    let warning = "";
    const events = await plugin.poll({
      ...ctx,
      onPollWarning: (detail) => { warning = detail; },
      getCursor: (key) => cursors.get(key) ?? ctx.getCursor(key),
      setCursor: (key, value) => { cursors.set(key, value); },
    }, signal ?? new AbortController().signal);
    if (!active() || (lease && !lease.valid())) return ingested;
    inbox.accept(endpoint, events, () => {
      for (const [key, value] of cursors) ctx.setCursor(key, value);
    });
    await drain();
    if (lease?.failed) throw new Error("部分订阅事件未能回读，稍后将重试。");
    if (failed) throw new Error("部分动态处理失败，已保存并安排重试。");
    if (warning) throw new Error(`部分动态同步未完成，已保存成功部分。${warning}`);
    return ingested;
  }

  private resolveIsOwnerForEndpoint(
    endpoint: PlatformEndpoint,
    event: Pick<NormalizedInboundEvent, "senderOpenId" | "senderCanonicalId" | "senderUserId">,
    binding?: PartnerBinding,
  ): boolean {
    const ownerCanonical = new Set([
      ...(endpoint.config.ownerCanonicalIds ?? []),
      ...(binding?.scope.ownerCanonicalIds ?? []),
    ]);
    const ownerOpens = new Set(endpoint.config.ownerOpenIds ?? []);
    if (event.senderCanonicalId && ownerCanonical.has(event.senderCanonicalId)) return true;
    if (event.senderUserId && ownerCanonical.has(event.senderUserId)) return true;
    if (event.senderOpenId && (ownerOpens.has(event.senderOpenId) || ownerCanonical.has(event.senderOpenId))) return true;
    // A historical alias is descriptive data, never an authorization grant.
    return false;
  }

  private resolveIsOwner(endpoint: PlatformEndpoint, binding: PartnerBinding, event: NormalizedInboundEvent): boolean {
    return this.resolveIsOwnerForEndpoint(endpoint, event, binding);
  }

  resolveOwnerDmForEndpoint(
    endpoint: PlatformEndpoint,
    links?: ExternalChannelLink[],
    preferredAgentId?: string,
  ): OwnerDmDestination | undefined {
    if (!this.store.matchesChatOrigin(endpoint)) return undefined;
    const sender = endpoint.config.ownerDmSender;
    if (sender && typeof sender === "object") {
      const binding = this.store.listBindingsForEndpoint(endpoint.id)
        .find(b => b.enabled && (!preferredAgentId || b.agentId === preferredAgentId));
      if (!this.resolveIsOwnerForEndpoint(endpoint, sender, binding) ||
          !("externalChatId" in sender) || sender.externalChatId !== endpoint.config.ownerDmChatId) return undefined;
    }
    const endpointLinks = links ?? this.store.listChannelLinksForEndpoint(endpoint.id);
    const eligible = endpointLinks.filter(link => !sender || link.externalChatId === endpoint.config.ownerDmChatId);
    const ownerLink = (preferredAgentId
      ? eligible.find((l) => l.sourceKind === "owner_dm" && l.agentId === preferredAgentId)
      : undefined)
      ?? eligible.find((l) => l.sourceKind === "owner_dm");
    if (ownerLink) {
      return {
        endpointId: endpoint.id,
        externalChatId: ownerLink.externalChatId,
        ...(ownerLink.externalThreadId ? { externalThreadId: ownerLink.externalThreadId } : {}),
        externalTitle: ownerLink.externalTitle,
        metadata: ownerLink.metadata,
      };
    }
    const configChatId = endpoint.config.ownerDmChatId?.trim();
    if (configChatId) {
      return {
        endpointId: endpoint.id,
        externalChatId: configChatId,
        externalTitle: endpoint.config.ownerDmTitle?.trim() || `[${platformDisplayName(endpoint.platform)}] 我的单聊`,
        metadata: endpoint.config.ownerDmReplyContext,
      };
    }
    return undefined;
  }

  private persistEndpointOwnerDm(
    endpoint: PlatformEndpoint,
    event: NormalizedInboundEvent,
  ): { isFirstDiscovery: boolean; endpoint: PlatformEndpoint } {
    const hadOwnerDm = Boolean(endpoint.config.ownerDmChatId?.trim())
      || this.store.listChannelLinksForEndpoint(endpoint.id).some((l) => l.sourceKind === "owner_dm");
    const platLabel = platformDisplayName(endpoint.platform);
    const title = event.externalTitle?.trim()
      || endpoint.config.ownerDmTitle?.trim()
      || `[${platLabel}] 我的单聊`;
    this.store.rememberChatOrigin(endpoint);
    const previous = endpoint.config.ownerDmChatId === event.externalChatId ? endpoint.config.ownerDmReplyContext : undefined;
    const updated = this.store.patchEndpointConfig(endpoint.id, {
      ownerDmChatId: event.externalChatId,
      ownerDmTitle: title,
      ownerDmSender: {
        externalChatId: event.externalChatId,
        senderOpenId: event.senderOpenId,
        senderCanonicalId: event.senderCanonicalId,
        senderUserId: event.senderUserId,
      },
      ownerDmReplyContext: event.replyContext ? { ...previous, ...event.replyContext } : previous,
    }) ?? endpoint;
    return { isFirstDiscovery: !hadOwnerDm, endpoint: updated };
  }

  private resolveTrustScope(
    sourceKind: ConnectorSourceKind,
    isOwner: boolean,
    binding: PartnerBinding,
    event: NormalizedInboundEvent,
  ): ConnectorTrustScope {
    // Group chats are shared multi-party spaces: always enforce non-owner isolation
    // even when the triggering message comes from the workspace owner.
    if (sourceKind === "group") return "trusted_external";
    if (sourceKind === "owner_dm") return "owner";
    if (sourceKind === "forum_thread" || sourceKind === "feed") return "untrusted_external";
    if (sourceKind === "peer_dm") {
      if (isOwner) return "owner";
      const allowed = new Set([
        ...(binding.scope.allowSenderIds ?? []),
        ...(binding.scope.allowChatIds ?? []),
      ]);
      const isAllowed = Boolean(
        (event.externalChatId && allowed.has(event.externalChatId))
        || (event.senderCanonicalId && allowed.has(event.senderCanonicalId))
        || (event.senderOpenId && allowed.has(event.senderOpenId))
        || (event.senderUserId && allowed.has(event.senderUserId)),
      );
      return isAllowed ? "trusted_external" : "untrusted_external";
    }
    return "trusted_external";
  }

  private enqueueChannelTask<T>(channelId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.channelTriggerQueue.get(channelId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    const marker = next.then(() => undefined, () => undefined);
    this.channelTriggerQueue.set(channelId, marker);
    void marker.finally(() => {
      if (this.channelTriggerQueue.get(channelId) === marker) {
        this.channelTriggerQueue.delete(channelId);
      }
    });
    return next;
  }

  private async resolveGroupTitle(
    endpoint: PlatformEndpoint,
    externalChatId: string,
    existingTitle?: string,
  ): Promise<string | undefined> {
    if (existingTitle && !this.isPlaceholderExternalTitle(existingTitle)) return existingTitle;
    const plugin = this.plugins.get(endpoint.platform);
    if (!plugin?.getChatTitle) return undefined;
    const cacheKey = `${endpoint.id}:${externalChatId}`;
    const cached = this.chatTitleCache.get(cacheKey);
    if (cached && Date.now() - cached.checkedAt < 10 * 60_000) {
      return cached.title;
    }
    let resolvedName: string | undefined;
    try {
      const ctx = await this.buildPluginContext(endpoint);
      resolvedName = await plugin.getChatTitle(ctx, externalChatId);
    } catch {
      resolvedName = undefined;
    }
    const platLabel = platformDisplayName(endpoint.platform);
    const formatted = resolvedName ? `[${platLabel}] ${resolvedName}` : undefined;
    this.chatTitleCache.set(cacheKey, { title: formatted, checkedAt: Date.now() });
    return formatted;
  }

  private async ensureExternalChannel(
    binding: PartnerBinding,
    endpoint: PlatformEndpoint,
    event: NormalizedInboundEvent,
    effectiveSourceKind: ConnectorSourceKind,
    trustScope: ConnectorTrustScope,
  ): Promise<ExternalChannelLink> {
    // Existing in-process adapters may use root IDs for quotes in a flat chat.
    // A thread-aware external provider supplies the conversation partition.
    const scopedThread = effectiveSourceKind === "forum_thread" ||
      ((effectiveSourceKind === "group" || effectiveSourceKind === "feed") && isExternalConnectorPlatform(event.platform)
        && this.plugins.get(event.platform)?.capabilities.outbound.supportsThreads);
    const threadKey = scopedThread ? event.externalThreadId?.trim() ?? "" : "";
    const channelId = stableChannelId(event.platform, endpoint.id, event.externalChatId, threadKey);
    const platLabel = platformDisplayName(event.platform);
    const existingLink = this.store.findChannelLinkByExternal(endpoint.id, event.externalChatId, threadKey)
      ?? this.store.findChannelLinkByChannelId(channelId);
    const existingTitle = existingLink?.externalTitle?.trim();
    const existingIsPlaceholder = this.isPlaceholderExternalTitle(existingTitle);
    const resolvedGroupTitle = effectiveSourceKind === "group" && !event.externalTitle?.trim()
      ? await this.resolveGroupTitle(endpoint, event.externalChatId, existingLink?.externalTitle)
      : undefined;
    const title = event.externalTitle?.trim()
      || resolvedGroupTitle
      || (!existingIsPlaceholder ? existingTitle! : (effectiveSourceKind === "owner_dm"
        ? `[${platLabel}] 我的单聊`
        : effectiveSourceKind === "peer_dm"
          ? `[${platLabel}] ${event.senderName || event.senderOpenId || "私聊"}`
          : effectiveSourceKind === "group"
            ? `[${platLabel}] 群聊 ${event.externalChatId.slice(0, 12)}`
            : `[${platLabel}] ${event.externalChatId}`));
    const orgId = this.deps.getAgentOrgId(binding.agentId);
    this.deps.ensureChannelRecord({
      id: channelId,
      orgId,
      title,
      description: `${platLabel} 外部独立对话 (${endpoint.label})`,
      primaryAgentId: binding.agentId,
    });
    return this.store.upsertChannelLink({
      channelId,
      agentId: binding.agentId,
      endpointId: endpoint.id,
      platform: event.platform,
      externalChatId: event.externalChatId,
      ...(threadKey ? { externalThreadId: threadKey } : {}),
      sourceKind: effectiveSourceKind,
      trustScope,
      externalTitle: title,
      metadata: {
        ...(event.replyContext ?? {}),
        ...(event.sourceUrl ? { sourceUrl: event.sourceUrl } : {}),
      },
      lastMessageAt: event.timestamp,
    });
  }

  /**
   * Core inbound pipeline: LoopGuard -> Actor Alias Alignment -> Scope & Triage ->
   * Independent Channel Provisioning -> Trigger Partner Turn -> Outbound/Approval.
   */
  async handleInboundEvent(
    rawEvent: NormalizedInboundEvent,
    receipt?: {
      alreadyObserved: boolean;
      observed(): void;
      flowDelivery?: ConnectorEventObservation["flowDelivery"];
      delivery?: DeliveryCheckpoint;
      checkpoint(value: DeliveryCheckpoint): void;
    },
  ): Promise<boolean> {
    let endpoint = this.store.getEndpoint(rawEvent.endpointId);
    if (this.closed || !endpoint?.enabled || endpoint.platform !== rawEvent.platform || !this.store.matchesChatOrigin(endpoint)) return false;

    // Opportunistically resolve bot identity if missing when group mentions arrive (prevents stale startup snapshot bug)
    if (!this.plugins.get(endpoint.platform)?.verifySendsMessage && !endpoint.externalActorId && rawEvent.sourceKind === "group" && rawEvent.mentions.length > 0) {
      const lastTry = this.identityRetryAt.get(endpoint.id) ?? 0;
      if (Date.now() - lastTry > 60_000) {
        this.identityRetryAt.set(endpoint.id, Date.now());
        try {
          const plugin = this.getPlugin(endpoint.platform);
          const ctx = await this.buildPluginContext(endpoint);
          const verified = await plugin.verify(ctx);
          if (verified.ok) {
            this.store.updateEndpointIdentity(endpoint.id, {
              ...(verified.externalAppId ? { externalAppId: verified.externalAppId } : {}),
              ...(verified.externalActorId ? { externalActorId: verified.externalActorId } : {}),
              ...(verified.externalActorName ? { externalActorName: verified.externalActorName } : {}),
            });
            endpoint = this.store.getEndpoint(endpoint.id) ?? endpoint;
          }
        } catch {
          // Non-fatal: continue with available endpoint metadata
        }
      }
    }

    // Re-evaluate mentionsBotSelf against fresh DB endpoint identity (never trust a stale WebSocket startup snapshot)
    const freshBotOpenId = endpoint.externalActorId?.trim();
    const freshBotName = endpoint.externalActorName?.trim().toLowerCase();
    let event = rawEvent;
    if (rawEvent.sourceKind === "group" && rawEvent.mentions.length > 0 && (freshBotOpenId || freshBotName)) {
      const updatedMentions = rawEvent.mentions.map((m) => {
        if (m.isAll) return m;
        const matched = Boolean(
          m.isBotSelf
          || (freshBotOpenId && m.openId && m.openId === freshBotOpenId)
          || (!freshBotOpenId && freshBotName && m.name && m.name.trim().toLowerCase() === freshBotName),
        );
        return matched === m.isBotSelf ? m : { ...m, isBotSelf: matched };
      });
      const updatedMentionsBotSelf = rawEvent.mentionsBotSelf || updatedMentions.some((m) => m.isBotSelf);
      if (updatedMentionsBotSelf !== rawEvent.mentionsBotSelf || updatedMentions !== rawEvent.mentions) {
        event = {
          ...rawEvent,
          mentions: updatedMentions,
          mentionsBotSelf: updatedMentionsBotSelf,
        };
      }
    }

    // 1. Self-echo guard (exact match with this endpoint's own bot ID)
    if (event.senderOpenId && endpoint.externalActorId && event.senderOpenId === endpoint.externalActorId) {
      return false;
    }

    // Mention policy governs replies, not observation. Never route excluded groups to
    // automation. An explicitly subscribed feed need not have a chat binding.
    const bindings = this.store.listBindingsForEndpoint(endpoint.id).filter((b) => b.enabled);
    const isDmEvent = event.sourceKind === "owner_dm" || event.sourceKind === "peer_dm";
    const observable = isDmEvent
      ? bindings.some(binding => {
          const owner = this.resolveIsOwner(endpoint!, binding, event);
          return binding.scope.allowDm && (owner || binding.scope.dmPolicy === "open" ||
            (binding.scope.dmPolicy === "allowlist" && this.resolveTrustScope("peer_dm", false, binding, event) === "trusted_external"));
        })
      : event.sourceKind !== "group" || bindings.some(({ scope }) =>
          scope.groupPolicy !== "disabled" &&
          (scope.groupPolicy !== "allowlist" || scope.allowChatIds?.includes(event.externalChatId)));
    if (observable && !receipt?.alreadyObserved && this.deps.onInboundEventObserved) {
      try {
        const knownPeer = this.store.findManagedAgentByActor({
          platform: event.platform,
          endpointId: endpoint.id,
          senderOpenId: event.senderOpenId,
          senderCanonicalId: event.senderCanonicalId,
          senderName: event.senderName,
        });
        const knownChatTitle = event.externalTitle?.trim()
          || this.store.listChannelLinksInExternalChat(event.platform, event.externalChatId)
            .find((l) => Boolean(l.externalTitle?.trim()))
            ?.externalTitle?.trim();
        await this.deps.onInboundEventObserved({
          ...(event.sourceId ? { sourceId: event.sourceId, filters: event.filters,
            ...(event.resourceId ? {resourceId: event.resourceId} : {}) } : {}),
          ...(receipt?.flowDelivery ? { flowDelivery: receipt.flowDelivery } : {}),
          externalEventId: event.externalEventId,
          platform: event.platform,
          endpointId: endpoint.id,
          externalChatId: event.externalChatId,
          ...(event.externalMessageId ? { externalMessageId: event.externalMessageId } : {}),
          ...(event.sourceKind ? { sourceKind: event.sourceKind } : {}),
          ...(event.mentionsBotSelf ? { mentionsBotSelf: true } : {}),
          ...(knownChatTitle ? { chatTitle: knownChatTitle } : {}),
          ...(event.senderName ? { senderName: event.senderName } : {}),
          ...(event.senderOpenId ? { senderOpenId: event.senderOpenId } : {}),
          senderType: event.senderType,
          isLocalManagedBot: Boolean(knownPeer),
          text: event.text,
          ...(event.sourceUrl ? { sourceUrl: event.sourceUrl } : {}),
          ...(event.replyContext ? { replyContext: event.replyContext as Record<string, unknown> } : {}),
          timestamp: event.timestamp,
        });
        receipt?.observed();
      } catch (err) {
        // Poll receipts can retry. Interactive streams still deliver even if a watch fails.
        if (receipt) throw err;
      }
    }

    // Observation can outlive the account or binding that authorized this event.
    const current = this.store.getEndpoint(endpoint.id);
    if (!current?.enabled || connectorPrincipal(current) !== connectorPrincipal(endpoint)) return false;
    for (const binding of bindings) {
      const active = this.store.getBinding(binding.id);
      if (!active?.enabled || this.bindingScope(endpoint, binding) !== this.bindingScope(current, active)) return false;
    }
    endpoint = current;

    // 1.5 Software-level Owner DM registration & standalone system command/approval handling
    // Runs even when 0 partners are bound to this endpoint so standalone notification bots work seamlessly.
    // An unbound bot may be shared. First contact alone is not proof of ownership.
    const endpointLevelOwner = isDmEvent && this.resolveIsOwnerForEndpoint(endpoint, event);
    if (endpointLevelOwner) {
      const persisted = this.persistEndpointOwnerDm(endpoint, event);
      endpoint = persisted.endpoint;
      if (event.senderOpenId) {
        this.store.upsertActorAlias({
          platform: event.platform,
          endpointId: endpoint.id,
          externalOpenId: event.senderOpenId,
          ...(event.senderCanonicalId ? { canonicalActorId: event.senderCanonicalId } : {}),
          ...(event.senderUserId ? { userId: event.senderUserId } : {}),
          isOwner: true,
          ...(event.senderName ? { displayName: event.senderName } : {}),
        });
      }
      if (bindings.length === 0) {
        const { inserted, record } = this.store.recordEventIdempotent({
          endpointId: endpoint.id,
          externalEventId: event.externalEventId,
          sourceKind: "owner_dm",
          senderName: event.senderName ?? event.senderOpenId,
          text: event.text,
          sourceUrl: event.sourceUrl,
          payload: {
            externalMessageId: event.externalMessageId,
            externalChatId: event.externalChatId,
            standaloneEndpoint: true,
          },
          triageLevel: "P2",
          createdAt: event.timestamp,
        });
        if (!inserted) return false;
        const ownerDest: OwnerDmDestination = {
          endpointId: endpoint.id,
          externalChatId: event.externalChatId,
          ...(event.externalThreadId ? { externalThreadId: event.externalThreadId } : {}),
          externalTitle: endpoint.config.ownerDmTitle,
          metadata: event.replyContext ?? endpoint.config.ownerDmReplyContext,
        };
        const handledAsApproval = await this.tryHandleOwnerApprovalReply(
          { ...event, sourceKind: "owner_dm" },
          ownerDest,
        );
        if (handledAsApproval) {
          this.store.markEventHandled(record.id);
          return true;
        }
        const handledAsRemoteCmd = await this.tryHandleOwnerRemoteCommand(
          { ...event, sourceKind: "owner_dm" },
          ownerDest,
          endpoint,
          undefined,
        );
        if (handledAsRemoteCmd) {
          this.store.markEventHandled(record.id);
          return true;
        }
        const handledAsHandoff = await this.tryHandleOwnerHandoffReply(
          { ...event, sourceKind: "owner_dm" },
          ownerDest,
          endpoint,
        );
        if (handledAsHandoff) {
          this.store.markEventHandled(record.id);
          return true;
        }
        if (persisted.isFirstDiscovery) {
          await this.replyInOwnerDm(
            endpoint,
            ownerDest,
            event.externalMessageId,
            "✅ 已完成 Keyline 私聊建联！现在可在「设置 → 通知与提醒」指定此连接接收手机远程拍板，或在任意伙伴设置中绑定此机器人开始对话。",
            event.replyContext,
          ).catch(() => {});
        }
        this.store.markEventHandled(record.id);
        return true;
      }
    }

    if (!bindings.length) return false;

    let anyInserted = false;

    for (const binding of bindings) {
      // 2. Peer-bot detection across all locally managed endpoints on this platform
      const peerMatch = this.store.findManagedAgentByActor({
        platform: event.platform,
        endpointId: endpoint.id,
        senderOpenId: event.senderOpenId,
        senderCanonicalId: event.senderCanonicalId,
        senderName: event.senderName,
      });
      const isSelfManaged = peerMatch?.agentId === binding.agentId;
      if (isSelfManaged) continue;
      const isLocalPeerBot = Boolean(peerMatch && peerMatch.agentId !== binding.agentId);

      // Record actor alias (maps per-app open_id <-> cross-app union_id / user_id)
      const isOwner = !isLocalPeerBot && this.resolveIsOwner(endpoint, binding, event);
      const actorAlias = event.senderOpenId
        ? this.store.upsertActorAlias({
          platform: event.platform,
          endpointId: endpoint.id,
          externalOpenId: event.senderOpenId,
          ...(event.senderCanonicalId ? { canonicalActorId: event.senderCanonicalId } : {}),
          ...(event.senderUserId ? { userId: event.senderUserId } : {}),
          ...(isOwner ? { isOwner: true } : {}),
          ...(isLocalPeerBot && peerMatch ? { managedAgentId: peerMatch.agentId } : {}),
          ...(event.senderName ? { displayName: event.senderName } : {}),
        })
        : undefined;

      // Also learn mentioned peer bots' open_ids in THIS endpoint's app scope
      for (const m of event.mentions) {
        if (!m.openId || m.isAll) continue;
        const knownPeer = this.store.findManagedAgentByActor({
          platform: event.platform,
          endpointId: endpoint.id,
          senderOpenId: m.openId,
          senderCanonicalId: m.unionId,
        });
        this.store.upsertActorAlias({
          platform: event.platform,
          endpointId: endpoint.id,
          externalOpenId: m.openId,
          ...(m.unionId ? { canonicalActorId: m.unionId } : {}),
          ...(m.userId ? { userId: m.userId } : {}),
          ...(knownPeer ? { managedAgentId: knownPeer.agentId } : {}),
          ...(m.name ? { displayName: m.name } : {}),
        });
      }

      // 3. Human interrupt: any human message in a group cancels pending bot relay tokens for that group
      if (!isLocalPeerBot && event.sourceKind === "group") {
        this.store.cancelActiveRelayChainsForChat(event.platform, event.externalChatId);
      }

      // 4. LoopGuard + Bounded Relay Token check for local peer bots
      let relayContext: RelayRuntimeContext | undefined;
      if (isLocalPeerBot && peerMatch) {
        if (event.sourceKind === "group" && binding.relayPolicy.allowInGroupRelay) {
          const consumed = this.store.consumeActiveRelayToken({
            platform: event.platform,
            externalChatId: event.externalChatId,
            fromAgentId: peerMatch.agentId,
            toAgentId: binding.agentId,
            externalMessageId: event.externalMessageId,
          });
          if (consumed && consumed.hopCount <= consumed.maxHops) {
            relayContext = {
              chainId: consumed.id,
              rootHumanMessageId: consumed.rootHumanMessageId,
              fromAgentId: consumed.fromAgentId,
              fromAgentName: this.deps.getAgentName(consumed.fromAgentId),
              hopCount: consumed.hopCount,
              maxHops: consumed.maxHops,
              remainingHops: Math.max(0, consumed.maxHops - consumed.hopCount),
              visitedAgentIds: consumed.visitedAgentIds,
              handoffSummary: consumed.handoffSummary,
            };
          }
        }
        // Without a valid gateway-issued relay_token, NEVER wake this partner on another bot's message!
        if (!relayContext) {
          continue;
        }
      }

      // 5. Effective sourceKind & trustScope
      const effectiveSourceKind: ConnectorSourceKind = isDmEvent
        ? (isOwner ? "owner_dm" : "peer_dm")
        : event.sourceKind;
      if (effectiveSourceKind === "owner_dm") {
        endpoint = this.persistEndpointOwnerDm(endpoint, event).endpoint;
      }
      const trustScope = this.resolveTrustScope(effectiveSourceKind, isOwner, binding, event);

      // 6. Scope Policy Gate
      if ((effectiveSourceKind === "owner_dm" || effectiveSourceKind === "peer_dm")) {
        if (!binding.scope.allowDm) continue;
        if (binding.scope.dmPolicy === "owner_only" && !isOwner) continue;
        if (binding.scope.dmPolicy === "allowlist" && trustScope === "untrusted_external") continue;
      }
      if (effectiveSourceKind === "group" && !relayContext) {
        if (binding.scope.groupPolicy === "disabled") continue;
        if (binding.scope.groupPolicy === "allowlist"
          && !(binding.scope.allowChatIds ?? []).includes(event.externalChatId)) {
          continue;
        }
      }

      // 7. Triage & Idempotent Event Recording
      const triage = triageInboundEvent({
        event: { ...event, sourceKind: effectiveSourceKind },
        scope: binding.scope,
        triage: binding.triagePolicy,
        isOwner,
        isLocalPeerBot,
      });
      if (triage.drop && !relayContext) continue;

      const channelLink = await this.ensureExternalChannel(binding, endpoint, event, effectiveSourceKind, trustScope);
      const { inserted, record } = this.store.recordEventIdempotent({
        endpointId: endpoint.id,
        externalEventId: event.externalEventId,
        channelLinkId: channelLink.id,
        sourceKind: effectiveSourceKind,
        actorAliasId: actorAlias?.id,
        senderName: event.senderName ?? actorAlias?.displayName ?? event.senderOpenId,
        text: event.text,
        sourceUrl: event.sourceUrl,
        payload: {
          externalMessageId: event.externalMessageId,
          externalChatId: event.externalChatId,
          ...(event.senderOpenId ? { senderOpenId: event.senderOpenId } : {}),
          ...(event.externalThreadId ? { externalThreadId: event.externalThreadId } : {}),
          ...(event.rootMessageId ? { rootMessageId: event.rootMessageId } : {}),
          ...(event.parentMessageId ? { parentMessageId: event.parentMessageId } : {}),
          ...(event.attachments?.length ? { attachments: event.attachments } : {}),
          mentionsBotSelf: event.mentionsBotSelf,
          trustScope,
          ...(relayContext ? { relayContext } : {}),
        },
        triageLevel: relayContext ? "P1" : triage.level,
        triageReason: relayContext ? `来自伙伴「${relayContext.fromAgentName}」的同群接力 (第 ${relayContext.hopCount}/${relayContext.maxHops} 跳)` : triage.reason,
        createdAt: event.timestamp,
      });
      if (!inserted) {
        if (!receipt?.delivery || receipt.delivery.bindingId !== binding.id || record.handledAt) continue;
        if (receipt.delivery.stage === "approval") {
          const pending = receipt.delivery.approval;
          if (!pending || pending.channelId !== channelLink.channelId || pending.agentId !== binding.agentId ||
              pending.detail.principal !== connectorPrincipal(endpoint) ||
              pending.detail.channelLinkId !== channelLink.id || pending.detail.eventRecordId !== record.id) {
            throw new Error("待重试审批的目标已变更。");
          }
          if (this.assertReplyBinding(endpoint, binding, channelLink).outboundPolicy === "read_only")
            throw new Error("原会话已禁止发送。");
          await this.deps.onRequestExternalSendApproval(pending);
          this.store.markEventHandled(record.id);
          return true;
        }
      }
      anyInserted = true;

      // 7.5 Mobile IM Remote Approval, Remote Task Commands & Handoff Reply interception (owner DM)
      if (effectiveSourceKind === "owner_dm") {
        const handledAsApproval = await this.tryHandleOwnerApprovalReply(
          { ...event, sourceKind: effectiveSourceKind },
          channelLink,
        );
        if (handledAsApproval) {
          this.store.markEventHandled(record.id);
          continue;
        }
        const handledAsRemoteCmd = await this.tryHandleOwnerRemoteCommand(
          { ...event, sourceKind: effectiveSourceKind },
          channelLink,
          endpoint,
          binding,
        );
        if (handledAsRemoteCmd) {
          this.store.markEventHandled(record.id);
          continue;
        }
        const handledAsHandoff = await this.tryHandleOwnerHandoffReply(
          { ...event, sourceKind: effectiveSourceKind },
          channelLink,
          endpoint,
        );
        if (handledAsHandoff) {
          this.store.markEventHandled(record.id);
          continue;
        }
      }

      if (triage.shouldNotify && !relayContext && !isOwner && effectiveSourceKind !== "owner_dm") {
        this.deps.onNotifyUser?.({
          kind: "connector_alert",
          agentId: binding.agentId,
          endpointId: endpoint.id,
          platform: event.platform,
          channelId: channelLink.channelId,
          title: `${this.deps.getAgentName(binding.agentId)} · ${platformDisplayName(event.platform)}提醒`,
          body: `${event.senderName || "外部消息"}: ${event.text.slice(0, 140)}`,
          urgency: triage.level,
        });
      }

      // 8. Determine whether to wake partner for interactive handling or only keep in context/digest buffer
      // All messages in allowed groups have already been ingested above; reply mode governs when to speak:
      // - `mention_only`: wake only on explicit @mention (or valid peer relay)
      // - `smart_judge`: always wake on @mention/relay; evaluate non-@ messages to decide whether to reply
      const wantsInteractive = binding.modes.includes("interactive") || binding.modes.includes("draft_and_approve");
      const sameGroupPeers = effectiveSourceKind === "group"
        ? this.listSameGroupPeers(binding.agentId, channelLink.channelId)
        : [];
      const recentGroupEvents = effectiveSourceKind === "group"
        ? this.store.listRecentEventsForChannelLink(channelLink.id, 9).filter((ev) => ev.id !== record.id)
        : [];

      let shouldWake = Boolean(relayContext) || (
        wantsInteractive && (
          effectiveSourceKind === "owner_dm"
          || effectiveSourceKind === "peer_dm"
          || effectiveSourceKind === "forum_thread"
          || (effectiveSourceKind === "group" && event.mentionsBotSelf)
        )
      );
      let smartJudgeReason: string | undefined;

      if (
        !shouldWake
        && wantsInteractive
        && effectiveSourceKind === "group"
        && resolveGroupReplyMode(binding.scope) === "smart_judge"
        && this.deps.onJudgeGroupReply
      ) {
        try {
          const decision = await this.deps.onJudgeGroupReply({
            agentId: binding.agentId,
            channelId: channelLink.channelId,
            chatTitle: channelLink.externalTitle,
            event: { ...event, sourceKind: effectiveSourceKind },
            triageLevel: triage.level,
            isOwner,
            recentEvents: recentGroupEvents,
            sameGroupPeers,
          });
          if (decision?.reply) {
            shouldWake = true;
            smartJudgeReason = decision.reason?.trim() || "智能判断认为需要回复";
          }
        } catch {
          shouldWake = false;
        }
      }

      if (!shouldWake) continue;

      const activeEndpoint = endpoint;
      const scope = this.bindingScope(activeEndpoint, binding);
      const checkpoint = (stage: DeliveryCheckpoint["stage"], approval?: PendingSendApproval) =>
        receipt?.checkpoint({ stage, approval, bindingId: binding.id, scope });
      const activePlugin = this.plugins.get(activeEndpoint.platform);
      const validate = () => {
        if (!activePlugin) throw new Error("连接插件已停用。");
        this.assertDispatchCurrent(activeEndpoint, activePlugin);
        return this.assertReplyBinding(activeEndpoint, binding, channelLink);
      };
      const shouldShowTyping = binding.scope.typingReaction !== false && Boolean(event.externalMessageId);
      const typingHandlePromise = shouldShowTyping
        ? this.startTypingIndicator(activeEndpoint, event.externalChatId, event.externalMessageId!, event.replyContext)
        : null;
      await this.enqueueChannelTask(channelLink.channelId, async () => {
        try {
          if (this.closed) return;
          validate();
          checkpoint("turn");
          const hydrated = await this.resolveReferencedContextAndAttachments(
            activeEndpoint,
            channelLink,
            { ...event, sourceKind: effectiveSourceKind },
            recentGroupEvents,
          );
          const downloadedAttachments = hydrated.attachments;
          validate();
          const outcome = await this.deps.onTriggerPartnerTurn({
            channelId: channelLink.channelId,
            agentId: binding.agentId,
            binding,
            endpoint: activeEndpoint,
            channelLink,
            event: { ...event, sourceKind: effectiveSourceKind },
            eventRecord: record,
            senderIsOwner: isOwner,
            relayContext,
            sameGroupPeers,
            ...(recentGroupEvents.length > 0 ? { recentGroupEvents } : {}),
            ...(hydrated.referencedContextMessages.length > 0 ? { referencedContextMessages: hydrated.referencedContextMessages } : {}),
            ...(smartJudgeReason ? { smartJudgeReason } : {}),
            ...(downloadedAttachments.length > 0 ? { attachments: downloadedAttachments } : {}),
          });

          const replyText = outcome?.replyText?.trim() ?? "";
          const outboundAttachments = (outcome?.attachments ?? []).slice(0, MAX_CONNECTOR_ATTACHMENTS_PER_MESSAGE);
          if ((!replyText && outboundAttachments.length === 0) || outcome?.alreadySentExternally) {
            this.store.markEventHandled(record.id);
            return;
          }

          // Recheck recipient and principal after generation, preserving policy changes.
          let latestBinding: PartnerBinding;
          try {
            latestBinding = validate();
          } catch (error) {
            this.store.markEventHandled(record.id);
            throw error;
          }

          // 9. Outbound Policy Gate (read_only / require_approval / auto_in_allowlist)
          // Owner 1:1 DM replies directly unless explicitly set to read_only;
          // outbound approval applies only to non-owner destinations and is governed solely by outboundPolicy.
          if (latestBinding.outboundPolicy === "read_only") {
            this.store.markEventHandled(record.id);
            return;
          }

          const isOwnerDm = effectiveSourceKind === "owner_dm";
          const needsApproval = !isOwnerDm && latestBinding.outboundPolicy === "require_approval";
          const supportsThreads = this.platformSupportsThreads(event.platform);
          const defaultReplyMode: ConnectorReplyMode = effectiveSourceKind === "group"
            && supportsThreads
            && isExternalMessageInThread(event)
            ? "reply_in_thread"
            : "reply_message";
          const requestedReplyMode = normalizeReplyMode(outcome?.replyMode);
          const resolvedReplyMode: ConnectorReplyMode = effectiveSourceKind === "group" && requestedReplyMode
            ? (requestedReplyMode === "reply_in_thread" && !supportsThreads ? "reply_message" : requestedReplyMode)
            : defaultReplyMode;
          const outboundReplyToMessageId = resolvedReplyMode === "new_topic" ? undefined : event.externalMessageId;

          if (needsApproval) {
            const persistedAttachments = outboundAttachments.map((att) => ({
              kind: att.kind,
              name: att.name,
              mime: att.mime,
              ...(typeof att.sizeBytes === "number" ? { sizeBytes: att.sizeBytes } : {}),
              ...(att.url ? { url: att.url } : {}),
              ...(att.artifactId
                ? { artifactId: att.artifactId }
                : (att.base64 ? { base64: att.base64 } : {})),
            }));
            const approvalSummary = replyText
              ? replyText.slice(0, 500)
              : `发送 ${outboundAttachments.length} 个附件：${outboundAttachments.map((a) => a.name).join("、")}`.slice(0, 500);
            const approval: PendingSendApproval = {
              channelId: channelLink.channelId,
              agentId: latestBinding.agentId,
              title: `确认发送${platformDisplayName(event.platform)}回复${effectiveSourceKind === "group" ? formatReplyModeApprovalTag(resolvedReplyMode) : ""}：${channelLink.externalTitle}`,
              summary: approvalSummary,
              detail: {
                endpointId: activeEndpoint.id,
                bindingId: latestBinding.id,
                principal: this.outboundPrincipal(activeEndpoint),
                scope,
                channelLinkId: channelLink.id,
                platform: event.platform,
                externalChatId: event.externalChatId,
                externalThreadId: event.externalThreadId,
                ...(outboundReplyToMessageId ? { replyToMessageId: outboundReplyToMessageId } : {}),
                replyMode: resolvedReplyMode,
                ...(outcome?.replyModeReason ? { replyModeReason: outcome.replyModeReason } : {}),
                sourceKind: effectiveSourceKind,
                replyContext: event.replyContext ?? {},
                text: replyText,
                ...(persistedAttachments.length > 0 ? { attachments: persistedAttachments } : {}),
                eventRecordId: record.id,
              },
            };
            checkpoint("approval", approval);
            await this.deps.onRequestExternalSendApproval(approval);
          } else {
            checkpoint("sending");
            try {
              await this.sendViaEndpoint(
                activeEndpoint.id,
                {
                  externalChatId: event.externalChatId,
                  externalThreadId: event.externalThreadId,
                  ...(outboundReplyToMessageId ? { replyToMessageId: outboundReplyToMessageId } : {}),
                  replyMode: resolvedReplyMode,
                  sourceKind: effectiveSourceKind,
                  replyContext: event.replyContext,
                },
                {
                  text: replyText,
                  format: "markdown",
                  ...(outboundAttachments.length > 0 ? { attachments: outboundAttachments } : {}),
                },
                () => {
                  if (validate().outboundPolicy !== latestBinding.outboundPolicy)
                    throw new Error("外发策略已变更，请重新确认。");
                },
              );
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              console.error(`[connectors] outbound send failed (${activeEndpoint.id}):`, err);
              this.deps.onNotifyUser?.({
                kind: "connector_alert",
                agentId: latestBinding.agentId,
                endpointId: activeEndpoint.id,
                platform: event.platform,
                channelId: channelLink.channelId,
                title: `${this.deps.getAgentName(latestBinding.agentId)} · ${platformDisplayName(event.platform)}发送失败`,
                body: errMsg,
                urgency: "P0",
              });
              throw err;
            }
          }
          this.store.markEventHandled(record.id);
        } finally {
          if (typingHandlePromise) {
            const handle = await typingHandlePromise;
            if (handle) {
              await this.clearTypingIndicator(
                activeEndpoint,
                event.externalChatId,
                event.externalMessageId!,
                handle,
                event.replyContext,
              );
            }
          }
        }
      });
    }

    return anyInserted;
  }

  private extractStoredInboundAttachments(payload: Record<string, unknown>): InboundAttachment[] {
    const raw = payload.attachments;
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const results: InboundAttachment[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const kind = rec.kind === "image" || rec.kind === "file" || rec.kind === "audio" || rec.kind === "video"
        ? rec.kind
        : null;
      if (!kind) continue;
      const externalMediaKey = typeof rec.externalMediaKey === "string" && rec.externalMediaKey.trim()
        ? rec.externalMediaKey.trim()
        : undefined;
      const downloadUrl = typeof rec.downloadUrl === "string" && rec.downloadUrl.trim()
        ? rec.downloadUrl.trim()
        : undefined;
      if (!externalMediaKey && !downloadUrl) continue;
      results.push({
        kind,
        ...(typeof rec.name === "string" && rec.name.trim() ? { name: rec.name.trim() } : {}),
        ...(typeof rec.mime === "string" && rec.mime.trim() ? { mime: rec.mime.trim() } : {}),
        ...(typeof rec.sizeBytes === "number" ? { sizeBytes: rec.sizeBytes } : {}),
        ...(externalMediaKey ? { externalMediaKey } : {}),
        ...(typeof rec.messageId === "string" && rec.messageId.trim() ? { messageId: rec.messageId.trim() } : {}),
        ...(downloadUrl ? { downloadUrl } : {}),
        ...(typeof rec.aesKey === "string" && rec.aesKey.trim() ? { aesKey: rec.aesKey.trim() } : {}),
        ...(rec.metadata && typeof rec.metadata === "object" && !Array.isArray(rec.metadata)
          ? { metadata: rec.metadata as Record<string, unknown> }
          : {}),
      });
    }
    return results;
  }

  private async resolveReferencedContextAndAttachments(
    endpoint: PlatformEndpoint,
    channelLink: ExternalChannelLink,
    event: NormalizedInboundEvent,
    recentGroupEvents: readonly ExternalEventRecord[],
  ): Promise<{
    referencedContextMessages: ReferencedExternalContextMessage[];
    attachments: DownloadedAttachment[];
  }> {
    type ContextCandidate = {
      externalMessageId: string;
      role: ReferencedExternalContextMessage["role"];
      senderName?: string;
      text: string;
      timestamp: number;
      attachments: InboundAttachment[];
    };

    const roleRank: Record<ReferencedExternalContextMessage["role"], number> = {
      root: 4,
      parent: 3,
      thread: 2,
      recent: 1,
    };

    const replyCtx = event.replyContext ?? {};
    const rootId = (event.rootMessageId
      || (typeof replyCtx.rootId === "string" ? replyCtx.rootId : "")).trim() || undefined;
    const parentId = (event.parentMessageId
      || (typeof replyCtx.parentId === "string" ? replyCtx.parentId : "")).trim() || undefined;
    const threadId = event.externalThreadId?.trim() || undefined;
    const inThread = isExternalMessageInThread(event);
    const currentMessageId = event.externalMessageId?.trim() || "";

    const candidates = new Map<string, ContextCandidate>();
    const inferRole = (msgId: string, fallback: ReferencedExternalContextMessage["role"]): ReferencedExternalContextMessage["role"] => {
      if (rootId && msgId === rootId) return "root";
      if (parentId && msgId === parentId) return "parent";
      return fallback;
    };

    const upsertCandidate = (incoming: ContextCandidate) => {
      const id = incoming.externalMessageId.trim();
      if (!id || id === currentMessageId) return;
      const normalizedRole = inferRole(id, incoming.role);
      const existing = candidates.get(id);
      if (!existing) {
        candidates.set(id, { ...incoming, externalMessageId: id, role: normalizedRole });
        return;
      }
      if (roleRank[normalizedRole] > roleRank[existing.role]) {
        existing.role = normalizedRole;
      }
      if (!existing.senderName && incoming.senderName) existing.senderName = incoming.senderName;
      if (!existing.text.trim() && incoming.text.trim()) existing.text = incoming.text;
      if (existing.attachments.length === 0 && incoming.attachments.length > 0) {
        existing.attachments = incoming.attachments;
      }
    };

    const upsertFromEventRecord = (ev: ExternalEventRecord, fallbackRole: ReferencedExternalContextMessage["role"]) => {
      const msgId = typeof ev.payload.externalMessageId === "string" ? ev.payload.externalMessageId.trim() : "";
      if (!msgId) return;
      upsertCandidate({
        externalMessageId: msgId,
        role: fallbackRole,
        ...(ev.senderName ? { senderName: ev.senderName } : {}),
        text: ev.text,
        timestamp: ev.createdAt,
        attachments: this.extractStoredInboundAttachments(ev.payload),
      });
    };

    const upsertFromFetched = (msg: FetchedExternalMessage, fallbackRole: ReferencedExternalContextMessage["role"]) => {
      upsertCandidate({
        externalMessageId: msg.externalMessageId,
        role: fallbackRole,
        ...(msg.senderName ? { senderName: msg.senderName } : {}),
        text: msg.text,
        timestamp: msg.timestamp,
        attachments: msg.attachments ?? [],
      });
    };

    // 1. Resolve referenced root / parent / same-thread messages from local store first (zero network latency)
    if (rootId) {
      const localRoot = this.store.findEventByExternalMessageId(endpoint.id, rootId);
      if (localRoot) upsertFromEventRecord(localRoot, "root");
    }
    if (parentId && parentId !== rootId) {
      const localParent = this.store.findEventByExternalMessageId(endpoint.id, parentId);
      if (localParent) upsertFromEventRecord(localParent, "parent");
    }
    if (inThread || rootId) {
      const localThreadEvents = this.store.listEventsForThread(channelLink.id, {
        ...(inThread && threadId ? { threadId } : {}),
        ...(rootId ? { rootMessageId: rootId } : {}),
        limit: 15,
      });
      for (const ev of localThreadEvents) {
        upsertFromEventRecord(ev, "thread");
      }
    }

    // 2. Fallback to platform REST API if referenced thread/root/parent messages were not observed locally
    const plugin = this.plugins.get(endpoint.platform);
    const needsThreadFetch = Boolean(
      inThread
      && threadId
      && plugin?.fetchThreadMessages
      && (!rootId || !candidates.has(rootId) || candidates.size < 2),
    );
    const needsRootFetch = Boolean(rootId && !candidates.has(rootId) && plugin?.fetchMessage);
    const needsParentFetch = Boolean(parentId && parentId !== rootId && !candidates.has(parentId) && plugin?.fetchMessage);

    if ((needsThreadFetch || needsRootFetch || needsParentFetch) && plugin) {
      try {
        const ctx = await this.buildPluginContext(endpoint);
        if (needsThreadFetch && threadId && plugin.fetchThreadMessages) {
          const fetchedThread = await plugin.fetchThreadMessages(ctx, threadId, {
            externalChatId: event.externalChatId,
            limit: 15,
          });
          fetchedThread.forEach((msg, idx) => {
            const isLikelyRoot = Boolean(
              (rootId && msg.externalMessageId === rootId)
              || (!rootId && idx === 0 && !msg.rootMessageId && !msg.parentMessageId),
            );
            upsertFromFetched(msg, isLikelyRoot ? "root" : "thread");
          });
        }
        if (rootId && !candidates.has(rootId) && plugin.fetchMessage) {
          const fetchedRoot = await plugin.fetchMessage(ctx, rootId, {
            externalChatId: event.externalChatId,
            sourceKind: event.sourceKind,
          });
          if (fetchedRoot) upsertFromFetched(fetchedRoot, "root");
        }
        if (parentId && parentId !== rootId && !candidates.has(parentId) && plugin.fetchMessage) {
          const fetchedParent = await plugin.fetchMessage(ctx, parentId, {
            externalChatId: event.externalChatId,
            sourceKind: event.sourceKind,
          });
          if (fetchedParent) upsertFromFetched(fetchedParent, "parent");
        }
      } catch {
        // Non-fatal: continue with locally cached context
      }
    }

    // 3. For non-reply group @mentions without own attachments or referenced attachments,
    //    auto-pick the latest 1-2 unhandled ambient messages carrying attachments within the last 5 minutes.
    const hasOwnAttachments = Boolean(event.attachments?.length);
    const hasReferencedAttachments = [...candidates.values()].some((c) => c.attachments.length > 0);
    if (event.sourceKind === "group" && !hasOwnAttachments && !hasReferencedAttachments) {
      let pickedRecent = 0;
      for (let i = recentGroupEvents.length - 1; i >= 0 && pickedRecent < 2; i -= 1) {
        const ev = recentGroupEvents[i]!;
        if (ev.handledAt) break;
        if (event.timestamp - ev.createdAt > 5 * 60_000) continue;
        const storedAtts = this.extractStoredInboundAttachments(ev.payload);
        if (storedAtts.length === 0) continue;
        upsertFromEventRecord(ev, "recent");
        pickedRecent += 1;
      }
    }

    // 4. Download current message attachments first, then referenced context attachments within remaining cap
    const ownDownloaded = event.attachments?.length
      ? await this.downloadInboundAttachments(endpoint, event.attachments)
      : [];
    const attachments: DownloadedAttachment[] = [...ownDownloaded];
    const usedNames = new Set(ownDownloaded.map((a) => a.name));
    const seenAttachmentKeys = new Set<string>(
      (event.attachments ?? []).map((att) => `${att.messageId ?? ""}:${att.externalMediaKey ?? att.downloadUrl ?? att.name ?? ""}`),
    );

    const remainingSlots = Math.max(0, MAX_CONNECTOR_ATTACHMENTS_PER_MESSAGE - attachments.length);
    const downloadedNamesByMsgId = new Map<string, string[]>();

    if (remainingSlots > 0 && candidates.size > 0) {
      const prioritizedCandidates = [...candidates.values()].sort((a, b) => {
        const rankDiff = roleRank[b.role] - roleRank[a.role];
        if (rankDiff !== 0) return rankDiff;
        return b.timestamp - a.timestamp;
      });
      const queued: Array<{ msgId: string; attachment: InboundAttachment }> = [];
      for (const cand of prioritizedCandidates) {
        for (const att of cand.attachments) {
          if (queued.length >= remainingSlots) break;
          const dedupKey = `${att.messageId ?? cand.externalMessageId}:${att.externalMediaKey ?? att.downloadUrl ?? att.name ?? ""}`;
          if (seenAttachmentKeys.has(dedupKey)) continue;
          seenAttachmentKeys.add(dedupKey);
          queued.push({
            msgId: cand.externalMessageId,
            attachment: att.messageId ? att : { ...att, messageId: cand.externalMessageId },
          });
        }
        if (queued.length >= remainingSlots) break;
      }

      if (queued.length > 0 && plugin?.downloadAttachment) {
        let totalBytes = attachments.reduce((sum, a) => sum + a.sizeBytes, 0);
        try {
          const ctx = await this.buildPluginContext(endpoint);
          let contextIdx = 0;
          for (const item of queued) {
            if (this.closed) break;
            try {
              const dl = await plugin.downloadAttachment(ctx, item.attachment);
              if (!dl || !dl.base64 || dl.sizeBytes <= 0) continue;
              if (dl.sizeBytes > MAX_CONNECTOR_MEDIA_BYTES) continue;
              if (totalBytes + dl.sizeBytes > 16 * 1024 * 1024) continue;
              contextIdx += 1;
              let finalName = dl.name;
              if (usedNames.has(finalName) || /^image\.(?:png|jpe?g|webp|gif)$/i.test(finalName)) {
                finalName = `context-${contextIdx}-${dl.name}`;
              }
              usedNames.add(finalName);
              totalBytes += dl.sizeBytes;
              attachments.push({ ...dl, name: finalName });
              const list = downloadedNamesByMsgId.get(item.msgId) ?? [];
              list.push(finalName);
              downloadedNamesByMsgId.set(item.msgId, list);
            } catch {
              // Skip unreadable upstream attachment gracefully
            }
          }
        } catch {
          // Non-fatal: continue with available text context
        }
      }
    }

    // Build chronological referenced context list (keep up to 10, always retaining root & parent)
    const chronological = [...candidates.values()].sort((a, b) => a.timestamp - b.timestamp);
    let kept = chronological;
    if (chronological.length > 10) {
      const pinnedIds = new Set(
        chronological.filter((c) => c.role === "root" || c.role === "parent").map((c) => c.externalMessageId),
      );
      const tail = chronological.filter((c) => !pinnedIds.has(c.externalMessageId)).slice(-(10 - pinnedIds.size));
      const keepIds = new Set([...pinnedIds, ...tail.map((c) => c.externalMessageId)]);
      kept = chronological.filter((c) => keepIds.has(c.externalMessageId));
    }

    const referencedContextMessages: ReferencedExternalContextMessage[] = kept
      .filter((c) => c.text.trim() || c.attachments.length > 0)
      .map((c) => {
        const dlNames = downloadedNamesByMsgId.get(c.externalMessageId);
        return {
          role: c.role,
          externalMessageId: c.externalMessageId,
          ...(c.senderName ? { senderName: c.senderName } : {}),
          text: c.text,
          timestamp: c.timestamp,
          ...(dlNames?.length ? { downloadedAttachmentNames: dlNames } : {}),
          ...(c.attachments.length > 0 ? { declaredAttachmentCount: c.attachments.length } : {}),
        };
      });

    return { referencedContextMessages, attachments };
  }

  private async downloadInboundAttachments(
    endpoint: PlatformEndpoint,
    attachments: readonly InboundAttachment[],
  ): Promise<DownloadedAttachment[]> {
    const plugin = this.plugins.get(endpoint.platform);
    if (!plugin?.downloadAttachment || attachments.length === 0) return [];
    const results: DownloadedAttachment[] = [];
    let totalBytes = 0;
    try {
      const ctx = await this.buildPluginContext(endpoint);
      for (const att of attachments.slice(0, MAX_CONNECTOR_ATTACHMENTS_PER_MESSAGE)) {
        if (this.closed) break;
        try {
          const downloaded = await plugin.downloadAttachment(ctx, att);
          if (!downloaded || !downloaded.base64 || downloaded.sizeBytes <= 0) continue;
          if (downloaded.sizeBytes > MAX_CONNECTOR_MEDIA_BYTES) continue;
          if (totalBytes + downloaded.sizeBytes > 16 * 1024 * 1024) continue;
          totalBytes += downloaded.sizeBytes;
          results.push(downloaded);
        } catch {
          // Graceful fallback: skip individual unreadable attachment
        }
      }
    } catch {
      // Non-fatal: continue turn with text alone
    }
    return results;
  }

  private pruneStaleRemoteApprovals(now = Date.now()) {
    for (const [approvalId, deliveries] of this.remoteApprovalsById.entries()) {
      const pending = !this.deps.getApproval || this.deps.getApproval(approvalId)?.status === "pending";
      const active = pending ? deliveries.filter((d) => now - d.createdAt < REMOTE_APPROVAL_TTL_MS) : [];
      if (active.length === 0) {
        this.remoteApprovalsById.delete(approvalId);
      } else if (active.length !== deliveries.length) {
        this.remoteApprovalsById.set(approvalId, active);
      }
    }
  }

  buildProactiveReplyContext(
    platform: ConnectorPlatform,
    metadata?: Record<string, unknown>,
  ): Record<string, unknown> | undefined {
    if (!metadata || typeof metadata !== "object") return undefined;
    const adapter = this.plugins.get(platform);
    const normalize = adapter?.proactiveContext ?? DEFAULT_CONNECTOR_PLUGINS.find(p => p.platform === platform)?.proactiveContext;
    const copy = normalize?.({ ...metadata }) ?? { ...metadata };
    return Object.keys(copy).length > 0 ? copy : undefined;
  }

  private listPendingRemoteApprovalsForChat(
    endpointId: string,
    externalChatId: string,
  ): PendingRemoteApprovalRef[] {
    this.pruneStaleRemoteApprovals();
    const pending: PendingRemoteApprovalRef[] = [];
    for (const deliveries of this.remoteApprovalsById.values()) {
      const matched = deliveries.find(
        (d) => d.endpointId === endpointId && d.externalChatId === externalChatId,
      );
      if (matched && this.remoteTargetCurrent(matched)) {
        pending.push({ shortCode: matched.shortCode, approval: matched.approval });
      }
    }
    pending.sort((a, b) => (a.approval.createdAt ?? 0) - (b.approval.createdAt ?? 0));
    return pending;
  }

  private readRemoteApprovalSettings(): RemoteApprovalDeliverySettings {
    const raw = this.deps.getRemoteApprovalSettings?.();
    return raw
      ? normalizeRemoteApprovalDeliverySettings(raw)
      : { ...DEFAULT_REMOTE_APPROVAL_DELIVERY_SETTINGS };
  }

  private collectRemoteApprovalEntries(): Array<{
    candidate: RemoteApprovalCandidate;
    binding?: PartnerBinding;
    endpoint: PlatformEndpoint;
    link?: OwnerDmDestination;
  }> {
    const endpoints = this.store.listEndpoints();
    const entries: Array<{
      candidate: RemoteApprovalCandidate;
      binding?: PartnerBinding;
      endpoint: PlatformEndpoint;
      link?: OwnerDmDestination;
    }> = [];

    for (const endpoint of endpoints) {
      if (!this.supportsRemoteApproval(endpoint.platform)) continue;
      const epBindings = this.store.listBindingsForEndpoint(endpoint.id);
      const primaryBinding = epBindings.find((b) => b.enabled) ?? epBindings[0];
      const endpointLinks = this.store.listChannelLinksForEndpoint(endpoint.id);
      const ownerDest = this.resolveOwnerDmForEndpoint(endpoint, endpointLinks, primaryBinding?.agentId);
      const agentName = primaryBinding ? this.deps.getAgentName(primaryBinding.agentId) : undefined;
      const candidate: RemoteApprovalCandidate = {
        ...(primaryBinding ? { bindingId: primaryBinding.id, agentId: primaryBinding.agentId, agentName } : {}),
        endpointId: endpoint.id,
        platform: endpoint.platform,
        label: endpoint.label || platformDisplayName(endpoint.platform),
        enabled: endpoint.enabled,
        hasOwnerDm: Boolean(ownerDest),
        ...(ownerDest?.externalTitle ? { ownerChatTitle: ownerDest.externalTitle } : {}),
      };
      entries.push({ candidate, binding: primaryBinding, endpoint, link: ownerDest });
    }

    return entries;
  }

  private resolveDesignatedOwnerDmTarget(settings: RemoteApprovalDeliverySettings): {
    target: {
      candidate: RemoteApprovalCandidate;
      binding?: PartnerBinding;
      endpoint: PlatformEndpoint;
      link: OwnerDmDestination;
    } | null;
    requiresExplicitSelection: boolean;
    candidates: RemoteApprovalCandidate[];
  } {
    const entries = this.collectRemoteApprovalEntries();
    const candidates = entries.map((e) => e.candidate);

    if (settings.mode === "disabled") {
      return { target: null, requiresExplicitSelection: false, candidates };
    }

    if (settings.mode === "connector") {
      const matched = (settings.endpointId
        ? entries.find((e) => e.endpoint.id === settings.endpointId)
        : undefined)
        ?? (settings.bindingId
          ? entries.find((e) => e.binding?.id === settings.bindingId)
          : undefined);
      if (matched && matched.endpoint.enabled && matched.link && matched.binding?.enabled !== false &&
          matched.binding?.triagePolicy.syncApprovalsToOwnerDm !== false) {
        return {
          target: {
            candidate: matched.candidate,
            ...(matched.binding ? { binding: matched.binding } : {}),
            endpoint: matched.endpoint,
            link: matched.link,
          },
          requiresExplicitSelection: false,
          candidates,
        };
      }
      return { target: null, requiresExplicitSelection: false, candidates };
    }

    // mode === "auto": forward ONLY when there is a single unambiguous ready owner_dm channel.
    // Never broadcast across 2+ distinct bots/chats when the user hasn't picked one explicitly.
    const readyByChat = new Map<string, {
      candidate: RemoteApprovalCandidate;
      binding?: PartnerBinding;
      endpoint: PlatformEndpoint;
      link: OwnerDmDestination;
    }>();
    for (const entry of entries) {
      if (!entry.endpoint.enabled || !entry.link) continue;
      if (entry.binding?.enabled === false || entry.binding?.triagePolicy?.syncApprovalsToOwnerDm === false) continue;
      const key = `${entry.endpoint.id}::${entry.link.externalChatId}`;
      if (!readyByChat.has(key)) {
        readyByChat.set(key, {
          candidate: entry.candidate,
          ...(entry.binding ? { binding: entry.binding } : {}),
          endpoint: entry.endpoint,
          link: entry.link,
        });
      }
    }

    if (readyByChat.size === 1) {
      const single = [...readyByChat.values()][0]!;
      return { target: single, requiresExplicitSelection: false, candidates };
    }
    return {
      target: null,
      requiresExplicitSelection: readyByChat.size > 1,
      candidates,
    };
  }

  getRemoteApprovalSettingsSnapshot(): RemoteApprovalSettingsSnapshot {
    const settings = this.readRemoteApprovalSettings();
    const resolved = this.resolveDesignatedOwnerDmTarget(settings);
    return {
      settings,
      effectiveCandidate: resolved.target?.candidate ?? null,
      requiresExplicitSelection: resolved.requiresExplicitSelection,
      candidates: resolved.candidates,
    };
  }

  private cancelPendingApprovalTimer(approvalId: string): void {
    const timer = this.pendingApprovalTimers.get(approvalId);
    if (timer) {
      clearTimeout(timer);
      this.pendingApprovalTimers.delete(approvalId);
    }
  }

  private remoteCards(platform: ConnectorPlatform) {
    const plugin = this.plugins.get(platform);
    // Legacy replacements of a built-in transport keep its existing card format.
    return plugin && (plugin.remoteCards ?? DEFAULT_CONNECTOR_PLUGINS.find(p => p.platform === platform)?.remoteCards);
  }

  /**
   * Schedules remote forwarding for a pending Keyline approval.
   * Desktop always notifies first; if the approval remains unresolved after the configured delay,
   * it is pushed to the single designated mobile IM channel.
   */
  async notifyApprovalCreated(approval: ApprovalRequest): Promise<void> {
    if (this.closed || approval.status !== "pending") return;
    // Security boundary: NEVER forward blind secret-input cards to remote IM channels
    // (prevents users from accidentally replying with plaintext secrets in Feishu/WeChat).
    if (approval.actionKind === "secret_input") return;
    if (this.remoteApprovalsById.has(approval.id) || this.pendingApprovalTimers.has(approval.id)) return;
    this.pruneStaleRemoteApprovals();

    const settings = this.readRemoteApprovalSettings();
    if (settings.mode === "disabled") return;

    const { target } = this.resolveDesignatedOwnerDmTarget(settings);
    if (!target) return;

    const unitMs = typeof this.deps.remoteApprovalDelayUnitMs === "number" && this.deps.remoteApprovalDelayUnitMs > 0
      ? this.deps.remoteApprovalDelayUnitMs
      : 1000;
    const delayMs = Math.max(0, Math.round(settings.delaySeconds * unitMs));

    if (delayMs === 0) {
      await this.dispatchRemoteApprovalNow(approval, target);
      return;
    }

    const timer = setTimeout(() => {
      this.pendingApprovalTimers.delete(approval.id);
      void this.dispatchScheduledRemoteApproval(approval.id, approval);
    }, delayMs);
    timer.unref?.();
    this.pendingApprovalTimers.set(approval.id, timer);
  }

  private async dispatchScheduledRemoteApproval(approvalId: string, fallbackApproval: ApprovalRequest): Promise<void> {
    if (this.closed) return;
    if (this.remoteApprovalsById.has(approvalId)) return;

    // Re-check live persisted approval state: skip immediately if already resolved on desktop!
    const liveApproval = this.deps.getApproval ? this.deps.getApproval(approvalId) : fallbackApproval;
    if (!liveApproval || liveApproval.status !== "pending") return;

    // Re-evaluate live designated channel at fire time in case the user changed settings during the delay window
    const settings = this.readRemoteApprovalSettings();
    const { target } = this.resolveDesignatedOwnerDmTarget(settings);
    if (!target) return;

    await this.dispatchRemoteApprovalNow(liveApproval, target);
  }

  private async dispatchRemoteApprovalNow(
    approval: ApprovalRequest,
    target: { endpoint: PlatformEndpoint; binding?: PartnerBinding; link: OwnerDmDestination },
  ): Promise<void> {
    if (this.closed || approval.status !== "pending") return;
    if (this.remoteApprovalsById.has(approval.id)) return;
    this.pruneStaleRemoteApprovals();

    const { endpoint, link } = target;
    const shortCode = `#A${this.nextRemoteApprovalSeq++}`;
    const agentName = this.deps.getAgentName(approval.agentId);
    const matterTitle = approval.rootTaskId
      ? this.deps.getMatterSummary?.(approval.rootTaskId)?.task.title?.trim() || undefined
      : undefined;
    const createdAt = Date.now();
    const existingCount = this.listPendingRemoteApprovalsForChat(endpoint.id, link.externalChatId).length;
    const totalPendingCount = existingCount + 1;
    const replyContext = this.buildProactiveReplyContext(endpoint.platform, link.metadata);
    const delivery: RemoteApprovalDelivery = {
      principal: connectorPrincipal(endpoint),
      bindingId: target.binding?.id,
      approvalId: approval.id,
      shortCode,
      approval,
      agentName,
      ...(matterTitle ? { matterTitle } : {}),
      endpointId: endpoint.id,
      platform: endpoint.platform,
      externalChatId: link.externalChatId,
      ...(link.externalThreadId ? { externalThreadId: link.externalThreadId } : {}),
      ...(replyContext ? { replyContext } : {}),
      createdAt,
    };

    const deliveries = [delivery];
    this.remoteApprovalsById.set(approval.id, deliveries);

    const promptText = formatRemoteApprovalPrompt({
      shortCode,
      approval,
      agentName,
      ...(matterTitle ? { matterTitle } : {}),
      totalPendingCount,
    });
    const cards = this.remoteCards(endpoint.platform);
    try {
      const cardPayload = cards?.approval?.({
        shortCode,
        approval,
        agentName,
        ...(matterTitle ? { matterTitle } : {}),
        totalPendingCount,
        state: "pending",
      });
      const sent = await this.sendViaEndpoint(
        endpoint.id,
        {
          externalChatId: link.externalChatId,
          ...(link.externalThreadId ? { externalThreadId: link.externalThreadId } : {}),
          sourceKind: "owner_dm",
          ...(replyContext ? { replyContext } : {}),
        },
        cardPayload
          ? { text: promptText, title: approval.title, format: "card", cardPayload }
          : { text: promptText, format: "markdown" },
      );
      if (sent.externalMessageId && cards?.isMessageId?.(sent.externalMessageId) !== false) {
        delivery.externalMessageId = sent.externalMessageId;
      }
      if (cardPayload) {
        delivery.isInteractiveCard = true;
      }
      // Race guard: if the approval was already resolved while the IM send was in-flight, immediately patch the card so stale buttons disappear.
      if (!this.remoteApprovalsById.has(approval.id) && cards?.approval && delivery.externalMessageId && this.plugins.get(endpoint.platform)?.updateMessage) {
        const latest = this.deps.getApproval?.(approval.id);
        if (latest && latest.status !== "pending") {
          const updatedCard = cards.approval({
            shortCode: delivery.shortCode,
            approval: latest,
            agentName,
            state: "resolved",
            source: "desktop",
          });
          await this.updateMessageViaEndpoint(endpoint.id, delivery.externalMessageId, {
            text: formatRemoteApprovalResolutionNotice({ shortCode: delivery.shortCode, approval: latest, source: "desktop" }),
            title: latest.title,
            format: "card",
            cardPayload: updatedCard,
          }).catch(() => {});
        }
      }
    } catch (err) {
      this.remoteApprovalsById.delete(approval.id);
      console.warn(`[connectors] remote approval push failed (${endpoint.id}):`, err);
    }
  }

  /**
   * Cancels any pending delay timer, cleans up remote approval state, and updates already-pushed
   * interactive cards in-place (or sends a concise status sync notice for non-card platforms).
   */
  async notifyApprovalResolved(
    approval: ApprovalRequest,
    source: "desktop" | "mobile" = "desktop",
  ): Promise<void> {
    this.cancelPendingApprovalTimer(approval.id);

    const deliveries = this.remoteApprovalsById.get(approval.id);
    if (!deliveries || deliveries.length === 0) return;
    // Remove synchronously before any await so concurrent notifications never duplicate
    this.remoteApprovalsById.delete(approval.id);

    if (this.closed) return;

    const chosenLabel = approval.options?.find((o) => o.id === approval.chosenOptionId)?.label;
    for (const delivery of deliveries) {
      if (!this.remoteTargetCurrent(delivery)) continue;
      const noticeText = formatRemoteApprovalResolutionNotice({
        shortCode: delivery.shortCode,
        approval,
        source,
        chosenLabel,
      });

      // Patch the original card even on expiration to remove stale buttons.
      const cards = this.remoteCards(delivery.platform);
      if (
        cards?.approval
        && delivery.isInteractiveCard
        && delivery.externalMessageId
        && this.plugins.get(delivery.platform)?.updateMessage
      ) {
        try {
          const updatedCard = cards.approval({
            shortCode: delivery.shortCode,
            approval,
            agentName: delivery.agentName,
            state: "resolved",
            source,
            chosenLabel,
          });
          await this.updateMessageViaEndpoint(
            delivery.endpointId,
            delivery.externalMessageId,
            { text: noticeText, title: approval.title, format: "card", cardPayload: updatedCard },
          );
          continue;
        } catch (err) {
          if (this.closed) return;
          console.warn(`[connectors] approval card in-place update failed (${delivery.endpointId}):`, err);
          // Fall through to text notice for non-expired decisions
        }
      }

      if (this.closed || approval.status === "expired") continue;

      const latestLink = this.store.findChannelLinkByExternal(
        delivery.endpointId,
        delivery.externalChatId,
        delivery.externalThreadId ?? "",
      );
      const replyContext = this.buildProactiveReplyContext(
        delivery.platform,
        latestLink?.metadata ?? delivery.replyContext,
      );
      try {
        await this.sendViaEndpoint(
          delivery.endpointId,
          {
            externalChatId: delivery.externalChatId,
            ...(delivery.externalThreadId ? { externalThreadId: delivery.externalThreadId } : {}),
            sourceKind: "owner_dm",
            ...(replyContext ? { replyContext } : {}),
          },
          { text: noticeText, format: "markdown" },
        );
      } catch (err) {
        console.warn(`[connectors] remote approval sync notice failed (${delivery.endpointId}):`, err);
      }
    }
  }

  private remoteTargetCurrent(delivery: RemoteApprovalDelivery | RemoteMatterHandoffDelivery) {
    const { target } = this.resolveDesignatedOwnerDmTarget(this.readRemoteApprovalSettings());
    return Boolean(target && target.endpoint.enabled && target.endpoint.platform === delivery.platform &&
      target.endpoint.id === delivery.endpointId && connectorPrincipal(target.endpoint) === delivery.principal &&
      target.link.externalChatId === delivery.externalChatId && target.link.externalThreadId === delivery.externalThreadId &&
      target.binding?.id === delivery.bindingId && (!target.binding || target.binding.enabled));
  }

  private isAuthorizedCardActionOperator(
    action: ConnectorCardActionEvent,
    target: RemoteApprovalDelivery | RemoteMatterHandoffDelivery,
  ): boolean {
    const endpoint = this.store.getEndpoint(action.endpointId);
    if (!endpoint?.enabled || target.endpointId !== action.endpointId || target.platform !== action.platform ||
        !target.isInteractiveCard || !this.remoteTargetCurrent(target) ||
        !action.externalMessageId || action.externalMessageId !== target.externalMessageId ||
        action.externalChatId !== target.externalChatId ||
        (action.externalThreadId ?? "") !== (target.externalThreadId ?? "")) return false;
    const binding = target.bindingId ? this.store.getBinding(target.bindingId) : undefined;
    const syntheticEvent: NormalizedInboundEvent = {
      externalEventId: action.eventId ?? `card-${Date.now()}`,
      platform: action.platform,
      endpointId: action.endpointId,
      sourceKind: "owner_dm",
      externalChatId: action.externalChatId ?? target.externalChatId,
      ...(action.operatorOpenId ? { senderOpenId: action.operatorOpenId } : {}),
      ...(action.operatorUnionId ? { senderCanonicalId: action.operatorUnionId } : {}),
      ...(action.operatorUserId ? { senderUserId: action.operatorUserId } : {}),
      text: "",
      mentions: [],
      mentionsBotSelf: false,
      mentionsAll: false,
      timestamp: action.timestamp,
    };
    return this.resolveIsOwnerForEndpoint(endpoint, syntheticEvent, binding);
  }

  /**
   * Handles normalized interactive card button callbacks.
   */
  async handleCardAction(action: ConnectorCardActionEvent): Promise<ConnectorCardActionResult | void> {
    if (this.closed) return;
    const klAction = typeof action.actionValue?.kl_action === "string" ? action.actionValue.kl_action.trim() : "";
    if (klAction === MATTER_HANDOFF_CARD_ACTION) {
      return this.handleMatterHandoffCardAction(action);
    }
    if (klAction !== APPROVAL_CARD_ACTION) return;

    const approvalId = typeof action.actionValue.approval_id === "string" ? action.actionValue.approval_id.trim() : "";
    if (!approvalId || !this.deps.onResolveApproval) {
      return { toast: { type: "warning", content: "该审批卡片已失效" } };
    }

    this.pruneStaleRemoteApprovals();
    const deliveries = this.remoteApprovalsById.get(approvalId);
    if (!deliveries || deliveries.length === 0) {
      return { toast: { type: "info", content: "该待拍板已处理或已过期" } };
    }

    const matchedDelivery = deliveries.find(d => d.endpointId === action.endpointId);

    if (!matchedDelivery) {
      return { toast: { type: "warning", content: "未找到对应的待拍板记录" } };
    }

    // Verify owner authorization before resolving
    if (!this.isAuthorizedCardActionOperator(action, matchedDelivery)) {
      return { toast: { type: "warning", content: "仅管理员本人可操作此拍板卡片" } };
    }

    const optionId = typeof action.actionValue.option_id === "string" && action.actionValue.option_id.trim()
      ? action.actionValue.option_id.trim()
      : undefined;
    const rawStatus = action.actionValue.status;
    const matchedOption = optionId
      ? matchedDelivery.approval.options?.find((o) => o.id === optionId)
      : undefined;
    if ((optionId && !matchedOption && matchedDelivery.approval.options?.length) ||
        (!matchedOption && rawStatus !== "approved" && rawStatus !== "rejected")) {
      return { toast: { type: "warning", content: "无效的审批操作" } };
    }
    const status: "approved" | "rejected" = rawStatus === "rejected"
      || matchedOption?.tone === "destructive"
      || optionId === "reject"
      || optionId === "cancel"
      ? "rejected"
      : "approved";
    const note = typeof action.formValue?.note === "string" && action.formValue.note.trim()
      ? action.formValue.note.trim()
      : undefined;
    const chosenLabel = matchedOption?.label
      || (typeof action.actionValue.option_label === "string" && action.actionValue.option_label.trim()
        ? action.actionValue.option_label.trim()
        : undefined)
      || (status === "approved" ? "已批准" : "已拒绝");

    if (this.resolvingRemoteApprovals.has(approvalId)) {
      return { toast: { type: "info", content: "正在处理该待拍板" } };
    }
    this.resolvingRemoteApprovals.add(approvalId);
    try {
      const result = await this.deps.onResolveApproval(
        approvalId,
        status,
        note,
        optionId,
        "mobile",
      );
      if (this.remoteApprovalsById.has(approvalId)) {
        if (result && typeof result === "object" && "id" in result && "status" in result) {
          await this.notifyApprovalResolved(result as ApprovalRequest, "mobile");
        } else {
          await this.notifyApprovalResolved(
            {
              ...matchedDelivery.approval,
              status,
              ...(optionId ? { chosenOptionId: optionId } : {}),
              ...(note ? { decisionNote: note } : {}),
            },
            "mobile",
          );
        }
      }
      return {
        toast: {
          type: "success",
          content: `${status === "approved" ? "已批准" : "已驳回"}：${chosenLabel}`,
        },
      };
    } catch (err) {
      this.remoteApprovalsById.delete(approvalId);
      console.warn(`[connectors] card approval resolution failed (${approvalId}):`, err);
      return { toast: { type: "info", content: "该待拍板已处理" } };
    } finally {
      this.resolvingRemoteApprovals.delete(approvalId);
    }
  }

  private async handleMatterHandoffCardAction(
    action: ConnectorCardActionEvent,
  ): Promise<ConnectorCardActionResult> {
    const rootTaskId = typeof action.actionValue.root_task_id === "string"
      ? action.actionValue.root_task_id.trim()
      : "";
    const rawKind = typeof action.actionValue.action_kind === "string"
      ? action.actionValue.action_kind.trim()
      : "";
    if (
      !rootTaskId
      || (rawKind !== "close" && rawKind !== "wait" && rawKind !== "approve_staged")
      || !this.deps.onSetMatterDisposition
    ) {
      return { toast: { type: "warning", content: "该任务卡片已失效" } };
    }

    const delivery = this.remoteHandoffsByTaskId.get(rootTaskId);
    if (!delivery) {
      return { toast: { type: "info", content: "该待处理任务已处理或已过期" } };
    }
    if (delivery.createdAt < Date.now() - 24 * 60 * 60 * 1000 || delivery.endpointId !== action.endpointId) {
      return { toast: { type: "warning", content: "未找到对应的待处理任务" } };
    }
    if (action.externalMessageId && delivery.externalMessageId && action.externalMessageId !== delivery.externalMessageId) {
      return { toast: { type: "info", content: "该卡片已有更新，请查看最新消息" } };
    }
    if (!this.isAuthorizedCardActionOperator(action, delivery)) {
      return { toast: { type: "warning", content: "仅管理员本人可操作此任务卡片" } };
    }

    const note = typeof action.formValue?.note === "string" && action.formValue.note.trim()
      ? action.formValue.note.trim()
      : undefined;
    const shortTitle = delivery.taskTitle.replace(/\s+/g, " ").trim().slice(0, 28);

    if (rawKind === "approve_staged") {
      if (!this.deps.onApproveStagedActionsForMatter) {
        return { toast: { type: "warning", content: "当前版本暂不支持远程执行收尾动作" } };
      }
      try {
        const res = await this.deps.onApproveStagedActionsForMatter(rootTaskId, "mobile");
        const summaryNote = res.failedCount > 0
          ? `已执行 ${res.executedCount} 项，${res.failedCount} 项失败（请在桌面端重试）`
          : `已执行 ${res.executedCount} 项收尾动作并完结`;
        if (this.remoteHandoffsByTaskId.has(rootTaskId)) {
          await this.notifyMatterHandoffHandled(rootTaskId, {
            outcome: res.failedCount > 0 ? "handled" : "close",
            source: "mobile",
            note: summaryNote,
          });
        }
        return {
          toast: {
            type: res.failedCount > 0 ? "warning" : "success",
            content: `${summaryNote}：${shortTitle}`,
          },
        };
      } catch (err) {
        console.warn(`[connectors] card approve_staged failed (${rootTaskId}):`, err);
        return { toast: { type: "warning", content: "执行收尾动作失败，请在桌面端查看" } };
      }
    }

    const disposition: MatterDisposition = rawKind === "close" ? "closed" : "waiting";

    try {
      await this.deps.onSetMatterDisposition(rootTaskId, disposition, note, "mobile");
      if (this.remoteHandoffsByTaskId.has(rootTaskId)) {
        await this.notifyMatterHandoffHandled(rootTaskId, {
          outcome: rawKind,
          source: "mobile",
          ...(note ? { note } : {}),
        });
      }
      return {
        toast: {
          type: "success",
          content: rawKind === "close"
            ? `已标记完成：${shortTitle}`
            : `已移入等待中：${shortTitle}`,
        },
      };
    } catch (err) {
      await this.notifyMatterHandoffHandled(rootTaskId, { outcome: "handled", source: "mobile" });
      console.warn(`[connectors] card handoff action failed (${rootTaskId}):`, err);
      return { toast: { type: "info", content: "该任务状态已变化" } };
    }
  }

  private async tryHandleOwnerApprovalReply(
    event: NormalizedInboundEvent,
    channelLink: OwnerDmDestination,
  ): Promise<boolean> {
    if (event.sourceKind !== "owner_dm" || !this.deps.onResolveApproval) return false;
    const pending = this.listPendingRemoteApprovalsForChat(channelLink.endpointId, channelLink.externalChatId);
    if (pending.length === 0) return false;
    // Do not hijack messages carrying media attachments unless an explicit approval code was prefixed
    if (event.attachments?.length && !/^\s*[#＃]?A?\d+[\s:：,，、\-]/i.test(event.text)) {
      return false;
    }
    const match = parseOwnerApprovalReply(event.text, pending);
    if (!match) return false;

    if (this.resolvingRemoteApprovals.has(match.approvalId)) return true;
    this.resolvingRemoteApprovals.add(match.approvalId);
    try {
      const result = await this.deps.onResolveApproval(
        match.approvalId,
        match.status,
        match.note,
        match.chosenOptionId,
        "mobile",
      );
      if (this.remoteApprovalsById.has(match.approvalId)) {
        if (result && typeof result === "object" && "id" in result && "status" in result) {
          await this.notifyApprovalResolved(result as ApprovalRequest, "mobile");
        } else {
          this.remoteApprovalsById.delete(match.approvalId);
        }
      }
      return true;
    } catch (err) {
      // Already resolved/expired or invalid state: clean stale entry and avoid triggering a spurious turn
      this.remoteApprovalsById.delete(match.approvalId);
      console.warn(`[connectors] mobile approval resolution failed (${match.approvalId}):`, err);
      return true;
    } finally {
      this.resolvingRemoteApprovals.delete(match.approvalId);
    }
  }

  private cancelPendingHandoffTimer(rootTaskId: string): void {
    const timer = this.pendingHandoffTimers.get(rootTaskId);
    if (timer) {
      clearTimeout(timer);
      this.pendingHandoffTimers.delete(rootTaskId);
    }
  }

  /**
   * Schedules away-from-desk mobile IM forwarding when a task enters `needs_action`.
   * Skips automatically if the user views or handles the task on desktop before the delay expires.
   */
  async notifyMatterHandoffReady(matter: MatterSummary): Promise<void> {
    if (this.closed) return;
    const rootTaskId = matter.task.id;
    const deliveredAt = matter.lastDeliveredAt ?? matter.task.updatedAt;
    const existing = this.remoteHandoffsByTaskId.get(rootTaskId);
    if (existing && existing.deliveredAt >= deliveredAt) return;

    const settings = this.readRemoteApprovalSettings();
    if (settings.mode === "disabled" || settings.syncMatterHandoffs === false) return;
    const { target } = this.resolveDesignatedOwnerDmTarget(settings);
    if (!target) return;

    this.cancelPendingHandoffTimer(rootTaskId);
    const unitMs = typeof this.deps.remoteApprovalDelayUnitMs === "number" && this.deps.remoteApprovalDelayUnitMs > 0
      ? this.deps.remoteApprovalDelayUnitMs
      : 1000;
    const delaySec = settings.handoffDelaySeconds ?? 120;
    const delayMs = Math.max(0, Math.round(delaySec * unitMs));

    if (delayMs === 0) {
      await this.dispatchRemoteMatterHandoffNow(matter, target);
      return;
    }

    const timer = setTimeout(() => {
      this.pendingHandoffTimers.delete(rootTaskId);
      void this.dispatchScheduledMatterHandoff(rootTaskId, deliveredAt, matter, 0);
    }, delayMs);
    timer.unref?.();
    this.pendingHandoffTimers.set(rootTaskId, timer);
  }

  private async patchMatterHandoffCard(
    delivery: RemoteMatterHandoffDelivery,
    options: {
      outcome: RemoteMatterHandoffResolutionKind;
      source: "desktop" | "mobile";
      note?: string;
    },
  ): Promise<void> {
    const cards = this.remoteCards(delivery.platform);
    if (
      this.closed
      || !cards?.handoff
      || !delivery.isInteractiveCard
      || !delivery.externalMessageId
      || !this.plugins.get(delivery.platform)?.updateMessage
    ) {
      return;
    }
    try {
      const updatedCard = cards.handoff({
        shortCode: delivery.shortCode,
        rootTaskId: delivery.rootTaskId,
        taskTitle: delivery.taskTitle,
        matterPhase: delivery.matterPhase,
        bossSummary: delivery.bossSummary,
        agentName: delivery.agentName,
        state: "resolved",
        outcome: options.outcome,
        source: options.source,
        ...(options.note ? { note: options.note } : {}),
      });
      const noticeText = formatRemoteMatterHandoffResolutionNotice({
        shortCode: delivery.shortCode,
        taskTitle: delivery.taskTitle,
        outcome: options.outcome,
        source: options.source,
        ...(options.note ? { note: options.note } : {}),
      });
      await this.updateMessageViaEndpoint(
        delivery.endpointId,
        delivery.externalMessageId,
        { text: noticeText, title: delivery.taskTitle, format: "card", cardPayload: updatedCard },
      );
    } catch (err) {
      if (this.closed) return;
      console.warn(`[connectors] handoff card in-place update failed (${delivery.endpointId}):`, err);
    }
  }

  async notifyMatterHandoffHandled(
    rootTaskId: string,
    options?: {
      outcome?: RemoteMatterHandoffResolutionKind;
      source?: "desktop" | "mobile";
      note?: string;
    },
  ): Promise<void> {
    this.cancelPendingHandoffTimer(rootTaskId);
    const delivery = this.remoteHandoffsByTaskId.get(rootTaskId);
    if (!delivery) return;
    // Remove synchronously before any await so concurrent notifications never duplicate
    this.remoteHandoffsByTaskId.delete(rootTaskId);
    await this.patchMatterHandoffCard(delivery, {
      outcome: options?.outcome ?? "handled",
      source: options?.source ?? "desktop",
      ...(options?.note ? { note: options.note } : {}),
    });
  }

  private async dispatchScheduledMatterHandoff(
    rootTaskId: string,
    expectedDeliveredAt: number,
    fallbackMatter: MatterSummary,
    retryCount: number,
  ): Promise<void> {
    if (this.closed) return;
    const live = this.deps.getMatterSummary ? this.deps.getMatterSummary(rootTaskId) : fallbackMatter;
    if (!live) return;
    const disposition = live.disposition ?? (live.matterPhase === "completed" || live.matterPhase === "stopped" || live.matterPhase === "needs_boss" || live.matterPhase === "interrupted" ? "needs_action" : "in_progress");
    if (disposition !== "needs_action") return;
    // Skip if already viewed on desktop after delivery
    if (live.lastViewedAt && live.lastViewedAt >= expectedDeliveredAt) return;

    const settings = this.readRemoteApprovalSettings();
    if (settings.mode === "disabled" || settings.syncMatterHandoffs === false) return;
    const { target } = this.resolveDesignatedOwnerDmTarget(settings);
    if (!target) return;

    // If user is actively typing on desktop right now (idle < 10s), defer once instead of interrupting phone
    const idleReader = this.deps.getDesktopIdleSeconds ?? getDesktopIdleSeconds;
    const idleSec = await idleReader().catch(() => null);
    if (idleSec !== null && idleSec < 10 && retryCount === 0) {
      const unitMs = typeof this.deps.remoteApprovalDelayUnitMs === "number" && this.deps.remoteApprovalDelayUnitMs > 0
        ? this.deps.remoteApprovalDelayUnitMs
        : 1000;
      const delayMs = Math.max(100, Math.round((settings.handoffDelaySeconds ?? 120) * unitMs));
      const timer = setTimeout(() => {
        this.pendingHandoffTimers.delete(rootTaskId);
        void this.dispatchScheduledMatterHandoff(rootTaskId, expectedDeliveredAt, live, 1);
      }, delayMs);
      timer.unref?.();
      this.pendingHandoffTimers.set(rootTaskId, timer);
      return;
    }

    await this.dispatchRemoteMatterHandoffNow(live, target);
  }

  private async dispatchRemoteMatterHandoffNow(
    matter: MatterSummary,
    target: { endpoint: PlatformEndpoint; binding?: PartnerBinding; link: OwnerDmDestination },
  ): Promise<void> {
    if (this.closed) return;
    const rootTaskId = matter.task.id;
    const deliveredAt = matter.lastDeliveredAt ?? matter.task.updatedAt;
    const existing = this.remoteHandoffsByTaskId.get(rootTaskId);
    const shortCode = existing?.shortCode ?? `#T${this.nextRemoteHandoffSeq++}`;
    const stagedActionsPreview = this.deps.getMatterStagedActionsPreview?.(rootTaskId) ?? [];
    const options = buildRemoteHandoffOptions(stagedActionsPreview.length);
    const agentName = this.deps.getAgentName(matter.ownerAgentId);
    const existingOtherCount = this.listPendingRemoteHandoffsForChat(
      target.endpoint.id,
      target.link.externalChatId,
    ).filter((item) => item.rootTaskId !== rootTaskId).length;
    const totalPendingCount = existingOtherCount + 1;
    const replyContext = this.buildProactiveReplyContext(target.endpoint.platform, target.link.metadata);
    const delivery: RemoteMatterHandoffDelivery = {
      principal: connectorPrincipal(target.endpoint),
      bindingId: target.binding?.id,
      rootTaskId,
      shortCode,
      taskTitle: matter.task.title,
      matterPhase: matter.matterPhase,
      ...(matter.bossSummary ? { bossSummary: matter.bossSummary } : {}),
      agentName,
      options,
      endpointId: target.endpoint.id,
      platform: target.endpoint.platform,
      externalChatId: target.link.externalChatId,
      ...(target.link.externalThreadId ? { externalThreadId: target.link.externalThreadId } : {}),
      ...(replyContext ? { replyContext } : {}),
      deliveredAt,
      createdAt: Date.now(),
    };
    this.remoteHandoffsByTaskId.set(rootTaskId, delivery);

    const promptText = formatRemoteMatterHandoffPrompt({
      shortCode,
      matter,
      agentName,
      options,
    });
    const cards = this.remoteCards(target.endpoint.platform);
    try {
      const cardPayload = cards?.handoff?.({
        shortCode,
        rootTaskId,
        taskTitle: matter.task.title,
        matterPhase: matter.matterPhase,
        bossSummary: matter.bossSummary,
        agentName,
        ...(stagedActionsPreview.length > 0 ? { stagedActionsPreview } : {}),
        options,
        totalPendingCount,
        state: "pending",
      });
      const sent = await this.sendViaEndpoint(
        target.endpoint.id,
        {
          externalChatId: target.link.externalChatId,
          ...(target.link.externalThreadId ? { externalThreadId: target.link.externalThreadId } : {}),
          sourceKind: "owner_dm",
          ...(replyContext ? { replyContext } : {}),
        },
        cardPayload
          ? { text: promptText, title: matter.task.title, format: "card", cardPayload }
          : { text: promptText, format: "markdown" },
      );
      if (sent.externalMessageId && cards?.isMessageId?.(sent.externalMessageId) !== false) {
        delivery.externalMessageId = sent.externalMessageId;
      }
      if (cardPayload) {
        delivery.isInteractiveCard = true;
      }
      // If an older interactive card for this same task existed, clear its stale buttons now that the newer card landed.
      if (
        existing
        && existing.isInteractiveCard
        && existing.externalMessageId
        && existing.externalMessageId !== delivery.externalMessageId
      ) {
        void this.patchMatterHandoffCard(existing, { outcome: "superseded", source: "desktop" });
      }
      // Race guard: if the matter was already handled/viewed while the IM send was in-flight, immediately patch the card so stale buttons disappear.
      if (
        this.remoteHandoffsByTaskId.get(rootTaskId) !== delivery
        && cardPayload
        && delivery.externalMessageId
      ) {
        const latest = this.deps.getMatterSummary?.(rootTaskId);
        const raceOutcome: RemoteMatterHandoffResolutionKind = latest?.disposition === "closed"
          ? "close"
          : latest?.disposition === "waiting"
            ? "wait"
            : latest?.disposition === "in_progress"
              ? "followup"
              : (latest?.lastViewedAt && latest.lastViewedAt >= deliveredAt)
                ? "viewed"
                : "handled";
        await this.patchMatterHandoffCard(delivery, {
          outcome: raceOutcome,
          source: "desktop",
          ...(latest?.waitingMeta?.reason ? { note: latest.waitingMeta.reason } : {}),
        });
      }
    } catch (err) {
      if (this.remoteHandoffsByTaskId.get(rootTaskId) === delivery) {
        this.remoteHandoffsByTaskId.delete(rootTaskId);
      }
      console.warn(`[connectors] remote handoff push failed (${target.endpoint.id}):`, err);
    }
  }

  private listPendingRemoteHandoffsForChat(
    endpointId: string,
    externalChatId: string,
  ): PendingRemoteMatterHandoffRef[] {
    const out: PendingRemoteMatterHandoffRef[] = [];
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const [taskId, d] of this.remoteHandoffsByTaskId.entries()) {
      if (d.createdAt < cutoff) {
        this.remoteHandoffsByTaskId.delete(taskId);
        continue;
      }
      if (d.endpointId === endpointId && d.externalChatId === externalChatId && this.remoteTargetCurrent(d)) {
        out.push({
          shortCode: d.shortCode,
          rootTaskId: d.rootTaskId,
          taskTitle: d.taskTitle,
          agentName: d.agentName,
          options: d.options,
          createdAt: d.createdAt,
        });
      }
    }
    return out;
  }

  private async replyInOwnerDm(
    endpoint: PlatformEndpoint,
    channelLink: OwnerDmDestination,
    replyToMessageId: string | undefined,
    text: string,
    replyContext?: Record<string, unknown>,
  ): Promise<void> {
    await this.sendViaEndpoint(
      endpoint.id,
      {
        externalChatId: channelLink.externalChatId,
        ...(channelLink.externalThreadId ? { externalThreadId: channelLink.externalThreadId } : {}),
        ...(replyToMessageId ? { replyToMessageId } : {}),
        sourceKind: "owner_dm",
        ...(replyContext ? { replyContext } : {}),
      },
      { text, format: "markdown" },
    );
  }

  private async tryHandleOwnerRemoteCommand(
    event: NormalizedInboundEvent,
    channelLink: OwnerDmDestination,
    endpoint: PlatformEndpoint,
    binding?: PartnerBinding,
  ): Promise<boolean> {
    const cmd = parseOwnerRemoteCommand(event.text);
    if (!cmd) return false;
    const replyContext = event.replyContext ?? this.buildProactiveReplyContext(endpoint.platform, channelLink.metadata);

    if (cmd.kind === "status" && this.deps.listMattersForRemote) {
      const matters = this.deps.listMattersForRemote();
      const shortCodes = new Map<string, string>();
      for (const h of this.listPendingRemoteHandoffsForChat(endpoint.id, channelLink.externalChatId)) {
        shortCodes.set(h.rootTaskId, h.shortCode);
      }
      const reply = formatRemotePlateSummary(matters, (id) => this.deps.getAgentName(id), shortCodes);
      await this.replyInOwnerDm(endpoint, channelLink, event.externalMessageId, reply, replyContext);
      return true;
    }

    if (cmd.kind === "digest" && this.deps.listMattersForRemote) {
      const matters = this.deps.listMattersForRemote();
      const reply = formatRemoteDigestSummary(matters, (id) => this.deps.getAgentName(id));
      await this.replyInOwnerDm(endpoint, channelLink, event.externalMessageId, reply, replyContext);
      return true;
    }

    if (cmd.kind === "stop" && this.deps.onStopMatter) {
      const res = await this.deps.onStopMatter(cmd.query);
      await this.replyInOwnerDm(endpoint, channelLink, event.externalMessageId, res.message, replyContext);
      return true;
    }

    if (cmd.kind === "create_task" && this.deps.onCreateMobileTask) {
      const downloaded = event.attachments?.length
        ? await this.downloadInboundAttachments(endpoint, event.attachments)
        : [];
      const created = await this.deps.onCreateMobileTask({
        text: cmd.text,
        ...(binding?.agentId ? { agentId: binding.agentId } : {}),
        ...(downloaded.length > 0 ? { attachments: downloaded } : {}),
      });
      const reply = `✅ 已新建后台任务「${created.title}」${created.ownerName ? `（负责人：${created.ownerName}）` : ""}，推进完成后会同步给你。`;
      await this.replyInOwnerDm(endpoint, channelLink, event.externalMessageId, reply, replyContext);
      return true;
    }

    return false;
  }

  private async tryHandleOwnerHandoffReply(
    event: NormalizedInboundEvent,
    channelLink: OwnerDmDestination,
    endpoint: PlatformEndpoint,
  ): Promise<boolean> {
    const pending = this.listPendingRemoteHandoffsForChat(channelLink.endpointId, channelLink.externalChatId);
    if (pending.length === 0) return false;
    if (event.attachments?.length && !/^\s*[#＃]?T\d+[\s:：,，、\-]/i.test(event.text)) {
      return false;
    }
    const match = parseOwnerHandoffReply(event.text, pending);
    if (!match) return false;
    const replyContext = event.replyContext ?? this.buildProactiveReplyContext(endpoint.platform, channelLink.metadata);

    try {
      if (match.kind === "approve_staged" && this.deps.onApproveStagedActionsForMatter) {
        const res = await this.deps.onApproveStagedActionsForMatter(match.rootTaskId, "mobile");
        const summaryNote = res.failedCount > 0
          ? `已执行 ${res.executedCount} 项，${res.failedCount} 项失败`
          : `已执行 ${res.executedCount} 项收尾动作并完结`;
        if (this.remoteHandoffsByTaskId.has(match.rootTaskId)) {
          await this.notifyMatterHandoffHandled(match.rootTaskId, {
            outcome: res.failedCount > 0 ? "handled" : "close",
            source: "mobile",
            note: summaryNote,
          });
        }
        await this.replyInOwnerDm(
          endpoint,
          channelLink,
          event.externalMessageId,
          `⚡ [${match.shortCode}] 「${match.taskTitle}」${summaryNote}。`,
          replyContext,
        );
        return true;
      }
      if (match.kind === "close" && this.deps.onSetMatterDisposition) {
        await this.deps.onSetMatterDisposition(match.rootTaskId, "closed", match.note, "mobile");
        if (this.remoteHandoffsByTaskId.has(match.rootTaskId)) {
          await this.notifyMatterHandoffHandled(match.rootTaskId, {
            outcome: "close",
            source: "mobile",
            ...(match.note ? { note: match.note } : {}),
          });
        }
        await this.replyInOwnerDm(
          endpoint,
          channelLink,
          event.externalMessageId,
          `✅ [${match.shortCode}] 已将「${match.taskTitle}」标记完成。`,
          replyContext,
        );
        return true;
      }
      if (match.kind === "wait" && this.deps.onSetMatterDisposition) {
        await this.deps.onSetMatterDisposition(match.rootTaskId, "waiting", match.note, "mobile");
        if (this.remoteHandoffsByTaskId.has(match.rootTaskId)) {
          await this.notifyMatterHandoffHandled(match.rootTaskId, {
            outcome: "wait",
            source: "mobile",
            ...(match.note ? { note: match.note } : {}),
          });
        }
        await this.replyInOwnerDm(
          endpoint,
          channelLink,
          event.externalMessageId,
          `⏸ [${match.shortCode}] 已将「${match.taskTitle}」移入等待中${match.note ? `（${match.note}）` : ""}。`,
          replyContext,
        );
        return true;
      }
      if (match.kind === "followup" && match.note && this.deps.onInstructMatter) {
        await this.deps.onInstructMatter(match.rootTaskId, match.note, "mobile");
        if (this.remoteHandoffsByTaskId.has(match.rootTaskId)) {
          await this.notifyMatterHandoffHandled(match.rootTaskId, {
            outcome: "followup",
            source: "mobile",
            note: match.note,
          });
        }
        await this.replyInOwnerDm(
          endpoint,
          channelLink,
          event.externalMessageId,
          `▶ [${match.shortCode}] 已将补充要求派发给「${match.taskTitle}」继续推进。`,
          replyContext,
        );
        return true;
      }
      return false;
    } catch (err) {
      await this.notifyMatterHandoffHandled(match.rootTaskId, { outcome: "handled", source: "mobile" });
      console.warn(`[connectors] mobile handoff action failed (${match.rootTaskId}):`, err);
      await this.replyInOwnerDm(
        endpoint,
        channelLink,
        event.externalMessageId,
        `⚠ [${match.shortCode}] 操作未完成：${err instanceof Error ? err.message : "任务状态已变化"}`,
        replyContext,
      ).catch(() => {});
      return true;
    }
  }

  private async startTypingIndicator(
    endpoint: PlatformEndpoint,
    externalChatId: string,
    externalMessageId: string,
    replyContext?: Record<string, unknown>,
  ): Promise<string | null> {
    const plugin = this.plugins.get(endpoint.platform);
    if (!plugin?.beginTypingIndicator) return null;
    try {
      const ctx = await this.buildPluginContext(endpoint);
      return await plugin.beginTypingIndicator(ctx, {
        externalChatId,
        externalMessageId,
        ...(replyContext ? { replyContext } : {}),
      });
    } catch {
      return null;
    }
  }

  private async clearTypingIndicator(
    endpoint: PlatformEndpoint,
    externalChatId: string,
    externalMessageId: string,
    handle: string,
    replyContext?: Record<string, unknown>,
  ): Promise<void> {
    const plugin = this.plugins.get(endpoint.platform);
    if (!plugin?.endTypingIndicator) return;
    try {
      const ctx = await this.buildPluginContext(endpoint);
      await plugin.endTypingIndicator(ctx, {
        externalChatId,
        externalMessageId,
        handle,
        ...(replyContext ? { replyContext } : {}),
      });
    } catch {
      // Best-effort cleanup
    }
  }

  /** Returns other Keyline partners currently sharing the same external group chat. */
  listSameGroupPeers(viewerAgentId: string, viewerChannelId: string): SameGroupPeerInfo[] {
    const link = this.store.findChannelLinkByChannelId(viewerChannelId);
    if (!link || link.sourceKind !== "group") return [];
    const peerLinks = this.store.listChannelLinksInExternalChat(link.platform, link.externalChatId);
    const seen = new Set<string>([viewerAgentId]);
    const peers: SameGroupPeerInfo[] = [];

    for (const peerLink of peerLinks) {
      if (seen.has(peerLink.agentId)) continue;
      const peerBinding = this.store.listBindingsForAgent(peerLink.agentId)
        .find((b) => b.endpointId === peerLink.endpointId && b.enabled);
      if (!peerBinding) continue;
      seen.add(peerLink.agentId);
      const alias = this.store.findAliasForManagedAgentInEndpoint(link.endpointId, peerLink.agentId);
      const peerEndpoint = this.store.getEndpoint(peerLink.endpointId);
      peers.push({
        agentId: peerLink.agentId,
        agentName: this.deps.getAgentName(peerLink.agentId),
        endpointId: peerLink.endpointId,
        peerOpenIdInViewerApp: alias?.externalOpenId ?? peerEndpoint?.externalActorId,
        canRelayInGroup: peerBinding.relayPolicy.allowInGroupRelay,
      });
    }
    return peers;
  }

  /**
   * Executes a Gateway-enforced bounded in-group relay from Partner A to Partner B.
   * Issues a single-use relay_token BEFORE sending so Partner B's LoopGuard authorizes the hop.
   */
  async executeGroupRelay(params: {
    fromAgentId: string;
    fromChannelId: string;
    toAgentId: string;
    message: string;
    handoffSummary?: string;
    activeRelay?: RelayRuntimeContext;
    rootHumanMessageId?: string;
  }): Promise<{
    ok: boolean;
    chainId: string;
    hopCount: number;
    maxHops: number;
    remainingHops: number;
    externalMessageId: string;
  }> {
    if (params.fromAgentId === params.toAgentId) {
      throw new Error("不能在群里接力给自己。");
    }
    const link = this.store.findChannelLinkByChannelId(params.fromChannelId);
    if (!link || link.sourceKind !== "group") {
      throw new Error("当前对话不是外部群聊，无法发起群内接力。");
    }
    const fromBinding = this.store.listBindingsForAgent(params.fromAgentId)
      .find((b) => b.endpointId === link.endpointId && b.enabled);
    if (!fromBinding || !fromBinding.relayPolicy.allowInGroupRelay) {
      throw new Error("当前伙伴连接未开启「允许群内有限跳数接力」。");
    }

    const peer = this.listSameGroupPeers(params.fromAgentId, params.fromChannelId)
      .find((p) => p.agentId === params.toAgentId);
    if (!peer || !peer.canRelayInGroup) {
      throw new Error(`目标伙伴「${this.deps.getAgentName(params.toAgentId)}」未加入同一外部群聊或未开启群内接力。请改用 Keyline 内部协作（team_create_task / team_handoff）。`);
    }

    const maxHops = Math.min(
      MAX_HARD_GROUP_RELAY_HOPS,
      params.activeRelay?.maxHops ?? fromBinding.relayPolicy.maxGroupRelayHops,
    );
    const currentHop = params.activeRelay?.hopCount ?? 0;
    const nextHop = currentHop + 1;
    if (nextHop > maxHops) {
      throw new Error(`已达到群内接力最大跳数上限 (${maxHops})，请直接总结回复，不可继续接力。`);
    }

    const visited = [...new Set([...(params.activeRelay?.visitedAgentIds ?? [params.fromAgentId])])];
    if (visited.includes(params.toAgentId)) {
      throw new Error(`伙伴「${peer.agentName}」已在本轮接力链中发言，为防死循环已拦截回跳。`);
    }

    const cooldownMs = fromBinding.relayPolicy.cooldownMs ?? 3_000;
    const chatCooldownKey = `${link.platform}:${link.externalChatId}`;
    const lastAt = this.lastRelayAtByChat.get(chatCooldownKey) ?? 0;
    if (cooldownMs > 0 && Date.now() - lastAt < cooldownMs) {
      throw new Error("该群接力过于频繁，已触发防风暴冷却保护。");
    }

    // Attempt to resolve peer open_id in viewer's app scope if missing
    let peerOpenId = peer.peerOpenIdInViewerApp;
    const fromEndpoint = this.store.getEndpoint(link.endpointId);
    if (!peerOpenId && fromEndpoint) {
      const plugin = this.getPlugin(link.platform);
      if (plugin.syncChatMembers) {
        try {
          const ctx = await this.buildPluginContext(fromEndpoint);
          const members = await plugin.syncChatMembers(ctx, link.externalChatId);
          const matched = members.find((m) => m.name === peer.agentName);
          if (matched?.openId) {
            peerOpenId = matched.openId;
            this.store.upsertActorAlias({
              platform: link.platform,
              endpointId: link.endpointId,
              externalOpenId: matched.openId,
              managedAgentId: peer.agentId,
              displayName: matched.name,
            });
          }
        } catch { /* non-fatal */ }
      }
    }

    const rootHumanMessageId = params.activeRelay?.rootHumanMessageId
      ?? params.rootHumanMessageId
      ?? `human-${randomUUID().slice(0, 8)}`;

    // Create active relay token BEFORE outbound network call so fast WS echo finds it immediately
    const chain = this.store.createRelayChain({
      platform: link.platform,
      externalChatId: link.externalChatId,
      rootHumanMessageId,
      fromAgentId: params.fromAgentId,
      toAgentId: params.toAgentId,
      hopCount: nextHop,
      maxHops,
      visitedAgentIds: [...visited, params.toAgentId],
      handoffSummary: params.handoffSummary,
    });
    this.lastRelayAtByChat.set(chatCooldownKey, Date.now());

    try {
      const sent = await this.sendViaEndpoint(
        link.endpointId,
        {
          externalChatId: link.externalChatId,
          externalThreadId: link.externalThreadId,
          sourceKind: "group",
          replyContext: link.metadata,
        },
        {
          text: params.message,
          format: "text",
          mentions: peerOpenId ? [{ openId: peerOpenId, name: peer.agentName }] : undefined,
        },
        () => {
          if (!fromEndpoint || !this.assertReplyBinding(fromEndpoint, fromBinding, link).relayPolicy.allowInGroupRelay)
            throw new Error("原群聊接力权限已失效。");
        },
      );
      this.store.updateRelaySentMessageId(chain.id, sent.externalMessageId);
      return {
        ok: true,
        chainId: chain.id,
        hopCount: nextHop,
        maxHops,
        remainingHops: Math.max(0, maxHops - nextHop),
        externalMessageId: sent.externalMessageId,
      };
    } catch (error) {
      this.store.cancelActiveRelayChainsForChat(link.platform, link.externalChatId);
      throw error;
    }
  }

  platformSupportsThreads(platform: ConnectorPlatform): boolean {
    return Boolean(this.plugins.get(platform)?.capabilities.outbound.supportsThreads);
  }

  private prepareOutboundMessage(message: OutboundMessage): OutboundMessage {
    if (!this.deps.resolveToolEmbed || !message.text) return message;
    const lower = message.text.toLowerCase();
    if (!lower.includes("embedid") && !lower.includes("keyline-tool") && !lower.includes("a2ui-tool")) {
      return message;
    }
    const nextText = renderInlineBlocksForExternalText(message.text, {
      resolveToolEmbed: this.deps.resolveToolEmbed,
    });
    return nextText === message.text ? message : { ...message, text: nextText };
  }

  /** Read one authorized origin and, optionally, its own thread without exposing credentials. */
  async readMessageViaEndpoint(endpointId: string, platform: ConnectorPlatform, messageId: string, includeThread = false) {
    const endpoint = this.store.getEndpoint(endpointId);
    if (this.closed || !endpoint?.enabled || endpoint.platform !== platform) throw new Error("账号与平台不匹配或已停用。");
    const plugin = this.getPlugin(platform);
    if (!plugin.fetchMessage) throw new Error("该连接器不支持读取平台消息。");
    const ctx = await this.buildPluginContext(endpoint);
    await this.checkPersonalAccount(plugin, ctx);
    this.assertDispatchCurrent(endpoint, plugin);
    const message = await plugin.fetchMessage(ctx, messageId);
    if (!message || message.externalMessageId !== messageId || !message.externalChatId) {
      throw new Error("无法核对原消息，请检查授权或消息是否已撤回。");
    }
    const thread = includeThread && message.externalThreadId && plugin.fetchThreadMessages
      ? await plugin.fetchThreadMessages(ctx, message.externalThreadId, { externalChatId: message.externalChatId, limit: 30 })
      : [];
    this.assertDispatchCurrent(endpoint, plugin);
    return {
      message,
      thread: thread.filter(item => item.externalChatId === message.externalChatId &&
        item.externalThreadId === message.externalThreadId),
    };
  }

  private outboundPrincipal(endpoint: PlatformEndpoint) {
    return connectorPrincipal(endpoint);
  }

  private bindingScope(endpoint: PlatformEndpoint, binding: PartnerBinding) {
    return createHash("sha256").update(JSON.stringify([
      binding.id, binding.agentId, binding.createdAt, binding.scope, binding.modes,
      endpoint.config.ownerCanonicalIds, endpoint.config.ownerOpenIds,
    ])).digest("hex");
  }

  assertActiveBinding(binding: PartnerBinding) {
    const current = this.store.getBinding(binding.id);
    if (!current?.enabled || current.endpointId !== binding.endpointId || current.agentId !== binding.agentId ||
        current.updatedAt !== binding.updatedAt || current.outboundPolicy === "read_only" ||
        current.outboundPolicy !== binding.outboundPolicy || JSON.stringify(current.scope) !== JSON.stringify(binding.scope))
      throw new Error("原绑定或外发权限已变更，请重新确认。");
  }

  private assertReplyBinding(endpoint: PlatformEndpoint, binding: PartnerBinding, link: ExternalChannelLink) {
    const current = this.store.getBinding(binding.id);
    const currentEndpoint = this.store.getEndpoint(endpoint.id);
    const currentLink = this.store.findChannelLinkByChannelId(link.channelId);
    if (!current?.enabled || current.endpointId !== endpoint.id || !currentEndpoint?.enabled ||
        connectorPrincipal(endpoint) !== connectorPrincipal(currentEndpoint) ||
        this.bindingScope(endpoint, binding) !== this.bindingScope(currentEndpoint, current) ||
        currentLink?.id !== link.id || currentLink.agentId !== current.agentId ||
        currentLink.endpointId !== endpoint.id || currentLink.externalChatId !== link.externalChatId ||
        currentLink.externalThreadId !== link.externalThreadId || currentLink.sourceKind !== link.sourceKind) {
      throw new Error("原会话的发送授权已失效。");
    }
    return current;
  }

  private assertDispatchCurrent(expected: PlatformEndpoint, plugin: ConnectorPlugin) {
    const current = this.store.getEndpoint(expected.id);
    if (this.closed || !current?.enabled || this.plugins.get(expected.platform) !== plugin || !this.store.matchesChatOrigin(current) ||
        connectorPrincipal(expected) !== connectorPrincipal(current) || current.credentialKey !== expected.credentialKey ||
        (plugin.accountOnly && current.status !== "connected")) {
      throw new Error("连接已停用或身份已变更，请重新选择账号。");
    }
  }

  async sendViaEndpoint(
    endpointId: string,
    target: OutboundTarget,
    message: OutboundMessage,
    beforeSend?: () => void,
  ): Promise<{ externalMessageId: string; chunksSent: number }> {
    const endpoint = this.store.getEndpoint(endpointId);
    if (!endpoint) throw new Error(`未找到平台端点：${endpointId}`);
    if (!endpoint.enabled || this.closed || (target.strictReply && target.strictReply.platform !== endpoint.platform)) {
      throw new Error("账号与平台不匹配或已停用，已保留回复草稿。");
    }
    const plugin = this.getPlugin(endpoint.platform);
    if (!plugin.send) throw new Error(`${plugin.label} 当前不支持发送消息。`);
    const ctx = await this.buildPluginContext(endpoint);
    await this.checkPersonalAccount(plugin, ctx);
    this.assertDispatchCurrent(endpoint, plugin);
    beforeSend?.();
    // The strict path must submit the exact body the owner inspected.
    return plugin.send(ctx, target, target.strictReply ? message : this.prepareOutboundMessage(message));
  }

  async updateMessageViaEndpoint(
    endpointId: string,
    externalMessageId: string,
    message: OutboundMessage,
  ): Promise<void> {
    const endpoint = this.store.getEndpoint(endpointId);
    if (!endpoint) throw new Error(`未找到平台端点：${endpointId}`);
    const plugin = this.getPlugin(endpoint.platform);
    if (!plugin.updateMessage) throw new Error(`${plugin.label} 当前不支持原地更新消息卡片。`);
    const ctx = await this.buildPluginContext(endpoint);
    await this.checkPersonalAccount(plugin, ctx);
    this.assertDispatchCurrent(endpoint, plugin);
    await plugin.updateMessage(ctx, externalMessageId, this.prepareOutboundMessage(message));
  }

  async sendManualMessageToChannel(params: {
    channelId: string;
    text: string;
  }): Promise<{
    ok: true;
    externalMessageId: string;
    chunksSent: number;
    platform: ConnectorPlatform;
    endpointLabel: string;
    externalTitle: string;
  }> {
    const channelId = params.channelId.trim();
    const cleanText = params.text.trim();
    if (!channelId || !cleanText) {
      throw new Error("请提供目标会话与要发送的消息内容。");
    }
    const link = this.store.findChannelLinkByChannelId(channelId);
    if (!link) {
      throw new Error("当前会话未关联任何外部平台通道。");
    }
    const plugin = this.plugins.get(link.platform);
    const role = plugin?.capabilities.role ?? this.getPlatformMeta(link.platform)?.role;
    const supportsManualSend = plugin && role === "im_chat"
      && (plugin.capabilities.outbound.canSendProactive || plugin.capabilities.outbound.canReply);
    if (!supportsManualSend) {
      throw new Error(`${platformDisplayName(link.platform)} 当前不支持手动回发聊天消息。`);
    }
    const endpoint = this.store.getEndpoint(link.endpointId);
    if (!endpoint) {
      throw new Error("对应的外部平台连接已被移除，请重新接入后再发送。");
    }
    const bindings = this.store.listBindingsForEndpoint(endpoint.id);
    const matchingBinding = bindings.find(b => b.agentId === link.agentId);
    if (endpoint.platform !== link.platform || !endpoint.enabled || !matchingBinding?.enabled) {
      throw new Error("该会话原有的账号或伙伴绑定已停用、移除或变更。");
    }
    const replyContext = this.buildProactiveReplyContext(link.platform,link.metadata);
    const sent = await this.sendViaEndpoint(
      endpoint.id,
      {
        externalChatId: link.externalChatId,
        ...(link.externalThreadId ? { externalThreadId: link.externalThreadId } : {}),
        sourceKind: link.sourceKind,
        ...(replyContext ? { replyContext } : {}),
      },
      { text: cleanText, format: "markdown" },
      () => this.assertReplyBinding(endpoint, matchingBinding, link),
    );
    return {
      ok: true,
      externalMessageId: sent.externalMessageId,
      chunksSent: sent.chunksSent,
      platform: link.platform,
      endpointLabel: endpoint.label,
      externalTitle: link.externalTitle,
    };
  }

  private hydrateOutboundAttachmentsFromDetail(rawAttachments: unknown): OutboundAttachment[] {
    if (!Array.isArray(rawAttachments)) return [];
    const hydrated: OutboundAttachment[] = [];
    for (const item of rawAttachments.slice(0, MAX_CONNECTOR_ATTACHMENTS_PER_MESSAGE)) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "attachment";
      const mime = typeof rec.mime === "string" && rec.mime.trim() ? rec.mime.trim() : "application/octet-stream";
      const kind: "image" | "file" = rec.kind === "image" || /^image\//i.test(mime) ? "image" : "file";
      const artifactId = typeof rec.artifactId === "string" && rec.artifactId.trim() ? rec.artifactId.trim() : undefined;
      const url = typeof rec.url === "string" && rec.url.trim() ? rec.url.trim() : undefined;
      let base64 = typeof rec.base64 === "string" && rec.base64.trim() ? rec.base64.trim() : undefined;
      let sizeBytes = typeof rec.sizeBytes === "number" && Number.isFinite(rec.sizeBytes) ? rec.sizeBytes : undefined;

      if (!base64 && artifactId && this.deps.readOutboundAttachmentBytes) {
        try {
          const buf = this.deps.readOutboundAttachmentBytes(artifactId);
          if (buf && buf.byteLength > 0 && buf.byteLength <= MAX_CONNECTOR_MEDIA_BYTES) {
            base64 = buf.toString("base64");
            sizeBytes = buf.byteLength;
          }
        } catch {
          // Skip unreadable bytes; keep metadata/url fallback
        }
      }
      hydrated.push({
        kind,
        name,
        mime,
        ...(base64 ? { base64 } : {}),
        ...(url ? { url } : {}),
        ...(sizeBytes ? { sizeBytes } : {}),
        ...(artifactId ? { artifactId } : {}),
      });
    }
    return hydrated;
  }

  async handleApprovedExternalSend(
    detail: Record<string, unknown>,
    overrideText?: string,
    options?: { enableAutoSend?: boolean; agentId?: string },
  ): Promise<{ externalMessageId: string; chunksSent: number; autoSendEnabled?: boolean }> {
    const endpointId = String(detail.endpointId ?? "");
    const externalChatId = String(detail.externalChatId ?? "");
    const text = (overrideText?.trim() || String(detail.text ?? "")).trim();
    const attachments = this.hydrateOutboundAttachmentsFromDetail(detail.attachments);
    if (!endpointId || !externalChatId || (!text && attachments.length === 0)) {
      throw new Error("审批单缺少目标连接或发送内容。");
    }
    const endpoint = this.store.getEndpoint(endpointId);
    if (!endpoint?.enabled || (detail.platform && endpoint.platform !== detail.platform) ||
        (typeof detail.principal === "string" && detail.principal !== this.outboundPrincipal(endpoint))) {
      throw new Error("审批所用账号已停用或身份发生变更。");
    }
    const validate = () => {
      if (typeof detail.bindingId !== "string") return;
      const binding = this.store.getBinding(detail.bindingId);
      if (!binding?.enabled || binding.endpointId !== endpointId || binding.outboundPolicy === "read_only" ||
          (typeof detail.scope === "string" && detail.scope !== this.bindingScope(this.store.getEndpoint(endpoint.id) ?? endpoint, binding)) ||
          (options?.agentId && binding.agentId !== options.agentId)) throw new Error("原会话的发送授权已失效。");
      if (detail.channelLinkId) {
        const link = this.store.listChannelLinksForEndpoint(endpointId).find(l => l.id === detail.channelLinkId);
        if (!link || link.agentId !== binding.agentId || link.externalChatId !== externalChatId ||
            (link.externalThreadId && link.externalThreadId !== detail.externalThreadId))
          throw new Error("审批目标会话已变更，请重新确认。");
      }
    };
    validate();
    const replyMode = normalizeReplyMode(detail.replyMode);
    const result = await this.sendViaEndpoint(
      endpointId,
      {
        externalChatId,
        ...(typeof detail.externalThreadId === "string" ? { externalThreadId: detail.externalThreadId } : {}),
        ...(replyMode !== "new_topic" && typeof detail.replyToMessageId === "string"
          ? { replyToMessageId: detail.replyToMessageId }
          : {}),
        ...(replyMode ? { replyMode } : {}),
        ...(typeof detail.sourceKind === "string" ? { sourceKind: detail.sourceKind as ConnectorSourceKind } : {}),
        ...(detail.replyContext && typeof detail.replyContext === "object"
          ? { replyContext: detail.replyContext as Record<string, unknown> }
          : {}),
      },
      {
        text,
        format: "markdown",
        ...(attachments.length > 0 ? { attachments } : {}),
      },
      validate,
    );
    if (typeof detail.eventRecordId === "string") {
      this.store.markEventHandled(detail.eventRecordId);
    }
    let autoSendEnabled = false;
    if (options?.enableAutoSend) {
      const explicitBindingId = typeof detail.bindingId === "string" && detail.bindingId.trim()
        ? detail.bindingId.trim()
        : undefined;
      let targetBindingId = explicitBindingId;
      if (!targetBindingId) {
        const endpointBindings = this.store.listBindingsForEndpoint(endpointId);
        const matched = options.agentId
          ? endpointBindings.find((b) => b.agentId === options.agentId)
          : endpointBindings[0];
        targetBindingId = matched?.id;
      }
      if (targetBindingId && this.store.getBinding(targetBindingId)) {
        this.store.setBindingOutboundPolicy(targetBindingId, "auto_in_allowlist");
        autoSendEnabled = true;
      }
    }
    return { ...result, ...(autoSendEnabled ? { autoSendEnabled: true } : {}) };
  }

  generateDigestForAgent(agentId: string, markDigested = true): {
    title: string;
    markdown: string;
    eventCount: number;
    eventIds: string[];
  } {
    const rawEvents = this.store.listEvents({ agentId, undigestedOnly: true, limit: 100 });
    const linksById = new Map(this.store.listChannelLinksForAgent(agentId).map((l) => [l.id, l]));
    const endpointsById = new Map(this.store.listEndpoints().map((e) => [e.id, e]));

    const enriched = rawEvents.map((ev) => {
      const ep = endpointsById.get(ev.endpointId);
      const link = ev.channelLinkId ? linksById.get(ev.channelLinkId) : undefined;
      return {
        ...ev,
        platform: ep?.platform ?? link?.platform,
        channelTitle: link?.externalTitle,
      };
    });

    const digest = buildCrossPlatformDigest({
      agentName: this.deps.getAgentName(agentId),
      events: enriched,
    });
    if (markDigested && digest.eventIds.length) {
      this.store.markEventsDigested(digest.eventIds);
    }
    return {
      title: digest.title,
      markdown: digest.markdown,
      eventCount: digest.eventIds.length,
      eventIds: digest.eventIds,
    };
  }

  /** In-process providers only. Neither worker RPCs nor UI receive this context. */
  async runBundledConnector<T>(endpointId:string, platform:ConnectorPlatform, run:(ctx:BundledConnectorContext) => Promise<T>) {
    const endpoint = this.store.getEndpoint(endpointId);
    if (this.closed || !endpoint?.enabled || endpoint.platform !== platform ||
        !DEFAULT_CONNECTOR_PLUGINS.includes(this.getPlugin(platform))) {
      throw new Error("当前连接与已授权的内置账号不匹配。");
    }
    return run(await this.buildWorkspaceContext(endpoint));
  }

  private async buildWorkspaceContext(endpoint: PlatformEndpoint): Promise<BundledConnectorContext> {
    const secrets = await this.loadSecrets(endpoint.credentialKey);
    return {
      endpoint,
      secrets,
      saveSecrets: (patch) => this.saveSecrets(endpoint.credentialKey, patch),
      patchEndpointConfig: (patch) => {
        this.store.patchEndpointConfig(endpoint.id, patch);
      },
      ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
    };
  }

  // Preserve existing desktop, micro-tool and partner APIs. Argument types and
  // responses follow the bundled provider without repeating its account logic.
  getFeishuWorkspaceStatus(...args: Parameters<FeishuAccounts["getFeishuWorkspaceStatus"]>) {
    return this.feishuAccounts.getFeishuWorkspaceStatus(...args);
  }

  readFeishuDocument(...args: Parameters<FeishuAccounts["readFeishuDocument"]>) {
    return this.feishuAccounts.readFeishuDocument(...args);
  }

  searchFeishuDocs(...args: Parameters<FeishuAccounts["searchFeishuDocs"]>) {
    return this.feishuAccounts.searchFeishuDocs(...args);
  }

  listFeishuWiki(...args: Parameters<FeishuAccounts["listFeishuWiki"]>) {
    return this.feishuAccounts.listFeishuWiki(...args);
  }

  listFeishuDrive(...args: Parameters<FeishuAccounts["listFeishuDrive"]>) {
    return this.feishuAccounts.listFeishuDrive(...args);
  }

  inspectFeishuBitableSchema(...args: Parameters<FeishuAccounts["inspectFeishuBitableSchema"]>) {
    return this.feishuAccounts.inspectFeishuBitableSchema(...args);
  }

  listFeishuBitableRecords(...args: Parameters<FeishuAccounts["listFeishuBitableRecords"]>) {
    return this.feishuAccounts.listFeishuBitableRecords(...args);
  }

  updateFeishuBitableRecord(...args: Parameters<FeishuAccounts["updateFeishuBitableRecord"]>) {
    return this.feishuAccounts.updateFeishuBitableRecord(...args);
  }

  createFeishuBitableRecord(...args: Parameters<FeishuAccounts["createFeishuBitableRecord"]>) {
    return this.feishuAccounts.createFeishuBitableRecord(...args);
  }

  createFeishuDocComment(...args: Parameters<FeishuAccounts["createFeishuDocComment"]>) {
    return this.feishuAccounts.createFeishuDocComment(...args);
  }

  beginFeishuUserOAuth(...args: Parameters<FeishuAccounts["beginFeishuUserOAuth"]>) {
    return this.feishuAccounts.beginFeishuUserOAuth(...args);
  }

  pollFeishuUserOAuth(...args: Parameters<FeishuAccounts["pollFeishuUserOAuth"]>) {
    return this.feishuAccounts.pollFeishuUserOAuth(...args);
  }

  getFeishuBridgeCredentials(...args: Parameters<FeishuAccounts["getFeishuBridgeCredentials"]>) {
    return this.feishuAccounts.getFeishuBridgeCredentials(...args);
  }

  inspectFeishuLarkCliSync(...args: Parameters<FeishuAccounts["inspectFeishuLarkCliSync"]>) {
    return this.feishuAccounts.inspectFeishuLarkCliSync(...args);
  }

  syncFeishuToLarkCli(...args: Parameters<FeishuAccounts["syncFeishuToLarkCli"]>) {
    return this.feishuAccounts.syncFeishuToLarkCli(...args);
  }

  hasPostedExternalItem(endpointId: string, externalItemId: string): boolean {
    return this.store.hasPostedExternalItem(endpointId, externalItemId);
  }

  recordPostedExternalItem(endpointId: string, externalItemId: string): void {
    this.store.recordPostedExternalItem(endpointId, externalItemId);
  }

  // Preserve the original connector API for installed clients.
  getGitHubWorkspaceStatus(...args: Parameters<GitHubAccounts["getGitHubWorkspaceStatus"]>) {
    return this.githubAccounts.getGitHubWorkspaceStatus(...args);
  }

  listGitHubRepos(...args: Parameters<GitHubAccounts["listGitHubRepos"]>) {
    return this.githubAccounts.listGitHubRepos(...args);
  }

  listGitHubIssues(...args: Parameters<GitHubAccounts["listGitHubIssues"]>) {
    return this.githubAccounts.listGitHubIssues(...args);
  }

  listGitHubRepoComments(...args: Parameters<GitHubAccounts["listGitHubRepoComments"]>) {
    return this.githubAccounts.listGitHubRepoComments(...args);
  }

  getGitHubIssue(...args: Parameters<GitHubAccounts["getGitHubIssue"]>) {
    return this.githubAccounts.getGitHubIssue(...args);
  }

  getGitHubPullRequest(...args: Parameters<GitHubAccounts["getGitHubPullRequest"]>) {
    return this.githubAccounts.getGitHubPullRequest(...args);
  }

  searchGitHubIssues(...args: Parameters<GitHubAccounts["searchGitHubIssues"]>) {
    return this.githubAccounts.searchGitHubIssues(...args);
  }

  commentGitHubIssue(...args: Parameters<GitHubAccounts["commentGitHubIssue"]>) {
    return this.githubAccounts.commentGitHubIssue(...args);
  }

  createGitHubIssue(...args: Parameters<GitHubAccounts["createGitHubIssue"]>) {
    return this.githubAccounts.createGitHubIssue(...args);
  }
}
