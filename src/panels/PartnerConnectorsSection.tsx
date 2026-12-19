import { invoke, isTauri } from "@tauri-apps/api/core";
import { CapabilityPanel } from "./CapabilityPanel";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button, CapsuleSelect, Modal, Switch } from "../../packages/ui/index.js";
import type {
  ConnectorEndpointStatus,
  ConnectorGroupPolicy,
  ConnectorGroupReplyMode,
  ConnectorIdentityKind,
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
import { tr, useI18n } from "../shared/i18n";
import { encodeQrDataUrl } from "../shared/qr-svg";
import { AgentMarkdown } from "./AgentMarkdown";
import dingtalkLogoUrl from "./assets/connectors/dingtalk.png";
import feishuLogoUrl from "./assets/connectors/feishu.svg";
import githubLogoUrl from "./assets/connectors/github.svg";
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
  endpointIdentityKind?: ConnectorIdentityKind;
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

type TrFn = typeof tr;

function getPlatformCatalog(t: TrFn): readonly ConnectorPlatformCatalogItem[] {
  return [
    {
      platform: "wechat",
      name: t("微信（个人号）", "WeChat (Personal)"),
      category: t("即时通讯", "Messaging"),
      tagline: t(
        "微信官方 iLink 协议，手机微信扫码登录即用，免公网接入 1 对 1 私聊对话与输入状态提示",
        "Official WeChat iLink protocol — scan with mobile WeChat to start 1-on-1 DMs and typing indicators without a public server.",
      ),
      capabilities: [t("扫码即用", "QR Sign-In"), t("1 对 1 私聊", "1-on-1 DM"), t("免公网部署", "No Public Server")],
    },
    {
      platform: "wecom",
      name: t("企业微信", "WeCom"),
      category: t("办公协作", "Team Collaboration"),
      tagline: t(
        "企业微信智能机器人 WebSocket 长连接，填写 Bot ID 与 Secret 免公网接入私聊与群聊",
        "WeCom Smart Bot via persistent WebSocket — enter Bot ID and Secret to connect DMs and group chats with no public server.",
      ),
      capabilities: [t("WebSocket 长连接", "WebSocket"), t("私聊 / 群聊", "DM & Groups"), t("流式思考反馈", "Streaming Status")],
    },
    {
      platform: "feishu",
      name: t("飞书 / Lark", "Feishu / Lark"),
      category: t("办公协作", "Team Collaboration"),
      tagline: t(
        "长连接免公网接入私聊与群聊，支持 @ 触发、旁听汇总与多伙伴同群接力",
        "Connect DMs and group chats via persistent connection with no public server — supports @mentions, digests, and multi-Partner group relay.",
      ),
      capabilities: [t("私聊 / 群聊", "DM & Groups"), t("观察汇总", "Observe & Digest"), t("同群接力", "Group Relay")],
    },
    {
      platform: "dingtalk",
      name: t("钉钉", "DingTalk"),
      category: t("办公协作", "Team Collaboration"),
      tagline: t(
        "Stream 模式直连企业群与单聊机器人，支持消息分诊与审批外发",
        "Connect directly to group and DM bots in Stream mode with message triage and outbound approval.",
      ),
      capabilities: [t("Stream 长连接", "Stream Mode"), t("观察汇总", "Observe & Digest"), t("审批外发", "Outbound Approval")],
    },
    {
      platform: "webhook",
      name: t("通用 Webhook", "Generic Webhook"),
      category: t("开放集成", "Open Integration"),
      tagline: t(
        "推送定时汇报与监听结果到 Slack、Discord、企业微信、n8n 或任意 HTTP 服务，支持 HMAC-SHA256 签名",
        "Push scheduled reports and alerts to Slack, Discord, WeCom, n8n, or any HTTP endpoint with optional HMAC-SHA256 signing.",
      ),
      capabilities: [t("Slack / Discord / 企微", "Slack / Discord / WeCom"), t("HMAC 签名", "HMAC Signing"), t("定时/监听直推", "Scheduled & Live Push")],
    },
  ];
}

function translateExternalCategory(category: string | undefined, t: TrFn): string {
  if (!category) return t("连接器插件", "Connector Plugin");
  if (category === "能力插件") return t("能力插件", "Plugins");
  return category;
}

function translateExternalCapability(cap: string, t: TrFn): string {
  switch (cap) {
    case "扫码接入": return t("扫码接入", "QR Sign-In");
    case "私聊 / 群聊": return t("私聊 / 群聊", "DM & Groups");
    case "私聊对话": return t("私聊对话", "DM");
    case "远程拍板": return t("远程拍板", "Remote Decision");
    case "支持托管服务": return t("支持托管服务", "Managed Service");
    case "长连接": return t("长连接", "Persistent Connection");
    case "定时拉取": return t("定时拉取", "Scheduled Pull");
    default: return cap;
  }
}

const WEBHOOK_LOGO_DATA_URL = `data:image/svg+xml;utf8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><rect width="24" height="24" rx="6" fill="#4F46E5"/><path d="M12 6a2.3 2.3 0 1 0 0 4.6A2.3 2.3 0 0 0 12 6Zm0 4.6v2.1m0 0-3.4 3.6m3.4-3.6 3.4 3.6M7.2 15.8a1.9 1.9 0 1 0 2.6.6m7-0.6a1.9 1.9 0 1 1-2.6.6" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
)}`;

const PLATFORM_LOGOS: Record<string, string> = {
  feishu: feishuLogoUrl,
  dingtalk: dingtalkLogoUrl,
  wechat: wechatLogoUrl,
  "ext:agent-wechat": wechatLogoUrl,
  "ext:keyline-connector-agent-wechat": wechatLogoUrl,
  wecom: wecomLogoUrl,
  github: githubLogoUrl,
  webhook: WEBHOOK_LOGO_DATA_URL,
};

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
  | { phase: "error"; message: string; stage: "begin" | "poll"; status?: "expired" | "denied" | "failed" };

function getPlatformLabels(t: TrFn): Record<string, string> {
  return {
    feishu: t("飞书 / Lark", "Feishu / Lark"),
    dingtalk: t("钉钉", "DingTalk"),
    wechat: t("微信（个人号）", "WeChat (Personal)"),
    wecom: t("企业微信", "WeCom"),
    github: "GitHub",
    webhook: t("通用 Webhook", "Generic Webhook"),
  };
}

function getPlatformShort(t: TrFn): Record<string, string> {
  return {
    desktop: t("本机", "Local"),
    feishu: t("飞书", "Feishu"),
    dingtalk: t("钉钉", "DingTalk"),
    wechat: t("微信", "WeChat"),
    wecom: t("企业微信", "WeCom"),
    github: "GitHub",
    webhook: "Webhook",
  };
}

function getStatusMeta(t: TrFn): Record<ConnectorEndpointStatus, { label: string; state: "ready" | "busy" | "warn" | "offline" }> {
  return {
    connected: { label: t("已连接", "Connected"), state: "ready" },
    connecting: { label: t("连接中", "Connecting"), state: "busy" },
    reconnecting: { label: t("重连中", "Reconnecting"), state: "warn" },
    error: { label: t("连接异常", "Error"), state: "warn" },
    idle: { label: t("待启动", "Idle"), state: "offline" },
    disabled: { label: t("已停用", "Disabled"), state: "offline" },
  };
}

function getModeLabels(t: TrFn): Record<ConnectorMode, string> {
  return {
    interactive: t("实时交互", "Interactive"),
    observe_and_digest: t("观察汇总", "Observe & Digest"),
    draft_and_approve: t("草稿待批", "Draft & Approve"),
    tool_only: t("仅工具", "Tools Only"),
  };
}

function getGroupReplyChoiceLabels(t: TrFn): Record<ConnectorGroupReplyMode | "disabled", string> {
  return {
    mention_only: t("仅被 @ 时回复", "Reply on @mention only"),
    smart_judge: t("智能判断是否回复", "Smart reply"),
    disabled: t("禁用群聊", "Disable group chats"),
  };
}

function getGroupReplyChoiceHints(t: TrFn): Record<ConnectorGroupReplyMode | "disabled", string> {
  return {
    mention_only: t("入群消息默认全量接入上下文，仅被 @ 时触发回复", "Ingests all group messages into context; replies only when @mentioned."),
    smart_judge: t("入群消息全量接入，被 @ 必回，其余消息每次先智能判断是否需要回复", "Ingests all group messages; always replies when @mentioned and smartly decides for other messages."),
    disabled: t("不接收也不回复任何群聊消息", "Does not receive or reply to any group messages."),
  };
}

function getGroupScopeLabels(t: TrFn): Record<"all" | "allowlist", string> {
  return {
    all: t("全部已加入的群", "All joined groups"),
    allowlist: t("仅白名单群", "Allowlisted groups only"),
  };
}

function resolveUiGroupReplyMode(scope: Pick<ConnectorScopePolicy, "groupPolicy" | "groupReplyMode">): ConnectorGroupReplyMode {
  if (scope.groupReplyMode === "smart_judge" || scope.groupReplyMode === "mention_only") {
    return scope.groupReplyMode;
  }
  return scope.groupPolicy === "all_messages" ? "smart_judge" : "mention_only";
}

function isPersonalAccountIm(
  meta?: ConnectorPlatformMeta,
  endpointIdentityKind?: ConnectorIdentityKind,
): boolean {
  if (meta?.role === "feed" || meta?.role === "account_bridge") return false;
  if (meta?.identities?.length) {
    return meta.identities.includes("user_oauth") && !meta.identities.includes("bot");
  }
  return endpointIdentityKind === "user_oauth";
}

function resolveEndpointIdentityKind(
  meta?: ConnectorPlatformMeta,
  existing?: ConnectorIdentityKind,
): ConnectorIdentityKind {
  if (meta?.identities?.length === 1) return meta.identities[0];
  if (existing && (!meta?.identities?.length || meta.identities.includes(existing))) {
    return existing;
  }
  return meta?.identities?.[0] ?? existing ?? "bot";
}

function getDmPolicyLabels(t: TrFn): Record<"owner_only" | "allowlist" | "open", string> {
  return {
    owner_only: t("仅本人私聊", "Owner only"),
    open: t("允许所有私聊", "Allow all DMs"),
    allowlist: t("仅白名单私聊", "Allowlisted DMs only"),
  };
}

function getPersonalDmPolicyLabels(t: TrFn): Record<"owner_only" | "allowlist" | "open", string> {
  return {
    open: t("允许所有好友私聊", "Allow all friend DMs"),
    allowlist: t("仅白名单好友私聊", "Allowlisted friends only"),
    owner_only: t("仅本人私聊（个人号会拦截他人）", "Owner only (blocks friends)"),
  };
}

function stripChannelDisplayPrefix(title: string): string {
  return title.replace(/^\[[^\]]+\]\s*/, "").trim() || title;
}

function getOutboundPolicyLabels(t: TrFn): Record<ConnectorOutboundPolicy, string> {
  return {
    require_approval: t("对外发送需审批（本人单聊直发）", "Require approval (auto-send in owner DM)"),
    auto_in_allowlist: t("允许自动发送（免审批）", "Auto-send without approval"),
    read_only: t("仅观察只读（禁止外发）", "Observe only (no outbound)"),
  };
}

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
  return tr("操作失败，请检查配置后重试。", "Operation failed. Check your configuration and try again.");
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
  const personalIm = isPersonalAccountIm(meta);
  const defaultLabel = isExt
    ? `${agentName} · ${meta?.name || platform.slice(4)}`
    : platform === "feishu"
      ? tr("{agentName} · 飞书机器人", "{agentName} · Feishu Bot", { agentName })
      : platform === "dingtalk"
        ? tr("{agentName} · 钉钉机器人", "{agentName} · DingTalk Bot", { agentName })
        : platform === "wechat"
          ? tr("{agentName} · 微信机器人", "{agentName} · WeChat Bot", { agentName })
          : platform === "wecom"
            ? tr("{agentName} · 企业微信机器人", "{agentName} · WeCom Bot", { agentName })
            : platform === "webhook"
              ? tr("{agentName} · Webhook 推送", "{agentName} · Webhook Push", { agentName })
              : tr("{agentName} · Reddit 监听", "{agentName} · Reddit Monitor", { agentName });
  return {
    platform,
    endpointIdentityKind: resolveEndpointIdentityKind(meta),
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
    pollIntervalSec: 120,
    webhookUrl: "",
    webhookSecret: "",
    webhookFormat: "generic",
    webhookPollUrl: "",
    ownerCanonicalIds: "",
    modes: isExt
      ? (extDefaults?.modes ?? (meta?.role === "feed" ? ["observe_and_digest"] : ["interactive", "observe_and_digest"]))
      : (platform === "webhook" ? ["observe_and_digest"] : ["interactive", "observe_and_digest"]),
    allowDm: isExt ? (extDefaults?.allowDm ?? true) : true,
    dmPolicy: isExt
      ? (extDefaults?.dmPolicy ?? (personalIm ? "open" : "owner_only"))
      : (platform === "wechat" ? "owner_only" : "open"),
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
    endpointIdentityKind: endpoint.identityKind,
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
  const { tr, locale } = useI18n();
  const platformCatalog = useMemo(() => getPlatformCatalog(tr), [tr]);
  const platformLabels = useMemo(() => getPlatformLabels(tr), [tr]);
  const platformShort = useMemo(() => getPlatformShort(tr), [tr]);
  const statusMeta = useMemo(() => getStatusMeta(tr), [tr]);
  const modeLabels = useMemo(() => getModeLabels(tr), [tr]);
  const groupReplyChoiceLabels = useMemo(() => getGroupReplyChoiceLabels(tr), [tr]);
  const groupReplyChoiceHints = useMemo(() => getGroupReplyChoiceHints(tr), [tr]);
  const groupScopeLabels = useMemo(() => getGroupScopeLabels(tr), [tr]);
  const dmPolicyLabels = useMemo(() => getDmPolicyLabels(tr), [tr]);
  const personalDmPolicyLabels = useMemo(() => getPersonalDmPolicyLabels(tr), [tr]);
  const outboundPolicyLabels = useMemo(() => getOutboundPolicyLabels(tr), [tr]);

  const [records, setRecords] = useState<PartnerConnectorRecord[]>([]);
  const [accessOpen, setAccessOpen] = useState(false);
  const [allEndpoints, setAllEndpoints] = useState<PlatformEndpointSummary[]>([]);
  const [platformCatalogMeta, setPlatformCatalogMeta] = useState<ConnectorPlatformMeta[]>([]);
  const [threads, setThreads] = useState<PartnerChannelThreadItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState<ConnectorFormState>(() => createEmptyForm("feishu", agentName || tr("伙伴", "Partner")));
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
        category: translateExternalCategory(m.category, tr),
        tagline: m.tagline,
        capabilities: m.capabilities.map((cap) => translateExternalCapability(cap, tr)),
      }));
    return [...platformCatalog, ...extItems];
  }, [platformCatalog, platformCatalogMeta, tr]);

  const getLogo = useCallback((platform: ConnectorPlatform) =>
    resolvePlatformLogoSrc(platform, catalogByPlatform, PLATFORM_LOGOS), [catalogByPlatform]);

  const getLabel = useCallback((platform: ConnectorPlatform) => {
    if (!isExternalPlatformId(platform) && platformLabels[platform]) {
      return platformLabels[platform];
    }
    return resolvePlatformDisplayLabel(platform, catalogByPlatform, platformLabels);
  }, [catalogByPlatform, platformLabels]);

  const getShort = useCallback((platform: "desktop" | ConnectorPlatform) => {
    if (platform === "desktop") return tr("本机", "Local");
    if (!isExternalPlatformId(platform) && platformShort[platform]) {
      return platformShort[platform];
    }
    return resolvePlatformShortLabel(platform, catalogByPlatform, platformShort);
  }, [catalogByPlatform, platformShort, tr]);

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
    const timer = window.setTimeout(() => {
      void workspaceRpc<ConnectorPlatformMeta[]>("connector_platforms_list")
        .then((catalog) => {
          if (Array.isArray(catalog)) setPlatformCatalogMeta(catalog);
        })
        .catch(() => {});
    }, 60);
    return () => window.clearTimeout(timer);
  }, [locale]);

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

  const qrCallbacksRef = useRef({
    catalogByPlatform,
    loadData,
  });
  qrCallbacksRef.current = {
    catalogByPlatform,
    loadData,
  };

  useEffect(() => {
    if (!shouldAutoFetchQr || !agentId) {
      setQrState({ phase: "idle" });
      return;
    }
    let cancelled = false;
    let timerId: number | null = null;
    let activeSessionId: string | null = null;
    const platform = form.platform;
    const extMeta = qrCallbacksRef.current.catalogByPlatform.get(platform);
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
                  : (polled.scanned
                    ? Math.max(1, Math.min(polled.intervalSeconds || 1, 2)) * 1000
                    : Math.max(2, polled.intervalSeconds || begun.intervalSeconds) * 1000);
                schedulePoll(nextMs);
                return;
              }
              activeSessionId = null;
              if (polled.status === "success") {
                setQrState({ phase: "success" });
                await qrCallbacksRef.current.loadData();
                if (!cancelled) {
                  timerId = window.setTimeout(() => {
                    if (!cancelled) setModalOpen(false);
                  }, 1050);
                }
                return;
              }
              setQrState({ phase: "error", stage: "poll", status: polled.status, message: polled.error });
            } catch (err) {
              activeSessionId = null;
              if (!cancelled) {
                setQrState({ phase: "error", stage: "poll", status: "failed", message: errorText(err) });
              }
            }
          }, delayMs);
        };
        schedulePoll(platform === "wechat" ? 500 : Math.max(1, begun.intervalSeconds) * 1000);
      } catch (err) {
        if (!cancelled) {
          setQrState({ phase: "error", stage: "begin", message: errorText(err) });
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
  }, [agentId, feishuRegion, form.platform, qrNonce, shouldAutoFetchQr]);

  const openCreateModal = (platform: ConnectorPlatform) => {
    const meta = catalogByPlatform.get(platform);
    setForm(createEmptyForm(platform, agentName || tr("伙伴", "Partner"), meta));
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
      const personalIm = isPersonalAccountIm(meta, ep.identityKind);
      await workspaceRpc("connector_upsert", {
        agentId,
        endpointId: ep.id,
        platform: ep.platform,
        identityKind: resolveEndpointIdentityKind(meta, ep.identityKind),
        label: ep.label,
        enabled: true,
        ...(transferFromOtherAgent ? { transferFromOtherAgent: true } : {}),
        modes: isExt
          ? (extDefaults?.modes ?? (meta?.role === "feed" ? ["observe_and_digest"] : ["interactive", "observe_and_digest"]))
          : (ep.platform === "webhook"
            ? ["observe_and_digest"]
            : ["interactive", "observe_and_digest"]),
        scope: {
          allowDm: isExt ? (extDefaults?.allowDm ?? true) : true,
          dmPolicy: isExt
            ? (extDefaults?.dmPolicy ?? (personalIm ? "open" : "owner_only"))
            : (ep.platform === "wechat" ? "owner_only" : "open"),
          groupPolicy: isExt ? (extDefaults?.groupPolicy ?? "disabled") : (ep.platform === "wechat" ? "disabled" : "mention_only"),
          groupReplyMode: isExt ? (extDefaults?.groupReplyMode ?? "mention_only") : "mention_only",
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

  const toggleMode = (mode: ConnectorMode) => {
    setForm((prev) => {
      const exists = prev.modes.includes(mode);
      const next = exists ? prev.modes.filter((m) => m !== mode) : [...prev.modes, mode];
      return { ...prev, modes: next.length ? next : ["interactive"] };
    });
  };

  const buildPayload = (): PartnerConnectorUpsertInput => {
    const ownerIds = splitCsv(form.ownerCanonicalIds);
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
            : undefined;

    return {
      ...(form.bindingId ? { bindingId: form.bindingId } : {}),
      ...(form.endpointId ? { endpointId: form.endpointId } : {}),
      agentId: agentId ?? "",
      platform: form.platform,
      identityKind: isExternalPlatformId(form.platform)
        ? resolveEndpointIdentityKind(extMeta, form.endpointIdentityKind)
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
  const activePlatformMeta = catalogByPlatform.get(form.platform);
  const isPersonalIm = isPersonalAccountIm(activePlatformMeta, form.endpointIdentityKind);
  const supportsGroupConfig = form.platform !== "webhook"
    && form.platform !== "wechat"
    && activePlatformMeta?.role !== "feed"
    && (!isExternalPlatformId(form.platform) || activePlatformMeta?.supportsGroups !== false);
  const activeDmPolicyLabels = isPersonalIm ? personalDmPolicyLabels : dmPolicyLabels;
  const allowChatIdSet = useMemo(() => new Set(splitCsv(form.allowChatIds)), [form.allowChatIds]);
  const allowlistThreadCandidates = useMemo(() => {
    const seen = new Set<string>();
    const list: PartnerChannelThreadItem[] = [];
    for (const th of activeModalThreads) {
      const chatId = th.externalChatId?.trim();
      if (!chatId || seen.has(chatId) || th.sourceKind === "owner_dm") continue;
      seen.add(chatId);
      list.push(th);
    }
    return list;
  }, [activeModalThreads]);

  const toggleAllowChatId = (chatId: string) => {
    const trimmed = chatId.trim();
    if (!trimmed) return;
    setForm((prev) => {
      const current = splitCsv(prev.allowChatIds);
      const exists = current.includes(trimmed);
      const next = exists
        ? current.filter((id) => id !== trimmed)
        : [...current, trimmed];
      return { ...prev, allowChatIds: next.join(", ") };
    });
  };

  const renderDmPolicyBlock = (idSuffix: string) => (
    <>
      <div className="pp-set-row">
        <div className="pp-set-copy">
          <label className="pp-set-label" htmlFor={`conn-dm-policy${idSuffix}`}>{tr("私聊策略", "DM Policy")}</label>
          <span className="pp-set-desc">
            {isPersonalIm
              ? (form.dmPolicy === "owner_only"
                ? tr("当前模式会拦截所有其他好友发来的私聊消息", "This mode blocks all incoming DMs from other contacts.")
                : form.dmPolicy === "allowlist"
                  ? tr("仅接收白名单中指定好友的私聊消息，其余联系人会被忽略", "Only receives DMs from allowlisted contacts; all other contacts are ignored.")
                  : tr("允许接收所有好友私聊消息（建议配合下方「外发审批：需审批」使用）", "Receives DMs from all contacts (pair with \"Require approval\" outbound policy for safety)."))
              : (form.dmPolicy === "owner_only" && splitCsv(form.ownerCanonicalIds).length === 0
                ? tr("提示：选择「仅本人私聊」需先填写上方本人标识，否则私聊不会触发", "Tip: \"Owner only\" requires an Owner ID above, otherwise DMs will not trigger.")
                : tr("控制哪些人的机器人单聊可以触发该伙伴", "Controls who can trigger this Partner via bot DM."))}
          </span>
        </div>
        <CapsuleSelect
          id={`conn-dm-policy${idSuffix}`}
          className="pp-set-select"
          variant="compact"
          selectedLabel={activeDmPolicyLabels[form.dmPolicy]}
          value={form.dmPolicy}
          onChange={(e) => setForm((prev) => ({
            ...prev,
            dmPolicy: e.target.value as "owner_only" | "allowlist" | "open",
          }))}
        >
          {isPersonalIm ? (
            <>
              <option value="open">{activeDmPolicyLabels.open}</option>
              <option value="allowlist">{activeDmPolicyLabels.allowlist}</option>
              <option value="owner_only">{activeDmPolicyLabels.owner_only}</option>
            </>
          ) : (
            <>
              <option value="owner_only">{activeDmPolicyLabels.owner_only}</option>
              <option value="open">{activeDmPolicyLabels.open}</option>
              <option value="allowlist">{activeDmPolicyLabels.allowlist}</option>
            </>
          )}
        </CapsuleSelect>
      </div>
      {isPersonalIm && form.dmPolicy === "owner_only" && (
        <div style={{ margin: "0 14px 10px" }}>
          <div className="kplugin-callout" data-tone="warn">
            <div className="kplugin-callout-head">
              <CalloutAlertIcon />
              <span>{tr("个人号模式提醒", "Personal Account Notice")}</span>
            </div>
            <div className="kplugin-callout-copy">
              {tr(
                "当前连接以你的个人账号登录，其他好友发来的消息发送者都不是本人。保持「仅本人私聊」会拦截全部好友私聊，建议改为「允许所有好友私聊」或「仅白名单好友私聊」。",
                "This connection signs in as your personal account, so messages from other contacts never match the owner ID. Keeping \"Owner only\" blocks all friend DMs — switch to \"Allow all friend DMs\" or \"Allowlisted friends only\".",
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );

  const renderAllowlistBlock = (idSuffix: string) => {
    const dmOnlyAllowlist = form.dmPolicy === "allowlist"
      && !(supportsGroupConfig && form.groupReplyChoice !== "disabled" && form.groupScope === "allowlist");
    return (
      <div className={allowlistThreadCandidates.length > 0 ? "pp-set-row pp-set-row-stack" : "pp-set-row"}>
        <div className={allowlistThreadCandidates.length > 0 ? "pp-set-row-stack-head" : "pp-set-copy"} style={allowlistThreadCandidates.length > 0 ? { width: "100%", alignItems: "center" } : undefined}>
          <div className="pp-set-copy" style={allowlistThreadCandidates.length > 0 ? { flex: "1 1 220px" } : undefined}>
            <label className="pp-set-label" htmlFor={`conn-allow-chats${idSuffix}`}>
              {isPersonalIm && dmOnlyAllowlist
                ? tr("白名单好友 / 会话 ID", "Allowlisted Friend / Chat IDs")
                : tr("白名单会话 ID", "Allowlisted Chat IDs")}
            </label>
            <span className="pp-set-desc">
              {splitCsv(form.allowChatIds).length === 0
                ? tr("必填：留空会拦截所有白名单范围内的消息，多个 ID 用逗号分隔", "Required: leaving this blank blocks all allowlisted chats. Separate multiple IDs with commas.")
                : isPersonalIm
                  ? tr("支持填写好友 ID 或群聊 ID，多个用逗号分隔（例如 wxid_xxx, 123@chatroom）", "Enter friend IDs or group IDs separated by commas (e.g. wxid_xxx, 123@chatroom)")
                  : tr("多个群/私聊 ID 用逗号分隔（例如 oc_xxx）", "Separate multiple group/DM IDs with commas (e.g. oc_xxx)")}
            </span>
          </div>
          {allowlistThreadCandidates.length > 0 && (
            <input
              id={`conn-allow-chats${idSuffix}`}
              type="text"
              className="pp-set-input pp-set-input-mono"
              placeholder={isPersonalIm ? "wxid_xxx, 123@chatroom" : "oc_xxx, oc_yyy"}
              value={form.allowChatIds}
              onChange={(e) => setForm((prev) => ({ ...prev, allowChatIds: e.target.value }))}
            />
          )}
        </div>
        {allowlistThreadCandidates.length === 0 ? (
          <input
            id={`conn-allow-chats${idSuffix}`}
            type="text"
            className="pp-set-input pp-set-input-mono"
            placeholder={isPersonalIm ? "wxid_xxx, 123@chatroom" : "oc_xxx, oc_yyy"}
            value={form.allowChatIds}
            onChange={(e) => setForm((prev) => ({ ...prev, allowChatIds: e.target.value }))}
          />
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span className="pp-set-hint">{tr("从已发现会话快速点选：", "Quick-add from discovered chats:")}</span>
            <div className="pp-set-pills" style={{ justifyContent: "flex-start" }}>
              {allowlistThreadCandidates.map((th) => {
                const chatId = th.externalChatId!;
                const selected = allowChatIdSet.has(chatId);
                const shortName = stripChannelDisplayPrefix(th.title || chatId);
                return (
                  <button
                    key={chatId}
                    type="button"
                    className="pp-set-pill"
                    aria-pressed={selected}
                    title={`${th.title} (${chatId})`}
                    onClick={() => toggleAllowChatId(chatId)}
                  >
                    {selected ? `✓ ${shortName}` : `+ ${shortName}`}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderOutboundRiskCallout = () => (
    isPersonalIm && form.dmPolicy === "open" && form.outboundPolicy === "auto_in_allowlist" ? (
      <div style={{ margin: "0 14px 10px" }}>
        <div className="kplugin-callout" data-tone="warn">
          <div className="kplugin-callout-head">
            <CalloutAlertIcon />
            <span>{tr("高风险组合：开放私聊 + 免审批自动发送", "High-Risk Combination: Open DMs + Auto-Send")}</span>
          </div>
          <div className="kplugin-callout-copy">
            {tr(
              "当前任意好友给你发私聊都会直接以你的个人账号自动发出回复。建议将「外发审批」设为「需审批」，或将「私聊策略」收窄为「仅白名单好友私聊」。",
              "Any contact who DMs you will receive an automatic reply sent from your personal account without approval. Set Outbound Approval to \"Require approval\" or restrict DM Policy to \"Allowlisted friends only\".",
            )}
          </div>
        </div>
      </div>
    ) : null
  );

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
            {reusableCount > 0
              ? tr("可选已有 ({count})", "Use existing ({count})", { count: reusableCount })
              : connectedCount > 0
                ? tr("+ 再添一个", "+ Add another")
                : tr("接入", "Connect")}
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
      {agentId && isTauri() && (
        <details className="pp-set-card kl-cap-settings" onToggle={(e) => setAccessOpen(e.currentTarget.open)}>
          <summary>{tr("应用账号与操作授权", "Application accounts and action grants")}</summary>
          {accessOpen && (
            <CapabilityPanel key={agentId} grantsOnly agentId={agentId} agentName={agentName}
              onOpenSettings={onOpenGlobalConnections} />
          )}
        </details>
      )}
      {/* Software-level shared bridge bar */}
      <div className="pp-set-card">
        <div className="pp-set-row" style={{ alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <div className="pp-set-copy">
            <span className="pp-set-label">{tr("软件级公共桥接", "App-Level Shared Bridges")}</span>
            <span className="pp-set-desc">
              {softwareSharedBridges.length > 0
                ? tr(
                    "已通过软件连接池自动共享：{bridges}。GitHub 读写与飞书文档可直接按需使用，无需重复绑定。",
                    "Automatically shared via the app connection pool: {bridges}. GitHub access and Feishu Docs can be used on demand without binding again.",
                    {
                      bridges: softwareSharedBridges
                        .map((s) => tr("{platform}（{label}）", "{platform} ({label})", {
                          platform: getShort(s.endpoint.platform),
                          label: s.endpoint.label,
                        }))
                        .join(tr("、", ", ")),
                    },
                  )
                : tr(
                    "所有外部账号与机器人均托管在软件层（支持同平台多实例）；在此绑定或解绑仅调整当前伙伴的聊天归属，不会删除底层连接与密钥。",
                    "All external accounts and bots are managed at the app level (multiple instances per platform supported). Binding or unbinding here only changes which Partner owns the chat and never deletes underlying connections or credentials.",
                  )}
            </span>
          </div>
          {onOpenGlobalConnections && (
            <Button variant="capsule" size="small" onClick={onOpenGlobalConnections}>
              {tr("管理全局连接", "Manage Global Connections")}
            </Button>
          )}
        </div>
      </div>

      {!agentId && (
        <div className="pp-set-card">
          <div className="pp-set-row">
            <div className="pp-set-copy">
              <span className="pp-set-label">{tr("先创建伙伴再接入外部平台", "Create Partner before adding connections")}</span>
              <span className="pp-set-desc">
                {tr(
                  "点击底部「创建伙伴」保存后，即可从下方平台列表中接入一个或多个外部渠道。密钥仅加密保存在系统钥匙串。",
                  "Click \"Create Partner\" at the bottom to save first, then connect one or more external platforms below. Credentials are stored encrypted in your system keychain.",
                )}
              </span>
            </div>
          </div>
        </div>
      )}

      {agentId && loading && records.length === 0 && (
        <div className="pp-set-card">
          <div className="pp-set-row">
            <span className="pp-set-desc">{tr("正在加载该伙伴的外部连接…", "Loading connections for this Partner…")}</span>
          </div>
        </div>
      )}

      {/* Group 1: 已接入 */}
      {agentId && records.length > 0 && (
        <div className="pp-set-section">
          <div className="pp-set-section-head pp-set-section-head-bar">
            <div className="pp-set-section-title-group">
              <h3>{tr("已接入", "Connected")}</h3>
              <span className="pp-set-count-tag">{records.length}</span>
            </div>
            <div className="pp-set-inline-actions">
              {totalUndigested > 0 && (
                <button
                  type="button"
                  className="pp-set-action-btn pp-set-head-btn"
                  onClick={() => { void handleDigest(); }}
                >
                  {tr("汇总动态 ({count})", "Digest ({count})", { count: totalUndigested })}
                </button>
              )}
              {unconnectedPlatforms.length > 0 && connectedPlatforms.map((item) => (
                <button
                  key={item.platform}
                  type="button"
                  className="pp-set-inline-btn"
                  onClick={() => openCreateModal(item.platform)}
                >
                  {tr("+ 添加{platform}", "+ Add {platform}", { platform: getShort(item.platform) })}
                </button>
              ))}
            </div>
          </div>

          <div className="pp-set-card pp-conn-live-card">
            {records.map((record) => {
              const st = statusMeta[record.endpoint.status] ?? statusMeta.idle;
              const busy = busyBindingId === record.binding.id;
              const liveState = record.binding.enabled ? st.state : "offline";
              const platformShort = getShort(record.endpoint.platform);
              const labelIncludesPlatform = record.endpoint.label.toLowerCase().includes(platformShort.toLowerCase());
              const recMeta = catalogByPlatform.get(record.endpoint.platform);
              const isChatPlatform = record.endpoint.platform !== "webhook" && recMeta?.role !== "feed";
              const recPersonalIm = isPersonalAccountIm(recMeta, record.endpoint.identityKind);
              const recSupportsGroups = record.endpoint.platform !== "wechat"
                && (!isExternalPlatformId(record.endpoint.platform) || recMeta?.supportsGroups !== false);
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
                            {record.binding.enabled ? st.label : tr("已停用", "Disabled")}
                          </span>
                          {connThreads.length > 0 && (
                            <>
                              <span className="pp-conn-live-stat" aria-hidden="true">·</span>
                              <button
                                type="button"
                                className="pp-conn-live-stat-btn"
                                onClick={() => openEditModal(record, "sessions")}
                              >
                                {connThreads.length === 1
                                  ? tr("{count} 个会话", "{count} session", { count: connThreads.length })
                                  : tr("{count} 个会话", "{count} sessions", { count: connThreads.length })}
                              </button>
                            </>
                          )}
                          {record.undigestedCount > 0 && (
                            <span className="pp-conn-live-stat">
                              {tr("· {count} 条待汇总", "· {count} pending digest", { count: record.undigestedCount })}
                            </span>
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
                          {record.endpoint.platform === "webhook" || catalogByPlatform.get(record.endpoint.platform)?.role === "feed"
                            ? tr("同步", "Sync")
                            : tr("重连", "Reconnect")}
                        </button>
                        <button
                          type="button"
                          className="pp-conn-act-btn pp-conn-act-btn-primary"
                          disabled={busy}
                          onClick={() => openEditModal(record)}
                        >
                          {tr("配置", "Configure")}
                        </button>
                        <button
                          type="button"
                          className="pp-conn-act-btn pp-conn-act-btn-subtle-danger"
                          disabled={busy}
                          title={tr("仅解除与当前伙伴的绑定，不会删除软件连接池里的机器人与密钥", "Unbinds from this Partner only without deleting the bot or credentials from the app connection pool")}
                          onClick={() => { void handleDelete(record.binding.id); }}
                        >
                          {tr("解绑", "Unbind")}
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

                  {record.binding.enabled && isChatPlatform && recPersonalIm && record.binding.scope.dmPolicy === "owner_only" && (
                    <div className="pp-conn-warn-banner">
                      {tr(
                        "当前为「仅本人私聊」，个人号收到的其他好友私聊消息会被全部拦截，可在「配置」中改为「允许所有好友私聊」或「仅白名单好友私聊」。",
                        "Set to \"Owner only\" on a personal account — incoming DMs from other contacts will all be blocked. Switch to \"Allow all friend DMs\" or \"Allowlisted friends only\" in Configure.",
                      )}
                    </div>
                  )}
                  {record.binding.enabled && isChatPlatform && record.binding.scope.dmPolicy === "allowlist" && !(record.binding.scope.allowChatIds?.length || record.binding.scope.allowSenderIds?.length) && (
                    <div className="pp-conn-warn-banner">
                      {tr(
                        "当前为「仅白名单私聊」但尚未填写任何好友/会话 ID，所有非本人私聊都会被忽略。",
                        "Set to \"Allowlisted DMs only\" with no contact or chat IDs configured — all non-owner DMs will be ignored.",
                      )}
                    </div>
                  )}
                  {record.binding.enabled && isChatPlatform && recPersonalIm && record.binding.scope.dmPolicy === "open" && record.binding.outboundPolicy === "auto_in_allowlist" && (
                    <div className="pp-conn-warn-banner">
                      {tr(
                        "当前对所有好友开放私聊且允许免审批自动发送，任意好友私聊都会直接以你的个人账号回复，建议在「配置」中开启外发审批或设置白名单。",
                        "Open to all friend DMs with auto-send enabled — any contact's DM will auto-reply from your personal account. Enable outbound approval or an allowlist in Configure.",
                      )}
                    </div>
                  )}
                  {record.binding.enabled && isChatPlatform && recSupportsGroups && !recPersonalIm && record.binding.scope.groupPolicy === "disabled" && (
                    <div className="pp-conn-warn-banner">
                      {tr(
                        "当前群聊回复已禁用，拉入群内 @ 机器人不会触发回复，可在「配置」中开启。",
                        "Group chat replies are currently disabled. @mentioning the bot in groups will not trigger replies. You can enable this in Configure.",
                      )}
                    </div>
                  )}
                  {record.binding.enabled && isChatPlatform && recSupportsGroups && record.binding.scope.groupPolicy === "allowlist" && !(record.binding.scope.allowChatIds?.length) && (
                    <div className="pp-conn-warn-banner">
                      {tr(
                        "当前为「仅白名单群」但尚未填写任何群 ID，所有群消息都会被忽略。",
                        "Set to \"Allowlisted groups only\" with no group IDs configured — all group messages will be ignored.",
                      )}
                    </div>
                  )}
                  {record.endpoint.lastError && record.binding.enabled && (
                    <div className="pp-conn-warn-banner">
                      {tr("最近异常：{error}", "Last error: {error}", { error: record.endpoint.lastError })}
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
                  ? tr("可接入平台", "Available Platforms")
                  : unconnectedPlatforms.length > 0
                    ? tr("未接入", "Not Connected")
                    : tr("添加更多连接", "Add More Connections")}
              </h3>
              <span className="pp-set-hint">
                {!agentId || records.length === 0
                  ? (effectiveCatalog.length === 1
                    ? tr("{count} 个平台", "{count} platform", { count: effectiveCatalog.length })
                    : tr("{count} 个平台", "{count} platforms", { count: effectiveCatalog.length }))
                  : unconnectedPlatforms.length > 0
                    ? (unconnectedPlatforms.length === 1
                      ? tr("{count} 个平台", "{count} platform", { count: unconnectedPlatforms.length })
                      : tr("{count} 个平台", "{count} platforms", { count: unconnectedPlatforms.length }))
                    : tr("支持同一伙伴挂载多个同平台机器人或账号", "A Partner can bind multiple bots or accounts on the same platform")}
              </span>
            </div>
            {records.length === 0 && (
              <span className="pp-set-hint">{tr("密钥仅加密保存在系统钥匙串", "Credentials are encrypted in your system keychain")}</span>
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
            title={form.bindingId
              ? tr("配置 {platform}", "Configure {platform}", { platform: getLabel(form.platform) })
              : tr("接入 {platform}", "Connect {platform}", { platform: getLabel(form.platform) })}
            closeLabel={tr("关闭", "Close")}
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
          <div className="kplugin-modal-actions">
            <Button variant="text" size="small" onClick={handleCloseConnectorModal}>
              {tr("关闭", "Close")}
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
                    ? (editTab === "sessions"
                      ? tr("该连接下已接入的群聊与私聊", "Connected group chats and DMs on this connection")
                      : tr("调整该连接的策略与凭证", "Adjust policies and credentials for this connection"))
                    : isExternalPlatformId(form.platform)
                      ? (catalogByPlatform.get(form.platform)?.tagline || tr("通过连接器插件接入", "Connect via connector plugin"))
                      : form.platform === "webhook"
                        ? tr("粘贴目标 Webhook URL 即可接收定时汇报与自动推送", "Paste a target Webhook URL to receive scheduled reports and automated pushes")
                          : form.platform === "wecom"
                            ? tr("填写企业微信智能机器人 Bot ID 与 Secret，WebSocket 长连接免公网直连", "Enter your WeCom Smart Bot ID and Secret to connect via persistent WebSocket with no public server")
                            : form.platform === "wechat"
                              ? tr("手机微信扫码确认即可自动获取凭证并启动 1 对 1 私聊长轮询", "Scan with mobile WeChat to automatically obtain credentials and start 1-on-1 DM long polling")
                              : tr("手机扫码即可自动创建机器人并连接", "Scan on your phone to automatically create and connect a bot")}
                </span>
              </div>
            </div>

            {showSessionsTab && (
              <div className="pp-set-pills" role="tablist" aria-label={tr("连接设置视图", "Connection settings view")}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={editTab === "settings"}
                  className="pp-set-pill"
                  aria-pressed={editTab === "settings"}
                  onClick={() => setEditTab("settings")}
                >
                  {tr("连接配置", "Configuration")}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={editTab === "sessions"}
                  className="pp-set-pill"
                  aria-pressed={editTab === "sessions"}
                  onClick={() => setEditTab("sessions")}
                >
                  {activeModalThreads.length > 0
                    ? tr("外部会话 ({count})", "Sessions ({count})", { count: activeModalThreads.length })
                    : tr("外部会话", "Sessions")}
                </button>
              </div>
            )}

            {!form.bindingId && (reusableEndpointsForModal.length > 0 || isQrPlatform(form.platform)) && (
              <div className="pp-set-pills" role="tablist" aria-label={tr("接入方式", "Connection method")}>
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
                    {tr("选择已有连接 ({count})", "Use Existing ({count})", { count: reusableEndpointsForModal.length })}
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
                    {tr("扫码新建", "QR Setup")}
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
                  {isQrPlatform(form.platform) ? tr("手动新建", "Manual Setup") : tr("新建连接", "New Connection")}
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
                    <span className="pp-set-label">{tr("暂无外部会话", "No external sessions yet")}</span>
                    <span className="pp-set-desc">
                      {form.platform === "feishu"
                        ? tr(
                            "把机器人拉入飞书群或开始私聊后会自动同步到这里；若刚拉群尚未显示，可点击下方「刷新群聊」。",
                            "Add the bot to a Feishu group or start a DM and it will sync here automatically. If a newly joined group hasn't appeared yet, click \"Refresh Groups\" below.",
                          )
                        : tr(
                            "在{platform}私聊或群内与该连接产生对话后，对应的会话会自动出现在这里。",
                            "Once you chat with this connection via {platform} DM or group, the session will appear here automatically.",
                            { platform: getShort(form.platform) },
                          )}
                    </span>
                  </div>
                </div>
              ) : (
                <>
                  <div className="pp-conn-modal-threads-hint">
                    {tr("各渠道独立上下文，共享长期记忆。点击任意会话直接进入对话。", "Each channel keeps its own context while sharing long-term memory. Click any session to open the conversation.")}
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
                          th.platform !== "desktop" ? catalogByPlatform.get(th.platform) : undefined,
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
                            title={tr(
                              "{tooltip}{chatId} · {count} 轮对话",
                              th.turnCount === 1 ? "{tooltip}{chatId} · {count} turn" : "{tooltip}{chatId} · {count} turns",
                              {
                                tooltip: badge.tooltip,
                                chatId: th.externalChatId ? ` (${th.externalChatId})` : "",
                                count: th.turnCount,
                              },
                            )}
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
                            <span className="pp-conn-thread-turns">
                              {th.turnCount === 1
                                ? tr("{count} 轮", "{count} turn", { count: th.turnCount })
                                : tr("{count} 轮", "{count} turns", { count: th.turnCount })}
                            </span>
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
                    {syncingChats ? tr("刷新中…", "Refreshing…") : tr("刷新群聊", "Refresh Groups")}
                  </Button>
                )}
                <Button variant="text" onClick={() => setModalOpen(false)}>{tr("关闭", "Close")}</Button>
              </div>
            </div>
          ) : !form.bindingId && setupMode === "existing" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <p className="pp-set-desc" style={{ margin: 0 }}>
                {tr(
                  "直接复用软件连接池中已接入的 {platform}，无需重复扫码或填密钥。",
                  "Reuse an existing {platform} connection from the app pool without scanning again or re-entering credentials.",
                  { platform: getLabel(form.platform) },
                )}
                {isImChatPlatform(form.platform) && tr(
                  "（每个 IM 机器人同时仅归属 1 个聊天伙伴，已被占用时可一键转绑）",
                  " (Each IM bot belongs to one Partner at a time; if already assigned, you can transfer it in one click.)",
                )}
              </p>
              <div className="pp-set-card pp-conn-live-card">
                {reusableEndpointsForModal.map((item) => {
                  const ep = item.endpoint;
                  const st = statusMeta[ep.status] ?? statusMeta.idle;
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
                                {ep.enabled ? st.label : tr("已停用", "Disabled")}
                              </span>
                              {occupiedByOther ? (
                                <span className="pp-conn-live-stat">
                                  {tr(
                                    "· 当前由「{names}」接管聊天",
                                    "· Currently handled by {names}",
                                    { names: otherHolders.map((b) => b.agentName).join(tr("、", ", ")) },
                                  )}
                                </span>
                              ) : (
                                <span className="pp-conn-live-stat">{tr("· 空闲可用", "· Available")}</span>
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
                            {saving
                              ? tr("绑定中…", "Binding…")
                              : occupiedByOther
                                ? tr("转绑给我", "Transfer Here")
                                : tr("绑定此连接", "Bind Connection")}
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
                  {tr("+ 改为新建连接", "+ Create New Connection")}
                </Button>
                <Button variant="text" size="small" onClick={() => setModalOpen(false)}>{tr("取消", "Cancel")}</Button>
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
                  <div className="kplugin-qr-form">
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
                  skipLabel={tr("我已在 Docker / 终端启动，直接获取二维码", "Already running in Docker / terminal — fetch QR code")}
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
                  <div className="kplugin-callout" data-tone="error">
                    <div className="kplugin-callout-head">
                      <CalloutAlertIcon tone="error" />
                      <span>
                        {qrState.stage === "poll"
                          ? qrState.status === "expired"
                            ? tr("登录二维码已过期", "Login QR code expired")
                            : qrState.status === "denied"
                              ? tr("已在手机端取消登录", "Login cancelled on phone")
                              : tr("扫码登录失败", "QR login failed")
                          : tr("获取登录二维码失败", "Failed to fetch QR code")}
                      </span>
                    </div>
                    <div className="kplugin-callout-copy">{qrState.message}</div>
                  </div>
                  <div style={{ display: "flex", justifyContent: "center", gap: 8 }}>
                    <Button variant="filled" size="small" onClick={() => setQrNonce((n) => n + 1)}>
                      {tr("重新生成二维码", "Regenerate QR Code")}
                    </Button>
                    <Button variant="text" size="small" onClick={() => setSetupMode("manual")}>
                      {tr("改用手动配置", "Configure Manually")}
                    </Button>
                  </div>
                </div>
              ) : (
              <div className="pp-conn-qr-frame" data-phase={qrState.phase}>
                {qrState.phase === "loading" || qrState.phase === "idle" ? (
                  <div className="pp-conn-qr-placeholder">
                    <span className="pp-set-hint">{tr("正在生成授权二维码…", "Generating authorization QR code…")}</span>
                  </div>
                ) : qrState.phase === "waiting" ? (
                  <img
                    className="pp-conn-qr-img"
                    src={qrState.qrDataUrl}
                    alt={tr("请使用{platform}扫描二维码", "Scan QR code with {platform}", { platform: getShort(form.platform) })}
                    draggable={false}
                  />
                ) : (
                  <div className="pp-conn-qr-placeholder pp-conn-qr-ok">
                    <span className="pp-conn-qr-check" aria-hidden="true">✓</span>
                    <span>{tr("已授权并完成接入", "Authorized and connected")}</span>
                  </div>
                )}
              </div>
              )}

              <div className="pp-conn-qr-copy">
                <p className="pp-conn-qr-lead">
                  {qrState.phase === "success"
                    ? tr("正在为「{agentName}」启动{platform}连接…", "Starting {platform} connection for \"{agentName}\"…", {
                        agentName: agentName || tr("伙伴", "Partner"),
                        platform: getShort(form.platform),
                      })
                    : form.platform === "wechat"
                      ? tr("打开手机微信扫一扫并点击确认，授权后自动绑定 1 对 1 私聊", "Scan with mobile WeChat and tap Confirm to automatically bind 1-on-1 DM")
                      : tr("打开手机{platform}扫一扫，确认后自动创建并完成绑定", "Scan with mobile {platform} and confirm to automatically create and bind the bot", {
                          platform: getShort(form.platform),
                        })}
                </p>

                {qrState.phase === "waiting" && (
                  <div className="pp-conn-qr-status">
                    <span className="pp-conn-qr-pulse" aria-hidden="true" />
                    <span>
                      {qrState.scanned
                        ? tr("已扫码，请在手机{platform}上点击确认…", "Scanned — tap Confirm in mobile {platform}…", {
                            platform: getShort(form.platform),
                          })
                        : tr("等待手机端扫码确认…", "Waiting for scan and confirmation…")}
                    </span>
                    {qrState.userCode && (
                      <span className="pp-conn-qr-code">{tr("校验码：{code}", "Code: {code}", { code: qrState.userCode })}</span>
                    )}
                    <button
                      type="button"
                      className="pp-set-inline-btn"
                      onClick={() => setQrNonce((n) => n + 1)}
                    >
                      {tr("刷新", "Refresh")}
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
                      {tr("飞书国内版", "Feishu (China)")}
                    </button>
                    <span className="pp-set-hint">·</span>
                    <button
                      type="button"
                      className="pp-set-inline-btn"
                      aria-pressed={feishuRegion === "lark"}
                      data-active={feishuRegion === "lark" || undefined}
                      onClick={() => setFeishuRegion("lark")}
                    >
                      {tr("Lark 国际版", "Lark (International)")}
                    </button>
                  </div>
                ) : (
                  <span className="pp-set-hint">{tr("凭证将自动加密存入系统钥匙串", "Credentials are automatically encrypted in your system keychain")}</span>
                )}

                <div className="pp-set-inline-actions">
                  {qrState.phase === "waiting" && form.platform !== "wechat" && Boolean(qrState.verificationUri) && (
                    <button
                      type="button"
                      className="pp-set-inline-btn"
                      onClick={() => handleOpenExternalUrl(qrState.verificationUri)}
                    >
                      {tr("在浏览器中打开 ↗", "Open in Browser ↗")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="pp-set-inline-btn"
                    onClick={() => setSetupMode("manual")}
                  >
                    {form.platform === "wechat"
                      ? tr("已有 Bot Token？手动填写", "Have a Bot Token? Enter manually")
                      : tr("已有 App ID？手动填写", "Have an App ID? Enter manually")}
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
                    <label className="pp-set-label" htmlFor="conn-label">{tr("连接名称", "Connection Name")}</label>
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
                        placeholder={form.hasExistingSecret
                          ? tr("已保存在系统钥匙串（留空不变）", "Saved in system keychain (leave blank to keep)")
                          : tr("填写飞书应用 App Secret", "Enter Feishu app App Secret")}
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
                        placeholder={form.hasExistingSecret
                          ? tr("已保存在系统钥匙串（留空不变）", "Saved in system keychain (leave blank to keep)")
                          : tr("填写钉钉应用 AppSecret", "Enter DingTalk app AppSecret")}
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
                        <span className="pp-set-desc">
                          {tr("微信 iLink 扫码登录签发的 bot_token，加密保存在系统钥匙串", "bot_token issued by WeChat iLink QR sign-in, encrypted in your system keychain")}
                        </span>
                      </div>
                      <input
                        id="conn-wx-token"
                        type="password"
                        className="pp-set-input pp-set-input-mono"
                        placeholder={form.hasExistingSecret
                          ? tr("已保存在系统钥匙串（留空不变）", "Saved in system keychain (leave blank to keep)")
                          : tr("粘贴微信 iLink bot_token", "Paste WeChat iLink bot_token")}
                        value={form.wechatBotToken}
                        onChange={(e) => setForm((prev) => ({ ...prev, wechatBotToken: e.target.value }))}
                      />
                    </div>
                    <div className="pp-set-row">
                      <div className="pp-set-copy">
                        <label className="pp-set-label" htmlFor="conn-wx-botid">{tr("Bot ID（可选）", "Bot ID (optional)")}</label>
                        <span className="pp-set-desc">
                          {tr("微信 iLink 分配的 ilink_bot_id，用于标识机器人实例", "ilink_bot_id assigned by WeChat iLink to identify this bot instance")}
                        </span>
                      </div>
                      <input
                        id="conn-wx-botid"
                        type="text"
                        className="pp-set-input pp-set-input-mono"
                        placeholder={tr("例如 xxx@im.bot（留空自动兼容）", "e.g. xxx@im.bot (auto-detected if blank)")}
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
                        <span className="pp-set-desc">
                          {tr("企业微信管理后台 → 智能机器人 → API 模式 → 长连接获取，无需公网域名", "Found in WeCom Admin Console → Smart Bot → API Mode → Persistent Connection (no public domain needed)")}
                        </span>
                      </div>
                      <input
                        id="conn-wc-botid"
                        type="text"
                        className="pp-set-input pp-set-input-mono"
                        placeholder={tr("例如 aibot_xxxxxxxxxxxx", "e.g. aibot_xxxxxxxxxxxx")}
                        value={form.wecomBotId}
                        onChange={(e) => setForm((prev) => ({ ...prev, wecomBotId: e.target.value }))}
                      />
                    </div>
                    <div className="pp-set-row">
                      <div className="pp-set-copy">
                        <label className="pp-set-label" htmlFor="conn-wc-secret">Secret</label>
                        <span className="pp-set-desc">
                          {tr("智能机器人长连接专用 Secret，加密存入系统钥匙串", "Smart Bot persistent connection Secret, encrypted in your system keychain")}
                        </span>
                      </div>
                      <input
                        id="conn-wc-secret"
                        type="password"
                        className="pp-set-input pp-set-input-mono"
                        placeholder={form.hasExistingSecret
                          ? tr("已保存在系统钥匙串（留空不变）", "Saved in system keychain (leave blank to keep)")
                          : tr("填写企业微信智能机器人 Secret", "Enter WeCom Smart Bot Secret")}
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
                        <span className="pp-set-desc">
                          {tr("支持 Slack / Discord / 企业微信 / n8n / 自定义 HTTP 接收地址", "Supports Slack, Discord, WeCom, n8n, or any custom HTTP endpoint")}
                        </span>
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
                      <label className="pp-set-label" htmlFor="conn-wh-format">{tr("消息载荷格式", "Payload Format")}</label>
                      <CapsuleSelect
                        id="conn-wh-format"
                        className="pp-set-select"
                        variant="compact"
                        selectedLabel={
                          form.webhookFormat === "slack" ? "Slack Incoming Webhook"
                            : form.webhookFormat === "discord" ? "Discord Webhook"
                              : form.webhookFormat === "wecom" ? tr("企业微信群机器人", "WeCom Group Bot")
                                : tr("通用 JSON（n8n / 自建）", "Generic JSON (n8n / Custom)")
                        }
                        value={form.webhookFormat}
                        onChange={(e) => setForm((prev) => ({
                          ...prev,
                          webhookFormat: e.target.value as ConnectorFormState["webhookFormat"],
                        }))}
                      >
                        <option value="generic">{tr("通用 JSON（n8n / 自建）", "Generic JSON (n8n / Custom)")}</option>
                        <option value="slack">Slack Incoming Webhook</option>
                        <option value="discord">Discord Webhook</option>
                        <option value="wecom">{tr("企业微信群机器人", "WeCom Group Bot")}</option>
                      </CapsuleSelect>
                    </div>
                    <div className="pp-set-row">
                      <div className="pp-set-copy">
                        <label className="pp-set-label" htmlFor="conn-wh-secret">{tr("签名密钥（可选）", "Signing Secret (optional)")}</label>
                        <span className="pp-set-desc">
                          {tr("填写后请求头自动附加 X-Keyline-Signature (HMAC-SHA256)，加密存入系统钥匙串", "Adds an X-Keyline-Signature (HMAC-SHA256) header when set; encrypted in your system keychain")}
                        </span>
                      </div>
                      <input
                        id="conn-wh-secret"
                        type="password"
                        className="pp-set-input pp-set-input-mono"
                        placeholder={form.hasExistingSecret
                          ? tr("已保存在系统钥匙串（留空不变）", "Saved in system keychain (leave blank to keep)")
                          : tr("留空不签名", "Leave blank to skip signing")}
                        value={form.webhookSecret}
                        onChange={(e) => setForm((prev) => ({ ...prev, webhookSecret: e.target.value }))}
                      />
                    </div>
                    <div className="pp-set-row">
                      <div className="pp-set-copy">
                        <label className="pp-set-label" htmlFor="conn-wh-poll">{tr("可选订阅源 URL（JSON 列表）", "Optional Feed URL (JSON list)")}</label>
                        <span className="pp-set-desc">
                          {tr("留空仅作推送通道；填写后按轮询间隔自动拉取外部动态", "Leave blank for push-only; when set, polls for external updates at the configured interval")}
                        </span>
                      </div>
                      <input
                        id="conn-wh-poll"
                        type="url"
                        className="pp-set-input pp-set-input-mono"
                        placeholder={tr("可选，例如 https://example.com/feed.json", "Optional, e.g. https://example.com/feed.json")}
                        value={form.webhookPollUrl}
                        onChange={(e) => setForm((prev) => ({ ...prev, webhookPollUrl: e.target.value }))}
                      />
                    </div>
                  </>
                )}

                {/* When editing an existing connection, expose core behavior settings directly */}
                {form.bindingId && (
                  <>
                    {form.platform === "wechat" && (
                      <div className="pp-set-row">
                        <div className="pp-set-copy">
                          <span className="pp-set-label">{tr("会话范围说明", "Chat Scope")}</span>
                          <span className="pp-set-desc">
                            {tr("个人微信 iLink 协议当前仅支持 1 对 1 私聊对话，不支持群聊接入", "Personal WeChat iLink currently supports 1-on-1 DMs only; group chats are not supported.")}
                          </span>
                        </div>
                      </div>
                    )}
                    {isPersonalIm && (
                      <>
                        {renderDmPolicyBlock("")}
                        {form.dmPolicy === "allowlist" && renderAllowlistBlock("")}
                      </>
                    )}
                    {supportsGroupConfig && (
                      <>
                        <div className="pp-set-row">
                          <div className="pp-set-copy">
                            <label className="pp-set-label" htmlFor="conn-group-policy">{tr("群聊回复", "Group Replies")}</label>
                            <span className="pp-set-desc">{groupReplyChoiceHints[form.groupReplyChoice]}</span>
                          </div>
                          <CapsuleSelect
                            id="conn-group-policy"
                            className="pp-set-select"
                            variant="compact"
                            selectedLabel={groupReplyChoiceLabels[form.groupReplyChoice]}
                            value={form.groupReplyChoice}
                            onChange={(e) => setForm((prev) => ({
                              ...prev,
                              groupReplyChoice: e.target.value as ConnectorGroupReplyMode | "disabled",
                            }))}
                          >
                            <option value="mention_only">{groupReplyChoiceLabels.mention_only}</option>
                            <option value="smart_judge">{groupReplyChoiceLabels.smart_judge}</option>
                            <option value="disabled">{groupReplyChoiceLabels.disabled}</option>
                          </CapsuleSelect>
                        </div>
                      </>
                    )}
                    <div className="pp-set-row">
                      <div className="pp-set-copy">
                        <label className="pp-set-label" htmlFor="conn-outbound-policy">{tr("外发审批", "Outbound Approval")}</label>
                        <span className="pp-set-desc">
                          {isPersonalIm
                            ? tr("以你的个人账号向好友或群发送回复时生效；建议保持「需审批」，避免未经确认自动以你的名义回复", "Applies when replying to friends or groups from your personal account. Keep \"Require approval\" to avoid unintended auto-replies.")
                            : tr("本人单聊默认直接回复；群聊与对外私聊按此处策略执行", "Owner DMs reply directly by default; group chats and external DMs follow this policy.")}
                        </span>
                      </div>
                      <CapsuleSelect
                        id="conn-outbound-policy"
                        className="pp-set-select"
                        variant="compact"
                        selectedLabel={outboundPolicyLabels[form.outboundPolicy]}
                        value={form.outboundPolicy}
                        onChange={(e) => setForm((prev) => ({ ...prev, outboundPolicy: e.target.value as ConnectorOutboundPolicy }))}
                      >
                        <option value="require_approval">{outboundPolicyLabels.require_approval}</option>
                        <option value="auto_in_allowlist">{outboundPolicyLabels.auto_in_allowlist}</option>
                        <option value="read_only">{outboundPolicyLabels.read_only}</option>
                      </CapsuleSelect>
                    </div>
                    {renderOutboundRiskCallout()}
                    {(form.platform === "feishu" || form.platform === "wechat" || form.platform === "wecom") && (
                      <div className="pp-set-row">
                        <div className="pp-set-copy">
                          <span className="pp-set-label">
                            {form.platform === "feishu"
                              ? tr("「在做了」表情反馈", "\"Working on it\" emoji reaction")
                              : form.platform === "wechat"
                                ? tr("「对方正在输入…」状态反馈", "\"Typing…\" indicator")
                                : tr("「思考中…」流式状态反馈", "\"Thinking…\" streaming status")}
                          </span>
                          <span className="pp-set-desc">
                            {form.platform === "feishu"
                              ? tr("接到消息开始工作时，自动给原消息挂上「在做了」表情，处理完成后取消", "Automatically adds a \"Working on it\" reaction to the incoming message while processing, and removes it when done.")
                              : form.platform === "wechat"
                                ? tr("接到私聊消息开始思考时，向手机微信发送「正在输入…」提示，回复完成后取消", "Sends a \"Typing…\" indicator to mobile WeChat while thinking, and clears it once the reply is sent.")
                                : tr("接到消息开始工作时，先在企业微信展示流式「思考中…」占位，完成后平滑更新为最终答复", "Shows a streaming \"Thinking…\" placeholder in WeCom while processing, then smoothly updates to the final reply.")}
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
                          <span className="pp-set-label">{tr("手机远程拍板", "Mobile Remote Decisions")}</span>
                          <span className="pp-set-desc">
                            {tr(
                              "所有审批默认由桌面端最先通知；超时未处理时统一转发至「设置 → 通知与提醒」指定的唯一渠道。",
                              "All approvals notify on desktop first by default. If unhandled after timeout, they are forwarded to the single channel configured in Settings → Notifications & Reminders.",
                            )}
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
                            {tr("前往设置 →", "Open Settings →")}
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
                    {form.bindingId
                      ? tr("高级与协作策略", "Advanced & Collaboration Policies")
                      : tr("高级选项（名称、域名与消息策略）", "Advanced Options (Name, Domain & Policies)")}
                  </span>
                  <span className="pp-set-task-trail">
                    <span className="pp-set-hint">{advancedOpen ? tr("收起", "Collapse") : tr("默认已优化", "Optimized defaults")}</span>
                    <span className="pp-set-chev" data-open={advancedOpen || undefined} aria-hidden="true">›</span>
                  </span>
                </button>

                {advancedOpen && (
                  <>
                    {!form.bindingId && (
                      <div className="pp-set-row">
                        <label className="pp-set-label" htmlFor="conn-label-adv">{tr("连接名称", "Connection Name")}</label>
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
                          <label className="pp-set-label" htmlFor="conn-fs-domain">{tr("服务域名", "Service Domain")}</label>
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
                            <label className="pp-set-label" htmlFor="conn-owner-ids">{tr("本人标识（open_id / union_id）", "Owner ID (open_id / union_id)")}</label>
                            <span className="pp-set-desc">{tr("用于识别本人私聊与跨渠道查历史", "Used to recognize owner DMs and look up cross-channel history")}</span>
                          </div>
                          <input
                            id="conn-owner-ids"
                            type="text"
                            className="pp-set-input pp-set-input-mono"
                            placeholder={tr("可选，如 ou_xxx", "Optional, e.g. ou_xxx")}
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
                            placeholder={tr("留空默认与 Client ID 一致", "Defaults to Client ID if blank")}
                            value={form.robotCode}
                            onChange={(e) => setForm((prev) => ({ ...prev, robotCode: e.target.value }))}
                          />
                        </div>
                        <div className="pp-set-row">
                          <label className="pp-set-label" htmlFor="conn-dt-owner">{tr("本人 staffId", "Owner staffId")}</label>
                          <input
                            id="conn-dt-owner"
                            type="text"
                            className="pp-set-input pp-set-input-mono"
                            placeholder={tr("可选，用于识别本人身份", "Optional, used to identify the owner")}
                            value={form.ownerCanonicalIds}
                            onChange={(e) => setForm((prev) => ({ ...prev, ownerCanonicalIds: e.target.value }))}
                          />
                        </div>
                      </>
                    )}

                    {form.platform === "wechat" && (
                      <>
                        <div className="pp-set-row">
                          <label className="pp-set-label" htmlFor="conn-wx-domain">{tr("iLink 服务地址", "iLink Service URL")}</label>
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
                            <label className="pp-set-label" htmlFor="conn-wx-owner">{tr("本人微信 iLink ID", "Owner WeChat iLink ID")}</label>
                            <span className="pp-set-desc">{tr("扫码登录时会自动填入，用于识别本人单聊免审批", "Auto-filled on QR sign-in; allows owner DMs to bypass approval")}</span>
                          </div>
                          <input
                            id="conn-wx-owner"
                            type="text"
                            className="pp-set-input pp-set-input-mono"
                            placeholder={tr("可选，如 xxx@im.wechat", "Optional, e.g. xxx@im.wechat")}
                            value={form.ownerCanonicalIds}
                            onChange={(e) => setForm((prev) => ({ ...prev, ownerCanonicalIds: e.target.value }))}
                          />
                        </div>
                      </>
                    )}

                    {form.platform === "wecom" && (
                      <>
                        <div className="pp-set-row">
                          <label className="pp-set-label" htmlFor="conn-wc-ws">{tr("WebSocket 长连接地址", "WebSocket Endpoint URL")}</label>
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
                            <label className="pp-set-label" htmlFor="conn-wc-owner">{tr("本人企业微信 UserID", "Owner WeCom UserID")}</label>
                            <span className="pp-set-desc">{tr("用于识别本人单聊与跨渠道查历史", "Used to recognize owner DMs and look up cross-channel history")}</span>
                          </div>
                          <input
                            id="conn-wc-owner"
                            type="text"
                            className="pp-set-input pp-set-input-mono"
                            placeholder={tr("可选，如 ZhangSan", "Optional, e.g. ZhangSan")}
                            value={form.ownerCanonicalIds}
                            onChange={(e) => setForm((prev) => ({ ...prev, ownerCanonicalIds: e.target.value }))}
                          />
                        </div>
                      </>
                    )}

                    <div className="pp-set-row">
                      <span className="pp-set-label">{tr("工作模式", "Working Modes")}</span>
                      <div className="pp-set-pills">
                        {CONFIGURABLE_MODES.map((mode) => (
                          <button
                            key={mode}
                            type="button"
                            className="pp-set-pill"
                            aria-pressed={form.modes.includes(mode)}
                            onClick={() => toggleMode(mode)}
                          >
                            {modeLabels[mode]}
                          </button>
                        ))}
                      </div>
                    </div>

                    {!form.bindingId && (
                      <>
                        {supportsGroupConfig && (
                          <div className="pp-set-row">
                            <div className="pp-set-copy">
                              <label className="pp-set-label" htmlFor="conn-group-policy-adv">{tr("群聊回复", "Group Replies")}</label>
                              <span className="pp-set-desc">{groupReplyChoiceHints[form.groupReplyChoice]}</span>
                            </div>
                            <CapsuleSelect
                              id="conn-group-policy-adv"
                              className="pp-set-select"
                              variant="compact"
                              selectedLabel={groupReplyChoiceLabels[form.groupReplyChoice]}
                              value={form.groupReplyChoice}
                              onChange={(e) => setForm((prev) => ({
                                ...prev,
                                groupReplyChoice: e.target.value as ConnectorGroupReplyMode | "disabled",
                              }))}
                            >
                              <option value="mention_only">{groupReplyChoiceLabels.mention_only}</option>
                              <option value="smart_judge">{groupReplyChoiceLabels.smart_judge}</option>
                              <option value="disabled">{groupReplyChoiceLabels.disabled}</option>
                            </CapsuleSelect>
                          </div>
                        )}
                        <div className="pp-set-row">
                          <div className="pp-set-copy">
                            <label className="pp-set-label" htmlFor="conn-outbound-policy-adv">{tr("外发审批", "Outbound Approval")}</label>
                            <span className="pp-set-desc">
                              {isPersonalIm
                                ? tr("以你的个人账号向好友或群发送回复时生效；建议保持「需审批」，避免未经确认自动以你的名义回复", "Applies when replying to friends or groups from your personal account. Keep \"Require approval\" to avoid unintended auto-replies.")
                                : tr("本人单聊默认直接回复；群聊与对外私聊按此处策略执行", "Owner DMs reply directly by default; group chats and external DMs follow this policy.")}
                            </span>
                          </div>
                          <CapsuleSelect
                            id="conn-outbound-policy-adv"
                            className="pp-set-select"
                            variant="compact"
                            selectedLabel={outboundPolicyLabels[form.outboundPolicy]}
                            value={form.outboundPolicy}
                            onChange={(e) => setForm((prev) => ({ ...prev, outboundPolicy: e.target.value as ConnectorOutboundPolicy }))}
                          >
                            <option value="require_approval">{outboundPolicyLabels.require_approval}</option>
                            <option value="auto_in_allowlist">{outboundPolicyLabels.auto_in_allowlist}</option>
                            <option value="read_only">{outboundPolicyLabels.read_only}</option>
                          </CapsuleSelect>
                        </div>
                        {renderOutboundRiskCallout()}
                        {(form.platform === "feishu" || form.platform === "wechat" || form.platform === "wecom") && (
                          <div className="pp-set-row">
                            <div className="pp-set-copy">
                              <span className="pp-set-label">
                                {form.platform === "feishu"
                                  ? tr("「在做了」表情反馈", "\"Working on it\" emoji reaction")
                                  : form.platform === "wechat"
                                    ? tr("「对方正在输入…」状态反馈", "\"Typing…\" indicator")
                                    : tr("「思考中…」流式状态反馈", "\"Thinking…\" streaming status")}
                              </span>
                              <span className="pp-set-desc">
                                {form.platform === "feishu"
                                  ? tr("接到消息开始工作时，自动给原消息挂上「在做了」表情，处理完成后取消", "Automatically adds a \"Working on it\" reaction to the incoming message while processing, and removes it when done.")
                                  : form.platform === "wechat"
                                    ? tr("接到私聊消息开始思考时，向手机微信发送「正在输入…」提示，回复完成后取消", "Sends a \"Typing…\" indicator to mobile WeChat while thinking, and clears it once the reply is sent.")
                                    : tr("接到消息开始工作时，先在企业微信展示流式「思考中…」占位，完成后平滑更新为最终答复", "Shows a streaming \"Thinking…\" placeholder in WeCom while processing, then smoothly updates to the final reply.")}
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
                              <span className="pp-set-label">{tr("手机远程拍板", "Mobile Remote Decisions")}</span>
                              <span className="pp-set-desc">
                                {tr(
                                  "所有审批默认由桌面端最先通知；超时未处理时统一转发至「设置 → 通知与提醒」指定的唯一渠道。",
                                  "All approvals notify on desktop first by default. If unhandled after timeout, they are forwarded to the single channel configured in Settings → Notifications & Reminders.",
                                )}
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
                                {tr("前往设置 →", "Open Settings →")}
                              </Button>
                            )}
                          </div>
                        )}
                      </>
                    )}

                    {form.platform !== "webhook" && activePlatformMeta?.role !== "feed" && (
                      <>
                        {supportsGroupConfig && form.groupReplyChoice !== "disabled" && (
                          <div className="pp-set-row">
                            <div className="pp-set-copy">
                              <label className="pp-set-label" htmlFor="conn-group-scope">{tr("群聊接入范围", "Group Scope")}</label>
                              <span className="pp-set-desc">
                                {tr("控制哪些群的消息允许接入该伙伴（与上方回复方式互不冲突）", "Controls which groups can reach this Partner (independent of the reply mode above).")}
                              </span>
                            </div>
                            <CapsuleSelect
                              id="conn-group-scope"
                              className="pp-set-select"
                              variant="compact"
                              selectedLabel={groupScopeLabels[form.groupScope]}
                              value={form.groupScope}
                              onChange={(e) => setForm((prev) => ({
                                ...prev,
                                groupScope: e.target.value as "all" | "allowlist",
                              }))}
                            >
                              <option value="all">{groupScopeLabels.all}</option>
                              <option value="allowlist">{groupScopeLabels.allowlist}</option>
                            </CapsuleSelect>
                          </div>
                        )}
                        {!(form.bindingId && isPersonalIm) && renderDmPolicyBlock("-adv")}
                        {((supportsGroupConfig && form.groupReplyChoice !== "disabled" && form.groupScope === "allowlist")
                          || (form.dmPolicy === "allowlist" && !(form.bindingId && isPersonalIm)))
                          && !(form.bindingId && isPersonalIm && form.dmPolicy === "allowlist")
                          && renderAllowlistBlock("-adv")}
                        {supportsGroupConfig && (
                          <div className="pp-set-row">
                            <div className="pp-set-copy">
                              <span className="pp-set-label">{tr("同群多伙伴有限跳数接力", "Bounded Multi-Partner Group Relay")}</span>
                              <span className="pp-set-desc">
                                {tr("允许被 @ 后走内部协作，或限跳在群内 @ 同群其他伙伴接力", "Allows collaborating internally when @mentioned, or relaying to other Partners in the same group up to the hop limit.")}
                              </span>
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
                                  selectedLabel={form.maxGroupRelayHops === 1
                                    ? tr("最多 {count} 跳", "Max {count} hop", { count: form.maxGroupRelayHops })
                                    : tr("最多 {count} 跳", "Max {count} hops", { count: form.maxGroupRelayHops })}
                                  value={String(form.maxGroupRelayHops)}
                                  onChange={(e) => setForm((prev) => ({ ...prev, maxGroupRelayHops: Number(e.target.value) || 2 }))}
                                >
                                  <option value="1">{tr("最多 1 跳", "Max 1 hop")}</option>
                                  <option value="2">{tr("最多 2 跳", "Max 2 hops")}</option>
                                  <option value="3">{tr("最多 3 跳", "Max 3 hops")}</option>
                                </CapsuleSelect>
                              )}
                            </div>
                          </div>
                        )}
                      </>
                    )}

                    <div className="pp-set-row">
                      <div className="pp-set-copy">
                        <label className="pp-set-label" htmlFor="conn-urgent-kw">{tr("紧急分诊关键词", "Urgent Triage Keywords")}</label>
                        <span className="pp-set-desc">{tr("命中后直接高优提醒，逗号分隔", "Triggers high-priority alerts on match; comma-separated.")}</span>
                      </div>
                      <input
                        id="conn-urgent-kw"
                        type="text"
                        className="pp-set-input"
                        placeholder={tr("故障, 线上, 告警, urgent", "outage, prod, alert, urgent")}
                        value={form.urgentKeywords}
                        onChange={(e) => setForm((prev) => ({ ...prev, urgentKeywords: e.target.value }))}
                      />
                    </div>

                    {(form.platform === "webhook" && Boolean(form.webhookPollUrl.trim())) && (
                      <div className="pp-set-row">
                        <label className="pp-set-label" htmlFor="conn-poll-sec">{tr("轮询间隔（秒）", "Poll Interval (seconds)")}</label>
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
                  {testing ? tr("测试中…", "Testing…") : tr("测试连接", "Test Connection")}
                </Button>
                <div className="pp-conn-modal-actions-right">
                  <Button variant="text" disabled={saving} onClick={() => setModalOpen(false)}>{tr("取消", "Cancel")}</Button>
                  <Button variant="filled" className="agent-modal-primary" disabled={saving} onClick={() => { void handleSave(); }}>
                    {saving ? tr("连接中…", "Connecting…") : form.bindingId ? tr("保存设置", "Save Settings") : tr("立即接入", "Connect Now")}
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
        title={digestModal?.title ?? tr("跨平台动态汇总", "Cross-Platform Activity Digest")}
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
