import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, posix, resolve, sep } from "node:path";
import {
  boundText,
  type FulltextWikiHit,
  type MatterDocument,
  type ProjectWikiDocument,
  type ProjectWikiEntrySource,
  type ProjectWikiLegacyPinnedDoc,
  type ProjectWikiNode,
  type ProjectWikiReferenceGroup,
  type TaskProject,
} from "./protocol.ts";

export const PROJECT_AGENTS_FILENAME = "AGENTS.md";
export const PROJECT_WIKI_SUBDIR = "wiki";
const MAX_WIKI_FILE_BYTES = 512 * 1024;
const MAX_SCAN_DEPTH = 5;
const MAX_SCAN_NODES = 300;
const IGNORED_NAMES = new Set([
  ".git",
  ".DS_Store",
  "node_modules",
  "target",
  "dist",
  ".worktrees",
  "Thumbs.db",
]);

const TEXT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".txt",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".csv",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".py",
  ".rs",
  ".go",
  ".sh",
  ".sql",
  ".css",
  ".html",
  ".xml",
]);

export function slugifyProjectName(name: string, fallbackId?: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/\.+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (cleaned && cleaned !== "." && cleaned !== "..") {
    return cleaned;
  }
  const fb = (fallbackId ?? "project")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return fb || "project";
}

export function resolveProjectWikiRoot(
  orgWorkspaceDir: string,
  project: Pick<TaskProject, "id" | "name" | "slug" | "wikiDir">,
): { path: string; isCustom: boolean } {
  const custom = project.wikiDir?.trim();
  if (custom) {
    return { path: resolve(custom), isCustom: true };
  }
  const folder = slugifyProjectName(project.slug?.trim() || project.name, project.id);
  return {
    path: resolve(join(orgWorkspaceDir, "projects", folder)),
    isCustom: false,
  };
}

export function normalizeWikiRelativePath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("无效的文档路径。");
  }
  if (trimmed.startsWith("/") || /^[a-zA-Z]:/.test(trimmed)) {
    throw new Error("文档路径必须是项目内的相对路径。");
  }
  const segments = trimmed.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.length === 0) {
    throw new Error("无效的文档路径。");
  }
  for (const seg of segments) {
    if (seg === ".." || seg === ".git" || seg.includes("\0")) {
      throw new Error("文档路径包含不允许的目录段。");
    }
    if (/[\u0000-\u001f<>:"|?*]/.test(seg)) {
      throw new Error("文件或文件夹名称包含非法字符。");
    }
  }
  return posix.join(...segments);
}

function isPathInsideRoot(canonicalRoot: string, canonicalTarget: string): boolean {
  const rootWithSep = canonicalRoot.endsWith(sep) ? canonicalRoot : `${canonicalRoot}${sep}`;
  return canonicalTarget === canonicalRoot || canonicalTarget.startsWith(rootWithSep);
}

function resolveNearestExistingRealpath(targetPath: string): string {
  let cursor = resolve(targetPath);
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return existsSync(cursor) ? realpathSync(cursor) : cursor;
}

export function resolveSafeWikiTarget(
  rootDir: string,
  relativePath: string,
  options?: { allowMissing?: boolean },
): { normalized: string; absolutePath: string; canonicalRoot: string } {
  const normalized = normalizeWikiRelativePath(relativePath);
  const absRoot = resolve(rootDir);
  if (!existsSync(absRoot)) {
    throw new Error("项目 Wiki 目录不存在。");
  }
  const canonicalRoot = realpathSync(absRoot);
  const candidate = resolve(canonicalRoot, ...normalized.split("/"));
  if (!isPathInsideRoot(canonicalRoot, candidate)) {
    throw new Error("安全校验失败：路径超出项目 Wiki 目录。");
  }
  if (existsSync(candidate)) {
    const stat = lstatSync(candidate);
    const realTarget = stat.isSymbolicLink() ? realpathSync(candidate) : realpathSync(candidate);
    if (!isPathInsideRoot(canonicalRoot, realTarget)) {
      throw new Error("安全校验失败：符号链接指向项目 Wiki 目录之外。");
    }
    return { normalized, absolutePath: realTarget, canonicalRoot };
  }
  if (!options?.allowMissing) {
    throw new Error(`找不到文档：${normalized}`);
  }
  const nearest = resolveNearestExistingRealpath(candidate);
  if (!isPathInsideRoot(canonicalRoot, nearest)) {
    throw new Error("安全校验失败：目标父目录超出项目 Wiki 范围。");
  }
  return { normalized, absolutePath: candidate, canonicalRoot };
}

export function buildInitialAgentsMarkdown(project: Pick<TaskProject, "name" | "description" | "instructions" | "defaultCwd">): string {
  const lines: string[] = [`# ${project.name.trim() || "项目规范"}`, ""];
  lines.push("## 项目背景与目标");
  lines.push(project.description.trim() || "在这里记录本项目的核心目标、业务边界与关键背景，所有参与伙伴都会自动继承。");
  lines.push("");
  if (project.defaultCwd?.trim()) {
    lines.push("## 工作目录");
    lines.push(`- 默认目录：\`${project.defaultCwd.trim()}\``);
    lines.push("");
  }
  lines.push("## 常驻规范与约束");
  if (project.instructions?.trim()) {
    lines.push(project.instructions.trim());
  } else {
    lines.push("- 在这里写下技术栈、代码/设计风格、验收标准与红线约定。");
    lines.push("- 长篇架构、调研与复盘文档请放在 `wiki/` 目录下，并在下方目录中登记链接。");
  }
  lines.push("");
  lines.push("## Wiki 目录");
  lines.push("- `wiki/`：存放本项目的架构设计、决策记录（ADR）、产品方案与任务复盘。");
  lines.push("");
  return lines.join("\n");
}

export function ensureProjectWikiScaffold(
  orgWorkspaceDir: string,
  project: TaskProject,
): { wikiRootPath: string; agentsPath: string; isCustom: boolean; createdAgents: boolean } {
  const { path: wikiRootPath, isCustom } = resolveProjectWikiRoot(orgWorkspaceDir, project);
  if (!existsSync(wikiRootPath)) {
    mkdirSync(wikiRootPath, { recursive: true });
  }
  const wikiSubdirPath = join(wikiRootPath, PROJECT_WIKI_SUBDIR);
  if (!isCustom && !existsSync(wikiSubdirPath)) {
    mkdirSync(wikiSubdirPath, { recursive: true });
  }
  const agentsPath = join(wikiRootPath, PROJECT_AGENTS_FILENAME);
  let createdAgents = false;
  if (!existsSync(agentsPath)) {
    writeFileSync(agentsPath, buildInitialAgentsMarkdown(project), "utf8");
    createdAgents = true;
  }
  return { wikiRootPath, agentsPath, isCustom, createdAgents };
}

export function stripYamlFrontmatter(raw: string): string {
  if (!raw.startsWith("---\n") && !raw.startsWith("---\r\n")) return raw;
  const match = raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  return match ? raw.slice(match[0].length) : raw;
}

export function parseFrontmatterField(raw: string, key: string): string | undefined {
  if (!raw.startsWith("---\n") && !raw.startsWith("---\r\n")) return undefined;
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return undefined;
  const re = new RegExp(`^${key}:\\s*(.+)$`, "m");
  const field = match[1]?.match(re);
  if (!field?.[1]) return undefined;
  return field[1].trim().replace(/^["']|["']$/g, "");
}

export function extractMarkdownTitle(raw: string, fallbackFilename: string): string {
  const fmTitle = parseFrontmatterField(raw, "title");
  if (fmTitle) return fmTitle.slice(0, 120);
  const body = stripYamlFrontmatter(raw);
  const h1 = body.match(/^\s*#\s+(.+?)\s*#*\s*$/m);
  if (h1?.[1]) return h1[1].trim().slice(0, 120);
  return fallbackFilename.replace(/\.(?:md|markdown)$/i, "");
}

function readTitleQuick(filePath: string, fileName: string): string {
  const ext = extname(fileName).toLowerCase();
  if (ext !== ".md" && ext !== ".markdown") return fileName;
  try {
    const snippet = readFileSync(filePath, "utf8").slice(0, 1_600);
    return extractMarkdownTitle(snippet, fileName);
  } catch {
    return fileName.replace(/\.(?:md|markdown)$/i, "");
  }
}

function sortWikiNodes(nodes: ProjectWikiNode[]): ProjectWikiNode[] {
  const priority = (n: ProjectWikiNode): number => {
    const lower = n.name.toLowerCase();
    if (lower === "agents.md") return 0;
    if (lower === "index.md" || lower === "overview.md" || lower === "readme.md") return 1;
    return n.kind === "dir" ? 2 : 3;
  };
  return nodes.sort((a, b) => {
    const pa = priority(a);
    const pb = priority(b);
    if (pa !== pb) return pa - pb;
    return a.name.localeCompare(b.name, "zh-CN", { numeric: true, sensitivity: "base" });
  });
}

function scanDirectoryRecursive(params: {
  dirPath: string;
  baseRelative: string;
  rootKey: string;
  source: ProjectWikiEntrySource;
  readonly: boolean;
  depth: number;
  budget: { remaining: number };
  skipTopLevelNames?: Set<string>;
}): ProjectWikiNode[] {
  if (params.depth > MAX_SCAN_DEPTH || params.budget.remaining <= 0) return [];
  let entries;
  try {
    entries = readdirSync(params.dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  const result: ProjectWikiNode[] = [];
  for (const dirent of entries) {
    if (params.budget.remaining <= 0) break;
    const name = dirent.name;
    if (!name || name.startsWith(".") || IGNORED_NAMES.has(name)) continue;
    if (params.depth === 0 && params.skipTopLevelNames?.has(name)) continue;

    const fullPath = join(params.dirPath, name);
    const relPath = params.baseRelative ? posix.join(params.baseRelative, name) : name;
    let stat;
    try {
      stat = statSync(fullPath);
    } catch {
      continue;
    }

    if (stat.isDirectory()) {
      params.budget.remaining -= 1;
      const children = scanDirectoryRecursive({
        dirPath: fullPath,
        baseRelative: relPath,
        rootKey: params.rootKey,
        source: params.source,
        readonly: params.readonly,
        depth: params.depth + 1,
        budget: params.budget,
      });
      result.push({
        name,
        relativePath: relPath,
        kind: "dir",
        source: params.source,
        rootKey: params.rootKey,
        updatedAt: Math.round(stat.mtimeMs),
        readonly: params.readonly,
        children,
      });
    } else if (stat.isFile()) {
      const ext = extname(name).toLowerCase();
      if (params.source === "wiki" && ext && !TEXT_EXTENSIONS.has(ext)) {
        continue;
      }
      params.budget.remaining -= 1;
      result.push({
        name,
        relativePath: relPath,
        kind: "file",
        source: params.source,
        rootKey: params.rootKey,
        title: readTitleQuick(fullPath, name),
        size: stat.size,
        updatedAt: Math.round(stat.mtimeMs),
        readonly: params.readonly,
      });
    }
  }
  return sortWikiNodes(result);
}

export function detectRepoAgentsFile(
  project: Pick<TaskProject, "defaultCwd">,
  wikiRootPath: string,
): {
  rootKey: string;
  relativePath: string;
  absolutePath: string;
  displayPath: string;
  updatedAt?: number;
  size?: number;
} | null {
  const cwd = project.defaultCwd?.trim();
  if (!cwd || !existsSync(cwd)) return null;
  try {
    const canonicalCwd = realpathSync(cwd);
    const canonicalWiki = existsSync(wikiRootPath) ? realpathSync(wikiRootPath) : resolve(wikiRootPath);
    if (canonicalCwd === canonicalWiki) return null;
    const repoAgentsPath = join(canonicalCwd, PROJECT_AGENTS_FILENAME);
    if (!existsSync(repoAgentsPath)) return null;
    const stat = statSync(repoAgentsPath);
    if (!stat.isFile()) return null;
    return {
      rootKey: "repo",
      relativePath: PROJECT_AGENTS_FILENAME,
      absolutePath: repoAgentsPath,
      displayPath: repoAgentsPath,
      updatedAt: Math.round(stat.mtimeMs),
      size: stat.size,
    };
  } catch {
    return null;
  }
}

export function buildProjectWikiTree(params: {
  orgWorkspaceDir: string;
  project: TaskProject;
  legacyPinnedDocs?: ProjectWikiLegacyPinnedDoc[];
}) {
  const { orgWorkspaceDir, project } = params;
  const { wikiRootPath, agentsPath, isCustom } = ensureProjectWikiScaffold(orgWorkspaceDir, project);
  const agentsStat = existsSync(agentsPath) ? statSync(agentsPath) : null;
  const budget = { remaining: MAX_SCAN_NODES };

  let wikiNodes: ProjectWikiNode[] = [];
  const wikiSubdir = join(wikiRootPath, PROJECT_WIKI_SUBDIR);
  const hasWikiSubdir = existsSync(wikiSubdir) && statSync(wikiSubdir).isDirectory();
  const defaultCreatePrefix = !isCustom || hasWikiSubdir ? PROJECT_WIKI_SUBDIR : "";

  if (!isCustom && hasWikiSubdir) {
    // Promote `wiki/` children to top-level of Wiki section for zero redundant folder nesting,
    // while keeping true relativePaths (`wiki/...`) + including any extra top-level files/dirs.
    const innerWikiNodes = scanDirectoryRecursive({
      dirPath: wikiSubdir,
      baseRelative: PROJECT_WIKI_SUBDIR,
      rootKey: "wiki",
      source: "wiki",
      readonly: false,
      depth: 0,
      budget,
    });
    const extraTopNodes = scanDirectoryRecursive({
      dirPath: wikiRootPath,
      baseRelative: "",
      rootKey: "wiki",
      source: "wiki",
      readonly: false,
      depth: 0,
      budget,
      skipTopLevelNames: new Set([PROJECT_AGENTS_FILENAME, PROJECT_WIKI_SUBDIR, "assets"]),
    });
    wikiNodes = sortWikiNodes([...innerWikiNodes, ...extraTopNodes]);
  } else {
    wikiNodes = scanDirectoryRecursive({
      dirPath: wikiRootPath,
      baseRelative: "",
      rootKey: "wiki",
      source: "wiki",
      readonly: false,
      depth: 0,
      budget,
      skipTopLevelNames: new Set([PROJECT_AGENTS_FILENAME]),
    });
  }

  const repoAgents = detectRepoAgentsFile(project, wikiRootPath);

  // Reference paths (read-only mount)
  const referenceGroups: ProjectWikiReferenceGroup[] = [];
  for (let i = 0; i < (project.referencePaths ?? []).length; i += 1) {
    const rawRef = project.referencePaths![i]?.trim();
    if (!rawRef) continue;
    const rootKey = `ref:${i}`;
    const resolvedRef = resolve(rawRef);
    const exists = existsSync(resolvedRef);
    let isFile = false;
    let nodes: ProjectWikiNode[] = [];
    if (exists) {
      try {
        const stat = statSync(resolvedRef);
        if (stat.isFile()) {
          isFile = true;
          const fileName = basename(resolvedRef);
          nodes = [{
            name: fileName,
            relativePath: fileName,
            kind: "file",
            source: "reference",
            rootKey,
            title: readTitleQuick(resolvedRef, fileName),
            size: stat.size,
            updatedAt: Math.round(stat.mtimeMs),
            readonly: true,
          }];
        } else if (stat.isDirectory()) {
          nodes = scanDirectoryRecursive({
            dirPath: resolvedRef,
            baseRelative: "",
            rootKey,
            source: "reference",
            readonly: true,
            depth: 0,
            budget: { remaining: 80 },
          });
        }
      } catch {
        // Ignore unreadable ref path
      }
    }
    referenceGroups.push({
      rootKey,
      label: basename(resolvedRef) || resolvedRef,
      displayPath: resolvedRef,
      exists,
      isFile,
      nodes,
    });
  }

  // Filter out legacy pinned docs that have already been promoted into wiki/ files
  const promotedDocIds = collectPromotedDocIds(wikiRootPath);
  const legacyPinnedDocs = (params.legacyPinnedDocs ?? []).filter((d) => !promotedDocIds.has(d.id));

  return {
    projectId: project.id,
    wikiRootPath,
    isCustomWikiDir: isCustom,
    defaultCreatePrefix,
    agentsFileExists: Boolean(agentsStat?.isFile()),
    ...(agentsStat?.isFile() ? { agentsUpdatedAt: Math.round(agentsStat.mtimeMs) } : {}),
    repoAgentsFile: repoAgents
      ? {
          rootKey: repoAgents.rootKey,
          relativePath: repoAgents.relativePath,
          displayPath: repoAgents.displayPath,
          updatedAt: repoAgents.updatedAt,
          size: repoAgents.size,
        }
      : null,
    wikiNodes,
    referenceGroups,
    legacyPinnedDocs,
  };
}

function collectWikiFilesFlat(rootDir: string): Array<{ relativePath: string; absolutePath: string; updatedAt: number; size: number }> {
  if (!existsSync(rootDir)) return [];
  const results: Array<{ relativePath: string; absolutePath: string; updatedAt: number; size: number }> = [];
  const walk = (dir: string, relBase: string, depth: number) => {
    if (depth > MAX_SCAN_DEPTH || results.length >= 220) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= 220) break;
      const name = entry.name;
      if (!name || name.startsWith(".") || IGNORED_NAMES.has(name)) continue;
      const fullPath = join(dir, name);
      const relPath = relBase ? posix.join(relBase, name) : name;
      let stat;
      try {
        stat = statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(fullPath, relPath, depth + 1);
      } else if (stat.isFile()) {
        const ext = extname(name).toLowerCase();
        if (ext === ".md" || ext === ".markdown" || ext === ".txt") {
          results.push({
            relativePath: relPath,
            absolutePath: fullPath,
            updatedAt: Math.round(stat.mtimeMs),
            size: stat.size,
          });
        }
      }
    }
  };
  walk(rootDir, "", 0);
  return results;
}

function collectPromotedDocIds(wikiRootPath: string): Set<string> {
  const ids = new Set<string>();
  for (const file of collectWikiFilesFlat(wikiRootPath)) {
    if (file.relativePath === PROJECT_AGENTS_FILENAME) continue;
    try {
      const head = readFileSync(file.absolutePath, "utf8").slice(0, 600);
      const sourceDocId = parseFrontmatterField(head, "sourceDocId");
      if (sourceDocId) ids.add(sourceDocId);
    } catch {
      // Ignore
    }
  }
  return ids;
}

export function resolveProjectRootForKey(
  orgWorkspaceDir: string,
  project: TaskProject,
  rootKey: string,
): { rootDir: string; source: ProjectWikiEntrySource; readonly: boolean; singleFile?: string } {
  const cleanKey = rootKey.trim() || "wiki";
  if (cleanKey === "wiki") {
    const { wikiRootPath } = ensureProjectWikiScaffold(orgWorkspaceDir, project);
    return { rootDir: wikiRootPath, source: "wiki", readonly: false };
  }
  if (cleanKey === "repo") {
    const cwd = project.defaultCwd?.trim();
    if (!cwd || !existsSync(cwd)) throw new Error("该项目未绑定有效的本地仓库目录。");
    return { rootDir: resolve(cwd), source: "repo_agents", readonly: true };
  }
  if (cleanKey.startsWith("ref:")) {
    const idx = Number.parseInt(cleanKey.slice(4), 10);
    const refPath = Number.isInteger(idx) ? project.referencePaths?.[idx]?.trim() : undefined;
    if (!refPath || !existsSync(refPath)) throw new Error("找不到对应的参考目录或文档路径。");
    const resolved = resolve(refPath);
    const stat = statSync(resolved);
    if (stat.isFile()) {
      return { rootDir: dirname(resolved), source: "reference", readonly: true, singleFile: basename(resolved) };
    }
    return { rootDir: resolved, source: "reference", readonly: true };
  }
  throw new Error(`未知的项目资料根目录：${cleanKey}`);
}

export function readProjectWikiFile(
  orgWorkspaceDir: string,
  project: TaskProject,
  rootKey: string,
  relativePath: string,
): ProjectWikiDocument {
  const resolvedRoot = resolveProjectRootForKey(orgWorkspaceDir, project, rootKey);
  const rel = resolvedRoot.singleFile ?? relativePath;
  const target = resolveSafeWikiTarget(resolvedRoot.rootDir, rel, { allowMissing: false });
  const stat = statSync(target.absolutePath);
  if (!stat.isFile()) {
    throw new Error("目标不是可读取的文档文件。");
  }
  if (stat.size > MAX_WIKI_FILE_BYTES) {
    throw new Error("文档过大（超过 512 KB），请在外部编辑器中查看。");
  }
  const content = readFileSync(target.absolutePath, "utf8");
  const fileName = basename(target.absolutePath);
  return {
    projectId: project.id,
    rootKey: rootKey.trim() || "wiki",
    source: resolvedRoot.source,
    relativePath: target.normalized,
    absolutePath: target.absolutePath,
    title: extractMarkdownTitle(content, fileName),
    content,
    readonly: resolvedRoot.readonly,
    updatedAt: Math.round(stat.mtimeMs),
    size: stat.size,
  };
}

export function writeProjectWikiFile(
  orgWorkspaceDir: string,
  project: TaskProject,
  relativePath: string,
  content: string,
): ProjectWikiDocument {
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_WIKI_FILE_BYTES) {
    throw new Error("文档内容不能超过 512 KB。");
  }
  const { wikiRootPath } = ensureProjectWikiScaffold(orgWorkspaceDir, project);
  const target = resolveSafeWikiTarget(wikiRootPath, relativePath, { allowMissing: true });
  const ext = extname(target.normalized).toLowerCase();
  if (ext && !TEXT_EXTENSIONS.has(ext)) {
    throw new Error("仅支持编辑 Markdown 与常见纯文本文档。");
  }
  const parentDir = dirname(target.absolutePath);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true });
  }
  writeFileSync(target.absolutePath, content, "utf8");
  const stat = statSync(target.absolutePath);
  return {
    projectId: project.id,
    rootKey: "wiki",
    source: "wiki",
    relativePath: target.normalized,
    absolutePath: target.absolutePath,
    title: extractMarkdownTitle(content, basename(target.absolutePath)),
    content,
    readonly: false,
    updatedAt: Math.round(stat.mtimeMs),
    size: stat.size,
  };
}

export function createProjectWikiFolder(
  orgWorkspaceDir: string,
  project: TaskProject,
  relativePath: string,
): { relativePath: string } {
  const { wikiRootPath } = ensureProjectWikiScaffold(orgWorkspaceDir, project);
  const target = resolveSafeWikiTarget(wikiRootPath, relativePath, { allowMissing: true });
  if (existsSync(target.absolutePath)) {
    const stat = statSync(target.absolutePath);
    if (!stat.isDirectory()) throw new Error("同名文件已存在。");
  } else {
    mkdirSync(target.absolutePath, { recursive: true });
  }
  return { relativePath: target.normalized };
}

export function renameProjectWikiEntry(
  orgWorkspaceDir: string,
  project: TaskProject,
  fromPath: string,
  toPath: string,
): { fromPath: string; toPath: string } {
  const { wikiRootPath } = ensureProjectWikiScaffold(orgWorkspaceDir, project);
  const src = resolveSafeWikiTarget(wikiRootPath, fromPath, { allowMissing: false });
  if (src.normalized === PROJECT_AGENTS_FILENAME) {
    throw new Error("AGENTS.md 是项目核心规范入口，不能重命名。");
  }
  const dst = resolveSafeWikiTarget(wikiRootPath, toPath, { allowMissing: true });
  if (dst.normalized === PROJECT_AGENTS_FILENAME) {
    throw new Error("不能覆盖 AGENTS.md。");
  }
  if (src.normalized === dst.normalized) {
    return { fromPath: src.normalized, toPath: dst.normalized };
  }
  if (existsSync(dst.absolutePath)) {
    throw new Error(`目标路径已存在：${dst.normalized}`);
  }
  const parentDir = dirname(dst.absolutePath);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true });
  }
  renameSync(src.absolutePath, dst.absolutePath);
  return { fromPath: src.normalized, toPath: dst.normalized };
}

export function deleteProjectWikiEntry(
  orgWorkspaceDir: string,
  project: TaskProject,
  relativePath: string,
): { deleted: boolean; relativePath: string } {
  const { wikiRootPath } = ensureProjectWikiScaffold(orgWorkspaceDir, project);
  const target = resolveSafeWikiTarget(wikiRootPath, relativePath, { allowMissing: false });
  if (target.normalized === PROJECT_AGENTS_FILENAME) {
    throw new Error("AGENTS.md 是项目核心规范入口，不支持删除（可直接编辑清空内容）。");
  }
  if (target.normalized === PROJECT_WIKI_SUBDIR) {
    throw new Error("不能删除根 wiki 目录。");
  }
  rmSync(target.absolutePath, { recursive: true, force: true });
  return { deleted: true, relativePath: target.normalized };
}

function appendWikiLinkToAgentsFile(agentsPath: string, relativePath: string, title: string): void {
  if (!existsSync(agentsPath)) return;
  try {
    const raw = readFileSync(agentsPath, "utf8");
    if (raw.includes(relativePath)) return;
    const bullet = `- [[${relativePath}|${title}]]`;
    const headingMatch = raw.match(/(^##\s+Wiki\s*目录[^\n]*\n)/m);
    if (headingMatch && headingMatch.index !== undefined) {
      const insertAt = headingMatch.index + headingMatch[0].length;
      const updated = `${raw.slice(0, insertAt)}${bullet}\n${raw.slice(insertAt)}`;
      writeFileSync(agentsPath, updated, "utf8");
    } else {
      const suffix = `${raw.endsWith("\n") ? "" : "\n"}\n## Wiki 目录\n${bullet}\n`;
      writeFileSync(agentsPath, `${raw}${suffix}`, "utf8");
    }
  } catch {
    // Non-fatal index update
  }
}

export function promoteMatterDocumentToWiki(
  orgWorkspaceDir: string,
  project: TaskProject,
  doc: MatterDocument,
): { document: ProjectWikiDocument; updatedExisting: boolean } {
  const { wikiRootPath, agentsPath, isCustom } = ensureProjectWikiScaffold(orgWorkspaceDir, project);

  // Check if an existing wiki file was already promoted from this MatterDocument
  for (const file of collectWikiFilesFlat(wikiRootPath)) {
    if (file.relativePath === PROJECT_AGENTS_FILENAME) continue;
    try {
      const head = readFileSync(file.absolutePath, "utf8").slice(0, 600);
      if (parseFrontmatterField(head, "sourceDocId") === doc.id) {
        const body = buildPromotedMarkdown(doc);
        const saved = writeProjectWikiFile(orgWorkspaceDir, project, file.relativePath, body);
        return { document: saved, updatedExisting: true };
      }
    } catch {
      // Ignore
    }
  }

  const wikiSubdirExists = existsSync(join(wikiRootPath, PROJECT_WIKI_SUBDIR));
  const prefix = !isCustom || wikiSubdirExists ? PROJECT_WIKI_SUBDIR : "";
  const baseSlug = slugifyProjectName(doc.title || doc.docKey, doc.id);
  let candidateRel = prefix ? posix.join(prefix, `${baseSlug}.md`) : `${baseSlug}.md`;
  let counter = 2;
  while (existsSync(join(wikiRootPath, ...candidateRel.split("/")))) {
    candidateRel = prefix
      ? posix.join(prefix, `${baseSlug}-${counter}.md`)
      : `${baseSlug}-${counter}.md`;
    counter += 1;
  }

  const saved = writeProjectWikiFile(orgWorkspaceDir, project, candidateRel, buildPromotedMarkdown(doc));
  appendWikiLinkToAgentsFile(agentsPath, saved.relativePath, doc.title);
  return { document: saved, updatedExisting: false };
}

function buildPromotedMarkdown(doc: MatterDocument): string {
  const safeTitle = doc.title.replace(/[\r\n"]+/g, " ").trim() || doc.docKey;
  const isoDate = new Date(doc.updatedAt || Date.now()).toISOString().slice(0, 10);
  const contentTrimmed = doc.content.trim();
  const hasH1 = /^#\s+/.test(contentTrimmed);
  return [
    "---",
    `title: "${safeTitle}"`,
    `kind: ${doc.kind}`,
    `sourceDocId: ${doc.id}`,
    `updated: ${isoDate}`,
    "---",
    "",
    ...(hasH1 ? [] : [`# ${safeTitle}`, ""]),
    contentTrimmed,
    "",
  ].join("\n");
}

export function collectProjectWikiIndexEntries(
  orgWorkspaceDir: string,
  project: TaskProject,
): Array<{
  entityId: string;
  projectId: string;
  orgId: string;
  relativePath: string;
  title: string;
  body: string;
  updatedAt: number;
}> {
  const { path: wikiRootPath } = resolveProjectWikiRoot(orgWorkspaceDir, project);
  if (!existsSync(wikiRootPath)) return [];
  const files = collectWikiFilesFlat(wikiRootPath);
  const entries = [];
  for (const file of files) {
    if (file.size > MAX_WIKI_FILE_BYTES) continue;
    try {
      const raw = readFileSync(file.absolutePath, "utf8");
      const title = extractMarkdownTitle(raw, basename(file.absolutePath));
      entries.push({
        entityId: `${project.id}::${file.relativePath}`,
        projectId: project.id,
        orgId: project.orgId,
        relativePath: file.relativePath,
        title,
        body: stripYamlFrontmatter(raw).slice(0, 12_000),
        updatedAt: file.updatedAt,
      });
    } catch {
      // Skip unreadable file
    }
  }
  return entries;
}

export function searchProjectWikiDirect(params: {
  orgWorkspaceDir: string;
  projects: TaskProject[];
  query: string;
  limit?: number;
}): FulltextWikiHit[] {
  const q = params.query.trim();
  if (!q) return [];
  const lowerQ = q.toLowerCase();
  const terms = lowerQ.split(/\s+/).filter((t) => t.length >= 2);
  const cap = Math.max(1, Math.min(30, params.limit ?? 10));
  const scored: Array<{ hit: FulltextWikiHit; score: number }> = [];

  for (const project of params.projects) {
    const entries = collectProjectWikiIndexEntries(params.orgWorkspaceDir, project);
    for (const entry of entries) {
      const titleHay = `${entry.title} ${entry.relativePath}`.toLowerCase();
      const bodyHay = entry.body.toLowerCase();
      let score = 0;
      if (titleHay.includes(lowerQ)) score += 8;
      if (bodyHay.includes(lowerQ)) score += 4;
      for (const t of terms) {
        if (titleHay.includes(t)) score += 2;
        if (bodyHay.includes(t)) score += 1;
      }
      if (score <= 0) continue;

      const flat = entry.body.replace(/\s+/g, " ").trim();
      const idx = flat.toLowerCase().indexOf(lowerQ);
      const snippet = idx >= 0
        ? `${idx > 26 ? "…" : ""}${flat.slice(Math.max(0, idx - 26), Math.min(flat.length, idx + q.length + 76))}${idx + q.length + 76 < flat.length ? "…" : ""}`
        : boundText(flat, 110);

      scored.push({
        score,
        hit: {
          projectId: project.id,
          projectName: project.name,
          projectColor: project.color,
          rootKey: "wiki",
          relativePath: entry.relativePath,
          title: entry.title,
          snippet,
          updatedAt: entry.updatedAt,
        },
      });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score || b.hit.updatedAt - a.hit.updatedAt)
    .slice(0, cap)
    .map((s) => s.hit);
}

export function buildProjectContextPromptSection(params: {
  orgWorkspaceDir: string;
  project: TaskProject;
  getDocument?: (docId: string) => MatterDocument | undefined;
}): string {
  const { orgWorkspaceDir, project, getDocument } = params;
  const { path: wikiRootPath } = resolveProjectWikiRoot(orgWorkspaceDir, project);
  const lines: string[] = [`【所属项目/场景】${project.name} (projectId: ${project.id})`];
  if (project.description.trim()) {
    lines.push(`项目简介：${project.description.trim()}`);
  }
  if (project.defaultCwd?.trim()) {
    lines.push(`项目默认工作目录：${project.defaultCwd.trim()}`);
  }
  if (existsSync(wikiRootPath)) {
    lines.push(`项目 Wiki 根目录：${wikiRootPath}`);
  }

  // 1. Repo native AGENTS.md (if distinct from project Wiki root)
  const repoAgents = detectRepoAgentsFile(project, wikiRootPath);
  if (repoAgents) {
    try {
      const repoContent = readFileSync(repoAgents.absolutePath, "utf8").trim();
      if (repoContent) {
        lines.push(`仓库原生 AGENTS.md（${repoAgents.absolutePath}）：\n${boundText(repoContent, 4_000)}`);
      }
    } catch {
      // Ignore
    }
  }

  // 2. Project AGENTS.md (or fallback to legacy project.instructions)
  const projectAgentsPath = join(wikiRootPath, PROJECT_AGENTS_FILENAME);
  let loadedProjectAgents = false;
  if (existsSync(projectAgentsPath)) {
    try {
      const agentsContent = readFileSync(projectAgentsPath, "utf8").trim();
      if (agentsContent) {
        lines.push(`项目常驻规范 AGENTS.md（${projectAgentsPath}）：\n${boundText(agentsContent, 4_500)}`);
        loadedProjectAgents = true;
      }
    } catch {
      // Fallback below
    }
  }
  if (!loadedProjectAgents && project.instructions?.trim()) {
    lines.push(`项目常驻规范（务必遵循）：\n${boundText(project.instructions.trim(), 3_600)}`);
  }

  // 3. Progressive-disclosure Wiki file index (agents read full text on demand)
  const wikiFiles = collectWikiFilesFlat(wikiRootPath).filter((f) => f.relativePath !== PROJECT_AGENTS_FILENAME);
  if (wikiFiles.length > 0) {
    const indexLines = wikiFiles.slice(0, 32).map((f) => {
      const title = readTitleQuick(f.absolutePath, basename(f.absolutePath));
      return `- ${f.relativePath} — 《${title}》`;
    });
    lines.push(
      `项目 Wiki 资料索引（按需使用 project_wiki_read / project_wiki_search 查阅正文，可用 project_wiki_write 更新沉淀）：\n${indexLines.join("\n")}`,
    );
  }

  // 4. Reference paths
  if (project.referencePaths?.length) {
    lines.push(`项目常驻参考目录/文件：\n${project.referencePaths.map((p) => `- ${p}`).join("\n")}`);
  }

  // 5. Remaining legacy pinned MatterDocuments not yet promoted to Wiki
  if (project.pinnedDocIds?.length && getDocument) {
    const promoted = collectPromotedDocIds(wikiRootPath);
    const docSnippets: string[] = [];
    for (const docId of project.pinnedDocIds.slice(0, 8)) {
      if (promoted.has(docId)) continue;
      const doc = getDocument(docId);
      if (!doc || doc.status === "archived") continue;
      docSnippets.push(
        `- 《${doc.title}》(docId: ${doc.id}, docKey: ${doc.docKey})：${boundText(doc.content.replace(/\s+/g, " ").trim(), 220)}`,
      );
    }
    if (docSnippets.length > 0) {
      lines.push(`项目沉淀参考文档（可用 matter_doc_read 按 docId 读取完整正文）：\n${docSnippets.join("\n")}`);
    }
  }

  return lines.join("\n\n");
}
