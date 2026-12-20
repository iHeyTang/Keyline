import { platformDisplayName } from "../outbound-renderer.ts";
import { isValidConnectorPlatformId, type ConnectorPlatformMeta } from "../types.ts";
import { BUILTIN_CONNECTOR_PLATFORM_CATALOG } from "../platform-catalog.ts";
import type { ConnectorPlatform, ConnectorSecretPayload, PartnerConnectorUpsertInput } from "../types.ts";

// Retain the native connector contract for clients using the original MCP tools.
export function connectorSchemas(catalog: readonly ConnectorPlatformMeta[] = BUILTIN_CONNECTOR_PLATFORM_CATALOG) {
  const platforms = catalog.map(p => p.platform);
  const qr = catalog.filter(p => p.supportsQrOnboarding).map(p => p.platform);
  const fields = catalog.flatMap(p => p.configFields ?? []);
  const keys = catalog.flatMap(p => p.secretFields ?? []).map(f => f.key);
  // A field may have different types across providers. The selected manifest
  // validates the field at dispatch time, independently of the combined schema.
  const properties = Object.fromEntries(fields.map(f => [f.key, { description: f.label,
    type: f.type === "boolean" || f.type === "number" ? f.type : "string" }]));
  return {
    platforms, qr, bindable: catalog.filter(p => !p.isBuiltin || p.role !== "account_bridge").map(p => p.platform),
    config: { type:"object", properties, additionalProperties:false },
    secrets: { ...CONNECTOR_SECRETS_SCHEMA, properties: { ...CONNECTOR_SECRETS_SCHEMA.properties,
      ...Object.fromEntries(keys.map(key => [key, { type:"string" }])) } },
  };
}

export function declaredConfig(meta: ConnectorPlatformMeta | undefined, value: unknown) {
  if (!meta) return {};
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("连接配置必须是对象。");
  const config: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    const field = meta.configFields?.find(f => f.key === key);
    if (!field || ["__proto__", "constructor", "prototype"].includes(key)) throw new Error("该连接未声明此配置字段。");
    const expected = ["boolean", "number"].includes(field.type) ? field.type : "string";
    if (typeof v !== expected || (typeof v === "number" && !Number.isFinite(v)) ||
        (field.type === "select" && !field.options?.some(o => v === o.value))) throw new Error("连接配置值无效。");
    config[key] = v;
  }
  return config;
}
export interface BundledQrInput {
  agentId?: string;
  platform: ConnectorPlatform;
  config?: Record<string,unknown>;
  feishuRegion?: "feishu" | "lark";
}

export function normalizeQrOptions(input: Record<string, unknown>): Required<Pick<BundledQrInput, "feishuRegion">> {
  return { feishuRegion: input.feishuRegion === "lark" ? "lark" : "feishu" };
}

export function parseQrInput(input: Record<string, unknown>, catalog: readonly ConnectorPlatformMeta[] = BUILTIN_CONNECTOR_PLATFORM_CATALOG) {
  const provider = catalog.find(p => p.platform === input.platform && p.supportsQrOnboarding);
  if (!provider) throw new Error("该平台未安装、已停用或不支持扫码接入。");
  return { platform:provider.platform, ...normalizeQrOptions(input),
    ...(input.config ? { config:declaredConfig(provider,input.config) } : {}) };
}

export const qrDescription = "Run QR onboarding for an installed connector. `action='begin'` starts a NEW connection for a declared platform. Never use onboarding to request document access for an existing account. Use only tools authorized in this session. `action='poll'` (space retries >=5-10s) saves & starts the binding.";
export const qrProperties = {
  feishuRegion: { type: "string", enum: ["feishu", "lark"] },
};

export function qrCardFields({ platform, feishuRegion }: BundledQrInput, agentName: string) {
  const platformName = platform === "feishu"
    ? (feishuRegion === "lark" ? "Lark" : "飞书")
    : platformDisplayName(platform);
  return {
    title: `扫码接入${platformName}`,
    description: platform.startsWith("ext:")
      ? `请用对应客户端扫码，确认后将连接绑定到「${agentName}」。`
      : platform === "wechat"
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
  return typeof platform === "string" && isValidConnectorPlatformId(platform) ? platform : undefined;
}

// Only for existing clients that predate the platform catalog.
export function legacyConnectorDefaults(input: import("../types.ts").PlatformEndpointUpsertInput) {
  const provider = BUILTIN_CONNECTOR_PLATFORM_CATALOG.find(p => p.platform === input.platform);
  return {
    identityKind: input.config?.useRssFallback ? "feed_public" as const : provider?.identities?.[0] ?? "bot" as const,
    externalAppId: input.secrets?.appId?.trim() || input.secrets?.clientId?.trim() || input.secrets?.redditClientId?.trim(),
  };
}
