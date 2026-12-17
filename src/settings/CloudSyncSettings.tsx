import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useEffect, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import { openKeylineAccountAuthModal } from "../shared/AccountAuthModal";
import {
  formatCloudRegionLabel,
  formatCloudWsStatusLabel,
  type CloudStatusSnapshotView,
} from "../shared/cloud-presentation";
import { SettingsGroup, SettingsInput, SettingsRow, SettingsSelect, SettingsSwitch } from "./controls";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

type SyncProviderId = "none" | "icloud" | "nutstore" | "dropbox" | "self_hosted" | "keyline_cloud";
type ByoProviderId = Exclude<SyncProviderId, "none" | "keyline_cloud">;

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

const CONFLICT_TYPE_LABELS: Record<SyncConflictItemView["entityType"], string> = {
  agent: "伙伴",
  project: "项目",
  memory: "长期记忆",
  playbook: "剧本",
  mcp_server: "MCP 服务",
  skill: "技能",
  micro_tool: "微工具",
  wiki_file: "项目 Wiki",
};

const BYO_PROVIDERS: ReadonlyArray<{
  id: ByoProviderId;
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
}: {
  onOpenAccount?: () => void;
} = {}) {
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
  const [notice, setNotice] = useState("");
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
      setConfig(cfg);
      if (detected) setEnv(detected);
      setOwnerships(Array.isArray(owners) ? owners : []);
      setSyncConflicts(Array.isArray(conflicts) ? conflicts : []);
      if (cloud) {
        setCloudStatus(cloud);
      }
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "读取云同步配置失败。");
    }
  }, []);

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
      setError(typeof failure === "string" ? failure : "保存同步设置失败。");
    }
  };

  const handleOpenUnifiedAccountAuth = () => {
    openKeylineAccountAuthModal({
      initialView: "login",
      contextHint: "登录后即可开启 Keyline 官方云同步，并共用跨设备协作身份",
      onSuccess: (next) => {
        setCloudStatus(next);
        setShowKeylineCloudPanel(true);
        setNotice(`已登录 Keyline 账号（${next.user?.email ?? ""}），现在可以一键开启官方云同步。`);
        void load();
      },
    });
  };

  const handleSelectTile = (providerId: Exclude<SyncProviderId, "none">) => {
    if (!config) return;
    if (providerId === "keyline_cloud") {
      setError("");
      setNotice("");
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
    setNotice("");
    setTestResult(null);
    setShowKeylineCloudPanel(false);
    setDraft(buildDraftForProvider(providerId, config, env));
  };

  const handleActivateKeylineCloudSync = async () => {
    if (!cloudStatus?.signedIn || enabling || busy) return;
    setEnabling(true);
    setError("");
    setNotice("");
    setTestResult(null);
    try {
      const check = await workspaceRpc<SyncConnectionTestResult>("workspace_sync_test_connection", {
        config: { ...(config ?? {}), provider: "keyline_cloud", cloudServerUrl: cloudStatus.serverUrl },
      });
      setTestResult(check);
      if (!check.ok) {
        setError(`Keyline 官方云连接校验未通过：${check.message}`);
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
      setNotice(syncRes.ok
        ? `已开启 Keyline 官方云同步：${syncRes.message}`
        : `已开启 Keyline 官方云同步，首次同步提示：${syncRes.message}`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "开启 Keyline 官方云同步失败。");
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
      setError(typeof failure === "string" ? failure : "打开文件夹选择器失败。");
    }
  };

  const handlePickFolderForActive = async (field: "syncFolderPath" | "gitRepoDir", title: string) => {
    try {
      const picked = await invoke<string | null>("agent_sync_pick_folder", { title });
      if (picked) {
        await patchConfig({ [field]: picked });
      }
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "打开文件夹选择器失败。");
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
      setError(typeof failure === "string" ? failure : "连接检查失败。");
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
      setError("请先选择或填写同步文件夹路径。");
      return;
    }
    if (draftUsesWebdav) {
      if (!draft.webdavUrl.trim()) {
        setError("请填写 WebDAV 服务器地址。");
        return;
      }
      if (draft.provider === "nutstore" && !draft.webdavUsername.trim()) {
        setError("请填写坚果云注册邮箱。");
        return;
      }
      if (draft.provider === "nutstore" && !draft.webdavPassword.trim() && !(config.provider === "nutstore" && config.hasWebdavPassword)) {
        setError("请填写坚果云应用专用密码。");
        return;
      }
    }
    if (draftUsesGit && !draft.gitRepoDir.trim()) {
      setError("请先选择或填写本地 Git 仓库目录。");
      return;
    }

    setEnabling(true);
    setError("");
    setNotice("");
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
        setError(`连接校验未通过，尚未开启同步：${check.message}`);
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
      if (syncRes.ok) {
        setNotice(`已开启 ${PROVIDER_TITLES[draft.provider]} 云同步：${syncRes.message}`);
      } else {
        setNotice(`已开启 ${PROVIDER_TITLES[draft.provider]} 云同步，首次同步提示：${syncRes.message}`);
      }
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "开启云同步失败。");
    } finally {
      setEnabling(false);
    }
  };

  const handleDisableSync = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_config_update", {
        config: { provider: "none" },
      });
      setConfig(next);
      setDraft(null);
      setSwitching(false);
      setConfirmDisable(false);
      setTestResult(null);
      setNotice("已关闭云同步（本机数据与云盘已有文件均完整保留）。");
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "关闭云同步失败。");
    } finally {
      setBusy(false);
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

  const handleResolveSyncConflict = async (
    conflict: SyncConflictItemView,
    strategy: "keep_local" | "use_remote" | "keep_both",
  ) => {
    if (resolvingConflictId) return;
    setResolvingConflictId(conflict.id);
    setError("");
    setNotice("");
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
      setNotice(res?.message || `已解决「${conflict.entityName}」的同步冲突。`);
      await load();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "处理同步冲突失败。");
    } finally {
      setResolvingConflictId(null);
    }
  };

  if (!config) {
    return <p className="settings-note" role="status">正在读取云同步配置…</p>;
  }

  const isActive = config.provider !== "none";
  const showPicker = !isActive || switching;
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
                        : "is-ok"
                    }`}
                  >
                    <span className="sync-dot" aria-hidden="true" />
                    {config.lastSyncStatus === "error"
                      ? "同步异常"
                      : config.lastSyncAt
                        ? `已开启 · ${formatRelativeTime(config.lastSyncAt)}同步`
                        : "已开启"}
                  </span>
                  {activeIsKeylineCloud && cloudStatus && (
                    <span className={`sync-dot-pill ${cloudStatus.wsStatus === "connected" ? "is-ok" : "is-idle"}`}>
                      <span className="sync-dot" aria-hidden="true" />
                      {formatCloudWsStatusLabel(cloudStatus.wsStatus)}
                    </span>
                  )}
                  {syncConflicts.length > 0 && (
                    <span className="sync-pill is-warm">
                      {syncConflicts.length} 项双端冲突待确认
                    </span>
                  )}
                </div>
                <div className="sync-hero-sub">
                  {config.lastSyncMessage
                    ? config.lastSyncMessage
                    : activeIsKeylineCloud && cloudStatus?.user
                      ? `${cloudStatus.user.email} · ${formatCloudRegionLabel(cloudStatus.user.region)} · 本机「${config.deviceName}」`
                      : `本机「${config.deviceName}」· ${advancedSummary}`}
                </div>
              </div>
            </div>
            <div className="sync-hero-actions">
              <Button variant="filled" size="small" disabled={busy || enabling} onClick={() => void handleRunSync("both")}>
                {busy ? "同步中…" : "立即同步"}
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
                {switching ? "取消更换" : "更换云盘"}
              </Button>
              <Button
                variant="text"
                size="small"
                disabled={busy || enabling}
                onClick={() => setConfirmDisable((v) => !v)}
              >
                关闭
              </Button>
            </div>
          </div>

          {activeIsKeylineCloud && !cloudSignedIn && (
            <div className="sync-confirm-bar">
              <span>当前未登录统一的 Keyline 账号，官方云同步已暂停。</span>
              <div className="sync-inline-controls">
                <Button variant="filled" size="small" onClick={handleOpenUnifiedAccountAuth}>
                  登录 Keyline 账号
                </Button>
              </div>
            </div>
          )}

          {confirmDisable && (
            <div className="sync-confirm-bar">
              <span>确认关闭云同步？关闭后仅停止自动同步，本机数据与云盘已有文件均完整保留。</span>
              <div className="sync-inline-controls">
                <Button variant="text" size="small" disabled={busy} onClick={() => setConfirmDisable(false)}>
                  取消
                </Button>
                <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleDisableSync()}>
                  确认关闭
                </Button>
              </div>
            </div>
          )}
        </SettingsGroup>
      )}

      {syncConflicts.length > 0 && (
        <SettingsGroup
          title={`双端同步冲突待确认（${syncConflicts.length}）`}
          actions={
            <span className="sync-pill is-warm">已保护本机，未自动覆盖</span>
          }
        >
          <div className="sync-conflict-list">
            <div className="sync-conflict-hint">
              以下条目在两端设备均发生过修改（或首次汇合时存在差异）。其他未冲突的对话、事项与配置仍照常同步；请逐项选择保留方式，解决后其他设备将在下次同步时自动对齐。
            </div>
            {syncConflicts.map((item) => {
              const isResolving = resolvingConflictId === item.id;
              return (
                <div key={item.id} className="sync-conflict-card">
                  <div className="sync-conflict-head">
                    <div className="sync-conflict-title-wrap">
                      <span className="sync-pill is-accent">{CONFLICT_TYPE_LABELS[item.entityType] ?? item.entityType}</span>
                      <span className="sync-conflict-name">{item.entityName}</span>
                      <span className="sync-conflict-meta">
                        来自「{item.sourceDeviceName}」· {formatRelativeTime(item.detectedAt)}
                      </span>
                    </div>
                    <div className="sync-inline-controls">
                      <Button
                        variant="capsule"
                        size="small"
                        disabled={Boolean(resolvingConflictId)}
                        onClick={() => void handleResolveSyncConflict(item, "keep_local")}
                      >
                        {isResolving ? "处理中…" : "保留本机"}
                      </Button>
                      <Button
                        variant="filled"
                        size="small"
                        disabled={Boolean(resolvingConflictId)}
                        onClick={() => void handleResolveSyncConflict(item, "use_remote")}
                      >
                        采用远端
                      </Button>
                      {item.canKeepBoth && (
                        <Button
                          variant="text"
                          size="small"
                          disabled={Boolean(resolvingConflictId)}
                          onClick={() => void handleResolveSyncConflict(item, "keep_both")}
                        >
                          两边都保留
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
                              <span className="sync-conflict-diff-tag">本机版本</span>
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
          title={isActive ? "更换同步云盘（单选）" : "选择同步云盘（单选）"}
          actions={isActive ? (
            <span className="sync-dot-pill is-idle">
              当前仍使用 {PROVIDER_TITLES[config.provider]}，点击下方「切换」前不会中断同步
            </span>
          ) : (
            <span className="sync-dot-pill is-idle">
              <span className="sync-dot" aria-hidden="true" />
              未开启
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
                  <span className="sync-provider-card-title">Keyline 官方云</span>
                  <span className="sync-provider-card-head-right">
                    {activeIsKeylineCloud ? (
                      <span className="sync-pill is-accent">当前使用</span>
                    ) : cloudSignedIn ? (
                      <span className="sync-pill is-green">
                        {cloudStatus?.wsStatus === "connected" ? "已登录 · 实时在线" : "已登录"}
                      </span>
                    ) : (
                      <span className="sync-pill is-accent">官方云 · 实时协同</span>
                    )}
                  </span>
                </div>
                <span className="sync-provider-card-desc">
                  {cloudSignedIn && cloudStatus?.user
                    ? `已登录 ${cloudStatus.user.email}（${formatCloudRegionLabel(cloudStatus.user.region)}），点击即可一键开启官方云同步。`
                    : "免配第三方网盘，通过统一的 Keyline 账号接入秒级增量同步，并同步解锁同事工位与跨设备协作。"}
                </span>
              </div>
            </button>

            {showKeylineCloudPanel && !cloudSignedIn && (
              <div className="sync-confirm-bar">
                <span>开启 Keyline 官方云同步需要先登录统一的 Keyline 账号（同账号通用云同步、同事工位与未来移动端/组织协作）。</span>
                <div className="sync-inline-controls">
                  <Button variant="filled" size="small" onClick={handleOpenUnifiedAccountAuth}>
                    登录 Keyline 账号
                  </Button>
                </div>
              </div>
            )}

            {showKeylineCloudPanel && cloudSignedIn && !activeIsKeylineCloud && (
              <div className="sync-confirm-bar">
                <span>
                  已登录 {cloudStatus?.user?.email}，可将当前同步渠道无损{isActive ? "切换" : "开启"}为官方云（原网盘数据完整保留）。
                </span>
                <div className="sync-inline-controls">
                  {onOpenAccount && (
                    <Button variant="text" size="small" onClick={onOpenAccount}>
                      账号与设备
                    </Button>
                  )}
                  <Button variant="filled" size="small" disabled={enabling || busy} onClick={() => void handleActivateKeylineCloudSync()}>
                    {enabling ? "正在开启…" : isActive ? "切换到 Keyline 官方云" : "开启 Keyline 官方云同步"}
                  </Button>
                </div>
              </div>
            )}

            <div className="sync-provider-grid-2x2" role="radiogroup" aria-label="选择自带同步云盘">
              {BYO_PROVIDERS.map((item) => {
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
                            <span className="sync-pill is-accent">当前使用</span>
                          ) : showDetected ? (
                            <span className="sync-pill is-green">已检测到</span>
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
                同一时间仅绑定一个主同步云盘，点击上方云盘配置并确认后即可开启，随时可无损切换。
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
                ? `重新配置 ${PROVIDER_TITLES[draft.provider]}`
                : `配置并切换到 ${PROVIDER_TITLES[draft.provider]}`
              : `配置 ${PROVIDER_TITLES[draft.provider]} 同步`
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
              取消
            </Button>
          }
        >
          {draft.provider === "nutstore" && (
            <SettingsRow label="接入方式" description="推荐使用 WebDAV 免装客户端，Mac 与 Windows 体验一致。">
              <SettingsSelect
                value={draft.nutstoreTransport}
                selectedLabel={draft.nutstoreTransport === "webdav" ? "WebDAV 免客户端（推荐）" : "本机同步目录"}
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
                <option value="webdav">WebDAV 免客户端（推荐）</option>
                <option value="folder">本机同步目录</option>
              </SettingsSelect>
            </SettingsRow>
          )}

          {draft.provider === "self_hosted" && (
            <SettingsRow label="存储协议" description="选择你的 NAS、私有网盘或代码仓库接入方式。">
              <SettingsSelect
                value={draft.selfHostedTransport}
                selectedLabel={
                  draft.selfHostedTransport === "webdav"
                    ? "通用 WebDAV"
                    : draft.selfHostedTransport === "git"
                      ? "私有 Git 仓库"
                      : "自定义本地目录"
                }
                onChange={(e) => {
                  setDraft((cur) => cur ? {
                    ...cur,
                    selfHostedTransport: e.target.value as "webdav" | "folder" | "git",
                  } : cur);
                  setTestResult(null);
                }}
              >
                <option value="webdav">通用 WebDAV</option>
                <option value="folder">自定义本地目录</option>
                <option value="git">私有 Git 仓库</option>
              </SettingsSelect>
            </SettingsRow>
          )}

          {draftIsFolder && (() => {
            const det = env?.providers[draft.provider];
            const suggestedPath = det?.suggestedFolderPath;
            return (
              <SettingsRow
                label="同步文件夹"
                description={det?.note ?? "选择本机网盘客户端对应的同步目录。"}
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
                    disabled={enabling}
                    onClick={() => void handlePickFolderForDraft("syncFolderPath", "选择云同步文件夹")}
                  >
                    选择…
                  </Button>
                </div>
              </SettingsRow>
            );
          })()}

          {draftIsWebdav && (
            <>
              {draft.provider === "self_hosted" && (
                <SettingsRow label="服务器地址" description="填写 NAS、Nextcloud 或 Alist 的 WebDAV 根地址。">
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
                label={draft.provider === "nutstore" ? "坚果云邮箱" : "用户名"}
                description={draft.provider === "nutstore" ? "填写注册坚果云的账号邮箱。" : "免认证服务可留空。"}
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
                label={draft.provider === "nutstore" ? "应用专用密码" : "密码"}
                description={draft.provider === "nutstore"
                  ? "在坚果云网页版「安全选项 → 第三方应用管理」中生成，将安全存入系统钥匙串。"
                  : "将安全存入本机系统钥匙串。"}
              >
                <SettingsInput
                  type="password"
                  value={draft.webdavPassword}
                  onChange={(e) => {
                    setDraft((cur) => (cur ? { ...cur, webdavPassword: e.target.value } : cur));
                    setTestResult(null);
                  }}
                  placeholder={
                    config.provider === draft.provider && config.hasWebdavPassword
                      ? "已存钥匙串（留空沿用）"
                      : draft.provider === "nutstore"
                        ? "输入坚果云应用密码"
                        : "输入密码"
                  }
                  className="sync-input-medium"
                />
              </SettingsRow>
            </>
          )}

          {draftIsGit && (
            <>
              <SettingsRow label="本地仓库目录" description="Keyline 在此保存同步快照并自动提交历史。">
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
                    disabled={enabling}
                    onClick={() => void handlePickFolderForDraft("gitRepoDir", "选择本地 Git 同步目录")}
                  >
                    选择…
                  </Button>
                </div>
              </SettingsRow>
              <SettingsRow label="远端仓库地址" description="私有 GitHub / Gitee / GitLab 地址（留空仅本地提交）。">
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
            label={testResult ? (testResult.ok ? "连接校验通过" : "连接校验失败") : "确认开启"}
            description={testResult
              ? `${testResult.message}（${testResult.latencyMs}ms）`
              : "点击右侧按钮会先校验读写权限，通过后再正式启用并执行首次同步。"}
          >
            <div className="sync-inline-controls">
              <Button variant="capsule" size="small" disabled={enabling || testing} onClick={() => void handleTestDraftConnection()}>
                {testing ? "检查中…" : "测试连接"}
              </Button>
              <Button variant="filled" size="small" disabled={enabling || testing} onClick={() => void handleEnableOrSwitchFromDraft()}>
                {enabling
                  ? "正在开启…"
                  : isActive
                    ? draft.provider === config.provider
                      ? `更新 ${PROVIDER_TITLES[draft.provider]} 配置`
                      : `切换到 ${PROVIDER_TITLES[draft.provider]}`
                    : `开启 ${PROVIDER_TITLES[draft.provider]} 同步`}
              </Button>
            </div>
          </SettingsRow>
        </SettingsGroup>
      )}

      {/* Active provider settings (only shown when sync is ON and not currently in switch picker) */}
      {isActive && !switching && (
        <>
          <SettingsGroup title="当前连接">
            {activeIsKeylineCloud && (
              <SettingsRow
                label="Keyline 账号"
                description={
                  cloudSignedIn && cloudStatus?.user
                    ? `${cloudStatus.user.email} · ${formatCloudRegionLabel(cloudStatus.user.region)}`
                    : "当前未登录 Keyline 账号，请先登录后继续官方云同步。"
                }
              >
                <div className="sync-inline-controls">
                  {cloudSignedIn ? (
                    onOpenAccount && (
                      <Button variant="capsule" size="small" onClick={onOpenAccount}>
                        管理账号与设备
                      </Button>
                    )
                  ) : (
                    <Button variant="filled" size="small" onClick={handleOpenUnifiedAccountAuth}>
                      登录 Keyline 账号
                    </Button>
                  )}
                </div>
              </SettingsRow>
            )}

            {config.provider === "nutstore" && (
              <SettingsRow label="接入方式" description="推荐使用 WebDAV 免装客户端，Mac 与 Windows 体验一致。">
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
              <SettingsRow label="存储协议" description="选择你的 NAS、私有网盘或代码仓库接入方式。">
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

            {activeIsFolder && (() => {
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
                      title={config.syncFolderPath ?? ""}
                      onChange={(e) => setConfig({ ...config, syncFolderPath: e.target.value })}
                      onBlur={(e) => void patchConfig({ syncFolderPath: e.target.value })}
                      placeholder={suggestedPath ?? "~/KeylineSync"}
                      className="sync-input-wide"
                    />
                    <Button
                      variant="capsule"
                      size="small"
                      disabled={busy}
                      onClick={() => void handlePickFolderForActive("syncFolderPath", "选择云同步文件夹")}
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

            {activeIsWebdav && (
              <>
                {config.provider === "self_hosted" && (
                  <SettingsRow label="服务器地址" description="填写 NAS、Nextcloud 或 Alist 的 WebDAV 根地址。">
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

            {activeIsGit && (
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
                      onClick={() => void handlePickFolderForActive("gitRepoDir", "选择本地 Git 同步目录")}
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
              label="连接操作"
              description={testResult
                ? `${testResult.message}（${testResult.latencyMs}ms）`
                : "可随时检查读写状态，或按需单独拉取与推送。"}
            >
              <div className="sync-inline-controls">
                {testResult && (
                  <span className={`sync-pill ${testResult.ok ? "is-green" : "is-danger"}`}>
                    {testResult.ok ? "连接正常" : "连接失败"}
                  </span>
                )}
                <Button variant="capsule" size="small" disabled={busy || testing} onClick={() => void handleTestActiveConnection()}>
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

                {activeIsWebdav && (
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
