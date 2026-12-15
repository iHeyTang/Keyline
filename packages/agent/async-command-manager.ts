import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, statSync, type WriteStream } from "node:fs";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { boundText, errorMessage, type ActiveAsyncCommandSummary } from "./protocol.ts";
import { buildEnhancedShellEnv } from "./runtime-adapter.ts";

export type AsyncCommandStatus =
  | "running"
  | "completed"
  | "failed"
  | "timed_out"
  | "cancelled";

export interface AsyncCommandStartInput {
  command: string;
  label?: string;
  cwd: string;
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
}

interface AsyncCommandJobInternal {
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
  outputBytes: number;
  tailBuffer: string;
  wakeOnComplete: boolean;
  wakeNote?: string;
  wakeTriggered: boolean;
  wakeAcknowledged: boolean;
  suppressWakeup: boolean;
  child?: ChildProcessByStdio<null, Readable, Readable>;
  logStream?: WriteStream;
  timer?: ReturnType<typeof setTimeout>;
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

const DEFAULT_TIMEOUT_SEC = 1_800;
const MIN_TIMEOUT_SEC = 1;
const MAX_TIMEOUT_SEC = 7_200;
const DEFAULT_MAX_CONCURRENT_PER_SCOPE = 8;
const DEFAULT_MAX_CONCURRENT_GLOBAL = 24;
const DEFAULT_MAX_HISTORY_ENTRIES = 100;
const MAX_MEMORY_TAIL_CHARS = 32_000;
const DEFAULT_TAIL_CHARS = 3_000;
const MAX_TAIL_CHARS = 12_000;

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

function signalTree(pid: number | undefined, child: ChildProcessByStdio<null, Readable, Readable> | undefined, signal: NodeJS.Signals): void {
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

function terminateChildTree(child: ChildProcessByStdio<null, Readable, Readable> | undefined): void {
  if (!child) return;
  const pid = child.pid;
  signalTree(pid, child, "SIGTERM");
  const force = setTimeout(() => {
    signalTree(pid, child, "SIGKILL");
  }, 1_200);
  force.unref?.();
}

export function buildAsyncCommandTriggerLabel(job: AsyncCommandJobSnapshot): string {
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
  sections.push("请直接基于本次命令结果继续推进后续步骤并向用户汇报进展；如还有新的长耗时命令需要等待，可再次调用 `async_command_start` 后结束本轮。");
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

  constructor(options: AsyncCommandManagerOptions) {
    this.logDir = options.logDir;
    this.maxConcurrentPerScope = options.maxConcurrentPerScope ?? DEFAULT_MAX_CONCURRENT_PER_SCOPE;
    this.maxConcurrentGlobal = options.maxConcurrentGlobal ?? DEFAULT_MAX_CONCURRENT_GLOBAL;
    this.maxHistoryEntries = options.maxHistoryEntries ?? DEFAULT_MAX_HISTORY_ENTRIES;
    this.onJobFinished = options.onJobFinished;
    this.onJobStateChanged = options.onJobStateChanged;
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
    const label = deriveLabel(command, input.label);
    const now = Date.now();

    const logStream = createWriteStream(logPath, { flags: "a", mode: 0o600 });
    logStream.on("error", () => {
      // Never crash host engine on disk write issues.
    });

    const env = buildEnhancedShellEnv({
      CI: process.env.CI ?? "1",
      KEYLINE_ASYNC_COMMAND_ID: jobId,
    });
    const child = process.platform === "win32"
      ? spawn(process.env.COMSPEC || "cmd.exe", ["/d", "/s", "/c", command], {
          cwd,
          env,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        })
      : spawn(resolvePosixShell(), ["-c", command], {
          cwd,
          env,
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });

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
      logPath,
      outputBytes: 0,
      tailBuffer: "",
      wakeOnComplete: input.wakeOnComplete !== false,
      ...(input.wakeNote?.trim() ? { wakeNote: boundText(input.wakeNote.trim(), 600) } : {}),
      wakeTriggered: false,
      wakeAcknowledged: false,
      suppressWakeup: false,
      child,
      logStream,
      finalized: false,
    };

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

    job.timer = setTimeout(() => {
      if (job.finalized || job.status !== "running") return;
      job.status = "timed_out";
      job.error = `命令运行超过 ${job.timeoutSec} 秒超时上限，已被 Keyline 宿主终止。`;
      terminateChildTree(job.child);
      // Safety net in case a stubborn child ignores signals and delays 'close'.
      const fallbackFinalize = setTimeout(() => {
        this.finalizeJob(job, "timed_out", null, "SIGKILL", job.error);
      }, 2_500);
      fallbackFinalize.unref?.();
    }, timeoutSec * 1_000);
    job.timer.unref?.();

    child.once("error", (err) => {
      const msg = `启动命令失败：${errorMessage(err)}`;
      this.finalizeJob(job, "failed", null, null, msg);
    });

    child.once("close", (code, signal) => {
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
    return this.toSnapshot(job, DEFAULT_TAIL_CHARS);
  }

  getStatus(
    jobId: string,
    opts?: { tailChars?: number; acknowledgeByRunId?: string },
  ): AsyncCommandJobSnapshot | undefined {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    // If the originating run inspects an already-finished job before its wakeup fired,
    // mark acknowledged so we don't fire a redundant duplicate wakeup turn.
    if (
      opts?.acknowledgeByRunId
      && opts.acknowledgeByRunId === job.runId
      && job.status !== "running"
      && !job.wakeTriggered
    ) {
      job.wakeAcknowledged = true;
    }
    return this.toSnapshot(job, opts?.tailChars ?? DEFAULT_TAIL_CHARS);
  }

  listJobs(filter?: {
    rootTaskId?: string;
    channelId?: string;
    onlyRunning?: boolean;
    tailChars?: number;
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
      result.push(this.toSnapshot(job, tailChars));
    }
    return result.sort((a, b) => b.startedAt - a.startedAt);
  }

  listActiveForMatter(rootTaskId: string): Array<{ jobId: string; runId: string; label: string; startedAt: number }> {
    const active: Array<{ jobId: string; runId: string; label: string; startedAt: number }> = [];
    for (const job of this.jobs.values()) {
      if (job.status !== "running" || !job.wakeOnComplete) continue;
      if (job.rootTaskId === rootTaskId || job.taskId === rootTaskId) {
        active.push({ jobId: job.jobId, runId: job.runId, label: job.label, startedAt: job.startedAt });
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
        outputBytes: job.outputBytes,
        wakeOnComplete: job.wakeOnComplete,
        ...(job.wakeNote ? { wakeNote: job.wakeNote } : {}),
      });
    }
    return active.sort((a, b) => a.startedAt - b.startedAt);
  }

  listActiveRunRefs(): Array<{ jobId: string; runId: string; agentId: string; wakeOnComplete: boolean }> {
    const active: Array<{ jobId: string; runId: string; agentId: string; wakeOnComplete: boolean }> = [];
    for (const job of this.jobs.values()) {
      if (job.status !== "running") continue;
      active.push({
        jobId: job.jobId,
        runId: job.runId,
        agentId: job.agentId,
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
    terminateChildTree(job.child);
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

  close(): void {
    this.closed = true;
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
  ): void {
    if (job.finalized) return;
    job.finalized = true;
    job.status = status;
    job.finishedAt = Date.now();
    job.exitCode = exitCode;
    job.signal = signal;
    if (error) job.error = error;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = undefined;
    }
    job.child = undefined;

    const stream = job.logStream;
    job.logStream = undefined;

    const notify = () => {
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
    const cleaned = stripAnsi(job.tailBuffer);
    const tailOutput = tailChars === 0
      ? ""
      : (cleaned.length > tailChars ? cleaned.slice(cleaned.length - tailChars) : cleaned);
    const endAt = job.finishedAt ?? Date.now();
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
      outputBytes: job.outputBytes,
      tailOutput,
      wakeOnComplete: job.wakeOnComplete,
      ...(job.wakeNote ? { wakeNote: job.wakeNote } : {}),
      wakeTriggered: job.wakeTriggered,
      wakeAcknowledged: job.wakeAcknowledged,
    };
  }
}
