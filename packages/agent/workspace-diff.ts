import { execFile } from "node:child_process";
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
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DIFF_CONCURRENCY = 6;

export type WorkspaceDiffFileStatus = "added" | "modified" | "deleted" | "renamed";

export interface WorkspaceDiffFile {
  path: string;
  /** Optional generic subgroup badge label contributed by Workspace Diff SPI plugins (e.g. sub-repo or module name). */
  groupLabel?: string;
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
  /** Optional generic subgroup summary badge contributed by Workspace Diff SPI plugins (e.g. "2 repos", "3 modules"). */
  groupSummary?: string;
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
  "node_modules",
  ".venv",
  "venv",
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
    return realpathSync.native(dir);
  } catch {
    return resolve(dir);
  }
}

interface GitWorktreeIdentity {
  commonDir: string;
  topLevel: string;
}

async function resolveGitWorktreeIdentity(dir: string): Promise<GitWorktreeIdentity | undefined> {
  if (!dir || !existsSync(dir)) return undefined;
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", dir, "rev-parse", "--path-format=absolute", "--is-inside-work-tree", "--git-common-dir", "--show-toplevel"],
      {
        timeout: 4_000,
        encoding: "utf8",
      },
    );
    const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length < 3 || lines[0] !== "true") return undefined;
    return {
      commonDir: realpathSafe(resolve(dir, lines[1]!)),
      topLevel: realpathSafe(resolve(dir, lines[2]!)),
    };
  } catch {
    return undefined;
  }
}

export async function isGitWorkingDir(dir: string): Promise<boolean> {
  return Boolean(await resolveGitWorktreeIdentity(dir));
}

export async function isGitWorktreeOfTarget(workspaceDir: string, targetDir?: string): Promise<boolean> {
  const cleanWs = workspaceDir?.trim() || "";
  const cleanTarget = targetDir?.trim() || "";
  if (!cleanWs || !cleanTarget || !existsSync(cleanWs) || !existsSync(cleanTarget)) return false;
  const resolvedWs = realpathSafe(cleanWs);
  const resolvedTarget = realpathSafe(cleanTarget);
  if (resolvedWs === resolvedTarget) return false;
  const [wsId, targetId] = await Promise.all([
    resolveGitWorktreeIdentity(resolvedWs),
    resolveGitWorktreeIdentity(resolvedTarget),
  ]);
  if (!wsId || !targetId) return false;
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

function isUntrackedIdenticalToTarget(
  resolvedWs: string,
  resolvedTarget: string | undefined,
  relPath: string,
): boolean {
  if (!resolvedTarget || resolvedTarget === resolvedWs) return false;
  try {
    const wsPath = join(resolvedWs, relPath);
    const targetPath = join(resolvedTarget, relPath);
    if (!existsSync(wsPath) || !existsSync(targetPath)) return false;
    const wsStat = lstatSync(wsPath);
    const targetStat = lstatSync(targetPath);
    if (wsStat.isSymbolicLink() || targetStat.isSymbolicLink()) return false;
    if (!wsStat.isFile() || !targetStat.isFile()) return false;
    if (wsStat.size !== targetStat.size) return false;
    if (wsStat.size > MAX_READ_BYTES_PER_FILE) return false;
    return readFileSync(wsPath).equals(readFileSync(targetPath));
  } catch {
    return false;
  }
}

export async function hasMeaningfulWorkspaceChanges(
  workspaceDir: string,
  targetDirOrOptions?: string | { targetDir?: string; baseHead?: string },
  baseHead?: string,
): Promise<boolean> {
  if (!workspaceDir || !existsSync(workspaceDir)) return false;
  let targetDir: string | undefined;
  let explicitBaseHead = baseHead?.trim() || undefined;
  if (typeof targetDirOrOptions === "object" && targetDirOrOptions !== null) {
    targetDir = targetDirOrOptions.targetDir;
    explicitBaseHead = targetDirOrOptions.baseHead?.trim() || explicitBaseHead;
  } else if (typeof targetDirOrOptions === "string" && targetDirOrOptions.trim()) {
    const trimmed = targetDirOrOptions.trim();
    if (!explicitBaseHead && /^[0-9a-f]{7,40}$/i.test(trimmed) && !existsSync(trimmed)) {
      explicitBaseHead = trimmed;
    } else {
      targetDir = trimmed;
    }
  }

  // If `.git` exists in `workspaceDir`, it is a git repo/worktree and any git failure
  // (lock, timeout, corrupted index) MUST fail closed (return true) so we never delete unverified work.
  const hasGitMarker = existsSync(join(workspaceDir, ".git"));
  const wsIdentity = await resolveGitWorktreeIdentity(workspaceDir);
  if (!wsIdentity) {
    return hasGitMarker;
  }
  try {
    const resolvedWs = realpathSafe(workspaceDir);
    const resolvedTarget = targetDir && existsSync(targetDir) ? realpathSafe(targetDir) : undefined;
    const { stdout } = await execFileAsync("git", ["-C", resolvedWs, "status", "--porcelain=v1", "-uall", "-z"], {
      timeout: 6_000,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    const entries = parseGitStatusPorcelainZ(stdout).filter(
      (entry) => !(entry.untracked && isUntrackedIdenticalToTarget(resolvedWs, resolvedTarget, entry.path)),
    );
    if (entries.length > 0) return true;

    // Also check committed work ahead of `baseHead` (or `targetDir`'s HEAD for detached worktrees).
    let effectiveBaseHead = explicitBaseHead;
    if (!effectiveBaseHead && resolvedTarget && resolvedTarget !== resolvedWs) {
      effectiveBaseHead = await gitStdout(resolvedTarget, ["rev-parse", "HEAD"]);
    }
    if (effectiveBaseHead) {
      const { stdout: revCountOut } = await execFileAsync(
        "git",
        ["-C", resolvedWs, "rev-list", "--count", `${effectiveBaseHead}..HEAD`],
        {
          timeout: 6_000,
          encoding: "utf8",
        },
      );
      const aheadCount = Number.parseInt(revCountOut.trim(), 10);
      if (!Number.isFinite(aheadCount) || aheadCount > 0) return true;
    }
    return false;
  } catch {
    // Fail-closed: never force-delete an unverified git worktree on git/lock/timeout errors.
    return true;
  }
}

async function inspectSingleDiffEntry(resolvedWs: string, entry: ParsedGitStatusEntry): Promise<WorkspaceDiffFile> {
  if (entry.untracked) {
    const added = buildAddedFileDiff(join(resolvedWs, entry.path), entry.path);
    return {
      path: entry.path,
      status: "added",
      additions: added.additions,
      deletions: 0,
      binary: added.binary,
      diff: added.diff,
      ...(added.truncated ? { truncated: true } : {}),
    };
  }

  let diffRaw = "";
  try {
    const { stdout } = await execFileAsync("git", ["-C", resolvedWs, "diff", "--no-color", "HEAD", "--", entry.path], {
      timeout: 6_000,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    diffRaw = stdout;
  } catch {
    try {
      const { stdout } = await execFileAsync("git", ["-C", resolvedWs, "diff", "--no-color", "--", entry.path], {
        timeout: 6_000,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
      });
      diffRaw = stdout;
    } catch {
      diffRaw = "";
    }
  }

  if (!diffRaw.trim() && entry.status === "added") {
    const added = buildAddedFileDiff(join(resolvedWs, entry.path), entry.path);
    return {
      path: entry.path,
      status: "added",
      additions: added.additions,
      deletions: 0,
      binary: added.binary,
      diff: added.diff,
      ...(added.truncated ? { truncated: true } : {}),
    };
  }

  const binary = /^Binary files /m.test(diffRaw) || /^GIT binary patch$/m.test(diffRaw);
  const stats = binary ? { additions: 0, deletions: 0 } : countDiffStats(diffRaw);
  const capped = capDiffText(diffRaw.trimEnd());
  return {
    path: entry.path,
    status: entry.status,
    additions: stats.additions,
    deletions: stats.deletions,
    binary,
    diff: capped.diff,
    ...(capped.truncated ? { truncated: true } : {}),
  };
}

export async function inspectWorkspaceDiff(
  workspaceDir: string,
  targetDir?: string,
): Promise<WorkspaceDiffSummary> {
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
  const isGitWorktree = await isGitWorktreeOfTarget(resolvedWs, resolvedTarget);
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

  let rawStatus = "";
  try {
    const { stdout } = await execFileAsync("git", ["-C", resolvedWs, "status", "--porcelain=v1", "-uall", "-z"], {
      timeout: 8_000,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
    rawStatus = stdout;
  } catch {
    rawStatus = "";
  }

  const entries = parseGitStatusPorcelainZ(rawStatus)
    .filter((entry) => !(entry.untracked && isUntrackedIdenticalToTarget(resolvedWs, resolvedTarget, entry.path)))
    .slice(0, MAX_FILES_PER_INSPECT);
  const files: WorkspaceDiffFile[] = new Array(entries.length);
  let nextIdx = 0;
  const workerCount = Math.min(DIFF_CONCURRENCY, entries.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < entries.length) {
        const idx = nextIdx;
        nextIdx += 1;
        files[idx] = await inspectSingleDiffEntry(resolvedWs, entries[idx]!);
      }
    }),
  );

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

async function gitStdout(cwd: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
      timeout: 8_000,
      encoding: "utf8",
    });
    return stdout.replace(/[\r\n]+$/, "");
  } catch {
    return undefined;
  }
}

async function detectGitTargetConflicts(
  resolvedWs: string,
  resolvedTarget: string,
  candidatePaths: readonly string[],
): Promise<string[]> {
  if (candidatePaths.length === 0) return [];
  const isTargetGit = (await gitStdout(resolvedTarget, ["rev-parse", "--is-inside-work-tree"])) === "true";
  if (!isTargetGit) return [];
  const candidateSet = new Set(candidatePaths);
  const conflicts = new Set<string>();

  const [statusOut, wsHead, targetHead] = await Promise.all([
    gitStdout(resolvedTarget, ["status", "--porcelain", "-uall"]),
    gitStdout(resolvedWs, ["rev-parse", "HEAD"]),
    gitStdout(resolvedTarget, ["rev-parse", "HEAD"]),
  ]);

  // 1. Any target file with uncommitted local edits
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
  if (wsHead && targetHead && wsHead !== targetHead) {
    const divergedOut = await gitStdout(resolvedTarget, ["diff", "--name-only", `${wsHead}..${targetHead}`]);
    if (divergedOut) {
      for (const rel of divergedOut.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
        if (candidateSet.has(rel)) conflicts.add(rel);
      }
    }
  }

  return [...conflicts].sort();
}

export async function applyWorkspaceChanges(
  workspaceDir: string,
  targetDir: string,
  selectedPaths?: readonly string[],
  options?: ApplyWorkspaceChangesOptions,
): Promise<ApplyWorkspaceChangesResult> {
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

  const summary = await inspectWorkspaceDiff(resolvedWs, resolvedTarget);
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
    const isWsGit = (await gitStdout(resolvedWs, ["rev-parse", "--is-inside-work-tree"])) === "true";
    if (!isWsGit) {
      throw new Error("当前隔离工作区不是 Git 仓库，无法创建新分支提交。");
    }
    const currentBranch = await gitStdout(resolvedWs, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (currentBranch !== rawBranch) {
      const existingBranch = await gitStdout(resolvedTarget, ["rev-parse", "--verify", "--quiet", `refs/heads/${rawBranch}`]);
      if (existingBranch) {
        throw new Error(`分支「${rawBranch}」已存在，请更换分支名。`);
      }
      await execFileAsync("git", ["-C", resolvedWs, "checkout", "-b", rawBranch], {
        timeout: 10_000,
      });
    }
    const appliedFiles: string[] = [];
    for (const file of toApply) {
      assertSafeRelativePath(resolvedWs, file.path);
      await execFileAsync("git", ["-C", resolvedWs, "add", "--", file.path], {
        timeout: 10_000,
      });
      appliedFiles.push(file.path);
    }
    const commitMsg = options?.commitMessage?.trim() || `feat: apply Keyline agent changes (${appliedFiles.length} files)`;
    await execFileAsync("git", [
      "-C", resolvedWs,
      "-c", "user.name=Keyline Agent",
      "-c", "user.email=agent@keyline.local",
      "commit", "-m", commitMsg,
    ], {
      timeout: 15_000,
    });
    const commitHash = await gitStdout(resolvedWs, ["rev-parse", "--short", "HEAD"]);
    return {
      appliedFiles,
      targetDir: resolvedTarget,
      branchName: rawBranch,
      ...(commitHash ? { commitHash } : {}),
    };
  }

  // Option B: Conflict-checked apply into target working directory
  if (!options?.force) {
    const conflicts = await detectGitTargetConflicts(resolvedWs, resolvedTarget, toApply.map((f) => f.path));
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

export async function discardWorkspaceChanges(
  workspaceDir: string,
  targetDir?: string,
): Promise<{ discarded: boolean; removedWorktree: boolean }> {
  if (!workspaceDir || !existsSync(workspaceDir)) {
    return { discarded: false, removedWorktree: false };
  }
  const resolvedWs = realpathSafe(workspaceDir);
  const resolvedTarget = targetDir && existsSync(targetDir) ? realpathSafe(targetDir) : undefined;
  if (!(await isGitWorktreeOfTarget(resolvedWs, resolvedTarget)) || !resolvedTarget) {
    return { discarded: false, removedWorktree: false };
  }
  const isDetachedManagedWorktree = resolvedWs.includes(`${sep}worktrees${sep}`);

  if (isDetachedManagedWorktree) {
    try {
      await execFileAsync("git", ["-C", resolvedTarget, "worktree", "remove", "--force", resolvedWs], {
        timeout: 10_000,
      });
      return { discarded: true, removedWorktree: true };
    } catch {
      rmSync(resolvedWs, { recursive: true, force: true });
      return { discarded: true, removedWorktree: true };
    }
  }

  if (await isGitWorkingDir(resolvedWs)) {
    try {
      await execFileAsync("git", ["-C", resolvedWs, "checkout", "--", "."], {
        timeout: 8_000,
      });
    } catch { /* ignore if no tracked commits */ }
    try {
      await execFileAsync("git", ["-C", resolvedWs, "clean", "-fd", "-e", ".agents"], {
        timeout: 8_000,
      });
    } catch { /* ignore */ }
    return { discarded: true, removedWorktree: false };
  }

  return { discarded: false, removedWorktree: false };
}
