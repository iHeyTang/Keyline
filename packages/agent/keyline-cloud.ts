import { ARTIFACT_BINARY, binaryArtifactResponse } from "../../src/shared/artifact-download.ts";
import {
  FREE_REMOTE_ACCESS_CAPABILITY,
  isPersonalCloudWorkspaceRpc,
  personalCloudFileTransferMessage,
} from "../../src/shared/cloud-presentation.ts";
import { cloudArtifactFrame } from "./cloud-artifact.ts";
import {
  isCloudUploadFrame,
  parseCloudUploadFrame,
  StagedUploadManager,
  type ConsumedStagedAttachment,
} from "./cloud-upload.ts";
import { networkInterfaces } from "node:os";
import { PEER_CAPABILITY, RECEIPT_METHOD, TRICKLE_CAPABILITY, WorkspacePeers } from "../../src/shared/workspace-peers.ts";
import { agentRtc } from "./agent-rtc.ts";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { KEYLINE_APP_VERSION } from "./diagnostics-updater.ts";
import { readChallenge, type HumanAnswer, type HumanChallenge } from "./human-verification.ts";
import { sha256Hex } from "./ktool-zip.ts";
import type { AgentProfile, RuntimeProviderRecord } from "./protocol.ts";
import type { AgentStore } from "./store.ts";
import { remoteWorkspaceArgs, remoteWorkspaceAttachments, remoteWorkspaceUpdate, SPACE_PEER_EXEC_METHODS } from "./remote-workspace.ts";
import { computePublicKeyFingerprint, signSpacePeerRequest } from "./space-peer-crypto.ts";
import {
  emptyMediaCatalogSnapshot,
  parseMediaCatalogSnapshot,
  type MediaCatalogSnapshot,
} from "./media-provenance.ts";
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
export const KEYLINE_MEDIA_CAPABILITY = "seedream-image-v1";
export const KEYLINE_MEDIA_CATALOG_CAPABILITY = "media.catalog.v1";
export const KEYLINE_MEDIA_VIDEO_CAPABILITY = "media.video.v1";
export const KEYLINE_MEDIA_AUDIO_CAPABILITY = "media.audio.v1";

const KEYLINE_MEDIA_CAPABILITIES = new Set([
  KEYLINE_MEDIA_CAPABILITY,
  KEYLINE_MEDIA_CATALOG_CAPABILITY,
  KEYLINE_MEDIA_VIDEO_CAPABILITY,
  KEYLINE_MEDIA_AUDIO_CAPABILITY,
]);

type MediaRequest =
  | { kind: "status" }
  | { kind: "generate"; key: string; body: string; source?: string }
  | { kind: "result"; id: string }
  | { kind: "video_create"; key: string; body: string; source?: string }
  | { kind: "video_status"; id: string }
  | { kind: "video_content"; id: string }
  | { kind: "music_create"; key: string; body: string; source?: string }
  | { kind: "music_status"; id: string }
  | { kind: "music_content"; id: string }
  | { kind: "speech_create"; key: string; body: string; source?: string }
  | { kind: "speech_content"; id: string };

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
  avatarUrl?: string;
  plan: string;
  region: string;
}

function normalizeCloudUser(user: KeylineCloudUser, serverUrl?: string | null): KeylineCloudUser {
  const rawAvatar = typeof user.avatarUrl === "string" ? user.avatarUrl.trim() : "";
  let avatarUrl: string | undefined;
  if (rawAvatar) {
    if (/^(?:https?:\/\/|data:image\/)/i.test(rawAvatar)) {
      avatarUrl = rawAvatar;
    } else if (rawAvatar.startsWith("/") && !rawAvatar.startsWith("//")) {
      const base = typeof serverUrl === "string" ? serverUrl.trim() : "";
      if (base) {
        try {
          avatarUrl = new URL(rawAvatar, base).toString();
        } catch {
          avatarUrl = rawAvatar;
        }
      } else {
        avatarUrl = rawAvatar;
      }
    }
  }
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    ...(avatarUrl ? { avatarUrl } : {}),
    plan: user.plan,
    region: user.region,
  };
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

export const KEYLINE_CLOUD_PROTOCOL_VERSION = 2;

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

export interface KeylineCloudBoundSpaceSummary {
  spaceKey: string;
  allowRemoteExec: boolean;
  hasLocalCwd: boolean;
}

export interface KeylineCloudDeviceCapabilities {
  os?: string;
  arch?: string;
  toolchains?: string[];
  boundSpaces?: KeylineCloudBoundSpaceSummary[];
  devicePublicKeyFingerprint?: string;
  engines: KeylineCloudEngineCapability[];
  agents?: KeylineCloudAgentCapability[];
  projects: Array<{ id: string; spaceKey?: string; name: string; hasLocalCwd: boolean }>;
  supportsWorkstation: boolean;
  supportsRpcTunnel?: boolean;
  hostMode?: "desktop" | "headless";
  remoteAdminEnabled?: boolean;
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
  stagedAttachmentId?: string;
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

export type CloudWsStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface KeylineCloudPersistedState {
  serverUrl: string;
  user: KeylineCloudUser | null;
  regionRouting: KeylineCloudRegionRouting | null;
  sessionEndedReason?: string;
  lastError?: string;
}

export interface KeylineCloudStatusSnapshot {
  supportsDeviceRemarks?: boolean;
  supportsUserProfile?: boolean;
  supportsPersonalSharing?: boolean;
  personalCloudEnabled?: boolean;
  freeRemoteAccess?: boolean;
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
  devices: KeylineCloudDevice[];
  remotePendingApprovals: CloudRemoteApprovalItem[];
  oauthProviders: Array<{ provider: "github" | "google"; configured: boolean }>;
  registrationPolicy?: KeylineCloudRegistrationPolicy;
  serverCompatibility?: CloudServerCompatibilityInfo;
  upgradeRequired?: CloudClientUpgradeRequiredInfo;
  sessionEndedReason?: string;
  lastError?: string;
}

export interface CloudSecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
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

export interface CloudInboundRpcRequest {
  reqId: string;
  sourceDeviceId: string;
  sourceDeviceName: string;
  method: string;
  args: Record<string, unknown>;
}

export interface CloudInboundPluginWebhookEvent {
  subscriptionId: string;
  provider: string;
  eventId: string;
  resourceId: string;
  receivedAt: number;
}

type RemoteTarget = { userId: string; serverUrl: string; targetDeviceId: string };
type RemoteWatch = RemoteTarget & { watchId: string; expiresAt: number; timer: ReturnType<typeof setTimeout> };
const REMOTE_WATCH_TTL_MS = 100_000;

export interface KeylineCloudCallbacks {
  onRemoteWorkspaceEvent?: (event: { watchId: string; targetDeviceId: string; event: string; payload: unknown }) => void;
  onStateChanged?: (status: KeylineCloudStatusSnapshot) => void;
  onDevicesUpdated?: (devices: KeylineCloudDevice[]) => void;
  onRemoteApprovalResolve?: (resolve: CloudInboundApprovalResolve) => Promise<void> | void;
  onRpcRequest?: (req: CloudInboundRpcRequest) => Promise<unknown> | unknown;
  onPluginWebhookEvent?: (event: CloudInboundPluginWebhookEvent) => Promise<void> | void;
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

export function buildDeviceCapabilitiesSnapshot(
  store: AgentStore,
  options?: {
    hostMode?: "desktop" | "headless";
    remoteAdminEnabled?: boolean;
    platform?: string;
    arch?: string;
    toolchains?: readonly string[];
  },
): KeylineCloudDeviceCapabilities {
  const providers: RuntimeProviderRecord[] = store.workspace.listProviders();
  const providerById = new Map(providers.map((p) => [p.id, p]));
  const projects = store.workspace.listProjects(false);
  const localDeviceId = store.workspace.getOrCreateLocalDeviceId();
  const localBindingsBySpaceKey = new Map(
    store.workspace.listAllSpaceDeviceBindings(localDeviceId).map((b) => [b.spaceKey, b]),
  );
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
    const roleLabel = (ag.description?.trim() || "").slice(0, 80);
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
  const boundSpaces: KeylineCloudBoundSpaceSummary[] = [];
  const seenSpaceKeys = new Set<string>();
  for (const proj of projects) {
    const sk = proj.spaceKey?.trim();
    if (!sk || seenSpaceKeys.has(sk)) continue;
    seenSpaceKeys.add(sk);
    const binding = localBindingsBySpaceKey.get(sk);
    boundSpaces.push({
      spaceKey: sk,
      allowRemoteExec: Boolean(binding?.allowRemoteExec),
      hasLocalCwd: Boolean(binding?.localCwd?.trim() || proj.defaultCwd?.trim()),
    });
  }
  boundSpaces.sort((a, b) => a.spaceKey.localeCompare(b.spaceKey, "en"));
  const toolchains = options?.toolchains
    ? [...new Set(options.toolchains.filter((t) => typeof t === "string" && t.trim().length > 0).map((t) => t.trim()))].sort((a, b) => a.localeCompare(b, "en"))
    : [];

  const savedPub = store.workspace.getWorkspaceSettingJson<{ publicKey?: string }>(CLOUD_DEVICE_PUBKEY_SETTING_KEY);
  const devicePublicKeyFingerprint = savedPub?.publicKey?.trim()
    ? computePublicKeyFingerprint(savedPub.publicKey)
    : undefined;

  return {
    os: options?.platform ?? process.platform,
    arch: options?.arch ?? process.arch,
    ...(toolchains.length > 0 ? { toolchains } : {}),
    boundSpaces,
    ...(devicePublicKeyFingerprint ? { devicePublicKeyFingerprint } : {}),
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
      ...(proj.spaceKey ? { spaceKey: proj.spaceKey } : {}),
      name: proj.name,
      hasLocalCwd: Boolean(
        (proj.spaceKey ? localBindingsBySpaceKey.get(proj.spaceKey)?.localCwd?.trim() : undefined)
        || proj.defaultCwd?.trim(),
      ),
    })),
    supportsWorkstation: true,
    supportsRpcTunnel: true,
    ...(options?.hostMode ? { hostMode: options.hostMode } : {}),
    ...(options?.remoteAdminEnabled ? { remoteAdminEnabled: true } : {}),
    appVersion: KEYLINE_APP_VERSION,
    protocolVersion: KEYLINE_CLOUD_PROTOCOL_VERSION,
    supportedFeatures: [
      "workspace_device.v1",
      PEER_CAPABILITY,
      TRICKLE_CAPABILITY,
      "workspace_attachment_stream.v1",
      "zero_retention.v1",
      "spaces.v1",
      "space_peer_exec.v1",
      "marketplace.v1",
      "runtime_pool.v1",
      ...(options?.hostMode === "headless" ? ["headless_node.v1"] : []),
      ...(options?.remoteAdminEnabled ? ["remote_admin.v1"] : []),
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
  private readonly hostMode: "desktop" | "headless";
  private readonly remoteAdminEnabled: boolean;
  private readonly getToolchains?: () => readonly string[];

  private state: KeylineCloudPersistedState;
  private cachedTokens: KeylineCloudTokenBundle | null = null;
  private tokensLoadedForNs: string | null = null;
  private pendingTokenPersistence: {
    epoch: number;
    namespace: string;
    bundle: KeylineCloudTokenBundle;
  } | null = null;
  private persistRetryInFlight: Promise<void> | null = null;
  private authEpoch = 0;
  private sessionStorage = Promise.resolve();
  private refreshInFlight?: { epoch: number; result: Promise<KeylineCloudTokenBundle> };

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
      && (this.personalCloudEnabled === true || this.supportsFreeRemoteAccess())
      && !!this.serverCapabilities?.has(PEER_CAPABILITY),
    execute: async (sourceDeviceId, reqId, method, args) => {
      if (!this.callbacks.onRpcRequest) throw new Error("当前桌面端尚未启用远程工作台隧道。");
      if (isPersonalCloudWorkspaceRpc(method, args) && (
        this.personalCloudEnabled === false
        || (this.serverCapabilities?.has("personal_cloud.v1") && this.personalCloudEnabled !== true)
      )) {
        throw new Error(personalCloudFileTransferMessage());
      }
      return this.callbacks.onRpcRequest({ reqId, sourceDeviceId, sourceDeviceName: sourceDeviceId, method, args });
    },
    event: frame => this.receiveRemoteEvent(frame),
    refresh: sourceDeviceId => this.receiveRemoteEvent({ type: "workspace:updated", sourceDeviceId }),
  });
  private remoteWatch?: RemoteWatch;
  private pendingPeerRpcs = new Map<string, {
    targetDeviceId: string;
    resolve: (value: unknown) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    chunkParts?: string[];
    chunkTotal?: number;
    chunkReceived?: number;
  }>();
  private pendingSnapshotTimer?: ReturnType<typeof setTimeout>;
  private pendingSnapshotPayload: unknown = null;
  private remotePendingApprovals = new Map<string, CloudRemoteApprovalItem>();
  private readonly stagedUploads: StagedUploadManager;
  private oauthProviders: Array<{ provider: "github" | "google"; configured: boolean }> = [];
  private registrationPolicy: KeylineCloudRegistrationPolicy | null = null;
  private serverCompatibility: CloudServerCompatibilityInfo | null = null;
  private serverCapabilities: Set<string> | null = null;
  private mediaSessionId: string | undefined = randomUUID();
  private mediaCatalogCache: { accountId: string; snapshot: MediaCatalogSnapshot; fetchedAt: number } | null = null;
  private mediaCatalogInFlight?: Promise<MediaCatalogSnapshot>;
  // Ephemeral account state only. Older servers do not advertise a paid gate.
  private personalCloudEnabled?: boolean;
  private entitlementFreeRemoteAccess = false;

  supportsFreeRemoteAccess(): boolean {
    return this.serverCapabilities?.has(FREE_REMOTE_ACCESS_CAPABILITY) === true || this.entitlementFreeRemoteAccess;
  }

  canUsePersonalCloud(): boolean {
    return this.isSignedIn() && this.personalCloudEnabled !== false;
  }

  private setPersonalCloudAccess(enabled: unknown): void {
    if (typeof enabled !== "boolean" || enabled === this.personalCloudEnabled) return;
    const freeRemote = this.supportsFreeRemoteAccess();
    if (!enabled && !freeRemote) {
      this.clearRemoteWatch();
      this.peers.suspend();
    }
    this.personalCloudEnabled = enabled;
    if (!enabled && !freeRemote) {
      this.remotePendingApprovals.clear();
      this.clearPendingSnapshotTimer();
    }
    this.emitState();
  }
  private upgradeRequired: CloudClientUpgradeRequiredInfo | null = null;
  private pendingOAuth = new Map<string, PendingOAuthPkce>();
  private sessionEndedReason?: string;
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
    hostMode?: "desktop" | "headless";
    remoteAdminEnabled?: boolean;
    getToolchains?: () => readonly string[];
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
    this.hostMode = opts.hostMode ?? "desktop";
    this.remoteAdminEnabled = opts.remoteAdminEnabled === true;
    this.getToolchains = opts.getToolchains;
    this.stagedUploads = new StagedUploadManager(opts.store.dataDir);
    this.state = this.loadPersistedState();
    this.sessionEndedReason = !this.state.user ? this.state.sessionEndedReason : undefined;
    this.lastError = !this.state.user ? (this.state.sessionEndedReason ?? this.state.lastError) : undefined;
  }

  private deviceCapabilities(): KeylineCloudDeviceCapabilities {
    const toolchains = this.getToolchains ? this.getToolchains() : undefined;
    return buildDeviceCapabilitiesSnapshot(this.store, {
      ...(this.hostMode === "headless" ? { hostMode: "headless" } : {}),
      ...(this.remoteAdminEnabled ? { remoteAdminEnabled: true } : {}),
      ...(toolchains?.length ? { toolchains } : {}),
    });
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
    const sessionEndedReason = typeof saved?.sessionEndedReason === "string" && saved.sessionEndedReason.trim()
      ? saved.sessionEndedReason.trim()
      : undefined;
    const lastError = typeof saved?.lastError === "string" && saved.lastError.trim()
      ? saved.lastError.trim()
      : undefined;
    return {
      serverUrl,
      user: saved?.user ?? null,
      regionRouting: saved?.regionRouting ?? null,
      ...(!saved?.user && sessionEndedReason ? { sessionEndedReason } : {}),
      ...(!saved?.user && lastError ? { lastError } : {}),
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
      this.mediaCatalogCache = null;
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
      supportsDeviceRemarks: this.serverCapabilities?.has("device_remark.v1") ?? false,
      supportsUserProfile: this.serverCapabilities ? this.serverCapabilities.has("user_profile.v1") : undefined,
      supportsPersonalSharing: this.serverCapabilities?.has("personal_sharing.v1") ?? false,
      personalCloudEnabled: this.personalCloudEnabled,
      ...(this.supportsFreeRemoteAccess() ? { freeRemoteAccess: true } : {}),
      serverUrl: this.state.serverUrl,
      defaultServerUrl: DEFAULT_KEYLINE_CLOUD_SERVER_URL,
      deviceId: identity.deviceId,
      deviceName,
      platform: identity.platform,
      arch: identity.arch,
      user: this.state.user,
      regionRouting: this.state.regionRouting,
      wsStatus: this.wsStatus,
      devices: [...this.devices],
      remotePendingApprovals: [...this.remotePendingApprovals.values()].sort((a, b) => b.createdAt - a.createdAt),
      oauthProviders: [...this.oauthProviders],
      ...(this.registrationPolicy ? { registrationPolicy: { ...this.registrationPolicy } } : {}),
      ...(this.serverCompatibility ? { serverCompatibility: { ...this.serverCompatibility } } : {}),
      ...(this.upgradeRequired ? { upgradeRequired: { ...this.upgradeRequired } } : {}),
      ...(this.sessionEndedReason ? { sessionEndedReason: this.sessionEndedReason } : {}),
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
      const existingPriv = await this.secrets.get(cloudDevicePrivkeyKeychainKey()).catch(() => null);
      if (existingPriv) return existingPub.publicKey;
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

  async getLocalDevicePrivateKey(): Promise<{ publicKey: string; privateKeyDerBase64: string }> {
    const publicKey = await this.ensureDeviceKeyPair();
    const privateKeyDerBase64 = await this.secrets.get(cloudDevicePrivkeyKeychainKey());
    if (!privateKeyDerBase64) {
      throw new Error("本机 Ed25519 签名私钥不可用，无法发起端到端签名协同调用。");
    }
    return { publicKey, privateKeyDerBase64 };
  }

  pushPresenceHeartbeatNow(): void {
    if (this.closed || !this.ws || this.ws.readyState !== 1) return;
    this.sendWsFrame({
      type: "presence:heartbeat",
      capabilities: this.deviceCapabilities(),
    });
  }

  async callSpacePeerRpc<T = unknown>(params: {
    targetDeviceId: string;
    spaceKey: string;
    method: string;
    payload: Record<string, unknown>;
    timeoutMs?: number;
  }): Promise<T> {
    await this.init();
    const method = params.method.trim();
    if (!SPACE_PEER_EXEC_METHODS.has(method)) {
      throw new Error(`不允许通过空间对等协同通道调用方法：${method}`);
    }
    if (!this.isSignedIn()) {
      throw new Error("请先登录 Keyline 官方云，再发起跨设备空间协同调用。");
    }
    const identity = getOrCreateSyncDeviceIdentity(this.store);
    const targetDeviceId = params.targetDeviceId.trim();
    if (!targetDeviceId || targetDeviceId === identity.deviceId) {
      throw new Error("无效的目标协同设备标识。");
    }
    const reqId = `sp_rpc_${randomUUID()}`;
    const { privateKeyDerBase64 } = await this.getLocalDevicePrivateKey();
    const signedArgs = signSpacePeerRequest({
      reqId,
      callerDeviceId: identity.deviceId,
      targetDeviceId,
      spaceKey: params.spaceKey.trim(),
      method,
      payload: params.payload,
      privateKeyDerBase64,
    });

    const needsPersonalCloud = isPersonalCloudWorkspaceRpc(method, params.payload);
    if (needsPersonalCloud && this.personalCloudEnabled === false) {
      const err = new Error(personalCloudFileTransferMessage()) as Error & { statusCode?: number; code?: string };
      err.statusCode = 403;
      err.code = "CLOUD_SERVICE_REQUIRED";
      throw err;
    }

    // Primary path: blind WebSocket relay preserving exact callerDeviceId, E2E signed envelope,
    // 660s long timeout, and chunked response reassembly. (Direct WebRTC data channel is not used
    // here until workspace-peers explicitly whitelists space_peer_* with per-retry nonce re-signing.)
    if (this.ws && this.ws.readyState === 1) {
      const timeoutMs = Math.max(5_000, Math.min(660_000, params.timeoutMs ?? 180_000));
      return new Promise<T>((resolveRpc, rejectRpc) => {
        const timer = setTimeout(() => {
          this.pendingPeerRpcs.delete(reqId);
          rejectRpc(new Error(`跨设备协同调用 ${method} 超时（目标设备：${targetDeviceId}）。`));
        }, timeoutMs);
        timer.unref();
        this.pendingPeerRpcs.set(reqId, {
          targetDeviceId,
          resolve: resolveRpc as (value: unknown) => void,
          reject: rejectRpc,
          timer,
        });
        this.sendWsFrame({
          type: "rpc:request",
          reqId,
          targetDeviceId,
          method,
          args: signedArgs,
        });
      });
    }

    // Fallback path: HTTP /v1/workspace/rpc when WS is reconnecting
    const response = await this.authenticatedJson<{ ok: boolean; result: T }>("/v1/workspace/rpc", {
      method: "POST",
      body: {
        method,
        args: { ...signedArgs, targetDeviceId },
      },
    });
    if (!response.ok) {
      throw new Error(`跨设备协同调用 ${method} 失败。`);
    }
    return response.result;
  }

  private async loadTokensFromKeychain(): Promise<KeylineCloudTokenBundle | null> {
    const epoch = this.authEpoch;
    const ns = cloudServerNamespace(this.state.serverUrl);
    if (this.tokensLoadedForNs === ns) {
      return this.cachedTokens;
    }
    const raw = await this.secrets.get(cloudSessionKeychainKey(this.state.serverUrl));
    this.assertAuthEpoch(epoch);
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

  async handleHostReconnected(): Promise<void> {
    if (this.closed) return;
    if (
      this.pendingTokenPersistence
      && this.pendingTokenPersistence.epoch === this.authEpoch
      && this.cachedTokens === this.pendingTokenPersistence.bundle
    ) {
      await this.flushPendingTokenPersistence().catch(() => {});
    }
    if (!this.state.user) return;
    const ns = cloudServerNamespace(this.state.serverUrl);
    if (this.tokensLoadedForNs !== ns) {
      await this.init().catch(() => {});
    } else if (this.cachedTokens && (!this.ws || this.ws.readyState > 1)) {
      if (process.env.KEYLINE_DISABLE_AUTO_SYNC !== "1") {
        void this.connectRealtime({ resetBackoff: true }).catch(() => {});
      }
    }
  }

  async flushPendingTokenPersistence(timeoutMs = 1_500): Promise<void> {
    const waitWork = async () => {
      const startEpoch = this.authEpoch;
      if (this.refreshInFlight?.epoch === startEpoch) {
        await this.refreshInFlight.result.catch(() => {});
      }
      const entry = this.pendingTokenPersistence;
      if (
        entry
        && entry.epoch === this.authEpoch
        && this.cachedTokens === entry.bundle
        && !this.persistRetryInFlight
      ) {
        const pending = this.writeSessionStorage(
          entry.epoch,
          async () => {
            if (
              this.authEpoch !== entry.epoch
              || this.pendingTokenPersistence !== entry
              || this.cachedTokens !== entry.bundle
            ) {
              return;
            }
            await this.secrets.set(cloudSessionKeychainKey(entry.bundle.serverUrl), JSON.stringify(entry.bundle));
          },
          { allowWhileClosing: true },
        ).then(() => {
          if (this.pendingTokenPersistence === entry) {
            this.pendingTokenPersistence = null;
          }
        }).finally(() => {
          if (this.persistRetryInFlight === pending) {
            this.persistRetryInFlight = null;
          }
        });
        this.persistRetryInFlight = pending;
      }
      await Promise.allSettled([
        this.persistRetryInFlight ?? Promise.resolve(),
        this.sessionStorage,
      ]);
    };
    if (timeoutMs <= 0) {
      await waitWork();
      return;
    }
    await Promise.race([
      waitWork(),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  }

  private assertAuthEpoch(epoch: number): void {
    if (this.closed || epoch !== this.authEpoch) throw new Error("Keyline 登录已变更，请重新发起任务。");
  }

  private assertSameAuthEpoch(epoch: number): void {
    if (epoch !== this.authEpoch) throw new Error("Keyline 登录已变更，请重新发起任务。");
  }

  private writeSessionStorage(
    epoch: number,
    write: () => Promise<void>,
    opts?: { allowWhileClosing?: boolean },
  ): Promise<void> {
    const checkEpoch = () => {
      if (opts?.allowWhileClosing) this.assertSameAuthEpoch(epoch);
      else this.assertAuthEpoch(epoch);
    };
    const result = this.sessionStorage.then(async () => {
      checkEpoch();
      await write();
      checkEpoch();
    });
    this.sessionStorage = result.catch(() => {});
    return result;
  }

  private async saveTokensToKeychain(
    bundle: KeylineCloudTokenBundle,
    epoch: number,
    opts?: { memoryFirst?: boolean },
  ): Promise<void> {
    const ns = cloudServerNamespace(bundle.serverUrl);
    if (opts?.memoryFirst) {
      this.assertSameAuthEpoch(epoch);
      const entry = { epoch, namespace: ns, bundle };
      this.cachedTokens = bundle;
      this.tokensLoadedForNs = ns;
      this.pendingTokenPersistence = entry;
      try {
        await this.writeSessionStorage(
          epoch,
          async () => {
            if (
              this.authEpoch !== epoch
              || this.pendingTokenPersistence !== entry
              || this.cachedTokens !== bundle
            ) {
              return;
            }
            await this.secrets.set(cloudSessionKeychainKey(bundle.serverUrl), JSON.stringify(bundle));
          },
          { allowWhileClosing: true },
        );
        if (this.pendingTokenPersistence === entry) {
          this.pendingTokenPersistence = null;
        }
      } catch {
        // Keep the rotated bundle live in memory so subsequent requests never replay the revoked token.
        // Keychain persistence will retry automatically on next token access, WS open, or host reconnect.
      }
      return;
    }
    await this.writeSessionStorage(epoch, async () => {
      this.assertAuthEpoch(epoch);
      await this.secrets.set(cloudSessionKeychainKey(bundle.serverUrl), JSON.stringify(bundle));
    });
    this.assertAuthEpoch(epoch);
    this.cachedTokens = bundle;
    this.tokensLoadedForNs = ns;
    this.pendingTokenPersistence = null;
  }

  private async clearTokensInKeychain(serverUrl: string, epoch: number): Promise<void> {
    await this.writeSessionStorage(
      epoch,
      async () => {
        this.assertSameAuthEpoch(epoch);
        await this.secrets.delete(cloudSessionKeychainKey(serverUrl)).catch(() => {});
      },
      { allowWhileClosing: true },
    );
    this.assertSameAuthEpoch(epoch);
    if (cloudServerNamespace(serverUrl) === this.tokensLoadedForNs) {
      this.cachedTokens = null;
      this.pendingTokenPersistence = null;
    }
  }

  async setServerUrl(rawUrl: string): Promise<KeylineCloudStatusSnapshot> {
    const nextUrl = normalizeCloudServerUrl(rawUrl);
    if (nextUrl === this.state.serverUrl) {
      return this.getStatusSnapshot();
    }
    const epoch = ++this.authEpoch;
    this.mediaSessionId = undefined;
    this.mediaCatalogCache = null;
    this.mediaCatalogInFlight = undefined;
    this.disconnectRealtime();
    this.state = {
      serverUrl: nextUrl,
      user: null,
      regionRouting: null,
    };
    this.devices = [];
    this.remotePendingApprovals.clear();
    this.oauthProviders = [];
    this.registrationPolicy = null;
    this.serverCompatibility = null;
    this.serverCapabilities = null;
    this.personalCloudEnabled = undefined;
    this.entitlementFreeRemoteAccess = false;
    this.upgradeRequired = null;
    this.sessionEndedReason = undefined;
    this.lastError = undefined;
    this.tokensLoadedForNs = null;
    this.cachedTokens = null;
    this.pendingTokenPersistence = null;
    this.savePersistedState();

    // If a session already exists in Keychain for the newly selected server, restore it seamlessly
    const restored = await this.loadTokensFromKeychain();
    if (restored) {
      try {
        const me = await this.authenticatedJson<{
          ok: boolean;
          user: KeylineCloudUser;
          regionRouting: KeylineCloudRegionRouting;
        }>("/v1/auth/me", { method: "GET" });
        this.assertAuthEpoch(epoch);
        this.state.user = normalizeCloudUser(me.user, nextUrl);
        this.state.regionRouting = me.regionRouting;
        this.mediaSessionId = randomUUID();
        this.savePersistedState();
        void this.refreshDevices().catch(() => {});
        void this.connectRealtime().catch(() => {});
      } catch {
        await this.clearTokensInKeychain(nextUrl, epoch);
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
      capabilities: this.deviceCapabilities(),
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
    const epoch = ++this.authEpoch;
    this.pendingTokenPersistence = null;
    this.mediaSessionId = undefined;
    this.mediaCatalogCache = null;
    this.mediaCatalogInFlight = undefined;
    if (this.state.user && this.state.user.id !== resp.user.id) this.disconnectRealtime();
    if (serverUrl !== this.state.serverUrl) this.serverCapabilities = null;
    this.personalCloudEnabled = undefined;
    this.state = {
      serverUrl,
      user: normalizeCloudUser(resp.user, serverUrl),
      regionRouting: resp.regionRouting,
    };
    this.sessionEndedReason = undefined;
    this.lastError = undefined;
    this.savePersistedState();

    await this.saveTokensToKeychain({
      accessToken: resp.tokens.accessToken,
      refreshToken: resp.tokens.refreshToken,
      expiresAt: resp.tokens.expiresAt,
      deviceId: resp.device.deviceId,
      userId: resp.user.id,
      serverUrl,
    }, epoch);
    this.assertAuthEpoch(epoch);
    this.mediaSessionId = randomUUID();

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
    const epoch = this.authEpoch;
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
    if (epoch === this.authEpoch) this.applyServerCompatibility(regionMeta);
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

  /**
   * Generate a short-lived one-time pairing code from a signed-in workstation so
   * a headless node or second device can join the account without email OTP or OAuth.
   */
  async createHandoffCode(): Promise<{ code: string; expiresInSeconds: number; expiresAt: number; serverUrl: string }> {
    await this.init();
    if (!this.isSignedIn()) {
      throw new Error("请先登录 Keyline 云账号，再生成无头配对口令。");
    }
    const res = await this.authenticatedJson<{
      ok: boolean;
      code: string;
      expiresInSeconds: number;
      expiresAt: number;
    }>("/v1/auth/handoff/create", { method: "POST", body: {} });
    return {
      code: res.code,
      expiresInSeconds: res.expiresInSeconds,
      expiresAt: res.expiresAt,
      serverUrl: this.state.serverUrl,
    };
  }

  /**
   * Redeem a one-time handoff code issued by another signed-in Keyline device.
   * Ideal for non-interactive headless servers and cloud sandboxes.
   */
  async redeemHandoffCode(params: {
    code: string;
    serverUrl?: string;
  }): Promise<KeylineCloudStatusSnapshot> {
    const cleanCode = params.code.trim();
    if (!cleanCode) {
      throw new Error("请提供有效的配对口令。");
    }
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
    }>(serverUrl, "/v1/auth/handoff/redeem", {
      method: "POST",
      body: {
        code: cleanCode,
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
    const epoch = this.authEpoch;
    const serverUrl = this.state.serverUrl;
    if (this.refreshInFlight?.epoch === epoch) return this.refreshInFlight.result;
    const result = (async () => {
      const current = await this.loadTokensFromKeychain();
      this.assertAuthEpoch(epoch);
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
        }>(serverUrl, "/v1/auth/refresh", {
          method: "POST",
          body: {
            refreshToken: current.refreshToken,
            deviceId: current.deviceId,
          },
          timeoutMs: this.refreshTimeoutMs,
        });
        this.assertSameAuthEpoch(epoch);
        if (res.user.id !== current.userId || res.device.deviceId !== current.deviceId) {
          throw new Error("Keyline 云端返回的登录信息与当前设备不符。");
        }
        const nextBundle: KeylineCloudTokenBundle = {
          accessToken: res.tokens.accessToken,
          refreshToken: res.tokens.refreshToken,
          expiresAt: res.tokens.expiresAt,
          deviceId: res.device.deviceId,
          userId: res.user.id,
          serverUrl,
        };
        await this.saveTokensToKeychain(nextBundle, epoch, { memoryFirst: true });
        this.assertAuthEpoch(epoch);
        this.state.user = normalizeCloudUser(res.user, serverUrl);
        this.state.regionRouting = res.regionRouting;
        delete this.state.sessionEndedReason;
        delete this.state.lastError;
        this.sessionEndedReason = undefined;
        this.lastError = undefined;
        this.savePersistedState();
        return nextBundle;
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (!this.closed && epoch === this.authEpoch && code && TERMINAL_REFRESH_ERROR_CODES.has(code)) {
          await this.handleLocalSessionInvalidated(err instanceof Error ? err.message : "会话已失效，请重新登录。");
        }
        throw err;
      }
    })();
    this.refreshInFlight = { epoch, result };

    try {
      return await result;
    } finally {
      if (this.refreshInFlight?.result === result) this.refreshInFlight = undefined;
    }
  }

  async getValidAccessToken(opts?: { forceRefresh?: boolean }): Promise<string> {
    let tokens = await this.loadTokensFromKeychain();
    if (!tokens) {
      throw new Error("请先登录 Keyline 官方云账号。");
    }
    if (
      this.pendingTokenPersistence
      && this.pendingTokenPersistence.epoch === this.authEpoch
      && this.cachedTokens === this.pendingTokenPersistence.bundle
    ) {
      void this.flushPendingTokenPersistence().catch(() => {});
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

  async requestAi(
    accountId: string,
    signal: AbortSignal,
    body?: string,
  ): Promise<Response> {
    return this.requestAiAccount(accountId, signal, "ai.chat.v1", body === undefined ? {
      path: "/v1/ai/status", headers: { "x-keyline-ai-period-days": "7" },
    } : {
      path: "/v1/ai/chat/completions", body,
      headers: { "content-type": "application/json", accept: "text/event-stream", "idempotency-key": randomUUID() },
    });
  }

  hasMediaCapability(capability: string): boolean {
    return Boolean(this.mediaSessionId && this.serverCapabilities?.has(capability));
  }

  getMediaAccountId(): string | undefined {
    if (!this.mediaSessionId || !(
      this.serverCapabilities?.has(KEYLINE_MEDIA_CAPABILITY)
      || this.serverCapabilities?.has(KEYLINE_MEDIA_CATALOG_CAPABILITY)
      || this.serverCapabilities?.has(KEYLINE_MEDIA_VIDEO_CAPABILITY)
      || this.serverCapabilities?.has(KEYLINE_MEDIA_AUDIO_CAPABILITY)
    )) return undefined;
    const account = this.getAiAccountId();
    return account && `${account}.${this.mediaSessionId}`;
  }

  async getMediaCatalogSnapshot(opts?: { force?: boolean }): Promise<MediaCatalogSnapshot> {
    await this.init();
    if (!this.isSignedIn()) return emptyMediaCatalogSnapshot();
    if (!this.serverCapabilities) {
      await this.fetchServerMeta().catch(() => {});
    }
    const accountId = this.getMediaAccountId();
    if (!accountId) return emptyMediaCatalogSnapshot();
    const now = Date.now();
    if (
      !opts?.force
      && this.mediaCatalogCache
      && this.mediaCatalogCache.accountId === accountId
      && now - this.mediaCatalogCache.fetchedAt < 60_000
    ) {
      return this.mediaCatalogCache.snapshot;
    }
    if (!opts?.force && this.mediaCatalogInFlight) {
      return this.mediaCatalogInFlight;
    }
    const pending = (async (): Promise<MediaCatalogSnapshot> => {
      try {
        const res = await this.requestMedia(accountId, AbortSignal.timeout(8_000), { kind: "status" });
        const raw = res.ok ? await res.json().catch(() => null) : null;
        const snapshot = parseMediaCatalogSnapshot(raw);
        if (accountId === this.getMediaAccountId()) {
          this.mediaCatalogCache = { accountId, snapshot, fetchedAt: Date.now() };
        }
        return snapshot;
      } catch {
        return this.mediaCatalogCache?.accountId === accountId
          ? this.mediaCatalogCache.snapshot
          : emptyMediaCatalogSnapshot();
      }
    })();
    this.mediaCatalogInFlight = pending;
    try {
      return await pending;
    } finally {
      if (this.mediaCatalogInFlight === pending) this.mediaCatalogInFlight = undefined;
    }
  }

  private resolveImageCapability(): string {
    return this.serverCapabilities?.has(KEYLINE_MEDIA_CATALOG_CAPABILITY)
      ? KEYLINE_MEDIA_CATALOG_CAPABILITY
      : KEYLINE_MEDIA_CAPABILITY;
  }

  async requestMedia(accountId: string, signal: AbortSignal, request: MediaRequest): Promise<Response> {
    if (accountId !== this.getMediaAccountId()) {
      throw new Error("Keyline 登录已变更或云端媒体服务不可用，请重新发起任务。");
    }
    switch (request.kind) {
      case "status": {
        const cap = this.serverCapabilities?.has(KEYLINE_MEDIA_CATALOG_CAPABILITY)
          ? KEYLINE_MEDIA_CATALOG_CAPABILITY
          : this.serverCapabilities?.has(KEYLINE_MEDIA_CAPABILITY)
            ? KEYLINE_MEDIA_CAPABILITY
            : this.serverCapabilities?.has(KEYLINE_MEDIA_VIDEO_CAPABILITY)
              ? KEYLINE_MEDIA_VIDEO_CAPABILITY
              : KEYLINE_MEDIA_AUDIO_CAPABILITY;
        return this.requestAiAccount(accountId, signal, cap, { path: "/v1/media/status" });
      }
      case "generate":
        return this.requestAiAccount(accountId, signal, this.resolveImageCapability(), {
          path: "/v1/media/images", body: request.body,
          headers: {
            "content-type": "application/json", "idempotency-key": request.key,
            ...(request.source ? { "x-keyline-media-source": request.source } : {}),
          },
        });
      case "result":
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(request.id)) throw new Error("媒体服务返回的任务编号无效。");
        return this.requestAiAccount(accountId, signal, this.resolveImageCapability(), {
          path: `/v1/media/images/${request.id}`,
        });
      case "video_create":
        return this.requestAiAccount(accountId, signal, KEYLINE_MEDIA_VIDEO_CAPABILITY, {
          path: "/v1/media/videos", body: request.body,
          headers: {
            "content-type": "application/json", "idempotency-key": request.key,
            ...(request.source ? { "x-keyline-media-source": request.source } : {}),
          },
        });
      case "video_status":
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(request.id)) throw new Error("媒体服务返回的任务编号无效。");
        return this.requestAiAccount(accountId, signal, KEYLINE_MEDIA_VIDEO_CAPABILITY, {
          path: `/v1/media/videos/${request.id}`,
        });
      case "video_content":
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(request.id)) throw new Error("媒体服务返回的任务编号无效。");
        return this.requestAiAccount(accountId, signal, KEYLINE_MEDIA_VIDEO_CAPABILITY, {
          path: `/v1/media/videos/${request.id}/content`,
        });
      case "music_create":
        return this.requestAiAccount(accountId, signal, KEYLINE_MEDIA_AUDIO_CAPABILITY, {
          path: "/v1/media/music", body: request.body,
          headers: {
            "content-type": "application/json", "idempotency-key": request.key,
            ...(request.source ? { "x-keyline-media-source": request.source } : {}),
          },
        });
      case "music_status":
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(request.id)) throw new Error("媒体服务返回的任务编号无效。");
        return this.requestAiAccount(accountId, signal, KEYLINE_MEDIA_AUDIO_CAPABILITY, {
          path: `/v1/media/music/${request.id}`,
        });
      case "music_content":
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(request.id)) throw new Error("媒体服务返回的任务编号无效。");
        return this.requestAiAccount(accountId, signal, KEYLINE_MEDIA_AUDIO_CAPABILITY, {
          path: `/v1/media/music/${request.id}/content`,
        });
      case "speech_create":
        return this.requestAiAccount(accountId, signal, KEYLINE_MEDIA_AUDIO_CAPABILITY, {
          path: "/v1/media/speech", body: request.body,
          headers: {
            "content-type": "application/json", "idempotency-key": request.key,
            ...(request.source ? { "x-keyline-media-source": request.source } : {}),
          },
        });
      case "speech_content":
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(request.id)) throw new Error("媒体服务返回的任务编号无效。");
        return this.requestAiAccount(accountId, signal, KEYLINE_MEDIA_AUDIO_CAPABILITY, {
          path: `/v1/media/speech/${request.id}/content`,
        });
    }
  }

  async transcribeAudio(
    req: { audioBase64: string; contentType: string; durationSec?: number; language?: string },
    signal?: AbortSignal,
  ): Promise<{ text: string; model?: string; durationSec?: number }> {
    await this.init();
    if (!this.isSignedIn()) {
      throw new Error("请先登录 Keyline 账号以使用云端语音转写。");
    }
    const base = this.state.serverUrl;
    const { protocol, hostname } = new URL(base);
    if (protocol !== "https:" && !(protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname))) {
      throw new Error("Keyline 云端语音转写只能通过 HTTPS 或本机云服务连接。");
    }
    const send = async (forceRefresh: boolean) => {
      const token = await this.getValidAccessToken({ forceRefresh });
      const timeoutSignal = AbortSignal.timeout(65_000);
      const effectiveSignal = signal
        ? AbortSignal.any([signal, timeoutSignal])
        : timeoutSignal;
      return this.fetchImpl(`${base}/v1/media/transcriptions`, {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "idempotency-key": crypto.randomUUID(),
          "x-keyline-media-source": "desktop",
        },
        body: JSON.stringify(req),
        signal: effectiveSignal,
      });
    };
    let response = await send(false);
    if (response.status === 401) {
      response = await send(true);
    }
    const payload = await response.json().catch(() => ({})) as {
      text?: unknown;
      model?: unknown;
      durationSec?: unknown;
      message?: unknown;
      error?: unknown;
      code?: unknown;
    };
    if (!response.ok) {
      const code = typeof payload.code === "string" ? payload.code : "";
      if (response.status === 503 || code === "media_unavailable") {
        throw new Error("云端语音识别尚未启用，请先在服务端配置转写模型。");
      }
      if (response.status === 402 || code === "insufficient_ai_balance") {
        throw new Error("AI 余额不足，无法完成语音转写。");
      }
      if (response.status === 429 || code === "media_busy") {
        throw new Error("语音识别服务正忙，请稍后重试。");
      }
      const msg = typeof payload.message === "string" && payload.message.trim()
        ? payload.message.trim()
        : typeof payload.error === "string" && payload.error.trim()
          ? payload.error.trim()
          : `语音转写失败（HTTP ${response.status}）`;
      throw new Error(msg);
    }
    return {
      text: typeof payload.text === "string" ? payload.text : "",
      ...(typeof payload.model === "string" ? { model: payload.model } : {}),
      ...(typeof payload.durationSec === "number" ? { durationSec: payload.durationSec } : {}),
    };
  }

  /** All callers choose fixed Cloud routes and host-owned headers. */
  private async requestAiAccount(accountId: string, signal: AbortSignal, capability: string,
    request: { path: string; body?: string; headers?: Record<string, string> }): Promise<Response> {
    const base = this.state.serverUrl;
    const { protocol, hostname } = new URL(base);
    if (protocol !== "https:" && !(protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname))) {
      throw new Error("Keyline AI 只能通过 HTTPS 或本机云服务连接。");
    }
    const checkSession = () => {
      signal.throwIfAborted();
      const current = KEYLINE_MEDIA_CAPABILITIES.has(capability) ? this.getMediaAccountId() : this.getAiAccountId();
      if (!accountId || accountId !== current) throw new Error("Keyline 登录已变更，请重新发起任务。");
      this.assertCapability(capability, "Keyline AI");
    };
    checkSession();
    const send = async (refresh: boolean) => {
      checkSession();
      const token = await this.getValidAccessToken({ forceRefresh: refresh });
      checkSession();
      const response = await this.fetchImpl(base + request.path, {
        method: request.body === undefined ? "GET" : "POST",
        redirect: "error",
        headers: this.getClientHeaders({
          authorization: `Bearer ${token}`,
          ...request.headers,
        }),
        signal,
        body: request.body,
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
    if (this.personalCloudEnabled === false && !this.supportsFreeRemoteAccess()) throw new Error("请先开通个人云服务。");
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
    const targetDevice = this.devices.find((d) => d.deviceId === targetDeviceId);
    const allowHeadlessAdmin = Boolean(
      targetDevice?.capabilities?.hostMode === "headless"
      && targetDevice?.capabilities?.remoteAdminEnabled === true,
    );
    const payload = remoteWorkspaceArgs(method, input.args, { allowHeadlessAdmin });
    const needsPersonalCloud = isPersonalCloudWorkspaceRpc(method, payload);
    if (needsPersonalCloud && this.personalCloudEnabled === false) {
      const err = new Error(personalCloudFileTransferMessage()) as Error & { statusCode?: number; code?: string };
      err.statusCode = 403;
      err.code = "CLOUD_SERVICE_REQUIRED";
      throw err;
    }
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
    const allowDirect = this.peers.isDirect(targetDeviceId)
      && (!needsPersonalCloud || this.personalCloudEnabled === true || !this.serverCapabilities?.has("personal_cloud.v1"));
    // Keep large attachments inline only on the data channel. A confirmed
    // fallback materializes the original cloud upload immediately before HTTP.
    if (payload.attachments !== undefined && allowDirect) {
      payload.attachments = await remoteWorkspaceAttachments(payload.attachments);
      ensureTarget();
    }
    const result = await ((allowDirect ? this.peers.request(targetDeviceId, method, payload, relay) : undefined) ?? relay(method, payload));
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
    if (result.state === "ready") {
      if (result.summary.cloud.freeRemoteAccess === true) this.entitlementFreeRemoteAccess = true;
      this.setPersonalCloudAccess(result.summary.cloud.enabled);
    }
    return result;
  }

  async authenticatedJson<T>(
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
    ensureCurrent?: () => void,
  ): Promise<T> {
    const requestEpoch = this.authEpoch;
    const serverUrl = this.state.serverUrl;
    const assertCurrent = () => {
      this.assertAuthEpoch(requestEpoch);
      ensureCurrent?.();
    };
    const nudgePendingReconnect = () => {
      if (!this.closed && requestEpoch === this.authEpoch && this.state.user && this.wsReconnectTimer && !this.ws) {
        void this.connectRealtime({ resetBackoff: true }).catch(() => {});
      }
    };
    let accessToken = await this.getValidAccessToken();
    assertCurrent();
    try {
      const result = await this.rawJson<T>(serverUrl, path, {
        ...init,
        headers: {
          ...(init.headers ?? {}),
          authorization: `Bearer ${accessToken}`,
        },
      });
      assertCurrent();
      nudgePendingReconnect();
      return result;
    } catch (err) {
      assertCurrent();
      const status = (err as { statusCode?: number })?.statusCode;
      const code = (err as { code?: string })?.code;
      if (status === 401 && code !== "DEVICE_REVOKED") {
        const refreshed = await this.refreshTokens();
        assertCurrent();
        accessToken = refreshed.accessToken;
        const result = await this.rawJson<T>(serverUrl, path, {
          ...init,
          headers: {
            ...(init.headers ?? {}),
            authorization: `Bearer ${accessToken}`,
          },
        });
        assertCurrent();
        nudgePendingReconnect();
        return result;
      }
      if (code === "DEVICE_REVOKED" && !this.closed && requestEpoch === this.authEpoch) {
        await this.handleLocalSessionInvalidated(err instanceof Error ? err.message : "该设备已被踢出下线。");
      }
      throw err;
    }
  }

  private async handleLocalSessionInvalidated(reason: string): Promise<void> {
    const epoch = ++this.authEpoch;
    const serverUrl = this.state.serverUrl;
    this.mediaSessionId = undefined;
    this.mediaCatalogCache = null;
    this.mediaCatalogInFlight = undefined;
    // Clear in-memory tokens and user synchronously before async Keychain deletion
    // so concurrent callers never fire a second stale refresh request.
    this.cachedTokens = null;
    this.tokensLoadedForNs = cloudServerNamespace(serverUrl);
    this.pendingTokenPersistence = null;
    this.state.user = null;
    this.state.sessionEndedReason = reason;
    this.state.lastError = reason;
    this.personalCloudEnabled = undefined;
    this.devices = [];
    this.remotePendingApprovals.clear();
    this.sessionEndedReason = reason;
    this.lastError = reason;
    this.savePersistedState();
    this.disconnectRealtime();
    this.callbacks.onDeviceKicked?.(reason);
    this.emitState();
    try {
      await this.clearTokensInKeychain(serverUrl, epoch);
    } catch {
      // Local state is already invalidated; ignore transient Keychain delete errors.
    }
  }

  async logout(): Promise<KeylineCloudStatusSnapshot> {
    const serverUrl = this.state.serverUrl;
    const ns = cloudServerNamespace(serverUrl);
    let capturedTokens: KeylineCloudTokenBundle | null = this.cachedTokens;
    // Synchronously bump authEpoch and detach all in-memory credentials & user state
    // so no in-flight or newly started refresh can resurrect the session during remote logout.
    const epoch = ++this.authEpoch;
    this.mediaSessionId = undefined;
    this.mediaCatalogCache = null;
    this.mediaCatalogInFlight = undefined;
    this.cachedTokens = null;
    this.tokensLoadedForNs = ns;
    this.pendingTokenPersistence = null;
    this.state.user = null;
    this.devices = [];
    this.remotePendingApprovals.clear();
    this.oauthProviders = [];
    this.registrationPolicy = null;
    this.serverCompatibility = null;
    this.serverCapabilities = null;
    this.personalCloudEnabled = undefined;
    this.entitlementFreeRemoteAccess = false;
    this.upgradeRequired = null;
    this.sessionEndedReason = undefined;
    this.lastError = undefined;
    delete this.state.sessionEndedReason;
    delete this.state.lastError;
    this.savePersistedState();
    this.disconnectRealtime();
    this.emitState();

    // Delete Keychain inside the serialized queue guarded by `epoch` BEFORE remote logout
    // so a subsequent sign-in (`epoch + 1`) can never have its credentials deleted by a slow logout.
    try {
      await this.writeSessionStorage(
        epoch,
        async () => {
          this.assertSameAuthEpoch(epoch);
          const key = cloudSessionKeychainKey(serverUrl);
          if (!capturedTokens) {
            const raw = await this.secrets.get(key).catch(() => null);
            if (raw) {
              try {
                const parsed = JSON.parse(raw) as KeylineCloudTokenBundle;
                if (parsed?.accessToken && parsed?.refreshToken) {
                  capturedTokens = parsed;
                }
              } catch { /* ignore */ }
            }
          }
          this.assertSameAuthEpoch(epoch);
          await this.secrets.delete(key).catch(() => {});
        },
        { allowWhileClosing: true },
      );
    } catch {
      // Epoch changed (e.g. a new sign-in already started); do not touch the newer session.
    }

    if (capturedTokens) {
      await this.rawJson(serverUrl, "/v1/auth/logout", {
        method: "POST",
        headers: { authorization: `Bearer ${capturedTokens.accessToken}` },
        body: { refreshToken: capturedTokens.refreshToken },
      }).catch(() => {});
    }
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

  async refreshProfile(): Promise<KeylineCloudUser | null> {
    const userId = this.state.user?.id;
    const serverUrl = this.state.serverUrl;
    if (!userId || this.closed) return null;
    try {
      const me = await this.authenticatedJson<{
        ok: boolean;
        user: KeylineCloudUser;
        regionRouting?: KeylineCloudRegionRouting;
      }>("/v1/auth/me", { method: "GET" });
      if (this.closed || this.state.user?.id !== userId || this.state.serverUrl !== serverUrl) {
        return this.state.user;
      }
      if (me?.ok && me.user) {
        this.state.user = normalizeCloudUser(me.user, serverUrl);
        if (me.regionRouting) this.state.regionRouting = me.regionRouting;
        this.savePersistedState();
        this.emitState();
      }
      return this.state.user;
    } catch {
      return this.state.user;
    }
  }

  async updateUserProfile(params: {
    displayName?: string;
    avatar?: { dataBase64: string } | null;
  }): Promise<KeylineCloudUser> {
    const userId = this.state.user?.id;
    const serverUrl = this.state.serverUrl;
    const ensureAccount = () => {
      if (!userId || this.state.user?.id !== userId || this.state.serverUrl !== serverUrl || this.closed) {
        throw new Error("账号已切换，请重试。");
      }
    };
    ensureAccount();

    const payload: { displayName?: string; avatar?: { dataBase64: string } | null } = {};
    if (params.displayName !== undefined) {
      const cleanName = params.displayName.trim();
      if (!cleanName || cleanName.length > 64) {
        throw new Error("昵称不能为空且不能超过 64 个字符。");
      }
      payload.displayName = cleanName;
    }
    if (params.avatar !== undefined) {
      payload.avatar = params.avatar;
    }

    if (!this.serverCapabilities?.has("user_profile.v1")) {
      await this.fetchServerMeta();
      ensureAccount();
      if (!this.serverCapabilities?.has("user_profile.v1")) {
        throw new Error("当前云端尚不支持自定义昵称与头像。");
      }
    }

    const res = await this.authenticatedJson<{
      ok: boolean;
      user: KeylineCloudUser;
      regionRouting?: KeylineCloudRegionRouting;
    }>("/v1/auth/me", { method: "PATCH", body: payload });
    ensureAccount();
    if (!res?.ok || !res.user) {
      throw new Error("个人资料未保存，请重试。");
    }
    const normalized = normalizeCloudUser(res.user, serverUrl);
    this.state.user = normalized;
    if (res.regionRouting) this.state.regionRouting = res.regionRouting;
    this.savePersistedState();
    this.emitState();
    return normalized;
  }

  async kickDevice(targetDeviceId: string): Promise<KeylineCloudDevice[]> {
    const requestEpoch = this.authEpoch;
    await this.authenticatedJson<{ ok: boolean; kicked: boolean }>(
      `/v1/devices/${encodeURIComponent(targetDeviceId)}`,
      { method: "DELETE" },
    );
    const identity = getOrCreateSyncDeviceIdentity(this.store);
    if (targetDeviceId === identity.deviceId) {
      if (!this.closed && this.authEpoch === requestEpoch) {
        await this.handleLocalSessionInvalidated("当前设备已被主动下线。");
      }
      return [];
    }
    return this.refreshDevices();
  }

  consumeStagedAttachment(stagedAttachmentId: string): ConsumedStagedAttachment {
    return this.stagedUploads.consume(stagedAttachmentId);
  }

  /**
   * Zero-retention KLU1 chunked relay upload: streams <= 512 KiB chunks through
   * Cloud directly into the online target desktop's local temporary staging directory.
   */
  async uploadRelayAttachment(params: {
    targetDeviceId: string;
    filename: string;
    mimeType: string;
    data: Buffer;
  }, ensureCurrent?: () => void): Promise<CloudAttachmentRef> {
    if (!this.canUsePersonalCloud()) {
      const err = new Error(personalCloudFileTransferMessage()) as Error & { statusCode?: number; code?: string };
      err.statusCode = 403;
      err.code = "CLOUD_SERVICE_REQUIRED";
      throw err;
    }
    const sha256 = sha256Hex(params.data);
    const total = params.data.byteLength;
    if (total < 1) throw new Error("不支持发送空附件。");
    const uploadId = randomUUID();
    const chunkSize = 512 * 1024;
    const base = normalizeCloudServerUrl(this.state.serverUrl);
    const url = `${base}/v1/workspace/attachment-chunk`;
    let stagedAttachmentId = "";

    for (let offset = 0; offset < total; offset += chunkSize) {
      ensureCurrent?.();
      const slice = params.data.subarray(offset, Math.min(total, offset + chunkSize));
      const sendChunk = async (forceRefresh = false) => {
        const token = await this.getValidAccessToken({ forceRefresh });
        ensureCurrent?.();
        return this.fetchImpl(url, {
          method: "POST",
          headers: buildCloudClientHeaders({
            authorization: `Bearer ${token}`,
            "content-type": "application/octet-stream",
            "x-keyline-target-device": params.targetDeviceId,
            "x-keyline-upload-id": uploadId,
            "x-keyline-offset": String(offset),
            "x-keyline-total": String(total),
            "x-keyline-filename": encodeURIComponent(params.filename || "attachment.bin"),
            "x-keyline-mime": params.mimeType || "application/octet-stream",
          }),
          body: new Uint8Array(slice),
        });
      };

      let res = await sendChunk(false);
      if (res.status === 401) {
        res = await sendChunk(true);
      }
      const text = await res.text();
      let json: Record<string, unknown> = {};
      try { json = text ? (JSON.parse(text) as Record<string, unknown>) : {}; } catch { /* ignore */ }
      if (!res.ok) {
        const msg = typeof json.message === "string" && json.message
          ? json.message
          : `附件流式转发失败（HTTP ${res.status}）。`;
        const err = new Error(msg) as Error & { statusCode?: number; code?: string };
        err.statusCode = res.status;
        err.code = typeof json.code === "string" ? json.code : undefined;
        throw err;
      }
      if (typeof json.stagedAttachmentId === "string" && json.stagedAttachmentId) {
        stagedAttachmentId = json.stagedAttachmentId;
      }
    }

    if (!stagedAttachmentId) {
      throw new Error("附件流式转发未返回暂存凭证，请重试。");
    }

    return {
      stagedAttachmentId,
      filename: params.filename,
      mimeType: params.mimeType,
      sizeBytes: total,
      sha256,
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
    const wsAuthEpoch = this.authEpoch;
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
          if (!this.closed && wsAuthEpoch === this.authEpoch) {
            void this.handleLocalSessionInvalidated("该设备已被踢出下线。");
          }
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
        this.sessionEndedReason = undefined;
        this.lastError = undefined;
        if (this.state.sessionEndedReason || this.state.lastError) {
          delete this.state.sessionEndedReason;
          delete this.state.lastError;
          this.savePersistedState();
        }
        if (
          this.pendingTokenPersistence
          && this.pendingTokenPersistence.epoch === this.authEpoch
          && this.cachedTokens === this.pendingTokenPersistence.bundle
        ) {
          void this.flushPendingTokenPersistence().catch(() => {});
        }
        this.startWsHeartbeat();
        this.sendWsFrame({
          type: "presence:heartbeat",
          capabilities: this.deviceCapabilities(),
        });
        this.emitState();
      });

      socket.addEventListener("message", (event) => {
        if (this.ws !== socket || settled) return;
        this.wsLastActivityAt = Date.now();
        const data = (event as MessageEvent).data;
        if (typeof data === "string") {
          void this.handleWsMessage(data);
          return;
        }
        if (Buffer.isBuffer(data)) {
          this.handleWsBinaryMessage(data);
        } else if (data instanceof ArrayBuffer) {
          this.handleWsBinaryMessage(Buffer.from(data));
        } else if (ArrayBuffer.isView(data)) {
          this.handleWsBinaryMessage(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
        } else if (typeof Blob !== "undefined" && data instanceof Blob) {
          void data.arrayBuffer().then((ab) => {
            if (this.ws === socket && !settled) this.handleWsBinaryMessage(Buffer.from(ab));
          }).catch(() => {});
        }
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
    let lastHeartbeatTickAt = Date.now();
    this.wsHeartbeatTimer = setInterval(() => {
      const now = Date.now();
      const clockJumpMs = now - lastHeartbeatTickAt;
      lastHeartbeatTickAt = now;
      if (!this.ws || this.ws.readyState !== 1) return;
      const idleMs = now - this.wsLastActivityAt;
      // Detect MicroVM / container pause-resume or OS sleep-wake clock jump: reset backoff and reconnect immediately.
      const resumedFromSleep = clockJumpMs > this.wsHeartbeatIntervalMs + 5_000;
      if ((this.wsLastActivityAt > 0 && idleMs > this.wsPongTimeoutMs) || resumedFromSleep) {
        // Half-open / zombie socket (e.g. server SIGKILL, proxy drop, MicroVM pause-resume): force close & reconnect
        const stale = this.ws;
        this.ws = null;
        this.stopWsHeartbeat();
        this.resetRpcTunnelState();
        try {
          stale.close(4000, resumedFromSleep ? "Sleep wake reconnect" : "Heartbeat timeout");
        } catch {
          // ignore
        }
        if (!this.closed && this.state.user) {
          if (resumedFromSleep) {
            void this.connectRealtime({ resetBackoff: true }).catch(() => {});
          } else {
            this.scheduleWsReconnect();
          }
        }
        return;
      }
      const sent = this.sendWsFrame({
        type: "presence:heartbeat",
        capabilities: this.deviceCapabilities(),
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
    if (this.personalCloudEnabled === false && !this.supportsFreeRemoteAccess() && /^(rpc|approval):/.test(String(frame.type))) return false;
    if (!this.ws || this.ws.readyState !== 1) return false;
    try {
      this.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private handleWsBinaryMessage(buf: Buffer): void {
    if (this.closed || !isCloudUploadFrame(buf)) return;
    const frame = parseCloudUploadFrame(buf);
    if (!frame) return;
    if (this.personalCloudEnabled === false) {
      this.sendRpcResponse(frame.reqId, {
        ok: false,
        code: "CLOUD_SERVICE_REQUIRED",
        error: personalCloudFileTransferMessage(),
      });
      return;
    }
    try {
      const receipt = this.stagedUploads.acceptChunk(frame);
      this.sendRpcResponse(frame.reqId, { ok: true, result: receipt });
    } catch (err) {
      this.sendRpcResponse(frame.reqId, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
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
    if (type === "welcome") this.applyServerCompatibility(msg);
    if (type === "pong" || type === "welcome") this.setPersonalCloudAccess(msg.personalCloudEnabled);
    if (msg.code === "CLOUD_SERVICE_REQUIRED") this.setPersonalCloudAccess(false);
    if (type === "workspace:peer") {
      this.peers.handleSignal(msg);
      return;
    }
    if (type === "pong") {
      return;
    }
    if (type === "rpc:response") {
      const reqId = typeof msg.reqId === "string" ? msg.reqId : "";
      const pending = reqId ? this.pendingPeerRpcs.get(reqId) : undefined;
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingPeerRpcs.delete(reqId);
        if (msg.ok === true) {
          pending.resolve(msg.result);
        } else {
          const err = new Error(typeof msg.error === "string" && msg.error ? msg.error : "对端协同执行失败。") as Error & { code?: string };
          if (typeof msg.code === "string" && msg.code) err.code = msg.code;
          pending.reject(err);
        }
      }
      return;
    }
    if (type === "rpc:chunk" && msg.kind === "rpc:response" && typeof msg.reqId === "string") {
      const pending = this.pendingPeerRpcs.get(msg.reqId);
      if (pending) {
        const chunkIndex = Number(msg.chunkIndex);
        const totalChunks = Number(msg.totalChunks);
        const data = typeof msg.data === "string" ? msg.data : "";
        if (Number.isInteger(chunkIndex) && Number.isInteger(totalChunks) && totalChunks >= 1 && totalChunks <= 400 && chunkIndex >= 0 && chunkIndex < totalChunks) {
          if (!pending.chunkParts) {
            pending.chunkParts = new Array<string>(totalChunks);
            pending.chunkTotal = totalChunks;
            pending.chunkReceived = 0;
          }
          if (pending.chunkParts[chunkIndex] === undefined) {
            pending.chunkParts[chunkIndex] = data;
            pending.chunkReceived = (pending.chunkReceived ?? 0) + 1;
          }
          if ((pending.chunkReceived ?? 0) >= (pending.chunkTotal ?? totalChunks)) {
            clearTimeout(pending.timer);
            this.pendingPeerRpcs.delete(msg.reqId);
            try {
              const parsed = JSON.parse(pending.chunkParts.join("")) as { ok?: boolean; result?: unknown; error?: string; code?: string };
              if (parsed.ok) pending.resolve(parsed.result);
              else {
                const err = new Error(parsed.error || "对端协同执行失败。") as Error & { code?: string };
                if (parsed.code) err.code = parsed.code;
                pending.reject(err);
              }
            } catch (err) {
              pending.reject(new Error(`分片协同响应解析失败：${err instanceof Error ? err.message : String(err)}`));
            }
          }
        }
        return;
      }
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
      this.peers.configure(msg);
      if (Array.isArray(msg.devices)) {
        this.devices = (msg.devices as KeylineCloudDevice[]).map((d) => ({
          ...d,
          isCurrentDevice: d.deviceId === identity.deviceId,
        }));
      }
      this.emitState();
      this.callbacks.onDevicesUpdated?.(this.devices);
      if (this.remoteWatch) this.sendWsFrame({ type: "rpc:subscribe", targetDeviceId: this.remoteWatch.targetDeviceId });
      return;
    }

    if (type === "presence:update") {
      if (Array.isArray(msg.devices)) {
        this.devices = (msg.devices as KeylineCloudDevice[]).map((d) => ({
          ...d,
          isCurrentDevice: d.deviceId === identity.deviceId,
        }));
        this.emitState();
        this.callbacks.onDevicesUpdated?.(this.devices);
      }
      return;
    }

    // Already queued frames may arrive after an entitlement change. Keep device
    // management and revocations working on the same socket.
    if (this.personalCloudEnabled === false && type === "plugin_webhook:event") return;
    if (this.personalCloudEnabled === false && !this.supportsFreeRemoteAccess() &&
        /^(approval:request|rpc:request)$/.test(type)) return;

    if (type === "plugin_webhook:event") {
      const subscriptionId = typeof msg.subscriptionId === "string" ? msg.subscriptionId.trim() : "";
      const eventId = typeof msg.eventId === "string" ? msg.eventId.trim() : "";
      const resourceId = typeof msg.resourceId === "string" ? msg.resourceId.trim() : "";
      const provider = typeof msg.provider === "string" ? msg.provider.trim() : "";
      const receivedAt = Number(msg.receivedAt) || Date.now();
      if (subscriptionId && eventId && resourceId) {
        void Promise.resolve(this.callbacks.onPluginWebhookEvent?.({
          subscriptionId,
          provider,
          eventId,
          resourceId,
          receivedAt,
        })).catch(() => {});
      }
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
      const needsPersonalCloud = isPersonalCloudWorkspaceRpc(method, args);
      if (this.personalCloudEnabled === false && needsPersonalCloud) {
        this.sendRpcResponse(reqId, {
          ok: false,
          code: "CLOUD_SERVICE_REQUIRED",
          error: personalCloudFileTransferMessage(),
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
          if (sourceSocket !== this.ws || (this.personalCloudEnabled === false && (!this.supportsFreeRemoteAccess() || needsPersonalCloud))) return;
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
          const code = err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
            ? (err as { code: string }).code
            : undefined;
          this.sendRpcResponse(reqId, {
            ok: false,
            ...(code ? { code } : {}),
            error: err instanceof Error ? err.message : String(err),
          });
        },
      );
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
    for (const [reqId, pending] of this.pendingPeerRpcs.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("与云端实时连接已断开，跨设备协同调用已中止。"));
      this.pendingPeerRpcs.delete(reqId);
    }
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
    if (totalChunks > 400) {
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

  // Outbound relay helpers (stateless approvals only)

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

  close(): void {
    this.closed = true;
    this.disconnectRealtime();
    this.stagedUploads.dispose();
  }
}

export type { AgentProfile };
