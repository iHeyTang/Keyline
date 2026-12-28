import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, posix } from "node:path";
import { randomUUID } from "node:crypto";
import type { ExecutionSafetyMode } from "./protocol.ts";
import { managedNpmRuntimeCommand } from "./runtime-command.ts";

export type OsSandboxNetworkPolicy = "allow" | "localhost_only" | "deny";

export interface OsSandboxSettings {
  enabled: boolean;
  applyToCliRuntimes: boolean;
  applyToMicroTools: boolean;
  protectSensitivePaths: boolean;
  networkPolicyForMicroTools: OsSandboxNetworkPolicy;
  extraDeniedPaths: string[];
  extraAllowedWritePaths: string[];
}

export const DEFAULT_OS_SANDBOX_SETTINGS: OsSandboxSettings = {
  enabled: true,
  applyToCliRuntimes: true,
  applyToMicroTools: true,
  protectSensitivePaths: true,
  networkPolicyForMicroTools: "allow",
  extraDeniedPaths: [],
  extraAllowedWritePaths: [],
};

export const OS_SANDBOX_SETTING_KEY = "os_sandbox_settings";

const MACOS_SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";

const { dirname, join: joinMacPath, relative, resolve } = posix;

export function defaultHostKeychainPath(home = homedir()): string {
  return joinMacPath(home, "Library", "Keychains");
}

export function defaultSensitivePaths(
  home = homedir(),
  options: { includeKeychains?: boolean } = {},
): string[] {
  const includeKeychains = options.includeKeychains !== false;
  return [
    joinMacPath(home, ".ssh"),
    joinMacPath(home, ".aws"),
    joinMacPath(home, ".gnupg"),
    joinMacPath(home, ".kube"),
    joinMacPath(home, ".netrc"),
    ...(includeKeychains ? [defaultHostKeychainPath(home)] : []),
    joinMacPath(home, "Library", "Cookies"),
    joinMacPath(home, "Library", "Safari", "Cookies"),
    joinMacPath(home, "Library", "Application Support", "Google", "Chrome", "Default", "Login Data"),
    joinMacPath(home, "Library", "Application Support", "Google", "Chrome", "Default", "Cookies"),
  ];
}

function escapeSbplString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * macOS Seatbelt `(subpath ...)` does not follow symlinks (e.g. `/var` -> `/private/var`, `/tmp` -> `/private/tmp`).
 * Expand each configured path to include both its resolved path and its canonical realpath (walking up to the
 * nearest existing ancestor when the target path itself has not been created yet).
 */
function expandCanonicalPaths(rawPath: string): string[] {
  const resolved = resolve(rawPath);
  // Seatbelt paths are POSIX. Resolve symlinks only on the operating system that uses this profile.
  if (process.platform !== "darwin") return [resolved];
  const results = new Set<string>([resolved]);
  try {
    results.add(realpathSync(resolved));
    return [...results];
  } catch {
    // Walk up until we find an existing ancestor to canonicalize symlinked prefixes
    let cursor = resolved;
    for (let depth = 0; depth < 32; depth += 1) {
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
      if (existsSync(cursor)) {
        try {
          const realAncestor = realpathSync(cursor);
          const rel = relative(cursor, resolved);
          results.add(rel ? joinMacPath(realAncestor, rel) : realAncestor);
        } catch { /* ignore */ }
        break;
      }
    }
  }
  return [...results];
}

export interface MacOsSeatbeltProfileOptions {
  safetyMode?: ExecutionSafetyMode;
  allowedWriteDirs?: string[];
  /** When supplied, file data reads outside these paths are denied. */
  allowedReadDataPaths?: readonly string[];
  /** When supplied, only these executable files may be launched. */
  allowedExecutables?: readonly string[];
  deniedPaths?: string[];
  protectSensitivePaths?: boolean;
  /**
   * When true (external CLI/ACP master processes whose own OAuth credentials live in macOS Keychain),
   * omit ~/Library/Keychains from defaultSensitivePaths and allow Keychain read/write so the runtime can
   * load and refresh its own credentials (guarded by macOS per-item Keychain ACL + Keyline L0 approval redlines),
   * while keeping plaintext credential directories (~/.ssh, ~/.aws, etc.) kernel-blocked.
   * Defaults to false (strict: micro-tools, plugins, read-only inspection, and built-in shell commands).
   */
  allowHostKeychain?: boolean;
  /**
   * When true (external CLI/ACP master processes and interactive shell commands),
   * allows allocating self-owned POSIX pseudo-terminals via `/dev/ptmx` and confines
   * `/dev/ttys*` access strictly to kernel-issued `com.apple.sandbox.pty` extensions.
   * Defaults to false (strict: micro-tools, plugins, read-only inspection, and regression
   * sandboxes cannot allocate PTYs or access any host terminal device).
   */
  allowPseudoTty?: boolean;
  networkPolicy?: OsSandboxNetworkPolicy;
  homeDir?: string;
}

/**
 * Generates a macOS Seatbelt (SBPL v1) profile.
 * - Default-allows normal process execution & system reads so external CLI runtimes and scripts boot cleanly.
 * - Explicitly denies reads AND writes on high-value host credential directories (~/.ssh, ~/.aws, Keychains unless `allowHostKeychain`, browser cookies, etc.).
 * - In `readonly` mode, denies all filesystem writes except `/dev/null` and explicit scratch paths.
 * - In `workspace_write` / `approve_high_risk` / `auto_approve`, confines writes to allowed workspace & temp dirs.
 * - Isolates host terminal devices (`/dev/ttys*`, legacy BSD `/dev/pty*`/`/dev/tty[p-w]*`): denies PTY allocation by default,
 *   or scopes `/dev/ttys*` access strictly to self-allocated PTYs via `(extension "com.apple.sandbox.pty")` when `allowPseudoTty` is true.
 * - Supports `localhost_only` or `deny` outbound network isolation for micro-tools.
 */
export function buildMacOsSeatbeltProfile(options: MacOsSeatbeltProfileOptions = {}): string {
  const home = options.homeDir ?? homedir();
  const mode = options.safetyMode ?? "workspace_write";
  const networkPolicy = options.networkPolicy ?? "allow";
  const allowHostKeychain = options.allowHostKeychain === true;
  const allowPseudoTty = options.allowPseudoTty === true;

  const deniedSet = new Set<string>();
  if (options.protectSensitivePaths !== false) {
    for (const p of defaultSensitivePaths(home, { includeKeychains: !allowHostKeychain })) {
      for (const expanded of expandCanonicalPaths(p)) deniedSet.add(expanded);
    }
  }
  for (const p of options.deniedPaths ?? []) {
    if (p && p.trim()) {
      for (const expanded of expandCanonicalPaths(p.trim())) deniedSet.add(expanded);
    }
  }

  const lines: string[] = [
    "(version 1)",
    "(allow default)",
  ];

  if (options.allowedReadDataPaths) {
    lines.push("(deny file-read-data)");
    // dyld needs to open the root directory when starting an executable.
    lines.push('(allow file-read-data (literal "/"))');
    const readPaths = new Set(options.allowedReadDataPaths.flatMap(expandCanonicalPaths));
    for (const path of readPaths) {
      const escaped = escapeSbplString(path);
      lines.push(`(allow file-read-data (literal "${escaped}") (subpath "${escaped}"))`);
    }
  }
  if (options.allowedExecutables) {
    lines.push("(deny process-exec)");
    const executables = new Set(options.allowedExecutables.flatMap(expandCanonicalPaths));
    for (const path of executables) {
      lines.push(`(allow process-exec (literal "${escapeSbplString(path)}"))`);
    }
  }

  // Network restrictions (when requested)
  // Note: macOS Seatbelt SBPL only allows `*` or `localhost` as host in `(remote ip "...")`;
  // `localhost` covers IPv4 127.0.0.1 and IPv6 ::1 loopback sockets.
  if (networkPolicy === "deny") {
    lines.push("(deny network-outbound)");
    lines.push("(deny network-inbound)");
  } else if (networkPolicy === "localhost_only") {
    lines.push("(deny network-outbound)");
    lines.push('(allow network-outbound (remote ip "localhost:*"))');
    lines.push("(allow network-outbound (remote unix-socket))");
  }

  // Write containment for strict modes (full_auto keeps broad writes except protected credential paths)
  if (mode === "readonly") {
    lines.push("(deny file-write*)");
    lines.push('(allow file-write* (literal "/dev/null"))');
    lines.push('(allow file-write* (literal "/dev/tty"))');
    const writeDirs = new Set<string>();
    if (allowHostKeychain) {
      for (const expanded of expandCanonicalPaths(defaultHostKeychainPath(home))) writeDirs.add(expanded);
    }
    for (const dir of options.allowedWriteDirs ?? []) {
      if (dir && dir.trim()) {
        for (const expanded of expandCanonicalPaths(dir.trim())) writeDirs.add(expanded);
      }
    }
    for (const dir of writeDirs) {
      lines.push(`(allow file-write* (subpath "${escapeSbplString(dir)}"))`);
    }
  } else if (mode === "workspace_write" || mode === "approve_high_risk" || mode === "auto_approve") {
    const writeDirs = new Set<string>([
      "/tmp",
      "/private/tmp",
      "/private/var/folders",
      ...expandCanonicalPaths(tmpdir()),
    ]);
    if (allowHostKeychain) {
      for (const expanded of expandCanonicalPaths(defaultHostKeychainPath(home))) writeDirs.add(expanded);
    }
    for (const dir of options.allowedWriteDirs ?? []) {
      if (dir && dir.trim()) {
        for (const expanded of expandCanonicalPaths(dir.trim())) writeDirs.add(expanded);
      }
    }
    lines.push("(deny file-write*)");
    lines.push('(allow file-write* (literal "/dev/null"))');
    lines.push('(allow file-write* (literal "/dev/tty"))');
    for (const dir of writeDirs) {
      lines.push(`(allow file-write* (subpath "${escapeSbplString(dir)}"))`);
    }
  }

  // Isolate host terminal devices: never allow reading, writing, or ioctl on arbitrary host /dev/ttys*
  // or legacy BSD PTY nodes. When `allowPseudoTty` is enabled, allow allocating self-owned PTYs via
  // `/dev/ptmx` and restrict `/dev/ttys*` strictly to kernel-issued `com.apple.sandbox.pty` extensions.
  if (allowPseudoTty) {
    lines.push('(deny file-read* file-write* file-ioctl (regex #"^/dev/ttys[0-9]+$"))');
    lines.push('(deny file-read* file-write* file-ioctl (regex #"^/dev/(pty|tty)[p-w][0-9a-f]$"))');
    lines.push("(allow pseudo-tty)");
    lines.push('(allow file-read* file-write-data file-ioctl (literal "/dev/ptmx"))');
    lines.push('(allow file-read* file-write* file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))');
  } else {
    lines.push('(deny file-read* file-write* file-ioctl (literal "/dev/ptmx"))');
    lines.push('(deny file-read* file-write* file-ioctl (regex #"^/dev/ttys[0-9]+$"))');
    lines.push('(deny file-read* file-write* file-ioctl (regex #"^/dev/(pty|tty)[p-w][0-9a-f]$"))');
  }

  // Always enforce sensitive credential path denial LAST so it overrides earlier broad allows
  for (const denied of deniedSet) {
    const esc = escapeSbplString(denied);
    lines.push(`(deny file-read* file-write* (subpath "${esc}"))`);
    lines.push(`(deny file-read* file-write* (literal "${esc}"))`);
  }

  return `${lines.join("\n")}\n`;
}

export function isMacOsSandboxAvailable(): boolean {
  return process.platform === "darwin" && existsSync(MACOS_SANDBOX_EXEC_PATH);
}

export interface WrappedSandboxSpawn {
  command: string;
  args: string[];
  active: boolean;
  engine: "macos_seatbelt" | "none";
  profilePath?: string;
  cleanup: () => void;
}

const STALE_PROFILE_PRUNE_INTERVAL_MS = 30 * 60_000;
const STALE_PROFILE_MAX_AGE_MS = 24 * 60 * 60_000;
const STALE_PROFILE_MAX_DELETE_PER_SWEEP = 200;
const lastProfilePruneByDir = new Map<string, number>();

export function pruneStaleSandboxProfiles(
  profileDir: string,
  options: { maxAgeMs?: number; nowMs?: number; force?: boolean } = {},
): number {
  const now = options.nowMs ?? Date.now();
  if (!options.force) {
    const last = lastProfilePruneByDir.get(profileDir) ?? 0;
    if (now - last < STALE_PROFILE_PRUNE_INTERVAL_MS) return 0;
  }
  lastProfilePruneByDir.set(profileDir, now);
  const maxAgeMs = options.maxAgeMs ?? STALE_PROFILE_MAX_AGE_MS;
  let removed = 0;
  try {
    for (const entry of readdirSync(profileDir)) {
      if (removed >= STALE_PROFILE_MAX_DELETE_PER_SWEEP) break;
      if (!entry.startsWith("sb-") || !entry.endsWith(".sb")) continue;
      const fullPath = join(profileDir, entry);
      try {
        const st = statSync(fullPath);
        if (st.isFile() && now - st.mtimeMs >= maxAgeMs) {
          rmSync(fullPath, { force: true });
          removed += 1;
        }
      } catch { /* ignore per-file races */ }
    }
  } catch { /* best-effort */ }
  return removed;
}

export function wrapCommandWithOsSandbox(
  command: string,
  args: readonly string[],
  options: MacOsSeatbeltProfileOptions & { enabled?: boolean; profileDir?: string } = {},
): WrappedSandboxSpawn {
  if (options.enabled === false || !isMacOsSandboxAvailable()) {
    return {
      command,
      args: [...args],
      active: false,
      engine: "none",
      cleanup: () => {},
    };
  }

  const profileDir = options.profileDir ?? join(tmpdir(), "keyline-sandbox-profiles");
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  pruneStaleSandboxProfiles(profileDir);
  const profilePath = join(profileDir, `sb-${randomUUID().slice(0, 12)}.sb`);
  const profile = buildMacOsSeatbeltProfile(options);
  writeFileSync(profilePath, profile, { mode: 0o600 });

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      rmSync(profilePath, { force: true });
    } catch { /* best-effort */ }
  };

  const launch = managedNpmRuntimeCommand(command, args);
  return {
    command: MACOS_SANDBOX_EXEC_PATH,
    args: ["-f", profilePath, launch?.executable ?? command, ...(launch?.args ?? args)],
    active: true,
    engine: "macos_seatbelt",
    profilePath,
    cleanup,
  };
}

export function normalizeOsSandboxSettings(raw?: Partial<OsSandboxSettings> | null): OsSandboxSettings {
  const net = raw?.networkPolicyForMicroTools;
  const networkPolicyForMicroTools: OsSandboxNetworkPolicy =
    net === "deny" || net === "localhost_only" ? net : "allow";
  const cleanPaths = (list: unknown): string[] =>
    Array.isArray(list)
      ? [...new Set(list.filter((v): v is string => typeof v === "string" && Boolean(v.trim())).map((v) => v.trim()))].slice(0, 40)
      : [];
  return {
    enabled: typeof raw?.enabled === "boolean" ? raw.enabled : DEFAULT_OS_SANDBOX_SETTINGS.enabled,
    applyToCliRuntimes: typeof raw?.applyToCliRuntimes === "boolean"
      ? raw.applyToCliRuntimes
      : DEFAULT_OS_SANDBOX_SETTINGS.applyToCliRuntimes,
    applyToMicroTools: typeof raw?.applyToMicroTools === "boolean"
      ? raw.applyToMicroTools
      : DEFAULT_OS_SANDBOX_SETTINGS.applyToMicroTools,
    protectSensitivePaths: typeof raw?.protectSensitivePaths === "boolean"
      ? raw.protectSensitivePaths
      : DEFAULT_OS_SANDBOX_SETTINGS.protectSensitivePaths,
    networkPolicyForMicroTools,
    extraDeniedPaths: cleanPaths(raw?.extraDeniedPaths),
    extraAllowedWritePaths: cleanPaths(raw?.extraAllowedWritePaths),
  };
}
