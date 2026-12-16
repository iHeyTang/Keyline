import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import { SettingsGroup, SettingsHeading, SettingsRow } from "./controls";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

interface UsageAnalyticsRow {
  name: string;
  runs: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  totalDurationMs?: number;
}

interface UsageAnalyticsSummary {
  days: number;
  totals: {
    runs: number;
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
    totalDurationMs: number;
    zeroTokenToolRuns: number;
  };
  byDay: {
    date: string;
    runs: number;
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
  }[];
  byProvider: (UsageAnalyticsRow & { providerId: string })[];
  byAgent: (UsageAnalyticsRow & { agentId: string })[];
  byProject: (UsageAnalyticsRow & { projectId: string })[];
}

interface BackupV2Counts {
  organizations: number;
  projects: number;
  agents: number;
  memories: number;
  wikiFiles: number;
  skills: number;
  mcpServers: number;
  playbooks: number;
  schedules: number;
  watchers: number;
  githubWatchers: number;
  connectors: number;
  microTools: number;
  microToolDataFiles: number;
  browserBookmarks: number;
  encryptedSecrets: number;
}

interface FullBackupInspection {
  schemaVersion: number;
  format: "zip_v2" | "json_v1";
  exportedAt: number;
  redactedSecrets: boolean;
  hasEncryptedSecrets: boolean;
  requiresPassphrase: boolean;
  sourceHomeDir?: string;
  counts: BackupV2Counts;
}

interface LocalSnapshotSummary {
  id: string;
  filename: string;
  path: string;
  createdAt: number;
  sizeBytes: number;
  counts?: BackupV2Counts;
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

interface SyncRunStats {
  uploadedFiles: number;
  skippedUnchangedFiles: number;
  deletedRemoteFiles: number;
  pulledDevices: number;
  downloadedFiles: number;
  importedTasks: number;
  updatedTasks: number;
  importedMessages: number;
  importedDocuments: number;
  conflictDocuments: number;
  appliedTombstones: number;
  yieldedAutomations: number;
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
  lastSyncStats?: SyncRunStats;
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

const SYNC_PROVIDER_META: Array<{
  id: Exclude<SyncProviderId, "none">;
  title: string;
  subtitle: string;
  tag?: string;
  reserved?: boolean;
}> = [
  { id: "icloud", title: "iCloud", subtitle: "Apple 原生云盘 · Mac 零配置" },
  { id: "nutstore", title: "坚果云", subtitle: "WebDAV 直连 · 国内 Mac / Win", tag: "国内推荐" },
  { id: "dropbox", title: "Dropbox", subtitle: "海外跨平台同步目录" },
  { id: "self_hosted", title: "自建云盘", subtitle: "WebDAV / NAS / 自定义目录 / Git", tag: "BYO" },
  { id: "keyline_cloud", title: "Keyline 官方云", subtitle: "开箱即用 · 免配第三方网盘", tag: "即将推出", reserved: true },
];

function formatPlatformLabel(platform: string): string {
  if (platform === "darwin") return "macOS";
  if (platform === "win32") return "Windows";
  if (platform === "linux") return "Linux";
  return platform || "未知平台";
}

function formatExecutableKindLabel(kind: SyncExecutionOwnershipView["kind"]): string {
  switch (kind) {
    case "schedule": return "定时任务";
    case "watcher": return "文件夹监听";
    case "github_watcher": return "GitHub 监听";
    case "connector_endpoint": return "外部连接器";
  }
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function formatCost(usd: number): string {
  if (!usd || usd <= 0) return "$0.00";
  if (usd < 0.01) return `<$0.01`;
  return `$${usd.toFixed(2)}`;
}

export function UsageAnalyticsPreferences() {
  const [days, setDays] = useState<7 | 30 | 90>(30);
  const [data, setData] = useState<UsageAnalyticsSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async (nextDays: number) => {
    setLoading(true);
    setError("");
    try {
      const res = await workspaceRpc<UsageAnalyticsSummary>("usage_analytics_summary", { days: nextDays });
      setData(res);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "读取用量统计失败。");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(days);
  }, [days, load]);

  const totalTokens = (data?.totals.inputTokens ?? 0) + (data?.totals.outputTokens ?? 0);
  const maxDayRuns = Math.max(1, ...(data?.byDay.map((d) => d.runs) ?? [1]));

  return (
    <section className="settings-page">
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12, gap: 8 }}>
        <div style={{ display: "flex", gap: 6 }}>
          {([7, 30, 90] as const).map((d) => (
            <Button
              key={d}
              variant={days === d ? "filled" : "capsule"}
              size="small"
              onClick={() => setDays(d)}
            >
              近 {d} 天
            </Button>
          ))}
        </div>
        <Button variant="text" size="small" disabled={loading} onClick={() => void load(days)}>
          {loading ? "刷新中…" : "刷新"}
        </Button>
      </div>

      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}

      {data && (
        <>
          <SettingsGroup>
            <SettingsHeading title={`总览（近 ${data.days} 天）`} />
            <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: 10, padding: "10px 14px" }}>
              <div>
                <div style={{ fontSize: 12, opacity: 0.65 }}>模型执行次数</div>
                <div style={{ fontSize: 20, fontWeight: 600 }}>{data.totals.runs}</div>
              </div>
              <div>
                <div style={{ fontSize: 12, opacity: 0.65 }}>累计 Token</div>
                <div style={{ fontSize: 20, fontWeight: 600 }}>{formatTokens(totalTokens)}</div>
                <div style={{ fontSize: 11, opacity: 0.55 }}>
                  入 {formatTokens(data.totals.inputTokens)} · 出 {formatTokens(data.totals.outputTokens)}
                </div>
              </div>
              <div>
                <div style={{ fontSize: 12, opacity: 0.65 }}>预估费用</div>
                <div style={{ fontSize: 20, fontWeight: 600 }}>{formatCost(data.totals.estimatedCostUsd)}</div>
              </div>
              <div>
                <div style={{ fontSize: 12, opacity: 0.65 }}>0-Token 小工具运行</div>
                <div style={{ fontSize: 20, fontWeight: 600 }}>{data.totals.zeroTokenToolRuns}</div>
                <div style={{ fontSize: 11, opacity: 0.55 }}>本地脚本直接省流</div>
              </div>
            </div>
          </SettingsGroup>

          {data.byDay.length > 0 && (
            <SettingsGroup>
              <SettingsHeading title="每日执行趋势" />
              <div style={{ display: "flex", alignItems: "flex-end", gap: 4, height: 76, padding: "12px 14px 8px" }}>
                {data.byDay.slice(-21).map((day) => {
                  const pct = Math.max(8, Math.round((day.runs / maxDayRuns) * 100));
                  return (
                    <div
                      key={day.date}
                      title={`${day.date}：${day.runs} 次 · ${formatTokens(day.inputTokens + day.outputTokens)} tokens · ${formatCost(day.estimatedCostUsd)}`}
                      style={{
                        flex: 1,
                        height: `${pct}%`,
                        borderRadius: 3,
                        background: "var(--accent, #2563eb)",
                        opacity: 0.78,
                        minWidth: 6,
                      }}
                    />
                  );
                })}
              </div>
            </SettingsGroup>
          )}

          <SettingsGroup>
            <SettingsHeading title="按执行引擎分布" />
            {data.byProvider.length === 0 ? (
              <SettingsRow label="暂无引擎用量记录" description="伙伴调用外部 CLI / ACP 引擎后将自动统计。" />
            ) : (
              data.byProvider.map((row) => (
                <SettingsRow
                  key={row.providerId}
                  label={row.name}
                  description={`${row.runs} 次执行 · ${formatTokens(row.inputTokens + row.outputTokens)} tokens`}
                >
                  <span style={{ fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
                    {formatCost(row.estimatedCostUsd)}
                  </span>
                </SettingsRow>
              ))
            )}
          </SettingsGroup>

          <SettingsGroup>
            <SettingsHeading title="按伙伴分布" />
            {data.byAgent.length === 0 ? (
              <SettingsRow label="暂无伙伴用量记录" description="派发任务或对话后将按伙伴自动汇总。" />
            ) : (
              data.byAgent.map((row) => (
                <SettingsRow
                  key={row.agentId}
                  label={row.name}
                  description={`${row.runs} 次 · ${formatTokens(row.inputTokens + row.outputTokens)} tokens`}
                >
                  <span style={{ fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
                    {formatCost(row.estimatedCostUsd)}
                  </span>
                </SettingsRow>
              ))
            )}
          </SettingsGroup>

          {data.byProject.length > 0 && (
            <SettingsGroup>
              <SettingsHeading title="按项目分布" />
              {data.byProject.map((row) => (
                <SettingsRow
                  key={row.projectId}
                  label={row.name}
                  description={`${row.runs} 次 · ${formatTokens(row.inputTokens + row.outputTokens)} tokens`}
                >
                  <span style={{ fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
                    {formatCost(row.estimatedCostUsd)}
                  </span>
                </SettingsRow>
              ))}
            </SettingsGroup>
          )}
        </>
      )}

      <BudgetRoutingGuardrailSection />
    </section>
  );
}

interface BudgetRoutingPolicyView {
  dailyBudgetUsd?: number;
  weeklyBudgetUsd?: number;
  monthlyBudgetUsd?: number;
  automationDailyBudgetUsd?: number;
  perProjectMonthlyBudgets: Record<string, number>;
  softWarningRatio: number;
  onExceedAction: "ask_approval" | "downgrade_model" | "block";
  tieredRoutingEnabled: boolean;
  economyProviderId?: string;
  economyModelByPreset: Record<string, string>;
}

interface BudgetRoutingStateResponse {
  policy: BudgetRoutingPolicyView;
  spend: {
    dailyUsd: number;
    weeklyUsd: number;
    monthlyUsd: number;
    automationDailyUsd: number;
    agentMonthlyUsd: number;
    projectMonthlyUsd: number;
  };
}

function BudgetRoutingGuardrailSection() {
  const [state, setState] = useState<BudgetRoutingStateResponse | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [dailyInput, setDailyInput] = useState("");
  const [weeklyInput, setWeeklyInput] = useState("");
  const [monthlyInput, setMonthlyInput] = useState("");
  const [autoDailyInput, setAutoDailyInput] = useState("");

  const loadBudget = useCallback(async () => {
    try {
      const res = await workspaceRpc<BudgetRoutingStateResponse>("budget_routing_get");
      setState(res);
      setDailyInput(res.policy.dailyBudgetUsd ? String(res.policy.dailyBudgetUsd) : "");
      setWeeklyInput(res.policy.weeklyBudgetUsd ? String(res.policy.weeklyBudgetUsd) : "");
      setMonthlyInput(res.policy.monthlyBudgetUsd ? String(res.policy.monthlyBudgetUsd) : "");
      setAutoDailyInput(res.policy.automationDailyBudgetUsd ? String(res.policy.automationDailyBudgetUsd) : "");
    } catch { /* non-fatal */ }
  }, []);

  useEffect(() => {
    void loadBudget();
  }, [loadBudget]);

  const savePatch = async (patch: Record<string, unknown>) => {
    setSaving(true);
    setNotice("");
    try {
      const updated = await workspaceRpc<BudgetRoutingStateResponse>("budget_routing_update", { policy: patch });
      setState(updated);
      setNotice("预算与路由策略已保存。");
    } finally {
      setSaving(false);
    }
  };

  if (!state) return null;
  const { policy, spend } = state;

  return (
    <div style={{ marginTop: 18 }}>
      <SettingsGroup>
        <SettingsHeading
          title="预算护栏与分层路由"
          description="为每日/每周/每月与定时自动化设置美元上限，超限时支持弹窗审批、自动降级经济模型或硬拦截；也可开启分层路由让轻量任务自动走经济档。"
        />
        <SettingsRow
          label="当前消耗概览"
          description={`今日 ${formatCost(spend.dailyUsd)} · 近 7 天 ${formatCost(spend.weeklyUsd)} · 本月 ${formatCost(spend.monthlyUsd)} · 自动化今日 ${formatCost(spend.automationDailyUsd)}`}
        >
          <Button variant="text" size="small" disabled={saving} onClick={() => void loadBudget()}>
            刷新
          </Button>
        </SettingsRow>
        <SettingsRow label="全局每日 / 每周 / 每月预算上限（USD，留空不限）">
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
            <input
              type="number"
              min="0"
              step="0.5"
              placeholder="日限"
              value={dailyInput}
              onChange={(e) => setDailyInput(e.target.value)}
              style={{ width: 72, padding: "4px 6px", borderRadius: 6, border: "1px solid var(--border-subtle)" }}
            />
            <input
              type="number"
              min="0"
              step="1"
              placeholder="周限"
              value={weeklyInput}
              onChange={(e) => setWeeklyInput(e.target.value)}
              style={{ width: 72, padding: "4px 6px", borderRadius: 6, border: "1px solid var(--border-subtle)" }}
            />
            <input
              type="number"
              min="0"
              step="5"
              placeholder="月限"
              value={monthlyInput}
              onChange={(e) => setMonthlyInput(e.target.value)}
              style={{ width: 72, padding: "4px 6px", borderRadius: 6, border: "1px solid var(--border-subtle)" }}
            />
            <Button
              variant="capsule"
              size="small"
              disabled={saving}
              onClick={() => void savePatch({
                dailyBudgetUsd: dailyInput ? Number(dailyInput) : null,
                weeklyBudgetUsd: weeklyInput ? Number(weeklyInput) : null,
                monthlyBudgetUsd: monthlyInput ? Number(monthlyInput) : null,
                automationDailyBudgetUsd: autoDailyInput ? Number(autoDailyInput) : null,
              })}
            >
              保存上限
            </Button>
          </div>
        </SettingsRow>
        <SettingsRow
          label="自动化每日预算上限（USD）"
          description="专门限制定时日程与监听器的每日总消耗，防止无人值守循环意外烧额度"
        >
          <input
            type="number"
            min="0"
            step="0.5"
            placeholder="例如 2.0"
            value={autoDailyInput}
            onChange={(e) => setAutoDailyInput(e.target.value)}
            style={{ width: 92, padding: "4px 8px", borderRadius: 6, border: "1px solid var(--border-subtle)" }}
          />
        </SettingsRow>
        <SettingsRow
          label="超额处理动作"
          description="触发任何预算上限时的默认策略"
        >
          <select
            value={policy.onExceedAction}
            disabled={saving}
            onChange={(e) => void savePatch({ onExceedAction: e.target.value })}
            style={{ padding: "4px 8px", borderRadius: 6, border: "1px solid var(--border-subtle)" }}
          >
            <option value="ask_approval">弹窗等待我批准</option>
            <option value="downgrade_model">自动降级至经济档模型继续</option>
            <option value="block">硬拦截并中止运行</option>
          </select>
        </SettingsRow>
        <SettingsRow
          label="智能分层路由（轻量任务自动走经济档）"
          description="对短摘要、翻译、格式整理、日常巡检等简单任务，0-Token 启发式自动降级至经济模型（如 Flash / Haiku）"
        >
          <Button
            variant={policy.tieredRoutingEnabled ? "filled" : "capsule"}
            size="small"
            disabled={saving}
            onClick={() => void savePatch({ tieredRoutingEnabled: !policy.tieredRoutingEnabled })}
          >
            {policy.tieredRoutingEnabled ? "已开启" : "已关闭"}
          </Button>
        </SettingsRow>
      </SettingsGroup>
      {notice && <p style={{ fontSize: 12, color: "var(--accent)", marginTop: 6 }}>{notice}</p>}
    </div>
  );
}

const DEEPLINK_EXAMPLES = [
  {
    label: "一键派发新任务",
    cmd: "keyline://task?text=整理本周接口变更并输出发布清单",
  },
  {
    label: "按流程 Slug 运行并传参",
    cmd: "keyline://run?playbook=daily-brief&param_topic=研发进展",
  },
  {
    label: "终端 CLI 派发任务",
    cmd: 'node scripts/keyline-cli.mjs task "帮我巡检今天的服务告警"',
  },
];

function formatBytesShort(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function summarizeV2Counts(c: BackupV2Counts): string {
  const parts = [
    `${c.projects} 项目`,
    `${c.agents} 伙伴`,
    `${c.memories} 记忆`,
    `${c.wikiFiles} Wiki 文档`,
    `${c.microTools} 微工具`,
    `${c.skills} 技能`,
    `${c.mcpServers} MCP`,
    `${c.playbooks} 流程`,
    `${c.schedules + c.watchers + c.githubWatchers} 自动化`,
    `${c.connectors} 连接`,
  ];
  if (c.browserBookmarks > 0) parts.push(`${c.browserBookmarks} 书签`);
  if (c.encryptedSecrets > 0) parts.push(`${c.encryptedSecrets} 加密凭据`);
  return parts.join(" · ");
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let out = "";
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(out);
}

function base64ToUint8Array(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

const BROWSER_LIBRARY_STORAGE_KEY = "keyline.embeddedBrowser.library.v1";

function readBrowserLibraryForBackup(): Record<string, unknown> | null {
  try {
    const raw = window.localStorage.getItem(BROWSER_LIBRARY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function BackupAndDeeplinkPreferences() {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [includeToolData, setIncludeToolData] = useState(false);
  const [includeBrowserLibrary, setIncludeBrowserLibrary] = useState(true);
  const [exportPassphrase, setExportPassphrase] = useState("");
  const [pendingPayload, setPendingPayload] = useState<{ base64?: string; json?: string } | null>(null);
  const [pendingSummary, setPendingSummary] = useState<FullBackupInspection | null>(null);
  const [restoreConflictMode, setRestoreConflictMode] = useState<"merge_new" | "overwrite">("merge_new");
  const [restorePassphrase, setRestorePassphrase] = useState("");

  const [snapshots, setSnapshots] = useState<LocalSnapshotSummary[]>([]);
  const [syncConfig, setSyncConfig] = useState<WorkspaceBackupSyncConfig | null>(null);
  const [syncEnv, setSyncEnv] = useState<SyncEnvironmentDetection | null>(null);
  const [ownerships, setOwnerships] = useState<SyncExecutionOwnershipView[]>([]);
  const [syncTestResult, setSyncTestResult] = useState<SyncConnectionTestResult | null>(null);
  const [testingSync, setTestingSync] = useState(false);
  const [webdavPasswordInput, setWebdavPasswordInput] = useState("");
  const [vaultPassphraseInput, setVaultPassphraseInput] = useState("");
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);
  const [appVersion, setAppVersion] = useState("0.4.0");
  const [updateFeedUrl, setUpdateFeedUrl] = useState("");
  const [updateCheckResult, setUpdateCheckResult] = useState<{
    status: "up_to_date" | "update_available" | "unconfigured" | "error";
    updateAvailable: boolean;
    latestVersion?: string;
    downloadUrl?: string;
    releaseNotes?: string;
    message: string;
  } | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [cliBridgeRunning, setCliBridgeRunning] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadSnapshotAndSync = useCallback(async () => {
    try {
      const [snapRes, cfg, detectedEnv, ownerList, bridgeInfo] = await Promise.all([
        workspaceRpc<{ snapshots: LocalSnapshotSummary[]; config: WorkspaceBackupSyncConfig }>("workspace_snapshots_list"),
        workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_config_get"),
        workspaceRpc<SyncEnvironmentDetection>("workspace_sync_detect_providers").catch(() => null),
        workspaceRpc<SyncExecutionOwnershipView[]>("workspace_sync_ownership_list").catch(() => []),
        workspaceRpc<{ running: boolean; version?: string; updateFeedUrl?: string }>("cli_bridge_status").catch(() => null),
      ]);
      setSnapshots(snapRes.snapshots ?? []);
      setSyncConfig(cfg ?? snapRes.config);
      if (detectedEnv) setSyncEnv(detectedEnv);
      setOwnerships(Array.isArray(ownerList) ? ownerList : []);
      if (bridgeInfo) {
        setCliBridgeRunning(Boolean(bridgeInfo.running));
        if (bridgeInfo.version) setAppVersion(bridgeInfo.version);
        if (typeof bridgeInfo.updateFeedUrl === "string") setUpdateFeedUrl(bridgeInfo.updateFeedUrl);
      }
    } catch { /* non-fatal on initial load */ }
  }, []);

  useEffect(() => {
    void loadSnapshotAndSync();
  }, [loadSnapshotAndSync]);

  const handleExportV2 = async () => {
    if (busy) return;
    if (exportPassphrase.trim() && exportPassphrase.trim().length < 6) {
      setError("加密口令长度至少需要 6 个字符。");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await workspaceRpc<{
        filename: string;
        base64: string;
        sizeBytes: number;
        manifest: { counts: BackupV2Counts; hasEncryptedSecrets: boolean };
      }>("workspace_backup_export_v2", {
        includeToolData,
        ...(includeBrowserLibrary ? { browserLibrary: readBrowserLibraryForBackup() } : {}),
        ...(exportPassphrase.trim() ? { passphrase: exportPassphrase.trim() } : {}),
      });
      const bytes = base64ToUint8Array(res.base64);
      const blob = new Blob([bytes as unknown as BlobPart], { type: "application/zip" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = res.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setExportPassphrase("");
      setNotice(
        `已导出完整归档 ${res.filename}（${formatBytesShort(res.sizeBytes)} · ${summarizeV2Counts(res.manifest.counts)}；${res.manifest.hasEncryptedSecrets ? "含 AES-256 加密凭据" : "已脱敏，不含密钥"}）。`,
      );
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "导出完整备份失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleFileSelected = async (file: File | undefined) => {
    if (!file) return;
    setError("");
    setNotice("");
    setRestorePassphrase("");
    try {
      const isJson = file.name.toLowerCase().endsWith(".json");
      const payload = isJson
        ? { json: await file.text() }
        : { base64: arrayBufferToBase64(await file.arrayBuffer()) };
      const summary = await workspaceRpc<FullBackupInspection>("workspace_backup_inspect_v2", payload);
      setPendingPayload(payload);
      setPendingSummary(summary);
    } catch (failure) {
      setPendingPayload(null);
      setPendingSummary(null);
      setError(typeof failure === "string" ? failure : "备份文件校验失败。");
    }
  };

  const handleConfirmRestore = async () => {
    if (!pendingPayload || busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await workspaceRpc<{
        restored: BackupV2Counts;
        updated: BackupV2Counts;
        skipped: number;
        warnings: string[];
        browserLibrary?: Record<string, unknown>;
      }>("workspace_backup_restore_v2", {
        ...pendingPayload,
        conflictMode: restoreConflictMode,
        ...(restorePassphrase.trim() ? { passphrase: restorePassphrase.trim() } : {}),
      });
      if (res.browserLibrary) {
        try {
          window.localStorage.setItem(BROWSER_LIBRARY_STORAGE_KEY, JSON.stringify(res.browserLibrary));
        } catch { /* ignore */ }
      }
      setPendingPayload(null);
      setPendingSummary(null);
      setRestorePassphrase("");
      const warnText = res.warnings.length ? `（注意：${res.warnings.join("；")}）` : "";
      setNotice(`恢复完成：新增 ${summarizeV2Counts(res.restored)}；跳过 ${res.skipped} 项。${warnText}`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "恢复备份失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleCreateSnapshot = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await workspaceRpc<{ snapshot: LocalSnapshotSummary; snapshots: LocalSnapshotSummary[] }>(
        "workspace_snapshot_create",
        { reason: "manual", includeToolData },
      );
      setSnapshots(res.snapshots);
      setNotice(`已创建本地快照 ${res.snapshot.filename}（${formatBytesShort(res.snapshot.sizeBytes)}）。`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "创建本地快照失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleRestoreSnapshot = async (snapshotId: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await workspaceRpc<{ restored: BackupV2Counts; skipped: number }>(
        "workspace_snapshot_restore",
        { snapshotId, conflictMode: restoreConflictMode },
      );
      setNotice(`快照恢复完成：新增 ${summarizeV2Counts(res.restored)}（跳过 ${res.skipped} 项）。`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "恢复快照失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSnapshot = async (snapshotId: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await workspaceRpc<{ snapshots: LocalSnapshotSummary[] }>("workspace_snapshot_delete", { snapshotId });
      setSnapshots(res.snapshots);
    } finally {
      setBusy(false);
    }
  };

  const patchSyncConfig = async (patch: Partial<WorkspaceBackupSyncConfig>) => {
    try {
      const next = await workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_config_update", { config: patch });
      setSyncConfig(next);
      setSyncTestResult(null);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "保存同步配置失败。");
    }
  };

  const handleSelectSyncProvider = async (providerId: SyncProviderId) => {
    if (!syncConfig) return;
    setError("");
    setNotice("");
    setSyncTestResult(null);
    const patch: Partial<WorkspaceBackupSyncConfig> = { provider: providerId };
    if (providerId === "icloud") {
      const suggested = syncEnv?.providers.icloud.suggestedFolderPath;
      if (suggested && (!syncConfig.syncFolderPath || syncConfig.provider !== "icloud")) {
        patch.syncFolderPath = suggested;
      }
    } else if (providerId === "dropbox") {
      const suggested = syncEnv?.providers.dropbox.suggestedFolderPath;
      if (suggested && (!syncConfig.syncFolderPath || syncConfig.provider !== "dropbox")) {
        patch.syncFolderPath = suggested;
      }
    } else if (providerId === "nutstore") {
      patch.nutstoreTransport = syncConfig.nutstoreTransport || "webdav";
      patch.webdavUrl = syncEnv?.providers.nutstore.suggestedWebdavUrl || "https://dav.jianguoyun.com/dav/";
      if (!syncConfig.webdavRemotePath) patch.webdavRemotePath = "KeylineSync";
    } else if (providerId === "self_hosted") {
      if (syncConfig.provider === "nutstore" && syncConfig.webdavUrl?.includes("jianguoyun.com")) {
        patch.webdavUrl = "";
      }
    }
    await patchSyncConfig(patch);
  };

  const handlePickSyncFolder = async (field: "syncFolderPath" | "gitRepoDir", title: string) => {
    try {
      const picked = await invoke<string | null>("agent_sync_pick_folder", { title });
      if (picked) {
        await patchSyncConfig({ [field]: picked });
      }
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "选择同步文件夹失败。");
    }
  };

  const handleSaveSyncSecret = async (kind: "webdav_password" | "vault_passphrase") => {
    const raw = kind === "webdav_password" ? webdavPasswordInput : vaultPassphraseInput;
    if (!raw.trim()) {
      setError(kind === "webdav_password" ? "请先输入 WebDAV 密码或应用专用密码。" : "请先输入加密同步口令。");
      return;
    }
    if (kind === "vault_passphrase" && raw.trim().length < 6) {
      setError("加密同步口令长度至少需要 6 个字符。");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_secret_set", { kind, value: raw.trim() });
      setSyncConfig(next);
      if (kind === "webdav_password") setWebdavPasswordInput("");
      else setVaultPassphraseInput("");
      setNotice(kind === "webdav_password" ? "WebDAV 密码已安全存入系统钥匙串。" : "端到端加密口令已安全存入系统钥匙串。");
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "保存凭据到系统钥匙串失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleClearSyncSecret = async (kind: "webdav_password" | "vault_passphrase") => {
    setBusy(true);
    setError("");
    try {
      const next = await workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_secret_clear", { kind });
      setSyncConfig(next);
      setNotice(kind === "webdav_password" ? "已清除钥匙串中的 WebDAV 密码。" : "已清除钥匙串中的加密同步口令。");
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "清除同步凭据失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleTestSyncConnection = async () => {
    if (testingSync || !syncConfig) return;
    setTestingSync(true);
    setError("");
    setSyncTestResult(null);
    try {
      const res = await workspaceRpc<SyncConnectionTestResult>("workspace_sync_test_connection", {
        config: syncConfig,
        ...(webdavPasswordInput.trim() ? { webdavPassword: webdavPasswordInput.trim() } : {}),
      });
      setSyncTestResult(res);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "测试同步连接失败。");
    } finally {
      setTestingSync(false);
    }
  };

  const handleClaimExecutionOwner = async (item: SyncExecutionOwnershipView) => {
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
      setNotice(`已将「${item.title}」切换为本机执行，下次同步后其他设备将自动暂停防双跑。`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "切换执行设备失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleRunSync = async (action: "push" | "pull" | "both") => {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await workspaceRpc<{ ok: boolean; message: string }>("workspace_sync_run", { action });
      await loadSnapshotAndSync();
      if (res.ok) setNotice(res.message);
      else setError(res.message);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "执行跨机同步失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = (cmd: string) => {
    void navigator.clipboard.writeText(cmd).then(() => {
      setCopiedCmd(cmd);
      window.setTimeout(() => setCopiedCmd((c) => (c === cmd ? null : c)), 1600);
    }).catch(() => {});
  };

  const handleCheckAppUpdate = async () => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    setError("");
    try {
      const res = await workspaceRpc<{
        status: "up_to_date" | "update_available" | "unconfigured" | "error";
        updateAvailable: boolean;
        latestVersion?: string;
        downloadUrl?: string;
        releaseNotes?: string;
        message: string;
      }>("app_update_check", {
        feedUrl: updateFeedUrl.trim(),
      });
      setUpdateCheckResult(res);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "检查版本更新失败。");
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleExportDiagnostics = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await workspaceRpc<{
        filename: string;
        path: string;
        base64: string;
        sizeBytes: number;
      }>("app_diagnostics_export", {});
      const bytes = base64ToUint8Array(res.base64);
      const blob = new Blob([bytes as unknown as BlobPart], { type: "application/zip" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = res.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setNotice(`已导出零密钥脱敏诊断包：${res.filename}（${(res.sizeBytes / 1024).toFixed(1)} KB）。`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "导出诊断包失败。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-page">
      <SettingsGroup>
        <SettingsHeading title="完整归档备份与跨机迁移（v2）" />
        <SettingsRow
          label="导出完整工作区归档 (.keyline-backup)"
          description="打包项目、伙伴完整策略、长期记忆、项目 Wiki、多文件微工具、技能、外部 MCP、自动化、连接器与书签；默认脱敏，跨机自动归一化 ~/ 路径。"
        >
          <Button variant="filled" size="small" disabled={busy} onClick={() => void handleExportV2()}>
            {busy ? "导出中…" : "导出完整归档"}
          </Button>
        </SettingsRow>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 14, padding: "8px 14px", fontSize: 12, opacity: 0.85, borderTop: "1px solid var(--border-subtle, rgba(128,128,128,0.12))" }}>
          <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
            <input type="checkbox" checked={includeToolData} onChange={(e) => setIncludeToolData(e.target.checked)} />
            包含微工具本地数据（≤10 MB）
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
            <input type="checkbox" checked={includeBrowserLibrary} onChange={(e) => setIncludeBrowserLibrary(e.target.checked)} />
            包含内置浏览器书签
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span>可选主密码（加密打包钥匙串凭据）：</span>
            <input
              type="password"
              value={exportPassphrase}
              onChange={(e) => setExportPassphrase(e.target.value)}
              placeholder="留空则完全脱敏"
              style={{ width: 150, padding: "2px 6px", fontSize: 12 }}
            />
          </label>
        </div>
        <SettingsRow
          label="从归档或旧版 JSON 恢复"
          description="支持 .keyline-backup（v2 全量归档）与 .json（v1 备份），自动校验 SHA-256 完整性。"
        >
          <input
            ref={fileInputRef}
            type="file"
            accept=".keyline-backup,.zip,.json,application/zip,application/json"
            style={{ display: "none" }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              void handleFileSelected(f);
            }}
          />
          <Button
            variant="capsule"
            size="small"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
          >
            选择备份文件…
          </Button>
        </SettingsRow>
        {pendingSummary && (
          <div style={{ padding: "10px 14px", borderTop: "1px solid var(--border-subtle, rgba(128,128,128,0.16))" }}>
            <div style={{ fontSize: 13, marginBottom: 8 }}>
              已校验 {pendingSummary.format === "zip_v2" ? "v2 完整归档" : "v1 JSON"}（导出于 {new Date(pendingSummary.exportedAt).toLocaleString()}）：
              {summarizeV2Counts(pendingSummary.counts)}
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, marginBottom: 8, fontSize: 12 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 4 }}>
                冲突策略：
                <select
                  value={restoreConflictMode}
                  onChange={(e) => setRestoreConflictMode(e.target.value === "overwrite" ? "overwrite" : "merge_new")}
                  style={{ fontSize: 12, padding: "2px 6px" }}
                >
                  <option value="merge_new">仅补充新增（保留本机已有）</option>
                  <option value="overwrite">覆盖更新同名配置与文档</option>
                </select>
              </label>
              {pendingSummary.requiresPassphrase && (
                <label style={{ display: "flex", alignItems: "center", gap: 4 }}>
                  解密口令：
                  <input
                    type="password"
                    value={restorePassphrase}
                    onChange={(e) => setRestorePassphrase(e.target.value)}
                    placeholder="留空则跳过凭据"
                    style={{ width: 150, padding: "2px 6px", fontSize: 12 }}
                  />
                </label>
              )}
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <Button variant="filled" size="small" disabled={busy} onClick={() => void handleConfirmRestore()}>
                {busy ? "恢复中…" : "确认恢复"}
              </Button>
              <Button
                variant="text"
                size="small"
                disabled={busy}
                onClick={() => {
                  setPendingPayload(null);
                  setPendingSummary(null);
                }}
              >
                取消
              </Button>
            </div>
          </div>
        )}
      </SettingsGroup>

      <SettingsGroup>
        <SettingsHeading title="定时本地滚动快照" />
        <SettingsRow
          label="自动本地快照"
          description={syncConfig?.lastSnapshotAt
            ? `每 ${syncConfig.autoSnapshotIntervalHours} 小时自动留存最近 ${syncConfig.autoSnapshotKeepCount} 份快照 · 上次：${new Date(syncConfig.lastSnapshotAt).toLocaleString()}`
            : "定期自动保留本机完整快照，防误操作或数据库异常。"}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={syncConfig?.autoSnapshotEnabled ?? true}
                onChange={(e) => void patchSyncConfig({ autoSnapshotEnabled: e.target.checked })}
              />
              启用
            </label>
            <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleCreateSnapshot()}>
              立即快照
            </Button>
          </div>
        </SettingsRow>
        {snapshots.slice(0, 5).map((snap) => (
          <SettingsRow
            key={snap.id}
            label={new Date(snap.createdAt).toLocaleString()}
            description={`${formatBytesShort(snap.sizeBytes)}${snap.counts ? ` · ${summarizeV2Counts(snap.counts)}` : ""}`}
          >
            <div style={{ display: "flex", gap: 6 }}>
              <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleRestoreSnapshot(snap.id)}>
                恢复
              </Button>
              <Button variant="text" size="small" disabled={busy} onClick={() => void handleDeleteSnapshot(snap.id)}>
                删除
              </Button>
            </div>
          </SettingsRow>
        ))}
      </SettingsGroup>

      {syncConfig && (
        <SettingsGroup>
          <SettingsHeading title="多端云同步（自带云盘 · 按设备分片增量）" />
          <SettingsRow
            label="选择同步云盘"
            description="数据归你所有，按设备分片增量同步（仅上传变更文件，不锁 SQLite）；随时可无损切换云盘。"
          >
            {syncConfig.provider !== "none" && (
              <Button variant="text" size="small" disabled={busy} onClick={() => void handleSelectSyncProvider("none")}>
                关闭同步
              </Button>
            )}
          </SettingsRow>

          <div className="sync-provider-grid" role="radiogroup" aria-label="选择云同步渠道">
            {SYNC_PROVIDER_META.map((item) => {
              const det = syncEnv?.providers[item.id];
              const selected = syncConfig.provider === item.id;
              const badgeText = item.reserved
                ? "即将推出"
                : det?.detected && (item.id === "icloud" || item.id === "dropbox")
                  ? "已检测到"
                  : item.tag;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={`sync-provider-card${selected ? " is-selected" : ""}${item.reserved ? " is-reserved" : ""}`}
                  onClick={() => void handleSelectSyncProvider(item.id)}
                >
                  <span className="sync-provider-card-head">
                    <span className="sync-provider-card-title">{item.title}</span>
                    {badgeText && (
                      <span
                        className={`sync-provider-badge${
                          item.reserved
                            ? " is-coming-soon"
                            : badgeText === "已检测到"
                              ? " is-detected"
                              : ""
                        }`}
                      >
                        {badgeText}
                      </span>
                    )}
                  </span>
                  <span className="sync-provider-card-desc">{item.subtitle}</span>
                </button>
              );
            })}
          </div>

          {syncConfig.provider === "keyline_cloud" && (
            <div className="sync-reserved-banner">
              <div>
                <strong>Keyline 官方云同步（预留通道 · 即将推出）</strong>
              </div>
              <div style={{ marginTop: 4 }}>
                提供免配第三方网盘的开箱即用云同步、版本历史以及后续的跨电脑协同能力。当前已统一底层分片协议，你可以先免费使用上方的
                {" "}iCloud、坚果云、Dropbox 或自建云盘，官方云上线后支持一键无损切换迁移。
              </div>
            </div>
          )}

          {syncConfig.provider !== "none" && syncConfig.provider !== "keyline_cloud" && (
            <>
              <SettingsRow
                label="本机设备名称"
                description={`设备标识 ${syncConfig.deviceId} · 用于分片隔离、冲突副本署名与自动化归属识别`}
              >
                <input
                  type="text"
                  value={syncConfig.deviceName}
                  onChange={(e) => setSyncConfig({ ...syncConfig, deviceName: e.target.value })}
                  onBlur={(e) => void patchSyncConfig({ deviceName: e.target.value })}
                  placeholder="例如：公司的 MacBook Pro"
                  style={{ width: 220, padding: "4px 8px", fontSize: 12 }}
                />
              </SettingsRow>

              {syncConfig.provider === "nutstore" && (
                <SettingsRow
                  label="坚果云接入方式"
                  description="推荐使用 WebDAV 直连（无需装客户端、Mac/Windows 体验一致）；也可改用本机同步目录。"
                >
                  <select
                    value={syncConfig.nutstoreTransport}
                    onChange={(e) => void patchSyncConfig({
                      nutstoreTransport: e.target.value as WorkspaceBackupSyncConfig["nutstoreTransport"],
                      ...(e.target.value === "folder" && !syncConfig.syncFolderPath && syncEnv?.providers.nutstore.suggestedFolderPath
                        ? { syncFolderPath: syncEnv.providers.nutstore.suggestedFolderPath }
                        : {}),
                    })}
                    style={{ fontSize: 12, padding: "4px 8px" }}
                  >
                    <option value="webdav">WebDAV 直连（推荐）</option>
                    <option value="folder">本机坚果云同步目录</option>
                  </select>
                </SettingsRow>
              )}

              {syncConfig.provider === "self_hosted" && (
                <SettingsRow
                  label="自建云盘协议"
                  description="支持群晖/威联通 NAS、Nextcloud、Alist 等通用 WebDAV、自定义目录（OneDrive / Syncthing）或私有 Git。"
                >
                  <select
                    value={syncConfig.selfHostedTransport}
                    onChange={(e) => void patchSyncConfig({
                      selfHostedTransport: e.target.value as WorkspaceBackupSyncConfig["selfHostedTransport"],
                    })}
                    style={{ fontSize: 12, padding: "4px 8px" }}
                  >
                    <option value="webdav">通用 WebDAV（NAS / Nextcloud / Alist）</option>
                    <option value="folder">自定义同步目录（OneDrive / Syncthing）</option>
                    <option value="git">私有 Git 仓库（GitHub / Gitee / GitLab）</option>
                  </select>
                </SettingsRow>
              )}

              {(
                syncConfig.provider === "icloud"
                || syncConfig.provider === "dropbox"
                || (syncConfig.provider === "nutstore" && syncConfig.nutstoreTransport === "folder")
                || (syncConfig.provider === "self_hosted" && syncConfig.selfHostedTransport === "folder")
              ) && (() => {
                const activeDet = syncEnv?.providers[syncConfig.provider];
                const suggestedPath = activeDet?.suggestedFolderPath;
                return (
                <SettingsRow
                  label="同步目录路径"
                  description={activeDet?.note
                    ?? "选择由网盘客户端同步的本地文件夹，Keyline 仅读写其中的 devices/ 分片目录。"}
                >
                  <div className="sync-inline-controls">
                    <input
                      type="text"
                      value={syncConfig.syncFolderPath ?? ""}
                      onChange={(e) => setSyncConfig({ ...syncConfig, syncFolderPath: e.target.value })}
                      onBlur={(e) => void patchSyncConfig({ syncFolderPath: e.target.value })}
                      placeholder={suggestedPath ?? "~/KeylineSync"}
                      style={{ width: 220, padding: "4px 8px", fontSize: 12 }}
                    />
                    <Button
                      variant="capsule"
                      size="small"
                      disabled={busy}
                      onClick={() => void handlePickSyncFolder("syncFolderPath", "选择云同步文件夹")}
                    >
                      选择文件夹
                    </Button>
                    {suggestedPath && syncConfig.syncFolderPath !== suggestedPath && (
                      <Button
                        variant="text"
                        size="small"
                        disabled={busy}
                        onClick={() => void patchSyncConfig({ syncFolderPath: suggestedPath })}
                      >
                        用默认路径
                      </Button>
                    )}
                  </div>
                </SettingsRow>
                );
              })()}

              {(
                (syncConfig.provider === "nutstore" && syncConfig.nutstoreTransport === "webdav")
                || (syncConfig.provider === "self_hosted" && syncConfig.selfHostedTransport === "webdav")
              ) && (
                <>
                  <SettingsRow
                    label="WebDAV 服务器地址"
                    description={syncConfig.provider === "nutstore"
                      ? "坚果云官方地址默认已填好，通常无需修改。"
                      : "填写你的 NAS / Nextcloud / Alist / 自建 WebDAV 根地址。"}
                  >
                    <input
                      type="url"
                      value={syncConfig.webdavUrl ?? ""}
                      onChange={(e) => setSyncConfig({ ...syncConfig, webdavUrl: e.target.value })}
                      onBlur={(e) => void patchSyncConfig({ webdavUrl: e.target.value })}
                      placeholder={syncConfig.provider === "nutstore" ? "https://dav.jianguoyun.com/dav/" : "https://nas.example.com:5006/"}
                      style={{ width: 260, padding: "4px 8px", fontSize: 12 }}
                    />
                  </SettingsRow>
                  <SettingsRow label="远端目录名" description="将在 WebDAV 根目录下自动创建该同步目录">
                    <input
                      type="text"
                      value={syncConfig.webdavRemotePath ?? "KeylineSync"}
                      onChange={(e) => setSyncConfig({ ...syncConfig, webdavRemotePath: e.target.value })}
                      onBlur={(e) => void patchSyncConfig({ webdavRemotePath: e.target.value })}
                      placeholder="KeylineSync"
                      style={{ width: 220, padding: "4px 8px", fontSize: 12 }}
                    />
                  </SettingsRow>
                  <SettingsRow
                    label="WebDAV 账号"
                    description={syncConfig.provider === "nutstore" ? "填写坚果云注册邮箱" : "WebDAV 用户名（免认证服务可留空）"}
                  >
                    <input
                      type="text"
                      value={syncConfig.webdavUsername ?? ""}
                      onChange={(e) => setSyncConfig({ ...syncConfig, webdavUsername: e.target.value })}
                      onBlur={(e) => void patchSyncConfig({ webdavUsername: e.target.value })}
                      placeholder={syncConfig.provider === "nutstore" ? "you@example.com" : "username"}
                      style={{ width: 220, padding: "4px 8px", fontSize: 12 }}
                    />
                  </SettingsRow>
                  <SettingsRow
                    label="WebDAV 密码 / 应用密码"
                    description={syncConfig.hasWebdavPassword
                      ? "已安全存入系统钥匙串（不会写入本地数据库或同步文件）。"
                      : syncConfig.provider === "nutstore"
                        ? "请在坚果云网页版「账户信息 → 安全选项 → 第三方应用管理」生成应用密码。"
                        : "密码将安全存入系统钥匙串。"}
                  >
                    <div className="sync-inline-controls">
                      <input
                        type="password"
                        value={webdavPasswordInput}
                        onChange={(e) => setWebdavPasswordInput(e.target.value)}
                        placeholder={syncConfig.hasWebdavPassword ? "已存入钥匙串（输入新密码可更新）" : "输入应用专用密码"}
                        style={{ width: 200, padding: "4px 8px", fontSize: 12 }}
                      />
                      <Button
                        variant="capsule"
                        size="small"
                        disabled={busy || !webdavPasswordInput.trim()}
                        onClick={() => void handleSaveSyncSecret("webdav_password")}
                      >
                        保存密码
                      </Button>
                      {syncConfig.hasWebdavPassword && (
                        <Button
                          variant="text"
                          size="small"
                          disabled={busy}
                          onClick={() => void handleClearSyncSecret("webdav_password")}
                        >
                          清除
                        </Button>
                      )}
                    </div>
                  </SettingsRow>
                </>
              )}

              {syncConfig.provider === "self_hosted" && syncConfig.selfHostedTransport === "git" && (
                <>
                  <SettingsRow label="本地 Git 同步目录" description="按设备分片提交，支持跨机自动 rebase 与无限历史回滚">
                    <div className="sync-inline-controls">
                      <input
                        type="text"
                        value={syncConfig.gitRepoDir ?? ""}
                        onChange={(e) => setSyncConfig({ ...syncConfig, gitRepoDir: e.target.value })}
                        onBlur={(e) => void patchSyncConfig({ gitRepoDir: e.target.value })}
                        placeholder="~/.keyline-sync-repo"
                        style={{ width: 220, padding: "4px 8px", fontSize: 12 }}
                      />
                      <Button
                        variant="capsule"
                        size="small"
                        disabled={busy}
                        onClick={() => void handlePickSyncFolder("gitRepoDir", "选择本地 Git 同步仓库目录")}
                      >
                        选择目录
                      </Button>
                    </div>
                  </SettingsRow>
                  <SettingsRow label="远端仓库地址（可选）" description="私有 GitHub / Gitee / GitLab SSH 或 HTTPS 地址">
                    <input
                      type="text"
                      value={syncConfig.gitRemoteUrl ?? ""}
                      onChange={(e) => setSyncConfig({ ...syncConfig, gitRemoteUrl: e.target.value })}
                      onBlur={(e) => void patchSyncConfig({ gitRemoteUrl: e.target.value })}
                      placeholder="git@github.com:you/keyline-sync.git"
                      style={{ width: 260, padding: "4px 8px", fontSize: 12 }}
                    />
                  </SettingsRow>
                </>
              )}

              <SettingsRow
                label="自动无感同步"
                description="启动自动拉取、本地变更防抖自动增量推送，并定期拉取其他设备更新。"
              >
                <div className="sync-inline-controls">
                  <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={syncConfig.autoSyncEnabled}
                      onChange={(e) => void patchSyncConfig({ autoSyncEnabled: e.target.checked })}
                    />
                    启用
                  </label>
                  {syncConfig.autoSyncEnabled && (
                    <select
                      value={syncConfig.autoSyncIntervalMinutes}
                      onChange={(e) => void patchSyncConfig({ autoSyncIntervalMinutes: Number(e.target.value) })}
                      style={{ fontSize: 12, padding: "3px 6px" }}
                    >
                      <option value={1}>每 1 分钟</option>
                      <option value={3}>每 3 分钟</option>
                      <option value={5}>每 5 分钟</option>
                      <option value={15}>每 15 分钟</option>
                      <option value={30}>每 30 分钟</option>
                    </select>
                  )}
                </div>
              </SettingsRow>

              <SettingsRow
                label="同步范围与防撞车护栏"
                description="大脑资产（伙伴/项目/记忆/Wiki/Playbook/技能/微工具/MCP/书签）与删除同步默认开启。"
              >
                <div style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12 }}>
                  <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={syncConfig.syncThreads}
                      onChange={(e) => void patchSyncConfig({ syncThreads: e.target.checked })}
                    />
                    同步事项、对话文本与文档修订（B 档）
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={syncConfig.preserveLocalPaths}
                      onChange={(e) => void patchSyncConfig({ preserveLocalPaths: e.target.checked })}
                    />
                    保留本机项目目录路径（不覆盖本地 cwd）
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={syncConfig.preventAutomationDoubleRun}
                      onChange={(e) => void patchSyncConfig({ preventAutomationDoubleRun: e.target.checked })}
                    />
                    自动化与外部连接器防双跑（异机归属默认暂停）
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={syncConfig.syncSecrets}
                      onChange={(e) => void patchSyncConfig({ syncSecrets: e.target.checked })}
                    />
                    端到端加密同步私有密钥（AES-256-GCM，可选）
                  </label>
                </div>
              </SettingsRow>

              {syncConfig.syncSecrets && (
                <SettingsRow
                  label="端到端加密口令"
                  description={syncConfig.hasVaultPassphrase
                    ? "口令已存入本机系统钥匙串；在另一台电脑输入相同口令即可解密连接器/MCP/微工具密钥。"
                    : "至少 6 个字符；所有设备使用同一口令，云盘仅存密文。"}
                >
                  <div className="sync-inline-controls">
                    <input
                      type="password"
                      value={vaultPassphraseInput}
                      onChange={(e) => setVaultPassphraseInput(e.target.value)}
                      placeholder={syncConfig.hasVaultPassphrase ? "已存入钥匙串（输入可更换口令）" : "输入至少 6 位同步口令"}
                      style={{ width: 200, padding: "4px 8px", fontSize: 12 }}
                    />
                    <Button
                      variant="capsule"
                      size="small"
                      disabled={busy || vaultPassphraseInput.trim().length < 6}
                      onClick={() => void handleSaveSyncSecret("vault_passphrase")}
                    >
                      保存口令
                    </Button>
                    {syncConfig.hasVaultPassphrase && (
                      <Button
                        variant="text"
                        size="small"
                        disabled={busy}
                        onClick={() => void handleClearSyncSecret("vault_passphrase")}
                      >
                        清除
                      </Button>
                    )}
                  </div>
                </SettingsRow>
              )}

              <SettingsRow
                label="测试与同步操作"
                description={syncConfig.lastSyncAt
                  ? `上次同步：${new Date(syncConfig.lastSyncAt).toLocaleString()} · ${syncConfig.lastSyncMessage ?? ""}`
                  : "首次使用建议先点击「测试连接」，确认正常后执行一次「双向同步」。"}
              >
                <div className="sync-inline-controls">
                  <Button variant="capsule" size="small" disabled={busy || testingSync} onClick={() => void handleTestSyncConnection()}>
                    {testingSync ? "测试中…" : "测试连接"}
                  </Button>
                  <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleRunSync("pull")}>
                    拉取合并
                  </Button>
                  <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleRunSync("push")}>
                    推送变更
                  </Button>
                  <Button variant="filled" size="small" disabled={busy} onClick={() => void handleRunSync("both")}>
                    双向同步
                  </Button>
                </div>
              </SettingsRow>

              {syncTestResult && (
                <SettingsRow
                  label="连接检查结果"
                  description={`${syncTestResult.resolvedLocation || "未配置位置"} · ${syncTestResult.latencyMs}ms`}
                >
                  <span className={`sync-status-pill ${syncTestResult.ok ? "is-ok" : "is-error"}`}>
                    {syncTestResult.message}
                  </span>
                </SettingsRow>
              )}

              {syncConfig.knownDevices && syncConfig.knownDevices.length > 0 && (
                <SettingsRow
                  label={`已同步设备（${syncConfig.knownDevices.length}）`}
                  description="每台设备独立写入专属分片目录，互不覆盖。"
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, textAlign: "right" }}>
                    {syncConfig.knownDevices.map((dev) => (
                      <div key={dev.deviceId}>
                        <strong>{dev.deviceName}</strong>
                        {dev.isCurrentDevice ? "（本机）" : ""}
                        <span style={{ color: "var(--settings-muted)", marginLeft: 6 }}>
                          {formatPlatformLabel(dev.platform)}
                          {dev.updatedAt ? ` · ${new Date(dev.updatedAt).toLocaleString()}` : ""}
                        </span>
                      </div>
                    ))}
                  </div>
                </SettingsRow>
              )}

              {syncConfig.preventAutomationDoubleRun && ownerships.some((o) => !o.isOwnedByCurrentDevice) && (
                <>
                  <SettingsRow
                    label="异机归属的自动化 / 连接器"
                    description="以下规则当前由其他电脑负责执行（本机已自动暂停防双跑），可一键切换到本机接管。"
                  >
                    <span className="sync-status-pill">
                      {ownerships.filter((o) => !o.isOwnedByCurrentDevice).length} 项归属其他设备
                    </span>
                  </SettingsRow>
                  {ownerships.filter((o) => !o.isOwnedByCurrentDevice).map((item) => (
                    <SettingsRow
                      key={item.key}
                      label={`${formatExecutableKindLabel(item.kind)} · ${item.title}`}
                      description={`当前由「${item.ownerDeviceName}」执行`}
                    >
                      <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleClaimExecutionOwner(item)}>
                        切换到本机运行
                      </Button>
                    </SettingsRow>
                  ))}
                </>
              )}
            </>
          )}
        </SettingsGroup>
      )}

      {notice && <p className="settings-note" role="status">{notice}</p>}
      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}

      <SettingsGroup>
        <SettingsHeading title="版本更新与脱敏诊断包" />
        <SettingsRow
          label={`当前版本 v${appVersion}`}
          description={cliBridgeRunning
            ? "双向本地 CLI 桥接已就绪（支持 status / task / tool run / backup / diagnostics）。"
            : "支持通过 GitHub Releases 或 Tauri latest.json 更新清单检查新版本。"}
        >
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input
              type="url"
              value={updateFeedUrl}
              onChange={(e) => setUpdateFeedUrl(e.target.value)}
              placeholder="更新源 URL（如 .../latest.json）"
              style={{ width: 220, padding: "4px 8px", fontSize: 12 }}
            />
            <Button variant="capsule" size="small" disabled={checkingUpdate} onClick={() => void handleCheckAppUpdate()}>
              {checkingUpdate ? "检查中…" : "检查更新"}
            </Button>
          </div>
        </SettingsRow>
        {updateCheckResult && (
          <div style={{ padding: "8px 14px", fontSize: 12, borderTop: "1px solid var(--border-subtle, rgba(128,128,128,0.12))" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <span>{updateCheckResult.message}</span>
              {updateCheckResult.updateAvailable && updateCheckResult.downloadUrl && (
                <Button
                  variant="filled"
                  size="small"
                  onClick={() => {
                    void invoke("agent_open_link", { url: updateCheckResult.downloadUrl }).catch(() => {});
                  }}
                >
                  下载 v{updateCheckResult.latestVersion}
                </Button>
              )}
            </div>
            {updateCheckResult.releaseNotes && (
              <pre style={{ margin: "6px 0 0", whiteSpace: "pre-wrap", fontSize: 11, opacity: 0.8 }}>
                {updateCheckResult.releaseNotes}
              </pre>
            )}
          </div>
        )}
        <SettingsRow
          label="导出脱敏诊断包 (.zip)"
          description="打包运行环境、条目计数、脱敏安全审计日志与最近运行状态，严格不包含任何密钥、聊天正文或源码。"
        >
          <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleExportDiagnostics()}>
            导出诊断包
          </Button>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup>
        <SettingsHeading title="keyline:// 深度链接与终端调用" />
        <SettingsRow
          label="外部生态联动"
          description="可在 Apple Shortcuts、Raycast、Alfred、浏览器书签或终端脚本中直接唤醒 Keyline 派发任务或执行流程。"
        />
        {DEEPLINK_EXAMPLES.map((item) => (
          <SettingsRow key={item.label} label={item.label} description={item.cmd}>
            <Button variant="capsule" size="small" onClick={() => handleCopy(item.cmd)}>
              {copiedCmd === item.cmd ? "已复制" : "复制"}
            </Button>
          </SettingsRow>
        ))}
      </SettingsGroup>
    </section>
  );
}
