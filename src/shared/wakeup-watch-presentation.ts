import type { ActiveWakeupWatchSummary, WakeupWatchKind } from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

export interface WakeupWatchCheckNowResponse {
  watch: ActiveWakeupWatchSummary;
  matched: boolean;
  summary: string;
  outputPreview?: string;
  error?: string;
}

export function formatWakeupKindShortLabel(kind: WakeupWatchKind): string {
  switch (kind) {
    case "command_poll": return tr("命令轮询", "Command Poll");
    case "http_poll": return tr("接口轮询", "HTTP Poll");
    case "tool_poll": return tr("小工具预筛", "Micro-Tool Check");
    case "connector_event": return tr("外部消息订阅", "External Event");
    case "file_event": return tr("文件监听", "File Watch");
    case "webhook_signal": return tr("回调信号", "Webhook Signal");
    case "timer": return tr("定时复检", "Scheduled Check");
    case "matter_event": return tr("前置任务依赖", "Prerequisite Task");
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
  if (safeSec < 60) return tr("{sec} 秒", "{sec}s", { sec: safeSec });
  const mins = Math.floor(safeSec / 60);
  const secs = safeSec % 60;
  if (mins < 60) {
    return secs > 0 && mins < 10
      ? tr("{mins} 分 {secs} 秒", "{mins}m {secs}s", { mins, secs })
      : tr("{mins} 分钟", "{mins}m", { mins });
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0
      ? tr("{hours} 小时 {mins} 分", "{hours}h {mins}m", { hours, mins: remMins })
      : tr("{hours} 小时", "{hours}h", { hours });
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0
    ? tr("{days} 天 {hours} 小时", "{days}d {hours}h", { days, hours: remHours })
    : tr("{days} 天", "{days}d", { days });
}

export function formatWakeupNextCheckLabel(nextCheckAt: number | undefined, nowMs: number): string {
  if (!nextCheckAt) return "";
  const delta = nextCheckAt - nowMs;
  if (delta <= 2_000) return tr("即将检测", "Checking soon");
  return tr("{duration}后检测", "Next check in {duration}", { duration: formatWakeupDurationBrief(delta) });
}

export function formatWakeupAgoLabel(atMs: number | undefined, nowMs: number): string {
  if (!atMs) return "";
  const delta = Math.max(0, nowMs - atMs);
  if (delta < 5_000) return tr("刚刚", "Just now");
  return tr("{duration}前", "{duration} ago", { duration: formatWakeupDurationBrief(delta) });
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
  const targetLabel = partnerName?.trim() ? partnerName.trim() : tr("伙伴", "Partner");

  if (list.length === 1) {
    const only = list[0]!;
    return {
      headline: tr("等待唤醒中 · {label}", "Awaiting wakeup · {label}", { label: only.label }),
      modeChip: formatWakeupKindShortLabel(only.kind),
      wakeBadge: tr("命中后自动唤醒{target}", "Auto-wakes {target} on match", { target: targetLabel }),
      oldestCreatedAt,
      ...(soonestNextCheckAt !== undefined ? { soonestNextCheckAt } : {}),
    };
  }

  const first = list[0];
  const uniqueKinds = [...new Set(list.map((w) => formatWakeupKindShortLabel(w.kind)))];
  return {
    headline: tr(
      "等待唤醒中（{count} 项）· {label} 等",
      "Awaiting wakeup ({count}) · {label} & more",
      { count: list.length, label: first?.label ?? tr("异步监听", "Async watch") },
    ),
    modeChip: uniqueKinds.slice(0, 2).join(" + "),
    wakeBadge: tr("命中后自动唤醒{target}", "Auto-wakes {target} on match", { target: targetLabel }),
    oldestCreatedAt,
    ...(soonestNextCheckAt !== undefined ? { soonestNextCheckAt } : {}),
  };
}
