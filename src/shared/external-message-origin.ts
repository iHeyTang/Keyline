import type {
  ConnectorPlatform,
  ConnectorSourceKind,
  ConversationMessage,
  ExternalChannelLink,
  MessageExternalOrigin,
} from "../../packages/agent/protocol";
import { tr } from "./i18n.ts";
import {
  cleanExternalChannelTitle, isOpaqueExternalId, localizePlatformLabel, platformLabelFromId, resolvePlatformKey,
} from "../plugins/legacy-message-origin.ts";
export { cleanExternalChannelTitle, isOpaqueExternalId };

export type ExternalOriginScopeKind = "group" | "dm" | "relay" | "forum" | "quick_dispatch";

export interface ExternalOriginBadge {
  platformKey: ConnectorPlatform | "external" | "quick_dispatch";
  platformLabel: string;
  scopeKind: ExternalOriginScopeKind;
  /** Primary short badge label, e.g. "平台群聊" / "平台私聊" / "平台群接力" */
  scopeLabel: string;
  /** Meaningful group / thread name when distinct from generic fallback */
  chatName?: string;
  /** Human-readable sender label (never raw opaque ou_/on_/oc_ IDs) */
  senderLabel?: string;
  /** Optional relay handoff summary rendered cleanly above the bubble */
  handoffSummary?: string;
  /** Full hover tooltip including raw chat/sender metadata */
  tooltip: string;
}

export interface ResolvedExternalMessageDisplay {
  badge?: ExternalOriginBadge;
  bodyText: string;
}

function localizeGenericChatTitle(title: string): string {
  if (title === "我的单聊") return tr("我的单聊", "My DM");
  if (title === "私聊") return tr("私聊", "DM");
  if (title === "单聊") return tr("单聊", "DM");
  if (title === "群聊") return tr("群聊", "Group Chat");
  return title;
}

function isGenericChatTitle(title: string, sourceKind: ConnectorSourceKind): boolean {
  if (!title) return true;
  if (sourceKind === "owner_dm") return title === "我的单聊" || title === "私聊" || title === "单聊";
  if (sourceKind === "peer_dm") return title === "私聊" || title === "单聊" || isOpaqueExternalId(title);
  if (sourceKind === "group") {
    return title === "群聊" || /^群聊\s+(?:oc_|chat_)?[a-zA-Z0-9_-]{6,}$/i.test(title) || isOpaqueExternalId(title);
  }
  return isOpaqueExternalId(title);
}

function buildBadgeFromOrigin(origin: MessageExternalOrigin): ExternalOriginBadge {
  if (origin.platform === "quick_dispatch" || origin.sourceKind === "quick_dispatch") {
    const platformLabel = tr("闪派", "Quick Dispatch");
    const actionLabel = origin.quickActionLabel?.trim();
    const scopeLabel = actionLabel
      ? tr("闪派 · {action}", "Quick Dispatch · {action}", { action: actionLabel })
      : platformLabel;
    const rawApp = origin.sourceAppName?.trim() || "";
    const appName = rawApp && !/^keyline(?:\s+dev)?$/i.test(rawApp) ? rawApp : undefined;
    const tooltipParts = [scopeLabel];
    if (appName) {
      tooltipParts.push(tr("来自 {app}", "From {app}", { app: appName }));
    }
    return {
      platformKey: "quick_dispatch",
      platformLabel,
      scopeKind: "quick_dispatch",
      scopeLabel,
      ...(appName ? { chatName: appName } : {}),
      tooltip: tooltipParts.join(" · "),
    };
  }

  const platformKey = resolvePlatformKey(origin.platform, origin.platformLabel);
  const platformLabel = localizePlatformLabel(platformKey, origin.platformLabel);
  const cleanTitle = cleanExternalChannelTitle(
    cleanExternalChannelTitle(origin.chatTitle, origin.platformLabel),
    platformLabel,
  );

  if (origin.relayFromAgentName) {
    const hopNote = origin.relayHop && origin.relayMaxHops
      ? tr("（第 {hop}/{max} 跳）", " (hop {hop}/{max})", { hop: origin.relayHop, max: origin.relayMaxHops })
      : "";
    const displayTitle = localizeGenericChatTitle(cleanTitle);
    const chatName = cleanTitle && !isGenericChatTitle(cleanTitle, "group") ? displayTitle : undefined;
    const tooltipParts = [
      tr("来自 {platform} 群内接力", "From {platform} group relay", { platform: platformLabel }),
      tr("交接伙伴：{partner}{hopNote}", "Handoff partner: {partner}{hopNote}", {
        partner: origin.relayFromAgentName,
        hopNote,
      }),
    ];
    if (displayTitle) tooltipParts.push(tr("群聊：{title}", "Group: {title}", { title: displayTitle }));
    return {
      platformKey,
      platformLabel,
      scopeKind: "relay",
      scopeLabel: tr("{platform}群接力", "{platform} Relay", { platform: platformLabel }),
      ...(chatName ? { chatName } : {}),
      senderLabel: tr("来自 {name}", "From {name}", { name: origin.relayFromAgentName }),
      ...(origin.handoffSummary ? { handoffSummary: origin.handoffSummary } : {}),
      tooltip: tooltipParts.join(" · "),
    };
  }

  let scopeKind: ExternalOriginScopeKind = "dm";
  let scopeLabel = tr("{platform}私聊", "{platform} DM", { platform: platformLabel });
  if (origin.sourceKind === "group") {
    scopeKind = "group";
    scopeLabel = tr("{platform}群聊", "{platform} Group", { platform: platformLabel });
  } else if (origin.sourceKind === "forum_thread" || origin.sourceKind === "feed") {
    scopeKind = "forum";
    scopeLabel = tr("{platform}帖子", "{platform} Post", { platform: platformLabel });
  }

  const displayTitle = localizeGenericChatTitle(cleanTitle);
  const chatName = cleanTitle && !isGenericChatTitle(cleanTitle, origin.sourceKind) ? displayTitle : undefined;
  const rawSender = origin.senderName?.trim() || "";
  const showSender = !origin.isOwner && origin.sourceKind !== "owner_dm" && Boolean(rawSender) && !isOpaqueExternalId(rawSender);

  const tooltipParts = [scopeLabel];
  if (displayTitle) tooltipParts.push(displayTitle);
  if (origin.isOwner || origin.sourceKind === "owner_dm") {
    tooltipParts.push(tr("本人发送", "Sent by you"));
  } else if (rawSender) {
    tooltipParts.push(tr("发送者：{sender}", "Sender: {sender}", { sender: rawSender }));
  } else if (origin.senderId) {
    tooltipParts.push(tr("发送者：{sender}", "Sender: {sender}", { sender: origin.senderId }));
  }

  return {
    platformKey,
    platformLabel,
    scopeKind,
    scopeLabel,
    ...(chatName ? { chatName } : {}),
    ...(showSender ? { senderLabel: rawSender } : {}),
    tooltip: tooltipParts.join(" · "),
  };
}

function inferSourceKindFromLegacyTitle(cleanTitle: string, channelLink?: ExternalChannelLink): ConnectorSourceKind {
  if (channelLink?.sourceKind) return channelLink.sourceKind;
  if (!cleanTitle || cleanTitle === "我的单聊") return "owner_dm";
  if (/^r\//i.test(cleanTitle) || /帖子|收件箱/.test(cleanTitle)) return "forum_thread";
  if (cleanTitle.startsWith("群聊") || cleanTitle.endsWith("群") || /群聊|讨论群|项目群|工作群/.test(cleanTitle)) {
    return "group";
  }
  return "peer_dm";
}

function parseLegacyExternalPrefix(
  text: string,
  channelLink?: ExternalChannelLink,
): { origin: MessageExternalOrigin; bodyText: string } | null {
  if (!text.startsWith("[")) return null;
  const nlIdx = text.indexOf("\n");
  if (nlIdx < 0) return null;
  const firstLine = text.slice(0, nlIdx).replace(/\r$/, "");
  if (!firstLine.endsWith("]")) return null;

  const inner = firstLine.slice(1, -1).trim();
  let rest = text.slice(nlIdx + 1);

  // Legacy relay prefix: "[平台 群内接力 · 来自伙伴「X」· 第 1/2 跳]"
  const relayMatch = inner.match(/^(.+?)\s+群内接力\s*·\s*来自伙伴「([^」]+)」(?:\s*·\s*第\s*(\d+)\/(\d+)\s*跳)?$/);
  if (relayMatch) {
    const platformLabel = relayMatch[1]!.trim();
    const fromAgentName = relayMatch[2]!.trim();
    const relayHop = relayMatch[3] ? Number(relayMatch[3]) : undefined;
    const relayMaxHops = relayMatch[4] ? Number(relayMatch[4]) : undefined;
    const platform = resolvePlatformKey(channelLink?.platform, platformLabel);
    let handoffSummary: string | undefined;
    if (rest.startsWith("交接摘要：")) {
      const sep = rest.indexOf("\n\n");
      if (sep >= 0) {
        handoffSummary = rest.slice("交接摘要：".length, sep).trim();
        rest = rest.slice(sep + 2);
      }
    }
    return {
      origin: {
        platform: platform === "external" ? "ext:unknown" : platform,
        platformLabel,
        sourceKind: "group",
        ...(channelLink?.externalTitle ? { chatTitle: cleanExternalChannelTitle(channelLink.externalTitle, platformLabel) } : {}),
        relayFromAgentName: fromAgentName,
        ...(relayHop ? { relayHop } : {}),
        ...(relayMaxHops ? { relayMaxHops } : {}),
        ...(handoffSummary ? { handoffSummary } : {}),
      },
      bodyText: rest,
    };
  }

  // Legacy standard prefix: "[平台 · [平台] 我的单聊 · 发送者: ou_...]"
  const stdMatch = inner.match(/^([^·]+?)\s*·\s*(.+?)\s*·\s*发送者:\s*(.+)$/);
  if (!stdMatch) return null;

  const platformLabel = stdMatch[1]!.trim();
  const rawTitle = stdMatch[2]!.trim();
  const rawSender = stdMatch[3]!.trim();
  const platformKey = resolvePlatformKey(channelLink?.platform, platformLabel);
  const cleanTitle = cleanExternalChannelTitle(rawTitle, platformLabel);
  const sourceKind = inferSourceKindFromLegacyTitle(cleanTitle, channelLink);
  const isOwner = sourceKind === "owner_dm" || channelLink?.trustScope === "owner";
  const senderIsOpaque = isOpaqueExternalId(rawSender) || rawSender === "外部用户";

  return {
    origin: {
      platform: platformKey === "external" ? "ext:unknown" : platformKey,
      platformLabel,
      sourceKind,
      ...(cleanTitle ? { chatTitle: cleanTitle } : {}),
      ...(!senderIsOpaque ? { senderName: rawSender } : {}),
      ...(senderIsOpaque && rawSender !== "外部用户" ? { senderId: rawSender } : {}),
      isOwner,
    },
    bodyText: rest,
  };
}

export function resolveExternalMessageDisplay(
  msg: Pick<ConversationMessage, "text" | "externalOrigin">,
  channelLink?: ExternalChannelLink,
): ResolvedExternalMessageDisplay {
  if (msg.externalOrigin) {
    return {
      badge: buildBadgeFromOrigin(msg.externalOrigin),
      bodyText: msg.text,
    };
  }
  const legacy = parseLegacyExternalPrefix(msg.text, channelLink);
  if (legacy) {
    return {
      badge: buildBadgeFromOrigin(legacy.origin),
      bodyText: legacy.bodyText,
    };
  }
  return { bodyText: msg.text };
}

export function formatExternalChannelBadge(
  channel: { id: string; title: string },
  channelLink?: ExternalChannelLink,
  platformMeta?: { shortName?: string; name?: string },
): {
  platformKey: ConnectorPlatform | "external";
  platformLabel: string;
  scopeKind: ExternalOriginScopeKind;
  scopeTag: string;
  /** Combined channel + intra-channel type label, e.g. "平台群聊" / "平台私聊" / "平台群聊" / "平台 帖子" */
  channelScopeLabel: string;
  cleanTitle: string;
  isPlaceholderTitle: boolean;
  tooltip: string;
} {
  const fromId = platformLabelFromId(channel.id);
  const platformKey = channelLink?.platform ?? fromId.platformKey;
  const storedLabel = (channel.title || channelLink?.externalTitle || "").match(/^\[([^\]\n]{1,80})\]/)?.[1];
  const dynamicExtLabel = typeof platformKey === "string" && platformKey.startsWith("ext:")
    ? (platformMeta?.shortName?.trim() || platformMeta?.name?.trim() || storedLabel)
    : storedLabel;
  const platformLabel = platformKey === "external" ? fromId.platformLabel : localizePlatformLabel(platformKey, dynamicExtLabel);
  const rawCleanTitle = cleanExternalChannelTitle(channelLink?.externalTitle || channel.title, platformLabel)
    || channel.title;
  const sourceKind = channelLink?.sourceKind ?? inferSourceKindFromLegacyTitle(rawCleanTitle);
  const isPlaceholderTitle = sourceKind === "group" && isGenericChatTitle(rawCleanTitle, "group");
  const cleanTitle = localizeGenericChatTitle(rawCleanTitle);

  let scopeKind: ExternalOriginScopeKind = "dm";
  let scopeTag = tr("私聊", "DM");
  if (sourceKind === "group") {
    scopeKind = "group";
    scopeTag = tr("群聊", "Group");
  } else if (sourceKind === "forum_thread" || sourceKind === "feed") {
    scopeKind = "forum";
    scopeTag = tr("帖子", "Post");
  }

  const isAsciiPlatform = /^[A-Za-z0-9]/.test(platformLabel);
  const channelScopeLabel = isAsciiPlatform
    ? `${platformLabel} ${scopeTag}`
    : tr("{platform}{scope}", "{platform} {scope}", { platform: platformLabel, scope: scopeTag });

  const tooltipParts = [channelScopeLabel, cleanTitle];
  if (channelLink?.externalChatId && isPlaceholderTitle) {
    tooltipParts.push(tr("群 ID：{id}", "Group ID: {id}", { id: channelLink.externalChatId }));
  }

  return {
    platformKey,
    platformLabel,
    scopeKind,
    scopeTag,
    channelScopeLabel,
    cleanTitle,
    isPlaceholderTitle,
    tooltip: tooltipParts.filter(Boolean).join(" · "),
  };
}
