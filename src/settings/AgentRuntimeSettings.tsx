import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button, Card, Modal, Tooltip } from "../../packages/ui/index.js";
import type {
  RuntimeAuthStateInfo,
  RuntimeInstallJob,
  RuntimeKind,
  RuntimeLoginJob,
  RuntimePreset,
  RuntimeProviderRecord,
  RuntimeQuotaSnapshot,
  RuntimeUpdateInfo,
} from "../../packages/agent/protocol.ts";
import { formatCompactTokens } from "../../packages/agent/execution-trace.ts";
import { RUNTIME_ENGINE_CATALOG, type RuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import { providerDisplayLabel, sortRuntimeProvidersByReadiness } from "../panels/runtime-provider-picker";
import { RuntimeEngineIcon } from "../panels/RuntimeEngineIcon";
import { SettingsGroup } from "./controls";
import { errorMessage } from "./Preferences";
import {
  channelShortLabel,
  deriveInstallStageLabel,
  extractLatestActivityLine,
  formatElapsedClock,
  formatInstallDuration,
  shortenHomePath,
} from "./runtime-install-presentation";
import {
  buildLocalUsageMetrics,
  groupQuotaWindows,
  shouldShowPlanBadge,
} from "./runtime-quota-presentation";
import "../../packages/ui/modal.css";
import "./agent-runtime-settings.css";

type ExternalRuntimeKind = RuntimeKind;
type CatalogKindFilter = "all" | "cli_process" | "acp_local";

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
}

interface InstallModalMeta {
  fromVersion?: string;
  targetVersion?: string;
  batchIndex?: number;
  batchTotal?: number;
}

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

function findCatalogForProvider(provider: RuntimeProviderRecord): RuntimeCatalogEntry | undefined {
  return RUNTIME_ENGINE_CATALOG.find(
    (entry) => entry.id === provider.id || (provider.preset && entry.preset === provider.preset),
  );
}

function isAutoInstallable(entry: RuntimeCatalogEntry): boolean {
  const manager = entry.packageSpec?.manager;
  return manager === "npm"
    || manager === "pypi"
    || manager === "homebrew"
    || (manager === "script" && Boolean(entry.packageSpec?.scriptUrl));
}

function formatShortVersion(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(trimmed);
  return match?.[1] ?? trimmed;
}

function formatQuotaPercent(value: number): string {
  const safe = Math.max(0, Math.min(100, value));
  return Number.isInteger(safe) ? `${safe}%` : `${safe.toFixed(1).replace(/\.0$/, "")}%`;
}

function formatQuotaResetTime(resetsAt?: number): string {
  if (!resetsAt || !Number.isFinite(resetsAt)) return "";
  const now = Date.now();
  const diffMs = resetsAt - now;
  if (diffMs <= 60_000) return "即将重置";
  if (diffMs < 6 * 3600_000) {
    const hours = Math.floor(diffMs / 3600_000);
    const mins = Math.ceil((diffMs % 3600_000) / 60_000);
    if (hours > 0 && mins > 0 && mins < 60) return `${hours}h${mins}m 后重置`;
    if (hours > 0) return `${hours + (mins >= 60 ? 1 : 0)}h 后重置`;
    return `${mins}m 后重置`;
  }
  const target = new Date(resetsAt);
  const current = new Date(now);
  const hh = String(target.getHours()).padStart(2, "0");
  const mm = String(target.getMinutes()).padStart(2, "0");
  const sameDay = target.getFullYear() === current.getFullYear()
    && target.getMonth() === current.getMonth()
    && target.getDate() === current.getDate();
  if (sameDay) return `${hh}:${mm} 重置`;
  if (diffMs < 6 * 24 * 3600_000) {
    const weekdays = ["日", "一", "二", "三", "四", "五", "六"];
    return `周${weekdays[target.getDay()]} ${hh}:${mm} 重置`;
  }
  return `${target.getMonth() + 1}/${target.getDate()} ${hh}:${mm} 重置`;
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

export default function AgentRuntimeSettings() {
  const [providers, setProviders] = useState<RuntimeProviderRecord[]>([]);
  const [updatesById, setUpdatesById] = useState<Record<string, RuntimeUpdateInfo>>({});
  const [authById, setAuthById] = useState<Record<string, RuntimeAuthStateInfo>>({});
  const [quotaById, setQuotaById] = useState<Record<string, RuntimeQuotaSnapshot>>({});
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [refreshingQuotaId, setRefreshingQuotaId] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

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

  // Install / upgrade modal
  const [installJob, setInstallJob] = useState<RuntimeInstallJob | null>(null);
  const [installEntry, setInstallEntry] = useState<RuntimeCatalogEntry | null>(null);
  const [installMeta, setInstallMeta] = useState<InstallModalMeta>({});
  const [installQueue, setInstallQueue] = useState<RuntimeCatalogEntry[]>([]);
  const [installLogsOpen, setInstallLogsOpen] = useState(false);
  const [installClockNow, setInstallClockNow] = useState(() => Date.now());
  const installUserToggledLogsRef = useRef(false);
  const installBackdropDownRef = useRef(false);
  const installLogsRef = useRef<HTMLPreElement>(null);

  // Terminal-free login modal
  const [loginTarget, setLoginTarget] = useState<LoginModalTarget | null>(null);
  const [loginJob, setLoginJob] = useState<RuntimeLoginJob | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState("");
  const openedAuthUrlRef = useRef<string>("");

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

    const [updates, auths, quotas] = await Promise.all([updatesTask, authTask, quotaTask]);
    return { updates, auths, quotas };
  }, []);

  const refreshProviderQuota = useCallback(async (providerId: string) => {
    setOpenMenuKey(null);
    setRefreshingQuotaId(providerId);
    try {
      const list = await workspaceRpc<RuntimeQuotaSnapshot[]>("runtime_quota_status", {
        force: true,
        providerId,
      });
      if (list.length > 0) {
        setQuotaById((prev) => {
          const next = { ...prev };
          for (const item of list) next[item.providerId] = item;
          return next;
        });
      }
    } catch {
      // Non-fatal quota refresh error
    } finally {
      setRefreshingQuotaId((prev) => (prev === providerId ? null : prev));
    }
  }, []);

  const load = useCallback(async (refreshMeta = false, forceMeta = false) => {
    try {
      const list = await workspaceRpc<RuntimeProviderRecord[]>("runtime_providers_list");
      setProviders(list);
      setError("");
      if (refreshMeta) {
        void refreshMetadata(forceMeta);
      }
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }, [refreshMetadata]);

  useEffect(() => {
    void load(true, false);
  }, [load]);

  // Auto-scroll live install logs
  useEffect(() => {
    if (!installLogsOpen) return;
    const el = installLogsRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [installJob?.logs.length, installLogsOpen]);

  // Tick elapsed timer smoothly while install/upgrade is running
  useEffect(() => {
    if (installJob?.status !== "running") return;
    setInstallClockNow(Date.now());
    const timer = window.setInterval(() => {
      setInstallClockNow(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [installJob?.jobId, installJob?.status]);

  // Auto-expand terminal logs on failure unless user manually toggled
  useEffect(() => {
    if (!installJob || installUserToggledLogsRef.current) return;
    if (installJob.status === "failed") {
      setInstallLogsOpen(true);
    } else if (installJob.status === "succeeded") {
      setInstallLogsOpen(false);
    }
  }, [installJob?.jobId, installJob?.status]);

  // Poll running install/upgrade job
  useEffect(() => {
    if (!installJob || installJob.status !== "running") return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void workspaceRpc<RuntimeInstallJob | null>("runtime_install_status", { jobId: installJob.jobId })
        .then((latest) => {
          if (cancelled || !latest) return;
          setInstallJob(latest);
          if (latest.status !== "running") {
            void load(true, true);
          }
        })
        .catch(() => {});
    }, 600);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [installJob?.jobId, installJob?.status, load]);

  // Advance batch upgrade queue when current job finishes
  useEffect(() => {
    if (!installJob || installJob.status === "running" || installQueue.length === 0) return;
    if (installJob.status === "cancelled") {
      setInstallQueue([]);
      return;
    }
    const [nextEntry, ...rest] = installQueue;
    setInstallQueue(rest);
    if (nextEntry) {
      const total = installMeta.batchTotal ?? (installQueue.length + 1);
      const nextIndex = (installMeta.batchIndex ?? 1) + 1;
      void startInstallOrUpgrade(nextEntry, { batchIndex: nextIndex, batchTotal: total });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [installJob?.status]);

  // Poll running terminal-free login job
  useEffect(() => {
    if (!loginJob || loginJob.status !== "running") return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void workspaceRpc<RuntimeLoginJob | null>("runtime_login_status", { jobId: loginJob.jobId })
        .then((latest) => {
          if (cancelled || !latest) return;
          setLoginJob(latest);
          if (latest.authUrl && openedAuthUrlRef.current !== latest.authUrl) {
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

  const outdatedEntries = useMemo(() => {
    const list: RuntimeCatalogEntry[] = [];
    for (const p of sortedProviders) {
      const update = updatesById[p.id];
      if (!update?.updateAvailable || !update.canAutoUpgrade) continue;
      const entry = findCatalogForProvider(p);
      if (entry) list.push(entry);
    }
    return list;
  }, [sortedProviders, updatesById]);

  // Section 2 strictly shows engines NOT yet installed & available in Section 1
  const availableToAddCatalog = useMemo(() => (
    RUNTIME_ENGINE_CATALOG.filter((entry) => {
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
      return [
        entry.name,
        entry.shortName,
        entry.vendor,
        entry.command,
        ...(entry.fallbackCommands ?? []),
        entry.preset,
        entry.description,
      ].join(" ").toLowerCase().includes(q);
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
          ? `本机可用 ${readyCount} 款引擎，其中 ${outdatedCount} 款有新版本。`
          : `已扫描并检查版本，本机可用 ${readyCount} 款引擎，当前均为最新。`,
      );
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setScanning(false);
    }
  }

  async function startInstallOrUpgrade(
    entry: RuntimeCatalogEntry,
    batchInfo?: { batchIndex: number; batchTotal: number },
  ) {
    setOpenMenuKey(null);
    const existing = configuredByKey.get(entry.id) ?? configuredByKey.get(`preset:${entry.preset}`);
    const updateInfo = existing ? updatesById[existing.id] : undefined;
    const action: "install" | "upgrade" = existing?.available ? "upgrade" : "install";
    setInstallEntry(entry);
    setInstallMeta({
      fromVersion: formatShortVersion(existing?.detectedVersion),
      targetVersion: formatShortVersion(updateInfo?.latestVersion),
      ...(batchInfo ? { batchIndex: batchInfo.batchIndex, batchTotal: batchInfo.batchTotal } : {}),
    });
    installUserToggledLogsRef.current = false;
    setInstallLogsOpen(false);
    setInstallClockNow(Date.now());
    setError("");
    setStatus("");
    try {
      const started = await workspaceRpc<RuntimeInstallJob>("runtime_install_start", {
        preset: entry.preset,
      });
      setInstallJob(started);
    } catch (failure) {
      setInstallJob({
        jobId: "failed",
        preset: entry.preset,
        providerId: entry.id,
        name: entry.shortName,
        action,
        manager: entry.packageSpec?.manager ?? "npm",
        commandLine: entry.installHint,
        status: "failed",
        logs: [],
        startedAt: Date.now(),
        finishedAt: Date.now(),
        error: errorMessage(failure),
      });
    }
  }

  function startUpgradeAll() {
    if (outdatedEntries.length === 0) return;
    const total = outdatedEntries.length;
    const [first, ...rest] = outdatedEntries;
    setInstallQueue(rest);
    if (first) void startInstallOrUpgrade(first, { batchIndex: 1, batchTotal: total });
  }

  async function cancelInstall() {
    setInstallQueue([]);
    if (!installJob || installJob.status !== "running") return;
    try {
      const cancelled = await workspaceRpc<RuntimeInstallJob | null>("runtime_install_cancel", {
        jobId: installJob.jobId,
      });
      if (cancelled) setInstallJob(cancelled);
    } catch {
      // ignore
    }
  }

  function closeInstallModal() {
    if (installJob?.status === "running") return;
    setInstallJob(null);
    setInstallEntry(null);
    setInstallMeta({});
    setInstallQueue([]);
    setInstallLogsOpen(false);
    installUserToggledLogsRef.current = false;
  }

  async function openLoginModal(entry: RuntimeCatalogEntry, provider?: RuntimeProviderRecord) {
    setOpenMenuKey(null);
    setLoginTarget({ entry, provider });
    setLoginJob(null);
    setLoginError("");
    openedAuthUrlRef.current = "";

    const mode = entry.authSpec?.mode;
    if (mode === "browser_oauth" || mode === "device_or_qr") {
      setLoginBusy(true);
      try {
        const started = await workspaceRpc<RuntimeLoginJob>("runtime_login_start", {
          preset: entry.preset,
        });
        setLoginJob(started);
        if (started.authUrl && openedAuthUrlRef.current !== started.authUrl) {
          openedAuthUrlRef.current = started.authUrl;
          void invoke("agent_runtime_open_url", { url: started.authUrl }).catch(() => {});
        }
      } catch (failure) {
        setLoginError(errorMessage(failure));
      } finally {
        setLoginBusy(false);
      }
    }
  }

  async function closeLoginModal() {
    if (loginJob?.status === "running") {
      await workspaceRpc("runtime_login_cancel", { jobId: loginJob.jobId }).catch(() => {});
    }
    setLoginTarget(null);
    setLoginJob(null);
    setLoginError("");
    openedAuthUrlRef.current = "";
  }

  async function launchTerminalLoginFallback(entry: RuntimeCatalogEntry) {
    setLoginError("");
    if (loginJob?.status === "running") {
      await workspaceRpc("runtime_login_cancel", { jobId: loginJob.jobId }).catch(() => {});
      setLoginJob(null);
    }
    try {
      const resolved = await workspaceRpc<{ executable: string; args: string[]; display: string }>(
        "runtime_terminal_login_command",
        { preset: entry.preset },
      );
      await invoke("agent_runtime_open_terminal_login", {
        executable: resolved.executable,
        args: resolved.args,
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
          setStatus(`「${loginTarget.entry.shortName}」已完成登录并就绪。`);
          await closeLoginModal();
          return;
        }
        if (found?.status === "unauthenticated") {
          setLoginError("尚未检测到有效登录态，请先完成授权流程后再点检测。");
          return;
        }
      }
      setStatus("已刷新引擎状态。");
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
        title: `选择 ${pathTarget.shortName} 可执行文件`,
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
      setPathError("请输入可执行文件路径或命令名。");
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
        config: previous?.config ?? {},
      });
      const probed = await workspaceRpc<RuntimeProviderRecord[]>("runtime_probe", {
        providerId: saved.id,
      });
      const checked = probed.find((item) => item.id === saved.id) ?? probed[0];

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
        setPathError("未能在该路径检测到可执行文件，请检查路径、执行权限或点击「浏览…」重新选择。");
        return;
      }

      await load(true, true);
      setStatus(
        `已更新「${pathTarget.shortName}」路径并校验通过${checked.detectedVersion ? `（${formatShortVersion(checked.detectedVersion)}）` : ""}。`,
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
      await workspaceRpc("runtime_provider_delete", { id });
      await load();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  const canResetDefault = Boolean(
    pathTarget?.defaultCommand && pathInput.trim() !== pathTarget.defaultCommand,
  );

  const installCanLoginNext = Boolean(
    installJob?.status === "succeeded"
    && installEntry?.authSpec
    && authById[installJob.providerId]?.status !== "authenticated",
  );

  return (
    <div className="settings-form">
      <section className="settings-section">
        <div className="settings-section-heading">
          <h2>已接入（{providers.length}）</h2>
          <div className="rt-section-actions">
            {outdatedEntries.length > 1 && (
              <button
                type="button"
                className="rt-header-link"
                data-tone="accent"
                disabled={installJob?.status === "running"}
                onClick={startUpgradeAll}
              >
                全部更新 ({outdatedEntries.length})
              </button>
            )}
            <button
              type="button"
              className="rt-header-link"
              disabled={scanning || busy}
              onClick={() => { void scanAndCheck(); }}
            >
              {scanning ? "检查中…" : "扫描与检查"}
            </button>
          </div>
        </div>
        {sortedProviders.length === 0 ? (
          <Card className="settings-group rt-group-card">
            <div className="rt-empty-state">
              <span>尚未检测到本地执行引擎，点击右上角「扫描与检查」或从下方直接一键安装。</span>
            </div>
          </Card>
        ) : (
          <div className="rt-installed-cards">
            {sortedProviders.map((provider) => {
          const catalogEntry = findCatalogForProvider(provider);
          const displayTitle = catalogEntry?.shortName ?? providerDisplayLabel(provider);
          const updateInfo = updatesById[provider.id];
          const authInfo = authById[provider.id];
          const quota = quotaById[provider.id];
          const shortVer = formatShortVersion(provider.detectedVersion);
          const kindLabel = provider.kind === "acp_local" ? "ACP" : "CLI";
          const isUnauthenticated = provider.available && authInfo?.status === "unauthenticated";
          const hasUpdate = Boolean(provider.available && updateInfo?.updateAvailable && updateInfo.canAutoUpgrade);
          const isLimitAlert = Boolean(quota?.limitReached || quota?.rateLimitAlert);
          const isRefreshingQuota = refreshingQuotaId === provider.id;
          const usagePageUrl = quota?.usagePageUrl ?? catalogEntry?.usagePageUrl;
          const menuKey = `installed:${provider.id}`;
          const menuOpen = openMenuKey === menuKey;

          const subtitleParts: string[] = [];
          if (shortVer) subtitleParts.push(`v${shortVer}`);
          subtitleParts.push(kindLabel);
          if (provider.available && updateInfo?.latestVersion && !hasUpdate) {
            subtitleParts.push("已是最新");
          } else if (!provider.available && provider.command) {
            subtitleParts.push(provider.command);
          }
          if (provider.available && quota?.accountLabel) {
            subtitleParts.push(quota.accountLabel);
          }

          const showPlanBadge = Boolean(provider.available && shouldShowPlanBadge(quota?.planLabel, displayTitle));
          const groupedWindows = quota ? groupQuotaWindows(quota.windows) : null;
          const hasWindows = Boolean(groupedWindows && groupedWindows.groups.length > 0);
          const metrics = buildLocalUsageMetrics(quota, formatCompactTokens, formatUsdCompact);
          const hasMetrics = metrics.length > 0;
          const hasAlert = Boolean(quota?.rateLimitAlert);
          const showQuotaPanel = Boolean(
            provider.available && ((!quota && quotaLoading) || hasWindows || hasMetrics || hasAlert),
          );
          const inlineNote = provider.available && !showQuotaPanel ? quota?.note : undefined;
          const inlineNoteHasRetry = Boolean(inlineNote && inlineNote.includes("重试"));

          const renderQuotaActionIcons = () => (
            <span className="rt-quota-icon-actions">
              <Tooltip
                content={isRefreshingQuota ? "正在刷新额度…" : "刷新额度"}
                placement="up"
                renderAnchor={(props) => (
                  <button
                    {...props}
                    type="button"
                    className="rt-quota-icon-btn"
                    aria-label={`刷新 ${displayTitle} 额度`}
                    disabled={isRefreshingQuota}
                    onClick={() => { void refreshProviderQuota(provider.id); }}
                  >
                    <RefreshIcon spinning={isRefreshingQuota} />
                  </button>
                )}
              />
              {usagePageUrl && (
                <Tooltip
                  content="打开官方用量页"
                  placement="up"
                  renderAnchor={(props) => (
                    <button
                      {...props}
                      type="button"
                      className="rt-quota-icon-btn"
                      aria-label={`打开 ${displayTitle} 官方用量页`}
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
            <Card key={provider.id} className="settings-group rt-engine-card">
              <div className="rt-installed-row">
              <div className="rt-installed-main">
                <div className="rt-installed-icon" data-muted={!provider.available || undefined}>
                  <RuntimeEngineIcon provider={provider} size={18} monochrome={!provider.available} />
                </div>

                <div className="rt-installed-copy" title={provider.command || undefined}>
                  <div className="rt-installed-title-line">
                    <span className="rt-installed-name">{displayTitle}</span>
                    {showPlanBadge && quota?.planLabel && (
                      <span
                        className="rt-badge"
                        data-tone="plan"
                        title={`来源：${quota.source}`}
                      >
                        {quota.planLabel}
                      </span>
                    )}
                    {provider.available && isLimitAlert && (
                      <span className="rt-badge" data-tone="danger">额度受限</span>
                    )}
                    {!provider.available && (
                      <span className="rt-badge" data-tone="muted">未检测到</span>
                    )}
                    {isUnauthenticated && (
                      <span className="rt-badge" data-tone="warn">待登录</span>
                    )}
                    {hasUpdate && updateInfo?.latestVersion && (
                      <span className="rt-badge" data-tone="update">新版 {updateInfo.latestVersion}</span>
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
                      修改路径
                    </button>
                  ) : (
                    <>
                      {isUnauthenticated && catalogEntry && (
                        <button
                          type="button"
                          className="rt-pill-btn"
                          data-tone="warn"
                          disabled={busy}
                          onClick={() => { void openLoginModal(catalogEntry, provider); }}
                        >
                          登录
                        </button>
                      )}
                      {hasUpdate && catalogEntry && (
                        <button
                          type="button"
                          className="rt-pill-btn"
                          data-tone="primary"
                          disabled={busy || installJob?.status === "running"}
                          onClick={() => { void startInstallOrUpgrade(catalogEntry); }}
                        >
                          更新
                        </button>
                      )}
                      {!isUnauthenticated && !hasUpdate && (
                        <span className="rt-ready-indicator">
                          <span className="rt-ready-dot" aria-hidden="true" />
                          已就绪
                        </span>
                      )}
                    </>
                  )}

                  <div className="rt-menu-anchor" data-rt-menu-root>
                    <Tooltip content="更多操作" placement="down" renderAnchor={(props) => (
                      <button
                        {...props}
                        type="button"
                        className="rt-icon-btn"
                        aria-label={`${displayTitle} 更多操作`}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        onClick={() => setOpenMenuKey(menuOpen ? null : menuKey)}
                      >
                        <MoreDotsIcon />
                      </button>
                    )} />
                    {menuOpen && (
                      <div className="rt-menu-popover" role="menu">
                        {provider.available && (
                          <button
                            type="button"
                            className="rt-menu-item"
                            role="menuitem"
                            disabled={isRefreshingQuota}
                            onClick={() => { void refreshProviderQuota(provider.id); }}
                          >
                            {isRefreshingQuota ? "正在刷新额度…" : "刷新套餐与额度"}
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
                            打开官方用量页 ↗
                          </button>
                        )}
                        {provider.available && catalogEntry?.authSpec && !isUnauthenticated && (
                          <button
                            type="button"
                            className="rt-menu-item"
                            role="menuitem"
                            onClick={() => { void openLoginModal(catalogEntry, provider); }}
                          >
                            登录 / 重新授权
                          </button>
                        )}
                        <button
                          type="button"
                          className="rt-menu-item"
                          role="menuitem"
                          onClick={() => openProviderPathModal(provider)}
                        >
                          修改路径…
                        </button>
                        {provider.command && (
                          <button
                            type="button"
                            className="rt-menu-item"
                            role="menuitem"
                            onClick={() => {
                              setOpenMenuKey(null);
                              copyText(`path:${provider.id}`, provider.command!, `已复制 ${displayTitle} 路径。`);
                            }}
                          >
                            复制路径
                          </button>
                        )}
                        {!provider.available && (
                          <>
                            <div className="rt-menu-sep" role="separator" />
                            <button
                              type="button"
                              className="rt-menu-item"
                              data-tone="danger"
                              role="menuitem"
                              onClick={() => { void removeProvider(provider.id); }}
                            >
                              移除失效记录
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {showQuotaPanel && (
                <div className="rt-quota-strip">
                  {!quota && quotaLoading ? (
                    <div className="rt-quota-loading">正在读取套餐与用量状态…</div>
                  ) : quota && (
                    <>
                      {hasWindows && groupedWindows && (
                        <>
                          <div className="rt-quota-head">
                            <span className="rt-quota-head-label">剩余额度</span>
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
                                    {grp.group || "通用"}
                                  </div>
                                )}
                                <div className="rt-quota-rows">
                                  {grp.items.map(({ window: win, shortLabel, tone }) => {
                                    const resetText = formatQuotaResetTime(win.resetsAt);
                                    return (
                                      <div
                                        key={win.id}
                                        className="rt-quota-row"
                                        title={`${win.label}：已用 ${formatQuotaPercent(win.usedPercent)} · 剩余 ${formatQuotaPercent(win.remainingPercent)}${resetText ? `（${resetText}）` : ""}`}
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
                      onClick={() => { void refreshProviderQuota(provider.id); }}
                    >
                      {isRefreshingQuota ? "刷新中…" : "重试"}
                    </button>
                  )}
                </div>
              )}
              </div>
            </Card>
          );
        })}
          </div>
        )}
      </section>

      {availableToAddCatalog.length > 0 && (
        <SettingsGroup title={`可添加的引擎（${availableToAddCatalog.length}）`} className="rt-group-card">
          <div className="rt-catalog-toolbar">
            <div className="rt-catalog-tabs" role="tablist" aria-label="按协议筛选引擎">
              {([
                ["all", `全部 ${availableToAddCatalog.length}`],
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
              placeholder="搜索引擎…"
              aria-label="搜索引擎"
              onChange={(e) => setCatalogQuery(e.target.value)}
            />
          </div>

          {visibleCatalog.length === 0 ? (
            <div className="rt-empty-state">
              <span>
                {queryMatchesInstalled
                  ? "该引擎已在上方「已接入」列表中。"
                  : "没有匹配的未接入引擎。"}
              </span>
            </div>
          ) : (
            <div className="rt-catalog-grid">
              {visibleCatalog.map((entry) => {
                const existing = configuredByKey.get(entry.id) ?? configuredByKey.get(`preset:${entry.preset}`);
                const autoInstall = isAutoInstallable(entry);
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
                        {autoInstall ? (
                          <button
                            type="button"
                            className="rt-pill-btn"
                            data-tone="primary"
                            disabled={installJob?.status === "running"}
                            onClick={() => { void startInstallOrUpgrade(entry); }}
                          >
                            一键安装
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="rt-pill-btn"
                            onClick={() => openCatalogPathModal(entry, existing)}
                          >
                            指定路径
                          </button>
                        )}
                        <div className="rt-menu-anchor" data-rt-menu-root>
                          <Tooltip content="更多选项" placement="down" renderAnchor={(props) => (
                            <button
                              {...props}
                              type="button"
                              className="rt-icon-btn"
                              aria-label={`${entry.shortName} 更多选项`}
                              aria-haspopup="menu"
                              aria-expanded={menuOpen}
                              onClick={() => setOpenMenuKey(menuOpen ? null : menuKey)}
                            >
                              <MoreDotsIcon />
                            </button>
                          )} />
                          {menuOpen && (
                            <div className="rt-menu-popover" role="menu">
                              {autoInstall && (
                                <button
                                  type="button"
                                  className="rt-menu-item"
                                  role="menuitem"
                                  onClick={() => openCatalogPathModal(entry, existing)}
                                >
                                  指定已有路径…
                                </button>
                              )}
                              <button
                                type="button"
                                className="rt-menu-item"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuKey(null);
                                  copyText(`install:${entry.id}`, entry.installHint, `已复制 ${entry.shortName} 安装命令。`);
                                }}
                              >
                                复制安装命令
                              </button>
                            </div>
                          )}
                        </div>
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
            <span>{pathTarget.existing ? `修改 ${pathTarget.shortName} 路径` : `指定 ${pathTarget.shortName} 路径`}</span>
          </span>
        ) : ""}
        description={pathTarget
          ? `${pathTarget.vendor ? `${pathTarget.vendor} · ` : ""}默认命令 ${pathTarget.defaultCommand || "自定义"}，将完整保留官方预设参数与 MCP 能力。`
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
                恢复默认命令
              </Button>
            )}
            <div className="rt-path-modal-spacer" />
            <Button variant="text" disabled={pathSaving || pathPicking} onClick={closePathModal}>
              取消
            </Button>
            <Button
              variant="filled"
              type="submit"
              form="rt-engine-path-form"
              disabled={pathSaving || pathPicking || !pathInput.trim()}
            >
              {pathSaving ? "校验中…" : "保存并校验"}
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
              可执行文件路径或命令
            </label>
            <div className="rt-path-modal-row">
              <input
                id="rt-engine-path-input"
                type="text"
                className="rt-path-modal-input"
                value={pathInput}
                placeholder={`例如：/opt/homebrew/bin/${pathTarget.defaultCommand || "cli"}`}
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
                {pathPicking ? "选择中…" : "浏览…"}
              </Button>
            </div>
            <p className="rt-path-modal-hint">
              适用于安装在 nvm、conda、uv 等自定义环境目录中、自动扫描未命中的本机程序。
            </p>
            {pathError && (
              <div className="rt-path-modal-error" role="alert">
                {pathError}
              </div>
            )}
          </form>
        )}
      </Modal>

      {/* 2. One-Click Install / Upgrade Modal */}
      {(() => {
        const job = installJob;
        const entry = installEntry;
        const isUpgrade = job?.action === "upgrade";
        const detectedShort = formatShortVersion(job?.detectedVersion);
        const fromVer = installMeta.fromVersion;
        const targetVer = installMeta.targetVersion;
        const finalVer = detectedShort ?? (job?.status === "succeeded" ? targetVer : undefined);
        const showVersionArrow = Boolean(
          fromVer
          && ((job?.status === "running" && targetVer && targetVer !== fromVer)
            || (job?.status === "succeeded" && finalVer && finalVer !== fromVer)),
        );
        const versionDisplayTo = job?.status === "succeeded" ? finalVer : targetVer;
        const singleVersion = finalVer ?? targetVer ?? fromVer;
        const elapsedMs = job
          ? Math.max(0, (job.finishedAt ?? installClockNow) - job.startedAt)
          : 0;
        const latestActivity = job ? extractLatestActivityLine(job.logs) : undefined;
        const stageLabel = job ? deriveInstallStageLabel(job) : "";
        const channelLabel = job ? channelShortLabel(job.manager) : "";
        const shortPath = job?.installedPath ? shortenHomePath(job.installedPath) : "";
        const batchTotal = installMeta.batchTotal ?? (installQueue.length > 0 ? installQueue.length + 1 : 0);
        const batchIndex = installMeta.batchIndex ?? 1;
        const fullLogsText = job && job.logs.length > 0 ? job.logs.join("\n") : "";
        const logLineCount = job?.logs.length ?? 0;

        return (
          <Modal
            open={Boolean(job && entry)}
            className="rt-sheet-modal rt-install-modal"
            onPointerDown={(event) => {
              installBackdropDownRef.current = event.target === event.currentTarget;
            }}
            onClick={(event) => {
              if (
                installBackdropDownRef.current
                && event.target === event.currentTarget
                && job?.status !== "running"
              ) {
                closeInstallModal();
              }
              installBackdropDownRef.current = false;
            }}
            title={job && entry ? (
              <span className="rt-install-hero">
                <span className="rt-install-hero-icon" data-status={job.status}>
                  {job.status === "running" && (
                    <svg className="rt-install-orbit" viewBox="0 0 44 44" aria-hidden="true">
                      <circle className="rt-install-orbit-track" cx="22" cy="22" r="20.5" />
                      <circle className="rt-install-orbit-arc" cx="22" cy="22" r="20.5" />
                    </svg>
                  )}
                  <RuntimeEngineIcon
                    provider={{
                      id: entry.id,
                      preset: entry.preset,
                      kind: entry.kind,
                      name: entry.name,
                      command: entry.command,
                    }}
                    size={22}
                  />
                  {job.status === "succeeded" && (
                    <span className="rt-install-hero-badge" data-tone="ok" aria-hidden="true">
                      <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M2.5 6.3 5 8.8 9.7 3.6" />
                      </svg>
                    </span>
                  )}
                  {job.status === "failed" && (
                    <span className="rt-install-hero-badge" data-tone="error" aria-hidden="true">
                      <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                        <path d="M6 3.2v3.3M6 8.8h.01" />
                      </svg>
                    </span>
                  )}
                  {job.status === "cancelled" && (
                    <span className="rt-install-hero-badge" data-tone="muted" aria-hidden="true">
                      <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                        <path d="M3.5 6h5" />
                      </svg>
                    </span>
                  )}
                </span>
                <span className="rt-install-hero-copy">
                  <span className="rt-install-hero-title">
                    {job.status === "running"
                      ? `${isUpgrade ? "正在更新" : "正在安装"} ${entry.shortName}`
                      : job.status === "succeeded"
                        ? `${entry.shortName} ${isUpgrade ? "已更新" : "安装完成"}`
                        : job.status === "cancelled"
                          ? `已取消 ${entry.shortName} ${isUpgrade ? "更新" : "安装"}`
                          : `${entry.shortName} ${isUpgrade ? "更新失败" : "安装失败"}`}
                  </span>
                  <span className="rt-install-hero-meta">
                    {showVersionArrow && fromVer && versionDisplayTo ? (
                      <span
                        className="rt-install-chip rt-install-chip-mono"
                        data-tone={job.status === "succeeded" ? "ok" : "accent"}
                      >
                        v{fromVer} → v{versionDisplayTo}
                      </span>
                    ) : singleVersion ? (
                      <span
                        className="rt-install-chip rt-install-chip-mono"
                        data-tone={job.status === "succeeded" ? "ok" : undefined}
                      >
                        v{singleVersion}
                      </span>
                    ) : null}
                    <span
                      className="rt-install-chip"
                      title={job.manager === "script" ? entry.packageSpec?.scriptUrl : undefined}
                    >
                      {channelLabel}
                    </span>
                    {job.installScope === "managed" && (
                      <span className="rt-install-chip" title="全局目录无写入权限，已自动安装到 Keyline 托管目录（免 sudo）">
                        托管目录
                      </span>
                    )}
                    {batchTotal > 1 && (
                      <span className="rt-install-chip" data-tone="accent">
                        第 {Math.min(batchIndex, batchTotal)} / {batchTotal} 项
                      </span>
                    )}
                  </span>
                </span>
              </span>
            ) : ""}
            onCancel={closeInstallModal}
            actions={job && entry ? (
              <>
                <button
                  type="button"
                  className="rt-install-log-toggle"
                  aria-expanded={installLogsOpen}
                  data-open={installLogsOpen || undefined}
                  onClick={() => {
                    installUserToggledLogsRef.current = true;
                    setInstallLogsOpen((open) => !open);
                  }}
                >
                  <svg className="rt-install-log-chev" width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="m4.5 2.5 3.5 3.5-3.5 3.5" />
                  </svg>
                  <span>{installLogsOpen ? "收起输出" : "终端输出"}</span>
                  {logLineCount > 1 && (
                    <span className="rt-install-log-count">{logLineCount}</span>
                  )}
                </button>
                <div className="rt-path-modal-spacer" />
                {job.status === "running" ? (
                  <Button variant="text" onClick={() => { void cancelInstall(); }}>
                    取消
                  </Button>
                ) : job.status === "succeeded" ? (
                  installCanLoginNext ? (
                    <>
                      <Button variant="text" onClick={closeInstallModal}>
                        稍后
                      </Button>
                      <Button
                        variant="filled"
                        className="rt-sheet-primary-btn"
                        onClick={() => {
                          const entryToLogin = entry;
                          const provider = configuredByKey.get(job.providerId);
                          closeInstallModal();
                          void openLoginModal(entryToLogin, provider);
                        }}
                      >
                        立即登录
                      </Button>
                    </>
                  ) : (
                    <Button variant="filled" className="rt-sheet-primary-btn" onClick={closeInstallModal}>
                      完成
                    </Button>
                  )
                ) : (
                  <>
                    <Button variant="text" onClick={closeInstallModal}>
                      关闭
                    </Button>
                    <Button
                      variant="filled"
                      className="rt-sheet-primary-btn"
                      onClick={() => { void startInstallOrUpgrade(entry); }}
                    >
                      重试
                    </Button>
                  </>
                )}
              </>
            ) : undefined}
          >
            {job && (
              <div className="rt-install-body">
                {job.status === "running" && (
                  <div className="rt-install-progress-card">
                    <div className="rt-install-progress-head">
                      <span className="rt-install-stage">{stageLabel}</span>
                      <span className="rt-install-elapsed" aria-label="已用时间">
                        {formatElapsedClock(elapsedMs)}
                      </span>
                    </div>
                    <div className="rt-install-progress-track" role="progressbar" aria-label={stageLabel}>
                      <div className="rt-install-progress-fill" />
                    </div>
                    {latestActivity && (
                      <div className="rt-install-live-line" title={latestActivity}>
                        <span className="rt-install-live-dot" aria-hidden="true" />
                        <span className="rt-install-live-text">{latestActivity}</span>
                      </div>
                    )}
                  </div>
                )}

                {job.status === "succeeded" && (
                  <div className="rt-install-summary-card">
                    <div className="rt-install-kv">
                      <span className="rt-install-k">状态</span>
                      <span className="rt-install-v rt-install-v-status">
                        <span className="rt-ready-dot" aria-hidden="true" />
                        <span>{installCanLoginNext ? "已安装，等待登录授权" : "已就绪"}</span>
                      </span>
                    </div>
                    {(showVersionArrow || singleVersion) && (
                      <div className="rt-install-kv">
                        <span className="rt-install-k">版本</span>
                        <span className="rt-install-v rt-install-v-mono">
                          {showVersionArrow && fromVer && finalVer ? (
                            <>
                              <span className="rt-install-ver-old">v{fromVer}</span>
                              <span className="rt-install-ver-arrow" aria-hidden="true">→</span>
                              <span className="rt-install-ver-new">v{finalVer}</span>
                            </>
                          ) : (
                            <span className="rt-install-ver-new">v{singleVersion}</span>
                          )}
                        </span>
                      </div>
                    )}
                    <div className="rt-install-kv">
                      <span className="rt-install-k">方式</span>
                      <span className="rt-install-v">
                        {channelLabel}
                        {job.installScope === "managed" ? " · Keyline 托管目录（免 sudo）" : ""}
                      </span>
                    </div>
                    {shortPath && (
                      <div className="rt-install-kv">
                        <span className="rt-install-k">位置</span>
                        <span className="rt-install-v rt-install-v-path">
                          <span className="rt-install-path-text" title={job.installedPath}>
                            {shortPath}
                          </span>
                          <button
                            type="button"
                            className="rt-install-copy-chip"
                            onClick={() => copyText("install-path", job.installedPath!)}
                          >
                            {copiedKey === "install-path" ? "已复制" : "复制"}
                          </button>
                        </span>
                      </div>
                    )}
                    {job.finishedAt && (
                      <div className="rt-install-kv">
                        <span className="rt-install-k">耗时</span>
                        <span className="rt-install-v rt-install-v-mono">
                          {formatInstallDuration(elapsedMs)}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {job.status === "failed" && job.error && (
                  <div className="rt-install-callout" data-tone="error" role="alert">
                    <svg className="rt-install-callout-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <circle cx="8" cy="8" r="6.2" />
                      <path d="M8 5.1v3.3M8 10.9h.01" />
                    </svg>
                    <span>{job.error}</span>
                  </div>
                )}

                {job.status === "cancelled" && (
                  <div className="rt-install-callout" data-tone="muted" role="status">
                    <svg className="rt-install-callout-icon" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <circle cx="8" cy="8" r="6.2" />
                      <path d="M5.4 8h5.2" />
                    </svg>
                    <span>已中止本次{isUpgrade ? "更新" : "安装"}，当前本机环境保持不变。</span>
                  </div>
                )}

                {installLogsOpen && (
                  <div className="rt-install-terminal">
                    <div className="rt-install-terminal-head">
                      <span className="rt-install-terminal-cmd" title={job.commandLine}>
                        $ {job.commandLine}
                      </span>
                      {fullLogsText && (
                        <button
                          type="button"
                          className="rt-install-copy-chip"
                          onClick={() => copyText("install-logs", fullLogsText)}
                        >
                          {copiedKey === "install-logs" ? "已复制" : "复制"}
                        </button>
                      )}
                    </div>
                    <pre ref={installLogsRef} className="rt-install-terminal-body">
                      {fullLogsText || "正在准备安装环境…"}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </Modal>
        );
      })()}

      {/* 3. Terminal-Free Login Modal */}
      <Modal
        open={Boolean(loginTarget)}
        className="rt-sheet-modal"
        title={loginTarget ? (
          <span className="rt-path-modal-title">
            <RuntimeEngineIcon
              provider={{
                id: loginTarget.entry.id,
                preset: loginTarget.entry.preset,
                kind: loginTarget.entry.kind,
                name: loginTarget.entry.name,
                command: loginTarget.entry.command,
              }}
              size={18}
            />
            <span>登录 {loginTarget.entry.shortName}</span>
          </span>
        ) : ""}
        description={loginTarget?.entry.authSpec?.hint}
        onCancel={() => { void closeLoginModal(); }}
        actions={loginTarget ? (() => {
          const isTui = loginTarget.entry.authSpec?.mode === "tui_fallback";
          if (isTui) {
            return (
              <>
                <Button
                  variant="text"
                  onClick={() => copyText("login-cmd", loginTarget.entry.authSpec!.terminalCommand)}
                >
                  {copiedKey === "login-cmd" ? "已复制命令" : "复制命令"}
                </Button>
                <div className="rt-path-modal-spacer" />
                <Button variant="text" disabled={loginBusy} onClick={() => { void verifyLoginStatusAfterManual(); }}>
                  {loginBusy ? "检测中…" : "已完成，刷新状态"}
                </Button>
                <Button variant="filled" onClick={() => { void launchTerminalLoginFallback(loginTarget.entry); }}>
                  打开终端登录
                </Button>
              </>
            );
          }
          if (loginJob?.status === "succeeded") {
            return (
              <Button variant="filled" onClick={() => { void closeLoginModal(); }}>
                完成
              </Button>
            );
          }
          return (
            <>
              <Button variant="text" onClick={() => { void launchTerminalLoginFallback(loginTarget.entry); }}>
                改用系统终端
              </Button>
              <div className="rt-path-modal-spacer" />
              <Button variant="text" onClick={() => { void closeLoginModal(); }}>
                关闭
              </Button>
              {loginJob?.status === "failed" && (
                <Button variant="filled" onClick={() => { void openLoginModal(loginTarget.entry, loginTarget.provider); }}>
                  重试登录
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
                <span className="rt-login-tui-label">交互式站点 / 账号选择命令</span>
                <code className="rt-login-tui-cmd">{loginTarget.entry.authSpec.terminalCommand}</code>
                <p className="rt-path-modal-hint">
                  该引擎首次登录需要在交互菜单中选择账号类型或站点，点击下方「打开终端登录」会自动使用精确可执行文件路径启动，无需手动配置 PATH。
                </p>
              </div>
            ) : (
              <>
                {loginJob?.status === "succeeded" ? (
                  <div className="rt-job-banner" data-tone="ok">
                    已成功登录 {loginTarget.entry.shortName}，现在可以直接为伙伴启用该引擎。
                  </div>
                ) : (
                  <div className="rt-login-progress">
                    <span className="rt-login-dot" data-state={loginJob?.status ?? "running"} />
                    <span>
                      {loginBusy
                        ? "正在发起授权…"
                        : loginJob?.status === "failed"
                          ? "授权未能完成"
                          : loginJob?.qrDataUrl
                            ? "请使用手机扫描下方二维码完成授权…"
                            : loginJob?.deviceCode
                              ? "请在浏览器中输入下方设备验证码…"
                              : loginJob?.authUrl
                                ? "已为你打开浏览器授权页，等待确认完成…"
                                : "正在准备授权页面，全程无需打开终端…"}
                    </span>
                  </div>
                )}

                {loginJob?.qrDataUrl && (
                  <div className="rt-login-qr-wrap">
                    <img src={loginJob.qrDataUrl} alt={`${loginTarget.entry.shortName} 登录二维码`} className="rt-login-qr-img" />
                  </div>
                )}

                {loginJob?.deviceCode && (
                  <div className="rt-login-code-box">
                    <span className="rt-login-code-value">{loginJob.deviceCode}</span>
                    <Button variant="capsule" onClick={() => copyText("login-code", loginJob.deviceCode!)}>
                      {copiedKey === "login-code" ? "已复制" : "复制验证码"}
                    </Button>
                  </div>
                )}

                {loginJob?.authUrl && loginJob.status === "running" && (
                  <div className="rt-login-url-row">
                    <Button
                      variant="capsule"
                      onClick={() => { void invoke("agent_runtime_open_url", { url: loginJob.authUrl }).catch(() => {}); }}
                    >
                      重新打开授权页
                    </Button>
                    <Button variant="text" onClick={() => copyText("login-url", loginJob.authUrl!)}>
                      {copiedKey === "login-url" ? "已复制链接" : "复制授权链接"}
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
    </div>
  );
}
