import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button, CapsuleSelect, Modal, Switch } from "../../packages/ui/index.js";
import type {
  ConnectorEndpointStatus,
  ConnectorGroupPolicy,
  ConnectorGroupReplyMode,
  ConnectorMode,
  ConnectorOutboundPolicy,
  ConnectorPlatform,
  ConnectorPlatformMeta,
  ConnectorScopePolicy,
  ConnectorSourceKind,
  ConnectorTrustScope,
  ConnectorVerifyResult,
  PartnerConnectorRecord,
  PartnerConnectorUpsertInput,
  PlatformEndpointSummary,
} from "../../packages/agent/protocol.ts";
import { isImChatPlatform } from "../../packages/agent/connectors/types.ts";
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
} from "../settings/runtime-install-manager";
import { formatExternalChannelBadge } from "../shared/external-message-origin";
import { encodeQrDataUrl } from "../shared/qr-svg";
import { AgentMarkdown } from "./AgentMarkdown";
import dingtalkLogoUrl from "./assets/connectors/dingtalk.png";
import feishuLogoUrl from "./assets/connectors/feishu.svg";
import githubLogoUrl from "./assets/connectors/github.svg";
import redditLogoUrl from "./assets/connectors/reddit.svg";
import wechatLogoUrl from "./assets/connectors/wechat.svg";
import wecomLogoUrl from "./assets/connectors/wecom.svg";

interface PartnerChannelThreadItem {
  channelId: string;
  title: string;
  platform: "desktop" | ConnectorPlatform;
  sourceKind: string;
  trustScope: string;
  endpointId?: string;
  externalChatId?: string;
  turnCount: number;
  lastActivityAt: number;
}

interface DigestPreview {
  title: string;
  markdown: string;
  eventCount: number;
}

interface ConnectorFormState {
  bindingId?: string;
  endpointId?: string;
  platform: ConnectorPlatform;
  label: string;
  enabled: boolean;
  // Feishu
  appId: string;
  appSecret: string;
  feishuDomain: string;
  // DingTalk
  clientId: string;
  clientSecret: string;
  robotCode: string;
  // Personal WeChat (iLink)
  wechatBotToken: string;
  wechatBotId: string;
  wechatDomain: string;
  // WeCom (Smart Bot WebSocket)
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
  pollIntervalSec: number;
  // Webhook
  webhookUrl: string;
  webhookSecret: string;
  webhookFormat: "generic" | "slack" | "discord" | "wecom";
  webhookPollUrl: string;
  // Policies
  ownerCanonicalIds: string;
  modes: ConnectorMode[];
  allowDm: boolean;
  dmPolicy: "owner_only" | "allowlist" | "open";
  groupReplyChoice: ConnectorGroupReplyMode | "disabled";
  groupScope: "all" | "allowlist";
  typingReaction: boolean;
  allowChatIds: string;
  outboundPolicy: ConnectorOutboundPolicy;
  allowInternalCollab: boolean;
  allowInGroupRelay: boolean;
  maxGroupRelayHops: number;
  triageEnabled: boolean;
  notifyOnUrgency: "P0" | "P1";
  urgentKeywords: string;
  syncApprovalsToOwnerDm: boolean;
  hasExistingSecret: boolean;
  extConfig: Record<string, unknown>;
  extSecrets: Record<string, string>;
}

interface ConnectorPlatformCatalogItem {
  platform: ConnectorPlatform;
  name: string;
  category: string;
  tagline: string;
  capabilities: readonly string[];
}

const PLATFORM_CATALOG: readonly ConnectorPlatformCatalogItem[] = [
  {
    platform: "wechat",
    name: "微信（个人号）",
    category: "即时通讯",
    tagline: "微信官方 iLink 协议，手机微信扫码登录即用，免公网接入 1 对 1 私聊对话与输入状态提示",
    capabilities: ["扫码即用", "1 对 1 私聊", "免公网部署"],
  },
  {
    platform: "wecom",
    name: "企业微信",
    category: "办公协作",
    tagline: "企业微信智能机器人 WebSocket 长连接，填写 Bot ID 与 Secret 免公网接入私聊与群聊",
    capabilities: ["WebSocket 长连接", "私聊 / 群聊", "流式思考反馈"],
  },
  {
    platform: "feishu",
    name: "飞书 / Lark",
    category: "办公协作",
    tagline: "长连接免公网接入私聊与群聊，支持 @ 触发、旁听汇总与多伙伴同群接力",
    capabilities: ["私聊 / 群聊", "观察汇总", "同群接力"],
  },
  {
    platform: "dingtalk",
    name: "钉钉",
    category: "办公协作",
    tagline: "Stream 模式直连企业群与单聊机器人，支持消息分诊与审批外发",
    capabilities: ["Stream 长连接", "观察汇总", "审批外发"],
  },
  {
    platform: "reddit",
    name: "Reddit",
    category: "社区信息流",
    tagline: "支持免凭证 RSS 监听子版块与关键词动态，或通过 OAuth 授权交互",
    capabilities: ["子版块监听", "关键词筛选", "RSS / OAuth"],
  },
  {
    platform: "webhook",
    name: "通用 Webhook",
    category: "开放集成",
    tagline: "推送定时汇报与监听结果到 Slack、Discord、企业微信、n8n 或任意 HTTP 服务，支持 HMAC-SHA256 签名",
    capabilities: ["Slack / Discord / 企微", "HMAC 签名", "定时/监听直推"],
  },
];

const WEBHOOK_LOGO_DATA_URL = `data:image/svg+xml;utf8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><rect width="24" height="24" rx="6" fill="#4F46E5"/><path d="M12 6a2.3 2.3 0 1 0 0 4.6A2.3 2.3 0 0 0 12 6Zm0 4.6v2.1m0 0-3.4 3.6m3.4-3.6 3.4 3.6M7.2 15.8a1.9 1.9 0 1 0 2.6.6m7-0.6a1.9 1.9 0 1 1-2.6.6" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
)}`;

const PLATFORM_LOGOS: Record<ConnectorPlatform, string> = {
  feishu: feishuLogoUrl,
  dingtalk: dingtalkLogoUrl,
  wechat: wechatLogoUrl,
  wecom: wecomLogoUrl,
  slack: `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#4A154B"/><text x="12" y="16" text-anchor="middle" fill="#fff" font-size="12" font-weight="700">S</text></svg>')}`,
  telegram: `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#229ED9"/><text x="12" y="16" text-anchor="middle" fill="#fff" font-size="12" font-weight="700">T</text></svg>')}`,
  email: `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#2563EB"/><text x="12" y="16" text-anchor="middle" fill="#fff" font-size="12" font-weight="700">@</text></svg>')}`,
  caldav: `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#059669"/><text x="12" y="16" text-anchor="middle" fill="#fff" font-size="12" font-weight="700">C</text></svg>')}`,
  notion: `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#111827"/><text x="12" y="16" text-anchor="middle" fill="#fff" font-size="12" font-weight="700">N</text></svg>')}`,
  linear: `data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#5E6AD2"/><text x="12" y="16" text-anchor="middle" fill="#fff" font-size="12" font-weight="700">L</text></svg>')}`,
  github: githubLogoUrl,
  reddit: redditLogoUrl,
  webhook: WEBHOOK_LOGO_DATA_URL,
};

const REDDIT_QUICK_SUBS = ["LocalLLaMA", "MachineLearning", "ClaudeAI", "programming"] as const;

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
  | { status: "success"; record: PartnerConnectorRecord; ownerOpenId?: string; domain?: string }
  | { status: "denied" | "expired" | "failed"; error: string };

type QrUiState =
  | { phase: "idle" }
  | { phase: "loading" }
  | { phase: "waiting"; sessionId: string; verificationUri: string; qrDataUrl: string; userCode?: string; scanned?: boolean }
  | { phase: "success" }
  | { phase: "error"; message: string };

const PLATFORM_LABELS: Record<ConnectorPlatform, string> = {
  feishu: "飞书 / Lark",
  dingtalk: "钉钉",
  wechat: "微信（个人号）",
  wecom: "企业微信",
  slack: "Slack",
  telegram: "Telegram",
  email: "通用邮箱 (IMAP/SMTP)",
  caldav: "CalDAV 日历",
  notion: "Notion",
  linear: "Linear",
  github: "GitHub",
  reddit: "Reddit",
  webhook: "通用 Webhook",
};

const PLATFORM_SHORT: Record<"desktop" | ConnectorPlatform, string> = {
  desktop: "本机",
  feishu: "飞书",
  dingtalk: "钉钉",
  wechat: "微信",
  wecom: "企业微信",
  slack: "Slack",
  telegram: "Telegram",
  email: "邮箱",
  caldav: "CalDAV",
  notion: "Notion",
  linear: "Linear",
  github: "GitHub",
  reddit: "Reddit",
  webhook: "Webhook",
};

const STATUS_META: Record<ConnectorEndpointStatus, { label: string; state: "ready" | "busy" | "warn" | "offline" }> = {
  connected: { label: "已连接", state: "ready" },
  connecting: { label: "连接中", state: "busy" },
  reconnecting: { label: "重连中", state: "warn" },
  error: { label: "连接异常", state: "warn" },
  idle: { label: "待启动", state: "offline" },
  disabled: { label: "已停用", state: "offline" },
};

const MODE_LABELS: Record<ConnectorMode, string> = {
  interactive: "实时交互",
  observe_and_digest: "观察汇总",
  draft_and_approve: "草稿待批",
  tool_only: "仅工具",
};

const GROUP_REPLY_CHOICE_LABELS: Record<ConnectorGroupReplyMode | "disabled", string> = {
  mention_only: "仅被 @ 时回复",
  smart_judge: "智能判断是否回复",
  disabled: "禁用群聊",
};

const GROUP_REPLY_CHOICE_HINTS: Record<ConnectorGroupReplyMode | "disabled", string> = {
  mention_only: "入群消息默认全量接入上下文，仅被 @ 时触发回复",
  smart_judge: "入群消息全量接入，被 @ 必回，其余消息每次先智能判断是否需要回复",
  disabled: "不接收也不回复任何群聊消息",
};

const GROUP_SCOPE_LABELS: Record<"all" | "allowlist", string> = {
  all: "全部已加入的群",
  allowlist: "仅白名单群",
};

function resolveUiGroupReplyMode(scope: Pick<ConnectorScopePolicy, "groupPolicy" | "groupReplyMode">): ConnectorGroupReplyMode {
  if (scope.groupReplyMode === "smart_judge" || scope.groupReplyMode === "mention_only") {
    return scope.groupReplyMode;
  }
  return scope.groupPolicy === "all_messages" ? "smart_judge" : "mention_only";
}

const DM_POLICY_LABELS: Record<"owner_only" | "allowlist" | "open", string> = {
  owner_only: "仅本人私聊",
  open: "允许所有私聊",
  allowlist: "仅白名单私聊",
};

const OUTBOUND_POLICY_LABELS: Record<ConnectorOutboundPolicy, string> = {
  require_approval: "对外发送需审批（本人单聊直发）",
  auto_in_allowlist: "允许自动发送（免审批）",
  read_only: "仅观察只读（禁止外发）",
};

const CONFIGURABLE_MODES: readonly ConnectorMode[] = ["interactive", "observe_and_digest"];

function normalizeConnectorModes(modes: readonly ConnectorMode[]): ConnectorMode[] {
  const normalized = [...new Set(
    modes.map((m) => (m === "draft_and_approve" ? "interactive" : m)),
  )] as ConnectorMode[];
  return normalized.length ? normalized : ["interactive"];
}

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

function createEmptyForm(
  platform: ConnectorPlatform,
  agentName: string,
  meta?: ConnectorPlatformMeta,
): ConnectorFormState {
  const isExt = isExternalPlatformId(platform);
  const extDefaults = meta?.defaultPolicies;
  const defaultLabel = isExt
    ? `${agentName} · ${meta?.name || platform.slice(4)}`
    : platform === "feishu"
      ? `${agentName} · 飞书机器人`
      : platform === "dingtalk"
        ? `${agentName} · 钉钉机器人`
        : platform === "wechat"
          ? `${agentName} · 微信机器人`
          : platform === "wecom"
            ? `${agentName} · 企业微信机器人`
            : platform === "webhook"
              ? `${agentName} · Webhook 推送`
              : `${agentName} · Reddit 监听`;
  return {
    platform,
    label: defaultLabel,
    enabled: true,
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
    pollIntervalSec: 120,
    webhookUrl: "",
    webhookSecret: "",
    webhookFormat: "generic",
    webhookPollUrl: "",
    ownerCanonicalIds: "",
    modes: isExt
      ? (extDefaults?.modes ?? (meta?.role === "feed" ? ["observe_and_digest"] : ["interactive", "observe_and_digest"]))
      : (platform === "reddit" || platform === "webhook" ? ["observe_and_digest"] : ["interactive", "observe_and_digest"]),
    allowDm: isExt ? (extDefaults?.allowDm ?? true) : true,
    dmPolicy: isExt ? (extDefaults?.dmPolicy ?? "owner_only") : (platform === "wechat" ? "owner_only" : "open"),
    groupReplyChoice: isExt
      ? (extDefaults?.groupPolicy === "disabled" ? "disabled" : (extDefaults?.groupReplyMode ?? (meta?.supportsGroups ? "mention_only" : "disabled")))
      : (platform === "wechat" ? "disabled" : "mention_only"),
    groupScope: isExt && extDefaults?.groupPolicy === "allowlist" ? "allowlist" : "all",
    typingReaction: true,
    allowChatIds: "",
    outboundPolicy: isExt
      ? (extDefaults?.outboundPolicy ?? "require_approval")
      : (platform === "webhook" ? "auto_in_allowlist" : "require_approval"),
    allowInternalCollab: true,
    allowInGroupRelay: isExt ? Boolean(meta?.supportsGroups) : platform !== "wechat",
    maxGroupRelayHops: 2,
    triageEnabled: true,
    notifyOnUrgency: "P0",
    urgentKeywords: "",
    syncApprovalsToOwnerDm: true,
    hasExistingSecret: false,
    extConfig: isExt ? loadExternalConnectorDraft(platform, meta) : {},
    extSecrets: {},
  };
}

function formFromRecord(record: PartnerConnectorRecord, meta?: ConnectorPlatformMeta): ConnectorFormState {
  const { binding, endpoint } = record;
  const isExt = isExternalPlatformId(endpoint.platform);
  const extDefaults = isExt ? buildDefaultExternalConfig(meta?.configFields) : {};
  return {
    bindingId: binding.id,
    endpointId: endpoint.id,
    platform: endpoint.platform,
    label: endpoint.label,
    enabled: binding.enabled,
    appId: endpoint.platform === "feishu" ? (endpoint.externalAppId ?? "") : "",
    appSecret: "",
    feishuDomain: endpoint.platform === "feishu" ? (endpoint.config.domain || "https://open.feishu.cn") : "https://open.feishu.cn",
    clientId: endpoint.platform === "dingtalk" ? (endpoint.externalAppId ?? "") : "",
    clientSecret: "",
    robotCode: endpoint.config.robotCode ?? "",
    wechatBotToken: "",
    wechatBotId: endpoint.platform === "wechat" ? (endpoint.externalAppId ?? "") : "",
    wechatDomain: endpoint.platform === "wechat" ? (endpoint.config.domain || "https://ilinkai.weixin.qq.com") : "https://ilinkai.weixin.qq.com",
    wecomBotId: endpoint.platform === "wecom" ? (endpoint.externalAppId ?? "") : "",
    wecomBotSecret: "",
    wecomWsUrl: endpoint.platform === "wecom" ? (endpoint.config.domain || "wss://openws.work.weixin.qq.com") : "wss://openws.work.weixin.qq.com",
    redditMode: endpoint.identityKind === "user_oauth" && !endpoint.config.useRssFallback ? "oauth" : "rss",
    redditClientId: endpoint.platform === "reddit" ? (endpoint.externalAppId ?? "") : "",
    redditClientSecret: "",
    redditRefreshToken: "",
    subreddits: (endpoint.config.subreddits ?? binding.scope.subreddits ?? []).join(", "),
    keywords: (binding.scope.keywords ?? endpoint.config.keywords ?? []).join(", "),
    pollIntervalSec: binding.scope.pollIntervalSec ?? endpoint.config.pollIntervalSec ?? 120,
    webhookUrl: endpoint.config.webhookUrl ?? "",
    webhookSecret: "",
    webhookFormat: endpoint.config.webhookFormat ?? "generic",
    webhookPollUrl: endpoint.config.pollUrl ?? "",
    ownerCanonicalIds: (binding.scope.ownerCanonicalIds ?? endpoint.config.ownerCanonicalIds ?? []).join(", "),
    modes: normalizeConnectorModes(binding.modes),
    allowDm: binding.scope.allowDm,
    dmPolicy: binding.scope.dmPolicy,
    groupReplyChoice: binding.scope.groupPolicy === "disabled"
      ? "disabled"
      : resolveUiGroupReplyMode(binding.scope),
    groupScope: binding.scope.groupPolicy === "allowlist" ? "allowlist" : "all",
    typingReaction: binding.scope.typingReaction ?? true,
    allowChatIds: (binding.scope.allowChatIds ?? []).join(", "),
    outboundPolicy: binding.outboundPolicy,
    allowInternalCollab: binding.relayPolicy.allowInternalCollab,
    allowInGroupRelay: binding.relayPolicy.allowInGroupRelay,
    maxGroupRelayHops: binding.relayPolicy.maxGroupRelayHops,
    triageEnabled: binding.triagePolicy.enabled,
    notifyOnUrgency: binding.triagePolicy.notifyOnUrgency,
    urgentKeywords: (binding.triagePolicy.urgentKeywords ?? []).join(", "),
    syncApprovalsToOwnerDm: binding.triagePolicy.syncApprovalsToOwnerDm ?? true,
    hasExistingSecret: Boolean(endpoint.hasSecret),
    extConfig: isExt ? { ...extDefaults, ...(endpoint.config ?? {}) } : {},
    extSecrets: {},
  };
}

export function PartnerConnectorsSection({
  agentId,
  agentName,
  onOpenChannel,
  onCountChange,
  onOpenRemoteApprovalSettings,
  onOpenGlobalConnections,
}: {
  agentId?: string;
  agentName: string;
  onOpenChannel?: (channelId: string) => void;
  onCountChange?: (count: number) => void;
  onOpenRemoteApprovalSettings?: () => void;
  onOpenGlobalConnections?: () => void;
}) {
  const [records, setRecords] = useState<PartnerConnectorRecord[]>([]);
  const [allEndpoints, setAllEndpoints] = useState<PlatformEndpointSummary[]>([]);
  const [platformCatalogMeta, setPlatformCatalogMeta] = useState<ConnectorPlatformMeta[]>([]);
  const [threads, setThreads] = useState<PartnerChannelThreadItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState<ConnectorFormState>(() => createEmptyForm("feishu", agentName || "伙伴"));
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectorVerifyResult | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [digestModal, setDigestModal] = useState<DigestPreview | null>(null);
  const [busyBindingId, setBusyBindingId] = useState<string | null>(null);
  const [syncingChats, setSyncingChats] = useState(false);
  const [setupMode, setSetupMode] = useState<"existing" | "qr" | "manual">("qr");
  const [editTab, setEditTab] = useState<"settings" | "sessions">("settings");
  const [feishuRegion, setFeishuRegion] = useState<"feishu" | "lark">("feishu");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [qrState, setQrState] = useState<QrUiState>({ phase: "idle" });
  const [qrNonce, setQrNonce] = useState(0);
  const [skipSidecarInstall, setSkipSidecarInstall] = useState(false);
  const installSnapshot = useSyncExternalStore(
    runtimeInstallManager.subscribe,
    runtimeInstallManager.getSnapshot,
    runtimeInstallManager.getSnapshot,
  );
  const installCompletionSeqRef = useRef(installSnapshot.completionSeq);

  const catalogByPlatform = useMemo(() => {
    const map = new Map<string, ConnectorPlatformMeta>();
    for (const item of platformCatalogMeta) {
      map.set(item.platform, item);
    }
    return map;
  }, [platformCatalogMeta]);

  const effectiveCatalog = useMemo<readonly ConnectorPlatformCatalogItem[]>(() => {
    const extItems: ConnectorPlatformCatalogItem[] = platformCatalogMeta
      .filter((m) => !m.isBuiltin && (m.role === "im_chat" || m.role === "feed"))
      .map((m) => ({
        platform: m.platform,
        name: m.name,
        category: m.category || "连接器插件",
        tagline: m.tagline,
        capabilities: m.capabilities,
      }));
    return [...PLATFORM_CATALOG, ...extItems];
  }, [platformCatalogMeta]);

  const getLogo = useCallback((platform: ConnectorPlatform) =>
    resolvePlatformLogoSrc(platform, catalogByPlatform, PLATFORM_LOGOS), [catalogByPlatform]);

  const getLabel = useCallback((platform: ConnectorPlatform) =>
    resolvePlatformDisplayLabel(platform, catalogByPlatform, PLATFORM_LABELS), [catalogByPlatform]);

  const getShort = useCallback((platform: "desktop" | ConnectorPlatform) => {
    if (platform === "desktop") return "本机";
    return resolvePlatformShortLabel(platform, catalogByPlatform, PLATFORM_SHORT);
  }, [catalogByPlatform]);

  const renderDynamicPlatformIcon = useCallback((platform: ConnectorPlatform) => (
    <img
      className="pp-conn-brand-img"
      src={getLogo(platform)}
      alt=""
      draggable={false}
    />
  ), [getLogo]);

  const loadData = useCallback(async () => {
    if (!agentId) {
      setRecords([]);
      setThreads([]);
      const [eps, catalog] = await Promise.all([
        workspaceRpc<PlatformEndpointSummary[]>("endpoints_list").catch(() => []),
        workspaceRpc<ConnectorPlatformMeta[]>("connector_platforms_list").catch(() => []),
      ]);
      setAllEndpoints(Array.isArray(eps) ? eps : []);
      setPlatformCatalogMeta(Array.isArray(catalog) ? catalog : []);
      return;
    }
    setLoading(true);
    try {
      const [list, chanList, eps, catalog] = await Promise.all([
        workspaceRpc<PartnerConnectorRecord[]>("connectors_list", { agentId }).catch(() => []),
        workspaceRpc<PartnerChannelThreadItem[]>("connector_channels_list", { agentId }).catch(() => []),
        workspaceRpc<PlatformEndpointSummary[]>("endpoints_list").catch(() => []),
        workspaceRpc<ConnectorPlatformMeta[]>("connector_platforms_list").catch(() => []),
      ]);
      const nextRecords = Array.isArray(list) ? list : [];
      setRecords(nextRecords);
      onCountChange?.(nextRecords.length);
      setThreads(Array.isArray(chanList) ? chanList.filter((c) => c.platform !== "desktop") : []);
      setAllEndpoints(Array.isArray(eps) ? eps : []);
      setPlatformCatalogMeta(Array.isArray(catalog) ? catalog : []);
    } finally {
      setLoading(false);
    }
  }, [agentId, onCountChange]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    if (installSnapshot.completionSeq === installCompletionSeqRef.current) return;
    installCompletionSeqRef.current = installSnapshot.completionSeq;
    if (installSnapshot.lastCompletedJob?.providerId?.startsWith("plugin-sidecar:")) {
      void loadData();
    }
  }, [installSnapshot.completionSeq, installSnapshot.lastCompletedJob?.providerId, loadData]);

  // Automatic QR device-authorization flow for built-in & extension QR platforms
  const isQrPlatform = useCallback((platform: ConnectorPlatform) =>
    platform === "feishu" || platform === "dingtalk" || platform === "wechat"
    || Boolean(catalogByPlatform.get(platform)?.supportsQrOnboarding), [catalogByPlatform]);

  const qrLatestExtRef = useRef({ extConfig: form.extConfig, extSecrets: form.extSecrets });
  qrLatestExtRef.current = { extConfig: form.extConfig, extSecrets: form.extSecrets };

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

  const modalBackdropDownRef = useRef(false);
  const handleCloseConnectorModal = useCallback(() => {
    if (activeSidecarTarget && isSidecarRunning(installSnapshot, activeSidecarTarget.slug)) {
      runtimeInstallManager.minimizeToBackground();
    }
    setModalOpen(false);
  }, [activeSidecarTarget, installSnapshot]);

  const isQrFlowActive = modalOpen
    && !form.bindingId
    && Boolean(agentId)
    && isQrPlatform(form.platform)
    && setupMode === "qr";
  const shouldAutoFetchQr = isQrFlowActive && (!needsSidecarInstall || skipSidecarInstall);

  const handleModalSidecarInstalled = useCallback(async (extMeta: ConnectorPlatformMeta) => {
    const toggleKey = resolveSidecarToggleKey(extMeta);
    if (toggleKey) {
      setForm((prev) => {
        const nextExtConfig = { ...prev.extConfig, [toggleKey]: true };
        qrLatestExtRef.current = { ...qrLatestExtRef.current, extConfig: nextExtConfig };
        saveExternalConnectorDraft(extMeta.platform, nextExtConfig, extMeta);
        return { ...prev, extConfig: nextExtConfig };
      });
    }
    setSkipSidecarInstall(false);
    await loadData();
    setQrNonce((n) => n + 1);
  }, [loadData]);

  useEffect(() => {
    if (!shouldAutoFetchQr || !agentId) {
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
        const snapshot = qrLatestExtRef.current;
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
                agentId,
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
                await loadData();
                if (!cancelled) {
                  timerId = window.setTimeout(() => {
                    if (!cancelled) setModalOpen(false);
                  }, 1050);
                }
                return;
              }
              setQrState({ phase: "error", message: polled.error });
            } catch (err) {
              activeSessionId = null;
              if (!cancelled) {
                setQrState({ phase: "error", message: errorText(err) });
              }
            }
          }, delayMs);
        };
        schedulePoll(platform === "wechat" ? 500 : Math.max(2, begun.intervalSeconds) * 1000);
      } catch (err) {
        if (!cancelled) {
          setQrState({ phase: "error", message: errorText(err) });
        }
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
  }, [agentId, catalogByPlatform, feishuRegion, form.platform, loadData, qrNonce, shouldAutoFetchQr]);

  const openCreateModal = (platform: ConnectorPlatform) => {
    const meta = catalogByPlatform.get(platform);
    setForm(createEmptyForm(platform, agentName || "伙伴", meta));
    const boundEndpointIds = new Set(records.map((r) => r.endpoint.id));
    const reusable = allEndpoints.filter(
      (item) => item.endpoint.platform === platform && !boundEndpointIds.has(item.endpoint.id),
    );
    setSetupMode(reusable.length > 0 ? "existing" : (isQrPlatform(platform) ? "qr" : "manual"));
    setSkipSidecarInstall(false);
    setEditTab("settings");
    setFeishuRegion("feishu");
    setAdvancedOpen(false);
    setQrNonce((n) => n + 1);
    setTestResult(null);
    setModalError(null);
    setModalOpen(true);
  };

  const handleBindExistingEndpoint = async (item: PlatformEndpointSummary, transferFromOtherAgent: boolean) => {
    if (!agentId) return;
    setSaving(true);
    setModalError(null);
    try {
      const ep = item.endpoint;
      const meta = catalogByPlatform.get(ep.platform);
      const extDefaults = meta?.defaultPolicies;
      const isExt = isExternalPlatformId(ep.platform);
      await workspaceRpc("connector_upsert", {
        agentId,
        endpointId: ep.id,
        platform: ep.platform,
        label: ep.label,
        enabled: true,
        ...(transferFromOtherAgent ? { transferFromOtherAgent: true } : {}),
        modes: isExt
          ? (extDefaults?.modes ?? (meta?.role === "feed" ? ["observe_and_digest"] : ["interactive", "observe_and_digest"]))
          : (ep.platform === "reddit" || ep.platform === "webhook"
            ? ["observe_and_digest"]
            : ["interactive", "observe_and_digest"]),
        scope: {
          allowDm: isExt ? (extDefaults?.allowDm ?? true) : true,
          dmPolicy: isExt ? (extDefaults?.dmPolicy ?? "owner_only") : (ep.platform === "wechat" ? "owner_only" : "open"),
          groupPolicy: isExt ? (extDefaults?.groupPolicy ?? "disabled") : (ep.platform === "wechat" ? "disabled" : "mention_only"),
        },
        outboundPolicy: isExt
          ? (extDefaults?.outboundPolicy ?? "require_approval")
          : (ep.platform === "webhook" || ep.platform === "feishu" || ep.platform === "wechat"
            ? "auto_in_allowlist"
            : "require_approval"),
      });
      setModalOpen(false);
      await loadData();
    } catch (err) {
      setModalError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const openEditModal = (record: PartnerConnectorRecord, initialTab: "settings" | "sessions" = "settings") => {
    const meta = catalogByPlatform.get(record.endpoint.platform);
    setForm(formFromRecord(record, meta));
    setSetupMode("manual");
    setEditTab(initialTab);
    setAdvancedOpen(false);
    setTestResult(null);
    setModalError(null);
    setModalOpen(true);
  };

  const handleOpenExternalUrl = (url: string) => {
    void invoke("agent_open_link", { url }).catch(() => {});
  };

  const toggleQuickSubreddit = (sub: string) => {
    setForm((prev) => {
      const current = splitCsv(prev.subreddits);
      const exists = current.some((item) => item.toLowerCase() === sub.toLowerCase());
      const next = exists
        ? current.filter((item) => item.toLowerCase() !== sub.toLowerCase())
        : [...current, sub];
      return { ...prev, subreddits: next.join(", ") };
    });
  };

  const toggleMode = (mode: ConnectorMode) => {
    setForm((prev) => {
      const exists = prev.modes.includes(mode);
      const next = exists ? prev.modes.filter((m) => m !== mode) : [...prev.modes, mode];
      return { ...prev, modes: next.length ? next : ["interactive"] };
    });
  };

  const buildPayload = (): PartnerConnectorUpsertInput => {
    const ownerIds = splitCsv(form.ownerCanonicalIds);
    const subreddits = splitCsv(form.subreddits);
    const keywords = splitCsv(form.keywords);
    const allowChatIds = splitCsv(form.allowChatIds);
    const urgentKeywords = splitCsv(form.urgentKeywords);

    const secrets: PartnerConnectorUpsertInput["secrets"] = {};
    if (form.platform === "feishu") {
      if (form.appId.trim()) secrets.appId = form.appId.trim();
      if (form.appSecret.trim()) secrets.appSecret = form.appSecret.trim();
    } else if (form.platform === "dingtalk") {
      if (form.clientId.trim()) secrets.clientId = form.clientId.trim();
      if (form.clientSecret.trim()) secrets.clientSecret = form.clientSecret.trim();
      if (form.robotCode.trim()) secrets.robotCode = form.robotCode.trim();
    } else if (form.platform === "wechat") {
      if (form.wechatBotToken.trim()) secrets.botToken = form.wechatBotToken.trim();
    } else if (form.platform === "wecom") {
      if (form.wecomBotId.trim()) secrets.botId = form.wecomBotId.trim();
      if (form.wecomBotSecret.trim()) secrets.botSecret = form.wecomBotSecret.trim();
    } else if (form.platform === "reddit" && form.redditMode === "oauth") {
      if (form.redditClientId.trim()) secrets.redditClientId = form.redditClientId.trim();
      if (form.redditClientSecret.trim()) secrets.redditClientSecret = form.redditClientSecret.trim();
      if (form.redditRefreshToken.trim()) secrets.redditRefreshToken = form.redditRefreshToken.trim();
    } else if (form.platform === "webhook") {
      if (form.webhookUrl.trim()) secrets.webhookUrl = form.webhookUrl.trim();
      if (form.webhookSecret.trim()) secrets.webhookSecret = form.webhookSecret.trim();
    } else if (isExternalPlatformId(form.platform)) {
      Object.assign(secrets, serializeExternalSecretsPayload(form.extSecrets));
    }

    const extMeta = isExternalPlatformId(form.platform) ? catalogByPlatform.get(form.platform) : undefined;
    const extConfigPayload = isExternalPlatformId(form.platform)
      ? serializeExternalConfigPayload(form.extConfig, extMeta?.configFields)
      : {};

    const externalAppId = form.platform === "feishu"
      ? form.appId.trim()
      : form.platform === "dingtalk"
        ? form.clientId.trim()
        : form.platform === "wechat"
          ? form.wechatBotId.trim()
          : form.platform === "wecom"
            ? form.wecomBotId.trim()
            : form.platform === "reddit" && form.redditMode === "oauth"
              ? form.redditClientId.trim()
              : undefined;

    return {
      ...(form.bindingId ? { bindingId: form.bindingId } : {}),
      ...(form.endpointId ? { endpointId: form.endpointId } : {}),
      agentId: agentId ?? "",
      platform: form.platform,
      identityKind: form.platform === "reddit"
        ? (form.redditMode === "oauth" ? "user_oauth" : "feed_public")
        : "bot",
      label: form.label.trim() || `${agentName} · ${getLabel(form.platform)}`,
      enabled: form.enabled,
      ...(externalAppId ? { externalAppId } : {}),
      config: {
        ...extConfigPayload,
        ...(form.platform === "feishu" && form.feishuDomain.trim() ? { domain: form.feishuDomain.trim() } : {}),
        ...(form.platform === "dingtalk" && form.robotCode.trim() ? { robotCode: form.robotCode.trim() } : {}),
        ...(form.platform === "wechat" && form.wechatDomain.trim() ? { domain: form.wechatDomain.trim() } : {}),
        ...(form.platform === "wecom" && form.wecomWsUrl.trim() ? { domain: form.wecomWsUrl.trim() } : {}),
        ...(form.platform === "reddit" ? {
          useRssFallback: form.redditMode === "rss",
          subreddits,
          keywords,
          pollIntervalSec: form.pollIntervalSec,
        } : {}),
        ...(form.platform === "webhook" ? {
          ...(form.webhookUrl.trim() ? { webhookUrl: form.webhookUrl.trim() } : {}),
          webhookFormat: form.webhookFormat,
          ...(form.webhookPollUrl.trim() ? { pollUrl: form.webhookPollUrl.trim() } : {}),
          pollIntervalSec: form.pollIntervalSec,
        } : {}),
        ...(ownerIds.length ? { ownerCanonicalIds: ownerIds } : {}),
      },
      ...(Object.keys(secrets).length ? { secrets } : {}),
      modes: form.modes,
      scope: {
        allowDm: form.allowDm,
        dmPolicy: form.dmPolicy,
        ownerCanonicalIds: ownerIds,
        groupPolicy: (form.groupReplyChoice === "disabled"
          ? "disabled"
          : form.groupScope === "allowlist"
            ? "allowlist"
            : form.groupReplyChoice === "smart_judge"
              ? "all_messages"
              : "mention_only") as ConnectorGroupPolicy,
        groupReplyMode: form.groupReplyChoice === "smart_judge" ? "smart_judge" : "mention_only",
        typingReaction: form.typingReaction,
        allowChatIds,
        subreddits,
        keywords,
        pollIntervalSec: form.pollIntervalSec,
      },
      outboundPolicy: form.outboundPolicy,
      relayPolicy: {
        allowInternalCollab: form.allowInternalCollab,
        allowInGroupRelay: form.allowInGroupRelay,
        maxGroupRelayHops: form.maxGroupRelayHops,
      },
      triagePolicy: {
        enabled: form.triageEnabled,
        notifyOnUrgency: form.notifyOnUrgency,
        urgentKeywords,
        syncApprovalsToOwnerDm: form.syncApprovalsToOwnerDm,
      },
    };
  };

  const handleTest = async () => {
    setTesting(true);
    setModalError(null);
    setTestResult(null);
    try {
      const payload = buildPayload();
      const res = await workspaceRpc<ConnectorVerifyResult>("connector_test", {
        ...(payload.bindingId ? { bindingId: payload.bindingId } : {}),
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
    if (!agentId) return;
    setSaving(true);
    setModalError(null);
    try {
      await workspaceRpc("connector_upsert", buildPayload() as unknown as Record<string, unknown>);
      setModalOpen(false);
      await loadData();
    } catch (err) {
      setModalError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (bindingId: string, enabled: boolean) => {
    setBusyBindingId(bindingId);
    try {
      await workspaceRpc("connector_toggle", { bindingId, enabled });
      await loadData();
    } finally {
      setBusyBindingId(null);
    }
  };

  const handleDelete = async (bindingId: string) => {
    setBusyBindingId(bindingId);
    try {
      await workspaceRpc("connector_delete", { bindingId });
      await loadData();
    } finally {
      setBusyBindingId(null);
    }
  };

  const handleSync = async (bindingId: string) => {
    setBusyBindingId(bindingId);
    try {
      await workspaceRpc("connector_sync_now", { bindingId });
      await loadData();
    } finally {
      setBusyBindingId(null);
    }
  };

  const handleSyncChats = useCallback(async (bindingId?: string) => {
    if (!agentId && !bindingId) return;
    setSyncingChats(true);
    try {
      await workspaceRpc("connector_sync_chats", bindingId ? { bindingId } : { agentId });
      await loadData();
    } catch {
      // Best-effort refresh
    } finally {
      setSyncingChats(false);
    }
  }, [agentId, loadData]);

  useEffect(() => {
    if (modalOpen && editTab === "sessions" && form.bindingId && form.platform === "feishu") {
      void handleSyncChats(form.bindingId);
    }
  }, [modalOpen, editTab, form.bindingId, form.platform, handleSyncChats]);

  const handleDigest = async () => {
    if (!agentId) return;
    const res = await workspaceRpc<DigestPreview>("connector_digest_now", { agentId, markDigested: true });
    setDigestModal(res);
    await loadData();
  };

  const totalUndigested = records.reduce((sum, item) => sum + item.undigestedCount, 0);
  const connectedCountByPlatform = useMemo(() => {
    const counts = new Map<ConnectorPlatform, number>();
    for (const rec of records) {
      counts.set(rec.endpoint.platform, (counts.get(rec.endpoint.platform) ?? 0) + 1);
    }
    return counts;
  }, [records]);
  const connectedPlatforms = useMemo(
    () => effectiveCatalog.filter((item) => (connectedCountByPlatform.get(item.platform) ?? 0) > 0),
    [connectedCountByPlatform, effectiveCatalog],
  );
  const unconnectedPlatforms = useMemo(
    () => effectiveCatalog.filter((item) => (connectedCountByPlatform.get(item.platform) ?? 0) === 0),
    [connectedCountByPlatform, effectiveCatalog],
  );
  const getThreadsForConnection = useCallback((endpointId: string | undefined, platform: ConnectorPlatform) => (
    threads.filter((th) => (th.endpointId && endpointId ? th.endpointId === endpointId : th.platform === platform))
  ), [threads]);
  const activeModalThreads = useMemo(
    () => (form.bindingId ? getThreadsForConnection(form.endpointId, form.platform) : []),
    [form.bindingId, form.endpointId, form.platform, getThreadsForConnection],
  );
  const showSessionsTab = Boolean(form.bindingId) && (form.platform !== "webhook" || activeModalThreads.length > 0);

  const softwareSharedBridges = useMemo(
    () => allEndpoints.filter((item) => item.endpoint.enabled && (item.endpoint.platform === "github" || item.endpoint.platform === "feishu")),
    [allEndpoints],
  );
  const boundEndpointIdSet = useMemo(() => new Set(records.map((r) => r.endpoint.id)), [records]);
  const reusableEndpointsForModal = useMemo(
    () => allEndpoints.filter(
      (item) => item.endpoint.platform === form.platform && !boundEndpointIdSet.has(item.endpoint.id),
    ),
    [allEndpoints, boundEndpointIdSet, form.platform],
  );
  const reusableCountByPlatform = useMemo(() => {
    const map = new Map<ConnectorPlatform, number>();
    for (const item of allEndpoints) {
      if (boundEndpointIdSet.has(item.endpoint.id)) continue;
      map.set(item.endpoint.platform, (map.get(item.endpoint.platform) ?? 0) + 1);
    }
    return map;
  }, [allEndpoints, boundEndpointIdSet]);

  const renderPlatformTile = (item: ConnectorPlatformCatalogItem, connectedCount = 0) => {
    const disabled = !agentId;
    const reusableCount = reusableCountByPlatform.get(item.platform) ?? 0;
    return (
      <button
        key={item.platform}
        type="button"
        className="pp-conn-tile"
        data-platform={item.platform}
        disabled={disabled}
        onClick={() => openCreateModal(item.platform)}
      >
        <div className="pp-conn-tile-top">
          <div className="pp-conn-tile-brand">
            <span className="pp-conn-brand-icon" data-platform={item.platform}>
              {renderDynamicPlatformIcon(item.platform)}
            </span>
            <div className="pp-conn-tile-titles">
              <span className="pp-conn-tile-name">{item.name}</span>
              <span className="pp-conn-tile-cat">{item.category}</span>
            </div>
          </div>
          <span className="pp-conn-tile-cta">
            {reusableCount > 0 ? `可选已有 (${reusableCount})` : connectedCount > 0 ? `+ 再添一个` : "接入"}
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
  };

  return (
    <div className="pp-conn-stack">
      {/* Software-level shared bridge bar */}
      <div className="pp-set-card">
        <div className="pp-set-row" style={{ alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <div className="pp-set-copy">
            <span className="pp-set-label">软件级公共桥接</span>
            <span className="pp-set-desc">
              {softwareSharedBridges.length > 0
                ? `已通过软件连接池自动共享：${softwareSharedBridges.map((s) => `${getShort(s.endpoint.platform)}（${s.endpoint.label}）`).join("、")}。GitHub 读写与飞书文档可直接按需使用，无需重复绑定。`
                : "所有外部账号与机器人均托管在软件层（支持同平台多实例）；在此绑定或解绑仅调整当前伙伴的聊天归属，不会删除底层连接与密钥。"}
            </span>
          </div>
          {onOpenGlobalConnections && (
            <Button variant="capsule" size="small" onClick={onOpenGlobalConnections}>
              管理全局连接
            </Button>
          )}
        </div>
      </div>

      {!agentId && (
        <div className="pp-set-card">
          <div className="pp-set-row">
            <div className="pp-set-copy">
              <span className="pp-set-label">先创建伙伴再接入外部平台</span>
              <span className="pp-set-desc">
                点击底部「创建伙伴」保存后，即可从下方平台列表中接入一个或多个外部渠道。密钥仅加密保存在系统钥匙串。
              </span>
            </div>
          </div>
        </div>
      )}

      {agentId && loading && records.length === 0 && (
        <div className="pp-set-card">
          <div className="pp-set-row">
            <span className="pp-set-desc">正在加载该伙伴的外部连接…</span>
          </div>
        </div>
      )}

      {/* Group 1: 已接入 */}
      {agentId && records.length > 0 && (
        <div className="pp-set-section">
          <div className="pp-set-section-head pp-set-section-head-bar">
            <div className="pp-set-section-title-group">
              <h3>已接入</h3>
              <span className="pp-set-count-tag">{records.length}</span>
            </div>
            <div className="pp-set-inline-actions">
              {totalUndigested > 0 && (
                <button
                  type="button"
                  className="pp-set-action-btn pp-set-head-btn"
                  onClick={() => { void handleDigest(); }}
                >
                  汇总动态 ({totalUndigested})
                </button>
              )}
              {unconnectedPlatforms.length > 0 && connectedPlatforms.map((item) => (
                <button
                  key={item.platform}
                  type="button"
                  className="pp-set-inline-btn"
                  onClick={() => openCreateModal(item.platform)}
                >
                  + 添加{getShort(item.platform)}
                </button>
              ))}
            </div>
          </div>

          <div className="pp-set-card pp-conn-live-card">
            {records.map((record) => {
              const st = STATUS_META[record.endpoint.status] ?? STATUS_META.idle;
              const busy = busyBindingId === record.binding.id;
              const liveState = record.binding.enabled ? st.state : "offline";
              const platformShort = getShort(record.endpoint.platform);
              const labelIncludesPlatform = record.endpoint.label.toLowerCase().includes(platformShort.toLowerCase());
              const isChatPlatform = record.endpoint.platform !== "reddit" && record.endpoint.platform !== "webhook";
              const connThreads = getThreadsForConnection(record.endpoint.id, record.endpoint.platform);
              return (
                <div key={record.binding.id} className="pp-conn-live-item">
                  <div className="pp-conn-live-top">
                    <div className="pp-conn-live-lead">
                      <span className="pp-conn-brand-icon pp-conn-brand-icon-live" data-platform={record.endpoint.platform}>
                        {renderDynamicPlatformIcon(record.endpoint.platform)}
                        <span className="pp-conn-status-dot" data-state={liveState} aria-hidden="true" />
                      </span>
                      <div className="pp-conn-live-identity">
                        <div className="pp-conn-live-head">
                          <span className="pp-set-label">{record.endpoint.label}</span>
                          {!labelIncludesPlatform && (
                            <span className="pp-skill-source">{platformShort}</span>
                          )}
                          {record.endpoint.externalActorName && (
                            <span className="pp-conn-handle">@{record.endpoint.externalActorName}</span>
                          )}
                        </div>
                        <div className="pp-conn-live-sub">
                          <span className="pp-conn-status-text" data-state={liveState}>
                            {record.binding.enabled ? st.label : "已停用"}
                          </span>
                          {connThreads.length > 0 && (
                            <>
                              <span className="pp-conn-live-stat" aria-hidden="true">·</span>
                              <button
                                type="button"
                                className="pp-conn-live-stat-btn"
                                onClick={() => openEditModal(record, "sessions")}
                              >
                                {connThreads.length} 个会话
                              </button>
                            </>
                          )}
                          {record.undigestedCount > 0 && (
                            <span className="pp-conn-live-stat">· {record.undigestedCount} 条待汇总</span>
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
                          onClick={() => { void handleSync(record.binding.id); }}
                        >
                          {record.endpoint.platform === "reddit" || record.endpoint.platform === "webhook" ? "同步" : "重连"}
                        </button>
                        <button
                          type="button"
                          className="pp-conn-act-btn pp-conn-act-btn-primary"
                          disabled={busy}
                          onClick={() => openEditModal(record)}
                        >
                          配置
                        </button>
                        <button
                          type="button"
                          className="pp-conn-act-btn pp-conn-act-btn-subtle-danger"
                          disabled={busy}
                          title="仅解除与当前伙伴的绑定，不会删除软件连接池里的机器人与密钥"
                          onClick={() => { void handleDelete(record.binding.id); }}
                        >
                          解绑
                        </button>
                      </div>
                      <span className="pp-conn-trail-sep" aria-hidden="true" />
                      <Switch
                        checked={record.binding.enabled}
                        disabled={busy}
                        onChange={(e) => { void handleToggle(record.binding.id, e.target.checked); }}
                      />
                    </div>
                  </div>

                  {record.binding.enabled && isChatPlatform && record.endpoint.platform !== "wechat" && record.binding.scope.groupPolicy === "disabled" && (
                    <div className="pp-conn-warn-banner">
                      当前群聊回复已禁用，拉入群内 @ 机器人不会触发回复，可在「配置」中开启。
                    </div>
                  )}
                  {record.binding.enabled && isChatPlatform && record.endpoint.platform !== "wechat" && record.binding.scope.groupPolicy === "allowlist" && !(record.binding.scope.allowChatIds?.length) && (
                    <div className="pp-conn-warn-banner">
                      当前为「仅白名单群」但尚未填写任何群 ID，所有群消息都会被忽略。
                    </div>
                  )}
                  {record.endpoint.lastError && record.binding.enabled && (
                    <div className="pp-conn-warn-banner">
                      最近异常：{record.endpoint.lastError}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Group 2: 未接入 / 可接入平台（方格目录） */}
      {(!agentId || !loading || records.length > 0) && (
        <div className="pp-set-section">
          <div className="pp-set-section-head">
            <div className="pp-set-section-title-group">
              <h3>
                {!agentId || records.length === 0
                  ? "可接入平台"
                  : unconnectedPlatforms.length > 0
                    ? "未接入"
                    : "添加更多连接"}
              </h3>
              <span className="pp-set-hint">
                {!agentId || records.length === 0
                  ? `${effectiveCatalog.length} 个平台`
                  : unconnectedPlatforms.length > 0
                    ? `${unconnectedPlatforms.length} 个平台`
                    : "支持同一伙伴挂载多个同平台机器人或账号"}
              </span>
            </div>
            {records.length === 0 && (
              <span className="pp-set-hint">密钥仅加密保存在系统钥匙串</span>
            )}
          </div>

          <div className="pp-conn-grid">
            {(!agentId || records.length === 0
              ? effectiveCatalog
              : unconnectedPlatforms.length > 0
                ? unconnectedPlatforms
                : effectiveCatalog
            ).map((item) => renderPlatformTile(
              item,
              unconnectedPlatforms.length === 0 ? (connectedCountByPlatform.get(item.platform) ?? 0) : 0,
            ))}
          </div>
        </div>
      )}

      {/* Add / Edit Connector Modal */}
      <Modal
        open={modalOpen}
        title={(
          <ModalTitleWithClose
            title={form.bindingId ? `配置 ${getLabel(form.platform)}` : `接入 ${getLabel(form.platform)}`}
            onClose={handleCloseConnectorModal}
          />
        )}
        onPointerDown={(event) => {
          modalBackdropDownRef.current = event.target === event.currentTarget;
        }}
        onClick={(event) => {
          if (modalBackdropDownRef.current && event.target === event.currentTarget) {
            handleCloseConnectorModal();
          }
          modalBackdropDownRef.current = false;
        }}
        onCancel={handleCloseConnectorModal}
        actions={isQrFlowActive ? (
          <div className="klplugin-modal-actions">
            <Button variant="text" size="small" onClick={handleCloseConnectorModal}>
              关闭
            </Button>
          </div>
        ) : undefined}
      >
        <div className="pp-conn-modal-body">
          {/* Header summary strip with official logo & view tabs */}
          <div className="pp-conn-modal-top">
            <div className="pp-conn-modal-brand">
              <span className="pp-conn-brand-icon" data-platform={form.platform}>
                {renderDynamicPlatformIcon(form.platform)}
              </span>
              <div className="pp-conn-tile-titles">
                <span className="pp-conn-tile-name">
                  {form.bindingId ? (form.label.trim() || getLabel(form.platform)) : getLabel(form.platform)}
                </span>
                <span className="pp-conn-tile-cat">
                  {form.bindingId
                    ? (editTab === "sessions" ? "该连接下已接入的群聊与私聊" : "调整该连接的策略与凭证")
                    : isExternalPlatformId(form.platform)
                      ? (catalogByPlatform.get(form.platform)?.tagline || "通过连接器插件接入")
                      : form.platform === "reddit"
                        ? "输入子版块即可免登录订阅动态"
                        : form.platform === "webhook"
                          ? "粘贴目标 Webhook URL 即可接收定时汇报与自动推送"
                          : form.platform === "wecom"
                            ? "填写企业微信智能机器人 Bot ID 与 Secret，WebSocket 长连接免公网直连"
                            : form.platform === "wechat"
                              ? "手机微信扫码确认即可自动获取凭证并启动 1 对 1 私聊长轮询"
                              : "手机扫码即可自动创建机器人并连接"}
                </span>
              </div>
            </div>

            {showSessionsTab && (
              <div className="pp-set-pills" role="tablist" aria-label="连接设置视图">
                <button
                  type="button"
                  role="tab"
                  aria-selected={editTab === "settings"}
                  className="pp-set-pill"
                  aria-pressed={editTab === "settings"}
                  onClick={() => setEditTab("settings")}
                >
                  连接配置
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={editTab === "sessions"}
                  className="pp-set-pill"
                  aria-pressed={editTab === "sessions"}
                  onClick={() => setEditTab("sessions")}
                >
                  {activeModalThreads.length > 0 ? `外部会话 (${activeModalThreads.length})` : "外部会话"}
                </button>
              </div>
            )}

            {!form.bindingId && (reusableEndpointsForModal.length > 0 || isQrPlatform(form.platform)) && (
              <div className="pp-set-pills" role="tablist" aria-label="接入方式">
                {reusableEndpointsForModal.length > 0 && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={setupMode === "existing"}
                    className="pp-set-pill"
                    aria-pressed={setupMode === "existing"}
                    onClick={() => {
                      setSetupMode("existing");
                      setModalError(null);
                      setTestResult(null);
                    }}
                  >
                    选择已有连接 ({reusableEndpointsForModal.length})
                  </button>
                )}
                {isQrPlatform(form.platform) && (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={setupMode === "qr"}
                    className="pp-set-pill"
                    aria-pressed={setupMode === "qr"}
                    onClick={() => {
                      setSetupMode("qr");
                      setModalError(null);
                      setTestResult(null);
                    }}
                  >
                    扫码新建
                  </button>
                )}
                <button
                  type="button"
                  role="tab"
                  aria-selected={setupMode === "manual"}
                  className="pp-set-pill"
                  aria-pressed={setupMode === "manual"}
                  onClick={() => {
                    setSetupMode("manual");
                    setModalError(null);
                  }}
                >
                  {isQrPlatform(form.platform) ? "手动新建" : "新建连接"}
                </button>
              </div>
            )}

            {!form.bindingId && form.platform === "reddit" && (
              <div className="pp-set-pills" role="tablist" aria-label="Reddit 接入方式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={form.redditMode === "rss"}
                  className="pp-set-pill"
                  aria-pressed={form.redditMode === "rss"}
                  onClick={() => setForm((prev) => ({ ...prev, redditMode: "rss" }))}
                >
                  免登录订阅
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={form.redditMode === "oauth"}
                  className="pp-set-pill"
                  aria-pressed={form.redditMode === "oauth"}
                  onClick={() => setForm((prev) => ({ ...prev, redditMode: "oauth" }))}
                >
                  OAuth 授权
                </button>
              </div>
            )}
          </div>

          {/* Dedicated External Sessions View inside Edit Modal */}
          {form.bindingId && editTab === "sessions" ? (
            <div className="pp-conn-modal-sessions">
              {activeModalThreads.length === 0 ? (
                <div className="pp-set-card">
                  <div className="pp-conn-modal-threads-empty">
                    <span className="pp-set-label">暂无外部会话</span>
                    <span className="pp-set-desc">
                      {form.platform === "feishu"
                        ? "把机器人拉入飞书群或开始私聊后会自动同步到这里；若刚拉群尚未显示，可点击下方「刷新群聊」。"
                        : `在${getShort(form.platform)}私聊或群内与该连接产生对话后，对应的会话会自动出现在这里。`}
                    </span>
                  </div>
                </div>
              ) : (
                <>
                  <div className="pp-conn-modal-threads-hint">
                    各渠道独立上下文，共享长期记忆。点击任意会话直接进入对话。
                  </div>
                  <div className="pp-set-card pp-conn-modal-threads-card">
                    <div className="pp-conn-modal-threads-list">
                      {activeModalThreads.map((th) => {
                        const badge = formatExternalChannelBadge(
                          { id: th.channelId, title: th.title },
                          th.platform !== "desktop"
                            ? {
                                id: th.channelId,
                                channelId: th.channelId,
                                agentId: agentId ?? "",
                                endpointId: th.endpointId ?? form.endpointId ?? "",
                                platform: th.platform,
                                externalChatId: th.externalChatId ?? "",
                                sourceKind: th.sourceKind as ConnectorSourceKind,
                                trustScope: th.trustScope as ConnectorTrustScope,
                                externalTitle: th.title,
                                metadata: {},
                                createdAt: 0,
                                updatedAt: th.lastActivityAt,
                                lastMessageAt: th.lastActivityAt,
                              }
                            : undefined,
                        );
                        const logoUrl = th.platform !== "desktop" ? getLogo(th.platform) : undefined;
                        return (
                          <button
                            key={th.channelId}
                            type="button"
                            className="pp-conn-modal-thread-row"
                            onClick={() => {
                              setModalOpen(false);
                              onOpenChannel?.(th.channelId);
                            }}
                            title={`${badge.tooltip}${th.externalChatId ? ` (${th.externalChatId})` : ""} · ${th.turnCount} 轮对话`}
                          >
                            {logoUrl && (
                              <img
                                src={logoUrl}
                                alt=""
                                width={16}
                                height={16}
                                className="pp-conn-thread-logo"
                                draggable={false}
                                aria-hidden="true"
                              />
                            )}
                            <span className="pp-conn-thread-name">{badge.cleanTitle}</span>
                            <span
                              className="pp-conv-scope-tag"
                              data-platform={badge.platformKey}
                              data-scope={badge.scopeKind}
                            >
                              {badge.channelScopeLabel}
                            </span>
                            <span className="pp-conn-thread-turns">{th.turnCount} 轮</span>
                            <span className="pp-conn-thread-chev" aria-hidden="true">›</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}

              <div className="pp-conn-modal-actions pp-conn-modal-actions-end">
                {form.platform === "feishu" && form.bindingId && (
                  <Button
                    variant="text"
                    disabled={syncingChats}
                    onClick={() => { void handleSyncChats(form.bindingId); }}
                  >
                    {syncingChats ? "刷新中…" : "刷新群聊"}
                  </Button>
                )}
                <Button variant="text" onClick={() => setModalOpen(false)}>关闭</Button>
              </div>
            </div>
          ) : !form.bindingId && setupMode === "existing" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <p className="pp-set-desc" style={{ margin: 0 }}>
                直接复用软件连接池中已接入的 {getLabel(form.platform)}，无需重复扫码或填密钥。
                {isImChatPlatform(form.platform) && "（每个 IM 机器人同时仅归属 1 个聊天伙伴，已被占用时可一键转绑）"}
              </p>
              <div className="pp-set-card pp-conn-live-card">
                {reusableEndpointsForModal.map((item) => {
                  const ep = item.endpoint;
                  const st = STATUS_META[ep.status] ?? STATUS_META.idle;
                  const liveState = ep.enabled ? st.state : "offline";
                  const otherHolders = item.bindings.filter((b) => b.agentId !== agentId);
                  const occupiedByOther = isImChatPlatform(ep.platform) && otherHolders.length > 0;
                  return (
                    <div key={ep.id} className="pp-conn-live-item">
                      <div className="pp-conn-live-top">
                        <div className="pp-conn-live-lead">
                          <span className="pp-conn-brand-icon pp-conn-brand-icon-live" data-platform={ep.platform}>
                            {renderDynamicPlatformIcon(ep.platform)}
                            <span className="pp-conn-status-dot" data-state={liveState} aria-hidden="true" />
                          </span>
                          <div className="pp-conn-live-identity">
                            <div className="pp-conn-live-head">
                              <span className="pp-set-label">{ep.label}</span>
                              {ep.externalActorName && <span className="pp-conn-handle">@{ep.externalActorName}</span>}
                            </div>
                            <div className="pp-conn-live-sub">
                              <span className="pp-conn-status-text" data-state={liveState}>
                                {ep.enabled ? st.label : "已停用"}
                              </span>
                              {occupiedByOther ? (
                                <span className="pp-conn-live-stat">
                                  · 当前由「{otherHolders.map((b) => b.agentName).join("、")}」接管聊天
                                </span>
                              ) : (
                                <span className="pp-conn-live-stat">· 空闲可用</span>
                              )}
                            </div>
                          </div>
                        </div>
                        <div className="pp-conn-live-trail">
                          <Button
                            variant={occupiedByOther ? "capsule" : "filled"}
                            size="small"
                            disabled={saving}
                            onClick={() => { void handleBindExistingEndpoint(item, occupiedByOther); }}
                          >
                            {saving ? "绑定中…" : occupiedByOther ? "转绑给我" : "绑定此连接"}
                          </Button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              {modalError && <p className="keyline-error-text">{modalError}</p>}
              <div className="pp-conn-modal-actions pp-conn-modal-actions-end">
                <Button
                  variant="capsule"
                  size="small"
                  onClick={() => setSetupMode(isQrPlatform(form.platform) ? "qr" : "manual")}
                >
                  + 改为新建连接
                </Button>
                <Button variant="text" size="small" onClick={() => setModalOpen(false)}>取消</Button>
              </div>
            </div>
          ) : !form.bindingId && isQrPlatform(form.platform) && setupMode === "qr" ? (
            <div className="pp-conn-qr-stage">
              {isExternalPlatformId(form.platform) && activeExtMeta && (() => {
                const urlField = activeExtMeta.configFields?.find((f) => f.type === "url");
                const sidecarToggleKey = resolveSidecarToggleKey(activeExtMeta);
                const sidecarField = sidecarToggleKey
                  ? activeExtMeta.configFields?.find((f) => f.key === sidecarToggleKey)
                  : undefined;
                const sidecarBadge = formatSidecarDetectionBadge(activeExtMeta);
                if (!urlField && !sidecarField) return null;
                return (
                  <div className="klplugin-qr-form">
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
                              qrLatestExtRef.current = { ...qrLatestExtRef.current, extConfig: nextExtConfig };
                              saveExternalConnectorDraft(p.platform, nextExtConfig, activeExtMeta);
                              return { ...p, extConfig: nextExtConfig };
                            });
                          }}
                        />
                      </div>
                    )}
                    {sidecarField && (
                      <div className="klplugin-qr-toggle-row">
                        <div className="klplugin-qr-toggle-copy">
                          <span className="klplugin-qr-toggle-label-row">
                            <span className="klplugin-qr-toggle-label">{sidecarField.label}</span>
                            {sidecarBadge && (
                              <span className="klplugin-qr-toggle-badge" data-tone={sidecarBadge.tone}>
                                {sidecarBadge.label}
                              </span>
                            )}
                          </span>
                          {sidecarField.help && <span className="klplugin-qr-toggle-desc">{sidecarField.help}</span>}
                        </div>
                        <Switch
                          checked={Boolean(form.extConfig[sidecarField.key])}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setForm((p) => {
                              const nextExtConfig = { ...p.extConfig, [sidecarField.key]: checked };
                              qrLatestExtRef.current = { ...qrLatestExtRef.current, extConfig: nextExtConfig };
                              saveExternalConnectorDraft(p.platform, nextExtConfig, activeExtMeta);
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
                  </div>
                );
              })()}
              {needsSidecarInstall && !skipSidecarInstall && activeSidecarTarget && activeExtMeta ? (
                <SidecarInstallerBanner
                  target={activeSidecarTarget}
                  skipLabel="我已在 Docker / 终端启动，直接获取二维码"
                  onSkip={() => { setSkipSidecarInstall(true); setQrNonce((n) => n + 1); }}
                  onBackgrounded={() => setModalOpen(false)}
                  onInstalled={() => { void handleModalSidecarInstalled(activeExtMeta); }}
                />
              ) : qrState.phase === "error" ? (
                <div style={{ display: "flex", flexDirection: "column", alignItems: "stretch", gap: 10, width: "100%" }}>
                  {needsSidecarInstall && activeSidecarTarget && activeExtMeta && (
                    <SidecarInstallerBanner
                      target={activeSidecarTarget}
                      onBackgrounded={() => setModalOpen(false)}
                      onInstalled={() => { void handleModalSidecarInstalled(activeExtMeta); }}
                    />
                  )}
                  <div className="klplugin-callout" data-tone="error">
                    <div className="klplugin-callout-head">
                      <CalloutAlertIcon tone="error" />
                      <span>获取登录二维码失败</span>
                    </div>
                    <div className="klplugin-callout-copy">{qrState.message}</div>
                  </div>
                  <div style={{ display: "flex", justifyContent: "center", gap: 8 }}>
                    <Button variant="filled" size="small" onClick={() => setQrNonce((n) => n + 1)}>
                      重新生成二维码
                    </Button>
                    <Button variant="text" size="small" onClick={() => setSetupMode("manual")}>
                      改用手动配置
                    </Button>
                  </div>
                </div>
              ) : (
              <div className="pp-conn-qr-frame" data-phase={qrState.phase}>
                {qrState.phase === "loading" || qrState.phase === "idle" ? (
                  <div className="pp-conn-qr-placeholder">
                    <span className="pp-set-hint">正在生成授权二维码…</span>
                  </div>
                ) : qrState.phase === "waiting" ? (
                  <img
                    className="pp-conn-qr-img"
                    src={qrState.qrDataUrl}
                    alt={`请使用${getShort(form.platform)}扫描二维码`}
                    draggable={false}
                  />
                ) : (
                  <div className="pp-conn-qr-placeholder pp-conn-qr-ok">
                    <span className="pp-conn-qr-check" aria-hidden="true">✓</span>
                    <span>已授权并完成接入</span>
                  </div>
                )}
              </div>
              )}

              <div className="pp-conn-qr-copy">
                <p className="pp-conn-qr-lead">
                  {qrState.phase === "success"
                    ? `正在为「${agentName || "伙伴"}」启动${getShort(form.platform)}连接…`
                    : form.platform === "wechat"
                      ? "打开手机微信扫一扫并点击确认，授权后自动绑定 1 对 1 私聊"
                      : `打开手机${getShort(form.platform)}扫一扫，确认后自动创建并完成绑定`}
                </p>

                {qrState.phase === "waiting" && (
                  <div className="pp-conn-qr-status">
                    <span className="pp-conn-qr-pulse" aria-hidden="true" />
                    <span>
                      {qrState.scanned
                        ? `已扫码，请在手机${getShort(form.platform)}上点击确认…`
                        : "等待手机端扫码确认…"}
                    </span>
                    {qrState.userCode && (
                      <span className="pp-conn-qr-code">校验码：{qrState.userCode}</span>
                    )}
                    <button
                      type="button"
                      className="pp-set-inline-btn"
                      onClick={() => setQrNonce((n) => n + 1)}
                    >
                      刷新
                    </button>
                  </div>
                )}
              </div>

              <div className="pp-conn-qr-foot">
                {form.platform === "feishu" ? (
                  <div className="pp-set-inline-actions">
                    <button
                      type="button"
                      className="pp-set-inline-btn"
                      aria-pressed={feishuRegion === "feishu"}
                      data-active={feishuRegion === "feishu" || undefined}
                      onClick={() => setFeishuRegion("feishu")}
                    >
                      飞书国内版
                    </button>
                    <span className="pp-set-hint">·</span>
                    <button
                      type="button"
                      className="pp-set-inline-btn"
                      aria-pressed={feishuRegion === "lark"}
                      data-active={feishuRegion === "lark" || undefined}
                      onClick={() => setFeishuRegion("lark")}
                    >
                      Lark 国际版
                    </button>
                  </div>
                ) : (
                  <span className="pp-set-hint">凭证将自动加密存入系统钥匙串</span>
                )}

                <div className="pp-set-inline-actions">
                  {qrState.phase === "waiting" && form.platform !== "wechat" && Boolean(qrState.verificationUri) && (
                    <button
                      type="button"
                      className="pp-set-inline-btn"
                      onClick={() => handleOpenExternalUrl(qrState.verificationUri)}
                    >
                      在浏览器中打开 ↗
                    </button>
                  )}
                  <button
                    type="button"
                    className="pp-set-inline-btn"
                    onClick={() => setSetupMode("manual")}
                  >
                    {form.platform === "wechat" ? "已有 Bot Token？手动填写" : "已有 App ID？手动填写"}
                  </button>
                </div>
              </div>
            </div>
          ) : (
            /* Manual Credentials / Reddit Simple Setup / Edit Mode */
            <div className="pp-conn-form-stack">
              <div className="pp-set-card">
                {form.bindingId && (
                  <div className="pp-set-row">
                    <label className="pp-set-label" htmlFor="conn-label">连接名称</label>
                    <input
                      id="conn-label"
                      type="text"
                      className="pp-set-input"
                      value={form.label}
                      onChange={(e) => setForm((prev) => ({ ...prev, label: e.target.value }))}
                    />
                  </div>
                )}

                {isExternalPlatformId(form.platform) && (
                  <>
                    {needsSidecarInstall && activeSidecarTarget && activeExtMeta && (
                      <div style={{ padding: "10px 14px" }}>
                        <SidecarInstallerBanner
                          target={activeSidecarTarget}
                          onBackgrounded={() => setModalOpen(false)}
                          onInstalled={() => { void handleModalSidecarInstalled(activeExtMeta); }}
                        />
                      </div>
                    )}
                    <DynamicConnectorFields
                      meta={catalogByPlatform.get(form.platform)}
                      config={form.extConfig}
                      secrets={form.extSecrets}
                      hasExistingSecret={form.hasExistingSecret}
                      layout="settings-row"
                      onChangeConfig={(key, value) =>
                        setForm((prev) => {
                          const nextExtConfig = { ...prev.extConfig, [key]: value };
                          if (!prev.endpointId) {
                            saveExternalConnectorDraft(prev.platform, nextExtConfig, catalogByPlatform.get(prev.platform));
                          }
                          return { ...prev, extConfig: nextExtConfig };
                        })}
                      onChangeSecret={(key, value) =>
                        setForm((prev) => ({ ...prev, extSecrets: { ...prev.extSecrets, [key]: value } }))}
                    />
                  </>
                )}

                {form.platform === "feishu" && (
                  <>
                    <div className="pp-set-row">
                      <label className="pp-set-label" htmlFor="conn-fs-appid">App ID</label>
                      <input
                        id="conn-fs-appid"
                        type="text"
                        className="pp-set-input pp-set-input-mono"
                        placeholder="cli_xxxxxxxxxxxx"
                        value={form.appId}
                        onChange={(e) => setForm((prev) => ({ ...prev, appId: e.target.value }))}
                      />
                    </div>
                    <div className="pp-set-row">
                      <label className="pp-set-label" htmlFor="conn-fs-secret">App Secret</label>
                      <input
                        id="conn-fs-secret"
                        type="password"
                        className="pp-set-input pp-set-input-mono"
                        placeholder={form.hasExistingSecret ? "已保存在系统钥匙串（留空不变）" : "填写飞书应用 App Secret"}
                        value={form.appSecret}
                        onChange={(e) => setForm((prev) => ({ ...prev, appSecret: e.target.value }))}
                      />
                    </div>
                  </>
                )}

                {form.platform === "dingtalk" && (
                  <>
                    <div className="pp-set-row">
                      <label className="pp-set-label" htmlFor="conn-dt-id">Client ID</label>
                      <input
                        id="conn-dt-id"
                        type="text"
                        className="pp-set-input pp-set-input-mono"
                        placeholder="dingxxxxxxxx"
                        value={form.clientId}
                        onChange={(e) => setForm((prev) => ({ ...prev, clientId: e.target.value }))}
                      />
                    </div>
                    <div className="pp-set-row">
                      <label className="pp-set-label" htmlFor="conn-dt-secret">Client Secret</label>
                      <input
                        id="conn-dt-secret"
                        type="password"
                        className="pp-set-input pp-set-input-mono"
                        placeholder={form.hasExistingSecret ? "已保存在系统钥匙串（留空不变）" : "填写钉钉应用 AppSecret"}
                        value={form.clientSecret}
                        onChange={(e) => setForm((prev) => ({ ...prev, clientSecret: e.target.value }))}
                      />
                    </div>
                  </>
                )}

                {form.platform === "wechat" && (
                  <>
                    <div className="pp-set-row">
                      <div className="pp-set-copy">
                        <label className="pp-set-label" htmlFor="conn-wx-token">iLink Bot Token</label>
                        <span className="pp-set-desc">微信 iLink 扫码登录签发的 bot_token，加密保存在系统钥匙串</span>
                      </div>
                      <input
                        id="conn-wx-token"
                        type="password"
                        className="pp-set-input pp-set-input-mono"
                        placeholder={form.hasExistingSecret ? "已保存在系统钥匙串（留空不变）" : "粘贴微信 iLink bot_token"}
                        value={form.wechatBotToken}
                        onChange={(e) => setForm((prev) => ({ ...prev, wechatBotToken: e.target.value }))}
                      />
                    </div>
                    <div className="pp-set-row">
                      <div className="pp-set-copy">
                        <label className="pp-set-label" htmlFor="conn-wx-botid">Bot ID（可选）</label>
                        <span className="pp-set-desc">微信 iLink 分配的 ilink_bot_id，用于标识机器人实例</span>
                      </div>
                      <input
                        id="conn-wx-botid"
                        type="text"
                        className="pp-set-input pp-set-input-mono"
                        placeholder="例如 xxx@im.bot（留空自动兼容）"
                        value={form.wechatBotId}
                        onChange={(e) => setForm((prev) => ({ ...prev, wechatBotId: e.target.value }))}
                      />
                    </div>
                  </>
                )}

                {form.platform === "wecom" && (
                  <>
                    <div className="pp-set-row">
                      <div className="pp-set-copy">
                        <label className="pp-set-label" htmlFor="conn-wc-botid">Bot ID</label>
                        <span className="pp-set-desc">企业微信管理后台 → 智能机器人 → API 模式 → 长连接获取，无需公网域名</span>
                      </div>
                      <input
                        id="conn-wc-botid"
                        type="text"
                        className="pp-set-input pp-set-input-mono"
                        placeholder="例如 aibot_xxxxxxxxxxxx"
                        value={form.wecomBotId}
                        onChange={(e) => setForm((prev) => ({ ...prev, wecomBotId: e.target.value }))}
                      />
                    </div>
                    <div className="pp-set-row">
                      <div className="pp-set-copy">
                        <label className="pp-set-label" htmlFor="conn-wc-secret">Secret</label>
                        <span className="pp-set-desc">智能机器人长连接专用 Secret，加密存入系统钥匙串</span>
                      </div>
                      <input
                        id="conn-wc-secret"
                        type="password"
                        className="pp-set-input pp-set-input-mono"
                        placeholder={form.hasExistingSecret ? "已保存在系统钥匙串（留空不变）" : "填写企业微信智能机器人 Secret"}
                        value={form.wecomBotSecret}
                        onChange={(e) => setForm((prev) => ({ ...prev, wecomBotSecret: e.target.value }))}
                      />
                    </div>
                  </>
                )}

                {form.platform === "webhook" && (
                  <>
                    <div className="pp-set-row">
                      <div className="pp-set-copy">
                        <label className="pp-set-label" htmlFor="conn-wh-url">Webhook URL</label>
                        <span className="pp-set-desc">支持 Slack / Discord / 企业微信 / n8n / 自定义 HTTP 接收地址</span>
                      </div>
                      <input
                        id="conn-wh-url"
                        type="url"
                        className="pp-set-input pp-set-input-mono"
                        placeholder="https://hooks.slack.com/services/..."
                        value={form.webhookUrl}
                        onChange={(e) => setForm((prev) => ({ ...prev, webhookUrl: e.target.value }))}
                      />
                    </div>
                    <div className="pp-set-row">
                      <label className="pp-set-label" htmlFor="conn-wh-format">消息载荷格式</label>
                      <CapsuleSelect
                        id="conn-wh-format"
                        className="pp-set-select"
                        variant="compact"
                        selectedLabel={
                          form.webhookFormat === "slack" ? "Slack Incoming Webhook"
                            : form.webhookFormat === "discord" ? "Discord Webhook"
                              : form.webhookFormat === "wecom" ? "企业微信群机器人"
                                : "通用 JSON（n8n / 自建）"
                        }
                        value={form.webhookFormat}
                        onChange={(e) => setForm((prev) => ({
                          ...prev,
                          webhookFormat: e.target.value as ConnectorFormState["webhookFormat"],
                        }))}
                      >
                        <option value="generic">通用 JSON（n8n / 自建）</option>
                        <option value="slack">Slack Incoming Webhook</option>
                        <option value="discord">Discord Webhook</option>
                        <option value="wecom">企业微信群机器人</option>
                      </CapsuleSelect>
                    </div>
                    <div className="pp-set-row">
                      <div className="pp-set-copy">
                        <label className="pp-set-label" htmlFor="conn-wh-secret">签名密钥（可选）</label>
                        <span className="pp-set-desc">填写后请求头自动附加 X-Keyline-Signature (HMAC-SHA256)，加密存入系统钥匙串</span>
                      </div>
                      <input
                        id="conn-wh-secret"
                        type="password"
                        className="pp-set-input pp-set-input-mono"
                        placeholder={form.hasExistingSecret ? "已保存在系统钥匙串（留空不变）" : "留空不签名"}
                        value={form.webhookSecret}
                        onChange={(e) => setForm((prev) => ({ ...prev, webhookSecret: e.target.value }))}
                      />
                    </div>
                    <div className="pp-set-row">
                      <div className="pp-set-copy">
                        <label className="pp-set-label" htmlFor="conn-wh-poll">可选订阅源 URL（JSON 列表）</label>
                        <span className="pp-set-desc">留空仅作推送通道；填写后按轮询间隔自动拉取外部动态</span>
                      </div>
                      <input
                        id="conn-wh-poll"
                        type="url"
                        className="pp-set-input pp-set-input-mono"
                        placeholder="可选，例如 https://example.com/feed.json"
                        value={form.webhookPollUrl}
                        onChange={(e) => setForm((prev) => ({ ...prev, webhookPollUrl: e.target.value }))}
                      />
                    </div>
                  </>
                )}

                {form.platform === "reddit" && (
                  <>
                    {form.bindingId && (
                      <div className="pp-set-row">
                        <span className="pp-set-label">接入方式</span>
                        <div className="pp-set-pills">
                          <button
                            type="button"
                            className="pp-set-pill"
                            aria-pressed={form.redditMode === "rss"}
                            onClick={() => setForm((prev) => ({ ...prev, redditMode: "rss" }))}
                          >
                            免登录订阅
                          </button>
                          <button
                            type="button"
                            className="pp-set-pill"
                            aria-pressed={form.redditMode === "oauth"}
                            onClick={() => setForm((prev) => ({ ...prev, redditMode: "oauth" }))}
                          >
                            OAuth 授权
                          </button>
                        </div>
                      </div>
                    )}
                    <div className="pp-set-row pp-set-row-stack">
                      <div className="pp-set-row-stack-head">
                        <label className="pp-set-label" htmlFor="conn-rd-subs">监听子版块（Subreddits）</label>
                        <span className="pp-set-hint">多个用逗号分隔</span>
                      </div>
                      <input
                        id="conn-rd-subs"
                        type="text"
                        className="pp-set-input pp-set-input-mono pp-conn-full-input"
                        placeholder="例如：LocalLLaMA, MachineLearning"
                        value={form.subreddits}
                        onChange={(e) => setForm((prev) => ({ ...prev, subreddits: e.target.value }))}
                      />
                      <div className="pp-set-pills pp-set-pills-start">
                        {REDDIT_QUICK_SUBS.map((sub) => {
                          const active = splitCsv(form.subreddits).some((s) => s.toLowerCase() === sub.toLowerCase());
                          return (
                            <button
                              key={sub}
                              type="button"
                              className="pp-set-pill"
                              aria-pressed={active}
                              onClick={() => toggleQuickSubreddit(sub)}
                            >
                              r/{sub}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <div className="pp-set-row">
                      <label className="pp-set-label" htmlFor="conn-rd-kw">关键词筛选（可选）</label>
                      <input
                        id="conn-rd-kw"
                        type="text"
                        className="pp-set-input"
                        placeholder="留空监听热门动态"
                        value={form.keywords}
                        onChange={(e) => setForm((prev) => ({ ...prev, keywords: e.target.value }))}
                      />
                    </div>
                    {form.redditMode === "oauth" && (
                      <>
                        <div className="pp-set-row">
                          <label className="pp-set-label" htmlFor="conn-rd-cid">OAuth Client ID</label>
                          <input
                            id="conn-rd-cid"
                            type="text"
                            className="pp-set-input pp-set-input-mono"
                            value={form.redditClientId}
                            onChange={(e) => setForm((prev) => ({ ...prev, redditClientId: e.target.value }))}
                          />
                        </div>
                        <div className="pp-set-row">
                          <label className="pp-set-label" htmlFor="conn-rd-csec">Client Secret</label>
                          <input
                            id="conn-rd-csec"
                            type="password"
                            className="pp-set-input pp-set-input-mono"
                            placeholder={form.hasExistingSecret ? "已保存（留空不变）" : "可选"}
                            value={form.redditClientSecret}
                            onChange={(e) => setForm((prev) => ({ ...prev, redditClientSecret: e.target.value }))}
                          />
                        </div>
                        <div className="pp-set-row">
                          <label className="pp-set-label" htmlFor="conn-rd-rt">Refresh Token</label>
                          <input
                            id="conn-rd-rt"
                            type="password"
                            className="pp-set-input pp-set-input-mono"
                            placeholder={form.hasExistingSecret ? "已保存在系统钥匙串（留空不变）" : "填写 Refresh Token"}
                            value={form.redditRefreshToken}
                            onChange={(e) => setForm((prev) => ({ ...prev, redditRefreshToken: e.target.value }))}
                          />
                        </div>
                      </>
                    )}
                  </>
                )}

                {/* When editing an existing connection, expose core behavior settings directly */}
                {form.bindingId && (
                  <>
                    {form.platform === "wechat" && (
                      <div className="pp-set-row">
                        <div className="pp-set-copy">
                          <span className="pp-set-label">会话范围说明</span>
                          <span className="pp-set-desc">个人微信 iLink 协议当前仅支持 1 对 1 私聊对话，不支持群聊接入</span>
                        </div>
                      </div>
                    )}
                    {form.platform !== "reddit" && form.platform !== "webhook" && form.platform !== "wechat" && (
                      <>
                        <div className="pp-set-row">
                          <div className="pp-set-copy">
                            <label className="pp-set-label" htmlFor="conn-group-policy">群聊回复</label>
                            <span className="pp-set-desc">{GROUP_REPLY_CHOICE_HINTS[form.groupReplyChoice]}</span>
                          </div>
                          <CapsuleSelect
                            id="conn-group-policy"
                            className="pp-set-select"
                            variant="compact"
                            selectedLabel={GROUP_REPLY_CHOICE_LABELS[form.groupReplyChoice]}
                            value={form.groupReplyChoice}
                            onChange={(e) => setForm((prev) => ({
                              ...prev,
                              groupReplyChoice: e.target.value as ConnectorGroupReplyMode | "disabled",
                            }))}
                          >
                            <option value="mention_only">{GROUP_REPLY_CHOICE_LABELS.mention_only}</option>
                            <option value="smart_judge">{GROUP_REPLY_CHOICE_LABELS.smart_judge}</option>
                            <option value="disabled">{GROUP_REPLY_CHOICE_LABELS.disabled}</option>
                          </CapsuleSelect>
                        </div>
                      </>
                    )}
                    <div className="pp-set-row">
                      <div className="pp-set-copy">
                        <label className="pp-set-label" htmlFor="conn-outbound-policy">外发审批</label>
                        <span className="pp-set-desc">本人单聊默认直接回复；群聊与对外私聊按此处策略执行</span>
                      </div>
                      <CapsuleSelect
                        id="conn-outbound-policy"
                        className="pp-set-select"
                        variant="compact"
                        selectedLabel={OUTBOUND_POLICY_LABELS[form.outboundPolicy]}
                        value={form.outboundPolicy}
                        onChange={(e) => setForm((prev) => ({ ...prev, outboundPolicy: e.target.value as ConnectorOutboundPolicy }))}
                      >
                        <option value="require_approval">{OUTBOUND_POLICY_LABELS.require_approval}</option>
                        <option value="auto_in_allowlist">{OUTBOUND_POLICY_LABELS.auto_in_allowlist}</option>
                        <option value="read_only">{OUTBOUND_POLICY_LABELS.read_only}</option>
                      </CapsuleSelect>
                    </div>
                    {(form.platform === "feishu" || form.platform === "wechat" || form.platform === "wecom") && (
                      <div className="pp-set-row">
                        <div className="pp-set-copy">
                          <span className="pp-set-label">
                            {form.platform === "feishu"
                              ? "「在做了」表情反馈"
                              : form.platform === "wechat"
                                ? "「对方正在输入…」状态反馈"
                                : "「思考中…」流式状态反馈"}
                          </span>
                          <span className="pp-set-desc">
                            {form.platform === "feishu"
                              ? "接到消息开始工作时，自动给原消息挂上「在做了」表情，处理完成后取消"
                              : form.platform === "wechat"
                                ? "接到私聊消息开始思考时，向手机微信发送「正在输入…」提示，回复完成后取消"
                                : "接到消息开始工作时，先在企业微信展示流式「思考中…」占位，完成后平滑更新为最终答复"}
                          </span>
                        </div>
                        <Switch
                          checked={form.typingReaction}
                          onChange={(e) => setForm((prev) => ({ ...prev, typingReaction: e.target.checked }))}
                        />
                      </div>
                    )}
                    {(form.platform === "feishu" || form.platform === "wechat" || form.platform === "wecom" || form.platform === "dingtalk") && (
                      <div className="pp-set-row">
                        <div className="pp-set-copy">
                          <span className="pp-set-label">手机远程拍板</span>
                          <span className="pp-set-desc">
                            所有审批默认由桌面端最先通知；超时未处理时统一转发至「设置 → 通知与提醒」指定的唯一渠道。
                          </span>
                        </div>
                        {onOpenRemoteApprovalSettings && (
                          <Button
                            variant="text"
                            size="small"
                            onClick={() => {
                              setModalOpen(false);
                              onOpenRemoteApprovalSettings();
                            }}
                          >
                            前往设置 →
                          </Button>
                        )}
                      </div>
                    )}
                  </>
                )}

                {/* Collapsible Advanced Options */}
                <button
                  type="button"
                  className="pp-set-row pp-set-row-link"
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen((open) => !open)}
                >
                  <span className="pp-set-label">
                    {form.bindingId ? "高级与协作策略" : "高级选项（名称、域名与消息策略）"}
                  </span>
                  <span className="pp-set-task-trail">
                    <span className="pp-set-hint">{advancedOpen ? "收起" : "默认已优化"}</span>
                    <span className="pp-set-chev" data-open={advancedOpen || undefined} aria-hidden="true">›</span>
                  </span>
                </button>

                {advancedOpen && (
                  <>
                    {!form.bindingId && (
                      <div className="pp-set-row">
                        <label className="pp-set-label" htmlFor="conn-label-adv">连接名称</label>
                        <input
                          id="conn-label-adv"
                          type="text"
                          className="pp-set-input"
                          value={form.label}
                          onChange={(e) => setForm((prev) => ({ ...prev, label: e.target.value }))}
                        />
                      </div>
                    )}

                    {isExternalPlatformId(form.platform) && (
                  <>
                    {needsSidecarInstall && activeSidecarTarget && activeExtMeta && (
                      <div style={{ padding: "10px 14px" }}>
                        <SidecarInstallerBanner
                          target={activeSidecarTarget}
                          onBackgrounded={() => setModalOpen(false)}
                          onInstalled={() => { void handleModalSidecarInstalled(activeExtMeta); }}
                        />
                      </div>
                    )}
                    <DynamicConnectorFields
                      meta={catalogByPlatform.get(form.platform)}
                      config={form.extConfig}
                      secrets={form.extSecrets}
                      hasExistingSecret={form.hasExistingSecret}
                      layout="settings-row"
                      onChangeConfig={(key, value) =>
                        setForm((prev) => {
                          const nextExtConfig = { ...prev.extConfig, [key]: value };
                          if (!prev.endpointId) {
                            saveExternalConnectorDraft(prev.platform, nextExtConfig, catalogByPlatform.get(prev.platform));
                          }
                          return { ...prev, extConfig: nextExtConfig };
                        })}
                      onChangeSecret={(key, value) =>
                        setForm((prev) => ({ ...prev, extSecrets: { ...prev.extSecrets, [key]: value } }))}
                    />
                  </>
                )}

                {form.platform === "feishu" && (
                      <>
                        <div className="pp-set-row">
                          <label className="pp-set-label" htmlFor="conn-fs-domain">服务域名</label>
                          <input
                            id="conn-fs-domain"
                            type="text"
                            className="pp-set-input pp-set-input-mono"
                            value={form.feishuDomain}
                            onChange={(e) => setForm((prev) => ({ ...prev, feishuDomain: e.target.value }))}
                          />
                        </div>
                        <div className="pp-set-row">
                          <div className="pp-set-copy">
                            <label className="pp-set-label" htmlFor="conn-owner-ids">本人标识（open_id / union_id）</label>
                            <span className="pp-set-desc">用于识别本人私聊与跨渠道查历史</span>
                          </div>
                          <input
                            id="conn-owner-ids"
                            type="text"
                            className="pp-set-input pp-set-input-mono"
                            placeholder="可选，如 ou_xxx"
                            value={form.ownerCanonicalIds}
                            onChange={(e) => setForm((prev) => ({ ...prev, ownerCanonicalIds: e.target.value }))}
                          />
                        </div>
                      </>
                    )}

                    {form.platform === "dingtalk" && (
                      <>
                        <div className="pp-set-row">
                          <label className="pp-set-label" htmlFor="conn-dt-robot">Robot Code</label>
                          <input
                            id="conn-dt-robot"
                            type="text"
                            className="pp-set-input pp-set-input-mono"
                            placeholder="留空默认与 Client ID 一致"
                            value={form.robotCode}
                            onChange={(e) => setForm((prev) => ({ ...prev, robotCode: e.target.value }))}
                          />
                        </div>
                        <div className="pp-set-row">
                          <label className="pp-set-label" htmlFor="conn-dt-owner">本人 staffId</label>
                          <input
                            id="conn-dt-owner"
                            type="text"
                            className="pp-set-input pp-set-input-mono"
                            placeholder="可选，用于识别本人身份"
                            value={form.ownerCanonicalIds}
                            onChange={(e) => setForm((prev) => ({ ...prev, ownerCanonicalIds: e.target.value }))}
                          />
                        </div>
                      </>
                    )}

                    {form.platform === "wechat" && (
                      <>
                        <div className="pp-set-row">
                          <label className="pp-set-label" htmlFor="conn-wx-domain">iLink 服务地址</label>
                          <input
                            id="conn-wx-domain"
                            type="text"
                            className="pp-set-input pp-set-input-mono"
                            value={form.wechatDomain}
                            onChange={(e) => setForm((prev) => ({ ...prev, wechatDomain: e.target.value }))}
                          />
                        </div>
                        <div className="pp-set-row">
                          <div className="pp-set-copy">
                            <label className="pp-set-label" htmlFor="conn-wx-owner">本人微信 iLink ID</label>
                            <span className="pp-set-desc">扫码登录时会自动填入，用于识别本人单聊免审批</span>
                          </div>
                          <input
                            id="conn-wx-owner"
                            type="text"
                            className="pp-set-input pp-set-input-mono"
                            placeholder="可选，如 xxx@im.wechat"
                            value={form.ownerCanonicalIds}
                            onChange={(e) => setForm((prev) => ({ ...prev, ownerCanonicalIds: e.target.value }))}
                          />
                        </div>
                      </>
                    )}

                    {form.platform === "wecom" && (
                      <>
                        <div className="pp-set-row">
                          <label className="pp-set-label" htmlFor="conn-wc-ws">WebSocket 长连接地址</label>
                          <input
                            id="conn-wc-ws"
                            type="text"
                            className="pp-set-input pp-set-input-mono"
                            value={form.wecomWsUrl}
                            onChange={(e) => setForm((prev) => ({ ...prev, wecomWsUrl: e.target.value }))}
                          />
                        </div>
                        <div className="pp-set-row">
                          <div className="pp-set-copy">
                            <label className="pp-set-label" htmlFor="conn-wc-owner">本人企业微信 UserID</label>
                            <span className="pp-set-desc">用于识别本人单聊与跨渠道查历史</span>
                          </div>
                          <input
                            id="conn-wc-owner"
                            type="text"
                            className="pp-set-input pp-set-input-mono"
                            placeholder="可选，如 ZhangSan"
                            value={form.ownerCanonicalIds}
                            onChange={(e) => setForm((prev) => ({ ...prev, ownerCanonicalIds: e.target.value }))}
                          />
                        </div>
                      </>
                    )}

                    <div className="pp-set-row">
                      <span className="pp-set-label">工作模式</span>
                      <div className="pp-set-pills">
                        {CONFIGURABLE_MODES.map((mode) => (
                          <button
                            key={mode}
                            type="button"
                            className="pp-set-pill"
                            aria-pressed={form.modes.includes(mode)}
                            onClick={() => toggleMode(mode)}
                          >
                            {MODE_LABELS[mode]}
                          </button>
                        ))}
                      </div>
                    </div>

                    {!form.bindingId && (
                      <>
                        {form.platform !== "reddit" && form.platform !== "webhook" && form.platform !== "wechat" && (
                          <div className="pp-set-row">
                            <div className="pp-set-copy">
                              <label className="pp-set-label" htmlFor="conn-group-policy-adv">群聊回复</label>
                              <span className="pp-set-desc">{GROUP_REPLY_CHOICE_HINTS[form.groupReplyChoice]}</span>
                            </div>
                            <CapsuleSelect
                              id="conn-group-policy-adv"
                              className="pp-set-select"
                              variant="compact"
                              selectedLabel={GROUP_REPLY_CHOICE_LABELS[form.groupReplyChoice]}
                              value={form.groupReplyChoice}
                              onChange={(e) => setForm((prev) => ({
                                ...prev,
                                groupReplyChoice: e.target.value as ConnectorGroupReplyMode | "disabled",
                              }))}
                            >
                              <option value="mention_only">{GROUP_REPLY_CHOICE_LABELS.mention_only}</option>
                              <option value="smart_judge">{GROUP_REPLY_CHOICE_LABELS.smart_judge}</option>
                              <option value="disabled">{GROUP_REPLY_CHOICE_LABELS.disabled}</option>
                            </CapsuleSelect>
                          </div>
                        )}
                        <div className="pp-set-row">
                          <div className="pp-set-copy">
                            <label className="pp-set-label" htmlFor="conn-outbound-policy-adv">外发审批</label>
                            <span className="pp-set-desc">本人单聊默认直接回复；群聊与对外私聊按此处策略执行</span>
                          </div>
                          <CapsuleSelect
                            id="conn-outbound-policy-adv"
                            className="pp-set-select"
                            variant="compact"
                            selectedLabel={OUTBOUND_POLICY_LABELS[form.outboundPolicy]}
                            value={form.outboundPolicy}
                            onChange={(e) => setForm((prev) => ({ ...prev, outboundPolicy: e.target.value as ConnectorOutboundPolicy }))}
                          >
                            <option value="require_approval">{OUTBOUND_POLICY_LABELS.require_approval}</option>
                            <option value="auto_in_allowlist">{OUTBOUND_POLICY_LABELS.auto_in_allowlist}</option>
                            <option value="read_only">{OUTBOUND_POLICY_LABELS.read_only}</option>
                          </CapsuleSelect>
                        </div>
                        {(form.platform === "feishu" || form.platform === "wechat" || form.platform === "wecom") && (
                          <div className="pp-set-row">
                            <div className="pp-set-copy">
                              <span className="pp-set-label">
                                {form.platform === "feishu"
                                  ? "「在做了」表情反馈"
                                  : form.platform === "wechat"
                                    ? "「对方正在输入…」状态反馈"
                                    : "「思考中…」流式状态反馈"}
                              </span>
                              <span className="pp-set-desc">
                                {form.platform === "feishu"
                                  ? "接到消息开始工作时，自动给原消息挂上「在做了」表情，处理完成后取消"
                                  : form.platform === "wechat"
                                    ? "接到私聊消息开始思考时，向手机微信发送「正在输入…」提示，回复完成后取消"
                                    : "接到消息开始工作时，先在企业微信展示流式「思考中…」占位，完成后平滑更新为最终答复"}
                              </span>
                            </div>
                            <Switch
                              checked={form.typingReaction}
                              onChange={(e) => setForm((prev) => ({ ...prev, typingReaction: e.target.checked }))}
                            />
                          </div>
                        )}
                        {(form.platform === "feishu" || form.platform === "wechat" || form.platform === "wecom" || form.platform === "dingtalk") && (
                          <div className="pp-set-row">
                            <div className="pp-set-copy">
                              <span className="pp-set-label">手机远程拍板</span>
                              <span className="pp-set-desc">
                                所有审批默认由桌面端最先通知；超时未处理时统一转发至「设置 → 通知与提醒」指定的唯一渠道。
                              </span>
                            </div>
                            {onOpenRemoteApprovalSettings && (
                              <Button
                                variant="text"
                                size="small"
                                onClick={() => {
                                  setModalOpen(false);
                                  onOpenRemoteApprovalSettings();
                                }}
                              >
                                前往设置 →
                              </Button>
                            )}
                          </div>
                        )}
                      </>
                    )}

                    {form.platform !== "reddit" && form.platform !== "webhook" && (
                      <>
                        {form.platform !== "wechat" && form.groupReplyChoice !== "disabled" && (
                          <div className="pp-set-row">
                            <div className="pp-set-copy">
                              <label className="pp-set-label" htmlFor="conn-group-scope">群聊接入范围</label>
                              <span className="pp-set-desc">控制哪些群的消息允许接入该伙伴（与上方回复方式互不冲突）</span>
                            </div>
                            <CapsuleSelect
                              id="conn-group-scope"
                              className="pp-set-select"
                              variant="compact"
                              selectedLabel={GROUP_SCOPE_LABELS[form.groupScope]}
                              value={form.groupScope}
                              onChange={(e) => setForm((prev) => ({
                                ...prev,
                                groupScope: e.target.value as "all" | "allowlist",
                              }))}
                            >
                              <option value="all">{GROUP_SCOPE_LABELS.all}</option>
                              <option value="allowlist">{GROUP_SCOPE_LABELS.allowlist}</option>
                            </CapsuleSelect>
                          </div>
                        )}
                        <div className="pp-set-row">
                          <div className="pp-set-copy">
                            <label className="pp-set-label" htmlFor="conn-dm-policy">私聊策略</label>
                            <span className="pp-set-desc">
                              {form.dmPolicy === "owner_only" && splitCsv(form.ownerCanonicalIds).length === 0
                                ? "提示：选择「仅本人私聊」需先填写上方本人标识，否则私聊不会触发"
                                : "控制哪些人的机器人单聊可以触发该伙伴"}
                            </span>
                          </div>
                          <CapsuleSelect
                            id="conn-dm-policy"
                            className="pp-set-select"
                            variant="compact"
                            selectedLabel={DM_POLICY_LABELS[form.dmPolicy]}
                            value={form.dmPolicy}
                            onChange={(e) => setForm((prev) => ({
                              ...prev,
                              dmPolicy: e.target.value as "owner_only" | "allowlist" | "open",
                            }))}
                          >
                            <option value="owner_only">{DM_POLICY_LABELS.owner_only}</option>
                            <option value="open">{DM_POLICY_LABELS.open}</option>
                            <option value="allowlist">{DM_POLICY_LABELS.allowlist}</option>
                          </CapsuleSelect>
                        </div>
                        {((form.platform !== "wechat" && form.groupReplyChoice !== "disabled" && form.groupScope === "allowlist") || form.dmPolicy === "allowlist") && (
                          <div className="pp-set-row">
                            <div className="pp-set-copy">
                              <label className="pp-set-label" htmlFor="conn-allow-chats">白名单会话 ID</label>
                              <span className="pp-set-desc">
                                {splitCsv(form.allowChatIds).length === 0
                                  ? "必填：留空会拦截所有白名单范围内的消息，多个 ID 用逗号分隔"
                                  : "多个群/私聊 ID 用逗号分隔（例如 oc_xxx）"}
                              </span>
                            </div>
                            <input
                              id="conn-allow-chats"
                              type="text"
                              className="pp-set-input pp-set-input-mono"
                              placeholder="oc_xxx, oc_yyy"
                              value={form.allowChatIds}
                              onChange={(e) => setForm((prev) => ({ ...prev, allowChatIds: e.target.value }))}
                            />
                          </div>
                        )}
                        {form.platform !== "wechat" && (
                          <div className="pp-set-row">
                            <div className="pp-set-copy">
                              <span className="pp-set-label">同群多伙伴有限跳数接力</span>
                              <span className="pp-set-desc">允许被 @ 后走内部协作，或限跳在群内 @ 同群其他伙伴接力</span>
                            </div>
                            <div className="pp-set-control">
                              <Switch
                                checked={form.allowInGroupRelay}
                                onChange={(e) => setForm((prev) => ({ ...prev, allowInGroupRelay: e.target.checked }))}
                              />
                              {form.allowInGroupRelay && (
                                <CapsuleSelect
                                  className="pp-set-select"
                                  variant="compact"
                                  selectedLabel={`最多 ${form.maxGroupRelayHops} 跳`}
                                  value={String(form.maxGroupRelayHops)}
                                  onChange={(e) => setForm((prev) => ({ ...prev, maxGroupRelayHops: Number(e.target.value) || 2 }))}
                                >
                                  <option value="1">最多 1 跳</option>
                                  <option value="2">最多 2 跳</option>
                                  <option value="3">最多 3 跳</option>
                                </CapsuleSelect>
                              )}
                            </div>
                          </div>
                        )}
                      </>
                    )}

                    <div className="pp-set-row">
                      <div className="pp-set-copy">
                        <label className="pp-set-label" htmlFor="conn-urgent-kw">紧急分诊关键词</label>
                        <span className="pp-set-desc">命中后直接高优提醒，逗号分隔</span>
                      </div>
                      <input
                        id="conn-urgent-kw"
                        type="text"
                        className="pp-set-input"
                        placeholder="故障, 线上, 告警, urgent"
                        value={form.urgentKeywords}
                        onChange={(e) => setForm((prev) => ({ ...prev, urgentKeywords: e.target.value }))}
                      />
                    </div>

                    {(form.platform === "reddit" || (form.platform === "webhook" && Boolean(form.webhookPollUrl.trim()))) && (
                      <div className="pp-set-row">
                        <label className="pp-set-label" htmlFor="conn-poll-sec">轮询间隔（秒）</label>
                        <input
                          id="conn-poll-sec"
                          type="number"
                          min={60}
                          max={3600}
                          className="pp-set-input pp-set-input-mono"
                          value={form.pollIntervalSec}
                          onChange={(e) => setForm((prev) => ({ ...prev, pollIntervalSec: Math.max(60, Number(e.target.value) || 300) }))}
                        />
                      </div>
                    )}
                  </>
                )}
              </div>

              {testResult && (
                <div className="pp-conn-feedback" data-ok={testResult.ok ? "true" : "false"}>
                  {testResult.ok ? "✓ " : "✕ "}
                  {testResult.message}
                </div>
              )}

              {modalError && (
                <div className="pp-cwd-error">{modalError}</div>
              )}

              <div className="pp-conn-modal-actions">
                <Button variant="text" disabled={testing || saving} onClick={() => { void handleTest(); }}>
                  {testing ? "测试中…" : "测试连接"}
                </Button>
                <div className="pp-conn-modal-actions-right">
                  <Button variant="text" disabled={saving} onClick={() => setModalOpen(false)}>取消</Button>
                  <Button variant="filled" className="agent-modal-primary" disabled={saving} onClick={() => { void handleSave(); }}>
                    {saving ? "连接中…" : form.bindingId ? "保存设置" : "立即接入"}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>
      </Modal>

      {/* Cross-Platform Digest Preview Modal */}
      <Modal
        open={Boolean(digestModal)}
        title={digestModal?.title ?? "跨平台动态汇总"}
        onCancel={() => setDigestModal(null)}
      >
        <div style={{ minWidth: 420, maxWidth: 600, maxHeight: 460, overflow: "auto", fontSize: 13, lineHeight: 1.6 }}>
          <AgentMarkdown
            text={digestModal?.markdown ?? ""}
            incomplete={false}
            onOpenLink={(href) => { void invoke("agent_runtime_open_url", { url: href }).catch(() => {}); }}
          />
        </div>
      </Modal>
    </div>
  );
}
