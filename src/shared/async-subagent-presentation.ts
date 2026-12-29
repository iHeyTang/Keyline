import type {
  ActiveAsyncSubagentStep,
  ActiveAsyncSubagentSummary,
} from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

export interface AsyncSubagentInspectSnapshot {
  jobId: string;
  engine: string;
  providerId: string;
  providerName: string;
  providerPreset?: string;
  model?: string;
  title: string;
  readOnly: boolean;
  status: "running" | "completed" | "failed" | "timed_out" | "cancelled";
  detached: boolean;
  startedAt: number;
  finishedAt?: number;
  durationMs: number;
  timeoutSec: number;
  stepCount: number;
  activeLabel?: string;
  steps: ActiveAsyncSubagentStep[];
  output?: string;
  outputPath?: string;
  error?: string;
  wakeOnComplete: boolean;
  wakeNote?: string;
}

export function buildAsyncSubagentDockSummary(
  subagents: readonly ActiveAsyncSubagentSummary[],
): {
  headline: string;
  wakeBadge: string;
  wakeCount: number;
  totalSteps: number;
  oldestStartedAt: number;
} {
  const wakeCount = subagents.filter((s) => s.wakeOnComplete).length;
  const totalSteps = subagents.reduce((sum, s) => sum + Math.max(0, s.stepCount ?? 0), 0);
  const oldestStartedAt = subagents.reduce(
    (min, s) => (s.startedAt < min ? s.startedAt : min),
    subagents[0]?.startedAt ?? Date.now(),
  );

  if (subagents.length === 1) {
    const only = subagents[0]!;
    return {
      headline: tr("{engine} 子代理运行中 · {title}", "{engine} sub-agent running · {title}", {
        engine: only.providerName,
        title: only.title,
      }),
      wakeBadge: only.wakeOnComplete
        ? tr("完成后自动续跑", "Auto-resume when done")
        : tr("不自动唤醒", "No auto-wake"),
      wakeCount,
      totalSteps,
      oldestStartedAt,
    };
  }

  const uniqueEngines: string[] = [];
  for (const s of subagents) {
    if (!uniqueEngines.includes(s.providerName)) uniqueEngines.push(s.providerName);
  }
  const enginePreview = uniqueEngines.slice(0, 2).join(" / ");
  return {
    headline: tr("跨引擎子代理运行中（{count} 项）· {engines}", "Sub-agents running ({count}) · {engines}", {
      count: subagents.length,
      engines: enginePreview || tr("后台节点", "background"),
    }),
    wakeBadge: wakeCount > 0
      ? tr("完成后自动续跑", "Auto-resume when done")
      : tr("不自动唤醒", "No auto-wake"),
    wakeCount,
    totalSteps,
    oldestStartedAt,
  };
}
