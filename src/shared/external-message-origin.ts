import type {
  ConnectorPlatform,
  ConnectorSourceKind,
  ConversationMessage,
  ExternalChannelLink,
  MessageExternalOrigin,
} from "../../packages/agent/protocol";
import { tr } from "./i18n.ts";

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
  "微信插件": "ext:agent-wechat",
  "wechat plugin": "ext:agent-wechat",
  "agent-wechat": "ext:agent-wechat",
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
  let stripped = trimmed
    .replace(/^\[(?:飞书|钉钉|微信(?:插件)?|企业微信|企微|Reddit|Lark|Feishu|DingTalk|WeChat(?:\s+Plugin)?|WeCom)\]\s*/i, "")
    .trim();
  const cleanPlat = platformLabel?.trim();
  if (cleanPlat) {
    if (stripped.startsWith(`[${cleanPlat}]`)) {
      stripped = stripped.slice(cleanPlat.length + 2).trim();
    }
    if (stripped.startsWith(`${cleanPlat} · `)) {
      stripped = stripped.slice(cleanPlat.length + 3).trim();
    }
  }
  return stripped;
}

function formatExtPlatformLabel(extKey: string): string {
  const clean = extKey.replace(/^ext:/, "").replace(/^keyline-connector-/, "");
  if (clean === "agent-wechat") return tr("微信插件", "WeChat Plugin");
  if (clean === "slack") return "Slack";
  if (clean === "telegram") return "Telegram";
  if (clean === "reddit") return "Reddit";
  if (clean === "email") return "Email";
  if (clean === "caldav") return "CalDAV";
  if (clean === "notion") return "Notion";
  if (clean === "linear") return "Linear";
  return clean || tr("外部", "External");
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

function localizePlatformLabel(
  platformKey: ConnectorPlatform | "external",
  rawLabel?: string,
): string {
  const canonical = platformKey === "feishu" ? tr("飞书", "Feishu")
    : platformKey === "dingtalk" ? tr("钉钉", "DingTalk")
      : platformKey === "wechat" ? tr("微信", "WeChat")
        : platformKey === "wecom" ? tr("企业微信", "WeCom")
          : platformKey === "webhook" ? "Webhook"
            : typeof platformKey === "string" && platformKey.startsWith("ext:")
              ? formatExtPlatformLabel(platformKey)
              : tr("外部", "External");
  const trimmed = rawLabel?.trim();
  if (!trimmed) return canonical;
  if (
    trimmed === "飞书"
    || trimmed === "钉钉"
    || trimmed === "微信"
    || trimmed === "个人微信"
    || trimmed === "微信插件"
    || trimmed === "企业微信"
    || trimmed === "企微"
    || trimmed === "外部"
    || trimmed.toLowerCase() === "通用 webhook"
    || trimmed.toLowerCase() === "wechat plugin"
  ) {
    return canonical;
  }
  return trimmed;
}

function platformLabelFromId(channelId?: string): { platformKey: ConnectorPlatform | "external"; platformLabel: string } {
  if (channelId?.startsWith("ext:feishu:")) return { platformKey: "feishu", platformLabel: tr("飞书", "Feishu") };
  if (channelId?.startsWith("ext:dingtalk:")) return { platformKey: "dingtalk", platformLabel: tr("钉钉", "DingTalk") };
  if (channelId?.startsWith("ext:wechat:")) return { platformKey: "wechat", platformLabel: tr("微信", "WeChat") };
  if (channelId?.startsWith("ext:wecom:")) return { platformKey: "wecom", platformLabel: tr("企业微信", "WeCom") };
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
  return { platformKey: "external", platformLabel: tr("外部", "External") };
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
  platformMeta?: { shortName?: string; name?: string },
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
  const dynamicExtLabel = typeof platformKey === "string" && platformKey.startsWith("ext:")
    ? (platformMeta?.shortName?.trim() || platformMeta?.name?.trim())
    : undefined;
  const platformLabel = platformKey === "feishu"
    ? tr("飞书", "Feishu")
    : platformKey === "dingtalk"
      ? tr("钉钉", "DingTalk")
      : platformKey === "wechat"
        ? tr("微信", "WeChat")
        : platformKey === "wecom"
          ? tr("企业微信", "WeCom")
          : platformKey === "webhook"
            ? "Webhook"
            : typeof platformKey === "string" && platformKey.startsWith("ext:")
              ? localizePlatformLabel(platformKey, dynamicExtLabel)
              : fromId.platformLabel;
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
