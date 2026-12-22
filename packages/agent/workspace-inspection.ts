import { execFile, type ExecFileException } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { wrapCommandWithOsSandbox } from "./os-sandbox.ts";
import { redactCommandOutput } from "./pi-process.ts";
import { isWorkspaceInspectionCommand } from "./runtime-permissions.ts";

const SYSTEM_EXECUTABLES = [
  "/bin/bash", "/bin/pwd", "/bin/ls", "/bin/cat", "/bin/echo", "/usr/bin/printf", "/usr/bin/stat",
  "/usr/bin/nl", "/usr/bin/head", "/usr/bin/tail", "/usr/bin/wc", "/usr/bin/grep", "/usr/bin/sed",
  "/usr/bin/cut", "/usr/bin/tr", "/usr/bin/uniq", "/usr/bin/cmp", "/usr/bin/git",
  "/Library/Developer/CommandLineTools/usr/bin/git", "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
  "/opt/homebrew/bin/rg", "/usr/local/bin/rg",
];

const TIMEOUT_MS = 10_000;
const MAX_BUFFER_BYTES = 64 * 1024;

function inspectionFailureReason(error: ExecFileException): string {
  if (error.name === "AbortError") return "运行已停止";
  if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return "输出超过 " + MAX_BUFFER_BYTES / 1024 + " KiB，请缩小查询范围或用 head 限制行数";
  }
  if (error.killed && error.signal === "SIGKILL") {
    return "执行超过 " + TIMEOUT_MS / 1000 + " 秒，请分步检查或缩小查询范围";
  }
  return "只读沙箱无法启动命令或进程异常退出";
}

function inspectionDirectory(path: string, message: string): string {
  try {
    const resolved = realpathSync(path);
    if (statSync(resolved).isDirectory()) return resolved;
  } catch { /* Avoid leaking absolute paths from filesystem errors. */ }
  throw new Error(message);
}

function smallGitMetadataFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > 4096) throw new Error("Invalid Git metadata file");
    const buffer = Buffer.alloc(stats.size);
    return buffer.toString("utf8", 0, readSync(fd, buffer, 0, buffer.length, null)).trim();
  } finally {
    closeSync(fd);
  }
}

/** A Git-owned linked worktree must point back to this exact working tree. */
export function linkedWorktreeMetadata(workspace: string): string | undefined {
  try {
    const marker = join(workspace, ".git");
    const pointer = /^gitdir: (.+)$/.exec(smallGitMetadataFile(marker))?.[1];
    if (!pointer) return;
    const adminDir = realpathSync(resolve(workspace, pointer));
    const worktreesDir = dirname(adminDir);
    const commonDir = dirname(worktreesDir);
    if (basename(worktreesDir) !== "worktrees" || basename(commonDir) !== ".git") return;
    if (smallGitMetadataFile(join(adminDir, "commondir")) !== "../..") return;
    const backlink = smallGitMetadataFile(join(adminDir, "gitdir"));
    if (!isAbsolute(backlink) || realpathSync(backlink) !== marker) return;
    return commonDir;
  } catch {
    return undefined;
  }
}

export async function inspectWorkspaceCommand(input: {
  command: string;
  workspace: string;
  cwd?: string;
  extraDeniedPaths?: string[];
  signal?: AbortSignal;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (!isWorkspaceInspectionCommand(input.command)) {
    const reason = input.command.includes("\\") ? "只读检查不支持反斜杠或转义表达式。"
      : input.command.includes("--hidden") ? "只读检查不支持 --hidden。"
      : "只读检查不支持此命令、参数或路径。可分步使用 git status、git worktree list、git branch --list、rg 或 sed -n 数字行段。";
    throw new Error(reason + "其他命令请使用运行时的正常执行和审批流程。");
  }
  const workspace = inspectionDirectory(input.workspace, "只读检查的工作区不存在或无法访问，请检查工作区绑定。");
  if (workspace === sep || workspace === realpathSync(homedir())) {
    throw new Error("只读检查需要绑定具体工作区，不能使用根目录或用户主目录。");
  }
  const cwd = inspectionDirectory(resolve(workspace, input.cwd ?? "."), "cwd 不存在、不是目录或无法访问，请传入工作区内已有的相对目录。");
  const offset = relative(workspace, cwd);
  if (offset === ".." || offset.startsWith(`..${sep}`) || isAbsolute(offset)) {
    throw new Error("cwd 必须位于当前工作区内。省略 cwd 可检查工作区根目录，其他工作区请使用运行时的正常执行和审批流程。");
  }
  input.signal?.throwIfAborted();

  const metadata = linkedWorktreeMetadata(workspace);
  const wrapped = wrapCommandWithOsSandbox("/bin/bash", ["--noprofile", "--norc", "-c", `set -f\n${input.command}`], {
    safetyMode: "readonly",
    networkPolicy: "deny",
    protectSensitivePaths: true,
    deniedPaths: input.extraDeniedPaths,
    allowedReadDataPaths: [
      workspace, ...(metadata ? [metadata] : []), "/dev/null", "/dev/urandom", "/bin", "/usr/bin",
      "/usr/lib", "/usr/share", "/System/Library", "/Library/Developer/CommandLineTools",
      "/Applications/Xcode.app/Contents/Developer",
      "/opt/homebrew/opt/pcre2/lib", "/usr/local/opt/pcre2/lib", ...SYSTEM_EXECUTABLES,
    ],
    allowedExecutables: SYSTEM_EXECUTABLES,
  });
  try {
    if (!wrapped.active) throw new Error("当前系统未提供独立的只读命令沙箱，请使用运行时的正常读取方式。");
    return await new Promise((result, fail) => {
      const child = execFile(wrapped.command, wrapped.args, {
        cwd,
        env: {
          // Use the developer-tools Git directly. The /usr/bin stub writes an xcrun cache.
          PATH: "/Library/Developer/CommandLineTools/usr/bin:/Applications/Xcode.app/Contents/Developer/usr/bin:/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin",
          HOME: "/var/empty",
          LC_ALL: "C",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.fsmonitor",
          GIT_CONFIG_VALUE_0: "false",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_NO_LAZY_FETCH: "1",
          GIT_PAGER: "cat",
          GIT_TERMINAL_PROMPT: "0",
        },
        signal: input.signal,
        timeout: TIMEOUT_MS,
        maxBuffer: MAX_BUFFER_BYTES,
        killSignal: "SIGKILL",
        encoding: "utf8",
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") {
          fail(new Error("只读检查未完成：" + inspectionFailureReason(error)));
          return;
        }
        result({ exitCode: typeof error?.code === "number" ? error.code : 0, stdout: redactCommandOutput(stdout), stderr: redactCommandOutput(stderr) });
      });
      child.stdin?.end();
    });
  } finally {
    wrapped.cleanup();
  }
}
