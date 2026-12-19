import type { ActiveAsyncCommandSummary } from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

export interface AsyncCommandInspectSnapshot {
  jobId: string;
  label: string;
  command: string;
  cwd: string;
  status: "running" | "completed" | "failed" | "timed_out" | "unknown" | "cancelled";
  startedAt: number;
  finishedAt?: number;
  durationMs: number;
  timeoutSec: number;
  exitCode?: number | null;
  signal?: string | null;
  error?: string;
  logPath: string;
  outputBytes: number;
  tailOutput: string;
  wakeOnComplete: boolean;
  wakeNote?: string;
}

export function formatAsyncElapsed(ms: number): string {
  const safeSec = Math.max(0, Math.floor(ms / 1_000));
  if (safeSec < 60) return tr("{sec} 秒", "{sec}s", { sec: safeSec });
  const mins = Math.floor(safeSec / 60);
  const secs = safeSec % 60;
  if (mins < 60) {
    return secs > 0
      ? tr("{mins} 分 {secs} 秒", "{mins}m {secs}s", { mins, secs })
      : tr("{mins} 分钟", "{mins}m", { mins });
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0
    ? tr("{hours} 小时 {mins} 分", "{hours}h {mins}m", { hours, mins: remMins })
    : tr("{hours} 小时", "{hours}h", { hours });
}

export function formatAsyncTimeoutLimit(timeoutSec: number): string {
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) return "";
  if (timeoutSec < 60) return tr("{sec} 秒", "{sec}s", { sec: Math.round(timeoutSec) });
  const mins = Math.round(timeoutSec / 60);
  if (mins < 60) return tr("{mins} 分钟", "{mins}m", { mins });
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0
    ? tr("{hours} 小时 {mins} 分", "{hours}h {mins}m", { hours, mins: remMins })
    : tr("{hours} 小时", "{hours}h", { hours });
}

export function formatAsyncByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function buildAsyncCommandDockSummary(
  commands: readonly ActiveAsyncCommandSummary[],
  partnerName?: string,
): {
  headline: string;
  wakeBadge: string;
  wakeCount: number;
  oldestStartedAt: number;
} {
  const wakeCount = commands.filter((c) => c.wakeOnComplete).length;
  const oldestStartedAt = commands.reduce(
    (min, c) => (c.startedAt < min ? c.startedAt : min),
    commands[0]?.startedAt ?? Date.now(),
  );
  const targetLabel = partnerName?.trim() ? partnerName.trim() : tr("伙伴", "Partner");

  if (commands.length === 1) {
    const only = commands[0]!;
    return {
      headline: tr("后台执行中 · {label}", "Running in background · {label}", { label: only.label }),
      wakeBadge: only.wakeOnComplete
        ? tr("完成后自动唤醒{target}", "Auto-wake {target} when done", { target: targetLabel })
        : tr("不自动唤醒", "No auto-wake"),
      wakeCount,
      oldestStartedAt,
    };
  }

  const firstLabel = commands[0]?.label ?? tr("后台命令", "Background command");
  return {
    headline: tr("后台执行中（{count} 项）· {first} 等", "Running in background ({count}) · {first} & more", {
      count: commands.length,
      first: firstLabel,
    }),
    wakeBadge: wakeCount > 0
      ? tr("完成后自动唤醒{target}", "Auto-wake {target} when done", { target: targetLabel })
      : tr("不自动唤醒", "No auto-wake"),
    wakeCount,
    oldestStartedAt,
  };
}
