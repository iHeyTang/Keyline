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
import { DEFAULT_WECHAT_ILINK_BASE } from "./plugins/wechat-plugin.ts";

export type QrOnboardingPlatform = ConnectorPlatform;

export type QrOnboardingPluginResolver = (
  platform: ConnectorPlatform,
) => { plugin: ConnectorPlugin; meta?: ConnectorPlatformMeta } | undefined;

export interface QrOnboardingBeginInput {
  platform: QrOnboardingPlatform;
  feishuRegion?: "feishu" | "lark";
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
  sessionId: string;
  platform: QrOnboardingPlatform;
  deviceCode: string;
  baseUrl: string;
  isLark: boolean;
  switchedToLark: boolean;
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

const FEISHU_ACCOUNTS_BASE = "https://accounts.feishu.cn";
const LARK_ACCOUNTS_BASE = "https://accounts.larksuite.com";
const DINGTALK_REGISTRATION_BASE = "https://oapi.dingtalk.com";
const DINGTALK_REGISTRATION_SOURCE = "DING_DWS_CLAW";
const WECHAT_ILINK_BOT_TYPE = "3";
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
    if (input.platform === "feishu") {
      return this.beginFeishu(input.feishuRegion === "lark");
    }
    if (input.platform === "dingtalk") {
      return this.beginDingtalk();
    }
    if (input.platform === "wechat") {
      return this.beginWechat();
    }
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
    const res = await plugin.beginQrOnboarding!({
      ...(input.config ? { config: input.config } : {}),
      ...(input.secrets ? { secrets: input.secrets } : {}),
    });
    const externalSessionId = typeof res.sessionId === "string" ? res.sessionId.trim() : "";
    const verificationUri = typeof res.verificationUri === "string" ? res.verificationUri.trim() : "";
    const qrImageDataUrl = typeof res.qrImageDataUrl === "string" && res.qrImageDataUrl.trim().startsWith("data:image/")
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
      deviceCode: externalSessionId,
      externalSessionId,
      baseUrl: "",
      isLark: false,
      switchedToLark: false,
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

  private async beginFeishu(isLark: boolean): Promise<QrOnboardingBeginResult> {
    const baseUrl = isLark ? LARK_ACCOUNTS_BASE : FEISHU_ACCOUNTS_BASE;
    const endpoint = `${baseUrl}/oauth/v1/app/registration`;
    const headers = { "Content-Type": "application/x-www-form-urlencoded" };

    const initRes = await fetchJsonSafe(this.fetchImpl, endpoint, {
      method: "POST",
      headers,
      body: new URLSearchParams({ action: "init" }).toString(),
    });
    const methods = Array.isArray(initRes.data.supported_auth_methods)
      ? initRes.data.supported_auth_methods
      : [];
    if (initRes.status >= 400 || !methods.includes("client_secret")) {
      throw new Error("当前环境暂不支持飞书扫码注册，请改用「手动填写凭证」。");
    }

    const beginRes = await fetchJsonSafe(this.fetchImpl, endpoint, {
      method: "POST",
      headers,
      body: new URLSearchParams({
        action: "begin",
        archetype: "PersonalAgent",
        auth_method: "client_secret",
        request_user_info: "open_id",
      }).toString(),
    });
    const deviceCode = typeof beginRes.data.device_code === "string" ? beginRes.data.device_code.trim() : "";
    const rawUri = typeof beginRes.data.verification_uri_complete === "string"
      ? beginRes.data.verification_uri_complete.trim()
      : (typeof beginRes.data.verification_uri === "string" ? beginRes.data.verification_uri.trim() : "");
    if (beginRes.status >= 400 || !deviceCode || !rawUri) {
      const desc = typeof beginRes.data.error_description === "string"
        ? beginRes.data.error_description
        : "无法获取飞书扫码授权链接。";
      throw new Error(desc);
    }

    let verificationUri = rawUri;
    try {
      const parsed = new URL(rawUri);
      parsed.searchParams.set("from", "onboard");
      verificationUri = parsed.toString();
    } catch {
      /* keep raw URI if non-standard */
    }

    const expiresInRaw = Number(beginRes.data.expire_in ?? beginRes.data.expires_in ?? 600);
    const expiresInSeconds = Number.isFinite(expiresInRaw) && expiresInRaw > 0 ? Math.min(expiresInRaw, 3600) : 600;
    const intervalRaw = Number(beginRes.data.interval ?? 5);
    const intervalSeconds = Number.isFinite(intervalRaw) && intervalRaw >= 2 ? Math.min(intervalRaw, 30) : 5;
    const userCode = typeof beginRes.data.user_code === "string" && beginRes.data.user_code.trim()
      ? beginRes.data.user_code.trim()
      : undefined;

    const sessionId = randomUUID();
    this.sessions.set(sessionId, {
      sessionId,
      platform: "feishu",
      deviceCode,
      baseUrl,
      isLark,
      switchedToLark: isLark,
      intervalSeconds,
      expiresAt: Date.now() + expiresInSeconds * 1000,
    });

    return {
      sessionId,
      platform: "feishu",
      verificationUri,
      ...(userCode ? { userCode } : {}),
      expiresInSeconds,
      intervalSeconds,
    };
  }

  private async beginDingtalk(): Promise<QrOnboardingBeginResult> {
    const headers = { "Content-Type": "application/json" };

    const initRes = await fetchJsonSafe(this.fetchImpl, `${DINGTALK_REGISTRATION_BASE}/app/registration/init`, {
      method: "POST",
      headers,
      body: JSON.stringify({ source: DINGTALK_REGISTRATION_SOURCE }),
    });
    if (initRes.status >= 400 || Number(initRes.data.errcode) !== 0) {
      const errmsg = typeof initRes.data.errmsg === "string" ? initRes.data.errmsg : "初始化失败";
      throw new Error(`无法启动钉钉扫码注册（${errmsg}），请改用「手动填写凭证」。`);
    }
    const nonce = typeof initRes.data.nonce === "string" ? initRes.data.nonce.trim() : "";
    if (!nonce) {
      throw new Error("钉钉扫码注册初始化返回缺少 nonce。");
    }

    const beginRes = await fetchJsonSafe(this.fetchImpl, `${DINGTALK_REGISTRATION_BASE}/app/registration/begin`, {
      method: "POST",
      headers,
      body: JSON.stringify({ nonce }),
    });
    if (beginRes.status >= 400 || Number(beginRes.data.errcode) !== 0) {
      const errmsg = typeof beginRes.data.errmsg === "string" ? beginRes.data.errmsg : "获取二维码失败";
      throw new Error(`无法获取钉钉扫码链接（${errmsg}）。`);
    }

    const deviceCode = typeof beginRes.data.device_code === "string" ? beginRes.data.device_code.trim() : "";
    const verificationUri = typeof beginRes.data.verification_uri_complete === "string"
      ? beginRes.data.verification_uri_complete.trim()
      : (typeof beginRes.data.verification_uri === "string" ? beginRes.data.verification_uri.trim() : "");
    if (!deviceCode || !verificationUri) {
      throw new Error("钉钉扫码接口返回缺少授权二维码信息。");
    }

    const expiresInRaw = Number(beginRes.data.expires_in ?? 600);
    const expiresInSeconds = Number.isFinite(expiresInRaw) && expiresInRaw > 0 ? Math.min(expiresInRaw, 7200) : 600;
    const intervalRaw = Number(beginRes.data.interval ?? 3);
    const intervalSeconds = Number.isFinite(intervalRaw) && intervalRaw >= 2 ? Math.min(intervalRaw, 30) : 3;
    const userCode = typeof beginRes.data.user_code === "string" && beginRes.data.user_code.trim()
      ? beginRes.data.user_code.trim()
      : undefined;

    const sessionId = randomUUID();
    this.sessions.set(sessionId, {
      sessionId,
      platform: "dingtalk",
      deviceCode,
      baseUrl: DINGTALK_REGISTRATION_BASE,
      isLark: false,
      switchedToLark: false,
      intervalSeconds,
      expiresAt: Date.now() + expiresInSeconds * 1000,
    });

    return {
      sessionId,
      platform: "dingtalk",
      verificationUri,
      ...(userCode ? { userCode } : {}),
      expiresInSeconds,
      intervalSeconds,
    };
  }

  private async beginWechat(): Promise<QrOnboardingBeginResult> {
    const baseUrl = DEFAULT_WECHAT_ILINK_BASE;
    const res = await fetchJsonSafe(
      this.fetchImpl,
      `${baseUrl}/ilink/bot/get_bot_qrcode?bot_type=${WECHAT_ILINK_BOT_TYPE}`,
      {
        method: "GET",
        headers: { "iLink-App-ClientVersion": "1" },
      },
    );
    const qrcode = typeof res.data.qrcode === "string" ? res.data.qrcode.trim() : "";
    const verificationUri = typeof res.data.qrcode_img_content === "string"
      ? res.data.qrcode_img_content.trim()
      : "";
    if (res.status >= 400 || !qrcode || !verificationUri) {
      const errmsg = typeof res.data.errmsg === "string" && res.data.errmsg.trim()
        ? res.data.errmsg.trim()
        : "无法获取微信 iLink 登录二维码，请稍后重试。";
      throw new Error(errmsg);
    }

    const expiresInSeconds = 300;
    const intervalSeconds = 2;
    const sessionId = randomUUID();
    this.sessions.set(sessionId, {
      sessionId,
      platform: "wechat",
      deviceCode: qrcode,
      baseUrl,
      isLark: false,
      switchedToLark: false,
      intervalSeconds,
      expiresAt: Date.now() + expiresInSeconds * 1000,
    });

    return {
      sessionId,
      platform: "wechat",
      verificationUri,
      expiresInSeconds,
      intervalSeconds,
    };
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

    if (session.platform === "feishu") {
      return this.pollFeishu(session, input, upsertConnector, upsertEndpoint);
    }
    if (session.platform === "wechat") {
      return this.pollWechat(session, input, upsertConnector, upsertEndpoint);
    }
    if (session.platform === "dingtalk") {
      return this.pollDingtalk(session, input, upsertConnector, upsertEndpoint);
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
      config: mergedConfig,
      ...(hasSecrets ? { secrets: mergedSecrets } : {}),
    };

    const defaults = resolved.meta?.defaultPolicies;
    let record: PartnerConnectorRecord | undefined;
    let endpoint: PlatformEndpoint;
    if (input.agentId?.trim()) {
      record = await upsertConnector({
        ...endpointPayload,
        agentId: input.agentId.trim(),
        modes: defaults?.modes ?? ["interactive", "observe_and_digest"],
        scope: {
          allowDm: defaults?.allowDm ?? true,
          dmPolicy: defaults?.dmPolicy ?? (isPersonalIm ? "open" : "owner_only"),
          ownerCanonicalIds,
          groupPolicy: defaults?.groupPolicy ?? "disabled",
          ...(defaults?.groupReplyMode ? { groupReplyMode: defaults.groupReplyMode } : {}),
          allowChatIds: [],
        },
        outboundPolicy: defaults?.outboundPolicy ?? "require_approval",
        relayPolicy: {
          allowInternalCollab: false,
          allowInGroupRelay: false,
          maxGroupRelayHops: 1,
        },
        triagePolicy: {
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

    const successResult: Extract<QrOnboardingPollResult, { status: "success" }> = {
      status: "success",
      ...(record ? { record } : {}),
      endpoint,
      ...(creds.ownerOpenId ? { ownerOpenId: creds.ownerOpenId } : {}),
      ...(typeof mergedConfig.baseUrl === "string" ? { domain: mergedConfig.baseUrl } : {}),
    };
    this.recordCompleted(session.sessionId, successResult);
    return successResult;
  }

  private async pollFeishu(
    session: QrOnboardingSession,
    input: QrOnboardingPollInput,
    upsertConnector: (payload: PartnerConnectorUpsertInput) => Promise<PartnerConnectorRecord>,
    upsertEndpoint?: (payload: PlatformEndpointUpsertInput) => Promise<PlatformEndpoint>,
  ): Promise<QrOnboardingPollResult> {
    const pollOnce = async (baseUrl: string) => fetchJsonSafe(
      this.fetchImpl,
      `${baseUrl}/oauth/v1/app/registration`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          action: "poll",
          device_code: session.deviceCode,
        }).toString(),
      },
    );

    let res = await pollOnce(session.baseUrl);
    const userInfo = res.data.user_info && typeof res.data.user_info === "object"
      ? (res.data.user_info as Record<string, unknown>)
      : undefined;
    if (userInfo?.tenant_brand === "lark" && !session.switchedToLark) {
      session.isLark = true;
      session.switchedToLark = true;
      session.baseUrl = LARK_ACCOUNTS_BASE;
      res = await pollOnce(session.baseUrl);
    }

    const clientId = typeof res.data.client_id === "string" ? res.data.client_id.trim() : "";
    const clientSecret = typeof res.data.client_secret === "string" ? res.data.client_secret.trim() : "";
    if (clientId && clientSecret) {
      this.sessions.delete(session.sessionId);
      const finalUserInfo = res.data.user_info && typeof res.data.user_info === "object"
        ? (res.data.user_info as Record<string, unknown>)
        : userInfo;
      const isLark = session.isLark || finalUserInfo?.tenant_brand === "lark";
      const openDomain = isLark ? "https://open.larksuite.com" : "https://open.feishu.cn";
      const ownerOpenId = typeof finalUserInfo?.open_id === "string" && finalUserInfo.open_id.trim()
        ? finalUserInfo.open_id.trim()
        : undefined;
      const ownerUnionId = typeof finalUserInfo?.union_id === "string" && finalUserInfo.union_id.trim()
        ? finalUserInfo.union_id.trim()
        : undefined;
      const ownerCanonicalIds = [...new Set([ownerUnionId, ownerOpenId].filter((v): v is string => Boolean(v)))];
      const defaultLabel = input.agentId
        ? `${input.agentName?.trim() || "伙伴"} · ${isLark ? "Lark" : "飞书"}`
        : `${isLark ? "Lark" : "飞书"}机器人`;
      const endpointPayload: PlatformEndpointUpsertInput = {
        platform: "feishu",
        identityKind: "bot",
        label: input.label?.trim() || defaultLabel,
        enabled: true,
        externalAppId: clientId,
        config: {
          domain: openDomain,
          ...(ownerCanonicalIds.length ? { ownerCanonicalIds } : {}),
          ...(ownerOpenId ? { ownerOpenIds: [ownerOpenId] } : {}),
        },
        secrets: { appSecret: clientSecret },
      };
      let record: PartnerConnectorRecord | undefined;
      let endpoint: PlatformEndpoint;
      if (input.agentId?.trim()) {
        record = await upsertConnector({
          ...endpointPayload,
          agentId: input.agentId.trim(),
          modes: ["interactive", "observe_and_digest"],
          scope: {
            allowDm: true,
            dmPolicy: ownerOpenId ? "owner_only" : "open",
            ownerCanonicalIds,
            groupPolicy: "mention_only",
            allowChatIds: [],
          },
          outboundPolicy: "auto_in_allowlist",
          relayPolicy: {
            allowInternalCollab: true,
            allowInGroupRelay: true,
            maxGroupRelayHops: 2,
          },
          triagePolicy: {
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
      const successResult: Extract<QrOnboardingPollResult, { status: "success" }> = {
        status: "success",
        ...(record ? { record } : {}),
        endpoint,
        ...(ownerOpenId ? { ownerOpenId } : {}),
        domain: openDomain,
      };
      this.recordCompleted(session.sessionId, successResult);
      return successResult;
    }

    const errCode = typeof res.data.error === "string" ? res.data.error : "";
    if (errCode === "authorization_pending" || (!errCode && res.status < 400)) {
      return { status: "pending", intervalSeconds: session.intervalSeconds };
    }
    if (errCode === "slow_down") {
      session.intervalSeconds = Math.min(session.intervalSeconds + 5, 30);
      return { status: "pending", intervalSeconds: session.intervalSeconds };
    }
    if (errCode === "access_denied") {
      this.sessions.delete(session.sessionId);
      return { status: "denied", error: "已在手机端取消授权。" };
    }
    if (errCode === "expired_token") {
      this.sessions.delete(session.sessionId);
      return { status: "expired", error: "二维码已过期，请刷新重新扫码。" };
    }

    const errDesc = typeof res.data.error_description === "string" && res.data.error_description.trim()
      ? res.data.error_description.trim()
      : (errCode || "授权未能完成，请重试或改用手动填写凭证。");
    this.sessions.delete(session.sessionId);
    return { status: "failed", error: errDesc };
  }

  private async pollDingtalk(
    session: QrOnboardingSession,
    input: QrOnboardingPollInput,
    upsertConnector: (payload: PartnerConnectorUpsertInput) => Promise<PartnerConnectorRecord>,
    upsertEndpoint?: (payload: PlatformEndpointUpsertInput) => Promise<PlatformEndpoint>,
  ): Promise<QrOnboardingPollResult> {
    const res = await fetchJsonSafe(this.fetchImpl, `${session.baseUrl}/app/registration/poll`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_code: session.deviceCode }),
    });

    if (res.status >= 400 || Number(res.data.errcode) !== 0) {
      // Transient API hiccup: let caller keep polling until expiry
      return { status: "pending", intervalSeconds: session.intervalSeconds };
    }

    const rawStatus = typeof res.data.status === "string" ? res.data.status.trim().toUpperCase() : "";
    if (rawStatus === "WAITING" || !rawStatus) {
      return { status: "pending", intervalSeconds: session.intervalSeconds };
    }
    if (rawStatus === "SUCCESS") {
      const clientId = typeof res.data.client_id === "string" ? res.data.client_id.trim() : "";
      const clientSecret = typeof res.data.client_secret === "string" ? res.data.client_secret.trim() : "";
      if (!clientId || !clientSecret) {
        this.sessions.delete(session.sessionId);
        return { status: "failed", error: "授权成功但未返回有效凭证，请重试。" };
      }
      this.sessions.delete(session.sessionId);
      const defaultLabel = input.agentId
        ? `${input.agentName?.trim() || "伙伴"} · 钉钉`
        : "钉钉机器人";
      const endpointPayload: PlatformEndpointUpsertInput = {
        platform: "dingtalk",
        identityKind: "bot",
        label: input.label?.trim() || defaultLabel,
        enabled: true,
        externalAppId: clientId,
        config: {},
        secrets: { clientSecret },
      };
      let record: PartnerConnectorRecord | undefined;
      let endpoint: PlatformEndpoint;
      if (input.agentId?.trim()) {
        record = await upsertConnector({
          ...endpointPayload,
          agentId: input.agentId.trim(),
          modes: ["interactive", "observe_and_digest"],
          scope: {
            allowDm: true,
            dmPolicy: "open",
            ownerCanonicalIds: [],
            groupPolicy: "mention_only",
            allowChatIds: [],
          },
          outboundPolicy: "require_approval",
          relayPolicy: {
            allowInternalCollab: true,
            allowInGroupRelay: true,
            maxGroupRelayHops: 2,
          },
          triagePolicy: {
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
      const successResult: Extract<QrOnboardingPollResult, { status: "success" }> = {
        status: "success",
        ...(record ? { record } : {}),
        endpoint,
      };
      this.recordCompleted(session.sessionId, successResult);
      return successResult;
    }
    if (rawStatus === "EXPIRED") {
      this.sessions.delete(session.sessionId);
      return { status: "expired", error: "二维码已过期，请刷新重新扫码。" };
    }
    this.sessions.delete(session.sessionId);
    const failReason = typeof res.data.fail_reason === "string" && res.data.fail_reason.trim()
      ? res.data.fail_reason.trim()
      : "钉钉扫码授权失败，请重试或改用手动填写凭证。";
    return { status: "failed", error: failReason };
  }

  private async pollWechat(
    session: QrOnboardingSession,
    input: QrOnboardingPollInput,
    upsertConnector: (payload: PartnerConnectorUpsertInput) => Promise<PartnerConnectorRecord>,
    upsertEndpoint?: (payload: PlatformEndpointUpsertInput) => Promise<PlatformEndpoint>,
  ): Promise<QrOnboardingPollResult> {
    let res: { status: number; data: Record<string, unknown> };
    try {
      res = await fetchJsonSafe(
        this.fetchImpl,
        `${session.baseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(session.deviceCode)}`,
        {
          method: "GET",
          headers: { "iLink-App-ClientVersion": "1" },
        },
      );
    } catch (err) {
      // iLink get_qrcode_status may hold the HTTP connection open as a long poll;
      // treat timeout as still waiting for the user to scan.
      if (err instanceof Error && err.message.includes("超时")) {
        return { status: "pending", intervalSeconds: session.intervalSeconds };
      }
      return { status: "pending", intervalSeconds: session.intervalSeconds };
    }

    if (res.status >= 400) {
      return { status: "pending", intervalSeconds: session.intervalSeconds };
    }

    const rawStatus = typeof res.data.status === "string" ? res.data.status.trim().toLowerCase() : "";
    if (!rawStatus || rawStatus === "wait") {
      return { status: "pending", intervalSeconds: session.intervalSeconds };
    }
    if (rawStatus === "scaned" || rawStatus === "scanned") {
      return { status: "pending", intervalSeconds: session.intervalSeconds, scanned: true };
    }
    if (rawStatus === "expired") {
      this.sessions.delete(session.sessionId);
      return { status: "expired", error: "微信二维码已过期，请刷新重新扫码。" };
    }
    if (rawStatus === "confirmed") {
      const botToken = typeof res.data.bot_token === "string" ? res.data.bot_token.trim() : "";
      const ilinkBotId = typeof res.data.ilink_bot_id === "string" ? res.data.ilink_bot_id.trim() : "";
      const ilinkUserId = typeof res.data.ilink_user_id === "string" ? res.data.ilink_user_id.trim() : "";
      const rawBaseUrl = typeof res.data.baseurl === "string" && res.data.baseurl.trim()
        ? res.data.baseurl.trim().replace(/\/+$/, "")
        : session.baseUrl;
      if (!botToken) {
        this.sessions.delete(session.sessionId);
        return { status: "failed", error: "微信授权成功但未返回有效 Bot Token，请重试。" };
      }
      this.sessions.delete(session.sessionId);
      const ownerCanonicalIds = ilinkUserId ? [ilinkUserId] : [];
      const defaultLabel = input.agentId
        ? `${input.agentName?.trim() || "伙伴"} · 微信`
        : "微信（个人号）";
      const endpointPayload: PlatformEndpointUpsertInput = {
        platform: "wechat",
        identityKind: "bot",
        label: input.label?.trim() || defaultLabel,
        enabled: true,
        ...(ilinkBotId ? { externalAppId: ilinkBotId } : {}),
        config: {
          domain: rawBaseUrl,
          ...(ownerCanonicalIds.length ? { ownerCanonicalIds, ownerOpenIds: ownerCanonicalIds } : {}),
        },
        secrets: { botToken },
      };
      let record: PartnerConnectorRecord | undefined;
      let endpoint: PlatformEndpoint;
      if (input.agentId?.trim()) {
        record = await upsertConnector({
          ...endpointPayload,
          agentId: input.agentId.trim(),
          modes: ["interactive", "observe_and_digest"],
          scope: {
            allowDm: true,
            dmPolicy: ilinkUserId ? "owner_only" : "open",
            ownerCanonicalIds,
            groupPolicy: "disabled",
            typingReaction: true,
            allowChatIds: [],
          },
          outboundPolicy: "auto_in_allowlist",
          relayPolicy: {
            allowInternalCollab: false,
            allowInGroupRelay: false,
            maxGroupRelayHops: 1,
          },
          triagePolicy: {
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
      const successResult: Extract<QrOnboardingPollResult, { status: "success" }> = {
        status: "success",
        ...(record ? { record } : {}),
        endpoint,
        ...(ilinkUserId ? { ownerOpenId: ilinkUserId } : {}),
        domain: rawBaseUrl,
      };
      this.recordCompleted(session.sessionId, successResult);
      return successResult;
    }

    this.sessions.delete(session.sessionId);
    const errMsg = typeof res.data.errmsg === "string" && res.data.errmsg.trim()
      ? res.data.errmsg.trim()
      : "微信扫码授权未能完成，请刷新二维码重试。";
    return { status: "failed", error: errMsg };
  }
}
