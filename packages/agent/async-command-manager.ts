import { localProcessEnv, redactCommandOutput } from "./pi-process.ts";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type WriteStream,
} from "node:fs";
import { join, resolve } from "node:path";
import { boundText, errorMessage, type ActiveAsyncCommandSummary } from "./protocol.ts";
import { buildEnhancedShellEnv } from "./runtime-adapter.ts";
import {
  isMacOsSandboxAvailable,
  wrapCommandWithOsSandbox,
  type MacOsSeatbeltProfileOptions,
} from "./os-sandbox.ts";

export type AsyncCommandStatus =
  | "running"
  | "completed"
  | "failed"
  | "timed_out"
  | "unknown"
  | "cancelled";

export interface AsyncCommandStartInput {
  restrictedEnv?: boolean;
  osSandbox?: MacOsSeatbeltProfileOptions & { enabled?: boolean };
  command: string;
  label?: string;
  cwd: string;
  extraEnv?: Record<string, string>;
  timeoutSec?: number;
  wakeOnComplete?: boolean;
  wakeNote?: string;
  runId: string;
  channelId: string;
  agentId: string;
  taskId?: string;
  rootTaskId?: string;
}

export interface AsyncCommandJobSnapshot {
  jobId: string;
  label: string;
  command: string;
  cwd: string;
  status: AsyncCommandStatus;
  runId: string;
  channelId: string;
  agentId: string;
  taskId?: string;
  rootTaskId?: string;
  pid?: number;
  startedAt: number;
  finishedAt?: number;
  durationMs: number;
  timeoutSec: number;
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
  logPath: string;
  outputBytes: number;
  tailOutput: string;
  wakeOnComplete: boolean;
  wakeNote?: string;
  wakeTriggered: boolean;
  wakeAcknowledged: boolean;
  reattached?: boolean;
  sandboxed?: boolean;
  sandboxEngine?: "macos_seatbelt" | "none";
}

interface PersistedAsyncCommandJob {
  restrictedEnv?: boolean;
  jobId: string;
  label: string;
  command: string;
  cwd: string;
  runId: string;
  channelId: string;
  agentId: string;
  taskId?: string;
  rootTaskId?: string;
  pid: number;
  startedAt: number;
  timeoutSec: number;
  logPath: string;
  exitPath: string;
  wakeOnComplete: boolean;
  wakeNote?: string;
}

type WindowsPendingJob = Pick<PersistedAsyncCommandJob,
  "jobId" | "label" | "cwd" | "runId" | "channelId" | "agentId" | "taskId" | "rootTaskId" | "startedAt" | "timeoutSec"
>;

interface AsyncCommandJobInternal {
  foreground?: () => void;
  restrictedEnv?: boolean;
  jobId: string;
  label: string;
  command: string;
  cwd: string;
  status: AsyncCommandStatus;
  runId: string;
  channelId: string;
  agentId: string;
  taskId?: string;
  rootTaskId?: string;
  pid?: number;
  startedAt: number;
  finishedAt?: number;
  timeoutSec: number;
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
  logPath: string;
  exitPath?: string;
  usesDirectLogFile: boolean;
  lastObservedAt?: number;
  outputBytes: number;
  tailBuffer: string;
  wakeOnComplete: boolean;
  wakeNote?: string;
  wakeTriggered: boolean;
  wakeAcknowledged: boolean;
  suppressWakeup: boolean;
  reattached: boolean;
  sandboxed?: boolean;
  sandboxEngine?: "macos_seatbelt" | "none";
  sandboxCleanup?: () => void;
  child?: ChildProcess;
  logStream?: WriteStream;
  timer?: ReturnType<typeof setTimeout>;
  pollTimer?: ReturnType<typeof setInterval>;
  finalized: boolean;
}

export interface AsyncCommandManagerOptions {
  logDir: string;
  maxConcurrentPerScope?: number;
  maxConcurrentGlobal?: number;
  maxHistoryEntries?: number;
  onJobFinished?: (snapshot: AsyncCommandJobSnapshot) => void;
  onJobStateChanged?: (snapshot: AsyncCommandJobSnapshot) => void;
}

export interface AsyncCommandReattachResult {
  reattachedRunning: number;
  finalizedOnReattach: number;
  jobIds: string[];
  unknownJobIds?: string[];
}

const DEFAULT_TIMEOUT_SEC = 1_800;
const MIN_TIMEOUT_SEC = 1;
const MAX_TIMEOUT_SEC = 7_200;
const DEFAULT_MAX_CONCURRENT_PER_SCOPE = 8;
const DEFAULT_MAX_CONCURRENT_GLOBAL = 24;
const DEFAULT_MAX_HISTORY_ENTRIES = 100;
const MAX_MEMORY_TAIL_CHARS = 32_000;
const MAX_DISK_TAIL_BYTES = 128 * 1024;
const DEFAULT_TAIL_CHARS = 3_000;
const MAX_TAIL_CHARS = 12_000;
const ACTIVE_JOBS_MANIFEST_NAME = "active-jobs.json";
const WINDOWS_PENDING_MANIFEST_NAME = "windows-pending-jobs.json";
const UNKNOWN_WINDOWS_RESULT = "Keyline 重启后无法确认此后台命令的执行结果。进程可能仍在运行，请先核对日志、进程和实际产物，避免重复执行。";
const REATTACH_POLL_INTERVAL_MS = 350;

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "").replace(/\r\n/g, "\n");
}

export function formatAsyncCommandDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1_000) return `${safe}ms`;
  const totalSec = safe / 1_000;
  if (totalSec < 60) return `${totalSec < 10 ? totalSec.toFixed(1) : Math.round(totalSec)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

function deriveLabel(command: string, explicit?: string): string {
  const cleanExplicit = explicit?.replace(/\s+/g, " ").trim();
  if (cleanExplicit) return boundText(cleanExplicit, 80);
  const firstLine = command
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith("#")) ?? command.trim();
  return boundText(firstLine.replace(/\s+/g, " "), 64) || "后台命令";
}

function resolvePosixShell(): string {
  const preferred = process.env.SHELL?.trim();
  if (preferred && (preferred.endsWith("/zsh") || preferred.endsWith("/bash") || preferred.endsWith("/sh")) && existsSync(preferred)) {
    return preferred;
  }
  for (const candidate of ["/bin/zsh", "/bin/bash", "/bin/sh"]) {
    if (existsSync(candidate)) return candidate;
  }
  return "/bin/sh";
}

function isProcessAlive(pid: number | undefined): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function readDiskLogTail(logPath: string, maxBytes = MAX_DISK_TAIL_BYTES): { outputBytes: number; tailText: string } {
  try {
    const stat = statSync(logPath);
    const size = stat.size;
    if (size <= 0) return { outputBytes: 0, tailText: "" };
    const readLen = Math.min(size, maxBytes);
    const offset = Math.max(0, size - readLen);
    const fd = openSync(logPath, "r");
    try {
      const buf = Buffer.allocUnsafe(readLen);
      let totalRead = 0;
      while (totalRead < readLen) {
        const bytesRead = readSync(fd, buf, totalRead, readLen - totalRead, offset + totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      return {
        outputBytes: size,
        tailText: buf.subarray(0, totalRead).toString("utf8"),
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { outputBytes: 0, tailText: "" };
  }
}

function readExitMarker(exitPath: string | undefined): { exitCode: number; finishedAt?: number } | null {
  if (!exitPath || !existsSync(exitPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(exitPath, "utf8")) as { exitCode?: unknown; finishedAt?: unknown };
    if (typeof parsed.exitCode !== "number" || !Number.isFinite(parsed.exitCode)) return null;
    const finishedAt = typeof parsed.finishedAt === "number" && Number.isFinite(parsed.finishedAt)
      ? parsed.finishedAt
      : undefined;
    return { exitCode: parsed.exitCode, ...(finishedAt !== undefined ? { finishedAt } : {}) };
  } catch {
    return null;
  }
}

function signalTree(pid: number | undefined, child: ChildProcess | undefined, signal: NodeJS.Signals): void {
  if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
    try {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
    } catch { /* ignore */ }
    return;
  }
  if (process.platform !== "win32" && typeof pid === "number" && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Process group may already have exited; fall back to direct child signal.
    }
  }
  try { child?.kill(signal); } catch { /* ignore */ }
}

function terminateChildTree(pid: number | undefined, child: ChildProcess | undefined): void {
  if (!pid && !child) return;
  const effectivePid = pid ?? child?.pid;
  signalTree(effectivePid, child, "SIGTERM");
  // taskkill already forces termination. A second kill could target a reused PID.
  if (process.platform === "win32") return;
  const force = setTimeout(() => {
    signalTree(effectivePid, child, "SIGKILL");
  }, 1_200);
  force.unref?.();
}

export function buildAsyncCommandTriggerLabel(job: AsyncCommandJobSnapshot): string {
  if (job.status === "unknown") return `后台命令结果待核实（${job.label}）`;
  const dur = formatAsyncCommandDuration(job.durationMs);
  if (job.status === "completed") {
    return `后台命令已完成（${job.label}，退出码 0，耗时 ${dur}），已自动续跑`;
  }
  if (job.status === "timed_out") {
    return `后台命令超时终止（${job.label}，超过 ${job.timeoutSec}s），已自动唤醒处理`;
  }
  const codeText = typeof job.exitCode === "number"
    ? `退出码 ${job.exitCode}`
    : (job.signal ? `信号 ${job.signal}` : "异常退出");
  return `后台命令执行失败（${job.label}，${codeText}，耗时 ${dur}），已自动唤醒排查`;
}

export function buildAsyncCommandWakeupPrompt(job: AsyncCommandJobSnapshot): string {
  if (job.status === "unknown") return UNKNOWN_WINDOWS_RESULT;
  const dur = formatAsyncCommandDuration(job.durationMs);
  const statusLabel = job.status === "completed"
    ? "成功完成（exitCode=0）"
    : job.status === "timed_out"
      ? `超时终止（超过 ${job.timeoutSec}s）`
      : `执行失败（exitCode=${job.exitCode ?? "null"}${job.signal ? `, signal=${job.signal}` : ""}）`;
  const cleanTail = job.tailOutput.trim();
  const sections: string[] = [
    `【Keyline 异步后台命令完成通知】`,
    `- 任务标签：${job.label}（jobId: ${job.jobId}）`,
    `- 执行结果：${statusLabel}，总耗时 ${dur}`,
    `- 工作目录：${job.cwd}`,
    `- 执行命令：\`${boundText(job.command.replace(/\s+/g, " ").trim(), 240)}\``,
    `- 完整日志：\`${job.logPath}\`（共 ${job.outputBytes} 字节）`,
    ...(job.error ? [`- 错误信息：${job.error}`] : []),
    ...(job.wakeNote?.trim() ? [`- 你发起命令时留下的后续衔接说明：${job.wakeNote.trim()}`] : []),
  ];
  if (cleanTail) {
    sections.push(`输出尾部摘要（如需完整上下文可直接读取上述日志文件）：\n\`\`\`\n${boundText(cleanTail, 3_600)}\n\`\`\``);
  } else {
    sections.push("（命令未产生标准输出或错误输出。）");
  }
  sections.push("请直接基于本次命令结果继续推进后续步骤：若还有新的长耗时命令需要等待，调用 `async_command_start` 后只需用一句话简述当前进展与正在执行的任务即可结束本轮（无需展开长篇阶段汇报）；若全部完成，请直接输出自包含的最终交付结论与关键验收信息（不要只写「见上条汇报」）。");
  return sections.join("\n\n");
}

export class AsyncCommandManager {
  private readonly logDir: string;
  private readonly maxConcurrentPerScope: number;
  private readonly maxConcurrentGlobal: number;
  private readonly maxHistoryEntries: number;
  private readonly onJobFinished?: (snapshot: AsyncCommandJobSnapshot) => void;
  private readonly onJobStateChanged?: (snapshot: AsyncCommandJobSnapshot) => void;
  private readonly jobs = new Map<string, AsyncCommandJobInternal>();
  private closed = false;
  private detachedForRestart = false;

  constructor(options: AsyncCommandManagerOptions) {
    this.logDir = options.logDir;
    this.maxConcurrentPerScope = options.maxConcurrentPerScope ?? DEFAULT_MAX_CONCURRENT_PER_SCOPE;
    this.maxConcurrentGlobal = options.maxConcurrentGlobal ?? DEFAULT_MAX_CONCURRENT_GLOBAL;
    this.maxHistoryEntries = options.maxHistoryEntries ?? DEFAULT_MAX_HISTORY_ENTRIES;
    this.onJobFinished = options.onJobFinished;
    this.onJobStateChanged = options.onJobStateChanged;
  }

  private manifestPath(): string {
    return join(this.logDir, process.platform === "win32" ? WINDOWS_PENDING_MANIFEST_NAME : ACTIVE_JOBS_MANIFEST_NAME);
  }

  private persistActiveJobs(): void {
    try {
      const running: (PersistedAsyncCommandJob | WindowsPendingJob)[] = [];
      for (const job of this.jobs.values()) {
        if (job.status !== "running") continue;
        if (process.platform === "win32") {
          // Pipe handles cannot be recovered after restart. Persist only scope
          // metadata, never the command, its environment, or a reusable PID.
          running.push({
            jobId: job.jobId,
            label: job.label === deriveLabel(job.command) ? "后台命令" : job.label,
            cwd: job.cwd,
            runId: job.runId,
            channelId: job.channelId,
            agentId: job.agentId,
            taskId: job.taskId,
            rootTaskId: job.rootTaskId,
            startedAt: job.startedAt,
            timeoutSec: job.timeoutSec,
          });
          continue;
        }
        if (!job.usesDirectLogFile || !job.pid || !job.exitPath) continue;
        running.push({
          ...(job.restrictedEnv ? { restrictedEnv: true } : {}),
          jobId: job.jobId,
          label: job.label,
          command: job.command,
          cwd: job.cwd,
          runId: job.runId,
          channelId: job.channelId,
          agentId: job.agentId,
          ...(job.taskId ? { taskId: job.taskId } : {}),
          ...(job.rootTaskId ? { rootTaskId: job.rootTaskId } : {}),
          pid: job.pid,
          startedAt: job.startedAt,
          timeoutSec: job.timeoutSec,
          logPath: job.logPath,
          exitPath: job.exitPath,
          wakeOnComplete: job.wakeOnComplete,
          ...(job.wakeNote ? { wakeNote: job.wakeNote } : {}),
        });
      }
      const target = this.manifestPath();
      if (running.length === 0) {
        if (existsSync(target)) rmSync(target, { force: true });
        return;
      }
      mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
      const tmp = `${target}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
      writeFileSync(tmp, JSON.stringify({ jobs: running }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, target);
    } catch {
      // Best-effort persistence; never crash runtime on disk errors.
    }
  }

  start(input: AsyncCommandStartInput): AsyncCommandJobSnapshot {
    if (this.closed) {
      throw new Error("Keyline 正在关闭，无法启动新的后台命令。");
    }
    const command = input.command.trim();
    if (!command) {
      throw new Error("请提供要执行的 shell 命令（command 不能为空）。");
    }
    const cwd = resolve(input.cwd);
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      throw new Error(`工作目录不存在或不是目录：${cwd}`);
    }

    const scopeKey = input.rootTaskId ?? input.channelId;
    let runningGlobal = 0;
    let runningScope = 0;
    for (const job of this.jobs.values()) {
      if (job.status !== "running") continue;
      runningGlobal += 1;
      if ((job.rootTaskId ?? job.channelId) === scopeKey) {
        runningScope += 1;
      }
    }
    if (runningScope >= this.maxConcurrentPerScope) {
      throw new Error(`当前任务/会话中已有 ${runningScope} 个正在运行的后台命令（上限 ${this.maxConcurrentPerScope} 个），请先等待完成或取消不需要的命令。`);
    }
    if (runningGlobal >= this.maxConcurrentGlobal) {
      throw new Error(`全局正在运行的后台命令已达上限（${this.maxConcurrentGlobal} 个），请稍后再试。`);
    }

    const rawTimeout = typeof input.timeoutSec === "number" && Number.isFinite(input.timeoutSec)
      ? Math.round(input.timeoutSec)
      : DEFAULT_TIMEOUT_SEC;
    const timeoutSec = Math.max(MIN_TIMEOUT_SEC, Math.min(MAX_TIMEOUT_SEC, rawTimeout));

    mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
    const jobId = `acmd_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const logPath = join(this.logDir, `${jobId}.log`);
    const exitPath = join(this.logDir, `${jobId}.exit.json`);
    const exitTmpPath = join(this.logDir, `.${jobId}.exit.tmp`);
    const label = deriveLabel(command, input.label);
    const now = Date.now();

    const baseEnv = buildEnhancedShellEnv({
      ...(input.extraEnv ?? {}),
      CI: process.env.CI ?? "1",
      KEYLINE_ASYNC_COMMAND_ID: jobId,
    });

    const env = input.restrictedEnv ? localProcessEnv(baseEnv) : baseEnv;
    const useDirectPosixFile = process.platform !== "win32";
    let child: ChildProcess;
    let logStream: WriteStream | undefined;
    let sandboxed = false;
    let sandboxEngine: "macos_seatbelt" | "none" = "none";
    let sandboxCleanup: (() => void) | undefined;

    if (useDirectPosixFile) {
      const shell = resolvePosixShell();
      const logFd = openSync(logPath, "a", 0o600);
      // Run user command in a child shell so `exit N` still lets the wrapper record the exit marker atomically,
      // and redirect stdout/stderr directly to the log file fd so daemon restarts never trigger SIGPIPE.
      const wrapper = `"$1" -c "$2"\n__k_ec=$?\nprintf '{"exitCode":%d,"finishedAt":%s000}\\n' "$__k_ec" "$(date +%s)" > "$3" 2>/dev/null && mv -f "$3" "$4" 2>/dev/null\nexit "$__k_ec"`;
      const rawArgs = ["-c", wrapper, "--", shell, command, exitTmpPath, exitPath];
      const wrapped = input.osSandbox && input.osSandbox.enabled !== false && isMacOsSandboxAvailable()
        ? wrapCommandWithOsSandbox(shell, rawArgs, {
            ...input.osSandbox,
            allowedWriteDirs: [...(input.osSandbox.allowedWriteDirs ?? []), this.logDir],
            profileDir: join(this.logDir, ".sandbox-profiles"),
          })
        : { command: shell, args: rawArgs, active: false, engine: "none" as const, cleanup: () => {} };
      sandboxed = wrapped.active;
      sandboxEngine = wrapped.engine;
      sandboxCleanup = wrapped.cleanup;
      try {
        child = spawn(wrapped.command, wrapped.args, {
          cwd,
          env,
          detached: true,
          stdio: ["ignore", logFd, logFd],
        });
      } catch (err) {
        wrapped.cleanup();
        throw err;
      } finally {
        closeSync(logFd);
      }
    } else {
      logStream = createWriteStream(logPath, { flags: "a", mode: 0o600 });
      logStream.on("error", () => {
        // Never crash host engine on disk write issues.
      });
      // cmd /s /c removes exactly the outer quotes. Let the command's own
      // quoted paths pass through intact instead of applying C argv escaping.
      child = spawn(process.env.COMSPEC || "cmd.exe", ["/d", "/s", "/c", `"${command}"`], {
        cwd,
        env,
        windowsVerbatimArguments: true,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    }

    const job: AsyncCommandJobInternal = {
      jobId,
      label,
      command,
      cwd,
      status: "running",
      runId: input.runId,
      channelId: input.channelId,
      agentId: input.agentId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.rootTaskId ? { rootTaskId: input.rootTaskId } : {}),
      ...(typeof child.pid === "number" ? { pid: child.pid } : {}),
      startedAt: now,
      timeoutSec,
      restrictedEnv: input.restrictedEnv,
      logPath,
      ...(useDirectPosixFile ? { exitPath } : {}),
      usesDirectLogFile: useDirectPosixFile,
      outputBytes: 0,
      tailBuffer: "",
      wakeOnComplete: input.wakeOnComplete !== false,
      ...(input.wakeNote?.trim() ? { wakeNote: boundText(input.wakeNote.trim(), 600) } : {}),
      wakeTriggered: false,
      wakeAcknowledged: false,
      suppressWakeup: false,
      reattached: false,
      sandboxed,
      sandboxEngine,
      ...(sandboxCleanup ? { sandboxCleanup } : {}),
      child,
      logStream,
      finalized: false,
    };

    if (!useDirectPosixFile && child.stdout && child.stderr) {
      const appendChunk = (chunk: Buffer) => {
        if (chunk.byteLength === 0) return;
        job.outputBytes += chunk.byteLength;
        try {
          job.logStream?.write(chunk);
        } catch { /* ignore */ }
        const text = chunk.toString("utf8");
        job.tailBuffer += text;
        if (job.tailBuffer.length > MAX_MEMORY_TAIL_CHARS) {
          job.tailBuffer = job.tailBuffer.slice(job.tailBuffer.length - MAX_MEMORY_TAIL_CHARS);
        }
      };
      child.stdout.on("data", appendChunk);
      child.stderr.on("data", appendChunk);
    }

    this.armTimeoutTimer(job, timeoutSec * 1_000);

    child.once("error", (err) => {
      if (this.detachedForRestart) return;
      const msg = `启动命令失败：${errorMessage(err)}`;
      this.finalizeJob(job, "failed", null, null, msg);
    });

    child.once("close", (code, signal) => {
      if (this.detachedForRestart) return;
      if (job.status === "cancelled") {
        this.finalizeJob(job, "cancelled", code, signal, job.error);
        return;
      }
      if (job.status === "timed_out") {
        this.finalizeJob(job, "timed_out", code, signal, job.error);
        return;
      }
      const nextStatus: AsyncCommandStatus = code === 0 && !signal ? "completed" : "failed";
      this.finalizeJob(job, nextStatus, code, signal);
    });

    this.jobs.set(jobId, job);
    this.pruneHistory();
    this.persistActiveJobs();
    return this.toSnapshot(job, DEFAULT_TAIL_CHARS);
  }

  /** Finish inline if possible. After the wait budget, keep the same job and its normal wakeup. */
  waitForResult(jobId: string, waitMs: number, signal: AbortSignal): Promise<AsyncCommandJobSnapshot> {
    const job = this.jobs.get(jobId);
    if (!job || job.foreground) throw new Error("后台命令不可用。");
    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        delete job.foreground;
        signal.removeEventListener("abort", finish);
        if (signal.aborted) {
          this.cancel(jobId, { suppressWakeup: true, reason: "当前运行已取消" });
          reject(new Error("当前运行已取消。"));
          return;
        }
        if (job.status !== "running") job.wakeAcknowledged = true;
        resolve(this.toSnapshot(job, 8_000));
      };
      const timer = setTimeout(finish, waitMs);
      job.foreground = finish;
      signal.addEventListener("abort", finish, { once: true });
      if (job.finalized || signal.aborted) finish();
    });
  }

  private armTimeoutTimer(job: AsyncCommandJobInternal, remainingMs: number): void {
    if (job.timer) clearTimeout(job.timer);
    job.timer = setTimeout(() => {
      if (job.finalized || job.status !== "running" || this.detachedForRestart) return;
      job.status = "timed_out";
      job.error = `命令运行超过 ${job.timeoutSec} 秒超时上限，已被 Keyline 宿主终止。`;
      terminateChildTree(job.pid, job.child);
      // Safety net in case a stubborn child ignores signals and delays exit.
      const fallbackFinalize = setTimeout(() => {
        if (!this.detachedForRestart) {
          this.finalizeJob(job, "timed_out", null, "SIGKILL", job.error);
        }
      }, 2_500);
      fallbackFinalize.unref?.();
    }, Math.max(50, remainingMs));
    job.timer.unref?.();
  }

  /**
   * Detaches cleanly from running POSIX async commands before a planned restart so they
   * keep running uninterrupted across daemon/app replacement and can be reattached on boot.
   */
  prepareForRestart(): string[] {
    this.detachedForRestart = true;
    this.persistActiveJobs();
    const preserved: string[] = [];
    for (const job of this.jobs.values()) {
      if (job.status !== "running") continue;
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = undefined;
      }
      if (job.pollTimer) {
        clearInterval(job.pollTimer);
        job.pollTimer = undefined;
      }
      if (job.usesDirectLogFile && job.pid) {
        preserved.push(job.jobId);
        if (job.child) {
          job.child.removeAllListeners("close");
          job.child.removeAllListeners("error");
          try { job.child.unref(); } catch { /* ignore */ }
        }
      }
    }
    return preserved;
  }

  // Recover a read-only record for status queries. No process probing,
  // cancellation, completion event, or automatic continuation is safe here.
  private restoreWindowsStatus(records: unknown[]): string[] {
    const unknownJobIds: string[] = [];
    for (const raw of records.slice(0, this.maxHistoryEntries)) {
      if (!raw || typeof raw !== "object") continue;
      const job = raw as WindowsPendingJob;
      if (typeof job.jobId !== "string" || !/^acmd_[a-f0-9]{10}$/.test(job.jobId)
        || this.jobs.has(job.jobId) || ![job.label, job.cwd, job.runId, job.channelId, job.agentId].every(v => typeof v === "string")
        || (job.rootTaskId !== undefined && typeof job.rootTaskId !== "string")
        || (job.taskId !== undefined && typeof job.taskId !== "string")
        || !Number.isFinite(job.startedAt) || !Number.isFinite(job.timeoutSec)) continue;
      const logPath = join(this.logDir, job.jobId + ".log");
      let disk = { outputBytes: 0, tailText: "" };
      let lastObservedAt = job.startedAt;
      try {
        const log = lstatSync(logPath);
        if (log.isFile()) {
          disk = readDiskLogTail(logPath);
          lastObservedAt = log.mtimeMs;
        }
      } catch { /* Missing logs do not imply success or failure. */ }
      this.jobs.set(job.jobId, {
        jobId: job.jobId, label: job.label, command: "", cwd: job.cwd, status: "unknown",
        runId: job.runId, channelId: job.channelId, agentId: job.agentId,
        taskId: job.taskId, rootTaskId: job.rootTaskId, startedAt: job.startedAt, timeoutSec: job.timeoutSec,
        error: UNKNOWN_WINDOWS_RESULT, logPath, usesDirectLogFile: false, lastObservedAt,
        outputBytes: disk.outputBytes, tailBuffer: disk.tailText,
        wakeOnComplete: false, wakeTriggered: false, wakeAcknowledged: true,
        suppressWakeup: true, reattached: false, finalized: true,
      });
      unknownJobIds.push(job.jobId);
    }
    this.pruneHistory();
    this.persistActiveJobs();
    return unknownJobIds;
  }

  /**
   * Reattaches to any persisted POSIX async commands that survived a planned restart
   * (or picks up their completion result if they finished while Keyline was restarting).
   */
  reattachPersistedJobs(): AsyncCommandReattachResult {
    const empty: AsyncCommandReattachResult = {
      reattachedRunning: 0,
      finalizedOnReattach: 0,
      jobIds: [],
    };
    if (this.closed) return empty;
    const manifest = this.manifestPath();
    if (!existsSync(manifest)) return empty;

    let persisted: PersistedAsyncCommandJob[] = [];
    try {
      const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { jobs?: unknown };
      if (Array.isArray(parsed.jobs)) {
        if (process.platform === "win32") {
          return { ...empty, unknownJobIds: this.restoreWindowsStatus(parsed.jobs) };
        }
        persisted = parsed.jobs.filter((item): item is PersistedAsyncCommandJob => (
          Boolean(item)
          && typeof item === "object"
          && typeof (item as PersistedAsyncCommandJob).jobId === "string"
          && typeof (item as PersistedAsyncCommandJob).pid === "number"
          && typeof (item as PersistedAsyncCommandJob).logPath === "string"
        ));
      }
    } catch {
      return empty;
    }

    let reattachedRunning = 0;
    let finalizedOnReattach = 0;
    const jobIds: string[] = [];

    for (const entry of persisted) {
      if (this.jobs.has(entry.jobId)) continue;
      const job: AsyncCommandJobInternal = {
        jobId: entry.jobId,
        label: entry.label,
        command: entry.command,
        cwd: entry.cwd,
        status: "running",
        runId: entry.runId,
        channelId: entry.channelId,
        agentId: entry.agentId,
        ...(entry.taskId ? { taskId: entry.taskId } : {}),
        ...(entry.rootTaskId ? { rootTaskId: entry.rootTaskId } : {}),
        pid: entry.pid,
        startedAt: entry.startedAt,
        timeoutSec: entry.timeoutSec,
        restrictedEnv: entry.restrictedEnv,
        logPath: entry.logPath,
        exitPath: entry.exitPath,
        usesDirectLogFile: true,
        outputBytes: 0,
        tailBuffer: "",
        wakeOnComplete: entry.wakeOnComplete,
        ...(entry.wakeNote ? { wakeNote: entry.wakeNote } : {}),
        wakeTriggered: false,
        wakeAcknowledged: false,
        suppressWakeup: false,
        reattached: true,
        finalized: false,
      };
      this.jobs.set(job.jobId, job);
      jobIds.push(job.jobId);

      const exitMarker = readExitMarker(job.exitPath);
      if (exitMarker) {
        const nextStatus: AsyncCommandStatus = exitMarker.exitCode === 0 ? "completed" : "failed";
        this.finalizeJob(job, nextStatus, exitMarker.exitCode, null, undefined, exitMarker.finishedAt);
        finalizedOnReattach += 1;
        continue;
      }

      if (isProcessAlive(job.pid)) {
        const remainingMs = Math.max(1_000, entry.startedAt + entry.timeoutSec * 1_000 - Date.now());
        this.armTimeoutTimer(job, remainingMs);
        this.startReattachedPoller(job);
        reattachedRunning += 1;
        continue;
      }

      // Process exited before reattach and left no exit marker (e.g., OS reboot / SIGKILL).
      this.finalizeJob(job, "failed", null, null, "后台命令在 Keyline 重启前已退出。");
      finalizedOnReattach += 1;
    }

    this.persistActiveJobs();
    return { reattachedRunning, finalizedOnReattach, jobIds };
  }

  private startReattachedPoller(job: AsyncCommandJobInternal): void {
    let missedLivenessTicks = 0;
    job.pollTimer = setInterval(() => {
      if (job.finalized || job.status !== "running" || this.closed || this.detachedForRestart) {
        if (job.pollTimer) {
          clearInterval(job.pollTimer);
          job.pollTimer = undefined;
        }
        return;
      }
      const exitMarker = readExitMarker(job.exitPath);
      if (exitMarker) {
        const nextStatus: AsyncCommandStatus = exitMarker.exitCode === 0 ? "completed" : "failed";
        this.finalizeJob(job, nextStatus, exitMarker.exitCode, null, undefined, exitMarker.finishedAt);
        return;
      }
      if (!isProcessAlive(job.pid)) {
        missedLivenessTicks += 1;
        // Wait 1 extra poll tick so the wrapper's atomic `mv` of exit marker is never raced.
        if (missedLivenessTicks >= 2) {
          const finalMarker = readExitMarker(job.exitPath);
          if (finalMarker) {
            const nextStatus: AsyncCommandStatus = finalMarker.exitCode === 0 ? "completed" : "failed";
            this.finalizeJob(job, nextStatus, finalMarker.exitCode, null, undefined, finalMarker.finishedAt);
          } else {
            this.finalizeJob(job, "failed", null, null, "重新接管的后台命令已退出（未捕获退出码）。");
          }
        }
      } else {
        missedLivenessTicks = 0;
      }
    }, REATTACH_POLL_INTERVAL_MS);
    job.pollTimer.unref?.();
  }

  private shouldAcknowledge(
    job: AsyncCommandJobInternal,
    opts?: {
      acknowledgeByRunId?: string;
      acknowledgeScope?: { rootTaskId?: string; agentId?: string };
    },
  ): boolean {
    if (job.status === "running" || job.wakeTriggered) return false;
    if (opts?.acknowledgeByRunId && opts.acknowledgeByRunId === job.runId) {
      return true;
    }
    if (
      opts?.acknowledgeScope?.rootTaskId
      && opts.acknowledgeScope.agentId
      && job.agentId === opts.acknowledgeScope.agentId
      && (job.rootTaskId === opts.acknowledgeScope.rootTaskId || job.taskId === opts.acknowledgeScope.rootTaskId)
    ) {
      return true;
    }
    return false;
  }

  getStatus(
    jobId: string,
    opts?: {
      tailChars?: number;
      acknowledgeByRunId?: string;
      acknowledgeScope?: { rootTaskId?: string; agentId?: string };
    },
  ): AsyncCommandJobSnapshot | undefined {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    // If the originating run (or an active follow-up run by the same partner on the same Matter)
    // inspects an already-finished job before its wakeup fires, mark acknowledged so we don't
    // enqueue a redundant duplicate wakeup turn.
    if (this.shouldAcknowledge(job, opts)) {
      job.wakeAcknowledged = true;
    }
    return this.toSnapshot(job, opts?.tailChars ?? DEFAULT_TAIL_CHARS);
  }

  listJobs(filter?: {
    rootTaskId?: string;
    channelId?: string;
    onlyRunning?: boolean;
    tailChars?: number;
    acknowledgeByRunId?: string;
    acknowledgeScope?: { rootTaskId?: string; agentId?: string };
  }): AsyncCommandJobSnapshot[] {
    const tailChars = filter?.tailChars ?? 600;
    const result: AsyncCommandJobSnapshot[] = [];
    for (const job of this.jobs.values()) {
      if (filter?.onlyRunning && job.status !== "running") continue;
      if (filter?.rootTaskId) {
        if (job.rootTaskId !== filter.rootTaskId && job.taskId !== filter.rootTaskId) continue;
      } else if (filter?.channelId) {
        if (job.channelId !== filter.channelId) continue;
      }
      if (this.shouldAcknowledge(job, filter)) {
        job.wakeAcknowledged = true;
      }
      result.push(this.toSnapshot(job, tailChars));
    }
    return result.sort((a, b) => b.startedAt - a.startedAt);
  }

  hasUnknownResult(runIds: readonly string[], taskId?: string): boolean {
    for (const job of this.jobs.values()) {
      if (job.status === "unknown" && (runIds.includes(job.runId) || (taskId && job.taskId === taskId))) {
        return true;
      }
    }
    return false;
  }

  listActiveForMatter(rootTaskId: string) {
    const active: Pick<AsyncCommandJobSnapshot, "jobId" | "runId" | "taskId" | "label" | "startedAt">[] = [];
    for (const job of this.jobs.values()) {
      if (job.status !== "running" || !job.wakeOnComplete) continue;
      if (job.rootTaskId === rootTaskId || job.taskId === rootTaskId) {
        active.push({ jobId: job.jobId, runId: job.runId, taskId: job.taskId, label: job.label, startedAt: job.startedAt });
      }
    }
    return active.sort((a, b) => a.startedAt - b.startedAt);
  }

  listActiveSummaries(filter?: {
    rootTaskId?: string;
    channelId?: string;
    agentId?: string;
    onlyWakeOnComplete?: boolean;
  }): ActiveAsyncCommandSummary[] {
    const active: ActiveAsyncCommandSummary[] = [];
    for (const job of this.jobs.values()) {
      if (job.status !== "running") continue;
      if (filter?.onlyWakeOnComplete && !job.wakeOnComplete) continue;
      if (filter?.rootTaskId) {
        if (job.rootTaskId !== filter.rootTaskId && job.taskId !== filter.rootTaskId) continue;
      } else if (filter?.channelId) {
        if (job.channelId !== filter.channelId) continue;
      }
      if (filter?.agentId && job.agentId !== filter.agentId) continue;
      const disk = job.usesDirectLogFile ? readDiskLogTail(job.logPath, 0) : null;
      active.push({
        jobId: job.jobId,
        label: job.label,
        command: boundText(job.command.replace(/\s+/g, " ").trim(), 320),
        cwd: job.cwd,
        agentId: job.agentId,
        channelId: job.channelId,
        ...(job.taskId ? { taskId: job.taskId } : {}),
        ...(job.rootTaskId ? { rootTaskId: job.rootTaskId } : {}),
        startedAt: job.startedAt,
        timeoutSec: job.timeoutSec,
        logPath: job.logPath,
        outputBytes: disk ? disk.outputBytes : job.outputBytes,
        wakeOnComplete: job.wakeOnComplete,
        ...(job.wakeNote ? { wakeNote: job.wakeNote } : {}),
      });
    }
    return active.sort((a, b) => a.startedAt - b.startedAt);
  }

  listActiveRunRefs(): Array<{
    jobId: string;
    runId: string;
    agentId: string;
    channelId: string;
    taskId?: string;
    rootTaskId?: string;
    label: string;
    command: string;
    startedAt: number;
    wakeOnComplete: boolean;
  }> {
    const active: Array<{
      jobId: string;
      runId: string;
      agentId: string;
      channelId: string;
      taskId?: string;
      rootTaskId?: string;
      label: string;
      command: string;
      startedAt: number;
      wakeOnComplete: boolean;
    }> = [];
    for (const job of this.jobs.values()) {
      if (job.status !== "running") continue;
      active.push({
        jobId: job.jobId,
        runId: job.runId,
        agentId: job.agentId,
        channelId: job.channelId,
        ...(job.taskId ? { taskId: job.taskId } : {}),
        ...(job.rootTaskId ? { rootTaskId: job.rootTaskId } : {}),
        label: job.label,
        command: boundText(job.command.replace(/\s+/g, " ").trim(), 160),
        startedAt: job.startedAt,
        wakeOnComplete: job.wakeOnComplete,
      });
    }
    return active;
  }

  isWakeAcknowledged(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    return !job || job.wakeAcknowledged || job.suppressWakeup || job.status === "cancelled";
  }

  markWakeTriggered(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (job) job.wakeTriggered = true;
  }

  cancel(
    jobId: string,
    opts?: { reason?: string; suppressWakeup?: boolean },
  ): { ok: boolean; alreadyFinished: boolean; job?: AsyncCommandJobSnapshot } {
    const job = this.jobs.get(jobId);
    if (!job) return { ok: false, alreadyFinished: false };
    if (job.status === "unknown") {
      return { ok: false, alreadyFinished: false, job: this.toSnapshot(job, DEFAULT_TAIL_CHARS) };
    }
    if (job.status !== "running") {
      return { ok: true, alreadyFinished: true, job: this.toSnapshot(job, DEFAULT_TAIL_CHARS) };
    }
    job.status = "cancelled";
    job.suppressWakeup = opts?.suppressWakeup !== false;
    job.error = opts?.reason ?? "命令已取消";
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = undefined;
    }
    if (job.pollTimer) {
      clearInterval(job.pollTimer);
      job.pollTimer = undefined;
    }
    terminateChildTree(job.pid, job.child);
    this.finalizeJob(job, "cancelled", null, "SIGTERM", job.error);
    return { ok: true, alreadyFinished: false, job: this.toSnapshot(job, DEFAULT_TAIL_CHARS) };
  }

  cancelForMatter(rootTaskId: string, reason = "所属任务已停止或删除"): number {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.status !== "running") continue;
      if (job.rootTaskId === rootTaskId || job.taskId === rootTaskId) {
        this.cancel(job.jobId, { reason, suppressWakeup: true });
        count += 1;
      }
    }
    return count;
  }

  cancelForRun(runId: string, reason = "发起轮次已被手动停止"): number {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.status !== "running") continue;
      if (job.runId === runId) {
        this.cancel(job.jobId, { reason, suppressWakeup: true });
        count += 1;
      }
    }
    return count;
  }

  close(opts?: { preserveRunning?: boolean }): void {
    if (opts?.preserveRunning && !this.detachedForRestart) {
      this.prepareForRestart();
    }
    this.closed = true;
    if (this.detachedForRestart) {
      for (const job of this.jobs.values()) {
        if (job.timer) {
          clearTimeout(job.timer);
          job.timer = undefined;
        }
        if (job.pollTimer) {
          clearInterval(job.pollTimer);
          job.pollTimer = undefined;
        }
      }
      return;
    }
    for (const job of this.jobs.values()) {
      if (job.status === "running") {
        this.cancel(job.jobId, { reason: "Keyline 正在关闭", suppressWakeup: true });
      }
    }
  }

  private finalizeJob(
    job: AsyncCommandJobInternal,
    status: AsyncCommandStatus,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    error?: string,
    finishedAtOverride?: number,
  ): void {
    if (job.finalized) return;
    job.finalized = true;
    job.status = status;
    job.finishedAt = finishedAtOverride ?? Date.now();
    job.exitCode = exitCode;
    job.signal = signal;
    if (error) job.error = error;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = undefined;
    }
    if (job.pollTimer) {
      clearInterval(job.pollTimer);
      job.pollTimer = undefined;
    }
    job.child = undefined;
    if (job.sandboxCleanup) {
      try { job.sandboxCleanup(); } catch { /* ignore */ }
      job.sandboxCleanup = undefined;
    }

    if (job.usesDirectLogFile) {
      const disk = readDiskLogTail(job.logPath);
      job.outputBytes = disk.outputBytes;
      job.tailBuffer = disk.tailText;
      if (job.exitPath) {
        try { rmSync(job.exitPath, { force: true }); } catch { /* ignore */ }
      }
    }
    this.persistActiveJobs();

    const stream = job.logStream;
    job.logStream = undefined;

    const notify = () => {
      job.foreground?.();
      if (this.closed) return;
      const snap = this.toSnapshot(job, 4_000);
      if (!job.suppressWakeup && job.wakeOnComplete && job.status !== "cancelled" && !job.wakeAcknowledged) {
        this.onJobFinished?.(snap);
      }
      this.onJobStateChanged?.(snap);
    };

    if (stream) {
      let fired = false;
      const done = () => {
        if (fired) return;
        fired = true;
        clearTimeout(flushGuard);
        notify();
      };
      const flushGuard = setTimeout(done, 500);
      flushGuard.unref?.();
      try {
        stream.end(done);
      } catch {
        done();
      }
    } else {
      notify();
    }
  }

  private pruneHistory(): void {
    if (this.jobs.size <= this.maxHistoryEntries) return;
    const terminal = [...this.jobs.values()]
      .filter((j) => j.status !== "running")
      .sort((a, b) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt));
    while (this.jobs.size > this.maxHistoryEntries && terminal.length > 0) {
      const oldest = terminal.shift()!;
      this.jobs.delete(oldest.jobId);
    }
  }

  private toSnapshot(job: AsyncCommandJobInternal, rawTailChars: number): AsyncCommandJobSnapshot {
    const tailChars = Math.max(0, Math.min(MAX_TAIL_CHARS, Math.round(rawTailChars)));
    let outputBytes = job.outputBytes;
    let rawTail = job.tailBuffer;
    if (job.usesDirectLogFile && job.status === "running") {
      const disk = readDiskLogTail(job.logPath, tailChars === 0 ? 0 : MAX_DISK_TAIL_BYTES);
      outputBytes = disk.outputBytes;
      rawTail = disk.tailText;
    }
    const cleaned = job.restrictedEnv ? redactCommandOutput(stripAnsi(rawTail)) : stripAnsi(rawTail);
    const tailOutput = tailChars === 0
      ? ""
      : (cleaned.length > tailChars ? cleaned.slice(cleaned.length - tailChars) : cleaned);
    const endAt = job.finishedAt ?? job.lastObservedAt ?? Date.now();
    return {
      jobId: job.jobId,
      label: job.label,
      command: job.command,
      cwd: job.cwd,
      status: job.status,
      runId: job.runId,
      channelId: job.channelId,
      agentId: job.agentId,
      ...(job.taskId ? { taskId: job.taskId } : {}),
      ...(job.rootTaskId ? { rootTaskId: job.rootTaskId } : {}),
      ...(job.pid !== undefined ? { pid: job.pid } : {}),
      startedAt: job.startedAt,
      ...(job.finishedAt !== undefined ? { finishedAt: job.finishedAt } : {}),
      durationMs: Math.max(0, endAt - job.startedAt),
      timeoutSec: job.timeoutSec,
      ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
      ...(job.signal !== undefined ? { signal: job.signal } : {}),
      ...(job.error ? { error: job.error } : {}),
      logPath: job.logPath,
      outputBytes,
      tailOutput,
      wakeOnComplete: job.wakeOnComplete,
      ...(job.wakeNote ? { wakeNote: job.wakeNote } : {}),
      wakeTriggered: job.wakeTriggered,
      wakeAcknowledged: job.wakeAcknowledged,
      ...(job.reattached ? { reattached: true } : {}),
      ...(job.sandboxed ? { sandboxed: true, sandboxEngine: job.sandboxEngine ?? "macos_seatbelt" } : {}),
    };
  }
}
