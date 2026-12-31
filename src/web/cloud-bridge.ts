import { ARTIFACT_BINARY, binaryArtifactResponse } from "../shared/artifact-download.ts";
import { webRandomUuid } from "./random-uuid.ts";
import { WorkspacePeers } from "../shared/workspace-peers.ts";
import { browserRtc } from "./browser-rtc.ts";
import { OFFLINE_WORKSPACE_METHODS } from "../shared/remote-commands.ts";
import { readChallenge, type HumanAnswer, type HumanChallenge } from "../../packages/agent/human-verification.ts";
import { readEntitlements, type ServiceSummary } from "../../packages/agent/service-entitlements.ts";
import { DEFAULT_CHANNEL_ID, MAX_UPLOAD_BYTES, type ApprovalRequest, type RunTrace, type Snapshot } from "../../packages/agent/protocol.ts";
import {
  clearDeviceBundleCache,
  readDeviceBundleCache,
  tagMatterWithDevice,
  writeDeviceBundleCache,
  type CachedDeviceBundle,
} from "../shared/device-bundle-cache.ts";
import { ALL_WORKSTATIONS_ID } from "../shared/workstation-presentation.ts";
import { consumeDeviceLink } from "./services-link.ts";
import {
  deviceDisplayName,
  FREE_REMOTE_ACCESS_CAPABILITY,
  isDesktopWorkstationDevice,
  isPersonalCloudWorkspaceRpc,
  personalCloudFileTransferMessage,
} from "../shared/cloud-presentation.ts";
import { getLocale, tr } from "../shared/i18n.ts";

export interface CloudUser {
  id: string;
  email: string;
  displayName: string;
  avatarUrl?: string;
  plan: string;
  region: string;
}

export interface CloudTranscriptionRequest {
  audioBase64: string;
  contentType: string;
  durationSec?: number;
  language?: string;
  model?: string;
  prompt?: string;
}

export interface CloudTranscriptionResult {
  id: string;
  model: string;
  text: string;
  language?: string;
  durationSec?: number;
  usage?: {
    chargedTokens: number;
    durationSec?: number;
    durationMs?: number;
  };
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
  remark?: string;
  platform: string;
  arch: string;
  appVersion: string;
  online: boolean;
  lastSeenAt: number;
  isCurrentDevice?: boolean;
  capabilities?: {
    supportsWorkstation?: boolean;
    supportsRpcTunnel?: boolean;
    supportedFeatures?: string[];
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

export type WorkstationState = "loading" | "inactive" | "entitlementError" | "unsupported" | "error" | "unavailable" | "all" | "choose" | "none" | "selected";

export interface CloudBridgeSnapshot {
  workstation: CloudDevice | null;
  workstationState: WorkstationState;
  defaultWorkstation: CloudDevice | null;
  preferredDispatchDeviceId: string | null;
  personalCloudEnabled?: boolean;
  lastRecordAt?: number;
  /** A presence change can arrive before the offline workspace response. */
  offlineRecordsReady: boolean;
  meta: CloudMetaResponse | null;
  session: StoredSession | null;
  wsStatus: BridgeWsStatus;
  devices: CloudDevice[];
  pendingApprovals: Array<Record<string, unknown>>;
  /** Presence only. The selected computer still owns all visible request details. */
  approvalDeviceIds: ReadonlySet<string>;
  lastError: string | null;
  kickedReason: string | null;
}

export class CloudApiError extends Error {
  status: number;
  challenge?: HumanChallenge;
  code?: string;
  retryAfterSeconds?: number;
  inviteCodeRequired?: boolean;
  isNewUser?: boolean;

  constructor(
    message: string,
    opts: { status: number; challenge?: HumanChallenge; code?: string; retryAfterSeconds?: number; inviteCodeRequired?: boolean; isNewUser?: boolean },
  ) {
    super(message);
    this.status = opts.status;
    this.challenge = opts.challenge;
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
    const next = `web_${webRandomUuid().replace(/-/g, "").slice(0, 16)}`;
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

export { isDesktopWorkstationDevice };

async function rawRequest<T>(
  path: string, init: RequestInit & { timeoutMs?: number } = {}, onResponse?: (body: string | number) => void,
): Promise<T> {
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
    headers.set("X-Keyline-Client-Version", "web-0.5.1");
  }
  if (!headers.has("X-Keyline-Protocol-Version")) {
    headers.set("X-Keyline-Protocol-Version", "2");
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
  if (res.ok && path === "/v1/workspace/rpc" && headers.get("Accept") === "application/octet-stream"
      && res.headers.get("Content-Type")?.split(";")[0].trim() === "application/octet-stream") {
    const result = await binaryArtifactResponse(res);
    onResponse?.(result.bytes.byteLength);
    return { ok: true, result } as T;
  }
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
        challenge: readChallenge(res.status, json),
        inviteCodeRequired: json.inviteCodeRequired === true,
        isNewUser: json.isNewUser === true,
      },
    );
  }
  onResponse?.(text);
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

type DraftFile = { localFile?: Blob; base64?: string; name: string; mimeType: string };

function hasLocalFiles(value: unknown): value is DraftFile[] {
  return Array.isArray(value) && value.some(item => item?.localFile instanceof Blob);
}

// Base64 inputs share a single per-message budget on the host. Check this
// before allocating a second copy of a multi-file draft in a mobile tab.
function inlineBytes(file: DraftFile) {
  if (file.localFile instanceof Blob) return file.localFile.size;
  return typeof file.base64 === "string" ? Math.floor(file.base64.replace(/=+$/, "").length * 3 / 4) : 0;
}

export class CloudWebBridge {
  private meta: CloudMetaResponse | null = null;
  private session: StoredSession | null = null;
  private sessionEpoch = 0;
  private wsStatus: BridgeWsStatus = "disconnected";
  private devices: CloudDevice[] = [];
  private workstationId: string | null = null;
  private preferredDispatchDeviceId: string | null = null;
  private deviceListLoaded = false;
  private deviceListFailed = false;
  private deviceRequest = 0;
  private workstationEpoch = 0;
  private bundleSequence = 0;
  private personalCloudEnabled?: boolean;
  private freeRemoteAccess = false;
  private accessRequest = 0;
  private accessFailed = false;
  private accessTimer?: number;
  private lastRecordAt?: number;
  private workspaceOffline?: boolean;
  private offlineDeviceOverrides = new Map<string, boolean>();
  private itemDeviceMap = new Map<string, string>();
  private pendingApprovals: Array<Record<string, unknown>> = [];
  private lastError: string | null = null;
  private kickedReason: string | null = null;
  private cachedSnapshot: CloudBridgeSnapshot | null = null;

  private ws: WebSocket | null = null;
  private peerRefresh?: number;
  private readonly peers = new WorkspacePeers({
    create: browserRtc,
    allowed: () => !!this.session && this.ws?.readyState === 1
      && (this.personalCloudEnabled === true || this.supportsFreeRemoteAccess())
      && typeof globalThis.RTCPeerConnection === "function",
    signal: frame => {
      if (this.ws?.readyState !== 1) return false;
      try { this.ws.send(JSON.stringify(frame)); return true; } catch { return false; }
    },
    event: frame => {
      this.handleWsFrame(frame);
      // Mobile subscribes to scoped conversation updates directly.
      if (!this.mobileViewer && frame.event === "conversation-updated" && !this.peerRefresh) {
        const epoch = this.workstationEpoch;
        this.peerRefresh = window.setTimeout(() => {
          this.peerRefresh = undefined;
          if (!this.mobileViewer && epoch === this.workstationEpoch) this.handleWsFrame({
            type: "workspace:updated", sourceDeviceId: frame.sourceDeviceId, changedTypes: ["live_state"],
          });
        }, 450);
      }
    },
    refresh: sourceDeviceId => this.handleWsFrame({ type: "workspace:updated", sourceDeviceId, changedTypes: ["reconnect"] }),
  });
  private connectTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private mobileViewer = false;

  setMobileViewer(enabled: boolean) {
    this.mobileViewer = enabled;
    this.peers.setMobileViewer(enabled);
    this.updateViewerMode();
  }

  private updateViewerMode() {
    // Older servers ignore the optional field. It applies to this socket only.
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "ping", mobileViewer: this.mobileViewer }));
    }
  }

  private heartbeatTimer: number | null = null;
  private snapshotRequests = new Map<string, Promise<unknown>>();
  private snapshotRefreshTimers = new Map<string, number>();
  private reconnectAttempt = 0;
  private consecutiveHandshakeFailures = 0;
  private lastWsActivityAt = 0;
  private wsSessionSeq = 0;
  private wsOpening = false;
  private lifecycleBound = false;
  private refreshInFlight: { epoch: number; promise: Promise<StoredSession> } | null = null;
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
    window.addEventListener("online", () => {
      nudgeReconnect();
      this.peers.networkChanged();
    });
    window.addEventListener("storage", (ev: StorageEvent) => {
      if (ev.key !== SESSION_KEY && ev.key !== null) return;
      this.syncSessionFromStorage();
    });
    window.addEventListener("pagehide", () => this.peers.quality.flush());
    const connection = (window.navigator as (Navigator & { connection?: EventTarget & { type?: string } }) | undefined)?.connection;
    let networkType = connection?.type;
    connection?.addEventListener?.("change", () => {
      // Ignore bandwidth-only notifications so an offer can finish gathering.
      if (networkType === connection.type) return;
      networkType = connection.type;
      this.peers.networkChanged();
    });
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          nudgeReconnect();
          if (this.session && this.meta?.capabilities?.includes("personal_cloud.v1")) void this.getEntitlements();
        } else {
          this.peers.quality.flush();
        }
      });
    }
  }

  private syncSessionFromStorage(): void {
    const latest = this.loadStoredSession();
    if (!latest) {
      if (!this.session) return;
      this.sessionEpoch += 1;
      this.refreshInFlight = null;
      this.disconnectRealtime();
      this.session = null;
      this.resetWorkstation();
      this.emitState();
      return;
    }
    if (
      this.session
      && latest.user.id === this.session.user.id
      && latest.deviceId === this.session.deviceId
    ) {
      if (
        latest.refreshToken !== this.session.refreshToken
        || latest.accessToken !== this.session.accessToken
        || latest.expiresAt !== this.session.expiresAt
        || latest.user.displayName !== this.session.user.displayName
        || latest.user.avatarUrl !== this.session.user.avatarUrl
      ) {
        this.session = latest;
        this.emitState();
      }
      return;
    }
    this.sessionEpoch += 1;
    this.refreshInFlight = null;
    this.session = latest;
    this.resetWorkstation();
    this.kickedReason = null;
    this.lastError = null;
    this.emitState();
    void this.refreshDevices();
    this.connectRealtime();
  }

  private async withSessionRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
    const locks = typeof navigator !== "undefined"
      ? (navigator as Navigator & { locks?: { request?: <R>(name: string, cb: () => Promise<R>) => Promise<R> } }).locks
      : undefined;
    if (locks && typeof locks.request === "function") {
      return locks.request(SESSION_KEY, fn);
    }
    return fn();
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

  private get workstationStorageKey(): string {
    return "keyline_web_workstation_v1:" + this.session?.user.id;
  }

  private get dispatchStorageKey(): string {
    return "keyline_web_dispatch_device_v1:" + this.session?.user.id;
  }

  private supportsFreeRemoteAccess(): boolean {
    return this.meta?.capabilities?.includes(FREE_REMOTE_ACCESS_CAPABILITY) === true || this.freeRemoteAccess;
  }

  // Remember the target per tab and account. Presence updates must never redirect a task.
  private resetWorkstation(): void {
    this.accessRequest++;
    this.personalCloudEnabled = undefined;
    this.freeRemoteAccess = false;
    this.accessFailed = false;
    if (this.accessTimer !== undefined) window.clearTimeout(this.accessTimer);
    this.accessTimer = undefined;
    this.deviceRequest++;
    this.deviceListLoaded = false;
    this.deviceListFailed = false;
    this.devices = [];
    this.pendingApprovals = [];
    this.offlineDeviceOverrides.clear();
    this.itemDeviceMap.clear();
    this.preferredDispatchDeviceId = null;
    this.resetWorkspaceReads();
    this.workstationId = this.session ? consumeDeviceLink() : null;
    if (!this.session) return;
    if (this.workstationId !== null) {
      this.rememberWorkstation();
    } else {
      try {
        const stored = window.sessionStorage.getItem(this.workstationStorageKey);
        this.workstationId = stored && stored !== ALL_WORKSTATIONS_ID ? stored : null;
      } catch { /* private window */ }
    }
    try {
      this.preferredDispatchDeviceId = window.sessionStorage.getItem(this.dispatchStorageKey);
    } catch { /* private window */ }
  }

  private resetWorkspaceReads(): void {
    this.workstationEpoch++;
    if (this.peerRefresh !== undefined) window.clearTimeout(this.peerRefresh);
    this.peerRefresh = undefined;
    this.peers.select();
    this.snapshotRequests.clear();
    this.eventChunks.clear();
    for (const timer of this.snapshotRefreshTimers.values()) window.clearTimeout(timer);
    this.snapshotRefreshTimers.clear();
    this.lastRecordAt = undefined;
    this.workspaceOffline = undefined;
  }

  private rememberWorkstation(): void {
    if (!this.session) return;
    try {
      window.sessionStorage.setItem(this.workstationStorageKey, this.workstationId ?? ALL_WORKSTATIONS_ID);
    } catch { /* per-tab memory still works */ }
  }

  private applyDevices(devices: CloudDevice[]): void {
    if (!this.session) return;
    const currentId = this.session.deviceId;
    const prevById = new Map(this.devices.map(d => [d.deviceId, d]));
    const previous = this.devices.find(d => d.deviceId === this.workstationId);
    this.devices = devices.map(d => ({ ...d, isCurrentDevice: d.deviceId === currentId }));
    const computers = this.devices.filter(isDesktopWorkstationDevice);
    for (const computer of computers) {
      const prev = prevById.get(computer.deviceId);
      if (!prev || prev.online !== computer.online) {
        this.offlineDeviceOverrides.delete(computer.deviceId);
      }
    }
    if (!this.deviceListLoaded && this.workstationId === null && computers.length === 1) {
      this.workstationId = computers[0].deviceId;
      this.rememberWorkstation();
    }
    this.deviceListLoaded = true;
    this.deviceListFailed = false;
    const selected = computers.find(d => d.deviceId === this.workstationId);
    if (previous?.online !== selected?.online) {
      this.bundleSequence++;
      this.workspaceOffline = undefined;
      this.lastRecordAt = undefined;
      if (!selected || !previous) this.resetWorkspaceReads();
    }
  }

  selectAllWorkstations(): void {
    if ((this.personalCloudEnabled === false && !this.supportsFreeRemoteAccess()) || !this.session || !this.meta?.capabilities?.includes("workspace_device.v1")) return;
    if (this.workstationId === null) return;
    this.resetWorkspaceReads();
    this.workstationId = null;
    this.rememberWorkstation();
    this.emitState();
  }

  selectWorkstation(deviceId: string): void {
    if (deviceId === ALL_WORKSTATIONS_ID) {
      this.selectAllWorkstations();
      return;
    }
    if ((this.personalCloudEnabled === false && !this.supportsFreeRemoteAccess()) || !this.session || !this.meta?.capabilities?.includes("workspace_device.v1")) return;
    const selected = this.devices.find(d => d.deviceId === deviceId && isDesktopWorkstationDevice(d));
    if (!selected || this.workstationId === selected.deviceId) return;
    this.resetWorkspaceReads();
    this.workstationId = selected.deviceId;
    this.rememberWorkstation();
    this.emitState();
  }

  setPreferredDispatchDevice(deviceId: string): void {
    if (!this.session) return;
    const match = this.devices.find(d => d.deviceId === deviceId && isDesktopWorkstationDevice(d));
    if (!match || this.preferredDispatchDeviceId === match.deviceId) return;
    this.preferredDispatchDeviceId = match.deviceId;
    try {
      window.sessionStorage.setItem(this.dispatchStorageKey, match.deviceId);
    } catch { /* ignore */ }
    this.emitState();
  }

  private effectiveDevice(device: CloudDevice): CloudDevice {
    const offlineOverride = this.offlineDeviceOverrides.get(device.deviceId);
    const online = offlineOverride !== undefined ? !offlineOverride : device.online;
    return online === device.online ? device : { ...device, online };
  }

  private pickDefaultWorkstation(computers: readonly CloudDevice[]): CloudDevice | null {
    if (!computers.length) return null;
    const effective = computers.map(d => this.effectiveDevice(d));
    const preferred = this.preferredDispatchDeviceId
      ? effective.find(d => d.deviceId === this.preferredDispatchDeviceId)
      : undefined;
    if (preferred?.online) return preferred;
    const sorted = [...effective].sort((a, b) => Number(b.online) - Number(a.online) || (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
    return sorted[0] ?? null;
  }

  private getWorkstation(): Pick<CloudBridgeSnapshot, "workstation" | "workstationState" | "defaultWorkstation" | "lastRecordAt"> {
    const freeRemote = this.supportsFreeRemoteAccess();
    // Keep the account, devices and inbound shares available even without a paid workstation.
    if (this.personalCloudEnabled === false && !freeRemote) return { workstation: null, workstationState: "inactive", defaultWorkstation: null };
    if (this.session && this.meta?.capabilities?.includes("personal_cloud.v1") && !this.personalCloudEnabled && !freeRemote) {
      return { workstation: null, workstationState: this.accessFailed ? "entitlementError" : "loading", defaultWorkstation: null };
    }
    if (!this.deviceListLoaded) {
      return { workstation: null, workstationState: this.deviceListFailed ? "error" : "loading", defaultWorkstation: null };
    }
    if (!this.meta?.capabilities?.includes("workspace_device.v1")) {
      return { workstation: null, workstationState: this.meta ? "unsupported" : "error", defaultWorkstation: null };
    }
    const computers = this.devices.filter(isDesktopWorkstationDevice);
    const selected = computers.find(d => d.deviceId === this.workstationId);
    if (!selected) {
      if (this.workstationId !== null) {
        return { workstation: null, workstationState: "unavailable", defaultWorkstation: null };
      }
      if (computers.length > 0) {
        return {
          workstation: null,
          workstationState: "all",
          defaultWorkstation: this.pickDefaultWorkstation(computers),
          lastRecordAt: this.lastRecordAt,
        };
      }
      return { workstation: null, workstationState: "none", defaultWorkstation: null };
    }
    const override = this.offlineDeviceOverrides.get(selected.deviceId);
    const online = this.workspaceOffline !== undefined
      ? !this.workspaceOffline
      : override !== undefined
        ? !override
        : selected.online;
    const workstation = online === selected.online ? selected : { ...selected, online };
    return { workstation, workstationState: "selected", defaultWorkstation: workstation, lastRecordAt: this.lastRecordAt };
  }

  // Attachments can take longer than a workstation switch or account change.
  captureWorkstation(): () => void {
    const epoch = this.workstationEpoch;
    return () => {
      if (epoch !== this.workstationEpoch) {
        throw new Error(tr("电脑或账号已切换，请重新操作。", "Computer or account changed. Please try again."));
      }
    };
  }

  private workstationApprovals(): Array<Record<string, unknown>> {
    const { workstation, workstationState } = this.getWorkstation();
    if (workstationState === "all") {
      const computerIds = new Set(this.devices.filter(isDesktopWorkstationDevice).map(d => d.deviceId));
      return this.pendingApprovals.filter(a => {
        const id = a.requestDeviceId ?? a.sourceDeviceId;
        return typeof id === "string" && computerIds.has(id);
      });
    }
    if (!workstation) return [];
    // A pending account-wide approval may have outlived its original computer.
    return this.pendingApprovals.filter(a => (a.requestDeviceId ?? a.sourceDeviceId) === workstation.deviceId);
  }

  subscribeState = (listener: StateListenerFn): (() => void) => {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  };

  getSnapshot = (): CloudBridgeSnapshot => {
    if (!this.cachedSnapshot) {
      const target = this.getWorkstation();
      const { workstation } = target;
      const mappedDevices = this.devices.map(d => {
        if (workstation && d.deviceId === workstation.deviceId) return workstation;
        return this.effectiveDevice(d);
      });
      this.cachedSnapshot = {
        ...target,
        preferredDispatchDeviceId: this.preferredDispatchDeviceId,
        personalCloudEnabled: this.personalCloudEnabled,
        offlineRecordsReady: this.workspaceOffline === true,
        meta: this.meta,
        session: this.session,
        wsStatus: this.wsStatus,
        devices: mappedDevices,
        pendingApprovals: this.workstationApprovals(),
        approvalDeviceIds: new Set(this.pendingApprovals
          .map(a => a.requestDeviceId ?? a.sourceDeviceId)
          .filter((id): id is string => typeof id === "string" && id !== "")),
        lastError: this.lastError,
        kickedReason: this.kickedReason,
      };
    }
    return this.cachedSnapshot;
  };

  private emitState(): void {
    this.cachedSnapshot = null;
    const target = this.getWorkstation();
    this.peers.select(target.workstation ?? target.defaultWorkstation ?? undefined);
    for (const listener of this.stateListeners) {
      listener();
    }
    this.emitEvent("cloud-state-update", this.buildCloudStatusSnapshot());
  }

  buildCloudStatusSnapshot(): Record<string, unknown> {
    const { devices, workstation, pendingApprovals } = this.getSnapshot();
    const onlineWorkstations = devices.filter((d) => d.online && isDesktopWorkstationDevice(d));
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
      devices,
      supportsDeviceRemarks: this.supportsDeviceRemarks,
      supportsUserProfile: this.supportsUserProfile,
      personalCloudEnabled: this.personalCloudEnabled,
      ...(this.supportsFreeRemoteAccess() ? { freeRemoteAccess: true } : {}),
      supportsPersonalSharing: this.meta?.capabilities?.includes("personal_sharing.v1") === true,
      onlineWorkstationCount: onlineWorkstations.length,
      workstationId: workstation?.deviceId,
      remotePendingApprovals: pendingApprovals,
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
      this.meta = await rawRequest<CloudMetaResponse>("/v1/meta/region", { timeoutMs: 8_000 });
      this.emitState();
    } catch {
      // ignore transient offline
    }
  }

  private applyCloudAccess(enabled: boolean): void {
    if (enabled === this.personalCloudEnabled && !this.accessFailed) return;
    this.accessFailed = false;
    this.personalCloudEnabled = enabled;
    if (!enabled && !this.supportsFreeRemoteAccess()) {
      this.pendingApprovals = [];
      this.resetWorkspaceReads();
    }
    this.emitState();
  }

  async getEntitlements() {
    const request = ++this.accessRequest;
    const capability = "entitlements.v1";
    if (this.session && !this.meta?.capabilities?.includes(capability)) await this.refreshMeta();
    const result = await readEntitlements(
      () => ({ userId: this.session?.user.id, serverUrl: window.location.origin }),
      this.meta?.capabilities?.includes(capability) ?? true,
      path => this.authedJson<ServiceSummary>(path),
    );
    if (request !== this.accessRequest) return result;
    if (result.state === "ready") {
      const { cloud, grants } = result.summary;
      if (cloud.freeRemoteAccess === true) this.freeRemoteAccess = true;
      // A pre-subscription server does not send enabled. Its existing access remains unchanged.
      if (cloud.enabled !== undefined || this.meta?.capabilities?.includes("personal_cloud.v1")) {
        this.applyCloudAccess(cloud.enabled !== false);
        if (this.accessTimer !== undefined) window.clearTimeout(this.accessTimer);
        const now = Date.now();
        const delay = Math.min(...grants.filter(g => g.plan.kind === "cloud" || g.plan.kind === "bundle")
          .flatMap(g => [g.startsAt, g.expiresAt]).filter(t => t > now)) - now;
        if (Number.isFinite(delay)) {
          this.accessTimer = window.setTimeout(() => void this.getEntitlements(), Math.min(delay, 2_147_483_647));
        }
      }
    } else if (this.personalCloudEnabled === undefined && this.meta?.capabilities?.includes("personal_cloud.v1") && !this.supportsFreeRemoteAccess()) {
      this.accessFailed = true;
      this.emitState();
    }
    return result;
  }

  async init(): Promise<void> {
    if (this.session) this.resetWorkstation();
    await this.refreshMeta();
    if (this.session) {
      void this.refreshDevices();
      this.connectRealtime();
    }
  }

  async sendEmailOtp(email: string, inviteCode?: string, human?: HumanAnswer) {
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
        ...(human ? { human } : {}),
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
      appVersion: "web-0.5.1",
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
    this.sessionEpoch += 1;
    this.refreshInFlight = null;
    this.session = next;
    this.resetWorkstation();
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
    const startEpoch = this.sessionEpoch;
    const storedBeforeLock = this.loadStoredSession();
    if (storedBeforeLock) {
      if (storedBeforeLock.user.id !== this.session.user.id || storedBeforeLock.deviceId !== this.session.deviceId) {
        this.syncSessionFromStorage();
        throw new CloudApiError(tr("账号已切换，请重试。", "Account changed. Please try again."), {
          status: 409,
          code: "SESSION_CHANGED",
        });
      }
      if (storedBeforeLock.refreshToken !== this.session.refreshToken) {
        this.session = storedBeforeLock;
        this.emitState();
      }
    }
    if (!opts?.forceRefresh && Date.now() < this.session.expiresAt - 45_000) {
      return this.session;
    }
    if (!this.refreshInFlight || this.refreshInFlight.epoch !== startEpoch) {
      const current = this.session;
      const runRefresh = async (): Promise<StoredSession> => this.withSessionRefreshLock(async () => {
        if (this.sessionEpoch !== startEpoch) {
          throw new CloudApiError(tr("账号已切换，请重试。", "Account changed. Please try again."), {
            status: 409,
            code: "SESSION_CHANGED",
          });
        }
        const stored = this.loadStoredSession();
        const hadStoredSession = Boolean(storedBeforeLock || stored);
        if (hadStoredSession && !stored) {
          this.syncSessionFromStorage();
          throw new CloudApiError(tr("尚未登录官方云账号。", "Not signed in to a Keyline Cloud account."), {
            status: 401,
            code: "UNAUTHORIZED",
          });
        }
        if (stored) {
          if (stored.user.id !== current.user.id || stored.deviceId !== current.deviceId) {
            this.syncSessionFromStorage();
            throw new CloudApiError(tr("账号已切换，请重试。", "Account changed. Please try again."), {
              status: 409,
              code: "SESSION_CHANGED",
            });
          }
          if (
            stored.refreshToken !== current.refreshToken
            && (!opts?.forceRefresh || stored.accessToken !== current.accessToken)
          ) {
            this.session = stored;
            this.emitState();
            return stored;
          }
          if (!opts?.forceRefresh && Date.now() < stored.expiresAt - 45_000) {
            this.session = stored;
            this.emitState();
            return stored;
          }
        }
        const target = stored ?? current;
        try {
          const res = await rawRequest<{
            user?: CloudUser;
            tokens: { accessToken: string; refreshToken: string; expiresAt: number };
          }>("/v1/auth/refresh", {
            method: "POST",
            body: JSON.stringify({
              refreshToken: target.refreshToken,
              deviceId: target.deviceId,
            }),
            timeoutMs: WEB_REFRESH_TIMEOUT_MS,
          });
          if (this.sessionEpoch !== startEpoch) {
            throw new CloudApiError(tr("账号已切换，请重试。", "Account changed. Please try again."), {
              status: 409,
              code: "SESSION_CHANGED",
            });
          }
          const latestAfterRefresh = this.loadStoredSession();
          if (hadStoredSession && !latestAfterRefresh) {
            this.syncSessionFromStorage();
            throw new CloudApiError(tr("尚未登录官方云账号。", "Not signed in to a Keyline Cloud account."), {
              status: 401,
              code: "UNAUTHORIZED",
            });
          }
          if (latestAfterRefresh) {
            if (latestAfterRefresh.user.id !== target.user.id || latestAfterRefresh.deviceId !== target.deviceId) {
              this.syncSessionFromStorage();
              throw new CloudApiError(tr("账号已切换，请重试。", "Account changed. Please try again."), {
                status: 409,
                code: "SESSION_CHANGED",
              });
            }
            if (latestAfterRefresh.refreshToken !== target.refreshToken) {
              // Another tab/flow already rotated forward while this refresh was in flight; adopt newer tokens instead of regressing.
              this.session = latestAfterRefresh;
              this.emitState();
              return latestAfterRefresh;
            }
          }
          const updated: StoredSession = {
            ...target,
            user: res.user ?? target.user,
            accessToken: res.tokens.accessToken,
            refreshToken: res.tokens.refreshToken,
            expiresAt: res.tokens.expiresAt,
          };
          this.session = updated;
          this.saveStoredSession(updated);
          this.emitState();
          return updated;
        } catch (err) {
          // Only clear session on terminal auth errors (401 / revoked / invalid refresh token).
          // Transient 502/503/network errors during cloud restarts must keep the session intact and retry.
          if (isTerminalWebRefreshError(err)) {
            if (this.sessionEpoch !== startEpoch) {
              throw err;
            }
            const latest = this.loadStoredSession();
            if (latest) {
              if (latest.user.id !== target.user.id || latest.deviceId !== target.deviceId) {
                this.syncSessionFromStorage();
                throw err;
              }
              if (latest.refreshToken !== target.refreshToken) {
                this.session = latest;
                this.emitState();
                return latest;
              }
            }
            const reason = err instanceof CloudApiError && err.message
              ? err.message
              : tr("登录状态已过期，请重新登录。", "Session expired. Please sign in again.");
            this.sessionEpoch += 1;
            this.disconnectRealtime();
            this.session = null;
            this.resetWorkstation();
            this.saveStoredSession(null);
            this.lastError = reason;
            this.kickedReason = reason;
            this.emitState();
          }
          throw err;
        }
      });
      const entry = { epoch: startEpoch, promise: null as unknown as Promise<StoredSession> };
      entry.promise = runRefresh().finally(() => {
        if (this.refreshInFlight === entry) {
          this.refreshInFlight = null;
        }
      });
      this.refreshInFlight = entry;
    }
    return this.refreshInFlight.promise;
  }

  async authedJson<T>(path: string, init: RequestInit & { timeoutMs?: number } = {}, rpcMethod?: string): Promise<T> {
    const active = await this.ensureFreshSession();
    const isCurrent = () => this.session?.user.id === active.user.id && this.session.deviceId === active.deviceId;
    const send = (token: string) => rawRequest<T>(path, {
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` },
    }, path === "/v1/workspace/rpc" ? text => {
      if (!isCurrent()) return;
      if (typeof init.body === "string") this.peers.quality.traffic("relayBytes", init.body, rpcMethod, true);
      this.peers.quality.traffic("relayBytes", text, rpcMethod);
    } : undefined).catch(err => {
      if (isCurrent() && err instanceof CloudApiError && err.code === "CLOUD_SERVICE_REQUIRED") {
        this.accessRequest++;
        this.applyCloudAccess(false);
      }
      throw err;
    });
    try {
      return await send(active.accessToken);
    } catch (err) {
      if (err instanceof CloudApiError && err.status === 401 && isCurrent()) {
        const refreshed = await this.ensureFreshSession({ forceRefresh: true });
        return send(refreshed.accessToken);
      }
      throw err;
    }
  }

  readConversationPage(channelId: string, beforeRunId?: string) {
    return this.invokeCloudWorkspaceRpc<Snapshot>("snapshot", {
      channelId, conversationPage: true, ...(beforeRunId ? { beforeRunId } : {}),
    });
  }

  readRunTrace(runId: string, scope: { taskId: string } | { channelId: string }) {
    return this.invokeCloudWorkspaceRpc<RunTrace | null>("run_trace", { runId, ...scope });
  }

  async transcribeAudio(req: CloudTranscriptionRequest): Promise<CloudTranscriptionResult> {
    try {
      return await this.authedJson<CloudTranscriptionResult>("/v1/media/transcriptions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": webRandomUuid(),
          "X-Keyline-Media-Source": "mobile-pwa",
        },
        body: JSON.stringify(req),
        timeoutMs: 65_000,
      });
    } catch (err) {
      if (err instanceof CloudApiError) {
        const code = err.code ?? "";
        if (err.status === 503 || code === "media_unavailable") {
          throw new CloudApiError(
            tr("云端语音识别尚未启用，请先在服务端配置转写模型。", "Cloud speech-to-text is not enabled on this server yet."),
            { status: err.status, code: code || "media_unavailable" },
          );
        }
        if (err.status === 402 || code === "insufficient_ai_balance") {
          throw new CloudApiError(
            tr("AI 余额不足，无法完成语音转写。", "Insufficient AI balance for voice transcription."),
            { status: err.status, code: code || "insufficient_ai_balance" },
          );
        }
        if (err.status === 429 || code === "media_busy") {
          throw new CloudApiError(
            tr("语音识别服务正忙，请稍后重试。", "Voice transcription is busy. Please try again."),
            { status: err.status, code: code || "media_busy" },
          );
        }
        if (err.status === 400 || code === "invalid_request") {
          throw new CloudApiError(
            tr("录音格式或时长不支持，请重新录制。", "Unsupported audio format or duration. Please try again."),
            { status: err.status, code: code || "invalid_request" },
          );
        }
      }
      throw err;
    }
  }

  registerBundleItems(deviceId: string, bundle: Record<string, unknown>): void {
    const cleanDevice = deviceId.trim();
    if (!cleanDevice || !bundle || typeof bundle !== "object") return;
    const matters = Array.isArray(bundle.matters) ? bundle.matters : [];
    for (const item of matters) {
      if (!item || typeof item !== "object") continue;
      const m = item as { task?: { id?: string; channelId?: string }; channelId?: string };
      if (typeof m.task?.id === "string" && m.task.id) this.itemDeviceMap.set(`task:${m.task.id}`, cleanDevice);
      const cid = typeof m.channelId === "string" ? m.channelId : m.task?.channelId;
      if (typeof cid === "string" && cid) this.itemDeviceMap.set(`channel:${cid}`, cleanDevice);
    }
    const approvals = Array.isArray(bundle.approvals) ? bundle.approvals : [];
    for (const item of approvals) {
      if (!item || typeof item !== "object") continue;
      const a = item as { id?: string; approvalId?: string };
      const aid = String(a.approvalId || a.id || "").trim();
      if (aid) this.itemDeviceMap.set(`approval:${aid}`, cleanDevice);
    }
    const channels = Array.isArray(bundle.channels) ? bundle.channels : [];
    for (const item of channels) {
      if (!item || typeof item !== "object") continue;
      const c = item as { id?: string };
      if (typeof c.id === "string" && c.id) this.itemDeviceMap.set(`channel:${c.id}`, cleanDevice);
    }
    const projects = Array.isArray(bundle.projects) ? bundle.projects : [];
    for (const item of projects) {
      if (!item || typeof item !== "object") continue;
      const p = item as { id?: string };
      if (typeof p.id === "string" && p.id) this.itemDeviceMap.set(`project:${p.id}`, cleanDevice);
    }
    const documents = Array.isArray(bundle.documents) ? bundle.documents : [];
    for (const item of documents) {
      if (!item || typeof item !== "object") continue;
      const d = item as { id?: string };
      if (typeof d.id === "string" && d.id) this.itemDeviceMap.set(`doc:${d.id}`, cleanDevice);
    }
    const agents = Array.isArray(bundle.agents) ? bundle.agents : [];
    for (const item of agents) {
      if (!item || typeof item !== "object") continue;
      const ag = item as { id?: string };
      if (typeof ag.id === "string" && ag.id) this.itemDeviceMap.set(`agent:${ag.id}`, cleanDevice);
    }
  }

  resolveDeviceIdForItem(kind: "task" | "channel" | "approval" | "project" | "doc" | "agent", id?: string | null): string | undefined {
    const clean = (id ?? "").trim();
    if (!clean) return undefined;
    if (kind === "approval") {
      const fromPending = this.pendingApprovals.find(a => String(a.approvalId || a.id || "").trim() === clean);
      const dev = fromPending?.requestDeviceId ?? fromPending?.sourceDeviceId;
      if (typeof dev === "string" && dev.trim()) return dev.trim();
    }
    return this.itemDeviceMap.get(`${kind}:${clean}`);
  }

  private resolveTargetDeviceForAllMode(method: string, args: Record<string, unknown>): CloudDevice | null {
    const computers = this.devices.filter(isDesktopWorkstationDevice).map(d => this.effectiveDevice(d));
    const findComputer = (id?: string | null) => (id ? computers.find(d => d.deviceId === id) ?? null : null);

    if (typeof args.targetDeviceId === "string" && args.targetDeviceId.trim()) {
      return findComputer(args.targetDeviceId.trim());
    }
    const approvalId = typeof args.approvalId === "string" ? args.approvalId
      : (method === "approval_resolve" || method === "cloud_approval_resolve" || method === "approval_get") && typeof args.id === "string"
        ? args.id : undefined;
    if (approvalId) {
      const dev = findComputer(this.resolveDeviceIdForItem("approval", approvalId));
      if (dev) return dev;
    }
    const taskId = typeof args.taskId === "string" ? args.taskId
      : typeof args.rootTaskId === "string" ? args.rootTaskId
      : typeof args.matterId === "string" ? args.matterId : undefined;
    if (taskId) {
      const dev = findComputer(this.resolveDeviceIdForItem("task", taskId));
      if (dev) return dev;
    }
    if (typeof args.channelId === "string") {
      const dev = findComputer(this.resolveDeviceIdForItem("channel", args.channelId));
      if (dev) return dev;
    }
    const docId = typeof args.documentId === "string" ? args.documentId
      : (method === "doc_get" || method === "doc_delete" || method === "doc_revisions") && typeof args.id === "string"
        ? args.id : undefined;
    if (docId) {
      const dev = findComputer(this.resolveDeviceIdForItem("doc", docId));
      if (dev) return dev;
    }
    if (typeof args.projectId === "string") {
      const dev = findComputer(this.resolveDeviceIdForItem("project", args.projectId));
      if (dev) return dev;
    }
    if (typeof args.agentId === "string") {
      const dev = findComputer(this.resolveDeviceIdForItem("agent", args.agentId));
      if (dev) return dev;
    }
    return this.getWorkstation().defaultWorkstation;
  }

  private cacheDeviceBundle(device: CloudDevice, bundle: Record<string, unknown>): void {
    const userId = this.session?.user.id;
    if (!userId || !bundle || bundle.workspaceOffline === true) return;
    writeDeviceBundleCache(userId, device.deviceId, deviceDisplayName(device), bundle as unknown as CachedDeviceBundle);
  }

  private async fetchAggregatedWorkspaceBundle<T>(args: Record<string, unknown>): Promise<T> {
    const userId = this.session?.user.id ?? "";
    const computers = this.devices.filter(isDesktopWorkstationDevice).map(d => this.effectiveDevice(d));
    const defaultDev = this.pickDefaultWorkstation(computers);
    const { targetDeviceId: _ignored, ...baseArgs } = args;

    const results = await Promise.all(computers.map(async (computer) => {
      const name = deviceDisplayName(computer);
      if (computer.online) {
        try {
          const bundle = await this.invokeDeviceWorkspaceRpc<Record<string, unknown>>(
            computer.deviceId,
            "channel_workspace_bundle",
            baseArgs,
          );
          if (bundle && typeof bundle === "object" && bundle.workspaceOffline !== true) {
            return { computer, name, bundle, offline: false, cachedAt: undefined as number | undefined };
          }
        } catch {
          // Fall back to local read-only cache below so one unreachable host never blocks the rest.
        }
      }
      const cached = userId ? readDeviceBundleCache(userId, computer.deviceId) : null;
      return {
        computer,
        name,
        bundle: cached ? (cached as unknown as Record<string, unknown>) : null,
        offline: true,
        cachedAt: cached?.cachedAt,
      };
    }));

    const primaryEntry = (defaultDev ? results.find(r => r.computer.deviceId === defaultDev.deviceId && r.bundle) : undefined)
      ?? results.find(r => !r.offline && r.bundle)
      ?? results.find(r => r.bundle);
    const primary = (primaryEntry?.bundle ?? {}) as Record<string, unknown>;

    const mergedMatters: Array<Record<string, unknown>> = [];
    const mergedApprovals: Array<Record<string, unknown>> = [];
    const mergedProjects: Array<Record<string, unknown>> = [];
    const mergedChannels: Array<Record<string, unknown>> = [];
    const mergedAgents: Array<Record<string, unknown>> = [];
    const mergedDocuments: Array<Record<string, unknown>> = [];
    const mergedLiveRuns: Array<Record<string, unknown>> = [];
    const mergedAsyncCommands: Array<Record<string, unknown>> = [];
    const mergedByAgent: Record<string, number> = {};
    let totalActiveRuns = 0;

    const seenProjectIds = new Set<string>();
    const seenChannelIds = new Set<string>();
    const seenAgentIds = new Set<string>();
    const seenApprovalIds = new Set<string>();

    for (const entry of results) {
      const b = entry.bundle;
      if (!b) continue;
      this.registerBundleItems(entry.computer.deviceId, b);
      const tag = {
        deviceId: entry.computer.deviceId,
        deviceName: entry.name,
        offline: entry.offline,
        cachedAt: entry.cachedAt,
      };
      if (Array.isArray(b.matters)) {
        for (const matter of b.matters) {
          if (matter && typeof matter === "object") {
            mergedMatters.push(tagMatterWithDevice(matter as never, tag) as unknown as Record<string, unknown>);
          }
        }
      }
      if (!entry.offline && Array.isArray(b.approvals)) {
        for (const ap of b.approvals) {
          if (!ap || typeof ap !== "object") continue;
          const rec = ap as Record<string, unknown>;
          const id = String(rec.approvalId || rec.id || "").trim();
          if (!id || seenApprovalIds.has(id)) continue;
          seenApprovalIds.add(id);
          mergedApprovals.push({
            ...rec,
            requestDeviceId: entry.computer.deviceId,
            requestDeviceName: entry.name,
            sourceDeviceId: entry.computer.deviceId,
            sourceDeviceName: entry.name,
          });
        }
      }
      if (Array.isArray(b.projects)) {
        for (const p of b.projects) {
          if (!p || typeof p !== "object") continue;
          const rec = p as Record<string, unknown>;
          const pid = String(rec.id || "");
          if (pid && !seenProjectIds.has(pid)) {
            seenProjectIds.add(pid);
            mergedProjects.push({
              ...rec,
              sourceDeviceId: entry.computer.deviceId,
              sourceDeviceName: entry.name,
              ...(entry.offline ? { sourceDeviceOffline: true } : {}),
            });
          }
        }
      }
      if (Array.isArray(b.channels)) {
        for (const ch of b.channels) {
          if (!ch || typeof ch !== "object") continue;
          const rec = ch as Record<string, unknown>;
          const cid = String(rec.id || "");
          if (cid && !seenChannelIds.has(cid)) {
            seenChannelIds.add(cid);
            mergedChannels.push({
              ...rec,
              sourceDeviceId: entry.computer.deviceId,
              sourceDeviceName: entry.name,
              ...(entry.offline ? { sourceDeviceOffline: true } : {}),
            });
          }
        }
      }
      if (Array.isArray(b.agents)) {
        for (const ag of b.agents) {
          if (!ag || typeof ag !== "object") continue;
          const rec = ag as Record<string, unknown>;
          const aid = String(rec.id || "");
          if (aid && !seenAgentIds.has(aid)) {
            seenAgentIds.add(aid);
            mergedAgents.push({
              ...rec,
              sourceDeviceId: entry.computer.deviceId,
              sourceDeviceName: entry.name,
            });
          }
        }
      }
      if (Array.isArray(b.documents)) {
        for (const doc of b.documents) {
          if (doc && typeof doc === "object") {
            mergedDocuments.push({ ...(doc as Record<string, unknown>), sourceDeviceId: entry.computer.deviceId });
          }
        }
      }
      if (!entry.offline && Array.isArray(b.liveRuns)) {
        for (const run of b.liveRuns) {
          if (run && typeof run === "object") {
            mergedLiveRuns.push({ ...(run as Record<string, unknown>), sourceDeviceId: entry.computer.deviceId });
          }
        }
      }
      if (!entry.offline && Array.isArray(b.activeAsyncCommands)) {
        for (const cmd of b.activeAsyncCommands) {
          if (cmd && typeof cmd === "object") {
            mergedAsyncCommands.push({ ...(cmd as Record<string, unknown>), sourceDeviceId: entry.computer.deviceId });
          }
        }
      }
      if (!entry.offline && b.activeRunCounts && typeof b.activeRunCounts === "object") {
        const counts = b.activeRunCounts as { total?: number; byAgent?: Record<string, number> };
        totalActiveRuns += Number(counts.total ?? 0);
        for (const [agId, count] of Object.entries(counts.byAgent ?? {})) {
          mergedByAgent[agId] = (mergedByAgent[agId] ?? 0) + Number(count ?? 0);
        }
      }
    }

    mergedMatters.sort((a, b) => {
      const aRec = a as { lastDeliveredAt?: number; task?: { updatedAt?: number; createdAt?: number } };
      const bRec = b as { lastDeliveredAt?: number; task?: { updatedAt?: number; createdAt?: number } };
      return (bRec.lastDeliveredAt ?? bRec.task?.updatedAt ?? bRec.task?.createdAt ?? 0)
        - (aRec.lastDeliveredAt ?? aRec.task?.updatedAt ?? aRec.task?.createdAt ?? 0);
    });

    const allOffline = results.length > 0 && results.every(r => r.offline);
    return {
      ...primary,
      organizations: Array.isArray(primary.organizations) ? primary.organizations : [],
      activeOrgId: primary.activeOrgId ?? null,
      providers: Array.isArray(primary.providers) ? primary.providers : [],
      mailbox: Array.isArray(primary.mailbox) ? primary.mailbox : [],
      snapshot: primary.snapshot ?? { messages: [], memory: [], runs: [], tasks: [], approvals: [] },
      matters: mergedMatters,
      approvals: mergedApprovals,
      projects: mergedProjects,
      channels: mergedChannels,
      agents: mergedAgents,
      documents: mergedDocuments,
      liveRuns: mergedLiveRuns,
      activeAsyncCommands: mergedAsyncCommands,
      activeRunCounts: { total: totalActiveRuns, byAgent: mergedByAgent },
      workspaceOffline: allOffline,
    } as T;
  }

  async invokeDeviceWorkspaceRpc<T = unknown>(
    deviceId: string,
    method: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    if (this.personalCloudEnabled === false && !this.supportsFreeRemoteAccess()) {
      throw new CloudApiError(tr("远程访问需开通个人云服务。", "Remote access requires personal cloud."), {
        status: 403, code: "CLOUD_SERVICE_REQUIRED",
      });
    }
    if (this.personalCloudEnabled === false && isPersonalCloudWorkspaceRpc(method, args)) {
      throw new CloudApiError(personalCloudFileTransferMessage(), {
        status: 403, code: "CLOUD_SERVICE_REQUIRED",
      });
    }
    if (!this.meta?.capabilities?.includes("workspace_device.v1")) {
      throw new Error(tr("当前云服务不支持指定电脑，请联系管理员升级。", "This service needs an update to support computer selection."));
    }
    const rawTarget = this.devices.find(d => d.deviceId === deviceId && isDesktopWorkstationDevice(d));
    if (!rawTarget) {
      throw new Error(tr("目标电脑不可用，请刷新后重试。", "The requested computer is unavailable."));
    }
    const target = this.effectiveDevice(rawTarget);
    if (!target.online && !OFFLINE_WORKSPACE_METHODS.has(method)) {
      throw new Error(tr("请等「{name}」上线后再操作。", "Wait for {name} to come online.", { name: deviceDisplayName(target) }));
    }
    const scoped = { ...args, targetDeviceId: target.deviceId };
    if (method !== "snapshot") return this.requestWorkspaceRpc<T>(method, scoped, target);

    const key = snapshotRequestKey(scoped);
    const existing = this.snapshotRequests.get(key);
    if (existing) return existing as Promise<T>;

    const request = this.requestWorkspaceRpc<T>(method, scoped, target).finally(() => {
      if (this.snapshotRequests.get(key) === request) this.snapshotRequests.delete(key);
    });
    this.snapshotRequests.set(key, request);
    return request;
  }

  async invokeCloudWorkspaceRpc<T = unknown>(
    method: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const { workstation, workstationState } = this.getWorkstation();
    if (workstationState === "all") {
      if (typeof args.targetDeviceId === "string" && args.targetDeviceId.trim()) {
        return this.invokeDeviceWorkspaceRpc<T>(args.targetDeviceId.trim(), method, args);
      }
      if (method === "channel_workspace_bundle") {
        return this.fetchAggregatedWorkspaceBundle<T>(args);
      }
      const target = this.resolveTargetDeviceForAllMode(method, args);
      if (!target) {
        throw new Error(tr("暂无可用的在线电脑。", "No online computer available."));
      }
      return this.invokeDeviceWorkspaceRpc<T>(target.deviceId, method, args);
    }
    if (!workstation) {
      // The account, teams and plan views stay usable without a personal computer.
      if (method === "channel_workspace_bundle") {
        return {
          organizations: [], activeOrgId: null, channels: [], agents: [], providers: [], approvals: [],
          mailbox: [], matters: [], projects: [], documents: [], activeRunCounts: { total: 0, byAgent: {} },
          snapshot: { messages: [], memory: [], runs: [], tasks: [], approvals: [] },
        } as T;
      }
      if (this.personalCloudEnabled === false && !this.supportsFreeRemoteAccess()) {
        throw new CloudApiError(tr("远程访问需开通个人云服务。", "Remote access requires personal cloud."), {
          status: 403, code: "CLOUD_SERVICE_REQUIRED",
        });
      }
      if (this.personalCloudEnabled === false && isPersonalCloudWorkspaceRpc(method, args)) {
        throw new CloudApiError(personalCloudFileTransferMessage(), {
          status: 403, code: "CLOUD_SERVICE_REQUIRED",
        });
      }
      throw new Error(tr("请先选择要访问的电脑。", "Choose a computer first."));
    }
    if (args.targetDeviceId && args.targetDeviceId !== workstation.deviceId) {
      throw new Error(tr("目标电脑已更改，请重新选择。", "The target computer changed. Select it again."));
    }
    if (!workstation.online && !OFFLINE_WORKSPACE_METHODS.has(method)) {
      throw new Error(tr("请等「{name}」上线后再操作。", "Wait for {name} to come online.", { name: deviceDisplayName(workstation) }));
    }
    const scoped = { ...args, targetDeviceId: workstation.deviceId };
    if (method !== "snapshot") return this.requestWorkspaceRpc<T>(method, scoped, workstation);

    const key = snapshotRequestKey(scoped);
    const existing = this.snapshotRequests.get(key);
    if (existing) return existing as Promise<T>;

    const request = this.requestWorkspaceRpc<T>(method, scoped, workstation).finally(() => {
      if (this.snapshotRequests.get(key) === request) this.snapshotRequests.delete(key);
    });
    this.snapshotRequests.set(key, request);
    return request;
  }

  private async requestWorkspaceRpc<T>(method: string, args: Record<string, unknown>, targetDevice?: CloudDevice): Promise<T> {
    const assertCurrent = this.captureWorkstation();
    const isSingleBundle = method === "channel_workspace_bundle" && this.workstationId !== null;
    const bundleSequence = isSingleBundle ? ++this.bundleSequence : undefined;
    const { targetDeviceId, ...payload } = args;
    const device = String(targetDeviceId);
    const needsPersonalCloud = isPersonalCloudWorkspaceRpc(method, payload);
    if (needsPersonalCloud && this.personalCloudEnabled === false) {
      throw new CloudApiError(personalCloudFileTransferMessage(), {
        status: 403,
        code: "CLOUD_SERVICE_REQUIRED",
      });
    }
    const relay = async (name: string, data: Record<string, unknown>) => {
      assertCurrent();
      const parameters: Record<string, unknown> = { ...data, targetDeviceId };
      if (hasLocalFiles(data.attachments)) {
        const files = [];
        for (const item of data.attachments) {
          if (!(item.localFile instanceof Blob)) {
            files.push(item);
            continue;
          }
          const upload = await this.uploadRelayAttachment(item.localFile, item.name, item.mimeType, device);
          assertCurrent();
          files.push({ stagedAttachmentId: upload.stagedAttachmentId, name: item.name, mimeType: item.mimeType });
        }
        parameters.attachments = files;
      }
      const binary = name === "artifact_read" && parameters.binary === true && this.meta?.capabilities?.includes(ARTIFACT_BINARY);
      if (name === "artifact_read" && !binary) delete parameters.binary;
      try {
        const response = await this.authedJson<{ ok: boolean; result: T }>("/v1/workspace/rpc", {
          ...(binary ? { headers: { Accept: "application/octet-stream" } } : {}),
          method: "POST", body: JSON.stringify({ method: name, args: parameters }),
        }, name);
        assertCurrent();
        return response.result;
      } catch (err) {
        if (err instanceof CloudApiError && (err.status === 409 || err.code === "WORKSTATION_OFFLINE")) {
          const prevOverride = this.offlineDeviceOverrides.get(device);
          this.offlineDeviceOverrides.set(device, true);
          if (this.workstationId === device && (bundleSequence === undefined || bundleSequence === this.bundleSequence) && this.workspaceOffline !== true) {
            this.workspaceOffline = true;
            this.lastRecordAt = undefined;
            this.emitState();
          } else if (prevOverride !== true) {
            this.emitState();
          }
        }
        throw err;
      }
    };
    let directArgs = payload;
    const allowDirectForRpc = !needsPersonalCloud
      || this.personalCloudEnabled === true
      || !this.meta?.capabilities?.includes("personal_cloud.v1");
    const tryDirect = allowDirectForRpc && this.peers.isDirect(device) && (!hasLocalFiles(payload.attachments)
      || payload.attachments.reduce((n, item) => n + inlineBytes(item), 0) <= MAX_UPLOAD_BYTES);
    if (tryDirect && hasLocalFiles(payload.attachments)) {
      const files = [];
      for (const item of payload.attachments) {
        if (item.localFile instanceof Blob) {
          const bytes = new Uint8Array(await item.localFile.arrayBuffer());
          let binary = "";
          for (let i = 0; i < bytes.length; i += 32_768) binary += String.fromCharCode(...bytes.subarray(i, i + 32_768));
          files.push({ name: item.name, mimeType: item.mimeType, base64: btoa(binary) });
        } else files.push(item);
      }
      assertCurrent();
      directArgs = { ...payload, attachments: files };
    }
    // In case the channel fails before delivery, keep the original file handles
    // available for the regular signed upload. A receipt lookup has no files.
    const direct = tryDirect ? this.peers.request(device, method, directArgs,
      (name, params) => relay(name, name === method ? payload : params)) : undefined;
    const res = { result: await (direct ?? relay(method, payload)) as T };
    assertCurrent();
    if (method === "channel_workspace_bundle" && res.result && typeof res.result === "object") {
      const bundle = res.result as Record<string, unknown> & { workspaceOffline?: boolean; approvals?: Array<Record<string, unknown>> };
      const nextOffline = bundle.workspaceOffline === true;
      const devObj = targetDevice ?? this.devices.find(d => d.deviceId === device);
      let changed = false;
      if (this.offlineDeviceOverrides.get(device) !== nextOffline) {
        this.offlineDeviceOverrides.set(device, nextOffline);
        changed = true;
      }
      if (!nextOffline && devObj) {
        this.registerBundleItems(device, bundle);
        this.cacheDeviceBundle(devObj, bundle);
      }
      if (Array.isArray(bundle.approvals)) {
        if (this.applyWorkstationApprovals(device, bundle.approvals)) {
          changed = true;
        }
      }
      if (isSingleBundle && bundleSequence === this.bundleSequence) {
        if (this.workspaceOffline !== nextOffline || this.lastRecordAt !== undefined) {
          changed = true;
        }
        this.lastRecordAt = undefined;
        this.workspaceOffline = nextOffline;
      }
      if (changed) this.emitState();
    }
    return res.result;
  }

  async prepareWorkspaceAttachment(file: Blob, name: string, mimeType: string, targetDeviceId?: string) {
    if (this.personalCloudEnabled === false) {
      throw new CloudApiError(personalCloudFileTransferMessage(), {
        status: 403,
        code: "CLOUD_SERVICE_REQUIRED",
      });
    }
    const { workstation, defaultWorkstation } = this.getWorkstation();
    const device = targetDeviceId
      ? this.devices.find(d => d.deviceId === targetDeviceId && isDesktopWorkstationDevice(d)) ?? null
      : (workstation ?? defaultWorkstation);
    const allowDirectDraft = this.personalCloudEnabled === true || !this.meta?.capabilities?.includes("personal_cloud.v1");
    if (allowDirectDraft && device && this.peers.isDirect(device.deviceId) && file.size > 0 && file.size <= MAX_UPLOAD_BYTES) {
      // Drafts are memory-only and scoped to one account and workstation.
      return { stagedAttachmentId: "draft_" + webRandomUuid(), name, mimeType, sizeBytes: file.size, localFile: file };
    }
    const uploaded = await this.uploadRelayAttachment(file, name, mimeType, device?.deviceId);
    return { stagedAttachmentId: uploaded.stagedAttachmentId, name: uploaded.filename, mimeType: uploaded.mimeType, sizeBytes: uploaded.sizeBytes };
  }

  /**
   * Zero-retention KLU1 chunked relay upload: streams <= 512 KiB chunks through
   * Cloud directly into the selected online desktop's temporary staging dir.
   */
  async uploadRelayAttachment(file: Blob, filename: string, mimeType: string, targetDeviceId?: string): Promise<{
    stagedAttachmentId: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
  }> {
    if (this.personalCloudEnabled === false) {
      throw new CloudApiError(personalCloudFileTransferMessage(), {
        status: 403,
        code: "CLOUD_SERVICE_REQUIRED",
      });
    }
    const { workstation, defaultWorkstation } = this.getWorkstation();
    const rawTarget = targetDeviceId
      ? this.devices.find(d => d.deviceId === targetDeviceId && isDesktopWorkstationDevice(d)) ?? null
      : (workstation ?? defaultWorkstation);
    const target = rawTarget ? this.effectiveDevice(rawTarget) : null;
    if (!target || !target.online) {
      throw new Error(tr("目标电脑当前离线，请打开桌面端 Keyline 后再发送附件。", "The selected computer is offline. Open Keyline Desktop to send attachments."));
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const total = bytes.byteLength;
    if (total < 1) {
      throw new Error(tr("不支持发送空附件。", "Cannot send an empty attachment."));
    }
    const uploadId = webRandomUuid();
    const safeName = filename || "attachment.bin";
    const safeMime = mimeType || "application/octet-stream";
    const chunkSize = 512 * 1024;
    let stagedAttachmentId = "";

    for (let offset = 0; offset < total; offset += chunkSize) {
      const slice = bytes.subarray(offset, Math.min(total, offset + chunkSize));
      const receipt = await this.authedJson<{
        ok: boolean;
        stagedAttachmentId: string;
        complete: boolean;
      }>("/v1/workspace/attachment-chunk", {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Keyline-Target-Device": target.deviceId,
          "X-Keyline-Upload-Id": uploadId,
          "X-Keyline-Offset": String(offset),
          "X-Keyline-Total": String(total),
          "X-Keyline-Filename": encodeURIComponent(safeName),
          "X-Keyline-Mime": safeMime,
        },
        body: slice,
      });
      if (receipt.stagedAttachmentId) stagedAttachmentId = receipt.stagedAttachmentId;
    }

    if (!stagedAttachmentId) {
      throw new Error(tr("附件流式转发未返回暂存凭证，请重试。", "Attachment transfer did not return a staging receipt. Please try again."));
    }

    this.peers.quality.traffic("relayBytes", total, "attachment", true);
    return {
      stagedAttachmentId,
      filename: safeName,
      mimeType: safeMime,
      sizeBytes: total,
    };
  }

  reconcileWorkstationApprovals(
    deviceId: string,
    approvals: ReadonlyArray<ApprovalRequest | Record<string, unknown>>,
  ): void {
    const cleanDeviceId = deviceId.trim();
    if (!cleanDeviceId) return;
    if (this.applyWorkstationApprovals(cleanDeviceId, approvals)) {
      this.emitState();
    }
  }

  private applyWorkstationApprovals(
    deviceId: string,
    approvals: ReadonlyArray<ApprovalRequest | Record<string, unknown>>,
  ): boolean {
    const scopedApprovals = approvals
      .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === "object" && (a as Record<string, unknown>).status === "pending"))
      .map((a) => this.normalizePendingApproval({ ...a, requestDeviceId: deviceId }));
    const currentForDevice = this.pendingApprovals.filter(
      (a) => (a.requestDeviceId ?? a.sourceDeviceId) === deviceId,
    );
    const others = this.pendingApprovals.filter(
      (a) => (a.requestDeviceId ?? a.sourceDeviceId) !== deviceId,
    );
    const unchanged = currentForDevice.length === scopedApprovals.length
      && currentForDevice.every((prev, idx) => {
        const next = scopedApprovals[idx];
        return Boolean(next)
          && String(prev.approvalId || prev.id || "") === String(next.approvalId || next.id || "")
          && prev.status === next.status
          && prev.updatedAt === next.updatedAt
          && prev.title === next.title
          && prev.summary === next.summary;
      });
    this.pendingApprovals = [...scopedApprovals, ...others];
    return !unchanged;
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
    const request = ++this.deviceRequest;
    try {
      if (!this.meta?.capabilities?.includes("workspace_device.v1")) await this.refreshMeta();
      if (request !== this.deviceRequest) return this.buildCloudStatusSnapshot();
      const res = await this.authedJson<{ devices: CloudDevice[]; personalCloudEnabled?: boolean }>("/v1/devices", { timeoutMs: 8_000 });
      if (request !== this.deviceRequest) return this.buildCloudStatusSnapshot();
      if (!Array.isArray(res.devices)) throw new Error("Missing device list");
      this.applyDevices(res.devices);
      if (typeof res.personalCloudEnabled === "boolean") this.applyCloudAccess(res.personalCloudEnabled);
      else if (this.meta?.capabilities?.includes("personal_cloud.v1")) void this.getEntitlements();
      void this.refreshProfile();
      this.emitState();
      if (this.session && (!this.ws || this.ws.readyState > WebSocket.OPEN) && !this.wsOpening) {
        if (this.reconnectTimer !== null) {
          window.clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        this.reconnectAttempt = 0;
        void this.openSocket();
      }
    } catch {
      if (request === this.deviceRequest && !this.deviceListLoaded) {
        this.deviceListFailed = true;
        if (this.meta?.capabilities?.includes("personal_cloud.v1")) void this.getEntitlements();
        this.emitState();
      }
    }
    return this.buildCloudStatusSnapshot();
  }

  get supportsDeviceRemarks(): boolean {
    return this.meta?.capabilities?.includes("device_remark.v1") === true;
  }

  get supportsUserProfile(): boolean {
    return this.meta?.capabilities?.includes("user_profile.v1") === true;
  }

  async refreshProfile(): Promise<void> {
    const session = this.session;
    if (!session) return;
    try {
      const me = await this.authedJson<{ ok: boolean; user: CloudUser }>("/v1/auth/me", {
        method: "GET",
        timeoutMs: 10_000,
      });
      if (this.session?.user.id !== session.user.id || this.session.deviceId !== session.deviceId) return;
      if (me?.ok && me.user) {
        const changed =
          me.user.displayName !== this.session.user.displayName
          || me.user.avatarUrl !== this.session.user.avatarUrl;
        if (changed) {
          this.session = { ...this.session, user: me.user };
          this.saveStoredSession(this.session);
          this.emitState();
        }
      }
    } catch {
      // Keep cached profile on transient network errors
    }
  }

  async updateUserProfile(params: {
    displayName?: string;
    avatar?: { dataBase64: string } | null;
  }): Promise<void> {
    const session = this.session;
    if (!session) throw new Error(tr("请先登录 Keyline 账号。", "Please sign in first."));
    if (!this.supportsUserProfile) {
      await this.refreshMeta().catch(() => {});
      if (!this.supportsUserProfile) {
        throw new Error(tr("当前云服务暂不支持自定义昵称与头像。", "This cloud service does not support profile customization yet."));
      }
    }
    const res = await this.authedJson<{ ok: boolean; user: CloudUser }>("/v1/auth/me", {
      method: "PATCH",
      body: JSON.stringify(params),
      timeoutMs: 15_000,
    });
    if (this.session?.user.id !== session.user.id || this.session.deviceId !== session.deviceId) {
      throw new Error(tr("账号已切换，请重试。", "Account changed. Please try again."));
    }
    if (!res?.ok || !res.user) {
      throw new Error(tr("个人资料未保存，请重试。", "Could not save profile. Please try again."));
    }
    this.session = {
      ...this.session,
      user: res.user,
    };
    this.saveStoredSession(this.session);
    this.emitState();
  }

  async setDeviceRemark(deviceId: string, value: string): Promise<void> {
    const session = this.session;
    const device = this.devices.find(d => d.deviceId === deviceId);
    if (!session || !device) throw new Error(tr("设备不可用。", "Device unavailable."));
    if (!this.supportsDeviceRemarks) {
      throw new Error(tr("当前云服务暂不支持设备备注。", "This cloud service does not support device labels yet."));
    }
    const remark = value.trim();
    if (remark.length > 32 || /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(remark)) {
      throw new Error(tr("备注请使用一行，最多 32 个字符。", "Use a single line of up to 32 characters."));
    }
    const saved = await this.authedJson<{ ok: boolean; device: CloudDevice }>(`/v1/devices/${encodeURIComponent(deviceId)}`, {
      method: "PATCH", body: JSON.stringify({ remark }), timeoutMs: 10_000,
    });
    if (this.session?.user.id !== session.user.id || this.session.deviceId !== session.deviceId) {
      throw new Error(tr("账号已切换，请重新选择设备。", "Account changed. Please select the device again."));
    }
    if (!saved.ok || saved.device?.deviceId !== deviceId || (saved.device.remark ?? "") !== remark) {
      throw new Error(tr("设备备注未保存，请刷新后重试。", "Device label was not saved. Refresh and try again."));
    }
    // Keep newer presence, selection and drafts intact even when the response arrives after a WS update.
    this.deviceRequest++;
    this.devices = this.devices.map(d => d.deviceId === deviceId ? { ...d, remark: saved.device.remark } : d);
    this.emitState();
  }

  async kickDevice(deviceId: string): Promise<void> {
    await this.authedJson(`/v1/devices/${encodeURIComponent(deviceId)}`, { method: "DELETE" });
    await this.refreshDevices();
  }

  async logout(opts?: { kickedReason?: string }): Promise<void> {
    const current = this.session;
    this.sessionEpoch += 1;
    this.refreshInFlight = null;
    if (current?.user.id) {
      clearDeviceBundleCache(current.user.id);
    }
    this.disconnectRealtime();
    this.session = null;
    this.resetWorkstation();
    const preservedReason = opts?.kickedReason?.trim() || null;
    this.lastError = preservedReason;
    this.kickedReason = preservedReason;
    this.saveStoredSession(null);
    this.emitState();
    if (current && !preservedReason) {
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
    const wsUrl = `${proto}//${window.location.host}/v1/ws?token=${encodeURIComponent(active.accessToken)}&clientKind=web&clientVersion=web-0.5.1&protocolVersion=2&conversationPage=1`;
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
        void this.logout({
          kickedReason: tr("当前网页会话已在其他端被下线。", "This web session was signed out from another device."),
        });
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
        const raw = String(event.data || "{}");
        const msg = JSON.parse(raw) as Record<string, unknown>;
        this.handleWsFrame(msg, raw);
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
    if (this.peerRefresh !== undefined) window.clearTimeout(this.peerRefresh);
    this.peerRefresh = undefined;
    this.peers.reset();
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

    const { workstation } = this.getWorkstation();
    const targetDeviceId = workstation?.deviceId ?? this.resolveDeviceIdForItem("channel", channelId);
    const args = { channelId, ...(targetDeviceId ? { targetDeviceId } : {}) };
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

  private handleWsFrame(msg: Record<string, unknown>, wire?: string): void {
    const type = String(msg.type || "");
    if (type === "pong") {
      if (typeof msg.personalCloudEnabled === "boolean") this.applyCloudAccess(msg.personalCloudEnabled);
      return;
    }
    if (msg.code === "CLOUD_SERVICE_REQUIRED") {
      this.accessRequest++;
      this.applyCloudAccess(false);
      return;
    }
    if (type === "workspace:peer") {
      this.peers.handleSignal(msg);
      return;
    }
    if (type === "welcome") {
      if (Array.isArray(msg.capabilities) && msg.capabilities.includes(FREE_REMOTE_ACCESS_CAPABILITY)) {
        this.freeRemoteAccess = true;
      }
      this.peers.configure(msg);
      if (this.mobileViewer) this.updateViewerMode();
      if (typeof msg.personalCloudEnabled === "boolean") this.applyCloudAccess(msg.personalCloudEnabled);
      else if (this.personalCloudEnabled === undefined && this.meta?.capabilities?.includes("personal_cloud.v1")) void this.getEntitlements();
      if (Array.isArray(msg.devices)) {
        this.deviceRequest++;
        this.applyDevices(msg.devices as CloudDevice[]);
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
      const prevState = this.getWorkstation();
      const prevOnlineIds = new Set(this.devices.filter(d => isDesktopWorkstationDevice(d) && d.online).map(d => d.deviceId));
      this.deviceRequest++;
      this.applyDevices(msg.devices as CloudDevice[]);
      this.emitState();
      const currState = this.getWorkstation();
      const currOnlineIds = new Set(this.devices.filter(d => isDesktopWorkstationDevice(d) && d.online).map(d => d.deviceId));
      const allModePresenceChanged = currState.workstationState === "all" && (
        prevOnlineIds.size !== currOnlineIds.size
        || [...prevOnlineIds].some(id => !currOnlineIds.has(id))
      );
      if (currState.workstation?.online !== prevState.workstation?.online || allModePresenceChanged) {
        this.emitEvent("cloud-workspace-updated", {
          changedTypes: [currState.workstation?.online || currOnlineIds.size > prevOnlineIds.size ? "workstation_online" : "workstation_offline"],
          matterIds: [],
          channelIds: [],
        });
      }
      return;
    }

    if (this.personalCloudEnabled === false && !this.supportsFreeRemoteAccess() && type !== "device:kicked") return;

    const currentTarget = this.getWorkstation();
    const isAllMode = currentTarget.workstationState === "all";
    const isKnownComputer = (id: unknown): boolean =>
      typeof id === "string" && this.devices.some(d => d.deviceId === id && isDesktopWorkstationDevice(d));

    if (type === "rpc:event" || (type === "rpc:chunk" && msg.kind === "rpc:event")) {
      const allowedSource = isAllMode
        ? isKnownComputer(msg.sourceDeviceId)
        : Boolean(msg.sourceDeviceId && msg.sourceDeviceId === currentTarget.workstation?.deviceId);
      if (!allowedSource) return;
      // A remote machine cannot replace the signed-in web session's own device list.
      if (msg.event === "cloud-state-update") return;
      if (wire) this.peers.quality.traffic("relayBytes", wire, "event", type === "rpc:event" || msg.chunkIndex === 0);
    }

    if (type === "workspace:updated") {
      if (msg.sourceDeviceId) {
        const allowedSource = isAllMode
          ? isKnownComputer(msg.sourceDeviceId)
          : msg.sourceDeviceId === currentTarget.workstation?.deviceId;
        if (!allowedSource) return;
      }
      const changedTypes = Array.isArray(msg.changedTypes) ? (msg.changedTypes as string[]) : [];
      const matterIds = Array.isArray(msg.matterIds) ? (msg.matterIds as string[]) : [];
      const chIds = Array.isArray(msg.channelIds) ? (msg.channelIds as string[]) : [];
      this.emitEvent("cloud-workspace-updated", {
        changedTypes,
        matterIds,
        channelIds: chIds,
        ...(typeof msg.sourceDeviceId === "string" ? { sourceDeviceId: msg.sourceDeviceId } : {}),
      });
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
          if (eventName && eventName !== "cloud-state-update") {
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
      void this.logout({
        kickedReason: typeof msg.reason === "string" ? msg.reason : tr("当前设备已被下线。", "This device has been signed out."),
      });
    }
  }
}

export const cloudBridge = new CloudWebBridge();
