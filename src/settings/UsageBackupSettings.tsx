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

interface WorkspaceBackupSyncConfig {
  autoSnapshotEnabled: boolean;
  autoSnapshotIntervalHours: number;
  autoSnapshotKeepCount: number;
  includeToolData: boolean;
  syncMode: "none" | "folder" | "git";
  syncFolderPath?: string;
  gitRepoDir?: string;
  gitRemoteUrl?: string;
  gitBranch: string;
  conflictMode: "merge_new" | "overwrite" | "skip";
  lastSnapshotAt?: number;
  lastSyncAt?: number;
  lastSyncDirection?: "push" | "pull" | "both";
  lastSyncStatus?: "ok" | "error" | "skipped";
  lastSyncMessage?: string;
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
      const [snapRes, cfg, bridgeInfo] = await Promise.all([
        workspaceRpc<{ snapshots: LocalSnapshotSummary[]; config: WorkspaceBackupSyncConfig }>("workspace_snapshots_list"),
        workspaceRpc<WorkspaceBackupSyncConfig>("workspace_sync_config_get"),
        workspaceRpc<{ running: boolean; version?: string; updateFeedUrl?: string }>("cli_bridge_status").catch(() => null),
      ]);
      setSnapshots(snapRes.snapshots ?? []);
      setSyncConfig(cfg ?? snapRes.config);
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
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "保存同步配置失败。");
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
          <SettingsHeading title="无服务器跨机同步（BYO-Storage）" />
          <SettingsRow
            label="同步方式"
            description="使用你自己的同步目录（iCloud Drive / 网盘 / NAS）或私有 Git 仓库同步脱敏快照，绝不把 SQLite 放进云盘锁库。"
          >
            <select
              value={syncConfig.syncMode}
              onChange={(e) => void patchSyncConfig({ syncMode: e.target.value as WorkspaceBackupSyncConfig["syncMode"] })}
              style={{ fontSize: 12, padding: "4px 8px" }}
            >
              <option value="none">未开启</option>
              <option value="folder">指定同步目录（iCloud / 网盘）</option>
              <option value="git">私有 Git 仓库（含可读 Diff 历史）</option>
            </select>
          </SettingsRow>
          {syncConfig.syncMode === "folder" && (
            <SettingsRow label="同步目录路径" description="例如 ~/Library/Mobile Documents/com~apple~CloudDocs/KeylineSync">
              <input
                type="text"
                value={syncConfig.syncFolderPath ?? ""}
                onChange={(e) => setSyncConfig({ ...syncConfig, syncFolderPath: e.target.value })}
                onBlur={(e) => void patchSyncConfig({ syncFolderPath: e.target.value })}
                placeholder="~/iCloud/KeylineSync"
                style={{ width: 260, padding: "4px 8px", fontSize: 12 }}
              />
            </SettingsRow>
          )}
          {syncConfig.syncMode === "git" && (
            <>
              <SettingsRow label="本地 Git 仓库目录" description="Keyline 将在此维护可读的 snapshot/ 文件树与提交历史">
                <input
                  type="text"
                  value={syncConfig.gitRepoDir ?? ""}
                  onChange={(e) => setSyncConfig({ ...syncConfig, gitRepoDir: e.target.value })}
                  onBlur={(e) => void patchSyncConfig({ gitRepoDir: e.target.value })}
                  placeholder="~/.keyline-sync-repo"
                  style={{ width: 260, padding: "4px 8px", fontSize: 12 }}
                />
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
          {syncConfig.syncMode !== "none" && (
            <SettingsRow
              label="手动同步"
              description={syncConfig.lastSyncAt
                ? `上次同步：${new Date(syncConfig.lastSyncAt).toLocaleString()} · ${syncConfig.lastSyncMessage ?? ""}`
                : "首次同步建议先推送主设备，再在副设备拉取合并。"}
            >
              <div style={{ display: "flex", gap: 6 }}>
                <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleRunSync("pull")}>
                  拉取合并
                </Button>
                <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleRunSync("push")}>
                  推送快照
                </Button>
                <Button variant="filled" size="small" disabled={busy} onClick={() => void handleRunSync("both")}>
                  双向同步
                </Button>
              </div>
            </SettingsRow>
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
