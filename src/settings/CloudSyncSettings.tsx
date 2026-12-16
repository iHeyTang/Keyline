import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import { SettingsGroup, SettingsInput, SettingsRow, SettingsSelect, SettingsSwitch } from "./controls";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

type SyncProviderId = "none" | "icloud" | "nutstore" | "dropbox" | "self_hosted" | "keyline_cloud";

interface SyncDeviceSummary {
  deviceId: string;
  deviceName: string;
  platform: string;
  arch: string;
  updatedAt: number;
  isCurrentDevice?: boolean;
  threadCount?: number;
  includesSecrets?: boolean;
}

interface WorkspaceBackupSyncConfig {
  autoSnapshotEnabled: boolean;
  autoSnapshotIntervalHours: number;
  autoSnapshotKeepCount: number;
  includeToolData: boolean;
  syncMode: "none" | "folder" | "git";
  provider: SyncProviderId;
  nutstoreTransport: "webdav" | "folder";
  selfHostedTransport: "webdav" | "folder" | "git";
  syncFolderPath?: string;
  webdavUrl?: string;
  webdavRemotePath: string;
  webdavUsername?: string;
  hasWebdavPassword?: boolean;
  gitRepoDir?: string;
  gitRemoteUrl?: string;
  gitBranch: string;
  cloudServerUrl?: string;
  conflictMode: "merge_new" | "overwrite" | "skip";
  deviceId: string;
  deviceName: string;
  autoSyncEnabled: boolean;
  autoSyncIntervalMinutes: number;
  syncThreads: boolean;
  syncSecrets: boolean;
  hasVaultPassphrase?: boolean;
  preserveLocalPaths: boolean;
  preventAutomationDoubleRun: boolean;
  knownDevices?: SyncDeviceSummary[];
  lastSnapshotAt?: number;
  lastSyncAt?: number;
  lastSyncDirection?: "push" | "pull" | "both";
  lastSyncStatus?: "ok" | "error" | "skipped";
  lastSyncMessage?: string;
}

interface SyncProviderDetection {
  provider: SyncProviderId;
  available: boolean;
  detected: boolean;
  comingSoon?: boolean;
  suggestedFolderPath?: string;
  suggestedWebdavUrl?: string;
  note: string;
}

interface SyncEnvironmentDetection {
  platform: string;
  providers: Record<Exclude<SyncProviderId, "none">, SyncProviderDetection>;
}

interface SyncConnectionTestResult {
  ok: boolean;
  provider: SyncProviderId;
  transport: string;
  resolvedLocation: string;
  latencyMs: number;
  writable: boolean;
  deviceCount?: number;
  message: string;
}

interface SyncExecutionOwnershipView {
  key: string;
  kind: "schedule" | "watcher" | "github_watcher" | "connector_endpoint";
  entityId: string;
  title: string;
  ownerDeviceId: string;
  ownerDeviceName: string;
  claimedAt: number;
  enabled: boolean;
  isOwnedByCurrentDevice: boolean;
}

const BYO_PROVIDERS: ReadonlyArray<{
  id: Exclude<SyncProviderId, "none" | "keyline_cloud">;
  title: string;
  subtitle: string;
  tag?: string;
}> = [
  { id: "icloud", title: "iCloud", subtitle: "Apple 设备间自动同步，零配置开启" },
  { id: "nutstore", title: "坚果云", subtitle: "Mac 与 Windows 通用，免装客户端直连", tag: "国内推荐" },
  { id: "dropbox", title: "Dropbox", subtitle: "海外跨平台高速同步，稳定可靠" },
  { id: "self_hosted", title: "自建云盘", subtitle: "NAS、Nextcloud、OneDrive 或私有 Git" },
];

const PROVIDER_TITLES: Record<SyncProviderId, string> = {
  none: "未开启",
  icloud: "iCloud",
  nutstore: "坚果云",
  dropbox: "Dropbox",
  self_hosted: "自建云盘",
  keyline_cloud: "Keyline 官方云",
};

const INTERVAL_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 1, label: "每 1 分钟" },
  { value: 3, label: "每 3 分钟" },
  { value: 5, label: "每 5 分钟" },
  { value: 15, label: "每 15 分钟" },
  { value: 30, label: "每 30 分钟" },
];

function ProviderGlyph({ id, size = 18 }: { id: Exclude<SyncProviderId, "none">; size?: number }) {
  switch (id) {
    case "keyline_cloud":
      return (
        <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.2 15.2h8.2a3.3 3.3 0 0 0 .5-6.56A4.8 4.8 0 0 0 5.5 7.4a3.6 3.6 0 0 0 .7 7.8Z" />
          <path d="m10 8.6.5 1.3 1.3.5-1.3.5-.5 1.3-.5-1.3-1.3-.5 1.3-.5.5-1.3Z" fill="currentColor" stroke="none" />
        </svg>
      );
    case "icloud":
      return (
        <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M5.8 15.2h8.6a3.4 3.4 0 0 0 .6-6.74A4.9 4.9 0 0 0 5.4 7.5a3.7 3.7 0 0 0 .4 7.7Z" />
        </svg>
      );
    case "nutstore":
      return (
        <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M10 3.2c3.2 0 5.6 2 5.6 4.8 0 3.6-2.4 7.4-5.6 8.8-3.2-1.4-5.6-5.2-5.6-8.8 0-2.8 2.4-4.8 5.6-4.8Z" />
          <path d="M4.8 8.2c1.6 1 3.4 1.5 5.2 1.5s3.6-.5 5.2-1.5" />
        </svg>
      );
    case "dropbox":
      return (
        <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6.4 3.6 2.5 6.2 6.4 8.8 10 6.2 6.4 3.6Z" />
          <path d="M13.6 3.6 10 6.2l3.6 2.6 3.9-2.6-3.9-2.6Z" />
          <path d="M2.5 11.4 6.4 14 10 11.4 6.4 8.8 2.5 11.4Z" />
          <path d="M17.5 11.4 13.6 8.8 10 11.4 13.6 14l3.9-2.6Z" />
          <path d="M6.4 15.1 10 17.5l3.6-2.4" />
        </svg>
      );
    case "self_hosted":
      return (
        <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3.2" y="3.5" width="13.6" height="5.2" rx="1.6" />
          <rect x="3.2" y="11.3" width="13.6" height="5.2" rx="1.6" />
          <circle cx="6.2" cy="6.1" r="0.8" fill="currentColor" stroke="none" />
          <circle cx="6.2" cy="13.9" r="0.8" fill="currentColor" stroke="none" />
          <path d="M10.5 6.1h3.4M10.5 13.9h3.4" />
        </svg>
      );
  }
}

function formatPlatformLabel(platform: string): string {
  if (platform === "darwin") return "macOS";
  if (platform === "win32") return "Windows";
  if (platform === "linux") return "Linux";
  return platform || "桌面端";
}

function formatRelativeTime(ts?: number): string {
  if (!ts) return "尚未同步";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return new Date(ts).toLocaleString();
}

function formatExecutableKindLabel(kind: SyncExecutionOwnershipView["kind"]): string {
  switch (kind) {
    case "schedule": return "定时任务";
    case "watcher": return "文件夹监听";
    case "github_watcher": return "GitHub 监听";
    case "connector_endpoint": return "外部连接器";
  }
}

export function CloudSyncPreferences() {
  const [config, setConfig] = useState<WorkspaceBackupSyncConfig | null>(null);
  const [env, setEnv] = useState<SyncEnvironmentDetection | null>(null);
  const [ownerships, setOwnerships] = useState<SyncExecutionOwnershipView[]>([]);
  const [pickerExpanded, setPickerExpanded] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [showKeylineCloudNote, setShowKeylineCloudNote] = useState(false);

  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<SyncConnectionTestResult | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const [webdavPasswordInput, setWebdavPasswordInput] = useState("");
  const [editingWebdavPassword, setEditingWebdavPassword] = useState(false);
  const [vaultPassphraseInput, setVaultPassphraseInput] = useState("");
  const [editingVaultPassphrase, setEditingVaultPassphrase] = useState(false);

  const load = useCallback(async () => {
    try {
      const [cfg, detected, owners] = await Promise.all([
        workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_config_get"),
        workspaceRpc<SyncEnvironmentDetection>("workspace_sync_detect_providers").catch(() => null),
        workspaceRpc<SyncExecutionOwnershipView[]>("workspace_sync_ownership_list").catch(() => []),
      ]);
      setConfig(cfg);
      if (detected) setEnv(detected);
      setOwnerships(Array.isArray(owners) ? owners : []);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "读取云同步配置失败。");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const patchConfig = async (patch: Partial<WorkspaceBackupSyncConfig>) => {
    setError("");
    try {
      const next = await workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_config_update", { config: patch });
      setConfig(next);
      setTestResult(null);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "保存同步设置失败。");
    }
  };

  const handleSelectProvider = async (providerId: SyncProviderId) => {
    if (!config) return;
    setError("");
    setNotice("");
    setTestResult(null);

    if (providerId === "keyline_cloud") {
      setShowKeylineCloudNote((prev) => !prev);
      return;
    }

    setShowKeylineCloudNote(false);
    const patch: Partial<WorkspaceBackupSyncConfig> = { provider: providerId };
    if (providerId === "icloud") {
      const suggested = env?.providers.icloud.suggestedFolderPath;
      if (suggested && (!config.syncFolderPath || config.provider !== "icloud")) {
        patch.syncFolderPath = suggested;
      }
    } else if (providerId === "dropbox") {
      const suggested = env?.providers.dropbox.suggestedFolderPath;
      if (suggested && (!config.syncFolderPath || config.provider !== "dropbox")) {
        patch.syncFolderPath = suggested;
      }
    } else if (providerId === "nutstore") {
      patch.nutstoreTransport = config.nutstoreTransport || "webdav";
      patch.webdavUrl = env?.providers.nutstore.suggestedWebdavUrl || "https://dav.jianguoyun.com/dav/";
      if (!config.webdavRemotePath) patch.webdavRemotePath = "KeylineSync";
    } else if (providerId === "self_hosted") {
      if (config.provider === "nutstore" && config.webdavUrl?.includes("jianguoyun.com")) {
        patch.webdavUrl = "";
      }
    }

    await patchConfig(patch);
    if (providerId !== "none") {
      setPickerExpanded(false);
    }
  };

  const handlePickFolder = async (field: "syncFolderPath" | "gitRepoDir", title: string) => {
    try {
      const picked = await invoke<string | null>("agent_sync_pick_folder", { title });
      if (picked) {
        await patchConfig({ [field]: picked });
      }
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "打开文件夹选择器失败。");
    }
  };

  const handleSaveSecret = async (kind: "webdav_password" | "vault_passphrase") => {
    const raw = kind === "webdav_password" ? webdavPasswordInput : vaultPassphraseInput;
    if (!raw.trim()) {
      setError(kind === "webdav_password" ? "请输入密码或应用专用密码。" : "请输入加密同步口令。");
      return;
    }
    if (kind === "vault_passphrase" && raw.trim().length < 6) {
      setError("加密同步口令至少需要 6 个字符。");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_secret_set", { kind, value: raw.trim() });
      setConfig(next);
      if (kind === "webdav_password") {
        setWebdavPasswordInput("");
        setEditingWebdavPassword(false);
        setNotice("密码已安全存入系统钥匙串。");
      } else {
        setVaultPassphraseInput("");
        setEditingVaultPassphrase(false);
        setNotice("加密口令已安全存入系统钥匙串。");
      }
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "保存凭据到钥匙串失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleClearSecret = async (kind: "webdav_password" | "vault_passphrase") => {
    setBusy(true);
    setError("");
    try {
      const next = await workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_secret_clear", { kind });
      setConfig(next);
      if (kind === "webdav_password") setEditingWebdavPassword(false);
      else setEditingVaultPassphrase(false);
      setNotice(kind === "webdav_password" ? "已从钥匙串清除密码。" : "已从钥匙串清除加密口令。");
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "清除凭据失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleTestConnection = async () => {
    if (!config || testing) return;
    setTesting(true);
    setError("");
    setTestResult(null);
    try {
      const res = await workspaceRpc<SyncConnectionTestResult>("workspace_sync_test_connection", {
        config,
        ...(webdavPasswordInput.trim() ? { webdavPassword: webdavPasswordInput.trim() } : {}),
      });
      setTestResult(res);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "连接检查失败。");
    } finally {
      setTesting(false);
    }
  };

  const handleRunSync = async (action: "push" | "pull" | "both") => {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await workspaceRpc<{ ok: boolean; message: string }>("workspace_sync_run", { action });
      await load();
      if (res.ok) setNotice(res.message);
      else setError(res.message);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "同步失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleClaimOwner = async (item: SyncExecutionOwnershipView) => {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await workspaceRpc<{ ownerships: SyncExecutionOwnershipView[] }>("workspace_sync_claim_owner", {
        kind: item.kind,
        entityId: item.entityId,
        enableLocally: true,
      });
      setOwnerships(res.ownerships ?? []);
      setNotice(`已将「${item.title}」切换为本机执行，下次同步后其他电脑将自动暂停。`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "切换执行设备失败。");
    } finally {
      setBusy(false);
    }
  };

  if (!config) {
    return <p className="settings-note" role="status">正在读取云同步配置…</p>;
  }

  const isActive = config.provider !== "none" && config.provider !== "keyline_cloud";
  const showPicker = !isActive || pickerExpanded;
  const activeIntervalLabel = INTERVAL_OPTIONS.find((o) => o.value === config.autoSyncIntervalMinutes)?.label
    ?? `每 ${config.autoSyncIntervalMinutes} 分钟`;

  const advancedSummary = [
    config.autoSyncEnabled ? `${activeIntervalLabel}自动同步` : "手动同步",
    config.syncThreads ? "含对话与事项" : "仅配置与资产",
    config.preserveLocalPaths ? "保留本机路径" : "",
    config.preventAutomationDoubleRun ? "防双跑" : "",
    config.syncSecrets ? "密钥已加密同步" : "",
  ].filter(Boolean).join(" · ");

  const remoteOwnedAutomations = config.preventAutomationDoubleRun
    ? ownerships.filter((o) => !o.isOwnedByCurrentDevice)
    : [];

  const isFolderMode =
    config.provider === "icloud"
    || config.provider === "dropbox"
    || (config.provider === "nutstore" && config.nutstoreTransport === "folder")
    || (config.provider === "self_hosted" && config.selfHostedTransport === "folder");

  const isWebdavMode =
    (config.provider === "nutstore" && config.nutstoreTransport === "webdav")
    || (config.provider === "self_hosted" && config.selfHostedTransport === "webdav");

  const isGitMode = config.provider === "self_hosted" && config.selfHostedTransport === "git";

  return (
    <div className="settings-page sync-page">
      {isActive && (
        <SettingsGroup>
          <div className="sync-hero">
            <div className="sync-hero-main">
              <div className={`sync-glyph-well is-${config.provider}`}>
                <ProviderGlyph id={config.provider as Exclude<SyncProviderId, "none">} size={20} />
              </div>
              <div className="sync-hero-copy">
                <div className="sync-hero-title-row">
                  <span className="sync-hero-title">{PROVIDER_TITLES[config.provider]}</span>
                  <span
                    className={`sync-dot-pill ${
                      config.lastSyncStatus === "error"
                        ? "is-error"
                        : config.lastSyncAt
                          ? "is-ok"
                          : "is-idle"
                    }`}
                  >
                    <span className="sync-dot" aria-hidden="true" />
                    {config.lastSyncStatus === "error"
                      ? "同步异常"
                      : config.lastSyncAt
                        ? `已同步 · ${formatRelativeTime(config.lastSyncAt)}`
                        : "待首次同步"}
                  </span>
                </div>
                <div className="sync-hero-sub">
                  {config.lastSyncMessage
                    ? config.lastSyncMessage
                    : `本机「${config.deviceName}」· ${advancedSummary}`}
                </div>
              </div>
            </div>
            <div className="sync-hero-actions">
              <Button variant="filled" size="small" disabled={busy} onClick={() => void handleRunSync("both")}>
                {busy ? "同步中…" : "立即同步"}
              </Button>
              <Button
                variant="capsule"
                size="small"
                disabled={busy}
                onClick={() => setPickerExpanded((v) => !v)}
              >
                {pickerExpanded ? "收起渠道" : "更换云盘"}
              </Button>
            </div>
          </div>
        </SettingsGroup>
      )}

      {showPicker && (
        <SettingsGroup
          title={isActive ? "切换同步云盘" : "选择同步方式"}
          actions={isActive ? (
            <Button variant="text" size="small" disabled={busy} onClick={() => setPickerExpanded(false)}>
              取消
            </Button>
          ) : undefined}
        >
          <div className="sync-picker-body">
            <button
              type="button"
              className={`sync-featured-card${showKeylineCloudNote ? " is-expanded" : ""}`}
              onClick={() => void handleSelectProvider("keyline_cloud")}
            >
              <div className="sync-glyph-well is-keyline_cloud">
                <ProviderGlyph id="keyline_cloud" size={19} />
              </div>
              <div className="sync-featured-copy">
                <div className="sync-provider-card-head">
                  <span className="sync-provider-card-title">Keyline 官方云</span>
                  <span className="sync-pill is-accent">即将推出</span>
                </div>
                <span className="sync-provider-card-desc">
                  免配第三方网盘，开箱即用自动同步，后续支持跨电脑实时协同。
                </span>
              </div>
            </button>

            {showKeylineCloudNote && (
              <div className="sync-reserved-note">
                当前所有云盘均采用统一分片格式，你可以先免费使用下方任意自带云盘；Keyline 官方云上线后可一键无损切换过来，无需重新配置。
              </div>
            )}

            <div className="sync-provider-grid-2x2" role="radiogroup" aria-label="选择自带同步云盘">
              {BYO_PROVIDERS.map((item) => {
                const det = env?.providers[item.id];
                const selected = config.provider === item.id;
                const showDetected = Boolean(det?.detected && (item.id === "icloud" || item.id === "dropbox"));
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={`sync-provider-tile${selected ? " is-selected" : ""}`}
                    onClick={() => void handleSelectProvider(item.id)}
                  >
                    <div className={`sync-glyph-well is-${item.id}`}>
                      <ProviderGlyph id={item.id} size={18} />
                    </div>
                    <div className="sync-provider-tile-copy">
                      <div className="sync-provider-card-head">
                        <span className="sync-provider-card-title">{item.title}</span>
                        {showDetected ? (
                          <span className="sync-pill is-green">已检测到</span>
                        ) : item.tag ? (
                          <span className="sync-pill is-warm">{item.tag}</span>
                        ) : null}
                      </div>
                      <span className="sync-provider-card-desc">{item.subtitle}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </SettingsGroup>
      )}

      {isActive && (
        <>
          <SettingsGroup title="连接配置">
            {config.provider === "nutstore" && (
              <SettingsRow
                label="接入方式"
                description="推荐使用 WebDAV 免装客户端，Mac 与 Windows 体验一致。"
              >
                <SettingsSelect
                  value={config.nutstoreTransport}
                  selectedLabel={config.nutstoreTransport === "webdav" ? "WebDAV 免客户端（推荐）" : "本机同步目录"}
                  onChange={(e) => void patchConfig({
                    nutstoreTransport: e.target.value as WorkspaceBackupSyncConfig["nutstoreTransport"],
                    ...(e.target.value === "folder" && !config.syncFolderPath && env?.providers.nutstore.suggestedFolderPath
                      ? { syncFolderPath: env.providers.nutstore.suggestedFolderPath }
                      : {}),
                  })}
                >
                  <option value="webdav">WebDAV 免客户端（推荐）</option>
                  <option value="folder">本机同步目录</option>
                </SettingsSelect>
              </SettingsRow>
            )}

            {config.provider === "self_hosted" && (
              <SettingsRow
                label="存储协议"
                description="选择你的 NAS、私有网盘或代码仓库接入方式。"
              >
                <SettingsSelect
                  value={config.selfHostedTransport}
                  selectedLabel={
                    config.selfHostedTransport === "webdav"
                      ? "通用 WebDAV"
                      : config.selfHostedTransport === "git"
                        ? "私有 Git 仓库"
                        : "自定义本地目录"
                  }
                  onChange={(e) => void patchConfig({
                    selfHostedTransport: e.target.value as WorkspaceBackupSyncConfig["selfHostedTransport"],
                  })}
                >
                  <option value="webdav">通用 WebDAV</option>
                  <option value="folder">自定义本地目录</option>
                  <option value="git">私有 Git 仓库</option>
                </SettingsSelect>
              </SettingsRow>
            )}

            {isFolderMode && (() => {
              const activeDet = env?.providers[config.provider as Exclude<SyncProviderId, "none">];
              const suggestedPath = activeDet?.suggestedFolderPath;
              return (
                <SettingsRow
                  label="同步文件夹"
                  description={activeDet?.note ?? "选择本机网盘客户端对应的同步目录。"}
                >
                  <div className="sync-inline-controls">
                    <SettingsInput
                      value={config.syncFolderPath ?? ""}
                      onChange={(e) => setConfig({ ...config, syncFolderPath: e.target.value })}
                      onBlur={(e) => void patchConfig({ syncFolderPath: e.target.value })}
                      placeholder={suggestedPath ?? "~/KeylineSync"}
                      className="sync-input-wide"
                    />
                    <Button
                      variant="capsule"
                      size="small"
                      disabled={busy}
                      onClick={() => void handlePickFolder("syncFolderPath", "选择云同步文件夹")}
                    >
                      选择…
                    </Button>
                    {suggestedPath && config.syncFolderPath !== suggestedPath && (
                      <Button
                        variant="text"
                        size="small"
                        disabled={busy}
                        onClick={() => void patchConfig({ syncFolderPath: suggestedPath })}
                      >
                        恢复默认
                      </Button>
                    )}
                  </div>
                </SettingsRow>
              );
            })()}

            {isWebdavMode && (
              <>
                {config.provider === "self_hosted" && (
                  <SettingsRow
                    label="服务器地址"
                    description="填写 NAS、Nextcloud 或 Alist 的 WebDAV 根地址。"
                  >
                    <SettingsInput
                      type="url"
                      value={config.webdavUrl ?? ""}
                      onChange={(e) => setConfig({ ...config, webdavUrl: e.target.value })}
                      onBlur={(e) => void patchConfig({ webdavUrl: e.target.value })}
                      placeholder="https://nas.example.com:5006/"
                      className="sync-input-wide"
                    />
                  </SettingsRow>
                )}

                <SettingsRow
                  label={config.provider === "nutstore" ? "坚果云邮箱" : "用户名"}
                  description={config.provider === "nutstore" ? "填写注册坚果云的账号邮箱。" : "免认证服务可留空。"}
                >
                  <SettingsInput
                    value={config.webdavUsername ?? ""}
                    onChange={(e) => setConfig({ ...config, webdavUsername: e.target.value })}
                    onBlur={(e) => void patchConfig({ webdavUsername: e.target.value })}
                    placeholder={config.provider === "nutstore" ? "you@example.com" : "username"}
                    className="sync-input-medium"
                  />
                </SettingsRow>

                <SettingsRow
                  label={config.provider === "nutstore" ? "应用专用密码" : "密码"}
                  description={config.hasWebdavPassword && !editingWebdavPassword
                    ? "已安全存入系统钥匙串。"
                    : config.provider === "nutstore"
                      ? "在坚果云网页版「安全选项 → 第三方应用管理」中生成，非登录密码。"
                      : "密码仅存入本机系统钥匙串。"}
                >
                  {config.hasWebdavPassword && !editingWebdavPassword ? (
                    <div className="sync-inline-controls">
                      <span className="sync-pill is-green">已存入钥匙串</span>
                      <Button variant="capsule" size="small" disabled={busy} onClick={() => setEditingWebdavPassword(true)}>
                        更换
                      </Button>
                      <Button variant="text" size="small" disabled={busy} onClick={() => void handleClearSecret("webdav_password")}>
                        清除
                      </Button>
                    </div>
                  ) : (
                    <div className="sync-inline-controls">
                      <SettingsInput
                        type="password"
                        value={webdavPasswordInput}
                        onChange={(e) => setWebdavPasswordInput(e.target.value)}
                        placeholder={config.provider === "nutstore" ? "输入坚果云应用密码" : "输入密码"}
                        className="sync-input-medium"
                      />
                      <Button
                        variant="capsule"
                        size="small"
                        disabled={busy || !webdavPasswordInput.trim()}
                        onClick={() => void handleSaveSecret("webdav_password")}
                      >
                        保存
                      </Button>
                      {editingWebdavPassword && (
                        <Button
                          variant="text"
                          size="small"
                          onClick={() => {
                            setEditingWebdavPassword(false);
                            setWebdavPasswordInput("");
                          }}
                        >
                          取消
                        </Button>
                      )}
                    </div>
                  )}
                </SettingsRow>
              </>
            )}

            {isGitMode && (
              <>
                <SettingsRow label="本地仓库目录" description="Keyline 在此保存同步快照并自动提交历史。">
                  <div className="sync-inline-controls">
                    <SettingsInput
                      value={config.gitRepoDir ?? ""}
                      onChange={(e) => setConfig({ ...config, gitRepoDir: e.target.value })}
                      onBlur={(e) => void patchConfig({ gitRepoDir: e.target.value })}
                      placeholder="~/.keyline-sync-repo"
                      className="sync-input-wide"
                    />
                    <Button
                      variant="capsule"
                      size="small"
                      disabled={busy}
                      onClick={() => void handlePickFolder("gitRepoDir", "选择本地 Git 同步目录")}
                    >
                      选择…
                    </Button>
                  </div>
                </SettingsRow>
                <SettingsRow label="远端仓库地址" description="私有 GitHub / Gitee / GitLab 地址（留空仅本地提交）。">
                  <SettingsInput
                    value={config.gitRemoteUrl ?? ""}
                    onChange={(e) => setConfig({ ...config, gitRemoteUrl: e.target.value })}
                    onBlur={(e) => void patchConfig({ gitRemoteUrl: e.target.value })}
                    placeholder="git@github.com:you/keyline-sync.git"
                    className="sync-input-wide"
                  />
                </SettingsRow>
              </>
            )}

            <SettingsRow
              label="连接状态"
              description={testResult
                ? `${testResult.message}（${testResult.latencyMs}ms）`
                : "可先检查读写权限，或按需单独拉取与推送。"}
            >
              <div className="sync-inline-controls">
                {testResult && (
                  <span className={`sync-pill ${testResult.ok ? "is-green" : "is-danger"}`}>
                    {testResult.ok ? "连接正常" : "连接失败"}
                  </span>
                )}
                <Button variant="capsule" size="small" disabled={busy || testing} onClick={() => void handleTestConnection()}>
                  {testing ? "检查中…" : "测试连接"}
                </Button>
                <Button variant="text" size="small" disabled={busy} onClick={() => void handleRunSync("pull")}>
                  仅拉取
                </Button>
                <Button variant="text" size="small" disabled={busy} onClick={() => void handleRunSync("push")}>
                  仅推送
                </Button>
              </div>
            </SettingsRow>
          </SettingsGroup>

          {config.knownDevices && config.knownDevices.length > 0 && (
            <SettingsGroup title={`已连接设备（${config.knownDevices.length}）`}>
              {config.knownDevices.map((dev) => (
                <SettingsRow
                  key={dev.deviceId}
                  label={
                    <span className="sync-device-label">
                      <span>{dev.deviceName}</span>
                      {dev.isCurrentDevice && <span className="sync-pill is-accent">本机</span>}
                    </span>
                  }
                  description={`${formatPlatformLabel(dev.platform)} · 最近同步：${formatRelativeTime(dev.updatedAt)}`}
                />
              ))}
            </SettingsGroup>
          )}

          {remoteOwnedAutomations.length > 0 && (
            <SettingsGroup title="其他设备运行的自动化与连接器">
              {remoteOwnedAutomations.map((item) => (
                <SettingsRow
                  key={item.key}
                  label={`${formatExecutableKindLabel(item.kind)} · ${item.title}`}
                  description={`当前由「${item.ownerDeviceName}」执行，本机已自动暂停以防重复运行。`}
                >
                  <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleClaimOwner(item)}>
                    切换到本机
                  </Button>
                </SettingsRow>
              ))}
            </SettingsGroup>
          )}

          <SettingsGroup>
            <button
              type="button"
              className="sync-disclosure-trigger"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((v) => !v)}
            >
              <div className="sync-disclosure-copy">
                <span className="settings-row-label">高级同步选项</span>
                <span className="settings-row-description">{advancedSummary}</span>
              </div>
              <svg
                className={`sync-chevron${advancedOpen ? " is-open" : ""}`}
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

            {advancedOpen && (
              <>
                <SettingsRow label="本机设备名称" description="用于在设备列表与文档冲突副本中区分当前电脑。">
                  <SettingsInput
                    value={config.deviceName}
                    onChange={(e) => setConfig({ ...config, deviceName: e.target.value })}
                    onBlur={(e) => void patchConfig({ deviceName: e.target.value })}
                    placeholder="例如：公司的 MacBook Pro"
                    className="sync-input-medium"
                  />
                </SettingsRow>

                <SettingsRow label="自动同步" description="启动时自动拉取，本地变更后静默增量推送。">
                  <SettingsSwitch
                    checked={config.autoSyncEnabled}
                    onChange={(e) => void patchConfig({ autoSyncEnabled: e.target.checked })}
                  />
                </SettingsRow>

                {config.autoSyncEnabled && (
                  <SettingsRow label="拉取检查频率" description="定期检查其他电脑上传的新变更。">
                    <SettingsSelect
                      value={String(config.autoSyncIntervalMinutes)}
                      selectedLabel={activeIntervalLabel}
                      onChange={(e) => void patchConfig({ autoSyncIntervalMinutes: Number(e.target.value) })}
                    >
                      {INTERVAL_OPTIONS.map((opt) => (
                        <option key={opt.value} value={String(opt.value)}>{opt.label}</option>
                      ))}
                    </SettingsSelect>
                  </SettingsRow>
                )}

                <SettingsRow
                  label="同步对话、事项与文档"
                  description="同步全部文字对话与事项文档（不含大体积二进制附件），换电脑可无缝续聊。"
                >
                  <SettingsSwitch
                    checked={config.syncThreads}
                    onChange={(e) => void patchConfig({ syncThreads: e.target.checked })}
                  />
                </SettingsRow>

                <SettingsRow
                  label="保留本机项目路径"
                  description="同步项目信息时不覆盖当前电脑已绑定的本地代码目录。"
                >
                  <SettingsSwitch
                    checked={config.preserveLocalPaths}
                    onChange={(e) => void patchConfig({ preserveLocalPaths: e.target.checked })}
                  />
                </SettingsRow>

                <SettingsRow
                  label="自动化与连接器防双跑"
                  description="其他电脑已启用的定时任务和外部连接器同步到本机后默认暂停。"
                >
                  <SettingsSwitch
                    checked={config.preventAutomationDoubleRun}
                    onChange={(e) => void patchConfig({ preventAutomationDoubleRun: e.target.checked })}
                  />
                </SettingsRow>

                <SettingsRow
                  label="端到端加密同步私有密钥"
                  description="将连接器、MCP 与微工具密钥经 AES-256-GCM 加密后同步，云盘仅存密文。"
                >
                  <SettingsSwitch
                    checked={config.syncSecrets}
                    onChange={(e) => void patchConfig({ syncSecrets: e.target.checked })}
                  />
                </SettingsRow>

                {config.syncSecrets && (
                  <SettingsRow
                    label="端到端加密口令"
                    description={config.hasVaultPassphrase && !editingVaultPassphrase
                      ? "口令已存入本机钥匙串，其他设备输入相同口令即可解密。"
                      : "至少 6 个字符，所有设备需保持一致。"}
                  >
                    {config.hasVaultPassphrase && !editingVaultPassphrase ? (
                      <div className="sync-inline-controls">
                        <span className="sync-pill is-green">口令已就绪</span>
                        <Button variant="capsule" size="small" disabled={busy} onClick={() => setEditingVaultPassphrase(true)}>
                          更换
                        </Button>
                        <Button variant="text" size="small" disabled={busy} onClick={() => void handleClearSecret("vault_passphrase")}>
                          清除
                        </Button>
                      </div>
                    ) : (
                      <div className="sync-inline-controls">
                        <SettingsInput
                          type="password"
                          value={vaultPassphraseInput}
                          onChange={(e) => setVaultPassphraseInput(e.target.value)}
                          placeholder="输入至少 6 位口令"
                          className="sync-input-medium"
                        />
                        <Button
                          variant="capsule"
                          size="small"
                          disabled={busy || vaultPassphraseInput.trim().length < 6}
                          onClick={() => void handleSaveSecret("vault_passphrase")}
                        >
                          保存
                        </Button>
                        {editingVaultPassphrase && (
                          <Button
                            variant="text"
                            size="small"
                            onClick={() => {
                              setEditingVaultPassphrase(false);
                              setVaultPassphraseInput("");
                            }}
                          >
                            取消
                          </Button>
                        )}
                      </div>
                    )}
                  </SettingsRow>
                )}

                {isWebdavMode && (
                  <>
                    <SettingsRow label="远端同步目录名" description="将在 WebDAV 根目录下自动创建此文件夹。">
                      <SettingsInput
                        value={config.webdavRemotePath}
                        onChange={(e) => setConfig({ ...config, webdavRemotePath: e.target.value })}
                        onBlur={(e) => void patchConfig({ webdavRemotePath: e.target.value })}
                        placeholder="KeylineSync"
                        className="sync-input-medium"
                      />
                    </SettingsRow>
                    {config.provider === "nutstore" && (
                      <SettingsRow label="坚果云 WebDAV 地址" description="默认已指向官方接口，一般无需修改。">
                        <SettingsInput
                          type="url"
                          value={config.webdavUrl ?? "https://dav.jianguoyun.com/dav/"}
                          onChange={(e) => setConfig({ ...config, webdavUrl: e.target.value })}
                          onBlur={(e) => void patchConfig({ webdavUrl: e.target.value })}
                          className="sync-input-wide"
                        />
                      </SettingsRow>
                    )}
                  </>
                )}

                <SettingsRow label="停止云同步" description="仅关闭本机同步，不会删除本地数据或云盘已有文件。">
                  <Button variant="text" size="small" disabled={busy} onClick={() => void handleSelectProvider("none")}>
                    关闭同步
                  </Button>
                </SettingsRow>
              </>
            )}
          </SettingsGroup>
        </>
      )}

      {notice && <p className="settings-note" role="status">{notice}</p>}
      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}
    </div>
  );
}
