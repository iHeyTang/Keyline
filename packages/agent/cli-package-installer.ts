import { spawnRuntime, execRuntimeFile } from "./runtime-command.ts";
import { type ChildProcess } from "node:child_process";
import {
  accessSync, constants, copyFileSync, mkdirSync, mkdtempSync, linkSync, rmSync,
  realpathSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import type { ManagedNpmFailure } from "./protocol.ts";
import { extendedEnv, resolveExecutable } from "./runtime-adapter.ts";
import {
  canFailOverManagedNpm, classifyManagedNpmFailure, findManagedNpmCli,
  probeManagedNpmSources, readManagedNpmSource, redactManagedNpmUrls,
} from "./managed-npm-registry.ts";
export { findManagedNpmCli, queryManagedNpmVersion, readManagedNpmSource } from "./managed-npm-registry.ts";

export const CLI_INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
export const CLI_INSTALL_MAX_LOG_LINES = 240;

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "").replace(/\r/g, "");
}

export type CliPackageManager = "npm" | "pypi" | "homebrew";

export interface CliInstallPlan {
  executable: string;
  args: string[];
  manager: CliPackageManager | "script";
  installScope?: "global" | "managed";
  commandLine: string;
  cleanupPath?: string;
  managedNpm?: { cli: string; prefix: string; packageName: string };
  env?: Record<string, string>;
  installedExecutable?: string;
}

export interface BaseCliInstallJob {
  jobId: string;
  commandLine: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  logs: string[];
  startedAt: number;
  finishedAt?: number;
  error?: string;
  installedPath?: string;
  detectedVersion?: string;
  installScope?: "global" | "managed";
  npmFailure?: ManagedNpmFailure;
}

function isWritableDir(dirPath: string): boolean {
  try {
    accessSync(dirPath, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function createManagedNpmBin(): string {
  const binDir = mkdtempSync(join(tmpdir(), "keyline-npm-bin-"));
  const windows = process.platform === "win32";
  try {
    const node = join(binDir, windows ? "node.exe" : "node");
    if (windows) {
      try {
        linkSync(process.execPath, node);
      } catch {
        copyFileSync(process.execPath, node);
      }
    } else {
      symlinkSync(process.execPath, node);
    }
    // Lifecycle scripts may invoke tools by name. These shims exist only during this install.
    for (const tool of ["npm", "npx"]) {
      const script = windows
        ? `@echo off\r\n"%~dp0node.exe" "%KEYLINE_INSTALL_NPM_DIR%\\${tool}-cli.js" %*\r\n`
        : `#!/bin/sh\nexec "$KEYLINE_INSTALL_NODE" "$KEYLINE_INSTALL_NPM_DIR/${tool}-cli.js" "$@"\n`;
      writeFileSync(join(binDir, windows ? `${tool}.cmd` : tool), script, { mode: 0o700 });
    }
    return binDir;
  } catch (error) {
    rmSync(binDir, { recursive: true, force: true });
    throw error;
  }
}

function runExecFile(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    execRuntimeFile(command, [...args], { timeout: timeoutMs, env: extendedEnv(), maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      const exitCode = error && typeof (error as { code?: unknown }).code === "number"
        ? (error as { code: number }).code
        : error ? 1 : 0;
      resolveRun({ code: exitCode, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

export interface ResolveCliPackageInstallPlanOptions {
  manager: CliPackageManager;
  packageName: string;
  action?: "install" | "upgrade";
  installFlags?: readonly string[];
  /**
   * - `auto_global_or_managed`: prefer global npm when writable (unless existing binary is already managed),
   *   falling back to `managedPrefixDir` without sudo (used by AI runtime CLIs).
   * - `isolated_prefix`: always install into `managedPrefixDir` with a private `package.json`
   *   (used by connector extension sidecars for strict isolation and clean uninstall).
   */
  npmMode: "auto_global_or_managed" | "isolated_prefix";
  managedPrefixDir: string;
  managedPrefixLabel?: string;
  managedPackageJsonName?: string;
  existingCommandPath?: string;
}

export async function resolveCliPackageInstallPlan(
  options: ResolveCliPackageInstallPlanOptions,
): Promise<CliInstallPlan> {
  const action = options.action ?? "install";
  const extraFlags = Array.isArray(options.installFlags)
    ? options.installFlags.filter((f) => typeof f === "string" && f.trim())
    : [];

  if (options.manager === "npm") {
    const pkgSpec = `${options.packageName}@latest`;
    const existingRelative = options.existingCommandPath
      ? relative(options.managedPrefixDir, options.existingCommandPath)
      : "..";
    const alreadyManaged = !isAbsolute(existingRelative) && existingRelative !== ".." && !existingRelative.startsWith(`..${sep}`);
    if (options.npmMode === "auto_global_or_managed" && !alreadyManaged) {
      const npmBin = resolveExecutable("npm");
      if (npmBin) {
        const prefixProbe = await runExecFile(npmBin, ["prefix", "-g"], 5_000);
        const globalPrefix = prefixProbe.code === 0 ? prefixProbe.stdout.trim() : "";
        const globalModules = globalPrefix
          ? (process.platform === "win32" ? join(globalPrefix, "node_modules") : join(globalPrefix, "lib", "node_modules"))
          : "";
        const globalBin = globalPrefix
          ? (process.platform === "win32" ? globalPrefix : join(globalPrefix, "bin"))
          : "";
        const globalWritable = Boolean(globalPrefix && isWritableDir(globalModules) && isWritableDir(globalBin));
        if (globalWritable) {
          return {
            executable: npmBin,
            args: ["install", "-g", "--no-audit", "--no-fund", ...extraFlags, pkgSpec],
            manager: "npm",
            installScope: "global",
            commandLine: `npm install -g ${[...extraFlags, pkgSpec].join(" ")}`,
          };
        }
      }
    }

    const managedNpmCli = findManagedNpmCli();
    if (!managedNpmCli) {
      throw new Error("未找到 Keyline 配套的 npm，请更新或重新安装 Keyline 后重试。");
    }
    mkdirSync(options.managedPrefixDir, { recursive: true, mode: 0o700 });
    if (options.npmMode === "isolated_prefix") {
      try {
        writeFileSync(
          join(options.managedPrefixDir, "package.json"),
          JSON.stringify({ name: options.managedPackageJsonName ?? "keyline-managed-cli", private: true }, null, 2),
          { encoding: "utf8", flag: "wx" },
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const prefix = realpathSync(options.managedPrefixDir);
    const prefixLabel = options.managedPrefixLabel ?? "<Keyline 托管目录>";
    return {
      executable: process.execPath,
      args: [managedNpmCli, "install", "--prefix", prefix, "--no-audit", "--no-fund", "--json", ...extraFlags, pkgSpec],
      manager: "npm",
      installScope: "managed",
      managedNpm: {
        cli: managedNpmCli,
        prefix,
        packageName: options.packageName,
      },
      commandLine: `npm install --prefix ${prefixLabel} ${[...extraFlags, pkgSpec].join(" ")}`,
    };
  }

  if (options.manager === "pypi") {
    const uv = resolveExecutable("uv");
    if (uv) {
      const args = ["tool", "install", "--upgrade", options.packageName];
      return { executable: uv, args, manager: "pypi", commandLine: `uv ${args.join(" ")}` };
    }
    const pipx = resolveExecutable("pipx");
    if (pipx) {
      const args = action === "upgrade" ? ["upgrade", options.packageName] : ["install", options.packageName];
      return { executable: pipx, args, manager: "pypi", commandLine: `pipx ${args.join(" ")}` };
    }
    const pip3 = resolveExecutable("pip3") ?? resolveExecutable("pip");
    if (pip3) {
      const args = ["install", "--user", "--upgrade", options.packageName];
      return { executable: pip3, args, manager: "pypi", commandLine: `pip3 ${args.join(" ")}` };
    }
    throw new Error("未检测到 uv、pipx 或 pip3，请先安装 uv 或 Python 环境后重试。");
  }

  if (options.manager === "homebrew") {
    if (process.platform === "win32") throw new Error("Windows 暂不支持通过 Homebrew 自动安装，请手动安装并指定路径。");
    const brew = resolveExecutable("brew");
    if (!brew) {
      throw new Error("未检测到 Homebrew，请先安装 brew 后重试。");
    }
    const args = action === "upgrade" ? ["upgrade", options.packageName] : ["install", options.packageName];
    return { executable: brew, args, manager: "homebrew", commandLine: `brew ${args.join(" ")}` };
  }

  throw new Error(`不支持的安装管理器：${String(options.manager)}`);
}

export type CliInstallVerifyResult =
  | { ok: true; installedPath?: string; detectedVersion?: string; finalLogLine?: string }
  | { ok: false; error: string };

export interface CliInstallProcessHandle<TJob extends BaseCliInstallJob> {
  readonly record: TJob;
  snapshot(): TJob;
  cancel(cancelLogLine?: string): TJob;
  dispose(): void;
}

export interface SpawnCliInstallJobOptions<TJob extends BaseCliInstallJob> {
  record: TJob;
  plan: CliInstallPlan;
  timeoutMs?: number;
  maxLogLines?: number;
  onVerifyAfterExit: () => Promise<CliInstallVerifyResult>;
}

/**
 * Shared background CLI installation runner used by both AI runtime engines and
 * `.kplugin` plugin sidecars. Provides ANSI-stripped rolling logs,
 * timeout enforcement, graceful cancellation, and post-install verification.
 */
const managedInstallQueues = new Map<string, Promise<void>>();

export function spawnCliInstallJob<TJob extends BaseCliInstallJob>(
  options: SpawnCliInstallJobOptions<TJob>,
): CliInstallProcessHandle<TJob> {
  const { record, plan } = options;
  const { managedNpm } = plan;
  const maxLogLines = options.maxLogLines ?? CLI_INSTALL_MAX_LOG_LINES;
  const timeoutMs = options.timeoutMs ?? CLI_INSTALL_TIMEOUT_MS;
  let managedNpmBin: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  let child: ChildProcess | undefined;
  const abort = new AbortController();

  const appendLines = (chunk: string) => {
    const clean = stripAnsi(managedNpm ? redactManagedNpmUrls(chunk) : chunk);
    for (const raw of clean.split(/\r?\n/)) {
      const line = raw.trimEnd();
      if (!line.trim()) continue;
      record.logs.push(line.slice(0, 400));
      if (record.logs.length > maxLogLines) {
        record.logs.splice(0, record.logs.length - maxLogLines);
      }
    }
  };

  const fail = (error: string) => {
    record.status = "failed";
    record.error = error;
    record.finishedAt = Date.now();
  };

  const stopChild = () => {
    clearTimeout(timer);
    abort.abort();
    try { child?.kill("SIGTERM"); } catch { /* process already exited */ }
  };

  const attempt = async (args: string[], env: NodeJS.ProcessEnv) => {
    const spawned = child = spawnRuntime(plan.executable, args, {
      cwd: managedNpm?.prefix,
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let npmOutput = "";
    if (managedNpm) {
      spawned.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        npmOutput = (npmOutput + chunk).slice(-128 * 1024);
      });
    }
    for (const stream of [spawned.stdout, spawned.stderr]) {
      if (stream) createInterface({ input: stream }).on("line", appendLines);
    }
    let spawnError: Error | undefined;
    spawned.once("error", error => { spawnError = error; });
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>(resolve =>
      spawned.once("close", (exitCode, exitSignal) => resolve([exitCode, exitSignal])),
    );
    child = undefined;
    if (spawnError) throw spawnError;
    return { code, signal, npmOutput };
  };

  const run = async () => {
    try {
      if (record.status !== "running") return;
      timer = setTimeout(() => {
        if (record.status !== "running") return;
        fail("安装超时，请检查网络连接或代理配置后重试。");
        stopChild();
      }, timeoutMs);
      timer.unref?.();
      const args = [...plan.args];
      const env: NodeJS.ProcessEnv = {
        ...extendedEnv(),
        CI: "1",
        NO_COLOR: "1",
        NPM_CONFIG_UPDATE_NOTIFIER: "false",
        HOMEBREW_NO_AUTO_UPDATE: "1",
        ...plan.env,
      };
      const configured = managedNpm
        ? await readManagedNpmSource(managedNpm.prefix, managedNpm.packageName, managedNpm.cli, abort.signal)
        : undefined;
      if (record.status !== "running") return;
      if (managedNpm) {
        managedNpmBin = createManagedNpmBin();
        const path = env.PATH;
        if (process.platform === "win32") {
          for (const key of Object.keys(env)) {
            if (key.toUpperCase() === "PATH") delete env[key];
          }
        }
        env.PATH = [managedNpmBin, path].filter(Boolean).join(delimiter);
        env.KEYLINE_INSTALL_NODE = plan.executable;
        env.KEYLINE_INSTALL_NPM_DIR = dirname(managedNpm.cli);
      }
      const candidates = managedNpm
        ? await probeManagedNpmSources(managedNpm.prefix, managedNpm.packageName, configured, managedNpm.cli, abort.signal)
        : [];
      if (record.status !== "running") return;
      const installCandidates = candidates.length ? candidates : [undefined];
      let code: number | null = null;
      let signal: NodeJS.Signals | null = null;
      let npmFailure: ManagedNpmFailure | undefined;
      for (const candidate of installCandidates) {
        if (record.status !== "running") return;
        const attemptArgs = [...args];
        let source = candidate ?? configured;
        if (candidate && managedNpm) {
          const current = await readManagedNpmSource(managedNpm.prefix, managedNpm.packageName, managedNpm.cli, abort.signal);
          if (record.status !== "running") return;
          if (current?.allowPublicMirror) {
            attemptArgs[attemptArgs.length - 1] = `${managedNpm.packageName}@${candidate.version}`;
            attemptArgs.push(`--registry=${candidate.registry}`);
            if (candidate.registry !== current.registry) attemptArgs.push("--omit-lockfile-registry-resolved");
            appendLines(`npm 源：${candidate.host}`);
          } else {
            source = current;
          }
        }
        if (candidate ? source === candidate : configured?.allowPublicMirror) {
          attemptArgs.push("--fetch-retries=0", "--fetch-timeout=30000");
        }
        let npmOutput: string;
        ({ code, signal, npmOutput } = await attempt(attemptArgs, env));
        if (record.status !== "running") return;
        if (code === 0) break;
        npmFailure = managedNpm ? classifyManagedNpmFailure(npmOutput, source) : undefined;
        if (!candidate || source !== candidate || !canFailOverManagedNpm(npmFailure, candidate.tarballHost)) break;
      }
      clearTimeout(timer);
      if (code !== 0) {
        if (npmFailure) record.npmFailure = npmFailure;
        const site = npmFailure?.registryHost ? ` ${npmFailure.registryHost}` : "";
        const messages = {
          network: `无法连接 npm 源${site}，请检查网络或代理后重试。`,
          authentication: `npm 源${site}拒绝访问，请检查账号权限和认证配置。`,
          certificate: `无法验证 npm 源${site}的证书，请检查证书或代理配置。`,
          package: `npm 源${site}没有返回所需的包或版本。`,
        };
        const tail = [...record.logs].reverse().find((line) => line.trim() && !line.startsWith("$"));
        const reason = signal ? `信号 ${signal}` : `码 ${code ?? -1}`;
        const kind = npmFailure?.kind;
        fail(kind && kind !== "other"
          ? messages[kind]
          : tail ? `安装进程退出（${reason}）：${tail}` : `安装失败（${reason}）。`);
        return;
      }
      const verified = await options.onVerifyAfterExit();
      if (record.status !== "running") return;
      if (!verified.ok) {
        fail(verified.error);
        return;
      }
      if (verified.installedPath) record.installedPath = verified.installedPath;
      if (verified.detectedVersion) record.detectedVersion = verified.detectedVersion;
      if (verified.finalLogLine) record.logs.push(verified.finalLogLine);
      record.status = "succeeded";
      record.finishedAt = Date.now();
    } catch (error) {
      if (record.status !== "running") return;
      const message = error instanceof Error ? error.message : "安装失败。";
      fail(managedNpm ? redactManagedNpmUrls(message) : message);
    } finally {
      clearTimeout(timer);
      if (plan.cleanupPath) {
        try { unlinkSync(plan.cleanupPath); } catch { /* best effort */ }
      }
      if (managedNpmBin) {
        try { rmSync(managedNpmBin, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    }
  };

  if (managedNpm) {
    // Managed engines can share a prefix, unlike isolated plugin Sidecars.
    const key = process.platform === "win32" ? managedNpm.prefix.toLowerCase() : managedNpm.prefix;
    const previous = managedInstallQueues.get(key);
    if (previous) appendLines("等待同一目录的安装完成。");
    const pending = (previous ?? Promise.resolve()).then(run);
    managedInstallQueues.set(key, pending);
    void pending.finally(() => {
      if (managedInstallQueues.get(key) === pending) managedInstallQueues.delete(key);
    });
  } else {
    void run();
  }

  const snapshot = (): TJob => ({ ...record, logs: [...record.logs] });
  const cancel = (cancelLogLine = "已取消安装。"): TJob => {
    if (record.status === "running") {
      record.status = "cancelled";
      record.finishedAt = Date.now();
      record.logs.push(cancelLogLine);
      stopChild();
    }
    return snapshot();
  };

  return { record, snapshot, cancel, dispose: () => { cancel(); } };
}
