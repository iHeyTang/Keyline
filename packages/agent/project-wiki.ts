import {
  type BigIntStats,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, posix, resolve, sep } from "node:path";
import { buildCjkBigrams } from "./fts-search.ts";
import {
  boundText,
  type FulltextWikiHit,
  type MatterDocument,
  type ProjectWikiDocument,
  type ProjectWikiEntrySource,
  type ProjectWikiFileKind,
  type ProjectWikiLegacyPinnedDoc,
  type ProjectWikiNode,
  type ProjectWikiReferenceGroup,
  type ProjectWikiSavedFile,
  type TaskProject,
} from "./protocol.ts";
import { inferMimeType } from "./workspace-isolation.ts";

export const PROJECT_AGENTS_FILENAME = "AGENTS.md";
export const PROJECT_WIKI_SUBDIR = "wiki";
export const PROJECT_FILES_SUBDIR = "files";
const MAX_WIKI_FILE_BYTES = 512 * 1024;
export const MAX_WIKI_ASSET_BYTES = 200 * 1024 * 1024;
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

export function classifyProjectWikiFileKind(fileName: string): ProjectWikiFileKind {
  const ext = extname(fileName).toLowerCase();
  if (ext === ".md" || ext === ".markdown") return "markdown";
  if (ext && TEXT_EXTENSIONS.has(ext)) return "text";
  return "asset";
}

export function buildProjectWikiInternalLink(projectId: string, relativePath: string): string {
  const normalized = normalizeWikiRelativePath(relativePath);
  const encodedPath = normalized
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return `keyline://wiki/${encodeURIComponent(projectId.trim())}/${encodedPath}`;
}

function formatByteSizeCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MiB`;
}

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

const DEFAULT_BACKGROUND_PLACEHOLDER = "在这里记录本项目的核心目标、业务边界与关键背景，所有参与伙伴都会自动继承。";

export function buildInitialAgentsMarkdown(project: Pick<TaskProject, "name" | "description" | "instructions" | "defaultCwd">): string {
  const lines: string[] = [`# ${project.name.trim() || "项目规范"}`, ""];
  lines.push("## 项目背景与目标");
  lines.push(project.description.trim() || DEFAULT_BACKGROUND_PLACEHOLDER);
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
  lines.push("## 推荐参与伙伴");
  lines.push("- 待补充（可发起「项目初始化」任务由伙伴自动分析推荐）。");
  lines.push("");
  lines.push("## Wiki 目录");
  lines.push("- `wiki/`：存放本项目的架构设计、决策记录（ADR）、产品方案与任务复盘。");
  lines.push("");
  return lines.join("\n");
}

const PROJECT_SUMMARY_CACHE_MAX = 128;

interface CachedAgentsSummary {
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  ino: bigint;
  summary: string;
}

const projectAgentsSummaryCache = new Map<string, CachedAgentsSummary>();

function invalidateProjectAgentsSummaryCache(agentsPath: string): void {
  projectAgentsSummaryCache.delete(agentsPath);
}

/**
 * Extracts a concise single-line summary for L1 routing & UI subtitles from the
 * project's `AGENTS.md` (single source of truth), falling back to legacy `description`.
 */
export function extractProjectSummaryFromAgentsFile(
  orgWorkspaceDir: string,
  project: Pick<TaskProject, "id" | "name" | "slug" | "wikiDir" | "description">,
): string {
  const { path: wikiRootPath } = resolveProjectWikiRoot(orgWorkspaceDir, project);
  const agentsPath = join(wikiRootPath, PROJECT_AGENTS_FILENAME);
  let fileStat: BigIntStats | undefined;
  try {
    fileStat = statSync(agentsPath, { bigint: true });
  } catch {
    projectAgentsSummaryCache.delete(agentsPath);
  }
  if (fileStat) {
    const cached = projectAgentsSummaryCache.get(agentsPath);
    if (
      cached
      && cached.mtimeNs === fileStat.mtimeNs
      && cached.ctimeNs === fileStat.ctimeNs
      && cached.size === fileStat.size
      && cached.ino === fileStat.ino
    ) {
      if (cached.summary) return cached.summary;
      return project.description.trim() ? boundText(project.description.trim().replace(/\s+/g, " "), 140) : "";
    }
    try {
      const raw = readFileSync(agentsPath, "utf8").slice(0, 3_000);
      let extracted = "";
      const fmDesc = parseFrontmatterField(raw, "description");
      if (fmDesc && fmDesc.trim() && fmDesc.trim() !== DEFAULT_BACKGROUND_PLACEHOLDER) {
        extracted = boundText(fmDesc.trim().replace(/\s+/g, " "), 140);
      } else {
        const body = stripYamlFrontmatter(raw);
        let inFence = false;
        for (const rawLine of body.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (/^(`{3,}|~{3,})/.test(line)) {
            inFence = !inFence;
            continue;
          }
          if (inFence || !line) continue;
          if (line.startsWith("#") || line.startsWith("<!--") || /^[-*_]{3,}$/.test(line)) continue;
          const cleaned = line
            .replace(/^[-*+]\s+/, "")
            .replace(/^\d+\.\s+/, "")
            .replace(/[*_`]/g, "")
            .replace(/\s+/g, " ")
            .trim();
          if (!cleaned) continue;
          // Skip untouched scaffold placeholders
          if (
            cleaned === DEFAULT_BACKGROUND_PLACEHOLDER
            || cleaned.startsWith("默认目录：")
            || cleaned.startsWith("在这里写下")
            || cleaned.startsWith("长篇架构")
            || cleaned.startsWith("待补充")
            || cleaned.startsWith("wiki/：存放本项目")
          ) {
            continue;
          }
          extracted = boundText(cleaned, 140);
          break;
        }
      }
      if (projectAgentsSummaryCache.size >= PROJECT_SUMMARY_CACHE_MAX) {
        const oldestKey = projectAgentsSummaryCache.keys().next().value;
        if (oldestKey) projectAgentsSummaryCache.delete(oldestKey);
      }
      projectAgentsSummaryCache.set(agentsPath, {
        mtimeNs: fileStat.mtimeNs,
        ctimeNs: fileStat.ctimeNs,
        size: fileStat.size,
        ino: fileStat.ino,
        summary: extracted,
      });
      if (extracted) return extracted;
    } catch {
      projectAgentsSummaryCache.delete(agentsPath);
      // Fall through to legacy description
    }
  }
  return project.description.trim() ? boundText(project.description.trim().replace(/\s+/g, " "), 140) : "";
}

export function buildProjectBootstrapTaskPrompt(
  project: TaskProject,
  options?: { hasExplicitOwner?: boolean },
): { title: string; text: string } {
  const hasCwd = Boolean(project.defaultCwd?.trim());
  const hasRefs = Boolean(project.referencePaths?.length);
  const hasExplicitOwner = Boolean(options?.hasExplicitOwner ?? project.defaultAgentId);

  const title = `初始化项目「${project.name}」：梳理内容、撰写 AGENTS.md 并推荐参与伙伴`;
  const steps: string[] = [
    `请为新项目「${project.name}」（projectId: ${project.id}）完成项目初始化，让所有后续进入该项目的伙伴开箱即用：`,
    "",
  ];

  if (hasCwd || hasRefs) {
    steps.push("1. **只读巡检项目边界与核心内容**");
    if (hasCwd) {
      steps.push(`   - 只读检查默认工作目录 \`${project.defaultCwd!.trim()}\` 的顶层结构、README、构建/包配置（如 package.json / Cargo.toml / pyproject.toml）及已有仓库规范（如原生 AGENTS.md），**严禁修改或往原工作目录写入任何文件**。`);
    }
    if (hasRefs) {
      steps.push(`   - 结合挂载的参考路径：${project.referencePaths!.map((p) => `\`${p}\``).join("、")}。`);
    }
    steps.push("   - 提炼该项目的核心定位、主要模块、技术栈/工作流、红线规范与业务边界。");
  } else {
    steps.push("1. **梳理项目定位与初始框架**");
    steps.push("   - 当前尚未绑定本地目录，请结合项目名称与当前组织背景，梳理该项目的初步定位、常见工作流与核心边界；若缺少关键业务信息，可在交付简报中给出 2~3 条简短待确认问题。");
  }

  steps.push("");
  steps.push("2. **评估并推荐参与该项目的智能体伙伴**");
  steps.push("   - 调用 `team_list_agents` 查看当前组织所有可用伙伴的专长、职衔、技能与引擎，结合本项目实际内容判断：");
  if (!hasExplicitOwner) {
    steps.push(`   - 选出最适合担任本项目**默认牵头负责人**的 1 位伙伴，直接调用 \`project_upsert\`（传 \`{ id: "${project.id}", defaultAgentId: "<选中伙伴ID>" }\`）为其完成绑定；`);
  } else {
    steps.push("   - 用户已预先指定默认负责伙伴，请保持现有绑定，重点评估还需要哪些伙伴协助配合；");
  }
  steps.push("   - 整理本项目推荐常驻参与的伙伴列表与职责分工（例如：谁负责主推进、谁负责方案/设计、谁负责审校/测试）；若团队中明显缺少某类关键岗位，在交付简报中顺带提出 1 句建队建议即可。");

  steps.push("");
  steps.push("3. **撰写标准 `AGENTS.md` 与初始 Wiki 资料**");
  steps.push(`   - 调用 \`project_wiki_write\`（\`projectId: "${project.id}"\`，\`relativePath: "AGENTS.md"\`）重写为精炼、可直接落地的标准 \`AGENTS.md\`，建议包含：`);
  steps.push("     - 顶部 frontmatter `description: \"一句话精准概括本项目\"`（供跨项目路由与全局搜索自动识别）");
  steps.push("     - `## 项目定位与核心内容`");
  steps.push("     - `## 常驻规范与边界`");
  steps.push("     - `## 推荐参与伙伴`（列出具体伙伴名称与分工）");
  steps.push("     - `## Wiki 目录`（用 `[[wiki/xxx.md|标题]]` 登记已建文档）");
  if (hasCwd || hasRefs) {
    steps.push("   - 若已巡检到实质内容（架构、模块划分、规范细则），顺手调用 `project_wiki_write` 创建 1~2 篇精炼的初始 Wiki（如 `wiki/overview.md` 或 `wiki/architecture.md`），避免把长文档全堆进 `AGENTS.md`。");
  }

  steps.push("");
  steps.push("4. **交付简报**");
  steps.push("   - 简明汇报：① 你识别出的项目核心内容；② 已写入的 `AGENTS.md` 与 Wiki 清单；③ 默认负责伙伴与推荐协作分工。");

  return { title, text: steps.join("\n") };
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

// Indexing needs only frontmatter or a heading, never a full document.
function readWikiHead(filePath: string): string {
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(4_800);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.toString("utf8", 0, length).slice(0, 1_600);
  } finally {
    closeSync(fd);
  }
}

function readTitleQuick(filePath: string, fileName: string): string {
  const ext = extname(fileName).toLowerCase();
  if (ext !== ".md" && ext !== ".markdown") return fileName;
  try {
    return extractMarkdownTitle(readWikiHead(filePath), fileName);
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
  canonicalRoot: string;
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
      const lst = lstatSync(fullPath);
      if (lst.isSymbolicLink()) {
        const realTarget = realpathSync(fullPath);
        if (!isPathInsideRoot(params.canonicalRoot, realTarget)) {
          continue;
        }
        stat = statSync(realTarget);
      } else {
        stat = lst;
      }
    } catch {
      continue;
    }

    if (stat.isDirectory()) {
      params.budget.remaining -= 1;
      const children = scanDirectoryRecursive({
        dirPath: fullPath,
        canonicalRoot: params.canonicalRoot,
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
      const fileKind = classifyProjectWikiFileKind(name);
      params.budget.remaining -= 1;
      result.push({
        name,
        relativePath: relPath,
        kind: "file",
        source: params.source,
        rootKey: params.rootKey,
        fileKind,
        mimeType: inferMimeType(name),
        title: fileKind === "markdown" ? readTitleQuick(fullPath, name) : name,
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

  const canonicalWikiRoot = existsSync(wikiRootPath) ? realpathSync(wikiRootPath) : resolve(wikiRootPath);
  if (!isCustom && hasWikiSubdir) {
    // Promote `wiki/` children to top-level of Wiki section for zero redundant folder nesting,
    // while keeping true relativePaths (`wiki/...`) + including any extra top-level files/dirs (such as `files/` or `assets/`).
    const innerWikiNodes = scanDirectoryRecursive({
      dirPath: wikiSubdir,
      canonicalRoot: canonicalWikiRoot,
      baseRelative: PROJECT_WIKI_SUBDIR,
      rootKey: "wiki",
      source: "wiki",
      readonly: false,
      depth: 0,
      budget,
    });
    const extraTopNodes = scanDirectoryRecursive({
      dirPath: wikiRootPath,
      canonicalRoot: canonicalWikiRoot,
      baseRelative: "",
      rootKey: "wiki",
      source: "wiki",
      readonly: false,
      depth: 0,
      budget,
      skipTopLevelNames: new Set([PROJECT_AGENTS_FILENAME, PROJECT_WIKI_SUBDIR]),
    });
    wikiNodes = sortWikiNodes([...innerWikiNodes, ...extraTopNodes]);
  } else {
    wikiNodes = scanDirectoryRecursive({
      dirPath: wikiRootPath,
      canonicalRoot: canonicalWikiRoot,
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
          const fileKind = classifyProjectWikiFileKind(fileName);
          nodes = [{
            name: fileName,
            relativePath: fileName,
            kind: "file",
            source: "reference",
            rootKey,
            fileKind,
            mimeType: inferMimeType(fileName),
            title: fileKind === "markdown" ? readTitleQuick(resolvedRef, fileName) : fileName,
            size: stat.size,
            updatedAt: Math.round(stat.mtimeMs),
            readonly: true,
          }];
        } else if (stat.isDirectory()) {
          nodes = scanDirectoryRecursive({
            dirPath: resolvedRef,
            canonicalRoot: realpathSync(resolvedRef),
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

export function collectWikiFilesFlat(rootDir: string): Array<{ relativePath: string; absolutePath: string; updatedAt: number; size: number }> {
  if (!existsSync(rootDir)) return [];
  const canonicalRoot = realpathSync(rootDir);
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
        if (entry.isSymbolicLink() && !isPathInsideRoot(canonicalRoot, realpathSync(fullPath))) continue;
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

export function collectProjectWikiAssetsFlat(rootDir: string): Array<{
  relativePath: string;
  absolutePath: string;
  name: string;
  fileKind: ProjectWikiFileKind;
  mimeType: string;
  updatedAt: number;
  size: number;
}> {
  if (!existsSync(rootDir)) return [];
  const canonicalRoot = realpathSync(rootDir);
  const results: Array<{
    relativePath: string;
    absolutePath: string;
    name: string;
    fileKind: ProjectWikiFileKind;
    mimeType: string;
    updatedAt: number;
    size: number;
  }> = [];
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
        const lst = lstatSync(fullPath);
        if (lst.isSymbolicLink()) {
          const realTarget = realpathSync(fullPath);
          if (!isPathInsideRoot(canonicalRoot, realTarget)) continue;
          stat = statSync(realTarget);
        } else {
          stat = lst;
        }
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(fullPath, relPath, depth + 1);
      } else if (stat.isFile()) {
        const ext = extname(name).toLowerCase();
        if (ext === ".md" || ext === ".markdown" || ext === ".txt") continue;
        results.push({
          relativePath: relPath,
          absolutePath: fullPath,
          name,
          fileKind: classifyProjectWikiFileKind(name),
          mimeType: inferMimeType(name),
          updatedAt: Math.round(stat.mtimeMs),
          size: stat.size,
        });
      }
    }
  };
  walk(rootDir, "", 0);
  return results.sort((a, b) => a.relativePath.localeCompare(b.relativePath, "zh-CN", { numeric: true, sensitivity: "base" }));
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
  const fileName = basename(target.absolutePath);
  if (classifyProjectWikiFileKind(fileName) === "asset") {
    const fileManager = process.platform === "darwin" ? "访达" : process.platform === "win32" ? "资源管理器" : "文件管理器";
    throw new Error(`该文件为非文本附件，请使用资料库文件预览或在${fileManager}中打开。`);
  }
  if (stat.size > MAX_WIKI_FILE_BYTES) {
    throw new Error("文档过大（超过 512 KB），请在外部编辑器中查看。");
  }
  const content = readFileSync(target.absolutePath, "utf8");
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

export function inspectProjectWikiFileEntry(
  orgWorkspaceDir: string,
  project: TaskProject,
  rootKey: string,
  relativePath: string,
): {
  projectId: string;
  rootKey: string;
  source: ProjectWikiEntrySource;
  relativePath: string;
  absolutePath: string;
  name: string;
  fileKind: ProjectWikiFileKind;
  mimeType: string;
  size: number;
  updatedAt: number;
  readonly: boolean;
  wikiLink?: string;
} {
  const resolvedRoot = resolveProjectRootForKey(orgWorkspaceDir, project, rootKey);
  const rel = resolvedRoot.singleFile ?? relativePath;
  const target = resolveSafeWikiTarget(resolvedRoot.rootDir, rel, { allowMissing: false });
  const stat = statSync(target.absolutePath);
  if (!stat.isFile()) {
    throw new Error("目标不是普通文件。");
  }
  const name = basename(target.absolutePath);
  const cleanRootKey = rootKey.trim() || "wiki";
  return {
    projectId: project.id,
    rootKey: cleanRootKey,
    source: resolvedRoot.source,
    relativePath: target.normalized,
    absolutePath: target.absolutePath,
    name,
    fileKind: classifyProjectWikiFileKind(name),
    mimeType: inferMimeType(name),
    size: stat.size,
    updatedAt: Math.round(stat.mtimeMs),
    readonly: resolvedRoot.readonly,
    ...(cleanRootKey === "wiki" ? { wikiLink: buildProjectWikiInternalLink(project.id, target.normalized) } : {}),
  };
}

export function saveProjectWikiFileFromSource(
  orgWorkspaceDir: string,
  project: TaskProject,
  params: {
    sourceAbsolutePath: string;
    relativePath?: string;
    fallbackFileName?: string;
    overwrite?: boolean;
  },
): ProjectWikiSavedFile {
  const sourceResolved = resolve(params.sourceAbsolutePath);
  if (!existsSync(sourceResolved)) {
    throw new Error("找不到要归档到项目资料库的源文件。");
  }
  const sourceReal = realpathSync(sourceResolved);
  const sourceStat = statSync(sourceReal);
  if (!sourceStat.isFile()) {
    throw new Error("只能将普通文件归档到项目资料库，暂不支持直接归档目录。");
  }
  if (sourceStat.size <= 0) {
    throw new Error("源文件为空，无法归档到项目资料库。");
  }
  if (sourceStat.size > MAX_WIKI_ASSET_BYTES) {
    throw new Error("单个项目资料库文件不能超过 200 MiB。");
  }

  const fallbackName = basename((params.fallbackFileName?.trim() || basename(sourceResolved)).replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, "_")
    .trim();
  if (!fallbackName || fallbackName === "." || fallbackName === "..") {
    throw new Error("无法确定有效的目标文件名。");
  }

  const rawRel = (params.relativePath ?? "").trim().replace(/\\/g, "/");
  let targetRel: string;
  if (!rawRel) {
    targetRel = posix.join(PROJECT_FILES_SUBDIR, fallbackName);
  } else if (rawRel.endsWith("/")) {
    targetRel = posix.join(rawRel, fallbackName);
  } else {
    targetRel = rawRel;
  }

  const { wikiRootPath } = ensureProjectWikiScaffold(orgWorkspaceDir, project);
  const target = resolveSafeWikiTarget(wikiRootPath, targetRel, { allowMissing: true });
  if (target.normalized === PROJECT_AGENTS_FILENAME) {
    throw new Error("AGENTS.md 是项目核心规范入口，请使用文档编辑方式更新。");
  }
  if (existsSync(target.absolutePath)) {
    const existingStat = statSync(target.absolutePath);
    if (existingStat.isDirectory()) {
      throw new Error(`目标路径已是文件夹：${target.normalized}`);
    }
    if (params.overwrite === false) {
      throw new Error(`项目资料库中已存在同名文件：${target.normalized}`);
    }
  }

  const parentDir = dirname(target.absolutePath);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true });
  }
  const sameFile = existsSync(target.absolutePath) && realpathSync(target.absolutePath) === sourceReal;
  if (!sameFile) {
    copyFileSync(sourceReal, target.absolutePath);
  }

  const finalStat = statSync(target.absolutePath);
  const finalName = basename(target.absolutePath);
  return {
    projectId: project.id,
    rootKey: "wiki",
    source: "wiki",
    relativePath: target.normalized,
    absolutePath: target.absolutePath,
    name: finalName,
    fileKind: classifyProjectWikiFileKind(finalName),
    mimeType: inferMimeType(finalName),
    size: finalStat.size,
    updatedAt: Math.round(finalStat.mtimeMs),
    wikiLink: buildProjectWikiInternalLink(project.id, target.normalized),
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
  if (target.normalized === PROJECT_AGENTS_FILENAME) {
    invalidateProjectAgentsSummaryCache(target.absolutePath);
  }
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

export function appendWikiLinkToAgentsFile(agentsPath: string, relativePath: string, title: string): void {
  if (!existsSync(agentsPath)) return;
  try {
    const raw = readFileSync(agentsPath, "utf8");
    if (raw.includes(relativePath)) return;
    invalidateProjectAgentsSummaryCache(agentsPath);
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

export function planPromoteMatterDocumentToWiki(
  orgWorkspaceDir: string,
  project: TaskProject,
  doc: MatterDocument,
): {
  relativePath: string;
  content: string;
  updatedExisting: boolean;
  agentsContent?: string;
  createdAgents: boolean;
} {
  const { wikiRootPath, agentsPath, isCustom, createdAgents } = ensureProjectWikiScaffold(orgWorkspaceDir, project);
  const body = buildPromotedMarkdown(doc);

  for (const file of collectWikiFilesFlat(wikiRootPath)) {
    if (file.relativePath === PROJECT_AGENTS_FILENAME) continue;
    try {
      const head = readFileSync(file.absolutePath, "utf8").slice(0, 600);
      if (parseFrontmatterField(head, "sourceDocId") === doc.id) {
        return {
          relativePath: file.relativePath,
          content: body,
          updatedExisting: true,
          createdAgents,
        };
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

  let agentsContent: string | undefined;
  if (existsSync(agentsPath)) {
    try {
      const raw = readFileSync(agentsPath, "utf8");
      if (!raw.includes(candidateRel)) {
        const bullet = `- [[${candidateRel}|${doc.title}]]`;
        const headingMatch = raw.match(/(^##\s+Wiki\s*目录[^\n]*\n)/m);
        if (headingMatch && headingMatch.index !== undefined) {
          const insertAt = headingMatch.index + headingMatch[0].length;
          agentsContent = `${raw.slice(0, insertAt)}${bullet}\n${raw.slice(insertAt)}`;
        } else {
          const suffix = `${raw.endsWith("\n") ? "" : "\n"}\n## Wiki 目录\n${bullet}\n`;
          agentsContent = `${raw}${suffix}`;
        }
      }
    } catch {
      // Non-fatal
    }
  }

  return {
    relativePath: candidateRel,
    content: body,
    updatedExisting: false,
    ...(agentsContent ? { agentsContent } : {}),
    createdAgents,
  };
}

export function promoteMatterDocumentToWiki(
  orgWorkspaceDir: string,
  project: TaskProject,
  doc: MatterDocument,
): { document: ProjectWikiDocument; updatedExisting: boolean } {
  const plan = planPromoteMatterDocumentToWiki(orgWorkspaceDir, project, doc);
  const { agentsPath } = ensureProjectWikiScaffold(orgWorkspaceDir, project);
  const saved = writeProjectWikiFile(orgWorkspaceDir, project, plan.relativePath, plan.content);
  if (!plan.updatedExisting) {
    appendWikiLinkToAgentsFile(agentsPath, saved.relativePath, doc.title);
  }
  return { document: saved, updatedExisting: plan.updatedExisting };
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
  for (const asset of collectProjectWikiAssetsFlat(wikiRootPath)) {
    const ext = extname(asset.name).replace(/^\./, "").toUpperCase();
    entries.push({
      entityId: `${project.id}::${asset.relativePath}`,
      projectId: project.id,
      orgId: project.orgId,
      relativePath: asset.relativePath,
      title: asset.name,
      body: `${asset.relativePath} ${ext ? `${ext} 文件` : "项目资料文件"} (${formatByteSizeCompact(asset.size)})`,
      updatedAt: asset.updatedAt,
    });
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

function promptWikiIndex(root: string, query: string, rules: string) {
  const promoted = new Set<string>();
  const entries: { relativePath: string; title: string; score: number; priority: number }[] = [];
  const text = query.slice(0, 4_096).toLowerCase();
  const terms = [...new Set([
    ...buildCjkBigrams(text).split(" "),
    // Referring to a specific filename should not match every file of its type.
    ...(text.replace(/(?<=\S)\.[a-z0-9]{1,12}\b/g, "").match(/[a-z0-9]{2,}/g) ?? []),
  ])].filter(term => term && !/^(?:wiki|files|md|the|and|for)$/.test(term)).slice(0, 96);

  const seen = new Set<string>();
  const files = [...collectWikiFilesFlat(root), ...collectProjectWikiAssetsFlat(root)];
  for (const file of files) {
    const { relativePath } = file;
    if (relativePath === PROJECT_AGENTS_FILENAME || /[\r\n]/.test(relativePath)) continue;
    const name = posix.basename(relativePath);
    const doc = !("fileKind" in file);
    let title = "";
    try {
      const realPath = realpathSync.native(file.absolutePath);
      if (seen.has(realPath) || realPath === join(root, PROJECT_AGENTS_FILENAME)) continue;
      seen.add(realPath);
      if (doc) {
        const head = readWikiHead(realPath);
        const sourceId = parseFrontmatterField(head.slice(0, 600), "sourceDocId");
        if (sourceId) promoted.add(sourceId);
        if (classifyProjectWikiFileKind(name) === "markdown") title = extractMarkdownTitle(head, name);
      }
    } catch {
      continue;
    }
    // Skip links only if visible in the actual prompt, not the truncated tail.
    if (rules.includes(`[[${relativePath}|`) || rules.includes(`[[${relativePath}]]`)
      || rules.includes(`](${relativePath})`)) continue;
    const target = `${relativePath} ${title}`.toLowerCase();
    let score = text.includes(relativePath.toLowerCase()) ? 1_000 : text.includes(name.toLowerCase()) ? 100 : 0;
    for (const term of terms) if (target.includes(term)) score++;
    const priority = /^(?:index|overview|readme|architecture)\.md$/i.test(name) ? 0 : doc ? 1 : 2;
    entries.push({ relativePath, title, score, priority });
  }

  // Query and timestamps must not change the system prefix. Keep all paths
  // usable (no ellipses) and put only additional matches into the turn.
  const shown = new Set<string>();
  const select = (candidates: typeof entries, limit: number, bytes: number) => {
    const lines: string[] = [];
    for (const { relativePath, title } of candidates) {
      if (lines.length >= limit) break;
      const path = `- ${relativePath}`;
      if (shown.has(relativePath) || Buffer.byteLength(path) + 1 > bytes) continue;
      const label = title && !relativePath.includes(title) ? ` — ${boundText(title, 96)}` : "";
      const line = Buffer.byteLength(path + label) + 1 <= bytes ? path + label : path;
      bytes -= Buffer.byteLength(line) + 1;
      shown.add(relativePath);
      lines.push(line);
    }
    return lines;
  };
  entries.sort((a, b) => a.priority - b.priority || a.relativePath.localeCompare(b.relativePath, "en"));
  const lines = select(entries, 3, 360);
  const matches = entries.filter(entry => entry.score > 0).sort((a, b) => b.score - a.score);
  return { lines, turnLines: select(matches, 5, 600), promoted };
}

function readPromptRules(path?: string) {
  try {
    return path ? readFileSync(path, "utf8").replace(/\r\n/g, "\n").trim() : "";
  } catch {
    return "";
  }
}

export function buildProjectContextPromptSection(params: {
  orgWorkspaceDir: string;
  project: TaskProject;
  getDocument?: (docId: string) => MatterDocument | undefined;
  query?: string;
  supportsMcp?: boolean;
  /** Separate query-dependent hints from a reusable system prompt. */
  onTurnIndex?: (index: string) => void;
}): string {
  const { orgWorkspaceDir, project, getDocument, query = "", supportsMcp = true } = params;
  const { path: wikiRootPath } = resolveProjectWikiRoot(orgWorkspaceDir, project);
  const lines: string[] = [`【所属项目/场景】${project.name} (projectId: ${project.id})`];
  if (project.defaultCwd?.trim()) lines.push(`项目默认工作目录：${project.defaultCwd.trim()}`);
  if (existsSync(wikiRootPath)) lines.push(`项目 Wiki 根目录：${wikiRootPath}`);

  const repoAgents = detectRepoAgentsFile(project, wikiRootPath);
  const repoRules = readPromptRules(repoAgents?.absolutePath);
  const projectRules = readPromptRules(join(wikiRootPath, PROJECT_AGENTS_FILENAME));
  const addRules = (label: string, body: string, bytes: number) => {
    const excerpt = boundText(body, bytes);
    const note = excerpt === body ? "" : "（节选，执行前须先读完整文件）";
    lines.push(`${label}${note}：\n${excerpt}`);
  };
  if (repoRules && repoRules === projectRules) {
    addRules("仓库原生 AGENTS.md 与项目常驻规范 AGENTS.md 相同", repoRules, 4_500);
  } else {
    if (repoRules) addRules("仓库原生 AGENTS.md", repoRules, 4_000);
    // Only collapse an exact template (ignoring line endings). Never strip
    // AGENTS headings/sections or substitute outdated legacy fields for edits.
    if (projectRules && projectRules !== buildInitialAgentsMarkdown(project).replace(/\r\n/g, "\n").trim()) {
      addRules("项目常驻规范 AGENTS.md", projectRules, 4_500);
    } else {
      const description = project.description.trim();
      const instructions = project.instructions?.trim();
      const background = description && description !== repoRules && description !== instructions
        ? `项目背景与约束：${description}` : "";
      const convention = instructions && instructions !== repoRules ? instructions : "";
      if (projectRules) {
        const body = [convention, background].filter(Boolean).join("\n");
        if (body) addRules("项目常驻规范 AGENTS.md", body, 4_500);
      } else {
        if (background) lines.push(background);
        if (convention) lines.push(`项目常驻规范（务必遵循）：\n${boundText(convention, 3_600)}`);
      }
    }
  }

  const index = promptWikiIndex(wikiRootPath, query, lines.join("\n"));
  lines.push([
    "【产物 vs 项目资料库自主沉淀准则】在授权范围内主动归档跨任务复用的知识和正式文件。临时稿、日志、截图和构建包只作任务产物。严禁归档私钥、.p12/.pfx、密码、API Key、Token、.env 等机密。",
    ...(supportsMcp ? [
      "用 project_wiki_list 列目录或传 query 搜索，project_wiki_read 读正文或取附件路径，规则冲突用 project_wiki_history 溯源。",
      "归档前先查重。用 project_wiki_write 增量更新文档（reason、baseRevision）或保存文件（sourcePath 或 artifactId），可用 wikiLink 引用。",
    ] : []),
    ...(index.lines.length ? ["资料库索引（节选）", ...index.lines] : []),
  ].join("\n"));
  if (index.turnLines.length) {
    const hints = ["【本轮相关项目资料（按需查阅）】", ...index.turnLines].join("\n");
    if (params.onTurnIndex) params.onTurnIndex(hints);
    else lines.push(hints);
  }

  if (project.referencePaths?.length) {
    lines.push(`项目常驻参考目录/文件（只读）：\n${project.referencePaths.map((p, i) => `- ref:${i} ${p}`).join("\n")}`);
  }

  if (project.pinnedDocIds?.length && getDocument) {
    const docSnippets: string[] = [];
    for (const docId of project.pinnedDocIds.slice(0, 8)) {
      if (index.promoted.has(docId)) continue;
      const doc = getDocument(docId);
      if (!doc || doc.status === "archived") continue;
      docSnippets.push(
        `- 《${doc.title}》(docId: ${doc.id}, docKey: ${doc.docKey})：${boundText(doc.content.replace(/\s+/g, " ").trim(), 220)}`,
      );
    }
    if (docSnippets.length > 0) {
      lines.push(`项目沉淀参考文档${supportsMcp ? "（可用 matter_doc_read 按 docId 读取完整正文）" : ""}：\n${docSnippets.join("\n")}`);
    }
  }

  return lines.join("\n\n");
}
