import { readEntitlements, type ServiceSummary } from "../../packages/agent/service-entitlements.ts";
import { DEFAULT_CHANNEL_ID } from "../../packages/agent/protocol.ts";
import { getLocale, tr } from "../shared/i18n.ts";

export interface CloudUser {
  id: string;
  email: string;
  displayName: string;
  plan: string;
  region: string;
}

export interface RegistrationPolicy {
  allowPublicRegistration: boolean;
  inviteCodeRequired: boolean;
  emailAllowlistActive: boolean;
}

export interface PublicSiteMeta {
  releaseVersion: string;
  githubUrl?: string;
  downloadMacUrl?: string;
  downloadWinUrl?: string;
  icpRecord?: string;
}

export interface CloudMetaResponse {
  capabilities?: string[];
  ok: boolean;
  region: string;
  apiBaseUrl: string;
  wsUrl: string;
  registrationPolicy: RegistrationPolicy;
  oauthProviders?: Array<{ provider: "github" | "google"; configured: boolean }>;
  publicSite?: PublicSiteMeta;
}

export interface CloudDevice {
  deviceId: string;
  name: string;
  platform: string;
  arch: string;
  appVersion: string;
  online: boolean;
  lastSeenAt: number;
  isCurrentDevice?: boolean;
  capabilities?: {
    supportsWorkstation?: boolean;
    supportsRpcTunnel?: boolean;
    isWebClient?: boolean;
    engines?: Array<{ id: string; name: string; available: boolean }>;
    agents?: Array<{ id: string; name: string; slug: string; role?: string }>;
  };
}

export interface StoredSession {
  user: CloudUser;
  deviceId: string;
  deviceName: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

export type BridgeWsStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface CloudBridgeSnapshot {
  meta: CloudMetaResponse | null;
  session: StoredSession | null;
  wsStatus: BridgeWsStatus;
  devices: CloudDevice[];
  pendingApprovals: Array<Record<string, unknown>>;
  lastError: string | null;
  kickedReason: string | null;
}

export class CloudApiError extends Error {
  status: number;
  code?: string;
  retryAfterSeconds?: number;
  inviteCodeRequired?: boolean;
  isNewUser?: boolean;

  constructor(
    message: string,
    opts: { status: number; code?: string; retryAfterSeconds?: number; inviteCodeRequired?: boolean; isNewUser?: boolean },
  ) {
    super(message);
    this.status = opts.status;
    this.code = opts.code;
    this.retryAfterSeconds = opts.retryAfterSeconds;
    this.inviteCodeRequired = opts.inviteCodeRequired;
    this.isNewUser = opts.isNewUser;
  }
}

const SESSION_KEY = "keyline_cloud_web_session_v1";
const DEVICE_ID_KEY = "keyline_cloud_web_device_id_v1";
const WEB_WS_CONNECT_TIMEOUT_MS = 15_000;
const WEB_WS_HEARTBEAT_INTERVAL_MS = 25_000;
const WEB_WS_PONG_TIMEOUT_MS = 60_000;
const WEB_REFRESH_TIMEOUT_MS = 15_000;

const TERMINAL_WEB_REFRESH_ERROR_CODES = new Set([
  "REFRESH_TOKEN_REUSE",
  "DEVICE_REVOKED",
  "INVALID_REFRESH_TOKEN",
  "REFRESH_TOKEN_EXPIRED",
  "DEVICE_MISMATCH",
  "USER_NOT_FOUND",
]);

export function isTerminalWebRefreshError(err: unknown): boolean {
  if (!(err instanceof CloudApiError)) return false;
  if (err.code && TERMINAL_WEB_REFRESH_ERROR_CODES.has(err.code)) return true;
  return err.status === 401;
}

function getOrCreateWebDeviceId(): string {
  try {
    const existing = window.localStorage.getItem(DEVICE_ID_KEY);
    if (existing && existing.length >= 8) return existing;
    const next = `web_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    window.localStorage.setItem(DEVICE_ID_KEY, next);
    return next;
  } catch {
    return `web_${Date.now().toString(36)}`;
  }
}

function detectWebDeviceName(): string {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const standalone = typeof window !== "undefined" && Boolean(
    window.matchMedia?.("(display-mode: standalone)").matches
    || (navigator as { standalone?: boolean }).standalone === true,
  );
  if (/iPhone/i.test(ua)) return standalone ? tr("iPhone 桌面应用", "iPhone Home App") : tr("iPhone 浏览器", "iPhone Browser");
  if (/iPad/i.test(ua)) return standalone ? tr("iPad 桌面应用", "iPad Home App") : tr("iPad 浏览器", "iPad Browser");
  if (/Android/i.test(ua)) return standalone ? tr("Android 桌面应用", "Android Home App") : tr("Android 手机浏览器", "Android Browser");
  if (/Macintosh|Mac OS X/i.test(ua)) return tr("Mac 浏览器", "Mac Browser");
  if (/Windows/i.test(ua)) return tr("Windows 浏览器", "Windows Browser");
  return tr("Keyline 网页端", "Keyline Web");
}

function detectWebPlatform(): string {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  if (/iPhone|iPad/i.test(ua)) return "ios-web";
  if (/Android/i.test(ua)) return "android-web";
  return "web";
}

export function isDesktopWorkstationDevice(device: CloudDevice): boolean {
  if (device.isCurrentDevice) return false;
  if (device.capabilities?.isWebClient) return false;
  if (device.platform === "web" || device.platform === "ios-web" || device.platform === "android-web") return false;
  return device.capabilities?.supportsWorkstation !== false;
}

async function rawRequest<T>(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
  const { timeoutMs, ...restInit } = init;
  const headers = new Headers(restInit.headers);
  if (!headers.has("Accept-Language")) {
    headers.set("Accept-Language", getLocale());
  }
  if (!headers.has("X-Keyline-Locale")) {
    headers.set("X-Keyline-Locale", getLocale());
  }
  if (!headers.has("X-Keyline-Client-Kind")) {
    headers.set("X-Keyline-Client-Kind", "web");
  }
  if (!headers.has("X-Keyline-Client-Version")) {
    headers.set("X-Keyline-Client-Version", "web-0.4.0");
  }
  if (!headers.has("X-Keyline-Protocol-Version")) {
    headers.set("X-Keyline-Protocol-Version", "1");
  }
  if (restInit.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const signal =
    restInit.signal
    ?? (typeof timeoutMs === "number" && timeoutMs > 0 && typeof AbortSignal?.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined);
  const res = await fetch(path, { ...restInit, headers, ...(signal ? { signal } : {}) });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  if (text) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { message: text };
    }
  }
  if (!res.ok) {
    throw new CloudApiError(
      typeof json.message === "string" && json.message ? json.message : tr("请求失败 ({status})", "Request failed ({status})", { status: res.status }),
      {
        status: res.status,
        code: typeof json.code === "string" ? json.code : undefined,
        retryAfterSeconds: typeof json.retryAfterSeconds === "number" ? json.retryAfterSeconds : undefined,
        inviteCodeRequired: json.inviteCodeRequired === true,
        isNewUser: json.isNewUser === true,
      },
    );
  }
  return json as T;
}

type EventListenerFn = (payload: unknown) => void;
type StateListenerFn = () => void;

function snapshotRequestKey(args: Record<string, unknown>): string {
  const { channelId, targetDeviceId, ...options } = args;
  return JSON.stringify([
    typeof channelId === "string" ? channelId.trim() || DEFAULT_CHANNEL_ID : DEFAULT_CHANNEL_ID,
    typeof targetDeviceId === "string" ? targetDeviceId.trim() : "",
    Object.entries(options).sort(([left], [right]) => left.localeCompare(right)),
  ]);
}

export class CloudWebBridge {
  private meta: CloudMetaResponse | null = null;
  private session: StoredSession | null = null;
  private wsStatus: BridgeWsStatus = "disconnected";
  private devices: CloudDevice[] = [];
  private pendingApprovals: Array<Record<string, unknown>> = [];
  private lastError: string | null = null;
  private kickedReason: string | null = null;
  private cachedSnapshot: CloudBridgeSnapshot | null = null;

  private ws: WebSocket | null = null;
  private connectTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private snapshotRequests = new Map<string, Promise<unknown>>();
  private snapshotRefreshTimers = new Map<string, number>();
  private reconnectAttempt = 0;
  private consecutiveHandshakeFailures = 0;
  private lastWsActivityAt = 0;
  private wsSessionSeq = 0;
  private wsOpening = false;
  private lifecycleBound = false;
  private refreshInFlight: Promise<StoredSession> | null = null;
  private eventChunks = new Map<string, {
    event: string;
    total: number;
    received: number;
    parts: string[];
    createdAt: number;
  }>();

  private eventListeners = new Map<string, Set<EventListenerFn>>();
  private stateListeners = new Set<StateListenerFn>();

  constructor() {
    this.session = this.loadStoredSession();
    this.bindBrowserLifecycle();
  }

  private bindBrowserLifecycle(): void {
    if (this.lifecycleBound || typeof window === "undefined" || typeof window.addEventListener !== "function") {
      return;
    }
    this.lifecycleBound = true;
    const nudgeReconnect = () => {
      if (!this.session) return;
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        if (this.lastWsActivityAt > 0 && Date.now() - this.lastWsActivityAt > WEB_WS_PONG_TIMEOUT_MS) {
          this.forceReconnectStaleSocket();
        }
        return;
      }
      if (!this.wsOpening) {
        this.reconnectAttempt = 0;
        this.consecutiveHandshakeFailures = 0;
        if (this.reconnectTimer !== null) {
          window.clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        void this.openSocket();
      }
    };
    window.addEventListener("online", nudgeReconnect);
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          nudgeReconnect();
        }
      });
    }
  }

  private loadStoredSession(): StoredSession | null {
    try {
      const raw = window.localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as StoredSession;
      if (!parsed?.accessToken || !parsed?.refreshToken || !parsed?.user?.id) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  private saveStoredSession(session: StoredSession | null): void {
    try {
      if (!session) window.localStorage.removeItem(SESSION_KEY);
      else window.localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } catch {
      // ignore storage quota errors
    }
  }

  subscribeState = (listener: StateListenerFn): (() => void) => {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  };

  getSnapshot = (): CloudBridgeSnapshot => {
    if (!this.cachedSnapshot) {
      this.cachedSnapshot = {
        meta: this.meta,
        session: this.session,
        wsStatus: this.wsStatus,
        devices: this.devices,
        pendingApprovals: this.pendingApprovals,
        lastError: this.lastError,
        kickedReason: this.kickedReason,
      };
    }
    return this.cachedSnapshot;
  };

  private emitState(): void {
    this.cachedSnapshot = null;
    for (const listener of this.stateListeners) {
      listener();
    }
    this.emitEvent("cloud-state-update", this.buildCloudStatusSnapshot());
  }

  buildCloudStatusSnapshot(): Record<string, unknown> {
    const onlineWorkstations = this.devices.filter((d) => d.online && isDesktopWorkstationDevice(d));
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    const wsProtocol = typeof window !== "undefined" && window.location.protocol === "https:" ? "wss:" : "ws:";
    const defaultWsUrl = typeof window !== "undefined" ? `${wsProtocol}//${window.location.host}/v1/ws` : "";
    return {
      signedIn: Boolean(this.session),
      serverUrl: origin,
      defaultServerUrl: origin,
      isCustomServer: false,
      deviceId: this.session?.deviceId ?? "",
      deviceName: this.session?.deviceName ?? tr("Keyline 网页工作台", "Keyline Web Workspace"),
      platform: "web",
      arch: "",
      user: this.session?.user ?? null,
      regionRouting: this.session
        ? {
            region: this.session.user.region || this.meta?.region || "cn-hangzhou",
            apiBaseUrl: this.meta?.apiBaseUrl || origin,
            wsUrl: this.meta?.wsUrl || defaultWsUrl,
            storageEndpoint: "",
          }
        : null,
      wsStatus: this.wsStatus,
      latestSyncSeq: 0,
      devices: this.devices,
      onlineWorkstationCount: onlineWorkstations.length,
      remotePendingApprovals: this.pendingApprovals,
      activeRemoteRuns: [],
      oauthProviders: Array.isArray(this.meta?.oauthProviders) ? this.meta.oauthProviders : [],
      registrationPolicy: this.meta?.registrationPolicy,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  addEventListener(event: string, listener: EventListenerFn): () => void {
    let set = this.eventListeners.get(event);
    if (!set) {
      set = new Set();
      this.eventListeners.set(event, set);
    }
    set.add(listener);
    return () => {
      const existing = this.eventListeners.get(event);
      existing?.delete(listener);
      if (existing && existing.size === 0) {
        this.eventListeners.delete(event);
      }
    };
  }

  emitEvent(event: string, payload: unknown): void {
    const set = this.eventListeners.get(event);
    if (!set || set.size === 0) return;
    for (const fn of [...set]) {
      try {
        fn(payload);
      } catch {
        // isolate listener error
      }
    }
  }

  private async refreshMeta(): Promise<void> {
    try {
      this.meta = await rawRequest<CloudMetaResponse>("/v1/meta/region");
      this.emitState();
    } catch {
      // ignore transient offline
    }
  }

  async getEntitlements() {
    const capability = "entitlements.v1";
    if (this.session && !this.meta?.capabilities?.includes(capability)) await this.refreshMeta();
    return readEntitlements(
      () => ({ userId: this.session?.user.id, serverUrl: window.location.origin }),
      this.meta?.capabilities?.includes(capability) ?? true,
      path => this.authedJson<ServiceSummary>(path),
    );
  }

  async init(): Promise<void> {
    await this.refreshMeta();
    if (this.session) {
      void this.refreshDevices();
      this.connectRealtime();
    }
  }

  async sendEmailOtp(email: string, inviteCode?: string) {
    return rawRequest<{
      ok: boolean;
      sent: boolean;
      expiresInSeconds: number;
      cooldownSeconds?: number;
      isNewUser?: boolean;
      devCode?: string;
    }>("/v1/auth/email/code", {
      method: "POST",
      body: JSON.stringify({
        email: email.trim(),
        ...(inviteCode?.trim() ? { inviteCode: inviteCode.trim() } : {}),
      }),
    });
  }

  private buildWebDevicePayload() {
    return {
      deviceId: getOrCreateWebDeviceId(),
      deviceName: detectWebDeviceName(),
      platform: detectWebPlatform(),
      arch: "browser",
      appVersion: "web-0.4.0",
      capabilities: {
        supportsWorkstation: false,
        isWebClient: true,
      },
    };
  }

  private applyAuthenticatedSession(res: {
    user: CloudUser;
    device: { deviceId: string; name: string };
    tokens: { accessToken: string; refreshToken: string; expiresAt: number };
  }): StoredSession {
    const next: StoredSession = {
      user: res.user,
      deviceId: res.device.deviceId,
      deviceName: res.device.name,
      accessToken: res.tokens.accessToken,
      refreshToken: res.tokens.refreshToken,
      expiresAt: res.tokens.expiresAt,
    };
    this.snapshotRequests.clear();
    this.session = next;
    this.kickedReason = null;
    this.lastError = null;
    this.saveStoredSession(next);
    this.emitState();
    void this.refreshDevices();
    this.connectRealtime();
    return next;
  }

  async verifyEmailOtp(params: {
    email: string;
    code: string;
    displayName?: string;
    inviteCode?: string;
  }): Promise<StoredSession> {
    const res = await rawRequest<{
      user: CloudUser;
      device: { deviceId: string; name: string };
      tokens: { accessToken: string; refreshToken: string; expiresAt: number };
    }>("/v1/auth/email/verify", {
      method: "POST",
      body: JSON.stringify({
        email: params.email.trim(),
        code: params.code.trim(),
        ...(params.displayName?.trim() ? { displayName: params.displayName.trim() } : {}),
        ...(params.inviteCode?.trim() ? { inviteCode: params.inviteCode.trim() } : {}),
        device: this.buildWebDevicePayload(),
      }),
    });

    return this.applyAuthenticatedSession(res);
  }

  async createHandoffCode(): Promise<{ code: string; expiresInSeconds: number; expiresAt: number }> {
    return this.authedJson<{ code: string; expiresInSeconds: number; expiresAt: number }>(
      "/v1/auth/handoff/create",
      { method: "POST" },
    );
  }

  async redeemHandoffCode(code: string): Promise<StoredSession> {
    const res = await rawRequest<{
      user: CloudUser;
      device: { deviceId: string; name: string };
      tokens: { accessToken: string; refreshToken: string; expiresAt: number };
    }>("/v1/auth/handoff/redeem", {
      method: "POST",
      body: JSON.stringify({
        code: code.trim(),
        device: this.buildWebDevicePayload(),
      }),
    });

    return this.applyAuthenticatedSession(res);
  }

  private async ensureFreshSession(opts?: { forceRefresh?: boolean }): Promise<StoredSession> {
    if (!this.session) {
      throw new CloudApiError(tr("尚未登录官方云账号。", "Not signed in to a Keyline Cloud account."), { status: 401, code: "UNAUTHORIZED" });
    }
    if (!opts?.forceRefresh && Date.now() < this.session.expiresAt - 45_000) {
      return this.session;
    }
    if (!this.refreshInFlight) {
      const current = this.session;
      this.refreshInFlight = rawRequest<{
        user?: CloudUser;
        tokens: { accessToken: string; refreshToken: string; expiresAt: number };
      }>("/v1/auth/refresh", {
        method: "POST",
        body: JSON.stringify({
          refreshToken: current.refreshToken,
          deviceId: current.deviceId,
        }),
        timeoutMs: WEB_REFRESH_TIMEOUT_MS,
      })
        .then((res) => {
          const updated: StoredSession = {
            ...current,
            user: res.user ?? current.user,
            accessToken: res.tokens.accessToken,
            refreshToken: res.tokens.refreshToken,
            expiresAt: res.tokens.expiresAt,
          };
          this.session = updated;
          this.saveStoredSession(updated);
          this.emitState();
          return updated;
        })
        .catch((err) => {
          // Only clear session on terminal auth errors (401 / revoked / invalid refresh token).
          // Transient 502/503/network errors during cloud restarts must keep the session intact and retry.
          if (isTerminalWebRefreshError(err)) {
            this.disconnectRealtime();
            this.snapshotRequests.clear();
            this.session = null;
            this.saveStoredSession(null);
            this.lastError = tr("登录状态已过期，请重新登录。", "Session expired. Please sign in again.");
            this.emitState();
          }
          throw err;
        })
        .finally(() => {
          this.refreshInFlight = null;
        });
    }
    return this.refreshInFlight;
  }

  async authedJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const active = await this.ensureFreshSession();
    try {
      return await rawRequest<T>(path, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          Authorization: `Bearer ${active.accessToken}`,
        },
      });
    } catch (err) {
      if (err instanceof CloudApiError && err.status === 401 && this.session) {
        const refreshed = await this.ensureFreshSession({ forceRefresh: true });
        return rawRequest<T>(path, {
          ...init,
          headers: {
            ...(init.headers as Record<string, string> | undefined),
            Authorization: `Bearer ${refreshed.accessToken}`,
          },
        });
      }
      throw err;
    }
  }

  /**
   * Executes an account-level Unified Cloud Workspace RPC directly against Keyline-Cloud Postgres.
   * Works 100% even when ALL desktop computers are offline; automatically dispatches or queues
   * workstation jobs as needed.
   */
  async invokeCloudWorkspaceRpc<T = unknown>(
    method: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    if (method !== "snapshot") return this.requestWorkspaceRpc<T>(method, args);

    const key = snapshotRequestKey(args);
    const existing = this.snapshotRequests.get(key);
    if (existing) return existing as Promise<T>;

    const request = this.requestWorkspaceRpc<T>(method, args).finally(() => {
      if (this.snapshotRequests.get(key) === request) this.snapshotRequests.delete(key);
    });
    this.snapshotRequests.set(key, request);
    return request;
  }

  private async requestWorkspaceRpc<T>(method: string, args: Record<string, unknown>): Promise<T> {
    const res = await this.authedJson<{ ok: boolean; result: T; message?: string }>("/v1/workspace/rpc", {
      method: "POST",
      body: JSON.stringify({ method, args }),
    });
    return res.result;
  }

  async uploadRelayAttachment(file: Blob, filename: string, mimeType: string): Promise<{
    attachmentId: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
  }> {
    const presigned = await this.authedJson<{
      attachmentId: string;
      uploadUrl: string;
      headers?: Record<string, string>;
    }>("/v1/attachments/presign-upload", {
      method: "POST",
      body: JSON.stringify({
        filename: filename || "attachment.bin",
        mimeType: mimeType || "application/octet-stream",
        sizeBytes: file.size,
      }),
    });

    const uploadRes = await fetch(presigned.uploadUrl, {
      method: "PUT",
      headers: {
        "Content-Type": mimeType || "application/octet-stream",
        ...(presigned.headers ?? {}),
      },
      body: file,
    });
    if (!uploadRes.ok) {
      throw new Error(tr("附件上传失败 (HTTP {status})", "Attachment upload failed (HTTP {status})", { status: uploadRes.status }));
    }
    return {
      attachmentId: presigned.attachmentId,
      filename: filename || "attachment.bin",
      mimeType: mimeType || "application/octet-stream",
      sizeBytes: file.size,
    };
  }

  markApprovalResolved(approvalId: string): void {
    const cleanId = approvalId.trim();
    if (!cleanId) return;
    const before = this.pendingApprovals.length;
    this.pendingApprovals = this.pendingApprovals.filter(
      (a) => String(a.approvalId || a.id || "").trim() !== cleanId,
    );
    if (this.pendingApprovals.length !== before) {
      this.emitState();
    }
  }

  private normalizePendingApproval(raw: Record<string, unknown>): Record<string, unknown> {
    const resolvedId = String(raw.approvalId || raw.id || "").trim();
    if (!resolvedId) return raw;
    const detail = raw.detail && typeof raw.detail === "object" && !Array.isArray(raw.detail)
      ? raw.detail
      : {};
    return {
      ...raw,
      id: resolvedId,
      approvalId: resolvedId,
      detail,
    };
  }

  async refreshDevices(): Promise<Record<string, unknown>> {
    if (!this.session) return this.buildCloudStatusSnapshot();
    try {
      const res = await this.authedJson<{ devices: CloudDevice[] }>("/v1/devices");
      if (Array.isArray(res.devices)) {
        const currentId = this.session.deviceId;
        this.devices = res.devices.map((d) => ({ ...d, isCurrentDevice: d.deviceId === currentId }));
        this.emitState();
      }
      if (this.session && (!this.ws || this.ws.readyState > WebSocket.OPEN) && !this.wsOpening) {
        if (this.reconnectTimer !== null) {
          window.clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        this.reconnectAttempt = 0;
        void this.openSocket();
      }
    } catch {
      // ignore transient error
    }
    return this.buildCloudStatusSnapshot();
  }

  async kickDevice(deviceId: string): Promise<void> {
    await this.authedJson(`/v1/devices/${encodeURIComponent(deviceId)}`, { method: "DELETE" });
    await this.refreshDevices();
  }

  async logout(): Promise<void> {
    const current = this.session;
    this.disconnectRealtime();
    this.snapshotRequests.clear();
    this.session = null;
    this.devices = [];
    this.pendingApprovals = [];
    this.lastError = null;
    this.kickedReason = null;
    this.saveStoredSession(null);
    this.emitState();
    if (current) {
      try {
        await rawRequest("/v1/auth/logout", {
          method: "POST",
          headers: { Authorization: `Bearer ${current.accessToken}` },
          body: JSON.stringify({ refreshToken: current.refreshToken }),
        });
      } catch {
        // ignore
      }
    }
  }

  connectRealtime(): void {
    if (!this.session) return;
    this.wsSessionSeq += 1;
    this.clearTimers();
    if (this.ws) {
      const prev = this.ws;
      this.ws = null;
      try {
        prev.close(1000, "Reconnect");
      } catch {
        // ignore
      }
    }
    this.reconnectAttempt = 0;
    this.consecutiveHandshakeFailures = 0;
    this.wsStatus = "connecting";
    this.emitState();
    void this.openSocket();
  }

  disconnectRealtime(): void {
    this.wsSessionSeq += 1;
    this.clearTimers();
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      try {
        sock.close(1000, "Client closed");
      } catch {
        // ignore
      }
    }
    this.reconnectAttempt = 0;
    this.consecutiveHandshakeFailures = 0;
    this.lastWsActivityAt = 0;
    this.wsStatus = "disconnected";
    this.emitState();
  }

  private forceReconnectStaleSocket(): void {
    const stale = this.ws;
    this.ws = null;
    this.clearTimers();
    if (stale) {
      try {
        stale.close(4000, "Heartbeat timeout");
      } catch {
        // ignore
      }
    }
    if (this.session) {
      this.scheduleReconnect();
    } else {
      this.wsStatus = "disconnected";
      this.emitState();
    }
  }

  private async openSocket(): Promise<void> {
    if (!this.session || this.wsOpening) return;
    if (this.ws && (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)) {
      return;
    }
    const seq = this.wsSessionSeq;
    this.wsOpening = true;
    let active: StoredSession;
    const forceRefresh = this.consecutiveHandshakeFailures >= 2;
    try {
      active = await this.ensureFreshSession({ forceRefresh });
      if (forceRefresh) {
        this.consecutiveHandshakeFailures = 0;
      }
    } catch {
      this.wsOpening = false;
      if (seq !== this.wsSessionSeq) return;
      if (!this.session) {
        this.wsStatus = "disconnected";
        this.emitState();
        return;
      }
      // Transient 502/503/network error while cloud server restarts: keep retrying!
      this.scheduleReconnect();
      return;
    }
    this.wsOpening = false;

    if (!this.session || seq !== this.wsSessionSeq) return;
    if (this.ws && (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)) {
      return;
    }

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${window.location.host}/v1/ws?token=${encodeURIComponent(active.accessToken)}&clientKind=web&clientVersion=web-0.4.0&protocolVersion=1`;
    let socket: WebSocket;
    try {
      socket = new WebSocket(wsUrl);
    } catch {
      if (this.session && seq === this.wsSessionSeq) {
        this.scheduleReconnect();
      }
      return;
    }
    this.ws = socket;
    let opened = false;
    let settled = false;

    const handleSocketDrop = (closeCode?: number, dropOpts?: { closeStaleSocket?: boolean }) => {
      if (settled || this.ws !== socket) return;
      settled = true;
      this.ws = null;
      this.clearTimers();
      if (dropOpts?.closeStaleSocket) {
        try {
          socket.close(4000, "Handshake timeout");
        } catch {
          // ignore
        }
      }
      if (!this.session) {
        this.wsStatus = "disconnected";
        this.emitState();
        return;
      }
      if (closeCode === 4003) {
        this.kickedReason = tr("当前网页会话已在其他端被下线。", "This web session was signed out from another device.");
        void this.logout();
        return;
      }
      if (!opened) {
        this.consecutiveHandshakeFailures += 1;
      } else {
        this.consecutiveHandshakeFailures = 0;
      }
      this.scheduleReconnect();
    };

    if (this.connectTimer !== null) {
      window.clearTimeout(this.connectTimer);
    }
    this.connectTimer = window.setTimeout(() => {
      this.connectTimer = null;
      if (this.ws !== socket || opened || settled) return;
      handleSocketDrop(undefined, { closeStaleSocket: true });
    }, WEB_WS_CONNECT_TIMEOUT_MS);

    socket.onopen = () => {
      if (this.ws !== socket || settled) return;
      opened = true;
      if (this.connectTimer !== null) {
        window.clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
      this.reconnectAttempt = 0;
      this.consecutiveHandshakeFailures = 0;
      this.lastWsActivityAt = Date.now();
      this.wsStatus = "connected";
      this.lastError = null;
      this.emitState();
      if (this.heartbeatTimer !== null) {
        window.clearInterval(this.heartbeatTimer);
      }
      this.heartbeatTimer = window.setInterval(() => {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        if (this.lastWsActivityAt > 0 && Date.now() - this.lastWsActivityAt > WEB_WS_PONG_TIMEOUT_MS) {
          this.forceReconnectStaleSocket();
          return;
        }
        try {
          this.ws.send(JSON.stringify({
            type: "presence:heartbeat",
            capabilities: { supportsWorkstation: false, isWebClient: true },
          }));
        } catch {
          this.forceReconnectStaleSocket();
        }
      }, WEB_WS_HEARTBEAT_INTERVAL_MS);
    };

    socket.onmessage = (event) => {
      if (this.ws !== socket || settled) return;
      this.lastWsActivityAt = Date.now();
      try {
        const msg = JSON.parse(String(event.data || "{}")) as Record<string, unknown>;
        this.handleWsFrame(msg);
      } catch {
        // ignore malformed frame
      }
    };

    socket.onclose = (ev) => {
      handleSocketDrop(ev.code);
    };

    socket.onerror = () => {
      if (!opened) {
        handleSocketDrop();
      }
    };
  }

  private scheduleReconnect(): void {
    if (!this.session || this.reconnectTimer !== null) return;
    this.reconnectAttempt += 1;
    const delay = Math.min(15_000, 1_000 * Math.pow(1.6, Math.min(this.reconnectAttempt, 6)));
    this.wsStatus = "reconnecting";
    this.emitState();
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      void this.openSocket();
    }, delay);
  }

  private clearTimers(): void {
    if (this.connectTimer !== null) {
      window.clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const timer of this.snapshotRefreshTimers.values()) window.clearTimeout(timer);
    this.snapshotRefreshTimers.clear();
    this.eventChunks.clear();
  }

  scheduleChannelSnapshotRefresh(channelId: string): void {
    if (!this.session || this.snapshotRefreshTimers.has(channelId)) return;

    const args = { channelId };
    const sessionSeq = this.wsSessionSeq;
    const timer: number = window.setTimeout(async () => {
      // A request started before the change may have read the previous snapshot.
      await this.snapshotRequests.get(snapshotRequestKey(args))?.catch(() => {});
      if (this.snapshotRefreshTimers.get(channelId) !== timer) return;

      this.snapshotRefreshTimers.delete(channelId);
      try {
        const snapshot = await this.invokeCloudWorkspaceRpc("snapshot", args);
        if (snapshot && this.wsSessionSeq === sessionSeq) this.emitEvent("agent-event", snapshot);
      } catch {
        // The next update or a manual refresh can retry.
      }
    }, 180);
    this.snapshotRefreshTimers.set(channelId, timer);
  }

  private handleWsFrame(msg: Record<string, unknown>): void {
    const type = String(msg.type || "");
    if (type === "pong") {
      return;
    }
    const currentId = this.session?.deviceId;

    if (type === "welcome") {
      if (Array.isArray(msg.devices)) {
        this.devices = (msg.devices as CloudDevice[]).map((d) => ({
          ...d,
          isCurrentDevice: d.deviceId === currentId,
        }));
      }
      if (Array.isArray(msg.pendingApprovals)) {
        this.pendingApprovals = (msg.pendingApprovals as Array<Record<string, unknown>>)
          .filter((a) => Boolean(a && typeof a === "object"))
          .map((a) => this.normalizePendingApproval(a));
      }
      this.emitState();
      this.emitEvent("cloud-workspace-updated", {
        changedTypes: ["reconnect"],
        matterIds: [],
        channelIds: [],
      });
      return;
    }

    if (type === "presence:update" && Array.isArray(msg.devices)) {
      const prevOnlineWorkstations = new Set(
        this.devices.filter((d) => d.online && isDesktopWorkstationDevice(d)).map((d) => d.deviceId),
      );
      this.devices = (msg.devices as CloudDevice[]).map((d) => ({
        ...d,
        isCurrentDevice: d.deviceId === currentId,
      }));
      this.emitState();
      const newlyOnlineDesktop = this.devices.some(
        (d) => d.online && isDesktopWorkstationDevice(d) && !prevOnlineWorkstations.has(d.deviceId),
      );
      if (newlyOnlineDesktop) {
        this.emitEvent("cloud-workspace-updated", {
          changedTypes: ["workstation_online"],
          matterIds: [],
          channelIds: [],
        });
      }
      return;
    }

    if (type === "workspace:updated") {
      const changedTypes = Array.isArray(msg.changedTypes) ? (msg.changedTypes as string[]) : [];
      const matterIds = Array.isArray(msg.matterIds) ? (msg.matterIds as string[]) : [];
      const chIds = Array.isArray(msg.channelIds) ? (msg.channelIds as string[]) : [];
      this.emitEvent("cloud-workspace-updated", { changedTypes, matterIds, channelIds: chIds });
      return;
    }

    if (type === "rpc:event") {
      const eventName = typeof msg.event === "string" ? msg.event : "";
      if (eventName) {
        this.emitEvent(eventName, msg.payload);
      }
      return;
    }

    if (type === "rpc:chunk" && msg.kind === "rpc:event") {
      const transferId = typeof msg.transferId === "string" ? msg.transferId : "";
      const chunkIndex = Number(msg.chunkIndex);
      const totalChunks = Number(msg.totalChunks);
      const data = typeof msg.data === "string" ? msg.data : "";
      if (!transferId || !Number.isInteger(chunkIndex) || !Number.isInteger(totalChunks) || totalChunks <= 0 || chunkIndex < 0 || chunkIndex >= totalChunks) {
        return;
      }
      const now = Date.now();
      for (const [key, buf] of this.eventChunks.entries()) {
        if (now - buf.createdAt > 30_000) this.eventChunks.delete(key);
      }
      let buf = this.eventChunks.get(transferId);
      if (!buf) {
        buf = {
          event: typeof msg.event === "string" ? msg.event : "",
          total: totalChunks,
          received: 0,
          parts: new Array<string>(totalChunks),
          createdAt: now,
        };
        this.eventChunks.set(transferId, buf);
      }
      if (buf.parts[chunkIndex] === undefined) {
        buf.parts[chunkIndex] = data;
        buf.received += 1;
      }
      if (buf.received >= buf.total) {
        this.eventChunks.delete(transferId);
        try {
          const parsed = JSON.parse(buf.parts.join("")) as { event?: string; payload?: unknown };
          const eventName = (typeof parsed.event === "string" && parsed.event) || buf.event;
          if (eventName) {
            this.emitEvent(eventName, parsed.payload);
          }
        } catch {
          // ignore malformed chunked event payload
        }
      }
      return;
    }

    if (type === "approval:request") {
      const normalized = this.normalizePendingApproval(msg);
      const id = String(normalized.approvalId || "");
      if (id) {
        this.pendingApprovals = [
          normalized,
          ...this.pendingApprovals.filter((a) => String(a.approvalId || a.id || "") !== id),
        ];
        this.emitState();
        this.emitEvent("cloud-workspace-updated", {
          changedTypes: ["approval"],
          matterIds: [],
          channelIds: typeof msg.channelId === "string" && msg.channelId ? [msg.channelId] : [],
        });
      }
      return;
    }

    if (type === "approval:resolved") {
      const id = String(msg.approvalId || msg.id || "");
      if (id) {
        this.pendingApprovals = this.pendingApprovals.filter((a) => String(a.approvalId || a.id || "") !== id);
        this.emitState();
        this.emitEvent("cloud-workspace-updated", {
          changedTypes: ["approval"],
          matterIds: [],
          channelIds: typeof msg.channelId === "string" && msg.channelId ? [msg.channelId] : [],
        });
      }
      return;
    }

    if (type === "device:kicked") {
      this.kickedReason = typeof msg.reason === "string" ? msg.reason : tr("当前设备已被下线。", "This device has been signed out.");
      void this.logout();
    }
  }
}

export const cloudBridge = new CloudWebBridge();
