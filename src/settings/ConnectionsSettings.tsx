import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button, CapsuleSelect, Modal, Switch } from "../../packages/ui/index.js";
import type {
  ConnectorEndpointStatus,
  ConnectorExtensionImportPreview,
  ConnectorExtensionRecord,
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
  CONNECTOR_EXTENSION_PERMISSION_LABELS,
  DynamicConnectorFields,
  formatExtensionBytes,
  formatSidecarDetectionBadge,
  isExternalPlatformId,
  loadExternalConnectorDraft,
  ModalTitleWithClose,
  normalizeDisplayPermissions,
  resolvePlatformDisplayLabel,
  resolvePlatformLogoSrc,
  resolvePlatformShortLabel,
  resolveSidecarToggleKey,
  saveExternalConnectorDraft,
  serializeExternalConfigPayload,
  serializeExternalSecretsPayload,
  SidecarInstallerBanner,
  sidecarTargetFromExtensionRecord,
  sidecarTargetFromPlatformMeta,
} from "../shared/connector-extension-ui";
import {
  isSidecarQueued,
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

const PLATFORM_LABELS: Record<ConnectorPlatform, string> = {
  github: "GitHub",
  feishu: "飞书 / Lark",
  wechat: "微信（个人号）",
  wecom: "企业微信",
  dingtalk: "钉钉",
  slack: "Slack",
  telegram: "Telegram",
  email: "通用邮箱 (IMAP/SMTP)",
  caldav: "CalDAV 日历",
  notion: "Notion",
  linear: "Linear",
  reddit: "Reddit",
  webhook: "通用 Webhook",
};

const PLATFORM_SHORT: Record<ConnectorPlatform, string> = {
  github: "GitHub",
  feishu: "飞书",
  wechat: "微信",
  wecom: "企业微信",
  dingtalk: "钉钉",
  slack: "Slack",
  telegram: "Telegram",
  email: "邮箱",
  caldav: "CalDAV",
  notion: "Notion",
  linear: "Linear",
  reddit: "Reddit",
  webhook: "Webhook",
};

interface PlatformCatalogItem {
  platform: ConnectorPlatform;
  name: string;
  category: string;
  tagline: string;
  capabilities: readonly string[];
}

const PLATFORM_CATALOG: readonly PlatformCatalogItem[] = [
  {
    platform: "github",
    name: "GitHub",
    category: "代码与协作",
    tagline: "软件层统一绑定个人或企业 GitHub 账号（支持多账号）；全部伙伴可按需读仓库与 Issue/PR，配合「自动化监听」自动响应指定仓库动态",
    capabilities: ["多账号支持", "Issue / PR 桥接", "仓库监听自动化"],
  },
  {
    platform: "feishu",
    name: "飞书 / Lark",
    category: "办公协作",
    tagline: "软件层接入飞书机器人，支持同时接入多个；独立用于手机远程拍板、飞书文档/知识库桥接，也可一键绑定给指定伙伴聊天",
    capabilities: ["扫码即用", "通知 / 文档桥接", "可绑伙伴聊天"],
  },
  {
    platform: "wechat",
    name: "微信（个人号）",
    category: "即时通讯",
    tagline: "微信官方 iLink 协议，扫码直连免公网部署；可用于手机远程拍板或绑定给伙伴私聊",
    capabilities: ["扫码即用", "1 对 1 私聊", "远程拍板"],
  },
  {
    platform: "wecom",
    name: "企业微信",
    category: "办公协作",
    tagline: "企业微信智能机器人 WebSocket 长连接，支持私聊、群聊与手机审批推送",
    capabilities: ["WebSocket 长连接", "私聊 / 群聊", "远程拍板"],
  },
  {
    platform: "dingtalk",
    name: "钉钉",
    category: "办公协作",
    tagline: "Stream 长连接直连企业群与单聊机器人，支持扫码快速注册",
    capabilities: ["Stream 长连接", "扫码注册", "远程拍板"],
  },
  {
    platform: "slack",
    name: "Slack",
    category: "国际 IM",
    tagline: "通过 Bot Token 双向接入 Slack 频道与私聊，支持线程回复、历史轮询与远程拍板",
    capabilities: ["频道 / 私聊", "线程回复", "远程拍板"],
  },
  {
    platform: "telegram",
    name: "Telegram",
    category: "国际 IM",
    tagline: "通过 @BotFather Token 双向接入 Telegram 机器人，免公网部署支持私聊、群组与审批",
    capabilities: ["免公网轮询", "私聊 / 群组", "远程拍板"],
  },
  {
    platform: "email",
    name: "通用邮箱 (IMAP/SMTP)",
    category: "通用协议",
    tagline: "直连 Gmail / Outlook / iCloud / QQ / 企业邮箱，支持未读邮件收件与自动回信",
    capabilities: ["纯 TLS IMAP", "SMTP 发信", "跨厂商通用"],
  },
  {
    platform: "caldav",
    name: "CalDAV 日历",
    category: "通用协议",
    tagline: "连接 Apple iCloud / Nextcloud / Fastmail 等标准 CalDAV 日历，读取与创建日程",
    capabilities: ["WebDAV 标准", "日程查询", "创建事件"],
  },
  {
    platform: "notion",
    name: "Notion",
    category: "知识协作",
    tagline: "接入 Notion Integration，支持伙伴检索、读取、创建页面并在更新时自动同步",
    capabilities: ["全文检索", "读写页面", "变更监听"],
  },
  {
    platform: "linear",
    name: "Linear",
    category: "研发协作",
    tagline: "接入 Linear GraphQL API，支持伙伴拉取 Issue、创建任务与自动发表评审评论",
    capabilities: ["Issue 管理", "评论同步", "研发动态"],
  },
  {
    platform: "reddit",
    name: "Reddit",
    category: "社区信息流",
    tagline: "免凭证 RSS 或 OAuth 监听子版块与关键词动态",
    capabilities: ["子版块监听", "RSS / OAuth"],
  },
  {
    platform: "webhook",
    name: "通用 Webhook",
    category: "开放集成",
    tagline: "推送定时汇报与监听结果到 Slack、Discord、企微群或自定义 HTTP 服务",
    capabilities: ["HMAC 签名", "定时/监听推送"],
  },
];

const STATUS_META: Record<ConnectorEndpointStatus, { label: string; state: "ready" | "busy" | "warn" | "offline" }> = {
  connected: { label: "已连接", state: "ready" },
  connecting: { label: "连接中", state: "busy" },
  reconnecting: { label: "重连中", state: "warn" },
  error: { label: "连接异常", state: "warn" },
  idle: { label: "待启动", state: "offline" },
  disabled: { label: "已停用", state: "offline" },
};

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function errorText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return "操作失败，请检查配置后重试。";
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
): EndpointFormState {
  const suffix = existingCount > 0 ? ` ${existingCount + 1}` : "";
  const defaultLabel = isExternalPlatformId(platform)
    ? `${meta?.name || platform.slice(4)}${suffix}`
    : platform === "github"
      ? `GitHub 账号${suffix}`
      : platform === "feishu"
        ? `飞书机器人${suffix}`
        : platform === "wechat"
          ? `微信（个人号）${suffix}`
          : platform === "wecom"
            ? `企业微信机器人${suffix}`
            : platform === "dingtalk"
              ? `钉钉机器人${suffix}`
              : platform === "slack"
                ? `Slack 机器人${suffix}`
                : platform === "telegram"
                  ? `Telegram 机器人${suffix}`
                  : platform === "email"
                    ? `通用邮箱${suffix}`
                    : platform === "caldav"
                      ? `CalDAV 日历${suffix}`
                      : platform === "notion"
                        ? `Notion 工作区${suffix}`
                        : platform === "linear"
                          ? `Linear 团队${suffix}`
                          : platform === "webhook"
                            ? `Webhook 推送${suffix}`
                            : `Reddit 监听${suffix}`;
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
  pendingConnectRequest,
  onConsumePendingConnect,
}: {
  onOpenNotifications?: () => void;
  pendingConnectRequest?: { platform: ConnectorPlatform; nonce: number } | null;
  onConsumePendingConnect?: () => void;
}) {
  const [summaries, setSummaries] = useState<PlatformEndpointSummary[]>([]);
  const [platformCatalog, setPlatformCatalog] = useState<ConnectorPlatformMeta[]>([]);
  const [extensions, setExtensions] = useState<ConnectorExtensionRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const [importPreview, setImportPreview] = useState<ConnectorExtensionImportPreview | null>(null);
  const [pendingImportSource, setPendingImportSource] = useState<{ archiveBase64?: string; directoryPath?: string } | null>(null);
  const [importingExt, setImportingExt] = useState(false);
  const [confirmUninstallExt, setConfirmUninstallExt] = useState<ConnectorExtensionRecord | null>(null);
  const [uninstallPurgeData, setUninstallPurgeData] = useState(false);
  const [skipSidecarInstall, setSkipSidecarInstall] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const installSnapshot = useSyncExternalStore(
    runtimeInstallManager.subscribe,
    runtimeInstallManager.getSnapshot,
    runtimeInstallManager.getSnapshot,
  );
  const installCompletionSeqRef = useRef(installSnapshot.completionSeq);

  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState<EndpointFormState>(() => createEmptyForm("github", 0));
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

  const combinedCatalog = useMemo(() => {
    const builtins: Array<PlatformCatalogItem & { isExtension?: boolean; riskLevel?: "standard" | "elevated"; version?: string }> =
      PLATFORM_CATALOG.map((item) => ({ ...item }));
    const externalMetas = platformCatalog.filter((m) => !m.isBuiltin);
    for (const ext of externalMetas) {
      builtins.push({
        platform: ext.platform,
        name: ext.name,
        category: ext.category || "连接器扩展",
        tagline: ext.tagline,
        capabilities: ext.capabilities,
        isExtension: true,
        riskLevel: ext.riskLevel,
        version: ext.extensionVersion,
      });
    }
    return builtins;
  }, [platformCatalog]);

  const supportsQrPlatform = useCallback((platform: ConnectorPlatform) => {
    if (isBuiltinQrPlatform(platform)) return true;
    return Boolean(catalogByPlatform.get(platform)?.supportsQrOnboarding);
  }, [catalogByPlatform]);

  const getLogo = useCallback((platform: ConnectorPlatform) =>
    resolvePlatformLogoSrc(platform, catalogByPlatform, PLATFORM_LOGOS), [catalogByPlatform]);

  const getLabel = useCallback((platform: ConnectorPlatform) =>
    resolvePlatformDisplayLabel(platform, catalogByPlatform, PLATFORM_LABELS), [catalogByPlatform]);

  const getShort = useCallback((platform: ConnectorPlatform) =>
    resolvePlatformShortLabel(platform, catalogByPlatform, PLATFORM_SHORT), [catalogByPlatform]);

  const loadSummaries = useCallback(async () => {
    setLoading(true);
    try {
      const [list, catalog, extList] = await Promise.all([
        workspaceRpc<PlatformEndpointSummary[]>("endpoints_list"),
        workspaceRpc<ConnectorPlatformMeta[]>("connector_platforms_list").catch(() => []),
        workspaceRpc<ConnectorExtensionRecord[]>("connector_extensions_list").catch(() => []),
      ]);
      setSummaries(Array.isArray(list) ? list : []);
      setPlatformCatalog(Array.isArray(catalog) ? catalog : []);
      setExtensions(Array.isArray(extList) ? extList : []);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSummaries();
  }, [loadSummaries]);

  // Refresh extension & platform catalog automatically when any background sidecar install finishes
  useEffect(() => {
    if (installSnapshot.completionSeq === installCompletionSeqRef.current) return;
    installCompletionSeqRef.current = installSnapshot.completionSeq;
    if (installSnapshot.lastCompletedJob?.providerId?.startsWith("ext-sidecar:")) {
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
    showToast(`已安装 ${extMeta.sidecarInstall?.command ?? "托管服务"}，正在自动拉起服务…`);
  }, [loadSummaries, showToast]);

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
                showToast(`已接入 ${getLabel(platform)}`);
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
  }, [catalogByPlatform, feishuRegion, form.platform, getLabel, loadSummaries, qrNonce, shouldAutoFetchQr, showToast]);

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
    const nextForm = createEmptyForm(platform, countByPlatform.get(platform) ?? 0, meta);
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
  }, [catalogByPlatform, countByPlatform, supportsQrPlatform]);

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

  const handlePickExtensionArchive = async (file: File | null) => {
    if (!file) return;
    setError("");
    try {
      const archiveBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = typeof reader.result === "string" ? reader.result : "";
          const idx = result.indexOf(",");
          resolve(idx >= 0 ? result.slice(idx + 1) : result);
        };
        reader.onerror = () => reject(new Error("读取 .klconn 扩展文件失败。"));
        reader.readAsDataURL(file);
      });
      const preview = await workspaceRpc<ConnectorExtensionImportPreview>("connector_extension_inspect", {
        archiveBase64,
      });
      setPendingImportSource({ archiveBase64 });
      setImportPreview(preview);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const handlePickExtensionFolder = async () => {
    setError("");
    try {
      const dirPath = await invoke<string | null>("agent_sync_pick_folder", {
        title: "选择连接器扩展目录（含 manifest.json）",
      });
      if (!dirPath) return;
      const preview = await workspaceRpc<ConnectorExtensionImportPreview>("connector_extension_inspect", {
        directoryPath: dirPath,
      });
      setPendingImportSource({ directoryPath: dirPath });
      setImportPreview(preview);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const handleConfirmImportExtension = async () => {
    if (!pendingImportSource) return;
    setImportingExt(true);
    setError("");
    try {
      const installed = await workspaceRpc<ConnectorExtensionRecord>("connector_extension_import", {
        ...pendingImportSource,
        enable: true,
      });
      setImportPreview(null);
      setPendingImportSource(null);
      await loadSummaries();
      showToast(`已导入连接器扩展「${installed.name}」v${installed.version}`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setImportingExt(false);
    }
  };

  const handleToggleExtension = async (slug: string, enabled: boolean) => {
    setBusyId(`ext:${slug}`);
    setError("");
    try {
      await workspaceRpc("connector_extension_toggle", { slug, enabled });
      await loadSummaries();
      showToast(enabled ? "已启用连接器扩展" : "已停用连接器扩展");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmUninstallExtension = async () => {
    if (!confirmUninstallExt) return;
    const slug = confirmUninstallExt.slug;
    const purgeData = uninstallPurgeData;
    setConfirmUninstallExt(null);
    setUninstallPurgeData(false);
    setBusyId(`ext:${slug}`);
    setError("");
    try {
      await workspaceRpc("connector_extension_uninstall", { slug, purgeData });
      await loadSummaries();
      showToast(`已卸载扩展「${confirmUninstallExt.name}」`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusyId(null);
    }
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
        label: form.label.trim() || "GitHub 账号",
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
        label: form.label.trim() || "飞书机器人",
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
        label: form.label.trim() || "钉钉机器人",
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
        label: form.label.trim() || "微信（个人号）",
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
        label: form.label.trim() || "企业微信机器人",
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
        label: form.label.trim() || "Slack 机器人",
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
        label: form.label.trim() || "Telegram 机器人",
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
        label: form.label.trim() || "通用邮箱",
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
        label: form.label.trim() || "CalDAV 日历",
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
        label: form.label.trim() || "Notion 工作区",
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
        label: form.label.trim() || "Linear 团队",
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
        label: form.label.trim() || "Reddit 监听",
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
      label: form.label.trim() || "Webhook 推送",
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
        setModalError("请填写 GitHub Personal Access Token，或点击上方「从本机 gh CLI 一键导入」。");
        return;
      }
      if (payload.platform === "webhook" && !payload.config?.webhookUrl) {
        setModalError("请填写目标 Webhook URL。");
        return;
      }
      await workspaceRpc("endpoint_upsert", payload as unknown as Record<string, unknown>);
      setModalOpen(false);
      await loadSummaries();
      showToast("外部连接已保存");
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
      showToast(`已导入 ${saved.label}`);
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
      showToast(res?.message || "已刷新连接");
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
      showToast("已删除外部连接");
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
        title="外部连接"
        description="在软件层统一接入 GitHub、飞书、微信等账号与机器人（支持同平台多实例）。系统通知、文档与仓库工具直接走这里桥接；伙伴侧可随时一键绑定或换绑。"
      />

      {notice && <p className="settings-saved" role="status" style={{ marginBottom: 10 }}>{notice}</p>}
      {error && <p className="settings-error keyline-error-text" role="alert" style={{ marginBottom: 10 }}>{error}</p>}

      <div className="pp-conn-stack">
        {/* Software-level connected endpoints */}
        <div className="pp-set-section">
          <div className="pp-set-section-head pp-set-section-head-bar">
            <div className="pp-set-section-title-group">
              <h3>已接入连接</h3>
              <span className="pp-set-count-tag">{summaries.length}</span>
            </div>
            <div className="pp-set-inline-actions">
              {onOpenNotifications && (
                <button
                  type="button"
                  className="pp-set-inline-btn"
                  onClick={onOpenNotifications}
                >
                  配置手机审批通知 →
                </button>
              )}
            </div>
          </div>

          {loading && summaries.length === 0 ? (
            <div className="pp-set-card">
              <div className="pp-set-row">
                <span className="pp-set-desc">正在读取软件级外部连接…</span>
              </div>
            </div>
          ) : summaries.length === 0 ? (
            <div className="pp-set-card">
              <div className="pp-set-row">
                <div className="pp-set-copy">
                  <span className="pp-set-label">暂未接入外部连接</span>
                  <span className="pp-set-desc">
                    点击下方任意平台接入一次，密钥仅加密保存在本机系统钥匙串；接入后可用于系统通知、伙伴聊天或自动化仓库监听。
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <div className="pp-set-card pp-conn-live-card">
              {summaries.map((item) => {
                const { endpoint, bindings, isRemoteApprovalTarget, hasOwnerDm, githubWatcherCount } = item;
                const st = STATUS_META[endpoint.status] ?? STATUS_META.idle;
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
                              {endpoint.enabled ? st.label : "已停用"}
                            </span>
                            {endpoint.platform === "github" ? (
                              <>
                                <span className="pp-conn-live-stat">· 全部伙伴可用（桥接工具）</span>
                                {(githubWatcherCount ?? 0) > 0 && (
                                  <span className="pp-conn-live-stat">· {githubWatcherCount} 条仓库监听</span>
                                )}
                              </>
                            ) : (
                              <>
                                {activeBindings.length > 0 ? (
                                  <span className="pp-conn-live-stat">
                                    · 聊天归属：{activeBindings.map((b) => b.agentName).join("、")}
                                  </span>
                                ) : (
                                  <span className="pp-conn-live-stat">· 未绑聊天伙伴（软件级桥接）</span>
                                )}
                                {isRemoteApprovalTarget && (
                                  <span className="pp-conn-live-stat">· 手机审批通道</span>
                                )}
                                {!isRemoteApprovalTarget && hasOwnerDm && (
                                  <span className="pp-conn-live-stat">· 本人私聊已就绪</span>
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
                            {endpoint.platform === "github" ? "验证" : endpoint.platform === "reddit" || endpoint.platform === "webhook" ? "同步" : "重连"}
                          </button>
                          <button
                            type="button"
                            className="pp-conn-act-btn pp-conn-act-btn-primary"
                            disabled={busy}
                            onClick={() => openEditModal(endpoint)}
                          >
                            配置
                          </button>
                          <button
                            type="button"
                            className="pp-conn-act-btn pp-conn-act-btn-subtle-danger"
                            disabled={busy}
                            onClick={() => setConfirmDeleteTarget(item)}
                          >
                            删除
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
                        最近异常：{endpoint.lastError}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Installed connector extensions (.klconn) */}
        <div className="pp-set-section">
          <div className="pp-set-section-head pp-set-section-head-bar">
            <div className="pp-set-section-title-group">
              <h3>连接器扩展（.klconn）</h3>
              <span className="pp-set-count-tag">{extensions.length}</span>
              <span className="pp-set-hint">免改源码接入第三方通道（支持独立协议与托管 Sidecar）</span>
            </div>
            <div className="pp-set-inline-actions" style={{ display: "flex", gap: 8 }}>
              <input
                ref={fileInputRef}
                type="file"
                accept=".klconn,.zip"
                style={{ display: "none" }}
                onChange={(e) => {
                  const file = e.target.files?.[0] ?? null;
                  e.target.value = "";
                  void handlePickExtensionArchive(file);
                }}
              />
              <button
                type="button"
                className="pp-set-inline-btn"
                onClick={() => fileInputRef.current?.click()}
              >
                + 导入 .klconn 包
              </button>
              <button
                type="button"
                className="pp-set-inline-btn"
                onClick={() => { void handlePickExtensionFolder(); }}
              >
                从目录导入
              </button>
            </div>
          </div>

          {extensions.length === 0 ? (
            <div className="pp-set-card">
              <div className="pp-set-row">
                <div className="pp-set-copy">
                  <span className="pp-set-label">暂未安装第三方连接器扩展</span>
                  <span className="pp-set-desc">
                    支持热导入 `.klconn` 扩展包或本地开发目录（例如 `agent-wechat` 扩展），导入后会自动出现在下方平台列表中，无需重启或修改 Keyline 源码。
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <div className="pp-set-card pp-conn-live-card">
              {extensions.map((ext) => {
                const busy = busyId === `ext:${ext.slug}`;
                const logoSrc = ext.iconDataUrl || getLogo(ext.platform);
                const sidecarTarget = sidecarTargetFromExtensionRecord(ext);
                const sidecarRunningInstall = isSidecarRunning(installSnapshot, ext.slug);
                const sidecarQueuedInstall = isSidecarQueued(installSnapshot, ext.slug);
                return (
                  <div key={ext.slug} className="pp-conn-live-item">
                    <div className="pp-conn-live-top">
                      <div className="pp-conn-live-lead">
                        <span className="pp-conn-brand-icon pp-conn-brand-icon-live" data-platform={ext.platform}>
                          <img className="pp-conn-brand-img" src={logoSrc} alt="" draggable={false} />
                          <span className="pp-conn-status-dot" data-state={ext.enabled ? "ready" : "offline"} aria-hidden="true" />
                        </span>
                        <div className="pp-conn-live-identity">
                          <div className="pp-conn-live-head">
                            <span className="pp-set-label">{ext.name}</span>
                            <span className="pp-skill-source">v{ext.version}</span>
                            {ext.riskLevel === "elevated" && (
                              <span className="pp-skill-source" style={{ color: "var(--keyline-status-warn, #d97706)" }}>
                                需留意风险
                              </span>
                            )}
                          </div>
                          <div className="pp-conn-live-sub" style={{ flexWrap: "wrap", gap: 6 }}>
                            <span className="pp-conn-live-stat">{ext.platform}</span>
                            <span className="pp-conn-live-stat">· {ext.checksumVerified ? "SHA-256 已校验" : "本地开发包"}</span>
                            <span className="pp-conn-live-stat">· {ext.endpointCount ?? 0} 个连接</span>
                            {ext.sidecarStatus?.configured && (
                              <span
                                className="pp-conn-live-stat"
                                style={!ext.sidecarStatus.installed && !sidecarRunningInstall ? { color: "var(--keyline-status-warn, #d97706)" } : undefined}
                              >
                                · Sidecar：
                                {sidecarRunningInstall
                                  ? `正在后台安装 ${ext.sidecarStatus.command ?? "CLI"}…`
                                  : sidecarQueuedInstall
                                    ? `等待安装 ${ext.sidecarStatus.command ?? "CLI"}…`
                                    : ext.sidecarStatus.running
                                      ? `运行中${ext.sidecarStatus.pid ? ` (PID ${ext.sidecarStatus.pid})` : ""}`
                                      : !ext.sidecarStatus.installed
                                        ? `未安装 ${ext.sidecarStatus.command ?? "CLI"}`
                                        : ext.sidecarStatus.source === "managed"
                                          ? "已就绪（内置安装）"
                                          : ext.sidecarStatus.source === "host"
                                            ? "已就绪（本机安装）"
                                            : "已就绪（待机）"}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                      <div className="pp-conn-live-trail">
                        <div className="pp-conn-live-actions">
                          {sidecarRunningInstall || sidecarQueuedInstall ? (
                            <button
                              type="button"
                              className="pp-conn-act-btn pp-conn-act-btn-primary"
                              disabled={busy}
                              onClick={() => runtimeInstallManager.openModal()}
                            >
                              {sidecarRunningInstall ? "查看安装进度" : "排队安装中"}
                            </button>
                          ) : sidecarTarget && !ext.sidecarStatus?.installed ? (
                            <button
                              type="button"
                              className="pp-conn-act-btn pp-conn-act-btn-primary"
                              disabled={busy}
                              onClick={() => {
                                void runtimeInstallManager.startSidecarInstall(sidecarTarget, { openModal: true });
                              }}
                            >
                              一键安装 {sidecarTarget.command}
                            </button>
                          ) : null}
                          {ext.enabled && (
                            <button
                              type="button"
                              className="pp-conn-act-btn pp-conn-act-btn-primary"
                              disabled={busy}
                              onClick={() => openCreateModal(ext.platform)}
                            >
                              接入
                            </button>
                          )}
                          <button
                            type="button"
                            className="pp-conn-act-btn pp-conn-act-btn-subtle-danger"
                            disabled={busy}
                            onClick={() => { setUninstallPurgeData(false); setConfirmUninstallExt(ext); }}
                          >
                            卸载
                          </button>
                        </div>
                        <span className="pp-conn-trail-sep" aria-hidden="true" />
                        <Switch
                          checked={ext.enabled}
                          disabled={busy}
                          onChange={(e) => { void handleToggleExtension(ext.slug, e.target.checked); }}
                        />
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Add new software-level platform connection */}
        <div className="pp-set-section">
          <div className="pp-set-section-head">
            <div className="pp-set-section-title-group">
              <h3>添加外部连接</h3>
              <span className="pp-set-hint">同一平台支持接入多个账号或机器人 · 密钥仅存系统钥匙串</span>
            </div>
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
                          {item.isExtension ? ` · 扩展 v${item.version ?? ""}` : ""}
                        </span>
                      </div>
                    </div>
                    <span className="pp-conn-tile-cta">
                      {count > 0 ? `+ 再添一个 (${count})` : "接入"}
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
            title={form.endpointId ? `配置 ${getLabel(form.platform)}` : `接入 ${getLabel(form.platform)}`}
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
          <div className="klconn-modal-actions">
            <Button variant="text" size="small" onClick={handleCloseEndpointModal}>
              关闭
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
                    ? "绑定到软件连接池，支持 Personal Access Token 或从本机 gh CLI 一键导入"
                    : supportsQrPlatform(form.platform) && !form.endpointId
                      ? "扫码直接接入软件连接池，接入后可用于通知或绑定任意伙伴"
                      : "凭证加密保存在本机系统钥匙串"}
                </span>
              </div>
            </div>

            {!form.endpointId && supportsQrPlatform(form.platform) && (
              <div className="pp-set-pills" role="tablist" aria-label="接入方式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={setupMode === "qr"}
                  aria-pressed={setupMode === "qr"}
                  className="pp-set-pill"
                  onClick={() => { setSetupMode("qr"); setModalError(null); setTestResult(null); }}
                >
                  扫码一键接入
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={setupMode === "manual"}
                  aria-pressed={setupMode === "manual"}
                  className="pp-set-pill"
                  onClick={() => { setSetupMode("manual"); setModalError(null); }}
                >
                  手动填写凭证
                </button>
              </div>
            )}
          </div>

          {isQrFlowActive ? (
            <div className="pp-conn-qr-stage">
              <div className="klconn-qr-form">
                <div className="pp-onboard-field">
                  <label className="pp-onboard-label">
                    连接别名
                    <span className="pp-onboard-optional">选填</span>
                  </label>
                  <input
                    type="text"
                    className="pp-onboard-input"
                    value={form.label}
                    onChange={(e) => setForm((p) => ({ ...p, label: e.target.value }))}
                    placeholder={`例如：我的${getShort(form.platform)}`}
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
                        <div className="klconn-qr-toggle-row">
                          <div className="klconn-qr-toggle-copy">
                            <span className="klconn-qr-toggle-label-row">
                              <span className="klconn-qr-toggle-label">{sidecarField.label}</span>
                              {sidecarBadge && (
                                <span className="klconn-qr-toggle-badge" data-tone={sidecarBadge.tone}>
                                  {sidecarBadge.label}
                                </span>
                              )}
                            </span>
                            {sidecarField.help && <span className="klconn-qr-toggle-desc">{sidecarField.help}</span>}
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
                    飞书（中国版）
                  </button>
                  <button
                    type="button"
                    className="pp-set-pill"
                    aria-pressed={feishuRegion === "lark"}
                    onClick={() => { setFeishuRegion("lark"); setQrNonce((n) => n + 1); }}
                  >
                    Lark（国际版）
                  </button>
                </div>
              )}
              {needsSidecarInstall && !skipSidecarInstall && activeSidecarTarget && activeExtMeta && (
                <SidecarInstallerBanner
                  target={activeSidecarTarget}
                  skipLabel="我已在 Docker / 终端启动，直接获取二维码"
                  onSkip={() => { setSkipSidecarInstall(true); setQrNonce((n) => n + 1); }}
                  onBackgrounded={() => setModalOpen(false)}
                  onInstalled={() => { void handleModalSidecarInstalled(activeExtMeta); }}
                />
              )}
              {qrState.phase === "loading" && <p className="pp-set-desc">正在获取授权二维码…</p>}
              {qrState.phase === "waiting" && (
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
                  <img
                    src={qrState.qrDataUrl}
                    alt="授权二维码"
                    style={{ width: 196, height: 196, borderRadius: 12, background: "#fff", padding: 8 }}
                  />
                  {qrState.userCode && <span className="pp-mono">验证码：{qrState.userCode}</span>}
                  <span className="pp-set-desc">
                    {qrState.scanned
                      ? "已扫码，请在手机端点击确认…"
                      : `请使用手机${getShort(form.platform)}扫描二维码完成接入`}
                  </span>
                  <div style={{ display: "flex", gap: 8 }}>
                    <Button variant="capsule" size="small" onClick={() => setQrNonce((n) => n + 1)}>
                      刷新二维码
                    </Button>
                    {qrState.verificationUri && (
                      <Button
                        variant="text"
                        size="small"
                        onClick={() => { void invoke("agent_open_link", { url: qrState.verificationUri }).catch(() => {}); }}
                      >
                        在浏览器打开
                      </Button>
                    )}
                  </div>
                </div>
              )}
              {qrState.phase === "success" && (
                <p className="pp-set-label" style={{ color: "var(--keyline-status-success, #22c55e)" }}>
                  ✅ 已成功接入软件连接池！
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
                  <div className="klconn-callout" data-tone="error">
                    <div className="klconn-callout-head">
                      <CalloutAlertIcon tone="error" />
                      <span>获取登录二维码失败</span>
                    </div>
                    <div className="klconn-callout-copy">{qrState.message}</div>
                  </div>
                  <div style={{ display: "flex", justifyContent: "center", gap: 8 }}>
                    <Button variant="filled" size="small" onClick={() => setQrNonce((n) => n + 1)}>
                      重新获取二维码
                    </Button>
                    <Button variant="text" size="small" onClick={() => { setSetupMode("manual"); setModalError(null); }}>
                      改用手动配置
                    </Button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="pp-conn-form-stack" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div className="pp-onboard-field">
                <label className="pp-onboard-label">连接名称</label>
                <input
                  type="text"
                  className="pp-onboard-input"
                  value={form.label}
                  onChange={(e) => setForm((p) => ({ ...p, label: e.target.value }))}
                  placeholder="例如：个人 GitHub / 公司飞书机器人"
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
                        <span className="pp-set-label">检测到本机已登录 GitHub CLI</span>
                        <span className="pp-set-desc">{ghCliStatus.message}</span>
                      </div>
                      <Button
                        variant="filled"
                        size="small"
                        disabled={importingGhCli || saving}
                        onClick={() => { void handleImportGhCli(); }}
                      >
                        {importingGhCli ? "导入中…" : "一键导入"}
                      </Button>
                    </div>
                  )}

                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">
                      Personal Access Token (PAT)
                      {form.hasExistingSecret && <span className="pp-onboard-optional">留空保留现有密钥</span>}
                    </label>
                    <input
                      type="password"
                      className="pp-onboard-input"
                      value={form.githubToken}
                      onChange={(e) => setForm((p) => ({ ...p, githubToken: e.target.value, githubAuthKind: "pat" }))}
                      placeholder={form.hasExistingSecret ? "已保存（输入新 Token 可覆盖）" : "ghp_... 或 github_pat_..."}
                    />
                    <span className="pp-set-desc" style={{ marginTop: 4 }}>
                      建议授予仓库 Issues / Pull Requests 读写权限（Fine-grained PAT 或 classic `repo`）。
                      <button
                        type="button"
                        className="pp-text-link"
                        style={{ marginLeft: 6 }}
                        onClick={() => { void invoke("agent_open_link", { url: "https://github.com/settings/personal-access-tokens/new" }).catch(() => {}); }}
                      >
                        去 GitHub 创建 Token →
                      </button>
                    </span>
                  </div>

                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">
                      API 地址
                      <span className="pp-onboard-optional">GitHub Enterprise 可改</span>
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
                      {form.hasExistingSecret && <span className="pp-onboard-optional">留空保留现有密钥</span>}
                    </label>
                    <input
                      type="password"
                      className="pp-onboard-input"
                      value={form.appSecret}
                      onChange={(e) => setForm((p) => ({ ...p, appSecret: e.target.value }))}
                      placeholder={form.hasExistingSecret ? "已保存在系统钥匙串" : "填写飞书应用 App Secret"}
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">服务区域</label>
                    <CapsuleSelect
                      variant="compact"
                      value={form.feishuDomain}
                      selectedLabel={form.feishuDomain.includes("larksuite") ? "Lark 国际版" : "飞书中国版"}
                      onChange={(e) => setForm((p) => ({ ...p, feishuDomain: e.target.value }))}
                    >
                      <option value="https://open.feishu.cn">飞书中国版 (open.feishu.cn)</option>
                      <option value="https://open.larksuite.com">Lark 国际版 (open.larksuite.com)</option>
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
                      {form.hasExistingSecret && <span className="pp-onboard-optional">留空保留</span>}
                    </label>
                    <input
                      type="password"
                      className="pp-onboard-input"
                      value={form.clientSecret}
                      onChange={(e) => setForm((p) => ({ ...p, clientSecret: e.target.value }))}
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">Robot Code（选填）</label>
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
                      {form.hasExistingSecret && <span className="pp-onboard-optional">留空保留</span>}
                    </label>
                    <input
                      type="password"
                      className="pp-onboard-input"
                      value={form.wechatBotToken}
                      onChange={(e) => setForm((p) => ({ ...p, wechatBotToken: e.target.value }))}
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">iLink Bot ID（选填）</label>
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
                    <label className="pp-onboard-label">智能机器人 Bot ID</label>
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
                      {form.hasExistingSecret && <span className="pp-onboard-optional">留空保留</span>}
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
                      {form.hasExistingSecret && <span className="pp-onboard-optional">留空保留</span>}
                    </label>
                    <input
                      type="password"
                      className="pp-onboard-input"
                      value={form.slackBotToken}
                      onChange={(e) => setForm((p) => ({ ...p, slackBotToken: e.target.value }))}
                      placeholder={form.hasExistingSecret ? "已保存在系统钥匙串" : "xoxb-..."}
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">限定监听频道 ID（选填，逗号分隔）</label>
                    <input
                      type="text"
                      className="pp-onboard-input"
                      value={form.slackAllowChatIds}
                      onChange={(e) => setForm((p) => ({ ...p, slackAllowChatIds: e.target.value }))}
                      placeholder="留空则自动拉取 Bot 加入的频道，例如 C01234567"
                    />
                  </div>
                </>
              )}

              {form.platform === "telegram" && (
                <div className="pp-onboard-field">
                  <label className="pp-onboard-label">
                    Telegram Bot Token (@BotFather)
                    {form.hasExistingSecret && <span className="pp-onboard-optional">留空保留</span>}
                  </label>
                  <input
                    type="password"
                    className="pp-onboard-input"
                    value={form.telegramBotToken}
                    onChange={(e) => setForm((p) => ({ ...p, telegramBotToken: e.target.value }))}
                    placeholder={form.hasExistingSecret ? "已保存在系统钥匙串" : "123456:ABC-DEF..."}
                  />
                </div>
              )}

              {form.platform === "email" && (
                <>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">邮箱账号</label>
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
                      应用专用密码 / 授权码
                      {form.hasExistingSecret && <span className="pp-onboard-optional">留空保留</span>}
                    </label>
                    <input
                      type="password"
                      className="pp-onboard-input"
                      value={form.emailPassword}
                      onChange={(e) => setForm((p) => ({ ...p, emailPassword: e.target.value }))}
                      placeholder={form.hasExistingSecret ? "已保存在系统钥匙串" : "应用专用密码"}
                    />
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 8 }}>
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label">IMAP 服务器</label>
                      <input
                        type="text"
                        className="pp-onboard-input"
                        value={form.imapHost}
                        onChange={(e) => setForm((p) => ({ ...p, imapHost: e.target.value }))}
                        placeholder="imap.gmail.com"
                      />
                    </div>
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label">IMAP 端口</label>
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
                      <label className="pp-onboard-label">SMTP 服务器</label>
                      <input
                        type="text"
                        className="pp-onboard-input"
                        value={form.smtpHost}
                        onChange={(e) => setForm((p) => ({ ...p, smtpHost: e.target.value }))}
                        placeholder="smtp.gmail.com"
                      />
                    </div>
                    <div className="pp-onboard-field">
                      <label className="pp-onboard-label">SMTP 端口</label>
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
                    <label className="pp-onboard-label">CalDAV 日历 URL</label>
                    <input
                      type="url"
                      className="pp-onboard-input"
                      value={form.caldavUrl}
                      onChange={(e) => setForm((p) => ({ ...p, caldavUrl: e.target.value }))}
                      placeholder="https://caldav.icloud.com/..."
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">用户名</label>
                    <input
                      type="text"
                      className="pp-onboard-input"
                      value={form.caldavUsername}
                      onChange={(e) => setForm((p) => ({ ...p, caldavUsername: e.target.value }))}
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">
                      密码 / 应用专用密码
                      {form.hasExistingSecret && <span className="pp-onboard-optional">留空保留</span>}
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
                    {form.hasExistingSecret && <span className="pp-onboard-optional">留空保留</span>}
                  </label>
                  <input
                    type="password"
                    className="pp-onboard-input"
                    value={form.notionToken}
                    onChange={(e) => setForm((p) => ({ ...p, notionToken: e.target.value }))}
                    placeholder={form.hasExistingSecret ? "已保存在系统钥匙串" : "ntn_... 或 secret_..."}
                  />
                </div>
              )}

              {form.platform === "linear" && (
                <div className="pp-onboard-field">
                  <label className="pp-onboard-label">
                    Linear Personal API Key
                    {form.hasExistingSecret && <span className="pp-onboard-optional">留空保留</span>}
                  </label>
                  <input
                    type="password"
                    className="pp-onboard-input"
                    value={form.linearApiKey}
                    onChange={(e) => setForm((p) => ({ ...p, linearApiKey: e.target.value }))}
                    placeholder={form.hasExistingSecret ? "已保存在系统钥匙串" : "lin_api_..."}
                  />
                </div>
              )}

              {form.platform === "reddit" && (
                <>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">监听子版块（逗号分隔）</label>
                    <input
                      type="text"
                      className="pp-onboard-input"
                      value={form.subreddits}
                      onChange={(e) => setForm((p) => ({ ...p, subreddits: e.target.value }))}
                      placeholder="LocalLLaMA, programming"
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">关键词过滤（选填）</label>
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
                      本人账号标识（Owner IDs）
                      <span className="pp-onboard-optional">选填，逗号分隔</span>
                    </label>
                    <input
                      type="text"
                      className="pp-onboard-input"
                      value={form.ownerCanonicalIds}
                      onChange={(e) => setForm((p) => ({ ...p, ownerCanonicalIds: e.target.value }))}
                      placeholder="用于识别你的私聊与远程审批权限"
                    />
                  </div>
                </>
              )}

              {form.platform === "webhook" && (
                <>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">目标 Webhook URL</label>
                    <input
                      type="url"
                      className="pp-onboard-input"
                      value={form.webhookUrl}
                      onChange={(e) => setForm((p) => ({ ...p, webhookUrl: e.target.value }))}
                      placeholder="https://..."
                    />
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">消息格式</label>
                    <CapsuleSelect
                      variant="compact"
                      value={form.webhookFormat}
                      selectedLabel={form.webhookFormat}
                      onChange={(e) => setForm((p) => ({ ...p, webhookFormat: e.target.value as EndpointFormState["webhookFormat"] }))}
                    >
                      <option value="generic">Generic JSON</option>
                      <option value="slack">Slack</option>
                      <option value="discord">Discord</option>
                      <option value="wecom">企业微信群机器人</option>
                    </CapsuleSelect>
                  </div>
                  <div className="pp-onboard-field">
                    <label className="pp-onboard-label">签名密钥（选填，HMAC-SHA256）</label>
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
                <div className="klconn-callout" data-tone={testResult.ok ? "ok" : "warn"}>
                  <div className="klconn-callout-head">
                    <CalloutAlertIcon tone={testResult.ok ? "ok" : "warn"} />
                    <span>{testResult.ok ? "连通性校验通过" : "连通性校验未通过"}</span>
                  </div>
                  <div className="klconn-callout-copy">{testResult.message}</div>
                </div>
              )}
              {modalError && <p className="keyline-error-text">{modalError}</p>}

              <div className="pp-org-modal-footer" style={{ marginTop: 6 }}>
                <Button variant="capsule" size="small" disabled={testing || saving} onClick={() => { void handleTest(); }}>
                  {testing ? "测试中…" : "测试连通性"}
                </Button>
                <div style={{ flex: 1 }} />
                <Button variant="text" size="small" disabled={saving} onClick={() => setModalOpen(false)}>
                  取消
                </Button>
                <Button variant="filled" size="small" disabled={saving} onClick={() => { void handleSave(); }}>
                  {saving ? "保存中…" : "保存连接"}
                </Button>
              </div>
            </div>
          )}
        </div>
      </Modal>

      {/* Import .klconn Extension Preview Modal */}
      <Modal
        open={Boolean(importPreview)}
        className="agent-form-modal klconn-install-modal"
        title={importPreview?.isUpgrade ? "升级连接器扩展" : "导入连接器扩展"}
        onCancel={() => { if (!importingExt) { setImportPreview(null); setPendingImportSource(null); } }}
        actions={importPreview ? (
          <div className="klconn-modal-actions">
            <Button
              variant="text"
              disabled={importingExt}
              onClick={() => { setImportPreview(null); setPendingImportSource(null); }}
            >
              取消
            </Button>
            <Button
              variant="filled"
              disabled={importingExt}
              onClick={() => { void handleConfirmImportExtension(); }}
            >
              {importingExt ? "正在安装…" : importPreview.isUpgrade ? "确认升级并启用" : "确认导入并启用"}
            </Button>
          </div>
        ) : undefined}
      >
        {importPreview && (() => {
          const displayPerms = normalizeDisplayPermissions(importPreview.permissions);
          const formatLabel = importPreview.format === "klconn-zip-v1" ? "扩展包 (.klconn)" : "本地开发目录";
          return (
            <div className="klconn-review-body">
              <div className="klconn-review-hero">
                <img
                  className="klconn-review-icon"
                  src={importPreview.iconDataUrl || getLogo(importPreview.platform)}
                  alt=""
                  draggable={false}
                />
                <div className="klconn-review-head">
                  <div className="klconn-review-title-row">
                    <span className="klconn-review-title">{importPreview.name}</span>
                    <span className="klconn-review-ver">
                      {importPreview.isUpgrade
                        ? `v${importPreview.existingVersion} → v${importPreview.version}`
                        : `v${importPreview.version}`}
                    </span>
                  </div>
                  <div className="klconn-review-meta">
                    <span>{importPreview.platform}</span>
                    {importPreview.author && <span>· {importPreview.author}</span>}
                    <span>· {importPreview.fileCount} 个文件（{formatExtensionBytes(importPreview.totalBytes)}）</span>
                  </div>
                  <div className="klconn-review-tags">
                    <span className="klconn-review-tag">{formatLabel}</span>
                    <span className="klconn-review-tag">{importPreview.category}</span>
                    {importPreview.checksumVerified && (
                      <span className="klconn-review-tag" data-tone="ok">SHA-256 校验通过</span>
                    )}
                    {importPreview.riskLevel === "elevated" && (
                      <span className="klconn-review-tag" data-tone="warn">高权限 / 非官方协议</span>
                    )}
                  </div>
                </div>
              </div>

              <p className="klconn-review-desc">{importPreview.tagline}</p>

              {importPreview.isUpgrade && (
                <div className="klconn-callout" data-tone="info">
                  <div className="klconn-callout-head">
                    <CalloutAlertIcon tone="info" />
                    <span>原地升级</span>
                  </div>
                  <div className="klconn-callout-copy">
                    将从 v{importPreview.existingVersion} 升级到 v{importPreview.version}。仅更新扩展代码包，既有连接配置、钥匙串密钥与隔离数据目录将完整保留。
                  </div>
                </div>
              )}

              {importPreview.riskNotice && (
                <div className="klconn-callout" data-tone="warn">
                  <div className="klconn-callout-head">
                    <CalloutAlertIcon tone="warn" />
                    <span>安全与风控提示</span>
                  </div>
                  <div className="klconn-callout-copy">{importPreview.riskNotice}</div>
                </div>
              )}

              <div className="klconn-review-section">
                <div className="klconn-review-section-title">申请权限</div>
                <div className="klconn-review-perms">
                  {displayPerms.map((perm) => {
                    const meta = CONNECTOR_EXTENSION_PERMISSION_LABELS[perm];
                    return (
                      <span
                        key={perm}
                        className="klconn-review-perm"
                        data-elevated={meta?.elevated || undefined}
                      >
                        {meta?.label ?? perm}
                      </span>
                    );
                  })}
                </div>
              </div>

              {importPreview.supportsSidecar && importPreview.sidecarCommand && (
                <div className="klconn-callout" data-tone="info">
                  <div className="klconn-callout-head">
                    <CalloutAlertIcon tone="info" />
                    <span>可选托管后台服务（Sidecar）</span>
                  </div>
                  <div className="klconn-callout-copy">
                    该扩展支持在连接配置中按需启用 Keyline 托管后台服务，不会自动开放任意 Shell。
                  </div>
                  <div className="klconn-callout-code-row">
                    <span className="klconn-review-section-title">声明命令：</span>
                    <code className="klconn-code">{importPreview.sidecarCommand}</code>
                    {importPreview.sidecarInstallPackage && importPreview.sidecarInstallManager && (
                      <>
                        <span className="klconn-review-section-title">· 支持一键安装：</span>
                        <code className="klconn-code">
                          {importPreview.sidecarInstallManager} · {importPreview.sidecarInstallPackage}
                        </code>
                      </>
                    )}
                  </div>
                </div>
              )}

              <div className="klconn-review-footnote">
                扩展以独立子进程沙箱运行，持久化数据隔离托管在 <code>connector-extensions-data/{importPreview.slug}</code>，凭据仅加密写入系统钥匙串。
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Uninstall Extension Confirmation Modal */}
      <Modal
        open={Boolean(confirmUninstallExt)}
        className="agent-form-modal klconn-uninstall-modal"
        title={confirmUninstallExt ? `卸载「${confirmUninstallExt.name}」` : "卸载连接器扩展"}
        onCancel={() => setConfirmUninstallExt(null)}
        actions={confirmUninstallExt ? (
          <div className="klconn-modal-actions">
            <Button variant="text" onClick={() => setConfirmUninstallExt(null)}>
              取消
            </Button>
            <Button
              variant="filled"
              data-destructive="true"
              onClick={() => { void handleConfirmUninstallExtension(); }}
            >
              确认卸载
            </Button>
          </div>
        ) : undefined}
      >
        {confirmUninstallExt && (
          <div className="klconn-review-body">
            <p className="klconn-review-desc">
              卸载后会立即停止「{confirmUninstallExt.name}」（<code>{confirmUninstallExt.platform}</code>）正在运行的扩展子进程与托管 Sidecar。
            </p>
            <label className="klconn-delete-checkbox">
              <input
                type="checkbox"
                checked={uninstallPurgeData}
                onChange={(e) => setUninstallPurgeData(e.target.checked)}
              />
              <span>同时删除扩展私有数据目录（<code>connector-extensions-data/{confirmUninstallExt.slug}</code>）中的本地缓存</span>
            </label>
          </div>
        )}
      </Modal>

      {/* Delete confirmation modal */}
      <Modal
        open={Boolean(confirmDeleteTarget)}
        title="确认删除外部连接"
        onCancel={() => setConfirmDeleteTarget(null)}
      >
        {confirmDeleteTarget && (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <p className="pp-set-desc" style={{ margin: 0, lineHeight: 1.6 }}>
              确定彻底删除「<strong>{confirmDeleteTarget.endpoint.label}</strong>」及其钥匙串中的密钥吗？
            </p>
            {(confirmDeleteTarget.bindings.length > 0 || confirmDeleteTarget.isRemoteApprovalTarget || (confirmDeleteTarget.githubWatcherCount ?? 0) > 0) && (
              <div className="pp-conn-warn-banner">
                该连接当前正在被使用：
                {confirmDeleteTarget.bindings.length > 0 && ` 绑定伙伴（${confirmDeleteTarget.bindings.map((b) => b.agentName).join("、")}）`}
                {confirmDeleteTarget.isRemoteApprovalTarget && " · 手机远程拍板渠道"}
                {(confirmDeleteTarget.githubWatcherCount ?? 0) > 0 && ` · ${confirmDeleteTarget.githubWatcherCount} 条 GitHub 仓库监听（将被自动暂停）`}
              </div>
            )}
            <div className="pp-org-modal-footer">
              <Button variant="text" size="small" onClick={() => setConfirmDeleteTarget(null)}>
                取消
              </Button>
              <Button variant="filled" size="small" onClick={() => { void handleConfirmDelete(); }}>
                确认删除
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}
