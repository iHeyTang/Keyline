import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

export type WorkspaceDiffFileStatus = "added" | "modified" | "deleted" | "renamed";

export interface WorkspaceDiffFile {
  path: string;
  status: WorkspaceDiffFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  diff: string;
  truncated?: boolean;
}

export interface WorkspaceDiffSummary {
  workspacePath: string;
  targetDir?: string;
  isGitWorktree: boolean;
  canApply: boolean;
  canDiscard: boolean;
  files: WorkspaceDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
}

const MAX_FILES_PER_INSPECT = 60;
const MAX_DIFF_CHARS_PER_FILE = 20_000;
const MAX_DIFF_LINES_PER_FILE = 260;
const MAX_READ_BYTES_PER_FILE = 512 * 1024;
const UNTRACKED_RUNTIME_NOISE_DIRS = new Set([
  ".cache",
  ".npm",
  ".pnpm-store",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "__pycache__",
  ".turbo",
  ".parcel-cache",
  ".eslintcache",
]);

export function isManagedKeylinePath(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (!normalized) return true;
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  if (segments[0] === ".git" || segments[0] === ".agents") return true;
  for (const seg of segments) {
    if (seg === ".DS_Store" || seg === ".keyline-skill-managed") return true;
    // Official Lark / Feishu CLI runtime config/cache/auth-log dirs must never be surfaced or applied
    if (seg === ".lark-cli" || seg.startsWith(".lark-cli-")) return true;
  }
  return false;
}

export function isUntrackedRuntimeNoisePath(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (!normalized) return true;
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  for (const seg of segments) {
    if (UNTRACKED_RUNTIME_NOISE_DIRS.has(seg)) return true;
  }
  const base = segments[segments.length - 1]!;
  if (base === "Thumbs.db" || base.startsWith("._") || base.endsWith(".tsbuildinfo")) return true;
  return false;
}

function realpathSafe(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

interface GitWorktreeIdentity {
  commonDir: string;
  topLevel: string;
}

function resolveGitWorktreeIdentity(dir: string): GitWorktreeIdentity | undefined {
  if (!dir || !existsSync(dir)) return undefined;
  try {
    const out = execFileSync(
      "git",
      ["-C", dir, "rev-parse", "--is-inside-work-tree", "--git-common-dir", "--show-toplevel"],
      {
        timeout: 4_000,
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
      },
    );
    const lines = out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length < 3 || lines[0] !== "true") return undefined;
    return {
      commonDir: realpathSafe(resolve(dir, lines[1]!)),
      topLevel: realpathSafe(resolve(dir, lines[2]!)),
    };
  } catch {
    return undefined;
  }
}

export function isGitWorkingDir(dir: string): boolean {
  return Boolean(resolveGitWorktreeIdentity(dir));
}

export function isGitWorktreeOfTarget(workspaceDir: string, targetDir?: string): boolean {
  const cleanWs = workspaceDir?.trim() || "";
  const cleanTarget = targetDir?.trim() || "";
  if (!cleanWs || !cleanTarget || !existsSync(cleanWs) || !existsSync(cleanTarget)) return false;
  const resolvedWs = realpathSafe(cleanWs);
  const resolvedTarget = realpathSafe(cleanTarget);
  if (resolvedWs === resolvedTarget) return false;
  const wsId = resolveGitWorktreeIdentity(resolvedWs);
  if (!wsId) return false;
  const targetId = resolveGitWorktreeIdentity(resolvedTarget);
  if (!targetId) return false;
  return wsId.commonDir === targetId.commonDir && wsId.topLevel !== targetId.topLevel;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function capDiffText(diff: string): { diff: string; truncated: boolean } {
  const lines = diff.split("\n");
  let truncated = false;
  let sliced = lines;
  if (lines.length > MAX_DIFF_LINES_PER_FILE) {
    sliced = lines.slice(0, MAX_DIFF_LINES_PER_FILE);
    truncated = true;
  }
  let joined = sliced.join("\n");
  if (joined.length > MAX_DIFF_CHARS_PER_FILE) {
    joined = joined.slice(0, MAX_DIFF_CHARS_PER_FILE);
    truncated = true;
  }
  return { diff: joined, truncated };
}

function countDiffStats(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

function buildAddedFileDiff(fullPath: string, relPath: string): {
  additions: number;
  binary: boolean;
  diff: string;
  truncated: boolean;
} {
  try {
    const stat = statSync(fullPath);
    if (!stat.isFile()) {
      return { additions: 0, binary: false, diff: "", truncated: false };
    }
    if (stat.size > MAX_READ_BYTES_PER_FILE) {
      return {
        additions: 0,
        binary: true,
        diff: `--- /dev/null\n+++ b/${relPath}\n（文件较大：${Math.round(stat.size / 1024)} KB，暂不展开文本预览）`,
        truncated: true,
      };
    }
    const buf = readFileSync(fullPath);
    if (isBinaryBuffer(buf)) {
      return {
        additions: 0,
        binary: true,
        diff: `Binary file ${relPath} (${Math.max(1, Math.round(buf.length / 1024))} KB)`,
        truncated: false,
      };
    }
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    const additions = text.length === 0 ? 0 : lines.length;
    const body = lines.slice(0, MAX_DIFF_LINES_PER_FILE).map((l) => `+${l}`).join("\n");
    const raw = `--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${additions} @@\n${body}`;
    const capped = capDiffText(raw);
    return {
      additions,
      binary: false,
      diff: capped.diff,
      truncated: capped.truncated || lines.length > MAX_DIFF_LINES_PER_FILE,
    };
  } catch {
    return { additions: 0, binary: false, diff: "", truncated: false };
  }
}

interface ParsedGitStatusEntry {
  path: string;
  status: WorkspaceDiffFileStatus;
  untracked: boolean;
}

function parseGitStatusPorcelainZ(raw: string): ParsedGitStatusEntry[] {
  const entries: ParsedGitStatusEntry[] = [];
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const xy = token.slice(0, 2);
    let filePath = token.slice(3);
    // In porcelain -z, rename/copy produces two paths: new\0old
    if (xy.includes("R") || xy.includes("C")) {
      i += 1;
    }
    filePath = filePath.replaceAll("\\", "/").replace(/\/+$/, "");
    if (!filePath || isManagedKeylinePath(filePath)) continue;

    let status: WorkspaceDiffFileStatus = "modified";
    let untracked = false;
    if (xy === "??") {
      status = "added";
      untracked = true;
    } else if (xy.includes("R")) {
      status = "renamed";
    } else if (xy.includes("D")) {
      status = "deleted";
    } else if (xy.includes("A")) {
      status = "added";
    }
    if (untracked && isUntrackedRuntimeNoisePath(filePath)) continue;
    entries.push({ path: filePath, status, untracked });
  }
  return entries;
}

export function hasMeaningfulWorkspaceChanges(workspaceDir: string): boolean {
  if (!workspaceDir || !existsSync(workspaceDir)) return false;
  if (!isGitWorkingDir(workspaceDir)) return false;
  try {
    const raw = execFileSync("git", ["-C", workspaceDir, "status", "--porcelain=v1", "-uall", "-z"], {
      timeout: 6_000,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    return parseGitStatusPorcelainZ(raw).length > 0;
  } catch {
    return false;
  }
}

export function inspectWorkspaceDiff(
  workspaceDir: string,
  targetDir?: string,
): WorkspaceDiffSummary {
  const cleanWorkspace = workspaceDir?.trim() || "";
  const cleanTarget = targetDir?.trim() || undefined;
  const resolvedTarget = cleanTarget && existsSync(cleanTarget) ? realpathSafe(cleanTarget) : undefined;
  if (!cleanWorkspace || !existsSync(cleanWorkspace)) {
    return {
      workspacePath: cleanWorkspace,
      targetDir: resolvedTarget,
      isGitWorktree: false,
      canApply: false,
      canDiscard: false,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
    };
  }

  const resolvedWs = realpathSafe(cleanWorkspace);
  // Only true isolated Git worktrees belonging to `targetDir` are reviewable/applicable.
  // Non-Git scratch directories never surface raw folder diffs (deliverables use Artifacts instead).
  const isGitWorktree = isGitWorktreeOfTarget(resolvedWs, resolvedTarget);
  if (!isGitWorktree) {
    return {
      workspacePath: resolvedWs,
      targetDir: resolvedTarget,
      isGitWorktree: false,
      canApply: false,
      canDiscard: false,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
    };
  }

  const files: WorkspaceDiffFile[] = [];
  let rawStatus = "";
  try {
    rawStatus = execFileSync("git", ["-C", resolvedWs, "status", "--porcelain=v1", "-uall", "-z"], {
      timeout: 8_000,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch {
    rawStatus = "";
  }

  const entries = parseGitStatusPorcelainZ(rawStatus).slice(0, MAX_FILES_PER_INSPECT);
  for (const entry of entries) {
    if (entry.untracked) {
      const added = buildAddedFileDiff(join(resolvedWs, entry.path), entry.path);
      files.push({
        path: entry.path,
        status: "added",
        additions: added.additions,
        deletions: 0,
        binary: added.binary,
        diff: added.diff,
        ...(added.truncated ? { truncated: true } : {}),
      });
      continue;
    }

    let diffRaw = "";
    try {
      diffRaw = execFileSync("git", ["-C", resolvedWs, "diff", "--no-color", "HEAD", "--", entry.path], {
        timeout: 6_000,
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
      });
    } catch {
      try {
        diffRaw = execFileSync("git", ["-C", resolvedWs, "diff", "--no-color", "--", entry.path], {
          timeout: 6_000,
          stdio: ["ignore", "pipe", "ignore"],
          encoding: "utf8",
          maxBuffer: 4 * 1024 * 1024,
        });
      } catch {
        diffRaw = "";
      }
    }

    if (!diffRaw.trim() && entry.status === "added") {
      const added = buildAddedFileDiff(join(resolvedWs, entry.path), entry.path);
      files.push({
        path: entry.path,
        status: "added",
        additions: added.additions,
        deletions: 0,
        binary: added.binary,
        diff: added.diff,
        ...(added.truncated ? { truncated: true } : {}),
      });
      continue;
    }

    const binary = /^Binary files /m.test(diffRaw) || /^GIT binary patch$/m.test(diffRaw);
    const stats = binary ? { additions: 0, deletions: 0 } : countDiffStats(diffRaw);
    const capped = capDiffText(diffRaw.trimEnd());
    files.push({
      path: entry.path,
      status: entry.status,
      additions: stats.additions,
      deletions: stats.deletions,
      binary,
      diff: capped.diff,
      ...(capped.truncated ? { truncated: true } : {}),
    });
  }

  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const file of files) {
    totalAdditions += file.additions;
    totalDeletions += file.deletions;
  }

  return {
    workspacePath: resolvedWs,
    targetDir: resolvedTarget,
    isGitWorktree: true,
    canApply: files.length > 0,
    canDiscard: files.length > 0,
    files,
    totalAdditions,
    totalDeletions,
  };
}

function assertSafeRelativePath(rootDir: string, relPath: string): string {
  const normalized = relPath.replaceAll("\\", "/").trim();
  if (!normalized || isAbsolute(normalized) || normalized.startsWith("/") || normalized.includes("\0")) {
    throw new Error(`非法文件路径：${relPath}`);
  }
  if (isManagedKeylinePath(normalized)) {
    throw new Error(`不允许覆盖系统保留路径：${relPath}`);
  }
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) {
    throw new Error(`路径不能包含上级目录跳转：${relPath}`);
  }
  const resolvedRoot = realpathSafe(rootDir);
  const fullPath = resolve(resolvedRoot, ...segments);
  if (fullPath !== resolvedRoot && !fullPath.startsWith(resolvedRoot + sep)) {
    throw new Error(`路径越出了允许的目标目录：${relPath}`);
  }
  let cursor = resolvedRoot;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) {
      throw new Error(`安全校验失败：路径包含符号链接（${seg}）。`);
    }
  }
  return fullPath;
}

export interface ApplyWorkspaceChangesOptions {
  force?: boolean;
  branchName?: string;
  commitMessage?: string;
}

export interface ApplyWorkspaceChangesResult {
  appliedFiles: string[];
  targetDir: string;
  conflicts?: string[];
  branchName?: string;
  commitHash?: string;
}

function gitStdout(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      timeout: 8_000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).replace(/[\r\n]+$/, "");
  } catch {
    return undefined;
  }
}

function detectGitTargetConflicts(
  resolvedWs: string,
  resolvedTarget: string,
  candidatePaths: readonly string[],
): string[] {
  const isTargetGit = gitStdout(resolvedTarget, ["rev-parse", "--is-inside-work-tree"]) === "true";
  if (!isTargetGit || candidatePaths.length === 0) return [];
  const candidateSet = new Set(candidatePaths);
  const conflicts = new Set<string>();

  // 1. Any target file with uncommitted local edits
  const statusOut = gitStdout(resolvedTarget, ["status", "--porcelain", "-uall"]);
  if (statusOut) {
    for (const line of statusOut.split(/\r?\n/)) {
      if (line.length < 4) continue;
      let pathPart = line.slice(3).trim();
      const arrow = pathPart.indexOf(" -> ");
      if (arrow >= 0) pathPart = pathPart.slice(arrow + 4).trim();
      pathPart = pathPart.replace(/^"|"$/g, "");
      if (candidateSet.has(pathPart)) conflicts.add(pathPart);
    }
  }

  // 2. Any target file modified by commits landed after the worktree forked from base HEAD
  const wsHead = gitStdout(resolvedWs, ["rev-parse", "HEAD"]);
  const targetHead = gitStdout(resolvedTarget, ["rev-parse", "HEAD"]);
  if (wsHead && targetHead && wsHead !== targetHead) {
    const divergedOut = gitStdout(resolvedTarget, ["diff", "--name-only", `${wsHead}..${targetHead}`]);
    if (divergedOut) {
      for (const rel of divergedOut.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
        if (candidateSet.has(rel)) conflicts.add(rel);
      }
    }
  }

  return [...conflicts].sort();
}

export function applyWorkspaceChanges(
  workspaceDir: string,
  targetDir: string,
  selectedPaths?: readonly string[],
  options?: ApplyWorkspaceChangesOptions,
): ApplyWorkspaceChangesResult {
  if (!workspaceDir || !existsSync(workspaceDir)) {
    throw new Error("隔离工作区目录不存在，无法应用改动。");
  }
  if (!targetDir || !existsSync(targetDir)) {
    throw new Error("目标原目录不存在，请先确认伙伴或任务目录有效。");
  }
  const resolvedWs = realpathSafe(workspaceDir);
  const resolvedTarget = realpathSafe(targetDir);
  if (resolvedWs === resolvedTarget) {
    throw new Error("当前工作区已在原目录中，无需重复应用。");
  }

  const summary = inspectWorkspaceDiff(resolvedWs, resolvedTarget);
  if (!summary.isGitWorktree) {
    throw new Error("仅支持将隔离 Git Worktree 中的代码改动应用到原仓库。");
  }
  const selectedSet = selectedPaths && selectedPaths.length > 0 ? new Set(selectedPaths) : null;
  const toApply = selectedSet
    ? summary.files.filter((f) => selectedSet.has(f.path))
    : summary.files;

  if (toApply.length === 0) {
    throw new Error("没有选中的可应用文件改动。");
  }

  // Option A: Commit selected worktree changes onto a brand-new Git branch (zero overwrite of user's working tree)
  const rawBranch = options?.branchName?.trim();
  if (rawBranch) {
    if (!/^[a-zA-Z0-9._/-]{2,80}$/.test(rawBranch) || rawBranch.includes("..") || rawBranch.startsWith("-")) {
      throw new Error("新分支名称不合法，请使用字母、数字、/、-、_。");
    }
    const isWsGit = gitStdout(resolvedWs, ["rev-parse", "--is-inside-work-tree"]) === "true";
    if (!isWsGit) {
      throw new Error("当前隔离工作区不是 Git 仓库，无法创建新分支提交。");
    }
    const existingBranch = gitStdout(resolvedTarget, ["rev-parse", "--verify", "--quiet", `refs/heads/${rawBranch}`]);
    if (existingBranch) {
      throw new Error(`分支「${rawBranch}」已存在，请更换分支名。`);
    }
    execFileSync("git", ["-C", resolvedWs, "checkout", "-b", rawBranch], {
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const appliedFiles: string[] = [];
    for (const file of toApply) {
      assertSafeRelativePath(resolvedWs, file.path);
      execFileSync("git", ["-C", resolvedWs, "add", "--", file.path], {
        timeout: 10_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      appliedFiles.push(file.path);
    }
    const commitMsg = options?.commitMessage?.trim() || `feat: apply Keyline agent changes (${appliedFiles.length} files)`;
    execFileSync("git", [
      "-C", resolvedWs,
      "-c", "user.name=Keyline Agent",
      "-c", "user.email=agent@keyline.local",
      "commit", "-m", commitMsg,
    ], {
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const commitHash = gitStdout(resolvedWs, ["rev-parse", "--short", "HEAD"]);
    return {
      appliedFiles,
      targetDir: resolvedTarget,
      branchName: rawBranch,
      ...(commitHash ? { commitHash } : {}),
    };
  }

  // Option B: Conflict-checked apply into target working directory
  if (!options?.force) {
    const conflicts = detectGitTargetConflicts(resolvedWs, resolvedTarget, toApply.map((f) => f.path));
    if (conflicts.length > 0) {
      return {
        appliedFiles: [],
        targetDir: resolvedTarget,
        conflicts,
      };
    }
  }

  const appliedFiles: string[] = [];
  for (const file of toApply) {
    const destPath = assertSafeRelativePath(resolvedTarget, file.path);
    if (file.status === "deleted") {
      if (existsSync(destPath)) {
        unlinkSync(destPath);
      }
      appliedFiles.push(file.path);
      continue;
    }
    const srcPath = assertSafeRelativePath(resolvedWs, file.path);
    if (!existsSync(srcPath) || !statSync(srcPath).isFile()) continue;
    mkdirSync(dirname(destPath), { recursive: true });
    copyFileSync(srcPath, destPath);
    appliedFiles.push(file.path);
  }

  return { appliedFiles, targetDir: resolvedTarget };
}

export function discardWorkspaceChanges(
  workspaceDir: string,
  targetDir?: string,
): { discarded: boolean; removedWorktree: boolean } {
  if (!workspaceDir || !existsSync(workspaceDir)) {
    return { discarded: false, removedWorktree: false };
  }
  const resolvedWs = realpathSafe(workspaceDir);
  const resolvedTarget = targetDir && existsSync(targetDir) ? realpathSafe(targetDir) : undefined;
  if (!isGitWorktreeOfTarget(resolvedWs, resolvedTarget) || !resolvedTarget) {
    return { discarded: false, removedWorktree: false };
  }
  const isDetachedManagedWorktree = resolvedWs.includes(`${sep}worktrees${sep}`);

  if (isDetachedManagedWorktree) {
    try {
      execFileSync("git", ["-C", resolvedTarget, "worktree", "remove", "--force", resolvedWs], {
        timeout: 10_000,
        stdio: ["ignore", "ignore", "ignore"],
      });
      return { discarded: true, removedWorktree: true };
    } catch {
      rmSync(resolvedWs, { recursive: true, force: true });
      return { discarded: true, removedWorktree: true };
    }
  }

  if (isGitWorkingDir(resolvedWs)) {
    try {
      execFileSync("git", ["-C", resolvedWs, "checkout", "--", "."], {
        timeout: 8_000,
        stdio: ["ignore", "ignore", "ignore"],
      });
    } catch { /* ignore if no tracked commits */ }
    try {
      execFileSync("git", ["-C", resolvedWs, "clean", "-fd", "-e", ".agents"], {
        timeout: 8_000,
        stdio: ["ignore", "ignore", "ignore"],
      });
    } catch { /* ignore */ }
    return { discarded: true, removedWorktree: false };
  }

  return { discarded: false, removedWorktree: false };
}
