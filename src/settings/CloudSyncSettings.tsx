import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useEffect, useState } from "react";
import type { WorkspaceBackupSyncConfig } from "../../packages/agent/workspace-sync.ts";
import { Button } from "../../packages/ui/index.js";
import { useNotice } from "../shared/FloatingNotice";
import { openKeylineAccountAuthModal } from "../shared/AccountAuthModal";
import {
  formatCloudRegionLabel,
  formatCloudWsStatusLabel,
  type CloudStatusSnapshotView,
} from "../shared/cloud-presentation";
import { getIntlLocale, tr, useI18n } from "../shared/i18n";
import { SettingsGroup, SettingsInput, SettingsRow, SettingsSelect, SettingsSwitch } from "./controls";
import { getProviderTitle, type SyncProviderId, type SyncStatus } from "./sync-provider";

type ByoProviderId = Exclude<SyncProviderId, "none" | "keyline_cloud">;

interface SyncSetupDraft {
  provider: ByoProviderId;
  syncFolderPath: string;
  nutstoreTransport: "webdav" | "folder";
  selfHostedTransport: "webdav" | "folder" | "git";
  webdavUrl: string;
  webdavRemotePath: string;
  webdavUsername: string;
  webdavPassword: string;
  gitRepoDir: string;
  gitRemoteUrl: string;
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

interface SyncConflictFieldDiffView {
  field: string;
  label: string;
  localPreview: string;
  remotePreview: string;
}

interface SyncConflictItemView {
  id: string;
  entityType: "agent" | "project" | "memory" | "playbook" | "mcp_server" | "skill" | "micro_tool" | "wiki_file";
  entityId: string;
  logicalKey: string;
  entityName: string;
  sourceDeviceId: string;
  sourceDeviceName: string;
  detectedAt: number;
  diffs: SyncConflictFieldDiffView[];
  canKeepBoth: boolean;
  wikiConflictPath?: string;
}

function getConflictTypeLabel(entityType: SyncConflictItemView["entityType"]): string {
  switch (entityType) {
    case "agent": return tr("伙伴", "Partner");
    case "project": return tr("项目", "Project");
    case "memory": return tr("长期记忆", "Long-Term Memory");
    case "playbook": return tr("剧本", "Playbook");
    case "mcp_server": return tr("MCP 服务", "MCP Server");
    case "skill": return tr("技能", "Skill");
    case "micro_tool": return tr("小工具", "Micro-Tool");
    case "wiki_file": return tr("项目 Wiki", "Project Wiki");
    default: return entityType;
  }
}

function getByoProviders(): ReadonlyArray<{
  id: ByoProviderId;
  title: string;
  subtitle: string;
  tag?: string;
}> {
  return [
    {
      id: "icloud",
      title: "iCloud",
      subtitle: tr("Apple 设备间自动同步，零配置开启", "Automatic sync across Apple devices with zero setup"),
    },
    {
      id: "nutstore",
      title: tr("坚果云", "Nutstore"),
      subtitle: tr("Mac 与 Windows 通用，免装客户端直连", "Works on Mac & Windows, direct connect without desktop client"),
      tag: tr("国内推荐", "Recommended in CN"),
    },
    {
      id: "dropbox",
      title: "Dropbox",
      subtitle: tr("海外跨平台高速同步，稳定可靠", "Fast and reliable cross-platform sync"),
    },
    {
      id: "self_hosted",
      title: tr("自建云盘", "Self-Hosted"),
      subtitle: tr("NAS、Nextcloud、OneDrive 或私有 Git", "NAS, Nextcloud, OneDrive, or private Git"),
    },
  ];
}

function getIntervalOptions(): ReadonlyArray<{ value: number; label: string }> {
  return [
    { value: 1, label: tr("每 1 分钟", "Every 1 minute") },
    { value: 3, label: tr("每 3 分钟", "Every 3 minutes") },
    { value: 5, label: tr("每 5 分钟", "Every 5 minutes") },
    { value: 15, label: tr("每 15 分钟", "Every 15 minutes") },
    { value: 30, label: tr("每 30 分钟", "Every 30 minutes") },
  ];
}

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
  return platform || tr("桌面端", "Desktop");
}

function formatRelativeTime(ts?: number): string {
  if (!ts) return tr("尚未同步", "Not synced yet");
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return tr("刚刚", "Just now");
  if (diffSec < 3600) return tr("{n} 分钟前", "{n}m ago", { n: Math.floor(diffSec / 60) });
  if (diffSec < 86_400) return tr("{n} 小时前", "{n}h ago", { n: Math.floor(diffSec / 3600) });
  return new Date(ts).toLocaleString(getIntlLocale());
}

function formatExecutableKindLabel(kind: SyncExecutionOwnershipView["kind"]): string {
  switch (kind) {
    case "schedule": return tr("定时任务", "Scheduled Task");
    case "watcher": return tr("文件夹监听", "Folder Watcher");
    case "github_watcher": return tr("仓库监听", "Repository Watcher");
    case "connector_endpoint": return tr("外部连接器", "External Connector");
  }
}

function buildDraftForProvider(
  provider: ByoProviderId,
  config: WorkspaceBackupSyncConfig,
  env: SyncEnvironmentDetection | null,
): SyncSetupDraft {
  const det = env?.providers[provider];
  const reuseFolder = config.provider === provider && Boolean(config.syncFolderPath);
  const folder = reuseFolder
    ? (config.syncFolderPath ?? "")
    : (det?.suggestedFolderPath ?? (provider === "self_hosted" ? (config.syncFolderPath ?? "") : ""));

  const nutstoreTransport = config.nutstoreTransport || "webdav";
  const selfHostedTransport = config.selfHostedTransport || "webdav";

  let webdavUrl = "";
  if (provider === "nutstore") {
    webdavUrl = (config.provider === "nutstore" && config.webdavUrl)
      ? config.webdavUrl
      : (det?.suggestedWebdavUrl || "https://dav.jianguoyun.com/dav/");
  } else if (provider === "self_hosted") {
    webdavUrl = (config.webdavUrl && !config.webdavUrl.includes("jianguoyun.com")) ? config.webdavUrl : "";
  }

  return {
    provider,
    syncFolderPath: folder,
    nutstoreTransport,
    selfHostedTransport,
    webdavUrl,
    webdavRemotePath: config.webdavRemotePath || "KeylineSync",
    webdavUsername: config.provider === provider ? (config.webdavUsername ?? "") : "",
    webdavPassword: "",
    gitRepoDir: config.gitRepoDir ?? "",
    gitRemoteUrl: config.gitRemoteUrl ?? "",
  };
}

function draftToConfigPatch(draft: SyncSetupDraft): Partial<WorkspaceBackupSyncConfig> {
  return {
    provider: draft.provider,
    syncFolderPath: draft.syncFolderPath.trim() || undefined,
    nutstoreTransport: draft.nutstoreTransport,
    selfHostedTransport: draft.selfHostedTransport,
    webdavUrl: draft.webdavUrl.trim() || undefined,
    webdavRemotePath: draft.webdavRemotePath.trim() || "KeylineSync",
    webdavUsername: draft.webdavUsername.trim() || undefined,
    gitRepoDir: draft.gitRepoDir.trim() || undefined,
    gitRemoteUrl: draft.gitRemoteUrl.trim() || undefined,
  };
}

export function CloudSyncPreferences({
  onOpenAccount,
  onOpenServices,
  workspaceRpc,
  remoteName,
  onStatusChange,
}: {
  onOpenAccount?: () => void;
  onOpenServices?: () => void;
  workspaceRpc: <T>(method: string, args?: Record<string, unknown>) => Promise<T>;
  remoteName?: string;
  onStatusChange: (status: SyncStatus) => void;
}) {
  const { tr } = useI18n();
  const [config, setConfig] = useState<WorkspaceBackupSyncConfig | null>(null);
  const [env, setEnv] = useState<SyncEnvironmentDetection | null>(null);
  const [ownerships, setOwnerships] = useState<SyncExecutionOwnershipView[]>([]);
  const [syncConflicts, setSyncConflicts] = useState<SyncConflictItemView[]>([]);
  const [resolvingConflictId, setResolvingConflictId] = useState<string | null>(null);
  const [cloudStatus, setCloudStatus] = useState<CloudStatusSnapshotView | null>(null);

  // Explicit Draft vs Active state: clicking a tile only previews/configures a draft;
  // sync is NEVER turned on or switched until the user explicitly clicks "开启同步 / 切换".
  const [draft, setDraft] = useState<SyncSetupDraft | null>(null);
  const [switching, setSwitching] = useState(false);
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [showKeylineCloudPanel, setShowKeylineCloudPanel] = useState(false);

  const [busy, setBusy] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<SyncConnectionTestResult | null>(null);
  const showNotice = useNotice();
  const [error, setError] = useState("");

  const [webdavPasswordInput, setWebdavPasswordInput] = useState("");
  const [editingWebdavPassword, setEditingWebdavPassword] = useState(false);
  const [vaultPassphraseInput, setVaultPassphraseInput] = useState("");
  const [editingVaultPassphrase, setEditingVaultPassphrase] = useState(false);

  const load = useCallback(async () => {
    try {
      const [cfg, detected, owners, conflicts, cloud] = await Promise.all([
        workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_config_get"),
        workspaceRpc<SyncEnvironmentDetection>("workspace_sync_detect_providers").catch(() => null),
        workspaceRpc<SyncExecutionOwnershipView[]>("workspace_sync_ownership_list").catch(() => []),
        workspaceRpc<SyncConflictItemView[]>("workspace_sync_conflicts_list").catch(() => []),
        workspaceRpc<CloudStatusSnapshotView>("cloud_status_get", { refreshMeta: true, refreshDevices: true }).catch(() => null),
      ]);
      if (!cfg?.provider) {
        setError(tr("未能读取这台电脑的同步设置。", "Could not read this computer’s sync settings."));
        return;
      }
      setConfig(cfg);
      if (detected) setEnv(detected);
      setOwnerships(Array.isArray(owners) ? owners : []);
      setSyncConflicts(Array.isArray(conflicts) ? conflicts : []);
      if (cloud) {
        setCloudStatus(cloud);
      }
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("读取云同步配置失败。", "Failed to load Cloud Sync settings."));
    }
  }, [tr, workspaceRpc]);

  useEffect(() => {
    if (config) {
      const { provider, autoSyncEnabled, lastSyncStatus } = config;
      onStatusChange({ provider, autoSyncEnabled, lastSyncStatus });
    }
  }, [config, onStatusChange]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let mounted = true;
    let dispose: UnlistenFn | undefined;
    void listen<CloudStatusSnapshotView>("cloud-state-update", ({ payload }) => {
      if (!mounted || !payload) return;
      setCloudStatus(payload);
    }).then((unlisten) => {
      if (mounted) dispose = unlisten;
      else unlisten();
    }).catch(() => {});
    return () => {
      mounted = false;
      dispose?.();
    };
  }, []);

  const patchConfig = async (patch: Partial<WorkspaceBackupSyncConfig>) => {
    setError("");
    try {
      const next = await workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_config_update", { config: patch });
      setConfig(next);
      setTestResult(null);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("保存同步设置失败。", "Failed to save sync settings."));
    }
  };

  const handleOpenUnifiedAccountAuth = () => {
    openKeylineAccountAuthModal({
      contextHint: tr("开通个人云服务后，可选择是否在自己的电脑间双向同步资料。", "Activate personal cloud to set up two-way sync between your computers."),
      onSuccess: (next) => {
        setCloudStatus(next);
        setShowKeylineCloudPanel(true);
        showNotice(tr("已登录 {email}。确认后才会开启同步。", "Signed in as {email}. Sync starts only after confirmation.", {
          email: next.user?.email ?? "",
        }));
        void load();
      },
    });
  };

  const handleSelectTile = (providerId: Exclude<SyncProviderId, "none">) => {
    if (!config) return;
    if (providerId === "keyline_cloud") {
      setError("");
      showNotice("");
      setDraft(null);
      setTestResult(null);
      setShowKeylineCloudPanel(true);
      if (!cloudStatus?.signedIn) {
        handleOpenUnifiedAccountAuth();
      }
      return;
    }
    if (draft?.provider === providerId) return;
    setError("");
    showNotice("");
    setTestResult(null);
    setShowKeylineCloudPanel(false);
    setDraft(buildDraftForProvider(providerId, config, env));
  };

  const handleActivateKeylineCloudSync = async () => {
    if (!cloudStatus?.signedIn || cloudStatus.personalCloudEnabled === false || enabling || busy) return;
    setEnabling(true);
    setError("");
    showNotice("");
    setTestResult(null);
    try {
      const check = await workspaceRpc<SyncConnectionTestResult>("workspace_sync_test_connection", {
        config: { ...(config ?? {}), provider: "keyline_cloud", cloudServerUrl: cloudStatus.serverUrl },
      });
      setTestResult(check);
      if (!check.ok) {
        setError(tr("Keyline 官方云连接校验未通过：{message}", "Keyline Cloud connection check failed: {message}", {
          message: check.message,
        }));
        return;
      }
      const activated = await workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_config_update", {
        config: { provider: "keyline_cloud", cloudServerUrl: cloudStatus.serverUrl },
      });
      setConfig(activated);
      setDraft(null);
      setSwitching(false);
      setShowKeylineCloudPanel(false);
      setConfirmDisable(false);
      const syncRes = await workspaceRpc<{ ok: boolean; message: string }>("workspace_sync_run", { action: "both" });
      await load();
      showNotice(syncRes.ok
        ? tr("已开启 Keyline 官方云同步：{message}", "Keyline Cloud Sync enabled: {message}", { message: syncRes.message })
        : tr("已开启 Keyline 官方云同步，首次同步提示：{message}", "Keyline Cloud Sync enabled. Initial sync note: {message}", { message: syncRes.message }),
        { tone: syncRes.ok ? "success" : "warn" });
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("开启 Keyline 官方云同步失败。", "Failed to enable Keyline Cloud Sync."));
    } finally {
      setEnabling(false);
    }
  };

  const handlePickFolderForDraft = async (field: "syncFolderPath" | "gitRepoDir", title: string) => {
    try {
      const picked = await invoke<string | null>("agent_sync_pick_folder", { title });
      if (picked) {
        setDraft((cur) => (cur ? { ...cur, [field]: picked } : cur));
        setTestResult(null);
      }
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("打开文件夹选择器失败。", "Failed to open folder picker."));
    }
  };

  const handlePickFolderForActive = async (field: "syncFolderPath" | "gitRepoDir", title: string) => {
    try {
      const picked = await invoke<string | null>("agent_sync_pick_folder", { title });
      if (picked) {
        await patchConfig({ [field]: picked });
      }
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("打开文件夹选择器失败。", "Failed to open folder picker."));
    }
  };

  const handleTestDraftConnection = async () => {
    if (!config || !draft || testing) return;
    setTesting(true);
    setError("");
    setTestResult(null);
    try {
      const merged = { ...config, ...draftToConfigPatch(draft) };
      const inlinePassword = draft.webdavPassword.trim()
        ? draft.webdavPassword.trim()
        : draft.provider !== config.provider
          ? ""
          : undefined;
      const res = await workspaceRpc<SyncConnectionTestResult>("workspace_sync_test_connection", {
        config: merged,
        ...(inlinePassword !== undefined ? { webdavPassword: inlinePassword } : {}),
      });
      setTestResult(res);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("连接检查失败。", "Connection test failed."));
    } finally {
      setTesting(false);
    }
  };

  const handleEnableOrSwitchFromDraft = async () => {
    if (!config || !draft || enabling || busy) return;
    const draftUsesWebdav =
      (draft.provider === "nutstore" && draft.nutstoreTransport === "webdav")
      || (draft.provider === "self_hosted" && draft.selfHostedTransport === "webdav");
    const draftUsesFolder =
      draft.provider === "icloud"
      || draft.provider === "dropbox"
      || (draft.provider === "nutstore" && draft.nutstoreTransport === "folder")
      || (draft.provider === "self_hosted" && draft.selfHostedTransport === "folder");
    const draftUsesGit = draft.provider === "self_hosted" && draft.selfHostedTransport === "git";

    if (draftUsesFolder && !draft.syncFolderPath.trim()) {
      setError(tr("请先选择或填写同步文件夹路径。", "Please select or enter a sync folder path."));
      return;
    }
    if (draftUsesWebdav) {
      if (remoteName && (draft.provider === "nutstore" || config.hasWebdavPassword)) {
        setError(tr("请在「{name}」的桌面端确认同步凭据。", "Confirm sync credentials on “{name}” in Keyline Desktop.", { name: remoteName }));
        return;
      }
      if (!draft.webdavUrl.trim()) {
        setError(tr("请填写 WebDAV 服务器地址。", "Please enter a WebDAV server URL."));
        return;
      }
      if (draft.provider === "nutstore" && !draft.webdavUsername.trim()) {
        setError(tr("请填写坚果云注册邮箱。", "Please enter your Nutstore account email."));
        return;
      }
      if (draft.provider === "nutstore" && !draft.webdavPassword.trim() && !(config.provider === "nutstore" && config.hasWebdavPassword)) {
        setError(tr("请填写坚果云应用专用密码。", "Please enter your Nutstore app password."));
        return;
      }
    }
    if (draftUsesGit && !draft.gitRepoDir.trim()) {
      setError(tr("请先选择或填写本地 Git 仓库目录。", "Please select or enter a local Git repository folder."));
      return;
    }

    setEnabling(true);
    setError("");
    showNotice("");
    setTestResult(null);
    try {
      // 1. Verify connection BEFORE committing active provider
      const merged = { ...config, ...draftToConfigPatch(draft) };
      const inlinePassword = draft.webdavPassword.trim()
        ? draft.webdavPassword.trim()
        : draft.provider !== config.provider
          ? ""
          : undefined;
      const check = await workspaceRpc<SyncConnectionTestResult>("workspace_sync_test_connection", {
        config: merged,
        ...(inlinePassword !== undefined ? { webdavPassword: inlinePassword } : {}),
      });
      setTestResult(check);
      if (!check.ok) {
        setError(tr("连接校验未通过，尚未开启同步：{message}", "Connection test failed; sync was not enabled: {message}", {
          message: check.message,
        }));
        return;
      }

      // 2. Update OS Keychain WebDAV password if provided (or clear stale password when switching to passwordless WebDAV)
      if (draftUsesWebdav) {
        if (draft.webdavPassword.trim()) {
          await workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_secret_set", {
            kind: "webdav_password",
            value: draft.webdavPassword.trim(),
          });
        } else if (draft.provider !== config.provider && config.hasWebdavPassword) {
          await workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_secret_clear", {
            kind: "webdav_password",
          });
        }
      }

      // 3. Officially activate provider
      const activated = await workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_config_update", {
        config: draftToConfigPatch(draft),
      });
      setConfig(activated);
      setDraft(null);
      setSwitching(false);
      setConfirmDisable(false);
      setTestResult(null);

      // 4. Perform initial bidirectional sync cleanly
      const syncRes = await workspaceRpc<{ ok: boolean; message: string }>("workspace_sync_run", { action: "both" });
      await load();
      const providerTitle = getProviderTitle(draft.provider);
      if (syncRes.ok) {
        showNotice(tr("已开启 {provider} 云同步：{message}", "{provider} Cloud Sync enabled: {message}", {
          provider: providerTitle,
          message: syncRes.message,
        }));
      } else {
        showNotice(tr("已开启 {provider} 云同步，首次同步提示：{message}", "{provider} Cloud Sync enabled. Initial sync note: {message}", {
          provider: providerTitle,
          message: syncRes.message,
        }), { tone: "warn" });
      }
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("开启云同步失败。", "Failed to enable Cloud Sync."));
    } finally {
      setEnabling(false);
    }
  };

  const handleDisableSync = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    showNotice("");
    try {
      const next = await workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_config_update", {
        config: { provider: "none" },
      });
      setConfig(next);
      setDraft(null);
      setSwitching(false);
      setConfirmDisable(false);
      setTestResult(null);
      showNotice(tr("已关闭云同步（本机数据与云盘已有文件均完整保留）。", "Cloud Sync turned off (both local data and existing cloud files are preserved)."));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("关闭云同步失败。", "Failed to turn off Cloud Sync."));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSecret = async (kind: "webdav_password" | "vault_passphrase") => {
    const raw = kind === "webdav_password" ? webdavPasswordInput : vaultPassphraseInput;
    if (!raw.trim()) {
      setError(kind === "webdav_password"
        ? tr("请输入密码或应用专用密码。", "Please enter a password or app password.")
        : tr("请输入加密同步口令。", "Please enter an encryption passphrase."));
      return;
    }
    if (kind === "vault_passphrase" && raw.trim().length < 6) {
      setError(tr("加密同步口令至少需要 6 个字符。", "Encryption passphrase must be at least 6 characters."));
      return;
    }
    setBusy(true);
    setError("");
    showNotice("");
    try {
      const next = await workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_secret_set", { kind, value: raw.trim() });
      setConfig(next);
      if (kind === "webdav_password") {
        setWebdavPasswordInput("");
        setEditingWebdavPassword(false);
        showNotice(tr("密码已安全存入系统钥匙串。", "Password securely saved to the system keychain."));
      } else {
        setVaultPassphraseInput("");
        setEditingVaultPassphrase(false);
        showNotice(tr("加密口令已安全存入系统钥匙串。", "Encryption passphrase securely saved to the system keychain."));
      }
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("保存凭据到钥匙串失败。", "Failed to save credential to keychain."));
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
      showNotice(kind === "webdav_password"
        ? tr("已从钥匙串清除密码。", "Password removed from keychain.")
        : tr("已从钥匙串清除加密口令。", "Encryption passphrase removed from keychain."));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("清除凭据失败。", "Failed to remove credential."));
    } finally {
      setBusy(false);
    }
  };

  const handleTestActiveConnection = async () => {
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
      setError(typeof failure === "string" ? failure : tr("连接检查失败。", "Connection test failed."));
    } finally {
      setTesting(false);
    }
  };

  const handleRunSync = async (action: "push" | "pull" | "both") => {
    if (busy) return;
    setBusy(true);
    setError("");
    showNotice("");
    try {
      const res = await workspaceRpc<{ ok: boolean; message: string }>("workspace_sync_run", { action });
      await load();
      if (res.ok) showNotice(res.message);
      else setError(res.message);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("同步失败。", "Sync failed."));
    } finally {
      setBusy(false);
    }
  };

  const handleClaimOwner = async (item: SyncExecutionOwnershipView) => {
    if (busy) return;
    setBusy(true);
    setError("");
    showNotice("");
    try {
      const res = await workspaceRpc<{ ownerships: SyncExecutionOwnershipView[] }>("workspace_sync_claim_owner", {
        kind: item.kind,
        entityId: item.entityId,
        enableLocally: true,
      });
      setOwnerships(res.ownerships ?? []);
      showNotice(tr("已将「{title}」切换为本机执行，下次同步后其他电脑将自动暂停。", "Switched \"{title}\" to run on this device. Other devices will pause it after the next sync.", {
        title: item.title,
      }));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("切换执行设备失败。", "Failed to switch execution device."));
    } finally {
      setBusy(false);
    }
  };

  const handleResolveSyncConflict = async (
    conflict: SyncConflictItemView,
    strategy: "keep_local" | "use_remote" | "keep_both",
  ) => {
    if (resolvingConflictId) return;
    setResolvingConflictId(conflict.id);
    setError("");
    showNotice("");
    try {
      const res = await workspaceRpc<{
        resolved: boolean;
        remainingConflicts: SyncConflictItemView[];
        message: string;
      }>("workspace_sync_conflict_resolve", {
        conflictId: conflict.id,
        strategy,
      });
      setSyncConflicts(Array.isArray(res?.remainingConflicts) ? res.remainingConflicts : []);
      showNotice(res?.message || tr("已解决「{name}」的同步冲突。", "Resolved sync conflict for \"{name}\".", {
        name: conflict.entityName,
      }));
      await load();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("处理同步冲突失败。", "Failed to resolve sync conflict."));
    } finally {
      setResolvingConflictId(null);
    }
  };

  if (!config) {
    if (error) return (
      <p className="settings-error keyline-error-text" role="alert">
        {error}
        <Button variant="text" size="small" onClick={() => { setError(""); void load(); }}>{tr("重试", "Retry")}</Button>
      </p>
    );
    return <p className="settings-note" role="status">{tr("正在读取云同步配置…", "Loading Cloud Sync settings…")}</p>;
  }

  const isActive = config.provider !== "none";
  const showPicker = !isActive || switching;
  const intervalOptions = getIntervalOptions();
  const byoProviders = getByoProviders();
  const activeIntervalLabel = intervalOptions.find((o) => o.value === config.autoSyncIntervalMinutes)?.label
    ?? tr("每 {minutes} 分钟", "Every {minutes} min", { minutes: config.autoSyncIntervalMinutes });

  const advancedSummary = [
    config.autoSyncEnabled
      ? tr("{interval}自动同步", "Auto-sync {intervalLower}", {
        interval: activeIntervalLabel,
        intervalLower: activeIntervalLabel.toLowerCase(),
      })
      : tr("手动同步", "Manual sync"),
    config.syncThreads ? tr("含对话与事项", "Includes chats & Matters") : tr("仅配置与资产", "Config & assets only"),
    config.preserveLocalPaths ? tr("保留本机路径", "Preserve local paths") : "",
    config.preventAutomationDoubleRun ? tr("防双跑", "Prevent duplicate runs") : "",
    config.syncSecrets ? tr("密钥已加密同步", "Encrypted secrets") : "",
  ].filter(Boolean).join(" · ");

  const remoteOwnedAutomations = config.preventAutomationDoubleRun
    ? ownerships.filter((o) => !o.isOwnedByCurrentDevice)
    : [];

  const activeIsKeylineCloud = config.provider === "keyline_cloud";

  const activeIsFolder =
    config.provider === "icloud"
    || config.provider === "dropbox"
    || (config.provider === "nutstore" && config.nutstoreTransport === "folder")
    || (config.provider === "self_hosted" && config.selfHostedTransport === "folder");

  const activeIsWebdav =
    (config.provider === "nutstore" && config.nutstoreTransport === "webdav")
    || (config.provider === "self_hosted" && config.selfHostedTransport === "webdav");

  const activeIsGit = config.provider === "self_hosted" && config.selfHostedTransport === "git";

  const draftIsFolder = Boolean(
    draft && (
      draft.provider === "icloud"
      || draft.provider === "dropbox"
      || (draft.provider === "nutstore" && draft.nutstoreTransport === "folder")
      || (draft.provider === "self_hosted" && draft.selfHostedTransport === "folder")
    ),
  );
  const draftIsWebdav = Boolean(
    draft && (
      (draft.provider === "nutstore" && draft.nutstoreTransport === "webdav")
      || (draft.provider === "self_hosted" && draft.selfHostedTransport === "webdav")
    ),
  );
  const draftIsGit = Boolean(draft && draft.provider === "self_hosted" && draft.selfHostedTransport === "git");
  const cloudSignedIn = Boolean(cloudStatus?.signedIn && cloudStatus.user);
  const cloudInactive = cloudSignedIn && cloudStatus?.personalCloudEnabled === false;
  const cloudPaused = activeIsKeylineCloud && cloudInactive;
  const cloudPrompt = (
    <div className="sync-confirm-bar">
      <span>{tr("Keyline 官方云同步需开通个人云服务。本机备份和其他云盘仍可使用。", "Keyline Cloud sync requires personal cloud. Local backups and other providers remain available.")}</span>
      {onOpenServices && <Button variant="filled" size="small" onClick={onOpenServices}>{tr("查看权益", "View benefits")}</Button>}
    </div>
  );
  const desktopOnly = remoteName && tr("请在「{name}」的桌面端操作。", "Use Keyline Desktop on “{name}” for this step.", { name: remoteName });

  return (
    <div className="settings-page sync-page">
      {remoteName && (
        <p className="settings-note" role="status">
          {tr("更改将应用到「{name}」。选择文件夹、设置密码或同步密钥，请在该电脑的桌面端操作。", "Changes apply to “{name}”. Choose folders, manage passwords and configure secret sync on that computer.", {name: remoteName})}
        </p>
      )}
      {isActive && (
        <SettingsGroup>
          <div className="sync-hero">
            <div className="sync-hero-main">
              <div className={`sync-glyph-well is-${config.provider}`}>
                <ProviderGlyph id={config.provider as Exclude<SyncProviderId, "none">} size={20} />
              </div>
              <div className="sync-hero-copy">
                <div className="sync-hero-title-row">
                  <span className="sync-hero-title">{getProviderTitle(config.provider)}</span>
                  <span
                    className={`sync-dot-pill ${
                      cloudPaused ? "is-idle" : config.lastSyncStatus === "error"
                        ? "is-error"
                        : "is-ok"
                    }`}
                  >
                    <span className="sync-dot" aria-hidden="true" />
                    {cloudPaused ? tr("同步已暂停", "Sync paused") : config.lastSyncStatus === "error"
                      ? tr("同步异常", "Sync Error")
                      : config.lastSyncAt
                        ? tr("已开启 · {time}同步", "On · Synced {time}", { time: formatRelativeTime(config.lastSyncAt) })
                        : tr("已开启", "On")}
                  </span>
                  {activeIsKeylineCloud && !cloudPaused && cloudStatus && (
                    <span className={`sync-dot-pill ${cloudStatus.wsStatus === "connected" ? "is-ok" : "is-idle"}`}>
                      <span className="sync-dot" aria-hidden="true" />
                      {formatCloudWsStatusLabel(cloudStatus.wsStatus)}
                    </span>
                  )}
                  {syncConflicts.length > 0 && (
                    <span className="sync-pill is-warm">
                      {tr(
                        "{count} 项双端冲突待确认",
                        syncConflicts.length === 1 ? "1 sync conflict to resolve" : "{count} sync conflicts to resolve",
                        { count: syncConflicts.length },
                      )}
                    </span>
                  )}
                </div>
                <div className="sync-hero-sub">
                  {!cloudPaused && config.lastSyncMessage
                    ? config.lastSyncMessage
                    : activeIsKeylineCloud && cloudStatus?.user
                      ? tr("{email} · {region} · 「{device}」", "{email} · {region} · {device}", {
                        email: cloudStatus.user.email,
                        region: formatCloudRegionLabel(cloudStatus.user.region),
                        device: remoteName || config.deviceName,
                      })
                      : tr("「{device}」· {summary}", "{device} · {summary}", {
                        device: remoteName || config.deviceName,
                        summary: advancedSummary,
                      })}
                </div>
              </div>
            </div>
            <div className="sync-hero-actions">
              <Button variant="filled" size="small" disabled={cloudPaused || busy || enabling} onClick={() => void handleRunSync("both")}>
                {busy ? tr("同步中…", "Syncing…") : tr("立即同步", "Sync Now")}
              </Button>
              <Button
                variant="capsule"
                size="small"
                disabled={busy || enabling}
                onClick={() => {
                  setSwitching((v) => !v);
                  setDraft(null);
                  setConfirmDisable(false);
                  setTestResult(null);
                  setError("");
                }}
              >
                {switching ? tr("取消更换", "Cancel Switch") : tr("更换云盘", "Change Provider")}
              </Button>
              <Button
                variant="text"
                size="small"
                disabled={busy || enabling}
                onClick={() => setConfirmDisable((v) => !v)}
              >
                {tr("关闭", "Turn Off")}
              </Button>
            </div>
          </div>

          {cloudPaused && cloudPrompt}
          {activeIsKeylineCloud && !cloudSignedIn && (
            <div className="sync-confirm-bar">
              <span>{tr("当前未登录统一的 Keyline 账号，官方云同步已暂停。", "Not signed in to your Keyline account. Keyline Cloud Sync is paused.")}</span>
              <div className="sync-inline-controls">
                <Button variant="filled" size="small" onClick={handleOpenUnifiedAccountAuth}>
                  {tr("登录 Keyline 账号", "Sign In to Keyline")}
                </Button>
              </div>
            </div>
          )}

          {confirmDisable && (
            <div className="sync-confirm-bar">
              <span>{tr("确认关闭双向同步？这台电脑将停止同步，已有数据和云盘文件会保留。", "Turn off two-way sync on this computer? Existing data and cloud files will be kept.")}</span>
              <div className="sync-inline-controls">
                <Button variant="text" size="small" disabled={busy} onClick={() => setConfirmDisable(false)}>
                  {tr("取消", "Cancel")}
                </Button>
                <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleDisableSync()}>
                  {tr("确认关闭", "Turn Off")}
                </Button>
              </div>
            </div>
          )}
        </SettingsGroup>
      )}

      {syncConflicts.length > 0 && (
        <SettingsGroup
          title={tr("双端同步冲突待确认（{count}）", "Sync Conflicts to Resolve ({count})", { count: syncConflicts.length })}
          actions={
            <span className="sync-pill is-warm">{tr("已保护本机，未自动覆盖", "Local data protected · not overwritten")}</span>
          }
        >
          <div className="sync-conflict-list">
            <div className="sync-conflict-hint">
              {tr(
                "以下条目在两端设备均发生过修改（或首次汇合时存在差异）。其他未冲突的对话、事项与配置仍照常同步；请逐项选择保留方式，解决后其他设备将在下次同步时自动对齐。",
                "The items below were edited on multiple devices (or differed on initial merge). Non-conflicting chats, Matters, and settings continue syncing normally. Choose which version to keep; other devices will align on the next sync.",
              )}
            </div>
            {syncConflicts.map((item) => {
              const isResolving = resolvingConflictId === item.id;
              return (
                <div key={item.id} className="sync-conflict-card">
                  <div className="sync-conflict-head">
                    <div className="sync-conflict-title-wrap">
                      <span className="sync-pill is-accent">{getConflictTypeLabel(item.entityType)}</span>
                      <span className="sync-conflict-name">{item.entityName}</span>
                      <span className="sync-conflict-meta">
                        {tr("来自「{device}」· {time}", "From {device} · {time}", {
                          device: item.sourceDeviceName,
                          time: formatRelativeTime(item.detectedAt),
                        })}
                      </span>
                    </div>
                    <div className="sync-inline-controls">
                      <Button
                        variant="capsule"
                        size="small"
                        disabled={Boolean(resolvingConflictId)}
                        onClick={() => void handleResolveSyncConflict(item, "keep_local")}
                      >
                        {isResolving ? tr("处理中…", "Resolving…") : tr("保留本机", "Keep Local")}
                      </Button>
                      <Button
                        variant="filled"
                        size="small"
                        disabled={Boolean(resolvingConflictId)}
                        onClick={() => void handleResolveSyncConflict(item, "use_remote")}
                      >
                        {tr("采用远端", "Use Remote")}
                      </Button>
                      {item.canKeepBoth && (
                        <Button
                          variant="text"
                          size="small"
                          disabled={Boolean(resolvingConflictId)}
                          onClick={() => void handleResolveSyncConflict(item, "keep_both")}
                        >
                          {tr("两边都保留", "Keep Both")}
                        </Button>
                      )}
                    </div>
                  </div>
                  {item.diffs.length > 0 && (
                    <div className="sync-conflict-diffs">
                      {item.diffs.map((d) => (
                        <div key={d.field} className="sync-conflict-diff-row">
                          <div className="sync-conflict-diff-field">{d.label}</div>
                          <div className="sync-conflict-diff-cols">
                            <div className="sync-conflict-diff-box is-local">
                              <span className="sync-conflict-diff-tag">{tr("本机版本", "Local Version")}</span>
                              <div className="sync-conflict-diff-val">{d.localPreview}</div>
                            </div>
                            <div className="sync-conflict-diff-box is-remote">
                              <span className="sync-conflict-diff-tag">{item.sourceDeviceName}</span>
                              <div className="sync-conflict-diff-val">{d.remotePreview}</div>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </SettingsGroup>
      )}

      {showPicker && (
        <SettingsGroup
          title={isActive ? tr("更换同步云盘（单选）", "Change Sync Provider") : tr("选择同步云盘（单选）", "Choose Sync Provider")}
          actions={isActive ? (
            <span className="sync-dot-pill is-idle">
              {tr("当前仍使用 {provider}，点击下方「切换」前不会中断同步", "Still syncing with {provider} until you confirm the switch below", {
                provider: getProviderTitle(config.provider),
              })}
            </span>
          ) : (
            <span className="sync-dot-pill is-idle">
              <span className="sync-dot" aria-hidden="true" />
              {tr("未开启", "Off")}
            </span>
          )}
        >
          <div className="sync-picker-body">
            <button
              type="button"
              className={`sync-featured-card${showKeylineCloudPanel || activeIsKeylineCloud ? " is-expanded" : ""}`}
              onClick={() => handleSelectTile("keyline_cloud")}
            >
              <div className="sync-glyph-well is-keyline_cloud">
                <ProviderGlyph id="keyline_cloud" size={19} />
              </div>
              <div className="sync-featured-copy">
                <div className="sync-provider-card-head">
                  <span className="sync-provider-card-title">{tr("Keyline 官方云", "Keyline Cloud")}</span>
                  <span className="sync-provider-card-head-right">
                    {cloudInactive ? (
                      <span className="sync-pill">{tr("未开通", "Inactive")}</span>
                    ) : activeIsKeylineCloud ? (
                      <span className="sync-pill is-accent">{tr("当前使用", "Active")}</span>
                    ) : cloudSignedIn ? (
                      <span className="sync-pill is-green">
                        {cloudStatus?.wsStatus === "connected" ? tr("已登录 · 实时在线", "Signed in · Live") : tr("已登录", "Signed in")}
                      </span>
                    ) : (
                      <span className="sync-pill is-accent">{tr("需要登录", "Sign-in required")}</span>
                    )}
                  </span>
                </div>
                <span className="sync-provider-card-desc">
                  {!cloudInactive && cloudSignedIn && cloudStatus?.user
                    ? tr("将资料同步到 {email}（{region}），确认后开始合并数据。", "Sync data with {email} ({region}). Merging starts after confirmation.", {
                      email: cloudStatus.user.email,
                      region: formatCloudRegionLabel(cloudStatus.user.region),
                    })
                    : tr("开通个人云服务后，可选择在自己的电脑间同步资料。", "Activate personal cloud to sync data across your computers.")}
                </span>
              </div>
            </button>

            {showKeylineCloudPanel && !cloudSignedIn && (
              <div className="sync-confirm-bar">
                <span>{tr("请先登录 Keyline。官方云同步需开通个人云服务。", "Sign in to Keyline. Cloud sync requires personal cloud.")}</span>
                <div className="sync-inline-controls">
                  <Button variant="filled" size="small" onClick={handleOpenUnifiedAccountAuth}>
                    {tr("登录 Keyline 账号", "Sign In to Keyline")}
                  </Button>
                </div>
              </div>
            )}

            {showKeylineCloudPanel && cloudInactive && !activeIsKeylineCloud && cloudPrompt}
            {showKeylineCloudPanel && cloudSignedIn && !cloudInactive && !activeIsKeylineCloud && (
              <div className="sync-confirm-bar">
                <span>
                  {isActive
                    ? tr("切换后将停止使用原云盘，并与 {email} 的云端资料双向合并。", "Switching will stop using the current provider and merge data in both directions with {email}.", {
                      email: cloudStatus?.user?.email ?? "",
                    })
                    : tr("开启后会将这台电脑与 {email} 的云端资料双向合并。建议先导出备份。", "Enabling sync will merge data in both directions with {email}. Consider exporting a backup first.", {
                      email: cloudStatus?.user?.email ?? "",
                    })}
                </span>
                <div className="sync-inline-controls">
                  {onOpenAccount && (
                    <Button variant="text" size="small" onClick={onOpenAccount}>
                      {tr("账号与设备", "Account & Devices")}
                    </Button>
                  )}
                  <Button variant="filled" size="small" disabled={enabling || busy} onClick={() => void handleActivateKeylineCloudSync()}>
                    {enabling
                      ? tr("正在开启…", "Enabling…")
                      : isActive
                        ? tr("切换到 Keyline 官方云", "Switch to Keyline Cloud")
                        : tr("开启 Keyline 官方云同步", "Enable Keyline Cloud Sync")}
                  </Button>
                </div>
              </div>
            )}

            <div className="sync-provider-grid-2x2" role="radiogroup" aria-label={tr("选择自带同步云盘", "Choose a sync provider")}>
              {byoProviders.map((item) => {
                const det = env?.providers[item.id];
                const isSelectedDraft = draft?.provider === item.id;
                const isCurrentActive = isActive && config.provider === item.id;
                const showDetected = Boolean(det?.detected && (item.id === "icloud" || item.id === "dropbox"));
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={isSelectedDraft}
                    className={`sync-provider-tile${isSelectedDraft ? " is-selected" : ""}`}
                    onClick={() => handleSelectTile(item.id)}
                  >
                    <div className={`sync-glyph-well is-${item.id}`}>
                      <ProviderGlyph id={item.id} size={18} />
                    </div>
                    <div className="sync-provider-tile-copy">
                      <div className="sync-provider-card-head">
                        <span className="sync-provider-card-title">{item.title}</span>
                        <span className="sync-provider-card-head-right">
                          {isCurrentActive ? (
                            <span className="sync-pill is-accent">{tr("当前使用", "Active")}</span>
                          ) : showDetected ? (
                            <span className="sync-pill is-green">{tr("已检测到", "Detected")}</span>
                          ) : item.tag ? (
                            <span className="sync-pill is-warm">{item.tag}</span>
                          ) : null}
                          <span className="sync-radio-indicator" aria-hidden="true" />
                        </span>
                      </div>
                      <span className="sync-provider-card-desc">{item.subtitle}</span>
                    </div>
                  </button>
                );
              })}
            </div>

            {!draft && !isActive && (
              <div className="sync-picker-hint">
                {tr("每台电脑只能使用一个同步服务。项目文件、执行引擎和登录状态仍需在每台电脑上单独准备。", "Use one sync provider per computer. Set up project files, runtimes and sign-ins separately on each computer.")}
              </div>
            )}
          </div>
        </SettingsGroup>
      )}

      {/* Explicit Setup / Switch Draft Card: nothing is enabled until user clicks the primary button */}
      {showPicker && draft && (
        <SettingsGroup
          title={
            isActive
              ? draft.provider === config.provider
                ? tr("重新配置 {provider}", "Reconfigure {provider}", { provider: getProviderTitle(draft.provider) })
                : tr("配置并切换到 {provider}", "Configure & Switch to {provider}", { provider: getProviderTitle(draft.provider) })
              : tr("配置 {provider} 同步", "Configure {provider} Sync", { provider: getProviderTitle(draft.provider) })
          }
          actions={
            <Button
              variant="text"
              size="small"
              disabled={enabling}
              onClick={() => {
                setDraft(null);
                setTestResult(null);
                setError("");
              }}
            >
              {tr("取消", "Cancel")}
            </Button>
          }
        >
          {draft.provider === "nutstore" && (
            <SettingsRow
              label={tr("接入方式", "Connection Method")}
              description={tr("推荐使用 WebDAV 免装客户端，Mac 与 Windows 体验一致。", "WebDAV is recommended — no desktop client required, with a consistent experience on Mac and Windows.")}
            >
              <SettingsSelect
                value={draft.nutstoreTransport}
                selectedLabel={draft.nutstoreTransport === "webdav"
                  ? tr("WebDAV 免客户端（推荐）", "WebDAV (No Client, Recommended)")
                  : tr("本机同步目录", "Local Sync Folder")}
                onChange={(e) => {
                  const nextTransport = e.target.value as "webdav" | "folder";
                  setDraft((cur) => cur ? {
                    ...cur,
                    nutstoreTransport: nextTransport,
                    syncFolderPath: nextTransport === "folder" && !cur.syncFolderPath
                      ? (env?.providers.nutstore.suggestedFolderPath ?? "")
                      : cur.syncFolderPath,
                  } : cur);
                  setTestResult(null);
                }}
              >
                <option value="webdav">{tr("WebDAV 免客户端（推荐）", "WebDAV (No Client, Recommended)")}</option>
                <option value="folder">{tr("本机同步目录", "Local Sync Folder")}</option>
              </SettingsSelect>
            </SettingsRow>
          )}

          {draft.provider === "self_hosted" && (
            <SettingsRow
              label={tr("存储协议", "Storage Protocol")}
              description={tr("选择你的 NAS、私有网盘或代码仓库接入方式。", "Choose how to connect your NAS, private cloud drive, or Git repository.")}
            >
              <SettingsSelect
                value={draft.selfHostedTransport}
                selectedLabel={
                  draft.selfHostedTransport === "webdav"
                    ? tr("通用 WebDAV", "Standard WebDAV")
                    : draft.selfHostedTransport === "git"
                      ? tr("私有 Git 仓库", "Private Git Repository")
                      : tr("自定义本地目录", "Custom Local Folder")
                }
                onChange={(e) => {
                  setDraft((cur) => cur ? {
                    ...cur,
                    selfHostedTransport: e.target.value as "webdav" | "folder" | "git",
                  } : cur);
                  setTestResult(null);
                }}
              >
                <option value="webdav">{tr("通用 WebDAV", "Standard WebDAV")}</option>
                <option value="folder">{tr("自定义本地目录", "Custom Local Folder")}</option>
                <option value="git">{tr("私有 Git 仓库", "Private Git Repository")}</option>
              </SettingsSelect>
            </SettingsRow>
          )}

          {draftIsFolder && (() => {
            const det = env?.providers[draft.provider];
            const suggestedPath = det?.suggestedFolderPath;
            return (
              <SettingsRow
                label={tr("同步文件夹", "Sync Folder")}
                description={det?.note ?? tr("选择本机网盘客户端对应的同步目录。", "Choose the local folder synced by your cloud drive client.")}
              >
                <div className="sync-inline-controls">
                  <SettingsInput
                    value={draft.syncFolderPath}
                    title={draft.syncFolderPath}
                    onChange={(e) => {
                      setDraft((cur) => (cur ? { ...cur, syncFolderPath: e.target.value } : cur));
                      setTestResult(null);
                    }}
                    placeholder={suggestedPath ?? "~/KeylineSync"}
                    className="sync-input-wide"
                  />
                  <Button
                    variant="capsule"
                    size="small"
                    disabled={Boolean(remoteName) || enabling}
                    onClick={() => void handlePickFolderForDraft("syncFolderPath", tr("选择云同步文件夹", "Select Cloud Sync Folder"))}
                  >
                    {tr("选择…", "Choose…")}
                  </Button>
                </div>
              </SettingsRow>
            );
          })()}

          {draftIsWebdav && (
            <>
              {draft.provider === "self_hosted" && (
                <SettingsRow
                  label={tr("服务器地址", "Server URL")}
                  description={tr("填写 NAS、Nextcloud 或 Alist 的 WebDAV 根地址。", "Enter the WebDAV root URL of your NAS, Nextcloud, or Alist server.")}
                >
                  <SettingsInput
                    type="url"
                    value={draft.webdavUrl}
                    onChange={(e) => {
                      setDraft((cur) => (cur ? { ...cur, webdavUrl: e.target.value } : cur));
                      setTestResult(null);
                    }}
                    placeholder="https://nas.example.com:5006/"
                    className="sync-input-wide"
                  />
                </SettingsRow>
              )}
              <SettingsRow
                label={draft.provider === "nutstore" ? tr("坚果云邮箱", "Nutstore Email") : tr("用户名", "Username")}
                description={draft.provider === "nutstore"
                  ? tr("填写注册坚果云的账号邮箱。", "Enter your Nutstore account email address.")
                  : tr("免认证服务可留空。", "Leave blank if no authentication is required.")}
              >
                <SettingsInput
                  value={draft.webdavUsername}
                  onChange={(e) => {
                    setDraft((cur) => (cur ? { ...cur, webdavUsername: e.target.value } : cur));
                    setTestResult(null);
                  }}
                  placeholder={draft.provider === "nutstore" ? "you@example.com" : "username"}
                  className="sync-input-medium"
                />
              </SettingsRow>
              <SettingsRow
                label={draft.provider === "nutstore" ? tr("应用专用密码", "App Password") : tr("密码", "Password")}
                description={draft.provider === "nutstore"
                  ? tr("在坚果云网页版「安全选项 → 第三方应用管理」中生成，将安全存入系统钥匙串。", "Generate this in Nutstore Web under Security Options → Third-Party Apps. Stored securely in your system keychain.")
                  : tr("将安全存入本机系统钥匙串。", "Stored securely in your system keychain.")}
              >
                {desktopOnly ? <span>{desktopOnly}</span> : <SettingsInput
                  type="password"
                  value={draft.webdavPassword}
                  onChange={(e) => {
                    setDraft((cur) => (cur ? { ...cur, webdavPassword: e.target.value } : cur));
                    setTestResult(null);
                  }}
                  placeholder={
                    config.provider === draft.provider && config.hasWebdavPassword
                      ? tr("已存钥匙串（留空沿用）", "Saved in keychain (leave blank to keep)")
                      : draft.provider === "nutstore"
                        ? tr("输入坚果云应用密码", "Enter Nutstore app password")
                        : tr("输入密码", "Enter password")
                  }
                  className="sync-input-medium"
                />}
              </SettingsRow>
            </>
          )}

          {draftIsGit && (
            <>
              <SettingsRow
                label={tr("本地仓库目录", "Local Repository Folder")}
                description={tr("Keyline 在此保存同步快照并自动提交历史。", "Keyline stores sync snapshots and commits history here automatically.")}
              >
                <div className="sync-inline-controls">
                  <SettingsInput
                    value={draft.gitRepoDir}
                    onChange={(e) => {
                      setDraft((cur) => (cur ? { ...cur, gitRepoDir: e.target.value } : cur));
                      setTestResult(null);
                    }}
                    placeholder="~/.keyline-sync-repo"
                    className="sync-input-wide"
                  />
                  <Button
                    variant="capsule"
                    size="small"
                    disabled={Boolean(remoteName) || enabling}
                    onClick={() => void handlePickFolderForDraft("gitRepoDir", tr("选择本地 Git 同步目录", "Select Local Git Sync Folder"))}
                  >
                    {tr("选择…", "Choose…")}
                  </Button>
                </div>
              </SettingsRow>
              <SettingsRow
                label={tr("远端仓库地址", "Remote Repository URL")}
                description={tr("私有 GitHub / Gitee / GitLab 地址（留空仅本地提交）。", "Private GitHub / Gitee / GitLab URL (leave blank for local commits only).")}
              >
                <SettingsInput
                  value={draft.gitRemoteUrl}
                  onChange={(e) => {
                    setDraft((cur) => (cur ? { ...cur, gitRemoteUrl: e.target.value } : cur));
                    setTestResult(null);
                  }}
                  placeholder="git@github.com:you/keyline-sync.git"
                  className="sync-input-wide"
                />
              </SettingsRow>
            </>
          )}

          <SettingsRow
            label={testResult
              ? (testResult.ok ? tr("连接校验通过", "Connection Verified") : tr("连接校验失败", "Connection Failed"))
              : tr("确认开启", "Confirm & Enable")}
            description={testResult
              ? tr("{message}（{latency}ms）", "{message} ({latency}ms)", { message: testResult.message, latency: testResult.latencyMs })
              : tr("点击右侧按钮会先校验读写权限，通过后再正式启用并执行首次同步。", "Verifies read/write access first, then enables sync and runs the initial sync.")}
          >
            <div className="sync-inline-controls">
              <Button variant="capsule" size="small" disabled={enabling || testing} onClick={() => void handleTestDraftConnection()}>
                {testing ? tr("检查中…", "Testing…") : tr("测试连接", "Test Connection")}
              </Button>
              <Button variant="filled" size="small" disabled={enabling || testing} onClick={() => void handleEnableOrSwitchFromDraft()}>
                {enabling
                  ? tr("正在开启…", "Enabling…")
                  : isActive
                    ? draft.provider === config.provider
                      ? tr("更新 {provider} 配置", "Update {provider} Config", { provider: getProviderTitle(draft.provider) })
                      : tr("切换到 {provider}", "Switch to {provider}", { provider: getProviderTitle(draft.provider) })
                    : tr("开启 {provider} 同步", "Enable {provider} Sync", { provider: getProviderTitle(draft.provider) })}
              </Button>
            </div>
          </SettingsRow>
        </SettingsGroup>
      )}

      {/* Active provider settings (only shown when sync is ON and not currently in switch picker) */}
      {isActive && !switching && !cloudPaused && (
        <>
          <SettingsGroup title={tr("当前连接", "Active Connection")}>
            {activeIsKeylineCloud && (
              <SettingsRow
                label={tr("Keyline 账号", "Keyline Account")}
                description={
                  cloudSignedIn && cloudStatus?.user
                    ? `${cloudStatus.user.email} · ${formatCloudRegionLabel(cloudStatus.user.region)}`
                    : tr("当前未登录 Keyline 账号，请先登录后继续官方云同步。", "Not signed in to a Keyline account. Sign in to continue Keyline Cloud Sync.")
                }
              >
                <div className="sync-inline-controls">
                  {cloudSignedIn ? (
                    onOpenAccount && (
                      <Button variant="capsule" size="small" onClick={onOpenAccount}>
                        {tr("管理账号与设备", "Manage Account & Devices")}
                      </Button>
                    )
                  ) : (
                    <Button variant="filled" size="small" onClick={handleOpenUnifiedAccountAuth}>
                      {tr("登录 Keyline 账号", "Sign In to Keyline")}
                    </Button>
                  )}
                </div>
              </SettingsRow>
            )}

            {config.provider === "nutstore" && (
              <SettingsRow
                label={tr("接入方式", "Connection Method")}
                description={tr("推荐使用 WebDAV 免装客户端，Mac 与 Windows 体验一致。", "WebDAV is recommended — no desktop client required, with a consistent experience on Mac and Windows.")}
              >
                <SettingsSelect
                  value={config.nutstoreTransport}
                  selectedLabel={config.nutstoreTransport === "webdav"
                    ? tr("WebDAV 免客户端（推荐）", "WebDAV (No Client, Recommended)")
                    : tr("本机同步目录", "Local Sync Folder")}
                  onChange={(e) => void patchConfig({
                    nutstoreTransport: e.target.value as WorkspaceBackupSyncConfig["nutstoreTransport"],
                    ...(e.target.value === "folder" && !config.syncFolderPath && env?.providers.nutstore.suggestedFolderPath
                      ? { syncFolderPath: env.providers.nutstore.suggestedFolderPath }
                      : {}),
                  })}
                >
                  <option value="webdav">{tr("WebDAV 免客户端（推荐）", "WebDAV (No Client, Recommended)")}</option>
                  <option value="folder">{tr("本机同步目录", "Local Sync Folder")}</option>
                </SettingsSelect>
              </SettingsRow>
            )}

            {config.provider === "self_hosted" && (
              <SettingsRow
                label={tr("存储协议", "Storage Protocol")}
                description={tr("选择你的 NAS、私有网盘或代码仓库接入方式。", "Choose how to connect your NAS, private cloud drive, or Git repository.")}
              >
                <SettingsSelect
                  value={config.selfHostedTransport}
                  selectedLabel={
                    config.selfHostedTransport === "webdav"
                      ? tr("通用 WebDAV", "Standard WebDAV")
                      : config.selfHostedTransport === "git"
                        ? tr("私有 Git 仓库", "Private Git Repository")
                        : tr("自定义本地目录", "Custom Local Folder")
                  }
                  onChange={(e) => void patchConfig({
                    selfHostedTransport: e.target.value as WorkspaceBackupSyncConfig["selfHostedTransport"],
                  })}
                >
                  <option value="webdav">{tr("通用 WebDAV", "Standard WebDAV")}</option>
                  <option value="folder">{tr("自定义本地目录", "Custom Local Folder")}</option>
                  <option value="git">{tr("私有 Git 仓库", "Private Git Repository")}</option>
                </SettingsSelect>
              </SettingsRow>
            )}

            {activeIsFolder && (() => {
              const activeDet = env?.providers[config.provider as Exclude<SyncProviderId, "none">];
              const suggestedPath = activeDet?.suggestedFolderPath;
              return (
                <SettingsRow
                  label={tr("同步文件夹", "Sync Folder")}
                  description={activeDet?.note ?? tr("选择本机网盘客户端对应的同步目录。", "Choose the local folder synced by your cloud drive client.")}
                >
                  <div className="sync-inline-controls">
                    <SettingsInput
                      value={config.syncFolderPath ?? ""}
                      title={config.syncFolderPath ?? ""}
                      onChange={(e) => setConfig({ ...config, syncFolderPath: e.target.value })}
                      onBlur={(e) => void patchConfig({ syncFolderPath: e.target.value })}
                      placeholder={suggestedPath ?? "~/KeylineSync"}
                      className="sync-input-wide"
                    />
                    <Button
                      variant="capsule"
                      size="small"
                      disabled={Boolean(remoteName) || busy}
                      onClick={() => void handlePickFolderForActive("syncFolderPath", tr("选择云同步文件夹", "Select Cloud Sync Folder"))}
                    >
                      {tr("选择…", "Choose…")}
                    </Button>
                    {suggestedPath && config.syncFolderPath !== suggestedPath && (
                      <Button
                        variant="text"
                        size="small"
                        disabled={busy}
                        onClick={() => void patchConfig({ syncFolderPath: suggestedPath })}
                      >
                        {tr("恢复默认", "Reset Default")}
                      </Button>
                    )}
                  </div>
                </SettingsRow>
              );
            })()}

            {activeIsWebdav && (
              <>
                {config.provider === "self_hosted" && (
                  <SettingsRow
                    label={tr("服务器地址", "Server URL")}
                    description={tr("填写 NAS、Nextcloud 或 Alist 的 WebDAV 根地址。", "Enter the WebDAV root URL of your NAS, Nextcloud, or Alist server.")}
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
                  label={config.provider === "nutstore" ? tr("坚果云邮箱", "Nutstore Email") : tr("用户名", "Username")}
                  description={config.provider === "nutstore"
                    ? tr("填写注册坚果云的账号邮箱。", "Enter your Nutstore account email address.")
                    : tr("免认证服务可留空。", "Leave blank if no authentication is required.")}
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
                  label={config.provider === "nutstore" ? tr("应用专用密码", "App Password") : tr("密码", "Password")}
                  description={config.hasWebdavPassword && !editingWebdavPassword
                    ? tr("已安全存入系统钥匙串。", "Securely stored in the system keychain.")
                    : config.provider === "nutstore"
                      ? tr("在坚果云网页版「安全选项 → 第三方应用管理」中生成，非登录密码。", "Generate this in Nutstore Web under Security Options → Third-Party Apps (not your login password).")
                      : tr("密码仅存入本机系统钥匙串。", "Password is stored only in your local system keychain.")}
                >
                  {desktopOnly ? <span>{desktopOnly}</span> : config.hasWebdavPassword && !editingWebdavPassword ? (
                    <div className="sync-inline-controls">
                      <span className="sync-pill is-green">{tr("已存入钥匙串", "Saved in Keychain")}</span>
                      <Button variant="capsule" size="small" disabled={busy} onClick={() => setEditingWebdavPassword(true)}>
                        {tr("更换", "Change")}
                      </Button>
                      <Button variant="text" size="small" disabled={busy} onClick={() => void handleClearSecret("webdav_password")}>
                        {tr("清除", "Clear")}
                      </Button>
                    </div>
                  ) : (
                    <div className="sync-inline-controls">
                      <SettingsInput
                        type="password"
                        value={webdavPasswordInput}
                        onChange={(e) => setWebdavPasswordInput(e.target.value)}
                        placeholder={config.provider === "nutstore"
                          ? tr("输入坚果云应用密码", "Enter Nutstore app password")
                          : tr("输入密码", "Enter password")}
                        className="sync-input-medium"
                      />
                      <Button
                        variant="capsule"
                        size="small"
                        disabled={busy || !webdavPasswordInput.trim()}
                        onClick={() => void handleSaveSecret("webdav_password")}
                      >
                        {tr("保存", "Save")}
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
                          {tr("取消", "Cancel")}
                        </Button>
                      )}
                    </div>
                  )}
                </SettingsRow>
              </>
            )}

            {activeIsGit && (
              <>
                <SettingsRow
                  label={tr("本地仓库目录", "Local Repository Folder")}
                  description={tr("Keyline 在此保存同步快照并自动提交历史。", "Keyline stores sync snapshots and commits history here automatically.")}
                >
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
                      disabled={Boolean(remoteName) || busy}
                      onClick={() => void handlePickFolderForActive("gitRepoDir", tr("选择本地 Git 同步目录", "Select Local Git Sync Folder"))}
                    >
                      {tr("选择…", "Choose…")}
                    </Button>
                  </div>
                </SettingsRow>
                <SettingsRow
                  label={tr("远端仓库地址", "Remote Repository URL")}
                  description={tr("私有 GitHub / Gitee / GitLab 地址（留空仅本地提交）。", "Private GitHub / Gitee / GitLab URL (leave blank for local commits only).")}
                >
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
              label={tr("连接操作", "Connection Actions")}
              description={testResult
                ? tr("{message}（{latency}ms）", "{message} ({latency}ms)", { message: testResult.message, latency: testResult.latencyMs })
                : tr("可随时检查读写状态，或按需单独拉取与推送。", "Test read/write access anytime, or manually pull and push as needed.")}
            >
              <div className="sync-inline-controls">
                {testResult && (
                  <span className={`sync-pill ${testResult.ok ? "is-green" : "is-danger"}`}>
                    {testResult.ok ? tr("连接正常", "Connected") : tr("连接失败", "Failed")}
                  </span>
                )}
                <Button variant="capsule" size="small" disabled={busy || testing} onClick={() => void handleTestActiveConnection()}>
                  {testing ? tr("检查中…", "Testing…") : tr("测试连接", "Test Connection")}
                </Button>
                <Button variant="text" size="small" disabled={busy} onClick={() => void handleRunSync("pull")}>
                  {tr("仅拉取", "Pull Only")}
                </Button>
                <Button variant="text" size="small" disabled={busy} onClick={() => void handleRunSync("push")}>
                  {tr("仅推送", "Push Only")}
                </Button>
              </div>
            </SettingsRow>
          </SettingsGroup>

          {config.knownDevices && config.knownDevices.length > 0 && (
            <SettingsGroup title={tr("已连接设备（{count}）", "Connected Devices ({count})", { count: config.knownDevices.length })}>
              {config.knownDevices.map((dev) => (
                <SettingsRow
                  key={dev.deviceId}
                  label={
                    <span className="sync-device-label">
                      <span>{dev.deviceName}</span>
                      {dev.isCurrentDevice && <span className="sync-pill is-accent">{tr("本机", "This Device")}</span>}
                    </span>
                  }
                  description={tr("{platform} · 最近同步：{time}", "{platform} · Last synced: {time}", {
                    platform: formatPlatformLabel(dev.platform),
                    time: formatRelativeTime(dev.updatedAt),
                  })}
                />
              ))}
            </SettingsGroup>
          )}

          {remoteOwnedAutomations.length > 0 && (
            <SettingsGroup title={tr("其他设备运行的自动化与连接器", "Automations & Connectors Running on Other Devices")}>
              {remoteOwnedAutomations.map((item) => (
                <SettingsRow
                  key={item.key}
                  label={`${formatExecutableKindLabel(item.kind)} · ${item.title}`}
                  description={tr("当前由「{device}」执行，本机已自动暂停以防重复运行。", "Currently running on \"{device}\". Paused on this device to prevent duplicate runs.", {
                    device: item.ownerDeviceName,
                  })}
                >
                  <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleClaimOwner(item)}>
                    {tr("切换到本机", "Run on This Device")}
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
                <span className="settings-row-label">{tr("高级同步选项", "Advanced Sync Options")}</span>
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
                <SettingsRow
                  label={tr("本机设备名称", "This Device Name")}
                  description={tr("用于在设备列表与文档冲突副本中区分当前电脑。", "Identifies this computer in the device list and conflict copies.")}
                >
                  <SettingsInput
                    value={config.deviceName}
                    onChange={(e) => setConfig({ ...config, deviceName: e.target.value })}
                    onBlur={(e) => void patchConfig({ deviceName: e.target.value })}
                    placeholder={tr("例如：公司的 MacBook Pro", "e.g. Work MacBook Pro")}
                    className="sync-input-medium"
                  />
                </SettingsRow>

                <SettingsRow
                  label={tr("自动同步", "Automatic Sync")}
                  description={tr("启动时自动拉取，本地变更后静默增量推送。", "Pulls automatically on startup and pushes incremental local changes in the background.")}
                >
                  <SettingsSwitch
                    checked={config.autoSyncEnabled}
                    onChange={(e) => void patchConfig({ autoSyncEnabled: e.target.checked })}
                  />
                </SettingsRow>

                {config.autoSyncEnabled && (
                  <SettingsRow
                    label={tr("拉取检查频率", "Pull Check Interval")}
                    description={tr("定期检查其他电脑上传的新变更。", "Periodically checks for updates uploaded by other devices.")}
                  >
                    <SettingsSelect
                      value={String(config.autoSyncIntervalMinutes)}
                      selectedLabel={activeIntervalLabel}
                      onChange={(e) => void patchConfig({ autoSyncIntervalMinutes: Number(e.target.value) })}
                    >
                      {intervalOptions.map((opt) => (
                        <option key={opt.value} value={String(opt.value)}>{opt.label}</option>
                      ))}
                    </SettingsSelect>
                  </SettingsRow>
                )}

                <SettingsRow
                  label={tr("同步对话、事项与文档", "Sync Chats, Matters & Docs")}
                  description={tr("同步全部文字对话与事项文档（不含大体积二进制附件），换电脑可无缝续聊。", "Syncs all text conversations and Matter documents (excluding large binary attachments) so you can continue seamlessly on another device.")}
                >
                  <SettingsSwitch
                    checked={config.syncThreads}
                    onChange={(e) => void patchConfig({ syncThreads: e.target.checked })}
                  />
                </SettingsRow>

                <SettingsRow
                  label={tr("保留本机项目路径", "Preserve Local Project Paths")}
                  description={tr("同步项目信息时不覆盖当前电脑已绑定的本地代码目录。", "Keeps each project's local code directory binding on this computer untouched during sync.")}
                >
                  <SettingsSwitch
                    checked={config.preserveLocalPaths}
                    onChange={(e) => void patchConfig({ preserveLocalPaths: e.target.checked })}
                  />
                </SettingsRow>

                <SettingsRow
                  label={tr("自动化与连接器防双跑", "Prevent Duplicate Automation & Connector Runs")}
                  description={tr("其他电脑已启用的定时任务和外部连接器同步到本机后默认暂停。", "Scheduled tasks and external connectors active on another device are paused by default when synced here.")}
                >
                  <SettingsSwitch
                    checked={config.preventAutomationDoubleRun}
                    onChange={(e) => void patchConfig({ preventAutomationDoubleRun: e.target.checked })}
                  />
                </SettingsRow>

                <SettingsRow
                  label={tr("端到端加密同步私有密钥", "End-to-End Encrypted Secret Sync")}
                  description={tr("将连接器、MCP 与小工具密钥经 AES-256-GCM 加密后同步，云盘仅存密文。", "Encrypts connector, MCP, and Micro-Tool secrets with AES-256-GCM before syncing so only ciphertext is stored in the cloud.")}
                >
                  <SettingsSwitch
                    disabled={Boolean(remoteName)}
                    checked={config.syncSecrets}
                    onChange={(e) => void patchConfig({ syncSecrets: e.target.checked })}
                  />
                </SettingsRow>

                {!remoteName && config.syncSecrets && (
                  <SettingsRow
                    label={tr("端到端加密口令", "Encryption Passphrase")}
                    description={config.hasVaultPassphrase && !editingVaultPassphrase
                      ? tr("口令已存入本机钥匙串，其他设备输入相同口令即可解密。", "Passphrase is saved in this device's keychain. Enter the same passphrase on other devices to decrypt.")
                      : tr("至少 6 个字符，所有设备需保持一致。", "At least 6 characters; must match across all devices.")}
                  >
                    {config.hasVaultPassphrase && !editingVaultPassphrase ? (
                      <div className="sync-inline-controls">
                        <span className="sync-pill is-green">{tr("口令已就绪", "Passphrase Ready")}</span>
                        <Button variant="capsule" size="small" disabled={busy} onClick={() => setEditingVaultPassphrase(true)}>
                          {tr("更换", "Change")}
                        </Button>
                        <Button variant="text" size="small" disabled={busy} onClick={() => void handleClearSecret("vault_passphrase")}>
                          {tr("清除", "Clear")}
                        </Button>
                      </div>
                    ) : (
                      <div className="sync-inline-controls">
                        <SettingsInput
                          type="password"
                          value={vaultPassphraseInput}
                          onChange={(e) => setVaultPassphraseInput(e.target.value)}
                          placeholder={tr("输入至少 6 位口令", "Enter passphrase (6+ chars)")}
                          className="sync-input-medium"
                        />
                        <Button
                          variant="capsule"
                          size="small"
                          disabled={busy || vaultPassphraseInput.trim().length < 6}
                          onClick={() => void handleSaveSecret("vault_passphrase")}
                        >
                          {tr("保存", "Save")}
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
                            {tr("取消", "Cancel")}
                          </Button>
                        )}
                      </div>
                    )}
                  </SettingsRow>
                )}

                {activeIsWebdav && (
                  <>
                    <SettingsRow
                      label={tr("远端同步目录名", "Remote Sync Folder Name")}
                      description={tr("将在 WebDAV 根目录下自动创建此文件夹。", "Created automatically under your WebDAV root directory.")}
                    >
                      <SettingsInput
                        value={config.webdavRemotePath}
                        onChange={(e) => setConfig({ ...config, webdavRemotePath: e.target.value })}
                        onBlur={(e) => void patchConfig({ webdavRemotePath: e.target.value })}
                        placeholder="KeylineSync"
                        className="sync-input-medium"
                      />
                    </SettingsRow>
                    {config.provider === "nutstore" && (
                      <SettingsRow
                        label={tr("坚果云 WebDAV 地址", "Nutstore WebDAV URL")}
                        description={tr("默认已指向官方接口，一般无需修改。", "Points to the official endpoint by default; usually no change is needed.")}
                      >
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
              </>
            )}
          </SettingsGroup>
        </>
      )}

      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}
    </div>
  );
}
