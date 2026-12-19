import { platformDisplayName } from "../outbound-renderer.ts";
import type { ConnectorPlatform, ConnectorSecretPayload, PartnerConnectorUpsertInput } from "../types.ts";

// Retain the native connector contract for clients using the original MCP tools.
export const CONNECTOR_PLATFORMS = ["feishu", "dingtalk", "wechat", "wecom", "webhook"] as const;

const qrPlatforms = ["feishu", "dingtalk", "wechat"] as const;
export interface BundledQrInput {
  platform: typeof qrPlatforms[number];
  feishuRegion?: "feishu" | "lark";
}

export function normalizeQrOptions(input: Record<string, unknown>): Required<Omit<BundledQrInput, "platform">> {
  return { feishuRegion: input.feishuRegion === "lark" ? "lark" : "feishu" };
}

export function parseQrInput(input: Record<string, unknown>) {
  const platform = qrPlatforms.find(p => p === input.platform);
  if (!platform) throw new Error("platform 仅支持 wechat、feishu 或 dingtalk。");
  return { platform, ...normalizeQrOptions(input) };
}

export const qrDescription = "Run QR onboarding for WeChat/Feishu/DingTalk. `action='begin'` creates a BRAND-NEW bot QR card. Never use onboarding to request document access for an existing account. Use only tools authorized in this session. `action='poll'` (space retries >=5-10s) saves & starts the binding.";
export const qrProperties = {
  platform: { type: "string", enum: [...qrPlatforms] },
  feishuRegion: { type: "string", enum: ["feishu", "lark"] },
};

export function qrCardFields({ platform, feishuRegion }: Required<BundledQrInput>, agentName: string) {
  const platformName = platform === "feishu"
    ? (feishuRegion === "lark" ? "Lark" : "飞书")
    : platformDisplayName(platform);
  return {
    title: `扫码接入${platformName}`,
    description: platform === "wechat"
      ? `请使用手机微信扫描下方二维码并点击确认，授权后将自动绑定到「${agentName}」并启动连接。`
      : `请使用手机${platformName}扫描下方二维码完成授权，Keyline 将自动创建机器人并绑定到「${agentName}」。`,
    ...(platform === "feishu" ? { feishuRegion } : {}),
  };
}

export const CONNECTOR_SECRETS_SCHEMA = {
  type: "object",
  properties: {
    appId: { type: "string" },
    appSecret: { type: "string" },
    clientId: { type: "string" },
    clientSecret: { type: "string" },
    robotCode: { type: "string" },
    botToken: { type: "string" },
    botId: { type: "string" },
    botSecret: { type: "string" },
    webhookUrl: { type: "string" },
    webhookSecret: { type: "string" },
    redditClientId: { type: "string" },
    redditClientSecret: { type: "string" },
    redditRefreshToken: { type: "string" },
  },
  additionalProperties: false,
} as const;

// Some older callers also pass credentials for installed connectors.
export const allowedSecretKeys: Array<keyof ConnectorSecretPayload> = [
  ...Object.keys(CONNECTOR_SECRETS_SCHEMA.properties),
  "slackBotToken", "slackAppToken", "telegramBotToken", "emailPassword", "caldavPassword", "linearApiKey", "apiToken",
];

export const connectorConfigProperties = {
  domain: { type: "string" },
  robotCode: { type: "string" },
  webhookFormat: { type: "string", enum: ["generic", "slack", "discord", "wecom"] },
  pollUrl: { type: "string" },
  subreddits: { type: "array", items: { type: "string" } },
  keywords: { type: "array", items: { type: "string" } },
  pollIntervalSec: { type: "integer" },
};

export function connectorConfig(args: Record<string, unknown>, cleanSecrets: ConnectorSecretPayload): NonNullable<PartnerConnectorUpsertInput["config"]> {
  return {
    ...(typeof args.domain === "string" && args.domain.trim() ? { domain: args.domain.trim() } : {}),
    ...(typeof args.robotCode === "string" && args.robotCode.trim() ? { robotCode: args.robotCode.trim() } : {}),
    ...(cleanSecrets.robotCode ? { robotCode: cleanSecrets.robotCode } : {}),
    ...(cleanSecrets.webhookUrl ? { webhookUrl: cleanSecrets.webhookUrl } : {}),
    ...(typeof args.webhookFormat === "string" && ["generic", "slack", "discord", "wecom"].includes(args.webhookFormat)
      ? { webhookFormat: args.webhookFormat as "generic" | "slack" | "discord" | "wecom" }
      : {}),
    ...(typeof args.pollUrl === "string" && args.pollUrl.trim() ? { pollUrl: args.pollUrl.trim() } : {}),
    ...(Array.isArray(args.subreddits) ? { subreddits: args.subreddits.map((s) => String(s).trim()).filter(Boolean) } : {}),
    ...(Array.isArray(args.keywords) ? { keywords: args.keywords.map((s) => String(s).trim()).filter(Boolean) } : {}),
    ...(typeof args.pollIntervalSec === "number" ? { pollIntervalSec: Math.max(30, Math.floor(args.pollIntervalSec)) } : {}),
  };
}

export function externalAppId(platform: ConnectorPlatform, secrets: ConnectorSecretPayload) {
  if (platform === "wecom") return secrets.botId;
  if (platform === "feishu") return secrets.appId;
  if (platform === "dingtalk") return secrets.clientId;
}

export function defaultConnectorScope(platform: ConnectorPlatform): PartnerConnectorUpsertInput["scope"] {
  return platform === "wechat"
    ? { allowDm: true, dmPolicy: "owner_only", groupPolicy: "disabled", typingReaction: true }
    : platform === "wecom" || platform === "feishu" || platform === "dingtalk"
      ? { allowDm: true, dmPolicy: "owner_only", groupPolicy: "mention_only", typingReaction: true }
      : { allowDm: true, dmPolicy: "owner_only", groupPolicy: "disabled" };
}

export function connectorLinkPlatform(platform: unknown): ConnectorPlatform | undefined {
  if (typeof platform === "string" && platform.startsWith("ext:")) return platform as ConnectorPlatform;
  return CONNECTOR_PLATFORMS.find(id => id === platform);
}
