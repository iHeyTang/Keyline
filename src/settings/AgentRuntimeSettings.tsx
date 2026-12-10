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
import { RuntimeEngineIcon } from "../panels/RuntimeEngineIcon";
import { SettingsGroup, SettingsRow } from "./controls";
import { errorMessage } from "./Preferences";
import "../../packages/ui/modal.css";
import "./agent-runtime-settings.css";

const RUNTIME_KIND_LABELS: Record<Exclude<RuntimeKind, "builtin_api">, string> = {
  cli_process: "CLI 进程",
  acp_local: "ACP 协议",
};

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

export default function AgentRuntimeSettings() {
  const [providers, setProviders] = useState<RuntimeProviderRecord[]>([]);
  const [updatesById, setUpdatesById] = useState<Record<string, RuntimeUpdateInfo>>({});
  const [authById, setAuthById] = useState<Record<string, RuntimeAuthStateInfo>>({});
  const [busy, setBusy] = useState(false);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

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

  const refreshMetadata = useCallback(async (force = false) => {
    setCheckingUpdates(true);
    try {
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
    } finally {
      setCheckingUpdates(false);
    }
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

  const outdatedEntries = useMemo(() => {
    const list: RuntimeCatalogEntry[] = [];
    for (const p of providers) {
      const update = updatesById[p.id];
      if (!update?.updateAvailable || !update.canAutoUpgrade) continue;
      const entry = findCatalogForProvider(p);
      if (entry) list.push(entry);
    }
    return list;
  }, [providers, updatesById]);

  const cliCount = useMemo(
    () => RUNTIME_ENGINE_CATALOG.filter((e) => e.kind === "cli_process").length,
    [],
  );
  const acpCount = useMemo(
    () => RUNTIME_ENGINE_CATALOG.filter((e) => e.kind === "acp_local").length,
    [],
  );

  const visibleCatalog = useMemo(() => {
    const q = catalogQuery.trim().toLowerCase();
    return RUNTIME_ENGINE_CATALOG.filter((entry) => {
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
  }, [catalogKind, catalogQuery]);

  function copyText(key: string, text: string) {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((cur) => (cur === key ? "" : cur));
      }, 1600);
    }).catch(() => {});
  }

  async function discover() {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const list = (await workspaceRpc<RuntimeProviderRecord[]>("runtime_discover"))
        .filter((p) => p.kind !== "builtin_api");
      setProviders(list);
      setStatus(`已扫描 ${RUNTIME_ENGINE_CATALOG.length} 款主流引擎，本机可用 ${list.filter((p) => p.available).length} 个。`);
      void refreshMetadata(true);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  async function checkUpdatesNow() {
    setError("");
    setStatus("");
    const res = await refreshMetadata(true);
    const outdatedCount = res.updates.filter((u) => u.updateAvailable).length;
    setStatus(
      outdatedCount > 0
        ? `检测到 ${outdatedCount} 款本地引擎有可用新版本。`
        : "已检查本机引擎版本与登录状态，当前均为最新。",
    );
  }

  async function startInstallOrUpgrade(entry: RuntimeCatalogEntry) {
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
          setLoginError("尚未检测到有效登录态，请先完成终端内的授权流程后再点检测。");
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
        `已更新「${pathTarget.shortName}」路径并校验通过${checked.detectedVersion ? `（${checked.detectedVersion}）` : ""}。`,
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
      <SettingsGroup title="已接入的本地引擎">
        <SettingsRow
          label="探测与版本追踪"
          tooltip={`自动扫描 ${RUNTIME_ENGINE_CATALOG.length} 款主流 Agent CLI 与 ACP 引擎（Codex、Claude Code、Gemini、Cursor、Copilot、OpenCode、DeepSeek、Qwen、Kimi、CodeBuddy / WorkBuddy、豆包工作、Trae、Qoder、iFlow 等），支持检测新版本与一键更新。`}
        >
          <div className="settings-inline-controls">
            <Button variant="capsule" disabled={busy} onClick={() => { void discover(); }}>
              {busy ? "扫描中…" : "扫描本机引擎"}
            </Button>
            {providers.length > 0 && (
              <Button variant="text" disabled={checkingUpdates || busy} onClick={() => { void checkUpdatesNow(); }}>
                {checkingUpdates ? "检查中…" : "检查更新"}
              </Button>
            )}
            {outdatedEntries.length > 1 && (
              <Button variant="text" disabled={Boolean(installJob?.status === "running")} onClick={startUpgradeAll}>
                全部更新 ({outdatedEntries.length})
              </Button>
            )}
            <Button variant="text" onClick={() => { void invoke("agent_workspace_open").catch(() => {}); }}>
              在独立窗口打开
            </Button>
          </div>
        </SettingsRow>
        {providers.length === 0 ? (
          <SettingsRow
            label="尚未检测到本地执行引擎"
            description="点击上方「扫描本机引擎」自动探测，或在下方目录直接点击「一键安装」。"
          >
            <span style={{ color: "var(--settings-muted)" }}>空</span>
          </SettingsRow>
        ) : providers.map((provider) => {
          const catalogEntry = findCatalogForProvider(provider);
          const updateInfo = updatesById[provider.id];
          const authInfo = authById[provider.id];
          const isUnauthenticated = provider.available && authInfo?.status === "unauthenticated";
          const hasUpdate = Boolean(provider.available && updateInfo?.updateAvailable && updateInfo.canAutoUpgrade);
          const canLogin = Boolean(provider.available && catalogEntry?.authSpec && authInfo?.status !== "authenticated");

          return (
            <SettingsRow
              key={provider.id}
              label={(
                <span className="rt-provider-label">
                  <span
                    style={{
                      display: "inline-flex",
                      color: provider.available ? undefined : "var(--settings-muted)",
                    }}
                  >
                    <RuntimeEngineIcon provider={provider} size={15} monochrome={!provider.available} />
                  </span>
                  <span>
                    {provider.name}
                    {provider.kind !== "builtin_api" ? ` · ${RUNTIME_KIND_LABELS[provider.kind]}` : ""}
                  </span>
                  {hasUpdate && updateInfo?.latestVersion && (
                    <span className="rt-catalog-badge" data-tone="update">
                      新版 {updateInfo.latestVersion}
                    </span>
                  )}
                </span>
              )}
              description={provider.command
                ? `${provider.command}${provider.detectedVersion ? ` · ${provider.detectedVersion}` : ""}`
                : "本地 CLI 执行引擎"}
            >
              <div className="settings-inline-controls">
                {!provider.available ? (
                  <span style={{ color: "var(--settings-muted)" }}>未检测到</span>
                ) : isUnauthenticated ? (
                  <span className="rt-status-pill" data-tone="warn">待登录</span>
                ) : (
                  <span style={{ color: "var(--settings-positive)" }}>可用</span>
                )}
                {hasUpdate && catalogEntry && (
                  <Button
                    variant="text"
                    disabled={busy || installJob?.status === "running"}
                    onClick={() => { void startInstallOrUpgrade(catalogEntry); }}
                  >
                    更新
                  </Button>
                )}
                {canLogin && catalogEntry && (
                  <Button
                    variant="text"
                    disabled={busy}
                    onClick={() => { void openLoginModal(catalogEntry, provider); }}
                  >
                    登录
                  </Button>
                )}
                <Button variant="text" disabled={busy} onClick={() => openProviderPathModal(provider)}>
                  修改路径
                </Button>
                <Button variant="text" disabled={busy} onClick={() => { void removeProvider(provider.id); }}>
                  删除
                </Button>
              </div>
            </SettingsRow>
          );
        })}
      </SettingsGroup>

      <SettingsGroup title={`支持的引擎目录（${RUNTIME_ENGINE_CATALOG.length}）`}>
        <div className="rt-catalog-toolbar">
          <div className="rt-catalog-tabs" role="tablist" aria-label="按协议筛选引擎">
            {([
              ["all", `全部 ${RUNTIME_ENGINE_CATALOG.length}`],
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
            placeholder="搜索引擎名称或命令…"
            aria-label="搜索引擎"
            onChange={(e) => setCatalogQuery(e.target.value)}
          />
        </div>
        <div className="rt-catalog-grid">
          {visibleCatalog.map((entry) => {
            const installed = configuredByKey.get(entry.id) ?? configuredByKey.get(`preset:${entry.preset}`);
            const isReady = Boolean(installed?.available);
            const updateInfo = installed ? updatesById[installed.id] : undefined;
            const authInfo = installed ? authById[installed.id] : undefined;
            const hasUpdate = Boolean(isReady && updateInfo?.updateAvailable && updateInfo.canAutoUpgrade);
            const needsLogin = Boolean(isReady && entry.authSpec && authInfo?.status === "unauthenticated");
            const autoInstall = isAutoInstallable(entry);

            return (
              <div key={entry.id} className="rt-catalog-item" data-ready={isReady || undefined}>
                <div className="rt-catalog-item-head">
                  <RuntimeEngineIcon
                    provider={{ id: entry.id, preset: entry.preset, kind: entry.kind, name: entry.name, command: entry.command }}
                    size={18}
                    monochrome={!isReady}
                  />
                  <div className="rt-catalog-item-title-col">
                    <span className="rt-catalog-item-name">{entry.shortName}</span>
                    <span className="rt-catalog-item-vendor">{entry.vendor} · {entry.command}</span>
                  </div>
                  {hasUpdate && updateInfo?.latestVersion ? (
                    <span className="rt-catalog-badge" data-tone="update">可更新 {updateInfo.latestVersion}</span>
                  ) : needsLogin ? (
                    <span className="rt-catalog-badge" data-tone="warn">待登录</span>
                  ) : isReady ? (
                    <span className="rt-catalog-badge" data-tone="ready">已就绪</span>
                  ) : (
                    <span className="rt-catalog-badge" data-tone={entry.kind === "acp_local" ? "acp" : "cli"}>
                      {entry.kind === "acp_local" ? "ACP" : "CLI"}
                    </span>
                  )}
                </div>
                <p className="rt-catalog-item-desc">{entry.description}</p>
                <div className="rt-catalog-item-caps">
                  {entry.supportsMcp && <span className="rt-catalog-cap">MCP 注入</span>}
                  {entry.supportsResume && <span className="rt-catalog-cap">多轮续接</span>}
                  {entry.packageSpec?.manager === "app" && <span className="rt-catalog-cap">随应用更新</span>}
                </div>
                <div className="rt-catalog-item-foot">
                  <span className="rt-catalog-cmd" title={isReady && installed?.command ? installed.command : entry.installHint}>
                    {isReady && installed?.detectedVersion ? installed.detectedVersion : entry.installHint}
                  </span>
                  <div className="rt-catalog-actions">
                    {!isReady && autoInstall && (
                      <button
                        type="button"
                        className="rt-catalog-mini-btn"
                        data-tone="primary"
                        disabled={installJob?.status === "running"}
                        onClick={() => { void startInstallOrUpgrade(entry); }}
                      >
                        一键安装
                      </button>
                    )}
                    {!isReady && (
                      <button
                        type="button"
                        className="rt-catalog-mini-btn"
                        onClick={() => copyText(`install:${entry.id}`, entry.installHint)}
                      >
                        {copiedKey === `install:${entry.id}` ? "已复制" : autoInstall ? "复制" : "复制安装"}
                      </button>
                    )}
                    {hasUpdate && (
                      <button
                        type="button"
                        className="rt-catalog-mini-btn"
                        data-tone="primary"
                        disabled={installJob?.status === "running"}
                        onClick={() => { void startInstallOrUpgrade(entry); }}
                      >
                        更新
                      </button>
                    )}
                    {needsLogin && (
                      <button
                        type="button"
                        className="rt-catalog-mini-btn"
                        data-tone="warn"
                        onClick={() => { void openLoginModal(entry, installed); }}
                      >
                        登录
                      </button>
                    )}
                    <button
                      type="button"
                      className="rt-catalog-mini-btn"
                      onClick={() => openCatalogPathModal(entry, installed)}
                    >
                      {isReady ? "修改路径" : "指定路径"}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </SettingsGroup>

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
                已就绪{installJob.detectedVersion ? ` · ${installJob.detectedVersion}` : ""}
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
