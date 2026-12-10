import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Button, Modal } from "../../packages/ui/index.js";
import type {
  RuntimeAuthStateInfo,
  RuntimeInstallJob,
  RuntimeKind,
  RuntimeLoginJob,
  RuntimePreset,
  RuntimeProviderRecord,
  RuntimeUpdateInfo,
} from "../../packages/agent/protocol.ts";
import { RUNTIME_ENGINE_CATALOG, type RuntimeCatalogEntry } from "../../packages/agent/runtime-catalog.ts";
import { providerDisplayLabel, sortRuntimeProvidersByReadiness } from "../panels/runtime-provider-picker";
import { RuntimeEngineIcon } from "../panels/RuntimeEngineIcon";
import { SettingsGroup } from "./controls";
import { errorMessage } from "./Preferences";
import "../../packages/ui/modal.css";
import "./agent-runtime-settings.css";

type ExternalRuntimeKind = Exclude<RuntimeKind, "builtin_api">;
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

function MoreDotsIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="3.5" cy="8" r="1.25" />
      <circle cx="8" cy="8" r="1.25" />
      <circle cx="12.5" cy="8" r="1.25" />
    </svg>
  );
}

export default function AgentRuntimeSettings() {
  const [providers, setProviders] = useState<RuntimeProviderRecord[]>([]);
  const [updatesById, setUpdatesById] = useState<Record<string, RuntimeUpdateInfo>>({});
  const [authById, setAuthById] = useState<Record<string, RuntimeAuthStateInfo>>({});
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
  const [installQueue, setInstallQueue] = useState<RuntimeCatalogEntry[]>([]);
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
    const [updates, auths] = await Promise.all([
      workspaceRpc<RuntimeUpdateInfo[]>("runtime_check_updates", { force }).catch(() => [] as RuntimeUpdateInfo[]),
      workspaceRpc<RuntimeAuthStateInfo[]>("runtime_auth_status", { force }).catch(() => [] as RuntimeAuthStateInfo[]),
    ]);
    const nextUpdates: Record<string, RuntimeUpdateInfo> = {};
    for (const item of updates) nextUpdates[item.providerId] = item;
    setUpdatesById(nextUpdates);

    const nextAuth: Record<string, RuntimeAuthStateInfo> = {};
    for (const item of auths) nextAuth[item.providerId] = item;
    setAuthById(nextAuth);
    return { updates, auths };
  }, []);

  const load = useCallback(async (refreshMeta = false, forceMeta = false) => {
    try {
      const list = await workspaceRpc<RuntimeProviderRecord[]>("runtime_providers_list");
      setProviders(list.filter((p) => p.kind !== "builtin_api"));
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
    const el = installLogsRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [installJob?.logs.length]);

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
      void startInstallOrUpgrade(nextEntry);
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
      const list = (await workspaceRpc<RuntimeProviderRecord[]>("runtime_discover"))
        .filter((p) => p.kind !== "builtin_api");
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

  async function startInstallOrUpgrade(entry: RuntimeCatalogEntry) {
    setOpenMenuKey(null);
    setInstallEntry(entry);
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
        action: configuredByKey.get(entry.id)?.available ? "upgrade" : "install",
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
    const [first, ...rest] = outdatedEntries;
    setInstallQueue(rest);
    if (first) void startInstallOrUpgrade(first);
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
    setInstallQueue([]);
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
    if (provider.kind === "builtin_api") return;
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
      <SettingsGroup
        title={`已接入（${providers.length}）`}
        className="rt-group-card"
        actions={(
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
        )}
      >
        {sortedProviders.length === 0 ? (
          <div className="rt-empty-state">
            <span>尚未检测到本地执行引擎，点击右上角「扫描与检查」或从下方直接一键安装。</span>
          </div>
        ) : sortedProviders.map((provider) => {
          const catalogEntry = findCatalogForProvider(provider);
          const displayTitle = catalogEntry?.shortName ?? providerDisplayLabel(provider);
          const updateInfo = updatesById[provider.id];
          const authInfo = authById[provider.id];
          const shortVer = formatShortVersion(provider.detectedVersion);
          const kindLabel = provider.kind === "acp_local" ? "ACP" : "CLI";
          const isUnauthenticated = provider.available && authInfo?.status === "unauthenticated";
          const hasUpdate = Boolean(provider.available && updateInfo?.updateAvailable && updateInfo.canAutoUpgrade);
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

          return (
            <div key={provider.id} className="rt-installed-row">
              <div className="rt-installed-icon" data-muted={!provider.available || undefined}>
                <RuntimeEngineIcon provider={provider} size={18} monochrome={!provider.available} />
              </div>

              <div className="rt-installed-copy" title={provider.command || undefined}>
                <div className="rt-installed-title-line">
                  <span className="rt-installed-name">{displayTitle}</span>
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
                  <button
                    type="button"
                    className="rt-icon-btn"
                    aria-label={`${displayTitle} 更多操作`}
                    aria-expanded={menuOpen}
                    onClick={() => setOpenMenuKey(menuOpen ? null : menuKey)}
                  >
                    <MoreDotsIcon />
                  </button>
                  {menuOpen && (
                    <div className="rt-menu-popover" role="menu">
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
          );
        })}
      </SettingsGroup>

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
                          <button
                            type="button"
                            className="rt-icon-btn"
                            aria-label={`${entry.shortName} 更多选项`}
                            aria-expanded={menuOpen}
                            onClick={() => setOpenMenuKey(menuOpen ? null : menuKey)}
                          >
                            <MoreDotsIcon />
                          </button>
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
      <Modal
        open={Boolean(installJob && installEntry)}
        title={installJob && installEntry ? (
          <span className="rt-path-modal-title">
            <RuntimeEngineIcon
              provider={{
                id: installEntry.id,
                preset: installEntry.preset,
                kind: installEntry.kind,
                name: installEntry.name,
                command: installEntry.command,
              }}
              size={18}
            />
            <span>
              {installJob.status === "running"
                ? `${installJob.action === "upgrade" ? "正在更新" : "正在安装"} ${installEntry.shortName}…`
                : installJob.status === "succeeded"
                  ? `${installEntry.shortName} ${installJob.action === "upgrade" ? "更新完成" : "安装完成"}`
                  : installJob.status === "cancelled"
                    ? `已取消 ${installEntry.shortName} ${installJob.action === "upgrade" ? "更新" : "安装"}`
                    : `${installEntry.shortName} ${installJob.action === "upgrade" ? "更新失败" : "安装失败"}`}
            </span>
          </span>
        ) : ""}
        description={installJob
          ? (installJob.installScope === "managed"
            ? "全局目录无写入权限，已自动安装到 Keyline 托管目录（免 sudo）。"
            : installQueue.length > 0
              ? `队列中还有 ${installQueue.length} 个引擎待更新。`
              : installJob.manager === "script" && installEntry?.packageSpec?.scriptUrl
                ? `安装通道：官方脚本（${installEntry.packageSpec.scriptUrl}）`
                : `安装通道：${installJob.manager === "npm" ? "npm" : installJob.manager === "pypi" ? "uv / pip" : "Homebrew"}`)
          : undefined}
        onCancel={closeInstallModal}
        actions={installJob && installEntry ? (
          <>
            {installJob.status === "running" ? (
              <Button variant="text" onClick={() => { void cancelInstall(); }}>
                取消
              </Button>
            ) : installJob.status === "succeeded" ? (
              <>
                <Button variant="text" onClick={closeInstallModal}>
                  完成
                </Button>
                {installCanLoginNext && (
                  <Button
                    variant="filled"
                    onClick={() => {
                      const entryToLogin = installEntry;
                      const provider = configuredByKey.get(installJob.providerId);
                      closeInstallModal();
                      void openLoginModal(entryToLogin, provider);
                    }}
                  >
                    立即登录
                  </Button>
                )}
              </>
            ) : (
              <>
                <Button variant="text" onClick={closeInstallModal}>
                  关闭
                </Button>
                <Button variant="filled" onClick={() => { void startInstallOrUpgrade(installEntry); }}>
                  重试
                </Button>
              </>
            )}
          </>
        ) : undefined}
      >
        {installJob && (
          <div className="rt-job-body">
            {installJob.status === "succeeded" && (
              <div className="rt-job-banner" data-tone="ok">
                已就绪{installJob.detectedVersion ? ` · v${formatShortVersion(installJob.detectedVersion)}` : ""}
                {installJob.installedPath ? `（${installJob.installedPath}）` : ""}
              </div>
            )}
            {installJob.error && (
              <div className="rt-path-modal-error" role="alert">
                {installJob.error}
              </div>
            )}
            <pre ref={installLogsRef} className="rt-job-logs">
              {installJob.logs.length > 0 ? installJob.logs.join("\n") : "正在准备安装环境…"}
            </pre>
          </div>
        )}
      </Modal>

      {/* 3. Terminal-Free Login Modal */}
      <Modal
        open={Boolean(loginTarget)}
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
