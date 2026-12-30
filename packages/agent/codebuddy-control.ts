import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RuntimeModelOption } from "./protocol.ts";
import { spawnRuntime } from "./runtime-command.ts";
export {
  CODEBUDDY_API_KEY_PORTAL_URLS,
  detectCodeBuddyCredentialEnvVar,
  getCodeBuddyApiKeyPortalUrl,
  parseCodeBuddyCredentialInput,
  readCodeBuddySiteFromEnv,
  type CodeBuddyCredentialEnvVar,
  type CodeBuddySite,
  type ParsedCodeBuddyCredential,
} from "./codebuddy-auth-config.ts";
import type { CodeBuddySite } from "./codebuddy-auth-config.ts";

export interface LocalCodeBuddyAccountInfo {
  uid?: string;
  nickname?: string;
  phoneNumber?: string;
  email?: string;
  accountType?: string;
  enterpriseId?: string;
  enterpriseName?: string;
  domain?: string;
  sessionState?: string;
  lastRefreshTime?: number;
  expiresAt?: number;
  /** Short non-reversible digest of the persisted credential so callers can detect session rotation without keeping raw tokens. */
  credentialDigest?: string;
  accessToken?: string;
  tokenEncrypted: boolean;
  accessExpired: boolean;
  refreshUsable: boolean;
  authenticated: boolean;
}

export type LocalCodeBuddySession =
  | { kind: "api_key"; source: "api_key" | "auth_token"; credentialDigest?: string }
  | { kind: "in_memory" }
  | { kind: "logged_out" }
  | { kind: "missing" }
  | { kind: "session"; session: LocalCodeBuddyAccountInfo };

export interface CodeBuddyBillingEndpoint {
  apiOrigin: string;
  fallbackApiOrigin?: string;
  usagePageUrl: string;
  isOversea: boolean;
}

const CODEBUDDY_EXTENSION_DATA_DIR = "CodeBuddyExtension";
const CODEBUDDY_AUTH_FILE_NAME = "Tencent-Cloud.coding-copilot.info";

const CODEBUDDY_OFFICIAL_BILLING_ENDPOINTS: Readonly<Record<string, CodeBuddyBillingEndpoint>> = {
  "www.codebuddy.cn": {
    apiOrigin: "https://www.codebuddy.cn",
    fallbackApiOrigin: "https://copilot.tencent.com",
    usagePageUrl: "https://www.codebuddy.cn/profile/plan",
    isOversea: false,
  },
  "codebuddy.cn": {
    apiOrigin: "https://www.codebuddy.cn",
    fallbackApiOrigin: "https://copilot.tencent.com",
    usagePageUrl: "https://www.codebuddy.cn/profile/plan",
    isOversea: false,
  },
  "www.workbuddy.cn": {
    apiOrigin: "https://www.workbuddy.cn",
    fallbackApiOrigin: "https://copilot.tencent.com",
    usagePageUrl: "https://www.codebuddy.cn/profile/plan",
    isOversea: false,
  },
  "workbuddy.cn": {
    apiOrigin: "https://www.workbuddy.cn",
    fallbackApiOrigin: "https://copilot.tencent.com",
    usagePageUrl: "https://www.codebuddy.cn/profile/plan",
    isOversea: false,
  },
  "copilot.tencent.com": {
    apiOrigin: "https://copilot.tencent.com",
    usagePageUrl: "https://www.codebuddy.cn/profile/plan",
    isOversea: false,
  },
  "www.codebuddy.ai": {
    apiOrigin: "https://www.codebuddy.ai",
    usagePageUrl: "https://www.codebuddy.ai/profile/plan",
    isOversea: true,
  },
  "codebuddy.ai": {
    apiOrigin: "https://www.codebuddy.ai",
    usagePageUrl: "https://www.codebuddy.ai/profile/plan",
    isOversea: true,
  },
  "www.workbuddy.ai": {
    apiOrigin: "https://www.workbuddy.ai",
    usagePageUrl: "https://www.codebuddy.ai/profile/plan",
    isOversea: true,
  },
  "workbuddy.ai": {
    apiOrigin: "https://www.workbuddy.ai",
    usagePageUrl: "https://www.codebuddy.ai/profile/plan",
    isOversea: true,
  },
};

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Resolves an official Tencent CodeBuddy / WorkBuddy billing API origin from the
 * persisted `auth.domain` value using a strict host allowlist so Bearer tokens are
 * never forwarded to untrusted or self-hosted third-party origins.
 */
export function resolveCodeBuddyBillingEndpoint(domain?: string | null): CodeBuddyBillingEndpoint | null {
  const raw = readNonEmptyString(domain);
  if (!raw) {
    return CODEBUDDY_OFFICIAL_BILLING_ENDPOINTS["copilot.tencent.com"]!;
  }
  let host = raw.toLowerCase();
  if (/^https?:\/\//.test(host)) {
    try {
      const parsed = new URL(host);
      if (parsed.port) return null;
      host = parsed.hostname.toLowerCase();
    } catch {
      return null;
    }
  } else {
    if (/[/?#:@\s]/.test(host)) return null;
  }
  return Object.hasOwn(CODEBUDDY_OFFICIAL_BILLING_ENDPOINTS, host)
    ? CODEBUDDY_OFFICIAL_BILLING_ENDPOINTS[host]!
    : null;
}

function resolveCodeBuddyHome(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const envHome = env.HOME?.trim();
  const envUserProfile = env.USERPROFILE?.trim();
  if (platform === "win32") {
    if (envHome && !envHome.startsWith("/")) return envHome;
    if (envUserProfile) return envUserProfile;
  }
  return envHome || envUserProfile || homedir();
}

export function resolveCodeBuddyAuthFilePath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const home = resolveCodeBuddyHome(env, platform);
  const baseDir = platform === "darwin"
    ? join(home, "Library", "Application Support", CODEBUDDY_EXTENSION_DATA_DIR)
    : platform === "win32"
      ? join(home, "AppData", "Local", CODEBUDDY_EXTENSION_DATA_DIR)
      : join(home, ".local", "share", CODEBUDDY_EXTENSION_DATA_DIR);
  return join(baseDir, "Data", "Public", "auth", CODEBUDDY_AUTH_FILE_NAME);
}

function isEncryptedFieldWrapper(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.$wbEncrypted !== 1) return false;
  if (typeof record.envelope !== "string" || !record.envelope.trim()) return false;
  if (record.scheme !== undefined && record.scheme !== "asym-v1") return false;
  return true;
}

function digestCredentialMaterial(value: unknown): string | undefined {
  let raw: string | undefined;
  if (typeof value === "string" && value.trim()) {
    raw = value.trim();
  } else if (isEncryptedFieldWrapper(value)) {
    raw = `enc:${String((value as Record<string, unknown>).envelope).trim()}`;
  }
  if (!raw) return undefined;
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

/**
 * Returns a stable, non-secret fingerprint for a local CodeBuddy / WorkBuddy session
 * so runtime auth invalidation stays bound to the specific revoked credential and
 * automatically clears as soon as the user re-authenticates or the CLI rotates tokens.
 */
export function codeBuddySessionFingerprint(local: LocalCodeBuddySession): string | undefined {
  if (local.kind === "api_key") {
    return local.credentialDigest
      ? `api_key:${local.source}:${local.credentialDigest}`
      : `api_key:${local.source}`;
  }
  if (local.kind !== "session") return undefined;
  const s = local.session;
  return [
    "session",
    s.uid ?? "",
    s.sessionState ?? "",
    s.lastRefreshTime ?? "",
    s.expiresAt ?? "",
    s.domain ?? "",
    s.credentialDigest ?? "",
  ].join("|");
}

function hasUsableCredentialValue(value: unknown): boolean {
  return (typeof value === "string" && value.trim().length > 0) || isEncryptedFieldWrapper(value);
}

/**
 * Reads CodeBuddy / WorkBuddy's persisted local session file read-only without spawning
 * the CLI, returning both non-sensitive account metadata and token availability flags.
 */
export function readLocalCodeBuddySession(
  env: NodeJS.ProcessEnv = process.env,
  options: { platform?: NodeJS.Platform; nowMs?: number } = {},
): LocalCodeBuddySession {
  if (env.CODEBUDDY_API_KEY?.trim()) {
    return {
      kind: "api_key",
      source: "api_key",
      credentialDigest: digestCredentialMaterial(env.CODEBUDDY_API_KEY),
    };
  }
  if (env.CODEBUDDY_AUTH_TOKEN?.trim()) {
    return {
      kind: "api_key",
      source: "auth_token",
      credentialDigest: digestCredentialMaterial(env.CODEBUDDY_AUTH_TOKEN),
    };
  }
  if (env.CODEBUDDY_CREDENTIALS_IN_MEMORY === "1") {
    return { kind: "in_memory" };
  }
  const authPath = resolveCodeBuddyAuthFilePath(env, options.platform);
  if (existsSync(`${authPath}.logged-out`)) {
    return { kind: "logged_out" };
  }
  if (!existsSync(authPath)) {
    return { kind: "missing" };
  }
  try {
    const parsed = JSON.parse(readFileSync(authPath, "utf8")) as { account?: unknown; auth?: unknown } | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "missing" };
    if (!parsed.account || typeof parsed.account !== "object" || Array.isArray(parsed.account)) return { kind: "missing" };
    if (!parsed.auth || typeof parsed.auth !== "object" || Array.isArray(parsed.auth)) return { kind: "missing" };
    const account = parsed.account as Record<string, unknown>;
    const auth = parsed.auth as Record<string, unknown>;
    const tokenEncrypted = isEncryptedFieldWrapper(auth.accessToken);
    const accessToken = readNonEmptyString(auth.accessToken);
    const hasAccess = Boolean(accessToken) || tokenEncrypted;
    if (!hasAccess) return { kind: "missing" };

    const now = options.nowMs ?? Date.now();
    const accessExpired = typeof auth.expiresAt === "number" && Number.isFinite(auth.expiresAt) && auth.expiresAt <= now;
    const hasRefresh = hasUsableCredentialValue(auth.refreshToken);
    const refreshExpired = typeof auth.refreshExpiresAt === "number"
      && Number.isFinite(auth.refreshExpiresAt)
      && auth.refreshExpiresAt <= now;
    const refreshUsable = hasRefresh && !refreshExpired;
    const authenticated = !accessExpired || refreshUsable;

    const uid = readNonEmptyString(account.uid);
    const nickname = readNonEmptyString(account.nickname) ?? readNonEmptyString(account.displayName);
    const phoneNumber = readNonEmptyString(account.phoneNumber ?? account.phone_number);
    const email = readNonEmptyString(account.email);
    const accountType = readNonEmptyString(account.type) ?? readNonEmptyString(account.accountType ?? account.account_type);
    const enterpriseId = readNonEmptyString(account.enterpriseId ?? account.enterprise_id);
    const enterpriseName = readNonEmptyString(account.enterpriseName ?? account.enterprise_name);
    const domain = readNonEmptyString(auth.domain);
    const sessionState = readNonEmptyString(auth.sessionState ?? auth.session_state);
    const lastRefreshTime = typeof auth.lastRefreshTime === "number" && Number.isFinite(auth.lastRefreshTime)
      ? auth.lastRefreshTime
      : undefined;
    const expiresAt = typeof auth.expiresAt === "number" && Number.isFinite(auth.expiresAt)
      ? auth.expiresAt
      : undefined;
    const credentialDigest = digestCredentialMaterial(auth.accessToken);

    return {
      kind: "session",
      session: {
        ...(uid ? { uid } : {}),
        ...(nickname ? { nickname } : {}),
        ...(phoneNumber ? { phoneNumber } : {}),
        ...(email ? { email } : {}),
        ...(accountType ? { accountType } : {}),
        ...(enterpriseId ? { enterpriseId } : {}),
        ...(enterpriseName ? { enterpriseName } : {}),
        ...(domain ? { domain } : {}),
        ...(sessionState ? { sessionState } : {}),
        ...(lastRefreshTime !== undefined ? { lastRefreshTime } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(credentialDigest ? { credentialDigest } : {}),
        ...(accessToken ? { accessToken } : {}),
        tokenEncrypted,
        accessExpired,
        refreshUsable,
        authenticated,
      },
    };
  } catch {
    return { kind: "missing" };
  }
}

/**
 * Inspects CodeBuddy / WorkBuddy's local session state read-only without spawning the CLI.
 * Spawning and quickly closing/killing `codebuddy` triggers an immediate background
 * single-use refresh-token rotation (`[AuthRefresh] trigger=immediate`) whenever >30s
 * have elapsed since the previous refresh, risking permanent 401s if interrupted mid-flight.
 *
 * Returns `undefined` when no local session file or logout marker exists so callers can
 * safely fall back to `inspectCodeBuddy` (which does not refresh when no session is on disk).
 */
export function readLocalCodeBuddyAuthStatus(
  env: NodeJS.ProcessEnv = process.env,
  options: { platform?: NodeJS.Platform; nowMs?: number } = {},
): "authenticated" | "unauthenticated" | undefined {
  const local = readLocalCodeBuddySession(env, options);
  if (local.kind === "api_key") return "authenticated";
  if (local.kind === "logged_out") return "unauthenticated";
  if (local.kind === "session") return local.session.authenticated ? "authenticated" : "unauthenticated";
  return undefined;
}

/**
 * CodeBuddy CLI triggers `[AuthRefresh] trigger=immediate` on cold process start
 * whenever >30s have elapsed since `lastRefreshTime`. We guard with a slightly
 * tighter 25s window so concurrent cold starts serialize until the first process
 * finishes rotating and persisting the single-use refresh token.
 */
export const CODEBUDDY_REFRESH_COOLDOWN_GUARD_MS = 25_000;
export const CODEBUDDY_COLD_START_REFRESH_GRACE_MS = 3_500;
const CODEBUDDY_COLD_START_POLL_INTERVAL_MS = 120;

export interface CodeBuddyColdStartLease {
  readonly authPath?: string;
  /** True when this cold start is expected to trigger CodeBuddy's immediate refresh rotation. */
  readonly expectedRefresh: boolean;
  readonly acquiredAt: number;
  /**
   * Called right after the child process is spawned so the gate starts watching
   * the credential file in the background without blocking the spawned process.
   */
  markSpawned(): void;
  /**
   * Releases the gate early (e.g. spawn failed or process exited before refresh).
   */
  release(options?: { immediate?: boolean }): void;
}

interface CodeBuddyCredentialSnapshot {
  mtimeMs?: number;
  lastRefreshTime?: number;
  credentialDigest?: string;
}

export interface CodeBuddyColdStartGateDeps {
  now?: () => number;
  platform?: NodeJS.Platform;
  readSession?: (env: NodeJS.ProcessEnv, options?: { platform?: NodeJS.Platform; nowMs?: number }) => LocalCodeBuddySession;
  statMtimeMs?: (path: string) => number | undefined;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  cooldownGuardMs?: number;
  refreshWaitMs?: number;
  pollIntervalMs?: number;
}

function defaultStatMtimeMs(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeAuthGateKey(authPath: string, platform: NodeJS.Platform): string {
  return platform === "win32" || platform === "darwin" ? authPath.toLowerCase() : authPath;
}

export class CodeBuddyColdStartGate {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private readonly platform: NodeJS.Platform;
  private readonly readSession: NonNullable<CodeBuddyColdStartGateDeps["readSession"]>;
  private readonly statMtimeMs: NonNullable<CodeBuddyColdStartGateDeps["statMtimeMs"]>;
  private readonly sleep: NonNullable<CodeBuddyColdStartGateDeps["sleep"]>;
  private readonly cooldownGuardMs: number;
  private readonly refreshWaitMs: number;
  private readonly pollIntervalMs: number;

  constructor(deps: CodeBuddyColdStartGateDeps = {}) {
    this.now = deps.now ?? (() => Date.now());
    this.platform = deps.platform ?? process.platform;
    this.readSession = deps.readSession ?? readLocalCodeBuddySession;
    this.statMtimeMs = deps.statMtimeMs ?? defaultStatMtimeMs;
    this.sleep = deps.sleep ?? defaultSleep;
    this.cooldownGuardMs = deps.cooldownGuardMs ?? CODEBUDDY_REFRESH_COOLDOWN_GUARD_MS;
    this.refreshWaitMs = deps.refreshWaitMs ?? CODEBUDDY_COLD_START_REFRESH_GRACE_MS;
    this.pollIntervalMs = deps.pollIntervalMs ?? CODEBUDDY_COLD_START_POLL_INTERVAL_MS;
  }

  private captureSnapshot(env: NodeJS.ProcessEnv, authPath: string): {
    needsRefresh: boolean;
    snapshot: CodeBuddyCredentialSnapshot;
  } {
    const nowMs = this.now();
    const local = this.readSession(env, { platform: this.platform, nowMs });
    if (local.kind !== "session" || !local.session.refreshUsable) {
      return { needsRefresh: false, snapshot: {} };
    }
    const lastRefresh = local.session.lastRefreshTime;
    const withinCooldown = typeof lastRefresh === "number"
      && Number.isFinite(lastRefresh)
      && nowMs - lastRefresh >= 0
      && nowMs - lastRefresh < this.cooldownGuardMs;
    return {
      needsRefresh: !withinCooldown,
      snapshot: {
        mtimeMs: this.statMtimeMs(authPath),
        lastRefreshTime: lastRefresh,
        credentialDigest: local.session.credentialDigest,
      },
    };
  }

  private hasCredentialRotated(
    env: NodeJS.ProcessEnv,
    authPath: string,
    before: CodeBuddyCredentialSnapshot,
  ): boolean {
    const currentMtime = this.statMtimeMs(authPath);
    if (currentMtime !== undefined && before.mtimeMs !== undefined && currentMtime > before.mtimeMs) {
      return true;
    }
    const local = this.readSession(env, { platform: this.platform, nowMs: this.now() });
    if (local.kind !== "session") return true;
    if (
      local.session.lastRefreshTime !== undefined
      && local.session.lastRefreshTime !== before.lastRefreshTime
    ) {
      return true;
    }
    if (
      local.session.credentialDigest !== undefined
      && local.session.credentialDigest !== before.credentialDigest
    ) {
      return true;
    }
    return false;
  }

  async acquire(
    env: NodeJS.ProcessEnv,
    options: { signal?: AbortSignal } = {},
  ): Promise<CodeBuddyColdStartLease> {
    const acquiredAt = this.now();
    const noopLease: CodeBuddyColdStartLease = {
      expectedRefresh: false,
      acquiredAt,
      markSpawned() {},
      release() {},
    };
    if (
      env.CODEBUDDY_CREDENTIALS_IN_MEMORY === "1"
      || env.CODEBUDDY_API_KEY?.trim()
      || env.CODEBUDDY_AUTH_TOKEN?.trim()
    ) {
      return noopLease;
    }

    const authPath = resolveCodeBuddyAuthFilePath(env, this.platform);
    const initial = this.captureSnapshot(env, authPath);
    const gateKey = normalizeAuthGateKey(authPath, this.platform);
    if (!initial.needsRefresh && !this.queues.has(gateKey)) {
      return noopLease;
    }

    const prev = this.queues.get(gateKey) ?? Promise.resolve();
    let releaseTail!: () => void;
    const tail = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });
    const nextChain = prev.catch(() => {}).then(() => tail);
    this.queues.set(gateKey, nextChain);

    const finalizeSlot = () => {
      releaseTail();
      if (this.queues.get(gateKey) === nextChain) {
        this.queues.delete(gateKey);
      }
    };

    try {
      if (options.signal) {
        await Promise.race([
          prev.catch(() => {}),
          new Promise<void>((resolve) => {
            if (options.signal!.aborted) return resolve();
            options.signal!.addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);
      } else {
        await prev.catch(() => {});
      }
    } catch {
      // ignore prior gate errors
    }

    if (options.signal?.aborted) {
      finalizeSlot();
      return noopLease;
    }

    // Re-check after acquiring the turn: the previous cold start may have just
    // rotated and persisted fresh credentials within the cooldown window.
    const current = this.captureSnapshot(env, authPath);
    if (!current.needsRefresh) {
      finalizeSlot();
      return {
        authPath,
        expectedRefresh: false,
        acquiredAt: this.now(),
        markSpawned() {},
        release() {},
      };
    }

    let settled = false;
    let watchStarted = false;
    const watchAbort = new AbortController();

    const finishNow = () => {
      if (settled) return;
      settled = true;
      watchAbort.abort();
      finalizeSlot();
    };

    const startWatch = () => {
      if (settled || watchStarted) return;
      watchStarted = true;
      const deadline = this.now() + this.refreshWaitMs;
      void (async () => {
        try {
          while (!settled && this.now() < deadline) {
            if (this.hasCredentialRotated(env, authPath, current.snapshot)) {
              break;
            }
            const remaining = deadline - this.now();
            await this.sleep(Math.min(this.pollIntervalMs, Math.max(0, remaining)), watchAbort.signal);
          }
        } finally {
          finishNow();
        }
      })();
    };

    return {
      authPath,
      expectedRefresh: true,
      acquiredAt: this.now(),
      markSpawned: startWatch,
      release: (releaseOpts) => {
        if (releaseOpts?.immediate) {
          finishNow();
          return;
        }
        startWatch();
      },
    };
  }
}

const defaultCodeBuddyColdStartGate = new CodeBuddyColdStartGate();

export function acquireCodeBuddyColdStartGate(
  env: NodeJS.ProcessEnv,
  options?: { signal?: AbortSignal },
): Promise<CodeBuddyColdStartLease> {
  return defaultCodeBuddyColdStartGate.acquire(env, options);
}

interface CodeBuddyInfo {
  authenticated: boolean;
  models: RuntimeModelOption[];
  currentModelId?: string;
}

interface SignIn {
  site: CodeBuddySite;
  signal: AbortSignal;
  onUrl: (url: string) => void;
  /** When true, sign out any existing account before starting fresh browser authorization. */
  reauth?: boolean;
}

type ControlAction =
  | { kind: "inspect" }
  | { kind: "sign_in"; signIn: SignIn }
  | { kind: "logout"; signal?: AbortSignal };

const UNKNOWN = "无法读取 WorkBuddy 登录状态，请更新 CodeBuddy CLI 后重试。";
const FAILED = "WorkBuddy 授权未完成，请检查网络和登录站点后重试。";
const LOGOUT_FAILED = "WorkBuddy 退出登录失败，请更新 CodeBuddy CLI 或在终端运行 /logout 后重试。";

function readInfo(data: Record<string, unknown>): CodeBuddyInfo {
  if (data.account !== null && (!data.account || typeof data.account !== "object" || Array.isArray(data.account))) {
    throw new Error(UNKNOWN);
  }
  const currentModelId = typeof data.currentModelId === "string" ? data.currentModelId.trim() : undefined;
  const models: RuntimeModelOption[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(data.models) ? data.models : []) {
    const id = typeof item?.id === "string" ? item.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id, displayName: typeof item.name === "string" && item.name.trim() || id,
      ...(id === currentModelId ? { isDefault: true } : {}),
    });
  }
  return { authenticated: data.account !== null, models, currentModelId };
}

// CodeBuddy's stream-json control channel exposes the same initialization,
// logout, and login callbacks as the SDK. Never forward raw output: even
// initialization may carry credentials. No prompt or conversation is submitted.
function runControl(executable: string, env: NodeJS.ProcessEnv, action: ControlAction): Promise<CodeBuddyInfo> {
  const signIn = action.kind === "sign_in" ? action.signIn : undefined;
  const signal = action.kind === "sign_in" ? action.signIn.signal : action.kind === "logout" ? action.signal : undefined;
  return new Promise((resolve, reject) => {
    const child = spawnRuntime(executable, [
      "-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json",
      "--no-session-persistence", "--strict-mcp-config", "--setting-sources", "user",
      "--tools", "", "--settings", '{"disableAllHooks":true}',
    ], { env, cwd: env.HOME || env.USERPROFILE, stdio: ["pipe", "pipe", "pipe"] });
    let info: CodeBuddyInfo | undefined;
    let done = false;
    let buffer = "";
    const timeoutMs = signIn ? 300_000 : 12_000;
    const timeoutMsg = signIn ? "WorkBuddy 登录超时，请重试。" : action.kind === "logout" ? LOGOUT_FAILED : UNKNOWN;
    const timer = setTimeout(() => fail(timeoutMsg), timeoutMs);
    const abort = () => fail(action.kind === "logout" ? "已取消退出登录。" : "已取消登录。");
    function finish(graceful = false) {
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (graceful) {
        try { child.stdin.end(); } catch { /* ignore */ }
        const forceKill = setTimeout(() => {
          try { child.kill(); } catch { /* ignore */ }
        }, 500);
        forceKill.unref();
        child.once("close", () => clearTimeout(forceKill));
        return;
      }
      child.kill();
    }
    function fail(message: string) {
      if (done) return;
      finish(false);
      reject(new Error(message));
    }
    function complete() {
      if (!info) return fail(UNKNOWN);
      finish(true);
      resolve(info);
    }
    function send(subtype: string, fields = {}) {
      child.stdin.write(JSON.stringify({ type: "control_request", request_id: subtype, request: { subtype, ...fields } }) + "\n");
    }
    function handle(line: string) {
      let frame;
      try { frame = JSON.parse(line); } catch { return; }
      if (frame?.type === "control_response") {
        const reply = frame.response;
        if (!info && reply?.request_id === "initialize") {
          if (reply.subtype !== "success" || !reply.response) return fail(UNKNOWN);
          try { info = readInfo(reply.response); } catch { return fail(UNKNOWN); }
          const cliSignedIn = info.authenticated;
          if (env.CODEBUDDY_API_KEY?.trim() || env.CODEBUDDY_AUTH_TOKEN?.trim()) info.authenticated = true;
          if (action.kind === "inspect") return complete();
          if (action.kind === "logout") {
            if (!cliSignedIn) {
              info.authenticated = false;
              return complete();
            }
            send("logout");
            return;
          }
          if (!signIn!.reauth && info.authenticated) return complete();
          if (signIn!.reauth && cliSignedIn) {
            send("logout");
            return;
          }
          send("authenticate", { methodId: "external", environment: signIn!.site });
        } else if (info && reply?.request_id === "logout") {
          const ok = reply.subtype === "success" && reply.response?.success !== false;
          if (action.kind === "logout") {
            if (!ok) return fail(LOGOUT_FAILED);
            info.authenticated = false;
            return complete();
          }
          if (signIn) {
            info.authenticated = false;
            send("authenticate", { methodId: "external", environment: signIn.site });
          }
        } else if (info && signIn && reply?.request_id === "authenticate") {
          if (reply.subtype !== "success" || reply.response?.success !== true) return fail(FAILED);
          info.authenticated = true;
          complete();
        }
      } else if (info && signIn && frame?.type === "control_request") {
        const request = frame.request;
        if (request?.subtype === "auth_url_callback") {
          // The CLI opens its own browser. Keep the callback only for manual retry.
          const url = request.authState?.authUrl;
          if (typeof url === "string" && /^https:\/\//i.test(url) && URL.canParse(url)) signIn.onUrl(url);
        } else if (request?.subtype === "auth_result_callback") {
          if (request.success !== true) return fail(FAILED);
          info.authenticated = true;
          complete();
        }
      }
    }
    child.stderr.resume();
    child.on("error", () => fail(action.kind === "logout" ? LOGOUT_FAILED : UNKNOWN));
    child.stdin.on("error", () => fail(action.kind === "logout" ? LOGOUT_FAILED : UNKNOWN));
    child.on("close", () => fail(action.kind === "logout" ? LOGOUT_FAILED : info ? FAILED : UNKNOWN));
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (done) return;
      buffer += chunk;
      if (buffer.length > 4 * 1024 * 1024) return fail(UNKNOWN);
      let split;
      while (!done && (split = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, split);
        buffer = buffer.slice(split + 1);
        handle(line);
      }
    });
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    send("initialize");
  });
}

export function inspectCodeBuddy(executable: string, env: NodeJS.ProcessEnv) {
  return runControl(executable, env, { kind: "inspect" });
}

export async function signInCodeBuddy(executable: string, env: NodeJS.ProcessEnv, signIn: SignIn) {
  await runControl(executable, env, { kind: "sign_in", signIn });
}

export async function logoutCodeBuddy(executable: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  await runControl(executable, env, { kind: "logout", signal });
}
