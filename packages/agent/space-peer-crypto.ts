import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from "node:crypto";

export const SPACE_PEER_SIGNATURE_VERSION = 1;
export const SPACE_PEER_MAX_CLOCK_SKEW_MS = 60_000;
export const SPACE_PEER_NONCE_TTL_MS = 120_000;
export const SPACE_PEER_TRUSTED_PUBKEYS_SETTING_KEY = "space_peer_trusted_pubkeys_v1";

export interface SpacePeerSignatureEnvelope {
  v: 1;
  reqId: string;
  callerDeviceId: string;
  targetDeviceId: string;
  spaceKey: string;
  method: string;
  argsSha256: string;
  timestamp: number;
  nonce: string;
  signature: string;
}

export interface SignedSpacePeerRpcArgs {
  envelope: SpacePeerSignatureEnvelope;
  payload: Record<string, unknown>;
}

export interface TrustedPeerKeyEntry {
  publicKey: string;
  fingerprint: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

export type TrustedPeerKeyMap = Record<string, TrustedPeerKeyEntry>;

export function canonicalJsonString(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "number") {
    return Number.isFinite(value as number) || typeof value === "boolean" ? JSON.stringify(value) : "null";
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonString(item === undefined ? null : item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonString(v)}`).join(",")}}`;
  }
  return "null";
}

export function sha256CanonicalPayload(payload: unknown): string {
  return createHash("sha256").update(canonicalJsonString(payload), "utf8").digest("hex");
}

export function computePublicKeyFingerprint(publicKey: string): string {
  return createHash("sha256").update(publicKey.trim(), "utf8").digest("hex").slice(0, 16);
}

export function parseEd25519PublicKey(rawPublicKey: string) {
  const trimmed = rawPublicKey.trim();
  const base64 = trimmed.startsWith("ed25519:") ? trimmed.slice("ed25519:".length).trim() : trimmed;
  if (!base64) throw new Error("设备公钥格式无效。");
  const der = Buffer.from(base64, "base64");
  return createPublicKey({ key: der, format: "der", type: "spki" });
}

export function parseEd25519PrivateKey(rawPrivateKeyBase64: string) {
  const trimmed = rawPrivateKeyBase64.trim();
  const base64 = trimmed.startsWith("ed25519:") ? trimmed.slice("ed25519:".length).trim() : trimmed;
  if (!base64) throw new Error("设备私钥格式无效。");
  const der = Buffer.from(base64, "base64");
  return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
}

export function buildSpacePeerSigningInput(fields: Omit<SpacePeerSignatureEnvelope, "signature">): Buffer {
  const canonical = [
    `v=${fields.v}`,
    `reqId=${fields.reqId}`,
    `caller=${fields.callerDeviceId}`,
    `target=${fields.targetDeviceId}`,
    `space=${fields.spaceKey}`,
    `method=${fields.method}`,
    `sha256=${fields.argsSha256}`,
    `ts=${fields.timestamp}`,
    `nonce=${fields.nonce}`,
  ].join("\n");
  return Buffer.from(canonical, "utf8");
}

export function signSpacePeerRequest(params: {
  reqId: string;
  callerDeviceId: string;
  targetDeviceId: string;
  spaceKey: string;
  method: string;
  payload: Record<string, unknown>;
  privateKeyDerBase64: string;
  timestamp?: number;
  nonce?: string;
}): SignedSpacePeerRpcArgs {
  const timestamp = params.timestamp ?? Date.now();
  const nonce = params.nonce ?? randomBytes(16).toString("hex");
  const argsSha256 = sha256CanonicalPayload(params.payload);
  const unsigned: Omit<SpacePeerSignatureEnvelope, "signature"> = {
    v: SPACE_PEER_SIGNATURE_VERSION,
    reqId: params.reqId.trim(),
    callerDeviceId: params.callerDeviceId.trim(),
    targetDeviceId: params.targetDeviceId.trim(),
    spaceKey: params.spaceKey.trim(),
    method: params.method.trim(),
    argsSha256,
    timestamp,
    nonce,
  };
  const privKey = parseEd25519PrivateKey(params.privateKeyDerBase64);
  const sig = sign(null, buildSpacePeerSigningInput(unsigned), privKey).toString("base64");
  return {
    envelope: { ...unsigned, signature: sig },
    payload: params.payload,
  };
}

export class SpacePeerNonceCache {
  private readonly seen = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(
    ttlMs = SPACE_PEER_NONCE_TTL_MS,
    maxEntries = 10_000,
  ) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  checkAndRemember(callerDeviceId: string, nonce: string, now = Date.now()): boolean {
    const key = `${callerDeviceId}:${nonce}`;
    const existing = this.seen.get(key);
    if (existing !== undefined && existing > now) {
      return false;
    }
    this.sweep(now);
    if (this.seen.size >= this.maxEntries) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.set(key, now + this.ttlMs);
    return true;
  }

  private sweep(now: number): void {
    for (const [k, exp] of this.seen.entries()) {
      if (exp <= now) this.seen.delete(k);
    }
  }
}

export type VerifySpacePeerResult =
  | { ok: true; envelope: SpacePeerSignatureEnvelope; payload: Record<string, unknown> }
  | { ok: false; code: string; reason: string };

export function verifySpacePeerRequest(params: {
  rawArgs: unknown;
  expectedTargetDeviceId: string;
  expectedCallerDeviceId: string;
  expectedMethod: string;
  trustedPublicKey: string;
  now?: number;
  maxClockSkewMs?: number;
  replayCache?: SpacePeerNonceCache;
}): VerifySpacePeerResult {
  const now = params.now ?? Date.now();
  const maxSkew = params.maxClockSkewMs ?? SPACE_PEER_MAX_CLOCK_SKEW_MS;
  if (!params.rawArgs || typeof params.rawArgs !== "object" || Array.isArray(params.rawArgs)) {
    return { ok: false, code: "INVALID_ENVELOPE", reason: "缺少端到端签名信封。" };
  }
  const obj = params.rawArgs as Record<string, unknown>;
  const env = obj.envelope as Partial<SpacePeerSignatureEnvelope> | undefined;
  const payload = obj.payload;
  if (!env || typeof env !== "object" || Array.isArray(env) || !payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, code: "INVALID_ENVELOPE", reason: "端到端签名信封或载荷格式无效。" };
  }
  if (env.v !== SPACE_PEER_SIGNATURE_VERSION) {
    return { ok: false, code: "UNSUPPORTED_SIG_VERSION", reason: "不支持的端到端签名版本。" };
  }
  if (
    typeof env.reqId !== "string" || !env.reqId.trim()
    || typeof env.callerDeviceId !== "string" || !env.callerDeviceId.trim()
    || typeof env.targetDeviceId !== "string" || !env.targetDeviceId.trim()
    || typeof env.spaceKey !== "string" || !env.spaceKey.trim()
    || typeof env.method !== "string" || !env.method.trim()
    || typeof env.argsSha256 !== "string" || !/^[0-9a-f]{64}$/i.test(env.argsSha256)
    || typeof env.timestamp !== "number" || !Number.isFinite(env.timestamp)
    || typeof env.nonce !== "string" || env.nonce.trim().length < 8 || env.nonce.trim().length > 128
    || typeof env.signature !== "string" || !env.signature.trim()
  ) {
    return { ok: false, code: "MALFORMED_ENVELOPE", reason: "端到端签名信封字段不完整。" };
  }
  if (env.callerDeviceId !== params.expectedCallerDeviceId) {
    return { ok: false, code: "CALLER_MISMATCH", reason: "签名调用设备与连接来源不一致。" };
  }
  if (env.targetDeviceId !== params.expectedTargetDeviceId) {
    return { ok: false, code: "TARGET_MISMATCH", reason: "签名目标设备与当前设备不一致。" };
  }
  if (env.method !== params.expectedMethod) {
    return { ok: false, code: "METHOD_MISMATCH", reason: "签名方法与实际请求不一致。" };
  }
  if (Math.abs(now - env.timestamp) > maxSkew) {
    return { ok: false, code: "TIMESTAMP_EXPIRED", reason: "签名时间戳超出 ±60 秒有效窗口，已拒绝执行。" };
  }
  const actualSha = sha256CanonicalPayload(payload);
  if (actualSha !== env.argsSha256.toLowerCase()) {
    return { ok: false, code: "PAYLOAD_HASH_MISMATCH", reason: "请求参数摘要校验失败（疑似被篡改）。" };
  }

  let verified = false;
  try {
    const pubKey = parseEd25519PublicKey(params.trustedPublicKey);
    const sigBuf = Buffer.from(env.signature, "base64");
    const unsigned: Omit<SpacePeerSignatureEnvelope, "signature"> = {
      v: SPACE_PEER_SIGNATURE_VERSION,
      reqId: env.reqId,
      callerDeviceId: env.callerDeviceId,
      targetDeviceId: env.targetDeviceId,
      spaceKey: env.spaceKey,
      method: env.method,
      argsSha256: env.argsSha256.toLowerCase(),
      timestamp: env.timestamp,
      nonce: env.nonce,
    };
    verified = verify(null, buildSpacePeerSigningInput(unsigned), pubKey, sigBuf);
  } catch {
    verified = false;
  }
  if (!verified) {
    return { ok: false, code: "SIGNATURE_INVALID", reason: "Ed25519 端到端验签未通过。" };
  }

  if (params.replayCache && !params.replayCache.checkAndRemember(env.callerDeviceId, env.nonce, now)) {
    return { ok: false, code: "REPLAY_DETECTED", reason: "检测到重复 nonce 重放请求，已拒绝。" };
  }

  return {
    ok: true,
    envelope: env as SpacePeerSignatureEnvelope,
    payload: payload as Record<string, unknown>,
  };
}

/**
 * Trust-On-First-Use (TOFU) public key pinning for same-account peer devices.
 * Prevents a compromised relay server from silently swapping a trusted device's
 * Ed25519 public key to forge remote execution envelopes.
 */
export function resolveAndPinPeerPublicKey(params: {
  deviceId: string;
  reportedPublicKey?: string;
  readMap: () => TrustedPeerKeyMap;
  writeMap: (next: TrustedPeerKeyMap) => void;
  now?: number;
}): { ok: true; publicKey: string; fingerprint: string; newlyPinned: boolean } | { ok: false; code: string; reason: string } {
  const cleanDeviceId = params.deviceId.trim();
  const cleanKey = (params.reportedPublicKey ?? "").trim();
  if (!cleanDeviceId || !cleanKey) {
    return { ok: false, code: "MISSING_PEER_PUBKEY", reason: "对端设备未注册有效 Ed25519 公钥，无法验证端到端签名。" };
  }
  try {
    parseEd25519PublicKey(cleanKey);
  } catch {
    return { ok: false, code: "INVALID_PEER_PUBKEY", reason: "对端设备 Ed25519 公钥格式无效。" };
  }
  const now = params.now ?? Date.now();
  const fingerprint = computePublicKeyFingerprint(cleanKey);
  const current = { ...params.readMap() };
  const pinned = current[cleanDeviceId];
  if (pinned) {
    if (pinned.publicKey !== cleanKey) {
      return {
        ok: false,
        code: "PEER_PUBKEY_CHANGED",
        reason: `设备 ${cleanDeviceId} 的 Ed25519 公钥与本机已锁定指纹（${pinned.fingerprint}）不一致（收到 ${fingerprint}）。为防云端伪造，已阻断调用；如确系重装设备，请在空间设置中重置该设备信任公钥。`,
      };
    }
    if (now - pinned.lastSeenAt > 60_000) {
      current[cleanDeviceId] = { ...pinned, lastSeenAt: now };
      params.writeMap(current);
    }
    return { ok: true, publicKey: pinned.publicKey, fingerprint: pinned.fingerprint, newlyPinned: false };
  }
  current[cleanDeviceId] = {
    publicKey: cleanKey,
    fingerprint,
    firstSeenAt: now,
    lastSeenAt: now,
  };
  params.writeMap(current);
  return { ok: true, publicKey: cleanKey, fingerprint, newlyPinned: true };
}
