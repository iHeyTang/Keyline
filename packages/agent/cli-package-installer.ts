import { spawnRuntime, execRuntimeFile } from "./runtime-command.ts";
import { type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { extendedEnv, resolveExecutable } from "./runtime-adapter.ts";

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
    const npmBin = resolveExecutable("npm");
    if (!npmBin) {
      throw new Error("未检测到本机 npm，请安装最新版 Node.js 和 npm 后重试。");
    }

    let useManaged = options.npmMode === "isolated_prefix";
    if (!useManaged) {
      const managedResolved = resolve(options.managedPrefixDir);
      const existingResolved = options.existingCommandPath ? resolve(options.existingCommandPath) : "";
      if (existingResolved && existingResolved.startsWith(managedResolved)) {
        useManaged = true;
      } else {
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
    }

    const pkgSpec = `${options.packageName}@latest`;
    if (useManaged) {
      mkdirSync(options.managedPrefixDir, { recursive: true, mode: 0o700 });
      if (options.npmMode === "isolated_prefix") {
        const pkgJsonPath = join(options.managedPrefixDir, "package.json");
        if (!existsSync(pkgJsonPath)) {
          writeFileSync(
            pkgJsonPath,
            JSON.stringify({ name: options.managedPackageJsonName ?? "keyline-managed-cli", private: true }, null, 2),
            "utf8",
          );
        }
      }
      const prefixLabel = options.managedPrefixLabel ?? "<Keyline 托管目录>";
      const args = ["install", "--prefix", options.managedPrefixDir, "--no-audit", "--no-fund", ...extraFlags, pkgSpec];
      return {
        executable: npmBin,
        args,
        manager: "npm",
        installScope: "managed",
        commandLine: `npm install --prefix ${prefixLabel} ${[...extraFlags, pkgSpec].join(" ")}`,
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
export function spawnCliInstallJob<TJob extends BaseCliInstallJob>(
  options: SpawnCliInstallJobOptions<TJob>,
): CliInstallProcessHandle<TJob> {
  const { record, plan } = options;
  const maxLogLines = options.maxLogLines ?? CLI_INSTALL_MAX_LOG_LINES;
  const timeoutMs = options.timeoutMs ?? CLI_INSTALL_TIMEOUT_MS;
  let cleanupPath = plan.cleanupPath;
  let timer: NodeJS.Timeout | undefined;
  let child: ChildProcess | undefined;

  const cleanupTemp = () => {
    if (!cleanupPath) return;
    const target = cleanupPath;
    cleanupPath = undefined;
    try {
      unlinkSync(target);
    } catch {
      // ignore
    }
  };

  const clearJobTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const appendLines = (chunk: string) => {
    const clean = stripAnsi(chunk);
    for (const raw of clean.split(/\r?\n/)) {
      const line = raw.trimEnd();
      if (!line.trim()) continue;
      record.logs.push(line.slice(0, 400));
      if (record.logs.length > maxLogLines) {
        record.logs.splice(0, record.logs.length - maxLogLines);
      }
    }
  };

  child = spawnRuntime(plan.executable, plan.args, {
    env: {
      ...extendedEnv(),
      CI: "1",
      NO_COLOR: "1",
      NPM_CONFIG_UPDATE_NOTIFIER: "false",
      HOMEBREW_NO_AUTO_UPDATE: "1",
      ...plan.env,
    },
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout?.on("data", (buf) => appendLines(String(buf)));
  child.stderr?.on("data", (buf) => appendLines(String(buf)));

  timer = setTimeout(() => {
    if (record.status !== "running") return;
    record.status = "failed";
    record.error = "安装超时（超过 5 分钟），请检查网络连接或代理配置后重试。";
    record.finishedAt = Date.now();
    try {
      child?.kill("SIGTERM");
    } catch {
      // ignore
    }
    cleanupTemp();
  }, timeoutMs);
  timer.unref?.();

  child.once("error", (err) => {
    clearJobTimer();
    cleanupTemp();
    if (record.status !== "running") return;
    record.status = "failed";
    record.error = err.message || "无法启动安装进程。";
    record.finishedAt = Date.now();
  });

  child.once("close", (code, signal) => {
    clearJobTimer();
    cleanupTemp();
    if (record.status !== "running") return;
    if (code !== 0) {
      record.status = "failed";
      const tail = [...record.logs].reverse().find((line) => line.trim() && !line.startsWith("$"));
      const reason = signal ? `信号 ${signal}` : `码 ${code ?? -1}`;
      record.error = tail ? `安装进程退出（${reason}）：${tail}` : `安装失败（${reason}）。`;
      record.finishedAt = Date.now();
      return;
    }

    void (async () => {
      try {
        const verified = await options.onVerifyAfterExit();
        if (record.status !== "running") return;
        if (!verified.ok) {
          record.status = "failed";
          record.error = verified.error;
          record.finishedAt = Date.now();
          return;
        }
        if (verified.installedPath) record.installedPath = verified.installedPath;
        if (verified.detectedVersion) record.detectedVersion = verified.detectedVersion;
        if (verified.finalLogLine) record.logs.push(verified.finalLogLine);
        record.status = "succeeded";
        record.finishedAt = Date.now();
      } catch (err) {
        if (record.status !== "running") return;
        record.status = "failed";
        record.error = err instanceof Error ? err.message : "安装后校验失败。";
        record.finishedAt = Date.now();
      }
    })();
  });

  const snapshot = (): TJob => ({
    ...record,
    logs: [...record.logs],
  });

  const cancel = (cancelLogLine = "已取消安装。"): TJob => {
    if (record.status === "running") {
      clearJobTimer();
      record.status = "cancelled";
      record.finishedAt = Date.now();
      record.logs.push(cancelLogLine);
      try {
        child?.kill("SIGTERM");
      } catch {
        // ignore
      }
      cleanupTemp();
    }
    return snapshot();
  };

  const dispose = (): void => {
    clearJobTimer();
    try {
      child?.kill("SIGTERM");
    } catch {
      // ignore
    }
    cleanupTemp();
  };

  return {
    record,
    snapshot,
    cancel,
    dispose,
  };
}
