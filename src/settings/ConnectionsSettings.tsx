import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button, CapsuleSelect, Modal, Switch } from "../../packages/ui/index.js";
import { tr, useI18n } from "../shared/i18n";
import type {
  ConnectorEndpointStatus,
  ConnectorPlatform,
  ConnectorPlatformMeta,
  ConnectorVerifyResult,
  PlatformEndpoint,
  PlatformEndpointSummary,
  PlatformEndpointUpsertInput,
} from "../../packages/agent/protocol.ts";
import {
  buildDefaultExternalConfig,
  CalloutAlertIcon,
  DynamicConnectorFields,
  formatSidecarDetectionBadge,
  isExternalPlatformId,
  loadExternalConnectorDraft,
  ModalTitleWithClose,
  resolvePlatformDisplayLabel,
  resolvePlatformLogoSrc,
  resolvePlatformShortLabel,
  resolveSidecarToggleKey,
  saveExternalConnectorDraft,
  serializeExternalConfigPayload,
  serializeExternalSecretsPayload,
  SidecarInstallerBanner,
  sidecarTargetFromPlatformMeta,
} from "../shared/connector-extension-ui";
import {
  isSidecarRunning,
  runtimeInstallManager,
} from "./runtime-install-manager";
import { encodeQrDataUrl } from "../shared/qr-svg";
import dingtalkLogoUrl from "../panels/assets/connectors/dingtalk.png";
import feishuLogoUrl from "../panels/assets/connectors/feishu.svg";
import githubLogoUrl from "../panels/assets/connectors/github.svg";
import redditLogoUrl from "../panels/assets/connectors/reddit.svg";
import wechatLogoUrl from "../panels/assets/connectors/wechat.svg";
import wecomLogoUrl from "../panels/assets/connectors/wecom.svg";
import { SettingsHeading } from "./controls";

interface GhCliStatus {
  installed: boolean;
  authenticated: boolean;
  hostname?: string;
  login?: string;
  message?: string;
}

interface QrBeginResponse {
  sessionId: string;
  platform: ConnectorPlatform;
  verificationUri: string;
  qrImageDataUrl?: string;
  userCode?: string;
  expiresInSeconds: number;
  intervalSeconds: number;
}

type QrPollResponse =
  | { status: "pending"; intervalSeconds: number; scanned?: boolean }
  | { status: "success"; endpoint?: PlatformEndpoint; ownerOpenId?: string; domain?: string }
  | { status: "denied" | "expired" | "failed"; error: string };

type QrUiState =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "waiting"; sessionId: string; verificationUri: string; qrDataUrl: string; userCode?: string; scanned?: boolean }
  | { phase: "success" }
  | { phase: "error"; message: string };

interface EndpointFormState {
  endpointId?: string;
  platform: ConnectorPlatform;
  label: string;
  enabled: boolean;
  hasExistingSecret: boolean;
  // GitHub
  githubToken: string;
  githubApiBaseUrl: string;
  githubWebBaseUrl: string;
  githubAuthKind: "pat" | "oauth" | "gh_cli";
  // Feishu
  appId: string;
  appSecret: string;
  feishuDomain: string;
  // DingTalk
  clientId: string;
  clientSecret: string;
  robotCode: string;
  // WeChat
  wechatBotToken: string;
  wechatBotId: string;
  wechatDomain: string;
  // WeCom
  wecomBotId: string;
  wecomBotSecret: string;
  wecomWsUrl: string;
  // Reddit
  redditMode: "rss" | "oauth";
  redditClientId: string;
  redditClientSecret: string;
  redditRefreshToken: string;
  subreddits: string;
  keywords: string;
  // Webhook
  webhookUrl: string;
  webhookSecret: string;
  webhookFormat: "generic" | "slack" | "discord" | "wecom";
  webhookPollUrl: string;
  // Slack / Telegram
  slackBotToken: string;
  slackAllowChatIds: string;
  telegramBotToken: string;
  // Universal Email (IMAP/SMTP)
  imapHost: string;
  imapPort: string;
  smtpHost: string;
  smtpPort: string;
  emailUsername: string;
  emailPassword: string;
  mailbox: string;
  // CalDAV
  caldavUrl: string;
  caldavUsername: string;
  caldavPassword: string;
  // Notion / Linear
  notionToken: string;
  linearApiKey: string;
  // Owner IDs
  ownerCanonicalIds: string;
  // External connector extension dynamic fields
  extConfig: Record<string, unknown>;
  extSecrets: Record<string, string>;
}

const WEBHOOK_LOGO_DATA_URL = `data:image/svg+xml;utf8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><rect width="24" height="24" rx="6" fill="#4F46E5"/><path d="M12 6a2.3 2.3 0 1 0 0 4.6A2.3 2.3 0 0 0 12 6Zm0 4.6v2.1m0 0-3.4 3.6m3.4-3.6 3.4 3.6M7.2 15.8a1.9 1.9 0 1 0 2.6.6m7-0.6a1.9 1.9 0 1 1-2.6.6" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
)}`;

const PLATFORM_LOGOS: Record<ConnectorPlatform, string> = {
  github: githubLogoUrl,
  feishu: feishuLogoUrl,
  wechat: wechatLogoUrl,
  wecom: wecomLogoUrl,
  dingtalk: dingtalkLogoUrl,
  slack: `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#4A154B"/><text x="12" y="16" text-anchor="middle" fill="#fff" font-size="12" font-weight="700">S</text></svg>')}`,
  telegram: `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#229ED9"/><text x="12" y="16" text-anchor="middle" fill="#fff" font-size="12" font-weight="700">T</text></svg>')}`,
  email: `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#2563EB"/><text x="12" y="16" text-anchor="middle" fill="#fff" font-size="12" font-weight="700">@</text></svg>')}`,
  caldav: `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#059669"/><text x="12" y="16" text-anchor="middle" fill="#fff" font-size="12" font-weight="700">C</text></svg>')}`,
  notion: `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#111827"/><text x="12" y="16" text-anchor="middle" fill="#fff" font-size="12" font-weight="700">N</text></svg>')}`,
  linear: `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#5E6AD2"/><text x="12" y="16" text-anchor="middle" fill="#fff" font-size="12" font-weight="700">L</text></svg>')}`,
  reddit: redditLogoUrl,
  webhook: WEBHOOK_LOGO_DATA_URL,
};

function getPlatformLabels(trFn: typeof tr): Record<string, string> {
  return {
    github: "GitHub",
    feishu: trFn("飞书 / Lark", "Feishu / Lark"),
    wechat: trFn("微信（个人号）", "WeChat (Personal)"),
    wecom: trFn("企业微信", "WeCom"),
    dingtalk: trFn("钉钉", "DingTalk"),
    slack: "Slack",
    telegram: "Telegram",
    email: trFn("通用邮箱 (IMAP/SMTP)", "Email (IMAP/SMTP)"),
    caldav: trFn("CalDAV 日历", "CalDAV Calendar"),
    notion: "Notion",
    linear: "Linear",
    reddit: "Reddit",
    webhook: trFn("通用 Webhook", "Generic Webhook"),
  };
}

function getPlatformShortLabels(trFn: typeof tr): Record<string, string> {
  return {
    github: "GitHub",
    feishu: trFn("飞书", "Feishu"),
    wechat: trFn("微信", "WeChat"),
    wecom: trFn("企业微信", "WeCom"),
    dingtalk: trFn("钉钉", "DingTalk"),
    slack: "Slack",
    telegram: "Telegram",
    email: trFn("邮箱", "Email"),
    caldav: "CalDAV",
    notion: "Notion",
    linear: "Linear",
    reddit: "Reddit",
    webhook: "Webhook",
  };
}

interface PlatformCatalogItem {
  platform: ConnectorPlatform;
  name: string;
  category: string;
  tagline: string;
  capabilities: readonly string[];
}

function getPlatformCatalog(trFn: typeof tr): readonly PlatformCatalogItem[] {
  return [
    {
      platform: "github",
      name: "GitHub",
      category: trFn("代码与协作", "Code & Collaboration"),
      tagline: trFn(
        "软件层统一绑定个人或企业 GitHub 账号（支持多账号）；全部伙伴可按需读仓库与 Issue/PR，配合「自动化监听」自动响应指定仓库动态",
        "Connect personal or enterprise GitHub accounts at the app level (multi-account supported). All Partners can access repos and Issues/PRs, and pair with Automation watchers to react to repo activity.",
      ),
      capabilities: [
        trFn("多账号支持", "Multi-account"),
        trFn("Issue / PR 桥接", "Issue / PR Bridge"),
        trFn("仓库监听自动化", "Repo Watchers"),
      ],
    },
    {
      platform: "feishu",
      name: trFn("飞书 / Lark", "Feishu / Lark"),
      category: trFn("办公协作", "Workplace Collaboration"),
      tagline: trFn(
        "软件层接入飞书机器人，支持同时接入多个；独立用于手机远程拍板、飞书文档/知识库桥接，也可一键绑定给指定伙伴聊天",
        "Connect one or more Feishu bots at the app level. Use standalone for mobile remote approvals and Feishu Docs/Wiki bridging, or bind to a specific Partner for chat.",
      ),
      capabilities: [
        trFn("扫码即用", "QR Setup"),
        trFn("通知 / 文档桥接", "Alerts / Docs Bridge"),
        trFn("可绑伙伴聊天", "Bind to Partner"),
      ],
    },
    {
      platform: "wechat",
      name: trFn("微信（个人号）", "WeChat (Personal)"),
      category: trFn("即时通讯", "Instant Messaging"),
      tagline: trFn(
        "微信官方 iLink 协议，扫码直连免公网部署；可用于手机远程拍板或绑定给伙伴私聊",
        "Official WeChat iLink protocol — scan QR to connect with no public server needed. Use for mobile remote approvals or bind to a Partner for direct chat.",
      ),
      capabilities: [
        trFn("扫码即用", "QR Setup"),
        trFn("1 对 1 私聊", "1-on-1 DM"),
        trFn("远程拍板", "Remote Approval"),
      ],
    },
    {
      platform: "wecom",
      name: trFn("企业微信", "WeCom"),
      category: trFn("办公协作", "Workplace Collaboration"),
      tagline: trFn(
        "企业微信智能机器人 WebSocket 长连接，支持私聊、群聊与手机审批推送",
        "WeCom smart bot over persistent WebSocket — supports direct chat, group chat, and mobile approval notifications.",
      ),
      capabilities: [
        trFn("WebSocket 长连接", "WebSocket Stream"),
        trFn("私聊 / 群聊", "DM / Group Chat"),
        trFn("远程拍板", "Remote Approval"),
      ],
    },
    {
      platform: "dingtalk",
      name: trFn("钉钉", "DingTalk"),
      category: trFn("办公协作", "Workplace Collaboration"),
      tagline: trFn(
        "Stream 长连接直连企业群与单聊机器人，支持扫码快速注册",
        "Direct Stream connection for group and DM bots with quick QR registration.",
      ),
      capabilities: [
        trFn("Stream 长连接", "Stream Connection"),
        trFn("扫码注册", "QR Registration"),
        trFn("远程拍板", "Remote Approval"),
      ],
    },
    {
      platform: "slack",
      name: "Slack",
      category: trFn("国际 IM", "Global Messaging"),
      tagline: trFn(
        "通过 Bot Token 双向接入 Slack 频道与私聊，支持线程回复、历史轮询与远程拍板",
        "Two-way Slack channel and DM integration via Bot Token with thread replies, history polling, and remote approvals.",
      ),
      capabilities: [
        trFn("频道 / 私聊", "Channels / DMs"),
        trFn("线程回复", "Thread Replies"),
        trFn("远程拍板", "Remote Approval"),
      ],
    },
    {
      platform: "telegram",
      name: "Telegram",
      category: trFn("国际 IM", "Global Messaging"),
      tagline: trFn(
        "通过 @BotFather Token 双向接入 Telegram 机器人，免公网部署支持私聊、群组与审批",
        "Two-way Telegram bot via @BotFather Token — no public server required, supporting DMs, groups, and approvals.",
      ),
      capabilities: [
        trFn("免公网轮询", "No Public Server"),
        trFn("私聊 / 群组", "DMs / Groups"),
        trFn("远程拍板", "Remote Approval"),
      ],
    },
    {
      platform: "email",
      name: trFn("通用邮箱 (IMAP/SMTP)", "Email (IMAP/SMTP)"),
      category: trFn("通用协议", "Standard Protocols"),
      tagline: trFn(
        "直连 Gmail / Outlook / iCloud / QQ / 企业邮箱，支持未读邮件收件与自动回信",
        "Connect directly to Gmail, Outlook, iCloud, QQ, or custom mail servers for reading unread mail and sending replies.",
      ),
      capabilities: [
        trFn("纯 TLS IMAP", "TLS IMAP"),
        trFn("SMTP 发信", "SMTP Send"),
        trFn("跨厂商通用", "Cross-Provider"),
      ],
    },
    {
      platform: "caldav",
      name: trFn("CalDAV 日历", "CalDAV Calendar"),
      category: trFn("通用协议", "Standard Protocols"),
      tagline: trFn(
        "连接 Apple iCloud / Nextcloud / Fastmail 等标准 CalDAV 日历，读取与创建日程",
        "Connect standard CalDAV calendars like Apple iCloud, Nextcloud, or Fastmail to read and create events.",
      ),
      capabilities: [
        trFn("WebDAV 标准", "WebDAV Standard"),
        trFn("日程查询", "Read Events"),
        trFn("创建事件", "Create Events"),
      ],
    },
    {
      platform: "notion",
      name: "Notion",
      category: trFn("知识协作", "Knowledge & Docs"),
      tagline: trFn(
        "接入 Notion Integration，支持伙伴检索、读取、创建页面并在更新时自动同步",
        "Connect a Notion Integration so Partners can search, read, create pages, and sync on updates.",
      ),
      capabilities: [
        trFn("全文检索", "Full-Text Search"),
        trFn("读写页面", "Read & Write Pages"),
        trFn("变更监听", "Change Watch"),
      ],
    },
    {
      platform: "linear",
      name: "Linear",
      category: trFn("研发协作", "Engineering"),
      tagline: trFn(
        "接入 Linear GraphQL API，支持伙伴拉取 Issue、创建任务与自动发表评审评论",
        "Connect the Linear GraphQL API so Partners can fetch Issues, create tasks, and post review comments.",
      ),
      capabilities: [
        trFn("Issue 管理", "Issue Tracking"),
        trFn("评论同步", "Comment Sync"),
        trFn("研发动态", "Dev Activity"),
      ],
    },
    {
      platform: "reddit",
      name: "Reddit",
      category: trFn("社区信息流", "Community Feeds"),
      tagline: trFn(
        "免凭证 RSS 或 OAuth 监听子版块与关键词动态",
        "Watch subreddits and keywords via credential-free RSS or OAuth.",
      ),
      capabilities: [
        trFn("子版块监听", "Subreddit Watch"),
        "RSS / OAuth",
      ],
    },
    {
      platform: "webhook",
      name: trFn("通用 Webhook", "Generic Webhook"),
      category: trFn("开放集成", "Open Integration"),
      tagline: trFn(
        "推送定时汇报与监听结果到 Slack、Discord、企微群或自定义 HTTP 服务",
        "Push scheduled briefings and watcher events to Slack, Discord, WeCom groups, or custom HTTP endpoints.",
      ),
      capabilities: [
        trFn("HMAC 签名", "HMAC Signing"),
        trFn("定时/监听推送", "Scheduled / Watcher Push"),
      ],
    },
  ];
}

function getStatusMeta(
  status: ConnectorEndpointStatus,
  trFn: typeof tr,
): { label: string; state: "ready" | "busy" | "warn" | "offline" } {
  switch (status) {
    case "connected":
      return { label: trFn("已连接", "Connected"), state: "ready" };
    case "connecting":
      return { label: trFn("连接中", "Connecting"), state: "busy" };
    case "reconnecting":
      return { label: trFn("重连中", "Reconnecting"), state: "warn" };
    case "error":
      return { label: trFn("连接异常", "Connection Error"), state: "warn" };
    case "disabled":
      return { label: trFn("已停用", "Disabled"), state: "offline" };
    case "idle":
    default:
      return { label: trFn("待启动", "Idle"), state: "offline" };
  }
}

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function errorText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return tr("操作失败，请检查配置后重试。", "Operation failed. Please check your configuration and try again.");
}

function splitCsv(raw: string): string[] {
  return [...new Set(raw.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean))];
}

function isBuiltinQrPlatform(platform: ConnectorPlatform): platform is "feishu" | "dingtalk" | "wechat" {
  return platform === "feishu" || platform === "dingtalk" || platform === "wechat";
}

function createEmptyForm(
  platform: ConnectorPlatform,
  existingCount: number,
  meta?: ConnectorPlatformMeta,
  trFn: typeof tr = tr,
): EndpointFormState {
  const suffix = existingCount > 0 ? ` ${existingCount + 1}` : "";
  const defaultLabel = isExternalPlatformId(platform)
    ? `${meta?.name || platform.slice(4)}${suffix}`
    : platform === "github"
      ? `${trFn("GitHub 账号", "GitHub Account")}${suffix}`
      : platform === "feishu"
        ? `${trFn("飞书机器人", "Feishu Bot")}${suffix}`
        : platform === "wechat"
          ? `${trFn("微信（个人号）", "WeChat (Personal)")}${suffix}`
          : platform === "wecom"
            ? `${trFn("企业微信机器人", "WeCom Bot")}${suffix}`
            : platform === "dingtalk"
              ? `${trFn("钉钉机器人", "DingTalk Bot")}${suffix}`
              : platform === "slack"
                ? `${trFn("Slack 机器人", "Slack Bot")}${suffix}`
                : platform === "telegram"
                  ? `${trFn("Telegram 机器人", "Telegram Bot")}${suffix}`
                  : platform === "email"
                    ? `${trFn("通用邮箱", "Email")}${suffix}`
                    : platform === "caldav"
                      ? `${trFn("CalDAV 日历", "CalDAV Calendar")}${suffix}`
                      : platform === "notion"
                        ? `${trFn("Notion 工作区", "Notion Workspace")}${suffix}`
                        : platform === "linear"
                          ? `${trFn("Linear 团队", "Linear Team")}${suffix}`
                          : platform === "webhook"
                            ? `${trFn("Webhook 推送", "Webhook Push")}${suffix}`
                            : `${trFn("Reddit 监听", "Reddit Watcher")}${suffix}`;
  return {
    platform,
    label: defaultLabel,
    enabled: true,
    hasExistingSecret: false,
    githubToken: "",
    githubApiBaseUrl: "https://api.github.com",
    githubWebBaseUrl: "https://github.com",
    githubAuthKind: "pat",
    appId: "",
    appSecret: "",
    feishuDomain: "https://open.feishu.cn",
    clientId: "",
    clientSecret: "",
    robotCode: "",
    wechatBotToken: "",
    wechatBotId: "",
    wechatDomain: "https://ilinkai.weixin.qq.com",
    wecomBotId: "",
    wecomBotSecret: "",
    wecomWsUrl: "wss://openws.work.weixin.qq.com",
    redditMode: "rss",
    redditClientId: "",
    redditClientSecret: "",
    redditRefreshToken: "",
    subreddits: "LocalLLaMA",
    keywords: "",
    webhookUrl: "",
    webhookSecret: "",
    webhookFormat: "generic",
    webhookPollUrl: "",
    slackBotToken: "",
    slackAllowChatIds: "",
    telegramBotToken: "",
    imapHost: "imap.gmail.com",
    imapPort: "993",
    smtpHost: "smtp.gmail.com",
    smtpPort: "465",
    emailUsername: "",
    emailPassword: "",
    mailbox: "INBOX",
    caldavUrl: "",
    caldavUsername: "",
    caldavPassword: "",
    notionToken: "",
    linearApiKey: "",
    ownerCanonicalIds: "",
    extConfig: isExternalPlatformId(platform)
      ? loadExternalConnectorDraft(platform, meta)
      : buildDefaultExternalConfig(meta?.configFields),
    extSecrets: {},
  };
}

function formFromEndpoint(ep: PlatformEndpoint, meta?: ConnectorPlatformMeta): EndpointFormState {
  const extDefaults = isExternalPlatformId(ep.platform) ? buildDefaultExternalConfig(meta?.configFields) : {};
  return {
    endpointId: ep.id,
    platform: ep.platform,
    label: ep.label,
    enabled: ep.enabled,
    hasExistingSecret: Boolean(ep.hasSecret),
    githubToken: "",
    githubApiBaseUrl: ep.config.githubApiBaseUrl || "https://api.github.com",
    githubWebBaseUrl: ep.config.githubWebBaseUrl || "https://github.com",
    githubAuthKind: ep.config.githubAuthKind || "pat",
    appId: ep.platform === "feishu" ? (ep.externalAppId ?? "") : "",
    appSecret: "",
    feishuDomain: ep.platform === "feishu" ? (ep.config.domain || "https://open.feishu.cn") : "https://open.feishu.cn",
    clientId: ep.platform === "dingtalk" ? (ep.externalAppId ?? "") : "",
    clientSecret: "",
    robotCode: ep.config.robotCode ?? "",
    wechatBotToken: "",
    wechatBotId: ep.platform === "wechat" ? (ep.externalAppId ?? "") : "",
    wechatDomain: ep.platform === "wechat" ? (ep.config.domain || "https://ilinkai.weixin.qq.com") : "https://ilinkai.weixin.qq.com",
    wecomBotId: ep.platform === "wecom" ? (ep.externalAppId ?? "") : "",
    wecomBotSecret: "",
    wecomWsUrl: ep.platform === "wecom" ? (ep.config.domain || "wss://openws.work.weixin.qq.com") : "wss://openws.work.weixin.qq.com",
    redditMode: ep.identityKind === "user_oauth" && !ep.config.useRssFallback ? "oauth" : "rss",
    redditClientId: ep.platform === "reddit" ? (ep.externalAppId ?? "") : "",
    redditClientSecret: "",
    redditRefreshToken: "",
    subreddits: (ep.config.subreddits ?? []).join(", "),
    keywords: (ep.config.keywords ?? []).join(", "),
    webhookUrl: ep.config.webhookUrl ?? "",
    webhookSecret: "",
    webhookFormat: ep.config.webhookFormat ?? "generic",
    webhookPollUrl: ep.config.pollUrl ?? "",
    slackBotToken: "",
    slackAllowChatIds: (ep.config.allowChatIds ?? []).join(", "),
    telegramBotToken: "",
    imapHost: ep.config.imapHost ?? "imap.gmail.com",
    imapPort: String(ep.config.imapPort ?? 993),
    smtpHost: ep.config.smtpHost ?? "smtp.gmail.com",
    smtpPort: String(ep.config.smtpPort ?? 465),
    emailUsername: ep.config.emailUsername ?? "",
    emailPassword: "",
    mailbox: ep.config.mailbox ?? "INBOX",
    caldavUrl: ep.config.caldavUrl ?? "",
    caldavUsername: ep.config.caldavUsername ?? "",
    caldavPassword: "",
    notionToken: "",
    linearApiKey: "",
    ownerCanonicalIds: (ep.config.ownerCanonicalIds ?? []).join(", "),
    extConfig: isExternalPlatformId(ep.platform) ? { ...extDefaults, ...(ep.config ?? {}) } : {},
    extSecrets: {},
  };
}

export function ConnectionsSettings({
  onOpenNotifications,
  onOpenPlugins,
  pendingConnectRequest,
  onConsumePendingConnect,
}: {
  onOpenNotifications?: () => void;
  onOpenPlugins?: () => void;
  pendingConnectRequest?: { platform: ConnectorPlatform; nonce: number } | null;
  onConsumePendingConnect?: () => void;
}) {
  const { tr: t, isEn, locale } = useI18n();
  const [summaries, setSummaries] = useState<PlatformEndpointSummary[]>([]);
  const [platformCatalog, setPlatformCatalog] = useState<ConnectorPlatformMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const [skipSidecarInstall, setSkipSidecarInstall] = useState(false);
  const installSnapshot = useSyncExternalStore(
    runtimeInstallManager.subscribe,
    runtimeInstallManager.getSnapshot,
    runtimeInstallManager.getSnapshot,
  );
  const installCompletionSeqRef = useRef(installSnapshot.completionSeq);

  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState<EndpointFormState>(() => createEmptyForm("github", 0, undefined, t));
  const [setupMode, setSetupMode] = useState<"qr" | "manual">("manual");
  const [feishuRegion, setFeishuRegion] = useState<"feishu" | "lark">("feishu");
  const [qrState, setQrState] = useState<QrUiState>({ phase: "idle" });
  const [qrNonce, setQrNonce] = useState(0);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectorVerifyResult | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);

  const [ghCliStatus, setGhCliStatus] = useState<GhCliStatus | null>(null);
  const [importingGhCli, setImportingGhCli] = useState(false);
  const [confirmDeleteTarget, setConfirmDeleteTarget] = useState<PlatformEndpointSummary | null>(null);

  const catalogByPlatform = useMemo(() => {
    const map = new Map<string, ConnectorPlatformMeta>();
    for (const item of platformCatalog) {
      map.set(item.platform, item);
    }
    return map;
  }, [platformCatalog]);

  const platformLabels = useMemo(() => getPlatformLabels(t), [t]);
  const platformShorts = useMemo(() => getPlatformShortLabels(t), [t]);

  const combinedCatalog = useMemo(() => {
    const builtins: Array<PlatformCatalogItem & { isExtension?: boolean; riskLevel?: "standard" | "elevated"; version?: string }> =
      getPlatformCatalog(t).map((item) => ({ ...item }));
    const externalMetas = platformCatalog.filter((m) => !m.isBuiltin);
    for (const ext of externalMetas) {
      builtins.push({
        platform: ext.platform,
        name: ext.name,
        category: ext.category || t("连接器插件", "Connector Plugin"),
        tagline: ext.tagline,
        capabilities: ext.capabilities,
        isExtension: true,
        riskLevel: ext.riskLevel,
        version: ext.pluginVersion,
      });
    }
    return builtins;
  }, [platformCatalog, t]);

  const supportsQrPlatform = useCallback((platform: ConnectorPlatform) => {
    if (isBuiltinQrPlatform(platform)) return true;
    return Boolean(catalogByPlatform.get(platform)?.supportsQrOnboarding);
  }, [catalogByPlatform]);

  const getLogo = useCallback((platform: ConnectorPlatform) =>
    resolvePlatformLogoSrc(platform, catalogByPlatform, PLATFORM_LOGOS), [catalogByPlatform]);

  const getLabel = useCallback((platform: ConnectorPlatform) =>
    (!isExternalPlatformId(platform) && platformLabels[platform])
      || resolvePlatformDisplayLabel(platform, catalogByPlatform, platformLabels), [catalogByPlatform, platformLabels]);

  const getShort = useCallback((platform: ConnectorPlatform) =>
    (!isExternalPlatformId(platform) && platformShorts[platform])
      || resolvePlatformShortLabel(platform, catalogByPlatform, platformShorts), [catalogByPlatform, platformShorts]);

  const loadSummaries = useCallback(async () => {
    setLoading(true);
    try {
      const [list, catalog] = await Promise.all([
        workspaceRpc<PlatformEndpointSummary[]>("endpoints_list"),
        workspaceRpc<ConnectorPlatformMeta[]>("connector_platforms_list").catch(() => []),
      ]);
      setSummaries(Array.isArray(list) ? list : []);
      setPlatformCatalog(Array.isArray(catalog) ? catalog : []);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSummaries();
  }, [loadSummaries]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void workspaceRpc<ConnectorPlatformMeta[]>("connector_platforms_list")
        .then((catalog) => {
          if (Array.isArray(catalog)) setPlatformCatalog(catalog);
        })
        .catch(() => {});
    }, 60);
    return () => window.clearTimeout(timer);
  }, [locale]);

  // Refresh platform catalog automatically when any background sidecar install finishes
  useEffect(() => {
    if (installSnapshot.completionSeq === installCompletionSeqRef.current) return;
    installCompletionSeqRef.current = installSnapshot.completionSeq;
    if (installSnapshot.lastCompletedJob?.providerId?.startsWith("plugin-sidecar:")) {
      void loadSummaries();
    }
  }, [installSnapshot.completionSeq, installSnapshot.lastCompletedJob?.providerId, loadSummaries]);

  const showToast = useCallback((msg: string) => {
    setNotice(msg);
    window.setTimeout(() => {
      setNotice((curr) => (curr === msg ? "" : curr));
    }, 2400);
  }, []);

  // Probe local `gh` CLI availability when opening GitHub connection modal
  useEffect(() => {
    if (!modalOpen || form.platform !== "github") {
      setGhCliStatus(null);
      return;
    }
    let cancelled = false;
    void workspaceRpc<GhCliStatus>("github_gh_cli_inspect", {})
      .then((res) => {
        if (!cancelled) setGhCliStatus(res);
      })
      .catch(() => {
        if (!cancelled) setGhCliStatus(null);
      });
    return () => { cancelled = true; };
  }, [modalOpen, form.platform]);

  // Keep latest form values in a ref so typing into alias / baseUrl never re-fires QR begin on each keystroke
  const qrLatestFormRef = useRef({
    label: form.label,
    extConfig: form.extConfig,
    extSecrets: form.extSecrets,
  });
  qrLatestFormRef.current = {
    label: form.label,
    extConfig: form.extConfig,
    extSecrets: form.extSecrets,
  };

  // Software-level QR onboarding (creates standalone endpoint with 0 forced partner bindings!)
  const activeExtMeta = isExternalPlatformId(form.platform)
    ? catalogByPlatform.get(form.platform)
    : undefined;
  const activeSidecarTarget = sidecarTargetFromPlatformMeta(activeExtMeta);
  const activeSidecarToggleKey = resolveSidecarToggleKey(activeExtMeta);
  const isSidecarToggleEnabled = activeSidecarToggleKey
    ? Boolean(form.extConfig[activeSidecarToggleKey])
    : true;
  const needsSidecarInstall = Boolean(
    activeSidecarTarget
    && !activeExtMeta?.sidecarInstalled
    && isSidecarToggleEnabled,
  );
  const isQrFlowActive = modalOpen
    && !form.endpointId
    && supportsQrPlatform(form.platform)
    && setupMode === "qr";
  const shouldAutoFetchQr = isQrFlowActive && (!needsSidecarInstall || skipSidecarInstall);

  const modalBackdropDownRef = useRef(false);
  const handleCloseEndpointModal = useCallback(() => {
    if (activeSidecarTarget && isSidecarRunning(installSnapshot, activeSidecarTarget.slug)) {
      runtimeInstallManager.minimizeToBackground();
    }
    setModalOpen(false);
  }, [activeSidecarTarget, installSnapshot]);

  const handleModalSidecarInstalled = useCallback(async (extMeta: ConnectorPlatformMeta) => {
    const toggleKey = resolveSidecarToggleKey(extMeta);
    if (toggleKey) {
      setForm((prev) => {
        const nextExtConfig = { ...prev.extConfig, [toggleKey]: true };
        qrLatestFormRef.current = { ...qrLatestFormRef.current, extConfig: nextExtConfig };
        saveExternalConnectorDraft(extMeta.platform, nextExtConfig, extMeta);
        return { ...prev, extConfig: nextExtConfig };
      });
    }
    setSkipSidecarInstall(false);
    await loadSummaries();
    setQrNonce((n) => n + 1);
    showToast(
      t("已安装 {cmd}，正在自动拉起服务…", "Installed {cmd}, starting service automatically…", {
        cmd: extMeta.sidecarInstall?.command ?? t("托管服务", "managed service"),
      }),
    );
  }, [loadSummaries, showToast, t]);

  useEffect(() => {
    if (!shouldAutoFetchQr) {
      setQrState({ phase: "idle" });
      return;
    }
    let cancelled = false;
    let timerId: number | null = null;
    let activeSessionId: string | null = null;
    const platform = form.platform;
    const extMeta = catalogByPlatform.get(platform);
    const isExt = isExternalPlatformId(platform);

    const run = async () => {
      setQrState({ phase: "loading" });
      try {
        const snapshot = qrLatestFormRef.current;
        const begun = await workspaceRpc<QrBeginResponse>("connector_qr_begin", {
          platform,
          ...(platform === "feishu" ? { feishuRegion } : {}),
          ...(isExt ? {
            config: serializeExternalConfigPayload(snapshot.extConfig, extMeta?.configFields),
            secrets: serializeExternalSecretsPayload(snapshot.extSecrets),
          } : {}),
        });
        if (cancelled) {
          void workspaceRpc("connector_qr_cancel", { sessionId: begun.sessionId }).catch(() => {});
          return;
        }
        activeSessionId = begun.sessionId;
        const qrDataUrl = begun.qrImageDataUrl || encodeQrDataUrl(begun.verificationUri);
        setQrState({
          phase: "waiting",
          sessionId: begun.sessionId,
          verificationUri: begun.verificationUri || "",
          qrDataUrl,
          userCode: begun.userCode,
          scanned: false,
        });

        const schedulePoll = (delayMs: number) => {
          timerId = window.setTimeout(async () => {
            if (cancelled) return;
            try {
              const polled = await workspaceRpc<QrPollResponse>("connector_qr_poll", {
                sessionId: begun.sessionId,
                label: qrLatestFormRef.current.label.trim() || undefined,
              });
              if (cancelled) return;
              if (polled.status === "pending") {
                if (polled.scanned) {
                  setQrState((prev) => (prev.phase === "waiting" ? { ...prev, scanned: true } : prev));
                }
                const nextMs = platform === "wechat"
                  ? (polled.scanned ? 700 : 1000)
                  : Math.max(2, polled.intervalSeconds || begun.intervalSeconds) * 1000;
                schedulePoll(nextMs);
                return;
              }
              activeSessionId = null;
              if (polled.status === "success") {
                setQrState({ phase: "success" });
                await loadSummaries();
                showToast(t("已接入 {platform}", "Connected {platform}", { platform: getLabel(platform) }));
                if (!cancelled) {
                  timerId = window.setTimeout(() => {
                    if (!cancelled) setModalOpen(false);
                  }, 950);
                }
                return;
              }
              setQrState({ phase: "error", message: polled.error });
            } catch (err) {
              activeSessionId = null;
              if (!cancelled) setQrState({ phase: "error", message: errorText(err) });
            }
          }, delayMs);
        };
        schedulePoll(platform === "wechat" ? 500 : Math.max(2, begun.intervalSeconds) * 1000);
      } catch (err) {
        if (!cancelled) setQrState({ phase: "error", message: errorText(err) });
      }
    };

    void run();
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
      if (activeSessionId) {
        const sid = activeSessionId;
        activeSessionId = null;
        void workspaceRpc("connector_qr_cancel", { sessionId: sid }).catch(() => {});
      }
    };
  }, [catalogByPlatform, feishuRegion, form.platform, getLabel, loadSummaries, qrNonce, shouldAutoFetchQr, showToast, t]);

  const countByPlatform = useMemo(() => {
    const map = new Map<ConnectorPlatform, number>();
    for (const s of summaries) {
      map.set(s.endpoint.platform, (map.get(s.endpoint.platform) ?? 0) + 1);
    }
    return map;
  }, [summaries]);

  const openCreateModal = useCallback((
    platform: ConnectorPlatform,
    options?: { enableManagedSidecar?: boolean },
  ) => {
    const meta = catalogByPlatform.get(platform);
    const nextForm = createEmptyForm(platform, countByPlatform.get(platform) ?? 0, meta, t);
    if (options?.enableManagedSidecar && meta) {
      const toggleKey = resolveSidecarToggleKey(meta);
      if (toggleKey) {
        nextForm.extConfig = { ...nextForm.extConfig, [toggleKey]: true };
        saveExternalConnectorDraft(platform, nextForm.extConfig, meta);
      }
    }
    setForm(nextForm);
    setSetupMode(supportsQrPlatform(platform) ? "qr" : "manual");
    setSkipSidecarInstall(false);
    setFeishuRegion("feishu");
    setQrNonce((n) => n + 1);
    setTestResult(null);
    setModalError(null);
    setModalOpen(true);
  }, [catalogByPlatform, countByPlatform, supportsQrPlatform, t]);

  // Handle "立即接入" handoff from global RuntimeInstallModal after a sidecar finishes installing
  const consumedConnectNonceRef = useRef<number | null>(null);
  useEffect(() => {
    if (!pendingConnectRequest || loading) return;
    if (consumedConnectNonceRef.current === pendingConnectRequest.nonce) return;
    if (!catalogByPlatform.has(pendingConnectRequest.platform)) return;
    consumedConnectNonceRef.current = pendingConnectRequest.nonce;
    openCreateModal(pendingConnectRequest.platform, { enableManagedSidecar: true });
    onConsumePendingConnect?.();
  }, [catalogByPlatform, loading, onConsumePendingConnect, openCreateModal, pendingConnectRequest]);

  const openEditModal = (ep: PlatformEndpoint) => {
    const meta = catalogByPlatform.get(ep.platform);
    setForm(formFromEndpoint(ep, meta));
    setSetupMode("manual");
    setTestResult(null);
    setModalError(null);
    setModalOpen(true);
  };

  const buildPayload = (): PlatformEndpointUpsertInput => {
    const ownerIds = splitCsv(form.ownerCanonicalIds);
    if (isExternalPlatformId(form.platform)) {
      const meta = catalogByPlatform.get(form.platform);
      const extConfig = serializeExternalConfigPayload(form.extConfig, meta?.configFields);
      const extSecrets = serializeExternalSecretsPayload(form.extSecrets);
      return {
        ...(form.endpointId ? { endpointId: form.endpointId } : {}),
        platform: form.platform,
        identityKind: "bot",
        label: form.label.trim() || meta?.name || form.platform.slice(4),
        enabled: form.enabled,
        config: {
          ...extConfig,
          ...(ownerIds.length ? { ownerCanonicalIds: ownerIds } : {}),
        },
        ...(Object.keys(extSecrets).length > 0 ? { secrets: extSecrets } : {}),
      };
    }
    if (form.platform === "github") {
      return {
        ...(form.endpointId ? { endpointId: form.endpointId } : {}),
        platform: "github",
        identityKind: "user_oauth",
        label: form.label.trim() || t("GitHub 账号", "GitHub Account"),
        enabled: form.enabled,
        config: {
          githubApiBaseUrl: form.githubApiBaseUrl.trim() || "https://api.github.com",
          githubWebBaseUrl: form.githubWebBaseUrl.trim() || "https://github.com",
          githubAuthKind: form.githubAuthKind,
        },
        ...(form.githubToken.trim() ? { secrets: { githubToken: form.githubToken.trim() } } : {}),
      };
    }
    if (form.platform === "feishu") {
      return {
        ...(form.endpointId ? { endpointId: form.endpointId } : {}),
        platform: "feishu",
        identityKind: "bot",
        label: form.label.trim() || t("飞书机器人", "Feishu Bot"),
        enabled: form.enabled,
        externalAppId: form.appId.trim() || undefined,
        config: {
          domain: form.feishuDomain.trim() || "https://open.feishu.cn",
          ...(ownerIds.length ? { ownerCanonicalIds: ownerIds } : {}),
        },
        ...(form.appId.trim() || form.appSecret.trim()
          ? { secrets: { appId: form.appId.trim() || undefined, appSecret: form.appSecret.trim() || undefined } }
          : {}),
      };
    }
    if (form.platform === "dingtalk") {
      return {
        ...(form.endpointId ? { endpointId: form.endpointId } : {}),
        platform: "dingtalk",
        identityKind: "bot",
        label: form.label.trim() || t("钉钉机器人", "DingTalk Bot"),
        enabled: form.enabled,
        externalAppId: form.clientId.trim() || undefined,
        config: {
          ...(form.robotCode.trim() ? { robotCode: form.robotCode.trim() } : {}),
          ...(ownerIds.length ? { ownerCanonicalIds: ownerIds } : {}),
        },
        ...(form.clientId.trim() || form.clientSecret.trim()
          ? { secrets: { clientId: form.clientId.trim() || undefined, clientSecret: form.clientSecret.trim() || undefined } }
          : {}),
      };
    }
    if (form.platform === "wechat") {
      return {
        ...(form.endpointId ? { endpointId: form.endpointId } : {}),
        platform: "wechat",
        identityKind: "bot",
        label: form.label.trim() || t("微信（个人号）", "WeChat (Personal)"),
        enabled: form.enabled,
        externalAppId: form.wechatBotId.trim() || undefined,
        config: {
          domain: form.wechatDomain.trim() || "https://ilinkai.weixin.qq.com",
          ...(ownerIds.length ? { ownerCanonicalIds: ownerIds } : {}),
        },
        ...(form.wechatBotToken.trim() ? { secrets: { botToken: form.wechatBotToken.trim() } } : {}),
      };
    }
    if (form.platform === "wecom") {
      return {
        ...(form.endpointId ? { endpointId: form.endpointId } : {}),
        platform: "wecom",
        identityKind: "bot",
        label: form.label.trim() || t("企业微信机器人", "WeCom Bot"),
        enabled: form.enabled,
        externalAppId: form.wecomBotId.trim() || undefined,
        config: {
          domain: form.wecomWsUrl.trim() || "wss://openws.work.weixin.qq.com",
          ...(ownerIds.length ? { ownerCanonicalIds: ownerIds } : {}),
        },
        ...(form.wecomBotId.trim() || form.wecomBotSecret.trim()
          ? { secrets: { botId: form.wecomBotId.trim() || undefined, botSecret: form.wecomBotSecret.trim() || undefined } }
          : {}),
      };
    }
    if (form.platform === "slack") {
      const allowChatIds = splitCsv(form.slackAllowChatIds);
      return {
        ...(form.endpointId ? { endpointId: form.endpointId } : {}),
        platform: "slack",
        identityKind: "bot",
        label: form.label.trim() || t("Slack 机器人", "Slack Bot"),
        enabled: form.enabled,
        config: {
          ...(allowChatIds.length ? { allowChatIds } : {}),
          ...(ownerIds.length ? { ownerCanonicalIds: ownerIds } : {}),
        },
        ...(form.slackBotToken.trim() ? { secrets: { slackBotToken: form.slackBotToken.trim() } } : {}),
      };
    }
    if (form.platform === "telegram") {
      return {
        ...(form.endpointId ? { endpointId: form.endpointId } : {}),
        platform: "telegram",
        identityKind: "bot",
        label: form.label.trim() || t("Telegram 机器人", "Telegram Bot"),
        enabled: form.enabled,
        config: {
          ...(ownerIds.length ? { ownerCanonicalIds: ownerIds } : {}),
        },
        ...(form.telegramBotToken.trim() ? { secrets: { telegramBotToken: form.telegramBotToken.trim() } } : {}),
      };
    }
    if (form.platform === "email") {
      return {
        ...(form.endpointId ? { endpointId: form.endpointId } : {}),
        platform: "email",
        identityKind: "user_oauth",
        label: form.label.trim() || t("通用邮箱", "Email"),
        enabled: form.enabled,
        config: {
          imapHost: form.imapHost.trim(),
          imapPort: Number(form.imapPort) || 993,
          imapTls: true,
          smtpHost: form.smtpHost.trim() || form.imapHost.trim().replace(/^imap\./i, "smtp."),
          smtpPort: Number(form.smtpPort) || 465,
          smtpTls: true,
          emailUsername: form.emailUsername.trim(),
          mailbox: form.mailbox.trim() || "INBOX",
        },
        ...(form.emailPassword.trim()
          ? { secrets: { emailUsername: form.emailUsername.trim() || undefined, emailPassword: form.emailPassword.trim() } }
          : {}),
      };
    }
    if (form.platform === "caldav") {
      return {
        ...(form.endpointId ? { endpointId: form.endpointId } : {}),
        platform: "caldav",
        identityKind: "user_oauth",
        label: form.label.trim() || t("CalDAV 日历", "CalDAV Calendar"),
        enabled: form.enabled,
        config: {
          caldavUrl: form.caldavUrl.trim(),
          caldavUsername: form.caldavUsername.trim(),
        },
        ...(form.caldavPassword.trim()
          ? { secrets: { caldavUsername: form.caldavUsername.trim() || undefined, caldavPassword: form.caldavPassword.trim() } }
          : {}),
      };
    }
    if (form.platform === "notion") {
      return {
        ...(form.endpointId ? { endpointId: form.endpointId } : {}),
        platform: "notion",
        identityKind: "user_oauth",
        label: form.label.trim() || t("Notion 工作区", "Notion Workspace"),
        enabled: form.enabled,
        config: {},
        ...(form.notionToken.trim() ? { secrets: { notionToken: form.notionToken.trim() } } : {}),
      };
    }
    if (form.platform === "linear") {
      return {
        ...(form.endpointId ? { endpointId: form.endpointId } : {}),
        platform: "linear",
        identityKind: "user_oauth",
        label: form.label.trim() || t("Linear 团队", "Linear Team"),
        enabled: form.enabled,
        config: {},
        ...(form.linearApiKey.trim() ? { secrets: { linearApiKey: form.linearApiKey.trim() } } : {}),
      };
    }
    if (form.platform === "reddit") {
      const subs = splitCsv(form.subreddits);
      const kws = splitCsv(form.keywords);
      return {
        ...(form.endpointId ? { endpointId: form.endpointId } : {}),
        platform: "reddit",
        identityKind: form.redditMode === "oauth" ? "user_oauth" : "feed_public",
        label: form.label.trim() || t("Reddit 监听", "Reddit Watcher"),
        enabled: form.enabled,
        externalAppId: form.redditClientId.trim() || undefined,
        config: {
          useRssFallback: form.redditMode !== "oauth",
          subreddits: subs,
          keywords: kws,
        },
        ...(form.redditMode === "oauth" && (form.redditClientId.trim() || form.redditClientSecret.trim() || form.redditRefreshToken.trim())
          ? {
              secrets: {
                redditClientId: form.redditClientId.trim() || undefined,
                redditClientSecret: form.redditClientSecret.trim() || undefined,
                redditRefreshToken: form.redditRefreshToken.trim() || undefined,
              },
            }
          : {}),
      };
    }
    return {
      ...(form.endpointId ? { endpointId: form.endpointId } : {}),
      platform: "webhook",
      identityKind: "bot",
      label: form.label.trim() || t("Webhook 推送", "Webhook Push"),
      enabled: form.enabled,
      config: {
        webhookUrl: form.webhookUrl.trim(),
        webhookFormat: form.webhookFormat,
        ...(form.webhookPollUrl.trim() ? { pollUrl: form.webhookPollUrl.trim() } : {}),
      },
      ...(form.webhookUrl.trim() || form.webhookSecret.trim()
        ? { secrets: { webhookUrl: form.webhookUrl.trim() || undefined, webhookSecret: form.webhookSecret.trim() || undefined } }
        : {}),
    };
  };

  const handleTest = async () => {
    setTesting(true);
    setModalError(null);
    setTestResult(null);
    try {
      const payload = buildPayload();
      const res = await workspaceRpc<ConnectorVerifyResult>("connector_test", {
        ...(payload.endpointId ? { endpointId: payload.endpointId } : {}),
        platform: payload.platform,
        externalAppId: payload.externalAppId,
        config: payload.config,
        secrets: payload.secrets,
      });
      setTestResult(res);
    } catch (err) {
      setModalError(errorText(err));
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setModalError(null);
    try {
      const payload = buildPayload();
      if (payload.platform === "github" && !payload.endpointId && !payload.secrets?.githubToken) {
        setModalError(
          t(
            "请填写 GitHub Personal Access Token，或点击上方「从本机 gh CLI 一键导入」。",
            "Please enter a GitHub Personal Access Token or click \"One-Click Import\" from local gh CLI above.",
          ),
        );
        return;
      }
      if (payload.platform === "webhook" && !payload.config?.webhookUrl) {
        setModalError(t("请填写目标 Webhook URL。", "Please enter the target Webhook URL."));
        return;
      }
      await workspaceRpc("endpoint_upsert", payload as unknown as Record<string, unknown>);
      setModalOpen(false);
      await loadSummaries();
      showToast(t("外部连接已保存", "Connection saved"));
    } catch (err) {
      setModalError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const handleImportGhCli = async () => {
    setImportingGhCli(true);
    setModalError(null);
    try {
      const saved = await workspaceRpc<PlatformEndpoint>("github_gh_cli_import", {
        ...(form.endpointId ? { endpointId: form.endpointId } : {}),
        ...(form.label.trim() ? { label: form.label.trim() } : {}),
      });
      setModalOpen(false);
      await loadSummaries();
      showToast(t("已导入 {label}", "Imported {label}", { label: saved.label }));
    } catch (err) {
      setModalError(errorText(err));
    } finally {
      setImportingGhCli(false);
    }
  };

  const handleToggle = async (endpointId: string, enabled: boolean) => {
    setBusyId(endpointId);
    setError("");
    try {
      await workspaceRpc("endpoint_toggle", { endpointId, enabled });
      await loadSummaries();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleSync = async (endpointId: string) => {
    setBusyId(endpointId);
    setError("");
    try {
      const res = await workspaceRpc<{ ok: boolean; message: string }>("endpoint_sync_now", { endpointId });
      await loadSummaries();
      showToast(res?.message || t("已刷新连接", "Connection refreshed"));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!confirmDeleteTarget) return;
    const targetId = confirmDeleteTarget.endpoint.id;
    setBusyId(targetId);
    setConfirmDeleteTarget(null);
    setError("");
    try {
      await workspaceRpc("endpoint_delete", { endpointId: targetId });
      await loadSummaries();
      showToast(t("已删除外部连接", "Connection deleted"));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="settings-page" aria-labelledby="connections-settings-heading">
      <SettingsHeading
        id="connections-settings-heading"
        title={t("外部连接", "Connections")}
        description={t(
          "在软件层统一接入 GitHub、飞书、微信等账号与机器人（支持同平台多实例）。系统通知、文档与仓库工具直接走这里桥接；伙伴侧可随时一键绑定或换绑。",
          "Connect GitHub, Feishu, WeChat, and other accounts or bots at the app level (multiple instances per platform supported). System notifications, docs, and repository tools bridge through here, and Partners can bind or rebind in one click.",
        )}
      />

      {notice && <p className="settings-saved" role="status" style={{ marginBottom: 10 }}>{notice}</p>}
      {error && <p className="settings-error keyline-error-text" role="alert" style={{ marginBottom: 10 }}>{error}</p>}

      <div className="pp-conn-stack">
        {/* Software-level connected endpoints */}
        <div className="pp-set-section">
          <div className="pp-set-section-head pp-set-section-head-bar">
            <div className="pp-set-section-title-group">
              <h3>{t("已接入连接", "Connected")}</h3>
              <span className="pp-set-count-tag">{summaries.length}</span>
            </div>
            <div className="pp-set-inline-actions">
              {onOpenNotifications && (
                <button
                  type="button"
                  className="pp-set-inline-btn"
                  onClick={onOpenNotifications}
                >
                  {t("配置手机审批通知 →", "Configure Mobile Approval Alerts →")}
                </button>
              )}
            </div>
          </div>

          {loading && summaries.length === 0 ? (
            <div className="pp-set-card">
              <div className="pp-set-row">
                <span className="pp-set-desc">{t("正在读取软件级外部连接…", "Loading app-level connections…")}</span>
              </div>
            </div>
          ) : summaries.length === 0 ? (
            <div className="pp-set-card">
              <div className="pp-set-row">
                <div className="pp-set-copy">
                  <span className="pp-set-label">{t("暂未接入外部连接", "No connections yet")}</span>
                  <span className="pp-set-desc">
                    {t(
                      "点击下方任意平台接入一次，密钥仅加密保存在本机系统钥匙串；接入后可用于系统通知、伙伴聊天或自动化仓库监听。",
                      "Click any platform below to connect. Credentials are encrypted in your local system keychain and can be used for notifications, Partner chats, or automated repository watchers.",
                    )}
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <div className="pp-set-card pp-conn-live-card">
              {summaries.map((item) => {
                const { endpoint, bindings, isRemoteApprovalTarget, hasOwnerDm, githubWatcherCount } = item;
                const st = getStatusMeta(endpoint.status, t);
                const liveState = endpoint.enabled ? st.state : "offline";
                const busy = busyId === endpoint.id;
                const platformShort = getShort(endpoint.platform);
                const actorHandle = endpoint.config.githubLogin || endpoint.externalActorName;
                const activeBindings = bindings.filter((b) => b.enabled);
                return (
                  <div key={endpoint.id} className="pp-conn-live-item">
                    <div className="pp-conn-live-top">
                      <div className="pp-conn-live-lead">
                        <span className="pp-conn-brand-icon pp-conn-brand-icon-live" data-platform={endpoint.platform}>
                          <img className="pp-conn-brand-img" src={getLogo(endpoint.platform)} alt="" draggable={false} />
                          <span className="pp-conn-status-dot" data-state={liveState} aria-hidden="true" />
                        </span>
                        <div className="pp-conn-live-identity">
                          <div className="pp-conn-live-head">
                            <span className="pp-set-label">{endpoint.label}</span>
                            <span className="pp-skill-source">{platformShort}</span>
                            {actorHandle && (
                              <span className="pp-conn-handle">@{actorHandle}</span>
                            )}
                          </div>
                          <div className="pp-conn-live-sub" style={{ flexWrap: "wrap", gap: 6 }}>
                            <span className="pp-conn-status-text" data-state={liveState}>
                              {endpoint.enabled ? st.label : t("已停用", "Disabled")}
                            </span>
                            {endpoint.platform === "github" ? (
                              <>
                                <span className="pp-conn-live-stat">· {t("全部伙伴可用（桥接工具）", "Available to all Partners (Bridge Tool)")}</span>
                                {(githubWatcherCount ?? 0) > 0 && (
                                  <span className="pp-conn-live-stat">
                                    · {t("{count} 条仓库监听", "{count} repo watchers", { count: githubWatcherCount })}
                                  </span>
                                )}
                              </>
                            ) : (
                              <>
                                {activeBindings.length > 0 ? (
                                  <span className="pp-conn-live-stat">
                                    · {t("聊天归属：{names}", "Chat bound to: {names}", {
                                      names: activeBindings.map((b) => b.agentName).join(t("、", ", ")),
                                    })}
                                  </span>
                                ) : (
                                  <span className="pp-conn-live-stat">· {t("未绑聊天伙伴（软件级桥接）", "Unbound (App-level bridge)")}</span>
                                )}
                                {isRemoteApprovalTarget && (
                                  <span className="pp-conn-live-stat">· {t("手机审批通道", "Mobile approval channel")}</span>
                                )}
                                {!isRemoteApprovalTarget && hasOwnerDm && (
                                  <span className="pp-conn-live-stat">· {t("本人私聊已就绪", "Owner DM ready")}</span>
                                )}
                              </>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="pp-conn-live-trail">
                        <div className="pp-conn-live-actions">
                          <button
                            type="button"
                            className="pp-conn-act-btn"
                            disabled={busy}
                            onClick={() => { void handleSync(endpoint.id); }}
                          >
                            {endpoint.platform === "github"
                              ? t("验证", "Verify")
                              : endpoint.platform === "reddit" || endpoint.platform === "webhook"
                                ? t("同步", "Sync")
                                : t("重连", "Reconnect")}
                          </button>
                          <button
                            type="button"
                            className="pp-conn-act-btn pp-conn-act-btn-primary"
                            disabled={busy}
                            onClick={() => openEditModal(endpoint)}
                          >
                            {t("配置", "Configure")}
                          </button>
                          <button
                            type="button"
                            className="pp-conn-act-btn pp-conn-act-btn-subtle-danger"
                            disabled={busy}
                            onClick={() => setConfirmDeleteTarget(item)}
                          >
                            {t("删除", "Delete")}
                          </button>
                        </div>
                        <span className="pp-conn-trail-sep" aria-hidden="true" />
                        <Switch
                          checked={endpoint.enabled}
                          disabled={busy}
                          onChange={(e) => { void handleToggle(endpoint.id, e.target.checked); }}
                        />
                      </div>
                    </div>

                    {endpoint.lastError && endpoint.enabled && (
                      <div className="pp-conn-warn-banner">
                        {t("最近异常：{error}", "Last error: {error}", { error: endpoint.lastError })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Add new software-level platform connection */}
        <div className="pp-set-section">
          <div className="pp-set-section-head pp-set-section-head-bar">
            <div className="pp-set-section-title-group">
              <h3>{t("添加外部连接", "Add Connection")}</h3>
              <span className="pp-set-hint">
                {t("同一平台支持接入多个账号或机器人 · 密钥仅存系统钥匙串", "Multiple accounts or bots per platform supported · Secrets stored in system keychain only")}
              </span>
            </div>
            {onOpenPlugins && (
              <button
                type="button"
                className="pp-set-inline-btn"
                onClick={onOpenPlugins}
              >
                {t("管理连接器插件 (.kplugin) →", "Manage Connector Plugins (.kplugin) →")}
              </button>
            )}
          </div>

          <div className="pp-conn-grid">
            {combinedCatalog.map((item) => {
              const count = countByPlatform.get(item.platform) ?? 0;
              return (
                <button
                  key={item.platform}
                  type="button"
                  className="pp-conn-tile"
                  data-platform={item.platform}
                  onClick={() => openCreateModal(item.platform)}
                >
                  <div className="pp-conn-tile-top">
                    <div className="pp-conn-tile-brand">
                      <span className="pp-conn-brand-icon" data-platform={item.platform}>
                        <img className="pp-conn-brand-img" src={getLogo(item.platform)} alt="" draggable={false} />
                      </span>
                      <div className="pp-conn-tile-titles">
                        <span className="pp-conn-tile-name">{item.name}</span>
                        <span className="pp-conn-tile-cat">
                          {item.category}
                          {item.isExtension ? t(" · 插件 v{version}", " · Plugin v{version}", { version: item.version ?? "" }) : ""}
                        </span>
                      </div>
                    </div>
                    <span className="pp-conn-tile-cta">
                      {count > 0 ? t("+ 再添一个 ({count})", "+ Add Another ({count})", { count }) : t("接入", "Connect")}
                    </span>
                  </div>
                  <p className="pp-conn-tile-desc">{item.tagline}</p>
                  <div className="pp-conn-tile-tags">
                    {item.capabilities.map((cap) => (
                      <span key={cap} className="pp-conn-tile-tag">{cap}</span>
                    ))}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Create / Edit Endpoint Modal */}
      <Modal
        open={modalOpen}
        title={(
          <ModalTitleWithClose
            title={form.endpointId
              ? t("配置 {platform}", "Configure {platform}", { platform: getLabel(form.platform) })
              : t("接入 {platform}", "Connect {platform}", { platform: getLabel(form.platform) })}
            closeLabel={t("关闭", "Close")}
            onClose={handleCloseEndpointModal}
          />
        )}
        onPointerDown={(event) => {
          modalBackdropDownRef.current = event.target === event.currentTarget;
        }}
        onClick={(event) => {
          if (modalBackdropDownRef.current && event.target === event.currentTarget) {
            handleCloseEndpointModal();
          }
          modalBackdropDownRef.current = false;
        }}
        onCancel={handleCloseEndpointModal}
        actions={isQrFlowActive ? (
          <div className="kplugin-modal-actions">
            <Button variant="text" size="small" onClick={handleCloseEndpointModal}>
              {t("关闭", "Close")}
            </Button>
          </div>
        ) : undefined}
      >
        <div className="pp-conn-modal-body">
          <div className="pp-conn-modal-top">
            <div className="pp-conn-modal-brand">
              <span className="pp-conn-brand-icon" data-platform={form.platform}>
                <img className="pp-conn-brand-img" src={getLogo(form.platform)} alt="" draggable={false} />
              </span>
              <div className="pp-conn-tile-titles">
                <span className="pp-conn-tile-name">{form.label.trim() || getLabel(form.platform)}</span>
                <span className="pp-conn-tile-cat">
                  {form.platform === "github"
                    ? t(
                      "绑定到软件连接池，支持 Personal Access Token 或从本机 gh CLI 一键导入",
                      "Connect to the app connection pool using a Personal Access Token or one-click import from local gh CLI",
                    )
                    : supportsQrPlatform(form.platform) && !form.endpointId
                      ? t(
                        "扫码直接接入软件连接池，接入后可用于通知或绑定任意伙伴",
                        "Scan QR to join the app connection pool — usable for notifications or binding to any Partner",
                      )
                      : t("凭证加密保存在本机系统钥匙串", "Credentials are encrypted in your local system keychain")}
                </span>
              </div>
            </div>

            {!form.endpointId && supportsQrPlatform(form.platform) && (
              <div className="pp-set-pills" role="tablist" aria-label={t("接入方式", "Connection method")}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={setupMode === "qr"}
                  aria-pressed={setupMode === "qr"}
                  className="pp-set-pill"
                  onClick={() => { setSetupMode("qr"); setModalError(null); setTestResult(null); }}
                >
                  {t("扫码一键接入", "Quick QR Setup")}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={setupMode === "manual"}
                  aria-pressed={setupMode === "manual"}
                  className="pp-set-pill"
                  onClick={() => { setSetupMode("manual"); setModalError(null); }}
                >
                  {t("手动填写凭证", "Manual Credentials")}
                </button>
              </div>
            )}
          </div>

          {isQrFlowActive ? (
            <div className="pp-conn-qr-stage">
              <div className="kplugin-qr-form">
                <div className="pp-onboard-field">
                  <label className="pp-onboard-label">
                    {t("连接别名", "Connection Alias")}
                    <span className="pp-onboard-optional">{t("选填", "Optional")}</span>
                  </label>
                  <input
                    type="text"
                    className="pp-onboard-input"
                    value={form.label}
                    onChange={(e) => setForm((p) => ({ ...p, label: e.target.value }))}
                    placeholder={t("例如：我的{platform}", "e.g., My {platform}", { platform: getShort(form.platform) })}
                  />
                </div>
                {isExternalPlatformId(form.platform) && (() => {
                  const extMeta = catalogByPlatform.get(form.platform);
                  const urlField = extMeta?.configFields?.find((f) => f.type === "url");
                  const sidecarToggleKey = resolveSidecarToggleKey(extMeta);
                  const sidecarField = sidecarToggleKey
                    ? extMeta?.configFields?.find((f) => f.key === sidecarToggleKey)
                    : undefined;
                  const sidecarBadge = formatSidecarDetectionBadge(extMeta);
                  return (
                    <>
                      {urlField && (
                        <div className="pp-onboard-field">
                          <label className="pp-onboard-label">{urlField.label}</label>
                          <input
                            type="url"
                            className="pp-onboard-input"
                            value={String(form.extConfig[urlField.key] ?? urlField.defaultValue ?? "")}
                            placeholder={urlField.placeholder}
                            onChange={(e) => {
                              const value = e.target.value;
                              setForm((p) => {
                                const nextExtConfig = { ...p.extConfig, [urlField.key]: value };
                                qrLatestFormRef.current = { ...qrLatestFormRef.current, extConfig: nextExtConfig };
                                saveExternalConnectorDraft(p.platform, nextExtConfig, extMeta);
                                return { ...p, extConfig: nextExtConfig };
                              });
                            }}
                          />
                        </div>
                      )}
                      {sidecarField && (
                        <div className="kplugin-qr-toggle-row">
                          <div className="kplugin-qr-toggle-copy">
                            <span className="kplugin-qr-toggle-label-row">
                              <span className="kplugin-qr-toggle-label">{sidecarField.label}</span>
                              {sidecarBadge && (
                                <span className="kplugin-qr-toggle-badge" data-tone={sidecarBadge.tone}>
                                  {sidecarBadge.label}
                                </span>
                              )}
                            </span>
                            {sidecarField.help && <span className="kplugin-qr-toggle-desc">{sidecarField.help}</span>}
                          </div>
                          <Switch
                            checked={Boolean(form.extConfig[sidecarField.key])}
                            onChange={(e) => {
                              const checked = e.target.checked;
                              setForm((p) => {
                                const nextExtConfig = { ...p.extConfig, [sidecarField.key]: checked };
                                qrLatestFormRef.current = { ...qrLatestFormRef.current, extConfig: nextExtConfig };
                                saveExternalConnectorDraft(p.platform, nextExtConfig, extMeta);
                                return { ...p, extConfig: nextExtConfig };
                              });
                              if (checked) {
                                setSkipSidecarInstall(false);
                              }
                              setQrNonce((n) => n + 1);
                            }}
                          />
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
              {form.platform === "feishu" && (
                <div className="pp-set-pills" style={{ marginBottom: 12 }}>
                  <button
                    type="button"
                    className="pp-set-pill"
                    aria-pressed={feishuRegion === "feishu"}
                    onClick={() => { setFeishuRegion("feishu"); setQrNonce((n) => n + 1); }}
                  >
                    {t("飞书（中国版）", "Feishu (China)")}
                  </button>
                  <button
                    type="button"
                    className="pp-set-pill"
                    aria-pressed={feishuRegion === "lark"}
                    onClick={() => { setFeishuRegion("lark"); setQrNonce((n) => n + 1); }}
                  >
                    {t("Lark（国际版）", "Lark (International)")}
                  </button>
                </div>
              )}
              {needsSidecarInstall && !skipSidecarInstall && activeSidecarTarget && activeExtMeta && (
                <SidecarInstallerBanner
                  target={activeSidecarTarget}
                  skipLabel={t("我已在 Docker / 终端启动，直接获取二维码", "Already running in Docker / Terminal — fetch QR code")}
                  onSkip={() => { setSkipSidecarInstall(true); setQrNonce((n) => n + 1); }}
                  onBackgrounded={() => setModalOpen(false)}
                  onInstalled={() => { void handleModalSidecarInstalled(activeExtMeta); }}
                />
              )}
              {qrState.phase === "loading" && <p className="pp-set-desc">{t("正在获取授权二维码…", "Fetching authorization QR code…")}</p>}
              {qrState.phase === "waiting" && (
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
                  <img
                    src={qrState.qrDataUrl}
                    alt={t("授权二维码", "Authorization QR code")}
                    style={{ width: 196, height: 196, borderRadius: 12, background: "#fff", padding: 8 }}
                  />
                  {qrState.userCode && (
                    <span className="pp-mono">
                      {t("验证码：{code}", "Verification code: {code}", { code: qrState.userCode })}
                    </span>
                  )}
                  <span className="pp-set-desc">
                    {qrState.scanned
                      ? t("已扫码，请在手机端点击确认…", "Scanned — please confirm on your phone…")
                      : t("请使用手机{platform}扫描二维码完成接入", "Scan the QR code with {platform} on your phone to connect", {
                        platform: getShort(form.platform),
                      })}
                  </span>
                  <div style={{ display: "flex", gap: 8 }}>
                    <Button variant="capsule" size="small" onClick={() => setQrNonce((n) => n + 1)}>
                      {t("刷新二维码", "Refresh QR Code")}
                    </Button>
                    {qrState.verificationUri && (
                      <Button
                        variant="text"
                        size="small"
                        onClick={() => { void invoke("agent_open_link", { url: qrState.verificationUri }).catch(() => {}); }}
                      >
                        {t("在浏览器打开", "Open in Browser")}
                      </Button>
                    )}
                  </div>
                </div>
              )}
              {qrState.phase === "success" && (
                <p className="pp-set-label" style={{ color: "var(--keyline-status-success, #22c55e)" }}>
                  {t("✅ 已成功接入软件连接池！", "✅ Connected to the app connection pool!")}
                </p>
              )}
              {qrState.phase === "error" && (
                <div style={{ display: "flex", flexDirection: "column", alignItems: "stretch", gap: 10, width: "100%" }}>
                  {needsSidecarInstall && activeSidecarTarget && activeExtMeta && (
                    <SidecarInstallerBanner
                      target={activeSidecarTarget}
                      onBackgrounded={() => setModalOpen(false)}
                      onInstalled={() => { void handleModalSidecarInstalled(activeExtMeta); }}
                    />
                  )}
                  <div className="kplugin-callout" data-tone="error">
                    <div className="kplugin-callout-head">
                      <CalloutAlertIcon tone="error" />
                      <span>{t("获取登录二维码失败", "Failed to get login QR code")}</span>
                    </div>
                    <div className="kplugin-callout-copy">{qrState.message}</div>
                  </div>
                  <div style={{ display: "flex", justifyContent: "center", gap: 8 }}>
                    <Button variant="filled" size="small" onClick={() => setQrNonce((n) => n + 1)}>
                      {t("重新获取二维码", "Retry QR Code")}
                    </Button>
                    <Button variant="text" size="small" onClick={() => { setSetupMode("manual"); setModalError(null); }}>
                      {t("改用手动配置", "Switch to Manual Setup")}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="pp-conn-form-stack" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div className="pp-onboard-field">
                <label className="pp-onboard-label">{t("连接名称", "Connection Name")}</label>
                <input
                  type="text"
                  className="pp-onboard-input"
                  value={form.label}
                  onChange={(e) => setForm((p) => ({ ...p, label: e.target.value }))}
                  placeholder={t("例如：个人 GitHub / 公司飞书机器人", "e.g., Personal GitHub / Company Feishu Bot")}
                />
              </div>

              {form.platform === "github" && (
                <>
                  {ghCliStatus?.authenticated && (
                    <div
                      className="pp-set-card"
                      style={{ padding: "10px 12px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}
                    >
                      <div className="pp-set-copy">
                        <span className="pp-set-label">{t("检测到本机已登录 GitHub CLI", "Local GitHub CLI login detected")}</span>
                        <span className="pp-set-desc">{ghCliStatus.message}</span>
                      </div>
                      <Button
                        variant="filled"
                        size="small"
                        disabled={importingGhCli || saving}
                        onClick={() => { void handleImportGhCli(); }}
                      >
                        {importingGhCli ? t("导入中…", "Importing…") : t("一键导入", "One-Click Import")}
                      </Button>
                    </div>
                  )}

                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">
                      Personal Access Token (PAT)
                      {form.hasExistingSecret && <span className="pp-onboard-optional">{t("留空保留现有密钥", "Leave blank to keep existing secret")}</span>}
                    </label>
                    <input
                      type="password"
                      className="pp-onboard-input"
                      value={form.githubToken}
                      onChange={(e) => setForm((p) => ({ ...p, githubToken: e.target.value, githubAuthKind: "pat" }))}
                      placeholder={form.hasExistingSecret
                        ? t("已保存（输入新 Token 可覆盖）", "Saved (enter a new token to replace)")
                        : t("ghp_... 或 github_pat_...", "ghp_... or github_pat_...")}
                    />
                    <span className="pp-set-desc" style={{ marginTop: 4 }}>
                      {t(
                        "建议授予仓库 Issues / Pull Requests 读写权限（Fine-grained PAT 或 classic `repo`）。",
                        "Recommended: grant read/write access to repository Issues & Pull Requests (Fine-grained PAT or classic `repo`).",
                      )}
                      <button
                        type="button"
                        className="pp-text-link"
                        style={{ marginLeft: 6 }}
                        onClick={() => { void invoke("agent_open_link", { url: "https://github.com/settings/personal-access-tokens/new" }).catch(() => {}); }}
                      >
                        {t("去 GitHub 创建 Token →", "Create Token on GitHub →")}
                      </button>
                    </span>
                  </div>

                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">
                      {t("API 地址", "API Base URL")}
                      <span className="pp-onboard-optional">{t("GitHub Enterprise 可改", "Customizable for GitHub Enterprise")}</span>
                    </label>
                    <input
                      type="text"
                      className="pp-onboard-input"
                      value={form.githubApiBaseUrl}
                      onChange={(e) => setForm((p) => ({ ...p, githubApiBaseUrl: e.target.value }))}
                      placeholder="https://api.github.com"
                    />
                  </div>
                </>
              )}

              {form.platform === "feishu" && (
                <>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">App ID</label>
                    <input
                      type="text"
                      className="pp-onboard-input"
                      value={form.appId}
                      onChange={(e) => setForm((p) => ({ ...p, appId: e.target.value }))}
                      placeholder="cli_xxxxxxxxxxxxxxxx"
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">
                      App Secret
                      {form.hasExistingSecret && <span className="pp-onboard-optional">{t("留空保留现有密钥", "Leave blank to keep existing secret")}</span>}
                    </label>
                    <input
                      type="password"
                      className="pp-onboard-input"
                      value={form.appSecret}
                      onChange={(e) => setForm((p) => ({ ...p, appSecret: e.target.value }))}
                      placeholder={form.hasExistingSecret
                        ? t("已保存在系统钥匙串", "Saved in system keychain")
                        : t("填写飞书应用 App Secret", "Enter Feishu App Secret")}
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">{t("服务区域", "Service Region")}</label>
                    <CapsuleSelect
                      variant="compact"
                      value={form.feishuDomain}
                      selectedLabel={form.feishuDomain.includes("larksuite") ? t("Lark 国际版", "Lark International") : t("飞书中国版", "Feishu China")}
                      onChange={(e) => setForm((p) => ({ ...p, feishuDomain: e.target.value }))}
                    >
                      <option value="https://open.feishu.cn">{t("飞书中国版 (open.feishu.cn)", "Feishu China (open.feishu.cn)")}</option>
                      <option value="https://open.larksuite.com">{t("Lark 国际版 (open.larksuite.com)", "Lark International (open.larksuite.com)")}</option>
                    </CapsuleSelect>
                  </div>
                </>
              )}

              {form.platform === "dingtalk" && (
                <>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">Client ID (AppKey)</label>
                    <input
                      type="text"
                      className="pp-onboard-input"
                      value={form.clientId}
                      onChange={(e) => setForm((p) => ({ ...p, clientId: e.target.value }))}
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">
                      Client Secret
                      {form.hasExistingSecret && <span className="pp-onboard-optional">{t("留空保留", "Leave blank to keep")}</span>}
                    </label>
                    <input
                      type="password"
                      className="pp-onboard-input"
                      value={form.clientSecret}
                      onChange={(e) => setForm((p) => ({ ...p, clientSecret: e.target.value }))}
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">{t("Robot Code（选填）", "Robot Code (Optional)")}</label>
                    <input
                      type="text"
                      className="pp-onboard-input"
                      value={form.robotCode}
                      onChange={(e) => setForm((p) => ({ ...p, robotCode: e.target.value }))}
                    />
                  </div>
                </>
              )}

              {form.platform === "wechat" && (
                <>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">
                      iLink Bot Token
                      {form.hasExistingSecret && <span className="pp-onboard-optional">{t("留空保留", "Leave blank to keep")}</span>}
                    </label>
                    <input
                      type="password"
                      className="pp-onboard-input"
                      value={form.wechatBotToken}
                      onChange={(e) => setForm((p) => ({ ...p, wechatBotToken: e.target.value }))}
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">{t("iLink Bot ID（选填）", "iLink Bot ID (Optional)")}</label>
                    <input
                      type="text"
                      className="pp-onboard-input"
                      value={form.wechatBotId}
                      onChange={(e) => setForm((p) => ({ ...p, wechatBotId: e.target.value }))}
                    />
                  </div>
                </>
              )}

              {form.platform === "wecom" && (
                <>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">{t("智能机器人 Bot ID", "Smart Bot ID")}</label>
                    <input
                      type="text"
                      className="pp-onboard-input"
                      value={form.wecomBotId}
                      onChange={(e) => setForm((p) => ({ ...p, wecomBotId: e.target.value }))}
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">
                      Bot Secret
                      {form.hasExistingSecret && <span className="pp-onboard-optional">{t("留空保留", "Leave blank to keep")}</span>}
                    </label>
                    <input
                      type="password"
                      className="pp-onboard-input"
                      value={form.wecomBotSecret}
                      onChange={(e) => setForm((p) => ({ ...p, wecomBotSecret: e.target.value }))}
                    />
                  </div>
                </>
              )}

              {form.platform === "slack" && (
                <>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">
                      Slack Bot Token (xoxb-...)
                      {form.hasExistingSecret && <span className="pp-onboard-optional">{t("留空保留", "Leave blank to keep")}</span>}
                    </label>
                    <input
                      type="password"
                      className="pp-onboard-input"
                      value={form.slackBotToken}
                      onChange={(e) => setForm((p) => ({ ...p, slackBotToken: e.target.value }))}
                      placeholder={form.hasExistingSecret ? t("已保存在系统钥匙串", "Saved in system keychain") : "xoxb-..."}
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">{t("限定监听频道 ID（选填，逗号分隔）", "Restrict to Channel IDs (Optional, comma-separated)")}</label>
                    <input
                      type="text"
                      className="pp-onboard-input"
                      value={form.slackAllowChatIds}
                      onChange={(e) => setForm((p) => ({ ...p, slackAllowChatIds: e.target.value }))}
                      placeholder={t("留空则自动拉取 Bot 加入的频道，例如 C01234567", "Leave blank to watch all channels the bot joins, e.g., C01234567")}
                    />
                  </div>
                </>
              )}

              {form.platform === "telegram" && (
                <div className="pp-onboard-field">
                  <label className="pp-onboard-label">
                    Telegram Bot Token (@BotFather)
                    {form.hasExistingSecret && <span className="pp-onboard-optional">{t("留空保留", "Leave blank to keep")}</span>}
                  </label>
                  <input
                    type="password"
                    className="pp-onboard-input"
                    value={form.telegramBotToken}
                    onChange={(e) => setForm((p) => ({ ...p, telegramBotToken: e.target.value }))}
                    placeholder={form.hasExistingSecret ? t("已保存在系统钥匙串", "Saved in system keychain") : "123456:ABC-DEF..."}
                  />
                </div>
              )}

              {form.platform === "email" && (
                <>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">{t("邮箱账号", "Email Address")}</label>
                    <input
                      type="email"
                      className="pp-onboard-input"
                      value={form.emailUsername}
                      onChange={(e) => setForm((p) => ({ ...p, emailUsername: e.target.value }))}
                      placeholder="you@example.com"
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">
                      {t("应用专用密码 / 授权码", "App Password / Auth Code")}
                      {form.hasExistingSecret && <span className="pp-onboard-optional">{t("留空保留", "Leave blank to keep")}</span>}
                    </label>
                    <input
                      type="password"
                      className="pp-onboard-input"
                      value={form.emailPassword}
                      onChange={(e) => setForm((p) => ({ ...p, emailPassword: e.target.value }))}
                      placeholder={form.hasExistingSecret
                        ? t("已保存在系统钥匙串", "Saved in system keychain")
                        : t("应用专用密码", "App-specific password")}
                    />
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 8 }}>
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label">{t("IMAP 服务器", "IMAP Server")}</label>
                      <input
                        type="text"
                        className="pp-onboard-input"
                        value={form.imapHost}
                        onChange={(e) => setForm((p) => ({ ...p, imapHost: e.target.value }))}
                        placeholder="imap.gmail.com"
                      />
                    </div>
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label">{t("IMAP 端口", "IMAP Port")}</label>
                      <input
                        type="text"
                        className="pp-onboard-input"
                        value={form.imapPort}
                        onChange={(e) => setForm((p) => ({ ...p, imapPort: e.target.value }))}
                        placeholder="993"
                      />
                    </div>
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 8 }}>
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label">{t("SMTP 服务器", "SMTP Server")}</label>
                      <input
                        type="text"
                        className="pp-onboard-input"
                        value={form.smtpHost}
                        onChange={(e) => setForm((p) => ({ ...p, smtpHost: e.target.value }))}
                        placeholder="smtp.gmail.com"
                      />
                    </div>
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label">{t("SMTP 端口", "SMTP Port")}</label>
                      <input
                        type="text"
                        className="pp-onboard-input"
                        value={form.smtpPort}
                        onChange={(e) => setForm((p) => ({ ...p, smtpPort: e.target.value }))}
                        placeholder="465"
                      />
                    </div>
                  </div>
                </>
              )}

              {form.platform === "caldav" && (
                <>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">{t("CalDAV 日历 URL", "CalDAV Calendar URL")}</label>
                    <input
                      type="url"
                      className="pp-onboard-input"
                      value={form.caldavUrl}
                      onChange={(e) => setForm((p) => ({ ...p, caldavUrl: e.target.value }))}
                      placeholder="https://caldav.icloud.com/..."
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">{t("用户名", "Username")}</label>
                    <input
                      type="text"
                      className="pp-onboard-input"
                      value={form.caldavUsername}
                      onChange={(e) => setForm((p) => ({ ...p, caldavUsername: e.target.value }))}
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">
                      {t("密码 / 应用专用密码", "Password / App Password")}
                      {form.hasExistingSecret && <span className="pp-onboard-optional">{t("留空保留", "Leave blank to keep")}</span>}
                    </label>
                    <input
                      type="password"
                      className="pp-onboard-input"
                      value={form.caldavPassword}
                      onChange={(e) => setForm((p) => ({ ...p, caldavPassword: e.target.value }))}
                    />
                  </div>
                </>
              )}

              {form.platform === "notion" && (
                <div className="pp-onboard-field">
                  <label className="pp-onboard-label">
                    Notion Integration Token
                    {form.hasExistingSecret && <span className="pp-onboard-optional">{t("留空保留", "Leave blank to keep")}</span>}
                  </label>
                  <input
                    type="password"
                    className="pp-onboard-input"
                    value={form.notionToken}
                    onChange={(e) => setForm((p) => ({ ...p, notionToken: e.target.value }))}
                    placeholder={form.hasExistingSecret
                      ? t("已保存在系统钥匙串", "Saved in system keychain")
                      : t("ntn_... 或 secret_...", "ntn_... or secret_...")}
                  />
                </div>
              )}

              {form.platform === "linear" && (
                <div className="pp-onboard-field">
                  <label className="pp-onboard-label">
                    Linear Personal API Key
                    {form.hasExistingSecret && <span className="pp-onboard-optional">{t("留空保留", "Leave blank to keep")}</span>}
                  </label>
                  <input
                    type="password"
                    className="pp-onboard-input"
                    value={form.linearApiKey}
                    onChange={(e) => setForm((p) => ({ ...p, linearApiKey: e.target.value }))}
                    placeholder={form.hasExistingSecret ? t("已保存在系统钥匙串", "Saved in system keychain") : "lin_api_..."}
                  />
                </div>
              )}

              {form.platform === "reddit" && (
                <>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">{t("监听子版块（逗号分隔）", "Subreddits to Watch (comma-separated)")}</label>
                    <input
                      type="text"
                      className="pp-onboard-input"
                      value={form.subreddits}
                      onChange={(e) => setForm((p) => ({ ...p, subreddits: e.target.value }))}
                      placeholder="LocalLLaMA, programming"
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">{t("关键词过滤（选填）", "Keyword Filter (Optional)")}</label>
                    <input
                      type="text"
                      className="pp-onboard-input"
                      value={form.keywords}
                      onChange={(e) => setForm((p) => ({ ...p, keywords: e.target.value }))}
                    />
                  </div>
                </>
              )}

              {isExternalPlatformId(form.platform) && (
                <>
                  {needsSidecarInstall && activeSidecarTarget && activeExtMeta && (
                    <SidecarInstallerBanner
                      target={activeSidecarTarget}
                      onBackgrounded={() => setModalOpen(false)}
                      onInstalled={() => { void handleModalSidecarInstalled(activeExtMeta); }}
                    />
                  )}
                  <DynamicConnectorFields
                    meta={catalogByPlatform.get(form.platform)}
                    config={form.extConfig}
                    secrets={form.extSecrets}
                    hasExistingSecret={form.hasExistingSecret}
                    onChangeConfig={(key, value) =>
                      setForm((p) => {
                        const nextExtConfig = { ...p.extConfig, [key]: value };
                        if (!p.endpointId) {
                          saveExternalConnectorDraft(p.platform, nextExtConfig, catalogByPlatform.get(p.platform));
                        }
                        return { ...p, extConfig: nextExtConfig };
                      })}
                    onChangeSecret={(key, value) =>
                      setForm((p) => ({ ...p, extSecrets: { ...p.extSecrets, [key]: value } }))}
                  />
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">
                      {t("本人账号标识（Owner IDs）", "Owner Account IDs")}
                      <span className="pp-onboard-optional">{t("选填，逗号分隔", "Optional, comma-separated")}</span>
                    </label>
                    <input
                      type="text"
                      className="pp-onboard-input"
                      value={form.ownerCanonicalIds}
                      onChange={(e) => setForm((p) => ({ ...p, ownerCanonicalIds: e.target.value }))}
                      placeholder={t("用于识别你的私聊与远程审批权限", "Used to recognize your DMs and remote approval permissions")}
                    />
                  </div>
                </>
              )}

              {form.platform === "webhook" && (
                <>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">{t("目标 Webhook URL", "Target Webhook URL")}</label>
                    <input
                      type="url"
                      className="pp-onboard-input"
                      value={form.webhookUrl}
                      onChange={(e) => setForm((p) => ({ ...p, webhookUrl: e.target.value }))}
                      placeholder="https://..."
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">{t("消息格式", "Message Format")}</label>
                    <CapsuleSelect
                      variant="compact"
                      value={form.webhookFormat}
                      selectedLabel={form.webhookFormat}
                      onChange={(e) => setForm((p) => ({ ...p, webhookFormat: e.target.value as EndpointFormState["webhookFormat"] }))}
                    >
                      <option value="generic">Generic JSON</option>
                      <option value="slack">Slack</option>
                      <option value="discord">Discord</option>
                      <option value="wecom">{t("企业微信群机器人", "WeCom Group Bot")}</option>
                    </CapsuleSelect>
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">{t("签名密钥（选填，HMAC-SHA256）", "Signing Secret (Optional, HMAC-SHA256)")}</label>
                    <input
                      type="password"
                      className="pp-onboard-input"
                      value={form.webhookSecret}
                      onChange={(e) => setForm((p) => ({ ...p, webhookSecret: e.target.value }))}
                    />
                  </div>
                </>
              )}

              {testResult && (
                <div className="kplugin-callout" data-tone={testResult.ok ? "ok" : "warn"}>
                  <div className="kplugin-callout-head">
                    <CalloutAlertIcon tone={testResult.ok ? "ok" : "warn"} />
                    <span>{testResult.ok ? t("连通性校验通过", "Connectivity check passed") : t("连通性校验未通过", "Connectivity check failed")}</span>
                  </div>
                  <div className="kplugin-callout-copy">{testResult.message}</div>
                </div>
              )}
              {modalError && <p className="keyline-error-text">{modalError}</p>}

              <div className="pp-org-modal-footer" style={{ marginTop: 6 }}>
                <Button variant="capsule" size="small" disabled={testing || saving} onClick={() => { void handleTest(); }}>
                  {testing ? t("测试中…", "Testing…") : t("测试连通性", "Test Connection")}
                </Button>
                <div style={{ flex: 1 }} />
                <Button variant="text" size="small" disabled={saving} onClick={() => setModalOpen(false)}>
                  {t("取消", "Cancel")}
                </Button>
                <Button variant="filled" size="small" disabled={saving} onClick={() => { void handleSave(); }}>
                  {saving ? t("保存中…", "Saving…") : t("保存连接", "Save Connection")}
                </Button>
              </div>
            </div>
          )}
        </div>
      </Modal>

      {/* Delete confirmation modal */}
      <Modal
        open={Boolean(confirmDeleteTarget)}
        title={t("确认删除外部连接", "Confirm Delete Connection")}
        onCancel={() => setConfirmDeleteTarget(null)}
      >
        {confirmDeleteTarget && (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <p className="pp-set-desc" style={{ margin: 0, lineHeight: 1.6 }}>
              {isEn ? (
                <>
                  Permanently delete <strong>{confirmDeleteTarget.endpoint.label}</strong> and its keychain secrets?
                </>
              ) : (
                <>
                  确定彻底删除「<strong>{confirmDeleteTarget.endpoint.label}</strong>」及其钥匙串中的密钥吗？
                </>
              )}
            </p>
            {(confirmDeleteTarget.bindings.length > 0 || confirmDeleteTarget.isRemoteApprovalTarget || (confirmDeleteTarget.githubWatcherCount ?? 0) > 0) && (
              <div className="pp-conn-warn-banner">
                {t("该连接当前正在被使用：", "This connection is currently in use:")}
                {confirmDeleteTarget.bindings.length > 0 && t(" 绑定伙伴（{names}）", " bound Partners ({names})", {
                  names: confirmDeleteTarget.bindings.map((b) => b.agentName).join(t("、", ", ")),
                })}
                {confirmDeleteTarget.isRemoteApprovalTarget && t(" · 手机远程拍板渠道", " · Mobile remote approval channel")}
                {(confirmDeleteTarget.githubWatcherCount ?? 0) > 0 && t(
                  " · {count} 条 GitHub 仓库监听（将被自动暂停）",
                  " · {count} GitHub repo watchers (will be paused automatically)",
                  { count: confirmDeleteTarget.githubWatcherCount },
                )}
              </div>
            )}
            <div className="pp-org-modal-footer">
              <Button variant="text" size="small" onClick={() => setConfirmDeleteTarget(null)}>
                {t("取消", "Cancel")}
              </Button>
              <Button variant="filled" size="small" onClick={() => { void handleConfirmDelete(); }}>
                {t("确认删除", "Delete")}
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}
