import type { ActiveAsyncCommandSummary } from "../../packages/agent/protocol.ts";

export interface AsyncCommandInspectSnapshot {
  jobId: string;
  label: string;
  command: string;
  cwd: string;
  status: "running" | "completed" | "failed" | "timed_out" | "cancelled";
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
  if (safeSec < 60) return `${safeSec} 秒`;
  const mins = Math.floor(safeSec / 60);
  const secs = safeSec % 60;
  if (mins < 60) return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours} 小时 ${remMins} 分` : `${hours} 小时`;
}

export function formatAsyncTimeoutLimit(timeoutSec: number): string {
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) return "";
  if (timeoutSec < 60) return `${Math.round(timeoutSec)} 秒`;
  const mins = Math.round(timeoutSec / 60);
  if (mins < 60) return `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours} 小时 ${remMins} 分` : `${hours} 小时`;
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
  const targetLabel = partnerName?.trim() ? partnerName.trim() : "伙伴";

  if (commands.length === 1) {
    const only = commands[0]!;
    return {
      headline: `后台执行中 · ${only.label}`,
      wakeBadge: only.wakeOnComplete ? `完成后自动唤醒${targetLabel}` : "不自动唤醒",
      wakeCount,
      oldestStartedAt,
    };
  }

  const firstLabel = commands[0]?.label ?? "后台命令";
  return {
    headline: `后台执行中（${commands.length} 项）· ${firstLabel} 等`,
    wakeBadge: wakeCount > 0 ? `完成后自动唤醒${targetLabel}` : "不自动唤醒",
    wakeCount,
    oldestStartedAt,
  };
}
