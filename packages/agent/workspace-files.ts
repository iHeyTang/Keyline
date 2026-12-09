import {
  closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  WorkspaceFileChunk, WorkspaceFileEntry, WorkspaceFileSearchResult, WorkspaceFilesListing,
  WorkspaceFileScope, WorkspaceResolvedTarget, WorkspaceRootInfo,
} from "./protocol.ts";
import { agentNamePinyinKeys } from "./agent-mention.ts";
import { inferMimeType } from "./workspace-isolation.ts";

export const MAX_WORKSPACE_LIST_ENTRIES = 400;
export const MAX_WORKSPACE_SEARCH_VISITED = 1200;
export const MAX_WORKSPACE_SEARCH_DEPTH = 5;
export const MAX_WORKSPACE_SEARCH_LIMIT = 50;
export const MAX_WORKSPACE_CHUNK_BYTES = 512 * 1024;
export const MAX_WORKSPACE_SLICE_END_BYTES = 16 * 1024 * 1024;

const IGNORED_OS_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
const DEFAULT_HIDDEN_NAMES = new Set(["node_modules", "__pycache__", ".venv"]);
const SEARCH_SKIP_DIR_NAMES = new Set([
  "node_modules", "__pycache__", ".venv", "target", "dist", "build",
  "coverage", ".next", ".nuxt", ".cache", ".worktrees", "vendor",
]);

function isHiddenEntryName(name: string): boolean {
  return name.startsWith(".") || DEFAULT_HIDDEN_NAMES.has(name);
}

/**
 * Safely resolve a relative path strictly inside `rootPath`.
 * Rejects absolute paths, null bytes, `..` traversal, overly deep paths,
 * and symlinks that point outside the canonical workspace root.
 */
export function resolveSafeWorkspacePath(
  rootPath: string,
  rawRelativePath?: string,
): { resolvedRoot: string; targetPath: string; relativePath: string } {
  if (!rootPath || !existsSync(rootPath)) {
    throw new Error("工作区目录不存在。");
  }
  const resolvedRoot = realpathSync(rootPath);
  const rootStat = statSync(resolvedRoot);
  if (!rootStat.isDirectory()) {
    throw new Error("工作区路径不是目录。");
  }

  const raw = (rawRelativePath ?? "").trim();
  if (!raw) {
    return { resolvedRoot, targetPath: resolvedRoot, relativePath: "" };
  }
  if (raw.includes("\0") || isAbsolute(raw) || raw.startsWith("/") || raw.startsWith("\\") || /^[a-zA-Z]:/.test(raw)) {
    throw new Error("路径必须是工作区内的相对路径。");
  }

  const normalized = raw.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!normalized) {
    return { resolvedRoot, targetPath: resolvedRoot, relativePath: "" };
  }

  const segments = normalized.split("/").filter(Boolean);
  if (segments.length > 16 || segments.some((s) => s === "." || s === "..")) {
    throw new Error("路径包含不允许的目录跳转或层级过深。");
  }

  const candidate = resolve(resolvedRoot, ...segments);
  if (candidate !== resolvedRoot && !candidate.startsWith(resolvedRoot + sep)) {
    throw new Error("目标路径超出了工作区目录范围。");
  }
  if (!existsSync(candidate)) {
    throw new Error("找不到该工作区文件或目录。");
  }

  let canonicalTarget: string;
  try {
    canonicalTarget = realpathSync(candidate);
  } catch {
    throw new Error("无法解析工作区目标路径。");
  }
  if (canonicalTarget !== resolvedRoot && !canonicalTarget.startsWith(resolvedRoot + sep)) {
    throw new Error("安全校验失败：目标路径指向工作区目录外部。");
  }

  const rel = relative(resolvedRoot, canonicalTarget).replaceAll("\\", "/");
  return { resolvedRoot, targetPath: canonicalTarget, relativePath: rel === "." ? "" : rel };
}

/**
 * Fast shallow count of visible entries inside a directory (used to display root counts
 * and auto-pick non-empty task workspaces).
 */
export function countVisibleWorkspaceEntries(dirPath: string): number {
  if (!dirPath || !existsSync(dirPath)) return 0;
  try {
    const resolvedDir = realpathSync(dirPath);
    if (!statSync(resolvedDir).isDirectory()) return 0;
    let count = 0;
    for (const entry of readdirSync(resolvedDir, { withFileTypes: true })) {
      if (IGNORED_OS_FILES.has(entry.name) || isHiddenEntryName(entry.name)) continue;
      count += 1;
    }
    return count;
  } catch {
    return 0;
  }
}

export function listWorkspaceDirectory(options: {
  scope: WorkspaceFileScope;
  root: WorkspaceRootInfo;
  roots: WorkspaceRootInfo[];
  subpath?: string;
  showHidden?: boolean;
}): WorkspaceFilesListing {
  const { scope, root, roots, subpath = "", showHidden = false } = options;

  if (!root.exists || !existsSync(root.path)) {
    return {
      scope,
      rootKey: root.rootKey,
      rootLabel: root.label,
      rootPath: root.path,
      subpath: "",
      exists: false,
      hiddenCount: 0,
      truncated: false,
      roots,
      entries: [],
    };
  }

  const { resolvedRoot, targetPath, relativePath } = resolveSafeWorkspacePath(root.path, subpath);
  const dirStat = statSync(targetPath);
  if (!dirStat.isDirectory()) {
    throw new Error("指定路径不是目录。");
  }

  let rawEntries;
  try {
    rawEntries = readdirSync(targetPath, { withFileTypes: true });
  } catch {
    throw new Error("无法读取该工作区目录。");
  }

  let hiddenCount = 0;
  const dirs: WorkspaceFileEntry[] = [];
  const files: WorkspaceFileEntry[] = [];

  for (const dirent of rawEntries) {
    if (IGNORED_OS_FILES.has(dirent.name)) continue;
    const isHidden = isHiddenEntryName(dirent.name);
    if (isHidden) {
      hiddenCount += 1;
      if (!showHidden) continue;
    }

    const fullPath = join(targetPath, dirent.name);
    let lstat;
    try {
      lstat = lstatSync(fullPath);
    } catch {
      continue;
    }

    let stat = lstat;
    if (lstat.isSymbolicLink()) {
      try {
        const realTarget = realpathSync(fullPath);
        if (realTarget !== resolvedRoot && !realTarget.startsWith(resolvedRoot + sep)) {
          continue; // Never expose symlinks escaping outside the workspace root
        }
        stat = statSync(realTarget);
      } catch {
        continue; // Broken symlink
      }
    }

    const entryRel = relativePath ? `${relativePath}/${dirent.name}` : dirent.name;
    if (stat.isDirectory()) {
      dirs.push({
        name: dirent.name,
        relativePath: entryRel,
        kind: "dir",
        size: 0,
        updatedAt: Math.round(stat.mtimeMs),
        mimeType: "inode/directory",
        childCount: countVisibleWorkspaceEntries(fullPath),
      });
    } else if (stat.isFile()) {
      files.push({
        name: dirent.name,
        relativePath: entryRel,
        kind: "file",
        size: stat.size,
        updatedAt: Math.round(stat.mtimeMs),
        mimeType: inferMimeType(dirent.name),
      });
    }
  }

  dirs.sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { sensitivity: "base" }));
  files.sort((a, b) => (b.updatedAt - a.updatedAt) || a.name.localeCompare(b.name, "zh-CN", { sensitivity: "base" }));

  const combined = [...dirs, ...files];
  const truncated = combined.length > MAX_WORKSPACE_LIST_ENTRIES;
  const entries = truncated ? combined.slice(0, MAX_WORKSPACE_LIST_ENTRIES) : combined;

  return {
    scope,
    rootKey: root.rootKey,
    rootLabel: root.label,
    rootPath: resolvedRoot,
    subpath: relativePath,
    exists: true,
    hiddenCount,
    truncated,
    roots,
    entries,
  };
}

export function readWorkspaceFileSlice(
  rootPath: string,
  rawRelativePath: string,
  rawOffset = 0,
  rawLength = 256 * 1024,
): WorkspaceFileChunk {
  if (!rawRelativePath || !rawRelativePath.trim()) {
    throw new Error("请指定要读取的工作区文件。");
  }
  const { targetPath, relativePath } = resolveSafeWorkspacePath(rootPath, rawRelativePath);
  const stat = statSync(targetPath);
  if (!stat.isFile()) {
    throw new Error("目标不是普通文件，无法预览内容。");
  }

  const offset = Number.isSafeInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  const requestedLen = Number.isSafeInteger(rawLength) && rawLength > 0
    ? Math.min(rawLength, MAX_WORKSPACE_CHUNK_BYTES)
    : 256 * 1024;

  if (offset > MAX_WORKSPACE_SLICE_END_BYTES) {
    throw new Error("文件超出在线预览读取限制，请用系统应用打开或另存为后查看。");
  }

  const remaining = Math.max(0, stat.size - offset);
  const toRead = Math.min(requestedLen, remaining, Math.max(0, MAX_WORKSPACE_SLICE_END_BYTES - offset));
  const buffer = Buffer.alloc(toRead);

  if (toRead > 0) {
    const fd = openSync(targetPath, "r");
    try {
      let bytesReadTotal = 0;
      while (bytesReadTotal < toRead) {
        const n = readSync(fd, buffer, bytesReadTotal, toRead - bytesReadTotal, offset + bytesReadTotal);
        if (n <= 0) break;
        bytesReadTotal += n;
      }
      if (bytesReadTotal < toRead) {
        const trimmed = buffer.subarray(0, bytesReadTotal);
        const endOffset = offset + bytesReadTotal;
        const name = basename(targetPath);
        return {
          name,
          relativePath,
          size: stat.size,
          mimeType: inferMimeType(name),
          offset,
          nextOffset: endOffset < stat.size ? endOffset : null,
          base64: trimmed.toString("base64"),
        };
      }
    } finally {
      closeSync(fd);
    }
  }

  const endOffset = offset + toRead;
  const name = basename(targetPath);
  return {
    name,
    relativePath,
    size: stat.size,
    mimeType: inferMimeType(name),
    offset,
    nextOffset: endOffset < stat.size ? endOffset : null,
    base64: buffer.toString("base64"),
  };
}

export function resolveWorkspaceTargetInfo(
  root: WorkspaceRootInfo,
  rawRelativePath?: string,
): WorkspaceResolvedTarget {
  const { resolvedRoot, targetPath, relativePath } = resolveSafeWorkspacePath(root.path, rawRelativePath);
  const stat = statSync(targetPath);
  const isDir = stat.isDirectory();
  const name = basename(targetPath);
  return {
    path: targetPath,
    rootPath: resolvedRoot,
    rootKey: root.rootKey,
    relativePath,
    name,
    isDir,
    size: isDir ? 0 : stat.size,
    mimeType: isDir ? "inode/directory" : inferMimeType(name),
  };
}

function isFuzzySubsequence(needle: string, haystack: string): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) ni += 1;
  }
  return ni === needle.length;
}

function scoreWorkspaceSearchEntry(entry: WorkspaceFileEntry, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase().replaceAll("\\", "/");
  if (!q) {
    const depth = entry.relativePath.split("/").length - 1;
    // Prefer top-level files & folders first when query is empty
    return depth * 2 + (entry.kind === "dir" ? 1 : 0);
  }
  const nameLower = entry.name.toLowerCase();
  const relLower = entry.relativePath.toLowerCase();

  if (nameLower === q) return 0;
  if (relLower === q) return 1;
  if (nameLower.startsWith(q)) return 2;
  if (relLower.startsWith(q)) return 3;
  if (nameLower.includes(q)) return 4;
  if (relLower.includes(q)) return 5;

  const compact = q.replace(/[\s/_.-]+/g, "");
  if (compact) {
    const keys = agentNamePinyinKeys(entry.name);
    if (keys.full.some((f) => f.startsWith(compact)) || keys.initials.some((i) => i.startsWith(compact))) {
      return 6;
    }
    if (keys.full.some((f) => f.includes(compact)) || keys.initials.some((i) => i.includes(compact))) {
      return 7;
    }
  }

  if (q.length >= 2 && isFuzzySubsequence(q, nameLower)) return 8;
  if (q.length >= 2 && isFuzzySubsequence(q, relLower)) return 9;

  return Infinity;
}

/**
 * Breadth-first bounded fuzzy search across a workspace root for `@` file/folder mentions.
 * Strictly enforces canonical root boundaries and skips build/dependency directories.
 */
export function searchWorkspaceFiles(options: {
  scope: WorkspaceFileScope;
  root: WorkspaceRootInfo;
  query?: string;
  limit?: number;
  maxDepth?: number;
}): WorkspaceFileSearchResult {
  const { scope, root } = options;
  const query = (options.query ?? "").trim();
  const limit = Math.max(1, Math.min(options.limit ?? 20, MAX_WORKSPACE_SEARCH_LIMIT));
  const maxDepth = Math.max(0, Math.min(options.maxDepth ?? MAX_WORKSPACE_SEARCH_DEPTH, 8));

  if (!root.exists || !existsSync(root.path)) {
    return {
      scope,
      rootKey: root.rootKey,
      rootLabel: root.label,
      rootPath: root.path,
      query,
      exists: false,
      truncated: false,
      entries: [],
    };
  }

  let resolvedRoot: string;
  try {
    resolvedRoot = realpathSync(root.path);
    if (!statSync(resolvedRoot).isDirectory()) {
      return {
        scope,
        rootKey: root.rootKey,
        rootLabel: root.label,
        rootPath: root.path,
        query,
        exists: false,
        truncated: false,
        entries: [],
      };
    }
  } catch {
    return {
      scope,
      rootKey: root.rootKey,
      rootLabel: root.label,
      rootPath: root.path,
      query,
      exists: false,
      truncated: false,
      entries: [],
    };
  }

  const visitedDirs = new Set<string>([resolvedRoot]);
  const queue: { dirPath: string; relPrefix: string; depth: number }[] = [
    { dirPath: resolvedRoot, relPrefix: "", depth: 0 },
  ];
  const matched: { entry: WorkspaceFileEntry; score: number }[] = [];
  let visited = 0;
  let truncated = false;

  while (queue.length > 0) {
    const current = queue.shift()!;
    let rawEntries;
    try {
      rawEntries = readdirSync(current.dirPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const dirent of rawEntries) {
      if (visited >= MAX_WORKSPACE_SEARCH_VISITED) {
        truncated = true;
        break;
      }
      if (IGNORED_OS_FILES.has(dirent.name) || isHiddenEntryName(dirent.name)) continue;

      const fullPath = join(current.dirPath, dirent.name);
      let lstat;
      try {
        lstat = lstatSync(fullPath);
      } catch {
        continue;
      }

      let stat = lstat;
      let canonicalPath = fullPath;
      if (lstat.isSymbolicLink()) {
        try {
          canonicalPath = realpathSync(fullPath);
          if (canonicalPath !== resolvedRoot && !canonicalPath.startsWith(resolvedRoot + sep)) {
            continue;
          }
          stat = statSync(canonicalPath);
        } catch {
          continue;
        }
      }

      visited += 1;
      const relativePath = current.relPrefix ? `${current.relPrefix}/${dirent.name}` : dirent.name;
      const isDir = stat.isDirectory();
      if (isDir && SEARCH_SKIP_DIR_NAMES.has(dirent.name)) continue;

      const entry: WorkspaceFileEntry = isDir
        ? {
            name: dirent.name,
            relativePath,
            kind: "dir",
            size: 0,
            updatedAt: Math.round(stat.mtimeMs),
            mimeType: "inode/directory",
          }
        : {
            name: dirent.name,
            relativePath,
            kind: "file",
            size: stat.size,
            updatedAt: Math.round(stat.mtimeMs),
            mimeType: inferMimeType(dirent.name),
          };

      const score = scoreWorkspaceSearchEntry(entry, query);
      if (score < Infinity) {
        matched.push({ entry, score });
      }

      if (isDir && current.depth < maxDepth) {
        let realDir = canonicalPath;
        try {
          if (!lstat.isSymbolicLink()) realDir = realpathSync(fullPath);
        } catch {
          continue;
        }
        if (!visitedDirs.has(realDir)) {
          visitedDirs.add(realDir);
          queue.push({ dirPath: realDir, relPrefix: relativePath, depth: current.depth + 1 });
        }
      }
    }
    if (truncated) break;
  }

  matched.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    const depthDiff = a.entry.relativePath.split("/").length - b.entry.relativePath.split("/").length;
    if (query && depthDiff !== 0) return depthDiff;
    if (b.entry.updatedAt !== a.entry.updatedAt) return b.entry.updatedAt - a.entry.updatedAt;
    return a.entry.relativePath.localeCompare(b.entry.relativePath, "zh-CN", { sensitivity: "base" });
  });

  return {
    scope,
    rootKey: root.rootKey,
    rootLabel: root.label,
    rootPath: resolvedRoot,
    query,
    exists: true,
    truncated: truncated || matched.length > limit,
    entries: matched.slice(0, limit).map((item) => item.entry),
  };
}
