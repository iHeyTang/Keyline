import { providerUnavailable, useProviderUis } from "../plugins/provider-ui";
import {readConnectorFields, serializeConnectorFields} from "../shared/connector-form";
import { useConnectorStatus } from "../shared/connector-status";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { ConnectionAccountControls, useConnectionAccounts } from "../panels/CapabilityPanel";
import { StandaloneAccountItem, StandaloneAccountModal, standaloneAccounts } from "./StandaloneAccounts";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button, CapsuleSelect, Modal, SegmentedCapsule, Switch } from "../../packages/ui/index.js";
import { PartnerConnectorsSection } from "../panels/PartnerConnectorsSection";
import { useNotice } from "../shared/FloatingNotice";
import { tr, useI18n } from "../shared/i18n";
import { osCredentialStoreInline, osCredentialStoreShort } from "../shared/platform-copy";
import type {
  ConnectorEndpointStatus,
  ConnectorIdentityKind,
  ConnectorPlatform,
  ConnectorPlatformMeta,
  ConnectorVerifyResult,
  KeylinePluginRecord,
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
import { connectorPlugin } from "../plugins/connectors";
import {
  accountPlugin, connectionLabelExample, defaultSettingsPlatform, getPlatformCatalog,
  getPlatformLabels, getPlatformShortLabels, PLATFORM_LOGOS, settingsDescription,
  mergePlatformCatalog, pluginVersionLabel, usesGenericFields,
} from "../plugins/connector-catalog";
import { SettingsHeading } from "./controls";
import { connectorRecovery } from "./plugin-management";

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
  | { phase: "error"; message: string; stage: "begin" | "poll"; status?: "expired" | "denied" | "failed" };

interface EndpointFormState {
  endpointId?: string;
  platform: ConnectorPlatform;
  identityKind?: ConnectorIdentityKind;
  label: string;
  enabled: boolean;
  hasExistingSecret: boolean;
  pluginFields: Record<string, string>;
  // Owner IDs
  ownerCanonicalIds: string;
  // External connector extension dynamic fields
  extConfig: Record<string, unknown>;
  extSecrets: Record<string, string>;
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

function connectorUnavailable(platform: ConnectorPlatform, inCatalog: boolean) {
  return isExternalPlatformId(platform) ? !inCatalog : providerUnavailable(platform);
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

function createEmptyForm(
  platform: ConnectorPlatform,
  existingCount: number,
  meta?: ConnectorPlatformMeta,
  trFn: typeof tr = tr,
): EndpointFormState {
  const suffix = existingCount > 0 ? ` ${existingCount + 1}` : "";
  const defaultLabel = isExternalPlatformId(platform)
    ? `${meta?.name || platform.slice(4)}${suffix}`
    : `${accountPlugin(platform)?.defaultLabel(trFn) ?? connectorPlugin(platform)?.defaultLabel(trFn)
      ?? meta?.name ?? getPlatformLabels(trFn)[platform] ?? platform}${suffix}`;
  return {
    platform,
    identityKind: meta?.identities?.[0],
    label: defaultLabel,
    enabled: true,
    hasExistingSecret: false,
    pluginFields: accountPlugin(platform)?.read() ?? connectorPlugin(platform)?.read() ?? {},
    ownerCanonicalIds: "",
    extConfig: isExternalPlatformId(platform)
      ? loadExternalConnectorDraft(platform, meta)
      : buildDefaultExternalConfig(meta?.configFields),
    extSecrets: {},
  };
}

function formFromEndpoint(ep: PlatformEndpoint, meta?: ConnectorPlatformMeta): EndpointFormState {

  return {
    endpointId: ep.id,
    platform: ep.platform,
    identityKind: ep.identityKind,
    label: ep.label,
    enabled: ep.enabled,
    hasExistingSecret: Boolean(ep.hasSecret),
    pluginFields: accountPlugin(ep.platform)?.read(ep) ?? connectorPlugin(ep.platform)?.read(ep) ?? {},
    ownerCanonicalIds: (ep.config.ownerCanonicalIds ?? []).join(", "),
    extConfig: readConnectorFields(ep,meta),
    extSecrets: {},
  };
}

export function ConnectionsSettings({
  destination,
  primaryPartner,
  partnerConnections,
  onOpenChannel,
  onOpenNotifications,
  onOpenMarketplace,
  onManagePlugin,
  pendingConnectRequest,
  onConsumePendingConnect,
}: {
  destination?: { target?: string };
  primaryPartner?: { id: string; name: string } | null;
  partnerConnections?: (agentId: string) => (() => void) | undefined;
  onOpenChannel?: (channelId: string) => void;
  onOpenNotifications?: () => void;
  onOpenMarketplace?: () => void;
  onManagePlugin?: (slug: string) => void;
  pendingConnectRequest?: { platform: ConnectorPlatform; nonce: number } | null;
  onConsumePendingConnect?: () => void;
}) {
  const { tr: t, isEn, locale } = useI18n();
  const [activeTab, setActiveTab] = useState<"accounts" | "channels">(() => (
    destination?.target === "channels" && primaryPartner ? "channels" : "accounts"
  ));
  useEffect(() => {
    const target = destination?.target;
    if (target === "channels" && primaryPartner) {
      setActiveTab("channels");
    } else if (target && target !== "channels") {
      setActiveTab("accounts");
    }
  }, [destination, primaryPartner]);
  const providerEntries = useProviderUis();
  const [summaries, setSummaries] = useState<PlatformEndpointSummary[]>([]);
  const getConnectorStatus = useConnectorStatus();
  const accounts = useConnectionAccounts(isTauri());
  const { load: refreshAccounts } = accounts;
  const standalone = standaloneAccounts(accounts.snapshot);
  const [selection, setSelection] = useState<{ slug: string; accountId: string }>();
  const selectedAccount = standalone.find(({ plugin, account }) =>
    plugin.slug === selection?.slug && account.id === selection.accountId);
  const connectedCount = summaries.length + standalone.filter(item => item.identity?.connected).length;
  const standaloneItem = (item: typeof standalone[number]) => (
    <StandaloneAccountItem key={JSON.stringify([item.plugin.slug, item.account.id])} item={item}
      onOpen={() => setSelection({ slug: item.plugin.slug, accountId: item.account.id })} />
  );
  const [platformCatalog, setPlatformCatalog] = useState<ConnectorPlatformMeta[]>([]);
  const [installedPlugins, setInstalledPlugins] = useState<KeylinePluginRecord[]>();
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const showNotice = useNotice();
  const setError = useNotice("error");

  const [skipSidecarInstall, setSkipSidecarInstall] = useState(false);
  const installSnapshot = useSyncExternalStore(
    runtimeInstallManager.subscribe,
    runtimeInstallManager.getSnapshot,
    runtimeInstallManager.getSnapshot,
  );
  const installCompletionSeqRef = useRef(installSnapshot.completionSeq);

  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState<EndpointFormState>(() => createEmptyForm(defaultSettingsPlatform, 0, undefined, t));
  const [setupMode, setSetupMode] = useState<"qr" | "manual">("manual");
  const [qrOption, setQrOption] = useState("");
  const plugin = connectorPlugin(form.platform);
  const missingPlugin = providerUnavailable(form.platform);
  useEffect(() => {
    if (modalOpen && missingPlugin) setModalOpen(false);
  }, [modalOpen, missingPlugin]);
  const updatePluginFields = (patch: Record<string, string>) =>
    setForm(prev => ({ ...prev, pluginFields: { ...prev.pluginFields, ...patch } }));
  const [qrState, setQrState] = useState<QrUiState>({ phase: "idle" });
  const [qrNonce, setQrNonce] = useState(0);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectorVerifyResult | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);

  const account = accountPlugin(form.platform);
  const [confirmDeleteTarget, setConfirmDeleteTarget] = useState<PlatformEndpointSummary | null>(null);
  const deleteNotice = confirmDeleteTarget
    ? accountPlugin(confirmDeleteTarget.endpoint.platform)?.deleteNotice(confirmDeleteTarget, t)
    : null;

  const catalogByPlatform = useMemo(() => {
    const map = new Map<string, ConnectorPlatformMeta>();
    for (const item of platformCatalog) {
      map.set(item.platform, item);
    }
    return map;
  }, [platformCatalog]);

  const platformLabels = useMemo(() => getPlatformLabels(t), [t,providerEntries]);
  const platformShorts = useMemo(() => getPlatformShortLabels(t), [t,providerEntries]);

  const combinedCatalog = useMemo(
    () => mergePlatformCatalog(getPlatformCatalog(t), platformCatalog, t),
    [platformCatalog, t, providerEntries],
  );

  const supportsQrPlatform = useCallback((platform: ConnectorPlatform) => {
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

  const loadGeneration = useRef(0);
  const loadSummaries = useCallback(async (initial = false) => {
    const generation = ++loadGeneration.current;
    if (!initial) void refreshAccounts();
    setLoading(true);
    try {
      const [list, catalog] = await Promise.all([
        workspaceRpc<PlatformEndpointSummary[]>("endpoints_list"),
        workspaceRpc<ConnectorPlatformMeta[]>("connector_platforms_list").catch(() => []),
      ]);
      if (generation !== loadGeneration.current) return;
      const endpoints = Array.isArray(list) ? list : [];
      const platforms = Array.isArray(catalog) ? catalog : [];
      const needsRecovery = endpoints.some(({ endpoint }) =>
        connectorUnavailable(endpoint.platform, platforms.some(item => item.platform === endpoint.platform)));
      const installed = needsRecovery ? await workspaceRpc<KeylinePluginRecord[]>("plugins_list").catch(() => undefined) : undefined;
      if (generation !== loadGeneration.current) return;
      setInstalledPlugins(Array.isArray(installed) ? installed : undefined);
      setSummaries(endpoints);
      setPlatformCatalog(platforms);
    } catch (err) {
      if (generation === loadGeneration.current) setError(errorText(err));
    } finally {
      if (generation === loadGeneration.current) setLoading(false);
    }
  }, [refreshAccounts]);

  useEffect(() => {
    void loadSummaries(true);
  }, [loadSummaries,providerEntries]);

  useEffect(() => {
    const generation = loadGeneration.current;
    const timer = window.setTimeout(() => {
      void workspaceRpc<ConnectorPlatformMeta[]>("connector_platforms_list")
        .then((catalog) => {
          if (generation === loadGeneration.current && Array.isArray(catalog)) setPlatformCatalog(catalog);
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
  const isQrFlowActive = modalOpen && !missingPlugin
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
    showNotice(
      t("已安装 {cmd}，正在自动拉起服务…", "Installed {cmd}, starting service automatically…", {
        cmd: extMeta.sidecarInstall?.command ?? t("托管服务", "managed service"),
      }),
    );
  }, [loadSummaries, showNotice, t]);

  const qrCallbacksRef = useRef({
    catalogByPlatform,
    getLabel,
    loadSummaries,
    showNotice,
    t,
  });
  qrCallbacksRef.current = {
    catalogByPlatform,
    getLabel,
    loadSummaries,
    showNotice,
    t,
  };

  useEffect(() => {
    if (!shouldAutoFetchQr) {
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
        const snapshot = qrLatestFormRef.current;
        const begun = await workspaceRpc<QrBeginResponse>("connector_qr_begin", {
          platform,
          ...connectorPlugin(platform)?.regionArgs(qrOption),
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
                const nextMs = catalogByPlatform.get(platform)?.shortQrPoll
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
                const cbs = qrCallbacksRef.current;
                await cbs.loadSummaries();
                cbs.showNotice(cbs.t("已接入 {platform}", "Connected {platform}", { platform: cbs.getLabel(platform) }));
                if (!cancelled) {
                  timerId = window.setTimeout(() => {
                    if (!cancelled) setModalOpen(false);
                  }, 950);
                }
                return;
              }
              setQrState({ phase: "error", stage: "poll", status: polled.status, message: polled.error });
            } catch (err) {
              activeSessionId = null;
              if (!cancelled) setQrState({ phase: "error", stage: "poll", status: "failed", message: errorText(err) });
            }
          }, delayMs);
        };
        schedulePoll(catalogByPlatform.get(platform)?.shortQrPoll ? 500 : Math.max(1, begun.intervalSeconds) * 1000);
      } catch (err) {
        if (!cancelled) setQrState({ phase: "error", stage: "begin", message: errorText(err) });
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
  }, [qrOption, form.platform, qrNonce, shouldAutoFetchQr]);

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
    setQrOption("");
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
    const meta = catalogByPlatform.get(form.platform);
    if (usesGenericFields(form.platform, meta)) {
      const { config:extConfig, secrets:extSecrets, externalAppId } = serializeConnectorFields(form,meta);
      const resolvedIdentityKind: ConnectorIdentityKind = meta?.identities?.length === 1
        ? meta.identities[0]
        : (form.identityKind && (!meta?.identities?.length || meta.identities.includes(form.identityKind))
          ? form.identityKind
          : (meta?.identities?.[0] ?? form.identityKind ?? "bot"));
      return {
        ...(form.endpointId ? { endpointId: form.endpointId } : {}),
        platform: form.platform,
        identityKind: resolvedIdentityKind,
        ...(externalAppId ? { externalAppId } : {}),
        label: form.label.trim() || meta?.name || form.platform.slice(4),
        enabled: form.enabled,
        config: {
          ...extConfig,
          ...(ownerIds.length ? { ownerCanonicalIds: ownerIds } : {}),
        },
        ...(Object.keys(extSecrets).length > 0 ? { secrets: extSecrets } : {}),
      };
    }
    if (account) return account.endpointInput(form, t);
    if (plugin) return plugin.endpointInput(form, ownerIds, t);
    throw new Error(t("连接器尚未加载完成。","Connector is not available."));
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
      account?.validate(payload, t);
      const missing = catalogByPlatform.get(payload.platform)?.secretFields?.find(f => f.required && !payload.secrets?.[f.key]);
      if (missing && !form.hasExistingSecret) {
        setModalError(t("请填写必填项","Required field") + " " + missing.label);
        return;
      }
      await workspaceRpc("endpoint_upsert", payload as unknown as Record<string, unknown>);
      setModalOpen(false);
      await loadSummaries();
      showNotice(t("外部连接已保存", "Connection saved"));
    } catch (err) {
      setModalError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const handleImported = async (saved: PlatformEndpoint) => {
    setModalOpen(false);
    await loadSummaries();
    showNotice(t("已导入 {label}", "Imported {label}", { label: saved.label }));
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
      if (res?.ok === false) setError(res.message || t("刷新连接失败", "Failed to refresh connection"));
      else showNotice(res?.message || t("已刷新连接", "Connection refreshed"));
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
      showNotice(t("已删除外部连接", "Connection deleted"));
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
        description={settingsDescription(t)}
      />

      {primaryPartner && (
        <div className="sec-tab-bar" style={{ marginBottom: 14 }}>
          <SegmentedCapsule role="tablist" aria-label={t("外部连接视图", "Connections sections")}>
            <Button
              variant="capsule"
              size="small"
              role="tab"
              data-settings-target="accounts"
              aria-selected={activeTab === "accounts"}
              onClick={() => setActiveTab("accounts")}
            >
              {t("账号接入", "Accounts")}
            </Button>
            <Button
              variant="capsule"
              size="small"
              role="tab"
              data-settings-target="channels"
              aria-selected={activeTab === "channels"}
              onClick={() => setActiveTab("channels")}
            >
              {t("消息频道与授权", "Channels & Access")}
            </Button>
          </SegmentedCapsule>
        </div>
      )}

      {activeTab === "channels" && primaryPartner ? (
        <PartnerConnectorsSection
          key={primaryPartner.id}
          agentId={primaryPartner.id}
          agentName={primaryPartner.name}
          onOpenChannel={onOpenChannel}
          onOpenRemoteApprovalSettings={onOpenNotifications}
        />
      ) : (
      <div className="pp-conn-stack">
        <div className="pp-set-section" data-settings-target="accounts">
          <div className="pp-set-section-head pp-set-section-head-bar">
            <div className="pp-set-section-title-group">
              <h3>{t("已接入账号", "Connected Accounts")}</h3>
              <span className="pp-set-count-tag">{connectedCount}</span>
            </div>
            <div className="pp-set-inline-actions">
              {onOpenNotifications && (
                <button
                  type="button"
                  className="pp-set-inline-btn"
                  onClick={onOpenNotifications}
                >
                  {t("手机审批通知 →", "Mobile Approval Notifications →")}
                </button>
              )}
            </div>
          </div>

          {loading && connectedCount === 0 ? (
            <div className="pp-set-card">
              <div className="pp-set-row">
                <span className="pp-set-desc">{t("正在读取软件级外部连接…", "Loading app-level connections…")}</span>
              </div>
            </div>
          ) : connectedCount === 0 ? (
            <div className="pp-set-card">
              <div className="pp-set-row">
                <div className="pp-set-copy">
                  <span className="pp-set-label">{t("暂未接入外部连接", "No connections yet")}</span>
                  <span className="pp-set-desc">
                    {t(
                      "点击下方任意平台接入一次，密钥仅加密保存在本机{store}；接入后可用于系统通知、伙伴聊天或自动化仓库监听。",
                      "Click any platform below to connect. Credentials are encrypted in your local {store} and can be used for notifications, Partner chats, or automated repository watchers.",
                      { store: osCredentialStoreInline() },
                    )}
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <div className="pp-set-card pp-conn-live-card">
              {summaries.map((item) => {
                const { endpoint, bindings, isRemoteApprovalTarget, hasOwnerDm } = item;
                const accountView = accountPlugin(endpoint.platform);
                const { status, lastError } = getConnectorStatus(endpoint);
                const st = getStatusMeta(status, t);
                const unavailable = connectorUnavailable(endpoint.platform, catalogByPlatform.has(endpoint.platform));
                const recovery = unavailable ? connectorRecovery(endpoint.platform, installedPlugins) : undefined;
                const liveState = !unavailable && endpoint.enabled ? st.state : "offline";
                const busy = busyId === endpoint.id;
                const platformShort = getShort(endpoint.platform);
                const actorHandle = accountView?.actorHandle(endpoint) || endpoint.externalActorName;
                const activeBindings = bindings.filter((b) => b.enabled);
                return (
                  <div key={endpoint.id} className="pp-conn-live-item" data-settings-target={"platform:" + endpoint.platform}>
                    <div className="pp-conn-live-top">
                      <div className="pp-conn-live-lead">
                        <span className="pp-conn-brand-icon pp-conn-brand-icon-live" data-platform={endpoint.platform}>
                          <img className="pp-conn-brand-img" src={getLogo(endpoint.platform)} alt="" draggable={false} />
                          <span className="pp-conn-status-dot" data-state={liveState} aria-hidden="true" />
                        </span>
                        <div className="pp-conn-live-identity">
                          <div className="pp-conn-live-head">
                            <span className="pp-set-label">{endpoint.label}</span>
                            <span className="pp-skill-source">{platformShort}{!unavailable && pluginVersionLabel(catalogByPlatform.get(endpoint.platform), t)}</span>
                            {actorHandle && (
                              <span className="pp-conn-handle">@{actorHandle}</span>
                            )}
                          </div>
                          <div className="pp-conn-live-sub" style={{ flexWrap: "wrap", gap: 6 }}>
                            <span className="pp-conn-status-text" data-state={liveState}>
                              {recovery?.kind === "missing" ? t("插件未安装，原账号已保留", "Plugin missing. Your account is saved.")
                                : recovery?.kind === "installed" && !recovery.enabled ? t("插件已停用，原账号已保留", "Plugin disabled. Your account is saved.")
                                : recovery ? t("插件暂不可用，原账号已保留", "Plugin unavailable. Your account is saved.")
                                : endpoint.enabled ? st.label : t("已停用", "Disabled")}
                            </span>
                            {accountView ? <accountView.LiveStats item={item} /> : (
                              <>
                                {activeBindings.length > 0 ? (
                                  <span className="pp-conn-live-stat">
                                    ·{" "}
                                    {primaryPartner ? (
                                      <button
                                        type="button"
                                        className="pp-conn-live-stat-btn"
                                        onClick={() => setActiveTab("channels")}
                                        title={t("管理消息频道与外发策略", "Manage channel and reply policies")}
                                      >
                                        {t("已接入对话 · 配置策略", "Chat active · Policies")}
                                      </button>
                                    ) : (
                                      activeBindings.map((binding, index) => {
                                        const open = partnerConnections?.(binding.agentId);
                                        return (
                                          <Fragment key={binding.bindingId}>
                                            {index > 0 && t("、", ", ")}
                                            {open ? (
                                              <button type="button" className="pp-conn-live-stat-btn" onClick={open}
                                                title={t("管理外部消息策略", "Manage channel policies")}>
                                                {binding.agentName}
                                              </button>
                                            ) : binding.agentName}
                                          </Fragment>
                                        );
                                      })
                                    )}
                                  </span>
                                ) : (
                                  <span className="pp-conn-live-stat">
                                    ·{" "}
                                    {primaryPartner ? (
                                      <button
                                        type="button"
                                        className="pp-conn-live-stat-btn"
                                        onClick={() => setActiveTab("channels")}
                                        title={t("前往配置消息频道与授权", "Configure channel policies and access")}
                                      >
                                        {t("仅账号桥接 · 配置频道", "Account bridge only · Configure")}
                                      </button>
                                    ) : t("仅账号桥接", "Account bridge only")}
                                  </span>
                                )}
                                {isRemoteApprovalTarget && (
                                  <span className="pp-conn-live-stat">· {t("手机审批通知", "Mobile Approval Notifications")}</span>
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
                          {recovery?.kind === "installed" ? (
                            onManagePlugin && <button type="button" className="pp-conn-act-btn pp-conn-act-btn-primary" onClick={() => onManagePlugin(recovery.slug)}>
                              {recovery.enabled ? t("管理插件", "Manage Plugin") : t("去启用插件", "Open Plugin Settings")}
                            </button>
                          ) : recovery?.kind === "missing" ? (
                            onOpenMarketplace && <button type="button" className="pp-conn-act-btn pp-conn-act-btn-primary" onClick={onOpenMarketplace}>
                              {t("去广场安装", "Install from Marketplace")}
                            </button>
                          ) : recovery ? (
                            <button type="button" className="pp-conn-act-btn" disabled={loading} onClick={() => void loadSummaries()}>
                              {t("重试", "Retry")}
                            </button>
                          ) : <>
                          <button
                            type="button"
                            className="pp-conn-act-btn"
                            disabled={busy}
                            onClick={() => { void handleSync(endpoint.id); }}
                          >
                            {accountView?.syncLabel(t) ?? (catalogByPlatform.get(endpoint.platform)?.role === "feed"
                              ? t("同步", "Sync")
                              : t("重连", "Reconnect"))}
                          </button>
                          <button
                            type="button"
                            className="pp-conn-act-btn pp-conn-act-btn-primary"
                            disabled={busy}
                            onClick={() => openEditModal(endpoint)}
                          >
                            {t("配置", "Configure")}
                          </button>
                          </>}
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
                          checked={!unavailable && endpoint.enabled}
                          disabled={unavailable || busy}
                          onChange={(e) => { void handleToggle(endpoint.id, e.target.checked); }}
                        />
                      </div>
                    </div>

                    {lastError && endpoint.enabled && !unavailable && (
                      <div className="pp-conn-warn-banner">
                        {t("最近异常：{error}", "Last error: {error}", { error: lastError })}
                      </div>
                    )}
                  </div>
                );
              })}
              {standalone.filter(item => item.identity?.connected).map(standaloneItem)}
            </div>
          )}
          {accounts.error && <p role="alert" className="keyline-error-text">{accounts.error}</p>}
        </div>

        <div className="pp-set-section" data-settings-target="add-connection">
          <div className="pp-set-section-head pp-set-section-head-bar">
            <div className="pp-set-section-title-group">
              <h3>{t("添加连接", "Add Connection")}</h3>
              <span className="pp-set-hint">
                {t("同一平台支持接入多个账号或机器人 · 密钥仅存{store}", "Multiple accounts or bots per platform supported · Secrets stored in {store} only", { store: osCredentialStoreInline() })}
              </span>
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
                  data-settings-target={loading ? undefined : "platform:" + item.platform}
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
                          {pluginVersionLabel(catalogByPlatform.get(item.platform), t)}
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
            {standalone.filter(item => !item.identity?.connected).map(standaloneItem)}
          </div>
          {onOpenMarketplace && (
            <div className="pp-set-inline-actions">
              <span className="pp-set-hint">{combinedCatalog.length ? t("更多连接方式", "More ways to connect") : t("安装或启用连接器插件后可添加账号", "Install or enable a connector plugin to add accounts")}</span>
              <button type="button" className="pp-set-inline-btn" onClick={onOpenMarketplace}>
                {t("去广场发现 →", "Explore Marketplace →")}
              </button>
            </div>
          )}
        </div>
      </div>
      )}

      {selection && selectedAccount && (
        <StandaloneAccountModal item={selectedAccount} onClose={() => setSelection(undefined)}>
          <ConnectionAccountControls state={accounts} target={selection} />
        </StandaloneAccountModal>
      )}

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
                  {account?.description(t) ?? (supportsQrPlatform(form.platform) && !form.endpointId
                    ? t(
                      "扫码直接接入软件连接池，接入后可用于通知或绑定任意伙伴",
                      "Scan QR to join the app connection pool — usable for notifications or binding to any Partner",
                    )
                    : t("凭证加密保存在本机{store}", "Credentials are encrypted in your local {store}", { store: osCredentialStoreInline() }))}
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
              {plugin && <plugin.RegionPicker scope="settings" value={qrOption}
                onChange={value => { setQrOption(value); setQrNonce(n => n + 1); }} />}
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
                      <span>
                        {qrState.stage === "poll"
                          ? qrState.status === "expired"
                            ? t("登录二维码已过期", "Login QR code expired")
                            : qrState.status === "denied"
                              ? t("已在手机端取消登录", "Login cancelled on phone")
                              : t("扫码登录失败", "QR login failed")
                          : t("获取登录二维码失败", "Failed to get login QR code")}
                      </span>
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
                  placeholder={connectionLabelExample(t)}
                />
              </div>

              {account && modalOpen && (
                <account.Credentials form={form} saving={saving} workspaceRpc={workspaceRpc}
                  onChange={updatePluginFields} onImport={handleImported}
                  onError={error => setModalError(error === null ? null : errorText(error))} />
              )}

              {plugin && <plugin.Credentials scope="settings" fields={form.pluginFields}
                hasExistingSecret={form.hasExistingSecret} onChange={updatePluginFields} />}


              {usesGenericFields(form.platform, catalogByPlatform.get(form.platform)) && (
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
                </>
              )}
              {!account && (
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
              )}

              {modalOpen && form.endpointId && isTauri() && (
                <ConnectionAccountControls state={accounts} target={{ endpointId: form.endpointId }} />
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
                  {testing ? t("测试中…", "Testing…") : catalogByPlatform.get(form.platform)?.verifySendsMessage
                    ? t("发送测试消息", "Send test message") : t("测试连通性", "Test Connection")}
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
                  Permanently delete <strong>{confirmDeleteTarget.endpoint.label}</strong> and its {osCredentialStoreShort()} secrets?
                </>
              ) : (
                <>
                  确定彻底删除「<strong>{confirmDeleteTarget.endpoint.label}</strong>」及其{osCredentialStoreShort()}中的密钥吗？
                </>
              )}
            </p>
            {(confirmDeleteTarget.bindings.length > 0 || confirmDeleteTarget.isRemoteApprovalTarget || deleteNotice) && (
              <div className="pp-conn-warn-banner">
                {t("该连接当前正在被使用：", "This connection is currently in use:")}
                {confirmDeleteTarget.bindings.length > 0 && t(" 绑定伙伴（{names}）", " bound Partners ({names})", {
                  names: confirmDeleteTarget.bindings.map((b) => b.agentName).join(t("、", ", ")),
                })}
                {confirmDeleteTarget.isRemoteApprovalTarget && t(" · 手机审批通知", " · Mobile Approval Notifications")}
                {deleteNotice}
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
