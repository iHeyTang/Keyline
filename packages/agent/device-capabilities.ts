import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import type {
  DeviceCapabilitySnapshot,
  SkillAvailabilityResult,
  SkillRequires,
  SkillRequiresOs,
} from "./protocol.ts";

const execFileAsync = promisify(execFile);

const SAFE_BIN_NAME_RE = /^[a-zA-Z0-9._+-]{1,64}$/;
const DEFAULT_BIN_PROBE_TIMEOUT_MS = 1_500;
const DEFAULT_BIN_CACHE_TTL_MS = 60_000;

const COMMON_TOOLCHAINS_BY_PLATFORM: Record<string, readonly string[]> = {
  darwin: ["node", "npm", "git", "python3", "cargo", "rustc", "go", "swift", "xcodebuild", "docker"],
  win32: ["node", "npm", "git", "python", "python3", "cargo", "rustc", "go", "pwsh", "cl", "msbuild", "docker"],
  linux: ["node", "npm", "git", "python3", "cargo", "rustc", "go", "docker"],
};

export function isValidBinaryProbeName(binName: string): boolean {
  return SAFE_BIN_NAME_RE.test(binName.trim());
}

/**
 * Standard user-local and package-manager binary directories on macOS/Linux that are
 * frequently omitted from the minimal PATH inherited by GUI-launched desktop apps
 * (e.g. macOS LaunchServices omits `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`).
 */
export function getDefaultPosixFallbackBinDirs(homeDir?: string): string[] {
  const home = (homeDir ?? homedir() ?? "").trim();
  return [
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/local/sbin",
    ...(home
      ? [
          join(home, ".local", "bin"),
          join(home, ".cargo", "bin"),
          join(home, "go", "bin"),
          join(home, ".bun", "bin"),
          join(home, ".volta", "bin"),
        ]
      : []),
  ];
}

/**
 * Fast, synchronous PATH probe compatible with POSIX (`X_OK`) and Windows (`PATHEXT`).
 * On macOS/Linux GUI launches where `options.env` is not explicitly overridden, standard
 * user binary directories (`/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, etc.)
 * are searched as fallbacks after `PATH`. Never invokes a shell and never blocks startup.
 */
export function isBinaryAvailableOnPath(
  binName: string,
  options?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    includeDefaultPosixFallbackDirs?: boolean;
    homeDir?: string;
  },
): boolean {
  const clean = binName.trim();
  if (!isValidBinaryProbeName(clean)) return false;
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const pathEnv = env.PATH ?? env.Path ?? "";
  const includeFallback = platform !== "win32"
    && (options?.includeDefaultPosixFallbackDirs ?? (options?.env === undefined));

  const rawDirs = pathEnv ? pathEnv.split(platform === "win32" ? ";" : delimiter).filter(Boolean) : [];
  if (rawDirs.length === 0 && !includeFallback) return false;

  const dirs = includeFallback
    ? [...new Set([...rawDirs, ...getDefaultPosixFallbackBinDirs(options?.homeDir)])]
    : rawDirs;
  if (platform === "win32") {
    const rawPathExt = env.PATHEXT || ".COM;.EXE;.BAT;.CMD;.PS1";
    const exts = rawPathExt
      .split(";")
      .map((ext) => ext.trim())
      .filter(Boolean);
    const hasExplicitExt = /\.[a-z0-9]{1,8}$/i.test(clean);
    const candidateNames = hasExplicitExt
      ? [clean]
      : [clean, ...exts.map((ext) => `${clean}${ext}`), ...exts.map((ext) => `${clean}${ext.toLowerCase()}`)];

    for (const dir of dirs) {
      const cleanDir = dir.trim().replace(/^"+|"+$/g, "");
      if (!cleanDir) continue;
      for (const name of candidateNames) {
        const full = join(cleanDir, name);
        try {
          if (existsSync(full) && statSync(full).isFile()) return true;
        } catch {
          // ignore permission errors on individual PATH entries
        }
      }
    }
    return false;
  }

  for (const dir of dirs) {
    const cleanDir = dir.trim();
    if (!cleanDir) continue;
    const full = join(cleanDir, clean);
    try {
      accessSync(full, fsConstants.X_OK);
      if (statSync(full).isFile()) return true;
    } catch {
      // continue searching PATH
    }
  }
  return false;
}

/**
 * Async binary probe with a strict timeout cap (<= 1.5s). Checks PATH synchronously first
 * and optionally falls back to `where.exe` / `which` when explicitly requested.
 */
export async function probeBinaryAsync(
  binName: string,
  options?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    includeDefaultPosixFallbackDirs?: boolean;
    homeDir?: string;
    timeoutMs?: number;
    useSystemLookupFallback?: boolean;
  },
): Promise<boolean> {
  const clean = binName.trim();
  if (!isValidBinaryProbeName(clean)) return false;
  if (isBinaryAvailableOnPath(clean, options)) return true;
  if (!options?.useSystemLookupFallback) return false;
  const platform = options?.platform ?? process.platform;
  const timeout = Math.min(DEFAULT_BIN_PROBE_TIMEOUT_MS, Math.max(100, options?.timeoutMs ?? DEFAULT_BIN_PROBE_TIMEOUT_MS));
  const cmd = platform === "win32" ? "where.exe" : "which";
  try {
    const { stdout } = await execFileAsync(cmd, [clean], {
      timeout,
      windowsHide: true,
      env: options?.env ?? process.env,
    });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

export interface DeviceCapabilityProbeDeps {
  listReadyEngines: () => string[];
  listEnabledConnectors: () => string[];
  listRequiredBins: () => string[];
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  binTtlMs?: number;
  probeBinary?: (bin: string) => Promise<boolean>;
  now?: () => number;
}

interface CachedBinEntry {
  available: boolean;
  probedAt: number;
}

/**
 * Non-blocking cached capability probe for the current device.
 * Refreshes asynchronously on startup and when connectors/engines/spaces/skills change,
 * preserving deterministic ordering for prompt cache stability.
 */
export class DeviceCapabilityProbe {
  private readonly deps: DeviceCapabilityProbeDeps;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly binTtlMs: number;
  private readonly binEntries = new Map<string, CachedBinEntry>();
  private snapshot: DeviceCapabilitySnapshot | null = null;
  private inFlight: Promise<DeviceCapabilitySnapshot> | null = null;

  constructor(deps: DeviceCapabilityProbeDeps) {
    this.deps = deps;
    this.platform = deps.platform ?? process.platform;
    this.arch = deps.arch ?? process.arch;
    this.binTtlMs = Math.max(1_000, deps.binTtlMs ?? DEFAULT_BIN_CACHE_TTL_MS);
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private collectDynamicState(): { engines: string[]; connectors: string[]; requiredBins: string[] } {
    const engines = [...new Set(
      (this.deps.listReadyEngines() ?? [])
        .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
        .map((e) => e.trim()),
    )].sort((a, b) => a.localeCompare(b, "en"));

    const connectors = [...new Set(
      (this.deps.listEnabledConnectors() ?? [])
        .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
        .map((c) => c.trim().toLowerCase()),
    )].sort((a, b) => a.localeCompare(b, "en"));

    const requiredBins = [...new Set(
      (this.deps.listRequiredBins() ?? [])
        .filter((b): b is string => typeof b === "string" && isValidBinaryProbeName(b))
        .map((b) => b.trim()),
    )].sort((a, b) => a.localeCompare(b, "en"));

    return { engines, connectors, requiredBins };
  }

  private buildSnapshotSync(at: number): DeviceCapabilitySnapshot {
    const { engines, connectors, requiredBins } = this.collectDynamicState();
    const toolchainCandidates = COMMON_TOOLCHAINS_BY_PLATFORM[this.platform] ?? COMMON_TOOLCHAINS_BY_PLATFORM.linux!;
    const binsCache: Record<string, boolean> = {};

    const allBins = [...new Set([...requiredBins, ...toolchainCandidates])].sort((a, b) => a.localeCompare(b, "en"));
    for (const bin of allBins) {
      const cached = this.binEntries.get(bin);
      if (cached && (at - cached.probedAt) < this.binTtlMs) {
        binsCache[bin] = cached.available;
      } else {
        const available = isBinaryAvailableOnPath(bin, { platform: this.platform, env: this.deps.env });
        this.binEntries.set(bin, { available, probedAt: at });
        binsCache[bin] = available;
      }
    }

    const toolchains = toolchainCandidates
      .filter((bin) => binsCache[bin] === true)
      .sort((a, b) => a.localeCompare(b, "en"));

    const snap: DeviceCapabilitySnapshot = {
      os: this.platform,
      arch: this.arch,
      engines,
      connectors,
      binsCache,
      toolchains,
      probedAt: at,
    };
    this.snapshot = snap;
    return snap;
  }

  /**
   * Synchronously returns the latest cached capability snapshot without blocking conversation start.
   * Dynamic engine/connector lists are refreshed cheaply from in-memory/SQLite state while binary
   * probes stay cached within TTL.
   */
  getSnapshot(): DeviceCapabilitySnapshot {
    const at = this.now();
    if (!this.snapshot) {
      return this.buildSnapshotSync(at);
    }
    const { engines, connectors, requiredBins } = this.collectDynamicState();
    const binsCache: Record<string, boolean> = { ...this.snapshot.binsCache };
    for (const bin of requiredBins) {
      if (!(bin in binsCache)) {
        const available = isBinaryAvailableOnPath(bin, { platform: this.platform, env: this.deps.env });
        this.binEntries.set(bin, { available, probedAt: at });
        binsCache[bin] = available;
      }
    }
    const sortedBinsCache: Record<string, boolean> = {};
    for (const key of Object.keys(binsCache).sort((a, b) => a.localeCompare(b, "en"))) {
      sortedBinsCache[key] = binsCache[key]!;
    }
    this.snapshot = {
      ...this.snapshot,
      engines,
      connectors,
      binsCache: sortedBinsCache,
    };
    return this.snapshot;
  }

  /**
   * Asynchronously refreshes all dynamic capabilities and binary availability probes (coalesced).
   */
  async refresh(options?: { forceBins?: boolean }): Promise<DeviceCapabilitySnapshot> {
    if (this.inFlight && !options?.forceBins) {
      return this.inFlight;
    }
    const task = (async () => {
      const at = this.now();
      const { engines, connectors, requiredBins } = this.collectDynamicState();
      const toolchainCandidates = COMMON_TOOLCHAINS_BY_PLATFORM[this.platform] ?? COMMON_TOOLCHAINS_BY_PLATFORM.linux!;
      const allBins = [...new Set([...requiredBins, ...toolchainCandidates])].sort((a, b) => a.localeCompare(b, "en"));
      const probeFn = this.deps.probeBinary ?? ((bin: string) =>
        probeBinaryAsync(bin, { platform: this.platform, env: this.deps.env, timeoutMs: DEFAULT_BIN_PROBE_TIMEOUT_MS }));

      const binsCache: Record<string, boolean> = {};
      await Promise.all(allBins.map(async (bin) => {
        const cached = this.binEntries.get(bin);
        if (!options?.forceBins && cached && (at - cached.probedAt) < this.binTtlMs) {
          binsCache[bin] = cached.available;
          return;
        }
        let available = false;
        try {
          available = Boolean(await Promise.race([
            probeFn(bin),
            new Promise<boolean>((resolve) => setTimeout(() => resolve(false), DEFAULT_BIN_PROBE_TIMEOUT_MS)),
          ]));
        } catch {
          available = false;
        }
        this.binEntries.set(bin, { available, probedAt: at });
        binsCache[bin] = available;
      }));

      const sortedBinsCache: Record<string, boolean> = {};
      for (const key of Object.keys(binsCache).sort((a, b) => a.localeCompare(b, "en"))) {
        sortedBinsCache[key] = binsCache[key]!;
      }

      const toolchains = toolchainCandidates
        .filter((bin) => sortedBinsCache[bin] === true)
        .sort((a, b) => a.localeCompare(b, "en"));

      const snap: DeviceCapabilitySnapshot = {
        os: this.platform,
        arch: this.arch,
        engines,
        connectors,
        binsCache: sortedBinsCache,
        toolchains,
        probedAt: at,
      };
      this.snapshot = snap;
      return snap;
    })();

    this.inFlight = task;
    try {
      return await task;
    } finally {
      if (this.inFlight === task) {
        this.inFlight = null;
      }
    }
  }

  invalidate(options?: { clearBins?: boolean }): void {
    if (options?.clearBins) {
      this.binEntries.clear();
    }
    this.snapshot = null;
  }
}

/**
 * Pure deterministic evaluator mapping a skill's optional `requires` declaration and current
 * device capability snapshot into `active`, `reference_only`, or `hidden`.
 */
export function evaluateSkillAvailability(
  skill: { requires?: SkillRequires },
  snapshot: DeviceCapabilitySnapshot,
  ctx: { spaceBound: boolean },
): SkillAvailabilityResult {
  const req = skill.requires;
  if (!req) {
    return { status: "active" };
  }

  if (req.os && req.os.length > 0) {
    const allowedOs = req.os as readonly SkillRequiresOs[];
    if (!allowedOs.includes(snapshot.os as SkillRequiresOs)) {
      return {
        status: "hidden",
        missingOs: [...allowedOs],
        reason: `仅适用于 ${allowedOs.join(" / ")} 平台（当前为 ${snapshot.os}）`,
      };
    }
  }

  if (req.connectors && req.connectors.length > 0) {
    const enabledSet = new Set(snapshot.connectors.map((c) => c.toLowerCase()));
    const missingConnectors = req.connectors
      .map((c) => c.trim().toLowerCase())
      .filter((c) => c.length > 0 && !enabledSet.has(c))
      .sort((a, b) => a.localeCompare(b, "en"));
    if (missingConnectors.length > 0) {
      return {
        status: "hidden",
        missingConnectors,
        reason: `本机未接入所需连接器：${missingConnectors.join("、")}`,
      };
    }
  }

  const missingBins: string[] = [];
  if (req.bins && req.bins.length > 0) {
    for (const bin of req.bins) {
      const clean = bin.trim();
      if (!clean) continue;
      const known = Object.prototype.hasOwnProperty.call(snapshot.binsCache, clean)
        ? snapshot.binsCache[clean]
        : isBinaryAvailableOnPath(clean, { platform: snapshot.os as NodeJS.Platform });
      if (!known) {
        missingBins.push(clean);
      }
    }
    missingBins.sort((a, b) => a.localeCompare(b, "en"));
  }

  const missingSpaceBinding = Boolean(req.spaceBound && !ctx.spaceBound);

  if (missingBins.length > 0 || missingSpaceBinding) {
    const parts: string[] = [];
    if (missingBins.length > 0) {
      parts.push(`未检测到 ${missingBins.join("、")}`);
    }
    if (missingSpaceBinding) {
      parts.push("当前空间未绑定本机目录");
    }
    return {
      status: "reference_only",
      ...(missingBins.length > 0 ? { missingBins } : {}),
      ...(missingSpaceBinding ? { missingSpaceBinding: true } : {}),
      reason: parts.join("；"),
    };
  }

  return { status: "active" };
}

export function formatReferenceOnlySkillAnnotation(availability: SkillAvailabilityResult): string {
  const detail = availability.reason?.trim()
    || (availability.missingBins?.length ? `未检测到 ${availability.missingBins.join("、")}` : "缺少本机运行依赖");
  return `[本机缺依赖：${detail}，仅作流程参考，不可直接执行命令]`;
}
