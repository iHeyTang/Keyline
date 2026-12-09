import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, CapsuleSelect, Modal, Switch } from "../../packages/ui/index.js";
import type {
  ConnectorEndpointStatus,
  ConnectorGroupPolicy,
  ConnectorMode,
  ConnectorOutboundPolicy,
  ConnectorPlatform,
  ConnectorVerifyResult,
  PartnerConnectorRecord,
  PartnerConnectorUpsertInput,
} from "../../packages/agent/protocol.ts";

interface PartnerChannelThreadItem {
  channelId: string;
  title: string;
  platform: "desktop" | ConnectorPlatform;
  sourceKind: string;
  trustScope: string;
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
  // Reddit
  redditMode: "rss" | "oauth";
  redditClientId: string;
  redditClientSecret: string;
  redditRefreshToken: string;
  subreddits: string;
  keywords: string;
  pollIntervalSec: number;
  // Policies
  ownerCanonicalIds: string;
  modes: ConnectorMode[];
  allowDm: boolean;
  dmPolicy: "owner_only" | "allowlist" | "open";
  groupPolicy: ConnectorGroupPolicy;
  allowChatIds: string;
  outboundPolicy: ConnectorOutboundPolicy;
  allowInternalCollab: boolean;
  allowInGroupRelay: boolean;
  maxGroupRelayHops: number;
  triageEnabled: boolean;
  notifyOnUrgency: "P0" | "P1";
  urgentKeywords: string;
  hasExistingSecret: boolean;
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
];

function renderPlatformIcon(platform: ConnectorPlatform) {
  switch (platform) {
    case "feishu":
      return (
        <svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path
            d="M3.4 5.2 10.6 9.3 7.9 14.9 3.4 9.6V5.2Z"
            fill="currentColor"
            opacity="0.88"
          />
          <path
            d="M16.8 6.4 10.6 9.3 8.1 14.9c2.5.4 5.2-.5 7.1-2.5 1.1-1.2 1.7-2.8 1.6-6Z"
            fill="currentColor"
          />
        </svg>
      );
    case "dingtalk":
      return (
        <svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <path
            d="M16.6 6.7c-.2-.5-.8-.7-1.4-.5-1.7.5-4.3.7-6.6-.2C6.8 5.2 5.3 4 4.3 3.2c-.4-.3-1 .1-.8.6.5 1.8 1.8 4 4.2 5.1-1.2.1-2.4-.1-3.4-.5-.5-.2-.9.3-.6.8 1 1.6 2.9 2.7 5.2 2.9l-.9 4.2c-.1.4.4.7.7.4l4.7-4.7c.3-.3.1-.8-.3-.8h-1.8l3.7-2.7c.9-.6 1.9-1.1 1.6-1.8Z"
            fill="currentColor"
          />
        </svg>
      );
    case "reddit":
      return (
        <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="10" cy="11.4" r="5.1" />
          <path d="M10 6.3 11.4 3l3.1.8" />
          <circle cx="15.3" cy="4.1" r="1" fill="currentColor" stroke="none" />
          <circle cx="8.1" cy="10.9" r="0.9" fill="currentColor" stroke="none" />
          <circle cx="11.9" cy="10.9" r="0.9" fill="currentColor" stroke="none" />
          <path d="M8.1 13.3c.6.5 1.2.7 1.9.7s1.3-.2 1.9-.7" />
        </svg>
      );
  }
}

const PLATFORM_LABELS: Record<ConnectorPlatform, string> = {
  feishu: "飞书 / Lark",
  dingtalk: "钉钉",
  reddit: "Reddit",
};

const PLATFORM_SHORT: Record<"desktop" | ConnectorPlatform, string> = {
  desktop: "本机",
  feishu: "飞书",
  dingtalk: "钉钉",
  reddit: "Reddit",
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

const GROUP_POLICY_LABELS: Record<ConnectorGroupPolicy, string> = {
  mention_only: "群内仅 @ 提及触发",
  all_messages: "群内全量旁听（需开通群消息权限）",
  allowlist: "仅允许白名单群",
  disabled: "禁用群聊",
};

const OUTBOUND_POLICY_LABELS: Record<ConnectorOutboundPolicy, string> = {
  require_approval: "外发前经我审批（推荐）",
  auto_in_allowlist: "允许策略内自动发送",
  read_only: "仅观察只读（禁止外发）",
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

function createEmptyForm(platform: ConnectorPlatform, agentName: string): ConnectorFormState {
  const defaultLabel = platform === "feishu"
    ? `${agentName} · 飞书机器人`
    : platform === "dingtalk"
      ? `${agentName} · 钉钉机器人`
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
    redditMode: "rss",
    redditClientId: "",
    redditClientSecret: "",
    redditRefreshToken: "",
    subreddits: "LocalLLaMA",
    keywords: "",
    pollIntervalSec: 120,
    ownerCanonicalIds: "",
    modes: platform === "reddit" ? ["observe_and_digest"] : ["interactive", "observe_and_digest"],
    allowDm: true,
    dmPolicy: "owner_only",
    groupPolicy: "mention_only",
    allowChatIds: "",
    outboundPolicy: "require_approval",
    allowInternalCollab: true,
    allowInGroupRelay: true,
    maxGroupRelayHops: 2,
    triageEnabled: true,
    notifyOnUrgency: "P0",
    urgentKeywords: "",
    hasExistingSecret: false,
  };
}

function formFromRecord(record: PartnerConnectorRecord): ConnectorFormState {
  const { binding, endpoint } = record;
  return {
    bindingId: binding.id,
    endpointId: endpoint.id,
    platform: endpoint.platform,
    label: endpoint.label,
    enabled: binding.enabled,
    appId: endpoint.platform === "feishu" ? (endpoint.externalAppId ?? "") : "",
    appSecret: "",
    feishuDomain: endpoint.config.domain || "https://open.feishu.cn",
    clientId: endpoint.platform === "dingtalk" ? (endpoint.externalAppId ?? "") : "",
    clientSecret: "",
    robotCode: endpoint.config.robotCode ?? "",
    redditMode: endpoint.identityKind === "user_oauth" && !endpoint.config.useRssFallback ? "oauth" : "rss",
    redditClientId: endpoint.platform === "reddit" ? (endpoint.externalAppId ?? "") : "",
    redditClientSecret: "",
    redditRefreshToken: "",
    subreddits: (endpoint.config.subreddits ?? binding.scope.subreddits ?? []).join(", "),
    keywords: (binding.scope.keywords ?? endpoint.config.keywords ?? []).join(", "),
    pollIntervalSec: binding.scope.pollIntervalSec ?? endpoint.config.pollIntervalSec ?? 120,
    ownerCanonicalIds: (binding.scope.ownerCanonicalIds ?? endpoint.config.ownerCanonicalIds ?? []).join(", "),
    modes: binding.modes.length ? binding.modes : ["interactive"],
    allowDm: binding.scope.allowDm,
    dmPolicy: binding.scope.dmPolicy,
    groupPolicy: binding.scope.groupPolicy,
    allowChatIds: (binding.scope.allowChatIds ?? []).join(", "),
    outboundPolicy: binding.outboundPolicy,
    allowInternalCollab: binding.relayPolicy.allowInternalCollab,
    allowInGroupRelay: binding.relayPolicy.allowInGroupRelay,
    maxGroupRelayHops: binding.relayPolicy.maxGroupRelayHops,
    triageEnabled: binding.triagePolicy.enabled,
    notifyOnUrgency: binding.triagePolicy.notifyOnUrgency,
    urgentKeywords: (binding.triagePolicy.urgentKeywords ?? []).join(", "),
    hasExistingSecret: Boolean(endpoint.hasSecret),
  };
}

export function PartnerConnectorsSection({
  agentId,
  agentName,
  onOpenChannel,
  onCountChange,
}: {
  agentId?: string;
  agentName: string;
  onOpenChannel?: (channelId: string) => void;
  onCountChange?: (count: number) => void;
}) {
  const [records, setRecords] = useState<PartnerConnectorRecord[]>([]);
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

  const loadData = useCallback(async () => {
    if (!agentId) {
      setRecords([]);
      setThreads([]);
      return;
    }
    setLoading(true);
    try {
      const [list, chanList] = await Promise.all([
        workspaceRpc<PartnerConnectorRecord[]>("connectors_list", { agentId }).catch(() => []),
        workspaceRpc<PartnerChannelThreadItem[]>("connector_channels_list", { agentId }).catch(() => []),
      ]);
      const nextRecords = Array.isArray(list) ? list : [];
      setRecords(nextRecords);
      onCountChange?.(nextRecords.length);
      setThreads(Array.isArray(chanList) ? chanList.filter((c) => c.platform !== "desktop") : []);
    } finally {
      setLoading(false);
    }
  }, [agentId, onCountChange]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const openCreateModal = (platform: ConnectorPlatform) => {
    setForm(createEmptyForm(platform, agentName || "伙伴"));
    setTestResult(null);
    setModalError(null);
    setModalOpen(true);
  };

  const openEditModal = (record: PartnerConnectorRecord) => {
    setForm(formFromRecord(record));
    setTestResult(null);
    setModalError(null);
    setModalOpen(true);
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
    } else if (form.platform === "reddit" && form.redditMode === "oauth") {
      if (form.redditClientId.trim()) secrets.redditClientId = form.redditClientId.trim();
      if (form.redditClientSecret.trim()) secrets.redditClientSecret = form.redditClientSecret.trim();
      if (form.redditRefreshToken.trim()) secrets.redditRefreshToken = form.redditRefreshToken.trim();
    }

    const externalAppId = form.platform === "feishu"
      ? form.appId.trim()
      : form.platform === "dingtalk"
        ? form.clientId.trim()
        : form.redditMode === "oauth"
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
      label: form.label.trim() || `${agentName} · ${PLATFORM_LABELS[form.platform]}`,
      enabled: form.enabled,
      ...(externalAppId ? { externalAppId } : {}),
      config: {
        ...(form.platform === "feishu" && form.feishuDomain.trim() ? { domain: form.feishuDomain.trim() } : {}),
        ...(form.platform === "dingtalk" && form.robotCode.trim() ? { robotCode: form.robotCode.trim() } : {}),
        ...(form.platform === "reddit" ? {
          useRssFallback: form.redditMode === "rss",
          subreddits,
          keywords,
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
        groupPolicy: form.groupPolicy,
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
    () => PLATFORM_CATALOG.filter((item) => (connectedCountByPlatform.get(item.platform) ?? 0) > 0),
    [connectedCountByPlatform],
  );
  const unconnectedPlatforms = useMemo(
    () => PLATFORM_CATALOG.filter((item) => (connectedCountByPlatform.get(item.platform) ?? 0) === 0),
    [connectedCountByPlatform],
  );

  const renderPlatformTile = (item: ConnectorPlatformCatalogItem, connectedCount = 0) => {
    const disabled = !agentId;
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
              {renderPlatformIcon(item.platform)}
            </span>
            <div className="pp-conn-tile-titles">
              <span className="pp-conn-tile-name">{item.name}</span>
              <span className="pp-conn-tile-cat">{item.category}</span>
            </div>
          </div>
          <span className="pp-conn-tile-cta">
            {connectedCount > 0 ? `+ 再添一个` : "接入"}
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
                  + 再添{PLATFORM_SHORT[item.platform]}
                </button>
              ))}
            </div>
          </div>

          <div className="pp-set-card">
            {records.map((record) => {
              const st = STATUS_META[record.endpoint.status] ?? STATUS_META.idle;
              const busy = busyBindingId === record.binding.id;
              const liveState = record.binding.enabled ? st.state : "offline";
              return (
                <div key={record.binding.id} className="pp-set-row pp-conn-live-row">
                  <div className="pp-conn-live-lead">
                    <span className="pp-conn-brand-icon pp-conn-brand-icon-live" data-platform={record.endpoint.platform}>
                      {renderPlatformIcon(record.endpoint.platform)}
                      <span className="pp-conn-status-dot" data-state={liveState} aria-hidden="true" />
                    </span>
                    <div className="pp-set-copy">
                      <div className="pp-conn-live-head">
                        <span className="pp-set-label">{record.endpoint.label}</span>
                        <span className="pp-skill-source">{PLATFORM_SHORT[record.endpoint.platform]}</span>
                        <span className="pp-conn-status-text" data-state={liveState}>
                          {record.binding.enabled ? st.label : "已停用"}
                        </span>
                        {record.endpoint.externalActorName && (
                          <span className="pp-set-hint">@{record.endpoint.externalActorName}</span>
                        )}
                      </div>
                      <span className="pp-set-desc">
                        {record.binding.modes.map((m) => MODE_LABELS[m]).join(" / ")}
                        {" · "}{OUTBOUND_POLICY_LABELS[record.binding.outboundPolicy]}
                        {record.endpoint.platform !== "reddit" && record.binding.relayPolicy.allowInGroupRelay
                          ? ` · 同群接力 ≤ ${record.binding.relayPolicy.maxGroupRelayHops} 跳`
                          : ""}
                        {record.channelCount > 0 ? ` · ${record.channelCount} 个独立会话` : ""}
                        {record.undigestedCount > 0 ? ` · ${record.undigestedCount} 条待汇总` : ""}
                      </span>
                      {record.endpoint.lastError && record.binding.enabled && (
                        <span className="pp-conn-warn-text">
                          最近异常：{record.endpoint.lastError}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="pp-conn-live-trail">
                    <div className="pp-set-inline-actions">
                      <button
                        type="button"
                        className="pp-set-inline-btn"
                        disabled={busy}
                        onClick={() => { void handleSync(record.binding.id); }}
                      >
                        {record.endpoint.platform === "reddit" ? "同步" : "重连"}
                      </button>
                      <button
                        type="button"
                        className="pp-set-inline-btn"
                        disabled={busy}
                        onClick={() => openEditModal(record)}
                      >
                        配置
                      </button>
                      <button
                        type="button"
                        className="pp-set-inline-btn pp-set-inline-btn-danger"
                        disabled={busy}
                        onClick={() => { void handleDelete(record.binding.id); }}
                      >
                        移除
                      </button>
                    </div>
                    <Switch
                      checked={record.binding.enabled}
                      disabled={busy}
                      onChange={(e) => { void handleToggle(record.binding.id, e.target.checked); }}
                    />
                  </div>
                </div>
              );
            })}

            {threads.length > 0 && (
              <div className="pp-set-row pp-set-row-stack">
                <div className="pp-set-row-stack-head">
                  <span className="pp-set-label">外部独立对话（{threads.length}）</span>
                  <span className="pp-set-hint">各渠道独立上下文，共享长期记忆</span>
                </div>
                <div className="pp-set-pills pp-set-pills-start">
                  {threads.slice(0, 12).map((th) => (
                    <button
                      key={th.channelId}
                      type="button"
                      className="pp-set-pill"
                      onClick={() => onOpenChannel?.(th.channelId)}
                      title={`${PLATFORM_SHORT[th.platform]} · ${th.trustScope} · ${th.turnCount} 轮`}
                    >
                      {PLATFORM_SHORT[th.platform]} · {th.title} ({th.turnCount})
                    </button>
                  ))}
                </div>
              </div>
            )}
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
                  ? `${PLATFORM_CATALOG.length} 个平台`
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
              ? PLATFORM_CATALOG
              : unconnectedPlatforms.length > 0
                ? unconnectedPlatforms
                : PLATFORM_CATALOG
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
        title={form.bindingId ? `编辑${PLATFORM_LABELS[form.platform]}连接` : `接入${PLATFORM_LABELS[form.platform]}`}
        onCancel={() => setModalOpen(false)}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 440, maxWidth: 540 }}>
          {!form.bindingId && (
            <div className="pp-set-pills" role="group" aria-label="选择平台">
              {PLATFORM_CATALOG.map((item) => (
                <button
                  key={item.platform}
                  type="button"
                  className="pp-set-pill"
                  aria-pressed={form.platform === item.platform}
                  onClick={() => setForm(createEmptyForm(item.platform, agentName || "伙伴"))}
                >
                  {item.name}
                </button>
              ))}
            </div>
          )}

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
                  placeholder={form.hasExistingSecret ? "已保存在系统钥匙串（留空保持不变）" : "填写飞书应用 App Secret"}
                  value={form.appSecret}
                  onChange={(e) => setForm((prev) => ({ ...prev, appSecret: e.target.value }))}
                />
              </div>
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
                  <label className="pp-set-label" htmlFor="conn-owner-ids">老板标识（union_id / user_id）</label>
                  <span className="pp-set-desc">跨多机器人识别你本人，用于放行个人单聊与跨渠道查历史</span>
                </div>
                <input
                  id="conn-owner-ids"
                  type="text"
                  className="pp-set-input pp-set-input-mono"
                  placeholder="可选，如 on_xxx"
                  value={form.ownerCanonicalIds}
                  onChange={(e) => setForm((prev) => ({ ...prev, ownerCanonicalIds: e.target.value }))}
                />
              </div>
            </>
          )}

          {form.platform === "dingtalk" && (
            <>
              <div className="pp-set-row">
                <label className="pp-set-label" htmlFor="conn-dt-id">Client ID (AppKey)</label>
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
                  placeholder={form.hasExistingSecret ? "已保存在系统钥匙串（留空保持不变）" : "填写钉钉应用 AppSecret"}
                  value={form.clientSecret}
                  onChange={(e) => setForm((prev) => ({ ...prev, clientSecret: e.target.value }))}
                />
              </div>
              <div className="pp-set-row">
                <label className="pp-set-label" htmlFor="conn-dt-robot">Robot Code（可选）</label>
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
                <label className="pp-set-label" htmlFor="conn-dt-owner">老板 staffId（可选）</label>
                <input
                  id="conn-dt-owner"
                  type="text"
                  className="pp-set-input pp-set-input-mono"
                  placeholder="用于单聊识别本人身份"
                  value={form.ownerCanonicalIds}
                  onChange={(e) => setForm((prev) => ({ ...prev, ownerCanonicalIds: e.target.value }))}
                />
              </div>
            </>
          )}

          {form.platform === "reddit" && (
            <>
              <div className="pp-set-row">
                <span className="pp-set-label">接入方式</span>
                <div className="pp-set-pills">
                  <button
                    type="button"
                    className="pp-set-pill"
                    aria-pressed={form.redditMode === "rss"}
                    onClick={() => setForm((prev) => ({ ...prev, redditMode: "rss" }))}
                  >
                    RSS 只读监听（免密钥）
                  </button>
                  <button
                    type="button"
                    className="pp-set-pill"
                    aria-pressed={form.redditMode === "oauth"}
                    onClick={() => setForm((prev) => ({ ...prev, redditMode: "oauth" }))}
                  >
                    OAuth（收件箱 + 评论回复）
                  </button>
                </div>
              </div>
              <div className="pp-set-row">
                <label className="pp-set-label" htmlFor="conn-rd-subs">监听 Subreddits</label>
                <input
                  id="conn-rd-subs"
                  type="text"
                  className="pp-set-input pp-set-input-mono"
                  placeholder="LocalLLaMA, MachineLearning"
                  value={form.subreddits}
                  onChange={(e) => setForm((prev) => ({ ...prev, subreddits: e.target.value }))}
                />
              </div>
              <div className="pp-set-row">
                <label className="pp-set-label" htmlFor="conn-rd-kw">关注关键词（可选）</label>
                <input
                  id="conn-rd-kw"
                  type="text"
                  className="pp-set-input"
                  placeholder="逗号分隔，命中提升优先级"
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
                      placeholder={form.hasExistingSecret ? "已保存（留空保持不变）" : "可选（Installed App 可留空）"}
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
                      placeholder={form.hasExistingSecret ? "已保存在系统钥匙串（留空保持不变）" : "填写 OAuth Refresh Token"}
                      value={form.redditRefreshToken}
                      onChange={(e) => setForm((prev) => ({ ...prev, redditRefreshToken: e.target.value }))}
                    />
                  </div>
                </>
              )}
            </>
          )}

          <div className="pp-set-row">
            <span className="pp-set-label">工作模式</span>
            <div className="pp-set-pills">
              {(["interactive", "observe_and_digest", "draft_and_approve"] as ConnectorMode[]).map((mode) => (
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

          {form.platform !== "reddit" && (
            <div className="pp-set-row">
              <label className="pp-set-label" htmlFor="conn-group-policy">群聊监听策略</label>
              <CapsuleSelect
                id="conn-group-policy"
                className="pp-set-select"
                variant="compact"
                selectedLabel={GROUP_POLICY_LABELS[form.groupPolicy]}
                value={form.groupPolicy}
                onChange={(e) => setForm((prev) => ({ ...prev, groupPolicy: e.target.value as ConnectorGroupPolicy }))}
              >
                <option value="mention_only">{GROUP_POLICY_LABELS.mention_only}</option>
                <option value="all_messages">{GROUP_POLICY_LABELS.all_messages}</option>
                <option value="allowlist">{GROUP_POLICY_LABELS.allowlist}</option>
                <option value="disabled">{GROUP_POLICY_LABELS.disabled}</option>
              </CapsuleSelect>
            </div>
          )}

          <div className="pp-set-row">
            <label className="pp-set-label" htmlFor="conn-outbound-policy">外发审批策略</label>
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

          {form.platform !== "reddit" && (
            <>
              <div className="pp-set-row">
                <div className="pp-set-copy">
                  <span className="pp-set-label">同群多伙伴有限跳数接力</span>
                  <span className="pp-set-desc">允许被 @ 后走内部协作，或由网关限跳在群内 @ 同群其他伙伴接力</span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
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
            </>
          )}

          {testResult && (
            <div
              className="pp-set-desc"
              style={{
                padding: "8px 10px",
                borderRadius: 8,
                background: testResult.ok ? "rgba(16, 185, 129, 0.1)" : "rgba(239, 68, 68, 0.1)",
                color: testResult.ok ? "#059669" : "#dc2626",
              }}
            >
              {testResult.ok ? "✓ " : "✕ "}
              {testResult.message}
            </div>
          )}

          {modalError && (
            <div className="pp-set-desc" style={{ color: "#dc2626" }}>
              {modalError}
            </div>
          )}

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 6 }}>
            <Button variant="text" disabled={testing || saving} onClick={() => { void handleTest(); }}>
              {testing ? "测试中…" : "测试连接"}
            </Button>
            <div style={{ display: "flex", gap: 8 }}>
              <Button variant="text" disabled={saving} onClick={() => setModalOpen(false)}>取消</Button>
              <Button variant="filled" className="agent-modal-primary" disabled={saving} onClick={() => { void handleSave(); }}>
                {saving ? "保存中…" : "保存并连接"}
              </Button>
            </div>
          </div>
        </div>
      </Modal>

      {/* Cross-Platform Digest Preview Modal */}
      <Modal
        open={Boolean(digestModal)}
        title={digestModal?.title ?? "跨平台动态汇总"}
        onCancel={() => setDigestModal(null)}
      >
        <div style={{ minWidth: 420, maxWidth: 560, maxHeight: 420, overflow: "auto", whiteSpace: "pre-wrap", fontSize: 13, lineHeight: 1.6 }}>
          {digestModal?.markdown}
        </div>
      </Modal>
    </div>
  );
}
