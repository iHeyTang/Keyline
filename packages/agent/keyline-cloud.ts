import { ARTIFACT_BINARY, binaryArtifactResponse } from "../../src/shared/artifact-download.ts";
import { cloudArtifactFrame } from "./cloud-artifact.ts";
import { networkInterfaces } from "node:os";
import { PEER_CAPABILITY, RECEIPT_METHOD, TRICKLE_CAPABILITY, WorkspacePeers } from "../../src/shared/workspace-peers.ts";
import { agentRtc } from "./agent-rtc.ts";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KEYLINE_APP_VERSION } from "./diagnostics-updater.ts";
import { readChallenge, type HumanAnswer, type HumanChallenge } from "./human-verification.ts";
import { sha256Hex } from "./ktool-zip.ts";
import type { AgentProfile, RuntimeProviderRecord } from "./protocol.ts";
import type { AgentStore } from "./store.ts";
import { remoteWorkspaceArgs, remoteWorkspaceAttachments, remoteWorkspaceUpdate } from "./remote-workspace.ts";
import { readEntitlements, type ServiceSummary } from "./service-entitlements.ts";
import { getBackupSyncConfig, getOrCreateSyncDeviceIdentity } from "./workspace-sync.ts";

export const DEFAULT_KEYLINE_CLOUD_SERVER_URL = (
  process.env.KEYLINE_CLOUD_SERVER_URL?.trim() || "https://keyline.iheytang.com"
).replace(/\/+$/, "");

const LEGACY_PLACEHOLDER_CLOUD_URLS = new Set(["https://cloud.keyline.ai"]);

const CLOUD_STATE_SETTING_KEY = "keyline_cloud_state_v1";
const CLOUD_DEVICE_PUBKEY_SETTING_KEY = "keyline_cloud_device_pubkey_v1";

const DEFAULT_WS_RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 15_000, 30_000];
const DEFAULT_WS_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_WS_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_WS_PONG_TIMEOUT_MS = 60_000;
const DEFAULT_REFRESH_TIMEOUT_MS = 15_000;

const TERMINAL_REFRESH_ERROR_CODES = new Set([
  "REFRESH_TOKEN_REUSE",
  "DEVICE_REVOKED",
  "INVALID_REFRESH_TOKEN",
  "REFRESH_TOKEN_EXPIRED",
  "DEVICE_MISMATCH",
  "USER_NOT_FOUND",
]);

export interface KeylineCloudRegionRouting {
  region: string;
  apiBaseUrl: string;
  wsUrl: string;
  storageEndpoint: string;
}

export interface KeylineCloudRegistrationPolicy {
  allowPublicRegistration: boolean;
  inviteCodeRequired: boolean;
  emailAllowlistActive: boolean;
}

class ChallengeRequired extends Error {
  challenge: HumanChallenge;
  constructor(message: string, challenge: HumanChallenge) {
    super(message);
    this.challenge = challenge;
  }
}

export interface KeylineCloudSendCodeResult {
  challenge?: HumanChallenge;
  sent: boolean;
  expiresInSeconds?: number;
  devCode?: string;
  isNewUser?: boolean;
  inviteCodeRequired?: boolean;
  inviteCodeInvalid?: boolean;
  message?: string;
}

export interface KeylineCloudUser {
  id: string;
  email: string;
  displayName: string;
  plan: string;
  region: string;
}

export interface KeylineCloudTokenBundle {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  deviceId: string;
  userId: string;
  serverUrl: string;
}

export interface KeylineCloudEngineCapability {
  id: string;
  name: string;
  preset?: string;
  kind: string;
  available: boolean;
  detectedVersion?: string;
}

export interface KeylineCloudAgentCapability {
  id: string;
  name: string;
  slug: string;
  role?: string;
  channelId?: string;
  runtimeProviderId?: string;
  runtimePreset?: string;
}

export const KEYLINE_CLOUD_PROTOCOL_VERSION = 1;

export function buildCloudClientHeaders(extraHeaders: Record<string, string> = {}): Record<string, string> {
  return {
    "x-keyline-client-kind": "desktop",
    "x-keyline-client-version": KEYLINE_APP_VERSION,
    "x-keyline-protocol-version": String(KEYLINE_CLOUD_PROTOCOL_VERSION),
    ...extraHeaders,
  };
}

export interface CloudServerCompatibilityInfo {
  serverVersion?: string;
  protocolVersion?: number;
  minDesktopVersion?: string;
  recommendedDesktopVersion?: string;
  capabilities?: string[];
}

export interface CloudClientUpgradeRequiredInfo {
  message: string;
  minDesktopVersion?: string;
  recommendedDesktopVersion?: string;
  downloadMacUrl?: string;
  downloadWinUrl?: string;
  detectedAt: number;
}

export interface KeylineCloudDeviceCapabilities {
  engines: KeylineCloudEngineCapability[];
  agents?: KeylineCloudAgentCapability[];
  projects: Array<{ id: string; name: string; hasLocalCwd: boolean }>;
  supportsWorkstation: boolean;
  supportsRpcTunnel?: boolean;
  appVersion: string;
  protocolVersion?: number;
  supportedFeatures?: string[];
  [key: string]: unknown;
}

export interface KeylineCloudDevice {
  deviceId: string;
  name: string;
  remark?: string;
  platform: string;
  arch: string;
  appVersion: string;
  publicKey?: string;
  capabilities: Partial<KeylineCloudDeviceCapabilities> & Record<string, unknown>;
  online: boolean;
  lastSeenAt: number;
  createdAt?: number;
  updatedAt?: number;
  isCurrentDevice?: boolean;
}

export interface CloudAttachmentRef {
  attachmentId?: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256?: string;
  inlineBase64?: string;
}

export interface CloudRemoteApprovalItem {
  approvalId: string;
  requestDeviceId: string;
  requestDeviceName: string;
  channelId?: string;
  taskId?: string;
  rootTaskId?: string;
  agentId?: string;
  agentName?: string;
  actionKind: string;
  title: string;
  summary: string;
  detail?: Record<string, unknown>;
  options?: Array<{ id: string; label: string; description?: string; tone?: string; recommended?: boolean }>;
  status: "pending" | "approved" | "rejected" | "expired";
  createdAt: number;
}

export interface CloudRemoteWorkstationRun {
  dispatchId: string;
  targetDeviceId: string;
  targetDeviceName: string;
  channelId?: string;
  agentId?: string;
  prompt: string;
  phase: "dispatching" | "started" | "delta" | "thinking" | "tool" | "completed" | "failed" | "stopped";
  text: string;
  thinking?: string;
  toolName?: string;
  error?: string;
  startedAt: number;
  updatedAt: number;
}

export type CloudWsStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface KeylineCloudPersistedState {
  /** Explicit opt-in for this device, server and user. Never inferred from team membership. */
  projectionUserId?: string | null;
  serverUrl: string;
  user: KeylineCloudUser | null;
  regionRouting: KeylineCloudRegionRouting | null;
  latestSyncSeq: number;
}

export interface KeylineCloudStatusSnapshot {
  projectionEnabled: boolean;
  supportsDeviceRemarks?: boolean;
  supportsPersonalSharing?: boolean;
  personalCloudEnabled?: boolean;
  signedIn: boolean;
  serverUrl: string;
  defaultServerUrl: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  arch: string;
  user: KeylineCloudUser | null;
  regionRouting: KeylineCloudRegionRouting | null;
  wsStatus: CloudWsStatus;
  latestSyncSeq: number;
  devices: KeylineCloudDevice[];
  remotePendingApprovals: CloudRemoteApprovalItem[];
  activeRemoteRuns: CloudRemoteWorkstationRun[];
  oauthProviders: Array<{ provider: "github" | "google"; configured: boolean }>;
  registrationPolicy?: KeylineCloudRegistrationPolicy;
  serverCompatibility?: CloudServerCompatibilityInfo;
  upgradeRequired?: CloudClientUpgradeRequiredInfo;
  lastError?: string;
}

export interface CloudSecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface CloudInboundWorkstationDispatch {
  dispatchId: string;
  sourceDeviceId: string;
  sourceDeviceName: string;
  targetDeviceId: string;
  channelId?: string;
  taskId?: string;
  agentId?: string;
  text: string;
  attachments?: CloudAttachmentRef[];
  executionSafetyMode?: string;
  runtimeProviderId?: string;
  createdAt: number;
}

export interface CloudInboundApprovalResolve {
  approvalId: string;
  status: "approved" | "rejected" | "expired";
  chosenOptionId?: string;
  note?: string;
  overrideText?: string;
  rememberPreference?: boolean;
  preferenceText?: string;
  responderDeviceId: string;
  responderDeviceName: string;
  resolvedAt: number;
}

export interface CloudInboundLeaseRevoked {
  resourceKind: string;
  resourceId: string;
  newOwnerDeviceId: string;
  newOwnerDeviceName: string;
  leaseEpoch: number;
}

export interface CloudInboundRpcRequest {
  reqId: string;
  sourceDeviceId: string;
  sourceDeviceName: string;
  method: string;
  args: Record<string, unknown>;
}

export interface CloudInboundExecutionJob {
  id: string;
  orgId?: string | null;
  executionTarget?: string;
  preferredDeviceId?: string | null;
  kind: string;
  channelId?: string | null;
  taskId?: string | null;
  agentId?: string | null;
  requestPayload: Record<string, unknown>;
  status: string;
  sourceDeviceId: string;
  createdAt: number;
}

type RemoteTarget = { userId: string; serverUrl: string; targetDeviceId: string };
type RemoteWatch = RemoteTarget & { watchId: string; expiresAt: number; timer: ReturnType<typeof setTimeout> };
const REMOTE_WATCH_TTL_MS = 100_000;

export interface KeylineCloudCallbacks {
  onRemoteWorkspaceEvent?: (event: { watchId: string; targetDeviceId: string; event: string; payload: unknown }) => void;
  onStateChanged?: (status: KeylineCloudStatusSnapshot) => void;
  onSyncPoke?: (poke: { latestSeq: number; sourceDeviceId: string; paths: string[] }) => void;
  onWorkstationDispatch?: (dispatch: CloudInboundWorkstationDispatch) => Promise<void> | void;
  onWorkstationStop?: (stop: { dispatchId: string; sourceDeviceId: string; taskId?: string; runId?: string }) => void;
  onRemoteApprovalResolve?: (resolve: CloudInboundApprovalResolve) => Promise<void> | void;
  onLeaseRevoked?: (revoked: CloudInboundLeaseRevoked) => Promise<void> | void;
  onRpcRequest?: (req: CloudInboundRpcRequest) => Promise<unknown> | unknown;
  onWorkspaceConnected?: () => Promise<void> | void;
  onWorkspaceJob?: (job: CloudInboundExecutionJob) => Promise<void> | void;
  onDeviceKicked?: (reason: string) => void;
}

export function normalizeCloudServerUrl(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return DEFAULT_KEYLINE_CLOUD_SERVER_URL;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Keyline 官方云服务器地址格式无效：${trimmed}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Keyline 官方云服务器地址必须以 https:// 或 http:// 开头。");
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

export function cloudServerNamespace(serverUrl: string): string {
  const norm = normalizeCloudServerUrl(serverUrl);
  const origin = new URL(norm).origin.toLowerCase();
  return createHash("sha256").update(origin).digest("hex").slice(0, 12);
}

export function cloudSessionKeychainKey(serverUrl: string): string {
  return `sync:cloud:session:${cloudServerNamespace(serverUrl)}`;
}

export function cloudDevicePrivkeyKeychainKey(): string {
  return "sync:cloud:device_privkey";
}

export function deriveWsUrlFromServerUrl(serverUrl: string, routingWsUrl?: string | null): string {
  const normServer = normalizeCloudServerUrl(serverUrl);
  if (routingWsUrl?.trim()) {
    try {
      const serverOrigin = new URL(normServer);
      const routingUrl = new URL(routingWsUrl.trim());
      const isLoopback = (host: string) =>
        host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
      const serverIsLoopback = isLoopback(serverOrigin.hostname);
      const routingIsLoopback = isLoopback(routingUrl.hostname);
      // For loopback servers, only honor routing wsUrl when host+port match; for non-loopback servers, honor non-loopback regional routing.
      if (serverIsLoopback) {
        if (routingUrl.host === serverOrigin.host) {
          return routingWsUrl.trim();
        }
      } else if (!routingIsLoopback) {
        return routingWsUrl.trim();
      }
    } catch {
      // fallback to derived
    }
  }
  const u = new URL(normServer);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = `${u.pathname.replace(/\/+$/, "")}/v1/ws`;
  return u.toString();
}

export function buildDeviceCapabilitiesSnapshot(store: AgentStore): KeylineCloudDeviceCapabilities {
  const providers: RuntimeProviderRecord[] = store.workspace.listProviders();
  const providerById = new Map(providers.map((p) => [p.id, p]));
  const projects = store.workspace.listProjects(false);
  const channels = store.workspace.listChannels(false);
  const directChannelByAgentId = new Map<string, string>();
  for (const ch of channels) {
    if (ch.kind === "direct" && ch.primaryAgentId && !directChannelByAgentId.has(ch.primaryAgentId)) {
      directChannelByAgentId.set(ch.primaryAgentId, ch.id);
    }
  }
  const agents = store.workspace.listAgents(false).slice(0, 40).map((ag) => {
    const provider = ag.runtimeProviderId ? providerById.get(ag.runtimeProviderId) : undefined;
    const directChannelId = directChannelByAgentId.get(ag.id);
    const roleLabel = (ag.roleTitle?.trim() || ag.description?.trim() || "").slice(0, 80);
    return {
      id: ag.id,
      name: ag.name,
      slug: ag.slug,
      ...(roleLabel ? { role: roleLabel } : {}),
      ...(directChannelId ? { channelId: directChannelId } : {}),
      ...(ag.runtimeProviderId ? { runtimeProviderId: ag.runtimeProviderId } : {}),
      ...(provider?.preset ? { runtimePreset: provider.preset } : {}),
    };
  });
  return {
    engines: providers.map((p) => ({
      id: p.id,
      name: p.name,
      ...(p.preset ? { preset: p.preset } : {}),
      kind: p.kind,
      available: Boolean(p.available),
      ...(p.detectedVersion ? { detectedVersion: p.detectedVersion } : {}),
    })),
    agents,
    projects: projects.map((proj) => ({
      id: proj.id,
      name: proj.name,
      hasLocalCwd: Boolean(proj.defaultCwd?.trim()),
    })),
    supportsWorkstation: true,
    supportsRpcTunnel: true,
    appVersion: KEYLINE_APP_VERSION,
    protocolVersion: KEYLINE_CLOUD_PROTOCOL_VERSION,
    supportedFeatures: [
      "sync.v3",
      "workspace_projection.v1",
      "workspace_device.v1",
      PEER_CAPABILITY,
      TRICKLE_CAPABILITY,
      "spaces.v1",
      "marketplace.v1",
      "runtime_pool.v1",
    ],
  };
}

interface PendingOAuthPkce {
  provider: "github" | "google";
  codeVerifier: string;
  serverUrl: string;
  createdAt: number;
}

/**
 * Unified Keyline Official Cloud client for authentication, OS Keychain session storage,
 * device registry, S3 presigned attachment fly-transfer, leases, and WSS real-time relay.
 */
export class KeylineCloudService {
  private readonly store: AgentStore;
  private readonly secrets: CloudSecretStore;
  private readonly callbacks: KeylineCloudCallbacks;
  private readonly fetchImpl: typeof fetch;
  private readonly WebSocketCtor: typeof WebSocket | undefined;
  private readonly wsReconnectDelaysMs: number[];
  private readonly wsConnectTimeoutMs: number;
  private readonly wsHeartbeatIntervalMs: number;
  private readonly wsPongTimeoutMs: number;
  private readonly refreshTimeoutMs: number;

  private state: KeylineCloudPersistedState;
  private cachedTokens: KeylineCloudTokenBundle | null = null;
  private tokensLoadedForNs: string | null = null;
  private refreshInFlight: Promise<KeylineCloudTokenBundle> | null = null;

  private ws: WebSocket | null = null;
  private wsStatus: CloudWsStatus = "disconnected";
  private wsConnectTimer?: ReturnType<typeof setTimeout>;
  private wsReconnectTimer?: ReturnType<typeof setTimeout>;
  private addressTimer?: ReturnType<typeof setInterval>;
  private wsHeartbeatTimer?: ReturnType<typeof setInterval>;
  private wsReconnectAttempt = 0;
  private wsConsecutiveHandshakeFailures = 0;
  private wsLastActivityAt = 0;
  private wsSessionSeq = 0;
  private wsConnectInFlight: Promise<void> | null = null;
  private closed = false;

  private devices: KeylineCloudDevice[] = [];
  private rpcWatcherCount = 0;
  private peerViewerCount = 0;
  private readonly peers = new WorkspacePeers({
    create: agentRtc,
    signal: frame => this.sendWsFrame(frame),
    allowed: () => !this.closed && this.ws?.readyState === 1 && this.isSignedIn()
      && this.personalCloudEnabled === true && !!this.serverCapabilities?.has(PEER_CAPABILITY),
    execute: async (sourceDeviceId, reqId, method, args) => {
      if (!this.callbacks.onRpcRequest) throw new Error("当前桌面端尚未启用远程工作台隧道。");
      return this.callbacks.onRpcRequest({ reqId, sourceDeviceId, sourceDeviceName: sourceDeviceId, method, args });
    },
    event: frame => this.receiveRemoteEvent(frame),
    refresh: sourceDeviceId => this.receiveRemoteEvent({ type: "workspace:updated", sourceDeviceId }),
  });
  private remoteWatch?: RemoteWatch;
  private pendingSnapshotTimer?: ReturnType<typeof setTimeout>;
  private pendingSnapshotPayload: unknown = null;
  private remotePendingApprovals = new Map<string, CloudRemoteApprovalItem>();
  private activeRemoteRuns = new Map<string, CloudRemoteWorkstationRun>();
  private oauthProviders: Array<{ provider: "github" | "google"; configured: boolean }> = [];
  private registrationPolicy: KeylineCloudRegistrationPolicy | null = null;
  private serverCompatibility: CloudServerCompatibilityInfo | null = null;
  private serverCapabilities: Set<string> | null = null;
  // Ephemeral account state only. Older servers do not advertise a paid gate.
  private personalCloudEnabled?: boolean;

  canUsePersonalCloud(): boolean {
    return this.isSignedIn() && this.personalCloudEnabled !== false;
  }

  private setPersonalCloudAccess(enabled: unknown, reconnect = true): void {
    if (typeof enabled !== "boolean" || enabled === this.personalCloudEnabled) return;
    const restored = this.personalCloudEnabled === false && enabled;
    if (!enabled) {
      this.clearRemoteWatch();
      this.peers.suspend();
    }
    this.personalCloudEnabled = enabled;
    if (!enabled) {
      this.remotePendingApprovals.clear();
      this.activeRemoteRuns.clear();
      this.clearPendingSnapshotTimer();
    }
    this.emitState();
    if (restored && reconnect && this.wsStatus === "connected") {
      void Promise.resolve(this.callbacks.onWorkspaceConnected?.()).catch(() => {});
    }
  }
  private upgradeRequired: CloudClientUpgradeRequiredInfo | null = null;
  private pendingOAuth = new Map<string, PendingOAuthPkce>();
  private lastError?: string;

  constructor(opts: {
    store: AgentStore;
    secrets: CloudSecretStore;
    callbacks?: KeylineCloudCallbacks;
    fetchImpl?: typeof fetch;
    webSocketCtor?: typeof WebSocket;
    wsReconnectDelaysMs?: number[];
    wsConnectTimeoutMs?: number;
    wsHeartbeatIntervalMs?: number;
    wsPongTimeoutMs?: number;
    refreshTimeoutMs?: number;
  }) {
    this.store = opts.store;
    this.secrets = opts.secrets;
    this.callbacks = opts.callbacks ?? {};
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.WebSocketCtor = opts.webSocketCtor ?? (typeof globalThis.WebSocket === "function" ? globalThis.WebSocket : undefined);
    this.wsReconnectDelaysMs =
      opts.wsReconnectDelaysMs && opts.wsReconnectDelaysMs.length > 0
        ? opts.wsReconnectDelaysMs
        : DEFAULT_WS_RECONNECT_DELAYS_MS;
    this.wsConnectTimeoutMs = Math.max(50, opts.wsConnectTimeoutMs ?? DEFAULT_WS_CONNECT_TIMEOUT_MS);
    this.wsHeartbeatIntervalMs = Math.max(20, opts.wsHeartbeatIntervalMs ?? DEFAULT_WS_HEARTBEAT_INTERVAL_MS);
    this.wsPongTimeoutMs = Math.max(this.wsHeartbeatIntervalMs + 10, opts.wsPongTimeoutMs ?? DEFAULT_WS_PONG_TIMEOUT_MS);
    this.refreshTimeoutMs = Math.max(500, opts.refreshTimeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS);
    this.state = this.loadPersistedState();
  }

  private loadPersistedState(): KeylineCloudPersistedState {
    const saved = this.store.workspace.getWorkspaceSettingJson<Partial<KeylineCloudPersistedState>>(CLOUD_STATE_SETTING_KEY);
    const syncCfg = getBackupSyncConfig(this.store);
    let serverUrl = DEFAULT_KEYLINE_CLOUD_SERVER_URL;
    try {
      const candidate = normalizeCloudServerUrl(saved?.serverUrl || syncCfg.cloudServerUrl || DEFAULT_KEYLINE_CLOUD_SERVER_URL);
      serverUrl = LEGACY_PLACEHOLDER_CLOUD_URLS.has(candidate) ? DEFAULT_KEYLINE_CLOUD_SERVER_URL : candidate;
    } catch {
      serverUrl = DEFAULT_KEYLINE_CLOUD_SERVER_URL;
    }
    return {
      serverUrl,
      user: saved?.user ?? null,
      // Only the account already signed in before this upgrade keeps auto-upload.
      projectionUserId: saved?.projectionUserId === undefined ? saved?.user?.id ?? null : saved.projectionUserId,
      regionRouting: saved?.regionRouting ?? null,
      latestSyncSeq: Number(saved?.latestSyncSeq) || 0,
    };
  }

  private savePersistedState(): void {
    this.store.workspace.setWorkspaceSettingJson(CLOUD_STATE_SETTING_KEY, this.state);
  }

  private emitState(): void {
    if (this.closed) return;
    const watch = this.currentRemoteWatch();
    this.peers.select(watch && this.devices.find(d => d.deviceId === watch.targetDeviceId));
    this.callbacks.onStateChanged?.(this.getStatusSnapshot());
  }

  getServerUrl(): string {
    return this.state.serverUrl;
  }

  getClientHeaders(extraHeaders: Record<string, string> = {}): Record<string, string> {
    return buildCloudClientHeaders(extraHeaders);
  }

  getServerCompatibility(): CloudServerCompatibilityInfo | null {
    return this.serverCompatibility ? { ...this.serverCompatibility } : null;
  }

  /**
   * Returns whether the connected cloud server supports the given capability.
   * When the server has not advertised a `capabilities` list yet (e.g. before meta fetch or
   * legacy mock server), returns `true` optimistically so requests still proceed.
   */
  supports(capability: string): boolean {
    if (!this.serverCapabilities) return true;
    return this.serverCapabilities.has(capability);
  }

  assertCapability(capability: string, featureLabel: string): void {
    if (!this.supports(capability)) {
      throw new Error(`当前连接的云端服务版本暂不支持「${featureLabel}」，请升级云端服务后重试。`);
    }
  }

  private applyServerCompatibility(raw: {
    serverVersion?: unknown;
    protocolVersion?: unknown;
    minDesktopVersion?: unknown;
    recommendedDesktopVersion?: unknown;
    capabilities?: unknown;
  }): void {
    const caps = Array.isArray(raw.capabilities)
      ? raw.capabilities.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : undefined;
    if (caps) {
      this.serverCapabilities = new Set(caps);
    }
    const next: CloudServerCompatibilityInfo = {
      ...(this.serverCompatibility ?? {}),
      ...(typeof raw.serverVersion === "string" && raw.serverVersion.trim() ? { serverVersion: raw.serverVersion.trim() } : {}),
      ...(typeof raw.protocolVersion === "number" && Number.isFinite(raw.protocolVersion) ? { protocolVersion: raw.protocolVersion } : {}),
      ...(typeof raw.minDesktopVersion === "string" && raw.minDesktopVersion.trim() ? { minDesktopVersion: raw.minDesktopVersion.trim() } : {}),
      ...(typeof raw.recommendedDesktopVersion === "string" && raw.recommendedDesktopVersion.trim()
        ? { recommendedDesktopVersion: raw.recommendedDesktopVersion.trim() }
        : {}),
      ...(caps ? { capabilities: caps } : {}),
    };
    if (Object.keys(next).length > 0) {
      this.serverCompatibility = next;
    }
  }

  isSignedIn(): boolean {
    return Boolean(this.state.user && (this.cachedTokens?.accessToken || this.cachedTokens?.refreshToken));
  }

  getStatusSnapshot(): KeylineCloudStatusSnapshot {
    const identity = getOrCreateSyncDeviceIdentity(this.store);
    const syncCfg = getBackupSyncConfig(this.store);
    const deviceName = syncCfg.deviceName || identity.deviceName;
    return {
      signedIn: Boolean(this.state.user),
      projectionEnabled: this.projectionEnabled(),
      supportsDeviceRemarks: this.serverCapabilities?.has("device_remark.v1") ?? false,
      supportsPersonalSharing: this.serverCapabilities?.has("personal_sharing.v1") ?? false,
      personalCloudEnabled: this.personalCloudEnabled,
      serverUrl: this.state.serverUrl,
      defaultServerUrl: DEFAULT_KEYLINE_CLOUD_SERVER_URL,
      deviceId: identity.deviceId,
      deviceName,
      platform: identity.platform,
      arch: identity.arch,
      user: this.state.user,
      regionRouting: this.state.regionRouting,
      wsStatus: this.wsStatus,
      latestSyncSeq: this.state.latestSyncSeq,
      devices: [...this.devices],
      remotePendingApprovals: [...this.remotePendingApprovals.values()].sort((a, b) => b.createdAt - a.createdAt),
      activeRemoteRuns: [...this.activeRemoteRuns.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 12),
      oauthProviders: [...this.oauthProviders],
      ...(this.registrationPolicy ? { registrationPolicy: { ...this.registrationPolicy } } : {}),
      ...(this.serverCompatibility ? { serverCompatibility: { ...this.serverCompatibility } } : {}),
      ...(this.upgradeRequired ? { upgradeRequired: { ...this.upgradeRequired } } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  async init(): Promise<void> {
    if (this.closed) return;
    // Skip OS Keychain hostCall on startup when no cloud account is signed in (keeps headless/fresh startup side-effect-free).
    if (!this.state.user) return;
    await this.loadTokensFromKeychain();
    if (this.cachedTokens && this.state.user) {
      if (process.env.KEYLINE_DISABLE_AUTO_SYNC !== "1") {
        void this.connectRealtime().catch(() => {});
      }
    }
  }

  async ensureDeviceKeyPair(): Promise<string> {
    const existingPub = this.store.workspace.getWorkspaceSettingJson<{ publicKey?: string }>(CLOUD_DEVICE_PUBKEY_SETTING_KEY);
    if (existingPub?.publicKey) {
      return existingPub.publicKey;
    }
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubDer = publicKey.export({ format: "der", type: "spki" }).toString("base64");
    const privDer = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
    await this.secrets.set(cloudDevicePrivkeyKeychainKey(), privDer);
    this.store.workspace.setWorkspaceSettingJson(CLOUD_DEVICE_PUBKEY_SETTING_KEY, {
      publicKey: `ed25519:${pubDer}`,
      createdAt: Date.now(),
    });
    return `ed25519:${pubDer}`;
  }

  private async loadTokensFromKeychain(): Promise<KeylineCloudTokenBundle | null> {
    const ns = cloudServerNamespace(this.state.serverUrl);
    if (this.tokensLoadedForNs === ns) {
      return this.cachedTokens;
    }
    const raw = await this.secrets.get(cloudSessionKeychainKey(this.state.serverUrl));
    this.tokensLoadedForNs = ns;
    if (!raw) {
      this.cachedTokens = null;
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as KeylineCloudTokenBundle;
      if (parsed?.accessToken && parsed?.refreshToken) {
        this.cachedTokens = parsed;
        return parsed;
      }
    } catch {
      // malformed
    }
    this.cachedTokens = null;
    return null;
  }

  private async saveTokensToKeychain(bundle: KeylineCloudTokenBundle): Promise<void> {
    const ns = cloudServerNamespace(bundle.serverUrl);
    await this.secrets.set(cloudSessionKeychainKey(bundle.serverUrl), JSON.stringify(bundle));
    this.cachedTokens = bundle;
    this.tokensLoadedForNs = ns;
  }

  private async clearTokensInKeychain(serverUrl = this.state.serverUrl): Promise<void> {
    await this.secrets.delete(cloudSessionKeychainKey(serverUrl)).catch(() => {});
    if (cloudServerNamespace(serverUrl) === this.tokensLoadedForNs) {
      this.cachedTokens = null;
    }
  }

  async setServerUrl(rawUrl: string): Promise<KeylineCloudStatusSnapshot> {
    const nextUrl = normalizeCloudServerUrl(rawUrl);
    if (nextUrl === this.state.serverUrl) {
      return this.getStatusSnapshot();
    }
    this.disconnectRealtime();
    this.state = {
      serverUrl: nextUrl,
      user: null,
      regionRouting: null,
      latestSyncSeq: 0,
    };
    this.devices = [];
    this.remotePendingApprovals.clear();
    this.activeRemoteRuns.clear();
    this.oauthProviders = [];
    this.registrationPolicy = null;
    this.serverCompatibility = null;
    this.serverCapabilities = null;
    this.personalCloudEnabled = undefined;
    this.upgradeRequired = null;
    this.lastError = undefined;
    this.tokensLoadedForNs = null;
    this.cachedTokens = null;
    this.savePersistedState();

    // If a session already exists in Keychain for the newly selected server, restore it seamlessly
    const restored = await this.loadTokensFromKeychain();
    if (restored) {
      try {
        const me = await this.authenticatedJson<{
          ok: boolean;
          user: KeylineCloudUser & { latestSyncSeq?: number };
          regionRouting: KeylineCloudRegionRouting;
        }>("/v1/auth/me", { method: "GET" });
        this.state.user = {
          id: me.user.id,
          email: me.user.email,
          displayName: me.user.displayName,
          plan: me.user.plan,
          region: me.user.region,
        };
        this.state.regionRouting = me.regionRouting;
        this.state.latestSyncSeq = Number(me.user.latestSyncSeq) || 0;
        this.savePersistedState();
        void this.refreshDevices().catch(() => {});
        void this.connectRealtime().catch(() => {});
      } catch {
        await this.clearTokensInKeychain(nextUrl);
      }
    }

    this.emitState();
    return this.getStatusSnapshot();
  }

  private async buildDeviceAuthPayload() {
    const identity = getOrCreateSyncDeviceIdentity(this.store);
    const syncCfg = getBackupSyncConfig(this.store);
    let publicKey: string | undefined;
    try {
      publicKey = await this.ensureDeviceKeyPair();
    } catch {
      // Keychain unavailable in minimal test env
    }
    return {
      deviceId: identity.deviceId,
      deviceName: syncCfg.deviceName || identity.deviceName,
      platform: identity.platform,
      arch: identity.arch,
      appVersion: KEYLINE_APP_VERSION,
      ...(publicKey ? { publicKey } : {}),
      capabilities: buildDeviceCapabilitiesSnapshot(this.store),
    };
  }

  private async applyAuthSessionResponse(
    serverUrl: string,
    resp: {
      user: KeylineCloudUser;
      device: { deviceId: string; name: string };
      tokens: { accessToken: string; refreshToken: string; expiresAt: number };
      regionRouting: KeylineCloudRegionRouting;
    },
  ): Promise<KeylineCloudStatusSnapshot> {
    if (this.state.user && this.state.user.id !== resp.user.id) this.disconnectRealtime();
    this.personalCloudEnabled = undefined;
    this.state = {
      serverUrl,
      projectionUserId: serverUrl === this.state.serverUrl && this.state.projectionUserId === resp.user.id ? resp.user.id : null,
      user: resp.user,
      regionRouting: resp.regionRouting,
      latestSyncSeq: this.state.latestSyncSeq,
    };
    this.lastError = undefined;
    this.savePersistedState();

    await this.saveTokensToKeychain({
      accessToken: resp.tokens.accessToken,
      refreshToken: resp.tokens.refreshToken,
      expiresAt: resp.tokens.expiresAt,
      deviceId: resp.device.deviceId,
      userId: resp.user.id,
      serverUrl,
    });

    await this.refreshDevices().catch(() => {});
    await this.connectRealtime().catch(() => {});
    this.emitState();
    return this.getStatusSnapshot();
  }

  private async rawJson<T>(
    serverUrl: string,
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number } = {},
  ): Promise<T> {
    const base = normalizeCloudServerUrl(serverUrl);
    const url = `${base}${path.startsWith("/") ? path : `/${path}`}`;
    const signal =
      typeof init.timeoutMs === "number" && init.timeoutMs > 0 && typeof AbortSignal?.timeout === "function"
        ? AbortSignal.timeout(init.timeoutMs)
        : undefined;
    const body = init.body !== undefined ? JSON.stringify(init.body) : undefined;
    const res = await this.fetchImpl(url, {
      method: init.method ?? "GET",
      headers: buildCloudClientHeaders({
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      }),
      ...(body !== undefined ? { body } : {}),
      ...(signal ? { signal } : {}),
    });
    if (res.ok && path === "/v1/workspace/rpc" && init.headers?.Accept === "application/octet-stream"
        && res.headers.get("Content-Type")?.split(";")[0].trim() === "application/octet-stream") {
      const result = await binaryArtifactResponse(res);
      this.peers.quality.traffic("relayBytes", body ?? "", "artifact_read", true);
      this.peers.quality.traffic("relayBytes", result.bytes.byteLength, "artifact_read");
      return { ok: true, result } as T;
    }
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      json = { message: text || `HTTP ${res.status}` };
    }
    if (!res.ok) {
      const code = typeof json.code === "string" ? json.code : undefined;
      const msg = typeof json.message === "string" && json.message ? json.message : `Keyline 云服务请求失败（HTTP ${res.status}）`;
      if (res.status === 426 || code === "CLIENT_UPGRADE_REQUIRED") {
        this.upgradeRequired = {
          message: msg,
          ...(typeof json.minDesktopVersion === "string" ? { minDesktopVersion: json.minDesktopVersion } : {}),
          ...(typeof json.recommendedDesktopVersion === "string" ? { recommendedDesktopVersion: json.recommendedDesktopVersion } : {}),
          ...(typeof json.downloadMacUrl === "string" ? { downloadMacUrl: json.downloadMacUrl } : {}),
          ...(typeof json.downloadWinUrl === "string" ? { downloadWinUrl: json.downloadWinUrl } : {}),
          detectedAt: Date.now(),
        };
        this.lastError = msg;
        this.disconnectRealtime();
        this.emitState();
      }
      const challenge = readChallenge(res.status, json);
      if (challenge) throw new ChallengeRequired(msg, challenge);
      const err = new Error(msg) as Error & { statusCode?: number; code?: string };
      err.statusCode = res.status;
      err.code = code;
      throw err;
    }
    if (path === "/v1/workspace/rpc") {
      const method = (init.body as { method?: unknown } | undefined)?.method;
      this.peers.quality.traffic("relayBytes", body ?? "", method, true);
      this.peers.quality.traffic("relayBytes", text, method);
    }
    return json as T;
  }

  async fetchServerMeta(serverUrl = this.state.serverUrl): Promise<{
    ok: boolean;
    region?: string;
    apiBaseUrl?: string;
    wsUrl?: string;
    oauthProviders: Array<{ provider: "github" | "google"; configured: boolean }>;
    registrationPolicy?: KeylineCloudRegistrationPolicy;
  }> {
    const norm = normalizeCloudServerUrl(serverUrl);
    const [regionMeta, oauthMeta] = await Promise.all([
      this.rawJson<{
        ok: boolean;
        region: string;
        apiBaseUrl: string;
        wsUrl: string;
        storageEndpoint: string;
        registrationPolicy?: KeylineCloudRegistrationPolicy;
        serverVersion?: string;
        protocolVersion?: number;
        minDesktopVersion?: string;
        recommendedDesktopVersion?: string;
        capabilities?: string[];
      }>(
        norm,
        "/v1/meta/region",
      ),
      this.rawJson<{ ok: boolean; providers: Array<{ provider: "github" | "google"; configured: boolean }> }>(
        norm,
        "/v1/auth/oauth/providers",
      ).catch(() => ({ ok: true, providers: [] })),
    ]);
    this.oauthProviders = oauthMeta.providers ?? [];
    if (regionMeta.registrationPolicy) {
      this.registrationPolicy = { ...regionMeta.registrationPolicy };
    }
    this.applyServerCompatibility(regionMeta);
    return {
      ok: Boolean(regionMeta.ok),
      region: regionMeta.region,
      apiBaseUrl: regionMeta.apiBaseUrl,
      wsUrl: regionMeta.wsUrl,
      oauthProviders: this.oauthProviders,
      ...(this.registrationPolicy ? { registrationPolicy: { ...this.registrationPolicy } } : {}),
    };
  }

  async sendEmailCode(params: {
    human?: HumanAnswer;
    email: string;
    inviteCode?: string;
    serverUrl?: string;
  }): Promise<KeylineCloudSendCodeResult> {
    const serverUrl = params.serverUrl ? normalizeCloudServerUrl(params.serverUrl) : this.state.serverUrl;
    if (serverUrl !== this.state.serverUrl) {
      await this.setServerUrl(serverUrl);
    }
    const cleanInvite = params.inviteCode?.trim() || undefined;
    try {
      const res = await this.rawJson<{
        ok?: boolean;
        sent?: boolean;
        expiresInSeconds?: number;
        devCode?: string;
        isNewUser?: boolean;
        inviteCodeRequired?: boolean;
        message?: string;
      }>(serverUrl, "/v1/auth/email/code", {
        method: "POST",
        body: {
          email: params.email.trim(),
          ...(cleanInvite ? { inviteCode: cleanInvite } : {}),
          ...(params.human ? { human: params.human } : {}),
        },
      });
      return {
        sent: res.sent !== false,
        ...(typeof res.expiresInSeconds === "number" ? { expiresInSeconds: res.expiresInSeconds } : {}),
        ...(typeof res.devCode === "string" ? { devCode: res.devCode } : {}),
        ...(typeof res.isNewUser === "boolean" ? { isNewUser: res.isNewUser } : {}),
        inviteCodeRequired: Boolean(res.inviteCodeRequired),
        inviteCodeInvalid: false,
        ...(typeof res.message === "string" ? { message: res.message } : {}),
      };
    } catch (failure) {
      const err = failure as Error & { statusCode?: number; code?: string };
      if (failure instanceof ChallengeRequired) {
        return { sent: false, challenge: failure.challenge, message: failure.message };
      }
      if (err?.code === "INVITE_CODE_REQUIRED" || err?.code === "INVITE_CODE_INVALID") {
        const inviteCodeInvalid = err.code === "INVITE_CODE_INVALID" || Boolean(cleanInvite);
        return {
          sent: false,
          isNewUser: true,
          inviteCodeRequired: true,
          inviteCodeInvalid,
          message:
            err.message
            || (inviteCodeInvalid
              ? "内测邀请码无效，请核对后重试。"
              : "该邮箱尚未注册，请填写内测邀请码后再发送验证码。"),
        };
      }
      throw failure;
    }
  }

  async verifyEmailCode(params: {
    email: string;
    code: string;
    displayName?: string;
    inviteCode?: string;
    serverUrl?: string;
  }): Promise<KeylineCloudStatusSnapshot> {
    const serverUrl = params.serverUrl ? normalizeCloudServerUrl(params.serverUrl) : this.state.serverUrl;
    if (serverUrl !== this.state.serverUrl) {
      await this.setServerUrl(serverUrl);
    }
    const device = await this.buildDeviceAuthPayload();
    const res = await this.rawJson<{
      ok: boolean;
      user: KeylineCloudUser;
      device: { deviceId: string; name: string };
      tokens: { accessToken: string; refreshToken: string; expiresAt: number };
      regionRouting: KeylineCloudRegionRouting;
    }>(serverUrl, "/v1/auth/email/verify", {
      method: "POST",
      body: {
        email: params.email.trim(),
        code: params.code.trim(),
        ...(params.displayName?.trim() ? { displayName: params.displayName.trim() } : {}),
        ...(params.inviteCode?.trim() ? { inviteCode: params.inviteCode.trim() } : {}),
        device,
      },
    });
    return this.applyAuthSessionResponse(serverUrl, res);
  }

  async startOAuth(params: {
    provider: "github" | "google";
    serverUrl?: string;
  }): Promise<{ provider: "github" | "google"; state: string; authorizationUrl: string }> {
    const serverUrl = params.serverUrl ? normalizeCloudServerUrl(params.serverUrl) : this.state.serverUrl;
    if (serverUrl !== this.state.serverUrl) {
      await this.setServerUrl(serverUrl);
    }
    const identity = getOrCreateSyncDeviceIdentity(this.store);
    const syncCfg = getBackupSyncConfig(this.store);
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    const res = await this.rawJson<{ ok: boolean; state: string; authorizationUrl: string }>(
      serverUrl,
      `/v1/auth/oauth/${params.provider}/start`,
      {
        method: "POST",
        body: {
          deviceId: identity.deviceId,
          deviceName: syncCfg.deviceName || identity.deviceName,
          platform: identity.platform,
          arch: identity.arch,
          codeChallenge,
        },
      },
    );
    for (const [state, pending] of this.pendingOAuth) {
      if (Date.now() - pending.createdAt > 15 * 60_000) this.pendingOAuth.delete(state);
    }
    this.pendingOAuth.set(res.state, {
      provider: params.provider,
      codeVerifier,
      serverUrl,
      createdAt: Date.now(),
    });
    return { provider: params.provider, state: res.state, authorizationUrl: res.authorizationUrl };
  }

  async completeOAuth(params: {
    human?: HumanAnswer;
    provider: "github" | "google";
    grantCode: string;
    state?: string;
    serverUrl?: string;
  }): Promise<KeylineCloudStatusSnapshot | { challenge: HumanChallenge; message: string }> {
    const pending = params.state ? this.pendingOAuth.get(params.state) : undefined;
    if (params.state) this.pendingOAuth.delete(params.state);
    const serverUrl = pending?.serverUrl || (params.serverUrl ? normalizeCloudServerUrl(params.serverUrl) : this.state.serverUrl);
    const device = await this.buildDeviceAuthPayload();
    const res = await this.rawJson<{
      ok: boolean;
      user: KeylineCloudUser;
      device: { deviceId: string; name: string };
      tokens: { accessToken: string; refreshToken: string; expiresAt: number };
      regionRouting: KeylineCloudRegionRouting;
    }>(serverUrl, `/v1/auth/oauth/${params.provider}/exchange`, {
      method: "POST",
      body: {
        grantCode: params.grantCode,
        ...(params.human ? { human: params.human } : {}),
        ...(pending?.codeVerifier ? { codeVerifier: pending.codeVerifier } : {}),
        device,
      },
    }).catch((failure: unknown) => {
      if (!(failure instanceof ChallengeRequired)) throw failure;
      // A human check does not consume the grant. Keep its original PKCE
      // verifier in the agent, never in the renderer or persisted state.
      if (params.state && pending) this.pendingOAuth.set(params.state, pending);
      return { challenge: failure.challenge, message: failure.message };
    });
    if ("challenge" in res) return res;
    return this.applyAuthSessionResponse(serverUrl, res);
  }

  async refreshTokens(): Promise<KeylineCloudTokenBundle> {
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = (async () => {
      const current = await this.loadTokensFromKeychain();
      if (!current?.refreshToken) {
        throw new Error("尚未登录 Keyline 官方云。");
      }
      try {
        const res = await this.rawJson<{
          ok: boolean;
          user: KeylineCloudUser;
          device: { deviceId: string; name: string };
          tokens: { accessToken: string; refreshToken: string; expiresAt: number };
          regionRouting: KeylineCloudRegionRouting;
        }>(this.state.serverUrl, "/v1/auth/refresh", {
          method: "POST",
          body: {
            refreshToken: current.refreshToken,
            deviceId: current.deviceId,
          },
          timeoutMs: this.refreshTimeoutMs,
        });
        this.state.user = res.user;
        this.state.regionRouting = res.regionRouting;
        this.savePersistedState();
        const nextBundle: KeylineCloudTokenBundle = {
          accessToken: res.tokens.accessToken,
          refreshToken: res.tokens.refreshToken,
          expiresAt: res.tokens.expiresAt,
          deviceId: res.device.deviceId,
          userId: res.user.id,
          serverUrl: this.state.serverUrl,
        };
        await this.saveTokensToKeychain(nextBundle);
        return nextBundle;
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code && TERMINAL_REFRESH_ERROR_CODES.has(code)) {
          await this.handleLocalSessionInvalidated(err instanceof Error ? err.message : "会话已失效，请重新登录。");
        }
        throw err;
      }
    })();

    try {
      return await this.refreshInFlight;
    } finally {
      this.refreshInFlight = null;
    }
  }

  async getValidAccessToken(opts?: { forceRefresh?: boolean }): Promise<string> {
    let tokens = await this.loadTokensFromKeychain();
    if (!tokens) {
      throw new Error("请先登录 Keyline 官方云账号。");
    }
    if (opts?.forceRefresh || tokens.expiresAt - Date.now() < 60_000) {
      tokens = await this.refreshTokens();
    }
    return tokens.accessToken;
  }

  /** Bind every model call in a turn to the account, device and server from its start. */
  getAiAccountId(): string | undefined {
    const tokens = this.cachedTokens;
    if (this.closed || !this.state.user || !tokens || tokens.userId !== this.state.user.id
      || tokens.serverUrl !== this.state.serverUrl) return undefined;
    return createHash("sha256").update(JSON.stringify([tokens.serverUrl, tokens.userId, tokens.deviceId])).digest("hex");
  }

  /** Fixed destination only. Never forward client-supplied headers, credentials or routing. */
  async requestAi(
    accountId: string,
    signal: AbortSignal,
    body?: string,
  ): Promise<Response> {
    const base = this.state.serverUrl;
    const { protocol, hostname } = new URL(base);
    if (protocol !== "https:" && !(protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname))) {
      throw new Error("Keyline AI 只能通过 HTTPS 或本机云服务连接。");
    }
    const checkSession = () => {
      signal.throwIfAborted();
      if (!accountId || accountId !== this.getAiAccountId()) throw new Error("Keyline 登录已变更，请重新发起任务。");
      this.assertCapability("ai.chat.v1", "Keyline AI");
    };
    checkSession();
    const key = randomUUID();
    const generate = body !== undefined;
    const send = async (refresh: boolean) => {
      checkSession();
      const token = await this.getValidAccessToken({ forceRefresh: refresh });
      checkSession();
      const response = await this.fetchImpl(base + (generate ? "/v1/ai/chat/completions" : "/v1/ai/status"), {
        method: generate ? "POST" : "GET",
        redirect: "error",
        headers: this.getClientHeaders({
          authorization: `Bearer ${token}`,
          ...(generate ? { "content-type": "application/json", accept: "text/event-stream", "idempotency-key": key }
            : { "x-keyline-ai-period-days": "7" }),
        }),
        signal,
        body,
      });
      try {
        checkSession();
      } catch (error) {
        await response.body?.cancel().catch(() => {});
        throw error;
      }
      return response;
    };
    let res = await send(false);
    // Retry only a rejected login, before a model stream has begun. A revoked device must never retry.
    for (let attempt = 0; res.status === 401 || res.status === 403; attempt++) {
      const data = await res.clone().json().catch(() => null) as { code?: string } | null;
      checkSession();
      if (data?.code === "DEVICE_REVOKED") {
        await this.handleLocalSessionInvalidated("该设备已被移除，请重新登录 Keyline。");
        throw new Error("该设备已被移除，请重新登录 Keyline。");
      }
      if (res.status !== 401 || attempt > 0) break;
      await res.body?.cancel().catch(() => {});
      res = await send(true);
    }
    return res;
  }

  private remoteTarget(input: Record<string, unknown>, requireCapability = true): RemoteTarget {
    const { targetDeviceId, userId, serverUrl } = input;
    if (typeof targetDeviceId !== "string" || !targetDeviceId || targetDeviceId.trim() !== targetDeviceId) {
      throw new Error("请选择要访问的电脑。");
    }
    if (this.closed || !this.isSignedIn() || !this.state.user || this.state.user.id !== userId || this.state.serverUrl !== serverUrl) {
      throw new Error("账号已切换，请重新选择电脑。");
    }
    if (this.personalCloudEnabled === false) throw new Error("请先开通个人云服务。");
    const device = this.devices.find(d => d.deviceId === targetDeviceId);
    if (!device || device.isCurrentDevice || device.deviceId === getOrCreateSyncDeviceIdentity(this.store).deviceId ||
      device.capabilities?.supportsWorkstation === false || device.capabilities?.isWebClient ||
      /web$|^(?:android|ios|ipados)$/i.test(device.platform)) {
      throw new Error("找不到这台电脑，请刷新设备列表。");
    }
    if (requireCapability && !this.serverCapabilities?.has("workspace_device.v1")) {
      throw new Error("当前云端尚不支持按电脑访问，请升级云端后重试。");
    }
    return { userId, serverUrl, targetDeviceId };
  }

  // One watcher per desktop socket. The viewer renews after loading the first
  // bundle and every 45s. An abandoned webview cannot keep streaming forever.
  async watchRemoteWorkspace(input: Record<string, unknown>) {
    const { enabled, watchId } = input;
    if (typeof enabled !== "boolean" || typeof watchId !== "string" || !watchId.trim() || watchId.length > 128) {
      throw new Error("远程工作台订阅参数无效。");
    }
    const target = this.remoteTarget(input);
    const previous = this.remoteWatch;
    const matches = previous?.watchId === watchId && previous.targetDeviceId === target.targetDeviceId;
    if (!enabled) {
      // A late close from the previous frame cannot unsubscribe its successor.
      if (matches) this.clearRemoteWatch();
      return { watching: false };
    }
    if (matches) clearTimeout(previous.timer);
    else this.clearRemoteWatch();
    const timer = setTimeout(() => this.clearRemoteWatch(), REMOTE_WATCH_TTL_MS);
    timer.unref?.();
    this.remoteWatch = { ...target, watchId, expiresAt: Date.now() + REMOTE_WATCH_TTL_MS, timer };
    this.sendWsFrame({ type: "rpc:subscribe", targetDeviceId: target.targetDeviceId });
    this.peers.select(this.devices.find(d => d.deviceId === target.targetDeviceId));
    return { watching: true };
  }

  private clearRemoteWatch() {
    const watch = this.remoteWatch;
    if (!watch) return;
    this.remoteWatch = undefined;
    this.peers.select();
    clearTimeout(watch.timer);
    this.sendWsFrame({ type: "rpc:unsubscribe", targetDeviceId: watch.targetDeviceId });
  }

  private currentRemoteWatch() {
    const watch = this.remoteWatch;
    if (!watch) return;
    try {
      this.remoteTarget(watch);
      if (watch.expiresAt > Date.now()) return watch;
    } catch { /* The original account, entitlement or computer became unavailable. */ }
    this.clearRemoteWatch();
  }

  /** Opening a second computer must not import its data or dispatch to a fallback computer. */
  async remoteWorkspaceRpc(input: Record<string, unknown>): Promise<unknown> {
    await this.init();
    const { method } = input;
    const target = this.remoteTarget(input, false);
    const { targetDeviceId } = target;
    const watchId = this.remoteWatch?.targetDeviceId === targetDeviceId ? this.remoteWatch.watchId : undefined;
    const ensureTarget = () => {
      if (watchId && (this.remoteWatch?.watchId !== watchId || this.remoteWatch.targetDeviceId !== targetDeviceId)) {
        throw new Error("目标电脑已更改，请重新选择。");
      }
      return this.remoteTarget(target);
    };
    if (typeof method !== "string") throw new Error("无法远程执行此操作。");
    const payload = remoteWorkspaceArgs(method, input.args);
    // Older servers interpret a target as a hint and can execute on another device.
    // Require an explicit capability even if no metadata has been fetched yet.
    if (!this.serverCapabilities?.has("workspace_device.v1")) {
      await this.fetchServerMeta();
      ensureTarget();
    }
    const relay = async (name: string, data: Record<string, unknown>) => {
      ensureTarget();
      const args = { ...data };
      if (args.attachments !== undefined) {
        args.attachments = await remoteWorkspaceAttachments(args.attachments, async file => {
          ensureTarget();
          const result = await this.uploadRelayAttachment({ ...file, targetDeviceId }, ensureTarget);
          this.peers.quality.traffic("relayBytes", file.data.byteLength, "attachment", true);
          return result;
        });
        ensureTarget();
      }
      const binary = name === "artifact_read" && args.binary === true && this.supports(ARTIFACT_BINARY);
      if (name === "artifact_read" && !binary) delete args.binary;
      const response = await this.authenticatedJson<{ ok: boolean; result: unknown }>("/v1/workspace/rpc", {
        ...(binary ? { headers: { Accept: "application/octet-stream" } } : {}),
        method: "POST", body: { method: name, args: { ...args, targetDeviceId } },
      }, ensureTarget);
      if (!response.ok) throw new Error("远程访问失败，请刷新重试。");
      return response.result;
    };
    // Keep large attachments inline only on the data channel. A confirmed
    // fallback materializes the original cloud upload immediately before HTTP.
    if (payload.attachments !== undefined && this.peers.isDirect(targetDeviceId)) {
      payload.attachments = await remoteWorkspaceAttachments(payload.attachments);
      ensureTarget();
    }
    const result = await (this.peers.request(targetDeviceId, method, payload, relay) ?? relay(method, payload));
    ensureTarget();
    if (["send", "matter_create", "matter_instruct"].includes(method) && !result) {
      throw new Error("未收到发送确认，请刷新后检查。");
    }
    // The last local IPC hop is JSON-only. Keep Base64 off the network.
    if (method === "artifact_read" && payload.binary === true && result && typeof result === "object"
        && "bytes" in result && result.bytes instanceof Uint8Array) {
      const { bytes, ...part } = result;
      return { ...part, base64: Buffer.from(bytes).toString("base64") };
    }
    return result;
  }

  async getEntitlements() {
    await this.init();
    const capability = "entitlements.v1";
    if (this.isSignedIn() && (!this.serverCapabilities || !this.supports(capability))) {
      // A cloud upgrade may have added the endpoint since the account signed in.
      await this.fetchServerMeta().catch(() => {});
    }
    const result = await readEntitlements(
      () => ({ userId: this.isSignedIn() ? this.state.user?.id : undefined, serverUrl: this.state.serverUrl }),
      this.supports(capability),
      path => this.authenticatedJson<ServiceSummary>(path),
    );
    if (result.state === "ready") this.setPersonalCloudAccess(result.summary.cloud.enabled);
    return result;
  }

  async authenticatedJson<T>(
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
    ensureCurrent?: () => void,
  ): Promise<T> {
    const nudgePendingReconnect = () => {
      if (!this.closed && this.state.user && this.wsReconnectTimer && !this.ws) {
        void this.connectRealtime({ resetBackoff: true }).catch(() => {});
      }
    };
    let accessToken = await this.getValidAccessToken();
    ensureCurrent?.();
    try {
      const result = await this.rawJson<T>(this.state.serverUrl, path, {
        ...init,
        headers: {
          ...(init.headers ?? {}),
          authorization: `Bearer ${accessToken}`,
        },
      });
      nudgePendingReconnect();
      return result;
    } catch (err) {
      ensureCurrent?.();
      const status = (err as { statusCode?: number })?.statusCode;
      const code = (err as { code?: string })?.code;
      if (status === 401 && code !== "DEVICE_REVOKED") {
        const refreshed = await this.refreshTokens();
        ensureCurrent?.();
        accessToken = refreshed.accessToken;
        const result = await this.rawJson<T>(this.state.serverUrl, path, {
          ...init,
          headers: {
            ...(init.headers ?? {}),
            authorization: `Bearer ${accessToken}`,
          },
        });
        nudgePendingReconnect();
        return result;
      }
      if (code === "DEVICE_REVOKED") {
        await this.handleLocalSessionInvalidated(err instanceof Error ? err.message : "该设备已被踢出下线。");
      }
      throw err;
    }
  }

  private async handleLocalSessionInvalidated(reason: string): Promise<void> {
    this.disconnectRealtime();
    await this.clearTokensInKeychain(this.state.serverUrl);
    if (this.closed) return;
    this.state.user = null;
    this.personalCloudEnabled = undefined;
    this.devices = [];
    this.remotePendingApprovals.clear();
    this.lastError = reason;
    this.savePersistedState();
    this.callbacks.onDeviceKicked?.(reason);
    this.emitState();
  }

  async logout(): Promise<KeylineCloudStatusSnapshot> {
    const tokens = await this.loadTokensFromKeychain();
    this.disconnectRealtime();
    if (tokens) {
      await this.rawJson(this.state.serverUrl, "/v1/auth/logout", {
        method: "POST",
        headers: { authorization: `Bearer ${tokens.accessToken}` },
        body: { refreshToken: tokens.refreshToken },
      }).catch(() => {});
    }
    await this.clearTokensInKeychain(this.state.serverUrl);
    this.state.user = null;
    this.devices = [];
    this.remotePendingApprovals.clear();
    this.activeRemoteRuns.clear();
    this.oauthProviders = [];
    this.registrationPolicy = null;
    this.serverCompatibility = null;
    this.serverCapabilities = null;
    this.personalCloudEnabled = undefined;
    this.upgradeRequired = null;
    this.lastError = undefined;
    this.savePersistedState();
    this.emitState();
    return this.getStatusSnapshot();
  }

  async registerCurrentDevice(): Promise<KeylineCloudDevice> {
    const payload = await this.buildDeviceAuthPayload();
    const res = await this.authenticatedJson<{ ok: boolean; device: KeylineCloudDevice }>("/v1/devices/register", {
      method: "POST",
      body: {
        deviceId: payload.deviceId,
        name: payload.deviceName,
        platform: payload.platform,
        arch: payload.arch,
        appVersion: payload.appVersion,
        ...(payload.publicKey ? { publicKey: payload.publicKey } : {}),
        capabilities: payload.capabilities,
      },
    });
    return res.device;
  }

  async refreshDevices(): Promise<KeylineCloudDevice[]> {
    const { serverUrl, user } = this.state;
    const res = await this.authenticatedJson<{ ok: boolean; devices: KeylineCloudDevice[]; personalCloudEnabled?: boolean }>("/v1/devices", {
      method: "GET",
    });
    if (this.closed || serverUrl !== this.state.serverUrl || user?.id !== this.state.user?.id) return this.devices;
    this.setPersonalCloudAccess(res.personalCloudEnabled);
    this.devices = Array.isArray(res.devices) ? res.devices : [];
    this.emitState();
    return this.devices;
  }

  async setDeviceRemark(deviceId: string, value: unknown): Promise<void> {
    const remark = typeof value === "string" ? value.trim() : null;
    if (remark === null || remark.length > 32 || /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(remark)) {
      throw new Error("设备备注限 32 个字符，不能换行。");
    }
    const userId = this.state.user?.id;
    const serverUrl = this.state.serverUrl;
    const ensureAccount = () => {
      if (!userId || this.state.user?.id !== userId || this.state.serverUrl !== serverUrl || this.closed) {
        throw new Error("账号已切换，请重新选择设备。");
      }
    };
    ensureAccount();
    // Older PATCH handlers ignore unknown fields and could report a false success.
    if (!this.serverCapabilities?.has("device_remark.v1")) {
      await this.fetchServerMeta();
      ensureAccount();
      if (!this.serverCapabilities?.has("device_remark.v1")) {
        throw new Error("当前云端尚不支持设备备注。");
      }
    }
    const { ok, device } = await this.authenticatedJson<{ ok: boolean; device: KeylineCloudDevice }>(
      `/v1/devices/${encodeURIComponent(deviceId)}`,
      { method: "PATCH", body: { remark } },
    );
    ensureAccount();
    if (!ok || device?.deviceId !== deviceId || (device.remark ?? "") !== remark) {
      throw new Error("设备备注未保存，请刷新后重试。");
    }
    // Preserve presence and the current-device flag, which belong to this session.
    this.devices = this.devices.map(d => d.deviceId === deviceId ? { ...d, remark: device.remark } : d);
    this.emitState();
  }

  async kickDevice(targetDeviceId: string): Promise<KeylineCloudDevice[]> {
    await this.authenticatedJson<{ ok: boolean; kicked: boolean }>(
      `/v1/devices/${encodeURIComponent(targetDeviceId)}`,
      { method: "DELETE" },
    );
    const identity = getOrCreateSyncDeviceIdentity(this.store);
    if (targetDeviceId === identity.deviceId) {
      await this.handleLocalSessionInvalidated("当前设备已被主动下线。");
      return [];
    }
    return this.refreshDevices();
  }

  async acquireLease(params: {
    resourceKind: string;
    resourceId: string;
    forceHandoff?: boolean;
  }): Promise<{ ok: boolean; lease?: Record<string, unknown> }> {
    const syncCfg = getBackupSyncConfig(this.store);
    return this.authenticatedJson("/v1/leases/acquire", {
      method: "POST",
      body: {
        resourceKind: params.resourceKind,
        resourceId: params.resourceId,
        deviceName: syncCfg.deviceName,
        forceHandoff: params.forceHandoff !== false,
      },
    });
  }

  async uploadRelayAttachment(params: {
    targetDeviceId?: string;
    filename: string;
    mimeType: string;
    data: Buffer;
  }, ensureCurrent?: () => void): Promise<CloudAttachmentRef> {
    const sha256 = sha256Hex(params.data);
    const presigned = await this.authenticatedJson<{
      ok: boolean;
      attachmentId: string;
      uploadUrl: string;
      headers?: Record<string, string>;
    }>("/v1/attachments/presign-upload", {
      method: "POST",
      body: {
        ...(params.targetDeviceId ? { targetDeviceId: params.targetDeviceId } : {}),
        filename: params.filename,
        mimeType: params.mimeType,
        sizeBytes: params.data.byteLength,
        sha256,
      },
    }, ensureCurrent);
    ensureCurrent?.();

    const putRes = await this.fetchImpl(presigned.uploadUrl, {
      method: "PUT",
      headers: {
        "content-type": params.mimeType || "application/octet-stream",
        ...(presigned.headers ?? {}),
      },
      body: new Uint8Array(params.data),
    });
    if (!putRes.ok) {
      throw new Error(`附件飞传上传失败（HTTP ${putRes.status}）。`);
    }
    return {
      attachmentId: presigned.attachmentId,
      filename: params.filename,
      mimeType: params.mimeType,
      sizeBytes: params.data.byteLength,
      sha256,
    };
  }

  async downloadRelayAttachment(attachmentId: string, dispatchId: string): Promise<{
    localPath: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
  }> {
    const meta = await this.authenticatedJson<{
      ok: boolean;
      filename: string;
      mimeType: string;
      sizeBytes: number;
      downloadUrl: string;
    }>(`/v1/attachments/${encodeURIComponent(attachmentId)}/presign-download`, {
      method: "POST",
    });
    const res = await this.fetchImpl(meta.downloadUrl, { method: "GET" });
    if (!res.ok) {
      throw new Error(`下载跨机飞传附件失败（HTTP ${res.status}）。`);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    // The store only accepts files inside staged-uploads. Keep the display name
    // separate so two identically named attachments never share a staged file.
    const inboxDir = join(this.store.dataDir, "staged-uploads");
    mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
    const safeName = meta.filename.replace(/[/\\:\0]/g, "_").slice(0, 160) || "attachment.bin";
    const batch = dispatchId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
    const localPath = join(inboxDir, `relay-${batch}-${randomUUID()}`);
    writeFileSync(localPath, bytes, { mode: 0o600, flag: "wx" });
    return {
      localPath,
      filename: safeName,
      mimeType: meta.mimeType,
      sizeBytes: bytes.byteLength,
    };
  }

  // ---------------------------------------------------------------------------
  // WebSocket Realtime Relay (Presence, sync:poke, Workstation, Approvals, Lease)
  // ---------------------------------------------------------------------------

  async connectRealtime(opts?: { resetBackoff?: boolean }): Promise<void> {
    if (this.closed || !this.WebSocketCtor || !this.state.user) return;
    if (this.ws) {
      if (this.ws.readyState === 1) return;
      if (this.ws.readyState === 0) {
        if (!opts?.resetBackoff) return;
        // Explicit recovery trigger (e.g. Refresh): abort any stalled CONNECTING socket before reconnecting.
        this.stopWsConnectTimer();
        const stale = this.ws;
        this.ws = null;
        try {
          stale.close(1000, "Reconnect");
        } catch {
          // ignore
        }
      } else {
        this.stopWsConnectTimer();
        this.ws = null;
      }
    }

    if (opts?.resetBackoff) {
      this.wsReconnectAttempt = 0;
      this.wsConsecutiveHandshakeFailures = 0;
    }

    if (this.wsConnectInFlight) {
      return this.wsConnectInFlight;
    }

    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = undefined;
    }

    const seq = this.wsSessionSeq;
    const attemptPromise = (async () => {
      const forceRefresh = this.wsConsecutiveHandshakeFailures >= 2;
      let token: string;
      try {
        token = await this.getValidAccessToken({ forceRefresh });
        if (forceRefresh) {
          this.wsConsecutiveHandshakeFailures = 0;
        }
      } catch {
        if (this.closed || seq !== this.wsSessionSeq) return;
        const tokensConfirmedMissing =
          this.tokensLoadedForNs === cloudServerNamespace(this.state.serverUrl) && !this.cachedTokens?.refreshToken;
        if (!this.state.user || tokensConfirmedMissing) {
          this.wsStatus = "disconnected";
          this.emitState();
          return;
        }
        // Transient network / 502 / 503 / Keychain failure while cloud service is restarting: keep retrying with backoff!
        this.scheduleWsReconnect();
        return;
      }

      if (this.closed || !this.state.user || this.upgradeRequired || seq !== this.wsSessionSeq) return;
      if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return;

      const baseWs = deriveWsUrlFromServerUrl(this.state.serverUrl, this.state.regionRouting?.wsUrl);
      const url = new URL(baseWs);
      url.searchParams.set("token", token);
      url.searchParams.set("clientKind", "desktop");
      url.searchParams.set("clientVersion", KEYLINE_APP_VERSION);
      url.searchParams.set("protocolVersion", String(KEYLINE_CLOUD_PROTOCOL_VERSION));

      this.wsStatus = this.wsReconnectAttempt > 0 ? "reconnecting" : "connecting";
      this.emitState();

      let socket: WebSocket;
      try {
        socket = new this.WebSocketCtor!(url.toString());
      } catch {
        if (!this.closed && this.state.user && seq === this.wsSessionSeq) {
          this.scheduleWsReconnect();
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
        this.stopWsConnectTimer();
        this.stopWsHeartbeat();
        this.resetRpcTunnelState();
        if (dropOpts?.closeStaleSocket) {
          try {
            socket.close(4000, "Handshake timeout");
          } catch {
            // ignore
          }
        }
        if (this.closed || !this.state.user) {
          this.wsStatus = "disconnected";
          this.emitState();
          return;
        }
        if (closeCode === 4003) {
          void this.handleLocalSessionInvalidated("该设备已被踢出下线。");
          return;
        }
        if (!opened) {
          this.wsConsecutiveHandshakeFailures += 1;
        } else {
          this.wsConsecutiveHandshakeFailures = 0;
        }
        this.scheduleWsReconnect();
      };

      this.stopWsConnectTimer();
      this.wsConnectTimer = setTimeout(() => {
        if (this.ws !== socket || opened || settled) return;
        handleSocketDrop(undefined, { closeStaleSocket: true });
      }, this.wsConnectTimeoutMs);
      this.wsConnectTimer.unref?.();

      socket.addEventListener("open", () => {
        if (this.ws !== socket || settled) return;
        opened = true;
        this.stopWsConnectTimer();
        this.wsReconnectAttempt = 0;
        this.wsConsecutiveHandshakeFailures = 0;
        this.wsLastActivityAt = Date.now();
        this.wsStatus = "connected";
        this.lastError = undefined;
        this.startWsHeartbeat();
        this.sendWsFrame({
          type: "presence:heartbeat",
          capabilities: buildDeviceCapabilitiesSnapshot(this.store),
        });
        this.emitState();
      });

      socket.addEventListener("message", (event) => {
        if (this.ws !== socket || settled) return;
        this.wsLastActivityAt = Date.now();
        const text = typeof event.data === "string" ? event.data : String(event.data ?? "");
        void this.handleWsMessage(text);
      });

      socket.addEventListener("error", () => {
        // Node 22 undici's built-in WebSocket fires `error` with `readyState === 0` on
        // handshake failures (HTTP 502/503/401, ECONNREFUSED, DNS errors) and never emits
        // `close` or transitions `readyState`. Handle pre-open errors directly so reconnect
        // never deadlocks; trailing `close` events on other runtimes are ignored via `settled`.
        if (!opened) {
          handleSocketDrop();
        }
      });

      socket.addEventListener("close", (event) => {
        handleSocketDrop((event as CloseEvent)?.code);
      });
    })();

    this.wsConnectInFlight = attemptPromise;
    try {
      await attemptPromise;
    } finally {
      if (this.wsConnectInFlight === attemptPromise) {
        this.wsConnectInFlight = null;
      }
    }
  }

  disconnectRealtime(): void {
    this.clearRemoteWatch();
    this.wsSessionSeq += 1;
    this.stopWsConnectTimer();
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = undefined;
    }
    this.stopWsHeartbeat();
    this.resetRpcTunnelState();
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      try {
        sock.close(1000, "Client disconnect");
      } catch {
        // ignore
      }
    }
    this.wsStatus = "disconnected";
    this.wsReconnectAttempt = 0;
    this.wsConsecutiveHandshakeFailures = 0;
    this.wsLastActivityAt = 0;
  }

  private stopWsConnectTimer(): void {
    if (this.wsConnectTimer) {
      clearTimeout(this.wsConnectTimer);
      this.wsConnectTimer = undefined;
    }
  }

  private startWsHeartbeat(): void {
    this.stopWsHeartbeat();
    this.wsHeartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== 1) return;
      const idleMs = Date.now() - this.wsLastActivityAt;
      if (this.wsLastActivityAt > 0 && idleMs > this.wsPongTimeoutMs) {
        // Half-open / zombie socket (e.g. server SIGKILL, proxy drop, macOS sleep-wake): force close & reconnect
        const stale = this.ws;
        this.ws = null;
        this.stopWsHeartbeat();
        this.resetRpcTunnelState();
        try {
          stale.close(4000, "Heartbeat timeout");
        } catch {
          // ignore
        }
        if (!this.closed && this.state.user) {
          this.scheduleWsReconnect();
        }
        return;
      }
      const sent = this.sendWsFrame({
        type: "presence:heartbeat",
        capabilities: buildDeviceCapabilitiesSnapshot(this.store),
      });
      if (!sent && this.ws) {
        const broken = this.ws;
        this.ws = null;
        this.stopWsHeartbeat();
        this.resetRpcTunnelState();
        try {
          broken.close(4000, "Heartbeat send failed");
        } catch {
          // ignore
        }
        if (!this.closed && this.state.user) {
          this.scheduleWsReconnect();
        }
      }
    }, this.wsHeartbeatIntervalMs);
    this.wsHeartbeatTimer.unref?.();
    // Node has no portable network-change event. Compare only while participating
    // in a workspace session and keep the fingerprint local to this connection.
    let previous: string | undefined;
    this.addressTimer = setInterval(() => {
      if (!this.peers.watchingNetwork) { previous = undefined; return; }
      try {
        const addresses = Object.entries(networkInterfaces()).flatMap(([name, entries]) =>
          (entries ?? []).filter(ip => !ip.internal).map(ip => name + "/" + ip.address));
        const current = createHash("sha256").update(addresses.sort().join(",")).digest("hex");
        if (previous !== undefined && current !== previous) this.peers.networkChanged();
        previous = current;
      } catch { /* Existing heartbeat still covers a missing interface. */ }
    }, 3000);
    this.addressTimer.unref?.();
  }

  private stopWsHeartbeat(): void {
    clearInterval(this.addressTimer);
    this.addressTimer = undefined;
    if (this.wsHeartbeatTimer) {
      clearInterval(this.wsHeartbeatTimer);
      this.wsHeartbeatTimer = undefined;
    }
  }

  private scheduleWsReconnect(): void {
    if (this.closed || !this.state.user || this.wsReconnectTimer) return;
    const delays = this.wsReconnectDelaysMs;
    const baseDelay = delays[Math.min(this.wsReconnectAttempt, delays.length - 1)]!;
    const maxJitter = Math.min(400, Math.floor(baseDelay * 0.25));
    const jitter = maxJitter > 0 ? Math.floor(Math.random() * maxJitter) : 0;
    this.wsReconnectAttempt += 1;
    this.wsStatus = "reconnecting";
    this.emitState();
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = undefined;
      void this.connectRealtime().catch(() => {});
    }, baseDelay + jitter);
    this.wsReconnectTimer.unref?.();
  }

  sendWsFrame(frame: Record<string, unknown>): boolean {
    if (this.personalCloudEnabled === false && /^(workstation|rpc|approval):/.test(String(frame.type))) return false;
    if (!this.ws || this.ws.readyState !== 1) return false;
    try {
      this.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private receiveRemoteEvent(msg: Record<string, unknown>) {
    if (!this.remoteWatch || msg.sourceDeviceId !== this.remoteWatch.targetDeviceId) return;
    const watch = this.currentRemoteWatch();
    if (!watch) return;
    const update = remoteWorkspaceUpdate(msg);
    if (update) this.callbacks.onRemoteWorkspaceEvent?.({
      watchId: watch.watchId, targetDeviceId: watch.targetDeviceId, ...update,
    });
  }

  private async handleWsMessage(raw: string): Promise<void> {
    if (this.closed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = String(msg.type || "");
    if (type === "pong" || type === "welcome") this.setPersonalCloudAccess(msg.personalCloudEnabled, type !== "welcome");
    if (msg.code === "CLOUD_SERVICE_REQUIRED") this.setPersonalCloudAccess(false);
    if (type === "workspace:peer") {
      this.peers.handleSignal(msg);
      return;
    }
    if (type === "pong") {
      return;
    }
    if (type === "rpc:event" || type === "rpc:chunk" || type === "workspace:updated") {
      if (msg.sourceDeviceId && msg.sourceDeviceId === this.remoteWatch?.targetDeviceId
          && (type === "rpc:event" || (type === "rpc:chunk" && msg.kind === "rpc:event"))) {
        this.peers.quality.traffic("relayBytes", raw, "event", type === "rpc:event" || msg.chunkIndex === 0);
      }
      this.receiveRemoteEvent(msg);
      return;
    }
    const identity = getOrCreateSyncDeviceIdentity(this.store);

    if (type === "welcome") {
      this.applyServerCompatibility(msg);
      this.peers.configure(msg);
      if (Array.isArray(msg.devices)) {
        this.devices = (msg.devices as KeylineCloudDevice[]).map((d) => ({
          ...d,
          isCurrentDevice: d.deviceId === identity.deviceId,
        }));
      }
      if (typeof msg.latestSyncSeq === "number") {
        this.state.latestSyncSeq = msg.latestSyncSeq;
        this.savePersistedState();
      }
      if (this.personalCloudEnabled !== false && Array.isArray(msg.pendingApprovals)) {
        this.remotePendingApprovals.clear();
        for (const ap of msg.pendingApprovals as CloudRemoteApprovalItem[]) {
          if (ap.requestDeviceId !== identity.deviceId && ap.status === "pending") {
            this.remotePendingApprovals.set(ap.approvalId, ap);
          }
        }
      }
      this.emitState();
      if (this.remoteWatch) this.sendWsFrame({ type: "rpc:subscribe", targetDeviceId: this.remoteWatch.targetDeviceId });
      if (this.personalCloudEnabled !== false) void Promise.resolve(this.callbacks.onWorkspaceConnected?.()).catch(() => {});
      return;
    }

    if (type === "presence:update") {
      if (Array.isArray(msg.devices)) {
        this.devices = (msg.devices as KeylineCloudDevice[]).map((d) => ({
          ...d,
          isCurrentDevice: d.deviceId === identity.deviceId,
        }));
        this.emitState();
      }
      return;
    }

    // Already queued frames may arrive after an entitlement change. Keep device
    // management, revocations and stop notifications working on the same socket.
    if (this.personalCloudEnabled === false &&
        /^(sync:poke|workstation:dispatch|workstation:stream|approval:request|rpc:request|workspace:job)$/.test(type)) return;
    if (type === "sync:poke") {
      const latestSeq = Number(msg.latestSyncSeq ?? msg.latestSeq) || 0;
      const sourceDeviceId = String(msg.sourceDeviceId || "");
      const paths = Array.isArray(msg.paths) ? msg.paths.filter((p): p is string => typeof p === "string") : [];
      if (latestSeq > this.state.latestSyncSeq) {
        this.state.latestSyncSeq = latestSeq;
        this.savePersistedState();
      }
      this.callbacks.onSyncPoke?.({ latestSeq, sourceDeviceId, paths });
      this.emitState();
      return;
    }

    if (type === "workstation:dispatch") {
      const dispatch = msg as unknown as CloudInboundWorkstationDispatch;
      void Promise.resolve(this.callbacks.onWorkstationDispatch?.(dispatch)).catch((err) => {
        this.sendWorkstationStream({
          dispatchId: dispatch.dispatchId,
          targetDeviceId: dispatch.sourceDeviceId,
          channelId: dispatch.channelId,
          phase: "failed",
          error: err instanceof Error ? err.message : String(err),
        });
      });
      return;
    }

    if (type === "workstation:dispatch_ack") {
      const dispatchId = String(msg.dispatchId || "");
      const run = this.activeRemoteRuns.get(dispatchId);
      if (run) {
        if (msg.ok === true) {
          run.phase = "started";
        } else {
          run.phase = "failed";
          run.error = String(msg.error || "工位派发失败。");
        }
        run.updatedAt = Date.now();
        this.emitState();
      }
      return;
    }

    if (type === "workstation:stream") {
      const dispatchId = String(msg.dispatchId || "");
      const phase = String(msg.phase || "delta") as CloudRemoteWorkstationRun["phase"];
      let run = this.activeRemoteRuns.get(dispatchId);
      if (!run) {
        run = {
          dispatchId,
          targetDeviceId: String(msg.sourceDeviceId || ""),
          targetDeviceName: String(msg.sourceDeviceName || "远端工位"),
          channelId: typeof msg.channelId === "string" ? msg.channelId : undefined,
          prompt: "",
          phase,
          text: "",
          startedAt: Date.now(),
          updatedAt: Date.now(),
        };
        this.activeRemoteRuns.set(dispatchId, run);
      }
      run.phase = phase;
      if (typeof msg.fullText === "string") {
        run.text = msg.fullText;
      } else if (typeof msg.delta === "string") {
        run.text += msg.delta;
      }
      if (typeof msg.thinking === "string") run.thinking = msg.thinking;
      if (typeof msg.toolName === "string") run.toolName = msg.toolName;
      if (typeof msg.error === "string") run.error = msg.error;
      run.updatedAt = Date.now();
      this.emitState();
      return;
    }

    if (type === "workstation:stop") {
      this.callbacks.onWorkstationStop?.({
        dispatchId: String(msg.dispatchId || ""),
        sourceDeviceId: String(msg.sourceDeviceId || ""),
        taskId: typeof msg.taskId === "string" ? msg.taskId : undefined,
        runId: typeof msg.runId === "string" ? msg.runId : undefined,
      });
      return;
    }

    if (type === "approval:request") {
      const ap = msg as unknown as CloudRemoteApprovalItem;
      if (ap.approvalId && ap.requestDeviceId !== identity.deviceId) {
        this.remotePendingApprovals.set(ap.approvalId, { ...ap, status: "pending" });
        this.emitState();
      }
      return;
    }

    if (type === "approval:resolve") {
      const resolved = msg as unknown as CloudInboundApprovalResolve;
      await this.callbacks.onRemoteApprovalResolve?.(resolved);
      return;
    }

    if (type === "approval:resolved") {
      const approvalId = String(msg.approvalId || "");
      if (approvalId && this.remotePendingApprovals.has(approvalId)) {
        this.remotePendingApprovals.delete(approvalId);
        this.emitState();
      }
      return;
    }

    if (type === "lease:revoked") {
      await this.callbacks.onLeaseRevoked?.(msg as unknown as CloudInboundLeaseRevoked);
      return;
    }

    if (type === "lease:updated" && msg.lease && typeof msg.lease === "object") {
      const lease = msg.lease as {
        resourceKind?: string;
        resourceId?: string;
        ownerDeviceId?: string;
        ownerDeviceName?: string;
        leaseEpoch?: number;
      };
      if (lease.resourceKind && lease.resourceId && lease.ownerDeviceId && lease.ownerDeviceId !== identity.deviceId) {
        await this.callbacks.onLeaseRevoked?.({
          resourceKind: lease.resourceKind,
          resourceId: lease.resourceId,
          newOwnerDeviceId: lease.ownerDeviceId,
          newOwnerDeviceName: lease.ownerDeviceName || lease.ownerDeviceId,
          leaseEpoch: Number(lease.leaseEpoch) || 1,
        });
      }
      return;
    }

    if (type === "rpc:watchers") {
      this.rpcWatcherCount = Math.max(0, Number(msg.count) || 0);
      this.peerViewerCount = Number(msg.viewerCount) || 0;
      if (!this.rpcWatcherCount) this.peers.stopServing();
      if (this.rpcWatcherCount === 0) {
        this.clearPendingSnapshotTimer();
      }
      return;
    }

    if (type === "rpc:request") {
      const reqId = typeof msg.reqId === "string" ? msg.reqId : "";
      const method = typeof msg.method === "string" ? msg.method : "";
      if (!reqId || !method) return;
      const sourceDeviceId = typeof msg.sourceDeviceId === "string" ? msg.sourceDeviceId : "";
      const sourceDeviceName = typeof msg.sourceDeviceName === "string" ? msg.sourceDeviceName : sourceDeviceId;
      const args = msg.args && typeof msg.args === "object" && !Array.isArray(msg.args)
        ? (msg.args as Record<string, unknown>)
        : {};
      if (!this.callbacks.onRpcRequest) {
        this.sendRpcResponse(reqId, {
          ok: false,
          code: "RPC_UNAVAILABLE",
          error: "当前桌面端尚未启用远程工作台隧道。",
        });
        return;
      }
      const sourceSocket = this.ws;
      const wantsBytes = method === "artifact_read" && msg.binaryArtifact === true && sourceDeviceId === "keyline-cloud";
      void Promise.resolve(
        method === RECEIPT_METHOD && sourceDeviceId === "keyline-cloud"
          ? this.peers.receipt(args)
          : this.callbacks.onRpcRequest({ reqId, sourceDeviceId, sourceDeviceName, method, args }),
      ).then(
        (result) => {
          if (sourceSocket !== this.ws || this.personalCloudEnabled === false) return;
          if (wantsBytes && sourceSocket?.readyState === 1) {
            const frame = cloudArtifactFrame(reqId, args, result);
            if (frame) {
              try { sourceSocket.send(frame); } catch { /* disconnected, requester will retry */ }
              return;
            }
          }
          this.sendRpcResponse(reqId, { ok: true, result });
        },
        (err: unknown) => {
          this.sendRpcResponse(reqId, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        },
      );
      return;
    }

    if (type === "workspace:job" && msg.job && typeof msg.job === "object") {
      void Promise.resolve(this.callbacks.onWorkspaceJob?.(msg.job as CloudInboundExecutionJob)).catch(() => {});
      return;
    }

    if (type === "device:kicked") {
      await this.handleLocalSessionInvalidated(String(msg.reason || "该设备已被踢出下线。"));
    }
  }

  private clearPendingSnapshotTimer(): void {
    if (this.pendingSnapshotTimer) {
      clearTimeout(this.pendingSnapshotTimer);
      this.pendingSnapshotTimer = undefined;
    }
    this.pendingSnapshotPayload = null;
  }

  private resetRpcTunnelState(): void {
    this.peers.reset();
    this.peerViewerCount = 0;
    this.rpcWatcherCount = 0;
    this.clearPendingSnapshotTimer();
  }

  hasRpcWatchers(): boolean {
    return !this.closed && this.rpcWatcherCount > 0 && this.ws?.readyState === 1;
  }

  publishTunnelEvent(event: string, payload: unknown): void {
    if (!this.hasRpcWatchers()) return;
    if (event === "agent-event") {
      this.pendingSnapshotPayload = payload;
      if (this.pendingSnapshotTimer) return;
      this.pendingSnapshotTimer = setTimeout(() => {
        const latest = this.pendingSnapshotPayload;
        this.pendingSnapshotTimer = undefined;
        this.pendingSnapshotPayload = null;
        if (latest !== null && this.hasRpcWatchers()) {
          this.sendTunnelEventNow("agent-event", latest);
        }
      }, 120);
      this.pendingSnapshotTimer.unref?.();
      return;
    }
    this.sendTunnelEventNow(event, payload);
  }

  private sendTunnelEventNow(event: string, payload: unknown): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    if (this.peers.publish(this.peerViewerCount, event, payload)) return;
    let bodyJson: string;
    try {
      bodyJson = JSON.stringify({ event, payload });
    } catch {
      return;
    }
    if (Buffer.byteLength(bodyJson, "utf8") <= 96_000) {
      this.sendWsFrame({ type: "rpc:event", event, payload });
      return;
    }
    this.sendChunkedPayload({ kind: "rpc:event", event, bodyJson });
  }

  private sendRpcResponse(
    reqId: string,
    body: { ok: boolean; result?: unknown; error?: string; code?: string },
  ): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    let bodyJson: string;
    try {
      bodyJson = JSON.stringify(body);
    } catch (err) {
      this.sendWsFrame({
        type: "rpc:response",
        reqId,
        ok: false,
        error: `响应序列化失败：${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    if (Buffer.byteLength(bodyJson, "utf8") <= 96_000) {
      this.sendWsFrame({
        type: "rpc:response",
        reqId,
        ok: body.ok,
        ...(body.result !== undefined ? { result: body.result } : {}),
        ...(body.error !== undefined ? { error: body.error } : {}),
        ...(body.code !== undefined ? { code: body.code } : {}),
      });
      return;
    }
    this.sendChunkedPayload({ kind: "rpc:response", reqId, bodyJson });
  }

  private sendChunkedPayload(params: {
    kind: "rpc:response" | "rpc:event";
    reqId?: string;
    event?: string;
    bodyJson: string;
  }): void {
    // 32,000 UTF-16 code units <= 96,000 UTF-8 bytes even for 100% 3-byte CJK
    const CHUNK_CHARS = 32_000;
    const totalChunks = Math.ceil(params.bodyJson.length / CHUNK_CHARS);
    if (totalChunks > 200) {
      if (params.kind === "rpc:response" && params.reqId) {
        this.sendWsFrame({
          type: "rpc:response",
          reqId: params.reqId,
          ok: false,
          code: "PAYLOAD_TOO_LARGE",
          error: "返回数据过大，超出远程工作台单次传输上限。",
        });
      }
      return;
    }
    const transferId = `tr_${randomUUID()}`;
    for (let i = 0; i < totalChunks; i += 1) {
      const slice = params.bodyJson.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS);
      this.sendWsFrame({
        type: "rpc:chunk",
        transferId,
        kind: params.kind,
        ...(params.reqId ? { reqId: params.reqId } : {}),
        ...(params.event ? { event: params.event } : {}),
        chunkIndex: i,
        totalChunks,
        data: slice,
      });
    }
  }

  // Outbound relay helpers

  async dispatchToWorkstation(params: {
    targetDeviceId: string;
    text: string;
    channelId?: string;
    taskId?: string;
    agentId?: string;
    executionSafetyMode?: string;
    runtimeProviderId?: string;
    attachments?: Array<{ name: string; mimeType: string; data: Buffer }>;
  }): Promise<CloudRemoteWorkstationRun> {
    if (this.personalCloudEnabled === false) throw new Error("请先开通个人云服务。");
    if (!this.ws || this.ws.readyState !== 1) {
      throw new Error("Keyline 官方云实时通道尚未连接，无法远程派发到工位设备。");
    }
    const targetDev = this.devices.find((d) => d.deviceId === params.targetDeviceId);
    if (!targetDev) {
      throw new Error("找不到目标工位设备。");
    }
    if (!targetDev.online) {
      throw new Error(`工位设备「${targetDev.remark || targetDev.name}」当前离线。`);
    }

    const dispatchId = `disp_${randomUUID()}`;
    const uploadedRefs: CloudAttachmentRef[] = [];
    for (const att of params.attachments ?? []) {
      if (att.data.byteLength <= 64 * 1024 && (att.mimeType.startsWith("text/") || att.mimeType === "application/json")) {
        uploadedRefs.push({
          filename: att.name,
          mimeType: att.mimeType,
          sizeBytes: att.data.byteLength,
          sha256: sha256Hex(att.data),
          inlineBase64: att.data.toString("base64"),
        });
      } else {
        const ref = await this.uploadRelayAttachment({
          targetDeviceId: params.targetDeviceId,
          filename: att.name,
          mimeType: att.mimeType,
          data: att.data,
        });
        uploadedRefs.push(ref);
      }
    }

    const now = Date.now();
    const run: CloudRemoteWorkstationRun = {
      dispatchId,
      targetDeviceId: params.targetDeviceId,
      targetDeviceName: targetDev.name,
      channelId: params.channelId,
      agentId: params.agentId,
      prompt: params.text,
      phase: "dispatching",
      text: "",
      startedAt: now,
      updatedAt: now,
    };
    this.activeRemoteRuns.set(dispatchId, run);

    const ok = this.sendWsFrame({
      type: "workstation:dispatch",
      dispatchId,
      targetDeviceId: params.targetDeviceId,
      ...(params.channelId ? { channelId: params.channelId } : {}),
      ...(params.taskId ? { taskId: params.taskId } : {}),
      ...(params.agentId ? { agentId: params.agentId } : {}),
      text: params.text,
      ...(uploadedRefs.length > 0 ? { attachments: uploadedRefs } : {}),
      ...(params.executionSafetyMode ? { executionSafetyMode: params.executionSafetyMode } : {}),
      ...(params.runtimeProviderId ? { runtimeProviderId: params.runtimeProviderId } : {}),
    });
    if (!ok) {
      this.activeRemoteRuns.delete(dispatchId);
      throw new Error("发送远程工位指令失败，请检查实时通道连接。");
    }

    this.emitState();
    return run;
  }

  stopRemoteWorkstationRun(dispatchId: string, targetDeviceId: string): boolean {
    const sent = this.sendWsFrame({
      type: "workstation:stop",
      dispatchId,
      targetDeviceId,
    });
    const run = this.activeRemoteRuns.get(dispatchId);
    if (run && sent) {
      run.phase = "stopped";
      run.updatedAt = Date.now();
      this.emitState();
    }
    return sent;
  }

  sendWorkstationStream(frame: {
    dispatchId: string;
    targetDeviceId?: string;
    channelId?: string;
    taskId?: string;
    runId?: string;
    phase: "started" | "delta" | "thinking" | "tool" | "completed" | "failed" | "stopped";
    delta?: string;
    fullText?: string;
    thinking?: string;
    toolName?: string;
    status?: string;
    error?: string;
    usage?: Record<string, unknown>;
  }): boolean {
    return this.sendWsFrame({
      type: "workstation:stream",
      ...frame,
    });
  }

  broadcastApprovalRequest(params: {
    approvalId: string;
    channelId?: string;
    taskId?: string;
    rootTaskId?: string;
    agentId?: string;
    agentName?: string;
    actionKind: string;
    title: string;
    summary: string;
    detail?: Record<string, unknown>;
    options?: Array<{ id: string; label: string; description?: string; tone?: string; recommended?: boolean }>;
    createdAt?: number;
  }): boolean {
    // Strip any potentially sensitive fields before broadcasting across devices
    const sanitizedDetail = params.detail
      ? Object.fromEntries(
          Object.entries(params.detail).filter(([k]) => !/secret|token|password|apiKey|credential/i.test(k)),
        )
      : undefined;
    return this.sendWsFrame({
      type: "approval:request",
      ...params,
      ...(sanitizedDetail ? { detail: sanitizedDetail } : {}),
    });
  }

  resolveRemoteApproval(params: {
    approvalId: string;
    targetDeviceId?: string;
    status: "approved" | "rejected" | "expired";
    chosenOptionId?: string;
    note?: string;
  }): boolean {
    const existing = this.remotePendingApprovals.get(params.approvalId);
    if (existing?.actionKind === "secret_input" && params.status === "approved") {
      throw new Error("机密信息仅允许在发起审批的本机桌面端安全录入，禁止跨设备直接放行。");
    }
    const sent = this.sendWsFrame({
      type: "approval:resolve",
      approvalId: params.approvalId,
      ...(params.targetDeviceId || existing?.requestDeviceId
        ? { targetDeviceId: params.targetDeviceId || existing?.requestDeviceId }
        : {}),
      status: params.status,
      ...(params.chosenOptionId ? { chosenOptionId: params.chosenOptionId } : {}),
      ...(params.note ? { note: params.note } : {}),
    });
    if (sent) {
      this.remotePendingApprovals.delete(params.approvalId);
      this.emitState();
    }
    return sent;
  }

  notifyApprovalResolvedLocally(params: {
    approvalId: string;
    status: "approved" | "rejected" | "expired";
    chosenOptionId?: string;
    note?: string;
  }): boolean {
    return this.sendWsFrame({
      type: "approval:resolve",
      approvalId: params.approvalId,
      status: params.status,
      ...(params.chosenOptionId ? { chosenOptionId: params.chosenOptionId } : {}),
      ...(params.note ? { note: params.note } : {}),
    });
  }

  projectionEnabled(): boolean {
    return Boolean(this.personalCloudEnabled !== false && this.state.user && this.state.projectionUserId === this.state.user.id);
  }

  setProjectionEnabled(enabled: boolean, userId: string, serverUrl: string): KeylineCloudStatusSnapshot {
    if (!this.isSignedIn() || this.state.user?.id !== userId || this.state.serverUrl !== serverUrl) {
      throw new Error("账号已切换，请重新检查。");
    }
    if (enabled && this.personalCloudEnabled === false) throw new Error("请先开通个人云服务。");
    this.state.projectionUserId = enabled ? userId : null;
    this.savePersistedState();
    this.emitState();
    return this.getStatusSnapshot();
  }

  async pushWorkspaceProjection(payload: Record<string, unknown>): Promise<{
    ok: boolean;
    entitiesUpserted: number;
    messagesUpserted: number;
    xraysUpserted: number;
    pendingJobCount: number;
  }> {
    if (!this.projectionEnabled()) throw new Error("本机已关闭云工作台自动上传。");
    return this.authenticatedJson("/v1/workspace/sync-push", {
      method: "POST",
      body: payload,
    });
  }

  async claimWorkspaceExecutionJobs(limit = 10): Promise<CloudInboundExecutionJob[]> {
    if (this.personalCloudEnabled === false) return [];
    const res = await this.authenticatedJson<{ ok: boolean; jobs: CloudInboundExecutionJob[] }>(
      "/v1/workspace/jobs/claim",
      {
        method: "POST",
        body: { limit },
      },
    );
    return Array.isArray(res.jobs) ? res.jobs : [];
  }

  async completeWorkspaceExecutionJob(
    jobId: string,
    body: { ok: boolean; result?: Record<string, unknown>; error?: string },
  ): Promise<void> {
    await this.authenticatedJson(`/v1/workspace/jobs/${encodeURIComponent(jobId)}/complete`, {
      method: "POST",
      body,
    });
  }

  close(): void {
    this.closed = true;
    this.disconnectRealtime();
  }
}

export type { AgentProfile };
