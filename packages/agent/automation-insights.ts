import type { FolderWatcher, GitHubWatcher, TaskSchedule } from "./protocol.ts";

export type AutomationInsightSeverity = "high" | "medium" | "low";

export interface AutomationOptimizationInsight {
  id: string;
  targetType: "schedule" | "folder_watcher" | "github_watcher";
  targetId: string;
  targetTitle: string;
  severity: AutomationInsightSeverity;
  kind: "add_zero_token_gate" | "enable_change_only_notify" | "switch_on_change_gate" | "high_frequency_review";
  title: string;
  description: string;
  /** Retained for older clients. Never a predicted cost saving. */
  estimatedSavingsLabel: string;
  /** Only a verified observation can offer a one-click change. */
  patch?: { onlyNotifyOnChange?: true; toolGateMode?: "on_change" };
  sampleCount?: number;
  revision?: string;
}

export interface AutomationHistorySample {
  title: string;
  status: string;
  error?: string;
}

export interface ScheduleObservation {
  sampleCount: number;
  duplicateNotifications?: number;
  duplicateAnalyses?: number;
  possibleMisses?: number;
}

/**
 * A task's title, status and error are not evidence about its result. Old clients
 * still receive configuration hints, but only host-verified history gets a patch.
 */
export function analyzeAutomationOptimizationInsights(params: {
  schedules: readonly TaskSchedule[];
  watchers?: readonly FolderWatcher[];
  githubWatchers?: readonly GitHubWatcher[];
  historyByScheduleId?: Record<string, readonly AutomationHistorySample[]>;
  observations?: ReadonlyMap<string, ScheduleObservation>;
  locale?: unknown;
}): AutomationOptimizationInsight[] {
  const insights: AutomationOptimizationInsight[] = [];
  const en = params.locale === "en-US";
  for (const schedule of params.schedules) {
    if (!schedule.enabled || schedule.cadence === "once" || schedule.setupRequired?.length) continue;
    const { id, title } = schedule;
    const stats = params.observations?.get(id);
    const repeated = stats && stats.sampleCount >= 3 ? stats.duplicateNotifications ?? 0 : 0;
    const redundant = stats && stats.sampleCount >= 3 && stats.possibleMisses === 0 ? stats.duplicateAnalyses ?? 0 : 0;
    const canFilter = !!schedule.toolId && (schedule.toolGateMode ?? "always") === "always";
    const base = { targetType: "schedule" as const, targetId: id, targetTitle: title, estimatedSavingsLabel: "" };
    // Offer at most one change. Notification filtering leaves the analysis intact.
    if (!schedule.onlyNotifyOnChange && stats && repeated >= 2) {
      insights.push({
        ...base, id: "ins:notify:" + id, kind: "enable_change_only_notify", severity: "medium",
        title: en ? `Notify only on changes to ${title}` : `「${title}」结果有变化时再提醒`,
        description: en ? `${repeated} of ${stats.sampleCount} recent checks had the same result as the previous check. All checks and processing continue with fewer notifications.`
          : `最近 ${stats.sampleCount} 次可核对的检查中，有 ${repeated} 次结果与上次相同。每次仍会检查和处理，只减少重复提醒。`,
        patch: { onlyNotifyOnChange: true }, sampleCount: stats.sampleCount,
      });
      continue;
    }
    if (canFilter && stats && redundant >= 2) {
      insights.push({
        ...base, id: "ins:mode:" + id, kind: "switch_on_change_gate", severity: "medium",
        title: en ? `Analyze ${title} when the tool result changes` : `「${title}」工具结果变化时再请伙伴分析`,
        description: en ? `${redundant} of ${stats.sampleCount} recent checks repeated both the tool result and the analysis. Review which tasks would be skipped.`
          : `最近 ${stats.sampleCount} 次可核对的检查中，有 ${redundant} 次工具结果与上次相同，分析结论也相同。请先核对可能跳过的任务。`,
        patch: { toolGateMode: "on_change" }, sampleCount: stats.sampleCount,
      });
      continue;
    }
    // Static configuration hints for legacy consumers only. No guessed ratios,
    // inferred duplicates or automatic edits, even for very frequent schedules.
    if (stats || params.historyByScheduleId?.[id]?.length) continue;
    if (!schedule.toolId && schedule.cadence === "hourly") {
      insights.push({
        ...base, id: "ins:gate:" + id, kind: "add_zero_token_gate", severity: "high",
        title: `「${title}」每小时检查一次`,
        description: "可以先用工具检查数据是否变化，再请伙伴分析。还没有可核对的工具结果。",
      });
    }
    if (canFilter) {
      insights.push({
        ...base, id: "ins:mode:" + id, kind: "switch_on_change_gate", severity: "low",
        title: `「${title}」可设置工具结果变化时再处理`,
        description: "请先核对哪些工具结果可以跳过。",
      });
    }
    if (schedule.notifyConnectorBindingId && !schedule.onlyNotifyOnChange) {
      insights.push({
        ...base, id: "ins:notify:" + id, kind: "enable_change_only_notify", severity: "low",
        title: `「${title}」可设置仅在结果变化时提醒`,
        description: "检查频率保持不变。还没有可核对的重复提醒记录。",
      });
    }
  }
  return insights.sort((a, b) => Number(!!b.patch) - Number(!!a.patch));
}
