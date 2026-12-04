import type { AgentProfile, Channel } from "../../packages/agent/protocol.ts";

export const LEGACY_SECRETARY_CHANNEL_ID = "channel:secretary";
export const LEGACY_GENERAL_CHANNEL_ID = "channel:general";

/**
 * A standalone topic thread created explicitly by the user ("+ 话题" / "新话题").
 * Topics live in the "话题与群组" section and NEVER duplicate or highlight the
 * underlying agent's fixed 1:1 direct chat row under "专家".
 */
export function isTopicChannel(ch: Pick<Channel, "id" | "kind">): boolean {
  return ch.kind === "direct" && (ch.id.startsWith("channel:sec:") || ch.id.startsWith("channel:topic:"));
}

/**
 * A canonical 1:1 direct chat belonging exclusively to the "专家" section.
 * Never appears in "话题与群组" and never jumps between sections when clicked.
 */
export function isPrimaryDirectChannel(ch: Pick<Channel, "id" | "kind">): boolean {
  return ch.kind === "direct" && !isTopicChannel(ch);
}

/**
 * Channels shown in the top "话题与群组" section:
 * - Multi-agent team rooms (`kind === "team"`)
 * - User-created standalone topic threads (`isTopicChannel(ch)`)
 * Strictly excludes all 1:1 primary direct channels (`channel:general`, `channel:secretary`, etc.).
 */
export function selectTopicAndTeamChannels(
  channels: readonly Channel[],
  agentsById: ReadonlyMap<string, AgentProfile>,
  query: string,
): Channel[] {
  const normalized = query.trim().toLowerCase();
  const list = channels.filter((ch) => !ch.archived && (ch.kind === "team" || isTopicChannel(ch)));
  list.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "team" ? -1 : 1;
    return b.lastActivityAt - a.lastActivityAt;
  });
  if (!normalized) return list;
  return list.filter((ch) => {
    const ag = ch.primaryAgentId ? agentsById.get(ch.primaryAgentId) : undefined;
    return `${ch.title} ${ch.description ?? ""} ${ag?.name ?? ""}`.toLowerCase().includes(normalized);
  });
}

/**
 * Deterministically resolves the single canonical 1:1 direct channel for an agent,
 * ignoring standalone topic threads so clicking an expert never hijacks a topic.
 */
export function findCanonicalDirectChannel(
  channels: readonly Channel[],
  agentId: string,
): Channel | undefined {
  const candidates = channels.filter(
    (c) => !c.archived && isPrimaryDirectChannel(c) && c.primaryAgentId === agentId,
  );
  if (candidates.length === 0) return undefined;
  const preferredId = agentId === "agent:general"
    ? LEGACY_GENERAL_CHANNEL_ID
    : agentId === "agent:coordinator"
      ? LEGACY_SECRETARY_CHANNEL_ID
      : undefined;
  if (preferredId) {
    const preferred = candidates.find((c) => c.id === preferredId);
    if (preferred) return preferred;
  }
  return [...candidates].sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0];
}

export function isTopicOrTeamSelected(
  currentChannel: Pick<Channel, "id" | "kind"> | undefined,
  channelId: string,
): boolean {
  return Boolean(
    currentChannel
    && (currentChannel.kind === "team" || isTopicChannel(currentChannel))
    && currentChannel.id === channelId,
  );
}

export function isExpertDirectSelected(
  currentChannel: Pick<Channel, "id" | "kind" | "primaryAgentId"> | undefined,
  agentId: string,
): boolean {
  return Boolean(
    currentChannel
    && isPrimaryDirectChannel(currentChannel)
    && currentChannel.primaryAgentId === agentId,
  );
}
