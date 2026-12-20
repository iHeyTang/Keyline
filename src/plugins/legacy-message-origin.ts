// Compatibility for channel IDs and title prefixes written by pre-manifest clients.
import type { ConnectorPlatform } from "../../packages/agent/protocol.ts";
import { tr } from "../shared/i18n.ts";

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
  if (clean === "caldav") return "CalDAV";
  return clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : tr("外部", "External");
}

export function resolvePlatformKey(platform?: string, platformLabel?: string): ConnectorPlatform | "external" {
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
  // Legacy connector records may contain a bare plugin slug.
  if (platform && platform !== "external" && /^[a-z0-9][a-z0-9._-]{1,47}$/.test(platform)) {
    if (Object.hasOwn(KNOWN_PLATFORMS, platform)) return KNOWN_PLATFORMS[platform]!;
    return `ext:${platform}` as ConnectorPlatform;
  }
  const key = (platformLabel ?? platform ?? "").trim().toLowerCase();
  return KNOWN_PLATFORMS[key] ?? KNOWN_PLATFORMS[(platformLabel ?? "").trim()] ?? "external";
}

export function localizePlatformLabel(
  platformKey: ConnectorPlatform | "external",
  rawLabel?: string,
): string {
  const canonical = platformKey === "github" ? "GitHub"
    : platformKey === "feishu" ? tr("飞书", "Feishu")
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

export function platformLabelFromId(channelId?: string): { platformKey: ConnectorPlatform | "external"; platformLabel: string } {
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
