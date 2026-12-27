import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { inspectWorkspaceDiff } from "../workspace-diff.ts";
import type {
  ExecutionBackendDescriptor,
  ExecutionBackendFsEntry,
  ExecutionBackendPrepareRequest,
  ExecutionBackendPrepareResult,
  ExecutionBackendProvider,
  ExecutionBackendPtyAttachSpec,
  ExecutionBackendSpawnResult,
  ExecutionBackendSpawnSpec,
} from "./types.ts";

export const LOCAL_EXECUTION_BACKEND_ID = "local" as const;

export const LOCAL_EXECUTION_BACKEND_DESCRIPTOR: ExecutionBackendDescriptor = {
  id: LOCAL_EXECUTION_BACKEND_ID,
  backendSubId: LOCAL_EXECUTION_BACKEND_ID,
  label: "本机进程（默认）",
  description: "直接在本机工作目录或隔离 Git Worktree 中运行（配合 macOS Seatbelt / 系统沙箱）。",
  isolationStrength: "process",
  supportsPty: true,
  supportsPortForward: false,
  supportsHostTunnel: false,
  supportsMigration: false,
  available: true,
};

interface LocalHandleState {
  handleId: string;
  cwd: string;
  baseCwd?: string;
  usedWorktree: boolean;
}

function resolveSafeLocalPath(rootDir: string, relPath?: string): string {
  const canonicalRoot = realpathSync(rootDir);
  if (!relPath || !relPath.trim() || relPath.trim() === ".") return canonicalRoot;
  const target = resolve(canonicalRoot, relPath);
  if (target !== canonicalRoot && !target.startsWith(canonicalRoot + sep)) {
    throw new Error(`路径越出了允许的工作目录范围：${relPath}`);
  }
  return target;
}

export class LocalExecutionBackend implements ExecutionBackendProvider {
  readonly id = LOCAL_EXECUTION_BACKEND_ID;
  readonly descriptor = LOCAL_EXECUTION_BACKEND_DESCRIPTOR;
  private readonly handles = new Map<string, LocalHandleState>();

  async probe(): Promise<{ available: boolean; message?: string }> {
    return { available: true, message: "本机工作区就绪" };
  }

  async prepareWorkspace(req: ExecutionBackendPrepareRequest): Promise<ExecutionBackendPrepareResult> {
    const cwd = req.localWorktreePath || req.baseCwd || process.cwd();
    const handleId = `local:${req.runId}`;
    this.handles.set(handleId, {
      handleId,
      cwd,
      baseCwd: req.baseCwd,
      usedWorktree: Boolean(req.localWorktreePath && req.localWorktreePath !== req.baseCwd),
    });
    return {
      handleId,
      backendId: this.id,
      cwd,
      usedWorktree: Boolean(req.localWorktreePath && req.localWorktreePath !== req.baseCwd),
      isolationStrength: "process",
    };
  }

  async teardownWorkspace(handleId: string): Promise<void> {
    this.handles.delete(handleId);
  }

  registerExistingHandle(handleId: string, cwd: string, baseCwd?: string, usedWorktree = false): void {
    this.handles.set(handleId, { handleId, cwd, baseCwd, usedWorktree });
  }

  private requireHandle(handleId: string): LocalHandleState {
    const found = this.handles.get(handleId);
    if (!found) {
      // Allow direct directory path fallback for local backend inspection
      if (existsSync(handleId) && statSync(handleId).isDirectory()) {
        return { handleId, cwd: handleId, usedWorktree: false };
      }
      throw new Error(`未找到本机执行工作区句柄：${handleId}`);
    }
    return found;
  }

  async spawnProcess(handleId: string, spec: ExecutionBackendSpawnSpec): Promise<ExecutionBackendSpawnResult> {
    const handle = this.requireHandle(handleId);
    const cwd = spec.cwd ? resolveSafeLocalPath(handle.cwd, spec.cwd) : handle.cwd;
    const startedAt = Date.now();
    const timeoutMs = Math.max(500, Math.min(spec.timeoutMs ?? 60_000, 600_000));

    return await new Promise<ExecutionBackendSpawnResult>((resolvePromise, reject) => {
      const child = spawn(spec.command, spec.args ?? [], {
        cwd,
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
      }, timeoutMs);
      timer.unref?.();

      child.stdout.on("data", (c: Buffer) => outChunks.push(c));
      child.stderr.on("data", (c: Buffer) => errChunks.push(c));
      if (spec.stdin !== undefined) {
        child.stdin.write(spec.stdin);
      }
      child.stdin.end();

      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        resolvePromise({
          exitCode: code,
          signal,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8"),
          timedOut,
          durationMs: Date.now() - startedAt,
        });
      });
    });
  }

  async fsListDir(handleId: string, relPath?: string): Promise<ExecutionBackendFsEntry[]> {
    const handle = this.requireHandle(handleId);
    const targetDir = resolveSafeLocalPath(handle.cwd, relPath);
    const root = realpathSync(handle.cwd);
    const entries = readdirSync(targetDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    const result: ExecutionBackendFsEntry[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(targetDir, entry.name);
      let st;
      try { st = statSync(full); } catch { continue; }
      result.push({
        name: entry.name,
        path: relative(root, full).replaceAll("\\", "/"),
        isDirectory: entry.isDirectory(),
        size: st.size,
        mtimeMs: Math.round(st.mtimeMs),
      });
    }
    return result;
  }

  async fsReadFile(handleId: string, relPath: string, opts?: { maxBytes?: number }): Promise<{ content: string; encoding: "utf8" | "base64"; size: number }> {
    const handle = this.requireHandle(handleId);
    const target = resolveSafeLocalPath(handle.cwd, relPath);
    const buf = readFileSync(target);
    const maxBytes = opts?.maxBytes ?? 2 * 1024 * 1024;
    const sliced = buf.byteLength > maxBytes ? buf.subarray(0, maxBytes) : buf;
    return {
      content: sliced.toString("utf8"),
      encoding: "utf8",
      size: buf.byteLength,
    };
  }

  async fsWriteFile(handleId: string, relPath: string, content: string, encoding: "utf8" | "base64" = "utf8"): Promise<{ bytes: number }> {
    const handle = this.requireHandle(handleId);
    const target = resolveSafeLocalPath(handle.cwd, relPath);
    mkdirSync(dirname(target), { recursive: true });
    const data = encoding === "base64" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
    writeFileSync(target, data);
    return { bytes: data.byteLength };
  }

  async gitDiff(handleId: string) {
    const handle = this.requireHandle(handleId);
    return inspectWorkspaceDiff(handle.cwd, handle.baseCwd);
  }

  async getPtyAttachCommand(handleId: string, opts?: { cwd?: string }): Promise<ExecutionBackendPtyAttachSpec> {
    const handle = this.requireHandle(handleId);
    const windows = process.platform === "win32";
    const shell = windows
      ? (process.env.ComSpec || "cmd.exe")
      : (process.env.SHELL || ["/bin/zsh", "/bin/bash", "/bin/sh"].find((cand) => existsSync(cand)) || "/bin/sh");
    return {
      command: shell,
      args: windows ? ["/d"] : ["-l"],
      cwd: opts?.cwd || handle.cwd,
      label: "本机 Shell",
    };
  }
}
