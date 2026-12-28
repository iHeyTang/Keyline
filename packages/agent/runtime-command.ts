import {
  execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams,
  type ExecFileException, type ExecFileOptions, type SpawnOptions, type SpawnOptionsWithoutStdio,
} from "node:child_process";
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, sep, win32 } from "node:path";
import { localRuntimePath } from "./windows-path.ts";

interface CommandPlan {
  executable: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

let managedNpmBinDirs: readonly string[] = [];

export function setManagedNpmBinDirs(dirs: readonly string[]): void {
  managedNpmBinDirs = dirs;
}

function isFile(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    // A stale or inaccessible PATH entry should not stop discovery.
    return false;
  }
}

// npm installs a POSIX wrapper and a .cmd with the same stem. Do not try to
// CreateProcess the extensionless wrapper, including paths saved by older builds.
export function windowsExecutable(path: string, fileExists = isFile): string | undefined {
  const candidates = /\.(exe|cmd|bat|[cm]?js)$/i.test(path) ? [path] : [".exe", ".cmd", ".bat"].map(ext => path + ext);
  return candidates.find(fileExists);
}

// Resolve the Node entry point behind standard global and node_modules/.bin
// launchers. Complex prompts and JSON must stay argv data, never cmd syntax.
export function nodeShimTarget(executable: string, shim: string): string | undefined {
  // The CodeBuddy npm package uses an extensionless Node entry point.
  const match = /(?:^|\s)"(?:%dp0%|%~dp0)[\\/]?([^"\r\n%]+?(?:\.[cm]?js|@tencent-ai[\\/]codebuddy-code[\\/]bin[\\/]codebuddy))"\s+%\*\s*$/im.exec(shim);
  if (!match || !/\bnode(?:\.exe)?\b/i.test(shim)) return;
  return win32.resolve(win32.dirname(executable), match[1]);
}

function resolveShimEntry(executable: string): string | undefined {
  if (/\.[cm]?js$/i.test(executable)) return executable;
  if (!/\.cmd$/i.test(executable)) return;
  const name = win32.basename(executable).toLowerCase();
  if (name === "npm.cmd" || name === "npx.cmd") {
    const entry = win32.join(win32.dirname(executable), "node_modules", "npm", "bin", name.slice(0, 3) + "-cli.js");
    if (isFile(entry)) return entry;
  }
  if ((statSync(executable, { throwIfNoEntry: false })?.size ?? Infinity) > 64 * 1024) return;
  const shim = readFileSync(executable, "utf8");
  // npm also wraps native CLIs (e.g. Claude Code) in .cmd. Only unwrap
  // its direct forwarding form so multiline prompts can stay literal argv.
  const native = /^@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT \/b\n:start\nSETLOCAL\nCALL :find_dp0\n"%dp0%[\\/]([^"\n%]+\.exe)"[ \t]+%\*\s*$/i.exec(shim.replaceAll("\r\n", "\n"));
  const target = native ? win32.resolve(win32.dirname(executable), native[1]) : nodeShimTarget(executable, shim);
  return target && isFile(target) ? target : undefined;
}

export function managedNpmNodeEntry(executable: string): string | undefined {
  if (process.platform === "win32") {
    const entry = resolveShimEntry(localRuntimePath(executable));
    return entry && !/\.exe$/i.test(entry) ? entry : undefined;
  }
  try {
    const entry = realpathSync(executable);
    const fromModules = relative(realpathSync(dirname(dirname(executable))), entry);
    if (isAbsolute(fromModules) || fromModules === ".." || fromModules.startsWith(`..${sep}`)) return;
    if (!isFile(entry)) return;
    const fd = openSync(entry, "r");
    try {
      const header = Buffer.alloc(256);
      const size = readSync(fd, header);
      if (/^#![ \t]*(?:\S*\/env[ \t]+node|\S*\/node)[ \t]*\r?\n/.test(header.toString("utf8", 0, size))) return entry;
    } finally {
      closeSync(fd);
    }
  } catch {
    // Preserve the original executable for non-Node and stale launchers.
  }
}

export function managedNpmRuntimeCommand(executable: string, args: readonly string[]): CommandPlan | undefined {
  if (!isAbsolute(executable)) return;
  const dir = dirname(localRuntimePath(executable));
  if (!managedNpmBinDirs.some(bin => relative(bin, dir) === "")) return;
  const entry = managedNpmNodeEntry(executable);
  if (entry) return { executable: process.execPath, args: [entry, ...args] };
}

export function windowsNodeCommand(command: string, args: readonly string[]): CommandPlan {
  const executable = localRuntimePath(command);
  const entry = resolveShimEntry(executable);
  if (!entry) return { executable, args: [...args] };
  if (/\.exe$/i.test(entry)) return { executable: entry, args: [...args] };
  const localNode = win32.join(win32.dirname(executable), "node.exe");
  const node = isFile(localNode) ? localNode : process.execPath;
  return { executable: node, args: [entry, ...args] };
}

export function windowsBatchCommand(executable: string, args: readonly string[]): CommandPlan {
  // A generic .cmd can re-expand its arguments. Only pass simple tokens to
  // such scripts. Never silently reinterpret or truncate a prompt.
  const tokens = [executable, ...args];
  if (tokens.some(token => /[\x00-\x1f"%!^&|<>]/.test(token))) {
    throw new Error("此批处理命令包含无法安全传递的字符，请改用 .exe 或 Node.js 入口。");
  }
  const line = '"' + tokens.map(token => '"' + token + '"').join(" ") + '"';
  return {
    executable: win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe"),
    args: ["/d", "/v:off", "/s", "/c", line],
    windowsVerbatimArguments: true,
  };
}

export function runtimeCommand(executable: string, args: readonly string[]): CommandPlan {
  const managed = managedNpmRuntimeCommand(executable, args);
  if (managed) return managed;
  if (process.platform !== "win32") return { executable, args: [...args] };
  const plan = windowsNodeCommand(executable, args);
  return /\.(cmd|bat)$/i.test(plan.executable) ? windowsBatchCommand(plan.executable, plan.args) : plan;
}

export function spawnRuntime(executable: string, args: readonly string[], options: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams;
export function spawnRuntime(executable: string, args: readonly string[], options: SpawnOptions): ChildProcess;
export function spawnRuntime(executable: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  const plan = runtimeCommand(executable, args);
  return spawn(plan.executable, plan.args, {
    ...options, windowsHide: true, shell: false, windowsVerbatimArguments: plan.windowsVerbatimArguments,
  });
}

export function execRuntimeFile(
  executable: string,
  args: readonly string[],
  options: ExecFileOptions,
  callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
): void {
  try {
    const plan = runtimeCommand(executable, args);
    execFile(plan.executable, plan.args, {
      ...options, windowsHide: true, shell: false, windowsVerbatimArguments: plan.windowsVerbatimArguments,
    }, callback);
  } catch (error) {
    callback(error as ExecFileException, "", "");
  }
}
