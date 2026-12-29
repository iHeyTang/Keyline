import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import type { AgentMcpServerConfig, Artifact, SkillAvailabilityResult, WorkspacePolicy } from "./protocol.ts";
import type {
  AggregatedWorkspacePrepareResult,
  AggregatedWorkspaceResolveResult,
  ExecutionBackendProvider,
  WorkspaceHookPrepareInput,
  WorkspaceHookResolveInput,
  WorkspaceHookTeardownInput,
  WorkspaceStatusBadge,
} from "./plugins/types.ts";
import type { RuntimeMcpEndpoint } from "./runtime-adapter.ts";
import { formatSkillAsMarkdown, renderSkillTemplateVars, scanSkillPackageDirectory, type AgentSkill } from "./skills.ts";

const MIME_BY_EXT: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".json": "application/json",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".html": "text/html",
  ".htm": "text/html",
  ".xml": "application/xml",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".toml": "text/plain",
  ".css": "text/css",
  ".scss": "text/plain",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".jsx": "text/javascript",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".py": "text/x-python",
  ".rs": "text/x-rust",
  ".go": "text/x-go",
  ".java": "text/x-java",
  ".c": "text/x-c",
  ".h": "text/x-c",
  ".cpp": "text/x-c++",
  ".hpp": "text/x-c++",
  ".sql": "text/x-sql",
  ".sh": "text/x-shellscript",
  ".zsh": "text/x-shellscript",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".tgz": "application/gzip",
  ".gz": "application/gzip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".dotx": "application/vnd.openxmlformats-officedocument.wordprocessingml.template",
  ".docm": "application/vnd.ms-word.document.macroenabled.12",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".rtf": "application/rtf",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xlsm": "application/vnd.ms-excel.sheet.macroenabled.12",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ppsx": "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".pages": "application/vnd.apple.pages",
  ".numbers": "application/vnd.apple.numbers",
  ".key": "application/vnd.apple.keynote",
  ".epub": "application/epub+zip",
  ".eml": "message/rfc822",
  ".ics": "text/calendar",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".jsonl": "application/x-ndjson",
  ".ndjson": "application/x-ndjson",
  ".jsonc": "application/json",
  ".vue": "text/plain",
  ".svelte": "text/plain",
  ".proto": "text/plain",
  ".graphql": "text/plain",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/opus",
  ".flac": "audio/flac",
  ".srt": "text/plain",
  ".vtt": "text/vtt",
  ".ass": "text/plain",
  ".diff": "text/x-diff",
  ".patch": "text/x-diff",
  ".cer": "application/pkix-cert",
  ".crt": "application/x-x509-ca-cert",
  ".der": "application/x-x509-ca-cert",
  ".csr": "application/pkcs10",
  ".certsigningrequest": "application/pkcs10",
  ".pem": "application/x-pem-file",
};

export function inferMimeType(filename: string): string {
  return MIME_BY_EXT[extname(filename).toLowerCase()] ?? "application/octet-stream";
}

export interface PreparedWorkspace {
  taskDir: string;
  cwd: string;
  inputsDir: string;
  outputsDir: string;
  /** Session-stable writable parent directory covering per-run inputs/outputs without mutating writableRoots per turn. */
  stableWritableDir?: string;
  sharedDir?: string;
  mcpConfigPath: string;
  usedWorktree: boolean;
  /** Base commit SHA recorded when a fresh detached worktree was created. */
  worktreeBaseHead?: string;
  /** True when an existing task-scoped worktree or isolated scratch directory was reused across turns/restarts. */
  reusedExistingWorktree?: boolean;
  /** True when running inside a user-bound or plugin-resolved persistent workspace that core must never auto-delete on turn completion. */
  persistentWorkspace?: boolean;
  /** Optional generic key-value context variables contributed by Workspace Resolve SPI plugins. */
  pluginContext?: Record<string, string | number | boolean>;
  isolationWarning?: string;
  /** Environment variables contributed by Workspace Hook / ExecutionBackend plugins (e.g. PORT, API_PORT). */
  env?: Record<string, string>;
  /** Extra writable paths requested by Workspace Hook plugins. */
  extraWritableDirs?: string[];
  /** Concise prompt guidance lines injected into the Agent brief (e.g. allocated ports / remote context). */
  promptNotes?: string[];
  /** Live status badges contributed by Workspace Hook / ExecutionBackend plugins. */
  statusBadges?: WorkspaceStatusBadge[];
  /** Arbitrary per-plugin metadata persisted for teardown & UI context. */
  pluginMetadata?: Record<string, unknown>;
  /** Active ExecutionBackend identifier (`"local"` or `"ext:<slug>:<id>"`). */
  backendId?: string;
  /** Handle returned by the active ExecutionBackend for process/fs/diff/PTY operations. */
  backendHandleId?: string;
  /** Remote/container path when executed via a non-local ExecutionBackend. */
  remoteCwd?: string;
  cleanup(): Promise<void>;
}

function buildSafeSessionIoKey(sessionExchangeKey: string): string {
  const clean = sessionExchangeKey
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  const digest = createHash("sha256").update(sessionExchangeKey.trim()).digest("hex").slice(0, 12);
  return clean ? `${clean}-${digest}` : `session-${digest}`;
}

export function ensureMatterSharedDir(dataDir: string, rootTaskId: string): string {
  const safeId = rootTaskId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
  if (!safeId) throw new Error("无效的顶层事项标识。");
  const dir = join(dataDir, "matters", safeId, "shared");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return realpathSync(dir);
}

export interface MaterializedArtifactResult {
  path: string;
  relativePath: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
}

/**
 * Safely write raw binary bytes of an authorized artifact into a workspace root
 * (cwd / inputsDir / sharedDir), rejecting absolute paths, path traversal, and symlinks.
 */
function sha256FileStreaming(filePath: string): string {
  const hash = createHash("sha256");
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

export function materializeArtifactToDir(
  rootDir: string,
  artifact: Pick<Artifact, "name" | "mimeType">,
  content: Buffer | { sourcePath: string },
  destRelativePath?: string,
): MaterializedArtifactResult {
  if (!existsSync(rootDir)) {
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  }
  const resolvedRoot = realpathSync(rootDir);
  const rawRel = (destRelativePath && destRelativePath.trim())
    ? destRelativePath.trim().replaceAll("\\", "/")
    : artifact.name.replace(/[\\/:\u0000-\u001F\u007F]/g, "_").slice(0, 140) || "artifact.bin";

  if (isAbsolute(rawRel) || rawRel.startsWith("/") || rawRel.includes("\0")) {
    throw new Error("落盘目标路径必须是工作区内的相对路径。");
  }
  const segments = rawRel.split("/").filter(Boolean);
  if (segments.length === 0 || segments.length > 8 || segments.some((s) => s === "." || s === "..")) {
    throw new Error("落盘目标路径不能包含上级目录跳转（..）或超过 8 层深度。");
  }

  const targetPath = resolve(resolvedRoot, ...segments);
  if (targetPath !== resolvedRoot && !targetPath.startsWith(resolvedRoot + sep)) {
    throw new Error("落盘目标路径越出了允许的工作目录范围。");
  }

  // Ensure no ancestor or existing target inside root is a symlink
  let cursor = resolvedRoot;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = join(cursor, segments[i]!);
    if (existsSync(cursor)) {
      if (lstatSync(cursor).isSymbolicLink()) {
        throw new Error(`安全校验失败：路径中存在符号链接（${segments[i]}）。`);
      }
    }
  }

  mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
  let size: number;
  let sha256: string;
  if (Buffer.isBuffer(content)) {
    writeFileSync(targetPath, content, { mode: 0o600 });
    size = content.length;
    sha256 = createHash("sha256").update(content).digest("hex");
  } else {
    copyFileSync(content.sourcePath, targetPath);
    try { chmodSync(targetPath, 0o600); } catch { /* ignore */ }
    size = statSync(targetPath).size;
    sha256 = sha256FileStreaming(targetPath);
  }
  return {
    path: targetPath,
    relativePath: relative(resolvedRoot, targetPath).replaceAll("\\", "/"),
    name: artifact.name,
    mimeType: artifact.mimeType,
    size,
    sha256,
  };
}

export interface SharedFileEntry {
  relativePath: string;
  size: number;
  mimeType: string;
  updatedAt: number;
}

export function listSharedWorkspaceFiles(sharedDir: string, maxFiles = 100): SharedFileEntry[] {
  if (!existsSync(sharedDir)) return [];
  const root = realpathSync(sharedDir);
  const results: SharedFileEntry[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || results.length >= maxFiles) return;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (results.length >= maxFiles) break;
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(full, depth + 1);
      } else if (stat.isFile()) {
        results.push({
          relativePath: relative(root, full).replaceAll("\\", "/"),
          size: stat.size,
          mimeType: inferMimeType(entry.name),
          updatedAt: Math.round(stat.mtimeMs),
        });
      }
    }
  };
  walk(root, 0);
  return results;
}

async function isGitRepository(dir: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8",
      timeout: 3_000,
    });
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

const KEYLINE_SKILL_MARKER = ".keyline-managed";
const KEYLINE_SKILL_OWNER_PREFIX = "managed-by:";
const DEFAULT_SKILL_OWNER_ID = "dev.keyline.launcher";
export const RUNTIME_SKILLS_DIR_NAME = "runtime-skills";

export function resolveAgentRuntimeSkillsDir(dataDir: string, agentId: string): string {
  const safeAgent = agentId.trim().replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96) || "default";
  return join(dataDir, RUNTIME_SKILLS_DIR_NAME, safeAgent);
}

function makeTreeWritable(targetPath: string): void {
  let stat;
  try {
    stat = lstatSync(targetPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    try { chmodSync(targetPath, 0o700); } catch { /* ignore */ }
    let entries;
    try {
      entries = readdirSync(targetPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      makeTreeWritable(join(targetPath, entry.name));
    }
    return;
  }
  try { chmodSync(targetPath, 0o600); } catch { /* ignore */ }
}

/**
 * Materialize an agent's effective Keyline skills directly into a Keyline-managed
 * read-only directory (`<dataDir>/runtime-skills/<safeAgentId>/<skill-id>/`) so
 * external runtimes can read `SKILL.md` / `references/` and execute `scripts/`
 * via `--add-dir` or direct read without ever polluting user Git repositories.
 */
export function syncAgentRuntimeSkills(
  skillsRootDir: string,
  skills: readonly Pick<AgentSkill, "id" | "name" | "description" | "instructions" | "packageDir" | "availability">[],
  options?: { templateVars?: Record<string, string>; readOnly?: boolean },
): SyncedWorkspaceSkill[] {
  if (!skillsRootDir) return [];
  const readOnly = options?.readOnly !== false;
  const templateVars = options?.templateVars;
  const wantedIds = new Set(
    skills.map((s) => s.id.replace(/[^a-z0-9-]/gi, "").slice(0, 64)).filter(Boolean),
  );

  if (existsSync(skillsRootDir)) {
    try {
      for (const entry of readdirSync(skillsRootDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || wantedIds.has(entry.name)) continue;
        const staleDir = join(skillsRootDir, entry.name);
        makeTreeWritable(staleDir);
        rmSync(staleDir, { recursive: true, force: true });
      }
    } catch { /* non-fatal cleanup */ }
  }

  if (skills.length === 0) return [];
  mkdirSync(skillsRootDir, { recursive: true, mode: 0o700 });

  const synced: SyncedWorkspaceSkill[] = [];
  for (const skill of skills) {
    const safeId = skill.id.replace(/[^a-z0-9-]/gi, "").slice(0, 64);
    if (!safeId) continue;
    const skillDir = join(skillsRootDir, safeId);
    if (existsSync(skillDir)) {
      makeTreeWritable(skillDir);
      rmSync(skillDir, { recursive: true, force: true });
    }
    mkdirSync(skillDir, { recursive: true, mode: 0o700 });
    const skillFile = join(skillDir, "SKILL.md");
    const supportingFiles: string[] = [];

    let mirroredFromPackage = false;
    const renderedInstructions = renderSkillTemplateVars(skill.instructions, templateVars);
    if (skill.packageDir && existsSync(skill.packageDir)) {
      try {
        const scanned = scanSkillPackageDirectory(skill.packageDir);
        const targetReal = realpathSync(skillDir);
        if (scanned.canonicalRoot !== targetReal) {
          for (const file of scanned.files) {
            const srcFile = join(scanned.canonicalRoot, file.relativePath);
            const destRel = file.kind === "skill_doc" ? "SKILL.md" : file.relativePath;
            const destFile = join(skillDir, destRel);
            mkdirSync(dirname(destFile), { recursive: true, mode: 0o700 });
            const lowerExt = extname(destRel).toLowerCase();
            if (templateVars && (lowerExt === ".md" || lowerExt === ".markdown" || lowerExt === ".txt")) {
              const rawText = readFileSync(srcFile, "utf8");
              writeFileSync(destFile, renderSkillTemplateVars(rawText, templateVars), { encoding: "utf8", mode: 0o600 });
            } else {
              copyFileSync(srcFile, destFile);
            }
            const mode = readOnly
              ? (file.executable ? 0o555 : 0o444)
              : (file.executable ? 0o700 : 0o600);
            try { chmodSync(destFile, mode); } catch { /* ignore on filesystems without chmod */ }
            if (file.kind !== "skill_doc") {
              supportingFiles.push(file.relativePath);
            }
          }
          mirroredFromPackage = existsSync(skillFile);
        }
      } catch {
        mirroredFromPackage = false;
      }
    }

    if (!mirroredFromPackage) {
      writeFileSync(
        skillFile,
        formatSkillAsMarkdown({ ...skill, instructions: renderedInstructions }),
        { encoding: "utf8", mode: 0o600 },
      );
      if (readOnly) {
        try { chmodSync(skillFile, 0o444); } catch { /* ignore */ }
      }
    }

    synced.push({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      dirPath: skillDir,
      path: skillFile,
      instructions: renderedInstructions,
      supportingFiles,
      ...(skill.availability ? { availability: skill.availability } : {}),
    });
  }
  return synced;
}

/**
 * Clean up legacy Keyline-managed `.agents/skills/<id>/` folders previously synced into
 * a user workspace by older Keyline versions, strictly preserving any user-authored skills
 * or sibling Keyline instance directories.
 */
export function cleanupLegacyManagedWorkspaceSkills(
  workspaceDir: string,
  options?: { ownerId?: string },
): void {
  if (!workspaceDir || !existsSync(workspaceDir)) return;
  const skillsRoot = join(workspaceDir, ".agents", "skills");
  if (!existsSync(skillsRoot)) return;
  const ownerId = resolveSkillOwnerId(options?.ownerId);
  try {
    for (const entry of readdirSync(skillsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidateDir = join(skillsRoot, entry.name);
      const marker = readManagedSkillMarker(candidateDir);
      if (marker.managed && !isForeignManagedSkill(marker, ownerId)) {
        makeTreeWritable(candidateDir);
        rmSync(candidateDir, { recursive: true, force: true });
      }
    }
    if (readdirSync(skillsRoot).length === 0) {
      rmSync(skillsRoot, { recursive: true, force: true });
      const dotAgentsDir = join(workspaceDir, ".agents");
      if (existsSync(dotAgentsDir) && readdirSync(dotAgentsDir).length === 0) {
        rmSync(dotAgentsDir, { recursive: true, force: true });
      }
    }
  } catch { /* non-fatal cleanup */ }
}

export interface SyncedWorkspaceSkill {
  id: string;
  name: string;
  description: string;
  dirPath: string;
  path: string;
  instructions: string;
  supportingFiles: string[];
  availability?: SkillAvailabilityResult;
}

export interface SyncAgentSkillsOptions {
  /** Instance identifier (e.g. `dev.keyline.launcher` vs `dev.keyline.launcher.dev`) owning these managed skill directories. */
  ownerId?: string;
  /** Runtime template variables (e.g. `micro_tool_sources_dir`) interpolated into mirrored markdown docs. */
  templateVars?: Record<string, string>;
}

function resolveSkillOwnerId(explicitOwner?: string): string {
  const candidate = explicitOwner?.trim() || process.env.KEYLINE_INSTANCE_ID?.trim();
  return candidate && candidate.length > 0 ? candidate : DEFAULT_SKILL_OWNER_ID;
}

function readManagedSkillMarker(skillDir: string): { managed: boolean; owner: string | null } {
  const markerPath = join(skillDir, KEYLINE_SKILL_MARKER);
  if (!existsSync(markerPath)) {
    return { managed: false, owner: null };
  }
  try {
    const raw = readFileSync(markerPath, "utf8").trim();
    if (raw.startsWith(KEYLINE_SKILL_OWNER_PREFIX)) {
      const owner = raw.slice(KEYLINE_SKILL_OWNER_PREFIX.length).trim();
      return { managed: true, owner: owner || null };
    }
    return { managed: true, owner: null };
  } catch {
    return { managed: true, owner: null };
  }
}

function isForeignManagedSkill(marker: { managed: boolean; owner: string | null }, currentOwner: string): boolean {
  return marker.managed && marker.owner !== null && marker.owner !== currentOwner;
}

/**
 * Materialize an agent's bound Keyline skills into `<workspaceDir>/.agents/skills/<id>/`
 * (including `SKILL.md` AND all bundled `scripts/`, `references/`, `assets/`, `examples/`, etc.)
 * so every local CLI (Codex, Claude Code, Gemini CLI, Antigravity, DeepSeek Harness) can discover
 * and run them natively. Only directories carrying `.keyline-managed` owned by this Keyline
 * instance (or legacy untagged markers) are updated or pruned, preventing Release and Dev
 * instances from clobbering or deleting each other's synced skills in a shared repository.
 */
export function syncAgentSkillsToWorkspace(
  workspaceDir: string,
  skills: readonly (Pick<AgentSkill, "id" | "name" | "description" | "instructions" | "packageDir"> & {
    availability?: SkillAvailabilityResult;
  })[],
  options?: SyncAgentSkillsOptions,
): SyncedWorkspaceSkill[] {
  if (!workspaceDir || !existsSync(workspaceDir)) return [];
  const ownerId = resolveSkillOwnerId(options?.ownerId);
  const skillsRoot = join(workspaceDir, ".agents", "skills");
  const wantedIds = new Set(skills.map((s) => s.id));

  if (existsSync(skillsRoot)) {
    try {
      for (const entry of readdirSync(skillsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || wantedIds.has(entry.name)) continue;
        const candidateDir = join(skillsRoot, entry.name);
        const marker = readManagedSkillMarker(candidateDir);
        if (marker.managed && !isForeignManagedSkill(marker, ownerId)) {
          rmSync(candidateDir, { recursive: true, force: true });
        }
      }
    } catch { /* non-fatal cleanup */ }
  }

  if (skills.length === 0) return [];
  mkdirSync(skillsRoot, { recursive: true, mode: 0o700 });
  const synced: SyncedWorkspaceSkill[] = [];
  for (const skill of skills) {
    const safeId = skill.id.replace(/[^a-z0-9-]/gi, "").slice(0, 64);
    if (!safeId) continue;
    const skillDir = join(skillsRoot, safeId);
    const existingMarker = existsSync(skillDir) ? readManagedSkillMarker(skillDir) : { managed: false, owner: null };
    if (existsSync(skillDir) && (!existingMarker.managed || isForeignManagedSkill(existingMarker, ownerId))) {
      // Preserve user-authored local skill folders and skills managed by a sibling Keyline instance without clobbering.
      const existingFile = join(skillDir, "SKILL.md");
      let existingSupporting: string[] = [];
      try {
        existingSupporting = scanSkillPackageDirectory(skillDir).files
          .filter((f) => f.kind !== "skill_doc")
          .map((f) => f.relativePath);
      } catch { /* ignore */ }
      synced.push({
        id: skill.id,
        name: skill.name,
        description: skill.description,
        dirPath: skillDir,
        path: existsSync(existingFile) ? existingFile : skillDir,
        instructions: skill.instructions,
        supportingFiles: existingSupporting,
        ...(skill.availability ? { availability: skill.availability } : {}),
      });
      continue;
    }

    // Clear previously managed directory cleanly so removed scripts/assets never linger as stale ghosts.
    if (existsSync(skillDir)) {
      rmSync(skillDir, { recursive: true, force: true });
    }
    mkdirSync(skillDir, { recursive: true, mode: 0o700 });
    const skillFile = join(skillDir, "SKILL.md");
    const supportingFiles: string[] = [];

    let mirroredFromPackage = false;
    const templateVars = options?.templateVars;
    const renderedInstructions = renderSkillTemplateVars(skill.instructions, templateVars);
    if (skill.packageDir && existsSync(skill.packageDir)) {
      try {
        const scanned = scanSkillPackageDirectory(skill.packageDir);
        const targetReal = realpathSync(skillDir);
        if (scanned.canonicalRoot !== targetReal) {
          for (const file of scanned.files) {
            const srcFile = join(scanned.canonicalRoot, file.relativePath);
            const destRel = file.kind === "skill_doc" ? "SKILL.md" : file.relativePath;
            const destFile = join(skillDir, destRel);
            mkdirSync(dirname(destFile), { recursive: true, mode: 0o700 });
            const lowerExt = extname(destRel).toLowerCase();
            if (templateVars && (lowerExt === ".md" || lowerExt === ".markdown" || lowerExt === ".txt")) {
              const rawText = readFileSync(srcFile, "utf8");
              writeFileSync(destFile, renderSkillTemplateVars(rawText, templateVars), { encoding: "utf8", mode: 0o600 });
            } else {
              copyFileSync(srcFile, destFile);
            }
            try {
              chmodSync(destFile, file.executable ? 0o700 : 0o600);
            } catch { /* ignore on filesystems without chmod */ }
            if (file.kind !== "skill_doc") {
              supportingFiles.push(file.relativePath);
            }
          }
          mirroredFromPackage = existsSync(skillFile);
        }
      } catch {
        mirroredFromPackage = false;
      }
    }

    if (!mirroredFromPackage) {
      writeFileSync(
        skillFile,
        formatSkillAsMarkdown({ ...skill, instructions: renderedInstructions }),
        { encoding: "utf8", mode: 0o600 },
      );
    }
    writeFileSync(join(skillDir, KEYLINE_SKILL_MARKER), `${KEYLINE_SKILL_OWNER_PREFIX}${ownerId}\n`, { encoding: "utf8", mode: 0o600 });
    synced.push({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      dirPath: skillDir,
      path: skillFile,
      instructions: renderedInstructions,
      supportingFiles,
      ...(skill.availability ? { availability: skill.availability } : {}),
    });
  }
  return synced;
}

export function writeWorkspaceMcpConfig(
  mcpConfigPath: string,
  mcpEndpoint: Pick<RuntimeMcpEndpoint, "url" | "token" | "stdioBridgeCommand" | "stdioBridgeArgs" | "toolTimeoutSeconds">,
  extraServers: readonly AgentMcpServerConfig[] = [],
) {
  const timeoutMs = String(((mcpEndpoint.toolTimeoutSeconds ?? 900) + 60) * 1000);
  const mcpServers: Record<string, Record<string, unknown>> = {
    keyline: {
      command: mcpEndpoint.stdioBridgeCommand,
      args: mcpEndpoint.stdioBridgeArgs,
      env: {
        KEYLINE_MCP_URL: mcpEndpoint.url,
        KEYLINE_MCP_TOKEN: mcpEndpoint.token,
        KEYLINE_MCP_TIMEOUT_MS: timeoutMs,
      },
    },
  };
  for (const server of extraServers) {
    if (server.enabled === false || !server.id || server.id === "keyline") continue;
    if (server.transport === "http" && server.url) {
      mcpServers[server.id] = {
        type: "http",
        url: server.url,
        ...(server.headers && Object.keys(server.headers).length > 0 ? { headers: server.headers } : {}),
      };
    } else if (server.transport === "stdio" && server.command) {
      mcpServers[server.id] = {
        command: server.command,
        args: server.args ?? [],
        ...(server.env && Object.keys(server.env).length > 0 ? { env: server.env } : {}),
      };
    }
  }
  const config = { mcpServers };
  mkdirSync(dirname(mcpConfigPath), { recursive: true, mode: 0o700 });
  writeFileSync(mcpConfigPath, JSON.stringify(config, null, 2), { encoding: "utf8", mode: 0o600 });
}

export async function prepareExecutionWorkspace(options: {
  /** Keyline internal runtime state root (holds runs/<runId>/brief.md, mcp.json, inputs, outputs, worktrees). */
  stateDir?: string;
  /** Clean agent-operable workspace root (holds matters/<id>/shared and isolated scratch dirs). */
  workspaceDir?: string;
  /** Legacy single-root fallback when stateDir / workspaceDir are not provided separately. */
  dataDir?: string;
  runId: string;
  /** Stable session/matter key used to host per-run inputs/outputs under a stable writable root. */
  sessionExchangeKey?: string;
  /** Stable task/matter key used to reuse an existing isolated git worktree / scratch directory across restarts and retries. */
  worktreeKey?: string;
  policy: WorkspacePolicy;
  baseCwd?: string;
  /** Optional explicit workspace directory bound by the user or a plugin on this Matter (separate from project default `baseCwd`). */
  boundWorkspacePath?: string;
  taskId?: string;
  rootTaskId?: string;
  projectId?: string;
  projectName?: string;
  channelId?: string;
  briefMarkdown: string;
  attachments: { artifact: Artifact; sourcePath?: string; readBytes?: () => Buffer }[];
  mcpEndpoint?: Pick<RuntimeMcpEndpoint, "url" | "token" | "stdioBridgeCommand" | "stdioBridgeArgs" | "toolTimeoutSeconds">;
  /** Optional ExecutionBackend SPI provider (defaults to local execution when omitted or `"local"`). */
  executionBackend?: ExecutionBackendProvider;
  /** Optional per-project / per-partner backend config passed to `executionBackend.prepareWorkspace`. */
  executionBackendConfig?: Record<string, unknown>;
  /** Optional plugin workspace lifecycle hooks (`onResolve` / `onPrepare` / `onTeardown`). */
  runResolveHooks?: (input: WorkspaceHookResolveInput) => Promise<AggregatedWorkspaceResolveResult>;
  runPrepareHooks?: (input: WorkspaceHookPrepareInput) => Promise<AggregatedWorkspacePrepareResult>;
  runTeardownHooks?: (input: WorkspaceHookTeardownInput) => Promise<void>;
}): Promise<PreparedWorkspace> {
  const effectiveStateDir = options.stateDir ?? options.dataDir;
  const effectiveWorkspaceDir = options.workspaceDir ?? options.dataDir;
  if (!effectiveStateDir || !effectiveWorkspaceDir) {
    throw new Error("必须提供有效的状态目录或工作空间目录。");
  }

  const taskDir = join(effectiveStateDir, "runs", options.runId);
  let stableWritableDir: string | undefined;
  let inputsDir = join(taskDir, "inputs");
  let outputsDir = join(taskDir, "outputs");
  if (options.sessionExchangeKey?.trim()) {
    stableWritableDir = join(effectiveStateDir, "session-io", buildSafeSessionIoKey(options.sessionExchangeKey));
    mkdirSync(stableWritableDir, { recursive: true, mode: 0o700 });
    const runExchangeDir = join(stableWritableDir, options.runId);
    inputsDir = join(runExchangeDir, "inputs");
    outputsDir = join(runExchangeDir, "outputs");
  }
  const sharedDir = options.rootTaskId ? ensureMatterSharedDir(effectiveWorkspaceDir, options.rootTaskId) : undefined;
  const mcpConfigPath = join(taskDir, "mcp.json");

  mkdirSync(taskDir, { recursive: true, mode: 0o700 });
  mkdirSync(inputsDir, { recursive: true, mode: 0o700 });
  mkdirSync(outputsDir, { recursive: true, mode: 0o700 });

  for (const { artifact, sourcePath, readBytes } of options.attachments) {
    const safeName = artifact.name.replace(/[\\/:\u0000-\u001F\u007F]/g, "_").slice(0, 120) || artifact.id;
    const dest = join(inputsDir, `${artifact.id.slice(0, 8)}-${safeName}`);
    if (sourcePath) {
      copyFileSync(sourcePath, dest);
      try { chmodSync(dest, 0o600); } catch { /* ignore */ }
    } else if (readBytes) {
      writeFileSync(dest, readBytes(), { mode: 0o600 });
    }
  }

  writeFileSync(join(taskDir, "brief.md"), options.briefMarkdown, { encoding: "utf8", mode: 0o600 });

  if (options.mcpEndpoint) {
    writeWorkspaceMcpConfig(mcpConfigPath, options.mcpEndpoint);
  }

const SNAPSHOT_IGNORED_DIRS = new Set([".git", "node_modules", ".worktrees", "target", "dist", ".next", ".agents", "__pycache__"]);
const MAX_SNAPSHOT_FILES = 200;
const MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024;

function trySnapshotNonGitDirectory(sourceDir: string, destDir: string): { ok: true } | { ok: false; reason: string } {
  let fileCount = 0;
  let totalBytes = 0;
  const plan: { src: string; dst: string }[] = [];

  const scan = (curSrc: string, curDst: string): string | null => {
    let entries;
    try {
      entries = readdirSync(curSrc, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SNAPSHOT_IGNORED_DIRS.has(entry.name)) continue;
        const err = scan(join(curSrc, entry.name), join(curDst, entry.name));
        if (err) return err;
      } else if (entry.isFile()) {
        fileCount += 1;
        if (fileCount > MAX_SNAPSHOT_FILES) {
          return `目录文件数超过 ${MAX_SNAPSHOT_FILES}，已直接挂载原目录执行（未复制快照）。`;
        }
        try {
          const st = statSync(join(curSrc, entry.name));
          totalBytes += st.size;
        } catch {
          continue;
        }
        if (totalBytes > MAX_SNAPSHOT_BYTES) {
          return "目录体积超过 20 MB，已直接挂载原目录执行（未复制快照）。";
        }
        plan.push({ src: join(curSrc, entry.name), dst: join(curDst, entry.name) });
      }
    }
    return null;
  };

  const scanErr = scan(sourceDir, destDir);
  if (scanErr) return { ok: false, reason: scanErr };

  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  for (const item of plan) {
    mkdirSync(dirname(item.dst), { recursive: true, mode: 0o700 });
    copyFileSync(item.src, item.dst);
  }
  return { ok: true };
}

  const normalizedBase = options.baseCwd && existsSync(options.baseCwd) ? resolve(options.baseCwd) : undefined;
  const normalizedBound = options.boundWorkspacePath && existsSync(options.boundWorkspacePath)
    ? resolve(options.boundWorkspacePath)
    : undefined;
  let effectiveBase = normalizedBase;
  const stableIsolationDirKey = options.worktreeKey?.trim()
    ? buildSafeSessionIoKey(options.worktreeKey)
    : options.runId;
  let cwd = join(effectiveWorkspaceDir, "scratch", stableIsolationDirKey);
  let usedWorktree = false;
  let worktreeBaseHead: string | undefined;
  let reusedExistingWorktree = false;
  let persistentWorkspace = false;
  let isolationWarning: string | undefined;
  let cleanup: () => Promise<void> = async () => {};
  const pluginContext: Record<string, string | number | boolean> = {};
  const statusBadges: WorkspaceStatusBadge[] = [];
  const warnings: string[] = [];

  // Pre-isolation Workspace Resolve SPI: lets domain plugins (e.g. multi-repo Git, monorepo, custom folder workflows)
  // claim directory layout resolution before core applies its built-in fallback.
  let resolveRes: AggregatedWorkspaceResolveResult | undefined;
  if (options.runResolveHooks) {
    try {
      resolveRes = await options.runResolveHooks({
        runId: options.runId,
        taskId: options.taskId,
        rootTaskId: options.rootTaskId,
        projectId: options.projectId,
        projectName: options.projectName,
        channelId: options.channelId,
        baseCwd: normalizedBase,
        boundWorkspacePath: normalizedBound,
        policy: options.policy,
      });
      if (resolveRes.contextVars) Object.assign(pluginContext, resolveRes.contextVars);
      if (resolveRes.statusBadges.length > 0) statusBadges.push(...resolveRes.statusBadges);
      if (resolveRes.warnings.length > 0) warnings.push(...resolveRes.warnings);
    } catch { /* fail-open to safe core default */ }
  }

  if (resolveRes?.handled) {
    cwd = resolveRes.cwd ?? normalizedBound ?? normalizedBase ?? cwd;
    effectiveBase = resolveRes.baseCwd ?? normalizedBase;
    usedWorktree = Boolean(resolveRes.usedWorktree);
    persistentWorkspace = Boolean(resolveRes.persistent || (normalizedBound && (!effectiveBase || normalizedBound !== effectiveBase)));
    if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true, mode: 0o700 });
  } else if (normalizedBound && (!normalizedBase || normalizedBound !== normalizedBase)) {
    // Generic safety rule: an explicitly bound directory (not created by core) is mounted as-is
    // and marked persistent so core never snapshots over it or auto-deletes it on turn completion.
    cwd = normalizedBound;
    persistentWorkspace = true;
  } else if (resolveRes?.skipSnapshot && normalizedBase) {
    cwd = normalizedBase;
  } else if (options.policy === "shared" && normalizedBase) {
    cwd = normalizedBase;
  } else if (
    (options.policy === "isolated_dir" || options.policy === "git_worktree")
    && normalizedBase
    && await isGitRepository(normalizedBase)
  ) {
    const worktreePath = join(effectiveStateDir, "worktrees", stableIsolationDirKey);
    mkdirSync(dirname(worktreePath), { recursive: true, mode: 0o700 });
    const cleanupWorktree = async () => {
      try {
        await execFileAsync("git", ["-C", normalizedBase, "worktree", "remove", "--force", worktreePath], {
          timeout: 10_000,
        });
      } catch {
        rmSync(worktreePath, { recursive: true, force: true });
      }
    };
    const existingGitMarker = join(worktreePath, ".git");
    if (options.worktreeKey?.trim() && existsSync(worktreePath) && existsSync(existingGitMarker)) {
      cwd = worktreePath;
      usedWorktree = true;
      reusedExistingWorktree = true;
      // Reused worktrees belong to prior/sibling turns and MUST NEVER be auto-deleted by this run's cleanup.
      cleanup = async () => {};
    } else {
      if (existsSync(worktreePath)) {
        // Stale non-git leftover at the deterministic path: prune before creating a fresh worktree.
        rmSync(worktreePath, { recursive: true, force: true });
      }
      try {
        await execFileAsync("git", ["-C", normalizedBase, "worktree", "add", "--detach", worktreePath, "HEAD"], {
          timeout: 15_000,
        });
        cwd = worktreePath;
        usedWorktree = true;
        try {
          const { stdout: headOut } = await execFileAsync("git", ["-C", worktreePath, "rev-parse", "HEAD"], {
            timeout: 4_000,
            encoding: "utf8",
          });
          if (headOut.trim()) worktreeBaseHead = headOut.trim();
        } catch { /* non-fatal */ }
        cleanup = cleanupWorktree;
      } catch {
        mkdirSync(cwd, { recursive: true, mode: 0o700 });
      }
    }
  } else if (
    (options.policy === "isolated_dir" || options.policy === "git_worktree")
    && normalizedBase
  ) {
    if (options.worktreeKey?.trim() && existsSync(cwd) && readdirSync(cwd).length > 0) {
      reusedExistingWorktree = true;
    } else {
      const snap = trySnapshotNonGitDirectory(normalizedBase, cwd);
      if (!snap.ok) {
        cwd = normalizedBase;
        isolationWarning = snap.reason;
      }
    }
  } else {
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
  }

  let backendId = "local";
  let backendHandleId: string | undefined;
  let remoteCwd: string | undefined;
  const mergedEnv: Record<string, string> = {};
  const extraWritableDirs: string[] = [];
  const promptNotes: string[] = [];
  const pluginMetadata: Record<string, unknown> = {};
  if (isolationWarning) warnings.push(isolationWarning);

  // Stage 3: Delegate to external ExecutionBackend SPI when a non-local backend is bound.
  const externalBackend = options.executionBackend && options.executionBackend.id !== "local"
    ? options.executionBackend
    : undefined;
  const baseCleanup = cleanup;
  if (externalBackend) {
    try {
      const prepared = await externalBackend.prepareWorkspace({
        runId: options.runId,
        taskId: options.taskId,
        rootTaskId: options.rootTaskId,
        projectId: options.projectId,
        baseCwd: normalizedBase,
        localWorktreePath: usedWorktree ? cwd : undefined,
        policy: options.policy,
        env: mergedEnv,
        config: options.executionBackendConfig,
      });
      backendId = prepared.backendId || externalBackend.id;
      backendHandleId = prepared.handleId;
      remoteCwd = prepared.remoteCwd;
      if (prepared.cwd && existsSync(prepared.cwd)) {
        cwd = prepared.cwd;
      }
      if (prepared.env) Object.assign(mergedEnv, prepared.env);
      if (prepared.promptNotes?.length) promptNotes.push(...prepared.promptNotes);
      if (prepared.warnings?.length) warnings.push(...prepared.warnings);
      if (prepared.metadata) pluginMetadata[backendId] = prepared.metadata;
      if (prepared.statusBadges?.length) {
        for (const badge of prepared.statusBadges) {
          statusBadges.push({
            ...badge,
            pluginSlug: externalBackend.descriptor.pluginSlug ?? backendId,
          });
        }
      }
      cleanup = async () => {
        try {
          await externalBackend.teardownWorkspace(prepared.handleId);
        } catch { /* non-fatal remote teardown */ }
        await baseCleanup();
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`外部执行后端（${externalBackend.descriptor.label}）准备失败，已回退本机工作区：${msg}`);
      backendId = "local";
    }
  }

  // Stage 1: Execute registered Workspace Prepare Hooks (env copy, dependency CoW, port pool, setup script).
  if (options.runPrepareHooks) {
    try {
      const hookResult = await options.runPrepareHooks({
        runId: options.runId,
        taskId: options.taskId,
        rootTaskId: options.rootTaskId,
        projectId: options.projectId,
        projectName: options.projectName,
        channelId: options.channelId,
        baseCwd: effectiveBase,
        cwd,
        policy: options.policy,
        usedWorktree,
        backendId,
        backendHandleId,
      });
      Object.assign(mergedEnv, hookResult.env);
      for (const dir of hookResult.extraWritableDirs) {
        if (!extraWritableDirs.includes(dir)) extraWritableDirs.push(dir);
      }
      promptNotes.push(...hookResult.promptNotes);
      Object.assign(pluginMetadata, hookResult.metadata);
      statusBadges.push(...hookResult.statusBadges);
      warnings.push(...hookResult.warnings);
    } catch (err) {
      warnings.push(`工作区准备钩子执行异常：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const prevCleanup = cleanup;
  if (options.runTeardownHooks) {
    const runTeardown = options.runTeardownHooks;
    cleanup = async () => {
      try {
        await runTeardown({
          runId: options.runId,
          taskId: options.taskId,
          rootTaskId: options.rootTaskId,
          projectId: options.projectId,
          baseCwd: effectiveBase,
          cwd,
          usedWorktree,
          backendId,
          backendHandleId,
          metadata: pluginMetadata,
        });
      } catch { /* non-fatal teardown hook */ }
      await prevCleanup();
    };
  }

  const finalWarning = warnings.length > 0 ? warnings.join(" ") : undefined;
  return {
    taskDir,
    cwd,
    inputsDir,
    outputsDir,
    ...(stableWritableDir ? { stableWritableDir } : {}),
    ...(sharedDir ? { sharedDir } : {}),
    mcpConfigPath,
    usedWorktree,
    ...(worktreeBaseHead ? { worktreeBaseHead } : {}),
    ...(reusedExistingWorktree ? { reusedExistingWorktree: true } : {}),
    ...(persistentWorkspace ? { persistentWorkspace: true } : {}),
    ...(Object.keys(pluginContext).length > 0 ? { pluginContext } : {}),
    ...(finalWarning ? { isolationWarning: finalWarning } : {}),
    ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
    ...(extraWritableDirs.length > 0 ? { extraWritableDirs } : {}),
    ...(promptNotes.length > 0 ? { promptNotes } : {}),
    ...(statusBadges.length > 0 ? { statusBadges } : {}),
    ...(Object.keys(pluginMetadata).length > 0 ? { pluginMetadata } : {}),
    backendId,
    ...(backendHandleId ? { backendHandleId } : {}),
    ...(remoteCwd ? { remoteCwd } : {}),
    cleanup,
  };
}

export interface OutputArtifactFile {
  name: string;
  mimeType: string;
  filePath: string;
  size: number;
}

export interface OutputArtifactSkip {
  name: string;
  size: number;
  reason: "empty" | "duplicate" | "limit_reached";
}

export interface CollectOutputArtifactsOptions {
  onSkip?: (skip: OutputArtifactSkip) => void;
}

export function collectOutputArtifacts(
  outputsDir: string,
  register: (file: OutputArtifactFile) => Artifact | null | undefined,
  maxFiles = 16,
  options?: CollectOutputArtifactsOptions,
): Artifact[] {
  if (!existsSync(outputsDir)) return [];
  const artifacts: Artifact[] = [];
  for (const entry of readdirSync(outputsDir).sort()) {
    if (entry.startsWith(".")) continue;
    const full = join(outputsDir, entry);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (artifacts.length >= maxFiles) {
      options?.onSkip?.({ name: entry, size: stat.size, reason: "limit_reached" });
      continue;
    }
    if (stat.size === 0) {
      options?.onSkip?.({ name: entry, size: 0, reason: "empty" });
      continue;
    }
    const registered = register({
      name: entry,
      mimeType: inferMimeType(entry),
      filePath: full,
      size: stat.size,
    });
    if (!registered) {
      options?.onSkip?.({ name: entry, size: stat.size, reason: "duplicate" });
      continue;
    }
    artifacts.push(registered);
  }
  return artifacts;
}

/**
 * Captures a compact `git status --short` summary for a workspace directory so
 * interrupted-run recovery prompts can tell the resumed model what changes are already on disk.
 */
export async function captureWorkspaceGitStatusSummary(cwd?: string | null): Promise<string | undefined> {
  if (!cwd || !existsSync(cwd)) return undefined;
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, "status", "--short", "--branch"], {
      timeout: 3_000,
      maxBuffer: 128 * 1024,
    });
    const clean = stdout.trim();
    if (!clean) return undefined;
    const lines = clean.split(/\r?\n/);
    if (lines.length <= 1) return undefined; // only branch line, working tree is clean
    const capped = lines.slice(0, 41);
    if (lines.length > 41) {
      capped.push(`... (${lines.length - 41} more entries)`);
    }
    return capped.join("\n");
  } catch {
    return undefined;
  }
}
