import { execFile } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SKIPPED_SCAN_DIRS = new Set([
  ".git",
  ".worktrees",
  "node_modules",
  "dist",
  "target",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  "build",
  "out",
  "vendor",
  ".cache",
  ".agents",
]);

export interface GitRepoIdentity {
  commonDir: string;
  topLevel: string;
  branch?: string;
}

export interface SubGitRepoInfo extends GitRepoIdentity {
  name: string;
  path: string;
}

export interface MatchedMultiRepoWorktree {
  name: string;
  worktreeDir: string;
  targetRepoDir: string;
  commonDir: string;
  branch?: string;
}

export interface SyncWorkspaceTopology {
  mode: "none" | "single_repo" | "single_worktree" | "multi_repo_root" | "multi_repo_worktree";
  isWorktree: boolean;
  isMultiRepo: boolean;
  subRepoNames: string[];
  worktreeGroupName?: string;
  matchedRepoCount: number;
}

function realpathSafe(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

function readGitFilePointer(repoDir: string): string | undefined {
  const dotGit = join(repoDir, ".git");
  try {
    if (!existsSync(dotGit)) return undefined;
    const st = lstatSync(dotGit);
    if (!st.isFile()) return undefined;
    const content = readFileSync(dotGit, "utf8");
    const match = content.match(/^gitdir:\s*(.+)$/im);
    if (!match) return undefined;
    const raw = match[1]!.trim();
    if (!raw) return undefined;
    return realpathSafe(resolve(repoDir, raw));
  } catch {
    return undefined;
  }
}

function isDirGitRepoSync(dir: string): "repo" | "worktree" | "none" {
  const dotGit = join(dir, ".git");
  try {
    if (!existsSync(dotGit)) return "none";
    const st = lstatSync(dotGit);
    if (st.isDirectory()) return "repo";
    if (st.isFile()) return readGitFilePointer(dir) ? "worktree" : "none";
    return "none";
  } catch {
    return "none";
  }
}

function commonGitDirFromPointer(gitDirPath: string): string | undefined {
  // Linked worktrees point to `<mainRepo>/.git/worktrees/<name>`
  const normalized = gitDirPath.replaceAll("\\", "/");
  const idx = normalized.lastIndexOf("/worktrees/");
  if (idx > 0) {
    const candidate = gitDirPath.slice(0, idx);
    if (existsSync(candidate)) return realpathSafe(candidate);
  }
  const commonFile = join(gitDirPath, "commondir");
  try {
    if (existsSync(commonFile)) {
      const rel = readFileSync(commonFile, "utf8").trim();
      if (rel) return realpathSafe(resolve(gitDirPath, rel));
    }
  } catch { /* ignore */ }
  return undefined;
}

function listImmediateGitSubdirsSync(parentDir: string): Array<{ name: string; path: string; kind: "repo" | "worktree" }> {
  if (!parentDir || !existsSync(parentDir)) return [];
  let entries;
  try {
    entries = readdirSync(parentDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: Array<{ name: string; path: string; kind: "repo" | "worktree" }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".") || SKIPPED_SCAN_DIRS.has(entry.name)) continue;
    const full = join(parentDir, entry.name);
    const kind = isDirGitRepoSync(full);
    if (kind !== "none") {
      found.push({ name: entry.name, path: realpathSafe(full), kind });
    }
  }
  found.sort((a, b) => a.name.localeCompare(b.name));
  return found;
}

function extractWorktreeGroupName(cwd: string, baseCwd?: string): string | undefined {
  const normCwd = realpathSafe(cwd);
  if (baseCwd && existsSync(baseCwd)) {
    const normBase = realpathSafe(baseCwd);
    const wtRoot = join(normBase, ".worktrees");
    if (normCwd.startsWith(wtRoot + sep)) {
      const rel = relative(wtRoot, normCwd).split(sep).filter(Boolean);
      if (rel.length >= 1) return rel[0];
    }
  }
  const segments = normCwd.split(sep).filter(Boolean);
  const dotWtIdx = segments.lastIndexOf(".worktrees");
  if (dotWtIdx >= 0 && dotWtIdx + 1 < segments.length) {
    return segments[dotWtIdx + 1];
  }
  return undefined;
}

function isSingleLinkedWorktreeOfSync(wsDir: string, baseDir?: string): boolean {
  const ptr = readGitFilePointer(wsDir);
  if (!ptr) return false;
  if (!baseDir || !existsSync(baseDir)) return true;
  const resolvedWs = realpathSafe(wsDir);
  const resolvedBase = realpathSafe(baseDir);
  if (resolvedWs === resolvedBase) return false;
  const common = commonGitDirFromPointer(ptr);
  const baseDotGit = join(resolvedBase, ".git");
  if (common && existsSync(baseDotGit)) {
    const baseCommon = lstatSync(baseDotGit).isDirectory()
      ? realpathSafe(baseDotGit)
      : (() => {
          const basePtr = readGitFilePointer(resolvedBase);
          return basePtr ? commonGitDirFromPointer(basePtr) : undefined;
        })();
    if (baseCommon && baseCommon === common) return true;
  }
  return false;
}

/**
 * Fast, synchronous, zero-subprocess topology probe used by `buildWorkspaceContextSnapshot`
 * and `workspace-isolation` to distinguish single repos, multi-repo umbrella directories,
 * and bound feature worktree groups (single- or multi-repo).
 */
export function inspectWorkspaceTopologySync(cwd?: string, baseCwd?: string): SyncWorkspaceTopology {
  const cleanCwd = cwd?.trim() || "";
  const cleanBase = baseCwd?.trim() || "";
  if (!cleanCwd || !existsSync(cleanCwd)) {
    return { mode: "none", isWorktree: false, isMultiRepo: false, subRepoNames: [], matchedRepoCount: 0 };
  }
  const resolvedCwd = realpathSafe(cleanCwd);
  const resolvedBase = cleanBase && existsSync(cleanBase) ? realpathSafe(cleanBase) : undefined;

  const cwdGitKind = isDirGitRepoSync(resolvedCwd);
  if (cwdGitKind === "worktree") {
    const isLinkedToBase = resolvedBase ? isSingleLinkedWorktreeOfSync(resolvedCwd, resolvedBase) : true;
    return {
      mode: "single_worktree",
      isWorktree: isLinkedToBase,
      isMultiRepo: false,
      subRepoNames: [basename(resolvedCwd)],
      worktreeGroupName: extractWorktreeGroupName(resolvedCwd, resolvedBase),
      matchedRepoCount: isLinkedToBase ? 1 : 0,
    };
  }
  if (cwdGitKind === "repo") {
    return {
      mode: "single_repo",
      isWorktree: false,
      isMultiRepo: false,
      subRepoNames: [basename(resolvedCwd)],
      matchedRepoCount: 0,
    };
  }

  // `cwd` itself is not a git repo — inspect direct child git directories
  const childRepos = listImmediateGitSubdirsSync(resolvedCwd);
  if (childRepos.length === 0) {
    return { mode: "none", isWorktree: false, isMultiRepo: false, subRepoNames: [], matchedRepoCount: 0 };
  }

  const linkedChildren = childRepos.filter((c) => c.kind === "worktree");
  if (linkedChildren.length > 0 && (!resolvedBase || resolvedBase !== resolvedCwd)) {
    let matchedCount = 0;
    if (resolvedBase) {
      const baseChildren = listImmediateGitSubdirsSync(resolvedBase);
      const baseCommonDirs = new Set<string>();
      for (const bc of baseChildren) {
        const dotGit = join(bc.path, ".git");
        if (bc.kind === "repo" && existsSync(dotGit)) {
          baseCommonDirs.add(realpathSafe(dotGit));
        } else {
          const p = readGitFilePointer(bc.path);
          const c = p ? commonGitDirFromPointer(p) : undefined;
          if (c) baseCommonDirs.add(c);
        }
      }
      for (const lc of linkedChildren) {
        const ptr = readGitFilePointer(lc.path);
        const common = ptr ? commonGitDirFromPointer(ptr) : undefined;
        if (common && baseCommonDirs.has(common)) matchedCount += 1;
      }
    } else {
      matchedCount = linkedChildren.length;
    }

    if (matchedCount > 0) {
      return {
        mode: "multi_repo_worktree",
        isWorktree: true,
        isMultiRepo: true,
        subRepoNames: childRepos.map((c) => c.name),
        worktreeGroupName: extractWorktreeGroupName(resolvedCwd, resolvedBase) ?? basename(resolvedCwd),
        matchedRepoCount: matchedCount,
      };
    }
  }

  return {
    mode: "multi_repo_root",
    isWorktree: false,
    isMultiRepo: true,
    subRepoNames: childRepos.map((c) => c.name),
    matchedRepoCount: 0,
  };
}

/**
 * Checks quickly whether `dir` is an umbrella folder containing 1+ independent Git repositories
 * (while `dir` itself is not a Git repository).
 */
export function isMultiRepoUmbrellaSync(dir?: string): boolean {
  if (!dir || !existsSync(dir)) return false;
  if (isDirGitRepoSync(dir) !== "none") return false;
  return listImmediateGitSubdirsSync(dir).length > 0;
}

export async function resolveGitRepoIdentity(dir: string): Promise<GitRepoIdentity | undefined> {
  if (!dir || !existsSync(dir)) return undefined;
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", dir, "rev-parse", "--is-inside-work-tree", "--git-common-dir", "--show-toplevel", "--abbrev-ref", "HEAD"],
      {
        timeout: 4_000,
        encoding: "utf8",
      },
    );
    const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length < 3 || lines[0] !== "true") return undefined;
    const branchRaw = lines[3];
    return {
      commonDir: realpathSafe(resolve(dir, lines[1]!)),
      topLevel: realpathSafe(resolve(dir, lines[2]!)),
      ...(branchRaw && branchRaw !== "HEAD" ? { branch: branchRaw } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function discoverSubGitRepos(parentDir: string): Promise<SubGitRepoInfo[]> {
  const cleanParent = parentDir?.trim() || "";
  if (!cleanParent || !existsSync(cleanParent)) return [];
  const resolvedParent = realpathSafe(cleanParent);
  const candidates = listImmediateGitSubdirsSync(resolvedParent);
  if (candidates.length === 0) return [];

  const results: SubGitRepoInfo[] = [];
  const concurrency = Math.min(6, candidates.length);
  let idx = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (idx < candidates.length) {
        const cur = candidates[idx]!;
        idx += 1;
        const identity = await resolveGitRepoIdentity(cur.path);
        if (!identity) continue;
        // Must be the repository root itself, not a nested subdir of another repo
        if (identity.topLevel !== cur.path) continue;
        results.push({
          name: cur.name,
          path: cur.path,
          commonDir: identity.commonDir,
          topLevel: identity.topLevel,
          ...(identity.branch ? { branch: identity.branch } : {}),
        });
      }
    }),
  );
  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}

/**
 * Matches a multi-repo worktree container directory (e.g. `superun/.worktrees/feat-x/`)
 * against the parent umbrella workspace (`superun/`). Returns every child directory inside
 * `workspaceDir` that is a genuine linked Git worktree of a child repository in `targetDir`.
 */
export async function matchMultiRepoWorktrees(
  workspaceDir: string,
  targetDir?: string,
): Promise<MatchedMultiRepoWorktree[]> {
  const cleanWs = workspaceDir?.trim() || "";
  const cleanTarget = targetDir?.trim() || "";
  if (!cleanWs || !cleanTarget || !existsSync(cleanWs) || !existsSync(cleanTarget)) return [];
  const resolvedWs = realpathSafe(cleanWs);
  const resolvedTarget = realpathSafe(cleanTarget);
  if (resolvedWs === resolvedTarget) return [];
  // Must not be a single-repo checkout at workspaceDir root
  if (isDirGitRepoSync(resolvedWs) !== "none") return [];

  const [wsSubs, targetSubs] = await Promise.all([
    discoverSubGitRepos(resolvedWs),
    discoverSubGitRepos(resolvedTarget),
  ]);
  if (wsSubs.length === 0 || targetSubs.length === 0) return [];

  const targetByCommon = new Map<string, SubGitRepoInfo>();
  for (const t of targetSubs) {
    if (!targetByCommon.has(t.commonDir)) {
      targetByCommon.set(t.commonDir, t);
    }
  }

  const matched: MatchedMultiRepoWorktree[] = [];
  for (const wsSub of wsSubs) {
    const direct = targetSubs.find((t) => t.name === wsSub.name && t.commonDir === wsSub.commonDir);
    const targetSub = direct ?? targetByCommon.get(wsSub.commonDir);
    if (!targetSub) continue;
    if (wsSub.topLevel === targetSub.topLevel) continue;
    matched.push({
      name: wsSub.name,
      worktreeDir: wsSub.topLevel,
      targetRepoDir: targetSub.topLevel,
      commonDir: wsSub.commonDir,
      ...(wsSub.branch ? { branch: wsSub.branch } : {}),
    });
  }
  matched.sort((a, b) => a.name.localeCompare(b.name));
  return matched;
}

export async function isMultiRepoWorktreeContainer(
  workspaceDir: string,
  targetDir?: string,
): Promise<boolean> {
  return (await matchMultiRepoWorktrees(workspaceDir, targetDir)).length > 0;
}

/**
 * Checks whether `candidatePath` is located inside or equal to `<baseDir>/.worktrees/<...>`
 * or is a direct git worktree / multi-repo worktree container of `baseDir`.
 */
export function isSafeBoundWorkspaceForProject(candidatePath: string, projectBaseDir?: string): boolean {
  const clean = candidatePath?.trim() || "";
  if (!clean || !existsSync(clean)) return false;
  try {
    if (!lstatSync(clean).isDirectory()) return false;
  } catch {
    return false;
  }
  if (!projectBaseDir || !existsSync(projectBaseDir)) return true;
  const resolvedCandidate = realpathSafe(clean);
  const resolvedBase = realpathSafe(projectBaseDir);
  if (resolvedCandidate === resolvedBase) return true;
  if (resolvedCandidate.startsWith(resolvedBase + sep)) return true;
  // Also allow sibling/external linked worktrees whose gitdir belongs to baseDir or its sub-repos
  const topo = inspectWorkspaceTopologySync(resolvedCandidate, resolvedBase);
  if (topo.isWorktree && topo.matchedRepoCount > 0) return true;
  // Or direct sibling directory sharing the same parent (e.g. ../repo-wt)
  if (dirname(resolvedCandidate) === dirname(resolvedBase)) return true;
  return false;
}
