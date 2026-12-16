import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import { SettingsGroup, SettingsInput, SettingsRow, SettingsSelect, SettingsSwitch } from "./controls";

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
  byHour?: {
    hour: string;
    label: string;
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

interface LocalSnapshotConfig {
  autoSnapshotEnabled: boolean;
  autoSnapshotIntervalHours: number;
  autoSnapshotKeepCount: number;
  lastSnapshotAt?: number;
}

function formatTokens(n: number): string {
  if (!n || n <= 0) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatCost(usd: number): string {
  if (!usd || usd <= 0) return "$0.00";
  if (usd < 0.01) return `<$0.01`;
  return `$${usd.toFixed(2)}`;
}

function formatSharePercent(part: number, total: number): string {
  if (!total || total <= 0 || !part || part <= 0) return "0%";
  const pct = (part / total) * 100;
  if (pct < 0.1) return "<0.1%";
  return pct >= 10 ? `${pct.toFixed(1)}%` : `${pct.toFixed(1)}%`;
}

function formatShortDate(isoDate: string): string {
  const parts = isoDate.split("-");
  if (parts.length === 3) return `${parts[1]}/${parts[2]}`;
  return isoDate;
}

type UsageDistTab = "provider" | "agent" | "project";
type UsageChartMetric = "tokens" | "runs";

const USAGE_RANGE_OPTIONS: ReadonlyArray<{ days: 1 | 7 | 30 | 90; label: string }> = [
  { days: 1, label: "近 24 小时" },
  { days: 7, label: "近 7 天" },
  { days: 30, label: "近 30 天" },
  { days: 90, label: "近 90 天" },
];

export function UsageAnalyticsPreferences() {
  const [days, setDays] = useState<1 | 7 | 30 | 90>(30);
  const [data, setData] = useState<UsageAnalyticsSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [chartMetric, setChartMetric] = useState<UsageChartMetric>("tokens");
  const [distTab, setDistTab] = useState<UsageDistTab>("provider");
  const [showAllDist, setShowAllDist] = useState(false);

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
  const avgTokensPerRun = data && data.totals.runs > 0 ? Math.round(totalTokens / data.totals.runs) : 0;
  const hasRealCost = Boolean(data && data.totals.estimatedCostUsd > 0);
  const isHourly = data?.days === 1 && Array.isArray(data.byHour) && data.byHour.length > 0;

  const chartPoints: Array<{
    key: string;
    tooltipLabel: string;
    axisLabel: string;
    runs: number;
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
  }> = isHourly
    ? (data!.byHour ?? []).map((h) => ({
      key: h.hour,
      tooltipLabel: h.hour,
      axisLabel: h.label,
      runs: h.runs,
      inputTokens: h.inputTokens,
      outputTokens: h.outputTokens,
      estimatedCostUsd: h.estimatedCostUsd,
    }))
    : (data?.byDay ?? []).slice(-21).map((d) => ({
      key: d.date,
      tooltipLabel: d.date,
      axisLabel: formatShortDate(d.date),
      runs: d.runs,
      inputTokens: d.inputTokens,
      outputTokens: d.outputTokens,
      estimatedCostUsd: d.estimatedCostUsd,
    }));

  const maxChartVal = Math.max(
    1,
    ...chartPoints.map((p) => (chartMetric === "tokens" ? p.inputTokens + p.outputTokens : p.runs)),
  );
  const hasAnyChartActivity = chartPoints.some((p) => (chartMetric === "tokens" ? p.inputTokens + p.outputTokens : p.runs) > 0);

  const activeDistRows: Array<{ key: string; name: string; runs: number; inputTokens: number; outputTokens: number; estimatedCostUsd: number }> =
    !data
      ? []
      : distTab === "provider"
        ? data.byProvider.map((r) => ({ ...r, key: r.providerId }))
        : distTab === "agent"
          ? data.byAgent.map((r) => ({ ...r, key: r.agentId }))
          : data.byProject.map((r) => ({ ...r, key: r.projectId }));

  const sortedDistRows = [...activeDistRows].sort(
    (a, b) => (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens) || b.runs - a.runs,
  );
  const distTotalTokens = sortedDistRows.reduce((acc, r) => acc + r.inputTokens + r.outputTokens, 0);
  const distMaxTokens = Math.max(1, ...sortedDistRows.map((r) => r.inputTokens + r.outputTokens));
  const visibleDistRows = showAllDist ? sortedDistRows : sortedDistRows.slice(0, 6);

  return (
    <section className="settings-page sync-page">
      <div className="usage-toolbar">
        <div className="sync-inline-controls">
          {USAGE_RANGE_OPTIONS.map((opt) => (
            <Button
              key={opt.days}
              variant={days === opt.days ? "filled" : "capsule"}
              size="small"
              onClick={() => setDays(opt.days)}
            >
              {opt.label}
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
          <SettingsGroup title={data.days === 1 ? "总览（近 24 小时）" : `总览（近 ${data.days} 天）`}>
            <div className={`usage-kpi-grid${hasRealCost ? " has-cost" : ""}`}>
              <div className="usage-kpi-item">
                <span className="usage-kpi-label">累计 Token</span>
                <span className="usage-kpi-value">{formatTokens(totalTokens)}</span>
                <span className="usage-kpi-sub">
                  入 {formatTokens(data.totals.inputTokens)} · 出 {formatTokens(data.totals.outputTokens)}
                </span>
              </div>
              <div className="usage-kpi-item">
                <span className="usage-kpi-label">模型调用次数</span>
                <span className="usage-kpi-value">{data.totals.runs}</span>
                <span className="usage-kpi-sub">
                  {avgTokensPerRun > 0 ? `均次 ${formatTokens(avgTokensPerRun)} tokens` : "暂无调用"}
                </span>
              </div>
              <div className="usage-kpi-item">
                <span className="usage-kpi-label">0-Token 小工具</span>
                <span className="usage-kpi-value">{data.totals.zeroTokenToolRuns}</span>
                <span className="usage-kpi-sub">本地直接运行，不耗额度</span>
              </div>
              {hasRealCost && (
                <div className="usage-kpi-item">
                  <span className="usage-kpi-label">API 上报费用</span>
                  <span className="usage-kpi-value">{formatCost(data.totals.estimatedCostUsd)}</span>
                  <span className="usage-kpi-sub">仅含返回金额的引擎</span>
                </div>
              )}
            </div>
          </SettingsGroup>

          {chartPoints.length > 0 && hasAnyChartActivity && (
            <SettingsGroup
              title={isHourly ? "每小时趋势（近 24 小时）" : "每日趋势"}
              actions={
                <div className="sync-inline-controls">
                  <Button
                    variant={chartMetric === "tokens" ? "filled" : "text"}
                    size="small"
                    onClick={() => setChartMetric("tokens")}
                  >
                    按 Token
                  </Button>
                  <Button
                    variant={chartMetric === "runs" ? "filled" : "text"}
                    size="small"
                    onClick={() => setChartMetric("runs")}
                  >
                    按次数
                  </Button>
                </div>
              }
            >
              <div className="usage-chart-wrap">
                <div className="usage-chart-bars">
                  {chartPoints.map((pt) => {
                    const ptTokens = pt.inputTokens + pt.outputTokens;
                    const value = chartMetric === "tokens" ? ptTokens : pt.runs;
                    const isEmpty = value <= 0;
                    const pct = isEmpty ? 0 : Math.max(6, Math.round((value / maxChartVal) * 100));
                    const costPart = pt.estimatedCostUsd > 0 ? ` · ${formatCost(pt.estimatedCostUsd)}` : "";
                    return (
                      <div
                        key={pt.key}
                        className={`usage-chart-bar${isEmpty ? " is-empty" : ""}`}
                        title={`${pt.tooltipLabel}：${formatTokens(ptTokens)} tokens · ${pt.runs} 次${costPart}`}
                        style={isEmpty ? undefined : { height: `${pct}%` }}
                      />
                    );
                  })}
                </div>
                <div className="usage-chart-axis">
                  <span>{chartPoints[0]!.axisLabel}</span>
                  <span>
                    峰值 {chartMetric === "tokens" ? `${formatTokens(maxChartVal)} tokens` : `${maxChartVal} 次`}
                  </span>
                  <span>{isHourly ? "现在" : chartPoints[chartPoints.length - 1]!.axisLabel}</span>
                </div>
              </div>
            </SettingsGroup>
          )}

          <SettingsGroup
            title="用量分布"
            actions={
              <div className="sync-inline-controls">
                {([
                  ["provider", "按引擎"],
                  ["agent", "按伙伴"],
                  ["project", "按项目"],
                ] as const).map(([id, label]) => (
                  <Button
                    key={id}
                    variant={distTab === id ? "filled" : "text"}
                    size="small"
                    onClick={() => {
                      setDistTab(id);
                      setShowAllDist(false);
                    }}
                  >
                    {label}
                  </Button>
                ))}
              </div>
            }
          >
            {visibleDistRows.length === 0 ? (
              <SettingsRow
                label="暂无用量记录"
                description="与伙伴对话或执行任务后，将自动按引擎、伙伴和项目汇总 Token 消耗。"
              />
            ) : (
              <>
                {visibleDistRows.map((row) => {
                  const rowTokens = row.inputTokens + row.outputTokens;
                  const barPct = distMaxTokens > 0 ? Math.max(2, Math.round((rowTokens / distMaxTokens) * 100)) : 0;
                  return (
                    <div key={row.key} className="usage-dist-row">
                      <div className="usage-dist-top">
                        <div className="usage-dist-meta">
                          <span className="usage-dist-name">{row.name}</span>
                          <span className="usage-dist-sub">
                            {row.runs} 次调用 · 占 {formatSharePercent(rowTokens, distTotalTokens)}
                          </span>
                        </div>
                        <div className="usage-dist-val">
                          <span className="usage-dist-tokens">{formatTokens(rowTokens)}</span>
                          {row.estimatedCostUsd > 0 && (
                            <span className="usage-dist-cost">{formatCost(row.estimatedCostUsd)}</span>
                          )}
                        </div>
                      </div>
                      <div className="usage-dist-bar-track" aria-hidden="true">
                        <div className="usage-dist-bar-fill" style={{ width: `${barPct}%` }} />
                      </div>
                    </div>
                  );
                })}
                {sortedDistRows.length > 6 && (
                  <SettingsRow label={`共 ${sortedDistRows.length} 项`}>
                    <Button variant="text" size="small" onClick={() => setShowAllDist((v) => !v)}>
                      {showAllDist ? "收起" : `展开其余 ${sortedDistRows.length - 6} 项`}
                    </Button>
                  </SettingsRow>
                )}
              </>
            )}
          </SettingsGroup>
        </>
      )}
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

export function BudgetRoutingGuardrailSection() {
  const [state, setState] = useState<BudgetRoutingStateResponse | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [budgetOpen, setBudgetOpen] = useState(false);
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
      setNotice("设置已保存。");
    } finally {
      setSaving(false);
    }
  };

  if (!state) return null;
  const { policy, spend } = state;

  const configuredLimits = [
    policy.dailyBudgetUsd ? `日 $${policy.dailyBudgetUsd}` : "",
    policy.weeklyBudgetUsd ? `周 $${policy.weeklyBudgetUsd}` : "",
    policy.monthlyBudgetUsd ? `月 $${policy.monthlyBudgetUsd}` : "",
    policy.automationDailyBudgetUsd ? `自动化日 $${policy.automationDailyBudgetUsd}` : "",
  ].filter(Boolean);

  const budgetSummary = configuredLimits.length > 0
    ? `已设上限：${configuredLimits.join(" · ")}（仅对上报费用的 API 引擎生效）`
    : "未设置美元上限 · 仅对上报费用的 API 按量引擎生效（订阅制 CLI 无需配置）";

  const exceedActionLabel =
    policy.onExceedAction === "downgrade_model"
      ? "自动降级至经济档模型"
      : policy.onExceedAction === "block"
        ? "硬拦截并中止运行"
        : "弹窗等待我批准";

  return (
    <>
      <SettingsGroup title="省流与路由">
        <SettingsRow
          label="智能分层路由"
          description="对短摘要、翻译、格式整理、日常巡检等简单任务，自动降级至经济模型（如 Flash / Haiku）节省额度。"
        >
          <SettingsSwitch
            checked={policy.tieredRoutingEnabled}
            disabled={saving}
            onChange={(e) => void savePatch({ tieredRoutingEnabled: e.target.checked })}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup>
        <button
          type="button"
          className="sync-disclosure-trigger"
          aria-expanded={budgetOpen}
          onClick={() => setBudgetOpen((v) => !v)}
        >
          <div className="sync-disclosure-copy">
            <span className="settings-row-label">API 费用预算上限（高级）</span>
            <span className="settings-row-description">{budgetSummary}</span>
          </div>
          <svg
            className={`sync-chevron${budgetOpen ? " is-open" : ""}`}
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

        {budgetOpen && (
          <>
            {(spend.dailyUsd > 0 || spend.weeklyUsd > 0 || spend.monthlyUsd > 0) && (
              <SettingsRow
                label="当前 API 费用累计"
                description={`今日 ${formatCost(spend.dailyUsd)} · 近 7 天 ${formatCost(spend.weeklyUsd)} · 本月 ${formatCost(spend.monthlyUsd)} · 自动化今日 ${formatCost(spend.automationDailyUsd)}`}
              >
                <Button variant="text" size="small" disabled={saving} onClick={() => void loadBudget()}>
                  刷新
                </Button>
              </SettingsRow>
            )}
            <SettingsRow label="日 / 周 / 月预算上限（USD）" description="留空表示不限制。">
              <div className="sync-inline-controls">
                <SettingsInput
                  type="number"
                  min="0"
                  step="0.5"
                  placeholder="日限"
                  value={dailyInput}
                  onChange={(e) => setDailyInput(e.target.value)}
                  className="usage-budget-input"
                />
                <SettingsInput
                  type="number"
                  min="0"
                  step="1"
                  placeholder="周限"
                  value={weeklyInput}
                  onChange={(e) => setWeeklyInput(e.target.value)}
                  className="usage-budget-input"
                />
                <SettingsInput
                  type="number"
                  min="0"
                  step="5"
                  placeholder="月限"
                  value={monthlyInput}
                  onChange={(e) => setMonthlyInput(e.target.value)}
                  className="usage-budget-input"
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
                  保存
                </Button>
              </div>
            </SettingsRow>
            <SettingsRow
              label="自动化每日上限（USD）"
              description="专门限制定时任务与监听器的每日费用，防止无人值守循环过度消耗。"
            >
              <SettingsInput
                type="number"
                min="0"
                step="0.5"
                placeholder="例如 2.0"
                value={autoDailyInput}
                onChange={(e) => setAutoDailyInput(e.target.value)}
                className="usage-budget-input"
              />
            </SettingsRow>
            <SettingsRow label="超额处理方式" description="达到预算上限时的默认动作。">
              <SettingsSelect
                value={policy.onExceedAction}
                selectedLabel={exceedActionLabel}
                disabled={saving}
                onChange={(e) => void savePatch({ onExceedAction: e.target.value })}
              >
                <option value="ask_approval">弹窗等待我批准</option>
                <option value="downgrade_model">自动降级至经济档模型</option>
                <option value="block">硬拦截并中止运行</option>
              </SettingsSelect>
            </SettingsRow>
          </>
        )}
      </SettingsGroup>

      {notice && <p className="settings-note" role="status">{notice}</p>}
    </>
  );
}

const DEEPLINK_EXAMPLES = [
  {
    label: "通过链接派发新任务",
    cmd: "keyline://task?text=整理本周接口变更并输出发布清单",
  },
  {
    label: "通过链接运行指定快捷指令",
    cmd: "keyline://run?playbook=daily-brief&param_topic=研发进展",
  },
];

function formatBytesShort(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function summarizeV2Counts(c: BackupV2Counts): string {
  const automations = c.schedules + c.watchers + c.githubWatchers;
  const items: Array<[number, string]> = [
    [c.projects, "项目"],
    [c.agents, "伙伴"],
    [c.memories, "记忆"],
    [c.wikiFiles, "文档"],
    [c.microTools, "工具"],
    [c.skills, "技能"],
    [c.mcpServers, "MCP"],
    [c.playbooks, "流程"],
    [automations, "自动化"],
    [c.connectors, "连接"],
    [c.browserBookmarks, "书签"],
    [c.encryptedSecrets, "凭据"],
  ];
  const parts = items.filter(([n]) => n > 0).map(([n, label]) => `${n} ${label}`);
  return parts.length > 0 ? parts.join(" · ") : "空工作区";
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
  const [showAllSnapshots, setShowAllSnapshots] = useState(false);
  const [exportOptionsOpen, setExportOptionsOpen] = useState(false);
  const [developerOpen, setDeveloperOpen] = useState(false);
  const [snapshotConfig, setSnapshotConfig] = useState<LocalSnapshotConfig | null>(null);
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
      const [snapRes, bridgeInfo] = await Promise.all([
        workspaceRpc<{ snapshots: LocalSnapshotSummary[]; config: LocalSnapshotConfig }>("workspace_snapshots_list"),
        workspaceRpc<{ running: boolean; version?: string; updateFeedUrl?: string }>("cli_bridge_status").catch(() => null),
      ]);
      setSnapshots(snapRes.snapshots ?? []);
      setSnapshotConfig(snapRes.config ?? null);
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

  const patchSnapshotConfig = async (patch: Partial<LocalSnapshotConfig>) => {
    try {
      const next = await workspaceRpc<LocalSnapshotConfig>("workspace_sync_config_update", { config: patch });
      setSnapshotConfig(next);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "保存快照设置失败。");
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
      setNotice(`已导出排错日志包：${res.filename}（${(res.sizeBytes / 1024).toFixed(1)} KB）。`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "导出排错日志失败。");
    } finally {
      setBusy(false);
    }
  };

  const visibleSnapshots = showAllSnapshots ? snapshots.slice(0, 7) : snapshots.slice(0, 1);

  return (
    <section className="settings-page sync-page">
      <SettingsGroup title="手动备份与恢复">
        <SettingsRow
          label="导出本地备份"
          description="将项目、伙伴、记忆、文档、工具与设置打包成一个文件，方便离线留档或发给新电脑。"
        >
          <div className="sync-inline-controls">
            <Button variant="text" size="small" onClick={() => setExportOptionsOpen((v) => !v)}>
              {exportOptionsOpen ? "收起选项" : "更多选项"}
            </Button>
            <Button variant="filled" size="small" disabled={busy} onClick={() => void handleExportV2()}>
              {busy ? "导出中…" : "导出备份"}
            </Button>
          </div>
        </SettingsRow>
        {exportOptionsOpen && (
          <>
            <SettingsRow label="一并备份微工具本地数据" description="附带不超过 10 MB 的微工具持久化数据。">
              <SettingsSwitch checked={includeToolData} onChange={(e) => setIncludeToolData(e.target.checked)} />
            </SettingsRow>
            <SettingsRow label="一并备份浏览器书签" description="包含内置浏览器的书签与常用站点。">
              <SettingsSwitch checked={includeBrowserLibrary} onChange={(e) => setIncludeBrowserLibrary(e.target.checked)} />
            </SettingsRow>
            <SettingsRow label="备份加密密码（可选）" description="填写后将加密打包第三方连接密钥；留空则不包含任何密钥。">
              <SettingsInput
                type="password"
                value={exportPassphrase}
                onChange={(e) => setExportPassphrase(e.target.value)}
                placeholder="留空则不包含密钥"
                className="sync-input-medium"
              />
            </SettingsRow>
          </>
        )}
        <SettingsRow
          label="导入备份恢复"
          description="选择之前导出的 .keyline-backup（或旧版 .json）文件来还原数据。"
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
          <div style={{ padding: "10px 14px", borderTop: "1px solid var(--settings-separator)" }}>
            <div style={{ fontSize: 12.5, marginBottom: 8 }}>
              已读取备份文件（导出于 {new Date(pendingSummary.exportedAt).toLocaleString()}）：
              {summarizeV2Counts(pendingSummary.counts)}
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, marginBottom: 8 }}>
              <SettingsSelect
                value={restoreConflictMode}
                selectedLabel={restoreConflictMode === "overwrite" ? "覆盖更新同名项" : "仅补充新增（保留本机已有）"}
                onChange={(e) => setRestoreConflictMode(e.target.value === "overwrite" ? "overwrite" : "merge_new")}
              >
                <option value="merge_new">仅补充新增（保留本机已有）</option>
                <option value="overwrite">覆盖更新同名项</option>
              </SettingsSelect>
              {pendingSummary.requiresPassphrase && (
                <SettingsInput
                  type="password"
                  value={restorePassphrase}
                  onChange={(e) => setRestorePassphrase(e.target.value)}
                  placeholder="备份密码（留空跳过密钥）"
                  className="sync-input-medium"
                />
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

      <SettingsGroup
        title="自动时光机"
        actions={snapshots.length > 1 ? (
          <Button variant="text" size="small" onClick={() => setShowAllSnapshots((v) => !v)}>
            {showAllSnapshots ? "收起历史" : `查看全部 ${snapshots.length} 份`}
          </Button>
        ) : undefined}
      >
        <SettingsRow
          label="每日自动留档"
          description={snapshotConfig?.lastSnapshotAt
            ? `每 ${snapshotConfig.autoSnapshotIntervalHours} 小时在本机留存 1 份（最多保留 ${snapshotConfig.autoSnapshotKeepCount} 份），误删随时可退回 · 上次：${new Date(snapshotConfig.lastSnapshotAt).toLocaleString()}`
            : "每天自动在本机悄悄留存一份备份，手滑删错东西可以一键还原。"}
        >
          <div className="sync-inline-controls">
            <SettingsSwitch
              checked={snapshotConfig?.autoSnapshotEnabled ?? true}
              onChange={(e) => void patchSnapshotConfig({ autoSnapshotEnabled: e.target.checked })}
            />
            <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleCreateSnapshot()}>
              立即留档
            </Button>
          </div>
        </SettingsRow>
        {visibleSnapshots.map((snap) => (
          <SettingsRow
            key={snap.id}
            label={new Date(snap.createdAt).toLocaleString()}
            description={`${formatBytesShort(snap.sizeBytes)}${snap.counts ? ` · ${summarizeV2Counts(snap.counts)}` : ""}`}
          >
            <div className="sync-inline-controls">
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

      <SettingsGroup title="问题排查与关于">
        <SettingsRow
          label="导出排错日志"
          description="遇到异常或卡顿时打包发给开发者排查，严格不含任何密码、聊天内容或项目源码。"
        >
          <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleExportDiagnostics()}>
            导出日志包
          </Button>
        </SettingsRow>
        <SettingsRow
          label="当前版本"
          description={`Keyline v${appVersion}${cliBridgeRunning ? " · 本地桥接已就绪" : ""}`}
        />
      </SettingsGroup>

      <SettingsGroup>
        <button
          type="button"
          className="sync-disclosure-trigger"
          aria-expanded={developerOpen}
          onClick={() => setDeveloperOpen((v) => !v)}
        >
          <div className="sync-disclosure-copy">
            <span className="settings-row-label">开发者与高级选项</span>
            <span className="settings-row-description">自定义更新源检查、Apple 快捷指令与外部软件唤起链接（keyline://）</span>
          </div>
          <svg
            className={`sync-chevron${developerOpen ? " is-open" : ""}`}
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

        {developerOpen && (
          <>
            <SettingsRow
              label="检查版本更新"
              description="填入自建更新清单地址（latest.json）以手动检测新版本。"
            >
              <div className="sync-inline-controls">
                <SettingsInput
                  type="url"
                  value={updateFeedUrl}
                  onChange={(e) => setUpdateFeedUrl(e.target.value)}
                  placeholder="https://.../latest.json"
                  className="sync-input-medium"
                />
                <Button variant="capsule" size="small" disabled={checkingUpdate} onClick={() => void handleCheckAppUpdate()}>
                  {checkingUpdate ? "检查中…" : "检查更新"}
                </Button>
              </div>
            </SettingsRow>
            {updateCheckResult && (
              <div style={{ padding: "8px 14px", fontSize: 12, borderTop: "1px solid var(--settings-separator)" }}>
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
            {DEEPLINK_EXAMPLES.map((item) => (
              <SettingsRow key={item.label} label={item.label} description={item.cmd}>
                <Button variant="capsule" size="small" onClick={() => handleCopy(item.cmd)}>
                  {copiedCmd === item.cmd ? "已复制" : "复制"}
                </Button>
              </SettingsRow>
            ))}
          </>
        )}
      </SettingsGroup>

      {notice && <p className="settings-note" role="status">{notice}</p>}
      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}
    </section>
  );
}
