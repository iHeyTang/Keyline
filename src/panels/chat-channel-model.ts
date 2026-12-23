import type { AgentProfile, Channel } from "../../packages/agent/protocol.ts";

export const LEGACY_SECRETARY_CHANNEL_ID = "channel:secretary";
export const LEGACY_GENERAL_CHANNEL_ID = "channel:general";

/**
 * A task-attached Side Chat channel (`sidechat:*` or `parentTaskId` set).
 * Owned exclusively by its parent Task's right sidebar and NEVER mixed into
 * global Partner direct chats or standalone topic lists.
 */
export function isSideChatChannel(ch: Pick<Channel, "id" | "parentTaskId">): boolean {
  return Boolean(ch.parentTaskId) || ch.id.startsWith("sidechat:");
}

/**
 * A standalone 1:1 conversation thread created explicitly by the user ("新对话").
 * Lives in the optional "独立对话" section and NEVER duplicates or highlights the
 * underlying agent's fixed 1:1 entry under "伙伴".
 */
export function isTopicChannel(ch: Pick<Channel, "id" | "kind" | "parentTaskId">): boolean {
  return !isSideChatChannel(ch) && ch.kind === "direct" && (ch.id.startsWith("channel:sec:") || ch.id.startsWith("channel:topic:"));
}

/**
 * An external IM conversation channel synced from a connector (`ext:...`).
 * Lives nested under its bound partner and NEVER hijacks the partner's local 1:1 primary chat.
 */
export function isExternalChannel(ch: Pick<Channel, "id">): boolean {
  return ch.id.startsWith("ext:");
}

/**
 * A canonical 1:1 local direct chat belonging exclusively to the "伙伴" list.
 * Never includes topic threads (`channel:topic:*`) or external platform chats (`ext:*`).
 */
export function isPrimaryDirectChannel(ch: Pick<Channel, "id" | "kind" | "parentTaskId">): boolean {
  return ch.kind === "direct" && !isSideChatChannel(ch) && !isTopicChannel(ch) && !isExternalChannel(ch);
}

/**
 * External platform conversations (`ext:*`) sorted by most recent activity.
 */
export function selectExternalChannels(
  channels: readonly Channel[],
  agentsById: ReadonlyMap<string, AgentProfile>,
  query: string,
): Channel[] {
  const normalized = query.trim().toLowerCase();
  const list = channels.filter((ch) => !ch.archived && isExternalChannel(ch));
  list.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  if (!normalized) return list;
  return list.filter((ch) => {
    const ag = ch.primaryAgentId ? agentsById.get(ch.primaryAgentId) : undefined;
    return `${ch.title} ${ch.description ?? ""} ${ag?.name ?? ""}`.toLowerCase().includes(normalized);
  });
}

/**
 * Standalone 1:1 conversation threads shown in the optional "独立对话" section.
 * Strictly excludes legacy group chats (`kind === "team"`) and all canonical 1:1
 * primary direct channels (`channel:general`, `channel:secretary`, etc.).
 */
export function selectTopicChannels(
  channels: readonly Channel[],
  agentsById: ReadonlyMap<string, AgentProfile>,
  query: string,
): Channel[] {
  const normalized = query.trim().toLowerCase();
  const list = channels.filter((ch) => !ch.archived && isTopicChannel(ch));
  list.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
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

/**
 * Resolves the active 1:1 direct channel for the Chat view, automatically skipping
 * legacy group (`kind === "team"`) or archived channels.
 */
export function resolveActiveDirectChannel(
  channels: readonly Channel[],
  requestedChannelId: string,
  agents: readonly AgentProfile[],
): Channel | undefined {
  const direct = channels.filter((c) => !c.archived && c.kind === "direct" && !isSideChatChannel(c));
  const matched = direct.find((c) => c.id === requestedChannelId);
  if (matched) return matched;
  for (const ag of agents) {
    if (ag.archived) continue;
    const canonical = findCanonicalDirectChannel(direct, ag.id);
    if (canonical) return canonical;
  }
  return direct[0];
}

export function isTopicSelected(
  currentChannel: Pick<Channel, "id" | "kind"> | undefined,
  channelId: string,
): boolean {
  return Boolean(currentChannel && isTopicChannel(currentChannel) && currentChannel.id === channelId);
}

export function isExternalChannelSelected(
  currentChannel: Pick<Channel, "id"> | undefined,
  channelId: string,
): boolean {
  return Boolean(currentChannel && isExternalChannel(currentChannel) && currentChannel.id === channelId);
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

export interface PartnerExternalListExpansionInput {
  extCount: number;
  hasSelectedExt: boolean;
  hasSearchQuery: boolean;
  userExpanded?: boolean;
}

/**
 * Determines whether a partner's nested external platform conversations
 * (e.g. group chats / DMs) should be expanded in the sidebar.
 *
 * Collapsed by default so the partner list stays compact; expands when
 * explicitly toggled open by the user, when a search query matches, or
 * (unless the user explicitly collapsed it) when one of its external
 * conversations is currently active.
 */
export function isPartnerExternalListExpanded({
  extCount,
  hasSelectedExt,
  hasSearchQuery,
  userExpanded,
}: PartnerExternalListExpansionInput): boolean {
  if (extCount <= 0) return false;
  if (hasSearchQuery) return true;
  if (userExpanded !== undefined) return userExpanded;
  return hasSelectedExt;
}
