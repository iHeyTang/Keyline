import type { RuntimeQuotaSnapshot, RuntimeQuotaWindow } from "../../packages/agent/protocol.ts";
import { tr } from "../shared/i18n.ts";

export type QuotaWindowTone = "idle" | "ok" | "warn" | "danger";

export interface QuotaWindowItem {
  window: RuntimeQuotaWindow;
  shortLabel: string;
  tone: QuotaWindowTone;
}

export interface QuotaWindowGroup {
  group: string;
  allIdle: boolean;
  items: QuotaWindowItem[];
}

export interface GroupedQuotaWindows {
  grouped: boolean;
  groups: QuotaWindowGroup[];
  hasAnyReset: boolean;
}

export interface LocalUsageMetricItem {
  key: string;
  label: string;
  value: string;
  emphasis?: boolean;
}

function normalizeMatchKey(value?: string): string {
  return (value ?? "").trim().toLowerCase().replace(/[\s/·_-]+/g, "");
}

export function shouldShowPlanBadge(planLabel?: string, displayTitle?: string): boolean {
  if (!planLabel?.trim()) return false;
  const planKey = normalizeMatchKey(planLabel);
  const titleKey = normalizeMatchKey(displayTitle);
  if (!planKey) return false;
  if (
    titleKey
    && (
      planKey === titleKey
      || planKey === `${titleKey}账号`
      || planKey === `${titleKey}account`
      || planKey === `${titleKey}cli`
    )
  ) {
    return false;
  }
  return true;
}

export function formatQuotaPercent(value: number): string {
  const safe = Math.max(0, Math.min(100, value));
  return Number.isInteger(safe) ? `${safe}%` : `${safe.toFixed(1).replace(/\.0$/, "")}%`;
}

export function quotaWindowTone(win: RuntimeQuotaWindow): QuotaWindowTone {
  if (win.status === "limit_reached" || win.remainingPercent <= 0) return "danger";
  if (win.status === "warning" || win.remainingPercent <= 20) return "warn";
  if (win.remainingPercent >= 100 && !win.resetsAt) return "idle";
  return "ok";
}

function resolveWindowGroupAndLabel(win: RuntimeQuotaWindow): { group: string; shortLabel: string } {
  const explicitGroup = win.group?.trim() ?? "";
  if (explicitGroup) {
    const prefix = `${explicitGroup} · `;
    const shortLabel = win.label.startsWith(prefix)
      ? win.label.slice(prefix.length).trim() || win.label
      : win.label;
    return { group: explicitGroup, shortLabel };
  }
  const sepIdx = win.label.indexOf(" · ");
  if (sepIdx > 0) {
    const inferredGroup = win.label.slice(0, sepIdx).trim();
    const shortLabel = win.label.slice(sepIdx + 3).trim();
    if (inferredGroup && shortLabel) {
      return { group: inferredGroup, shortLabel };
    }
  }
  return { group: "", shortLabel: win.label };
}

export function groupQuotaWindows(windows: readonly RuntimeQuotaWindow[]): GroupedQuotaWindows {
  const groupOrder: string[] = [];
  const itemsByGroup = new Map<string, QuotaWindowItem[]>();
  let hasNamedGroup = false;
  let hasAnyReset = false;

  for (const win of windows) {
    const { group, shortLabel } = resolveWindowGroupAndLabel(win);
    if (group) hasNamedGroup = true;
    if (win.resetsAt && Number.isFinite(win.resetsAt)) hasAnyReset = true;
    const item: QuotaWindowItem = {
      window: win,
      shortLabel,
      tone: quotaWindowTone(win),
    };
    const existing = itemsByGroup.get(group);
    if (existing) {
      existing.push(item);
    } else {
      groupOrder.push(group);
      itemsByGroup.set(group, [item]);
    }
  }

  const groups: QuotaWindowGroup[] = groupOrder.map((group) => {
    const items = itemsByGroup.get(group) ?? [];
    return {
      group,
      allIdle: items.length > 0 && items.every((item) => item.tone === "idle"),
      items,
    };
  });

  return {
    grouped: hasNamedGroup,
    groups,
    hasAnyReset,
  };
}

export function buildLocalUsageMetrics(
  quota: RuntimeQuotaSnapshot | undefined,
  formatTokens: (tokens: number) => string,
  formatUsd: (usd: number) => string,
): LocalUsageMetricItem[] {
  if (!quota) return [];
  const metrics: LocalUsageMetricItem[] = [];
  if (quota.creditsBalance) {
    metrics.push({
      key: "credits",
      label: tr("积分", "Credits"),
      value: quota.creditsBalance,
      emphasis: true,
    });
  }
  const local = quota.localUsage;
  if (local && local.monthRuns > 0) {
    metrics.push({
      key: "monthRuns",
      label: tr("本月", "Month"),
      value: tr("{count} 次", local.monthRuns === 1 ? "{count} run" : "{count} runs", { count: local.monthRuns }),
    });
    const monthTokens = (local.monthInputTokens ?? 0) + (local.monthOutputTokens ?? 0);
    if (monthTokens > 0) {
      metrics.push({
        key: "monthTokens",
        label: "Tokens",
        value: formatTokens(monthTokens),
      });
    }
    const costText = local.monthEstimatedCostUsd > 0 ? formatUsd(local.monthEstimatedCostUsd) : "";
    if (costText) {
      metrics.push({
        key: "monthCost",
        label: tr("估算", "Est."),
        value: costText,
      });
    }
    if (local.todayRuns > 0) {
      metrics.push({
        key: "todayRuns",
        label: tr("今日", "Today"),
        value: tr("{count} 次", local.todayRuns === 1 ? "{count} run" : "{count} runs", { count: local.todayRuns }),
      });
    }
  }
  return metrics;
}
