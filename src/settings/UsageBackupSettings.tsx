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

interface BackupSummary {
  schemaVersion: number;
  exportedAt: number;
  redactedSecrets: boolean;
  counts: {
    organizations: number;
    projects: number;
    agents: number;
    playbooks: number;
    schedules: number;
    watchers: number;
    microTools: number;
  };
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
    </section>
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

export function BackupAndDeeplinkPreferences() {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [pendingJson, setPendingJson] = useState<string | null>(null);
  const [pendingSummary, setPendingSummary] = useState<BackupSummary | null>(null);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleExport = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await workspaceRpc<{ filename: string; json: string; summary: BackupSummary }>(
        "workspace_backup_export",
      );
      const blob = new Blob([res.json], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = res.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      const c = res.summary.counts;
      setNotice(
        `已导出脱敏备份 ${res.filename}（${c.projects} 个项目、${c.agents} 位伙伴、${c.playbooks} 个常用流程、${c.schedules} 条定时、${c.watchers} 条监听、${c.microTools} 个小工具；已自动剔除密钥与令牌）。`,
      );
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "导出备份失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleFileSelected = async (file: File | undefined) => {
    if (!file) return;
    setError("");
    setNotice("");
    try {
      const text = await file.text();
      const summary = await workspaceRpc<BackupSummary>("workspace_backup_inspect", { json: text });
      setPendingJson(text);
      setPendingSummary(summary);
    } catch (failure) {
      setPendingJson(null);
      setPendingSummary(null);
      setError(typeof failure === "string" ? failure : "备份文件校验失败。");
    }
  };

  const handleConfirmRestore = async () => {
    if (!pendingJson || busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await workspaceRpc<{
        restored: {
          organizations: number;
          projects: number;
          agents: number;
          playbooks: number;
          schedules: number;
          watchers: number;
          microTools: number;
        };
        skipped: number;
      }>("workspace_backup_restore", { json: pendingJson });
      const r = res.restored;
      setPendingJson(null);
      setPendingSummary(null);
      setNotice(
        `恢复完成：新增 ${r.projects} 个项目、${r.agents} 位伙伴、${r.playbooks} 个流程、${r.schedules} 条定时、${r.watchers} 条监听、${r.microTools} 个小工具（跳过 ${res.skipped} 项已存在配置）。`,
      );
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "恢复备份失败。");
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

  return (
    <section className="settings-page">
      <SettingsGroup>
        <SettingsHeading title="一键脱敏备份与跨机迁移" />
        <SettingsRow
          label="导出当前工作区配置"
          description="打包组织、项目、伙伴、常用流程、定时/监听规则与自建 0-Token 小工具；自动剔除所有 API Key、Token 与登录凭证。"
        >
          <Button variant="filled" size="small" disabled={busy} onClick={() => void handleExport()}>
            {busy ? "导出中…" : "导出备份 (.json)"}
          </Button>
        </SettingsRow>
        <SettingsRow
          label="从备份文件合并恢复"
          description="安全增量导入：仅补充当前不存在的项目、伙伴、流程与小工具，不会覆盖或删除已有数据。"
        >
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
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
              已解析备份（导出于 {new Date(pendingSummary.exportedAt).toLocaleString()}）：
              {pendingSummary.counts.projects} 项目 · {pendingSummary.counts.agents} 伙伴 ·{" "}
              {pendingSummary.counts.playbooks} 流程 · {pendingSummary.counts.schedules} 定时 ·{" "}
              {pendingSummary.counts.watchers} 监听 · {pendingSummary.counts.microTools} 小工具
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <Button variant="filled" size="small" disabled={busy} onClick={() => void handleConfirmRestore()}>
                {busy ? "恢复中…" : "确认合并恢复"}
              </Button>
              <Button
                variant="text"
                size="small"
                disabled={busy}
                onClick={() => {
                  setPendingJson(null);
                  setPendingSummary(null);
                }}
              >
                取消
              </Button>
            </div>
          </div>
        )}
      </SettingsGroup>

      {notice && <p className="settings-note" role="status">{notice}</p>}
      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}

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
