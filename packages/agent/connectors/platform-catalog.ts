import {
  getDynamicPlatformMetadata,
  isExternalConnectorPlatform,
  type BuiltinConnectorPlatform,
  type ConnectorExtensionManifest,
  type ConnectorPlatform,
  type ConnectorPlatformMeta,
  type ConnectorSidecarSource,
  type ExternalConnectorPlatform,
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
    isBuiltin: true,
    supportsQrOnboarding: true,
    supportsRemoteApproval: true,
    supportsGroups: true,
  },
  {
    platform: "wechat",
    name: "微信（个人号）",
    shortName: "微信",
    category: "即时通讯",
    tagline: "微信官方 iLink 协议，扫码直连免公网部署；可用于手机远程拍板或绑定给伙伴私聊",
    capabilities: ["扫码即用", "1 对 1 私聊", "远程拍板"],
    role: "im_chat",
    isBuiltin: true,
    supportsQrOnboarding: true,
    supportsRemoteApproval: true,
    supportsGroups: false,
  },
  {
    platform: "wecom",
    name: "企业微信",
    shortName: "企业微信",
    category: "办公协作",
    tagline: "企业微信智能机器人 WebSocket 长连接，支持私聊、群聊与手机审批推送",
    capabilities: ["WebSocket 长连接", "私聊 / 群聊", "远程拍板"],
    role: "im_chat",
    isBuiltin: true,
    supportsQrOnboarding: false,
    supportsRemoteApproval: true,
    supportsGroups: true,
  },
  {
    platform: "dingtalk",
    name: "钉钉",
    shortName: "钉钉",
    category: "办公协作",
    tagline: "钉钉 Stream 模式免公网接入，支持扫码注册、群聊协作与远程拍板",
    capabilities: ["扫码即用", "Stream 长连接", "远程拍板"],
    role: "im_chat",
    isBuiltin: true,
    supportsQrOnboarding: true,
    supportsRemoteApproval: true,
    supportsGroups: true,
  },
  {
    platform: "slack",
    name: "Slack",
    shortName: "Slack",
    category: "办公协作",
    tagline: "使用 Bot Token 接入 Slack 频道消息、会话读取与远程审批",
    capabilities: ["私聊 / 频道", "历史拉取", "远程拍板"],
    role: "im_chat",
    isBuiltin: true,
    supportsQrOnboarding: false,
    supportsRemoteApproval: true,
    supportsGroups: true,
  },
  {
    platform: "telegram",
    name: "Telegram",
    shortName: "Telegram",
    category: "即时通讯",
    tagline: "使用 Bot Token 接入 Telegram 私聊与群组，支持长轮询与手机远程审批",
    capabilities: ["长轮询免公网", "私聊 / 群组", "远程拍板"],
    role: "im_chat",
    isBuiltin: true,
    supportsQrOnboarding: false,
    supportsRemoteApproval: true,
    supportsGroups: true,
  },
  {
    platform: "email",
    name: "通用邮箱 (IMAP/SMTP)",
    shortName: "邮箱",
    category: "办公协作",
    tagline: "通过 IMAP/SMTP 接入任意企业或个人邮箱，读取收件箱与发送回复",
    capabilities: ["IMAP 收件", "SMTP 发信", "通用标准协议"],
    role: "account_bridge",
    isBuiltin: true,
    supportsQrOnboarding: false,
    supportsRemoteApproval: false,
    supportsGroups: false,
  },
  {
    platform: "caldav",
    name: "CalDAV 日历",
    shortName: "CalDAV",
    category: "办公协作",
    tagline: "通过标准 CalDAV 接入 iCloud、Nextcloud 等外部日程，供伙伴同步查询",
    capabilities: ["标准 CalDAV", "日程读取", "跨平台同步"],
    role: "account_bridge",
    isBuiltin: true,
    supportsQrOnboarding: false,
    supportsRemoteApproval: false,
    supportsGroups: false,
  },
  {
    platform: "notion",
    name: "Notion",
    shortName: "Notion",
    category: "知识库",
    tagline: "接入 Notion Integration Token，供伙伴检索与读取知识库页面",
    capabilities: ["知识库检索", "页面读取", "多空间支持"],
    role: "account_bridge",
    isBuiltin: true,
    supportsQrOnboarding: false,
    supportsRemoteApproval: false,
    supportsGroups: false,
  },
  {
    platform: "linear",
    name: "Linear",
    shortName: "Linear",
    category: "代码与协作",
    tagline: "接入 Linear API Key，供伙伴查询项目任务与跟踪 Issue 进展",
    capabilities: ["Issue 追踪", "团队同步", "研发协作"],
    role: "account_bridge",
    isBuiltin: true,
    supportsQrOnboarding: false,
    supportsRemoteApproval: false,
    supportsGroups: false,
  },
  {
    platform: "reddit",
    name: "Reddit",
    shortName: "Reddit",
    category: "社区信息流",
    tagline: "免凭证 RSS 或 OAuth 监听子版块与关键词动态，定时汇总给伙伴",
    capabilities: ["RSS / OAuth", "关键词监控", "摘要汇总"],
    role: "feed",
    isBuiltin: true,
    supportsQrOnboarding: false,
    supportsRemoteApproval: false,
    supportsGroups: false,
  },
  {
    platform: "webhook",
    name: "通用 Webhook",
    shortName: "Webhook",
    category: "开放集成",
    tagline: "推送定时汇报与监听结果到 Slack、Discord、企业微信、n8n 或任意 HTTP 服务，支持 HMAC-SHA256 签名",
    capabilities: ["Slack / Discord / 企微", "HMAC 签名", "定时/监听直推"],
    role: "feed",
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
  manifest: ConnectorExtensionManifest,
  iconDataUrl?: string,
  sidecarInstalled?: boolean,
  sidecarSource?: ConnectorSidecarSource,
): ConnectorPlatformMeta {
  const platform = `ext:${manifest.slug}` as ExternalConnectorPlatform;
  const caps = manifest.connector.capabilities;
  const supportsQrOnboarding = Boolean(caps.supportsQrOnboarding);
  const supportsGroups = Boolean(caps.supportsGroups);
  const supportsRemoteApproval = caps.supportsRemoteApproval ?? (manifest.connector.role === "im_chat" && caps.outbound.canReply);
  const sidecarSpec = manifest.runtime.sidecar;
  const supportsSidecar = Boolean(sidecarSpec);

  const badges: string[] = [];
  if (supportsQrOnboarding) badges.push("扫码接入");
  if (supportsGroups) badges.push("私聊 / 群聊");
  else if (manifest.connector.role === "im_chat") badges.push("私聊对话");
  if (supportsRemoteApproval) badges.push("远程拍板");
  if (supportsSidecar) badges.push("支持托管服务");
  if (badges.length === 0) {
    badges.push(caps.ingestion.includes("push_ws") ? "长连接" : "定时拉取");
  }

  return {
    platform,
    name: manifest.name,
    shortName: manifest.shortName?.trim() || manifest.name,
    category: manifest.category || "第三方扩展",
    tagline: manifest.tagline,
    capabilities: badges.slice(0, 4),
    role: manifest.connector.role,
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
    riskLevel: manifest.riskLevel ?? (manifest.runtime.permissions.includes("process:sidecar") ? "elevated" : "standard"),
    ...(manifest.riskNotice ? { riskNotice: manifest.riskNotice } : {}),
    extensionSlug: manifest.slug,
    extensionVersion: manifest.version,
    ...(manifest.author ? { extensionAuthor: manifest.author } : {}),
    ...(manifest.connector.configFields ? { configFields: manifest.connector.configFields } : {}),
    ...(manifest.connector.secretFields ? { secretFields: manifest.connector.secretFields } : {}),
    ...(manifest.connector.defaultPolicies ? { defaultPolicies: manifest.connector.defaultPolicies } : {}),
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
