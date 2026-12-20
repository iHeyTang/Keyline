import { bundledFields } from "./plugins/bundled-fields.ts";
import type { KeylinePluginManifest } from "../plugins/types.ts";
import {
  getDynamicPlatformMetadata,
  isExternalConnectorPlatform,
  type BuiltinConnectorPlatform,
  type ConnectorPlatform,
  type ConnectorPlatformMeta,
  type ConnectorSidecarSource,
  type ExternalConnectorPlatform,
  type PluginConnectorContribution,
} from "./types.ts";

export const BUILTIN_CONNECTOR_PLATFORM_CATALOG: readonly ConnectorPlatformMeta[] = [
  {
    platform: "github",
    name: "GitHub",
    shortName: "GitHub",
    category: "代码与协作",
    tagline: "软件层统一绑定个人或企业 GitHub 账号（支持多账号）；全部伙伴可按需读仓库与 Issue/PR，配合「自动化监听」自动响应指定仓库动态",
    capabilities: ["多账号支持", "Issue / PR 桥接", "仓库监听自动化"],
    role: "account_bridge",
    identities: ["user_oauth"],
    isBuiltin: true,
    supportsQrOnboarding: false,
    supportsRemoteApproval: false,
    supportsGroups: false,
  },
  {
    platform: "feishu",
    name: "飞书 / Lark",
    shortName: "飞书",
    category: "办公协作",
    tagline: "软件层接入飞书机器人，支持同时接入多个；独立用于手机远程拍板、飞书文档/知识库桥接，也可一键绑定给指定伙伴聊天",
    capabilities: ["扫码即用", "通知 / 文档桥接", "可绑伙伴聊天"],
    role: "im_chat",
    identities: ["bot", "user_oauth"],
    isBuiltin: true,
    supportsQrOnboarding: true,
    supportsRemoteApproval: true,
    supportsGroups: true,
  },
  {
    ...bundledFields.wechat,
    platform: "wechat",
    name: "微信（个人号）",
    shortName: "微信",
    category: "即时通讯",
    tagline: "微信官方 iLink 协议，扫码直连免公网部署；可用于手机远程拍板或绑定给伙伴私聊",
    capabilities: ["扫码即用", "1 对 1 私聊", "远程拍板"],
    role: "im_chat",
    identities: ["bot"],
    isBuiltin: true,
    supportsQrOnboarding: true,
    supportsRemoteApproval: true,
    supportsGroups: false,
  },
  {
    ...bundledFields.wecom,
    platform: "wecom",
    name: "企业微信",
    shortName: "企业微信",
    category: "办公协作",
    tagline: "企业微信智能机器人 WebSocket 长连接，支持私聊、群聊与手机审批推送",
    capabilities: ["WebSocket 长连接", "私聊 / 群聊", "远程拍板"],
    role: "im_chat",
    identities: ["bot"],
    isBuiltin: true,
    supportsQrOnboarding: false,
    supportsRemoteApproval: true,
    supportsGroups: true,
  },
  {
    ...bundledFields.dingtalk,
    platform: "dingtalk",
    name: "钉钉",
    shortName: "钉钉",
    category: "办公协作",
    tagline: "钉钉 Stream 模式免公网接入，支持扫码注册、群聊协作与远程拍板",
    capabilities: ["扫码即用", "Stream 长连接", "远程拍板"],
    role: "im_chat",
    identities: ["bot"],
    isBuiltin: true,
    supportsQrOnboarding: true,
    supportsRemoteApproval: true,
    supportsGroups: true,
  },
  {
    ...bundledFields.webhook,
    platform: "webhook",
    name: "通用 Webhook",
    shortName: "Webhook",
    category: "开放集成",
    tagline: "推送定时汇报与监听结果到 Slack、Discord、企业微信、n8n 或任意 HTTP 服务，支持 HMAC-SHA256 签名",
    capabilities: ["Slack / Discord / 企微", "HMAC 签名", "定时/监听直推"],
    role: "feed",
    identities: ["bot"],
    isBuiltin: true,
    supportsQrOnboarding: false,
    supportsRemoteApproval: false,
    supportsGroups: false,
  },
];

const BUILTIN_CATALOG_BY_PLATFORM = new Map<BuiltinConnectorPlatform, ConnectorPlatformMeta>(
  BUILTIN_CONNECTOR_PLATFORM_CATALOG.map((item) => [item.platform as BuiltinConnectorPlatform, item]),
);

export function getBuiltinPlatformMeta(platform: BuiltinConnectorPlatform): ConnectorPlatformMeta {
  return BUILTIN_CATALOG_BY_PLATFORM.get(platform)!;
}

export function buildExternalPlatformMeta(
  manifest: KeylinePluginManifest,
  connector: PluginConnectorContribution,
  platform: ExternalConnectorPlatform,
  iconDataUrl?: string,
  sidecarInstalled?: boolean,
  sidecarSource?: ConnectorSidecarSource,
): ConnectorPlatformMeta {
  const caps = connector.capabilities;
  const supportsQrOnboarding = Boolean(caps.supportsQrOnboarding);
  const supportsGroups = Boolean(caps.supportsGroups);
  const supportsRemoteApproval = caps.supportsRemoteApproval ?? (connector.role === "im_chat" && caps.outbound.canReply);
  const sidecarSpec = manifest.runtime.sidecar;
  const supportsSidecar = Boolean(sidecarSpec);

  const badges: string[] = [];
  if (supportsQrOnboarding) badges.push("扫码接入");
  if (supportsGroups) badges.push("私聊 / 群聊");
  else if (connector.role === "im_chat") badges.push("私聊对话");
  if (supportsRemoteApproval) badges.push("远程拍板");
  if (supportsSidecar) badges.push("支持托管服务");
  if (badges.length === 0) {
    badges.push(caps.ingestion.includes("push_ws") ? "长连接" : "定时拉取");
  }

  return {
    platform,
    name: manifest.name,
    shortName: manifest.shortName?.trim() || manifest.name,
    category: manifest.category || "能力插件",
    tagline: manifest.tagline,
    capabilities: badges.slice(0, 4),
    role: connector.role,
    identities: caps.identities,
    isBuiltin: false,
    ...(iconDataUrl ? { iconDataUrl } : {}),
    supportsQrOnboarding,
    supportsRemoteApproval,
    supportsGroups,
    supportsSidecar,
    ...(sidecarSpec ? { sidecarCommand: sidecarSpec.command } : {}),
    ...(sidecarSpec?.toggleConfigKey ? { sidecarToggleConfigKey: sidecarSpec.toggleConfigKey } : {}),
    ...(typeof sidecarInstalled === "boolean" ? { sidecarInstalled } : {}),
    ...(sidecarSource ? { sidecarSource } : {}),
    ...(sidecarSpec?.install ? {
      sidecarInstall: {
        command: sidecarSpec.command,
        manager: sidecarSpec.install.manager,
        packageName: sidecarSpec.install.packageName,
        ...(sidecarSpec.install.description ? { description: sidecarSpec.install.description } : {}),
      },
    } : {}),
    riskLevel: manifest.riskLevel,
    ...(manifest.riskNotice ? { riskNotice: manifest.riskNotice } : {}),
    pluginSlug: manifest.slug,
    pluginVersion: manifest.version,
    ...(manifest.author ? { pluginAuthor: manifest.author } : {}),
    ...(connector.configFields ? { configFields: connector.configFields } : {}),
    ...(connector.secretFields ? { secretFields: connector.secretFields } : {}),
    ...(connector.defaultPolicies ? { defaultPolicies: connector.defaultPolicies } : {}),
  };
}

export function fallbackExternalPlatformLabel(platform: ConnectorPlatform): string {
  const dynamic = getDynamicPlatformMetadata(platform);
  if (dynamic) return dynamic.shortName || dynamic.name;
  if (isExternalConnectorPlatform(platform)) {
    return platform.slice(4);
  }
  return platform;
}
