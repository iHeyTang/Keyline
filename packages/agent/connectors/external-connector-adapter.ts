import { createHash } from "node:crypto";
import { resourceId as canonicalResourceId } from "../plugins/resource-id.ts";
import {
  FORBIDDEN_SIDECAR_COMMANDS,
  ManagedSidecarSupervisor,
  PluginProcessHost,
  resolveSidecarExecutable,
  sidecarManagedBinDir,
  sidecarManagedToolsDir,
  type PluginNotificationHandler,
  type ResolvedSidecarExecutable,
} from "../plugins/plugin-process.ts";
import type {
  KeylinePluginManifest,
  PluginLocale,
} from "../plugins/types.ts";
import type {
  ConnectorCapabilities,
  ConnectorCardActionEvent,
  ConnectorEndpointStatus,
  ConnectorPlatform,
  ConnectorPlugin,
  ConnectorPluginContext,
  ConnectorPluginQrBeginInput,
  ConnectorPluginQrBeginResult,
  ConnectorPluginQrPollResult,
  ConnectorSecretPayload,
  ConnectorSidecarStatus,
  ConnectorSourceKind,
  ConnectorVerifyResult,
  DiscoveredExternalChat,
  DownloadedAttachment,
  FetchedExternalMessage,
  InboundAttachment,
  NormalizedInboundEvent,
  OutboundMessage,
  OutboundTarget,
  PlatformEndpoint,
  PlatformEndpointConfig,
  PluginConnectorContribution,
} from "./types.ts";

export {
  FORBIDDEN_SIDECAR_COMMANDS,
  ManagedSidecarSupervisor,
  resolveSidecarExecutable,
  sidecarManagedBinDir,
  sidecarManagedToolsDir,
  type ResolvedSidecarExecutable,
};

const DEFAULT_RPC_TIMEOUT_MS = 30_000;

function sanitizeInboundEvent(
  raw: unknown,
  platform: ConnectorPlatform,
  endpointId: string,
): NormalizedInboundEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const externalEventId = typeof obj.externalEventId === "string" ? obj.externalEventId.trim() : "";
  const externalChatId = typeof obj.externalChatId === "string" ? obj.externalChatId.trim() : "";
  const text = typeof obj.text === "string" ? obj.text : "";
  const attachments = Array.isArray(obj.attachments) ? (obj.attachments as InboundAttachment[]) : undefined;
  if (!externalEventId || !externalChatId || (!text.trim() && (!attachments || attachments.length === 0))) {
    return null;
  }
  const rawSourceKind = String(obj.sourceKind ?? "peer_dm");
  const sourceKind: ConnectorSourceKind =
    rawSourceKind === "owner_dm"
    || rawSourceKind === "peer_dm"
    || rawSourceKind === "group"
    || rawSourceKind === "forum_thread"
    || rawSourceKind === "feed"
      ? rawSourceKind
      : "peer_dm";
  const rawSenderType = obj.senderType;
  const senderType: "user" | "bot" | "app" | undefined =
    rawSenderType === "user" || rawSenderType === "bot" || rawSenderType === "app"
      ? rawSenderType
      : "user";
  const ts = typeof obj.timestamp === "number" && Number.isFinite(obj.timestamp) && obj.timestamp > 0
    ? obj.timestamp
    : Date.now();
  const mentions = Array.isArray(obj.mentions) ? (obj.mentions as NormalizedInboundEvent["mentions"]) : [];

  return {
    ...(sourceKind === "feed" && typeof obj.sourceId === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(obj.sourceId)
      ? {
          sourceId: obj.sourceId,
          ...(typeof obj.resourceId === "string" && obj.resourceId.length <= 240 ? { resourceId: obj.resourceId } : {}),
          ...(typeof obj.resourceVersion === "number" && Number.isSafeInteger(obj.resourceVersion)
            ? { resourceVersion: obj.resourceVersion } : {}),
          ...(obj.filters && typeof obj.filters === "object" && !Array.isArray(obj.filters) ? {
            filters: Object.fromEntries(Object.entries(obj.filters).slice(0, 32).filter(([key, value]) =>
              /^[A-Za-z0-9._-]{1,64}$/.test(key) && (Array.isArray(value) ? value : [value]).length <= 100 &&
              (Array.isArray(value) ? value : [value]).every((item) => typeof item === "string" && item.length <= 512))),
          } : {}),
        } : {}),
    externalEventId: externalEventId.slice(0, 240),
    ...(typeof obj.externalMessageId === "string" && obj.externalMessageId.trim()
      ? { externalMessageId: obj.externalMessageId.trim().slice(0, 240) }
      : { externalMessageId: externalEventId.slice(0, 240) }),
    // Security invariant: force platform and endpointId to prevent spoofing another connector
    platform,
    endpointId,
    sourceKind,
    externalChatId: externalChatId.slice(0, 240),
    ...(typeof obj.externalThreadId === "string" && obj.externalThreadId.trim()
      ? { externalThreadId: obj.externalThreadId.trim().slice(0, 240) }
      : {}),
    ...(typeof obj.rootMessageId === "string" && obj.rootMessageId.trim()
      ? { rootMessageId: obj.rootMessageId.trim().slice(0, 240) }
      : {}),
    ...(typeof obj.parentMessageId === "string" && obj.parentMessageId.trim()
      ? { parentMessageId: obj.parentMessageId.trim().slice(0, 240) }
      : {}),
    ...(typeof obj.externalTitle === "string" && obj.externalTitle.trim()
      ? { externalTitle: obj.externalTitle.trim().slice(0, 200) }
      : {}),
    ...(typeof obj.senderOpenId === "string" && obj.senderOpenId.trim()
      ? { senderOpenId: obj.senderOpenId.trim().slice(0, 240) }
      : {}),
    ...(typeof obj.senderCanonicalId === "string" && obj.senderCanonicalId.trim()
      ? { senderCanonicalId: obj.senderCanonicalId.trim().slice(0, 240) }
      : {}),
    ...(typeof obj.senderUserId === "string" && obj.senderUserId.trim()
      ? { senderUserId: obj.senderUserId.trim().slice(0, 240) }
      : {}),
    ...(typeof obj.senderName === "string" && obj.senderName.trim()
      ? { senderName: obj.senderName.trim().slice(0, 120) }
      : {}),
    ...(senderType ? { senderType } : {}),
    text: text.slice(0, 64_000),
    ...(attachments && attachments.length > 0 ? { attachments: attachments.slice(0, 10) } : {}),
    ...(obj.rawContent !== undefined ? { rawContent: obj.rawContent } : {}),
    mentions,
    mentionsBotSelf: Boolean(obj.mentionsBotSelf),
    mentionsAll: Boolean(obj.mentionsAll),
    ...(obj.replyContext && typeof obj.replyContext === "object" && !Array.isArray(obj.replyContext)
      ? { replyContext: obj.replyContext as Record<string, unknown> }
      : {}),
    ...(typeof obj.sourceUrl === "string" && obj.sourceUrl.trim()
      ? { sourceUrl: obj.sourceUrl.trim().slice(0, 2048) }
      : {}),
    timestamp: ts,
  };
}

interface EndpointRuntimeSession {
  worker: PluginProcessHost;
  sidecar?: ManagedSidecarSupervisor;
}

interface QrSessionWorker {
  worker: PluginProcessHost;
  shared: boolean;
  sidecar?: ManagedSidecarSupervisor;
  expiresAt: number;
}

export interface ExternalConnectorAdapterOptions {
  manifest: KeylinePluginManifest;
  connector: PluginConnectorContribution;
  platform: ConnectorPlatform;
  packageDir: string;
  dataDir: string;
  /** Unified v4 host shared across all contributions of this plugin slug. */
  sharedHost?: PluginProcessHost;
  /** Optional host-side pre-dispatch callback registry for v4 write/send verification. */
  registerPreDispatch?: (requestId: string, fn: () => void) => () => void;
  nodePath?: string;
  disableSandbox?: boolean;
  locale?: PluginLocale;
  onLog?: (slug: string, level: string, message: string) => void;
}

/**
 * Unified out-of-process ConnectorPlugin adapter.
 *
 * - For `schemaVersion >= 4` plugins, multiplexes all connector RPCs, streams,
 *   QR sessions, and capability invocations over the plugin's single shared
 *   `PluginProcessHost` (with lease-based idle reaping and bidirectional Host RPC).
 * - For legacy `schemaVersion <= 3` connector plugins, uses the same
 *   `PluginProcessHost` + `ManagedSidecarSupervisor` engine with per-endpoint
 *   legacy-connector isolation so existing v1–v3 plugins continue working unchanged.
 */
export class ExternalConnectorPluginAdapter implements ConnectorPlugin {
  readonly platform: ConnectorPlatform;
  label: string;
  readonly capabilities: ConnectorCapabilities;
  readonly remoteCards?: ConnectorPlugin["remoteCards"];
  readonly defaultPushTarget?: string;
  readonly accountOnly?: boolean;
  readonly verifySendsMessage?: boolean;
  readonly subscriptionSlug?: string;
  readonly webhookHistory?: boolean;
  readonly webhookSigningKey?: boolean;

  private readonly manifest: KeylinePluginManifest;
  private readonly connector: PluginConnectorContribution;
  private readonly connectorId: string;
  private readonly packageDir: string;
  private readonly dataDir: string;
  private readonly sharedHost?: PluginProcessHost;
  private readonly registerPreDispatch?: (requestId: string, fn: () => void) => () => void;
  private readonly nodePath: string;
  private readonly disableSandbox: boolean;
  private locale: PluginLocale;
  private readonly onLog?: (slug: string, level: string, message: string) => void;

  private readonly liveSessions = new Map<string, EndpointRuntimeSession>();
  private readonly qrSessions = new Map<string, QrSessionWorker>();
  private readonly sidecarsByEndpoint = new Map<string, ManagedSidecarSupervisor>();
  private readonly ephemeralWorkers = new Set<PluginProcessHost>();
  private disposed = false;

  constructor(options: ExternalConnectorAdapterOptions) {
    this.manifest = options.manifest;
    this.connector = options.connector;
    this.connectorId = options.connector.id ?? "default";
    this.platform = options.platform;
    this.label = options.manifest.name;
    this.capabilities = {
      ...options.connector.capabilities,
      role: options.connector.role,
    };
    this.packageDir = options.packageDir;
    this.dataDir = options.dataDir;
    this.sharedHost = options.sharedHost;
    this.registerPreDispatch = options.registerPreDispatch;
    this.nodePath = options.nodePath ?? process.execPath;
    this.disableSandbox = options.disableSandbox ?? process.env.KEYLINE_DISABLE_OS_SANDBOX === "1";
    this.locale = options.locale ?? "zh-CN";
    this.onLog = options.onLog;

    this.defaultPushTarget = options.connector.defaultPushTarget;
    this.accountOnly = options.connector.accountOnly;
    this.verifySendsMessage = options.connector.verifySendsMessage;
    this.subscriptionSlug = options.connector.subscriptionSlug ?? options.manifest.contributes?.capabilitySlug;
    this.webhookHistory = options.connector.webhookHistory;
    this.webhookSigningKey = options.connector.webhookSigningKey;

    if (options.connector.stripProactiveMetadataKeys?.length) {
      const stripSet = new Set(options.connector.stripProactiveMetadataKeys);
      this.proactiveContext = (metadata: Record<string, unknown>) => {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(metadata)) {
          if (!stripSet.has(k)) out[k] = v;
        }
        return out;
      };
    }

    if (this.verifySendsMessage) {
      this.previewVerification = (ctx) => {
        const rawUrl = String(ctx.secrets.webhookUrl || ctx.endpoint.config.webhookUrl || "").trim();
        if (!/^https?:\/\/\S+$/i.test(rawUrl)) {
          throw new Error("请填写合法的 Webhook URL（需以 http:// 或 https:// 开头）。");
        }
        const parsed = new URL(rawUrl);
        const fmt = ctx.endpoint.config.webhookFormat;
        const format = fmt === "slack" || fmt === "discord" || fmt === "wecom" ? fmt : "generic";
        const label = ctx.endpoint.label || "Webhook";
        return {
          target: parsed.origin,
          summary: `${format} · 来自 Keyline「${label}」的连接验证消息。`,
        };
      };
    }

    if (this.webhookHistory) {
      this.subscriptionIdentity = (endpoint: PlatformEndpoint) => {
        const raw = typeof endpoint.config.pollUrl === "string" ? endpoint.config.pollUrl.trim() : "";
        if (!raw || !URL.canParse(raw)) throw new Error("请先配置订阅源（Polling URL）。");
        const url = new URL(raw);
        const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
        if ((!local && url.protocol !== "https:") || url.username || url.password) {
          throw new Error("签名回调需要使用不含账号和密码的 HTTPS 订阅源。");
        }
        return {
          externalAppId: createHash("sha256").update(url.href).digest("hex"),
          externalActorId: createHash("sha256").update(endpoint.id).digest("hex"),
        };
      };
    }

    if (this.capabilities.supportsRemoteApproval && this.capabilities.outbound.supportsInteractiveCard) {
      let idRe: RegExp | undefined;
      if (options.connector.updatableMessageIdPattern) {
        try { idRe = new RegExp(options.connector.updatableMessageIdPattern); } catch { /* ignore */ }
      }
      if (this.manifest.schemaVersion >= 4) {
        this.remoteCards = {
          approval: (params) => ({ kind: "approval", params }),
          ...(this.capabilities.outbound.supportsHandoffCard
            ? { handoff: (params) => ({ kind: "handoff", params }) }
            : {}),
          ...(idRe ? { isMessageId: (id: string) => idRe!.test(id) } : {}),
        };
      } else {
        // Preserve exact v1–v3 legacy approval card envelope for existing bridges.
        this.remoteCards = {
          approval: ({ approval, shortCode, state }) => ({
            kind: "approval",
            approvalId: approval.id,
            shortCode,
            state,
            options: (approval.options ?? []).map(({ id, label, tone }) => ({ id, label, tone })),
          }),
        };
      }
    }

    if (this.capabilities.ingestion.includes("push_ws")) {
      this.startStream = this.startStreamImpl.bind(this);
    }
    if (this.capabilities.ingestion.includes("pull_poll")) {
      this.poll = this.pollImpl.bind(this);
    } else if (this.eventSources().some((e) => e.delivery.includes("webhook"))) {
      // Run the inbox scheduler even for push-only connectors. No poll RPC is sent.
      this.poll = async () => [];
    }
    if (this.capabilities.outbound.canReply || this.capabilities.outbound.canSendProactive) {
      this.send = this.sendImpl.bind(this);
      this.updateMessage = this.updateMessageImpl.bind(this);
    }
    if (this.capabilities.supportsMediaDownload !== false) {
      this.downloadAttachment = this.downloadAttachmentImpl.bind(this);
    }
    if (this.capabilities.supportsChatDiscovery) {
      this.listChats = this.listChatsImpl.bind(this);
      this.getChatTitle = this.getChatTitleImpl.bind(this);
      this.syncChatMembers = this.syncChatMembersImpl.bind(this);
    }
    this.fetchMessage = this.fetchMessageImpl.bind(this);
    if (this.capabilities.outbound.supportsThreads) {
      this.fetchThreadMessages = this.fetchThreadMessagesImpl.bind(this);
    }
    if (this.capabilities.supportsTypingIndicator) {
      this.beginTypingIndicator = this.beginTypingIndicatorImpl.bind(this);
      this.endTypingIndicator = this.endTypingIndicatorImpl.bind(this);
    }
    if (this.capabilities.supportsQrOnboarding) {
      this.beginQrOnboarding = this.beginQrOnboardingImpl.bind(this);
      this.pollQrOnboarding = this.pollQrOnboardingImpl.bind(this);
      this.cancelQrOnboarding = this.cancelQrOnboardingImpl.bind(this);
    }
  }

  proactiveContext?: ConnectorPlugin["proactiveContext"];
  previewVerification?: ConnectorPlugin["previewVerification"];
  subscriptionIdentity?: ConnectorPlugin["subscriptionIdentity"];
  startStream?: ConnectorPlugin["startStream"];
  poll?: ConnectorPlugin["poll"];
  send?: ConnectorPlugin["send"];
  updateMessage?: ConnectorPlugin["updateMessage"];
  downloadAttachment?: ConnectorPlugin["downloadAttachment"];
  fetchMessage?: ConnectorPlugin["fetchMessage"];
  fetchThreadMessages?: ConnectorPlugin["fetchThreadMessages"];
  listChats?: ConnectorPlugin["listChats"];
  syncChatMembers?: ConnectorPlugin["syncChatMembers"];
  getChatTitle?: ConnectorPlugin["getChatTitle"];
  beginTypingIndicator?: ConnectorPlugin["beginTypingIndicator"];
  endTypingIndicator?: ConnectorPlugin["endTypingIndicator"];
  beginQrOnboarding?: ConnectorPlugin["beginQrOnboarding"];
  pollQrOnboarding?: ConnectorPlugin["pollQrOnboarding"];
  cancelQrOnboarding?: ConnectorPlugin["cancelQrOnboarding"];

  setLocalizedLabel(label: string): void {
    if (label.trim()) this.label = label.trim();
  }

  setLocale(locale: PluginLocale): void {
    this.locale = locale;
    this.sharedHost?.setLocale(locale);
    for (const sup of this.sidecarsByEndpoint.values()) {
      sup.setLocale(locale);
    }
    for (const session of this.liveSessions.values()) {
      if (session.worker !== this.sharedHost && session.worker.isRunning()) {
        session.worker.setLocale(locale);
      }
    }
    for (const qr of this.qrSessions.values()) {
      if (!qr.shared && qr.worker.isRunning()) {
        qr.worker.setLocale(locale);
      }
    }
  }

  private getOrCreateSidecar(endpointKey: string): ManagedSidecarSupervisor | undefined {
    if (this.disposed) throw new Error("连接器扩展已停止。");
    const spec = this.manifest.runtime.sidecar;
    if (!spec || !this.manifest.runtime.permissions.includes("process:sidecar")) {
      return undefined;
    }
    let supervisor = this.sidecarsByEndpoint.get(endpointKey);
    if (!supervisor) {
      supervisor = new ManagedSidecarSupervisor({
        spec,
        permissions: this.manifest.runtime.permissions,
        slug: this.manifest.slug,
        platform: this.platform,
        packageDir: this.packageDir,
        dataDir: this.dataDir,
        nodePath: this.nodePath,
        disableSandbox: this.disableSandbox,
        locale: this.locale,
        onLog: (level, msg) => this.onLog?.(this.manifest.slug, level, msg),
      });
      this.sidecarsByEndpoint.set(endpointKey, supervisor);
    }
    return supervisor;
  }

  private async spawnLegacyWorker(
    secrets?: ConnectorSecretPayload,
    onNotification?: PluginNotificationHandler,
  ): Promise<PluginProcessHost> {
    if (this.disposed) throw new Error("连接器扩展已停止。");
    const worker = new PluginProcessHost({
      manifest: this.manifest,
      packageDir: this.packageDir,
      dataDir: this.dataDir,
      platform: this.platform,
      protocolMode: "legacy-connector",
      cwdMode: "packageDir",
      autoStartSidecar: false,
      nodePath: this.nodePath,
      disableSandbox: this.disableSandbox,
      locale: this.locale,
      onNotification,
      onLog: this.onLog,
    });
    worker.registerSecrets(secrets);
    this.ephemeralWorkers.add(worker);
    try {
      await worker.ensureStarted();
      if (this.disposed) throw new Error("连接器扩展已停止。");
      return worker;
    } catch (err) {
      this.ephemeralWorkers.delete(worker);
      await worker.stop();
      throw err;
    }
  }

  private serializeContext(ctx: ConnectorPluginContext): Record<string, unknown> {
    return {
      locale: this.locale,
      endpoint: {
        id: ctx.endpoint.id,
        platform: ctx.endpoint.platform,
        identityKind: ctx.endpoint.identityKind,
        label: ctx.endpoint.label,
        enabled: ctx.endpoint.enabled,
        status: ctx.endpoint.status,
        externalAppId: ctx.endpoint.externalAppId,
        externalActorId: ctx.endpoint.externalActorId,
        externalActorName: ctx.endpoint.externalActorName,
        config: ctx.endpoint.config,
      },
      secrets: ctx.secrets,
    };
  }

  private async callOnEndpoint<T>(
    ctx: ConnectorPluginContext,
    method: string,
    extraParams: Record<string, unknown> = {},
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<T> {
    if (this.sharedHost) {
      if (this.disposed) throw new Error("连接器扩展已停止。");
      this.sharedHost.registerSecrets(ctx.secrets);
      const offNotif = this.sharedHost.addNotificationListener((notifMethod, params) => {
        if (params.endpointId && params.endpointId !== ctx.endpoint.id) return;
        if (notifMethod === "cursor.set" && typeof params.key === "string" && typeof params.value === "string") {
          ctx.setCursor(params.key, params.value);
        }
      });
      try {
        const sidecar = this.getOrCreateSidecar(ctx.endpoint.id);
        await this.sharedHost.ensureStarted();
        if (sidecar && sidecar.shouldRunForConfig(ctx.endpoint.config)) {
          await sidecar.ensureStarted(ctx.endpoint.config);
        }
        return await this.sharedHost.call<T>(method, { ...this.serializeContext(ctx), ...extraParams }, timeoutMs);
      } finally {
        offNotif();
      }
    }

    const live = this.liveSessions.get(ctx.endpoint.id);
    if (live?.worker.isRunning()) {
      live.worker.registerSecrets(ctx.secrets);
      return live.worker.call<T>(method, { ...this.serializeContext(ctx), ...extraParams }, timeoutMs);
    }

    const worker = await this.spawnLegacyWorker(ctx.secrets, (notifMethod, params) => {
      if (notifMethod === "cursor.set" && typeof params.key === "string" && typeof params.value === "string") {
        ctx.setCursor(params.key, params.value);
      }
    });
    try {
      const sidecar = this.getOrCreateSidecar(ctx.endpoint.id);
      if (sidecar && sidecar.shouldRunForConfig(ctx.endpoint.config)) {
        await sidecar.ensureStarted(ctx.endpoint.config);
      }
      return await worker.call<T>(method, { ...this.serializeContext(ctx), ...extraParams }, timeoutMs);
    } finally {
      this.ephemeralWorkers.delete(worker);
      await worker.stop();
    }
  }

  // Only reachable through a host-approved action. Unlike the generic plugin
  // process, this worker already holds the endpoint's credentials.
  async invokeCapability(
    ctx: ConnectorPluginContext,
    params: Record<string, unknown>,
    options?: { beforeDispatch?: () => void; approvedPreview?: unknown; scope?: Record<string, unknown> },
  ): Promise<unknown> {
    const reqId = typeof params.requestId === "string" ? params.requestId : "";
    const releasePre = reqId && options?.beforeDispatch && this.registerPreDispatch
      ? this.registerPreDispatch(reqId, options.beforeDispatch)
      : undefined;
    try {
      return await this.callOnEndpoint(ctx, "capability.invoke", {
        ...params,
        ...(options?.approvedPreview !== undefined ? { approvedPreview: options.approvedPreview } : {}),
        ...(options?.scope ? { scope: options.scope } : {}),
        ...this.serializeContext(ctx),
      }, 45_000);
    } finally {
      releasePre?.();
    }
  }

  async previewCapability(ctx: ConnectorPluginContext, params: Record<string, unknown>): Promise<unknown> {
    return this.callOnEndpoint(ctx, "capability.preview", { ...params, ...this.serializeContext(ctx) }, 30_000);
  }

  private eventSources() {
    const declarations = this.manifest.contributes;
    return (declarations.eventSources ?? []).filter((event) => {
      const resource = declarations.resources?.find((r) => r.id === event.resource);
      return declarations.accounts?.some((a) => a.id === resource?.account && a.connectorId === this.connectorId);
    });
  }

  supportsWebhook(slug: string, sourceId: string): boolean {
    const matchesSlug = this.manifest.slug === slug
      || this.subscriptionSlug === slug
      || this.manifest.contributes.capabilitySlug === slug;
    return matchesSlug && Boolean(this.eventSources().some((source) =>
      source.id === sourceId && source.delivery.includes("webhook")));
  }

  get usesCapabilityAccounts() {
    return this.manifest.schemaVersion >= 2 && Boolean(this.manifest.contributes.accounts?.length);
  }

  async readWebhookEvent(ctx: ConnectorPluginContext, sourceId: string, resourceId: string, onUnavailable?: () => void) {
    const source = this.eventSources().find((e) => e.id === sourceId);
    if (!source?.delivery.includes("webhook")) throw new Error("未声明的事件来源。");
    const resource = this.manifest.contributes.resources?.find((r) => r.id === source.resource);
    if (resource?.idFormat) resourceId = canonicalResourceId(resourceId, resource);
    const legacyKey = !source.actionId && this.manifest.contributes.actions?.find((a) =>
      a.resource === source.resource && a.risk === "read" && a.expose.includes("automation"))?.resourceKey;
    const response = await this.callOnEndpoint<{ event?: unknown; unavailable?: boolean }>(ctx, "event.read", {
      ...(legacyKey ? { [legacyKey]: resourceId } : {}),
      sourceId,
      resourceId,
      cursor: ctx.getCursor?.("webhook_seen_ids") ?? null,
    }, 30_000);
    if (response?.event === null) {
      if (response.unavailable !== false) onUnavailable?.();
      return null;
    }
    const event = sanitizeInboundEvent(response?.event, this.platform, ctx.endpoint.id);
    if (!event || event.sourceKind !== "feed" || (event.sourceId && event.sourceId !== sourceId)
        || (event.resourceId && canonicalResourceId(event.resourceId, resource) !== resourceId)) {
      throw new Error("业务事件的来源或对象不匹配。");
    }
    return { ...event, sourceId, resourceId };
  }

  async verify(ctx: ConnectorPluginContext): Promise<ConnectorVerifyResult> {
    const raw = await this.callOnEndpoint<Record<string, unknown>>(ctx, "verify", {}, 20_000);
    const requested = ctx.endpoint.config.accountId;
    if (!this.usesCapabilityAccounts && this.capabilities.role === "im_chat" &&
        this.capabilities.identities.includes("user_oauth") && typeof requested === "string" &&
        requested.trim() && raw?.ok && raw.externalAppId !== requested.trim()) {
      return { ok: false, message: "插件返回的账号与所选账号不匹配。" };
    }
    return {
      ok: Boolean(raw?.ok),
      message: typeof raw?.message === "string" && raw.message.trim()
        ? raw.message.trim()
        : (raw?.ok ? `${this.label} 连接校验成功` : `${this.label} 连接校验失败`),
      ...(typeof raw?.externalAppId === "string" && raw.externalAppId.trim() ? { externalAppId: raw.externalAppId.trim() } : {}),
      ...(typeof raw?.externalActorId === "string" && raw.externalActorId.trim() ? { externalActorId: raw.externalActorId.trim() } : {}),
      ...(typeof raw?.externalActorName === "string" && raw.externalActorName.trim() ? { externalActorName: raw.externalActorName.trim() } : {}),
    };
  }

  private createStreamNotificationHandler(
    ctx: ConnectorPluginContext,
    endpointId: string,
    emit: (event: NormalizedInboundEvent) => Promise<void> | void,
    signal: AbortSignal,
    worker: PluginProcessHost,
    requireMatchingEndpoint: boolean,
  ): PluginNotificationHandler {
    return async (method, params) => {
      if (signal.aborted) return;
      if (requireMatchingEndpoint) {
        const targetEp = typeof params.endpointId === "string" ? params.endpointId : undefined;
        if (targetEp && targetEp !== endpointId) return;
        if (!targetEp && this.liveSessions.size > 1) return;
      }
      if (method === "inbound.event") {
        const sanitized = sanitizeInboundEvent(params.event ?? params, this.platform, endpointId);
        if (sanitized) {
          await emit(sanitized);
        }
        return;
      }
      if (method === "status.changed") {
        const rawStatus = String(params.status ?? "");
        if (
          rawStatus === "idle"
          || rawStatus === "connecting"
          || rawStatus === "connected"
          || rawStatus === "reconnecting"
          || rawStatus === "error"
          || rawStatus === "disabled"
        ) {
          const detail = typeof params.detail === "string" ? worker.redact(params.detail) : undefined;
          ctx.onStatus?.(rawStatus as ConnectorEndpointStatus, detail);
        }
        return;
      }
      if (method === "chat.discovered") {
        const chatId = typeof params.externalChatId === "string" ? params.externalChatId.trim() : "";
        if (chatId) {
          const rawKind = String(params.sourceKind ?? "group");
          const sourceKind: DiscoveredExternalChat["sourceKind"] =
            rawKind === "owner_dm" || rawKind === "peer_dm" || rawKind === "group" ? rawKind : "group";
          await ctx.onChatDiscovered?.({
            externalChatId: chatId,
            ...(typeof params.title === "string" && params.title.trim() ? { title: params.title.trim() } : {}),
            sourceKind,
            ...(params.metadata && typeof params.metadata === "object" && !Array.isArray(params.metadata)
              ? { metadata: params.metadata as Record<string, unknown> }
              : {}),
          });
        }
        return;
      }
      if (method === "cursor.set") {
        const key = typeof params.key === "string" ? params.key.trim() : "";
        const value = typeof params.value === "string" ? params.value : "";
        if (key) ctx.setCursor(key, value);
        return;
      }
      if (method === "card.action") {
        if (ctx.onCardAction) {
          const action: ConnectorCardActionEvent = {
            platform: this.platform,
            endpointId,
            actionValue: params.actionValue && typeof params.actionValue === "object" && !Array.isArray(params.actionValue)
              ? (params.actionValue as Record<string, unknown>)
              : {},
            ...(typeof params.eventId === "string" ? { eventId: params.eventId } : {}),
            ...(typeof params.actionTag === "string" ? { actionTag: params.actionTag } : {}),
            ...(typeof params.operatorOpenId === "string" ? { operatorOpenId: params.operatorOpenId } : {}),
            ...(typeof params.externalChatId === "string" ? { externalChatId: params.externalChatId } : {}),
            ...(typeof params.externalMessageId === "string" ? { externalMessageId: params.externalMessageId } : {}),
            ...(typeof params.externalThreadId === "string" ? { externalThreadId: params.externalThreadId } : {}),
            timestamp: typeof params.timestamp === "number" ? params.timestamp : Date.now(),
          };
          const result = await ctx.onCardAction(action);
          // For v4 workers that need card callback response (e.g. Feishu toast/card update),
          // they can also use bidirectional `host.connector.cardAction` request instead of fire-and-forget notification.
          void result;
        }
      }
    };
  }

  private async startStreamImpl(
    ctx: ConnectorPluginContext,
    emit: (event: NormalizedInboundEvent) => Promise<void> | void,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return;
    const endpointId = ctx.endpoint.id;
    const sidecar = this.getOrCreateSidecar(endpointId);

    const isShared = Boolean(this.sharedHost);
    let worker: PluginProcessHost;
    let offNotif: (() => void) | undefined;
    let onStreamClosed: ((err?: Error) => void) | undefined;
    const leaseId = `stream:${endpointId}`;

    const baseNotifHandler = (workerRef: PluginProcessHost, requireMatch: boolean): PluginNotificationHandler => {
      const inner = this.createStreamNotificationHandler(ctx, endpointId, emit, signal, workerRef, requireMatch);
      return async (method, params) => {
        if (method === "stream.closed") {
          const targetEp = typeof params.endpointId === "string" ? params.endpointId : undefined;
          if (!requireMatch || !targetEp || targetEp === endpointId) {
            const msg = typeof params.error === "string" && params.error.trim()
              ? workerRef.redact(params.error.trim())
              : undefined;
            onStreamClosed?.(msg ? new Error(msg) : undefined);
          }
          return;
        }
        return inner(method, params);
      };
    };

    if (this.sharedHost) {
      worker = this.sharedHost;
      worker.registerSecrets(ctx.secrets);
      worker.acquireLease(leaseId);
      await worker.ensureStarted();
      offNotif = worker.addNotificationListener(baseNotifHandler(worker, true));
    } else {
      let handlerRef: PluginNotificationHandler | undefined;
      worker = await this.spawnLegacyWorker(ctx.secrets, (m, p) => handlerRef?.(m, p));
      handlerRef = baseNotifHandler(worker, false);
    }

    let session: EndpointRuntimeSession | null = null;
    let streamStarted = false;

    try {
      if (signal.aborted) return;
      if (sidecar && sidecar.shouldRunForConfig(ctx.endpoint.config)) {
        ctx.onStatus?.("connecting", `正在启动托管服务 ${this.manifest.runtime.sidecar?.command ?? ""}…`);
        await sidecar.ensureStarted(ctx.endpoint.config);
      }
      if (signal.aborted) return;
      session = { worker, sidecar };
      this.liveSessions.set(endpointId, session);
      ctx.onStatus?.("connecting");
      await worker.call("stream.start", {
        ...this.serializeContext(ctx),
        cursor: ctx.getCursor("stream_cursor"),
        cursors: {
          stream_cursor: ctx.getCursor("stream_cursor"),
          get_updates_buf: ctx.getCursor("get_updates_buf"),
        },
      }, 25_000);
      streamStarted = true;

      await new Promise<void>((resolveStream, rejectStream) => {
        if (signal.aborted) {
          resolveStream();
          return;
        }
        let settled = false;
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          onStreamClosed = undefined;
          offExit();
          signal.removeEventListener("abort", onAbort);
          if (err && !signal.aborted) rejectStream(err);
          else resolveStream();
        };
        onStreamClosed = (err) => finish(err);
        const offExit = worker.onExit((err) => finish(err));
        const onAbort = () => finish();
        signal.addEventListener("abort", onAbort, { once: true });
      });
    } finally {
      if (session && this.liveSessions.get(endpointId) === session) {
        this.liveSessions.delete(endpointId);
      }
      offNotif?.();
      if (streamStarted && worker.isRunning()) {
        try {
          await worker.call("stream.stop", { endpointId }, 3_000);
        } catch {
          // ignore
        }
      }
      if (isShared) {
        worker.releaseLease(leaseId);
      } else {
        this.ephemeralWorkers.delete(worker);
        await worker.stop();
      }
    }
  }

  private async pollImpl(ctx: ConnectorPluginContext, signal: AbortSignal): Promise<NormalizedInboundEvent[]> {
    if (signal.aborted) return [];
    const res = await this.callOnEndpoint<{
      events?: unknown[];
      cardActions?: unknown[];
      cursors?: Record<string, string>;
      warnings?: unknown[];
    }>(ctx, "poll", {
      cursor: ctx.getCursor("poll_cursor"),
      pageCursor: ctx.getCursor("poll_page") ?? null,
      cursors: {
        poll_cursor: ctx.getCursor("poll_cursor"),
        poll_page: ctx.getCursor("poll_page"),
        webhook_seen_ids: ctx.getCursor("webhook_seen_ids"),
      },
    }, 30_000);
    if (signal.aborted) return [];
    if (this.remoteCards && ctx.onCardAction && Array.isArray(res?.cardActions)) {
      for (const raw of res.cardActions) {
        if (signal.aborted) return [];
        if (!raw || typeof raw !== "object") continue;
        const entry = raw as Record<string, unknown>;
        const value = entry.actionValue as Record<string, unknown> | undefined;
        if (value?.kl_action !== "approval_resolve" || typeof value.approval_id !== "string" ||
            (value.status !== "approved" && value.status !== "rejected") ||
            typeof entry.operatorOpenId !== "string" || !entry.operatorOpenId ||
            typeof entry.externalChatId !== "string" || !entry.externalChatId ||
            typeof entry.externalMessageId !== "string" || !entry.externalMessageId) continue;
        await ctx.onCardAction({
          platform: this.platform,
          endpointId: ctx.endpoint.id,
          timestamp: Date.now(),
          actionTag: "button",
          operatorOpenId: entry.operatorOpenId,
          externalChatId: entry.externalChatId,
          externalMessageId: entry.externalMessageId,
          ...(typeof entry.externalThreadId === "string" ? { externalThreadId: entry.externalThreadId } : {}),
          ...(typeof entry.eventId === "string" ? { eventId: entry.eventId } : {}),
          actionValue: {
            kl_action: value.kl_action,
            approval_id: value.approval_id,
            status: value.status,
            ...(typeof value.option_id === "string" ? { option_id: value.option_id } : {}),
          },
        });
      }
    }
    if (Array.isArray(res?.warnings) && res.warnings.length) {
      const warnings = res.warnings.filter((w): w is string => typeof w === "string").slice(0, 5);
      if (warnings.length) ctx.onPollWarning?.(warnings.join(" · ").slice(0, 400));
    }
    if (res?.cursors && typeof res.cursors === "object") {
      for (const [k, v] of Object.entries(res.cursors)) {
        if (typeof v === "string") ctx.setCursor(k, v);
      }
    }
    const rawEvents = Array.isArray(res?.events) ? res.events : [];
    const events: NormalizedInboundEvent[] = [];
    for (const raw of rawEvents) {
      const sanitized = sanitizeInboundEvent(raw, this.platform, ctx.endpoint.id);
      if (sanitized && sanitized.sourceKind === "feed" && this.manifest.schemaVersion >= 2) {
        const eligible = this.eventSources().filter((e) => e.delivery.includes("poll"));
        if (!sanitized.sourceId && eligible.length === 1) sanitized.sourceId = eligible[0]!.id;
        if ((sanitized.sourceId || eligible.length) && !eligible.some((e) => e.id === sanitized.sourceId)) {
          throw new Error("未声明或无法确定轮询事件来源。");
        }
      }
      if (sanitized) events.push(sanitized);
      else if (this.manifest.schemaVersion >= 2) throw new Error("连接器返回无效的轮询事件，未推进游标。");
    }
    return events;
  }

  private async sendImpl(
    ctx: ConnectorPluginContext,
    target: OutboundTarget,
    message: OutboundMessage,
  ): Promise<{ externalMessageId: string; chunksSent: number }> {
    const strictReqId = target.strictReply?.requestId;
    const releasePre = strictReqId && target.strictReply?.beforeDispatch && this.registerPreDispatch
      ? this.registerPreDispatch(strictReqId, target.strictReply.beforeDispatch)
      : undefined;
    const wireTarget = target.strictReply
      ? {
          ...target,
          strictReply: {
            requestId: target.strictReply.requestId,
            platform: target.strictReply.platform,
            hasBeforeDispatch: Boolean(target.strictReply.beforeDispatch),
          },
        }
      : target;
    try {
      const res = await this.callOnEndpoint<{ ok?: boolean; externalMessageId?: string; chunksSent?: number }>(
        ctx,
        "send",
        { target: wireTarget, message },
        30_000,
      );
      const id = typeof res?.externalMessageId === "string" ? res.externalMessageId.trim() : "";
      const count = res?.chunksSent;
      if (res?.ok === false || (count !== undefined && (!Number.isSafeInteger(count) || count < 1))) {
        throw new Error("插件未确认发出消息，请核对发送记录。");
      }
      if (!id && res?.ok !== true && count === undefined) {
        throw new Error("缺少发送回执，结果未知，请先核对原会话。");
      }
      return { externalMessageId: id, chunksSent: count ?? 1 };
    } finally {
      releasePre?.();
    }
  }

  private async updateMessageImpl(
    ctx: ConnectorPluginContext,
    externalMessageId: string,
    message: OutboundMessage,
  ): Promise<void> {
    await this.callOnEndpoint(ctx, "updateMessage", { externalMessageId, message }, 20_000);
  }

  private async downloadAttachmentImpl(
    ctx: ConnectorPluginContext,
    attachment: InboundAttachment,
  ): Promise<DownloadedAttachment | null> {
    const res = await this.callOnEndpoint<DownloadedAttachment | null>(
      ctx,
      "downloadAttachment",
      { attachment },
      45_000,
    );
    if (!res || typeof res !== "object" || typeof res.base64 !== "string") return null;
    return {
      name: typeof res.name === "string" && res.name.trim() ? res.name.trim() : (attachment.name || "attachment"),
      mime: typeof res.mime === "string" && res.mime.trim() ? res.mime.trim() : (attachment.mime || "application/octet-stream"),
      base64: res.base64,
      sizeBytes: typeof res.sizeBytes === "number" && res.sizeBytes > 0
        ? res.sizeBytes
        : Buffer.byteLength(res.base64, "base64"),
    };
  }

  private async fetchMessageImpl(
    ctx: ConnectorPluginContext,
    externalMessageId: string,
    options?: { externalChatId?: string; sourceKind?: ConnectorSourceKind },
  ): Promise<FetchedExternalMessage | null> {
    try {
      const res = await this.callOnEndpoint<FetchedExternalMessage | null>(
        ctx,
        "fetchMessage",
        { externalMessageId, options },
        15_000,
      );
      return res && typeof res === "object" ? res : null;
    } catch {
      return null;
    }
  }

  private async fetchThreadMessagesImpl(
    ctx: ConnectorPluginContext,
    externalThreadId: string,
    options?: { externalChatId?: string; limit?: number },
  ): Promise<FetchedExternalMessage[]> {
    try {
      const res = await this.callOnEndpoint<FetchedExternalMessage[]>(
        ctx,
        "fetchThreadMessages",
        { externalThreadId, options },
        20_000,
      );
      return Array.isArray(res) ? res : [];
    } catch {
      return [];
    }
  }

  private async listChatsImpl(ctx: ConnectorPluginContext): Promise<DiscoveredExternalChat[]> {
    const res = await this.callOnEndpoint<DiscoveredExternalChat[] | { chats?: DiscoveredExternalChat[] }>(
      ctx,
      "listChats",
      {},
      20_000,
    );
    if (Array.isArray(res)) return res;
    if (res && typeof res === "object" && Array.isArray(res.chats)) return res.chats;
    return [];
  }

  private async syncChatMembersImpl(
    ctx: ConnectorPluginContext,
    externalChatId: string,
  ): Promise<Array<{ openId: string; unionId?: string; userId?: string; name?: string; memberType?: string }>> {
    try {
      const res = await this.callOnEndpoint<Array<{ openId: string; unionId?: string; userId?: string; name?: string; memberType?: string }>>(
        ctx,
        "syncChatMembers",
        { externalChatId },
        20_000,
      );
      return Array.isArray(res) ? res : [];
    } catch {
      return [];
    }
  }

  private async getChatTitleImpl(ctx: ConnectorPluginContext, externalChatId: string): Promise<string | undefined> {
    try {
      const res = await this.callOnEndpoint<{ title?: string } | string | null>(
        ctx,
        "getChatTitle",
        { externalChatId },
        10_000,
      );
      if (typeof res === "string" && res.trim()) return res.trim();
      if (res && typeof res === "object" && typeof res.title === "string" && res.title.trim()) {
        return res.title.trim();
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  private async beginTypingIndicatorImpl(
    ctx: ConnectorPluginContext,
    target: { externalChatId: string; externalMessageId: string; replyContext?: Record<string, unknown> },
  ): Promise<string | null> {
    try {
      const res = await this.callOnEndpoint<{ handle?: string } | string | null>(
        ctx,
        "typing.begin",
        { target },
        8_000,
      );
      if (typeof res === "string" && res.trim()) return res.trim();
      if (res && typeof res === "object" && typeof res.handle === "string" && res.handle.trim()) {
        return res.handle.trim();
      }
      return null;
    } catch {
      return null;
    }
  }

  private async endTypingIndicatorImpl(
    ctx: ConnectorPluginContext,
    target: { externalChatId: string; externalMessageId: string; handle: string; replyContext?: Record<string, unknown> },
  ): Promise<void> {
    try {
      await this.callOnEndpoint(ctx, "typing.end", { target }, 8_000);
    } catch {
      // Non-fatal
    }
  }

  private pruneExpiredQrSessions() {
    const now = Date.now();
    for (const [id, entry] of this.qrSessions.entries()) {
      if (entry.expiresAt <= now) {
        this.qrSessions.delete(id);
        if (entry.shared) {
          entry.worker.releaseLease(`qr:${id}`);
        } else {
          this.ephemeralWorkers.delete(entry.worker);
          void entry.worker.stop().catch((error) => {
            this.onLog?.(this.manifest.slug, "warn", String(error));
          });
        }
      }
    }
  }

  private async beginQrOnboardingImpl(input: ConnectorPluginQrBeginInput): Promise<ConnectorPluginQrBeginResult> {
    this.pruneExpiredQrSessions();
    const shared = Boolean(this.sharedHost);
    let worker: PluginProcessHost;
    if (this.sharedHost) {
      worker = this.sharedHost;
      worker.registerSecrets(input.secrets);
      await worker.ensureStarted();
    } else {
      worker = await this.spawnLegacyWorker(input.secrets);
    }
    try {
      const sidecar = this.getOrCreateSidecar("__qr__");
      if (sidecar && sidecar.shouldRunForConfig(input.config)) {
        await sidecar.ensureStarted(input.config);
      }
      const res = await worker.call<ConnectorPluginQrBeginResult>("qr.begin", {
        locale: this.locale,
        config: input.config ?? {},
        secrets: input.secrets ?? {},
        ...(input.options ? { options: input.options } : {}),
      }, 25_000);
      const sessionId = typeof res?.sessionId === "string" ? res.sessionId.trim() : "";
      if (!sessionId) {
        throw new Error("扩展 qr.begin 未返回有效的 sessionId。");
      }
      const expiresInSeconds = typeof res.expiresInSeconds === "number" && res.expiresInSeconds > 0
        ? Math.min(Math.floor(res.expiresInSeconds), 3600)
        : 300;
      const intervalSeconds = typeof res.intervalSeconds === "number" && res.intervalSeconds >= 1
        ? Math.min(Math.floor(res.intervalSeconds), 30)
        : 2;
      if (shared) worker.acquireLease(`qr:${sessionId}`);
      this.qrSessions.set(sessionId, {
        worker,
        shared,
        sidecar,
        expiresAt: Date.now() + expiresInSeconds * 1000,
      });
      return {
        sessionId,
        ...(typeof res.verificationUri === "string" && res.verificationUri.trim()
          ? { verificationUri: res.verificationUri.trim() }
          : {}),
        ...(typeof res.qrImageDataUrl === "string" && res.qrImageDataUrl.trim()
          ? { qrImageDataUrl: res.qrImageDataUrl.trim() }
          : {}),
        ...(typeof res.userCode === "string" && res.userCode.trim() ? { userCode: res.userCode.trim() } : {}),
        expiresInSeconds,
        intervalSeconds,
      };
    } catch (err) {
      if (!shared) {
        this.ephemeralWorkers.delete(worker);
        await worker.stop();
      }
      throw err;
    }
  }

  private async pollQrOnboardingImpl(sessionId: string): Promise<ConnectorPluginQrPollResult> {
    this.pruneExpiredQrSessions();
    const entry = this.qrSessions.get(sessionId);
    if (!entry) {
      return { status: "expired", error: "扫码会话已过期，请重新生成二维码。" };
    }
    try {
      const res = await entry.worker.call<ConnectorPluginQrPollResult>("qr.poll", { sessionId, locale: this.locale }, 20_000);
      if (res?.status !== "pending") {
        this.qrSessions.delete(sessionId);
        if (entry.shared) {
          entry.worker.releaseLease(`qr:${sessionId}`);
        } else {
          this.ephemeralWorkers.delete(entry.worker);
          await entry.worker.stop();
        }
      }
      return res;
    } catch (err) {
      this.qrSessions.delete(sessionId);
      if (entry.shared) {
        entry.worker.releaseLease(`qr:${sessionId}`);
      } else {
        this.ephemeralWorkers.delete(entry.worker);
        await entry.worker.stop();
      }
      return {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async cancelQrOnboardingImpl(sessionId: string): Promise<void> {
    const entry = this.qrSessions.get(sessionId);
    if (!entry) return;
    this.qrSessions.delete(sessionId);
    try {
      await entry.worker.call("qr.cancel", { sessionId }, 3_500);
    } catch {
      // Extensions that don't implement qr.cancel simply close on worker termination
    } finally {
      if (entry.shared) {
        entry.worker.releaseLease(`qr:${sessionId}`);
      } else {
        this.ephemeralWorkers.delete(entry.worker);
        await entry.worker.stop();
      }
    }
  }

  getSidecarStatus(endpointId?: string): ConnectorSidecarStatus | undefined {
    const spec = this.manifest.runtime.sidecar;
    if (!spec || !this.manifest.runtime.permissions.includes("process:sidecar")) {
      return undefined;
    }
    if (endpointId) {
      const sup = this.sidecarsByEndpoint.get(endpointId);
      if (sup) return sup.getStatus();
    }
    for (const sup of this.sidecarsByEndpoint.values()) {
      const status = sup.getStatus();
      if (status.running) return status;
    }
    const first = this.sidecarsByEndpoint.values().next().value as ManagedSidecarSupervisor | undefined;
    if (first) return first.getStatus();
    const probe = resolveSidecarExecutable(this.packageDir, this.dataDir, spec.command, this.nodePath);
    return {
      configured: true,
      running: false,
      installed: probe.found,
      ...(probe.source ? { source: probe.source } : {}),
      ...(probe.resolvedPath ? { resolvedPath: probe.resolvedPath } : {}),
      canAutoInstall: Boolean(spec.install && !(process.platform === "win32" && spec.install.manager === "homebrew")),
      ...(spec.install ? {
        installManager: spec.install.manager,
        installPackage: spec.install.packageName,
        ...(spec.install.description ? { installDescription: spec.install.description } : {}),
      } : {}),
      command: spec.command,
      restartCount: 0,
    };
  }

  async stopEndpointRuntime(endpointId: string): Promise<void> {
    const session = this.liveSessions.get(endpointId);
    if (session) {
      this.liveSessions.delete(endpointId);
      if (session.worker === this.sharedHost) {
        if (session.worker.isRunning()) {
          try { await session.worker.call("stream.stop", { endpointId }, 3_000); } catch { /* ignore */ }
        }
        session.worker.releaseLease(`stream:${endpointId}`);
      } else {
        this.ephemeralWorkers.delete(session.worker);
        await session.worker.stop();
      }
    }
    const sidecar = this.sidecarsByEndpoint.get(endpointId);
    if (sidecar) {
      this.sidecarsByEndpoint.delete(endpointId);
      await sidecar.stop();
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const [endpointId, session] of this.liveSessions.entries()) {
      if (session.worker === this.sharedHost) {
        session.worker.releaseLease(`stream:${endpointId}`);
      }
    }
    this.liveSessions.clear();
    for (const [sessionId, entry] of this.qrSessions.entries()) {
      if (entry.shared) entry.worker.releaseLease(`qr:${sessionId}`);
    }
    this.qrSessions.clear();
    const workerStops = Array.from(this.ephemeralWorkers, (worker) => worker.stop());
    this.ephemeralWorkers.clear();
    const sidecarStops = Array.from(this.sidecarsByEndpoint, async ([id, sidecar]) => {
      await sidecar.stop();
      if (this.sidecarsByEndpoint.get(id) === sidecar) this.sidecarsByEndpoint.delete(id);
    });
    const outcomes = await Promise.allSettled([...workerStops, ...sidecarStops]);
    const errors = outcomes.flatMap((outcome) => outcome.status === "rejected" ? [outcome.reason] : []);
    if (errors.length) throw new AggregateError(errors, "连接器扩展未能停止。");
  }
}

export function normalizeConnectorPlatformForLog(platform: ConnectorPlatform): string {
  return platform;
}
