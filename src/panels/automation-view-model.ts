import type {
  AutomationRuleKind,
  AutomationTaskSource,
  FolderWatcher,
  GitHubWatcher,
  GitHubWatchEventType,
  GitHubWatchReplyMode,
  MatterSummary,
  QuickAction,
  SignalFlowRule,
  SignalSourceKind,
  SignalTargetConfig,
  TaskProject,
  TaskSchedule,
} from "../../packages/agent/protocol.ts";
import { resolveMatterInteractionState } from "../shared/matter-disposition.ts";
import { describeScheduleRule } from "../shared/schedule-helpers.ts";

export type AutomationTab = "rules" | "shortcuts";
export type AutomationStageViewMode = "tasks" | "config";

export interface AutomationsNavActivity {
  readonly status: "idle" | "running" | "attention";
  readonly runningCount: number;
  readonly attentionCount: number;
  readonly tooltipSuffix: string;
}

export function resolveInitialAutomationStageView(ruleCount: number): AutomationStageViewMode {
  return ruleCount === 0 ? "config" : "tasks";
}

export function summarizeAutomationsNavActivity(
  matters: readonly MatterSummary[],
): AutomationsNavActivity {
  let runningCount = 0;
  let attentionCount = 0;
  for (const m of matters) {
    if (!getMatterAutomationSource(m)) continue;
    const state = resolveMatterInteractionState(m);
    if (state === "closed") continue;
    const isUrgentFailure = m.matterPhase === "needs_boss"
      || m.matterPhase === "interrupted"
      || m.task.status === "failed";
    if (state === "awaiting_approval" || isUrgentFailure) {
      attentionCount += 1;
    } else if (state === "in_progress") {
      runningCount += 1;
    }
  }
  const status: AutomationsNavActivity["status"] = attentionCount > 0
    ? "attention"
    : runningCount > 0
      ? "running"
      : "idle";
  const parts: string[] = [];
  if (attentionCount > 0) parts.push(`${attentionCount} 项待处理`);
  if (runningCount > 0) parts.push(`${runningCount} 项运行中`);
  return {
    status,
    runningCount,
    attentionCount,
    tooltipSuffix: parts.join(" · "),
  };
}

export function formatAutomationRuleKey(kind: AutomationRuleKind, ruleId: string): string {
  return `${kind}:${ruleId}`;
}

export function parseAutomationRuleKey(
  key: string | null | undefined,
): { kind: AutomationRuleKind; ruleId: string } | null {
  if (!key) return null;
  const trimmed = key.trim();
  if (trimmed.startsWith("schedule:")) {
    const ruleId = trimmed.slice("schedule:".length);
    return ruleId ? { kind: "schedule", ruleId } : null;
  }
  if (trimmed.startsWith("watcher:")) {
    const ruleId = trimmed.slice("watcher:".length);
    return ruleId ? { kind: "watcher", ruleId } : null;
  }
  if (trimmed.startsWith("github_watcher:")) {
    const ruleId = trimmed.slice("github_watcher:".length);
    return ruleId ? { kind: "github_watcher", ruleId } : null;
  }
  if (trimmed.startsWith("github:")) {
    const ruleId = trimmed.slice("github:".length);
    return ruleId ? { kind: "github_watcher", ruleId } : null;
  }
  if (trimmed.startsWith("signal_flow:")) {
    const ruleId = trimmed.slice("signal_flow:".length);
    return ruleId ? { kind: "signal_flow", ruleId } : null;
  }
  return null;
}

export function formatAutomationRuleKindLabel(kind: AutomationRuleKind): string {
  switch (kind) {
    case "schedule": return "定时执行";
    case "watcher": return "文件夹监听";
    case "github_watcher": return "GitHub 监听";
    case "signal_flow": return "事件触发";
  }
}

export function formatSignalSourceKindLabel(kind: SignalSourceKind): string {
  switch (kind) {
    case "feishu_bitable": return "飞书多维表格";
    case "connector_event": return "外部渠道消息";
    case "micro_tool": return "小工具轮询";
    case "github_repo": return "GitHub 仓库";
    case "web_url": return "网页变更";
    case "folder": return "本地目录";
    case "webhook": return "Webhook 回调";
  }
}

export function formatSignalTargetKindLabel(kind: SignalTargetConfig["kind"]): string {
  switch (kind) {
    case "run_micro_tool": return "0-Token 小工具";
    case "create_matter": return "新建任务";
    case "wake_or_create_matter": return "续接/新建任务";
    case "write_knowledge": return "写入知识库/记忆";
    case "execute_action": return "触发外部动作";
  }
}

export function getMatterAutomationSource(
  matter: Pick<MatterSummary, "task">,
): AutomationTaskSource | null {
  if (matter.task.automationSource) return matter.task.automationSource;
  if (matter.task.scheduleId) {
    return { kind: "schedule", ruleId: matter.task.scheduleId };
  }
  return null;
}

export function getMatterAutomationRuleKey(
  matter: Pick<MatterSummary, "task">,
): string | null {
  const source = getMatterAutomationSource(matter);
  return source ? formatAutomationRuleKey(source.kind, source.ruleId) : null;
}

export function mergeAutomationTriggeredMatters(
  liveMatters: readonly MatterSummary[],
  fetchedMatters: readonly MatterSummary[],
): MatterSummary[] {
  const byId = new Map<string, MatterSummary>();
  for (const m of fetchedMatters) {
    if (getMatterAutomationSource(m)) {
      byId.set(m.task.id, m);
    }
  }
  // Prefer liveMatters so streaming status / unread / activeAsyncCommands stay fresh.
  for (const m of liveMatters) {
    if (getMatterAutomationSource(m)) {
      byId.set(m.task.id, m);
    }
  }
  return Array.from(byId.values()).sort((a, b) => {
    const aTime = a.task.scheduledAt ?? a.task.createdAt;
    const bTime = b.task.scheduledAt ?? b.task.createdAt;
    if (aTime !== bTime) return bTime - aTime;
    return b.task.updatedAt - a.task.updatedAt;
  });
}

export function filterAutomationTriggeredMatters(params: {
  matters: readonly MatterSummary[];
  selectedRuleKey?: string | null;
  projectFilter?: string;
  validProjectIds?: ReadonlySet<string>;
  agentFilter?: string;
  searchQuery?: string;
  ruleTitlesByKey?: ReadonlyMap<string, string>;
  agentNamesById?: ReadonlyMap<string, string>;
  projectNamesById?: ReadonlyMap<string, string>;
}): MatterSummary[] {
  const {
    matters,
    selectedRuleKey = null,
    projectFilter = "all",
    validProjectIds,
    agentFilter = "all",
    searchQuery = "",
    ruleTitlesByKey,
    agentNamesById,
    projectNamesById,
  } = params;
  const query = searchQuery.trim().toLowerCase();
  return matters.filter((m) => {
    const ruleKey = getMatterAutomationRuleKey(m);
    if (!ruleKey) return false;
    if (selectedRuleKey && ruleKey !== selectedRuleKey) return false;
    if (projectFilter === "unassigned") {
      if (m.task.projectId && (!validProjectIds || validProjectIds.has(m.task.projectId))) {
        return false;
      }
    } else if (projectFilter !== "all") {
      if (m.task.projectId !== projectFilter) return false;
    }
    if (agentFilter !== "all") {
      if (m.ownerAgentId !== agentFilter && !m.collaboratorIds.includes(agentFilter)) {
        return false;
      }
    }
    if (query) {
      const ruleTitle = ruleTitlesByKey?.get(ruleKey) ?? "";
      const ownerName = agentNamesById?.get(m.ownerAgentId) ?? "";
      const projectName = m.task.projectId ? (projectNamesById?.get(m.task.projectId) ?? "") : "";
      const haystacks = [
        m.task.title,
        m.bossSummary,
        m.task.error ?? "",
        ruleTitle,
        ownerName,
        projectName,
      ];
      if (!haystacks.some((s) => s.toLowerCase().includes(query))) {
        return false;
      }
    }
    return true;
  });
}

export function countAutomationMattersByRule(
  matters: readonly MatterSummary[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const m of matters) {
    const key = getMatterAutomationRuleKey(m);
    if (!key) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export function formatAutomationTriggerTime(timestampMs: number, nowMs = Date.now()): string {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date(nowMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const hm = `${hh}:${mm}`;
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayDiff = Math.round((startOfToday - startOfDate) / 86_400_000);
  if (dayDiff === 0) return `今天 ${hm}`;
  if (dayDiff === 1) return `昨天 ${hm}`;
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日 ${hm}`;
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${hm}`;
}

export interface AutomationStarterScenario {
  readonly id: string;
  readonly kind: "schedule" | "watcher" | "signal_flow";
  readonly badge: string;
  readonly title: string;
  readonly description: string;
  readonly prompt: string;
}

export type UnifiedAutomationRule =
  | { readonly kind: "schedule"; readonly id: string; readonly enabled: boolean; readonly schedule: TaskSchedule }
  | { readonly kind: "watcher"; readonly id: string; readonly enabled: boolean; readonly watcher: FolderWatcher }
  | { readonly kind: "github_watcher"; readonly id: string; readonly enabled: boolean; readonly githubWatcher: GitHubWatcher }
  | { readonly kind: "signal_flow"; readonly id: string; readonly enabled: boolean; readonly flow: SignalFlowRule };

const BASE_STARTER_SCENARIOS: readonly AutomationStarterScenario[] = [
  {
    id: "feishu-bitable-flow",
    kind: "signal_flow",
    badge: "连线流",
    title: "飞书表格自动接单并收尾回写",
    description: "定时增量检测飞书多维表格中待排查记录，去重立项修复并在你拍板后回写状态",
    prompt: "盯住飞书多维表格里状态为待排查的记录，自动建任务修复并在收尾时提 PR 并把状态改为待验证",
  },
  {
    id: "morning-brief",
    kind: "schedule",
    badge: "定时执行",
    title: "每日动态简报",
    description: "每个工作日 9:00 汇总昨日重要动态并整理成简报",
    prompt: "每个工作日早上 9:00 汇总昨日重要动态并整理成简报",
  },
  {
    id: "invoice-watch",
    kind: "watcher",
    badge: "文件夹触发",
    title: "新发票自动提取",
    description: "下载文件夹出现新 PDF 发票时，自动提取金额与明细",
    prompt: "监听下载文件夹出现新 PDF 发票时自动提取金额和明细",
  },
];

export function buildAutomationStarterScenarios(projectName?: string | null): readonly AutomationStarterScenario[] {
  const cleanProject = typeof projectName === "string" ? projectName.trim() : "";
  if (!cleanProject) return BASE_STARTER_SCENARIOS;
  return [
    {
      id: "project-weekly-digest",
      kind: "schedule",
      badge: "定时执行",
      title: "项目周报汇总",
      description: `每周一 9:30 梳理「${cleanProject}」上周进展与下周重点`,
      prompt: `每周一早上 9:30 梳理项目「${cleanProject}」上周工作进展并生成周报`,
    },
    BASE_STARTER_SCENARIOS[1]!,
    BASE_STARTER_SCENARIOS[2]!,
  ];
}

export function formatWatcherFolderLabel(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "指定文件夹";
  const lower = trimmed.toLowerCase();
  if (lower === "~/downloads" || /\/downloads$/i.test(trimmed)) return "下载文件夹";
  if (lower === "~/desktop" || /\/desktop$/i.test(trimmed)) return "桌面";
  if (lower === "~/documents" || /\/documents$/i.test(trimmed)) return "文档文件夹";
  if (lower === "~/pictures" || /\/pictures$/i.test(trimmed)) return "图片文件夹";
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || trimmed;
}

export function formatWatcherExtensionsLabel(extensions: readonly string[] | undefined): string {
  if (!extensions || extensions.length === 0) return "全部文件";
  const cleaned = extensions
    .map((ext) => ext.trim().replace(/^\*\./, "").replace(/^\./, "").toUpperCase())
    .filter(Boolean);
  if (cleaned.length === 0) return "全部文件";
  if (cleaned.length <= 2) return cleaned.join(" / ");
  return `${cleaned.slice(0, 2).join(" / ")} 等 ${cleaned.length} 类`;
}

export function formatGitHubWatchEventsLabel(events?: readonly GitHubWatchEventType[]): string {
  const labels: Record<GitHubWatchEventType, string> = {
    issues_opened: "新 Issue",
    issue_comments: "Issue 评论",
    pr_opened: "新 PR",
    pr_comments: "PR 评论",
  };
  const out = (events ?? []).map((e) => labels[e]).filter(Boolean);
  return out.length ? out.join(" / ") : "Issue 动态";
}

export function formatGitHubReplyModeLabel(mode: GitHubWatchReplyMode): string {
  switch (mode) {
    case "auto_reply": return "自动回复";
    case "notify_only": return "仅分析提醒";
    default: return "审批后回复";
  }
}

export function sortUnifiedAutomationRules(
  schedules: readonly TaskSchedule[],
  watchers: readonly FolderWatcher[],
  githubWatchers: readonly GitHubWatcher[] = [],
  signalFlows: readonly SignalFlowRule[] = [],
): UnifiedAutomationRule[] {
  const items: UnifiedAutomationRule[] = [
    ...signalFlows.map((flow) => ({
      kind: "signal_flow" as const,
      id: `signal_flow:${flow.id}`,
      enabled: Boolean(flow.enabled),
      flow,
    })),
    ...schedules.map((schedule) => ({
      kind: "schedule" as const,
      id: `schedule:${schedule.id}`,
      enabled: Boolean(schedule.enabled),
      schedule,
    })),
    ...watchers.map((watcher) => ({
      kind: "watcher" as const,
      id: `watcher:${watcher.id}`,
      enabled: Boolean(watcher.enabled),
      watcher,
    })),
    ...githubWatchers.map((githubWatcher) => ({
      kind: "github_watcher" as const,
      id: `github_watcher:${githubWatcher.id}`,
      enabled: Boolean(githubWatcher.enabled),
      githubWatcher,
    })),
  ];
  const ruleTime = (rule: UnifiedAutomationRule): number => {
    if (rule.kind === "signal_flow") return rule.flow.updatedAt ?? rule.flow.createdAt ?? 0;
    if (rule.kind === "schedule") return rule.schedule.updatedAt ?? rule.schedule.createdAt ?? 0;
    if (rule.kind === "watcher") return rule.watcher.updatedAt ?? rule.watcher.createdAt ?? 0;
    return rule.githubWatcher.updatedAt ?? rule.githubWatcher.createdAt ?? 0;
  };
  const ruleTitle = (rule: UnifiedAutomationRule): string => {
    if (rule.kind === "signal_flow") return rule.flow.title;
    if (rule.kind === "schedule") return rule.schedule.title;
    if (rule.kind === "watcher") return rule.watcher.title;
    return rule.githubWatcher.title;
  };
  return items.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    const diff = ruleTime(b) - ruleTime(a);
    if (diff !== 0) return diff;
    return ruleTitle(a).localeCompare(ruleTitle(b), "zh-CN");
  });
}

export function getUnifiedAutomationRuleTitle(rule: UnifiedAutomationRule): string {
  if (rule.kind === "signal_flow") {
    return rule.flow.title.trim() || `${formatSignalSourceKindLabel(rule.flow.source.kind)}连线流`;
  }
  if (rule.kind === "schedule") {
    return rule.schedule.title.trim() || rule.schedule.text.trim() || "定时任务";
  }
  if (rule.kind === "watcher") {
    return rule.watcher.title.trim() || formatWatcherFolderLabel(rule.watcher.folderPath) || "文件夹监听";
  }
  return rule.githubWatcher.title.trim() || rule.githubWatcher.repo.trim() || "GitHub 监听";
}

export function getUnifiedAutomationRuleProjectId(rule: UnifiedAutomationRule): string | undefined {
  if (rule.kind === "signal_flow") return rule.flow.projectId || undefined;
  if (rule.kind === "schedule") return rule.schedule.projectId || undefined;
  if (rule.kind === "watcher") return rule.watcher.projectId || undefined;
  return rule.githubWatcher.projectId || undefined;
}

export function formatAutomationRuleRailSubtitle(rule: UnifiedAutomationRule): string {
  let summary = "";
  if (rule.kind === "signal_flow") {
    summary = `${formatSignalSourceKindLabel(rule.flow.source.kind)} → ${formatSignalTargetKindLabel(rule.flow.target.kind)}`;
  } else if (rule.kind === "schedule") {
    summary = describeScheduleRule(rule.schedule);
  } else if (rule.kind === "watcher") {
    summary = `${formatWatcherFolderLabel(rule.watcher.folderPath)} · ${formatWatcherExtensionsLabel(rule.watcher.extensions)}`;
  } else {
    summary = `${rule.githubWatcher.repo} · ${formatGitHubWatchEventsLabel(rule.githubWatcher.events)}`;
  }
  return rule.enabled ? summary : `${summary} · 已暂停`;
}

export function filterUnifiedAutomationRules(params: {
  rules: readonly UnifiedAutomationRule[];
  query?: string;
  projectsById?: ReadonlyMap<string, TaskProject>;
  agentNamesById?: ReadonlyMap<string, string>;
}): UnifiedAutomationRule[] {
  const { rules, query = "", projectsById, agentNamesById } = params;
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...rules];
  return rules.filter((rule) => {
    const projectId = getUnifiedAutomationRuleProjectId(rule);
    const projectName = projectId ? (projectsById?.get(projectId)?.name ?? "") : "";
    const targetAgentId = rule.kind === "signal_flow"
      ? (rule.flow.target.kind === "create_matter" || rule.flow.target.kind === "wake_or_create_matter"
        ? rule.flow.target.ownerAgentId
        : rule.flow.target.kind === "write_knowledge"
          ? rule.flow.target.agentId
          : undefined)
      : rule.kind === "schedule"
        ? rule.schedule.targetAgentId
        : rule.kind === "watcher"
          ? rule.watcher.targetAgentId
          : rule.githubWatcher.targetAgentId;
    const agentName = targetAgentId ? (agentNamesById?.get(targetAgentId) ?? "") : "";
    const haystacks: string[] = [
      getUnifiedAutomationRuleTitle(rule),
      formatAutomationRuleKindLabel(rule.kind),
      projectName,
      agentName,
    ];
    if (rule.kind === "signal_flow") {
      haystacks.push(
        rule.flow.description ?? "",
        formatSignalSourceKindLabel(rule.flow.source.kind),
        formatSignalTargetKindLabel(rule.flow.target.kind),
      );
    } else if (rule.kind === "schedule") {
      haystacks.push(rule.schedule.text);
    } else if (rule.kind === "watcher") {
      haystacks.push(rule.watcher.folderPath, rule.watcher.promptTemplate);
    } else {
      haystacks.push(rule.githubWatcher.repo, rule.githubWatcher.promptTemplate);
    }
    return haystacks.some((s) => s.toLowerCase().includes(normalized));
  });
}

export interface AutomationSidebarProjectGroup {
  readonly project: TaskProject;
  readonly rules: readonly UnifiedAutomationRule[];
}

export function partitionAutomationRulesForSidebar(params: {
  rules: readonly UnifiedAutomationRule[];
  projects: readonly TaskProject[];
  includeArchivedDisabled?: boolean;
}): {
  globalRules: UnifiedAutomationRule[];
  projectGroups: AutomationSidebarProjectGroup[];
} {
  const { rules, projects, includeArchivedDisabled = false } = params;
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const globalRules: UnifiedAutomationRule[] = [];
  const rulesByProjectId = new Map<string, UnifiedAutomationRule[]>();

  for (const rule of rules) {
    const pid = getUnifiedAutomationRuleProjectId(rule);
    const proj = pid ? projectsById.get(pid) : undefined;
    if (!proj) {
      globalRules.push(rule);
      continue;
    }
    if (proj.archived && !rule.enabled && !includeArchivedDisabled) {
      continue;
    }
    const bucket = rulesByProjectId.get(proj.id) ?? [];
    bucket.push(rule);
    rulesByProjectId.set(proj.id, bucket);
  }

  const orderedProjects = [
    ...projects.filter((p) => !p.archived),
    ...projects.filter((p) => p.archived),
  ];
  const projectGroups: AutomationSidebarProjectGroup[] = [];
  for (const proj of orderedProjects) {
    const groupRules = rulesByProjectId.get(proj.id);
    if (groupRules && groupRules.length > 0) {
      projectGroups.push({ project: proj, rules: groupRules });
    }
  }

  return { globalRules, projectGroups };
}

export function summarizePlaybookCopy(pb: Pick<QuickAction, "description" | "promptTemplate">): string {
  const desc = pb.description?.trim() ?? "";
  if (desc) return desc;
  const fallback = (pb.promptTemplate ?? "")
    .replace(/\{\{\s*[^}]+\s*\}\}/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return fallback || "一键运行的常用指令";
}

export type ShortcutCategory = "text" | "image" | "file" | "folder";
export type ShortcutCategoryFilter = "all" | ShortcutCategory;

export function classifyShortcutCategory(
  pb: Pick<QuickAction, "acceptsInput">,
): ShortcutCategory {
  if (pb.acceptsInput === "image") return "image";
  if (pb.acceptsInput === "file") return "file";
  if (pb.acceptsInput === "folder") return "folder";
  return "text";
}

export function isDirectRunnableShortcut(
  pb: Pick<QuickAction, "acceptsInput">,
): boolean {
  return pb.acceptsInput !== "image" && pb.acceptsInput !== "file" && pb.acceptsInput !== "folder";
}

export function formatShortcutAcceptsLabel(
  acceptsInput?: QuickAction["acceptsInput"],
): string {
  switch (acceptsInput) {
    case "image":
      return "图片";
    case "file":
      return "文件";
    case "folder":
      return "文件夹";
    case "text":
      return "文本";
    case "none":
      return "无需输入";
    default:
      return "任意内容";
  }
}

export const SHORTCUT_FILE_EXTENSION_PRESETS: readonly WatcherExtensionPreset[] = [
  { label: "全部文件", value: "" },
  { label: "文档", value: ".pdf, .docx, .doc, .md, .txt" },
  { label: "表格", value: ".csv, .xlsx, .xls" },
  { label: "代码", value: ".ts, .tsx, .js, .jsx, .py, .rs, .go, .java, .json, .yaml, .yml" },
] as const;

export function parseShortcutExtensions(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(/[,，\s]+/)) {
    const clean = part.trim().toLowerCase().replace(/^\*\./, ".").replace(/^\.+/, "");
    if (!clean || clean.length > 15 || !/^[a-z0-9][a-z0-9._+-]*$/.test(clean)) continue;
    const ext = `.${clean}`;
    if (seen.has(ext)) continue;
    seen.add(ext);
    out.push(ext);
  }
  return out;
}

export function formatShortcutExtensionsChip(extensions: readonly string[] | undefined): string {
  if (!extensions || extensions.length === 0) return "";
  const matchedPreset = SHORTCUT_FILE_EXTENSION_PRESETS.find(
    (p) => p.value && normalizeExtensionListKey(p.value) === normalizeExtensionListKey(extensions.join(",")),
  );
  if (matchedPreset) return matchedPreset.label;
  return formatWatcherExtensionsLabel(extensions);
}

export interface WatcherExtensionPreset {
  readonly label: string;
  readonly value: string;
}

export const WATCHER_EXTENSION_PRESETS: readonly WatcherExtensionPreset[] = [
  { label: "全部文件", value: "" },
  { label: "PDF 文档", value: ".pdf, .docx, .md, .txt" },
  { label: "图片", value: ".png, .jpg, .jpeg, .webp" },
  { label: "表格", value: ".csv, .xlsx, .xls" },
] as const;

export function normalizeExtensionListKey(raw: string): string {
  return raw
    .split(/[,，\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .map((s) => (s.startsWith(".") ? s : `.${s}`))
    .join(",");
}

export function isPresetWatcherExtensions(raw: string): boolean {
  const key = normalizeExtensionListKey(raw);
  return WATCHER_EXTENSION_PRESETS.some((preset) => normalizeExtensionListKey(preset.value) === key);
}

export function deriveScheduleTitle(rawTitle: string, rawText: string, fallbackToolTitle?: string): string {
  const title = rawTitle.trim();
  if (title) return title;
  const cleaned = rawText
    .replace(/\{\{\s*[^}]+\s*\}\}/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned) {
    const firstSentence = cleaned.split(/[。！？\n]/)[0]?.trim() || cleaned;
    return firstSentence.length > 24 ? `${firstSentence.slice(0, 24)}…` : firstSentence;
  }
  if (fallbackToolTitle?.trim()) return `定时运行 ${fallbackToolTitle.trim()}`;
  return "";
}

export function deriveWatcherTitle(rawTitle: string, rawFolderPath: string): string {
  const title = rawTitle.trim();
  if (title) return title;
  if (!rawFolderPath.trim()) return "";
  return `监听 ${formatWatcherFolderLabel(rawFolderPath)}`;
}

export function countScheduleAdvancedOptions(opts: {
  notifyConnectorBindingId?: string;
  onlyNotifyOnChange?: boolean;
  playbookId?: string;
  toolId?: string;
}): number {
  let count = 0;
  if (opts.notifyConnectorBindingId?.trim()) count += 1;
  if (opts.onlyNotifyOnChange) count += 1;
  if (opts.playbookId?.trim()) count += 1;
  if (opts.toolId?.trim()) count += 1;
  return count;
}

export function countWatcherAdvancedOptions(opts: {
  extensionsText?: string;
  globPattern?: string;
  recursive?: boolean;
  notifyConnectorBindingId?: string;
  playbookId?: string;
  toolId?: string;
}): number {
  let count = 0;
  if (opts.extensionsText?.trim() && !isPresetWatcherExtensions(opts.extensionsText)) count += 1;
  if (opts.globPattern?.trim()) count += 1;
  if (opts.recursive) count += 1;
  if (opts.notifyConnectorBindingId?.trim()) count += 1;
  if (opts.playbookId?.trim()) count += 1;
  if (opts.toolId?.trim()) count += 1;
  return count;
}
