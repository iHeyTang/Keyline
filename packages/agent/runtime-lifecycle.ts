import { spawnRuntime, windowsNodeCommand, execRuntimeFile } from "./runtime-command.ts";
import {
  codeBuddySessionFingerprint,
  inspectCodeBuddy,
  logoutCodeBuddy,
  readLocalCodeBuddySession,
  signInCodeBuddy,
  type CodeBuddySite,
} from "./codebuddy-control.ts";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { checkKimiAuth, isKimiCodeVersion } from "./kimi-control.ts";
import { checkCopilotAuth } from "./copilot-control.ts";
import { type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  RuntimeAuthStateInfo,
  RuntimeAuthStatus,
  RuntimeInstallJob,
  RuntimeLoginJob,
  RuntimeLogoutResult,
  RuntimePreset,
  RuntimeProviderInput,
  RuntimeProviderRecord,
  RuntimeUpdateInfo,
} from "./protocol.ts";
import {
  CLI_INSTALL_MAX_LOG_LINES,
  CLI_INSTALL_TIMEOUT_MS,
  findManagedNpmCli,
  queryManagedNpmVersion,
  readManagedNpmSource,
  resolveCliPackageInstallPlan,
  spawnCliInstallJob,
  stripAnsi,
  type CliInstallPlan,
  type CliInstallProcessHandle,
} from "./cli-package-installer.ts";
import {
  BUILTIN_CLI_PRESETS,
  clearLoginShellPathCache,
  extendedEnv,
  extraPathsForCommand,
  resolveExecutable,
  probeRuntimeCommand,
  setExtraRuntimeBinDirs,
} from "./runtime-adapter.ts";
import {
  canAutoInstallRuntime,
  RUNTIME_CATALOG_BY_PRESET,
  findRuntimeCatalogEntry,
  type RuntimeCatalogEntry,
} from "./runtime-catalog.ts";
import {
  ensureIsolatedSlotDir,
  extractProviderConfigEnv,
  getProviderSlotMeta,
  removeIsolatedSlotDirIfManaged,
} from "./runtime-pool.ts";
import { localRuntimePath } from "./windows-path.ts";

export { stripAnsi };

const UPDATE_CACHE_TTL_MS = 15 * 60 * 1000;
const REGISTRY_TIMEOUT_MS = 8_000;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const AUTH_PROBE_TIMEOUT_MS = 6_000;
const MAX_QR_IMAGE_BYTES = 256 * 1024;
const MAX_INSTALL_SCRIPT_BYTES = 2 * 1024 * 1024;
const SCRIPT_FETCH_TIMEOUT_MS = 30_000;

export function extractSemver(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const clean = stripAnsi(raw).trim();
  const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(clean);
  return match?.[1];
}

export function compareSemver(a: string, b: string): number {
  const parse = (value: string) => {
    const clean = value.replace(/^v/i, "").trim();
    const [core, pre] = clean.split("-", 2);
    const parts = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
    return { major: parts[0] ?? 0, minor: parts[1] ?? 0, patch: parts[2] ?? 0, pre: pre ?? "" };
  };
  const va = parse(a);
  const vb = parse(b);
  if (va.major !== vb.major) return va.major > vb.major ? 1 : -1;
  if (va.minor !== vb.minor) return va.minor > vb.minor ? 1 : -1;
  if (va.patch !== vb.patch) return va.patch > vb.patch ? 1 : -1;
  if (va.pre === vb.pre) return 0;
  if (!va.pre) return 1;
  if (!vb.pre) return -1;
  return va.pre > vb.pre ? 1 : -1;
}

export function parseAuthStatusOutput(
  exitCode: number | null,
  stdout: string,
  stderr: string,
): { status: RuntimeAuthStatus; detail?: string } {
  const combined = stripAnsi(`${stdout}\n${stderr}`).trim();
  const jsonStart = combined.indexOf("{");
  const jsonEnd = combined.lastIndexOf("}");
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(combined.slice(jsonStart, jsonEnd + 1)) as Record<string, unknown>;
      const flag = typeof parsed.loggedIn === "boolean"
        ? parsed.loggedIn
        : typeof parsed.authenticated === "boolean"
          ? parsed.authenticated
          : typeof parsed.isLoggedIn === "boolean"
            ? parsed.isLoggedIn
            : undefined;
      if (flag !== undefined) {
        const method = typeof parsed.authMethod === "string" && parsed.authMethod !== "none"
          ? parsed.authMethod
          : undefined;
        return {
          status: flag ? "authenticated" : "unauthenticated",
          ...(method ? { detail: method } : {}),
        };
      }
    } catch {
      // Not valid JSON; continue with text inspection.
    }
  }

  const lower = combined.toLowerCase();
  const firstLine = combined.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  if (
    /not logged in|not authenticated|unauthenticated|authentication required|please (?:use \/login|sign in|log ?in)|not signed in|no active session|login required|未登录|请先登录/i.test(lower)
  ) {
    return { status: "unauthenticated", ...(firstLine ? { detail: firstLine.slice(0, 120) } : {}) };
  }
  if (
    exitCode === 0
    && (/logged in|authenticated|signed in|active session|已登录/i.test(lower) || Boolean(firstLine))
  ) {
    return { status: "authenticated", ...(firstLine ? { detail: firstLine.slice(0, 120) } : {}) };
  }
  if (exitCode !== 0 && combined.length > 0) {
    return { status: "unauthenticated", ...(firstLine ? { detail: firstLine.slice(0, 120) } : {}) };
  }
  return { status: "unknown" };
}

export function parseLoginLineSignals(rawLine: string): {
  authUrl?: string;
  deviceCode?: string;
  qrPath?: string;
} {
  const line = stripAnsi(rawLine).trim();
  if (!line) return {};

  const result: { authUrl?: string; deviceCode?: string; qrPath?: string } = {};

  const urlMatch = /(https?:\/\/[^\s"'<>)\]]+)/i.exec(line);
  if (urlMatch?.[1]) {
    const cleaned = urlMatch[1].replace(/[.,;:!?]+$/, "");
    if (!/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\/?$/i.test(cleaned)) {
      result.authUrl = cleaned;
    }
  }

  const explicitCode = /(?:code|验证码|授权码)\s*[:：]?\s*([A-Z0-9]{3,5}-[A-Z0-9]{3,5})\b/i.exec(line)
    ?? /enter code:\s*([a-z0-9]{6,12})\b/i.exec(line);
  if (explicitCode?.[1]) {
    result.deviceCode = explicitCode[1].toUpperCase();
  } else if (/(?:enter|input|type|copy|paste|verify|device|输入|填写)/i.test(line)) {
    const bareCode = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(line);
    if (bareCode?.[1]) result.deviceCode = bareCode[1];
  }

  const pngMatch = /([A-Za-z]:[\\/][^"'\r\n]*?\.png)\b/i.exec(line)
    ?? /(\/[^\s"']+\.png)\b/i.exec(line);
  if (pngMatch?.[1]) {
    result.qrPath = pngMatch[1];
  }

  return result;
}

export function managedNpmPrefixDir(dataDir: string): string {
  return join(dataDir, "cli-tools", "npm");
}

export function managedNpmBinDir(dataDir: string): string {
  return join(managedNpmPrefixDir(dataDir), "node_modules", ".bin");
}

function runExecFile(
  command: string,
  args: readonly string[],
  timeoutMs: number,
  extraEnv?: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    execRuntimeFile(command, [...args], { timeout: timeoutMs, env: extendedEnv(extraEnv), maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      const exitCode = error && typeof (error as { code?: unknown }).code === "number"
        ? (error as { code: number }).code
        : error ? 1 : 0;
      resolveRun({ code: exitCode, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function hasConfiguredApiKeyForEntry(
  entry: RuntimeCatalogEntry | undefined,
  env: Record<string, string>,
): boolean {
  const presetKeys = (entry?.multiSlotSpec?.apiKeyPresets ?? []).map((p) => p.apiKeyEnvVar);
  for (const key of presetKeys) {
    if (env[key]?.trim()) return true;
  }
  return false;
}

function checkIsolatedOAuthDirCreds(
  preset: RuntimePreset | undefined,
  isolatedDir: string,
): RuntimeAuthStatus {
  if (preset === "hermes") {
    return existsSync(join(isolatedDir, "auth.json")) || existsSync(join(isolatedDir, ".env"))
      ? "authenticated"
      : "unauthenticated";
  }
  if (preset === "cline") {
    return existsSync(join(isolatedDir, "data", "globalState.json")) || existsSync(join(isolatedDir, "secrets.json"))
      ? "authenticated"
      : "unauthenticated";
  }
  if (preset === "goose") {
    return existsSync(join(isolatedDir, "config.yaml")) || existsSync(join(isolatedDir, "secrets.yaml"))
      ? "authenticated"
      : "unauthenticated";
  }
  return "unknown";
}

function readQrPngAsDataUrl(filePath: string): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const info = statSync(filePath);
    if (!info.isFile() || info.size === 0 || info.size > MAX_QR_IMAGE_BYTES) return undefined;
    const bytes = readFileSync(filePath);
    // Verify PNG magic signature before encoding
    if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
      return undefined;
    }
    return `data:image/png;base64,${bytes.toString("base64")}`;
  } catch {
    return undefined;
  }
}

interface InternalLoginJob {
  record: RuntimeLoginJob;
  child?: ChildProcess;
  controller?: AbortController;
  timer?: NodeJS.Timeout;
}

export interface RuntimeLifecycleOptions {
  dataDir: string;
  fetchImpl?: typeof fetch;
  onProviderUpsert: (input: RuntimeProviderInput) => RuntimeProviderRecord;
  onProviderUpdated?: () => void;
}

const RUNTIME_AUTH_INVALIDATIONS_FILE = "runtime-auth-invalidations.json";

interface PersistedRuntimeAuthInvalidation {
  fingerprint?: string;
  detail: string;
  invalidatedAt: number;
}

export class RuntimeLifecycleService {
  private readonly dataDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly onProviderUpsert: (input: RuntimeProviderInput) => RuntimeProviderRecord;
  private readonly onProviderUpdated?: () => void;
  private readonly updateCache = new Map<string, { info: RuntimeUpdateInfo; sourceKey?: string }>();
  private readonly authCache = new Map<string, RuntimeAuthStateInfo>();
  private readonly authInFlight = new Map<string, { providerId: string; promise: Promise<RuntimeAuthStateInfo> }>();
  private readonly runtimeAuthInvalidations = new Map<string, PersistedRuntimeAuthInvalidation>();
  private authCacheEpoch = 0;
  private readonly authProviderEpoch = new Map<string, number>();
  private readonly installJobs = new Map<string, CliInstallProcessHandle<RuntimeInstallJob>>();
  private readonly preparingInstalls = new Set<RuntimePreset>();
  private readonly loginJobs = new Map<string, InternalLoginJob>();

  constructor(options: RuntimeLifecycleOptions) {
    this.dataDir = options.dataDir;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onProviderUpsert = options.onProviderUpsert;
    this.onProviderUpdated = options.onProviderUpdated;
    this.loadPersistedAuthInvalidations();
    setExtraRuntimeBinDirs([managedNpmBinDir(this.dataDir)]);
  }

  private authInvalidationsFilePath(): string {
    return join(this.dataDir, RUNTIME_AUTH_INVALIDATIONS_FILE);
  }

  private loadPersistedAuthInvalidations(): void {
    const filePath = this.authInvalidationsFilePath();
    if (!existsSync(filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8")) as {
        version?: unknown;
        providers?: Record<string, unknown>;
      } | null;
      if (!raw || raw.version !== 1 || !raw.providers || typeof raw.providers !== "object" || Array.isArray(raw.providers)) {
        return;
      }
      for (const [providerId, value] of Object.entries(raw.providers)) {
        if (!providerId || !value || typeof value !== "object" || Array.isArray(value)) continue;
        const rec = value as Record<string, unknown>;
        const detail = typeof rec.detail === "string" && rec.detail.trim() ? rec.detail.trim() : undefined;
        const invalidatedAt = typeof rec.invalidatedAt === "number" && Number.isFinite(rec.invalidatedAt)
          ? rec.invalidatedAt
          : undefined;
        const fingerprint = typeof rec.fingerprint === "string" && rec.fingerprint.trim()
          ? rec.fingerprint.trim()
          : undefined;
        if (!detail || invalidatedAt === undefined) continue;
        this.runtimeAuthInvalidations.set(providerId, {
          ...(fingerprint ? { fingerprint } : {}),
          detail,
          invalidatedAt,
        });
      }
    } catch {
      // Ignore corrupt or unreadable persisted invalidation state.
    }
  }

  private persistAuthInvalidations(): void {
    const filePath = this.authInvalidationsFilePath();
    try {
      if (this.runtimeAuthInvalidations.size === 0) {
        if (existsSync(filePath)) rmSync(filePath, { force: true });
        return;
      }
      const providers: Record<string, PersistedRuntimeAuthInvalidation> = {};
      for (const [providerId, entry] of this.runtimeAuthInvalidations.entries()) {
        providers[providerId] = entry;
      }
      mkdirSync(dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      writeFileSync(tmpPath, JSON.stringify({ version: 1, providers }), { encoding: "utf8", mode: 0o600 });
      renameSync(tmpPath, filePath);
    } catch {
      // Non-fatal persistence error (e.g. ephemeral read-only dataDir in tests).
    }
  }

  private setRuntimeAuthInvalidation(providerId: string, entry: PersistedRuntimeAuthInvalidation): void {
    this.runtimeAuthInvalidations.set(providerId, entry);
    this.persistAuthInvalidations();
  }

  private deleteRuntimeAuthInvalidation(providerId: string): void {
    if (this.runtimeAuthInvalidations.delete(providerId)) {
      this.persistAuthInvalidations();
    }
  }

  private clearRuntimeAuthInvalidations(): void {
    if (this.runtimeAuthInvalidations.size > 0) {
      this.runtimeAuthInvalidations.clear();
      this.persistAuthInvalidations();
    }
  }

  private async fetchJson(url: string): Promise<Record<string, unknown> | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REGISTRY_TIMEOUT_MS);
    timer.unref();
    try {
      const response = await this.fetchImpl(url, {
        headers: {
          Accept: "application/json",
          "User-Agent": "Keyline-Runtime-Updater/0.4",
        },
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const parsed = await response.json();
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchLatestPackageVersion(entry: RuntimeCatalogEntry): Promise<{ version?: string; error?: string }> {
    const spec = entry.packageSpec;
    if (!spec?.packageName) return {};

    if (spec.manager === "npm") {
      const encoded = encodeURIComponent(spec.packageName).replace(/^%40/, "@");
      const data = await this.fetchJson(`https://registry.npmjs.org/${encoded}/latest`);
      const version = typeof data?.version === "string" ? extractSemver(data.version) : undefined;
      return version ? { version } : { error: "无法获取 npm 最新版本。" };
    }

    if (spec.manager === "pypi") {
      const data = await this.fetchJson(`https://pypi.org/pypi/${encodeURIComponent(spec.packageName)}/json`);
      const info = data?.info && typeof data.info === "object" ? (data.info as Record<string, unknown>) : undefined;
      const version = typeof info?.version === "string" ? extractSemver(info.version) : undefined;
      return version ? { version } : { error: "无法获取 PyPI 最新版本。" };
    }

    if (spec.manager === "homebrew") {
      if (!spec.packageName.includes("/")) {
        const data = await this.fetchJson(`https://formulae.brew.sh/api/formula/${encodeURIComponent(spec.packageName)}.json`);
        const versions = data?.versions && typeof data.versions === "object"
          ? (data.versions as Record<string, unknown>)
          : undefined;
        const version = typeof versions?.stable === "string" ? extractSemver(versions.stable) : undefined;
        if (version) return { version };
      }
      const brew = resolveExecutable("brew");
      if (brew) {
        const res = await runExecFile(brew, ["info", "--json=v2", spec.packageName], REGISTRY_TIMEOUT_MS);
        if (res.code === 0) {
          try {
            const parsed = JSON.parse(res.stdout) as { formulae?: { versions?: { stable?: string } }[] };
            const stable = parsed.formulae?.[0]?.versions?.stable;
            const version = extractSemver(stable);
            if (version) return { version };
          } catch {
            // ignore parse error
          }
        }
      }
      return { error: "无法获取 Homebrew 最新版本。" };
    }

    return {};
  }

  async checkUpdates(
    providers: readonly RuntimeProviderRecord[],
    options: { force?: boolean; providerId?: string } = {},
  ): Promise<RuntimeUpdateInfo[]> {
    const now = Date.now();
    const targets = providers.filter((p) => {
      if (!p.available) return false;
      if (options.providerId && p.id !== options.providerId) return false;
      return true;
    });

    return Promise.all(targets.map(async (provider): Promise<RuntimeUpdateInfo> => {
      const entry = findRuntimeCatalogEntry(provider);
      const preset = entry?.preset ?? provider.preset ?? "custom";
      const installedVersion = extractSemver(provider.detectedVersion);
      const canAutoUpgrade = Boolean(entry && entry.packageSpec?.manager !== "script"
        && canAutoInstallRuntime(entry, process.platform === "win32"));

      if (!entry || !canAutoUpgrade) {
        return {
          providerId: provider.id,
          preset,
          ...(installedVersion ? { installedVersion } : {}),
          updateAvailable: false,
          canAutoUpgrade: false,
          ...(entry?.packageSpec?.manager ? { manager: entry.packageSpec.manager } : {}),
          checkedAt: now,
        };
      }

      const npmPrefix = managedNpmPrefixDir(this.dataDir);
      const command = localRuntimePath(provider.command ?? "");
      const fromPrefix = relative(localRuntimePath(npmPrefix), command);
      const managed = isAbsolute(command) && !isAbsolute(fromPrefix)
        && fromPrefix !== ".." && !fromPrefix.startsWith(`..${sep}`);
      const managedPackage = managed && entry.packageSpec?.manager === "npm" ? entry.packageSpec.packageName : undefined;
      const npmSource = managedPackage
        ? await readManagedNpmSource(npmPrefix, managedPackage).catch(() => undefined)
        : undefined;
      const sourceKey = npmSource?.cacheKey;
      const cached = this.updateCache.get(provider.id);
      if (!options.force && (!managedPackage || npmSource) && cached && cached.sourceKey === sourceKey
        && now - cached.info.checkedAt < UPDATE_CACHE_TTL_MS && cached.info.installedVersion === installedVersion) {
        return cached.info;
      }

      let fetched: { version?: string; error?: string };
      if (managedPackage) {
        const unavailable = { error: "无法获取 Keyline 托管 npm 最新版本。" };
        fetched = npmSource ? await queryManagedNpmVersion(npmPrefix, managedPackage, npmSource).catch(() => unavailable) : unavailable;
      } else {
        fetched = await this.fetchLatestPackageVersion(entry);
      }
      const latestVersion = extractSemver(fetched.version);
      const updateAvailable = Boolean(
        installedVersion && latestVersion && compareSemver(latestVersion, installedVersion) > 0,
      );
      const info: RuntimeUpdateInfo = {
        providerId: provider.id,
        preset,
        ...(installedVersion ? { installedVersion } : {}),
        ...(latestVersion ? { latestVersion } : {}),
        updateAvailable,
        canAutoUpgrade,
        manager: entry.packageSpec?.manager,
        checkedAt: now,
        ...(fetched.error ? { error: fetched.error } : {}),
      };
      if (!managedPackage || !fetched.error) this.updateCache.set(provider.id, { info, sourceKey });
      return info;
    }));
  }

  private getAuthEpoch(providerId: string): number {
    return this.authCacheEpoch + (this.authProviderEpoch.get(providerId) ?? 0);
  }

  private bumpAuthEpoch(providerId?: string): void {
    if (providerId) {
      this.authProviderEpoch.set(providerId, (this.authProviderEpoch.get(providerId) ?? 0) + 1);
      for (const [key, entry] of this.authInFlight) {
        if (entry.providerId === providerId) this.authInFlight.delete(key);
      }
    } else {
      this.authCacheEpoch += 1;
      this.authInFlight.clear();
    }
  }

  private setAuthCache(providerId: string, info: RuntimeAuthStateInfo): void {
    this.bumpAuthEpoch(providerId);
    this.authCache.set(providerId, info);
  }

  invalidateAuthCache(providerId?: string): void {
    this.bumpAuthEpoch(providerId);
    if (providerId) {
      this.authCache.delete(providerId);
      this.deleteRuntimeAuthInvalidation(providerId);
    } else {
      this.authCache.clear();
      this.clearRuntimeAuthInvalidations();
    }
  }

  hasRuntimeAuthInvalidation(providerId: string): boolean {
    return this.runtimeAuthInvalidations.has(providerId);
  }

  /**
   * Synchronizes a live server-side authentication rejection (e.g. HTTP 401 / revoked session)
   * into Keyline's auth status cache so local session files with future `expiresAt` timestamps
   * do not keep reporting the provider as signed in.
   */
  reportRuntimeAuthFailure(provider: RuntimeProviderRecord, detail = "登录已失效，请重新授权"): boolean {
    const now = Date.now();
    const entry = findRuntimeCatalogEntry(provider);
    const slotMeta = getProviderSlotMeta(provider);
    const resolvedDetail = detail.trim() || "登录已失效，请重新授权";
    const preset = provider.preset ?? entry?.preset;

    if (preset === "codebuddy") {
      const local = readLocalCodeBuddySession(extendedEnv(slotMeta.env));
      const fingerprint = codeBuddySessionFingerprint(local);
      const existing = this.runtimeAuthInvalidations.get(provider.id);
      const cached = this.authCache.get(provider.id);
      if (
        existing
        && existing.fingerprint === fingerprint
        && existing.detail === resolvedDetail
        && cached?.status === "unauthenticated"
        && cached.detail === resolvedDetail
      ) {
        return false;
      }
      this.setRuntimeAuthInvalidation(provider.id, {
        ...(fingerprint ? { fingerprint } : {}),
        detail: resolvedDetail,
        invalidatedAt: now,
      });
    }

    this.setAuthCache(provider.id, {
      providerId: provider.id,
      preset,
      status: "unauthenticated",
      detail: resolvedDetail,
      checkedAt: now,
    });
    this.onProviderUpdated?.();
    return true;
  }

  async checkAuthStatus(provider: RuntimeProviderRecord, force = false): Promise<RuntimeAuthStateInfo> {
    const now = Date.now();
    const cached = this.authCache.get(provider.id);
    if (!force && cached && now - cached.checkedAt < 60_000) return cached;

    const entry = findRuntimeCatalogEntry(provider);
    const slotMeta = getProviderSlotMeta(provider);
    const providerExtraEnv = slotMeta.env;

    if (provider.available && provider.command && entry?.preset === "codebuddy") {
      const local = readLocalCodeBuddySession(extendedEnv(providerExtraEnv));
      const invalidation = this.runtimeAuthInvalidations.get(provider.id);
      if (invalidation) {
        const fingerprint = codeBuddySessionFingerprint(local);
        const stillSameRevokedCredential = Boolean(
          invalidation.fingerprint
          && fingerprint
          && fingerprint === invalidation.fingerprint
          && (local.kind === "api_key" || (local.kind === "session" && local.session.authenticated)),
        );
        if (stillSameRevokedCredential) {
          const info: RuntimeAuthStateInfo = {
            providerId: provider.id,
            preset: entry.preset,
            status: "unauthenticated",
            detail: invalidation.detail,
            checkedAt: now,
          };
          this.authCache.set(provider.id, info);
          return info;
        }
        this.deleteRuntimeAuthInvalidation(provider.id);
      }
      if (local.kind === "api_key") {
        const info: RuntimeAuthStateInfo = {
          providerId: provider.id,
          preset: entry.preset,
          status: "authenticated",
          detail: local.source === "auth_token" ? "Auth Token 已配置" : "API Key 已配置",
          checkedAt: now,
        };
        this.authCache.set(provider.id, info);
        return info;
      }
      const info: RuntimeAuthStateInfo = {
        providerId: provider.id,
        preset: entry.preset,
        status: "unauthenticated",
        detail: "请配置 WorkBuddy API Key 或 Auth Token",
        checkedAt: now,
      };
      this.authCache.set(provider.id, info);
      return info;
    }

    if (provider.available && (slotMeta.authMode === "api_key" || hasConfiguredApiKeyForEntry(entry, providerExtraEnv))) {
      const hasAnyEnv = Object.keys(providerExtraEnv).length > 0;
      const apiKeyState: RuntimeAuthStateInfo = {
        providerId: provider.id,
        preset: provider.preset,
        status: hasAnyEnv ? "authenticated" : "unauthenticated",
        detail: hasAnyEnv ? "API Key 已配置" : "尚未填写 API Key",
        checkedAt: now,
      };
      this.authCache.set(provider.id, apiKeyState);
      return apiKeyState;
    }

    const inFlightKey = JSON.stringify([
      provider.id,
      Boolean(provider.available),
      provider.command ?? "",
      provider.preset ?? "",
      slotMeta.authMode ?? "",
      slotMeta.isolatedDir ?? "",
      Object.entries(providerExtraEnv).sort(([a], [b]) => a.localeCompare(b)),
    ]);
    const existingInFlight = this.authInFlight.get(inFlightKey);
    if (existingInFlight) return existingInFlight.promise;

    const startEpoch = this.getAuthEpoch(provider.id);
    const promise = this.probeAuthStatus(provider, entry, slotMeta, now)
      .then(({ info, cacheable }) => {
        if (cacheable && this.getAuthEpoch(provider.id) === startEpoch) {
          this.authCache.set(provider.id, info);
        }
        return info;
      })
      .finally(() => {
        if (this.authInFlight.get(inFlightKey)?.promise === promise) {
          this.authInFlight.delete(inFlightKey);
        }
      });
    this.authInFlight.set(inFlightKey, { providerId: provider.id, promise });
    return promise;
  }

  private async probeAuthStatus(
    provider: RuntimeProviderRecord,
    entry: RuntimeCatalogEntry | undefined,
    slotMeta: ReturnType<typeof getProviderSlotMeta>,
    now: number,
  ): Promise<{ info: RuntimeAuthStateInfo; cacheable: boolean }> {
    const providerExtraEnv = slotMeta.env;

    if (provider.available && provider.command && entry?.preset === "opencode") {
      // OpenCode also provides models without an account. An empty list is not a login requirement.
      const executable = resolveExecutable(provider.command, extraPathsForCommand(provider.command, entry.preset));
      let status: RuntimeAuthStatus = "unknown";
      if (executable) {
        const res = await runExecFile(executable, ["--standalone", "auth", "list", "--format", "json"], 8_000, providerExtraEnv);
        try {
          const providers = JSON.parse(res.stdout);
          if (res.code === 0 && Array.isArray(providers) && providers.length) status = "authenticated";
        } catch { /* Older releases don't support structured output. */ }
      }
      return {
        info: { providerId: provider.id, preset: entry.preset, status, checkedAt: now },
        cacheable: true,
      };
    }

    if (provider.available && provider.command && (entry?.preset === "kimi" || entry?.preset === "copilot")) {
      const executable = resolveExecutable(provider.command, extraPathsForCommand(provider.command, entry.preset));
      const check = entry.preset === "kimi" ? checkKimiAuth : checkCopilotAuth;
      const status = executable
        ? await check(executable, extendedEnv(providerExtraEnv)).catch(() => "unknown" as const)
        : "unknown";
      return {
        info: { providerId: provider.id, preset: entry.preset, status, checkedAt: now },
        cacheable: true,
      };
    }

    if (provider.available && provider.command && entry?.preset === "codebuddy") {
      const executable = resolveExecutable(provider.command, extraPathsForCommand(provider.command, entry.preset));
      const env = extendedEnv(providerExtraEnv);
      const state = executable ? await inspectCodeBuddy(executable, env).catch(() => undefined) : undefined;
      return {
        info: {
          providerId: provider.id, preset: entry.preset, checkedAt: now,
          status: !state ? "unknown" : state.authenticated ? "authenticated" : "unauthenticated",
        },
        cacheable: true,
      };
    }

    if (!provider.available || !provider.command || !entry?.authSpec?.statusArgs?.length) {
      if (provider.available && slotMeta.authMode === "oauth_isolated" && slotMeta.isolatedDir) {
        const inferred = checkIsolatedOAuthDirCreds(provider.preset ?? entry?.preset, slotMeta.isolatedDir);
        return {
          info: {
            providerId: provider.id,
            preset: provider.preset,
            status: inferred,
            ...(inferred === "unauthenticated" ? { detail: "独立账号尚未登录" } : {}),
            checkedAt: now,
          },
          cacheable: true,
        };
      }
      return {
        info: {
          providerId: provider.id,
          preset: provider.preset,
          status: "unknown",
          checkedAt: now,
        },
        cacheable: true,
      };
    }

    const executable = resolveExecutable(provider.command, extraPathsForCommand(provider.command, provider.preset));
    if (!executable) {
      return {
        info: {
          providerId: provider.id,
          preset: provider.preset,
          status: "unknown",
          checkedAt: now,
        },
        cacheable: false,
      };
    }

    if (entry.preset === "amp" && (providerExtraEnv.AMP_API_KEY ?? process.env.AMP_API_KEY)?.trim()) {
      return {
        info: { providerId: provider.id, preset: entry.preset, status: "authenticated", checkedAt: now },
        cacheable: false,
      };
    }
    const timeout = entry.preset === "doubao" || entry.preset === "qoder" ? 20_000 : AUTH_PROBE_TIMEOUT_MS;
    const res = await runExecFile(executable, entry.authSpec.statusArgs, timeout, providerExtraEnv);
    if (entry.preset === "grok" || entry.preset === "qoder" || entry.preset === "amp") {
      // These CLIs exit successfully even when signed out. Never forward account data.
      let status: RuntimeAuthStatus = "unknown";
      try {
        const payload = JSON.parse(res.stdout);
        let flag: unknown;
        if (entry.preset === "grok") flag = payload.isAuthenticated;
        if (entry.preset === "qoder") flag = payload.logged_in;
        if (entry.preset === "amp" && Array.isArray(payload.accounts)) {
          flag = payload.accounts.some((account: { active?: boolean } | null) => account && account.active !== false);
        }
        if (res.code === 0 && typeof flag === "boolean") status = flag ? "authenticated" : "unauthenticated";
      } catch { /* Incomplete output is not evidence of a login. */ }
      return {
        info: { providerId: provider.id, preset: entry.preset, status, checkedAt: now },
        cacheable: true,
      };
    }
    const parsed = parseAuthStatusOutput(res.code, res.stdout, res.stderr);
    if (entry.preset === "agy" && res.code === 0 && parsed.status === "unknown") parsed.status = "authenticated";
    if (entry.preset === "doubao" && /auth_unavailable|设备注册失败/i.test(res.stdout + res.stderr)) {
      parsed.status = "unknown";
      parsed.detail = "无法连接豆包工作，请检查网络和本机访问权限后重试。";
    }
    return {
      info: {
        providerId: provider.id,
        preset: provider.preset,
        status: parsed.status,
        ...(parsed.detail ? { detail: parsed.detail } : {}),
        checkedAt: now,
      },
      cacheable: true,
    };
  }

  async checkAuthStatuses(providers: readonly RuntimeProviderRecord[], force = false): Promise<RuntimeAuthStateInfo[]> {
    const active = providers.filter((p) => p.available);
    // Strict compliance: serialize auth checks within the same vendor preset so multiple slots
    // never hit the same upstream vendor concurrently from one machine/IP, while keeping
    // cross-vendor probes parallel for fast settings load.
    const groups = new Map<string, Array<{ index: number; provider: RuntimeProviderRecord }>>();
    active.forEach((provider, index) => {
      const key = (provider.preset ?? findRuntimeCatalogEntry(provider)?.preset ?? provider.id).toLowerCase();
      const bucket = groups.get(key) ?? [];
      bucket.push({ index, provider });
      groups.set(key, bucket);
    });
    const results = new Array<RuntimeAuthStateInfo>(active.length);
    await Promise.all(
      [...groups.values()].map(async (bucket) => {
        for (const item of bucket) {
          results[item.index] = await this.checkAuthStatus(item.provider, force);
        }
      }),
    );
    return results;
  }

  private async resolveInstallCommand(
    entry: RuntimeCatalogEntry,
    action: "install" | "upgrade",
    existing?: RuntimeProviderRecord,
    options: { managedNpm?: boolean } = {},
  ): Promise<CliInstallPlan> {
    const spec = entry.packageSpec;
    if (!spec || !canAutoInstallRuntime(entry, process.platform === "win32")) {
      if (process.platform === "win32") {
        throw new Error(`「${entry.shortName}」不支持在 Windows 上自动安装，请通过官方渠道安装后指定可执行文件路径。`);
      }
      throw new Error(`「${entry.shortName}」暂不支持自动安装，请参考安装命令手动安装。`);
    }

    const formula = entry.preset === "opencode" ? "anomalyco/tap/opencode-v2"
      : entry.preset === "crush" ? "charmbracelet/tap/crush" : undefined;
    if (formula && process.platform !== "win32" && !resolveExecutable("npm") && resolveExecutable("brew")) {
      return resolveCliPackageInstallPlan({
        manager: "homebrew", packageName: formula, action, npmMode: "isolated_prefix",
        managedPrefixDir: managedNpmPrefixDir(this.dataDir),
      });
    }
    // New machines may have no package manager. Prefer the vendor's native
    // installer in that case, using the same HTTPS script path as other CLIs.
    const nativeFallback = spec.manager === "npm" && spec.scriptUrl && process.platform !== "win32"
      && (entry.preset === "kimi" || (!findManagedNpmCli() && !resolveExecutable("npm")));
    if (spec.manager === "script" || nativeFallback) {
      const scriptUrl = spec.scriptUrl;
      if (!scriptUrl || !scriptUrl.startsWith("https://")) {
        throw new Error(`「${entry.shortName}」缺少有效的官方安装脚本地址。`);
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), SCRIPT_FETCH_TIMEOUT_MS);
      timer.unref();
      let scriptBody = "";
      try {
        const res = await this.fetchImpl(scriptUrl, {
          headers: { "User-Agent": "Keyline-Runtime-Installer/0.4" },
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`下载官方安装脚本失败（HTTP ${res.status}）。`);
        }
        scriptBody = await res.text();
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          throw new Error("下载官方安装脚本超时，请检查网络连接或代理配置。");
        }
        throw err instanceof Error ? err : new Error("无法下载官方安装脚本。");
      } finally {
        clearTimeout(timer);
      }

      if (!scriptBody.trim() || Buffer.byteLength(scriptBody, "utf8") > MAX_INSTALL_SCRIPT_BYTES) {
        throw new Error("下载到的官方安装脚本内容异常或体积超限。");
      }
      // Vendor installers can replace unrelated commands on the user's PATH.
      // Give them an isolated home and only register the specific binary we verified.
      let managed: Pick<CliInstallPlan, "env" | "installedExecutable" | "installScope"> = {};
      if (entry.preset === "grok" || entry.preset === "kimi" || entry.preset === "amp") {
        const home = join(this.dataDir, "runtimes", entry.preset);
        mkdirSync(home, { recursive: true, mode: 0o700 });
        const env: Record<string, string> = {
          HOME: home, XDG_CONFIG_HOME: join(home, ".config"), ZDOTDIR: home,
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        };
        let bin = join(home, "bin");
        if (entry.preset === "grok") {
          env.GROK_HOME = join(home, ".grok");
          env.CURSOR_CONFIG_DIR = join(home, ".cursor");
          bin = join(home, ".local", "bin");
        } else if (entry.preset === "amp") {
          env.AMP_HOME = join(home, ".amp");
          bin = join(env.AMP_HOME, "bin");
        } else {
          env.KIMI_INSTALL_DIR = home;
          env.KIMI_CODE_HOME = join(home, ".kimi-code");
          env.KIMI_NO_MODIFY_PATH = "1";
        }
        managed = {
          installScope: "managed", installedExecutable: join(bin, entry.command), env,
        };
      }
      const tempScript = join(tmpdir(), `keyline-install-${entry.preset}-${randomUUID().slice(0, 8)}.sh`);
      writeFileSync(tempScript, scriptBody, { encoding: "utf8", mode: 0o700 });
      const firstLine = scriptBody.split(/\r?\n/, 1)[0] ?? "";
      const preferBash = /bash/i.test(firstLine) || /bash/i.test(entry.installHint);
      const shell = preferBash
        ? (resolveExecutable("bash") ?? "/bin/bash")
        : (resolveExecutable("sh") ?? "/bin/sh");
      return {
        executable: shell,
        args: [tempScript, ...(spec.installFlags ?? [])],
        manager: "script",
        commandLine: nativeFallback ? `curl -fsSL ${scriptUrl} | ${preferBash ? "bash" : "sh"}` : entry.installHint,
        cleanupPath: tempScript,
        ...managed,
      };
    }

    if (!spec.packageName) {
      throw new Error(`「${entry.shortName}」暂不支持自动安装，请参考安装命令手动安装。`);
    }

    if (spec.manager === "npm" || spec.manager === "pypi" || spec.manager === "homebrew") {
      return resolveCliPackageInstallPlan({
        manager: spec.manager,
        packageName: spec.packageName,
        action,
        installFlags: spec.installFlags,
        // First-use installations should not depend on global write access or
        // replace a command outside Keyline. Settings keeps the original policy.
        npmMode: options.managedNpm || entry.preset === "kimi"
          || (entry.preset === "codebuddy" && action === "install")
          ? "isolated_prefix"
          : "auto_global_or_managed",
        managedPrefixDir: managedNpmPrefixDir(this.dataDir),
        managedPrefixLabel: "<Keyline 托管目录>",
        existingCommandPath: existing?.command,
      });
    }

    throw new Error(`暂不支持自动安装 ${entry.shortName}。`);
  }

  async startInstallOrUpgrade(
    preset: RuntimePreset,
    existing?: RuntimeProviderRecord,
    options: { managedNpm?: boolean } = {},
  ): Promise<RuntimeInstallJob> {
    const entry = RUNTIME_CATALOG_BY_PRESET.get(preset);
    if (!entry) throw new Error(`未找到引擎预设：${preset}`);

    const action = existing?.available ? "upgrade" : "install";
    const providerId = existing?.id ?? entry.id;
    // Reuse an already-running job for the same preset to prevent duplicate concurrent installs.
    for (const active of this.installJobs.values()) {
      if (active.record.preset === preset && active.record.status === "running") {
        return active.snapshot();
      }
    }

    if (this.preparingInstalls.has(preset)) throw new Error("此工具的安装任务正在准备，请稍后重试。");
    this.preparingInstalls.add(preset);
    let plan: CliInstallPlan;
    try {
      plan = await this.resolveInstallCommand(entry, action, existing, options);
    } finally {
      this.preparingInstalls.delete(preset);
    }
    const jobId = `rtjob:${randomUUID().slice(0, 12)}`;
    const record: RuntimeInstallJob = {
      jobId,
      preset: entry.preset,
      providerId,
      name: entry.shortName,
      action,
      manager: plan.manager,
      ...(plan.installScope ? { installScope: plan.installScope } : {}),
      commandLine: plan.commandLine,
      status: "running",
      logs: [`$ ${plan.commandLine}`],
      startedAt: Date.now(),
    };

    const handle = spawnCliInstallJob<RuntimeInstallJob>({
      record,
      plan,
      timeoutMs: CLI_INSTALL_TIMEOUT_MS,
      maxLogLines: CLI_INSTALL_MAX_LOG_LINES,
      onVerifyAfterExit: async () => {
        setExtraRuntimeBinDirs([managedNpmBinDir(this.dataDir)]);
        clearLoginShellPathCache();

        const candidateCommands = [entry.command, ...(entry.fallbackCommands ?? [])];
        let resolvedPath: string | undefined;
        // If installed in Keyline managed npm prefix, prioritize that exact binary
        if (plan.installedExecutable) {
          resolvedPath = resolveExecutable(plan.installedExecutable);
        } else if (plan.installScope === "managed") {
          const managedBin = managedNpmBinDir(this.dataDir);
          for (const cmd of candidateCommands) {
            const p = join(managedBin, process.platform === "win32" ? `${cmd}.cmd` : cmd);
            if (existsSync(p)) {
              resolvedPath = p;
              break;
            }
          }
        }
        if (!resolvedPath && !plan.installedExecutable && entry.preset !== "kimi") {
          for (const cmd of candidateCommands) {
            resolvedPath = resolveExecutable(cmd, extraPathsForCommand(cmd, entry.preset));
            if (resolvedPath) break;
          }
        }

        if (!resolvedPath) {
          return {
            ok: false,
            error: `安装命令已完成，但未能找到「${entry.command}」可执行文件。请检查 PATH 或手动指定路径。`,
          };
        }

        const { launched, version: detectedVersion } = await probeRuntimeCommand(resolvedPath);
        if (entry.preset === "kimi" && !isKimiCodeVersion(detectedVersion)) {
          return { ok: false, error: "未能启动新版 Kimi Code，请检查安装环境后重试。" };
        }
        if ((process.platform === "win32" || plan.installedExecutable) && !launched) {
          return { ok: false, error: `安装后无法启动「${entry.shortName}」，请检查可执行文件及其依赖。` };
        }
        const defaults = BUILTIN_CLI_PRESETS[entry.preset];
        const existingConfig = existing?.config && typeof existing.config === "object" ? { ...existing.config } : undefined;
        const wasSyncedPlaceholder = existingConfig?.syncedPlaceholder === true;
        if (existingConfig) delete existingConfig.syncedPlaceholder;
        const baseConfig = wasSyncedPlaceholder
          ? { ...defaults.config, ...existingConfig }
          : { ...(existingConfig ?? defaults.config) };
        const saved = this.onProviderUpsert({
          id: existing?.id ?? entry.id,
          name: existing?.name ?? entry.name,
          kind: defaults.kind,
          preset: entry.preset,
          command: resolvedPath,
          config: { ...baseConfig, ...(plan.installedExecutable ? { manualCommand: true } : {}) },
          available: true,
          ...(detectedVersion ? { detectedVersion } : {}),
          lastCheckedAt: Date.now(),
        });
        this.updateCache.delete(saved.id);
        this.invalidateAuthCache(saved.id);
        this.onProviderUpdated?.();

        return {
          ok: true,
          installedPath: resolvedPath,
          ...(detectedVersion ? { detectedVersion } : {}),
        };
      },
    });

    this.installJobs.set(jobId, handle);
    return handle.snapshot();
  }

  getInstallJob(jobId: string): RuntimeInstallJob | null {
    const job = this.installJobs.get(jobId);
    if (!job) return null;
    return job.snapshot();
  }

  listInstallJobs(options?: { activeOnly?: boolean }): RuntimeInstallJob[] {
    const activeOnly = Boolean(options?.activeOnly);
    const items: RuntimeInstallJob[] = [];
    for (const job of this.installJobs.values()) {
      if (activeOnly && job.record.status !== "running") continue;
      items.push(job.snapshot());
    }
    return items.sort((a, b) => {
      if (a.status === "running" && b.status !== "running") return -1;
      if (b.status === "running" && a.status !== "running") return 1;
      return b.startedAt - a.startedAt;
    });
  }

  cancelInstallJob(jobId: string): RuntimeInstallJob | null {
    const job = this.installJobs.get(jobId);
    if (!job) return null;
    return job.cancel("已取消安装。");
  }

  private resolveManagedInstallKind(provider?: Pick<RuntimeProviderRecord, "command" | "preset">): "npm" | "script" | null {
    const rawCmd = provider?.command?.trim();
    if (!rawCmd || !isAbsolute(rawCmd)) return null;
    const normalized = resolve(localRuntimePath(rawCmd));
    const npmPrefix = resolve(managedNpmPrefixDir(this.dataDir));
    const relNpm = relative(npmPrefix, normalized);
    if (relNpm && !isAbsolute(relNpm) && relNpm !== ".." && !relNpm.startsWith(`..${sep}`)) {
      return "npm";
    }
    const preset = provider?.preset?.trim();
    if (preset) {
      const scriptRoot = resolve(join(this.dataDir, "runtimes", preset));
      const relScript = relative(scriptRoot, normalized);
      if (relScript && !isAbsolute(relScript) && relScript !== ".." && !relScript.startsWith(`..${sep}`)) {
        return "script";
      }
    }
    return null;
  }

  isManagedInstall(provider?: Pick<RuntimeProviderRecord, "command" | "preset">): boolean {
    return this.resolveManagedInstallKind(provider) !== null;
  }

  async uninstallManaged(
    preset: RuntimePreset,
    provider?: RuntimeProviderRecord,
  ): Promise<{ uninstalled: boolean; scope?: "npm" | "script"; detail?: string }> {
    const entry = RUNTIME_CATALOG_BY_PRESET.get(preset);
    const kind = this.resolveManagedInstallKind(provider ?? (entry ? { preset: entry.preset, command: undefined } : undefined));
    if (!kind) {
      return { uninstalled: false, detail: "该引擎并非由 Keyline 托管安装，仅从列表移除。" };
    }
    if (kind === "script") {
      const runtimesRoot = resolve(join(this.dataDir, "runtimes"));
      const target = resolve(join(runtimesRoot, preset));
      if (!target.startsWith(`${runtimesRoot}${sep}`)) {
        return { uninstalled: false, detail: "托管目录路径超出预期范围。" };
      }
      if (existsSync(target)) {
        rmSync(target, { recursive: true, force: true });
      }
      clearLoginShellPathCache();
      return { uninstalled: true, scope: "script" };
    }

    const packageName = entry?.packageSpec?.manager === "npm" ? entry.packageSpec.packageName : undefined;
    if (!packageName) {
      return { uninstalled: false, detail: "缺少托管 npm 包名，无法自动卸载。" };
    }
    const prefix = managedNpmPrefixDir(this.dataDir);
    if (!existsSync(prefix)) {
      return { uninstalled: true, scope: "npm" };
    }
    const managedNpmCli = findManagedNpmCli();
    let res: { code: number | null; stdout: string; stderr: string };
    if (managedNpmCli) {
      res = await runExecFile(
        process.execPath,
        [managedNpmCli, "uninstall", "--prefix", prefix, "--no-audit", "--no-fund", packageName],
        60_000,
      );
    } else {
      const npmBin = resolveExecutable("npm");
      if (!npmBin) {
        throw new Error("未找到 npm，无法卸载 Keyline 托管安装的 CLI。");
      }
      res = await runExecFile(
        npmBin,
        ["uninstall", "--prefix", prefix, "--no-audit", "--no-fund", packageName],
        60_000,
      );
    }
    clearLoginShellPathCache();
    if (res.code !== 0) {
      const detail = stripAnsi(`${res.stderr}\n${res.stdout}`).trim().split(/\r?\n/).find(Boolean);
      throw new Error(detail ? `卸载托管 CLI 失败：${detail}` : "卸载托管 CLI 失败。");
    }
    return { uninstalled: true, scope: "npm" };
  }

  private clearManagedIsolatedSlotAuth(
    entry: RuntimeCatalogEntry,
    provider?: RuntimeProviderRecord,
  ): boolean {
    if (!provider) return false;
    const slotMeta = getProviderSlotMeta(provider);
    if (slotMeta.authMode !== "oauth_isolated" || !slotMeta.isolatedDir || !entry.multiSlotSpec?.oauthIsolation) {
      return false;
    }
    const removed = removeIsolatedSlotDirIfManaged(this.dataDir, slotMeta.isolatedDir);
    ensureIsolatedSlotDir({
      dataDir: this.dataDir,
      slotId: provider.id,
      oauthSpec: entry.multiSlotSpec.oauthIsolation,
      existingDir: slotMeta.isolatedDir,
    });
    return removed;
  }

  async logout(
    preset: RuntimePreset,
    provider?: RuntimeProviderRecord,
  ): Promise<RuntimeLogoutResult> {
    const entry = RUNTIME_CATALOG_BY_PRESET.get(preset);
    if (!entry) throw new Error(`未找到引擎预设：${preset}`);
    const authSpec = entry.authSpec;
    const targetProviderId = provider?.id ?? entry.id;

    for (const existing of this.loginJobs.values()) {
      if (existing.record.providerId === targetProviderId && existing.record.status === "running") {
        this.cancelLoginJob(existing.record.jobId);
      }
    }

    const slotMeta = provider ? getProviderSlotMeta(provider) : undefined;
    const isIsolatedOAuth = Boolean(
      provider && slotMeta?.authMode === "oauth_isolated" && entry.multiSlotSpec?.oauthIsolation,
    );

    if (!authSpec) {
      throw new Error(`「${entry.shortName}」使用 API Key 或本机配置，无需退出账号登录。`);
    }

    const rawCmd = provider?.command?.trim() || entry.command;
    const executable = resolveExecutable(rawCmd, extraPathsForCommand(rawCmd, entry.preset));
    if (!executable) {
      throw new Error(`尚未检测到「${entry.shortName}」可执行文件，请先安装或指定路径。`);
    }

    const extraEnv: Record<string, string> = {
      ...(provider ? extractProviderConfigEnv(provider) : {}),
    };
    if (isIsolatedOAuth && provider && entry.multiSlotSpec?.oauthIsolation) {
      const ensured = ensureIsolatedSlotDir({
        dataDir: this.dataDir,
        slotId: provider.id,
        oauthSpec: entry.multiSlotSpec.oauthIsolation,
        existingDir: slotMeta?.isolatedDir,
      });
      Object.assign(extraEnv, ensured.env);
    }

    if (preset === "codebuddy") {
      await logoutCodeBuddy(executable, extendedEnv(extraEnv));
      this.deleteRuntimeAuthInvalidation(targetProviderId);
      this.setAuthCache(targetProviderId, {
        providerId: targetProviderId,
        preset,
        status: "unauthenticated",
        checkedAt: Date.now(),
      });
      this.onProviderUpdated?.();
      return { providerId: targetProviderId, preset, loggedOut: true };
    }

    if (authSpec.logoutArgs?.length) {
      let res = await runExecFile(executable, authSpec.logoutArgs, 15_000, extraEnv);
      if (res.code !== 0 && authSpec.fallbackLogoutArgs?.length) {
        const retry = await runExecFile(executable, authSpec.fallbackLogoutArgs, 15_000, extraEnv);
        if (retry.code === 0) res = retry;
      }
      const clearedIsolatedDir = isIsolatedOAuth ? this.clearManagedIsolatedSlotAuth(entry, provider) : false;
      if (res.code === 0 || clearedIsolatedDir) {
        this.setAuthCache(targetProviderId, {
          providerId: targetProviderId,
          preset,
          status: "unauthenticated",
          checkedAt: Date.now(),
        });
        this.onProviderUpdated?.();
        return {
          providerId: targetProviderId,
          preset,
          loggedOut: true,
          ...(clearedIsolatedDir ? { clearedIsolatedDir: true } : {}),
        };
      }

      // Some CLIs exit non-zero when already logged out. Re-probe before failing.
      this.invalidateAuthCache(targetProviderId);
      if (provider) {
        const checked = await this.checkAuthStatus(provider, true).catch(() => undefined);
        if (checked?.status === "unauthenticated") {
          this.onProviderUpdated?.();
          return { providerId: targetProviderId, preset, loggedOut: true };
        }
      }

      const detail = stripAnsi(`${res.stderr}\n${res.stdout}`).trim().split(/\r?\n/).find(Boolean)?.slice(0, 200);
      if (authSpec.logoutTerminalCommand) {
        return {
          providerId: targetProviderId,
          preset,
          loggedOut: false,
          requiresTerminal: true,
          terminalCommand: authSpec.logoutTerminalCommand,
          ...(detail ? { detail } : {}),
        };
      }
      throw new Error(detail ? `退出「${entry.shortName}」登录失败：${detail}` : `退出「${entry.shortName}」登录失败。`);
    }

    if (isIsolatedOAuth) {
      const clearedIsolatedDir = this.clearManagedIsolatedSlotAuth(entry, provider);
      this.setAuthCache(targetProviderId, {
        providerId: targetProviderId,
        preset,
        status: "unauthenticated",
        checkedAt: Date.now(),
      });
      this.onProviderUpdated?.();
      return {
        providerId: targetProviderId,
        preset,
        loggedOut: true,
        ...(clearedIsolatedDir ? { clearedIsolatedDir: true } : {}),
      };
    }

    this.invalidateAuthCache(targetProviderId);
    return {
      providerId: targetProviderId,
      preset,
      loggedOut: false,
      requiresTerminal: true,
      terminalCommand: authSpec.logoutTerminalCommand ?? authSpec.terminalCommand,
    };
  }

  startLogin(
    preset: RuntimePreset,
    provider?: RuntimeProviderRecord,
    codeBuddySite: CodeBuddySite = "internal",
    kimiRegion: "global" | "mainland-cn" = "mainland-cn",
    options?: { reauth?: boolean },
  ): RuntimeLoginJob {
    const entry = RUNTIME_CATALOG_BY_PRESET.get(preset);
    if (!entry) throw new Error(`未找到引擎预设：${preset}`);
    const authSpec = entry.authSpec;
    if (!authSpec) throw new Error(`「${entry.shortName}」无需单独命令行登录。`);

    const rawCmd = provider?.command?.trim() || entry.command;
    const executable = resolveExecutable(rawCmd, extraPathsForCommand(rawCmd, entry.preset));
    if (!executable) {
      throw new Error(`尚未检测到「${entry.shortName}」可执行文件，请先安装或指定路径。`);
    }

    const reauth = Boolean(options?.reauth);
    const slotMeta = provider ? getProviderSlotMeta(provider) : undefined;
    const loginExtraEnv: Record<string, string> = {
      ...(provider ? extractProviderConfigEnv(provider) : {}),
    };
    if (provider && slotMeta?.authMode === "oauth_isolated" && entry.multiSlotSpec?.oauthIsolation) {
      const ensured = ensureIsolatedSlotDir({
        dataDir: this.dataDir,
        slotId: provider.id,
        oauthSpec: entry.multiSlotSpec.oauthIsolation,
        existingDir: slotMeta.isolatedDir,
      });
      Object.assign(loginExtraEnv, ensured.env);
    }

    const args = authSpec.mode === "device_or_qr" && authSpec.qrLoginArgs?.length
      ? [...authSpec.qrLoginArgs]
      : (authSpec.loginArgs ? [...authSpec.loginArgs] : []);
    if (preset === "kimi") args.push("--region", kimiRegion);
    const displayCmd = args.length > 0 ? `${entry.command} ${args.join(" ")}` : entry.command;
    const targetProviderId = provider?.id ?? entry.id;

    // Cancel any existing running login job for this specific slot provider
    for (const existing of this.loginJobs.values()) {
      if (existing.record.providerId === targetProviderId && existing.record.status === "running") {
        this.cancelLoginJob(existing.record.jobId);
      }
    }

    const jobId = `rtlogin:${randomUUID().slice(0, 12)}`;
    const record: RuntimeLoginJob = {
      jobId,
      preset: entry.preset,
      providerId: targetProviderId,
      name: slotMeta?.slotLabel ? `${entry.shortName} · ${slotMeta.slotLabel}` : entry.shortName,
      mode: authSpec.mode,
      ...(authSpec.mode === "browser_oauth" ? { opensBrowser: true } : {}),
      commandLine: displayCmd,
      status: "running",
      logs: [],
      startedAt: Date.now(),
    };

    if (preset === "codebuddy") {
      const controller = new AbortController();
      const effectiveReauth = reauth || this.runtimeAuthInvalidations.has(targetProviderId);
      record.opensBrowser = true;
      this.loginJobs.set(jobId, { record, controller });
      void signInCodeBuddy(executable, extendedEnv(loginExtraEnv), {
        site: codeBuddySite, signal: controller.signal, reauth: effectiveReauth,
        onUrl: url => { if (record.status === "running") record.authUrl = url; },
      }).then(() => {
        if (record.status !== "running") return;
        record.status = "succeeded";
        record.finishedAt = Date.now();
        delete record.authUrl;
        this.deleteRuntimeAuthInvalidation(record.providerId);
        this.setAuthCache(record.providerId, {
          providerId: record.providerId, preset, status: "authenticated", checkedAt: Date.now(),
        });
        this.onProviderUpdated?.();
      }, failure => {
        if (record.status !== "running") return;
        record.status = "failed";
        record.finishedAt = Date.now();
        delete record.authUrl;
        record.error = failure instanceof Error ? failure.message : "WorkBuddy 登录失败，请重试。";
      });
      return { ...record, logs: [] };
    }

    const privateAuth = authSpec.mode === "browser_oauth";
    const clearPrivateAuth = () => {
      if (!privateAuth) return;
      delete record.authUrl;
      delete record.deviceCode;
    };
    const appendOutput = (chunk: string) => {
      if (record.status !== "running") return;
      const clean = stripAnsi(chunk);
      for (const raw of clean.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        if (!privateAuth) record.logs.push(line.slice(0, 400));
        if (record.logs.length > 120) {
          record.logs.splice(0, record.logs.length - 120);
        }
        const signals = parseLoginLineSignals(line);
        if (signals.authUrl && !record.authUrl) record.authUrl = signals.authUrl;
        if (signals.deviceCode) record.deviceCode = signals.deviceCode;
        if (signals.qrPath && !record.qrDataUrl) {
          const dataUrl = readQrPngAsDataUrl(signals.qrPath);
          if (dataUrl) record.qrDataUrl = dataUrl;
        }
      }
    };

    const job: InternalLoginJob = { record };
    this.loginJobs.set(jobId, job);

    const launchLoginChild = () => {
      if (record.status !== "running") return;
      const child = spawnRuntime(executable, args, {
        env: extendedEnv(loginExtraEnv),
        stdio: ["pipe", "pipe", "pipe"],
      });
      job.child = child;

      child.stdout?.on("data", (buf) => appendOutput(String(buf)));
      child.stderr?.on("data", (buf) => appendOutput(String(buf)));

      job.timer = setTimeout(() => {
        if (record.status !== "running") return;
        record.status = "failed";
        record.error = "等待登录授权超时，请重新登录。";
        clearPrivateAuth();
        record.finishedAt = Date.now();
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
      }, LOGIN_TIMEOUT_MS);
      job.timer.unref();

      child.once("error", (err) => {
        if (job.timer) clearTimeout(job.timer);
        if (record.status !== "running") return;
        record.status = "failed";
        record.error = err.message || "无法启动登录进程。";
        clearPrivateAuth();
        record.finishedAt = Date.now();
      });

      child.once("close", (code) => {
        if (job.timer) clearTimeout(job.timer);
        if (record.status !== "running") return;
        clearPrivateAuth();
        if (code === 0) {
          record.status = "succeeded";
          record.finishedAt = Date.now();
          this.setAuthCache(record.providerId, {
            providerId: record.providerId,
            preset: entry.preset,
            status: "authenticated",
            checkedAt: Date.now(),
          });
          this.onProviderUpdated?.();
        } else {
          record.status = "failed";
          const tail = [...record.logs].reverse().find(Boolean);
          record.error = tail || `登录进程未完成（退出码 ${code ?? -1}）。`;
          record.finishedAt = Date.now();
        }
      });
    };

    const shouldLogoutBeforeReauth = reauth && (
      Boolean(authSpec.logoutArgs?.length)
      || Boolean(provider && slotMeta?.authMode === "oauth_isolated" && entry.multiSlotSpec?.oauthIsolation)
    );
    if (shouldLogoutBeforeReauth) {
      void (async () => {
        try {
          if (authSpec.logoutArgs?.length) {
            const out = await runExecFile(executable, authSpec.logoutArgs, 10_000, loginExtraEnv);
            if (out.code !== 0 && authSpec.fallbackLogoutArgs?.length) {
              await runExecFile(executable, authSpec.fallbackLogoutArgs, 10_000, loginExtraEnv);
            }
          }
          if (provider && slotMeta?.authMode === "oauth_isolated" && entry.multiSlotSpec?.oauthIsolation) {
            this.clearManagedIsolatedSlotAuth(entry, provider);
          }
          this.invalidateAuthCache(targetProviderId);
        } catch {
          // Best-effort logout before re-auth; still proceed to fresh login.
        }
        launchLoginChild();
      })();
    } else {
      launchLoginChild();
    }

    return { ...record, logs: [...record.logs] };
  }

  getLoginJob(jobId: string): RuntimeLoginJob | null {
    const job = this.loginJobs.get(jobId);
    if (!job) return null;
    return { ...job.record, logs: [...job.record.logs] };
  }

  cancelLoginJob(jobId: string): RuntimeLoginJob | null {
    const job = this.loginJobs.get(jobId);
    if (!job) return null;
    if (job.record.status === "running") {
      if (job.timer) clearTimeout(job.timer);
      job.record.status = "cancelled";
      job.record.finishedAt = Date.now();
      job.controller?.abort();
      delete job.record.authUrl;
      delete job.record.deviceCode;
      delete job.record.qrDataUrl;
      try { job.child?.kill("SIGTERM"); } catch { /* ignore */ }
    }
    return { ...job.record, logs: [...job.record.logs] };
  }

  /** Resolves the exact executable + login/logout args + isolated env for explicit Terminal fallback on TUI-only CLIs. */
  resolveTerminalLoginCommand(
    preset: RuntimePreset,
    provider?: RuntimeProviderRecord,
    action: "login" | "logout" = "login",
  ): { executable: string; args: string[]; display: string; env?: Record<string, string> } {
    const entry = RUNTIME_CATALOG_BY_PRESET.get(preset);
    if (!entry?.authSpec) throw new Error(`未找到「${preset}」的登录配置。`);
    const rawCmd = provider?.command?.trim() || entry.command;
    const executable = resolveExecutable(rawCmd, extraPathsForCommand(rawCmd, entry.preset));
    if (!executable) {
      throw new Error(`未检测到「${entry.shortName}」可执行文件，请先安装。`);
    }
    const slotMeta = provider ? getProviderSlotMeta(provider) : undefined;
    const extraEnv: Record<string, string> = {
      ...(provider ? extractProviderConfigEnv(provider) : {}),
    };
    if (provider && slotMeta?.authMode === "oauth_isolated" && entry.multiSlotSpec?.oauthIsolation) {
      const ensured = ensureIsolatedSlotDir({
        dataDir: this.dataDir,
        slotId: provider.id,
        oauthSpec: entry.multiSlotSpec.oauthIsolation,
        existingDir: slotMeta.isolatedDir,
      });
      Object.assign(extraEnv, ensured.env);
    }

    const rawTemplate = action === "logout"
      ? (entry.authSpec.logoutTerminalCommand ?? entry.authSpec.terminalCommand)
      : entry.authSpec.terminalCommand;
    const parts = rawTemplate.trim().split(/\s+/);
    const args = parts.slice(1);
    const envEntries = Object.entries(extraEnv);
    if (process.platform === "win32") {
      // Keep environment values out of the copyable PowerShell command.
      const command = windowsNodeCommand(executable, args);
      return {
        ...command,
        display: "& " + [command.executable, ...command.args].map(s => "'" + s.replaceAll("'", "''") + "'").join(" "),
        ...(envEntries.length ? { env: extraEnv } : {}),
      };
    }
    const envPrefix = envEntries.length > 0
      ? `${envEntries.map(([k, v]) => `${k}=${shellQuotePosix(v)}`).join(" ")} `
      : "";
    return {
      executable,
      args,
      display: `${envPrefix}${rawTemplate}`,
      ...(envEntries.length > 0 ? { env: extraEnv } : {}),
    };
  }

  shutdown(): void {
    for (const job of this.installJobs.values()) {
      job.dispose();
    }
    for (const job of this.loginJobs.values()) {
      if (job.timer) clearTimeout(job.timer);
      job.controller?.abort();
      try { job.child?.kill("SIGTERM"); } catch { /* ignore */ }
    }
    this.installJobs.clear();
    this.loginJobs.clear();
    this.authInFlight.clear();
    this.runtimeAuthInvalidations.clear();
  }
}
