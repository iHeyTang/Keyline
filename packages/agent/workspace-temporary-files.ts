import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

export const MAX_WORKSPACE_TEMPORARY_FILE_BYTES = 256 * 1024;

interface VerifiedDirectory {
  requestedPath: string;
  path: string;
  identity: BigIntStats;
}

interface WorkspaceTemporaryFileLease {
  workspace: VerifiedDirectory;
  parent: VerifiedDirectory;
  directory: VerifiedDirectory;
  filename: string;
  path: string;
  identity: BigIntStats;
  /** An omitted digest identifies a reserved output that may be written in place. */
  digest?: string;
}

type CleanupResult =
  | { removed: true; directoryRemoved: boolean; reason?: string }
  | { removed: false; reason: string };

// A receipt grants cleanup only through the same live run grant that created it.
const ownedTemporaryFiles = new WeakMap<object, Map<string, WorkspaceTemporaryFileLease>>();
const bigintStats = { bigint: true } as const;
const RESERVED_PARENT_COMPONENTS = new Set([".git", ".ssh", ".aws", ".codex", ".agents"]);
// Use the filesystem's spelling, including for case aliases on macOS.
const canonicalizePath = realpathSync.native;

function sameIdentity(expected: BigIntStats, actual: BigIntStats): boolean {
  return expected.dev === actual.dev && expected.ino === actual.ino && expected.birthtimeNs === actual.birthtimeNs;
}

function verifyDirectory(requestedPath: string): VerifiedDirectory {
  const path = canonicalizePath(requestedPath);
  const identity = lstatSync(path, bigintStats);
  if (!identity.isDirectory()) throw new Error("临时文件的目标必须是工作区内的已有目录。");
  return { requestedPath, path, identity };
}

function isSameDirectory(directory: VerifiedDirectory): boolean {
  if (canonicalizePath(directory.requestedPath) !== directory.path) return false;
  const actual = lstatSync(directory.path, bigintStats);
  return actual.isDirectory() && actual.mode === directory.identity.mode
    && sameIdentity(directory.identity, actual);
}

function isInside(root: string, path: string): boolean {
  const offset = relative(root, path);
  return !isAbsolute(offset) && offset !== ".." && !offset.startsWith(`..${sep}`);
}

function resolveDeniedPaths(paths: readonly string[]): string[] {
  const denied = new Set<string>();
  for (const path of paths) {
    if (!path.trim()) continue;
    let ancestor = resolve(path);
    const missing: string[] = [];
    denied.add(ancestor);
    // Preserve a denial for a file that does not yet exist behind a symlinked
    // directory (for example a newly created file in a protected subtree).
    while (true) {
      try {
        denied.add(join(canonicalizePath(ancestor), ...missing));
        break;
      } catch {
        const parent = dirname(ancestor);
        if (parent === ancestor) break;
        missing.unshift(basename(ancestor));
        ancestor = parent;
      }
    }
  }
  return [...denied];
}

function isAllowedLocation(directory: VerifiedDirectory, path: string, denied: readonly string[]): boolean {
  return [directory.requestedPath, directory.path].every((value) => (
    !value.split(/[\\/]/).some((part) => RESERVED_PARENT_COMPONENTS.has(part.toLowerCase()))
    && denied.every((blocked) => !isInside(blocked, value) && !isInside(blocked, path))
  ));
}

function digest(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function sameFile(lease: WorkspaceTemporaryFileLease, actual: BigIntStats): boolean {
  const expected = lease.identity;
  if (!actual.isFile() || actual.nlink !== 1n || actual.mode !== expected.mode || !sameIdentity(expected, actual)) return false;
  if (lease.digest === undefined) return true;
  return actual.size === expected.size && actual.mtimeNs === expected.mtimeNs && actual.ctimeNs === expected.ctimeNs;
}

function isSameScope(lease: WorkspaceTemporaryFileLease): boolean {
  return isSameDirectory(lease.workspace) && isSameDirectory(lease.parent) && isSameDirectory(lease.directory);
}

function readOwnedBytes(fd: number, size: number): Buffer | undefined {
  const content = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const count = readSync(fd, content, offset, size - offset, offset);
    if (count === 0) return undefined;
    offset += count;
  }
  return content;
}

export function createWorkspaceTemporaryFile(owner: object, input: {
  workspace: string;
  directory?: string;
  filename: string;
  content?: string;
  deniedPaths?: readonly string[];
}): { id: string; path: string } {
  const { filename, content } = input;
  if (!owner || (typeof owner !== "object" && typeof owner !== "function")) throw new Error("当前运行没有临时文件授权。");
  if (typeof filename !== "string" || !filename || /^[.]{1,2}$/.test(filename)
    || /[<>:"/\\|?*\u0000-\u001F\u007F]/u.test(filename) || /[. ]$/.test(filename)
    || /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(filename)
    || Buffer.byteLength(filename, "utf8") > 240) {
    throw new Error("请提供一个有效的文件名，文件名中不能包含路径。");
  }
  if (content !== undefined && (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_WORKSPACE_TEMPORARY_FILE_BYTES)) {
    throw new Error("临时文件必须是大小不超过 256 KiB 的 UTF-8 文本。");
  }
  if (!isAbsolute(input.workspace)) throw new Error("临时文件需要已绑定的本地工作区。");
  const workspace = verifyDirectory(resolve(input.workspace));
  if (workspace.path === parse(workspace.path).root || workspace.path === canonicalizePath(homedir())) {
    throw new Error("临时文件需要具体的工作区，不能将系统根目录或用户主目录用作工作区。");
  }
  const parent = verifyDirectory(resolve(input.workspace, input.directory ?? "."));
  if (!isInside(workspace.path, parent.path)) throw new Error("临时文件只能创建在当前工作区内。");
  const denied = resolveDeniedPaths(input.deniedPaths ?? []);
  if (!isAllowedLocation(parent, parent.path, denied)) throw new Error("受保护目录不允许创建临时文件。");
  if (!isSameDirectory(workspace) || !isSameDirectory(parent)) throw new Error("工作区目录已变化，请重新确认。");

  const directoryPath = mkdtempSync(join(parent.path, "KeylineTemporary-"));
  const directory = verifyDirectory(directoryPath);
  const path = join(directoryPath, filename);
  let createdFile: BigIntStats | undefined;
  const contentBuffer = content === undefined ? undefined : Buffer.from(content, "utf8");
  try {
    if (directory.path !== directoryPath || !isSameDirectory(workspace) || !isSameDirectory(parent)
      || (process.platform !== "win32" && (directory.identity.mode & 0o077n) !== 0n)) {
      throw new Error("无法验证专用临时目录。");
    }
    if (!isAllowedLocation(directory, path, denied)) throw new Error("受保护路径不允许创建临时文件。");
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      createdFile = fstatSync(fd, bigintStats);
      if (contentBuffer) writeFileSync(fd, contentBuffer);
      createdFile = fstatSync(fd, bigintStats);
    } finally {
      closeSync(fd);
    }
    const lease: WorkspaceTemporaryFileLease = {
      workspace, parent, directory, filename, path, identity: createdFile,
      ...(contentBuffer ? { digest: digest(contentBuffer) } : {}),
    };
    if ((contentBuffer && createdFile.size !== BigInt(contentBuffer.byteLength))
      || !isSameScope(lease) || !sameFile(lease, lstatSync(path, bigintStats))) {
      throw new Error("临时文件创建时发生变化，无法记录清理凭据。");
    }
    const id = randomUUID();
    let leases = ownedTemporaryFiles.get(owner);
    if (!leases) {
      leases = new Map();
      ownedTemporaryFiles.set(owner, leases);
    }
    leases.set(id, lease);
    return { id, path };
  } catch (error) {
    // Roll back only a directory and file created by this failed call. Leave any
    // changed entries alone, including a directory that can no longer be verified.
    try {
      if (directory.path === directoryPath && isSameDirectory(workspace) && isSameDirectory(parent) && isSameDirectory(directory)) {
        if (createdFile) {
          const actual = lstatSync(path, bigintStats);
          if (actual.isFile() && actual.nlink === 1n && sameIdentity(createdFile, actual)
            && actual.ctimeNs === createdFile.ctimeNs) unlinkSync(path);
        }
        rmdirSync(directoryPath);
      }
    } catch { /* Neither an unverified entry nor a nonempty directory may be removed. */ }
    throw error;
  }
}

export function cleanupWorkspaceTemporaryFile(owner: object, id: string, options: { deniedPaths?: readonly string[] } = {}): CleanupResult {
  const leases = ownedTemporaryFiles.get(owner);
  const lease = leases?.get(id);
  if (!leases || !lease) return { removed: false, reason: "找不到本轮创建的临时文件凭据，或该凭据已经使用。" };
  const denied = resolveDeniedPaths(options.deniedPaths ?? []);
  if (!isAllowedLocation(lease.parent, lease.path, denied) || !isAllowedLocation(lease.directory, lease.path, denied)) {
    return { removed: false, reason: "临时文件位于受保护路径，已保留。" };
  }

  const unchanged = () => {
    if (!isSameScope(lease)) return false;
    const entries = readdirSync(lease.directory.path);
    return entries.length === 1 && entries[0] === lease.filename && sameFile(lease, lstatSync(lease.path, bigintStats));
  };
  const unsafe = { removed: false as const, reason: "文件或目录已变化，无法验证本轮创建的临时文件。请先检查保留的文件。" };
  try {
    if (!unchanged()) return unsafe;
    const fd = openSync(lease.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!sameFile(lease, fstatSync(fd, bigintStats))) return unsafe;
      if (lease.digest !== undefined) {
        const bytes = readOwnedBytes(fd, Number(lease.identity.size));
        if (!bytes || digest(bytes) !== lease.digest) return unsafe;
      }
      if (!unchanged() || !sameFile(lease, fstatSync(fd, bigintStats))) return unsafe;
      unlinkSync(lease.path);
      leases.delete(id);
    } finally {
      closeSync(fd);
    }
  } catch {
    if (leases.has(id)) return unsafe;
  }

  try {
    if (isSameScope(lease)) {
      rmdirSync(lease.directory.path);
      return { removed: true, directoryRemoved: true };
    }
  } catch { /* Nonempty or changed directories are preserved. */ }
  return { removed: true, directoryRemoved: false, reason: "文件已移除，目录未能安全清理，已保留。" };
}
