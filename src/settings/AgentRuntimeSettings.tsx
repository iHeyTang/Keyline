import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { Button, Card, Modal, Tooltip } from "../../packages/ui/index.js";
import type {
  AgentProfile,
  ReasoningEffortLevel,
  RuntimeAuthStateInfo,
  RuntimeEngineFailoverPolicy,
  RuntimeKind,
  RuntimeLoginJob,
  RuntimeLogoutResult,
  RuntimeModelCatalog,
  RuntimePoolStateResponse,
  RuntimePreset,
  RuntimePresetPoolPolicy,
  RuntimeProviderRecord,
  RuntimeQuotaSnapshot,
  RuntimeRotationStrategy,
  RuntimeSlotRole,
  RuntimeUpdateInfo,
  SystemAssistantState,
} from "../../packages/agent/protocol.ts";
import { formatCompactTokens } from "../../packages/agent/execution-trace.ts";
import { type MediaCatalogSnapshot } from "../../packages/agent/media-provenance.ts";
import { getEngineFailoverRules } from "../../packages/agent/runtime-failover-policy.ts";
import {
  canAutoInstallRuntime,
  ACTIVE_RUNTIME_CATALOG,
  runtimeCatalogMatches,
  KEYLINE_RUNTIME_ID,
  RUNTIME_CATALOG_BY_PRESET,
  RUNTIME_ENGINE_CATALOG,
  getRuntimeMultiSlotSpec,
  type RuntimeCatalogEntry,
} from "../../packages/agent/runtime-catalog.ts";
import {
  groupRuntimeProvidersByEngine,
  isBindOnlyOAuthSlot,
  isExternalRuntimeProvider,
  isKeylineRuntime,
  providerDisplayLabel,
  readAgentPickerModelValue,
  readAgentPinProviderSlot,
  readAgentReasoningEffortOverride,
  readProviderAuthMode,
  readProviderSlotLabel,
  readProviderSlotRole,
  runtimeProviderReadinessRank,
  sortRuntimeProvidersByReadiness,
  withAgentModelOverride,
  withAgentPinProviderSlot,
  withAgentReasoningEffort,
} from "../panels/runtime-provider-picker";
import { RuntimeEngineModelField } from "../panels/RuntimeModelSelect";
import { KeylineRuntimePanel } from "./KeylineRuntimePanel";
import { RuntimeEngineIcon } from "../panels/RuntimeEngineIcon";
import { probeRuntimeProvider, runtimePathConfig } from "../shared/runtime-probe";
import { tr, useI18n } from "../shared/i18n";
import { usePlatformCapabilities } from "../shared/platform-capabilities";
import { SettingsGroup, SettingsInput, SettingsRow, SettingsSelect, SettingsSwitch } from "./controls";
import { errorMessage } from "./Preferences";
import {
  RuntimePoolPolicyModal,
  RuntimeSlotEditorModal,
  type RuntimePoolPolicyTarget,
  type RuntimeSlotEditorTarget,
} from "./RuntimeSlotModals";
import {
  findFailedResultForPreset,
  isPresetQueued,
  isPresetRunning,
  runtimeInstallManager,
} from "./runtime-install-manager";
import {
  formatElapsedClock,
  formatShortVersion,
} from "./runtime-install-presentation";
import {
  buildLocalUsageMetrics,
  formatQuotaPercent,
  formatQuotaWindowTooltip,
  groupQuotaWindows,
  shouldShowPlanBadge,
} from "./runtime-quota-presentation";
import "../../packages/ui/modal.css";
import { RuntimeEngineFailoverModal } from "./RuntimeEngineFailoverModal";
import "./agent-runtime-settings.css";

type ExternalRuntimeKind = RuntimeKind;
type CatalogKindFilter = "all" | "cli_process" | "acp_local";

export interface AgentRuntimeSettingsProps {
  destination?: { target?: string };
  pendingLoginRequest?: { preset: RuntimePreset; nonce: number } | null;
  onConsumePendingLogin?: () => void;
}

interface PathModalTarget {
  id?: string;
  name: string;
  shortName: string;
  vendor?: string;
  kind: ExternalRuntimeKind;
  preset: RuntimePreset;
  defaultCommand: string;
  existing?: RuntimeProviderRecord;
}

interface LoginModalTarget {
  entry: RuntimeCatalogEntry;
  provider?: RuntimeProviderRecord;
  codeBuddySite?: "internal" | "external";
  reauth?: boolean;
}

interface ResetModalTarget {
  provider: RuntimeProviderRecord;
  entry?: RuntimeCatalogEntry;
  displayTitle: string;
  alsoLogout: boolean;
}

interface RemoveModalTarget {
  provider: RuntimeProviderRecord;
  entry?: RuntimeCatalogEntry;
  displayTitle: string;
  managedInstall: boolean;
  uninstallManaged: boolean;
  slotCount: number;
}

function providerHasConfiguredApiKey(
  provider: RuntimeProviderRecord,
  entry?: RuntimeCatalogEntry,
): boolean {
  const cfg = provider.config && typeof provider.config === "object"
    ? provider.config as Record<string, unknown>
    : {};
  const env = cfg.env && typeof cfg.env === "object" && !Array.isArray(cfg.env)
    ? cfg.env as Record<string, unknown>
    : {};
  const presetVars = (entry?.multiSlotSpec?.apiKeyPresets ?? []).map((p) => p.apiKeyEnvVar);
  return presetVars.some((key) => typeof env[key] === "string" && env[key].trim().length > 0);
}

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function findCatalogForProvider(provider: RuntimeProviderRecord): RuntimeCatalogEntry | undefined {
  return RUNTIME_ENGINE_CATALOG.find(
    (entry) => entry.id === provider.id || (provider.preset && entry.preset === provider.preset),
  );
}

function formatQuotaResetTime(resetsAt?: number): string {
  if (!resetsAt || !Number.isFinite(resetsAt)) return "";
  const now = Date.now();
  const diffMs = resetsAt - now;
  if (diffMs <= 60_000) return tr("即将重置", "Resets soon");
  if (diffMs < 6 * 3600_000) {
    const hours = Math.floor(diffMs / 3600_000);
    const mins = Math.ceil((diffMs % 3600_000) / 60_000);
    if (hours > 0 && mins > 0 && mins < 60) {
      return tr("{hours}h{mins}m 后重置", "Resets in {hours}h {mins}m", { hours, mins });
    }
    if (hours > 0) {
      return tr("{hours}h 后重置", "Resets in {hours}h", { hours: hours + (mins >= 60 ? 1 : 0) });
    }
    return tr("{mins}m 后重置", "Resets in {mins}m", { mins });
  }
  const target = new Date(resetsAt);
  const current = new Date(now);
  const hh = String(target.getHours()).padStart(2, "0");
  const mm = String(target.getMinutes()).padStart(2, "0");
  const sameDay = target.getFullYear() === current.getFullYear()
    && target.getMonth() === current.getMonth()
    && target.getDate() === current.getDate();
  if (sameDay) return tr("{hh}:{mm} 重置", "Resets {hh}:{mm}", { hh, mm });
  if (diffMs < 6 * 24 * 3600_000) {
    const zhWeekdays = ["日", "一", "二", "三", "四", "五", "六"];
    const enWeekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const day = target.getDay();
    return tr("周{zhDay} {hh}:{mm} 重置", "Resets {enDay} {hh}:{mm}", {
      zhDay: zhWeekdays[day],
      enDay: enWeekdays[day],
      hh,
      mm,
    });
  }
  return tr("{month}/{date} {hh}:{mm} 重置", "Resets {month}/{date} {hh}:{mm}", {
    month: target.getMonth() + 1,
    date: target.getDate(),
    hh,
    mm,
  });
}

function formatUsdCompact(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "";
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

function MoreDotsIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="3.5" cy="8" r="1.25" />
      <circle cx="8" cy="8" r="1.25" />
      <circle cx="12.5" cy="8" r="1.25" />
    </svg>
  );
}

function RefreshIcon({ spinning = false }: { spinning?: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={spinning ? "rt-spin" : undefined}
      aria-hidden="true"
    >
      <path d="M13.2 8a5.2 5.2 0 1 1-1.3-3.45" />
      <path d="M13.2 2.9v2.9h-2.9" />
    </svg>
  );
}

function ExternalLinkIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6.5 3.5h6v6" />
      <path d="M12.3 3.7 4.2 11.8" />
    </svg>
  );
}

function SlidersIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
      <circle cx="5.5" cy="4.5" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="10.5" cy="8" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="6.5" cy="11.5" r="1.4" fill="currentColor" stroke="none" />
    </svg>
  );
}

const DEFAULT_POOL_POLICY: RuntimePresetPoolPolicy = {
  strategy: "smart_balance",
  stickySession: true,
  lowQuotaThresholdPct: 5,
  defaultCooldownMinutes: 10,
};

function readProviderModelOverride(provider: RuntimeProviderRecord): string {
  const cfg = provider.config && typeof provider.config === "object" && !Array.isArray(provider.config)
    ? (provider.config as Record<string, unknown>)
    : undefined;
  return typeof cfg?.model === "string" ? cfg.model.trim() : "";
}

function readProviderIsolationEnvVar(provider: RuntimeProviderRecord): string {
  const cfg = provider.config && typeof provider.config === "object" && !Array.isArray(provider.config)
    ? (provider.config as Record<string, unknown>)
    : undefined;
  return typeof cfg?.isolationEnvVar === "string" ? cfg.isolationEnvVar.trim() : "";
}

function formatCooldownRemaining(cooldownUntil?: number): string {
  if (!cooldownUntil || !Number.isFinite(cooldownUntil)) return "";
  const diffMs = cooldownUntil - Date.now();
  if (diffMs <= 0) return "";
  const mins = Math.max(1, Math.ceil(diffMs / 60_000));
  if (mins >= 60) {
    const hours = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `${hours}h${rem}m` : `${hours}h`;
  }
  return `${mins}m`;
}

export default function AgentRuntimeSettings({
  destination,
  pendingLoginRequest,
  onConsumePendingLogin,
}: AgentRuntimeSettingsProps = {}) {
  const { tr, locale } = useI18n();
  const windows = usePlatformCapabilities().platform === "windows";
  const [providers, setProviders] = useState<RuntimeProviderRecord[]>([]);
  const [failoverTargetKey, setFailoverTargetKey] = useState<string | null>(null);
  const [poolState, setPoolState] = useState<RuntimePoolStateResponse | null>(null);
  const [poolSavingPreset, setPoolSavingPreset] = useState<string | null>(null);
  const [updatesById, setUpdatesById] = useState<Record<string, RuntimeUpdateInfo>>({});
  const [authById, setAuthById] = useState<Record<string, RuntimeAuthStateInfo>>({});
  const [quotaById, setQuotaById] = useState<Record<string, RuntimeQuotaSnapshot>>({});
  const [mediaCatalog, setMediaCatalog] = useState<MediaCatalogSnapshot | null>(null);
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [refreshingQuotaId, setRefreshingQuotaId] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  // Multi-slot editor & pool policy modals
  const [slotEditorTarget, setSlotEditorTarget] = useState<RuntimeSlotEditorTarget | null>(null);
  const [poolPolicyTarget, setPoolPolicyTarget] = useState<RuntimePoolPolicyTarget | null>(null);

  // Software-level System Assistant (Overview Curator & auxiliary lightweight tasks)
  const [systemAssistant, setSystemAssistant] = useState<SystemAssistantState | null>(null);
  const [systemAssistantSaving, setSystemAssistantSaving] = useState(false);
  const primaryPartnerTicketRef = useRef(0);
  const primaryPartnerAppliedRef = useRef(0);
  const auxSettingsTicketRef = useRef(0);
  const auxSettingsAppliedRef = useRef(0);
  const auxResolvedTicketRef = useRef(0);
  const auxResolvedAppliedRef = useRef(0);
  const [assistantOpen, setAssistantOpen] = useState(() => destination?.target === "assistant-model");
  const [primaryPartner, setPrimaryPartner] = useState<AgentProfile | null>(null);
  const [primaryBrainSaving, setPrimaryBrainSaving] = useState(false);
  const [systemAuxCatalog, setSystemAuxCatalog] = useState<RuntimeModelCatalog | null>(null);
  const [systemAuxCatalogLoading, setSystemAuxCatalogLoading] = useState(false);
  const [customModelMode, setCustomModelMode] = useState(false);
  const [customModelInput, setCustomModelInput] = useState("");

  useEffect(() => {
    if (destination?.target === "assistant-model") {
      setAssistantOpen(true);
    }
  }, [destination]);

  // Overflow popover menu key: `installed:<id>` | `catalog:<id>`
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);

  // Catalog browsing
  const [catalogKind, setCatalogKind] = useState<CatalogKindFilter>("all");
  const [catalogQuery, setCatalogQuery] = useState("");
  const [copiedKey, setCopiedKey] = useState("");

  // Path override modal
  const [pathTarget, setPathTarget] = useState<PathModalTarget | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [pathSaving, setPathSaving] = useState(false);
  const [pathPicking, setPathPicking] = useState(false);
  const [pathError, setPathError] = useState("");

  // Persistent install / upgrade manager (survives navigation & supports background updates)
  const installState = useSyncExternalStore(
    runtimeInstallManager.subscribe,
    runtimeInstallManager.getSnapshot,
    runtimeInstallManager.getSnapshot,
  );
  const [installClockNow, setInstallClockNow] = useState(() => Date.now());
  const seenCompletionSeqRef = useRef(installState.completionSeq);

  // Terminal-free login modal
  const [loginTarget, setLoginTarget] = useState<LoginModalTarget | null>(null);
  const [loginJob, setLoginJob] = useState<RuntimeLoginJob | null>(null);
  const [loginTerminalCmd, setLoginTerminalCmd] = useState<{
    executable: string;
    args: string[];
    display: string;
    env?: Record<string, string>;
  } | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState("");
  const openedAuthUrlRef = useRef<string>("");
  const [loggingOutProviderId, setLoggingOutProviderId] = useState<string | null>(null);
  const [resetTarget, setResetTarget] = useState<ResetModalTarget | null>(null);
  const [removeTarget, setRemoveTarget] = useState<RemoveModalTarget | null>(null);
  const [engineActionBusy, setEngineActionBusy] = useState(false);

  // Close overflow menu on outside click or Escape
  useEffect(() => {
    if (!openMenuKey) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-rt-menu-root]")) return;
      setOpenMenuKey(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenMenuKey(null);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenuKey]);

  const refreshMetadata = useCallback(async (force = false) => {
    setQuotaLoading(true);
    const updatesTask = workspaceRpc<RuntimeUpdateInfo[]>("runtime_check_updates", { force })
      .then((updates) => {
        const nextUpdates: Record<string, RuntimeUpdateInfo> = {};
        for (const item of updates) nextUpdates[item.providerId] = item;
        setUpdatesById(nextUpdates);
        return updates;
      })
      .catch(() => [] as RuntimeUpdateInfo[]);

    const authTask = workspaceRpc<RuntimeAuthStateInfo[]>("runtime_auth_status", { force })
      .then((auths) => {
        const nextAuth: Record<string, RuntimeAuthStateInfo> = {};
        for (const item of auths) nextAuth[item.providerId] = item;
        setAuthById(nextAuth);
        const builtin = nextAuth[KEYLINE_RUNTIME_ID];
        if (builtin) {
          const available = builtin.status === "authenticated";
          setProviders((list) => list.map((p) => isKeylineRuntime(p) && p.available !== available ? { ...p, available } : p));
        }
        return auths;
      })
      .catch(() => [] as RuntimeAuthStateInfo[]);

    const quotaTask = workspaceRpc<RuntimeQuotaSnapshot[]>("runtime_quota_status", { force })
      .then((quotas) => {
        const nextQuota: Record<string, RuntimeQuotaSnapshot> = {};
        for (const item of quotas) nextQuota[item.providerId] = item;
        setQuotaById(nextQuota);
        return quotas;
      })
      .catch(() => [] as RuntimeQuotaSnapshot[])
      .finally(() => {
        setQuotaLoading(false);
      });

    const [updates, auths, quotas, nextPool, nextMedia] = await Promise.all([
      updatesTask,
      authTask,
      quotaTask,
      workspaceRpc<RuntimePoolStateResponse>("runtime_pool_settings_get").catch(() => null),
      workspaceRpc<MediaCatalogSnapshot>("cloud_media_catalog_get", { force }).catch(() => null),
    ]);
    if (nextPool) setPoolState(nextPool);
    setMediaCatalog(nextMedia);
    return { updates, auths, quotas };
  }, []);

  const refreshProviderQuota = useCallback(async (providerId: string) => {
    setOpenMenuKey(null);
    setRefreshingQuotaId(providerId);
    try {
      const [list, nextPool] = await Promise.all([
        workspaceRpc<RuntimeQuotaSnapshot[]>("runtime_quota_status", {
          force: true,
          providerId,
        }),
        workspaceRpc<RuntimePoolStateResponse>("runtime_pool_settings_get").catch(() => null),
      ]);
      if (list.length > 0) {
        setQuotaById((prev) => {
          const next = { ...prev };
          for (const item of list) next[item.providerId] = item;
          return next;
        });
      }
      if (nextPool) setPoolState(nextPool);
    } catch {
      // Non-fatal quota refresh error
    } finally {
      setRefreshingQuotaId((prev) => (prev === providerId ? null : prev));
    }
  }, []);

  const load = useCallback(async (refreshMeta = false, forceMeta = false) => {
    const partnerTicket = ++primaryPartnerTicketRef.current;
    const auxSettingsTicket = ++auxSettingsTicketRef.current;
    const auxResolvedTicket = ++auxResolvedTicketRef.current;
    try {
      const [list, auxState, nextPool, orgAgents] = await Promise.all([
        workspaceRpc<RuntimeProviderRecord[]>("runtime_providers_list"),
        workspaceRpc<SystemAssistantState>("system_assistant_settings_get").catch(() => null),
        workspaceRpc<RuntimePoolStateResponse>("runtime_pool_settings_get").catch(() => null),
        workspaceRpc<AgentProfile[]>("agents_list").catch(() => null),
      ]);
      setProviders(list);
      if (auxState) {
        const applySettings = auxSettingsTicket > auxSettingsAppliedRef.current;
        const applyResolved = auxResolvedTicket > auxResolvedAppliedRef.current;
        if (applySettings) auxSettingsAppliedRef.current = auxSettingsTicket;
        if (applyResolved) auxResolvedAppliedRef.current = auxResolvedTicket;
        if (applySettings || applyResolved) {
          setSystemAssistant((prev) => {
            if (!prev) return auxState;
            return {
              settings: applySettings ? auxState.settings : prev.settings,
              resolved: applyResolved ? auxState.resolved : prev.resolved,
            };
          });
        }
      }
      if (nextPool) setPoolState(nextPool);
      if (orgAgents && partnerTicket > primaryPartnerAppliedRef.current) {
        primaryPartnerAppliedRef.current = partnerTicket;
        const activePrimary = orgAgents.find((a) => !a.archived) ?? orgAgents[0] ?? null;
        setPrimaryPartner(activePrimary);
      }
      setError("");
      if (refreshMeta) {
        void refreshMetadata(forceMeta);
      }
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }, [refreshMetadata]);

  const externalProviders = useMemo(
    () => sortRuntimeProvidersByReadiness(providers.filter(isExternalRuntimeProvider)),
    [providers],
  );

  const savePrimaryBrain = useCallback(async (
    nextProviderId: string,
    nextModelId: string,
    nextPinProviderSlot?: boolean,
    extras?: { reasoningEffort?: ReasoningEffortLevel | "" },
  ) => {
    if (!primaryPartner || !nextProviderId.trim()) return;
    const partnerTicket = ++primaryPartnerTicketRef.current;
    setPrimaryBrainSaving(true);
    setError("");
    try {
      const currentEffort = readAgentReasoningEffortOverride(primaryPartner);
      const nextEffort = extras?.reasoningEffort !== undefined ? extras.reasoningEffort : currentEffort;
      let nextOverride = withAgentModelOverride(primaryPartner.runtimeOverride, nextModelId);
      nextOverride = withAgentPinProviderSlot(nextOverride, nextPinProviderSlot ?? readAgentPinProviderSlot(primaryPartner));
      nextOverride = withAgentReasoningEffort(nextOverride, nextEffort);
      const saved = await workspaceRpc<AgentProfile>("agent_upsert", {
        id: primaryPartner.id,
        ...(primaryPartner.orgId ? { orgId: primaryPartner.orgId } : {}),
        name: primaryPartner.name,
        description: primaryPartner.description ?? "",
        avatar: primaryPartner.avatar,
        runtimeProviderId: nextProviderId.trim(),
        runtimeOverride: nextOverride ?? null,
        reasoningEffort: nextEffort || null,
        systemPrompt: primaryPartner.systemPrompt ?? "",
        ...(primaryPartner.defaultCwd ? { defaultCwd: primaryPartner.defaultCwd } : {}),
        workspacePolicy: primaryPartner.workspacePolicy,
        executionSafetyMode: primaryPartner.executionSafetyMode,
        skillIds: primaryPartner.skillIds,
        extensionIds: primaryPartner.extensionIds,
        mcpPolicy: primaryPartner.mcpPolicy,
        memoryMode: primaryPartner.memoryMode,
        maxConcurrency: primaryPartner.maxConcurrency,
      });
      if (partnerTicket > primaryPartnerAppliedRef.current) {
        primaryPartnerAppliedRef.current = partnerTicket;
        setPrimaryPartner(saved);
      }
      const auxResolvedTicket = ++auxResolvedTicketRef.current;
      const nextAux = await workspaceRpc<SystemAssistantState>("system_assistant_settings_get").catch(() => null);
      if (nextAux && auxResolvedTicket > auxResolvedAppliedRef.current) {
        auxResolvedAppliedRef.current = auxResolvedTicket;
        setSystemAssistant((prev) => (prev ? { ...prev, resolved: nextAux.resolved } : nextAux));
      }
      setStatus(tr("已更新全局主力大脑", "Global primary brain updated"));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setPrimaryBrainSaving(false);
    }
  }, [primaryPartner, tr]);

  const refreshBuiltin = useCallback(async () => {
    const providerId = KEYLINE_RUNTIME_ID;
    setRefreshingQuotaId(providerId);
    setError("");
    try {
      const args = { providerId, force: true };
      const [[auth], [quota]] = await Promise.all([
        workspaceRpc<RuntimeAuthStateInfo[]>("runtime_auth_status", args),
        workspaceRpc<RuntimeQuotaSnapshot[]>("runtime_quota_status", args),
      ]);
      setAuthById(prev => ({ ...prev, [providerId]: auth }));
      setQuotaById(prev => ({ ...prev, [providerId]: quota }));
      await load();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setRefreshingQuotaId(prev => prev === providerId ? null : prev);
    }
  }, [load]);

  const selectedAuxProviderId = systemAssistant?.settings.providerId ?? "";
  const selectedAuxModel = systemAssistant?.settings.model ?? "";
  const selectedAuxProvider = useMemo(
    () => (selectedAuxProviderId ? providers.find((p) => p.id === selectedAuxProviderId) : undefined),
    [providers, selectedAuxProviderId],
  );

  useEffect(() => {
    if (!selectedAuxProvider || !selectedAuxProvider.available || isKeylineRuntime(selectedAuxProvider)) {
      setSystemAuxCatalog(null);
      setSystemAuxCatalogLoading(false);
      return;
    }
    let cancelled = false;
    setSystemAuxCatalogLoading(true);
    void workspaceRpc<RuntimeModelCatalog>("runtime_models", {
      providerId: selectedAuxProvider.id,
      refresh: false,
    })
      .then((catalog) => {
        if (!cancelled) setSystemAuxCatalog(catalog);
      })
      .catch(() => {
        if (!cancelled) setSystemAuxCatalog(null);
      })
      .finally(() => {
        if (!cancelled) setSystemAuxCatalogLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedAuxProvider?.id, selectedAuxProvider?.available, selectedAuxProvider?.command, selectedAuxProvider?.detectedVersion]);

  useEffect(() => {
    const models = systemAuxCatalog?.models ?? [];
    const hasCustomValue = Boolean(
      selectedAuxModel && (models.length === 0 || !models.some((m) => m.id === selectedAuxModel)),
    );
    setCustomModelMode(hasCustomValue);
    setCustomModelInput(selectedAuxModel);
  }, [selectedAuxProviderId, selectedAuxModel, systemAuxCatalog]);

  const saveSystemAssistantPatch = useCallback(async (patch: Record<string, unknown>) => {
    const auxSettingsTicket = ++auxSettingsTicketRef.current;
    const auxResolvedTicket = ++auxResolvedTicketRef.current;
    setSystemAssistantSaving(true);
    setError("");
    try {
      const updated = await workspaceRpc<SystemAssistantState>("system_assistant_settings_update", {
        settings: patch,
      });
      const applySettings = auxSettingsTicket > auxSettingsAppliedRef.current;
      const applyResolved = auxResolvedTicket > auxResolvedAppliedRef.current;
      if (applySettings) auxSettingsAppliedRef.current = auxSettingsTicket;
      if (applyResolved) auxResolvedAppliedRef.current = auxResolvedTicket;
      if (applySettings || applyResolved) {
        setSystemAssistant((prev) => {
          if (!prev) return updated;
          return {
            settings: applySettings ? updated.settings : prev.settings,
            resolved: applyResolved ? updated.resolved : prev.resolved,
          };
        });
      }
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setSystemAssistantSaving(false);
    }
  }, []);

  useEffect(() => {
    void load(true, false);
    void runtimeInstallManager.hydrateFromBackend();
  }, [load]);

  // Tick inline card timer smoothly while an install/upgrade runs in background
  useEffect(() => {
    if (installState.activeJob?.status !== "running" || installState.modalOpen) return;
    setInstallClockNow(Date.now());
    const timer = window.setInterval(() => {
      setInstallClockNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [installState.activeJob?.jobId, installState.activeJob?.status, installState.modalOpen]);

  // Refresh installed providers, versions, auth, and quotas after every completed install/upgrade job
  useEffect(() => {
    if (installState.completionSeq === seenCompletionSeqRef.current) return;
    seenCompletionSeqRef.current = installState.completionSeq;
    void load(true, true);
  }, [installState.completionSeq, load]);

  // Poll running terminal-free login job
  useEffect(() => {
    if (!loginJob || loginJob.status !== "running") return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void workspaceRpc<RuntimeLoginJob | null>("runtime_login_status", { jobId: loginJob.jobId })
        .then((latest) => {
          if (cancelled || !latest) return;
          setLoginJob(latest);
          if (!latest.opensBrowser && latest.authUrl && openedAuthUrlRef.current !== latest.authUrl) {
            openedAuthUrlRef.current = latest.authUrl;
            void invoke("agent_runtime_open_url", { url: latest.authUrl }).catch(() => {});
          }
          if (latest.status === "succeeded") {
            void load(true, true);
          }
        })
        .catch(() => {});
    }, 700);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [loginJob?.jobId, loginJob?.status, load]);

  const configuredByKey = useMemo(() => {
    const map = new Map<string, RuntimeProviderRecord>();
    for (const p of providers) {
      map.set(p.id, p);
      if (p.preset) map.set(`preset:${p.preset}`, p);
    }
    return map;
  }, [providers]);

  const sortedProviders = useMemo(
    () => sortRuntimeProvidersByReadiness(providers, authById),
    [providers, authById],
  );

  const engineGroups = useMemo(() => {
    const groups = groupRuntimeProvidersByEngine(providers);
    return groups
      .map((group, index) => {
        const bestRank = Math.min(...group.slots.map((s) => runtimeProviderReadinessRank(s, authById)));
        return { group, index, bestRank };
      })
      .sort((a, b) => Number(isKeylineRuntime(b.group.primary)) - Number(isKeylineRuntime(a.group.primary))
        || (a.bestRank - b.bestRank) || (a.index - b.index))
      .map((item) => item.group);
  }, [providers, authById]);

  const failoverTarget = engineGroups.find((group) => group.key === failoverTargetKey);
  const allEngineNameByKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of engineGroups) {
      map.set(group.key, findCatalogForProvider(group.primary)?.shortName ?? providerDisplayLabel(group.primary));
    }
    return map;
  }, [engineGroups]);
  const backupChoices = engineGroups
    .filter((group) => group.key !== failoverTargetKey && group.poolEligibleSlots.length > 0)
    .map((group) => ({
      key: group.key,
      name: findCatalogForProvider(group.primary)?.shortName ?? providerDisplayLabel(group.primary),
      provider: group.poolEligibleSlots.find((slot) => slot.available) ?? group.poolEligibleSlots[0]!,
    }));
  const failoverTargetProvider = failoverTarget
    ? (failoverTarget.poolEligibleSlots.find((slot) => slot.available) ?? failoverTarget.poolEligibleSlots[0] ?? failoverTarget.primary)
    : undefined;

  const outdatedEntries = useMemo(() => {
    const list: RuntimeCatalogEntry[] = [];
    const seenPresets = new Set<string>();
    for (const p of sortedProviders) {
      const update = updatesById[p.id];
      if (!update?.updateAvailable || !update.canAutoUpgrade) continue;
      const entry = findCatalogForProvider(p);
      if (entry && !seenPresets.has(entry.preset)) {
        seenPresets.add(entry.preset);
        list.push(entry);
      }
    }
    return list;
  }, [sortedProviders, updatesById]);

  const idleOutdatedEntries = useMemo(
    () => outdatedEntries.filter(
      (entry) => !isPresetRunning(installState, entry.preset) && !isPresetQueued(installState, entry.preset),
    ),
    [outdatedEntries, installState],
  );

  // Section 2 strictly shows engines NOT yet installed & available in Section 1
  const availableToAddCatalog = useMemo(() => (
    ACTIVE_RUNTIME_CATALOG.filter((entry) => {
      const installed = configuredByKey.get(entry.id) ?? configuredByKey.get(`preset:${entry.preset}`);
      return !installed?.available;
    })
  ), [configuredByKey]);

  const cliCount = useMemo(
    () => availableToAddCatalog.filter((e) => e.kind === "cli_process").length,
    [availableToAddCatalog],
  );
  const acpCount = useMemo(
    () => availableToAddCatalog.filter((e) => e.kind === "acp_local").length,
    [availableToAddCatalog],
  );

  const visibleCatalog = useMemo(() => {
    const q = catalogQuery.trim().toLowerCase();
    return availableToAddCatalog.filter((entry) => {
      if (catalogKind !== "all" && entry.kind !== catalogKind) return false;
      if (!q) return true;
      return runtimeCatalogMatches(entry, q) || entry.description.toLowerCase().includes(q);
    });
  }, [availableToAddCatalog, catalogKind, catalogQuery]);

  const queryMatchesInstalled = useMemo(() => {
    const q = catalogQuery.trim().toLowerCase();
    if (!q || visibleCatalog.length > 0) return false;
    return providers.some((p) => {
      const entry = findCatalogForProvider(p);
      return [p.name, p.command ?? "", p.preset ?? "", entry?.shortName ?? "", entry?.vendor ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [catalogQuery, providers, visibleCatalog.length]);

  function copyText(key: string, text: string, feedback?: string) {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      if (feedback) setStatus(feedback);
      window.setTimeout(() => {
        setCopiedKey((cur) => (cur === key ? "" : cur));
      }, 1600);
    }).catch(() => {});
  }

  async function scanAndCheck() {
    setScanning(true);
    setError("");
    setStatus("");
    try {
      const list = await workspaceRpc<RuntimeProviderRecord[]>("runtime_discover");
      setProviders(list);
      const { updates } = await refreshMetadata(true);
      const readyCount = list.filter((p) => p.available).length;
      const outdatedCount = updates.filter((u) => u.updateAvailable).length;
      setStatus(
        outdatedCount > 0
          ? tr(
            "本机可用 {readyCount} 款引擎，其中 {outdatedCount} 款有新版本。",
            readyCount === 1
              ? "1 local runtime available ({outdatedCount} update available)."
              : outdatedCount === 1
                ? "{readyCount} local runtimes available (1 update available)."
                : "{readyCount} local runtimes available ({outdatedCount} updates available).",
            { readyCount, outdatedCount },
          )
          : tr(
            "已扫描并检查版本，本机可用 {readyCount} 款引擎，当前均为最新。",
            readyCount === 1
              ? "Scan complete: 1 local runtime available, up to date."
              : "Scan complete: {readyCount} local runtimes available, all up to date.",
            { readyCount },
          ),
      );
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setScanning(false);
    }
  }

  function buildInstallRequestItem(entry: RuntimeCatalogEntry) {
    const existing = configuredByKey.get(entry.id) ?? configuredByKey.get(`preset:${entry.preset}`);
    const updateInfo = existing ? updatesById[existing.id] : undefined;
    const action: "install" | "upgrade" = existing?.available ? "upgrade" : "install";
    return {
      entry,
      fromVersion: formatShortVersion(existing?.detectedVersion),
      targetVersion: formatShortVersion(updateInfo?.latestVersion),
      action,
    };
  }

  function startInstallOrUpgrade(entry: RuntimeCatalogEntry) {
    setOpenMenuKey(null);
    setError("");
    setStatus("");
    const alreadyRunningInBackground = installState.activeJob?.status === "running" && !installState.modalOpen;
    const item = buildInstallRequestItem(entry);
    void runtimeInstallManager.startOrEnqueue([item], {
      openModal: !alreadyRunningInBackground,
    });
  }

  function startUpgradeAll() {
    if (idleOutdatedEntries.length === 0) return;
    setError("");
    setStatus("");
    const alreadyRunningInBackground = installState.activeJob?.status === "running" && !installState.modalOpen;
    const items = idleOutdatedEntries.map((entry) => buildInstallRequestItem(entry));
    void runtimeInstallManager.startOrEnqueue(items, {
      openModal: !alreadyRunningInBackground,
    });
  }

  function getPolicyForPreset(preset?: string): RuntimePresetPoolPolicy {
    if (!preset) return DEFAULT_POOL_POLICY;
    return poolState?.settings.byPreset[preset.toLowerCase()] ?? DEFAULT_POOL_POLICY;
  }

  async function savePoolPolicy(
    preset: string,
    patch: Partial<RuntimePresetPoolPolicy>,
    slotOrder?: string[],
  ) {
    setPoolSavingPreset(preset);
    setError("");
    try {
      const updated = await workspaceRpc<RuntimePoolStateResponse>("runtime_pool_settings_update", {
        preset,
        ...patch,
        ...(slotOrder ? { slotOrder } : {}),
      });
      setPoolState(updated);
      if (slotOrder) {
        await load(false, false);
      }
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setPoolSavingPreset((prev) => (prev === preset ? null : prev));
    }
  }

  async function updateSlotRole(providerId: string, poolRole: RuntimeSlotRole) {
    setOpenMenuKey(null);
    setBusy(true);
    setError("");
    try {
      await workspaceRpc<RuntimeProviderRecord>("runtime_slot_update", {
        providerId,
        poolRole,
      });
      await load(false, false);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  async function moveSlotOrder(preset: string, slots: RuntimeProviderRecord[], index: number, delta: -1 | 1) {
    setOpenMenuKey(null);
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= slots.length) return;
    const ids = slots.map((s) => s.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(nextIdx, 0, moved!);
    await savePoolPolicy(preset, {}, ids);
  }

  async function deleteAdditionalSlot(provider: RuntimeProviderRecord) {
    setOpenMenuKey(null);
    setBusy(true);
    setError("");
    try {
      const res = await workspaceRpc<{ id: string; migratedAgentCount: number }>("runtime_slot_delete", {
        providerId: provider.id,
      });
      await load(true, false);
      setStatus(
        res.migratedAgentCount > 0
          ? tr("已移除槽位「{name}」，并将 {count} 位伙伴自动迁回默认槽位。", "Removed slot \"{name}\" and migrated {count} partner(s) back to the default slot.", {
            name: readProviderSlotLabel(provider),
            count: res.migratedAgentCount,
          })
          : tr("已移除槽位「{name}」。", "Removed slot \"{name}\".", {
            name: readProviderSlotLabel(provider),
          }),
      );
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  async function clearSlotCooldown(providerId: string) {
    setOpenMenuKey(null);
    setError("");
    try {
      const updated = await workspaceRpc<RuntimePoolStateResponse>("runtime_slot_clear_cooldown", {
        providerId,
      });
      setPoolState(updated);
      await refreshProviderQuota(providerId);
      setStatus(tr("已解除该槽位的限流冷却状态。", "Cleared rate-limit cooldown for this slot."));
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }

  async function openLoginModal(
    entry: RuntimeCatalogEntry,
    provider?: RuntimeProviderRecord,
    codeBuddySite: LoginModalTarget["codeBuddySite"] = locale === "en-US" ? "external" : "internal",
    reauth = false,
  ) {
    setOpenMenuKey(null);
    setLoginTarget({ entry, provider, codeBuddySite, reauth });
    setLoginJob(null);
    setLoginTerminalCmd(null);
    setLoginError("");
    openedAuthUrlRef.current = "";

    const mode = entry.authSpec?.mode;
    if (mode === "browser_oauth" || mode === "device_or_qr") {
      setLoginBusy(true);
      try {
        const started = await workspaceRpc<RuntimeLoginJob>("runtime_login_start", {
          preset: entry.preset,
          ...(entry.preset === "codebuddy" ? { codeBuddySite } : {}),
          ...(entry.preset === "kimi" ? { kimiRegion: codeBuddySite === "external" ? "global" : "mainland-cn" } : {}),
          ...(provider?.id ? { providerId: provider.id } : {}),
          ...(reauth ? { reauth: true } : {}),
        });
        setLoginJob(started);
        if (!started.opensBrowser && started.authUrl && openedAuthUrlRef.current !== started.authUrl) {
          openedAuthUrlRef.current = started.authUrl;
          void invoke("agent_runtime_open_url", { url: started.authUrl }).catch(() => {});
        }
      } catch (failure) {
        setLoginError(errorMessage(failure));
      } finally {
        setLoginBusy(false);
      }
    } else if (mode === "tui_fallback") {
      void workspaceRpc<{ executable: string; args: string[]; display: string; env?: Record<string, string> }>(
        "runtime_terminal_login_command",
        {
          preset: entry.preset,
          ...(provider?.id ? { providerId: provider.id } : {}),
        },
      )
        .then((resolved) => setLoginTerminalCmd(resolved))
        .catch(() => {});
    }
  }

  async function launchTerminalLogout(entry: RuntimeCatalogEntry, provider?: RuntimeProviderRecord) {
    const resolved = await workspaceRpc<{ executable: string; args: string[]; display: string; env?: Record<string, string> }>(
      "runtime_terminal_login_command",
      {
        preset: entry.preset,
        ...(provider?.id ? { providerId: provider.id } : {}),
        action: "logout",
      },
    );
    await invoke("agent_runtime_open_terminal_login", {
      executable: resolved.executable,
      args: resolved.args,
      ...(resolved.env && Object.keys(resolved.env).length > 0 ? { env: resolved.env } : {}),
    });
  }

  async function logoutProvider(entry: RuntimeCatalogEntry, provider: RuntimeProviderRecord) {
    setOpenMenuKey(null);
    setLoggingOutProviderId(provider.id);
    setError("");
    setStatus("");
    try {
      const res = await workspaceRpc<RuntimeLogoutResult>("runtime_logout", {
        preset: entry.preset,
        providerId: provider.id,
      });
      if (res.loggedOut) {
        await load(true, true);
        setStatus(tr(
          "已退出「{name}」登录，现在可以重新登录或切换账号。",
          "Signed out of \"{name}\". You can now sign in again or switch accounts.",
          { name: entry.shortName },
        ));
      } else if (res.requiresTerminal) {
        await launchTerminalLogout(entry, provider);
        setStatus(tr(
          "已为你打开终端，请在终端内输入 /logout 或按提示退出「{name}」登录，完成后点击「重新检测」。",
          "Opened a terminal to sign out of \"{name}\". Run /logout (or follow the prompt), then click \"Rescan\".",
          { name: entry.shortName },
        ));
      }
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setLoggingOutProviderId((curr) => (curr === provider.id ? null : curr));
    }
  }

  async function confirmResetEngine() {
    if (!resetTarget || engineActionBusy) return;
    setEngineActionBusy(true);
    setError("");
    setStatus("");
    try {
      const res = await workspaceRpc<{
        provider: RuntimeProviderRecord;
        resetSessionCount: number;
        logoutResult?: RuntimeLogoutResult;
        logoutError?: string;
      }>("runtime_engine_reset", {
        providerId: resetTarget.provider.id,
        logout: resetTarget.alsoLogout,
      });
      const name = resetTarget.displayTitle;
      const entry = resetTarget.entry;
      const provider = resetTarget.provider;
      setResetTarget(null);
      await load(true, true);
      if (res.logoutResult?.requiresTerminal && entry) {
        await launchTerminalLogout(entry, provider).catch(() => {});
        setStatus(tr(
          "已重置「{name}」配置与活跃会话；已打开终端以便执行 /logout 退出账号。",
          "Reset \"{name}\" configuration and active sessions; opened a terminal so you can run /logout.",
          { name },
        ));
      } else if (res.logoutError) {
        setStatus(tr(
          "已重置「{name}」配置与活跃会话（退出登录未完成：{err}）。",
          "Reset \"{name}\" configuration and active sessions (sign-out incomplete: {err}).",
          { name, err: res.logoutError },
        ));
      } else if (res.logoutResult?.loggedOut) {
        setStatus(tr(
          "已重置「{name}」配置、清除活跃会话并退出当前登录。",
          "Reset \"{name}\" configuration, cleared active sessions, and signed out.",
          { name },
        ));
      } else {
        setStatus(tr(
          "已重置「{name}」配置并清除活跃会话。",
          "Reset \"{name}\" configuration and cleared active sessions.",
          { name },
        ));
      }
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setEngineActionBusy(false);
    }
  }

  async function confirmRemoveEngine() {
    if (!removeTarget || engineActionBusy) return;
    setEngineActionBusy(true);
    setError("");
    setStatus("");
    try {
      const res = await workspaceRpc<{
        removedIds: string[];
        migratedAgentCount: number;
        uninstalled: boolean;
        dismissed: boolean;
      }>("runtime_engine_remove", {
        providerId: removeTarget.provider.id,
        uninstallManaged: removeTarget.managedInstall && removeTarget.uninstallManaged,
      });
      const name = removeTarget.displayTitle;
      setRemoveTarget(null);
      await load(true, true);
      const parts: string[] = [
        res.uninstalled
          ? tr("已卸载并移除「{name}」", "Uninstalled and removed \"{name}\"", { name })
          : tr("已移除「{name}」", "Removed \"{name}\"", { name }),
      ];
      if (res.migratedAgentCount > 0) {
        parts.push(tr(
          "并将 {count} 位伙伴自动迁移至其他可用引擎",
          "and migrated {count} partner(s) to another available runtime",
          { count: res.migratedAgentCount },
        ));
      }
      setStatus(`${parts.join("，")}。`);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setEngineActionBusy(false);
    }
  }

  async function restoreCatalogEngine(entry: RuntimeCatalogEntry) {
    setOpenMenuKey(null);
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const res = await workspaceRpc<{ restored: boolean; provider?: RuntimeProviderRecord }>(
        "runtime_engine_restore",
        { preset: entry.preset },
      );
      if (res.restored) {
        await load(true, true);
        setStatus(tr("已重新接入「{name}」。", "Reconnected \"{name}\".", { name: entry.shortName }));
      } else if (canAutoInstallRuntime(entry, windows)) {
        startInstallOrUpgrade(entry);
      } else {
        openCatalogPathModal(entry);
      }
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  // Handle login handoff triggered from global RuntimeInstallModal ("立即登录")
  const consumedLoginNonceRef = useRef<number | null>(null);
  useEffect(() => {
    if (!pendingLoginRequest) return;
    if (consumedLoginNonceRef.current === pendingLoginRequest.nonce) return;
    const entry = RUNTIME_CATALOG_BY_PRESET.get(pendingLoginRequest.preset);
    if (!entry) {
      consumedLoginNonceRef.current = pendingLoginRequest.nonce;
      onConsumePendingLogin?.();
      return;
    }
    consumedLoginNonceRef.current = pendingLoginRequest.nonce;
    const provider = configuredByKey.get(entry.id) ?? configuredByKey.get(`preset:${entry.preset}`);
    void openLoginModal(entry, provider);
    onConsumePendingLogin?.();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingLoginRequest?.nonce, pendingLoginRequest?.preset]);

  async function closeLoginModal() {
    if (loginJob?.status === "running") {
      await workspaceRpc("runtime_login_cancel", { jobId: loginJob.jobId }).catch(() => {});
    }
    setLoginTarget(null);
    setLoginJob(null);
    setLoginTerminalCmd(null);
    setLoginError("");
    openedAuthUrlRef.current = "";
  }

  async function launchTerminalLoginFallback(entry: RuntimeCatalogEntry, provider?: RuntimeProviderRecord) {
    setLoginError("");
    if (loginJob?.status === "running") {
      await workspaceRpc("runtime_login_cancel", { jobId: loginJob.jobId }).catch(() => {});
      setLoginJob(null);
    }
    try {
      const resolved = await workspaceRpc<{ executable: string; args: string[]; display: string; env?: Record<string, string> }>(
        "runtime_terminal_login_command",
        {
          preset: entry.preset,
          ...(provider?.id ? { providerId: provider.id } : {}),
        },
      );
      setLoginTerminalCmd(resolved);
      await invoke("agent_runtime_open_terminal_login", {
        executable: resolved.executable,
        args: resolved.args,
        ...(resolved.env && Object.keys(resolved.env).length > 0 ? { env: resolved.env } : {}),
      });
    } catch (failure) {
      setLoginError(errorMessage(failure));
    }
  }

  async function verifyLoginStatusAfterManual() {
    setLoginBusy(true);
    setLoginError("");
    try {
      const { auths } = await refreshMetadata(true);
      if (loginTarget) {
        const providerId = loginTarget.provider?.id ?? loginTarget.entry.id;
        const found = auths.find((item) => item.providerId === providerId);
        if (found?.status === "authenticated") {
          setStatus(tr("「{name}」已完成登录并就绪。", "\"{name}\" is signed in and ready.", {
            name: loginTarget.entry.shortName,
          }));
          await closeLoginModal();
          return;
        }
        if (found?.status === "unauthenticated") {
          setLoginError(tr("尚未检测到有效登录态，请先完成授权流程后再点检测。", "No active sign-in detected yet. Complete authorization first, then check again."));
          return;
        }
      }
      setStatus(tr("已刷新引擎状态。", "Runtime status refreshed."));
      await closeLoginModal();
    } finally {
      setLoginBusy(false);
    }
  }

  function openCatalogPathModal(entry: RuntimeCatalogEntry, existing?: RuntimeProviderRecord) {
    setOpenMenuKey(null);
    setPathTarget({
      id: existing?.id ?? entry.id,
      name: existing?.name ?? entry.name,
      shortName: entry.shortName,
      vendor: entry.vendor,
      kind: entry.kind,
      preset: entry.preset,
      defaultCommand: entry.command,
      existing,
    });
    setPathInput(existing?.command || entry.command);
    setPathError("");
  }

  function openProviderPathModal(provider: RuntimeProviderRecord) {
    setOpenMenuKey(null);
    const matched = findCatalogForProvider(provider);
    if (matched) {
      openCatalogPathModal(matched, provider);
      return;
    }
    setPathTarget({
      id: provider.id,
      name: provider.name,
      shortName: provider.name,
      kind: provider.kind,
      preset: provider.preset ?? "custom",
      defaultCommand: provider.command ?? "",
      existing: provider,
    });
    setPathInput(provider.command ?? "");
    setPathError("");
  }

  function closePathModal() {
    if (pathSaving || pathPicking) return;
    setPathTarget(null);
    setPathInput("");
    setPathError("");
  }

  async function pickExecutableFile() {
    if (!pathTarget || pathPicking || pathSaving) return;
    setPathPicking(true);
    setPathError("");
    try {
      const picked = await invoke<string | null>("agent_runtime_pick_executable", {
        title: tr("选择 {name} 可执行文件", "Select {name} Executable", { name: pathTarget.shortName }),
      });
      if (picked) setPathInput(picked);
    } catch (failure) {
      setPathError(errorMessage(failure));
    } finally {
      setPathPicking(false);
    }
  }

  async function saveEnginePath(event: FormEvent) {
    event.preventDefault();
    if (!pathTarget) return;
    const nextCommand = pathInput.trim();
    if (!nextCommand) {
      setPathError(tr("请输入可执行文件路径或命令名。", "Please enter an executable path or command name."));
      return;
    }
    setPathSaving(true);
    setPathError("");
    setError("");
    const previous = pathTarget.existing;
    try {
      const saved = await workspaceRpc<RuntimeProviderRecord>("runtime_provider_upsert", {
        ...(pathTarget.id ? { id: pathTarget.id } : {}),
        name: pathTarget.name,
        kind: pathTarget.kind,
        preset: pathTarget.preset,
        command: nextCommand,
        config: runtimePathConfig(previous, nextCommand, pathTarget.defaultCommand),
      });
      const checked = await probeRuntimeProvider(workspaceRpc, saved.id);

      if (!checked?.available) {
        if (!previous) {
          await workspaceRpc("runtime_provider_delete", { id: saved.id }).catch(() => {});
        } else if (previous.available && previous.command && previous.command !== nextCommand) {
          await workspaceRpc("runtime_provider_upsert", {
            id: previous.id,
            name: previous.name,
            kind: previous.kind,
            preset: previous.preset,
            command: previous.command,
            config: previous.config ?? {},
          }).catch(() => {});
          await workspaceRpc("runtime_probe", { providerId: previous.id }).catch(() => {});
        }
        await load(true, true);
        setPathError(tr(
          "未能在该路径检测到可执行文件，请检查路径、执行权限或点击「浏览…」重新选择。",
          "No executable found at that path. Check the path and permissions, or click \"Browse…\" to choose another.",
        ));
        return;
      }

      await load(true, true);
      const versionSuffix = checked.detectedVersion
        ? tr("（{ver}）", " ({ver})", { ver: formatShortVersion(checked.detectedVersion) })
        : "";
      setStatus(
        tr("已更新「{name}」路径并校验通过{version}。", "Updated and verified path for \"{name}\"{version}.", {
          name: pathTarget.shortName,
          version: versionSuffix,
        }),
      );
      setPathTarget(null);
      setPathInput("");
      setPathError("");
    } catch (failure) {
      setPathError(errorMessage(failure));
    } finally {
      setPathSaving(false);
    }
  }

  async function removeProvider(id: string) {
    setOpenMenuKey(null);
    setBusy(true);
    setError("");
    try {
      await workspaceRpc("runtime_engine_remove", { providerId: id, uninstallManaged: false });
      await load(true, true);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  const canResetDefault = Boolean(
    pathTarget?.defaultCommand && pathInput.trim() !== pathTarget.defaultCommand,
  );

  const activeBackgroundJob = installState.activeJob?.status === "running" && !installState.modalOpen
    ? installState.activeJob
    : null;
  const activeRunningElapsedClock = installState.activeJob?.status === "running"
    ? formatElapsedClock(Math.max(0, installClockNow - installState.activeJob.startedAt))
    : "00:00";

  const availableAuxiliaryProviders = useMemo(
    () => sortedProviders.filter((p) => p.available),
    [sortedProviders],
  );
  const auxResolvedSummary = useMemo(() => {
    const resolved = systemAssistant?.resolved;
    if (!resolved || resolved.source === "none" || !resolved.providerName) {
      return tr("未启用辅助引擎", "No assistant runtime enabled");
    }
    const modelPart = resolved.providerId === KEYLINE_RUNTIME_ID ? ""
      : resolved.model ? ` · ${resolved.model}` : tr("（默认模型）", " (default model)");
    const followsPrimaryBrain = Boolean(
      resolved.source === "active_agent"
      && primaryPartner
      && resolved.providerId === primaryPartner.runtimeProviderId,
    );
    if (resolved.source === "configured") {
      return tr("已单独指定：{provider}{model}", "Custom: {provider}{model}", {
        provider: resolved.providerName,
        model: modelPart,
      });
    }
    if (followsPrimaryBrain) {
      return tr("跟随主力引擎：{provider}{model}", "Follows Primary Engine: {provider}{model}", {
        provider: resolved.providerName,
        model: modelPart,
      });
    }
    return tr("自动回退：{provider}{model}", "Auto fallback: {provider}{model}", {
      provider: resolved.providerName,
      model: modelPart,
    });
  }, [primaryPartner, systemAssistant, tr]);
  const auxModelOptions = systemAuxCatalog?.models ?? [];
  const hasPrimaryBrain = Boolean(primaryPartner && externalProviders.length > 0);

  return (
    <div className="settings-form rt-settings-form">
      {(hasPrimaryBrain || systemAssistant) && (
        <SettingsGroup
          data-settings-target="primary-brain"
          title={tr("全局主力大脑", "Global Primary Brain")}
          className="rt-group-card rt-primary-brain-card"
        >
          {hasPrimaryBrain && primaryPartner && (
            <>
              <div className="rt-primary-brain-intro">
                {tr(
                  "新任务、未指定默认引擎的空间与自动化规则默认采用这里配置的引擎与模型；后台自动标题、任务概览与项目资料库维护默认优先复用主力引擎的默认模型，也可在下方单独指定。",
                  "Default engine & model for new tasks, spaces without a custom override, and automations. Background auto titles, task overview, and project wiki updates reuse the primary engine's default model by default, or can be overridden below.",
                )}
              </div>
              <div className="rt-primary-brain-picker" data-saving={primaryBrainSaving || undefined}>
                <RuntimeEngineModelField
                  providers={externalProviders}
                  providerId={primaryPartner.runtimeProviderId}
                  modelId={readAgentPickerModelValue(primaryPartner)}
                  reasoningEffort={readAgentReasoningEffortOverride(primaryPartner)}
                  showReasoningControl
                  pinProviderSlot={readAgentPinProviderSlot(primaryPartner)}
                  onChange={(nextProviderId, nextModelId, nextPinProviderSlot, extras) => {
                    void savePrimaryBrain(nextProviderId, nextModelId, nextPinProviderSlot, extras);
                  }}
                />
              </div>
            </>
          )}

          {systemAssistant && (
            <div
              className="rt-primary-brain-aux"
              data-settings-target="assistant-model"
              data-has-primary={hasPrimaryBrain || undefined}
              data-open={assistantOpen || undefined}
            >
              <button
                type="button"
                className="sync-disclosure-trigger rt-aux-disclosure-trigger"
                aria-expanded={assistantOpen}
                onClick={() => setAssistantOpen((open) => !open)}
              >
                <span className="sync-disclosure-copy">
                  <span className="settings-row-label">{tr("后台辅助与自动维护（高级）", "Background Assistant & Automation (Advanced)")}</span>
                  <span className="settings-row-description">
                    {tr(
                      "负责自动标题、任务概览与项目资料库维护 · {summary}",
                      "Powers auto titles, task overview, and project wiki updates · {summary}",
                      { summary: auxResolvedSummary },
                    )}
                  </span>
                </span>
                <svg
                  className={`sync-chevron${assistantOpen ? " is-open" : ""}`}
                  width="14"
                  height="14"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="m6 3.8 4.2 4.2L6 12.2" />
                </svg>
              </button>

              {assistantOpen && (
                <div className="rt-primary-brain-aux-body">
                  <SettingsRow
                    label={tr("辅助执行引擎", "Assistant Runtime")}
                    description={tr(
                      "统一负责任务标题自动生成、任务「概览」自动整理、智能派单与草稿生成；默认优先复用主力引擎的默认模型（自动标题、概览与资料库默认不主动使用 Keyline AI 余额），也可单独指定其他引擎。{summary}",
                      "Powers automatic task titles, task Overview curation, smart routing, and draft generation. Reuses the primary engine's default model by default (auto titles, overview, and wiki do not silently use Keyline AI balance), or pick a dedicated runtime. {summary}",
                      { summary: auxResolvedSummary },
                    )}
                  >
                    <SettingsSelect
                      aria-label={tr("系统辅助执行引擎", "System assistant runtime")}
                      disabled={systemAssistantSaving}
                      value={selectedAuxProviderId}
                      selectedLabel={
                        !selectedAuxProviderId
                          ? tr("跟随主力引擎（自动）", "Follow Primary Engine (Auto)")
                          : selectedAuxProvider
                            ? (selectedAuxProvider.available
                              ? providerDisplayLabel(selectedAuxProvider)
                              : tr("{name}（不可用）", "{name} (unavailable)", { name: providerDisplayLabel(selectedAuxProvider) }))
                            : tr("{id}（不可用）", "{id} (unavailable)", { id: selectedAuxProviderId })
                      }
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setCustomModelMode(false);
                        setCustomModelInput("");
                        void saveSystemAssistantPatch({ providerId: nextId || null });
                      }}
                    >
                      <option value="">{tr("跟随主力引擎（自动）", "Follow Primary Engine (Auto)")}</option>
                      {availableAuxiliaryProviders.map((p) => (
                        <option key={p.id} value={p.id}>
                          {isKeylineRuntime(p)
                            ? tr("Keyline AI", "Keyline AI")
                            : providerDisplayLabel(p)}
                        </option>
                      ))}
                      {selectedAuxProviderId && !availableAuxiliaryProviders.some((p) => p.id === selectedAuxProviderId) && (
                        <option value={selectedAuxProviderId}>
                          {selectedAuxProvider
                            ? tr("{name}（不可用）", "{name} (unavailable)", { name: providerDisplayLabel(selectedAuxProvider) })
                            : tr("{id}（不可用）", "{id} (unavailable)", { id: selectedAuxProviderId })}
                        </option>
                      )}
                    </SettingsSelect>
                  </SettingsRow>

                  {selectedAuxProvider && selectedAuxProvider.available && !isKeylineRuntime(selectedAuxProvider) && (
                    <SettingsRow
                      label={tr("指定轻量模型", "Lightweight Model")}
                      description={
                        systemAuxCatalogLoading && auxModelOptions.length === 0
                          ? tr("正在读取该引擎支持的模型列表…", "Loading supported models for this runtime…")
                          : tr("留空则沿用该引擎默认模型；推荐选用快且省的模型（如 Flash / Haiku / Mini）。", "Leave blank to use the runtime default. Fast, low-cost models (e.g. Flash / Haiku / Mini) are recommended.")
                      }
                    >
                      <div className="rt-aux-model-controls">
                        {auxModelOptions.length > 0 && !customModelMode ? (
                          <SettingsSelect
                            aria-label={tr("系统辅助模型", "System assistant model")}
                            disabled={systemAssistantSaving}
                            value={selectedAuxModel}
                            selectedLabel={
                              !selectedAuxModel
                                ? (systemAuxCatalog?.configuredDefault
                                    ? tr("沿用默认 · {model}", "Use default · {model}", { model: systemAuxCatalog.configuredDefault })
                                    : tr("沿用引擎默认模型", "Use runtime default model"))
                                : (auxModelOptions.find((m) => m.id === selectedAuxModel)?.displayName || selectedAuxModel)
                            }
                            onChange={(e) => {
                              const val = e.target.value;
                              if (val === "__custom__") {
                                setCustomModelMode(true);
                                setCustomModelInput(selectedAuxModel);
                                return;
                              }
                              void saveSystemAssistantPatch({ model: val || null });
                            }}
                          >
                            <option value="">
                              {systemAuxCatalog?.configuredDefault
                                ? tr("沿用默认 · {model}", "Use default · {model}", { model: systemAuxCatalog.configuredDefault })
                                : tr("沿用引擎默认模型", "Use runtime default model")}
                            </option>
                            {auxModelOptions.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.displayName && m.displayName !== m.id ? `${m.displayName} (${m.id})` : m.id}
                              </option>
                            ))}
                            <option value="__custom__">{tr("手动输入模型 ID…", "Enter model ID manually…")}</option>
                          </SettingsSelect>
                        ) : (
                          <div className="rt-aux-custom-model-row">
                            <SettingsInput
                              aria-label={tr("自定义系统辅助模型 ID", "Custom system assistant model ID")}
                              placeholder={tr("留空沿用默认，如 haiku / gemini-2.5-flash", "Leave blank for default, e.g. haiku / gemini-2.5-flash")}
                              disabled={systemAssistantSaving}
                              value={customModelInput}
                              onChange={(e) => setCustomModelInput(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  void saveSystemAssistantPatch({ model: customModelInput.trim() || null });
                                }
                              }}
                            />
                            <Button
                              variant="glass"
                              size="small"
                              disabled={systemAssistantSaving || customModelInput.trim() === selectedAuxModel}
                              onClick={() => {
                                void saveSystemAssistantPatch({ model: customModelInput.trim() || null });
                              }}
                            >
                              {tr("保存", "Save")}
                            </Button>
                            {auxModelOptions.length > 0 && (
                              <Button
                                variant="text"
                                size="small"
                                disabled={systemAssistantSaving}
                                onClick={() => {
                                  setCustomModelMode(false);
                                  setCustomModelInput(selectedAuxModel);
                                }}
                              >
                                {tr("列表", "List")}
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                    </SettingsRow>
                  )}

                  <SettingsRow
                    label={tr("自动生成任务标题", "Auto-generate task titles")}
                    description={tr(
                      "新建任务时在后台异步提炼简短标题并自动更新，手动重命名后不再覆盖。",
                      "Summarizes a concise title for new tasks in the background. Manually renamed titles are never overwritten.",
                    )}
                  >
                    <SettingsSwitch
                      aria-label={tr("自动生成任务标题", "Auto-generate task titles")}
                      checked={systemAssistant.settings.autoGenerateTitle}
                      disabled={systemAssistantSaving}
                      onChange={(e) => {
                        void saveSystemAssistantPatch({ autoGenerateTitle: e.target.checked });
                      }}
                    />
                  </SettingsRow>

                  <SettingsRow
                    label={tr("自动整理任务概览", "Auto-curate task overview")}
                    description={tr(
                      "每轮任务交付后在后台异步收敛事项与产出、自动去重，不再正则盲扒正文表格。",
                      "Consolidates Matters and deliverables in the background after each turn and deduplicates items.",
                    )}
                  >
                    <SettingsSwitch
                      aria-label={tr("自动整理任务概览", "Auto-curate task overview")}
                      checked={systemAssistant.settings.autoCurateOverview}
                      disabled={systemAssistantSaving}
                      onChange={(e) => {
                        void saveSystemAssistantPatch({ autoCurateOverview: e.target.checked });
                      }}
                    />
                  </SettingsRow>

                  <SettingsRow
                    label={tr("自动增量维护项目资料库", "Auto-maintain project wiki")}
                    description={tr(
                      "项目任务推进中（产出文档、拍板决策、子步骤或轮次完成）静默提炼高复用知识并增量合并进项目 Wiki；内置 0-Token 预筛、合并防抖与冷却节流。",
                      "Silently distills reusable knowledge into the Project Wiki as tasks progress (docs, decisions, subtasks, or completed turns), with 0-token pre-filtering, debounced batching, and cooldown throttling.",
                    )}
                  >
                    <SettingsSwitch
                      aria-label={tr("自动增量维护项目资料库", "Auto-maintain project wiki")}
                      checked={systemAssistant.settings.autoCurateProjectWiki}
                      disabled={systemAssistantSaving}
                      onChange={(e) => {
                        void saveSystemAssistantPatch({ autoCurateProjectWiki: e.target.checked });
                      }}
                    />
                  </SettingsRow>
                </div>
              )}
            </div>
          )}
        </SettingsGroup>
      )}

      <section className="settings-section" data-settings-target="engines">
        <div className="settings-section-heading">
          <h2>
            {providers.length > engineGroups.length
              ? tr("已接入（{engines} 款引擎 · {slots} 个槽位）", "Connected ({engines} runtimes · {slots} slots)", {
                engines: engineGroups.length,
                slots: providers.length,
              })
              : tr("已接入（{count}）", "Connected ({count})", { count: providers.length })}
          </h2>
          <div className="rt-section-actions">
            {activeBackgroundJob && (
              <button
                type="button"
                className="rt-header-link rt-header-link-live"
                data-tone="accent"
                title={tr("查看后台更新进度与终端输出", "View background update progress and terminal output")}
                onClick={() => runtimeInstallManager.openModal()}
              >
                <span className="rt-mini-spinner" aria-hidden="true" />
                <span>
                  {installState.batchTotal > 1
                    ? tr("后台更新中 ({current}/{total})", "Updating in background ({current}/{total})", {
                      current: Math.min(installState.batchIndex, installState.batchTotal),
                      total: installState.batchTotal,
                    })
                    : activeBackgroundJob.action === "upgrade"
                      ? tr("后台更新中", "Updating in background")
                      : tr("后台安装中", "Installing in background")}
                </span>
              </button>
            )}
            {idleOutdatedEntries.length > 1 && (
              <button
                type="button"
                className="rt-header-link"
                data-tone="accent"
                onClick={startUpgradeAll}
              >
                {tr("全部更新 ({count})", "Update All ({count})", { count: idleOutdatedEntries.length })}
              </button>
            )}
            <button
              type="button"
              className="rt-header-link"
              disabled={scanning || busy}
              onClick={() => { void scanAndCheck(); }}
            >
              {scanning ? tr("检查中…", "Checking…") : tr("扫描与检查", "Scan & Check")}
            </button>
          </div>
        </div>
        {engineGroups.length === 0 ? (
          <Card className="settings-group rt-group-card">
            <div className="rt-empty-state">
              <span>{tr("尚未检测到本地执行引擎，点击右上角「扫描与检查」或从下方直接一键安装。", "No local runtimes detected yet. Click \"Scan & Check\" above or install one below.")}</span>
            </div>
          </Card>
        ) : (
          <div className="rt-installed-cards">
            {engineGroups.map((group) => {
          const provider = group.primary;
          const catalogEntry = findCatalogForProvider(provider);
          const multiSlotSpec = getRuntimeMultiSlotSpec(catalogEntry ?? provider);
          const displayTitle = catalogEntry?.shortName ?? providerDisplayLabel(provider);
          const updateInfo = updatesById[provider.id];
          const shortVer = formatShortVersion(provider.detectedVersion);
          const kindLabel = provider.kind === "acp_local" ? "ACP" : "CLI";
          const hasUpdate = Boolean(provider.available && updateInfo?.updateAvailable && updateInfo.canAutoUpgrade);
          const isUpdatingThis = Boolean(catalogEntry && isPresetRunning(installState, catalogEntry.preset));
          const isQueuedThis = Boolean(catalogEntry && isPresetQueued(installState, catalogEntry.preset));
          const failedResultThis = catalogEntry ? findFailedResultForPreset(installState, catalogEntry.preset) : undefined;
          const canAddSlot = Boolean(catalogEntry && multiSlotSpec.supported && group.slots.some((s) => s.available));

          const failover = poolState?.settings.failoverByEngine?.[group.key];
          const failoverRules = getEngineFailoverRules(failover, group.key);
          const formatTargetSummary = (target: { engineKey: string; model?: string }) => {
            if (target.engineKey === group.key) {
              return target.model
                ? tr("本引擎 ({model})", "This engine ({model})", { model: target.model })
                : displayTitle;
            }
            const name = allEngineNameByKey.get(target.engineKey) ?? tr("已停用或移除", "Disabled or removed");
            return target.model ? `${name} (${target.model})` : name;
          };
          const formatSourceSummary = (sourceModels: readonly string[], hasMultipleRules: boolean) => {
            if (sourceModels.length === 0) {
              return hasMultipleRules ? tr("其余模型", "Other models") : tr("全部模型", "All models");
            }
            if (sourceModels.length <= 2) return sourceModels.join("、");
            return tr("{models} 等 {count} 个模型", "{models} +{more}", {
              models: sourceModels.slice(0, 2).join("、"),
              count: sourceModels.length,
              more: sourceModels.length - 2,
            });
          };
          const failoverSummaries = failoverRules.map((rule) => {
            const sourceText = formatSourceSummary(rule.sourceModels, failoverRules.length > 1);
            const chainText = rule.backups.map(formatTargetSummary).join(" → ");
            const statusText = rule.preferredBackup
              ? tr("已手动切换至 {target}", "Manually switched to {target}", { target: formatTargetSummary(rule.preferredBackup) })
              : rule.reservePercent > 0
                ? tr("剩余 ≤ {percent}% 时切换", "Switch at ≤ {percent}% remaining", { percent: rule.reservePercent })
                : null;
            return {
              id: rule.id,
              text: [`${sourceText} → ${chainText}`, statusText].filter(Boolean).join(" · "),
            };
          });

          const failoverRow = (
            <div className="rt-engine-failover-row">
              <div className="rt-engine-failover-copy">
                <span className="rt-slot-row-label">{tr("备用模型", "Backup Models")}</span>
                {failoverSummaries.length > 0 ? (
                  <div className="rt-failover-summary-list">
                    {failoverSummaries.map((item) => (
                      <span key={item.id} className="rt-slot-row-sub">{item.text}</span>
                    ))}
                  </div>
                ) : (
                  <span className="rt-slot-row-sub">{tr("未配置", "Not configured")}</span>
                )}
              </div>
              <button
                type="button"
                className="rt-pill-btn"
                aria-label={tr("配置 {name} 的备用模型", "Configure backup models for {name}", { name: displayTitle })}
                disabled={!poolState}
                onClick={() => setFailoverTargetKey(group.key)}
              >
                {tr("配置", "Configure")}
              </button>
            </div>
          );

          const renderQuotaAndNote = (slot: RuntimeProviderRecord, slotDisplayTitle: string, compact = false) => {
            const quota = quotaById[slot.id];
            const isRefreshingQuota = refreshingQuotaId === slot.id;
            const usagePageUrl = quota?.usagePageUrl ?? catalogEntry?.usagePageUrl;
            const groupedWindows = quota ? groupQuotaWindows(quota.windows) : null;
            const hasWindows = Boolean(groupedWindows && groupedWindows.groups.length > 0);
            const metrics = buildLocalUsageMetrics(quota, formatCompactTokens, formatUsdCompact);
            const hasMetrics = metrics.length > 0;
            const hasAlert = Boolean(quota?.rateLimitAlert);
            const showQuotaPanel = Boolean(
              slot.available && ((!quota && quotaLoading) || hasWindows || hasMetrics || hasAlert),
            );
            const inlineNote = slot.available && !showQuotaPanel ? quota?.note : undefined;
            const inlineNoteHasRetry = Boolean(inlineNote && (inlineNote.includes("重试") || /retry/i.test(inlineNote)));
            const inlineNoteHasUsageLink = Boolean(
              inlineNote
              && usagePageUrl
              && (inlineNote.includes("官方用量") || /usage\s+page/i.test(inlineNote)),
            );

            const renderQuotaActionIcons = () => (
              <span className="rt-quota-icon-actions">
                <Tooltip
                  content={isRefreshingQuota ? tr("正在刷新额度…", "Refreshing quota…") : tr("刷新额度", "Refresh quota")}
                  placement="up"
                  renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="rt-quota-icon-btn"
                      aria-label={tr("刷新 {name} 额度", "Refresh {name} quota", { name: slotDisplayTitle })}
                      disabled={isRefreshingQuota}
                      onClick={() => { void refreshProviderQuota(slot.id); }}
                    >
                      <RefreshIcon spinning={isRefreshingQuota} />
                    </button>
                  )}
                />
                {usagePageUrl && (
                  <Tooltip
                    content={tr("打开官方用量页", "Open official usage page")}
                    placement="up"
                    renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="rt-quota-icon-btn"
                        aria-label={tr("打开 {name} 官方用量页", "Open {name} official usage page", { name: slotDisplayTitle })}
                        onClick={() => {
                          void invoke("agent_runtime_open_url", { url: usagePageUrl }).catch(() => {});
                        }}
                      >
                        <ExternalLinkIcon />
                      </button>
                    )}
                  />
                )}
              </span>
            );

            return (
              <>
                {showQuotaPanel && (
                  <div className={compact ? "rt-quota-strip rt-quota-strip-compact" : "rt-quota-strip"}>
                    {!quota && quotaLoading ? (
                      <div className="rt-quota-loading">{tr("正在读取套餐与用量状态…", "Loading plan and usage status…")}</div>
                    ) : quota && (
                      <>
                        {hasWindows && groupedWindows && (
                          <>
                            <div className="rt-quota-head">
                              <span className="rt-quota-head-label">{tr("剩余额度", "Remaining Quota")}</span>
                              {renderQuotaActionIcons()}
                            </div>

                            <div
                              className="rt-quota-list"
                              data-grouped={groupedWindows.grouped || undefined}
                              data-no-reset={!groupedWindows.hasAnyReset || undefined}
                            >
                              {groupedWindows.groups.map((grp, groupIdx) => (
                                <div
                                  key={grp.group || `flat-${groupIdx}`}
                                  className={groupedWindows.grouped ? "rt-quota-group" : "rt-quota-flat"}
                                  data-idle={grp.allIdle || undefined}
                                >
                                  {groupedWindows.grouped && (
                                    <div className="rt-quota-group-name" title={grp.group}>
                                      {grp.group || tr("通用", "General")}
                                    </div>
                                  )}
                                  <div className="rt-quota-rows">
                                    {grp.items.map(({ window: win, shortLabel, tone }) => {
                                      const resetText = formatQuotaResetTime(win.resetsAt);
                                      return (
                                        <div
                                          key={win.id}
                                          className="rt-quota-row"
                                          title={formatQuotaWindowTooltip(win, resetText)}
                                        >
                                          <span className="rt-quota-row-label">{shortLabel}</span>
                                          <div className="rt-quota-bar-track" aria-hidden="true">
                                            <div
                                              className="rt-quota-bar-fill"
                                              data-tone={tone}
                                              style={{ width: `${Math.max(0, Math.min(100, win.remainingPercent))}%` }}
                                            />
                                          </div>
                                          <span className="rt-quota-row-pct" data-tone={tone}>
                                            {formatQuotaPercent(win.remainingPercent)}
                                          </span>
                                          {groupedWindows.hasAnyReset && (
                                            <span className="rt-quota-row-reset">
                                              {resetText}
                                            </span>
                                          )}
                                        </div>
                                      );
                                    })}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </>
                        )}

                        {quota.rateLimitAlert && (
                          <div className="rt-quota-alert">
                            <span className="rt-quota-alert-text">{quota.rateLimitAlert.message}</span>
                            {quota.rateLimitAlert.resetsAt && (
                              <span className="rt-quota-alert-reset">
                                {formatQuotaResetTime(quota.rateLimitAlert.resetsAt)}
                              </span>
                            )}
                          </div>
                        )}

                        {(hasMetrics || !hasWindows) && (
                          <div className="rt-quota-footer">
                            <div className="rt-quota-metrics">
                              {metrics.map((item) => (
                                <span key={item.key} className="rt-metric-item" data-emphasis={item.emphasis || undefined}>
                                  <span className="rt-metric-k">{item.label}</span>
                                  <span className="rt-metric-v">{item.value}</span>
                                </span>
                              ))}
                            </div>
                            {!hasWindows && renderQuotaActionIcons()}
                          </div>
                        )}

                        {quota.note && !hasWindows && (
                          <div className="rt-quota-note">{quota.note}</div>
                        )}
                      </>
                    )}
                  </div>
                )}

                {inlineNote && (
                  <div className="rt-inline-note">
                    <span>{inlineNote}</span>
                    {inlineNoteHasRetry && (
                      <button
                        type="button"
                        className="rt-quota-link-btn"
                        disabled={isRefreshingQuota}
                        onClick={() => { void refreshProviderQuota(slot.id); }}
                      >
                        {isRefreshingQuota ? tr("刷新中…", "Refreshing…") : tr("重试", "Retry")}
                      </button>
                    )}
                    {inlineNoteHasUsageLink && usagePageUrl && (
                      <button
                        type="button"
                        className="rt-quota-link-btn"
                        onClick={() => {
                          void invoke("agent_runtime_open_url", { url: usagePageUrl }).catch(() => {});
                        }}
                      >
                        {tr("打开官方用量页", "Open usage page")}
                      </button>
                    )}
                  </div>
                )}
              </>
            );
          };

          if (isKeylineRuntime(provider)) {
            const quota = quotaById[provider.id];
            const refreshing = refreshingQuotaId === provider.id;
            return (
              <Card key={group.key} className="settings-group rt-engine-card">
                <KeylineRuntimePanel
                  provider={provider}
                  quota={quota}
                  auth={authById[provider.id]}
                  mediaCatalog={mediaCatalog}
                  busy={refreshing || scanning || quotaLoading}
                  onRefresh={refreshBuiltin}
                  resetText={formatQuotaResetTime(quota?.windows[0]?.resetsAt)}
                  refreshIcon={<RefreshIcon spinning={refreshing || quotaLoading} />}
                />
                {failoverRow}
              </Card>
            );
          }

          // ---- Single-slot engine card (clean original layout + optional multi-slot trigger) ----
          if (!group.hasMultiSlots) {
            const authInfo = authById[provider.id];
            const quota = quotaById[provider.id];
            const runtimeState = poolState?.slotStates[provider.id];
            const isUnauthenticated = provider.available && authInfo?.status === "unauthenticated";
            const hasApiKeyPresets = (multiSlotSpec.apiKeyPresets?.length ?? 0) > 0;
            const hasApiKeyConfigured = providerHasConfiguredApiKey(provider, catalogEntry);
            const needsApiKeySetup = Boolean(provider.available && catalogEntry && !catalogEntry.authSpec && hasApiKeyPresets && !hasApiKeyConfigured);
            const isManagedInstall = Boolean(runtimeState?.managedInstall);
            const isLimitAlert = Boolean(quota?.limitReached || quota?.rateLimitAlert || runtimeState?.status === "rate_limited");
            const isRefreshingQuota = refreshingQuotaId === provider.id;
            const usagePageUrl = quota?.usagePageUrl ?? catalogEntry?.usagePageUrl;
            const menuKey = `installed:${provider.id}`;
            const menuOpen = openMenuKey === menuKey;

            const subtitleParts: string[] = [];
            if (shortVer) subtitleParts.push(`v${shortVer}`);
            subtitleParts.push(kindLabel);
            if (provider.available && updateInfo?.latestVersion && !hasUpdate) {
              subtitleParts.push(tr("已是最新", "Up to date"));
            } else if (!provider.available && provider.command) {
              subtitleParts.push(provider.command);
            }
            if (provider.available && quota?.accountLabel) {
              subtitleParts.push(quota.accountLabel);
            }
            if (isUnauthenticated && authInfo?.detail) {
              subtitleParts.push(authInfo.detail);
            }
            const showPlanBadge = Boolean(provider.available && shouldShowPlanBadge(quota?.planLabel, displayTitle));

            return (
              <Card key={group.key} className="settings-group rt-engine-card">
                <div className="rt-installed-row">
                  <div className="rt-installed-main">
                    <div className="rt-installed-icon" data-muted={!provider.available || undefined}>
                      <RuntimeEngineIcon provider={provider} size={18} monochrome={!provider.available} />
                    </div>

                    <div className="rt-installed-copy" title={provider.command || undefined}>
                      <div className="rt-installed-title-line">
                        <span className="rt-installed-name">{displayTitle}</span>
                        {provider.available && hasApiKeyConfigured && (
                          <span className="rt-badge" data-tone="muted">API Key</span>
                        )}
                        {showPlanBadge && quota?.planLabel && (
                          <span
                            className="rt-badge"
                            data-tone="plan"
                            title={tr("来源：{source}", "Source: {source}", { source: quota.source })}
                          >
                            {quota.planLabel}
                          </span>
                        )}
                        {provider.available && isLimitAlert && (
                          <span className="rt-badge" data-tone="danger">{tr("额度受限", "Rate Limited")}</span>
                        )}
                        {!provider.available && (
                          <span className="rt-badge" data-tone="muted">{tr("未检测到", "Not Found")}</span>
                        )}
                        {isUnauthenticated && (
                          <span className="rt-badge" data-tone="warn" title={authInfo?.detail || undefined}>
                            {tr("待登录", "Sign In Needed")}
                          </span>
                        )}
                        {hasUpdate && updateInfo?.latestVersion && (
                          <span className="rt-badge" data-tone="update">
                            {tr("新版 {version}", "New {version}", { version: updateInfo.latestVersion })}
                          </span>
                        )}
                      </div>
                      <div className="rt-installed-meta">
                        {subtitleParts.join(" · ")}
                      </div>
                    </div>

                    <div className="rt-installed-actions">
                      {!provider.available ? (
                        <button
                          type="button"
                          className="rt-pill-btn"
                          onClick={() => openProviderPathModal(provider)}
                        >
                          {tr("修改路径", "Edit Path")}
                        </button>
                      ) : (
                        <>
                          {isUnauthenticated && catalogEntry?.authSpec && (
                            <button
                              type="button"
                              className="rt-pill-btn"
                              data-tone="warn"
                              disabled={busy}
                              onClick={() => { void openLoginModal(catalogEntry, provider); }}
                            >
                              {tr("登录", "Sign In")}
                            </button>
                          )}
                          {(needsApiKeySetup || (isUnauthenticated && !catalogEntry?.authSpec && hasApiKeyPresets)) && catalogEntry && (
                            <button
                              type="button"
                              className="rt-pill-btn"
                              data-tone="warn"
                              disabled={busy}
                              onClick={() => setSlotEditorTarget({
                                mode: "edit",
                                entry: catalogEntry,
                                provider,
                                isPrimary: true,
                              })}
                            >
                              {hasApiKeyConfigured
                                ? tr("更新 API Key", "Update API Key")
                                : tr("配置 API Key", "Set API Key")}
                            </button>
                          )}
                          {isUpdatingThis ? (
                            <button
                              type="button"
                              className="rt-pill-btn rt-pill-btn-live"
                              data-tone="primary"
                              title={tr("正在后台更新，点击查看进度与终端输出", "Updating in background. Click to view progress and terminal output")}
                              onClick={() => runtimeInstallManager.openModal()}
                            >
                              <span className="rt-mini-spinner" aria-hidden="true" />
                              <span>{tr("更新中 {elapsed}", "Updating {elapsed}", { elapsed: activeRunningElapsedClock })}</span>
                            </button>
                          ) : isQueuedThis ? (
                            <button
                              type="button"
                              className="rt-pill-btn rt-pill-btn-queued"
                              title={tr("已加入后台更新队列，点击查看队列进度", "Queued for background update. Click to view queue progress")}
                              onClick={() => runtimeInstallManager.openModal()}
                            >
                              {tr("排队更新中", "Queued")}
                            </button>
                          ) : failedResultThis && hasUpdate ? (
                            <button
                              type="button"
                              className="rt-pill-btn"
                              data-tone="danger"
                              title={failedResultThis.job.error || tr("点击查看失败详情并重试", "Click to view failure details and retry")}
                              onClick={() => runtimeInstallManager.openModal()}
                            >
                              {tr("更新失败", "Update Failed")}
                            </button>
                          ) : hasUpdate && catalogEntry ? (
                            <button
                              type="button"
                              className="rt-pill-btn"
                              data-tone="primary"
                              disabled={busy}
                              onClick={() => startInstallOrUpgrade(catalogEntry)}
                            >
                              {tr("更新", "Update")}
                            </button>
                          ) : null}
                          {!isUnauthenticated && !hasUpdate && !isUpdatingThis && !isQueuedThis && (
                            <span className="rt-ready-indicator">
                              <span className="rt-ready-dot" aria-hidden="true" />
                              {tr("已就绪", "Ready")}
                            </span>
                          )}
                          {canAddSlot && catalogEntry && (
                            <Tooltip
                              content={(multiSlotSpec.apiKeyPresets?.length ?? 0) > 0
                                ? tr("添加按量 API Key 兜底或独立凭据槽位（主账号限流时自动接力）", "Add a pay-as-you-go API key fallback or isolated credential slot")
                                : tr("添加自定义环境或独立绑定槽位", "Add a custom env or isolated bind slot")}
                              placement="down"
                              renderAnchor={(props) => (
                                <button
                                  {...props}
                                  type="button"
                                  className="rt-pill-btn rt-add-slot-btn"
                                  disabled={busy}
                                  onClick={() => setSlotEditorTarget({
                                    mode: "create",
                                    entry: catalogEntry,
                                    provider,
                                  })}
                                >
                                  + {tr("多槽位", "Add Slot")}
                                </button>
                              )}
                            />
                          )}
                        </>
                      )}

                      <div className="rt-menu-anchor" data-rt-menu-root>
                        <Tooltip content={tr("更多操作", "More actions")} placement="down" renderAnchor={(props) => (
                          <button
                            {...props}
                            type="button"
                            className="rt-icon-btn"
                            aria-label={tr("{name} 更多操作", "{name} more actions", { name: displayTitle })}
                            aria-haspopup="menu"
                            aria-expanded={menuOpen}
                            onClick={() => setOpenMenuKey(menuOpen ? null : menuKey)}
                          >
                            <MoreDotsIcon />
                          </button>
                        )} />
                        {menuOpen && (
                          <div className="rt-menu-popover" role="menu">
                            {canAddSlot && catalogEntry && (
                              <button
                                type="button"
                                className="rt-menu-item"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuKey(null);
                                  setSlotEditorTarget({
                                    mode: "create",
                                    entry: catalogEntry,
                                    provider,
                                  });
                                }}
                              >
                                {tr("添加账号 / 多配置槽位…", "Add Account / Config Slot…")}
                              </button>
                            )}
                            {provider.available && catalogEntry && (
                              <button
                                type="button"
                                className="rt-menu-item"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuKey(null);
                                  setSlotEditorTarget({
                                    mode: "edit",
                                    entry: catalogEntry,
                                    provider,
                                    isPrimary: true,
                                  });
                                }}
                              >
                                {hasApiKeyPresets
                                  ? tr("修改 API Key / 配置…", "Edit API Key & Settings…")
                                  : tr("编辑默认槽位配置…", "Edit Default Slot…")}
                              </button>
                            )}
                            {provider.available && (
                              <button
                                type="button"
                                className="rt-menu-item"
                                role="menuitem"
                                disabled={isRefreshingQuota}
                                onClick={() => { void refreshProviderQuota(provider.id); }}
                              >
                                {isRefreshingQuota ? tr("正在刷新额度…", "Refreshing quota…") : tr("刷新套餐与额度", "Refresh Plan & Quota")}
                              </button>
                            )}
                            {isLimitAlert && (
                              <button
                                type="button"
                                className="rt-menu-item"
                                role="menuitem"
                                onClick={() => { void clearSlotCooldown(provider.id); }}
                              >
                                {tr("解除限流冷却", "Clear Rate-Limit Cooldown")}
                              </button>
                            )}
                            {usagePageUrl && (
                              <button
                                type="button"
                                className="rt-menu-item"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuKey(null);
                                  void invoke("agent_runtime_open_url", { url: usagePageUrl }).catch(() => {});
                                }}
                              >
                                {tr("打开官方用量页 ↗", "Open Official Usage Page ↗")}
                              </button>
                            )}
                            {provider.available && catalogEntry?.authSpec && !isUnauthenticated && !hasApiKeyConfigured && (
                              <>
                                <button
                                  type="button"
                                  className="rt-menu-item"
                                  role="menuitem"
                                  onClick={() => {
                                    void openLoginModal(
                                      catalogEntry,
                                      provider,
                                      locale === "en-US" ? "external" : "internal",
                                      true,
                                    );
                                  }}
                                >
                                  {tr("重新授权 / 切换账号", "Re-authorize / Switch Account")}
                                </button>
                                <button
                                  type="button"
                                  className="rt-menu-item"
                                  role="menuitem"
                                  disabled={loggingOutProviderId === provider.id}
                                  onClick={() => { void logoutProvider(catalogEntry, provider); }}
                                >
                                  {loggingOutProviderId === provider.id
                                    ? tr("正在退出登录…", "Signing out…")
                                    : tr("退出登录", "Sign Out")}
                                </button>
                              </>
                            )}
                            <button
                              type="button"
                              className="rt-menu-item"
                              role="menuitem"
                              onClick={() => openProviderPathModal(provider)}
                            >
                              {tr("修改路径…", "Edit Path…")}
                            </button>
                            {provider.command && (
                              <button
                                type="button"
                                className="rt-menu-item"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuKey(null);
                                  copyText(`path:${provider.id}`, provider.command!, tr("已复制 {name} 路径。", "Copied path for {name}.", { name: displayTitle }));
                                }}
                              >
                                {tr("复制路径", "Copy Path")}
                              </button>
                            )}
                            <div className="rt-menu-sep" role="separator" />
                            {provider.available ? (
                              <>
                                <button
                                  type="button"
                                  className="rt-menu-item"
                                  role="menuitem"
                                  onClick={() => {
                                    setOpenMenuKey(null);
                                    setResetTarget({
                                      provider,
                                      entry: catalogEntry,
                                      displayTitle,
                                      alsoLogout: false,
                                    });
                                  }}
                                >
                                  {tr("重置引擎配置…", "Reset Runtime…")}
                                </button>
                                <button
                                  type="button"
                                  className="rt-menu-item"
                                  data-tone="danger"
                                  role="menuitem"
                                  onClick={() => {
                                    setOpenMenuKey(null);
                                    setRemoveTarget({
                                      provider,
                                      entry: catalogEntry,
                                      displayTitle,
                                      managedInstall: isManagedInstall,
                                      uninstallManaged: isManagedInstall,
                                      slotCount: group.slots.length,
                                    });
                                  }}
                                >
                                  {isManagedInstall
                                    ? tr("卸载 / 移除引擎…", "Uninstall / Remove Runtime…")
                                    : tr("移除引擎…", "Remove Runtime…")}
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                className="rt-menu-item"
                                data-tone="danger"
                                role="menuitem"
                                onClick={() => { void removeProvider(provider.id); }}
                              >
                                {tr("移除失效记录", "Remove Unavailable Entry")}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {renderQuotaAndNote(provider, displayTitle, false)}
                </div>
                {failoverRow}
              </Card>
            );
          }

          // ---- Multi-slot pooled / multi-credential engine card ----
          const presetKey = group.preset ?? catalogEntry?.preset ?? "";
          const policy = getPolicyForPreset(presetKey);
          const engineMenuKey = `engine:${group.key}`;
          const engineMenuOpen = openMenuKey === engineMenuKey;
          const activeSlotCount = group.poolEligibleSlots.filter((s) => readProviderSlotRole(s) === "active" && s.available).length;
          const fallbackSlotCount = group.poolEligibleSlots.filter((s) => readProviderSlotRole(s) === "fallback_only" && s.available).length;
          const bindOnlyCount = group.slots.filter((s) => isBindOnlyOAuthSlot(s) && readProviderSlotRole(s) !== "disabled" && s.available).length;

          const headerMetaParts: string[] = [];
          if (shortVer) headerMetaParts.push(`v${shortVer}`);
          headerMetaParts.push(kindLabel);
          if (group.hasAutoPool) {
            headerMetaParts.push(
              fallbackSlotCount > 0
                ? tr("{active} 常规 · {fb} 兜底", "{active} active · {fb} fallback", {
                  active: activeSlotCount,
                  fb: fallbackSlotCount,
                })
                : tr("{active} 个活跃槽位", "{active} active slots", { active: activeSlotCount }),
            );
            if (bindOnlyCount > 0) {
              headerMetaParts.push(tr("{n} 独立绑定", "{n} bind-only", { n: bindOnlyCount }));
            }
            if (policy.strategy !== "off" && policy.stickySession) {
              headerMetaParts.push(tr("会话粘性", "Sticky session"));
            }
          } else {
            headerMetaParts.push(tr("仅独立绑定 · 规避同厂商多 OAuth 轮换", "Bind-only · No OAuth rotation"));
          }

          return (
            <Card key={group.key} className="settings-group rt-engine-card rt-engine-card-pooled">
              <div className="rt-installed-row">
                <div className="rt-installed-main">
                  <div className="rt-installed-icon">
                    <RuntimeEngineIcon provider={provider} size={18} />
                  </div>

                  <div className="rt-installed-copy">
                    <div className="rt-installed-title-line">
                      <span className="rt-installed-name">{displayTitle}</span>
                      <span className="rt-badge rt-badge-pool">
                        {tr("{count} 槽位", "{count} slots", { count: group.slots.length })}
                      </span>
                      {hasUpdate && updateInfo?.latestVersion && (
                        <span className="rt-badge" data-tone="update">
                          {tr("新版 {version}", "New {version}", { version: updateInfo.latestVersion })}
                        </span>
                      )}
                    </div>
                    <div className="rt-installed-meta">{headerMetaParts.join(" · ")}</div>
                  </div>

                  <div className="rt-installed-actions">
                    {group.hasAutoPool && presetKey ? (
                      <>
                        <SettingsSelect
                          aria-label={tr("{name} 轮换策略", "{name} rotation strategy", { name: displayTitle })}
                          className="rt-pool-strategy-select"
                          value={policy.strategy}
                          selectedLabel={
                            policy.strategy === "smart_balance"
                              ? tr("智能均衡", "Smart Balance")
                              : policy.strategy === "fill_then_next"
                                ? tr("用满再切", "Fill Then Next")
                                : policy.strategy === "round_robin"
                                  ? tr("严格轮询", "Round-Robin")
                                  : tr("关闭轮换", "Rotation Off")
                          }
                          disabled={poolSavingPreset === presetKey}
                          onChange={(e) => {
                            void savePoolPolicy(presetKey, { strategy: e.target.value as RuntimeRotationStrategy });
                          }}
                        >
                          <option value="smart_balance">{tr("智能均衡", "Smart Balance")}</option>
                          <option value="fill_then_next">{tr("用满再切", "Fill Then Next")}</option>
                          <option value="round_robin">{tr("严格轮询", "Round-Robin")}</option>
                          <option value="off">{tr("关闭轮换", "Rotation Off")}</option>
                        </SettingsSelect>

                        {catalogEntry && (
                          <Tooltip content={tr("调整会话粘性、低额度阈值与冷却时长", "Configure sticky session, low-quota threshold, and cooldown")} placement="down" renderAnchor={(props) => (
                            <button
                              {...props}
                              type="button"
                              className="rt-icon-btn"
                              aria-label={tr("{name} 池调度设置", "{name} pool settings", { name: displayTitle })}
                              onClick={() => setPoolPolicyTarget({ entry: catalogEntry, provider, policy })}
                            >
                              <SlidersIcon />
                            </button>
                          )} />
                        )}
                      </>
                    ) : (
                      <Tooltip
                        content={tr("同厂商独立 OAuth 账号不参与自动轮换以规避封控，请在伙伴设置中按需绑定；若需限流自动兜底，请点击「+ 添加」配置按量 API Key。", "Isolated OAuth accounts on the same vendor are excluded from auto-rotation to prevent account bans. Bind them per partner, or add a pay-as-you-go API Key for automatic failover.")}
                        placement="down"
                        renderAnchor={(props) => (
                          <span {...props} className="rt-badge" data-tone="muted">
                            {tr("仅独立绑定", "Bind-Only")}
                          </span>
                        )}
                      />
                    )}

                    {canAddSlot && catalogEntry && (
                      <button
                        type="button"
                        className="rt-pill-btn rt-add-slot-btn"
                        disabled={busy}
                        onClick={() => setSlotEditorTarget({
                          mode: "create",
                          entry: catalogEntry,
                          provider,
                        })}
                      >
                        + {tr("添加", "Add")}
                      </button>
                    )}

                    <div className="rt-menu-anchor" data-rt-menu-root>
                      <Tooltip content={tr("引擎操作", "Runtime actions")} placement="down" renderAnchor={(props) => (
                        <button
                          {...props}
                          type="button"
                          className="rt-icon-btn"
                          aria-label={tr("{name} 引擎操作", "{name} runtime actions", { name: displayTitle })}
                          aria-haspopup="menu"
                          aria-expanded={engineMenuOpen}
                          onClick={() => setOpenMenuKey(engineMenuOpen ? null : engineMenuKey)}
                        >
                          <MoreDotsIcon />
                        </button>
                      )} />
                      {engineMenuOpen && (
                        <div className="rt-menu-popover" role="menu">
                          {hasUpdate && catalogEntry && !isUpdatingThis && !isQueuedThis && (
                            <button
                              type="button"
                              className="rt-menu-item"
                              role="menuitem"
                              onClick={() => startInstallOrUpgrade(catalogEntry)}
                            >
                              {tr("更新 {name} 至 v{ver}", "Update {name} to v{ver}", {
                                name: displayTitle,
                                ver: updateInfo?.latestVersion ?? "",
                              })}
                            </button>
                          )}
                          {group.hasAutoPool && catalogEntry && presetKey && (
                            <button
                              type="button"
                              className="rt-menu-item"
                              role="menuitem"
                              onClick={() => {
                                setOpenMenuKey(null);
                                setPoolPolicyTarget({ entry: catalogEntry, provider, policy });
                              }}
                            >
                              {tr("轮换与冷却设置…", "Rotation & Cooldown Settings…")}
                            </button>
                          )}
                          <button
                            type="button"
                            className="rt-menu-item"
                            role="menuitem"
                            onClick={() => openProviderPathModal(provider)}
                          >
                            {tr("修改默认路径…", "Edit Default Path…")}
                          </button>
                          {provider.command && (
                            <button
                              type="button"
                              className="rt-menu-item"
                              role="menuitem"
                              onClick={() => {
                                setOpenMenuKey(null);
                                copyText(`path:${provider.id}`, provider.command!, tr("已复制 {name} 路径。", "Copied path for {name}.", { name: displayTitle }));
                              }}
                            >
                              {tr("复制可执行路径", "Copy Executable Path")}
                            </button>
                          )}
                          <div className="rt-menu-sep" role="separator" />
                          <button
                            type="button"
                            className="rt-menu-item"
                            role="menuitem"
                            onClick={() => {
                              setOpenMenuKey(null);
                              setResetTarget({
                                provider,
                                entry: catalogEntry,
                                displayTitle,
                                alsoLogout: false,
                              });
                            }}
                          >
                            {tr("重置默认槽位配置…", "Reset Default Slot…")}
                          </button>
                          <button
                            type="button"
                            className="rt-menu-item"
                            data-tone="danger"
                            role="menuitem"
                            onClick={() => {
                              setOpenMenuKey(null);
                              const managedInstall = Boolean(poolState?.slotStates[provider.id]?.managedInstall);
                              setRemoveTarget({
                                provider,
                                entry: catalogEntry,
                                displayTitle,
                                managedInstall,
                                uninstallManaged: managedInstall,
                                slotCount: group.slots.length,
                              });
                            }}
                          >
                            {poolState?.slotStates[provider.id]?.managedInstall
                              ? tr("卸载 / 移除整个引擎…", "Uninstall / Remove Runtime…")
                              : tr("移除整个引擎…", "Remove Runtime…")}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                {failoverRow}

                {/* Slot rows */}
                <div className="rt-slots-list">
                  {group.slots.map((slot, slotIdx) => {
                    const isPrimary = slot.id === group.primary.id;
                    const slotLabel = readProviderSlotLabel(slot);
                    const slotRole = readProviderSlotRole(slot);
                    const slotAuthMode = readProviderAuthMode(slot, isPrimary);
                    const slotAuthInfo = authById[slot.id];
                    const slotQuota = quotaById[slot.id];
                    const slotRuntime = poolState?.slotStates[slot.id];
                    const slotModel = readProviderModelOverride(slot);
                    const slotIsoVar = readProviderIsolationEnvVar(slot);
                    const slotUnauth = slot.available && slotAuthInfo?.status === "unauthenticated";
                    const cooldownUntil = slotRuntime?.cooldownUntil ?? slotQuota?.rateLimitAlert?.resetsAt;
                    const cooldownText = formatCooldownRemaining(cooldownUntil);
                    const isCooldown = Boolean(
                      slot.available
                      && (slotRuntime?.status === "rate_limited" || slotQuota?.limitReached || slotQuota?.rateLimitAlert),
                    );
                    const inFlight = slotRuntime?.inFlight ?? 0;
                    const slotMenuKey = `slot:${slot.id}`;
                    const slotMenuOpen = openMenuKey === slotMenuKey;

                    const modeTag = slotAuthMode === "oauth_isolated"
                      ? tr("独立 OAuth", "Isolated OAuth")
                      : slotAuthMode === "api_key"
                        ? "API Key"
                        : slotAuthMode === "custom_env"
                          ? tr("自定义 Env", "Custom Env")
                          : tr("默认", "Default");

                    const slotMetaParts: string[] = [];
                    if (slotQuota?.accountLabel) slotMetaParts.push(slotQuota.accountLabel);
                    else if (slotAuthInfo?.detail && slotAuthMode === "api_key") slotMetaParts.push(slotAuthInfo.detail);
                    if (slotIsoVar) slotMetaParts.push(slotIsoVar);
                    if (slotModel) slotMetaParts.push(tr("模型 {m}", "Model {m}", { m: slotModel }));
                    if (!slot.available && slot.command) slotMetaParts.push(slot.command);

                    const showSlotPlan = Boolean(slot.available && shouldShowPlanBadge(slotQuota?.planLabel, displayTitle));
                    const dotTone = !slot.available || slotRole === "disabled"
                      ? "muted"
                      : isCooldown
                        ? "danger"
                        : slotUnauth
                          ? "warn"
                          : "ready";

                    return (
                      <div
                        key={slot.id}
                        className="rt-slot-item"
                        data-disabled={slotRole === "disabled" || undefined}
                        data-cooldown={isCooldown || undefined}
                      >
                        <div className="rt-slot-header">
                          <div className="rt-slot-lead">
                            <span className="rt-slot-index">{slotIdx + 1}</span>
                            <span className="rt-slot-status-dot" data-tone={dotTone} aria-hidden="true" />
                            <div className="rt-slot-copy">
                              <div className="rt-slot-title-line">
                                <span className="rt-slot-name">{slotLabel}</span>
                                <span className="rt-badge" data-tone="muted">{modeTag}</span>
                                {showSlotPlan && slotQuota?.planLabel && (
                                  <span className="rt-badge" data-tone="plan">{slotQuota.planLabel}</span>
                                )}
                                {slotAuthMode === "oauth_isolated" && (
                                  <span className="rt-badge" data-tone="muted">
                                    {tr("仅独立绑定", "Bind-Only")}
                                  </span>
                                )}
                                {slotAuthMode === "oauth_isolated" && presetKey === "gemini" && (
                                  <span className="rt-badge" data-tone="warn">
                                    {tr("高风控 · 建议改用 API Key", "High Risk · Use API Key")}
                                  </span>
                                )}
                                {slotAuthMode !== "oauth_isolated" && slotRole === "fallback_only" && (
                                  <span className="rt-badge" data-tone="warn">{tr("仅兜底", "Fallback Only")}</span>
                                )}
                                {slotRole === "disabled" && (
                                  <span className="rt-badge" data-tone="muted">{tr("已停用", "Disabled")}</span>
                                )}
                                {inFlight > 0 && (
                                  <span className="rt-badge" data-tone="update">
                                    {tr("执行中 ×{n}", "Active ×{n}", { n: inFlight })}
                                  </span>
                                )}
                                {isCooldown && (
                                  <span className="rt-badge" data-tone="danger">
                                    {cooldownText
                                      ? tr("冷却中 · 剩 {t}", "Cooldown · {t}", { t: cooldownText })
                                      : tr("额度受限", "Rate Limited")}
                                  </span>
                                )}
                                {slotUnauth && (
                                  <span className="rt-badge" data-tone="warn">{tr("待登录", "Sign In Needed")}</span>
                                )}
                              </div>
                              {slotMetaParts.length > 0 && (
                                <div className="rt-slot-meta">{slotMetaParts.join(" · ")}</div>
                              )}
                            </div>
                          </div>

                          <div className="rt-slot-actions">
                            {slotUnauth && catalogEntry?.authSpec && slotAuthMode !== "api_key" && (
                              <button
                                type="button"
                                className="rt-pill-btn"
                                data-tone="warn"
                                disabled={busy}
                                onClick={() => { void openLoginModal(catalogEntry, slot); }}
                              >
                                {tr("登录", "Sign In")}
                              </button>
                            )}
                            {isCooldown && (
                              <button
                                type="button"
                                className="rt-pill-btn"
                                disabled={busy}
                                onClick={() => { void clearSlotCooldown(slot.id); }}
                              >
                                {tr("解除冷却", "Reset Cooldown")}
                              </button>
                            )}
                            <div className="rt-menu-anchor" data-rt-menu-root>
                              <Tooltip content={tr("槽位操作", "Slot actions")} placement="down" renderAnchor={(props) => (
                                <button
                                  {...props}
                                  type="button"
                                  className="rt-icon-btn"
                                  aria-label={tr("{name} 操作", "{name} actions", { name: slotLabel })}
                                  aria-haspopup="menu"
                                  aria-expanded={slotMenuOpen}
                                  onClick={() => setOpenMenuKey(slotMenuOpen ? null : slotMenuKey)}
                                >
                                  <MoreDotsIcon />
                                </button>
                              )} />
                              {slotMenuOpen && (
                                <div className="rt-menu-popover" role="menu">
                                  {catalogEntry && (
                                    <button
                                      type="button"
                                      className="rt-menu-item"
                                      role="menuitem"
                                      onClick={() => {
                                        setOpenMenuKey(null);
                                        setSlotEditorTarget({
                                          mode: "edit",
                                          entry: catalogEntry,
                                          provider: slot,
                                          isPrimary,
                                        });
                                      }}
                                    >
                                      {slotAuthMode === "api_key" || (isPrimary && (multiSlotSpec.apiKeyPresets?.length ?? 0) > 0)
                                        ? tr("修改 API Key / 槽位配置…", "Edit API Key & Slot…")
                                        : tr("编辑槽位配置…", "Edit Slot…")}
                                    </button>
                                  )}
                                  {slot.available && catalogEntry?.authSpec && slotAuthMode !== "api_key" && (
                                    <>
                                      <button
                                        type="button"
                                        className="rt-menu-item"
                                        role="menuitem"
                                        onClick={() => {
                                          void openLoginModal(
                                            catalogEntry,
                                            slot,
                                            locale === "en-US" ? "external" : "internal",
                                            !slotUnauth,
                                          );
                                        }}
                                      >
                                        {slotUnauth
                                          ? tr("登录授权", "Sign In")
                                          : tr("重新授权 / 切换账号", "Re-authorize / Switch Account")}
                                      </button>
                                      {!slotUnauth && (
                                        <button
                                          type="button"
                                          className="rt-menu-item"
                                          role="menuitem"
                                          disabled={loggingOutProviderId === slot.id}
                                          onClick={() => { void logoutProvider(catalogEntry, slot); }}
                                        >
                                          {loggingOutProviderId === slot.id
                                            ? tr("正在退出登录…", "Signing out…")
                                            : tr("退出登录", "Sign Out")}
                                        </button>
                                      )}
                                    </>
                                  )}
                                  {slot.available && (
                                    <button
                                      type="button"
                                      className="rt-menu-item"
                                      role="menuitem"
                                      disabled={refreshingQuotaId === slot.id}
                                      onClick={() => { void refreshProviderQuota(slot.id); }}
                                    >
                                      {refreshingQuotaId === slot.id
                                        ? tr("正在刷新额度…", "Refreshing quota…")
                                        : tr("刷新额度", "Refresh Quota")}
                                    </button>
                                  )}
                                  <div className="rt-menu-sep" role="separator" />
                                  {slotAuthMode === "oauth_isolated" ? (
                                    slotRole === "disabled" ? (
                                      <button
                                        type="button"
                                        className="rt-menu-item"
                                        role="menuitem"
                                        onClick={() => { void updateSlotRole(slot.id, "active"); }}
                                      >
                                        {tr("启用此槽位", "Enable Slot")}
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        className="rt-menu-item"
                                        role="menuitem"
                                        onClick={() => { void updateSlotRole(slot.id, "disabled"); }}
                                      >
                                        {tr("暂时停用此槽位", "Disable Slot")}
                                      </button>
                                    )
                                  ) : (
                                    <>
                                      {slotRole !== "active" && (
                                        <button
                                          type="button"
                                          className="rt-menu-item"
                                          role="menuitem"
                                          onClick={() => { void updateSlotRole(slot.id, "active"); }}
                                        >
                                          {tr("设为参与轮换", "Set Active in Rotation")}
                                        </button>
                                      )}
                                      {slotRole !== "fallback_only" && (
                                        <button
                                          type="button"
                                          className="rt-menu-item"
                                          role="menuitem"
                                          onClick={() => { void updateSlotRole(slot.id, "fallback_only"); }}
                                        >
                                          {tr("设为仅限流兜底", "Set Fallback Only")}
                                        </button>
                                      )}
                                      {slotRole !== "disabled" && (
                                        <button
                                          type="button"
                                          className="rt-menu-item"
                                          role="menuitem"
                                          onClick={() => { void updateSlotRole(slot.id, "disabled"); }}
                                        >
                                          {tr("暂时停用此槽位", "Disable Slot")}
                                        </button>
                                      )}
                                    </>
                                  )}
                                  {slotAuthMode !== "oauth_isolated" && presetKey && slotIdx > 0 && (
                                    <button
                                      type="button"
                                      className="rt-menu-item"
                                      role="menuitem"
                                      onClick={() => { void moveSlotOrder(presetKey, group.slots, slotIdx, -1); }}
                                    >
                                      {tr("上移优先级 ↑", "Move Up ↑")}
                                    </button>
                                  )}
                                  {slotAuthMode !== "oauth_isolated" && presetKey && slotIdx < group.slots.length - 1 && (
                                    <button
                                      type="button"
                                      className="rt-menu-item"
                                      role="menuitem"
                                      onClick={() => { void moveSlotOrder(presetKey, group.slots, slotIdx, 1); }}
                                    >
                                      {tr("下移优先级 ↓", "Move Down ↓")}
                                    </button>
                                  )}
                                  {!isPrimary && (
                                    <>
                                      <div className="rt-menu-sep" role="separator" />
                                      <button
                                        type="button"
                                        className="rt-menu-item"
                                        data-tone="danger"
                                        role="menuitem"
                                        onClick={() => { void deleteAdditionalSlot(slot); }}
                                      >
                                        {tr("移除此槽位", "Remove Slot")}
                                      </button>
                                    </>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        </div>

                        {renderQuotaAndNote(slot, `${displayTitle} · ${slotLabel}`, true)}
                      </div>
                    );
                  })}
                </div>
              </div>
            </Card>
          );
        })}
          </div>
        )}
      </section>

      {availableToAddCatalog.length > 0 && (
        <SettingsGroup
          title={tr("可添加的引擎（{count}）", "Available Runtimes ({count})", { count: availableToAddCatalog.length })}
          className="rt-group-card"
        >
          <div className="rt-catalog-toolbar">
            <div className="rt-catalog-tabs" role="tablist" aria-label={tr("按协议筛选引擎", "Filter runtimes by protocol")}>
              {([
                ["all", tr("全部 {count}", "All {count}", { count: availableToAddCatalog.length })],
                ["cli_process", `CLI ${cliCount}`],
                ["acp_local", `ACP ${acpCount}`],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  className="rt-catalog-tab"
                  aria-selected={catalogKind === key}
                  onClick={() => setCatalogKind(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <input
              type="search"
              className="rt-catalog-search"
              value={catalogQuery}
              placeholder={tr("搜索引擎…", "Search runtimes…")}
              aria-label={tr("搜索引擎", "Search runtimes")}
              onChange={(e) => setCatalogQuery(e.target.value)}
            />
          </div>

          {visibleCatalog.length === 0 ? (
            <div className="rt-empty-state">
              <span>
                {queryMatchesInstalled
                  ? tr("该引擎已在上方「已接入」列表中。", "This runtime is already in the Connected list above.")
                  : tr("没有匹配的未接入引擎。", "No matching available runtimes.")}
              </span>
            </div>
          ) : (
            <div className="rt-catalog-grid">
              {visibleCatalog.map((entry) => {
                const existing = configuredByKey.get(entry.id) ?? configuredByKey.get(`preset:${entry.preset}`);
                const isDismissed = Boolean(poolState?.dismissedPresets?.includes(entry.preset));
                const autoInstall = canAutoInstallRuntime(entry, windows);
                const isInstallingThis = isPresetRunning(installState, entry.preset);
                const isQueuedThis = isPresetQueued(installState, entry.preset);
                const failedResultThis = findFailedResultForPreset(installState, entry.preset);
                const menuKey = `catalog:${entry.id}`;
                const menuOpen = openMenuKey === menuKey;

                return (
                  <div key={entry.id} className="rt-catalog-item">
                    <div className="rt-catalog-item-head">
                      <RuntimeEngineIcon
                        provider={{ id: entry.id, preset: entry.preset, kind: entry.kind, name: entry.name, command: entry.command }}
                        size={19}
                        monochrome
                      />
                      <div className="rt-catalog-item-title-col">
                        <span className="rt-catalog-item-name">{entry.shortName}</span>
                        <span className="rt-catalog-item-vendor">
                          {entry.vendor} · {entry.kind === "acp_local" ? "ACP" : "CLI"}
                        </span>
                      </div>
                      <div className="rt-catalog-head-actions">
                        {isInstallingThis ? (
                          <button
                            type="button"
                            className="rt-pill-btn rt-pill-btn-live"
                            data-tone="primary"
                            title={tr("正在后台安装，点击查看进度与终端输出", "Installing in background. Click to view progress and terminal output")}
                            onClick={() => runtimeInstallManager.openModal()}
                          >
                            <span className="rt-mini-spinner" aria-hidden="true" />
                            <span>{tr("安装中 {elapsed}", "Installing {elapsed}", { elapsed: activeRunningElapsedClock })}</span>
                          </button>
                        ) : isQueuedThis ? (
                          <button
                            type="button"
                            className="rt-pill-btn rt-pill-btn-queued"
                            title={tr("已加入后台安装队列，点击查看队列进度", "Queued for background installation. Click to view queue progress")}
                            onClick={() => runtimeInstallManager.openModal()}
                          >
                            {tr("排队安装中", "Queued")}
                          </button>
                        ) : failedResultThis ? (
                          <button
                            type="button"
                            className="rt-pill-btn"
                            data-tone="danger"
                            title={failedResultThis.job.error || tr("点击查看失败详情并重试", "Click to view failure details and retry")}
                            onClick={() => runtimeInstallManager.openModal()}
                          >
                            {tr("安装失败", "Install Failed")}
                          </button>
                        ) : isDismissed ? (
                          <button
                            type="button"
                            className="rt-pill-btn"
                            data-tone="primary"
                            disabled={busy}
                            onClick={() => { void restoreCatalogEngine(entry); }}
                          >
                            {tr("重新接入", "Reconnect")}
                          </button>
                        ) : autoInstall ? (
                          <button
                            type="button"
                            className="rt-pill-btn"
                            data-tone="primary"
                            onClick={() => startInstallOrUpgrade(entry)}
                          >
                            {tr("一键安装", "Install")}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="rt-pill-btn"
                            onClick={() => openCatalogPathModal(entry, existing)}
                          >
                            {tr("指定路径", "Set Path")}
                          </button>
                        )}
                        {(!windows || autoInstall || isDismissed) && (
                          <div className="rt-menu-anchor" data-rt-menu-root>
                            <Tooltip content={tr("更多选项", "More options")} placement="down" renderAnchor={(props) => (
                              <button
                                {...props}
                                type="button"
                                className="rt-icon-btn"
                                aria-label={tr("{name} 更多选项", "{name} more options", { name: entry.shortName })}
                                aria-haspopup="menu"
                                aria-expanded={menuOpen}
                                onClick={() => setOpenMenuKey(menuOpen ? null : menuKey)}
                              >
                                <MoreDotsIcon />
                              </button>
                            )} />
                            {menuOpen && (
                              <div className="rt-menu-popover" role="menu">
                                {isDismissed && autoInstall && (
                                  <button
                                    type="button"
                                    className="rt-menu-item"
                                    role="menuitem"
                                    onClick={() => startInstallOrUpgrade(entry)}
                                  >
                                    {tr("重新安装…", "Reinstall…")}
                                  </button>
                                )}
                                {(autoInstall || isDismissed) && (
                                  <button
                                    type="button"
                                    className="rt-menu-item"
                                    role="menuitem"
                                    onClick={() => openCatalogPathModal(entry, existing)}
                                  >
                                    {tr("指定已有路径…", "Set Existing Path…")}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="rt-menu-item"
                                  role="menuitem"
                                  onClick={() => {
                                    setOpenMenuKey(null);
                                    copyText(`install:${entry.id}`, entry.installHint, tr("已复制 {name} 安装命令。", "Copied install command for {name}.", { name: entry.shortName }));
                                  }}
                                >
                                  {tr("复制安装命令", "Copy Install Command")}
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                    <p className="rt-catalog-item-desc" title={entry.description}>
                      {entry.description}
                    </p>
                  </div>
                );
              })}
            </div>
          )}
        </SettingsGroup>
      )}

      {status && <div className="settings-note">{status}</div>}
      {error && <div className="settings-error" role="alert">{error}</div>}

      {/* 1. Path Override Modal */}
      <Modal
        open={Boolean(pathTarget)}
        className="rt-sheet-modal"
        title={pathTarget ? (
          <span className="rt-path-modal-title">
            <RuntimeEngineIcon
              provider={{
                id: pathTarget.id ?? pathTarget.preset,
                preset: pathTarget.preset,
                kind: pathTarget.kind,
                name: pathTarget.name,
                command: pathTarget.defaultCommand,
              }}
              size={18}
            />
            <span>
              {pathTarget.existing
                ? tr("修改 {name} 路径", "Edit {name} Path", { name: pathTarget.shortName })
                : tr("指定 {name} 路径", "Set {name} Path", { name: pathTarget.shortName })}
            </span>
          </span>
        ) : ""}
        description={pathTarget
          ? tr(
            "{vendorPrefix}默认命令 {cmd}，将完整保留官方预设参数与 MCP 能力。",
            "{vendorPrefix}Default command: {cmd}. Official preset arguments and MCP capabilities are preserved.",
            {
              vendorPrefix: pathTarget.vendor ? `${pathTarget.vendor} · ` : "",
              cmd: pathTarget.defaultCommand || tr("自定义", "custom"),
            },
          )
          : undefined}
        onCancel={closePathModal}
        actions={pathTarget ? (
          <>
            {canResetDefault && (
              <Button
                variant="text"
                disabled={pathSaving || pathPicking}
                onClick={() => {
                  setPathInput(pathTarget.defaultCommand);
                  setPathError("");
                }}
              >
                {tr("恢复默认命令", "Reset to Default")}
              </Button>
            )}
            <div className="rt-path-modal-spacer" />
            <Button variant="text" disabled={pathSaving || pathPicking} onClick={closePathModal}>
              {tr("取消", "Cancel")}
            </Button>
            <Button
              variant="filled"
              type="submit"
              form="rt-engine-path-form"
              disabled={pathSaving || pathPicking || !pathInput.trim()}
            >
              {pathSaving ? tr("校验中…", "Verifying…") : tr("保存并校验", "Save & Verify")}
            </Button>
          </>
        ) : undefined}
      >
        {pathTarget && (
          <form
            id="rt-engine-path-form"
            className="rt-path-modal-form"
            onSubmit={(event) => { void saveEnginePath(event); }}
          >
            <label className="rt-path-modal-label" htmlFor="rt-engine-path-input">
              {tr("可执行文件路径或命令", "Executable Path or Command")}
            </label>
            <div className="rt-path-modal-row">
              <input
                id="rt-engine-path-input"
                type="text"
                className="rt-path-modal-input"
                value={pathInput}
                placeholder={windows
                  ? tr("例如 C:\\Tools\\{cmd}.exe", "e.g. C:\\Tools\\{cmd}.exe", { cmd: pathTarget.defaultCommand || "cli" })
                  : tr("例如：/opt/homebrew/bin/{cmd}", "e.g. /opt/homebrew/bin/{cmd}", { cmd: pathTarget.defaultCommand || "cli" })}
                autoFocus
                disabled={pathSaving || pathPicking}
                onChange={(e) => {
                  setPathInput(e.target.value);
                  if (pathError) setPathError("");
                }}
              />
              <Button
                variant="capsule"
                type="button"
                disabled={pathSaving || pathPicking}
                onClick={() => { void pickExecutableFile(); }}
              >
                {pathPicking ? tr("选择中…", "Selecting…") : tr("浏览…", "Browse…")}
              </Button>
            </div>
            <p className="rt-path-modal-hint">
              {windows ? tr(
                "请先安装该引擎的 Windows 版本，再选择 .exe、.cmd 或 Node.js 入口文件。",
                "Install the Windows version of this runtime, then select its .exe, .cmd, or Node.js entry.",
              ) : tr(
                "适用于安装在 nvm、conda、uv 等自定义环境目录中、自动扫描未命中的本机程序。",
                "Use this for binaries installed in custom environments like nvm, conda, or uv that auto-discovery missed.",
              )}
            </p>
            {pathError && (
              <div className="rt-path-modal-error" role="alert">
                {pathError}
              </div>
            )}
          </form>
        )}
      </Modal>

      {/* 2. Terminal-Free Login Modal (One-Click Install / Upgrade Modal is mounted globally in AgentWorkspaceWindow) */}
      <Modal
        open={Boolean(loginTarget)}
        className="rt-sheet-modal"
        title={loginTarget ? (
          <span className="rt-path-modal-title">
            <RuntimeEngineIcon
              provider={{
                id: loginTarget.provider?.id ?? loginTarget.entry.id,
                preset: loginTarget.entry.preset,
                kind: loginTarget.entry.kind,
                name: loginTarget.provider?.name ?? loginTarget.entry.name,
                command: loginTarget.provider?.command ?? loginTarget.entry.command,
              }}
              size={18}
            />
            <span>
              {tr("登录 {name}", "Sign In to {name}", {
                name: loginTarget.provider && loginTarget.provider.id !== loginTarget.entry.id
                  ? `${loginTarget.entry.shortName} · ${readProviderSlotLabel(loginTarget.provider)}`
                  : loginTarget.entry.shortName,
              })}
            </span>
          </span>
        ) : ""}
        description={loginTarget?.entry.authSpec?.hint}
        onCancel={() => { void closeLoginModal(); }}
        actions={loginTarget ? (() => {
          const isTui = loginTarget.entry.authSpec?.mode === "tui_fallback";
          const tuiCmdDisplay = loginTerminalCmd?.display || loginTarget.entry.authSpec!.terminalCommand;
          if (isTui) {
            return (
              <>
                {(!windows || (loginTerminalCmd && !loginTerminalCmd.env)) && (
                  <Button variant="text" onClick={() => copyText("login-cmd", tuiCmdDisplay)}>
                    {copiedKey === "login-cmd" ? tr("已复制命令", "Command Copied")
                      : windows ? tr("复制 PowerShell 命令", "Copy PowerShell Command") : tr("复制命令", "Copy Command")}
                  </Button>
                )}
                <div className="rt-path-modal-spacer" />
                <Button variant="text" disabled={loginBusy} onClick={() => { void verifyLoginStatusAfterManual(); }}>
                  {loginBusy ? tr("检测中…", "Checking…") : tr("已完成，刷新状态", "Done, Refresh Status")}
                </Button>
                <Button variant="filled" onClick={() => { void launchTerminalLoginFallback(loginTarget.entry, loginTarget.provider); }}>
                  {tr("打开终端登录", "Open Terminal to Sign In")}
                </Button>
              </>
            );
          }
          if (loginJob?.status === "succeeded") {
            return (
              <Button variant="filled" onClick={() => { void closeLoginModal(); }}>
                {tr("完成", "Done")}
              </Button>
            );
          }
          return (
            <>
              {loginTarget.entry.preset === "codebuddy" || loginTarget.entry.preset === "kimi" ? (
                <Button variant="text" disabled={loginBusy} onClick={() => {
                  void openLoginModal(
                    loginTarget.entry,
                    loginTarget.provider,
                    loginTarget.codeBuddySite === "internal" ? "external" : "internal",
                    true,
                  );
                }}>
                  {loginTarget.codeBuddySite === "internal" ? tr("切换到国际站", "Use international site") : tr("切换到国内站", "Use China site")}
                </Button>
              ) : null}
              {(loginTarget.entry.preset !== "codebuddy" || loginJob?.status === "failed") && (
                <Button variant="text" onClick={() => { void launchTerminalLoginFallback(loginTarget.entry, loginTarget.provider); }}>
                  {tr("改用系统终端", "Use System Terminal Instead")}
                </Button>
              )}
              <div className="rt-path-modal-spacer" />
              <Button variant="text" onClick={() => { void closeLoginModal(); }}>
                {tr("关闭", "Close")}
              </Button>
              {loginJob?.status === "failed" && (
                <Button variant="filled" onClick={() => {
                  void openLoginModal(loginTarget.entry, loginTarget.provider, loginTarget.codeBuddySite, Boolean(loginTarget.reauth));
                }}>
                  {tr("重试登录", "Retry Sign-In")}
                </Button>
              )}
            </>
          );
        })() : undefined}
      >
        {loginTarget && (
          <div className="rt-login-body">
            {loginTarget.entry.authSpec?.mode === "tui_fallback" ? (
              <div className="rt-login-tui-box">
                <span className="rt-login-tui-label">{tr("交互式站点 / 账号选择命令", "Interactive Region / Account Selection Command")}</span>
                {windows && loginTerminalCmd?.env
                  ? <p>{tr("此账号使用独立环境，请通过下方按钮登录。", "Use the button below to sign in with this account’s environment.")}</p>
                  : <code className="rt-login-tui-cmd">{loginTerminalCmd?.display || loginTarget.entry.authSpec.terminalCommand}</code>}
                <p className="rt-path-modal-hint">
                  {tr(
                    "该引擎首次登录需要在交互菜单中选择账号类型或站点，点击下方「打开终端登录」会自动使用精确可执行文件路径与隔离环境变量启动，无需手动配置 PATH。",
                    "First-time sign-in for this runtime requires selecting an account type or region in an interactive menu. Click \"Open Terminal to Sign In\" below to launch it with the exact executable path and isolated environment variables.",
                  )}
                </p>
              </div>
            ) : (
              <>
                {loginJob?.status === "succeeded" ? (
                  <div className="rt-job-banner" data-tone="ok">
                    {tr("已成功登录 {name}，现在可以直接为伙伴启用该引擎。", "Signed in to {name}. You can now enable this runtime for your Partners.", {
                      name: loginTarget.entry.shortName,
                    })}
                  </div>
                ) : (
                  <div className="rt-login-progress">
                    <span className="rt-login-dot" data-state={loginJob?.status ?? "running"} />
                    <span>
                      {loginBusy
                        ? tr("正在发起授权…", "Starting authorization…")
                        : loginJob?.status === "failed"
                          ? tr("授权未能完成", "Authorization did not complete")
                          : loginJob?.qrDataUrl
                            ? tr("请使用手机扫描下方二维码完成授权…", "Scan the QR code below with your phone to authorize…")
                            : loginJob?.deviceCode
                              ? tr("请在浏览器中输入下方设备验证码…", "Enter the device verification code below in your browser…")
                              : loginJob?.authUrl
                                ? tr("已为你打开浏览器授权页，等待确认完成…", "Browser authorization page opened. Waiting for confirmation…")
                                : tr("正在准备授权页面，全程无需打开终端…", "Preparing authorization page — no terminal required…")}
                    </span>
                  </div>
                )}

                {loginJob?.qrDataUrl && (
                  <div className="rt-login-qr-wrap">
                    <img
                      src={loginJob.qrDataUrl}
                      alt={tr("{name} 登录二维码", "{name} sign-in QR code", { name: loginTarget.entry.shortName })}
                      className="rt-login-qr-img"
                    />
                  </div>
                )}

                {loginJob?.deviceCode && (
                  <div className="rt-login-code-box">
                    <span className="rt-login-code-value">{loginJob.deviceCode}</span>
                    <Button variant="capsule" onClick={() => copyText("login-code", loginJob.deviceCode!)}>
                      {copiedKey === "login-code" ? tr("已复制", "Copied") : tr("复制验证码", "Copy Code")}
                    </Button>
                  </div>
                )}

                {loginJob?.authUrl && loginJob.status === "running" && (
                  <div className="rt-login-url-row">
                    <Button
                      variant="capsule"
                      onClick={() => { void invoke("agent_runtime_open_url", { url: loginJob.authUrl }).catch(() => {}); }}
                    >
                      {tr("重新打开授权页", "Reopen Authorization Page")}
                    </Button>
                    <Button variant="text" onClick={() => copyText("login-url", loginJob.authUrl!)}>
                      {copiedKey === "login-url" ? tr("已复制链接", "Link Copied") : tr("复制授权链接", "Copy Auth Link")}
                    </Button>
                  </div>
                )}

                {loginJob && loginJob.logs.length > 0 && loginJob.status !== "succeeded" && (
                  <pre className="rt-job-logs rt-job-logs-compact">
                    {loginJob.logs.slice(-8).join("\n")}
                  </pre>
                )}
              </>
            )}

            {(loginError || loginJob?.error) && (
              <div className="rt-path-modal-error" role="alert">
                {loginError || loginJob?.error}
              </div>
            )}
          </div>
        )}
      </Modal>
      {/* 3. Multi-Slot Create / Edit Modal */}
      <RuntimeSlotEditorModal
        target={slotEditorTarget}
        onClose={() => setSlotEditorTarget(null)}
        onSaved={(saved, opts) => {
          const entry = findCatalogForProvider(saved);
          void load(true, true);
          setStatus(tr("已保存槽位「{name}」。", "Saved slot \"{name}\".", {
            name: readProviderSlotLabel(saved),
          }));
          if (opts?.startLogin && entry) {
            void openLoginModal(entry, saved);
          }
        }}
      />

      {failoverTarget && (
        <RuntimeEngineFailoverModal
          key={failoverTarget.key}
          engineKey={failoverTarget.key}
          engineName={findCatalogForProvider(failoverTarget.primary)?.shortName ?? providerDisplayLabel(failoverTarget.primary)}
          mainProvider={failoverTargetProvider}
          policy={poolState?.settings.failoverByEngine?.[failoverTarget.key]}
          quotaReadable={failoverTarget.slots.some((slot) =>
            poolState?.slotStates[slot.id]?.maxUsedPercent !== undefined
            || Boolean(quotaById[slot.id]?.windows.length),
          )}
          choices={backupChoices}
          onClose={() => setFailoverTargetKey(null)}
          onSave={async (policy: RuntimeEngineFailoverPolicy) => {
            const updated = await workspaceRpc<RuntimePoolStateResponse>("runtime_pool_settings_update", {
              engineKey: failoverTarget.key,
              failoverPolicy: policy,
            });
            setPoolState(updated);
            setStatus(tr("已更新备用模型配置。", "Backup models updated."));
          }}
        />
      )}

      {/* 4. Pool Rotation & Cooldown Policy Modal */}
      <RuntimePoolPolicyModal
        target={poolPolicyTarget}
        onClose={() => setPoolPolicyTarget(null)}
        onSave={async (preset, patch) => {
          await savePoolPolicy(preset, patch);
          setStatus(tr("已更新轮换与冷却策略。", "Updated rotation & cooldown policy."));
        }}
      />

      {/* 5. Reset Runtime Confirmation Modal */}
      <Modal
        open={Boolean(resetTarget)}
        className="rt-sheet-modal"
        title={resetTarget ? tr("重置「{name}」配置", "Reset \"{name}\"", { name: resetTarget.displayTitle }) : ""}
        description={tr(
          "将恢复默认路径与预设参数，清空自定义 API Key、环境变量和默认模型覆盖，并重置绑定到该引擎的活跃会话。",
          "Restores the default path and preset parameters, clears custom API keys, environment variables, and model overrides, and resets active chat sessions bound to this runtime.",
        )}
        onCancel={() => { if (!engineActionBusy) setResetTarget(null); }}
        actions={resetTarget ? (
          <>
            <div className="rt-path-modal-spacer" />
            <Button variant="text" disabled={engineActionBusy} onClick={() => setResetTarget(null)}>
              {tr("取消", "Cancel")}
            </Button>
            <Button variant="filled" disabled={engineActionBusy} onClick={() => { void confirmResetEngine(); }}>
              {engineActionBusy ? tr("重置中…", "Resetting…") : tr("确认重置", "Reset Runtime")}
            </Button>
          </>
        ) : undefined}
      >
        {resetTarget?.entry?.authSpec && resetTarget.provider.available && (
          <div className="rt-slot-group">
            <div className="rt-slot-row rt-slot-row-tall">
              <div className="rt-slot-row-stack">
                <span className="rt-slot-row-label">{tr("同时退出当前账号登录", "Also sign out of current account")}</span>
                <span className="rt-slot-row-sub">
                  {tr("清除本机 CLI 登录态，重置后可重新登录或切换其他账号。", "Clears local CLI sign-in so you can re-authorize or switch accounts.")}
                </span>
              </div>
              <SettingsSwitch
                aria-label={tr("同时退出当前账号登录", "Also sign out of current account")}
                checked={resetTarget.alsoLogout}
                disabled={engineActionBusy}
                onChange={(e) => setResetTarget((curr) => (curr ? { ...curr, alsoLogout: e.target.checked } : curr))}
              />
            </div>
          </div>
        )}
      </Modal>

      {/* 6. Remove / Uninstall Runtime Confirmation Modal */}
      <Modal
        open={Boolean(removeTarget)}
        className="rt-sheet-modal"
        title={removeTarget ? tr("移除「{name}」", "Remove \"{name}\"", { name: removeTarget.displayTitle }) : ""}
        description={removeTarget
          ? (removeTarget.slotCount > 1
            ? tr(
              "将从 Keyline 移除该引擎及其全部 {count} 个槽位；已绑定的伙伴会自动迁往其他可用引擎或 Keyline AI，之后随时可从下方「可添加的引擎」重新接入。",
              "Removes this runtime and all {count} of its slots from Keyline. Bound partners migrate automatically to another available runtime or Keyline AI, and you can reconnect it anytime from Available Runtimes.",
              { count: removeTarget.slotCount },
            )
            : tr(
              "将从 Keyline 移除该引擎；已绑定的伙伴会自动迁往其他可用引擎或 Keyline AI，之后随时可从下方「可添加的引擎」重新接入。",
              "Removes this runtime from Keyline. Bound partners migrate automatically to another available runtime or Keyline AI, and you can reconnect it anytime from Available Runtimes.",
            ))
          : undefined}
        onCancel={() => { if (!engineActionBusy) setRemoveTarget(null); }}
        actions={removeTarget ? (
          <>
            <div className="rt-path-modal-spacer" />
            <Button variant="text" disabled={engineActionBusy} onClick={() => setRemoveTarget(null)}>
              {tr("取消", "Cancel")}
            </Button>
            <Button variant="filled" disabled={engineActionBusy} onClick={() => { void confirmRemoveEngine(); }}>
              {engineActionBusy
                ? tr("处理中…", "Removing…")
                : removeTarget.managedInstall && removeTarget.uninstallManaged
                  ? tr("卸载并移除", "Uninstall & Remove")
                  : tr("确认移除", "Remove Runtime")}
            </Button>
          </>
        ) : undefined}
      >
        {removeTarget?.managedInstall && (
          <div className="rt-slot-group">
            <div className="rt-slot-row rt-slot-row-tall">
              <div className="rt-slot-row-stack">
                <span className="rt-slot-row-label">{tr("同时卸载 Keyline 托管安装的 CLI", "Also uninstall Keyline-managed CLI")}</span>
                <span className="rt-slot-row-sub">
                  {tr("从 Keyline 托管目录中移除该命令行程序，不会影响系统全局安装的其他工具。", "Removes the package from Keyline's managed directory without touching system-wide tools.")}
                </span>
              </div>
              <SettingsSwitch
                aria-label={tr("同时卸载 Keyline 托管安装的 CLI", "Also uninstall Keyline-managed CLI")}
                checked={removeTarget.uninstallManaged}
                disabled={engineActionBusy}
                onChange={(e) => setRemoveTarget((curr) => (curr ? { ...curr, uninstallManaged: e.target.checked } : curr))}
              />
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
