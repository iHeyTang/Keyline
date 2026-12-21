import { execFile } from "node:child_process";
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
    throw new Error("此工具只运行已验证的 Git 和文件只读命令。其他命令请使用运行时的正常执行和审批流程。");
  }
  const workspace = realpathSync(input.workspace);
  const cwd = realpathSync(resolve(workspace, input.cwd ?? "."));
  const offset = relative(workspace, cwd);
  if (workspace === sep || workspace === realpathSync(homedir()) || !statSync(cwd).isDirectory()
    || offset === ".." || offset.startsWith(`..${sep}`) || isAbsolute(offset)) {
    throw new Error("只读检查需要已绑定的工作区，执行目录必须位于该工作区内。");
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
        timeout: 10_000,
        maxBuffer: 64 * 1024,
        killSignal: "SIGKILL",
        encoding: "utf8",
      }, (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") {
          fail(new Error(`只读检查未完成：${error.name === "AbortError" ? "运行已停止" : "达到执行或输出限制"}`));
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
