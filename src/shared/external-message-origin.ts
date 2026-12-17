import type {
  ConnectorPlatform,
  ConnectorSourceKind,
  ConversationMessage,
  ExternalChannelLink,
  MessageExternalOrigin,
} from "../../packages/agent/protocol";

export type ExternalOriginScopeKind = "group" | "dm" | "relay" | "forum";

export interface ExternalOriginBadge {
  platformKey: ConnectorPlatform | "external";
  platformLabel: string;
  scopeKind: ExternalOriginScopeKind;
  /** Primary short badge label, e.g. "飞书群聊" / "飞书私聊" / "飞书群接力" */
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

const KNOWN_PLATFORMS: Record<string, ConnectorPlatform> = {
  "飞书": "feishu",
  feishu: "feishu",
  lark: "feishu",
  "钉钉": "dingtalk",
  dingtalk: "dingtalk",
  "微信": "wechat",
  "个人微信": "wechat",
  wechat: "wechat",
  weixin: "wechat",
  "企业微信": "wecom",
  "企微": "wecom",
  wecom: "wecom",
  wework: "wecom",
  github: "github",
  slack: "ext:slack",
  telegram: "ext:telegram",
  reddit: "ext:reddit",
  webhook: "webhook",
  "通用 webhook": "webhook",
};

const OPAQUE_ID_RE = /^(?:ou_|on_|oc_|cli_|om_|union_|open_|user_|staff_|chat_|wxid_)[a-zA-Z0-9_-]{4,}$|^[0-9a-f]{16,}$|^[0-9a-f]{8}-[0-9a-f-]{12,}$|^[a-zA-Z0-9._-]+@im\.(?:wechat|bot)$/i;

export function isOpaqueExternalId(value?: string | null): boolean {
  const clean = value?.trim();
  if (!clean) return true;
  return OPAQUE_ID_RE.test(clean);
}

export function cleanExternalChannelTitle(rawTitle?: string | null, platformLabel?: string): string {
  const trimmed = (rawTitle ?? "").trim();
  if (!trimmed) return "";
  const stripped = trimmed
    .replace(/^\[(?:飞书|钉钉|微信|企业微信|企微|Reddit|Lark|Feishu|DingTalk|WeChat|WeCom)\]\s*/i, "")
    .trim();
  if (platformLabel && stripped.startsWith(`${platformLabel} · `)) {
    return stripped.slice(platformLabel.length + 3).trim();
  }
  return stripped;
}

function formatExtPlatformLabel(extKey: string): string {
  const clean = extKey.replace(/^ext:/, "").replace(/^keyline-connector-/, "");
  if (clean === "slack") return "Slack";
  if (clean === "telegram") return "Telegram";
  if (clean === "reddit") return "Reddit";
  if (clean === "email") return "Email";
  if (clean === "caldav") return "CalDAV";
  if (clean === "notion") return "Notion";
  if (clean === "linear") return "Linear";
  return clean || "外部";
}

function resolvePlatformKey(platform?: string, platformLabel?: string): ConnectorPlatform | "external" {
  if (
    platform === "feishu"
    || platform === "dingtalk"
    || platform === "wechat"
    || platform === "wecom"
    || platform === "github"
    || platform === "webhook"
    || (typeof platform === "string" && platform.startsWith("ext:"))
  ) {
    return platform as ConnectorPlatform;
  }
  if (platform === "slack" || platform === "telegram" || platform === "reddit" || platform === "email" || platform === "caldav" || platform === "notion" || platform === "linear") {
    return `ext:${platform}` as ConnectorPlatform;
  }
  const key = (platformLabel ?? platform ?? "").trim().toLowerCase();
  return KNOWN_PLATFORMS[key] ?? KNOWN_PLATFORMS[(platformLabel ?? "").trim()] ?? "external";
}

function platformLabelFromId(channelId?: string): { platformKey: ConnectorPlatform | "external"; platformLabel: string } {
  if (channelId?.startsWith("ext:feishu:")) return { platformKey: "feishu", platformLabel: "飞书" };
  if (channelId?.startsWith("ext:dingtalk:")) return { platformKey: "dingtalk", platformLabel: "钉钉" };
  if (channelId?.startsWith("ext:wechat:")) return { platformKey: "wechat", platformLabel: "微信" };
  if (channelId?.startsWith("ext:wecom:")) return { platformKey: "wecom", platformLabel: "企业微信" };
  if (channelId?.startsWith("ext:slack:")) return { platformKey: "ext:slack", platformLabel: "Slack" };
  if (channelId?.startsWith("ext:telegram:")) return { platformKey: "ext:telegram", platformLabel: "Telegram" };
  if (channelId?.startsWith("ext:reddit:")) return { platformKey: "ext:reddit", platformLabel: "Reddit" };
  if (channelId?.startsWith("ext:webhook:")) return { platformKey: "webhook", platformLabel: "Webhook" };
  if (channelId?.startsWith("ext:ext:")) {
    const rest = channelId.slice("ext:".length);
    const secondColon = rest.indexOf(":", 4);
    const extPlatform = secondColon > 4 ? rest.slice(0, secondColon) : rest;
    return {
      platformKey: extPlatform as ConnectorPlatform,
      platformLabel: formatExtPlatformLabel(extPlatform),
    };
  }
  return { platformKey: "external", platformLabel: "外部" };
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
  const platformKey = resolvePlatformKey(origin.platform, origin.platformLabel);
  const platformLabel = origin.platformLabel || (
    platformKey === "feishu" ? "飞书"
      : platformKey === "dingtalk" ? "钉钉"
        : platformKey === "wechat" ? "微信"
          : platformKey === "wecom" ? "企业微信"
            : platformKey === "webhook" ? "Webhook"
              : typeof platformKey === "string" && platformKey.startsWith("ext:")
                ? formatExtPlatformLabel(platformKey)
                : "外部"
  );
  const cleanTitle = cleanExternalChannelTitle(origin.chatTitle, platformLabel);

  if (origin.relayFromAgentName) {
    const hopNote = origin.relayHop && origin.relayMaxHops ? `（第 ${origin.relayHop}/${origin.relayMaxHops} 跳）` : "";
    const chatName = cleanTitle && !isGenericChatTitle(cleanTitle, "group") ? cleanTitle : undefined;
    const tooltipParts = [`来自 ${platformLabel} 群内接力`, `交接伙伴：${origin.relayFromAgentName}${hopNote}`];
    if (cleanTitle) tooltipParts.push(`群聊：${cleanTitle}`);
    return {
      platformKey,
      platformLabel,
      scopeKind: "relay",
      scopeLabel: `${platformLabel}群接力`,
      ...(chatName ? { chatName } : {}),
      senderLabel: `来自 ${origin.relayFromAgentName}`,
      ...(origin.handoffSummary ? { handoffSummary: origin.handoffSummary } : {}),
      tooltip: tooltipParts.join(" · "),
    };
  }

  let scopeKind: ExternalOriginScopeKind = "dm";
  let scopeLabel = `${platformLabel}私聊`;
  if (origin.sourceKind === "group") {
    scopeKind = "group";
    scopeLabel = `${platformLabel}群聊`;
  } else if (origin.sourceKind === "forum_thread" || origin.sourceKind === "feed") {
    scopeKind = "forum";
    scopeLabel = `${platformLabel}帖子`;
  }

  const chatName = cleanTitle && !isGenericChatTitle(cleanTitle, origin.sourceKind) ? cleanTitle : undefined;
  const rawSender = origin.senderName?.trim() || "";
  const showSender = !origin.isOwner && origin.sourceKind !== "owner_dm" && Boolean(rawSender) && !isOpaqueExternalId(rawSender);

  const tooltipParts = [scopeLabel];
  if (cleanTitle) tooltipParts.push(cleanTitle);
  if (origin.isOwner || origin.sourceKind === "owner_dm") {
    tooltipParts.push("本人发送");
  } else if (rawSender) {
    tooltipParts.push(`发送者：${rawSender}`);
  } else if (origin.senderId) {
    tooltipParts.push(`发送者：${origin.senderId}`);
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

  // Legacy relay prefix: "[飞书 群内接力 · 来自伙伴「X」· 第 1/2 跳]"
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
        platform: platform === "external" ? "feishu" : platform,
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

  // Legacy standard prefix: "[飞书 · [飞书] 我的单聊 · 发送者: ou_...]"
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
      platform: platformKey === "external" ? "feishu" : platformKey,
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
): {
  platformKey: ConnectorPlatform | "external";
  platformLabel: string;
  scopeKind: ExternalOriginScopeKind;
  scopeTag: string;
  /** Combined channel + intra-channel type label, e.g. "飞书群聊" / "飞书私聊" / "钉钉群聊" / "Reddit 帖子" */
  channelScopeLabel: string;
  cleanTitle: string;
  isPlaceholderTitle: boolean;
  tooltip: string;
} {
  const fromId = platformLabelFromId(channel.id);
  const platformKey = channelLink?.platform ?? fromId.platformKey;
  const platformLabel = platformKey === "feishu"
    ? "飞书"
    : platformKey === "dingtalk"
      ? "钉钉"
      : platformKey === "wechat"
        ? "微信"
        : platformKey === "wecom"
          ? "企业微信"
          : platformKey === "webhook"
            ? "Webhook"
            : typeof platformKey === "string" && platformKey.startsWith("ext:")
              ? formatExtPlatformLabel(platformKey)
              : fromId.platformLabel;
  const cleanTitle = cleanExternalChannelTitle(channelLink?.externalTitle || channel.title, platformLabel)
    || channel.title;
  const sourceKind = channelLink?.sourceKind ?? inferSourceKindFromLegacyTitle(cleanTitle);
  const isPlaceholderTitle = sourceKind === "group" && isGenericChatTitle(cleanTitle, "group");

  let scopeKind: ExternalOriginScopeKind = "dm";
  let scopeTag = "私聊";
  if (sourceKind === "group") {
    scopeKind = "group";
    scopeTag = "群聊";
  } else if (sourceKind === "forum_thread" || sourceKind === "feed") {
    scopeKind = "forum";
    scopeTag = "帖子";
  }

  const isAsciiPlatform = /^[A-Za-z0-9]/.test(platformLabel);
  const channelScopeLabel = isAsciiPlatform
    ? `${platformLabel} ${scopeTag}`
    : `${platformLabel}${scopeTag}`;

  const tooltipParts = [channelScopeLabel, cleanTitle];
  if (channelLink?.externalChatId && isPlaceholderTitle) {
    tooltipParts.push(`群 ID：${channelLink.externalChatId}`);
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
