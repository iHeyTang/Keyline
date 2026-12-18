import type { QuickAction, TaskProject, ToolRegistryRecord, ToolScopeMode } from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

export interface ScopedProjectToolGroup {
  project: TaskProject;
  tools: ToolRegistryRecord[];
}

export interface ScopedProjectPlaybookGroup {
  project: TaskProject;
  playbooks: QuickAction[];
}

export interface PartitionedToolsByScope {
  globalTools: ToolRegistryRecord[];
  /** Multi-project reusable tools (`scopeMode === "project_bound"`). */
  sharedProjectTools: ToolRegistryRecord[];
  activeProjectTools: ToolRegistryRecord[];
  archivedProjectTools: ToolRegistryRecord[];
  projectGroups: ScopedProjectToolGroup[];
}

export interface PartitionedPlaybooksByScope {
  globalPlaybooks: QuickAction[];
  activeProjectPlaybooks: QuickAction[];
  archivedProjectPlaybooks: QuickAction[];
  projectGroups: ScopedProjectPlaybookGroup[];
}

export interface DesktopContextSignals {
  appName?: string | null;
  appId?: string | null;
  windowTitle?: string | null;
  pageUrl?: string | null;
  pageTitle?: string | null;
  documentPath?: string | null;
  selectedFolderPaths?: readonly string[] | null;
  selectedFilePaths?: readonly string[] | null;
}

export interface MatchedDesktopProject {
  project: TaskProject;
  score: number;
  reason: string;
}

export interface AppRulePreset {
  label: string;
  tokens: readonly string[];
}

export const APP_RULE_PRESETS: readonly AppRulePreset[] = [
  { get label() { return tr("飞书", "Feishu"); }, tokens: ["飞书", "feishu", "lark", "com.electron.lark", "com.bytedance.lark"] },
  { get label() { return tr("微信", "WeChat"); }, tokens: ["微信", "wechat", "com.tencent.xinwechat"] },
  {
    get label() { return tr("浏览器", "Browser"); },
    tokens: [
      "浏览器", "browser", "chrome", "google chrome", "safari", "arc", "edge", "microsoft edge", "firefox", "brave", "dia",
      "com.google.chrome", "com.apple.safari", "company.thebrowser.browser", "com.microsoft.edgemac", "org.mozilla.firefox", "com.brave.browser",
    ],
  },
  {
    get label() { return tr("代码编辑器", "Code Editor"); },
    tokens: [
      "代码编辑器", "编辑器", "code editor", "editor", "cursor", "vscode", "visual studio code", "code", "xcode", "zed", "jetbrains", "intellij", "webstorm", "pycharm", "goland", "clion",
      "com.todesktop.230313mzl4w4u92", "com.microsoft.vscode", "com.apple.dt.xcode", "dev.zed.zed", "com.jetbrains",
    ],
  },
  {
    get label() { return tr("终端", "Terminal"); },
    tokens: [
      "终端", "terminal", "iterm", "iterm2", "warp", "ghostty", "kitty", "alacritty", "wezterm",
      "com.apple.terminal", "com.googlecode.iterm2", "dev.warp.warp-stable", "com.mitchellh.ghostty", "net.kovidgoyal.kitty",
    ],
  },
  { get label() { return tr("邮件", "Mail"); }, tokens: ["邮件", "mail", "outlook", "spark", "mimestream", "com.apple.mail", "com.microsoft.outlook"] },
  { get label() { return tr("钉钉", "DingTalk"); }, tokens: ["钉钉", "dingtalk", "com.alibaba.dingtalk"] },
  { label: "Slack", tokens: ["slack", "com.tinyspeck.slackmacgap"] },
  { label: "Notion", tokens: ["notion", "notion.id"] },
];

const GENERIC_PROJECT_TOKENS = new Set([
  "desktop", "documents", "downloads", "users", "home", "workspace", "workspaces",
  "project", "projects", "repo", "repos", "code", "coderepo", "work", "app", "apps",
  "web", "src", "dist", "build", "docs", "doc", "test", "tests", "tmp", "temp", "main", "dev",
]);

export function effectiveToolScopeMode(tool: Pick<ToolRegistryRecord, "sourceKind" | "scopeMode" | "projectId">): ToolScopeMode {
  if (tool.sourceKind === "builtin") return "global";
  if (tool.scopeMode === "project_bound") return "project_bound";
  if (tool.projectId) return "project";
  return "global";
}

function normalizePathForCompare(raw: string): string {
  const clean = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (clean.startsWith("/private/var/")) return clean.slice("/private".length);
  if (clean.startsWith("/private/tmp")) return clean.slice("/private".length);
  return clean;
}

function pathBasename(raw: string): string {
  const clean = normalizePathForCompare(raw);
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function normalizeUrlForMatch(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/+$/, "");
}

function extractUrlHost(raw: string): string {
  const norm = normalizeUrlForMatch(raw);
  const slashIdx = norm.indexOf("/");
  const hostPort = slashIdx >= 0 ? norm.slice(0, slashIdx) : norm;
  const colonIdx = hostPort.indexOf(":");
  return colonIdx >= 0 ? hostPort.slice(0, colonIdx) : hostPort;
}

function extractUrlPathSegments(raw: string): string[] {
  const norm = normalizeUrlForMatch(raw);
  const slashIdx = norm.indexOf("/");
  if (slashIdx < 0) return [];
  return norm
    .slice(slashIdx + 1)
    .split(/[/?#]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasCjk(value: string): boolean {
  return /[\u3400-\u9fff]/.test(value);
}

function titleContainsProjectToken(title: string, token: string): boolean {
  const cleanTitle = title.trim();
  const cleanToken = token.trim();
  if (!cleanTitle || !cleanToken) return false;
  const lowerToken = cleanToken.toLowerCase();
  if (GENERIC_PROJECT_TOKENS.has(lowerToken)) return false;

  if (hasCjk(cleanToken)) {
    if (cleanToken.length < 2) return false;
    return cleanTitle.toLowerCase().includes(lowerToken);
  }
  if (cleanToken.length < 3) return false;
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(lowerToken)}(?:[^a-z0-9]|$)`, "i");
  return re.test(cleanTitle);
}

function expandAppRuleTokens(rule: string): string[] {
  const clean = rule.trim().toLowerCase();
  if (!clean) return [];
  for (const preset of APP_RULE_PRESETS) {
    if (preset.label.toLowerCase() === clean || preset.tokens.some((t) => t.toLowerCase() === clean)) {
      return preset.tokens.map((t) => t.toLowerCase());
    }
  }
  return [clean];
}

/**
 * Evaluates optional lightweight App / URL trigger rules against the current desktop context.
 * Empty rules match everywhere; when rules are configured, the active context must satisfy them.
 */
export function matchesAppAndUrlRules(
  rules: { apps?: readonly string[]; urlPatterns?: readonly string[] } | null | undefined,
  context: { appName?: string | null; appId?: string | null; pageUrl?: string | null } | null | undefined,
): boolean {
  const appRules = (rules?.apps ?? []).map((s) => s.trim()).filter(Boolean);
  const urlRules = (rules?.urlPatterns ?? []).map((s) => s.trim()).filter(Boolean);
  if (appRules.length === 0 && urlRules.length === 0) return true;

  if (appRules.length > 0) {
    const appName = (context?.appName ?? "").trim().toLowerCase();
    const appId = (context?.appId ?? "").trim().toLowerCase();
    if (!appName && !appId) return false;
    const appHit = appRules.some((rule) => {
      const tokens = expandAppRuleTokens(rule);
      return tokens.some((tok) => {
        if (!tok) return false;
        if (appId && (appId === tok || appId.includes(tok))) return true;
        if (appName && (appName === tok || appName.includes(tok))) return true;
        return false;
      });
    });
    if (!appHit) return false;
  }

  if (urlRules.length > 0) {
    const rawUrl = (context?.pageUrl ?? "").trim();
    if (!rawUrl) return false;
    const normUrl = normalizeUrlForMatch(rawUrl);
    const host = extractUrlHost(rawUrl);
    const urlHit = urlRules.some((pattern) => {
      const normPat = normalizeUrlForMatch(pattern);
      if (!normPat) return false;
      if (normUrl.includes(normPat)) return true;
      if (!normPat.includes("/") && (host === normPat || host.endsWith(`.${normPat}`))) return true;
      return false;
    });
    if (!urlHit) return false;
  }

  return true;
}

/**
 * Infers the active non-archived TaskProject from desktop context signals
 * (Finder/editor document path, configured project URLs, repo URL path, or active window/page title).
 */
export function matchProjectFromDesktopContext(
  context: DesktopContextSignals | null | undefined,
  projects: readonly TaskProject[],
): MatchedDesktopProject | null {
  if (!context || projects.length === 0) return null;

  const candidatePaths: string[] = [];
  if (context.documentPath?.trim()) candidatePaths.push(normalizePathForCompare(context.documentPath));
  for (const p of context.selectedFolderPaths ?? []) {
    if (p?.trim()) candidatePaths.push(normalizePathForCompare(p));
  }
  for (const p of context.selectedFilePaths ?? []) {
    if (p?.trim()) candidatePaths.push(normalizePathForCompare(p));
  }

  const pageUrl = (context.pageUrl ?? "").trim();
  const normPageUrl = pageUrl ? normalizeUrlForMatch(pageUrl) : "";
  const urlSegments = pageUrl ? extractUrlPathSegments(pageUrl) : [];
  const titles = [context.windowTitle ?? "", context.pageTitle ?? ""].map((t) => t.trim()).filter(Boolean);

  if (candidatePaths.length === 0 && !normPageUrl && titles.length === 0) {
    return null;
  }

  let best: MatchedDesktopProject | null = null;

  for (const project of projects) {
    if (project.archived) continue;
    let score = 0;
    let reason = "";

    // 1. Highest confidence: active document / selected folder is inside project's defaultCwd or referencePaths
    if (candidatePaths.length > 0) {
      const projectRoots = [
        ...(project.defaultCwd?.trim() ? [normalizePathForCompare(project.defaultCwd)] : []),
        ...(project.referencePaths ?? []).map((p) => normalizePathForCompare(p)).filter(Boolean),
      ];
      let longestMatchLen = 0;
      for (const root of projectRoots) {
        if (!root || root === "/") continue;
        const rootLower = root.toLowerCase();
        for (const cand of candidatePaths) {
          const candLower = cand.toLowerCase();
          if (candLower === rootLower || candLower.startsWith(`${rootLower}/`)) {
            if (root.length > longestMatchLen) {
              longestMatchLen = root.length;
            }
          }
        }
      }
      if (longestMatchLen > 0) {
        const pathScore = 100 + Math.min(20, Math.floor(longestMatchLen / 10));
        if (pathScore > score) {
          score = pathScore;
          reason = tr("目录命中", "Directory match");
        }
      }
    }

    // 2. Configured project contextUrls
    if (normPageUrl && project.contextUrls?.length) {
      let bestUrlLen = 0;
      for (const rawPattern of project.contextUrls) {
        const normPat = normalizeUrlForMatch(rawPattern);
        if (!normPat) continue;
        if (normPageUrl.includes(normPat) && normPat.length > bestUrlLen) {
          bestUrlLen = normPat.length;
        }
      }
      if (bestUrlLen > 0) {
        const urlScore = 85 + Math.min(12, Math.floor(bestUrlLen / 8));
        if (urlScore > score) {
          score = urlScore;
          reason = tr("关联网址命中", "Linked URL match");
        }
      }
    }

    // 3. URL path segment matches project defaultCwd basename or slug (e.g. github.com/org/superun/pulls)
    if (urlSegments.length > 0 && score < 65) {
      const repoTokens = new Set<string>();
      if (project.defaultCwd?.trim()) {
        const base = pathBasename(project.defaultCwd).toLowerCase();
        if (base.length >= 3 && !GENERIC_PROJECT_TOKENS.has(base)) repoTokens.add(base);
      }
      if (project.slug?.trim()) {
        const slug = project.slug.trim().toLowerCase();
        if (slug.length >= 3 && !GENERIC_PROJECT_TOKENS.has(slug)) repoTokens.add(slug);
      }
      for (const token of repoTokens) {
        if (urlSegments.includes(token)) {
          score = 65;
          reason = tr("页面路径命中", "Page URL path match");
          break;
        }
      }
    }

    // 4. Active window title / browser page title matches project directory basename, name, or slug
    if (titles.length > 0 && score < 55) {
      const dirBase = project.defaultCwd?.trim() ? pathBasename(project.defaultCwd) : "";
      if (dirBase && titles.some((t) => titleContainsProjectToken(t, dirBase))) {
        score = 54;
        reason = tr("窗口标题命中", "Window title match");
      } else if (project.name.trim() && titles.some((t) => titleContainsProjectToken(t, project.name))) {
        score = 50;
        reason = tr("窗口标题命中", "Window title match");
      } else if (project.slug?.trim() && titles.some((t) => titleContainsProjectToken(t, project.slug!))) {
        score = 46;
        reason = tr("窗口标题命中", "Window title match");
      }
    }

    if (score > 0) {
      if (!best || score > best.score || (score === best.score && project.sortOrder < best.project.sortOrder)) {
        best = { project, score, reason };
      }
    }
  }

  return best;
}

export function partitionToolsByScope(
  tools: readonly ToolRegistryRecord[],
  projects: readonly TaskProject[],
): PartitionedToolsByScope {
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const globalTools: ToolRegistryRecord[] = [];
  const sharedProjectTools: ToolRegistryRecord[] = [];
  const activeProjectTools: ToolRegistryRecord[] = [];
  const archivedProjectTools: ToolRegistryRecord[] = [];
  const byProject = new Map<string, ToolRegistryRecord[]>();

  for (const tool of tools) {
    const mode = effectiveToolScopeMode(tool);
    if (mode === "project_bound") {
      sharedProjectTools.push(tool);
      continue;
    }
    const pid = mode === "project" ? tool.projectId : undefined;
    const proj = pid ? projectsById.get(pid) : undefined;
    if (!proj) {
      globalTools.push(tool);
      continue;
    }
    if (proj.archived) {
      archivedProjectTools.push(tool);
      continue;
    }
    activeProjectTools.push(tool);
    const list = byProject.get(proj.id);
    if (list) list.push(tool);
    else byProject.set(proj.id, [tool]);
  }

  const projectGroups: ScopedProjectToolGroup[] = [];
  for (const project of projects) {
    if (project.archived) continue;
    const list = byProject.get(project.id);
    if (list && list.length > 0) {
      projectGroups.push({ project, tools: list });
    }
  }

  return {
    globalTools,
    sharedProjectTools,
    activeProjectTools,
    archivedProjectTools,
    projectGroups,
  };
}

/**
 * Returns tools dedicated exclusively to the given project (`scopeMode === "project"`).
 */
export function filterToolsForProject(
  tools: readonly ToolRegistryRecord[],
  projectId: string,
): ToolRegistryRecord[] {
  return tools.filter((tool) => effectiveToolScopeMode(tool) === "project" && tool.projectId === projectId);
}

/**
 * Returns both project-dedicated tools and multi-project reusable (`project_bound`) tools
 * for a project's Toolbox.
 */
export function selectToolsForProjectToolbox(
  tools: readonly ToolRegistryRecord[],
  projectId: string,
  visibility: Readonly<Record<string, boolean>> = {},
): {
  dedicatedTools: ToolRegistryRecord[];
  sharedProjectTools: ToolRegistryRecord[];
  allTools: ToolRegistryRecord[];
} {
  const dedicatedTools: ToolRegistryRecord[] = [];
  const sharedProjectTools: ToolRegistryRecord[] = [];
  const addedGeneralTools: ToolRegistryRecord[] = [];
  for (const tool of tools) {
    if (visibility[tool.id] === false) continue;
    const mode = effectiveToolScopeMode(tool);
    if (mode === "project" && tool.projectId === projectId) {
      dedicatedTools.push(tool);
    } else if (mode === "project_bound") {
      sharedProjectTools.push(tool);
    } else if (mode === "global" && visibility[tool.id] === true) {
      addedGeneralTools.push(tool);
    }
  }
  return {
    dedicatedTools,
    sharedProjectTools,
    allTools: [...dedicatedTools, ...sharedProjectTools, ...addedGeneralTools],
  };
}

export function partitionPlaybooksByScope(
  playbooks: readonly QuickAction[],
  projects: readonly TaskProject[],
): PartitionedPlaybooksByScope {
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const globalPlaybooks: QuickAction[] = [];
  const activeProjectPlaybooks: QuickAction[] = [];
  const archivedProjectPlaybooks: QuickAction[] = [];
  const byProject = new Map<string, QuickAction[]>();

  for (const pb of playbooks) {
    const pid = pb.isBuiltin ? undefined : pb.projectId;
    const proj = pid ? projectsById.get(pid) : undefined;
    if (!proj) {
      globalPlaybooks.push(pb);
      continue;
    }
    if (proj.archived) {
      archivedProjectPlaybooks.push(pb);
      continue;
    }
    activeProjectPlaybooks.push(pb);
    const list = byProject.get(proj.id);
    if (list) list.push(pb);
    else byProject.set(proj.id, [pb]);
  }

  const projectGroups: ScopedProjectPlaybookGroup[] = [];
  for (const project of projects) {
    if (project.archived) continue;
    const list = byProject.get(project.id);
    if (list && list.length > 0) {
      projectGroups.push({ project, playbooks: list });
    }
  }

  return {
    globalPlaybooks,
    activeProjectPlaybooks,
    archivedProjectPlaybooks,
    projectGroups,
  };
}

export function filterPlaybooksForProject(
  playbooks: readonly QuickAction[],
  projectId: string,
): QuickAction[] {
  return playbooks.filter((pb) => !pb.isBuiltin && pb.projectId === projectId);
}

export function countProjectToolboxItems(
  tools: readonly ToolRegistryRecord[],
  playbooks: readonly QuickAction[],
  projectId: string,
): {
  enabledTools: number;
  totalTools: number;
  dedicatedTools: number;
  sharedProjectTools: number;
  playbooks: number;
  total: number;
} {
  const { dedicatedTools, sharedProjectTools, allTools } = selectToolsForProjectToolbox(tools, projectId);
  const enabledTools = allTools.filter((t) => t.enabled).length;
  const scopedPlaybooks = filterPlaybooksForProject(playbooks, projectId);
  return {
    enabledTools,
    totalTools: allTools.length,
    dedicatedTools: dedicatedTools.length,
    sharedProjectTools: sharedProjectTools.length,
    playbooks: scopedPlaybooks.length,
    total: enabledTools + scopedPlaybooks.length,
  };
}

/**
 * Selects and orders slash playbooks for the composer `/` and `+` pickers:
 * - Inside a project (`activeProjectId`): project playbooks appear first, followed by global playbooks;
 *   other active projects' playbooks only surface when the user types a non-empty search query.
 * - Outside a project: global playbooks appear by default; active project playbooks only surface when searching.
 * - Archived projects' playbooks are excluded unless `activeProjectId` is that archived project.
 */
export function selectPlaybooksForComposer(
  playbooks: readonly QuickAction[],
  projects: readonly TaskProject[],
  options: { activeProjectId?: string | null; query?: string } = {},
): QuickAction[] {
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const activePid = options.activeProjectId?.trim() || "";
  const hasQuery = Boolean(options.query?.trim());

  const currentProject: QuickAction[] = [];
  const globalItems: QuickAction[] = [];
  const otherActiveProjects: QuickAction[] = [];

  for (const pb of playbooks) {
    const pid = pb.isBuiltin ? undefined : pb.projectId;
    const proj = pid ? projectsById.get(pid) : undefined;
    if (!proj) {
      globalItems.push(pb);
      continue;
    }
    if (activePid && proj.id === activePid) {
      currentProject.push(pb);
      continue;
    }
    if (proj.archived) continue;
    if (hasQuery) {
      otherActiveProjects.push(pb);
    }
  }

  return [...currentProject, ...globalItems, ...otherActiveProjects];
}

/**
 * Selects enabled tools for Launcher (`闪派` floating bar):
 * - When `activeProjectId` is detected: matched project's dedicated tools + `project_bound` tools appear first,
 *   followed by global everyday tools.
 * - Without a matched project or search query: strictly global everyday tools so everyday launcher stays clean.
 * - With a search query: also surfaces `project_bound` tools and active (non-archived) project tools so any
 *   project tool like `superun 分支管理` is reachable in 1 second by typing its name.
 */
export function selectToolsForLauncher(
  tools: readonly ToolRegistryRecord[],
  projects: readonly TaskProject[],
  options: {
    query?: string;
    activeProjectId?: string | null;
    appName?: string | null;
    appId?: string | null;
    pageUrl?: string | null;
  } = {},
): ToolRegistryRecord[] {
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const hasQuery = Boolean(options.query?.trim());
  const activePid = options.activeProjectId?.trim() || "";
  const hasAppCtx = Boolean(options.appName || options.appId || options.pageUrl);

  const matchedProject: ToolRegistryRecord[] = [];
  const globalItems: ToolRegistryRecord[] = [];
  const otherActiveProjects: ToolRegistryRecord[] = [];

  for (const tool of tools) {
    if (!tool.enabled || !tool.showInLauncher) continue;
    if (!hasQuery && hasAppCtx && !matchesAppAndUrlRules(tool.contextRules, options)) {
      continue;
    }
    const mode = effectiveToolScopeMode(tool);
    if (mode === "project_bound") {
      if (activePid) {
        matchedProject.push(tool);
      } else if (hasQuery) {
        otherActiveProjects.push(tool);
      }
      continue;
    }
    const pid = mode === "project" ? tool.projectId : undefined;
    const proj = pid ? projectsById.get(pid) : undefined;
    if (!proj) {
      globalItems.push(tool);
      continue;
    }
    if (proj.archived) continue;
    if (activePid && proj.id === activePid) {
      matchedProject.push(tool);
    } else if (hasQuery) {
      otherActiveProjects.push(tool);
    }
  }

  return [...matchedProject, ...globalItems, ...otherActiveProjects];
}

/**
 * Selects playbooks for Flash Dispatch (`ContextPanel` & Launcher `/`):
 * - Without a search query or matched project: global playbooks (filtered by App/URL rules when context is present).
 * - With a matched project: matched project playbooks prioritized before global playbooks.
 * - With a search query (Launcher `/...`): global playbooks + active project playbooks (unrestricted by App/URL so explicit search always finds them).
 */
export function selectPlaybooksForFlash(
  playbooks: readonly QuickAction[],
  projects: readonly TaskProject[],
  options: {
    query?: string;
    activeProjectId?: string | null;
    appName?: string | null;
    appId?: string | null;
    pageUrl?: string | null;
  } = {},
): QuickAction[] {
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const hasQuery = Boolean(options.query?.trim());
  const activePid = options.activeProjectId?.trim() || "";
  const hasAppCtx = Boolean(options.appName || options.appId || options.pageUrl);

  const matchedProject: QuickAction[] = [];
  const globalItems: QuickAction[] = [];
  const otherActiveProjects: QuickAction[] = [];

  for (const pb of playbooks) {
    if (!hasQuery && hasAppCtx && !matchesAppAndUrlRules({ apps: pb.matchApps, urlPatterns: pb.matchUrlPatterns }, options)) {
      continue;
    }
    const pid = pb.isBuiltin ? undefined : pb.projectId;
    const proj = pid ? projectsById.get(pid) : undefined;
    if (!proj) {
      globalItems.push(pb);
      continue;
    }
    if (proj.archived) continue;
    if (activePid && proj.id === activePid) {
      matchedProject.push(pb);
    } else if (hasQuery) {
      otherActiveProjects.push(pb);
    }
  }

  return [...matchedProject, ...globalItems, ...otherActiveProjects];
}

/**
 * Selects enabled micro-tools eligible for ContextPanel matching.
 * Includes matched project's dedicated tools + `project_bound` tools when `activeProjectId` matches,
 * excludes other/archived projects, and respects optional App/URL contextRules.
 */
export function selectToolsForContextPanel(
  tools: readonly ToolRegistryRecord[],
  projects: readonly TaskProject[],
  options: {
    activeProjectId?: string | null;
    appName?: string | null;
    appId?: string | null;
    pageUrl?: string | null;
  } = {},
): ToolRegistryRecord[] {
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const activePid = options.activeProjectId?.trim() || "";
  const hasAppCtx = Boolean(options.appName || options.appId || options.pageUrl);

  const matchedProject: ToolRegistryRecord[] = [];
  const globalItems: ToolRegistryRecord[] = [];

  for (const tool of tools) {
    if (!tool.enabled) continue;
    if (hasAppCtx && !matchesAppAndUrlRules(tool.contextRules, options)) {
      continue;
    }
    const mode = effectiveToolScopeMode(tool);
    if (mode === "project_bound") {
      if (activePid) matchedProject.push(tool);
      continue;
    }
    const pid = mode === "project" ? tool.projectId : undefined;
    const proj = pid ? projectsById.get(pid) : undefined;
    if (!proj) {
      globalItems.push(tool);
      continue;
    }
    if (proj.archived) continue;
    if (activePid && proj.id === activePid) {
      matchedProject.push(tool);
    }
  }

  return [...matchedProject, ...globalItems];
}
