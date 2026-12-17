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
  ok: boolean;
  region: string;
  apiBaseUrl: string;
  wsUrl: string;
  registrationPolicy: RegistrationPolicy;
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
  selectedDeviceId: string | null;
  targetOnline: boolean;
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
const SELECTED_WORKSTATION_KEY = "keyline_cloud_web_workstation_v1";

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
  if (/iPhone/i.test(ua)) return "iPhone 浏览器";
  if (/iPad/i.test(ua)) return "iPad 浏览器";
  if (/Android/i.test(ua)) return "Android 手机浏览器";
  if (/Macintosh|Mac OS X/i.test(ua)) return "Mac 浏览器";
  if (/Windows/i.test(ua)) return "Windows 浏览器";
  return "Keyline 网页端";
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

async function rawRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(path, { ...init, headers });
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
      typeof json.message === "string" && json.message ? json.message : `请求失败 (${res.status})`,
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

interface PendingRpcCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: number;
}

interface ChunkAssembly {
  kind: "rpc:response" | "rpc:event";
  reqId?: string;
  event?: string;
  totalChunks: number;
  receivedCount: number;
  parts: string[];
  updatedAt: number;
}

type EventListenerFn = (payload: unknown) => void;
type StateListenerFn = () => void;

class CloudWebBridge {
  private meta: CloudMetaResponse | null = null;
  private session: StoredSession | null = null;
  private wsStatus: BridgeWsStatus = "disconnected";
  private devices: CloudDevice[] = [];
  private selectedDeviceId: string | null = null;
  private targetOnline = false;
  private lastError: string | null = null;
  private kickedReason: string | null = null;
  private cachedSnapshot: CloudBridgeSnapshot | null = null;

  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private reconnectAttempt = 0;
  private refreshInFlight: Promise<StoredSession> | null = null;

  private pendingRpc = new Map<string, PendingRpcCall>();
  private chunkAssemblies = new Map<string, ChunkAssembly>();
  private eventListeners = new Map<string, Set<EventListenerFn>>();
  private stateListeners = new Set<StateListenerFn>();

  constructor() {
    this.session = this.loadStoredSession();
    try {
      this.selectedDeviceId = window.localStorage.getItem(SELECTED_WORKSTATION_KEY) || null;
    } catch {
      this.selectedDeviceId = null;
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
        selectedDeviceId: this.selectedDeviceId,
        targetOnline: this.targetOnline,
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

  async init(): Promise<void> {
    try {
      this.meta = await rawRequest<CloudMetaResponse>("/v1/meta/region");
      this.emitState();
    } catch {
      // keep working if offline briefly
    }
    if (this.session) {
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

  async verifyEmailOtp(params: {
    email: string;
    code: string;
    displayName?: string;
    inviteCode?: string;
  }): Promise<StoredSession> {
    const deviceId = getOrCreateWebDeviceId();
    const deviceName = detectWebDeviceName();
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
        device: {
          deviceId,
          deviceName,
          platform: detectWebPlatform(),
          arch: "browser",
          appVersion: "web-0.4.0",
          capabilities: {
            supportsWorkstation: false,
            isWebClient: true,
          },
        },
      }),
    });

    const next: StoredSession = {
      user: res.user,
      deviceId: res.device.deviceId,
      deviceName: res.device.name,
      accessToken: res.tokens.accessToken,
      refreshToken: res.tokens.refreshToken,
      expiresAt: res.tokens.expiresAt,
    };
    this.session = next;
    this.kickedReason = null;
    this.lastError = null;
    this.saveStoredSession(next);
    this.emitState();
    this.connectRealtime();
    return next;
  }

  private async ensureFreshSession(): Promise<StoredSession> {
    if (!this.session) {
      throw new CloudApiError("尚未登录官方云账号。", { status: 401, code: "UNAUTHORIZED" });
    }
    if (Date.now() < this.session.expiresAt - 45_000) {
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
          this.disconnectRealtime();
          this.session = null;
          this.saveStoredSession(null);
          this.lastError = "登录状态已过期，请重新登录。";
          this.emitState();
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
    return rawRequest<T>(path, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string> | undefined),
        Authorization: `Bearer ${active.accessToken}`,
      },
    });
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
        ...(this.selectedDeviceId ? { targetDeviceId: this.selectedDeviceId } : {}),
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
      throw new Error(`附件上传失败 (HTTP ${uploadRes.status})`);
    }
    return {
      attachmentId: presigned.attachmentId,
      filename: filename || "attachment.bin",
      mimeType: mimeType || "application/octet-stream",
      sizeBytes: file.size,
    };
  }

  async logout(): Promise<void> {
    const current = this.session;
    this.disconnectRealtime();
    this.session = null;
    this.devices = [];
    this.targetOnline = false;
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
        // ignore remote logout error
      }
    }
  }

  async refreshDevices(): Promise<void> {
    if (!this.session) return;
    try {
      const res = await this.authedJson<{ devices: CloudDevice[] }>("/v1/devices");
      if (Array.isArray(res.devices)) {
        this.applyDeviceList(res.devices);
      }
    } catch {
      // ignore transient error
    }
  }

  selectWorkstation(deviceId: string): void {
    if (this.selectedDeviceId === deviceId) return;
    this.selectedDeviceId = deviceId;
    try {
      window.localStorage.setItem(SELECTED_WORKSTATION_KEY, deviceId);
    } catch {
      // ignore
    }
    const dev = this.devices.find((d) => d.deviceId === deviceId);
    this.targetOnline = Boolean(dev?.online);
    this.rejectAllPendingRpc("已切换目标工作站。");
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendFrame({ type: "rpc:subscribe", targetDeviceId: deviceId });
    }
    this.emitState();
  }

  connectRealtime(): void {
    if (!this.session) return;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, "Reconnect");
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.wsStatus = this.reconnectAttempt === 0 ? "connecting" : "reconnecting";
    this.emitState();
    void this.openSocket();
  }

  disconnectRealtime(): void {
    this.clearTimers();
    this.rejectAllPendingRpc("已断开官方云连接。");
    this.chunkAssemblies.clear();
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      try {
        sock.close(1000, "Client closed");
      } catch {
        // ignore
      }
    }
    this.wsStatus = "disconnected";
    this.emitState();
  }

  private async openSocket(): Promise<void> {
    let active: StoredSession;
    try {
      active = await this.ensureFreshSession();
    } catch {
      return;
    }

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${window.location.host}/v1/ws?token=${encodeURIComponent(active.accessToken)}`;
    const socket = new WebSocket(wsUrl);
    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket) return;
      this.reconnectAttempt = 0;
      this.wsStatus = "connected";
      this.lastError = null;
      this.emitState();
      this.heartbeatTimer = window.setInterval(() => {
        this.sendFrame({
          type: "presence:heartbeat",
          capabilities: { supportsWorkstation: false, isWebClient: true },
        });
      }, 25_000);
    };

    socket.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data || "{}")) as Record<string, unknown>;
        this.handleWsFrame(msg);
      } catch {
        // ignore malformed frame
      }
    };

    socket.onclose = (ev) => {
      if (this.ws === socket) this.ws = null;
      this.clearTimers();
      this.rejectAllPendingRpc("官方云实时通道正在重连…");
      if (!this.session) {
        this.wsStatus = "disconnected";
        this.emitState();
        return;
      }
      if (ev.code === 4003) {
        this.kickedReason = "当前网页会话已在其他端被下线。";
        void this.logout();
        return;
      }
      this.scheduleReconnect();
    };

    socket.onerror = () => {
      // onclose triggers reconnect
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
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private sendFrame(payload: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(payload));
    return true;
  }

  private applyDeviceList(rawDevices: CloudDevice[]): void {
    const currentId = this.session?.deviceId;
    this.devices = rawDevices.map((d) => ({
      ...d,
      isCurrentDevice: d.deviceId === currentId,
    }));

    const workstations = this.devices.filter(isDesktopWorkstationDevice);
    const currentSelected = workstations.find((d) => d.deviceId === this.selectedDeviceId);

    let nextSelectedId = currentSelected?.deviceId ?? null;
    if (!currentSelected || !currentSelected.online) {
      const onlineTunnel = workstations.find((d) => d.online && d.capabilities?.supportsRpcTunnel);
      const anyOnline = workstations.find((d) => d.online);
      const fallback = onlineTunnel ?? anyOnline ?? currentSelected ?? workstations[0] ?? null;
      nextSelectedId = fallback?.deviceId ?? null;
    }

    const changedTarget = nextSelectedId !== this.selectedDeviceId;
    this.selectedDeviceId = nextSelectedId;
    if (nextSelectedId) {
      try {
        window.localStorage.setItem(SELECTED_WORKSTATION_KEY, nextSelectedId);
      } catch {
        // ignore
      }
    }

    const activeTarget = workstations.find((d) => d.deviceId === nextSelectedId);
    this.targetOnline = Boolean(activeTarget?.online);

    if (nextSelectedId && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendFrame({ type: "rpc:subscribe", targetDeviceId: nextSelectedId });
    }
    if (changedTarget) {
      this.rejectAllPendingRpc("正在切换到在线电脑工作站…");
    }
    this.emitState();
  }

  private handleWsFrame(msg: Record<string, unknown>): void {
    const type = String(msg.type || "");
    if (type === "welcome") {
      if (Array.isArray(msg.devices)) {
        this.applyDeviceList(msg.devices as CloudDevice[]);
      }
      return;
    }

    if (type === "presence:update" && Array.isArray(msg.devices)) {
      this.applyDeviceList(msg.devices as CloudDevice[]);
      return;
    }

    if (type === "rpc:subscribed") {
      if (msg.targetDeviceId === this.selectedDeviceId) {
        this.targetOnline = msg.online === true;
        this.emitState();
      }
      return;
    }

    if (type === "rpc:target_offline") {
      if (msg.targetDeviceId === this.selectedDeviceId) {
        this.targetOnline = false;
        this.rejectAllPendingRpc("目标电脑已离线，等待重新上线…");
        this.emitState();
      }
      return;
    }

    if (type === "rpc:target_online") {
      if (msg.targetDeviceId === this.selectedDeviceId) {
        this.targetOnline = true;
        this.emitState();
        // Trigger fresh snapshot refresh in AgentWorkspaceWindow
        void this.invokeRemoteRpc("snapshot", {}).then((snap) => {
          if (snap) this.emitEvent("agent-event", snap);
        }).catch(() => {});
      }
      return;
    }

    if (type === "rpc:response") {
      this.resolveRpcResponse(
        String(msg.reqId || ""),
        msg.ok === true,
        msg.result,
        typeof msg.error === "string" ? msg.error : undefined,
      );
      return;
    }

    if (type === "rpc:event") {
      const eventName = typeof msg.event === "string" ? msg.event : "";
      if (eventName) {
        this.emitEvent(eventName, msg.payload);
      }
      return;
    }

    if (type === "rpc:chunk") {
      this.handleRpcChunk(msg);
      return;
    }

    if (type === "device:kicked") {
      this.kickedReason = typeof msg.reason === "string" ? msg.reason : "当前设备已被下线。";
      void this.logout();
    }
  }

  private handleRpcChunk(msg: Record<string, unknown>): void {
    const transferId = typeof msg.transferId === "string" ? msg.transferId : "";
    const kind = msg.kind === "rpc:response" || msg.kind === "rpc:event" ? msg.kind : null;
    const chunkIndex = typeof msg.chunkIndex === "number" ? msg.chunkIndex : -1;
    const totalChunks = typeof msg.totalChunks === "number" ? msg.totalChunks : 0;
    const data = typeof msg.data === "string" ? msg.data : "";
    if (!transferId || !kind || chunkIndex < 0 || totalChunks < 1 || chunkIndex >= totalChunks) return;

    let assembly = this.chunkAssemblies.get(transferId);
    if (!assembly) {
      assembly = {
        kind,
        reqId: typeof msg.reqId === "string" ? msg.reqId : undefined,
        event: typeof msg.event === "string" ? msg.event : undefined,
        totalChunks,
        receivedCount: 0,
        parts: new Array<string>(totalChunks),
        updatedAt: Date.now(),
      };
      this.chunkAssemblies.set(transferId, assembly);
    }

    if (assembly.parts[chunkIndex] === undefined) {
      assembly.parts[chunkIndex] = data;
      assembly.receivedCount += 1;
      assembly.updatedAt = Date.now();
    }

    if (assembly.receivedCount < assembly.totalChunks) return;
    this.chunkAssemblies.delete(transferId);

    try {
      const joined = assembly.parts.join("");
      const parsed = JSON.parse(joined) as Record<string, unknown>;
      if (assembly.kind === "rpc:response" && assembly.reqId) {
        this.resolveRpcResponse(
          assembly.reqId,
          parsed.ok === true,
          parsed.result,
          typeof parsed.error === "string" ? parsed.error : undefined,
        );
      } else if (assembly.kind === "rpc:event") {
        const eventName = typeof parsed.event === "string" ? parsed.event : assembly.event || "";
        if (eventName) {
          this.emitEvent(eventName, parsed.payload);
        }
      }
    } catch (err) {
      if (assembly.kind === "rpc:response" && assembly.reqId) {
        this.resolveRpcResponse(
          assembly.reqId,
          false,
          undefined,
          `分片数据解析失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private resolveRpcResponse(reqId: string, ok: boolean, result: unknown, error?: string): void {
    const pending = this.pendingRpc.get(reqId);
    if (!pending) return;
    this.pendingRpc.delete(reqId);
    window.clearTimeout(pending.timer);
    if (ok) {
      pending.resolve(result);
    } else {
      pending.reject(new Error(error || "远程工作台请求失败。"));
    }
  }

  private rejectAllPendingRpc(reason: string): void {
    for (const [reqId, pending] of this.pendingRpc.entries()) {
      window.clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.pendingRpc.delete(reqId);
    }
  }

  private waitForSocketReady(timeoutMs = 12_000): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.selectedDeviceId) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const unsub = this.subscribeState(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN && this.selectedDeviceId) {
          unsub();
          window.clearInterval(poll);
          resolve();
        } else if (!this.session) {
          unsub();
          window.clearInterval(poll);
          reject(new Error("尚未登录官方云账号。"));
        }
      });
      const poll = window.setInterval(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN && this.selectedDeviceId) {
          unsub();
          window.clearInterval(poll);
          resolve();
        } else if (Date.now() - start > timeoutMs) {
          unsub();
          window.clearInterval(poll);
          reject(new Error("等待连接目标电脑超时，请确认电脑端 Keyline 已打开并登录官方云。"));
        }
      }, 200);
    });
  }

  async invokeRemoteRpc<T = unknown>(
    method: string,
    args: Record<string, unknown> = {},
    timeoutMs = 45_000,
  ): Promise<T> {
    await this.waitForSocketReady(10_000);
    const targetDeviceId = this.selectedDeviceId;
    if (!targetDeviceId) {
      throw new Error("当前没有选中的在线电脑工作站。");
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("官方云实时通道尚未连接。");
    }

    const reqId = `wrpc_${crypto.randomUUID()}`;
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pendingRpc.delete(reqId);
        reject(new Error(`远程调用 ${method} 超时，请确认电脑端 Keyline 已升级到最新版并保持在线。`));
      }, timeoutMs);
      this.pendingRpc.set(reqId, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      const ok = this.sendFrame({
        type: "rpc:request",
        reqId,
        targetDeviceId,
        method,
        args,
      });
      if (!ok) {
        this.pendingRpc.delete(reqId);
        window.clearTimeout(timer);
        reject(new Error("官方云实时通道发送失败。"));
      }
    });
  }
}

export const cloudBridge = new CloudWebBridge();
