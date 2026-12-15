import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import { SettingsGroup, SettingsHeading, SettingsRow } from "./controls";

function workspaceRpc<T>(method: string, args: Record<string, unknown> = {}) {
  return invoke<T>("agent_workspace_rpc", { method, args });
}

interface OsSandboxSettingsView {
  enabled: boolean;
  applyToCliRuntimes: boolean;
  applyToMicroTools: boolean;
  protectSensitivePaths: boolean;
  networkPolicyForMicroTools: "allow" | "localhost_only" | "deny";
  extraDeniedPaths: string[];
  extraAllowedWritePaths: string[];
  supported: boolean;
  platform: string;
}

interface AuditEvent {
  id: string;
  createdAt: number;
  category: string;
  action: string;
  actorType: string;
  actorName?: string;
  actorId?: string;
  target?: string;
  riskLevel: "low" | "medium" | "high" | "critical";
  outcome: "allowed" | "denied" | "approved" | "rejected" | "error";
  detail: Record<string, unknown>;
}

interface AuditSummary {
  days: number;
  total: number;
  highRiskCount: number;
  deniedOrRejectedCount: number;
  byCategory: Record<string, number>;
}

interface McpElicitationGrantView {
  id: string;
  serverName: string;
  exactKey: string;
  toolName?: string;
  messagePreview?: string;
  createdAt: number;
}

interface RuntimeCommandGrantView {
  id: string;
  exactKey: string;
  actionKind: string;
  label: string;
  requiredTargets: string[];
  engine?: string;
  commandPreview?: string;
  createdAt: number;
}

const GRANT_ACTION_KIND_LABELS: Record<string, string> = {
  external_send: "外部发送",
  destructive_command: "命令执行",
  outside_cwd_write: "工作区外写入",
  extension_write: "扩展配置写入",
  system_change: "权限与系统变更",
};

const CATEGORY_LABELS: Record<string, string> = {
  secret_access: "密钥访问",
  capability_grant: "权限开通",
  approval: "人工审批",
  subprocess_exec: "子进程执行",
  external_send: "外部发送",
  file_write: "文件写入",
  browser_takeover: "浏览器接管",
  sandbox_policy: "沙箱策略",
  backup_sync: "备份同步",
  budget_guardrail: "预算护栏",
  review: "交叉评审",
  memory_governance: "记忆治理",
};

const RISK_COLORS: Record<string, string> = {
  low: "#64748b",
  medium: "var(--keyline-status-warning, #f59e0b)",
  high: "var(--keyline-status-error, #ef4444)",
  critical: "var(--keyline-status-error, #ef4444)",
};

export function SecurityAuditSettings() {
  const [sandbox, setSandbox] = useState<OsSandboxSettingsView | null>(null);
  const [mcpGrants, setMcpGrants] = useState<McpElicitationGrantView[]>([]);
  const [commandGrants, setCommandGrants] = useState<RuntimeCommandGrantView[]>([]);
  const [summary, setSummary] = useState<AuditSummary | null>(null);
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [categoryFilter, setCategoryFilter] = useState("");
  const [riskFilter, setRiskFilter] = useState("");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const loadAll = useCallback(async () => {
    setBusy(true);
    setError("");
    try {
      const [sb, grantsRes, cmdGrantsRes, sum, listRes] = await Promise.all([
        workspaceRpc<OsSandboxSettingsView>("os_sandbox_settings_get"),
        workspaceRpc<{ grants: McpElicitationGrantView[] }>("mcp_elicitation_grants_list").catch(() => ({ grants: [] })),
        workspaceRpc<{ grants: RuntimeCommandGrantView[] }>("runtime_command_grants_list").catch(() => ({ grants: [] })),
        workspaceRpc<AuditSummary>("audit_trail_summary", { days: 30 }),
        workspaceRpc<{ events: AuditEvent[] }>("audit_trail_list", {
          ...(categoryFilter ? { category: categoryFilter } : {}),
          ...(riskFilter ? { riskLevel: riskFilter } : {}),
          ...(query.trim() ? { query: query.trim() } : {}),
          limit: 80,
        }),
      ]);
      setSandbox(sb);
      setMcpGrants(grantsRes.grants ?? []);
      setCommandGrants(cmdGrantsRes.grants ?? []);
      setSummary(sum);
      setEvents(listRes.events ?? []);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "读取安全与审计配置失败。");
    } finally {
      setBusy(false);
    }
  }, [categoryFilter, riskFilter, query]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const updateSandbox = async (patch: Partial<OsSandboxSettingsView>) => {
    setError("");
    try {
      const next = await workspaceRpc<OsSandboxSettingsView>("os_sandbox_settings_update", { settings: patch });
      setSandbox(next);
      setNotice("OS 级硬沙箱策略已更新并写入审计日志。");
      void loadAll();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "更新沙箱策略失败。");
    }
  };

  const handleExport = async (format: "json" | "csv") => {
    setBusy(true);
    setError("");
    try {
      const res = await workspaceRpc<{ filename: string; content: string }>("audit_trail_export", {
        format,
        ...(categoryFilter ? { category: categoryFilter } : {}),
        ...(riskFilter ? { riskLevel: riskFilter } : {}),
        ...(query.trim() ? { query: query.trim() } : {}),
      });
      const blob = new Blob([res.content], {
        type: format === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = res.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setNotice(`已导出审计日志 ${res.filename}。`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "导出审计日志失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleClearOld = async () => {
    setBusy(true);
    try {
      const res = await workspaceRpc<{ removed: number }>("audit_trail_clear", { olderThanDays: 30 });
      setNotice(`已清理 30 天前的 ${res.removed} 条历史审计记录。`);
      await loadAll();
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeMcpGrant = async (grant: McpElicitationGrantView) => {
    setBusy(true);
    setError("");
    try {
      const res = await workspaceRpc<{ removed: boolean; grants: McpElicitationGrantView[] }>(
        "mcp_elicitation_grant_revoke",
        { id: grant.id },
      );
      setMcpGrants(res.grants ?? []);
      setNotice(`已撤销 MCP 服务「${grant.serverName}」的始终允许授权。`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "撤销 MCP 授权失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleClearMcpGrants = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await workspaceRpc<{ removed: number; grants: McpElicitationGrantView[] }>(
        "mcp_elicitation_grants_clear",
      );
      setMcpGrants(res.grants ?? []);
      setNotice(`已清空 ${res.removed} 条 MCP 始终允许授权（同时已重置当前会话放行缓存）。`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "清空 MCP 授权失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeCommandGrant = async (grant: RuntimeCommandGrantView) => {
    setBusy(true);
    setError("");
    try {
      const res = await workspaceRpc<{ removed: boolean; grants: RuntimeCommandGrantView[] }>(
        "runtime_command_grant_revoke",
        { id: grant.id },
      );
      setCommandGrants(res.grants ?? []);
      setNotice(`已撤销命令规则「${grant.label}」的始终允许授权。`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "撤销命令授权失败。");
    } finally {
      setBusy(false);
    }
  };

  const handleClearCommandGrants = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await workspaceRpc<{ removed: number; grants: RuntimeCommandGrantView[] }>(
        "runtime_command_grants_clear",
      );
      setCommandGrants(res.grants ?? []);
      setNotice(`已清空 ${res.removed} 条命令/外发始终允许授权（同时已重置当前会话放行缓存）。`);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : "清空命令授权失败。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-page">
      {sandbox && (
        <SettingsGroup>
          <SettingsHeading title="OS 级硬沙箱封装（macOS Seatbelt）" />
          <SettingsRow
            label="启用内核级子进程沙箱"
            description={sandbox.supported
              ? "通过 macOS sandbox-exec 在系统内核层兜底隔离外部 CLI 与微工具子进程，默认阻断 ~/.ssh、~/.aws、钥匙串和浏览器 Cookie 越界访问。"
              : `当前平台（${sandbox.platform}）未检测到 macOS Seatbelt，将自动回退至 Node --permission 与引擎级安全模式。`}
          >
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={sandbox.enabled}
                onChange={(e) => void updateSandbox({ enabled: e.target.checked })}
              />
              {sandbox.enabled ? "已启用" : "已停用"}
            </label>
          </SettingsRow>
          <SettingsRow
            label="拦截高敏凭据目录"
            description="强制禁止子进程读取或写入 ~/.ssh、~/.aws、~/.gnupg、~/.kube、Keychains 与浏览器 Cookie/Login Data。"
          >
            <input
              type="checkbox"
              checked={sandbox.protectSensitivePaths}
              disabled={!sandbox.enabled}
              onChange={(e) => void updateSandbox({ protectSensitivePaths: e.target.checked })}
            />
          </SettingsRow>
          <SettingsRow
            label="覆盖外部 CLI 引擎子进程"
            description="按伙伴的执行安全模式（readonly / workspace_write 等）自动收紧 CLI 进程写入范围。"
          >
            <input
              type="checkbox"
              checked={sandbox.applyToCliRuntimes}
              disabled={!sandbox.enabled}
              onChange={(e) => void updateSandbox({ applyToCliRuntimes: e.target.checked })}
            />
          </SettingsRow>
          <SettingsRow
            label="覆盖微工具 process:exec 子进程"
            description="对 Python/CLI 微工具白名单子进程施加 OS 级只读/目录与出站网络策略。"
          >
            <input
              type="checkbox"
              checked={sandbox.applyToMicroTools}
              disabled={!sandbox.enabled}
              onChange={(e) => void updateSandbox({ applyToMicroTools: e.target.checked })}
            />
          </SettingsRow>
          <SettingsRow
            label="微工具默认出站网络策略"
            description="当微工具未声明 net:read / net:write 权限时的内核级出站网络约束。"
          >
            <select
              value={sandbox.networkPolicyForMicroTools}
              disabled={!sandbox.enabled}
              onChange={(e) => void updateSandbox({
                networkPolicyForMicroTools: e.target.value as OsSandboxSettingsView["networkPolicyForMicroTools"],
              })}
              style={{ fontSize: 12, padding: "4px 8px" }}
            >
              <option value="allow">按清单权限放行</option>
              <option value="localhost_only">仅允许本机回环 (localhost)</option>
              <option value="deny">完全断网 (离线隔离)</option>
            </select>
          </SettingsRow>
        </SettingsGroup>
      )}

      <SettingsGroup>
        <SettingsHeading title="已记住的 MCP 服务授权（始终允许）" />
        {mcpGrants.length === 0 ? (
          <SettingsRow
            label="暂无已保存的 MCP 始终允许规则"
            description="在对话或事项审批卡片中对 MCP 服务（如 cua_repl）点击「始终允许」后，规则会显示在此处并可随时撤销。"
          />
        ) : (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 14px" }}>
              <span style={{ fontSize: 12, opacity: 0.72 }}>共 {mcpGrants.length} 条持久授权（跨会话生效）</span>
              <Button variant="text" size="small" disabled={busy} onClick={() => void handleClearMcpGrants()}>
                全部撤销
              </Button>
            </div>
            {mcpGrants.map((grant) => (
              <SettingsRow
                key={grant.id}
                label={grant.toolName ? `${grant.serverName} · ${grant.toolName}` : grant.serverName}
                description={`${grant.messagePreview || grant.exactKey} · 授权于 ${new Date(grant.createdAt).toLocaleString()}`}
              >
                <Button
                  variant="capsule"
                  size="small"
                  disabled={busy}
                  onClick={() => void handleRevokeMcpGrant(grant)}
                >
                  撤销
                </Button>
              </SettingsRow>
            ))}
          </>
        )}
      </SettingsGroup>

      <SettingsGroup>
        <SettingsHeading title="已记住的命令与外发授权（始终允许）" />
        {commandGrants.length === 0 ? (
          <SettingsRow
            label="暂无已保存的命令始终允许规则"
            description="在对话或事项审批卡片中对命令或 CLI 外发工具（如 lark-cli）点击「始终允许」后，规则会显示在此处并可随时撤销。高危破坏性命令永远不会被记住。"
          />
        ) : (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 14px" }}>
              <span style={{ fontSize: 12, opacity: 0.72 }}>共 {commandGrants.length} 条持久命令授权（跨会话生效）</span>
              <Button variant="text" size="small" disabled={busy} onClick={() => void handleClearCommandGrants()}>
                全部撤销
              </Button>
            </div>
            {commandGrants.map((grant) => (
              <SettingsRow
                key={grant.id}
                label={`${GRANT_ACTION_KIND_LABELS[grant.actionKind] ?? grant.actionKind} · ${grant.label}`}
                description={`${grant.engine ? `${grant.engine} · ` : ""}${grant.commandPreview || grant.exactKey} · 授权于 ${new Date(grant.createdAt).toLocaleString()}`}
              >
                <Button
                  variant="capsule"
                  size="small"
                  disabled={busy}
                  onClick={() => void handleRevokeCommandGrant(grant)}
                >
                  撤销
                </Button>
              </SettingsRow>
            ))}
          </>
        )}
      </SettingsGroup>

      {summary && (
        <SettingsGroup>
          <SettingsHeading title="近 30 天安全审计总览" />
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 10, padding: "10px 14px" }}>
            <div>
              <div style={{ fontSize: 12, opacity: 0.65 }}>审计事件总数</div>
              <div style={{ fontSize: 20, fontWeight: 600 }}>{summary.total}</div>
            </div>
            <div>
              <div style={{ fontSize: 12, opacity: 0.65 }}>高风险事件</div>
              <div style={{ fontSize: 20, fontWeight: 600, color: summary.highRiskCount > 0 ? "var(--keyline-status-error, #ef4444)" : undefined }}>
                {summary.highRiskCount}
              </div>
            </div>
            <div>
              <div style={{ fontSize: 12, opacity: 0.65 }}>已拦截 / 已拒绝</div>
              <div style={{ fontSize: 20, fontWeight: 600 }}>{summary.deniedOrRejectedCount}</div>
            </div>
          </div>
        </SettingsGroup>
      )}

      <SettingsGroup>
        <SettingsHeading title="统一安全审计时间线" />
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, padding: "8px 14px", alignItems: "center" }}>
          <select value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)} style={{ fontSize: 12, padding: "4px 6px" }}>
            <option value="">全部分类</option>
            {Object.entries(CATEGORY_LABELS).map(([k, label]) => (
              <option key={k} value={k}>{label}</option>
            ))}
          </select>
          <select value={riskFilter} onChange={(e) => setRiskFilter(e.target.value)} style={{ fontSize: 12, padding: "4px 6px" }}>
            <option value="">全部风险级别</option>
            <option value="low">低</option>
            <option value="medium">中</option>
            <option value="high">高</option>
            <option value="critical">严重</option>
          </select>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索动作、目标或伙伴…"
            style={{ flex: 1, minWidth: 140, fontSize: 12, padding: "4px 8px" }}
          />
          <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleExport("json")}>导出 JSON</Button>
          <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleExport("csv")}>导出 CSV</Button>
          <Button variant="text" size="small" disabled={busy} onClick={() => void handleClearOld()}>清理 30 天前</Button>
        </div>

        {events.length === 0 ? (
          <SettingsRow label="暂无匹配的安全审计记录" description="当发生审批决策、机密盲填、权限开通、外发消息或沙箱变更时会自动记录。" />
        ) : (
          events.slice(0, 40).map((ev) => (
            <SettingsRow
              key={ev.id}
              label={`${CATEGORY_LABELS[ev.category] ?? ev.category} · ${ev.action}`}
              description={`${new Date(ev.createdAt).toLocaleString()}${ev.target ? ` · ${ev.target}` : ""}${ev.actorName ? ` · ${ev.actorName}` : ""}`}
            >
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  color: RISK_COLORS[ev.riskLevel] ?? "#64748b",
                  textTransform: "uppercase",
                }}
              >
                {ev.riskLevel} · {ev.outcome}
              </span>
            </SettingsRow>
          ))
        )}
      </SettingsGroup>

      {notice && <p className="settings-note" role="status">{notice}</p>}
      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}
    </section>
  );
}
