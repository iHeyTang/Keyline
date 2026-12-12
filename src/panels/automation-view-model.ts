import type { FolderWatcher, QuickAction, TaskSchedule } from "../../packages/agent/protocol.ts";

export type AutomationTab = "rules" | "shortcuts";

export interface AutomationStarterScenario {
  readonly id: string;
  readonly kind: "schedule" | "watcher";
  readonly badge: string;
  readonly title: string;
  readonly description: string;
  readonly prompt: string;
}

export type UnifiedAutomationRule =
  | { readonly kind: "schedule"; readonly id: string; readonly enabled: boolean; readonly schedule: TaskSchedule }
  | { readonly kind: "watcher"; readonly id: string; readonly enabled: boolean; readonly watcher: FolderWatcher };

const BASE_STARTER_SCENARIOS: readonly AutomationStarterScenario[] = [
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
  {
    id: "evening-report",
    kind: "schedule",
    badge: "定时执行",
    title: "每日工作日报",
    description: "每晚 20:00 梳理今日进展与待办，生成简洁日报",
    prompt: "每晚 20:00 整理今日工作进展生成简洁日报",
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

export function sortUnifiedAutomationRules(
  schedules: readonly TaskSchedule[],
  watchers: readonly FolderWatcher[],
): UnifiedAutomationRule[] {
  const items: UnifiedAutomationRule[] = [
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
  ];
  return items.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    const aTime = a.kind === "schedule" ? (a.schedule.updatedAt ?? a.schedule.createdAt ?? 0) : (a.watcher.updatedAt ?? a.watcher.createdAt ?? 0);
    const bTime = b.kind === "schedule" ? (b.schedule.updatedAt ?? b.schedule.createdAt ?? 0) : (b.watcher.updatedAt ?? b.watcher.createdAt ?? 0);
    if (bTime !== aTime) return bTime - aTime;
    const aTitle = a.kind === "schedule" ? a.schedule.title : a.watcher.title;
    const bTitle = b.kind === "schedule" ? b.schedule.title : b.watcher.title;
    return aTitle.localeCompare(bTitle, "zh-CN");
  });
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
