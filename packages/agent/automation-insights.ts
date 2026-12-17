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
  estimatedSavingsLabel: string;
}

/**
 * Pure 0-Token analyzer scanning schedules & watchers to detect high-frequency or repetitive LLM wakes
 * that would benefit from a 0-Token pre-filter micro-tool gate (`toolGateMode: "on_change"`).
 */
export interface AutomationHistorySample {
  title: string;
  status: string;
  error?: string;
}

export function analyzeAutomationOptimizationInsights(params: {
  schedules: readonly TaskSchedule[];
  watchers?: readonly FolderWatcher[];
  githubWatchers?: readonly GitHubWatcher[];
  historyByScheduleId?: Record<string, readonly AutomationHistorySample[]>;
}): AutomationOptimizationInsight[] {
  const insights: AutomationOptimizationInsight[] = [];
  const historyMap = params.historyByScheduleId ?? {};

  for (const sched of params.schedules) {
    if (!sched.enabled) continue;
    const isHighFreq = sched.cadence === "hourly" || sched.cadence === "daily" || sched.cadence === "weekdays";
    const history = historyMap[sched.id] ?? [];
    const hasTool = Boolean(sched.toolId && sched.toolId.trim());
    const gateMode = sched.toolGateMode ?? "always";

    // Case 1: High-frequency schedule without any 0-Token pre-filter tool
    if (isHighFreq && !hasTool) {
      const repeatCount = countSimilarRecentOutputs(history);
      if (sched.cadence === "hourly" || repeatCount >= 2 || history.length >= 3) {
        insights.push({
          id: `ins:gate:${sched.id}`,
          targetType: "schedule",
          targetId: sched.id,
          targetTitle: sched.title,
          severity: sched.cadence === "hourly" ? "high" : "medium",
          kind: "add_zero_token_gate",
          title: `为「${sched.title}」挂载 0-Token 预筛小工具`,
          description: repeatCount >= 2
            ? `最近 ${history.length} 次运行中有 ${repeatCount} 次结论高度重复，挂载本地预筛小工具（仅变化时唤醒大模型）可大幅节省 Token。`
            : `高频定时任务每次都会直接唤醒大模型，建议先用 0-Token 预筛脚本做本地数据拉取与变化检测。`,
          estimatedSavingsLabel: sched.cadence === "hourly" ? "预计省流 70%~90%" : "预计省流 40%~70%",
        });
      }
    }

    // Case 2: Has a pre-filter tool attached, but gateMode is still "always"
    if (hasTool && gateMode === "always") {
      insights.push({
        id: `ins:mode:${sched.id}`,
        targetType: "schedule",
        targetId: sched.id,
        targetTitle: sched.title,
        severity: "medium",
        kind: "switch_on_change_gate",
        title: `将「${sched.title}」的两段式门控切换为“仅变化时唤醒”`,
        description: "该日程已绑定预筛小工具，但门控模式仍为“每次都唤醒大模型”，切换为 on_change 可在结果无变化时 0 Token 跳过。",
        estimatedSavingsLabel: "预计省流 50%+",
      });
    }

    // Case 3: External push configured without onlyNotifyOnChange
    if (sched.notifyConnectorBindingId && !sched.onlyNotifyOnChange && isHighFreq) {
      insights.push({
        id: `ins:notify:${sched.id}`,
        targetType: "schedule",
        targetId: sched.id,
        targetTitle: sched.title,
        severity: "low",
        kind: "enable_change_only_notify",
        title: `开启「${sched.title}」的“仅变化时推送”防打扰`,
        description: "该高频日程已配置外部消息推送，开启“仅变化时推送”可避免在无新增进展时重复发消息。",
        estimatedSavingsLabel: "减少重复推送打扰",
      });
    }
  }

  for (const w of params.watchers ?? []) {
    if (!w.enabled) continue;
    if (w.toolId && (w.toolGateMode ?? "always") === "always") {
      insights.push({
        id: `ins:watcher-gate:${w.id}`,
        targetType: "folder_watcher",
        targetId: w.id,
        targetTitle: w.title,
        severity: "medium",
        kind: "switch_on_change_gate",
        title: `将文件监听「${w.title}」切换为 on_non_empty / on_change 门控`,
        description: "已绑定本地预处理工具，开启条件门控后可在非目标文件变更时 0 Token 跳过。",
        estimatedSavingsLabel: "减少无效唤醒",
      });
    }
  }

  return insights.sort((a, b) => {
    const rank = { high: 0, medium: 1, low: 2 };
    return rank[a.severity] - rank[b.severity];
  });
}

function countSimilarRecentOutputs(history: readonly AutomationHistorySample[]): number {
  const summaries = history
    .map((h) => `${h.status}:${(h.error ?? h.title ?? "").trim().toLowerCase().replace(/\d+/g, "#")}`)
    .filter((s) => s.length >= 6);
  if (summaries.length < 2) return 0;
  let repeats = 0;
  for (let i = 1; i < summaries.length; i += 1) {
    if (summaries[i] === summaries[i - 1]) repeats += 1;
  }
  return repeats;
}
