import type { RepositoryWatcher, RepositoryWatchEventType, RepositoryWatchReplyMode } from "../plugins/watcher.ts";
import { message, repositoryProvider } from "../plugins/provider-ui.ts";
import { automationSource, automationSources } from "../plugins/automation.ts";
import type {
  AutomationRuleKind,
  AutomationTaskSource,
  BackgroundTask,
  FolderWatcher,
  MatterSummary,
  QuickAction,
  SignalFlowRule,
  SignalSourceKind,
  SignalTargetConfig,
  TaskProject,
  TaskSchedule,
} from "../../packages/agent/protocol.ts";
import { getIntlLocale, isEnglish, tr } from "../shared/i18n.ts";
import { isMatterUnseen, resolveMatterInteractionState } from "../shared/matter-disposition.ts";
import { describeScheduleRule } from "../shared/schedule-helpers.ts";

export type AutomationTab = "rules" | "shortcuts";
export type AutomationStageViewMode = "tasks" | "config";

export interface AutomationsNavActivity {
  readonly status: "idle" | "running" | "review" | "attention";
  readonly runningCount: number;
  readonly attentionCount: number;
  readonly reviewCount: number;
  readonly unseenReviewCount: number;
  readonly tooltipSuffix: string;
}

export function resolveInitialAutomationStageView(ruleCount: number): AutomationStageViewMode {
  return ruleCount === 0 ? "config" : "tasks";
}

export function isAutomationMatterNeedsAttention(matter: MatterSummary): boolean {
  if (
    matter.automationDelivery?.status === "failed"
    || matter.automationDelivery?.status === "unknown"
    || matter.task.status === "failed"
  ) {
    return true;
  }
  const state = resolveMatterInteractionState(matter);
  return state === "awaiting_approval" || state === "needs_review";
}

export function summarizeAutomationsNavActivity(
  matters: readonly MatterSummary[],
): AutomationsNavActivity {
  let runningCount = 0;
  let attentionCount = 0;
  let reviewCount = 0;
  let unseenReviewCount = 0;
  for (const m of matters) {
    if (!getMatterAutomationSource(m)) continue;
    const state = resolveMatterInteractionState(m);
    if (state === "closed") continue;
    const isUrgentFailure = m.matterPhase === "needs_boss"
      || m.matterPhase === "interrupted"
      || m.task.status === "failed"
      || m.automationDelivery?.status === "failed"
      || m.automationDelivery?.status === "unknown";
    if (state === "awaiting_approval" || isUrgentFailure) {
      attentionCount += 1;
    } else if (state === "needs_review") {
      reviewCount += 1;
      if (isMatterUnseen(m)) {
        unseenReviewCount += 1;
      }
    } else if (state === "in_progress") {
      runningCount += 1;
    }
  }
  const status: AutomationsNavActivity["status"] = attentionCount > 0
    ? "attention"
    : unseenReviewCount > 0
      ? "review"
      : runningCount > 0
        ? "running"
        : "idle";
  const parts: string[] = [];
  if (attentionCount > 0) {
    parts.push(
      tr(
        "{count} 项待确认",
        attentionCount === 1 ? "{count} needs attention" : "{count} need attention",
        { count: attentionCount },
      ),
    );
  }
  if (unseenReviewCount > 0) {
    parts.push(
      tr(
        "{count} 项新结果",
        unseenReviewCount === 1 ? "{count} new result" : "{count} new results",
        { count: unseenReviewCount },
      ),
    );
  } else if (reviewCount > 0) {
    parts.push(
      tr(
        "{count} 项待处理",
        reviewCount === 1 ? "{count} pending review" : "{count} pending review",
        { count: reviewCount },
      ),
    );
  }
  if (runningCount > 0) {
    parts.push(tr("{count} 项运行中", "{count} running", { count: runningCount }));
  }
  return {
    status,
    runningCount,
    attentionCount,
    reviewCount,
    unseenReviewCount,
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

export function repositoryWatcherTitle(starter=false) {
  const ui=repositoryProvider();
  return ui ? message(starter ? ui.starter : ui.label) : tr("仓库监听","Repository Watcher");
}

export function formatAutomationRuleKindLabel(kind: AutomationRuleKind): string {
  switch (kind) {
    case "schedule": return tr("定时执行", "Scheduled");
    case "watcher": return tr("文件夹监听", "Folder Watcher");
    case "github_watcher": return repositoryWatcherTitle();
    case "signal_flow": return tr("事件触发", "Event Trigger");
  }
}

export function formatSignalSourceKindLabel(kind: SignalSourceKind): string {
  switch (kind) {
    default: return automationSource(kind)?.label() ?? kind;
    // The receiver can inspect a portable rule before installing its provider.
    case "feishu_bitable": return automationSource(kind)?.label() ?? tr("飞书多维表格", "Feishu Base");
    case "connector_event": return tr("外部渠道消息", "Channel Message");
    case "micro_tool": return tr("小工具轮询", "Micro-Tool Poll");
    case "web_url": return tr("网页变更", "Webpage Change");
    case "folder": return tr("本地目录", "Local Folder");
    case "webhook": return tr("Webhook 回调", "Webhook");
  }
}

export function formatSignalTargetKindLabel(kind: SignalTargetConfig["kind"]): string {
  switch (kind) {
    case "run_micro_tool": return tr("0-Token 小工具", "0-Token Micro-Tool");
    case "create_matter": return tr("新建任务", "Create Task");
    case "wake_or_create_matter": return tr("续接/新建任务", "Resume / Create Task");
    case "write_knowledge": return tr("写入知识库/记忆", "Write to Knowledge / Memory");
    case "execute_action": return tr("触发外部动作", "Trigger External Action");
  }
}

export function getMatterAutomationSource(
  matter: Pick<MatterSummary, "task"> & Partial<Pick<MatterSummary, "signalOrigin">>,
): AutomationTaskSource | null {
  if (matter.signalOrigin?.flowId) {
    return { kind: "signal_flow", ruleId: matter.signalOrigin.flowId };
  }
  if (matter.task.automationSource) return matter.task.automationSource;
  if (matter.task.scheduleId) {
    return { kind: "schedule", ruleId: matter.task.scheduleId };
  }
  return null;
}

export function getMatterAutomationRuleKey(
  matter: Pick<MatterSummary, "task"> & Partial<Pick<MatterSummary, "signalOrigin">>,
): string | null {
  const source = getMatterAutomationSource(matter);
  return source ? formatAutomationRuleKey(source.kind, source.ruleId) : null;
}

export function automationTaskHistoryRefreshKey(
  recentTasks: readonly BackgroundTask[],
  schedules: readonly TaskSchedule[],
  projectId?: string,
  ruleKey?: string | null,
): string {
  const inProject = (target?: string) => !projectId
    || (projectId === "__unassigned__" ? !target : projectId === target);
  const runStates = recentTasks.flatMap(task => {
    if ((task.taskKind && task.taskKind !== "matter") || !inProject(task.projectId)) return [];
    const key = getMatterAutomationRuleKey({ task });
    if (!key || (ruleKey && key !== ruleKey)) return [];
    return [[task.id, task.runId, task.status, task.matterPhase, task.disposition, task.finishedAt] as const];
  }).sort(([a], [b]) => a.localeCompare(b));
  const scheduleStates = schedules.flatMap(schedule => {
    if (!inProject(schedule.projectId) || (ruleKey && ruleKey !== formatAutomationRuleKey("schedule", schedule.id))) return [];
    return [[schedule.id, schedule.nextAt, schedule.updatedAt] as const];
  }).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([runStates, scheduleStates]);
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
      const receipt = byId.get(m.task.id)?.automationDelivery;
      byId.set(m.task.id, receipt && (!m.automationDelivery || receipt.updatedAt >= m.automationDelivery.updatedAt)
        ? { ...m, automationDelivery: receipt } : m);
    }
  }
  return Array.from(byId.values()).sort((a, b) => {
    const aTime = a.task.scheduledAt ?? a.task.createdAt;
    const bTime = b.task.scheduledAt ?? b.task.createdAt;
    if (aTime !== bTime) return bTime - aTime;
    if (a.task.id === b.task.id) return 0;
    return a.task.id < b.task.id ? 1 : -1;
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
  if (dayDiff === 0) return tr("今天 {hm}", "Today {hm}", { hm });
  if (dayDiff === 1) return tr("昨天 {hm}", "Yesterday {hm}", { hm });
  if (date.getFullYear() === now.getFullYear()) {
    if (isEnglish()) {
      const monthDay = new Intl.DateTimeFormat(getIntlLocale(), { month: "short", day: "numeric" }).format(date);
      return `${monthDay} ${hm}`;
    }
    return `${date.getMonth() + 1}月${date.getDate()}日 ${hm}`;
  }
  if (isEnglish()) {
    const fullDate = new Intl.DateTimeFormat(getIntlLocale(), { year: "numeric", month: "short", day: "numeric" }).format(date);
    return `${fullDate} ${hm}`;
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
  | { readonly kind: "github_watcher"; readonly id: string; readonly enabled: boolean; readonly repositoryWatcher: RepositoryWatcher }
  | { readonly kind: "signal_flow"; readonly id: string; readonly enabled: boolean; readonly flow: SignalFlowRule };

function getBaseStarterScenarios(): AutomationStarterScenario[] {
  return [
    ...automationSources.flatMap(source => source.starter ? [source.starter()] : []),
    {
      id: "morning-brief",
      kind: "schedule",
      badge: tr("定时执行", "Scheduled"),
      title: tr("每日动态简报", "Daily Digest"),
      description: tr(
        "每个工作日 9:00 汇总昨日重要动态并整理成简报",
        "Summarize yesterday's key updates into a brief every weekday at 9:00",
      ),
      prompt: tr(
        "每个工作日早上 9:00 汇总昨日重要动态并整理成简报",
        "Every weekday at 9:00 AM, summarize yesterday's key updates into a brief",
      ),
    },
    {
      id: "invoice-watch",
      kind: "watcher",
      badge: tr("文件夹触发", "Folder Trigger"),
      title: tr("新发票自动提取", "Auto-extract New Invoices"),
      description: tr(
        "下载文件夹出现新 PDF 发票时，自动提取金额与明细",
        "Automatically extract amounts and line items when new PDF invoices arrive in Downloads",
      ),
      prompt: tr(
        "监听下载文件夹出现新 PDF 发票时自动提取金额和明细",
        "Watch the Downloads folder for new PDF invoices and automatically extract amounts and line items",
      ),
    },
  ];
}

export function buildAutomationStarterScenarios(projectName?: string | null): readonly AutomationStarterScenario[] {
  const baseScenarios = getBaseStarterScenarios();
  const cleanProject = typeof projectName === "string" ? projectName.trim() : "";
  if (!cleanProject) return baseScenarios;
  return [
    {
      id: "project-weekly-digest",
      kind: "schedule",
      badge: tr("定时执行", "Scheduled"),
      title: tr("项目周报汇总", "Weekly Project Digest"),
      description: tr(
        "每周一 9:30 梳理「{project}」上周进展与下周重点",
        'Every Monday at 9:30, summarize last week\'s progress and next week\'s priorities for "{project}"',
        { project: cleanProject },
      ),
      prompt: tr(
        "每周一早上 9:30 梳理项目「{project}」上周工作进展并生成周报",
        'Every Monday at 9:30 AM, review last week\'s progress for project "{project}" and generate a weekly report',
        { project: cleanProject },
      ),
    },
    baseScenarios[1]!,
    baseScenarios[2]!,
  ];
}

export function formatWatcherFolderLabel(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return tr("指定文件夹", "Selected Folder");
  const lower = trimmed.toLowerCase();
  if (lower === "~/downloads" || /\/downloads$/i.test(trimmed)) return tr("下载文件夹", "Downloads");
  if (lower === "~/desktop" || /\/desktop$/i.test(trimmed)) return tr("桌面", "Desktop");
  if (lower === "~/documents" || /\/documents$/i.test(trimmed)) return tr("文档文件夹", "Documents");
  if (lower === "~/pictures" || /\/pictures$/i.test(trimmed)) return tr("图片文件夹", "Pictures");
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || trimmed;
}

export function formatWatcherExtensionsLabel(extensions: readonly string[] | undefined): string {
  if (!extensions || extensions.length === 0) return tr("全部文件", "All Files");
  const cleaned = extensions
    .map((ext) => ext.trim().replace(/^\*\./, "").replace(/^\./, "").toUpperCase())
    .filter(Boolean);
  if (cleaned.length === 0) return tr("全部文件", "All Files");
  if (cleaned.length <= 2) return cleaned.join(" / ");
  return tr("{head} 等 {count} 类", "{head} +{more} more", {
    head: cleaned.slice(0, 2).join(" / "),
    count: cleaned.length,
    more: cleaned.length - 2,
  });
}

export function formatRepositoryWatchEventsLabel(events?: readonly RepositoryWatchEventType[]): string {
  const labels=repositoryProvider()?.events;
  const out=(events??[]).map(key=>labels?.[key] ? message(labels[key]) : key);
  return out.length ? out.join(" / ") : tr("仓库动态","Repository Activity");
}

export function formatRepositoryReplyModeLabel(mode: RepositoryWatchReplyMode): string {
  const label = repositoryProvider()?.replyModes[mode];
  return label ? message(label) : mode;
}

export function sortUnifiedAutomationRules(
  schedules: readonly TaskSchedule[],
  watchers: readonly FolderWatcher[],
  repositoryWatchers: readonly RepositoryWatcher[] = [],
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
    ...repositoryWatchers.map((repositoryWatcher) => ({
      kind: "github_watcher" as const,
      id: `github_watcher:${repositoryWatcher.id}`,
      enabled: Boolean(repositoryWatcher.enabled),
      repositoryWatcher,
    })),
  ];
  const ruleTime = (rule: UnifiedAutomationRule): number => {
    if (rule.kind === "signal_flow") return rule.flow.updatedAt ?? rule.flow.createdAt ?? 0;
    if (rule.kind === "schedule") return rule.schedule.updatedAt ?? rule.schedule.createdAt ?? 0;
    if (rule.kind === "watcher") return rule.watcher.updatedAt ?? rule.watcher.createdAt ?? 0;
    return rule.repositoryWatcher.updatedAt ?? rule.repositoryWatcher.createdAt ?? 0;
  };
  const ruleTitle = (rule: UnifiedAutomationRule): string => {
    if (rule.kind === "signal_flow") return rule.flow.title;
    if (rule.kind === "schedule") return rule.schedule.title;
    if (rule.kind === "watcher") return rule.watcher.title;
    return rule.repositoryWatcher.title;
  };
  return items.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    const diff = ruleTime(b) - ruleTime(a);
    if (diff !== 0) return diff;
    return ruleTitle(a).localeCompare(ruleTitle(b), getIntlLocale());
  });
}

export function getUnifiedAutomationRuleTitle(rule: UnifiedAutomationRule): string {
  if (rule.kind === "signal_flow") {
    return rule.flow.title.trim() || tr("{source}连线流", "{source} Flow", {
      source: formatSignalSourceKindLabel(rule.flow.source.kind),
    });
  }
  if (rule.kind === "schedule") {
    return rule.schedule.title.trim() || rule.schedule.text.trim() || tr("定时任务", "Scheduled Task");
  }
  if (rule.kind === "watcher") {
    return rule.watcher.title.trim() || formatWatcherFolderLabel(rule.watcher.folderPath) || tr("文件夹监听", "Folder Watcher");
  }
  return rule.repositoryWatcher.title.trim() || rule.repositoryWatcher.repo.trim() || repositoryWatcherTitle();
}

export function getUnifiedAutomationRuleProjectId(rule: UnifiedAutomationRule): string | undefined {
  if (rule.kind === "signal_flow") return rule.flow.projectId || undefined;
  if (rule.kind === "schedule") return rule.schedule.projectId || undefined;
  if (rule.kind === "watcher") return rule.watcher.projectId || undefined;
  return rule.repositoryWatcher.projectId || undefined;
}

export function formatAutomationRuleRailSubtitle(rule: UnifiedAutomationRule): string {
  let summary = "";
  if (rule.kind === "signal_flow") {
    summary = `${formatSignalSourceKindLabel(rule.flow.source.kind)} → ${formatSignalTargetKindLabel(rule.flow.target.kind)}`;
  } else if (rule.kind === "schedule") {
    summary = describeScheduleRule(rule.schedule);
    if (rule.schedule.setupRequired?.length) return tr("{summary} · 待配置", "{summary} · Setup required", { summary });
  } else if (rule.kind === "watcher") {
    summary = `${formatWatcherFolderLabel(rule.watcher.folderPath)} · ${formatWatcherExtensionsLabel(rule.watcher.extensions)}`;
  } else {
    summary = `${rule.repositoryWatcher.repo} · ${formatRepositoryWatchEventsLabel(rule.repositoryWatcher.events)}`;
  }
  return rule.enabled ? summary : tr("{summary} · 已暂停", "{summary} · Paused", { summary });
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
          : rule.repositoryWatcher.targetAgentId;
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
      haystacks.push(rule.repositoryWatcher.repo, rule.repositoryWatcher.promptTemplate);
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
  return fallback || tr("一键运行的常用指令", "One-click Quick Action");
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
      return tr("图片", "Image");
    case "file":
      return tr("文件", "File");
    case "folder":
      return tr("文件夹", "Folder");
    case "text":
      return tr("文本", "Text");
    case "none":
      return tr("无需输入", "No Input");
    default:
      return tr("任意内容", "Any Content");
  }
}

export const SHORTCUT_FILE_EXTENSION_PRESETS: readonly WatcherExtensionPreset[] = [
  { get label() { return tr("全部文件", "All Files"); }, value: "" },
  { get label() { return tr("文档", "Documents"); }, value: ".pdf, .docx, .doc, .md, .txt" },
  { get label() { return tr("表格", "Spreadsheets"); }, value: ".csv, .xlsx, .xls" },
  { get label() { return tr("代码", "Code"); }, value: ".ts, .tsx, .js, .jsx, .py, .rs, .go, .java, .json, .yaml, .yml" },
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
  { get label() { return tr("全部文件", "All Files"); }, value: "" },
  { get label() { return tr("PDF 文档", "PDF & Docs"); }, value: ".pdf, .docx, .md, .txt" },
  { get label() { return tr("图片", "Images"); }, value: ".png, .jpg, .jpeg, .webp" },
  { get label() { return tr("表格", "Spreadsheets"); }, value: ".csv, .xlsx, .xls" },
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
  if (fallbackToolTitle?.trim()) return tr("定时运行 {title}", "Scheduled: {title}", { title: fallbackToolTitle.trim() });
  return "";
}

export function deriveWatcherTitle(rawTitle: string, rawFolderPath: string): string {
  const title = rawTitle.trim();
  if (title) return title;
  if (!rawFolderPath.trim()) return "";
  return tr("监听 {folder}", "Watch {folder}", { folder: formatWatcherFolderLabel(rawFolderPath) });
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
