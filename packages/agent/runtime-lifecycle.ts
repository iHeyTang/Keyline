import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  RuntimeAuthStateInfo,
  RuntimeAuthStatus,
  RuntimeInstallJob,
  RuntimeLoginJob,
  RuntimePackageManager,
  RuntimePreset,
  RuntimeProviderInput,
  RuntimeProviderRecord,
  RuntimeUpdateInfo,
} from "./protocol.ts";
import {
  BUILTIN_CLI_PRESETS,
  clearLoginShellPathCache,
  extendedEnv,
  extraPathsForCommand,
  resolveExecutable,
  runVersionProbe,
  setExtraRuntimeBinDirs,
} from "./runtime-adapter.ts";
import {
  RUNTIME_CATALOG_BY_PRESET,
  findRuntimeCatalogEntry,
  type RuntimeCatalogEntry,
} from "./runtime-catalog.ts";

const UPDATE_CACHE_TTL_MS = 15 * 60 * 1000;
const REGISTRY_TIMEOUT_MS = 8_000;
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const AUTH_PROBE_TIMEOUT_MS = 6_000;
const MAX_JOB_LOG_LINES = 240;
const MAX_QR_IMAGE_BYTES = 256 * 1024;
const MAX_INSTALL_SCRIPT_BYTES = 2 * 1024 * 1024;
const SCRIPT_FETCH_TIMEOUT_MS = 30_000;

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "").replace(/\r/g, "");
}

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
    /not logged in|unauthenticated|authentication required|please (?:use \/login|sign in|log ?in)|not signed in|no active session|login required|未登录|请先登录/i.test(lower)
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

  const explicitCode = /(?:code|验证码|授权码)\s*[:：]?\s*([A-Z0-9]{3,5}-[A-Z0-9]{3,5})\b/i.exec(line);
  if (explicitCode?.[1]) {
    result.deviceCode = explicitCode[1].toUpperCase();
  } else if (/(?:enter|input|type|copy|paste|verify|device|输入|填写)/i.test(line)) {
    const bareCode = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(line);
    if (bareCode?.[1]) result.deviceCode = bareCode[1];
  }

  const pngMatch = /((?:\/|[A-Za-z]:\\)[^\s"']+\.png)\b/i.exec(line);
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

function isWritableDir(dirPath: string): boolean {
  try {
    accessSync(dirPath, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function runExecFile(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    execFile(command, [...args], { timeout: timeoutMs, env: extendedEnv(), maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      const exitCode = error && typeof (error as { code?: unknown }).code === "number"
        ? (error as { code: number }).code
        : error ? 1 : 0;
      resolveRun({ code: exitCode, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

function canCheckVersionEntry(entry?: RuntimeCatalogEntry): boolean {
  if (!entry?.packageSpec) return false;
  return entry.packageSpec.manager === "npm"
    || entry.packageSpec.manager === "pypi"
    || entry.packageSpec.manager === "homebrew";
}

function canAutoInstallEntry(entry?: RuntimeCatalogEntry): boolean {
  if (!entry?.packageSpec) return false;
  if (canCheckVersionEntry(entry)) return true;
  return entry.packageSpec.manager === "script"
    && Boolean(entry.packageSpec.scriptUrl?.startsWith("https://"))
    && process.platform !== "win32";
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

interface InternalInstallJob {
  record: RuntimeInstallJob;
  child?: ChildProcess;
  timer?: NodeJS.Timeout;
  cleanupPath?: string;
}

interface InternalLoginJob {
  record: RuntimeLoginJob;
  child?: ChildProcess;
  timer?: NodeJS.Timeout;
}

export interface RuntimeLifecycleOptions {
  dataDir: string;
  fetchImpl?: typeof fetch;
  onProviderUpsert: (input: RuntimeProviderInput) => RuntimeProviderRecord;
  onProviderUpdated?: () => void;
}

export class RuntimeLifecycleService {
  private readonly dataDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly onProviderUpsert: (input: RuntimeProviderInput) => RuntimeProviderRecord;
  private readonly onProviderUpdated?: () => void;
  private readonly updateCache = new Map<string, RuntimeUpdateInfo>();
  private readonly authCache = new Map<string, RuntimeAuthStateInfo>();
  private readonly installJobs = new Map<string, InternalInstallJob>();
  private readonly loginJobs = new Map<string, InternalLoginJob>();

  constructor(options: RuntimeLifecycleOptions) {
    this.dataDir = options.dataDir;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onProviderUpsert = options.onProviderUpsert;
    this.onProviderUpdated = options.onProviderUpdated;
    setExtraRuntimeBinDirs([managedNpmBinDir(this.dataDir)]);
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
      const canAutoUpgrade = canCheckVersionEntry(entry);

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

      const cached = this.updateCache.get(provider.id);
      if (!options.force && cached && now - cached.checkedAt < UPDATE_CACHE_TTL_MS && cached.installedVersion === installedVersion) {
        return cached;
      }

      const fetched = await this.fetchLatestPackageVersion(entry);
      const latestVersion = fetched.version;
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
      this.updateCache.set(provider.id, info);
      return info;
    }));
  }

  async checkAuthStatus(provider: RuntimeProviderRecord, force = false): Promise<RuntimeAuthStateInfo> {
    const now = Date.now();
    const cached = this.authCache.get(provider.id);
    if (!force && cached && now - cached.checkedAt < 60_000) return cached;

    const entry = findRuntimeCatalogEntry(provider);
    if (!provider.available || !provider.command || !entry?.authSpec?.statusArgs?.length) {
      const unknown: RuntimeAuthStateInfo = {
        providerId: provider.id,
        preset: provider.preset,
        status: "unknown",
        checkedAt: now,
      };
      this.authCache.set(provider.id, unknown);
      return unknown;
    }

    const executable = resolveExecutable(provider.command, extraPathsForCommand(provider.command, provider.preset));
    if (!executable) {
      const unknown: RuntimeAuthStateInfo = {
        providerId: provider.id,
        preset: provider.preset,
        status: "unknown",
        checkedAt: now,
      };
      return unknown;
    }

    const res = await runExecFile(executable, entry.authSpec.statusArgs, AUTH_PROBE_TIMEOUT_MS);
    const parsed = parseAuthStatusOutput(res.code, res.stdout, res.stderr);
    const info: RuntimeAuthStateInfo = {
      providerId: provider.id,
      preset: provider.preset,
      status: parsed.status,
      ...(parsed.detail ? { detail: parsed.detail } : {}),
      checkedAt: now,
    };
    this.authCache.set(provider.id, info);
    return info;
  }

  async checkAuthStatuses(providers: readonly RuntimeProviderRecord[], force = false): Promise<RuntimeAuthStateInfo[]> {
    const active = providers.filter((p) => p.available);
    return Promise.all(active.map((p) => this.checkAuthStatus(p, force)));
  }

  private async resolveInstallCommand(
    entry: RuntimeCatalogEntry,
    action: "install" | "upgrade",
    existing?: RuntimeProviderRecord,
  ): Promise<{
    executable: string;
    args: string[];
    manager: RuntimePackageManager;
    installScope?: "global" | "managed";
    commandLine: string;
    cleanupPath?: string;
  }> {
    const spec = entry.packageSpec;
    if (!spec || !canAutoInstallEntry(entry)) {
      throw new Error(`「${entry.shortName}」暂不支持自动安装，请参考安装命令手动安装。`);
    }

    if (spec.manager === "script") {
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
      const tempScript = join(tmpdir(), `keyline-install-${entry.preset}-${randomUUID().slice(0, 8)}.sh`);
      writeFileSync(tempScript, scriptBody, { encoding: "utf8", mode: 0o700 });
      const firstLine = scriptBody.split(/\r?\n/, 1)[0] ?? "";
      const preferBash = /bash/i.test(firstLine) || /bash/i.test(entry.installHint);
      const shell = preferBash
        ? (resolveExecutable("bash") ?? "/bin/bash")
        : (resolveExecutable("sh") ?? "/bin/sh");
      return {
        executable: shell,
        args: [tempScript],
        manager: "script",
        commandLine: entry.installHint,
        cleanupPath: tempScript,
      };
    }

    if (!spec.packageName) {
      throw new Error(`「${entry.shortName}」暂不支持自动安装，请参考安装命令手动安装。`);
    }

    if (spec.manager === "npm") {
      const npmBin = resolveExecutable("npm");
      if (!npmBin) {
        throw new Error("未检测到本机 npm，请先安装 Node.js 18+ 后重试。");
      }
      const managedPrefix = managedNpmPrefixDir(this.dataDir);
      const managedResolved = resolve(managedPrefix);
      const existingResolved = existing?.command ? resolve(existing.command) : "";
      const existingIsManaged = Boolean(existingResolved && existingResolved.startsWith(managedResolved));

      let useManaged = existingIsManaged;
      if (!useManaged) {
        const prefixProbe = await runExecFile(npmBin, ["prefix", "-g"], 5_000);
        const globalPrefix = prefixProbe.code === 0 ? prefixProbe.stdout.trim() : "";
        const globalModules = globalPrefix
          ? (process.platform === "win32" ? join(globalPrefix, "node_modules") : join(globalPrefix, "lib", "node_modules"))
          : "";
        const globalBin = globalPrefix
          ? (process.platform === "win32" ? globalPrefix : join(globalPrefix, "bin"))
          : "";
        const globalWritable = Boolean(globalPrefix && isWritableDir(globalModules) && isWritableDir(globalBin));
        if (!globalWritable) useManaged = true;
      }

      const pkgSpec = `${spec.packageName}@latest`;
      const extraFlags = Array.isArray(spec.installFlags) ? spec.installFlags.filter((f) => typeof f === "string" && f.trim()) : [];
      if (useManaged) {
        mkdirSync(managedPrefix, { recursive: true, mode: 0o700 });
        const args = ["install", "--prefix", managedPrefix, "--no-audit", "--no-fund", ...extraFlags, pkgSpec];
        return {
          executable: npmBin,
          args,
          manager: "npm",
          installScope: "managed",
          commandLine: `npm install --prefix <Keyline 托管目录> ${[...extraFlags, pkgSpec].join(" ")}`,
        };
      }
      const args = ["install", "-g", "--no-audit", "--no-fund", ...extraFlags, pkgSpec];
      return {
        executable: npmBin,
        args,
        manager: "npm",
        installScope: "global",
        commandLine: `npm install -g ${[...extraFlags, pkgSpec].join(" ")}`,
      };
    }

    if (spec.manager === "pypi") {
      const uv = resolveExecutable("uv");
      if (uv) {
        const args = ["tool", "install", "--upgrade", spec.packageName];
        return { executable: uv, args, manager: "pypi", commandLine: `uv ${args.join(" ")}` };
      }
      const pipx = resolveExecutable("pipx");
      if (pipx) {
        const args = action === "upgrade" ? ["upgrade", spec.packageName] : ["install", spec.packageName];
        return { executable: pipx, args, manager: "pypi", commandLine: `pipx ${args.join(" ")}` };
      }
      const pip3 = resolveExecutable("pip3") ?? resolveExecutable("pip");
      if (pip3) {
        const args = ["install", "--user", "--upgrade", spec.packageName];
        return { executable: pip3, args, manager: "pypi", commandLine: `pip3 ${args.join(" ")}` };
      }
      throw new Error("未检测到 uv、pipx 或 pip3，请先安装 uv 或 Python 环境后重试。");
    }

    if (spec.manager === "homebrew") {
      const brew = resolveExecutable("brew");
      if (!brew) {
        throw new Error("未检测到 Homebrew，请先安装 brew 后重试。");
      }
      const args = action === "upgrade" ? ["upgrade", spec.packageName] : ["install", spec.packageName];
      return { executable: brew, args, manager: "homebrew", commandLine: `brew ${args.join(" ")}` };
    }

    throw new Error(`暂不支持自动安装 ${entry.shortName}。`);
  }

  async startInstallOrUpgrade(
    preset: RuntimePreset,
    existing?: RuntimeProviderRecord,
  ): Promise<RuntimeInstallJob> {
    const entry = RUNTIME_CATALOG_BY_PRESET.get(preset);
    if (!entry) throw new Error(`未找到引擎预设：${preset}`);

    // Reuse an already-running job for the same preset to prevent duplicate concurrent installs
    for (const active of this.installJobs.values()) {
      if (active.record.preset === preset && active.record.status === "running") {
        return { ...active.record, logs: [...active.record.logs] };
      }
    }

    const action: "install" | "upgrade" = existing?.available ? "upgrade" : "install";
    const plan = await this.resolveInstallCommand(entry, action, existing);
    const jobId = `rtjob:${randomUUID().slice(0, 12)}`;
    const record: RuntimeInstallJob = {
      jobId,
      preset: entry.preset,
      providerId: existing?.id ?? entry.id,
      name: entry.shortName,
      action,
      manager: plan.manager,
      ...(plan.installScope ? { installScope: plan.installScope } : {}),
      commandLine: plan.commandLine,
      status: "running",
      logs: [`$ ${plan.commandLine}`],
      startedAt: Date.now(),
    };

    const appendLines = (chunk: string) => {
      const clean = stripAnsi(chunk);
      for (const raw of clean.split(/\r?\n/)) {
        const line = raw.trimEnd();
        if (!line.trim()) continue;
        record.logs.push(line.slice(0, 400));
        if (record.logs.length > MAX_JOB_LOG_LINES) {
          record.logs.splice(0, record.logs.length - MAX_JOB_LOG_LINES);
        }
      }
    };

    const child = spawn(plan.executable, plan.args, {
      env: extendedEnv({
        CI: "1",
        NO_COLOR: "1",
        NPM_CONFIG_UPDATE_NOTIFIER: "false",
        HOMEBREW_NO_AUTO_UPDATE: "1",
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const job: InternalInstallJob = { record, child, cleanupPath: plan.cleanupPath };
    this.installJobs.set(jobId, job);

    const cleanupTempScript = () => {
      if (!job.cleanupPath) return;
      const target = job.cleanupPath;
      job.cleanupPath = undefined;
      try { unlinkSync(target); } catch { /* ignore */ }
    };

    child.stdout?.on("data", (buf) => appendLines(String(buf)));
    child.stderr?.on("data", (buf) => appendLines(String(buf)));

    job.timer = setTimeout(() => {
      if (record.status !== "running") return;
      record.status = "failed";
      record.error = "安装超时（超过 5 分钟），请检查网络连接或代理配置后重试。";
      record.finishedAt = Date.now();
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      cleanupTempScript();
    }, INSTALL_TIMEOUT_MS);
    job.timer.unref();

    child.once("error", (err) => {
      if (job.timer) clearTimeout(job.timer);
      cleanupTempScript();
      if (record.status !== "running") return;
      record.status = "failed";
      record.error = err.message || "无法启动安装进程。";
      record.finishedAt = Date.now();
    });

    child.once("close", (code) => {
      if (job.timer) clearTimeout(job.timer);
      cleanupTempScript();
      if (record.status !== "running") return;
      if (code !== 0) {
        record.status = "failed";
        const tail = [...record.logs].reverse().find((line) => !line.startsWith("$"));
        record.error = tail ? `安装进程退出（码 ${code ?? -1}）：${tail}` : `安装失败（退出码 ${code ?? -1}）。`;
        record.finishedAt = Date.now();
        return;
      }

      void (async () => {
        try {
          setExtraRuntimeBinDirs([managedNpmBinDir(this.dataDir)]);
          clearLoginShellPathCache();

          const candidateCommands = [entry.command, ...(entry.fallbackCommands ?? [])];
          let resolvedPath: string | undefined;
          // If installed in Keyline managed npm prefix, prioritize that exact binary
          if (plan.installScope === "managed") {
            const managedBin = managedNpmBinDir(this.dataDir);
            for (const cmd of candidateCommands) {
              const p = join(managedBin, process.platform === "win32" ? `${cmd}.cmd` : cmd);
              if (existsSync(p)) {
                resolvedPath = p;
                break;
              }
            }
          }
          if (!resolvedPath) {
            for (const cmd of candidateCommands) {
              resolvedPath = resolveExecutable(cmd, extraPathsForCommand(cmd, entry.preset));
              if (resolvedPath) break;
            }
          }

          if (!resolvedPath) {
            record.status = "failed";
            record.error = `安装命令已完成，但未能找到「${entry.command}」可执行文件。请检查 PATH 或手动指定路径。`;
            record.finishedAt = Date.now();
            return;
          }

          const detectedVersion = await runVersionProbe(resolvedPath);
          const defaults = BUILTIN_CLI_PRESETS[entry.preset];
          const saved = this.onProviderUpsert({
            id: existing?.id ?? entry.id,
            name: existing?.name ?? entry.name,
            kind: defaults.kind,
            preset: entry.preset,
            command: resolvedPath,
            config: existing?.config ?? { ...defaults.config },
            available: true,
            ...(detectedVersion ? { detectedVersion } : {}),
            lastCheckedAt: Date.now(),
          });
          this.updateCache.delete(saved.id);
          this.authCache.delete(saved.id);
          this.onProviderUpdated?.();

          record.installedPath = resolvedPath;
          if (detectedVersion) record.detectedVersion = detectedVersion;
          record.status = "succeeded";
          record.finishedAt = Date.now();
        } catch (err) {
          record.status = "failed";
          record.error = err instanceof Error ? err.message : "安装后校验失败。";
          record.finishedAt = Date.now();
        }
      })();
    });

    return { ...record, logs: [...record.logs] };
  }

  getInstallJob(jobId: string): RuntimeInstallJob | null {
    const job = this.installJobs.get(jobId);
    if (!job) return null;
    return { ...job.record, logs: [...job.record.logs] };
  }

  listInstallJobs(options?: { activeOnly?: boolean }): RuntimeInstallJob[] {
    const activeOnly = Boolean(options?.activeOnly);
    const items: RuntimeInstallJob[] = [];
    for (const job of this.installJobs.values()) {
      if (activeOnly && job.record.status !== "running") continue;
      items.push({ ...job.record, logs: [...job.record.logs] });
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
    if (job.record.status === "running") {
      if (job.timer) clearTimeout(job.timer);
      job.record.status = "cancelled";
      job.record.finishedAt = Date.now();
      job.record.logs.push("已取消安装。");
      try { job.child?.kill("SIGTERM"); } catch { /* ignore */ }
      if (job.cleanupPath) {
        try { unlinkSync(job.cleanupPath); } catch { /* ignore */ }
        job.cleanupPath = undefined;
      }
    }
    return { ...job.record, logs: [...job.record.logs] };
  }

  startLogin(
    preset: RuntimePreset,
    provider?: RuntimeProviderRecord,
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

    const args = authSpec.mode === "device_or_qr" && authSpec.qrLoginArgs?.length
      ? [...authSpec.qrLoginArgs]
      : (authSpec.loginArgs ? [...authSpec.loginArgs] : []);
    const displayCmd = args.length > 0 ? `${entry.command} ${args.join(" ")}` : entry.command;

    // Cancel any existing running login job for this preset
    for (const existing of this.loginJobs.values()) {
      if (existing.record.preset === preset && existing.record.status === "running") {
        this.cancelLoginJob(existing.record.jobId);
      }
    }

    const jobId = `rtlogin:${randomUUID().slice(0, 12)}`;
    const record: RuntimeLoginJob = {
      jobId,
      preset: entry.preset,
      providerId: provider?.id ?? entry.id,
      name: entry.shortName,
      mode: authSpec.mode,
      commandLine: displayCmd,
      status: "running",
      logs: [],
      startedAt: Date.now(),
    };

    const appendOutput = (chunk: string) => {
      const clean = stripAnsi(chunk);
      for (const raw of clean.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        record.logs.push(line.slice(0, 400));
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

    const child = spawn(executable, args, {
      env: extendedEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });

    const job: InternalLoginJob = { record, child };
    this.loginJobs.set(jobId, job);

    child.stdout?.on("data", (buf) => appendOutput(String(buf)));
    child.stderr?.on("data", (buf) => appendOutput(String(buf)));

    job.timer = setTimeout(() => {
      if (record.status !== "running") return;
      record.status = "failed";
      record.error = "等待登录授权超时，请重试或改用终端完成登录。";
      record.finishedAt = Date.now();
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
    }, LOGIN_TIMEOUT_MS);
    job.timer.unref();

    child.once("error", (err) => {
      if (job.timer) clearTimeout(job.timer);
      if (record.status !== "running") return;
      record.status = "failed";
      record.error = err.message || "无法启动登录进程。";
      record.finishedAt = Date.now();
    });

    child.once("close", (code) => {
      if (job.timer) clearTimeout(job.timer);
      if (record.status !== "running") return;
      if (code === 0) {
        record.status = "succeeded";
        record.finishedAt = Date.now();
        this.authCache.set(record.providerId, {
          providerId: record.providerId,
          preset: entry.preset,
          status: "authenticated",
          checkedAt: Date.now(),
        });
      } else {
        record.status = "failed";
        const tail = [...record.logs].reverse().find(Boolean);
        record.error = tail || `登录进程未完成（退出码 ${code ?? -1}）。`;
        record.finishedAt = Date.now();
      }
    });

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
      try { job.child?.kill("SIGTERM"); } catch { /* ignore */ }
    }
    return { ...job.record, logs: [...job.record.logs] };
  }

  /** Resolves the exact executable + login args for explicit Terminal fallback on TUI-only CLIs. */
  resolveTerminalLoginCommand(
    preset: RuntimePreset,
    provider?: RuntimeProviderRecord,
  ): { executable: string; args: string[]; display: string } {
    const entry = RUNTIME_CATALOG_BY_PRESET.get(preset);
    if (!entry?.authSpec) throw new Error(`未找到「${preset}」的登录配置。`);
    const rawCmd = provider?.command?.trim() || entry.command;
    const executable = resolveExecutable(rawCmd, extraPathsForCommand(rawCmd, entry.preset));
    if (!executable) {
      throw new Error(`未检测到「${entry.shortName}」可执行文件，请先安装。`);
    }
    const parts = entry.authSpec.terminalCommand.trim().split(/\s+/);
    const args = parts.slice(1);
    return {
      executable,
      args,
      display: entry.authSpec.terminalCommand,
    };
  }

  shutdown(): void {
    for (const job of this.installJobs.values()) {
      if (job.timer) clearTimeout(job.timer);
      try { job.child?.kill("SIGTERM"); } catch { /* ignore */ }
      if (job.cleanupPath) {
        try { unlinkSync(job.cleanupPath); } catch { /* ignore */ }
        job.cleanupPath = undefined;
      }
    }
    for (const job of this.loginJobs.values()) {
      if (job.timer) clearTimeout(job.timer);
      try { job.child?.kill("SIGTERM"); } catch { /* ignore */ }
    }
    this.installJobs.clear();
    this.loginJobs.clear();
  }
}
