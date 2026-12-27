import type { Channel, ConnectorPlatform } from "../../packages/agent/protocol.ts";

export type ExternalPlatformFilter = "all" | ConnectorPlatform | "external";

export interface ExternalPlatformFilterOption {
  key: ConnectorPlatform | "external";
  label: string;
  count: number;
}

export interface ExternalChannelRailPartition {
  attentionChannels: Channel[];
  regularChannels: Channel[];
  platformOptions: ExternalPlatformFilterOption[];
  totalCount: number;
}

export function isExternalChannelUnread(
  ch: Pick<Channel, "lastReplyAt" | "lastViewedAt">,
): boolean {
  return Boolean(ch.lastReplyAt && ch.lastReplyAt > (ch.lastViewedAt ?? 0));
}

export function formatExternalChannelShortTime(
  ts: number | undefined,
  tr: (zh: string, en: string) => string,
  now = Date.now(),
): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return "";
  const diff = Math.max(0, now - ts);
  if (diff < 60_000) return tr("刚刚", "Just now");
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function resolveExternalChannelPreviewText(
  channel: Pick<Channel, "description">,
  cleanTitle: string,
): string | undefined {
  const raw = channel.description?.replace(/\s+/g, " ").trim() ?? "";
  if (!raw) return undefined;
  if (raw === cleanTitle.trim()) return undefined;
  return raw;
}

/**
 * Flattens and partitions external channels for the quiet reader sidebar:
 * - No partner-tree nesting.
 * - Channels with pending approvals float to the top ("Needs Attention").
 * - Remaining channels stay sorted by most recent activity.
 * - Exposes distinct platform filter options only when multiple platforms exist.
 */
export function partitionExternalChannelsForRail({
  channels,
  pendingApprovalsByChannel,
  platformFilter = "all",
  getPlatformInfo,
}: {
  channels: readonly Channel[];
  pendingApprovalsByChannel: ReadonlyMap<string, number>;
  platformFilter?: ExternalPlatformFilter;
  getPlatformInfo: (ch: Channel) => { platformKey: ConnectorPlatform | "external"; platformLabel: string };
}): ExternalChannelRailPartition {
  const countsByPlatform = new Map<ConnectorPlatform | "external", { label: string; count: number }>();
  for (const ch of channels) {
    const info = getPlatformInfo(ch);
    const existing = countsByPlatform.get(info.platformKey);
    if (existing) {
      existing.count += 1;
    } else {
      countsByPlatform.set(info.platformKey, { label: info.platformLabel, count: 1 });
    }
  }

  const platformOptions: ExternalPlatformFilterOption[] = [...countsByPlatform.entries()].map(
    ([key, meta]) => ({ key, label: meta.label, count: meta.count }),
  );

  const scoped = platformFilter === "all"
    ? [...channels]
    : channels.filter((ch) => getPlatformInfo(ch).platformKey === platformFilter);

  const attentionChannels: Channel[] = [];
  const regularChannels: Channel[] = [];
  for (const ch of scoped) {
    if ((pendingApprovalsByChannel.get(ch.id) ?? 0) > 0) {
      attentionChannels.push(ch);
    } else {
      regularChannels.push(ch);
    }
  }

  attentionChannels.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  regularChannels.sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  return {
    attentionChannels,
    regularChannels,
    platformOptions,
    totalCount: scoped.length,
  };
}
