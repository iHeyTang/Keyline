import type { ActiveWakeupWatchSummary, WakeupWatchKind } from "../../packages/agent/protocol.ts";

export interface WakeupWatchCheckNowResponse {
  watch: ActiveWakeupWatchSummary;
  matched: boolean;
  summary: string;
  outputPreview?: string;
  error?: string;
}

export function formatWakeupKindShortLabel(kind: WakeupWatchKind): string {
  switch (kind) {
    case "command_poll": return "命令轮询";
    case "http_poll": return "接口轮询";
    case "tool_poll": return "微工具预筛";
    case "connector_event": return "外部消息订阅";
    case "file_event": return "文件监听";
    case "webhook_signal": return "回调信号";
    case "timer": return "定时复检";
    case "matter_event": return "前置任务依赖";
  }
}

export function supportsWakeupManualCheck(kind: WakeupWatchKind): boolean {
  return (
    kind === "command_poll"
    || kind === "http_poll"
    || kind === "tool_poll"
    || kind === "file_event"
    || kind === "matter_event"
  );
}

export function formatWakeupDurationBrief(ms: number): string {
  const safeSec = Math.max(0, Math.floor(ms / 1_000));
  if (safeSec < 60) return `${safeSec} 秒`;
  const mins = Math.floor(safeSec / 60);
  const secs = safeSec % 60;
  if (mins < 60) return secs > 0 && mins < 10 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours} 小时 ${remMins} 分` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}

export function formatWakeupNextCheckLabel(nextCheckAt: number | undefined, nowMs: number): string {
  if (!nextCheckAt) return "";
  const delta = nextCheckAt - nowMs;
  if (delta <= 2_000) return "即将检测";
  return `${formatWakeupDurationBrief(delta)}后检测`;
}

export function formatWakeupAgoLabel(atMs: number | undefined, nowMs: number): string {
  if (!atMs) return "";
  const delta = Math.max(0, nowMs - atMs);
  if (delta < 5_000) return "刚刚";
  return `${formatWakeupDurationBrief(delta)}前`;
}

export function buildWakeupWatchDockSummary(
  watches: readonly ActiveWakeupWatchSummary[],
  partnerName?: string,
): {
  headline: string;
  modeChip: string;
  wakeBadge: string;
  oldestCreatedAt: number;
  soonestNextCheckAt?: number;
} {
  const active = watches.filter((w) => w.status === "active");
  const list = active.length > 0 ? active : watches;
  const oldestCreatedAt = list.reduce(
    (min, w) => (w.createdAt < min ? w.createdAt : min),
    list[0]?.createdAt ?? Date.now(),
  );
  const nextChecks = list
    .map((w) => w.nextCheckAt)
    .filter((t): t is number => typeof t === "number" && Number.isFinite(t));
  const soonestNextCheckAt = nextChecks.length > 0 ? Math.min(...nextChecks) : undefined;
  const targetLabel = partnerName?.trim() ? partnerName.trim() : "伙伴";

  if (list.length === 1) {
    const only = list[0]!;
    return {
      headline: `等待唤醒中 · ${only.label}`,
      modeChip: formatWakeupKindShortLabel(only.kind),
      wakeBadge: `命中后自动唤醒${targetLabel}`,
      oldestCreatedAt,
      ...(soonestNextCheckAt !== undefined ? { soonestNextCheckAt } : {}),
    };
  }

  const first = list[0];
  const uniqueKinds = [...new Set(list.map((w) => formatWakeupKindShortLabel(w.kind)))];
  return {
    headline: `等待唤醒中（${list.length} 项）· ${first?.label ?? "异步监听"} 等`,
    modeChip: uniqueKinds.slice(0, 2).join(" + "),
    wakeBadge: `命中后自动唤醒${targetLabel}`,
    oldestCreatedAt,
    ...(soonestNextCheckAt !== undefined ? { soonestNextCheckAt } : {}),
  };
}
