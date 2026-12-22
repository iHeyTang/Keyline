import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { BackupV2Counts, FullBackupInspection } from "../../packages/agent/workspace-backup-v2.ts";
import type { LocalSnapshotSummary, WorkspaceBackupSyncConfig } from "../../packages/agent/workspace-sync.ts";
import { Button } from "../../packages/ui/index.js";
import { deviceDisplayName, otherComputers, type CloudDeviceView, type CloudStatusSnapshotView } from "../shared/cloud-presentation";
import { isWebShellDocument } from "../shared/mobile-web";
import { getProviderTitle, type SyncStatus } from "./sync-provider";
import type { SettingsLocation } from "./settings-navigation";
import { useNotice } from "../shared/FloatingNotice";
import { getIntlLocale, tr, useI18n } from "../shared/i18n";
import { SettingsGroup, SettingsInput, SettingsRow, SettingsSelect, SettingsSwitch } from "./controls";
import { downloadZip } from "./settings-download";
import { UsageTrendChart } from "./UsageTrendChart";
import {
  DEFAULT_USAGE_RANGE_DAYS,
  formatUsageCost as formatCost,
  formatUsageShortDate as formatShortDate,
  formatUsageTokens as formatTokens,
  type UsageChartMetric,
  type UsageRangeDays,
  type UsageTrendPoint,
} from "./usage-trend-chart";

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
    cachedInputTokens?: number;
    cacheReadReportedRuns?: number;
    cacheWriteTokens?: number;
    cacheWriteReportedRuns?: number;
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

function formatSharePercent(part: number, total: number): string {
  if (!total || total <= 0 || !part || part <= 0) return "0%";
  const pct = (part / total) * 100;
  if (pct < 0.1) return "<0.1%";
  return pct >= 10 ? `${pct.toFixed(1)}%` : `${pct.toFixed(1)}%`;
}

type UsageDistTab = "provider" | "agent" | "project";

const USAGE_RANGE_OPTIONS: ReadonlyArray<{ days: UsageRangeDays; zh: string; en: string }> = [
  { days: 1, zh: "近 24 小时", en: "Last 24h" },
  { days: 7, zh: "近 7 天", en: "Last 7d" },
  { days: 30, zh: "近 30 天", en: "Last 30d" },
  { days: 90, zh: "近 90 天", en: "Last 90d" },
];

export function UsageAnalyticsPreferences() {
  const { tr } = useI18n();
  const [days, setDays] = useState<UsageRangeDays>(DEFAULT_USAGE_RANGE_DAYS);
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
      setError(typeof failure === "string" ? failure : tr("读取用量统计失败。", "Failed to load usage analytics."));
    } finally {
      setLoading(false);
    }
  }, [tr]);

  useEffect(() => {
    void load(days);
  }, [days, load]);

  const totalTokens = (data?.totals.inputTokens ?? 0) + (data?.totals.outputTokens ?? 0);
  const avgTokensPerRun = data && data.totals.runs > 0 ? Math.round(totalTokens / data.totals.runs) : 0;
  const hasRealCost = Boolean(data && data.totals.estimatedCostUsd > 0);
  const isHourly = data?.days === 1 && Array.isArray(data.byHour) && data.byHour.length > 0;

  const chartPoints: UsageTrendPoint[] = isHourly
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
              {tr(opt.zh, opt.en)}
            </Button>
          ))}
        </div>
        <Button variant="text" size="small" disabled={loading} onClick={() => void load(days)}>
          {loading ? tr("刷新中…", "Refreshing…") : tr("刷新", "Refresh")}
        </Button>
      </div>

      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}

      {data && (
        <>
          <SettingsGroup
            title={data.days === 1
              ? tr("总览（近 24 小时）", "Overview (Last 24h)")
              : tr("总览（近 {days} 天）", "Overview (Last {days} days)", { days: data.days })}
          >
            <div className={`usage-kpi-grid${hasRealCost ? " has-cost" : ""}`}>
              <div className="usage-kpi-item">
                <span className="usage-kpi-label">{tr("累计 Token", "Total Tokens")}</span>
                <span className="usage-kpi-value">{formatTokens(totalTokens)}</span>
                <span className="usage-kpi-sub">
                  {tr("入 {inTokens} · 出 {outTokens}", "In {inTokens} · Out {outTokens}", {
                    inTokens: formatTokens(data.totals.inputTokens),
                    outTokens: formatTokens(data.totals.outputTokens),
                  })}
                </span>
              </div>
              <div className="usage-kpi-item">
                <span className="usage-kpi-label">{tr("运行次数", "Runs")}</span>
                <span className="usage-kpi-value">{data.totals.runs}</span>
                <span className="usage-kpi-sub">
                  {avgTokensPerRun > 0
                    ? tr("均次 {tokens} tokens", "Avg {tokens} tokens/run", { tokens: formatTokens(avgTokensPerRun) })
                    : tr("暂无调用", "No runs yet")}
                </span>
              </div>
              <div className="usage-kpi-item">
                <span className="usage-kpi-label">{tr("0-Token 小工具", "0-Token Micro-Tools")}</span>
                <span className="usage-kpi-value">{data.totals.zeroTokenToolRuns}</span>
                <span className="usage-kpi-sub">{tr("本地直接运行，不耗额度", "Runs locally with zero token cost")}</span>
              </div>
              {hasRealCost && (
                <div className="usage-kpi-item">
                  <span className="usage-kpi-label">{tr("API 上报费用", "Reported API Cost")}</span>
                  <span className="usage-kpi-value">{formatCost(data.totals.estimatedCostUsd)}</span>
                  <span className="usage-kpi-sub">{tr("仅含返回金额的引擎", "Runtimes reporting cost only")}</span>
                </div>
              )}
              {(data.totals.cachedInputTokens !== undefined || data.totals.cacheWriteTokens !== undefined) && (
                <div className="usage-cache-totals usage-kpi-sub">
                  {data.totals.cachedInputTokens !== undefined && (
                    <span>{tr("缓存读取 {tokens}（{reported}/{runs} 次上报）", "Cache read {tokens} ({reported}/{runs} runs reporting)", {
                      tokens: formatTokens(data.totals.cachedInputTokens),
                      reported: data.totals.cacheReadReportedRuns ?? 0, runs: data.totals.runs,
                    })}</span>
                  )}
                  {data.totals.cacheWriteTokens !== undefined && (
                    <span>{tr("缓存写入 {tokens}（{reported}/{runs} 次上报）", "Cache write {tokens} ({reported}/{runs} runs reporting)", {
                      tokens: formatTokens(data.totals.cacheWriteTokens),
                      reported: data.totals.cacheWriteReportedRuns ?? 0, runs: data.totals.runs,
                    })}</span>
                  )}
                </div>
              )}
            </div>
          </SettingsGroup>

          {chartPoints.length > 0 && hasAnyChartActivity && (
            <SettingsGroup
              title={isHourly ? tr("每小时趋势（近 24 小时）", "Hourly Trend (Last 24h)") : tr("每日趋势", "Daily Trend")}
              actions={
                <div className="sync-inline-controls">
                  <Button
                    variant={chartMetric === "tokens" ? "filled" : "text"}
                    size="small"
                    onClick={() => setChartMetric("tokens")}
                  >
                    {tr("按 Token", "By Tokens")}
                  </Button>
                  <Button
                    variant={chartMetric === "runs" ? "filled" : "text"}
                    size="small"
                    onClick={() => setChartMetric("runs")}
                  >
                    {tr("按次数", "By Runs")}
                  </Button>
                </div>
              }
            >
              <UsageTrendChart
                chartPoints={chartPoints}
                chartMetric={chartMetric}
                isHourly={isHourly}
                maxChartVal={maxChartVal}
              />
            </SettingsGroup>
          )}

          <SettingsGroup
            title={tr("用量分布", "Usage Breakdown")}
            actions={
              <div className="sync-inline-controls">
                {([
                  ["provider", tr("按引擎", "By Runtime")],
                  ["agent", tr("按伙伴", "By Partner")],
                  ["project", tr("按项目", "By Project")],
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
                label={tr("暂无用量记录", "No usage recorded")}
                description={tr("与伙伴对话或执行任务后，将自动按引擎、伙伴和项目汇总 Token 消耗。", "Token usage will be summarized automatically by runtime, partner, and project once you chat with Partners or run tasks.")}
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
                            {tr("{runs} 次调用 · 占 {share}", "{runs} runs · {share} share", {
                              runs: row.runs,
                              share: formatSharePercent(rowTokens, distTotalTokens),
                            })}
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
                  <SettingsRow label={tr("共 {count} 项", "{count} items total", { count: sortedDistRows.length })}>
                    <Button variant="text" size="small" onClick={() => setShowAllDist((v) => !v)}>
                      {showAllDist
                        ? tr("收起", "Show less")
                        : tr("展开其余 {count} 项", "Show {count} more", { count: sortedDistRows.length - 6 })}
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
  const { tr } = useI18n();
  const [state, setState] = useState<BudgetRoutingStateResponse | null>(null);
  const [saving, setSaving] = useState(false);
  const showNotice = useNotice();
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
    showNotice("");
    try {
      const updated = await workspaceRpc<BudgetRoutingStateResponse>("budget_routing_update", { policy: patch });
      setState(updated);
      showNotice(tr("设置已保存。", "Settings saved."));
    } finally {
      setSaving(false);
    }
  };

  if (!state) return null;
  const { policy, spend } = state;

  const configuredLimits = [
    policy.dailyBudgetUsd ? tr("日 ${amount}", "Daily ${amount}", { amount: policy.dailyBudgetUsd }) : "",
    policy.weeklyBudgetUsd ? tr("周 ${amount}", "Weekly ${amount}", { amount: policy.weeklyBudgetUsd }) : "",
    policy.monthlyBudgetUsd ? tr("月 ${amount}", "Monthly ${amount}", { amount: policy.monthlyBudgetUsd }) : "",
    policy.automationDailyBudgetUsd ? tr("自动化日 ${amount}", "Automations Daily ${amount}", { amount: policy.automationDailyBudgetUsd }) : "",
  ].filter(Boolean);

  const budgetSummary = configuredLimits.length > 0
    ? tr("已设上限：{limits}（仅对上报费用的 API 引擎生效）", "Limits set: {limits} (applies only to API runtimes reporting cost)", {
      limits: configuredLimits.join(" · "),
    })
    : tr("未设置美元上限 · 仅对上报费用的 API 按量引擎生效（订阅制 CLI 无需配置）", "No USD cap set · Applies only to pay-as-you-go API runtimes reporting cost (not needed for subscription CLIs)");

  const exceedActionLabel =
    policy.onExceedAction === "downgrade_model"
      ? tr("自动降级至经济档模型", "Auto-downgrade to economy model")
      : policy.onExceedAction === "block"
        ? tr("硬拦截并中止运行", "Hard block and stop run")
        : tr("弹窗等待我批准", "Prompt for my approval");

  return (
    <>
      <SettingsGroup title={tr("省流与路由", "Cost Saving & Routing")}>
        <SettingsRow
          label={tr("智能分层路由", "Smart Tiered Routing")}
          description={tr("对短摘要、翻译、格式整理、日常巡检等简单任务，自动降级至经济模型（如 Flash / Haiku）节省额度。", "Automatically routes simple tasks like short summaries, translations, formatting, and routine checks to economy models (e.g., Flash / Haiku) to save quota.")}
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
            <span className="settings-row-label">{tr("API 费用预算上限（高级）", "API Cost Budget Caps (Advanced)")}</span>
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
                label={tr("当前 API 费用累计", "Current API Spend")}
                description={tr(
                  "今日 {daily} · 近 7 天 {weekly} · 本月 {monthly} · 自动化今日 {autoDaily}",
                  "Today {daily} · Last 7d {weekly} · This month {monthly} · Automations today {autoDaily}",
                  {
                    daily: formatCost(spend.dailyUsd),
                    weekly: formatCost(spend.weeklyUsd),
                    monthly: formatCost(spend.monthlyUsd),
                    autoDaily: formatCost(spend.automationDailyUsd),
                  },
                )}
              >
                <Button variant="text" size="small" disabled={saving} onClick={() => void loadBudget()}>
                  {tr("刷新", "Refresh")}
                </Button>
              </SettingsRow>
            )}
            <SettingsRow
              label={tr("日 / 周 / 月预算上限（USD）", "Daily / Weekly / Monthly Budget Caps (USD)")}
              description={tr("留空表示不限制。", "Leave blank for no limit.")}
            >
              <div className="sync-inline-controls">
                <SettingsInput
                  type="number"
                  min="0"
                  step="0.5"
                  placeholder={tr("日限", "Daily")}
                  value={dailyInput}
                  onChange={(e) => setDailyInput(e.target.value)}
                  className="usage-budget-input"
                />
                <SettingsInput
                  type="number"
                  min="0"
                  step="1"
                  placeholder={tr("周限", "Weekly")}
                  value={weeklyInput}
                  onChange={(e) => setWeeklyInput(e.target.value)}
                  className="usage-budget-input"
                />
                <SettingsInput
                  type="number"
                  min="0"
                  step="5"
                  placeholder={tr("月限", "Monthly")}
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
                  {tr("保存", "Save")}
                </Button>
              </div>
            </SettingsRow>
            <SettingsRow
              label={tr("自动化每日上限（USD）", "Automations Daily Cap (USD)")}
              description={tr("专门限制定时任务与监听器的每日费用，防止无人值守循环过度消耗。", "Caps daily spend for scheduled tasks and watchers to prevent runaway unattended loops.")}
            >
              <SettingsInput
                type="number"
                min="0"
                step="0.5"
                placeholder={tr("例如 2.0", "e.g. 2.0")}
                value={autoDailyInput}
                onChange={(e) => setAutoDailyInput(e.target.value)}
                className="usage-budget-input"
              />
            </SettingsRow>
            <SettingsRow
              label={tr("超额处理方式", "When Budget Exceeded")}
              description={tr("达到预算上限时的默认动作。", "Default action when a budget cap is reached.")}
            >
              <SettingsSelect
                value={policy.onExceedAction}
                selectedLabel={exceedActionLabel}
                disabled={saving}
                onChange={(e) => void savePatch({ onExceedAction: e.target.value })}
              >
                <option value="ask_approval">{tr("弹窗等待我批准", "Prompt for my approval")}</option>
                <option value="downgrade_model">{tr("自动降级至经济档模型", "Auto-downgrade to economy model")}</option>
                <option value="block">{tr("硬拦截并中止运行", "Hard block and stop run")}</option>
              </SettingsSelect>
            </SettingsRow>
          </>
        )}
      </SettingsGroup>

    </>
  );
}

function formatBytesShort(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function summarizeV2Counts(c: BackupV2Counts, trFn: typeof tr = tr): string {
  const automations = c.schedules + c.watchers + c.githubWatchers;
  const items: Array<[number, string, string]> = [
    [c.projects, "项目", "projects"],
    [c.agents, "伙伴", "partners"],
    [c.memories, "记忆", "memories"],
    [c.wikiFiles, "文档", "docs"],
    [c.microTools, "工具", "tools"],
    [c.skills, "技能", "skills"],
    [c.mcpServers, "MCP", "MCP"],
    [c.playbooks, "流程", "playbooks"],
    [automations, "自动化", "automations"],
    [c.connectors, "连接", "connections"],
    [c.browserBookmarks, "书签", "bookmarks"],
    [c.encryptedSecrets, "凭据", "secrets"],
  ];
  const parts = items.filter(([n]) => n > 0).map(([n, zh, en]) => `${n} ${trFn(zh, en)}`);
  return parts.length > 0 ? parts.join(" · ") : trFn("空工作区", "Empty workspace");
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

const CloudSyncPreferences = lazy(() =>
  import("./CloudSyncSettings").then(({ CloudSyncPreferences }) => ({ default: CloudSyncPreferences })),
);

interface BackupPageProps {
  location?: SettingsLocation;
  cloudInactive?: boolean;
  onOpenAccount?: () => void;
  onOpenServices?: () => void;
}

export function BackupAndDeeplinkPreferences(props: BackupPageProps) {
  return isWebShellDocument() ? <WebBackupPreferences {...props} /> : <DeviceBackupPreferences {...props} />;
}

function WebBackupPreferences(props: BackupPageProps) {
  const { tr } = useI18n();
  const [status, setStatus] = useState<CloudStatusSnapshotView | null>();
  useEffect(() => {
    let mounted = true;
    let dispose: UnlistenFn | undefined;
    let receivedUpdate = false;
    void listen<CloudStatusSnapshotView>("cloud-state-update", ({ payload }) => {
      if (!mounted) return;
      receivedUpdate = true;
      setStatus(payload);
    }).then(unlisten => {
      if (mounted) dispose = unlisten;
      else unlisten();
    }).catch(() => {});
    void workspaceRpc<CloudStatusSnapshotView>("cloud_status_get").catch(() => null).then(next => {
      if (mounted && !receivedUpdate) setStatus(next);
    });
    return () => { mounted = false; dispose?.(); };
  }, []);

  const device = status?.signedIn && status.workstationId
    ? otherComputers(status).find(d => d.deviceId === status.workstationId)
    : undefined;
  if (status === undefined) return <p className="settings-note" role="status">{tr("正在确认目标电脑…", "Checking the selected computer…")}</p>;
  if (status?.personalCloudEnabled === false) return (
    <SettingsGroup>
      <SettingsRow label={tr("远程访问需开通个人云服务", "Remote access requires personal cloud")}
        description={tr("本机备份和恢复仍可在电脑上使用。", "Local backup and restore are available on the computer.")}>
        {props.onOpenServices && <Button variant="filled" size="small" onClick={props.onOpenServices}>{tr("查看权益", "View benefits")}</Button>}
      </SettingsRow>
    </SettingsGroup>
  );
  if (!device?.online) return (
    <SettingsGroup>
      <SettingsRow
        label={device
          ? tr("「{name}」已离线", "“{name}” is offline", {name: deviceDisplayName(device) || device.deviceId})
          : tr("请先选择一台在线电脑", "Select an online computer first")}
        description={tr(
          "备份和同步设置保存在各台电脑上。请打开目标电脑上的 Keyline，或直接在该电脑的「设置 → 备份与恢复」中操作。",
          "Backups and sync settings belong to each computer. Open Keyline on the target computer or use Settings → Backup & Restore there.",
        )}
      />
    </SettingsGroup>
  );
  // A file chosen for one computer must never be restored on another after a switch.
  return <DeviceBackupPreferences key={JSON.stringify([status?.user?.id, device.deviceId])} {...props} device={device} />;
}

function DeviceBackupPreferences({ location, cloudInactive, onOpenAccount, onOpenServices, device }: BackupPageProps & { device?: CloudDeviceView }) {
  const { tr } = useI18n();
  const targetDeviceId = device?.deviceId;
  const remoteName = device && (deviceDisplayName(device) || device.deviceId);
  const backupRpc = useCallback(<T,>(method: string, args: Record<string, unknown> = {}) => {
    const scoped = targetDeviceId && method.startsWith("workspace_") ? { ...args, targetDeviceId } : args;
    return workspaceRpc<T>(method, scoped);
  }, [targetDeviceId]);
  const [syncOpen, setSyncOpen] = useState(location?.target === "backup-sync");
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const syncToggle = useRef<HTMLButtonElement>(null);
  const loadedSync = !!syncStatus;
  useEffect(() => {
    if (syncOpen && loadedSync) syncToggle.current?.scrollIntoView({block: "start"});
  }, [syncOpen, loadedSync]);
  useEffect(() => {
    if (location?.target === "backup-sync") setSyncOpen(true);
  }, [location]);
  const [busy, setBusy] = useState(false);
  const showNotice = useNotice();
  const [error, setError] = useState("");
  const [includeToolData, setIncludeToolData] = useState(false);
  const [includeBrowserLibrary, setIncludeBrowserLibrary] = useState(!device);
  const [exportPassphrase, setExportPassphrase] = useState("");
  const [pendingPayload, setPendingPayload] = useState<{ base64?: string; json?: string } | null>(null);
  const [pendingSummary, setPendingSummary] = useState<FullBackupInspection | null>(null);
  const [restoreConflictMode, setRestoreConflictMode] = useState<"merge_new" | "overwrite">("merge_new");
  const [restorePassphrase, setRestorePassphrase] = useState("");

  const [snapshots, setSnapshots] = useState<LocalSnapshotSummary[]>([]);
  const [pendingSnapshot, setPendingSnapshot] = useState<{id: string; action: "restore" | "delete"} | null>(null);
  const [showAllSnapshots, setShowAllSnapshots] = useState(false);
  const [exportOptionsOpen, setExportOptionsOpen] = useState(false);
  const [snapshotConfig, setSnapshotConfig] = useState<WorkspaceBackupSyncConfig | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [snapshotError, setSnapshotError] = useState(false);
  const loadSnapshots = useCallback(async () => {
    setSnapshotError(false);
    try {
      const { snapshots, config } = await backupRpc<{ snapshots: LocalSnapshotSummary[]; config: WorkspaceBackupSyncConfig }>("workspace_snapshots_list");
      setSnapshots(snapshots ?? []);
      setSnapshotConfig(config ?? null);
      setSnapshotError(!config);
    } catch {
      setSnapshotError(true);
    }
  }, [backupRpc]);
  useEffect(() => { void loadSnapshots(); }, [loadSnapshots]);

  const handleExportV2 = async () => {
    if (busy) return;
    if (exportPassphrase.trim() && exportPassphrase.trim().length < 6) {
      setError(tr("加密口令长度至少需要 6 个字符。", "Encryption passphrase must be at least 6 characters."));
      return;
    }
    setBusy(true);
    setError("");
    showNotice("");
    try {
      const res = await backupRpc<{
        filename: string;
        base64: string;
        sizeBytes: number;
        manifest: { counts: BackupV2Counts; hasEncryptedSecrets: boolean };
      }>("workspace_backup_export_v2", {
        includeToolData,
        ...(includeBrowserLibrary ? { browserLibrary: readBrowserLibraryForBackup() } : {}),
        ...(exportPassphrase.trim() ? { passphrase: exportPassphrase.trim() } : {}),
      });
      downloadZip(res);
      setExportPassphrase("");
      showNotice(
        tr(
          "已导出完整归档 {filename}（{size} · {counts}；{secretStatus}）。",
          "Exported full archive {filename} ({size} · {counts}; {secretStatus}).",
          {
            filename: res.filename,
            size: formatBytesShort(res.sizeBytes),
            counts: summarizeV2Counts(res.manifest.counts, tr),
            secretStatus: res.manifest.hasEncryptedSecrets
              ? tr("含 AES-256 加密凭据", "includes AES-256 encrypted secrets")
              : tr("已脱敏，不含密钥", "redacted, no secrets included"),
          },
        ),
      );
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("导出完整备份失败。", "Failed to export full backup."));
    } finally {
      setBusy(false);
    }
  };

  const handleFileSelected = async (file: File | undefined) => {
    if (!file || busy) return;
    setBusy(true);
    setRestoreConflictMode("merge_new");
    setError("");
    showNotice("");
    setRestorePassphrase("");
    try {
      const isJson = file.name.toLowerCase().endsWith(".json");
      const payload = isJson
        ? { json: await file.text() }
        : { base64: arrayBufferToBase64(await file.arrayBuffer()) };
      const summary = await backupRpc<FullBackupInspection>("workspace_backup_inspect_v2", payload);
      setPendingPayload(payload);
      setPendingSummary(summary);
    } catch (failure) {
      setPendingPayload(null);
      setPendingSummary(null);
      setError(typeof failure === "string" ? failure : tr("备份文件校验失败。", "Failed to verify backup file."));
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmRestore = async () => {
    if (!pendingPayload || busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await backupRpc<{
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
      if (!device && res.browserLibrary) {
        try {
          window.localStorage.setItem(BROWSER_LIBRARY_STORAGE_KEY, JSON.stringify(res.browserLibrary));
        } catch { /* ignore */ }
      }
      setPendingPayload(null);
      setPendingSummary(null);
      setRestorePassphrase("");
      const warnText = res.warnings.length
        ? tr("（注意：{warnings}）", " (Note: {warnings})", { warnings: res.warnings.join(tr("；", "; ")) })
        : "";
      showNotice(
        tr(
          "恢复完成：新增 {restored}；跳过 {skipped} 项。{warn}",
          "Restore complete: added {restored}; skipped {skipped}.{warn}",
          {
            restored: summarizeV2Counts(res.restored, tr),
            skipped: res.skipped,
            warn: warnText,
          },
        ),
        { tone: warnText ? "warn" : "success" },
      );
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("恢复备份失败。", "Failed to restore backup."));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateSnapshot = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await backupRpc<{ snapshot: LocalSnapshotSummary; snapshots: LocalSnapshotSummary[] }>(
        "workspace_snapshot_create",
        { reason: "manual", includeToolData },
      );
      setSnapshots(res.snapshots);
      showNotice(
        tr(
          "已创建本地快照 {filename}（{size}）。",
          "Created local snapshot {filename} ({size}).",
          { filename: res.snapshot.filename, size: formatBytesShort(res.snapshot.sizeBytes) },
        ),
      );
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("创建本地快照失败。", "Failed to create local snapshot."));
    } finally {
      setBusy(false);
    }
  };

  const handleRestoreSnapshot = async (snapshotId: string) => {
    if (busy) return;
    setPendingSnapshot(null);
    setBusy(true);
    setError("");
    try {
      const res = await backupRpc<{ restored: BackupV2Counts; skipped: number }>(
        "workspace_snapshot_restore",
        { snapshotId, conflictMode: "merge_new" },
      );
      showNotice(
        tr(
          "快照恢复完成：新增 {restored}（跳过 {skipped} 项）。",
          "Snapshot restored: added {restored} (skipped {skipped}).",
          { restored: summarizeV2Counts(res.restored, tr), skipped: res.skipped },
        ),
      );
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("恢复快照失败。", "Failed to restore snapshot."));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSnapshot = async (snapshotId: string) => {
    if (busy) return;
    setPendingSnapshot(null);
    setBusy(true);
    setError("");
    try {
      const res = await backupRpc<{ snapshots: LocalSnapshotSummary[] }>("workspace_snapshot_delete", { snapshotId });
      setSnapshots(res.snapshots);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("删除快照失败。", "Failed to delete snapshot."));
    } finally {
      setBusy(false);
    }
  };

  const patchSnapshotConfig = async (patch: Pick<WorkspaceBackupSyncConfig, "autoSnapshotEnabled">) => {
    try {
      const next = await backupRpc<WorkspaceBackupSyncConfig>("workspace_sync_config_update", { config: patch });
      setSnapshotConfig(next);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("保存快照设置失败。", "Failed to save snapshot settings."));
    }
  };

  const visibleSnapshots = showAllSnapshots ? snapshots : snapshots.slice(0, 1);
  const sync = syncStatus ?? snapshotConfig;
  const syncActive = sync?.provider && sync.provider !== "none";
  const counts = pendingSummary?.counts;
  const hasAutomations = counts && (counts.schedules || counts.watchers || counts.githubWatchers || counts.connectors);
  const canChooseFile = !device || (typeof File !== "undefined" && typeof File.prototype.arrayBuffer === "function");

  return (
    <section className="settings-page sync-page">
      {remoteName && (
        <p className="settings-note" role="status">
          {tr(
            "导出文件会下载到当前浏览器。恢复和设置更改会应用到「{name}」。备份书签或处理密钥，请在该电脑的桌面端操作。",
            "Managing “{name}”. Exports download to this browser. Restores and settings changes apply to the selected computer. Use its desktop app for bookmarks and credentials.",
            {name: remoteName},
          )}
        </p>
      )}
      <SettingsGroup data-settings-target="backup-manual" title={tr("换机与手动备份", "Migration & Manual Backup")}>
        <SettingsRow
          label={tr("从原电脑导出", "Export from the original computer")}
          description={tr("备份 Keyline 中的伙伴、项目记录、记忆、文档和设置。项目目录里的文件需要另行复制。", "Back up partners, project records, memories, documents and settings. Copy files in project folders separately.")}
        >
          <div className="sync-inline-controls">
            <Button variant="text" size="small" onClick={() => setExportOptionsOpen((v) => !v)}>
              {exportOptionsOpen ? tr("收起选项", "Hide Options") : tr("更多选项", "More Options")}
            </Button>
            <Button variant="filled" size="small" disabled={busy} onClick={() => void handleExportV2()}>
              {tr("导出备份", "Export Backup")}
            </Button>
          </div>
        </SettingsRow>
        {exportOptionsOpen && (
          <>
            <SettingsRow
              label={tr("一并备份小工具本地数据", "Include Micro-Tool local data")}
              description={tr("附带不超过 10 MB 的小工具持久化数据。", "Includes persistent Micro-Tool data up to 10 MB.")}
            >
              <SettingsSwitch checked={includeToolData} onChange={(e) => setIncludeToolData(e.target.checked)} />
            </SettingsRow>
            {!device && (
              <>
                <SettingsRow
                  label={tr("一并备份浏览器书签", "Include browser bookmarks")}
                  description={tr("包含内置浏览器的书签与常用站点。", "Includes built-in browser bookmarks and favorite sites.")}
                >
                  <SettingsSwitch checked={includeBrowserLibrary} onChange={(e) => setIncludeBrowserLibrary(e.target.checked)} />
                </SettingsRow>
                <SettingsRow
                  label={tr("备份加密密码（可选）", "Backup encryption passphrase (optional)")}
                  description={tr("填写后将加密打包第三方连接密钥；留空则不包含任何密钥。", "Encrypts and includes third-party connection secrets when set; leave blank to omit all secrets.")}
                >
                  <SettingsInput
                    type="password"
                    value={exportPassphrase}
                    onChange={(e) => setExportPassphrase(e.target.value)}
                    placeholder={tr("留空则不包含密钥", "Leave blank to omit secrets")}
                    className="sync-input-medium"
                  />
                </SettingsRow>
              </>
            )}
          </>
        )}
        <SettingsRow
          label={tr("在新电脑上导入", "Import on the new computer")}
          description={canChooseFile
            ? tr("选择 .keyline-backup 或旧版 .json 文件，预览后确认恢复。换机后请检查本机路径、执行引擎和登录状态。", "Preview a .keyline-backup or legacy .json file before restoring. Check local paths, runtimes and sign-ins after migration.")
            : tr("此浏览器无法读取备份文件。请在「{name}」的桌面端导入。", "This browser cannot read backups. Import on “{name}” in Keyline Desktop.", {name: remoteName ?? ""})}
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
            disabled={busy || !canChooseFile}
            onClick={() => fileInputRef.current?.click()}
          >
            {tr("选择备份文件…", "Choose Backup File…")}
          </Button>
        </SettingsRow>
        {pendingSummary && (
          <div style={{ padding: "10px 14px", borderTop: "1px solid var(--settings-separator)" }}>
            <div style={{ fontSize: 12.5, marginBottom: 8 }}>
              {tr(
                "已读取备份文件（导出于 {time}）：{counts}",
                "Backup loaded (exported {time}): {counts}",
                {
                  time: new Date(pendingSummary.exportedAt).toLocaleString(getIntlLocale()),
                  counts: summarizeV2Counts(pendingSummary.counts, tr),
                },
              )}
            </div>
            {Boolean(hasAutomations) && (
              <p className="settings-note">
                {tr(
                  "这份备份含自动化或外部连接。换机时请先暂停原电脑上的相关任务和连接，避免两台电脑重复执行。",
                  "This backup includes automations or external connections. When migrating, pause them on the original computer first to avoid duplicate runs.",
                )}
              </p>
            )}
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, marginBottom: 8 }}>
              <SettingsSelect
                value={restoreConflictMode}
                selectedLabel={restoreConflictMode === "overwrite"
                  ? tr("覆盖更新同名项", "Overwrite existing items")
                  : tr("仅补充新增（保留已有数据）", "Add new only (keep existing items)")}
                onChange={(e) => setRestoreConflictMode(e.target.value === "overwrite" ? "overwrite" : "merge_new")}
              >
                <option value="merge_new">{tr("仅补充新增（保留已有数据）", "Add new only (keep existing items)")}</option>
                <option value="overwrite">{tr("覆盖更新同名项", "Overwrite existing items")}</option>
              </SettingsSelect>
              {pendingSummary.requiresPassphrase && remoteName && (
                <span>{tr("网页恢复会跳过密钥。要恢复密钥，请在「{name}」的桌面端导入。", "Web restores skip secrets. To restore secrets, import on “{name}” in Keyline Desktop.", {name: remoteName})}</span>
              )}
              {pendingSummary.requiresPassphrase && !device && (
                <SettingsInput
                  type="password"
                  value={restorePassphrase}
                  onChange={(e) => setRestorePassphrase(e.target.value)}
                  placeholder={tr("备份密码（留空跳过密钥）", "Backup passphrase (leave blank to skip secrets)")}
                  className="sync-input-medium"
                />
              )}
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <Button variant="filled" size="small" disabled={busy} onClick={() => void handleConfirmRestore()}>
                {remoteName
                  ? tr("恢复到「{name}」", "Restore to “{name}”", {name: remoteName})
                  : tr("确认恢复", "Confirm Restore")}
              </Button>
              <Button
                variant="text"
                size="small"
                disabled={busy}
                onClick={() => {
                  setPendingPayload(null);
                  setPendingSummary(null);
                  setRestorePassphrase("");
                }}
              >
                {tr("取消", "Cancel")}
              </Button>
            </div>
          </div>
        )}
      </SettingsGroup>

      <SettingsGroup
        data-settings-target="backup-auto"
        title={remoteName ? tr("「{name}」的自动备份", "Automatic backups on “{name}”", {name: remoteName}) : tr("本机自动备份", "Automatic Local Backups")}
        actions={snapshots.length > 1 ? (
          <Button variant="text" size="small" onClick={() => setShowAllSnapshots((v) => !v)}>
            {showAllSnapshots
              ? tr("收起历史", "Hide History")
              : tr("查看全部 {count} 份", "View all {count}", { count: snapshots.length })}
          </Button>
        ) : undefined}
      >
        <SettingsRow
          label={tr("自动保存快照", "Save snapshots automatically")}
          description={snapshotConfig
            ? [
              tr("每 {hours} 小时在这台电脑上保存一次，最多保留 {keep} 份。", "Save a snapshot on this computer every {hours} hours, keeping up to {keep}.", {
                hours: snapshotConfig.autoSnapshotIntervalHours, keep: snapshotConfig.autoSnapshotKeepCount,
              }),
              snapshotConfig.lastSnapshotAt && tr("上次备份：{time}", "Last backup: {time}", {time: new Date(snapshotConfig.lastSnapshotAt).toLocaleString(getIntlLocale())}),
            ].filter(Boolean).join(" ")
            : snapshotError
              ? tr("未能读取快照设置。", "Could not load snapshot settings.")
              : tr("正在读取快照设置…", "Loading snapshot settings…")}
        >
          <div className="sync-inline-controls">
            {snapshotConfig && (
              <SettingsSwitch
                aria-label={tr("自动保存快照", "Save snapshots automatically")}
                checked={snapshotConfig.autoSnapshotEnabled}
                onChange={(e) => void patchSnapshotConfig({ autoSnapshotEnabled: e.target.checked })}
              />
            )}
            {snapshotError && <Button variant="text" size="small" onClick={() => void loadSnapshots()}>{tr("重试", "Retry")}</Button>}
            <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleCreateSnapshot()}>
              {tr("立即留档", "Snapshot Now")}
            </Button>
          </div>
        </SettingsRow>
        {visibleSnapshots.map((snap) => {
          const action = pendingSnapshot?.id === snap.id && pendingSnapshot.action;
          const name = remoteName || tr("本机", "this computer");
          return (
            <SettingsRow
              key={snap.id}
              label={new Date(snap.createdAt).toLocaleString(getIntlLocale())}
              description={action === "delete"
                ? tr("删除「{name}」上的这份快照？", "Delete this snapshot from “{name}”?", {name})
                : action === "restore"
                  ? tr("将快照中的新数据恢复到「{name}」？已有项目会保留。", "Restore new items from this snapshot to “{name}”? Existing items will be kept.", {name})
                  : `${formatBytesShort(snap.sizeBytes)}${snap.counts ? ` · ${summarizeV2Counts(snap.counts, tr)}` : ""}`}
            >
              <div className="sync-inline-controls">
                {action ? (
                  <>
                    <Button variant="capsule" size="small" disabled={busy}
                      onClick={() => void (action === "delete" ? handleDeleteSnapshot(snap.id) : handleRestoreSnapshot(snap.id))}>
                      {action === "delete" ? tr("确认删除", "Confirm Delete") : tr("确认恢复", "Confirm Restore")}
                    </Button>
                    <Button variant="text" size="small" disabled={busy} onClick={() => setPendingSnapshot(null)}>
                      {tr("取消", "Cancel")}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button variant="capsule" size="small" disabled={busy} onClick={() => setPendingSnapshot({id: snap.id, action: "restore"})}>
                      {tr("恢复", "Restore")}
                    </Button>
                    <Button variant="text" size="small" disabled={busy} onClick={() => setPendingSnapshot({id: snap.id, action: "delete"})}>
                      {tr("删除", "Delete")}
                    </Button>
                  </>
                )}
              </div>
            </SettingsRow>
          );
        })}
      </SettingsGroup>

      <SettingsGroup data-settings-target="backup-sync">
        <button
          type="button"
          className="sync-disclosure-trigger"
          ref={syncToggle}
          aria-expanded={syncOpen}
          onClick={() => setSyncOpen(open => !open)}
        >
          <div className="sync-disclosure-copy">
            <span className="settings-row-label">{tr("双向同步（高级）", "Two-way Sync (Advanced)")}</span>
            <span className="settings-row-description">
              {cloudInactive && sync?.provider === "keyline_cloud"
                ? tr("同步已暂停，请开通个人云服务。", "Sync paused. Activate personal cloud to resume.")
                : syncActive ? [
                getProviderTitle(sync.provider),
                sync.autoSyncEnabled ? tr("自动同步已开启", "Automatic sync on") : tr("手动同步", "Manual sync"),
                sync.lastSyncStatus === "error" && tr("上次同步失败", "Last sync failed"),
              ].filter(Boolean).join(" · ") : tr(
                "在多台电脑间合并资料。换机和远程访问都无需开启。",
                "Merge data across computers. Migration and remote access work without sync.",
              )}
            </span>
          </div>
          <svg className={`sync-chevron${syncOpen ? " is-open" : ""}`} width="14" height="14" viewBox="0 0 16 16"
            fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m6 3.8 4.2 4.2L6 12.2" />
          </svg>
        </button>
      </SettingsGroup>
      {syncOpen && (
        <Suspense fallback={<p className="settings-note" role="status">{tr("正在读取同步设置…", "Loading sync settings…")}</p>}>
          <CloudSyncPreferences workspaceRpc={backupRpc} remoteName={remoteName} onOpenAccount={onOpenAccount} onOpenServices={onOpenServices} onStatusChange={setSyncStatus} />
        </Suspense>
      )}

      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}
    </section>
  );
}
