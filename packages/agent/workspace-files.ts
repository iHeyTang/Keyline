import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  WorkspaceFileChunk, WorkspaceFileEntry, WorkspaceFileSearchResult, WorkspaceFilesListing,
  WorkspaceFileScope, WorkspaceFileSortBy, WorkspaceFileSortDir, WorkspaceFileWriteResult,
  WorkspaceFsCreateResult, WorkspaceFsRenameResult, WorkspaceQuickPlace, WorkspaceResolvedTarget,
  WorkspaceRootInfo,
} from "./protocol.ts";
import { agentNamePinyinKeys } from "./agent-mention.ts";
import { inferMimeType } from "./workspace-isolation.ts";

export const MAX_WORKSPACE_LIST_ENTRIES = 400;
export const MAX_WORKSPACE_SEARCH_VISITED = 1200;
export const MAX_WORKSPACE_SEARCH_DEPTH = 5;
export const MAX_WORKSPACE_SEARCH_LIMIT = 50;
export const MAX_WORKSPACE_CHUNK_BYTES = 512 * 1024;
export const MAX_WORKSPACE_SLICE_END_BYTES = 16 * 1024 * 1024;
export const MAX_WORKSPACE_WRITE_BYTES = 4 * 1024 * 1024;
const MAX_WORKSPACE_PATH_SEGMENTS = 40;
const INVALID_WINDOWS_NAME_RE = /[<>:"|?*\x00-\x1f]/;
const RESERVED_WINDOWS_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

const IGNORED_OS_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
const DEFAULT_HIDDEN_NAMES = new Set(["node_modules", "__pycache__", ".venv"]);
const SEARCH_SKIP_DIR_NAMES = new Set([
  "node_modules", "__pycache__", ".venv", "target", "dist", "build",
  "coverage", ".next", ".nuxt", ".cache", ".worktrees", "vendor",
]);

function isHiddenEntryName(name: string): boolean {
  return name.startsWith(".") || DEFAULT_HIDDEN_NAMES.has(name);
}

function isInsideCanonicalRoot(resolvedRoot: string, targetPath: string): boolean {
  if (targetPath === resolvedRoot) return true;
  const prefix = resolvedRoot.endsWith(sep) ? resolvedRoot : resolvedRoot + sep;
  return targetPath.startsWith(prefix);
}

/**
 * Expands `~` and validates an arbitrary local directory path for the desktop file explorer.
 */
export function expandLocalDirPath(rawPath: string): string {
  const trimmed = (rawPath ?? "").trim();
  if (!trimmed) {
    throw new Error("请提供有效的本地目录路径。");
  }
  if (trimmed.includes("\0")) {
    throw new Error("目录路径包含非法字符。");
  }
  const home = homedir();
  let expanded = trimmed;
  if (trimmed === "~") {
    expanded = home;
  } else if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    expanded = join(home, trimmed.slice(2));
  }
  if (!isAbsolute(expanded)) {
    throw new Error("请输入完整的绝对路径（或以 ~ 开头）。");
  }
  if (!existsSync(expanded)) {
    throw new Error(`找不到目录：${trimmed}`);
  }
  let canonical: string;
  try {
    canonical = realpathSync(expanded);
  } catch {
    throw new Error(`无法访问目录：${trimmed}`);
  }
  let st;
  try {
    st = statSync(canonical);
  } catch {
    throw new Error(`无法读取目录信息：${trimmed}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`该路径不是目录：${trimmed}`);
  }
  return canonical;
}

export function computeParentDirectory(dirPath: string): string | null {
  if (!dirPath) return null;
  const parent = dirname(dirPath);
  if (!parent || parent === dirPath) return null;
  return parent;
}

export function listOsQuickPlaces(): {
  places: WorkspaceQuickPlace[];
  homeDir: string;
  platform: string;
} {
  const home = homedir();
  const places: WorkspaceQuickPlace[] = [];
  const seen = new Set<string>();
  const addPlace = (
    id: string,
    label: string,
    rawPath: string,
    kind: WorkspaceQuickPlace["kind"],
    requireExists = true,
  ) => {
    const exists = Boolean(rawPath) && existsSync(rawPath);
    if (requireExists && !exists) return;
    let canonical = rawPath;
    if (exists) {
      try {
        canonical = realpathSync(rawPath);
        if (!statSync(canonical).isDirectory()) return;
      } catch {
        return;
      }
    }
    if (seen.has(canonical)) return;
    seen.add(canonical);
    places.push({ id, label, path: canonical, kind, exists });
  };

  addPlace("home", "主目录", home, "home", false);
  addPlace("desktop", "桌面", join(home, "Desktop"), "desktop");
  addPlace("documents", "文稿", join(home, "Documents"), "documents");
  addPlace("downloads", "下载", join(home, "Downloads"), "downloads");

  if (process.platform === "win32") {
    for (let code = 67; code <= 90; code += 1) {
      const letter = String.fromCharCode(code);
      const drivePath = `${letter}:\\`;
      if (existsSync(drivePath)) {
        addPlace(`drive:${letter}`, `本地磁盘 (${letter}:)`, drivePath, "drive");
      }
    }
  } else {
    addPlace("root", "根目录 (/)", "/", "root");
  }

  return { places, homeDir: home, platform: process.platform };
}

/**
 * Safely resolve a relative path strictly inside `rootPath`.
 * Rejects absolute paths, null bytes, `..` traversal, overly deep paths,
 * and (unless `allowExternalSymlinks` is explicitly enabled for local desktop browsing)
 * symlinks that point outside the canonical workspace root.
 */
export function resolveSafeWorkspacePath(
  rootPath: string,
  rawRelativePath?: string,
  options?: { allowExternalSymlinks?: boolean },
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
  if (segments.length > MAX_WORKSPACE_PATH_SEGMENTS || segments.some((s) => s === "." || s === "..")) {
    throw new Error("路径包含不允许的目录跳转或层级过深。");
  }

  const candidate = resolve(resolvedRoot, ...segments);
  if (!isInsideCanonicalRoot(resolvedRoot, candidate)) {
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
  if (!options?.allowExternalSymlinks && !isInsideCanonicalRoot(resolvedRoot, canonicalTarget)) {
    throw new Error("安全校验失败：目标路径指向工作区目录外部。");
  }

  const rel = isInsideCanonicalRoot(resolvedRoot, canonicalTarget)
    ? relative(resolvedRoot, canonicalTarget).replaceAll("\\", "/")
    : segments.join("/");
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
  sortBy?: WorkspaceFileSortBy;
  sortDir?: WorkspaceFileSortDir;
  skipChildCount?: boolean;
  allowExternalSymlinks?: boolean;
}): WorkspaceFilesListing {
  const {
    scope,
    root,
    roots,
    subpath = "",
    showHidden = false,
    sortBy = "updated",
    sortDir,
    skipChildCount = false,
    allowExternalSymlinks = false,
  } = options;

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
      ...(scope === "local" ? { parentPath: computeParentDirectory(root.path), homeDir: homedir(), writable: false } : {}),
    };
  }

  const { resolvedRoot, targetPath, relativePath } = resolveSafeWorkspacePath(root.path, subpath, {
    allowExternalSymlinks,
  });
  const dirStat = statSync(targetPath);
  if (!dirStat.isDirectory()) {
    throw new Error("指定路径不是目录。");
  }

  let rawEntries;
  try {
    rawEntries = readdirSync(targetPath, { withFileTypes: true });
  } catch {
    throw new Error("无法读取该目录，请检查访问权限。");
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
        if (!allowExternalSymlinks && !isInsideCanonicalRoot(resolvedRoot, realTarget)) {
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
        ...(skipChildCount ? {} : { childCount: countVisibleWorkspaceEntries(fullPath) }),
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

  const nameCmp = (a: WorkspaceFileEntry, b: WorkspaceFileEntry) =>
    a.name.localeCompare(b.name, "zh-CN", { sensitivity: "base", numeric: true });
  const effectiveDir: WorkspaceFileSortDir = sortDir ?? (sortBy === "name" ? "asc" : "desc");
  const dirSign = effectiveDir === "asc" ? 1 : -1;

  if (sortBy === "name") {
    dirs.sort((a, b) => nameCmp(a, b) * dirSign);
    files.sort((a, b) => nameCmp(a, b) * dirSign);
  } else if (sortBy === "size") {
    dirs.sort(nameCmp);
    files.sort((a, b) => ((a.size - b.size) * dirSign) || nameCmp(a, b));
  } else {
    dirs.sort(nameCmp);
    files.sort((a, b) => ((a.updatedAt - b.updatedAt) * dirSign) || nameCmp(a, b));
  }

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
    ...(scope === "local"
      ? {
          parentPath: computeParentDirectory(targetPath),
          homeDir: homedir(),
          writable: true,
        }
      : {}),
  };
}

export function readWorkspaceFileSlice(
  rootPath: string,
  rawRelativePath: string,
  rawOffset = 0,
  rawLength = 256 * 1024,
  options?: { allowExternalSymlinks?: boolean },
): WorkspaceFileChunk {
  if (!rawRelativePath || !rawRelativePath.trim()) {
    throw new Error("请指定要读取的工作区文件。");
  }
  const { targetPath, relativePath } = resolveSafeWorkspacePath(rootPath, rawRelativePath, options);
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
  const mtimeMs = Math.round(stat.mtimeMs);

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
          mtimeMs,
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
    mtimeMs,
  };
}

function validateEntrySegment(segment: string): string {
  const trimmed = segment.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") {
    throw new Error("名称不能为空，且不能为 . 或 ..。");
  }
  if (trimmed.length > 255) {
    throw new Error("名称长度不能超过 255 个字符。");
  }
  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")) {
    throw new Error("名称不能包含路径分隔符或非法字符。");
  }
  if (process.platform === "win32") {
    if (INVALID_WINDOWS_NAME_RE.test(trimmed)) {
      throw new Error("名称包含 Windows 不允许的字符。");
    }
    if (trimmed.endsWith(".") || trimmed.endsWith(" ")) {
      throw new Error("名称不能以句点或空格结尾。");
    }
    if (RESERVED_WINDOWS_NAME_RE.test(trimmed)) {
      throw new Error("名称为 Windows 系统保留文件名，请更换名称。");
    }
  }
  return trimmed;
}

/**
 * Resolves a workspace entry lexically by canonicalizing only its parent directory,
 * without dereferencing the leaf entry itself. Used for symlink-safe rename and trash.
 */
export function resolveWorkspaceEntryLexical(
  rootPath: string,
  rawRelativePath: string,
  options?: { allowExternalSymlinks?: boolean },
): { resolvedRoot: string; parentPath: string; entryPath: string; relativePath: string; name: string } {
  const raw = (rawRelativePath ?? "").trim();
  if (!raw) {
    throw new Error("请指定有效的相对路径。");
  }
  if (raw.includes("\0") || isAbsolute(raw) || raw.startsWith("/") || raw.startsWith("\\") || /^[a-zA-Z]:/.test(raw)) {
    throw new Error("路径必须是工作区内的相对路径。");
  }
  const normalized = raw.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0 || segments.length > MAX_WORKSPACE_PATH_SEGMENTS || segments.some((s) => s === "." || s === "..")) {
    throw new Error("路径包含不允许的目录跳转或层级过深。");
  }
  const leafName = segments[segments.length - 1]!;
  const parentRel = segments.slice(0, -1).join("/");
  const { resolvedRoot, targetPath: parentPath, relativePath: resolvedParentRel } = resolveSafeWorkspacePath(
    rootPath,
    parentRel,
    options,
  );
  if (!statSync(parentPath).isDirectory()) {
    throw new Error("目标父路径不是目录。");
  }
  const entryPath = join(parentPath, leafName);
  if (!options?.allowExternalSymlinks && !isInsideCanonicalRoot(resolvedRoot, entryPath)) {
    throw new Error("目标路径超出了工作区目录范围。");
  }
  let lstat;
  try {
    lstat = lstatSync(entryPath);
  } catch {
    throw new Error("找不到该工作区文件或目录。");
  }
  if (!lstat.isSymbolicLink() && !options?.allowExternalSymlinks) {
    const canonicalEntry = realpathSync(entryPath);
    if (!isInsideCanonicalRoot(resolvedRoot, canonicalEntry)) {
      throw new Error("安全校验失败：目标路径指向工作区目录外部。");
    }
  }
  const relativePath = resolvedParentRel ? `${resolvedParentRel}/${leafName}` : leafName;
  return { resolvedRoot, parentPath, entryPath, relativePath, name: leafName };
}

export function writeWorkspaceFile(
  rootPath: string,
  rawRelativePath: string,
  content: string,
  options?: {
    expectedMtimeMs?: number;
    force?: boolean;
    allowExternalSymlinks?: boolean;
  },
): WorkspaceFileWriteResult {
  if (!rawRelativePath || !rawRelativePath.trim()) {
    throw new Error("请指定要保存的文件路径。");
  }
  if (typeof content !== "string") {
    throw new Error("文件内容必须是文本。");
  }
  const bytes = Buffer.from(content, "utf8");
  if (bytes.byteLength > MAX_WORKSPACE_WRITE_BYTES) {
    throw new Error("文件内容超出 4 MiB 在线保存限制。");
  }

  const { resolvedRoot, targetPath, relativePath } = resolveSafeWorkspacePath(rootPath, rawRelativePath, {
    allowExternalSymlinks: options?.allowExternalSymlinks,
  });
  const existingStat = statSync(targetPath);
  if (!existingStat.isFile()) {
    throw new Error("目标不是普通文件，无法写入。");
  }

  const currentMtimeMs = Math.round(existingStat.mtimeMs);
  if (
    !options?.force
    && typeof options?.expectedMtimeMs === "number"
    && Number.isFinite(options.expectedMtimeMs)
    && Math.abs(currentMtimeMs - Math.round(options.expectedMtimeMs)) > 5
  ) {
    return {
      ok: false,
      conflict: true,
      currentMtimeMs,
      size: existingStat.size,
    };
  }

  // Write via temp file in same directory for crash-safe atomic updates;
  // fall back to direct write if target is symlinked or cross-device.
  const rawCandidate = resolve(resolvedRoot, ...relativePath.split("/").filter(Boolean));
  let isSymlink = false;
  try {
    isSymlink = lstatSync(rawCandidate).isSymbolicLink();
  } catch {
    isSymlink = false;
  }

  if (isSymlink) {
    writeFileSync(targetPath, bytes);
  } else {
    const dir = dirname(targetPath);
    const tmpName = `.keyline-save-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`;
    const tmpPath = join(dir, tmpName);
    try {
      writeFileSync(tmpPath, bytes, { mode: existingStat.mode & 0o777 });
      renameSync(tmpPath, targetPath);
    } catch {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      writeFileSync(targetPath, bytes);
    }
  }

  const nextStat = statSync(targetPath);
  const nextMtimeMs = Math.round(nextStat.mtimeMs);
  return {
    ok: true,
    name: basename(targetPath),
    relativePath,
    size: nextStat.size,
    updatedAt: nextMtimeMs,
    mtimeMs: nextMtimeMs,
  };
}

export function createWorkspaceEntry(
  rootPath: string,
  options: {
    parentSubpath?: string;
    name: string;
    kind: "file" | "dir";
    content?: string;
    allowExternalSymlinks?: boolean;
  },
): WorkspaceFsCreateResult {
  const { resolvedRoot, targetPath: parentDir, relativePath: parentRel } = resolveSafeWorkspacePath(
    rootPath,
    options.parentSubpath ?? "",
    { allowExternalSymlinks: options.allowExternalSymlinks },
  );
  if (!statSync(parentDir).isDirectory()) {
    throw new Error("目标父路径不是目录。");
  }

  const rawName = (options.name ?? "").trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!rawName) {
    throw new Error("请输入文件或文件夹名称。");
  }
  const rawSegments = rawName.split("/").filter(Boolean);
  if (rawSegments.length === 0 || rawSegments.length > 16) {
    throw new Error("路径层级无效或过深。");
  }
  const cleanSegments = rawSegments.map(validateEntrySegment);
  const destPath = resolve(parentDir, ...cleanSegments);
  if (!isInsideCanonicalRoot(parentDir, destPath)) {
    throw new Error("目标路径超出了父目录范围。");
  }

  // Validate every existing ancestor segment BEFORE creating anything on disk so
  // an existing escaping symlink directory can never be traversed to write outside root.
  let probe = parentDir;
  for (let i = 0; i < cleanSegments.length - 1; i += 1) {
    probe = join(probe, cleanSegments[i]!);
    let probeLstat;
    try {
      probeLstat = lstatSync(probe);
    } catch {
      break;
    }
    let probeReal: string;
    try {
      probeReal = realpathSync(probe);
    } catch {
      throw new Error("无法解析目标父目录路径。");
    }
    if (!options.allowExternalSymlinks && !isInsideCanonicalRoot(resolvedRoot, probeReal)) {
      throw new Error("安全校验失败：父目录符号链接指向工作区外部。");
    }
    const probeStat = probeLstat.isSymbolicLink() ? statSync(probeReal) : probeLstat;
    if (!probeStat.isDirectory()) {
      throw new Error("目标路径中的父级已存在同名文件。");
    }
  }

  try {
    lstatSync(destPath);
    throw new Error("同名文件或文件夹已存在。");
  } catch (err) {
    if (err instanceof Error && err.message === "同名文件或文件夹已存在。") throw err;
  }

  if (options.kind === "dir") {
    mkdirSync(destPath, { recursive: true });
  } else {
    const content = options.content ?? "";
    const bytes = Buffer.from(content, "utf8");
    if (bytes.byteLength > MAX_WORKSPACE_WRITE_BYTES) {
      throw new Error("初始文件内容超出限制。");
    }
    const immediateParent = dirname(destPath);
    if (!existsSync(immediateParent)) {
      mkdirSync(immediateParent, { recursive: true });
    }
    writeFileSync(destPath, bytes, { flag: "wx" });
  }

  const createdStat = statSync(destPath);
  const relParts = parentRel ? [parentRel, ...cleanSegments] : cleanSegments;
  const entryRel = relParts.join("/");
  const entryName = cleanSegments[cleanSegments.length - 1]!;
  const isDir = createdStat.isDirectory();
  const canonicalDest = existsSync(destPath) ? realpathSync(destPath) : destPath;
  if (!options.allowExternalSymlinks && !isInsideCanonicalRoot(resolvedRoot, canonicalDest)) {
    throw new Error("安全校验失败：创建目标超出目录范围。");
  }

  return {
    path: canonicalDest,
    entry: {
      name: entryName,
      relativePath: entryRel,
      kind: isDir ? "dir" : "file",
      size: isDir ? 0 : createdStat.size,
      updatedAt: Math.round(createdStat.mtimeMs),
      mimeType: isDir ? "inode/directory" : inferMimeType(entryName),
      ...(isDir ? { childCount: 0 } : {}),
    },
  };
}

export function renameWorkspaceEntry(
  rootPath: string,
  rawRelativePath: string,
  rawNewName: string,
  options?: { allowExternalSymlinks?: boolean },
): WorkspaceFsRenameResult {
  if (!rawRelativePath || !rawRelativePath.trim()) {
    throw new Error("不能重命名根目录本身。");
  }
  const { parentPath, entryPath: sourceEntryPath, relativePath, name: oldName } = resolveWorkspaceEntryLexical(
    rootPath,
    rawRelativePath,
    { allowExternalSymlinks: options?.allowExternalSymlinks },
  );
  if (!relativePath) {
    throw new Error("不能重命名根目录本身。");
  }
  const newName = validateEntrySegment(rawNewName);
  const srcLstat = lstatSync(sourceEntryPath);
  const statForEntry = (entryFilePath: string) => {
    try {
      return statSync(entryFilePath);
    } catch {
      return lstatSync(entryFilePath);
    }
  };
  if (newName === oldName) {
    const st = statForEntry(sourceEntryPath);
    const isDir = st.isDirectory();
    return {
      oldRelativePath: relativePath,
      newRelativePath: relativePath,
      path: sourceEntryPath,
      entry: {
        name: oldName,
        relativePath,
        kind: isDir ? "dir" : "file",
        size: isDir ? 0 : st.size,
        updatedAt: Math.round(st.mtimeMs),
        mimeType: isDir ? "inode/directory" : inferMimeType(oldName),
      },
    };
  }

  const destPath = join(parentPath, newName);
  const caseOnlyRename = oldName.toLowerCase() === newName.toLowerCase();

  let dstLstat;
  try {
    dstLstat = lstatSync(destPath);
  } catch {
    dstLstat = null;
  }
  if (dstLstat) {
    const sameInode = caseOnlyRename
      && dstLstat.dev === srcLstat.dev
      && dstLstat.ino === srcLstat.ino
      && srcLstat.ino !== 0;
    if (!sameInode) {
      throw new Error("目标名称已存在。");
    }
  }

  renameSync(sourceEntryPath, destPath);
  const nextStat = statForEntry(destPath);
  const isDir = nextStat.isDirectory();
  const oldParts = relativePath.split("/").filter(Boolean);
  const nextParts = [...oldParts.slice(0, -1), newName];
  const newRelativePath = nextParts.join("/");

  return {
    oldRelativePath: relativePath,
    newRelativePath,
    path: destPath,
    entry: {
      name: newName,
      relativePath: newRelativePath,
      kind: isDir ? "dir" : "file",
      size: isDir ? 0 : nextStat.size,
      updatedAt: Math.round(nextStat.mtimeMs),
      mimeType: isDir ? "inode/directory" : inferMimeType(newName),
    },
  };
}

export function resolveWorkspaceTargetInfo(
  root: WorkspaceRootInfo,
  rawRelativePath?: string,
  options?: { allowExternalSymlinks?: boolean; noFollowLeaf?: boolean },
): WorkspaceResolvedTarget {
  if (options?.noFollowLeaf && rawRelativePath?.trim()) {
    const { resolvedRoot, entryPath, relativePath, name } = resolveWorkspaceEntryLexical(
      root.path,
      rawRelativePath,
      { allowExternalSymlinks: options.allowExternalSymlinks },
    );
    const lstat = lstatSync(entryPath);
    const isDir = lstat.isDirectory();
    return {
      path: entryPath,
      rootPath: resolvedRoot,
      rootKey: root.rootKey,
      relativePath,
      name,
      isDir,
      size: isDir || lstat.isSymbolicLink() ? 0 : lstat.size,
      mimeType: isDir ? "inode/directory" : inferMimeType(name),
    };
  }
  const { resolvedRoot, targetPath, relativePath } = resolveSafeWorkspacePath(root.path, rawRelativePath, options);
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
  allowExternalSymlinks?: boolean;
}): WorkspaceFileSearchResult {
  const { scope, root, allowExternalSymlinks = false } = options;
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
          if (!allowExternalSymlinks && !isInsideCanonicalRoot(resolvedRoot, canonicalPath)) {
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
