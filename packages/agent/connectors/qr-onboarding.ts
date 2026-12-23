import { randomUUID } from "node:crypto";
import type {
  ConnectorPlatform,
  ConnectorPlatformMeta,
  ConnectorPlugin,
  ConnectorSecretPayload,
  PartnerConnectorRecord,
  PartnerConnectorUpsertInput,
  PlatformEndpoint,
  PlatformEndpointConfig,
  PlatformEndpointUpsertInput,
} from "./types.ts";
import { platformDisplayName } from "./outbound-renderer.ts";
import type { BundledQrOptions } from "./plugins/bundled-qr.ts";

export type QrOnboardingPlatform = ConnectorPlatform;

export type QrOnboardingPluginResolver = (
  platform: ConnectorPlatform,
) => { plugin: ConnectorPlugin; meta?: ConnectorPlatformMeta } | undefined;

export interface QrOnboardingBeginInput extends BundledQrOptions {
  agentId?: string;
  platform: QrOnboardingPlatform;
  config?: PlatformEndpointConfig;
  secrets?: ConnectorSecretPayload;
}

export interface QrOnboardingBeginResult {
  sessionId: string;
  platform: QrOnboardingPlatform;
  verificationUri: string;
  qrImageDataUrl?: string;
  userCode?: string;
  expiresInSeconds: number;
  intervalSeconds: number;
}

export interface QrOnboardingPollInput {
  sessionId: string;
  agentId?: string;
  agentName?: string;
  label?: string;
}

export type QrOnboardingPollResult =
  | { status: "pending"; intervalSeconds: number; scanned?: boolean }
  | { status: "success"; record?: PartnerConnectorRecord; endpoint: PlatformEndpoint; ownerOpenId?: string; domain?: string }
  | { status: "denied"; error: string }
  | { status: "expired"; error: string }
  | { status: "failed"; error: string };

interface QrOnboardingSession {
  agentId?: string;
  qrImageDataUrl?: string;
  sessionId: string;
  platform: QrOnboardingPlatform;
  intervalSeconds: number;
  expiresAt: number;
  externalSessionId?: string;
  initialConfig?: PlatformEndpointConfig;
  initialSecrets?: ConnectorSecretPayload;
}

interface CompletedQrSession {
  result: Extract<QrOnboardingPollResult, { status: "success" }>;
  expiresAt: number;
}

type FetchLike = typeof fetch;

const MAX_SESSIONS = 32;
const COMPLETED_SESSION_TTL_MS = 30 * 60_000;
const REQUEST_TIMEOUT_MS = 12_000;

async function fetchJsonSafe(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text.trim()) {
      try {
        const raw = JSON.parse(text);
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          parsed = raw as Record<string, unknown>;
        }
      } catch {
        parsed = { raw: text };
      }
    }
    return { status: res.status, data: parsed };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("请求超时，请检查网络连接后重试。");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export class QrOnboardingService {
  private readonly sessions = new Map<string, QrOnboardingSession>();
  private readonly completedSessions = new Map<string, CompletedQrSession>();
  private readonly fetchImpl: FetchLike;
  private pluginResolver?: QrOnboardingPluginResolver;

  constructor(fetchImpl: FetchLike = fetch, pluginResolver?: QrOnboardingPluginResolver) {
    this.fetchImpl = fetchImpl;
    this.pluginResolver = pluginResolver;
  }

  setPluginResolver(resolver?: QrOnboardingPluginResolver) {
    this.pluginResolver = resolver;
  }

  private pruneExpired() {
    const now = Date.now();
    for (const [id, session] of this.sessions.entries()) {
      if (session.expiresAt <= now) this.sessions.delete(id);
    }
    for (const [id, done] of this.completedSessions.entries()) {
      if (done.expiresAt <= now) this.completedSessions.delete(id);
    }
    while (this.sessions.size >= MAX_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value;
      if (!oldestKey) break;
      this.sessions.delete(oldestKey);
    }
    while (this.completedSessions.size >= MAX_SESSIONS) {
      const oldestKey = this.completedSessions.keys().next().value;
      if (!oldestKey) break;
      this.completedSessions.delete(oldestKey);
    }
  }

  private recordCompleted(sessionId: string, result: Extract<QrOnboardingPollResult, { status: "success" }>) {
    this.completedSessions.set(sessionId, {
      result,
      expiresAt: Date.now() + COMPLETED_SESSION_TTL_MS,
    });
  }

  async begin(input: QrOnboardingBeginInput): Promise<QrOnboardingBeginResult> {
    this.pruneExpired();
    const resolved = this.pluginResolver?.(input.platform);
    if (resolved?.plugin.beginQrOnboarding && resolved.plugin.pollQrOnboarding) {
      return this.beginExternalPlugin(input, resolved.plugin);
    }
    throw new Error("当前平台不支持扫码快速接入。");
  }

  private async beginExternalPlugin(
    input: QrOnboardingBeginInput,
    plugin: ConnectorPlugin,
  ): Promise<QrOnboardingBeginResult> {
    const extraOptions: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(input)) {
      if (key === "agentId" || key === "platform" || key === "config" || key === "secrets") continue;
      if (val !== undefined) extraOptions[key] = val;
    }
    const res = await plugin.beginQrOnboarding!({
      ...(input.config ? { config: input.config } : {}),
      ...(input.secrets ? { secrets: input.secrets } : {}),
      ...(Object.keys(extraOptions).length > 0 ? { options: extraOptions } : {}),
    });
    const externalSessionId = typeof res.sessionId === "string" ? res.sessionId.trim() : "";
    const verificationUri = typeof res.verificationUri === "string" ? res.verificationUri.trim() : "";
    const qrImageDataUrl = typeof res.qrImageDataUrl === "string" && res.qrImageDataUrl.length <= 1024 * 1024
      && /^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/]+={0,2}$/i.test(res.qrImageDataUrl.trim())
      ? res.qrImageDataUrl.trim()
      : undefined;
    if (!externalSessionId || (!verificationUri && !qrImageDataUrl)) {
      throw new Error("扩展未返回有效的扫码会话或二维码数据。");
    }
    const expiresInSeconds = Number.isFinite(res.expiresInSeconds) && res.expiresInSeconds > 0
      ? Math.min(Math.floor(res.expiresInSeconds), 3600)
      : 300;
    const intervalSeconds = Number.isFinite(res.intervalSeconds) && res.intervalSeconds >= 1
      ? Math.min(Math.floor(res.intervalSeconds), 30)
      : 2;
    const sessionId = randomUUID();
    this.sessions.set(sessionId, {
      sessionId,
      platform: input.platform,
      externalSessionId,
      agentId: input.agentId,
      qrImageDataUrl,
      intervalSeconds,
      expiresAt: Date.now() + expiresInSeconds * 1000,
      ...(input.config ? { initialConfig: { ...input.config } } : {}),
      ...(input.secrets ? { initialSecrets: { ...input.secrets } } : {}),
    });
    return {
      sessionId,
      platform: input.platform,
      verificationUri,
      ...(qrImageDataUrl ? { qrImageDataUrl } : {}),
      ...(res.userCode ? { userCode: res.userCode } : {}),
      expiresInSeconds,
      intervalSeconds,
    };
  }

  // The desktop retrieves QR pixels locally. They never pass through the model or chat history.
  image(sessionId: string, platform: string, agentId: string): string | undefined {
    const session = this.sessions.get(sessionId);
    if (!session || session.expiresAt <= Date.now() || session.platform !== platform ||
        (session.agentId && session.agentId !== agentId)) return;
    return session.qrImageDataUrl;
  }

  async poll(
    input: QrOnboardingPollInput,
    upsertConnector: (payload: PartnerConnectorUpsertInput) => Promise<PartnerConnectorRecord>,
    upsertEndpoint?: (payload: PlatformEndpointUpsertInput) => Promise<PlatformEndpoint>,
  ): Promise<QrOnboardingPollResult> {
    this.pruneExpired();
    const completed = this.completedSessions.get(input.sessionId);
    if (completed) {
      return completed.result;
    }
    const session = this.sessions.get(input.sessionId);
    if (!session) {
      return { status: "expired", error: "二维码已失效，请重新生成。" };
    }
    if (Date.now() >= session.expiresAt) {
      this.sessions.delete(session.sessionId);
      return { status: "expired", error: "二维码已过期，请刷新重新扫码。" };
    }

    if (session.agentId && session.agentId !== input.agentId) {
      return {status:"failed",error:"扫码会话与目标伙伴不匹配。"};
    }
    return this.pollExternalPlugin(session, input, upsertConnector, upsertEndpoint);
  }

  async cancel(sessionId: string): Promise<void> {
    this.pruneExpired();
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    if (session.externalSessionId) {
      const resolved = this.pluginResolver?.(session.platform);
      if (resolved?.plugin.cancelQrOnboarding) {
        await resolved.plugin.cancelQrOnboarding(session.externalSessionId).catch(() => {});
      }
    }
  }

  private async pollExternalPlugin(
    session: QrOnboardingSession,
    input: QrOnboardingPollInput,
    upsertConnector: (payload: PartnerConnectorUpsertInput) => Promise<PartnerConnectorRecord>,
    upsertEndpoint?: (payload: PlatformEndpointUpsertInput) => Promise<PlatformEndpoint>,
  ): Promise<QrOnboardingPollResult> {
    const resolved = this.pluginResolver?.(session.platform);
    if (!resolved?.plugin.pollQrOnboarding || !session.externalSessionId) {
      this.sessions.delete(session.sessionId);
      return { status: "failed", error: "对应的连接器扩展已卸载或不再支持扫码接入。" };
    }
    let res;
    try {
      res = await resolved.plugin.pollQrOnboarding(session.externalSessionId);
    } catch (err) {
      return {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (this.sessions.get(input.sessionId) !== session || Date.now() >= session.expiresAt) {
      return this.completedSessions.get(input.sessionId)?.result ??
        { status:"expired", error:"二维码已失效，请重新生成。" };
    }
    if (res.status === "pending") {
      const nextInterval = typeof res.intervalSeconds === "number" && res.intervalSeconds >= 1
        ? Math.min(Math.floor(res.intervalSeconds), 30)
        : session.intervalSeconds;
      session.intervalSeconds = nextInterval;
      return {
        status: "pending",
        intervalSeconds: nextInterval,
        ...(res.scanned ? { scanned: true } : {}),
      };
    }

    this.sessions.delete(session.sessionId);
    if (res.status === "denied") {
      return { status: "denied", error: res.error || "已在手机端取消授权。" };
    }
    if (res.status === "expired") {
      return { status: "expired", error: res.error || "二维码已过期，请刷新重新扫码。" };
    }
    if (res.status !== "success") {
      return { status: "failed", error: res.error || "扫码接入失败，请重试。" };
    }

    const creds = res.credentials ?? {};
    const ownerIds = [
      ...(creds.ownerCanonicalIds ?? []),
      ...(creds.ownerOpenId ? [creds.ownerOpenId] : []),
    ].map((s) => s.trim()).filter(Boolean);
    const ownerCanonicalIds = [...new Set(ownerIds)];
    const platName = resolved.meta?.shortName || platformDisplayName(session.platform);
    const defaultLabel = input.agentId
      ? `${input.agentName?.trim() || "伙伴"} · ${platName}`
      : (creds.label?.trim() || resolved.meta?.name || platName);
    const mergedConfig: PlatformEndpointConfig = {
      ...(session.initialConfig ?? {}),
      ...(creds.configPatch ?? {}),
      ...(ownerCanonicalIds.length ? { ownerCanonicalIds, ownerOpenIds: ownerCanonicalIds } : {}),
    };
    const mergedSecrets: ConnectorSecretPayload = {
      ...(session.initialSecrets ?? {}),
      ...(creds.secretsPatch ?? {}),
    };
    const hasSecrets = Object.values(mergedSecrets).some((v) => typeof v === "string" && v.trim().length > 0);
    const resolvedIdentities = resolved.meta?.identities;
    const isPersonalIm = resolved.meta?.role === "im_chat"
      && Boolean(resolvedIdentities?.includes("user_oauth"))
      && !resolvedIdentities?.includes("bot");
    const defaultIdentityKind = resolvedIdentities?.length === 1
      ? resolvedIdentities[0]
      : (resolvedIdentities?.[0] ?? "bot");
    const endpointPayload: PlatformEndpointUpsertInput = {
      platform: session.platform,
      identityKind: creds.identityKind ?? defaultIdentityKind,
      label: input.label?.trim() || defaultLabel,
      enabled: true,
      ...(creds.externalAppId ? { externalAppId: creds.externalAppId } : {}),
      ...(creds.externalActorId ? { externalActorId: creds.externalActorId } : {}),
      ...(creds.externalActorName ? { externalActorName: creds.externalActorName } : {}),
      config: mergedConfig,
      ...(hasSecrets ? { secrets: mergedSecrets } : {}),
    };

    const defaults = resolved.meta?.defaultPolicies;
    const pluginBinding = res.binding;
    let record: PartnerConnectorRecord | undefined;
    let endpoint: PlatformEndpoint;
    if (input.agentId?.trim()) {
      record = await upsertConnector({
        ...endpointPayload,
        agentId: input.agentId.trim(),
        modes: pluginBinding?.modes ?? defaults?.modes ?? ["interactive", "observe_and_digest"],
        scope: pluginBinding?.scope ?? {
          allowDm: defaults?.allowDm ?? true,
          dmPolicy: defaults?.dmPolicy ?? (isPersonalIm ? "open" : "owner_only"),
          ownerCanonicalIds,
          groupPolicy: defaults?.groupPolicy ?? "disabled",
          ...(defaults?.groupReplyMode ? { groupReplyMode: defaults.groupReplyMode } : {}),
          allowChatIds: [],
        },
        outboundPolicy: pluginBinding?.outboundPolicy ?? defaults?.outboundPolicy ?? "require_approval",
        relayPolicy: pluginBinding?.relayPolicy ?? {
          allowInternalCollab: false,
          allowInGroupRelay: false,
          maxGroupRelayHops: 1,
        },
        triagePolicy: pluginBinding?.triagePolicy ?? {
          enabled: true,
          notifyOnUrgency: "P1",
          urgentKeywords: [],
        },
      });
      endpoint = record.endpoint;
    } else {
      if (!upsertEndpoint) throw new Error("未提供软件级连接保存回调。");
      endpoint = await upsertEndpoint(endpointPayload);
    }

    const resolvedOwnerOpenId = res.ownerOpenId ?? creds.ownerOpenId;
    const resolvedDomain = res.domain ?? (typeof mergedConfig.domain === "string" ? mergedConfig.domain : undefined)
      ?? (typeof mergedConfig.baseUrl === "string" ? mergedConfig.baseUrl : undefined);
    const successResult: Extract<QrOnboardingPollResult, { status: "success" }> = {
      status: "success",
      ...(record ? { record } : {}),
      endpoint,
      ...(resolvedOwnerOpenId ? { ownerOpenId: resolvedOwnerOpenId } : {}),
      ...(resolvedDomain ? { domain: resolvedDomain } : {}),
    };
    this.recordCompleted(session.sessionId, successResult);
    return successResult;
  }

}
