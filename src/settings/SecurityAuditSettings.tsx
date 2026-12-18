import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";
import { Button } from "../../packages/ui/index.js";
import { getIntlLocale, tr as translate, useI18n } from "../shared/i18n";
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

type AdaptiveApprovalLearningMode = "tiered" | "suggest_only" | "off";

interface AdaptiveApprovalPolicyRuleView {
  id: string;
  scenario: string;
  rationale?: string;
  effect: "prefer_allow" | "require_ask";
  riskTier: "low" | "medium";
  scopeKind: "global" | "project";
  projectId?: string;
  projectName?: string;
  cwdPrefix?: string;
  actionKinds: string[];
  matchHints: string[];
  status: "active" | "suggested" | "paused";
  source: "auto_learned" | "user_rejection" | "audit_feedback" | "user_pinned";
  evidenceCount: number;
  hitCount: number;
  createdAt: number;
  updatedAt: number;
  lastMatchedAt?: number;
  expiresAt?: number;
}

interface AdaptiveApprovalPolicyView {
  mode: AdaptiveApprovalLearningMode;
  rules: AdaptiveApprovalPolicyRuleView[];
  lastCuratedAt?: number;
  lastCuratedDecisionAt?: number;
  lastCuratedSummary?: string;
  curating: boolean;
  stats: {
    activeAllowCount: number;
    activeTightenCount: number;
    suggestedCount: number;
    pausedCount: number;
  };
}

type TrFn = ReturnType<typeof useI18n>["tr"];

function getGrantActionKindLabel(kind: string, tr: TrFn): string {
  switch (kind) {
    case "external_send":
      return tr("外部发送", "External Send");
    case "destructive_command":
      return tr("命令执行", "Command Execution");
    case "outside_cwd_write":
      return tr("工作区外写入", "Outside-Workspace Write");
    case "extension_write":
      return tr("扩展配置写入", "Extension Config Write");
    case "system_change":
      return tr("权限与系统变更", "Permission & System Change");
    default:
      return kind;
  }
}

const AUDIT_CATEGORY_KEYS = [
  "secret_access",
  "capability_grant",
  "approval",
  "subprocess_exec",
  "external_send",
  "file_write",
  "browser_takeover",
  "sandbox_policy",
  "backup_sync",
  "budget_guardrail",
  "review",
  "memory_governance",
] as const;

function getCategoryLabel(category: string, tr: TrFn): string {
  switch (category) {
    case "secret_access":
      return tr("密钥访问", "Secret Access");
    case "capability_grant":
      return tr("权限开通", "Capability Grant");
    case "approval":
      return tr("人工审批", "Human Approval");
    case "subprocess_exec":
      return tr("子进程执行", "Subprocess Execution");
    case "external_send":
      return tr("外部发送", "External Send");
    case "file_write":
      return tr("文件写入", "File Write");
    case "browser_takeover":
      return tr("浏览器接管", "Browser Takeover");
    case "sandbox_policy":
      return tr("沙箱策略", "Sandbox Policy");
    case "backup_sync":
      return tr("备份同步", "Backup & Sync");
    case "budget_guardrail":
      return tr("预算护栏", "Budget Guardrail");
    case "review":
      return tr("交叉评审", "Cross-Review");
    case "memory_governance":
      return tr("记忆治理", "Memory Governance");
    default:
      return category;
  }
}

const RISK_COLORS: Record<string, string> = {
  low: "#64748b",
  medium: "var(--keyline-status-warning, #f59e0b)",
  high: "var(--keyline-status-error, #ef4444)",
  critical: "var(--keyline-status-error, #ef4444)",
};

function getAdaptiveRuleSourceLabel(source: AdaptiveApprovalPolicyRuleView["source"], tr: TrFn): string {
  switch (source) {
    case "user_rejection":
      return tr("拒批即时收敛", "Learned from rejection");
    case "audit_feedback":
      return tr("审计反向收敛", "Tightened from audit");
    case "user_pinned":
      return tr("手动确认", "User confirmed");
    default:
      return tr("后台自动学习", "Auto-learned");
  }
}

function getAdaptiveRuleScopeLabel(rule: AdaptiveApprovalPolicyRuleView, tr: TrFn): string {
  if (rule.scopeKind === "global") return tr("全局", "Global");
  if (rule.projectName) return tr("项目：{name}", "Project: {name}", { name: rule.projectName });
  if (rule.cwdPrefix) {
    const seg = rule.cwdPrefix.replace(/\/+$/, "").split("/").filter(Boolean).pop();
    if (seg) return tr("目录：{name}", "Dir: {name}", { name: seg });
  }
  return tr("当前项目", "Project");
}

export function SecurityAuditSettings() {
  const { tr } = useI18n();
  const [sandbox, setSandbox] = useState<OsSandboxSettingsView | null>(null);
  const [adaptivePolicy, setAdaptivePolicy] = useState<AdaptiveApprovalPolicyView | null>(null);
  const [mcpGrants, setMcpGrants] = useState<McpElicitationGrantView[]>([]);
  const [commandGrants, setCommandGrants] = useState<RuntimeCommandGrantView[]>([]);
  const [summary, setSummary] = useState<AuditSummary | null>(null);
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [categoryFilter, setCategoryFilter] = useState("");
  const [riskFilter, setRiskFilter] = useState("");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [curatingPolicy, setCuratingPolicy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const loadAll = useCallback(async () => {
    setBusy(true);
    setError("");
    try {
      const [sb, adaptiveRes, grantsRes, cmdGrantsRes, sum, listRes] = await Promise.all([
        workspaceRpc<OsSandboxSettingsView>("os_sandbox_settings_get"),
        workspaceRpc<AdaptiveApprovalPolicyView>("adaptive_approval_policy_get").catch(() => null),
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
      setAdaptivePolicy(adaptiveRes);
      setMcpGrants(grantsRes.grants ?? []);
      setCommandGrants(cmdGrantsRes.grants ?? []);
      setSummary(sum);
      setEvents(listRes.events ?? []);
    } catch (failure) {
      setError(typeof failure === "string" ? failure : translate("读取安全与审计配置失败。", "Failed to load security and audit settings."));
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
      setNotice(tr("OS 级硬沙箱策略已更新并写入审计日志。", "OS-level sandbox policy updated and recorded in the audit log."));
      void loadAll();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("更新沙箱策略失败。", "Failed to update sandbox policy."));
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
      setNotice(tr("已导出审计日志 {filename}。", "Exported audit log {filename}.", { filename: res.filename }));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("导出审计日志失败。", "Failed to export audit log."));
    } finally {
      setBusy(false);
    }
  };

  const handleClearOld = async () => {
    setBusy(true);
    try {
      const res = await workspaceRpc<{ removed: number }>("audit_trail_clear", { olderThanDays: 30 });
      setNotice(tr(
        "已清理 30 天前的 {count} 条历史审计记录。",
        res.removed === 1
          ? "Cleared {count} audit entry older than 30 days."
          : "Cleared {count} audit entries older than 30 days.",
        { count: res.removed },
      ));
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
      setNotice(tr(
        "已撤销 MCP 服务「{serverName}」的始终允许授权。",
        "Revoked Always Allow grant for MCP server \"{serverName}\".",
        { serverName: grant.serverName },
      ));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("撤销 MCP 授权失败。", "Failed to revoke MCP grant."));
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
      setNotice(tr(
        "已清空 {count} 条 MCP 始终允许授权（同时已重置当前会话放行缓存）。",
        res.removed === 1
          ? "Cleared {count} MCP Always Allow grant (session allow cache reset)."
          : "Cleared {count} MCP Always Allow grants (session allow cache reset).",
        { count: res.removed },
      ));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("清空 MCP 授权失败。", "Failed to clear MCP grants."));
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
      setNotice(tr(
        "已撤销命令规则「{label}」的始终允许授权。",
        "Revoked Always Allow grant for command rule \"{label}\".",
        { label: grant.label },
      ));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("撤销命令授权失败。", "Failed to revoke command grant."));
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
      setNotice(tr(
        "已清空 {count} 条命令/外发始终允许授权（同时已重置当前会话放行缓存）。",
        res.removed === 1
          ? "Cleared {count} command/outbound Always Allow grant (session allow cache reset)."
          : "Cleared {count} command/outbound Always Allow grants (session allow cache reset).",
        { count: res.removed },
      ));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("清空命令授权失败。", "Failed to clear command grants."));
    } finally {
      setBusy(false);
    }
  };

  const handleSetAdaptiveMode = async (mode: AdaptiveApprovalLearningMode) => {
    setBusy(true);
    setError("");
    try {
      const next = await workspaceRpc<AdaptiveApprovalPolicyView>("adaptive_approval_policy_set_mode", { mode });
      setAdaptivePolicy(next);
      setNotice(tr("已更新「帮我批准」动态学习模式。", "Updated Adaptive \"Approve for Me\" learning mode."));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("更新动态学习模式失败。", "Failed to update learning mode."));
    } finally {
      setBusy(false);
    }
  };

  const handleCurateAdaptiveNow = async () => {
    setCuratingPolicy(true);
    setError("");
    try {
      const next = await workspaceRpc<
        AdaptiveApprovalPolicyView & { addedCount?: number; updatedCount?: number; retiredCount?: number }
      >("adaptive_approval_policy_curate_now");
      setAdaptivePolicy(next);
      setNotice(
        next.lastCuratedSummary
          || tr(
            "动态审批策略整理完成（新增 {added} 条、更新 {updated} 条）。",
            "Adaptive approval curation finished ({added} added, {updated} updated).",
            { added: next.addedCount ?? 0, updated: next.updatedCount ?? 0 },
          ),
      );
      void loadAll();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("整理近期审批历史失败。", "Failed to analyze recent approval history."));
    } finally {
      setCuratingPolicy(false);
    }
  };

  const handleUpdateAdaptiveRule = async (
    rule: AdaptiveApprovalPolicyRuleView,
    patch: { status?: "active" | "suggested" | "paused"; effect?: "prefer_allow" | "require_ask" },
  ) => {
    setBusy(true);
    setError("");
    try {
      const next = await workspaceRpc<AdaptiveApprovalPolicyView>("adaptive_approval_rule_update", {
        id: rule.id,
        ...patch,
      });
      setAdaptivePolicy(next);
      setNotice(tr("已更新动态策略「{scenario}」。", "Updated adaptive policy \"{scenario}\".", { scenario: rule.scenario.slice(0, 36) }));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("更新动态审批策略失败。", "Failed to update adaptive policy."));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteAdaptiveRule = async (rule: AdaptiveApprovalPolicyRuleView) => {
    setBusy(true);
    setError("");
    try {
      const next = await workspaceRpc<AdaptiveApprovalPolicyView>("adaptive_approval_rule_delete", { id: rule.id });
      setAdaptivePolicy(next);
      setNotice(tr("已删除动态策略。", "Deleted adaptive policy."));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("删除动态审批策略失败。", "Failed to delete adaptive policy."));
    } finally {
      setBusy(false);
    }
  };

  const handleClearAdaptivePolicies = async () => {
    setBusy(true);
    setError("");
    try {
      const next = await workspaceRpc<AdaptiveApprovalPolicyView & { removed: number }>("adaptive_approval_policy_clear");
      setAdaptivePolicy(next);
      setNotice(tr("已清空 {count} 条动态审批策略。", "Cleared {count} adaptive approval policies.", { count: next.removed ?? 0 }));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("清空动态审批策略失败。", "Failed to clear adaptive policies."));
    } finally {
      setBusy(false);
    }
  };

  const handleTightenFromAudit = async (ev: AuditEvent) => {
    setBusy(true);
    setError("");
    try {
      const next = await workspaceRpc<AdaptiveApprovalPolicyView & { rule?: AdaptiveApprovalPolicyRuleView }>(
        "adaptive_approval_tighten_from_audit",
        { auditEventId: ev.id },
      );
      setAdaptivePolicy(next);
      setNotice(tr(
        "已生成收敛规则：后续遇到同类操作将弹窗请确认。",
        "Created tightening policy: similar operations will require your confirmation next time.",
      ));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("生成收敛规则失败。", "Failed to create tightening policy."));
    } finally {
      setBusy(false);
    }
  };

  const suggestedRules = (adaptivePolicy?.rules ?? []).filter((r) => r.status === "suggested");
  const managedRules = (adaptivePolicy?.rules ?? []).filter((r) => r.status !== "suggested");

  const intlLocale = getIntlLocale();

  return (
    <section className="settings-page">
      {sandbox && (
        <SettingsGroup>
          <SettingsHeading title={tr("OS 级硬沙箱封装（macOS Seatbelt）", "OS-Level Hard Sandbox (macOS Seatbelt)")} />
          <SettingsRow
            label={tr("启用内核级子进程沙箱", "Enable Kernel-Level Subprocess Sandbox")}
            description={sandbox.supported
              ? tr(
                  "通过 macOS sandbox-exec 在系统内核层兜底隔离外部 CLI 与小工具子进程，默认阻断 ~/.ssh、~/.aws、钥匙串和浏览器 Cookie 越界访问。",
                  "Isolates external CLI and Micro-Tool subprocesses at the OS kernel level via macOS sandbox-exec, blocking unauthorized access to ~/.ssh, ~/.aws, Keychains, and browser cookies by default.",
                )
              : tr(
                  "当前平台（{platform}）未检测到 macOS Seatbelt，将自动回退至 Node --permission 与引擎级安全模式。",
                  "macOS Seatbelt is unavailable on this platform ({platform}); automatically falling back to Node --permission and runtime security modes.",
                  { platform: sandbox.platform },
                )}
          >
            <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={sandbox.enabled}
                onChange={(e) => void updateSandbox({ enabled: e.target.checked })}
              />
              {sandbox.enabled ? tr("已启用", "Enabled") : tr("已停用", "Disabled")}
            </label>
          </SettingsRow>
          <SettingsRow
            label={tr("拦截高敏凭据目录", "Block Sensitive Credential Paths")}
            description={tr(
              "强制禁止子进程读取或写入 ~/.ssh、~/.aws、~/.gnupg、~/.kube、Keychains 与浏览器 Cookie/Login Data。",
              "Forbid subprocesses from reading or writing ~/.ssh, ~/.aws, ~/.gnupg, ~/.kube, Keychains, and browser Cookies/Login Data.",
            )}
          >
            <input
              type="checkbox"
              checked={sandbox.protectSensitivePaths}
              disabled={!sandbox.enabled}
              onChange={(e) => void updateSandbox({ protectSensitivePaths: e.target.checked })}
            />
          </SettingsRow>
          <SettingsRow
            label={tr("覆盖外部 CLI 引擎子进程", "Apply to External CLI Runtimes")}
            description={tr(
              "按伙伴的执行安全模式（readonly / workspace_write 等）自动收紧 CLI 进程写入范围。",
              "Automatically restrict CLI write boundaries based on each Partner's execution security mode (readonly / workspace_write, etc.).",
            )}
          >
            <input
              type="checkbox"
              checked={sandbox.applyToCliRuntimes}
              disabled={!sandbox.enabled}
              onChange={(e) => void updateSandbox({ applyToCliRuntimes: e.target.checked })}
            />
          </SettingsRow>
          <SettingsRow
            label={tr("覆盖小工具 process:exec 子进程", "Apply to Micro-Tool process:exec Subprocesses")}
            description={tr(
              "对 Python/CLI 小工具白名单子进程施加 OS 级只读/目录与出站网络策略。",
              "Enforce OS-level read-only, directory, and outbound network policies on allowlisted Python/CLI Micro-Tool subprocesses.",
            )}
          >
            <input
              type="checkbox"
              checked={sandbox.applyToMicroTools}
              disabled={!sandbox.enabled}
              onChange={(e) => void updateSandbox({ applyToMicroTools: e.target.checked })}
            />
          </SettingsRow>
          <SettingsRow
            label={tr("小工具默认出站网络策略", "Default Micro-Tool Outbound Network Policy")}
            description={tr(
              "当小工具未声明 net:read / net:write 权限时的内核级出站网络约束。",
              "Kernel-level outbound network restriction when a Micro-Tool does not declare net:read or net:write permissions.",
            )}
          >
            <select
              value={sandbox.networkPolicyForMicroTools}
              disabled={!sandbox.enabled}
              onChange={(e) => void updateSandbox({
                networkPolicyForMicroTools: e.target.value as OsSandboxSettingsView["networkPolicyForMicroTools"],
              })}
              style={{ fontSize: 12, padding: "4px 8px" }}
            >
              <option value="allow">{tr("按清单权限放行", "Allow per Manifest Permissions")}</option>
              <option value="localhost_only">{tr("仅允许本机回环 (localhost)", "Localhost Only (Loopback)")}</option>
              <option value="deny">{tr("完全断网 (离线隔离)", "Deny All Network (Offline Isolation)")}</option>
            </select>
          </SettingsRow>
        </SettingsGroup>
      )}

      {adaptivePolicy && (
        <SettingsGroup>
          <SettingsHeading title={tr("帮我批准 · 动态学习策略", "Adaptive \"Approve for Me\" Policies")} />
          <SettingsRow
            label={tr("动态学习模式", "Adaptive Learning Mode")}
            description={tr(
              "在后台学习你的批准与拒绝习惯：低风险高频常规操作自动放宽，中风险边界先给建议等你确认，拒绝或审计标红则立即收敛；L0 安全红线永不可放宽。",
              "Learns from your approvals and rejections in the background: low-risk routine actions relax automatically, medium-risk boundaries surface as suggestions, rejections/audit feedback tighten immediately, and L0 redlines are never relaxed.",
            )}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <select
                value={adaptivePolicy.mode}
                disabled={busy || curatingPolicy}
                onChange={(e) => void handleSetAdaptiveMode(e.target.value as AdaptiveApprovalLearningMode)}
                style={{ fontSize: 12, padding: "4px 8px" }}
              >
                <option value="tiered">{tr("分层自动学习（推荐）", "Tiered Auto-Learn (Recommended)")}</option>
                <option value="suggest_only">{tr("仅给建议（需确认）", "Suggestions Only")}</option>
                <option value="off">{tr("关闭学习", "Off")}</option>
              </select>
              <Button
                variant="capsule"
                size="small"
                disabled={busy || curatingPolicy}
                onClick={() => void handleCurateAdaptiveNow()}
              >
                {curatingPolicy
                  ? tr("分析中…", "Analyzing…")
                  : tr("立即分析近期审批", "Analyze Recent Approvals")}
              </Button>
            </div>
          </SettingsRow>

          {(adaptivePolicy.rules.length > 0 || adaptivePolicy.lastCuratedSummary) && (
            <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "6px 14px" }}>
              <span style={{ fontSize: 12, opacity: 0.72 }}>
                {tr(
                  "生效放宽 {allow} · 生效收敛 {tighten} · 待确认建议 {suggested}",
                  "{allow} active relax · {tighten} active tighten · {suggested} pending suggestions",
                  {
                    allow: adaptivePolicy.stats.activeAllowCount,
                    tighten: adaptivePolicy.stats.activeTightenCount,
                    suggested: adaptivePolicy.stats.suggestedCount,
                  },
                )}
                {adaptivePolicy.lastCuratedSummary ? ` · ${adaptivePolicy.lastCuratedSummary}` : ""}
              </span>
              {adaptivePolicy.rules.length > 0 && (
                <Button variant="text" size="small" disabled={busy || curatingPolicy} onClick={() => void handleClearAdaptivePolicies()}>
                  {tr("全部清空", "Clear All")}
                </Button>
              )}
            </div>
          )}

          {suggestedRules.map((rule) => (
            <SettingsRow
              key={rule.id}
              label={`[${tr("待确认放宽建议", "Suggested Relax")} · ${getAdaptiveRuleScopeLabel(rule, tr)}] ${rule.scenario}`}
              description={`${getAdaptiveRuleSourceLabel(rule.source, tr)} · ${tr("依据 {n} 次决策", "Evidence: {n}", { n: rule.evidenceCount })}${rule.rationale ? ` · ${rule.rationale}` : ""}${rule.matchHints.length > 0 ? ` · ${rule.matchHints.slice(0, 4).join(", ")}` : ""}`}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                <Button
                  variant="capsule"
                  size="small"
                  disabled={busy}
                  onClick={() => void handleUpdateAdaptiveRule(rule, { status: "active", effect: "prefer_allow" })}
                >
                  {tr("采纳放行", "Adopt Allow")}
                </Button>
                <Button
                  variant="capsule"
                  size="small"
                  disabled={busy}
                  onClick={() => void handleUpdateAdaptiveRule(rule, { status: "active", effect: "require_ask" })}
                >
                  {tr("改为必弹窗", "Always Ask")}
                </Button>
                <Button
                  variant="text"
                  size="small"
                  disabled={busy}
                  onClick={() => void handleDeleteAdaptiveRule(rule)}
                >
                  {tr("忽略", "Dismiss")}
                </Button>
              </div>
            </SettingsRow>
          ))}

          {managedRules.length === 0 && suggestedRules.length === 0 ? (
            <SettingsRow
              label={tr("暂未沉淀动态审批策略", "No adaptive approval policies yet")}
              description={tr(
                "日常使用「帮我批准」时，连续多次批准的常规操作会自动沉淀，拒绝或在下方审计日志点击「下次问我」会立刻生成收敛规则；也可点击上方「立即分析近期审批」从历史记录中提炼。",
                "Routine actions approved consistently will be learned automatically; rejections or clicking Ask Next Time in the audit timeline below tighten immediately. You can also click Analyze Recent Approvals above.",
              )}
            />
          ) : (
            managedRules.map((rule) => {
              const isAllow = rule.effect === "prefer_allow";
              const isPaused = rule.status === "paused";
              const badgeText = isPaused
                ? tr("已暂停", "Paused")
                : isAllow
                  ? tr("优先放行", "Prefer Allow")
                  : tr("必弹窗收敛", "Require Ask");
              return (
                <SettingsRow
                  key={rule.id}
                  label={`[${badgeText} · ${getAdaptiveRuleScopeLabel(rule, tr)}] ${rule.scenario}`}
                  description={`${getAdaptiveRuleSourceLabel(rule.source, tr)} · ${tr("依据 {ev} 次 · 命中 {hits} 次", "{ev} decisions · {hits} hits", { ev: rule.evidenceCount, hits: rule.hitCount })}${rule.rationale ? ` · ${rule.rationale}` : ""}`}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                    <Button
                      variant="capsule"
                      size="small"
                      disabled={busy}
                      onClick={() => void handleUpdateAdaptiveRule(rule, {
                        effect: isAllow ? "require_ask" : "prefer_allow",
                        status: "active",
                      })}
                    >
                      {isAllow ? tr("改为必弹窗", "Require Ask") : tr("改为放行", "Prefer Allow")}
                    </Button>
                    <Button
                      variant="capsule"
                      size="small"
                      disabled={busy}
                      onClick={() => void handleUpdateAdaptiveRule(rule, {
                        status: isPaused ? "active" : "paused",
                      })}
                    >
                      {isPaused ? tr("启用", "Resume") : tr("暂停", "Pause")}
                    </Button>
                    <Button
                      variant="text"
                      size="small"
                      disabled={busy}
                      onClick={() => void handleDeleteAdaptiveRule(rule)}
                    >
                      {tr("删除", "Delete")}
                    </Button>
                  </div>
                </SettingsRow>
              );
            })
          )}
        </SettingsGroup>
      )}

      <SettingsGroup>
        <SettingsHeading title={tr("已记住的 MCP 服务授权（始终允许）", "Remembered MCP Server Grants (Always Allow)")} />
        {mcpGrants.length === 0 ? (
          <SettingsRow
            label={tr("暂无已保存的 MCP 始终允许规则", "No saved MCP Always Allow rules")}
            description={tr(
              "在对话或事项审批卡片中对 MCP 服务（如 cua_repl）点击「始终允许」后，规则会显示在此处并可随时撤销。",
              "When you click Always Allow for an MCP server (e.g., cua_repl) in a chat or Matter approval card, the rule appears here and can be revoked anytime.",
            )}
          />
        ) : (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 14px" }}>
              <span style={{ fontSize: 12, opacity: 0.72 }}>
                {tr(
                  "共 {count} 条持久授权（跨会话生效）",
                  mcpGrants.length === 1
                    ? "{count} persistent grant (across sessions)"
                    : "{count} persistent grants (across sessions)",
                  { count: mcpGrants.length },
                )}
              </span>
              <Button variant="text" size="small" disabled={busy} onClick={() => void handleClearMcpGrants()}>
                {tr("全部撤销", "Revoke All")}
              </Button>
            </div>
            {mcpGrants.map((grant) => (
              <SettingsRow
                key={grant.id}
                label={grant.toolName ? `${grant.serverName} · ${grant.toolName}` : grant.serverName}
                description={tr("{preview} · 授权于 {time}", "{preview} · Granted {time}", {
                  preview: grant.messagePreview || grant.exactKey,
                  time: new Date(grant.createdAt).toLocaleString(intlLocale),
                })}
              >
                <Button
                  variant="capsule"
                  size="small"
                  disabled={busy}
                  onClick={() => void handleRevokeMcpGrant(grant)}
                >
                  {tr("撤销", "Revoke")}
                </Button>
              </SettingsRow>
            ))}
          </>
        )}
      </SettingsGroup>

      <SettingsGroup>
        <SettingsHeading title={tr("已记住的命令与外发授权（始终允许）", "Remembered Command & Outbound Grants (Always Allow)")} />
        {commandGrants.length === 0 ? (
          <SettingsRow
            label={tr("暂无已保存的命令始终允许规则", "No saved command Always Allow rules")}
            description={tr(
              "在对话或事项审批卡片中对命令或 CLI 外发工具（如 lark-cli）点击「始终允许」后，规则会显示在此处并可随时撤销。高危破坏性命令永远不会被记住。",
              "When you click Always Allow for a command or outbound CLI tool (e.g., lark-cli) in a chat or Matter approval card, the rule appears here and can be revoked anytime. High-risk destructive commands are never remembered.",
            )}
          />
        ) : (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "6px 14px" }}>
              <span style={{ fontSize: 12, opacity: 0.72 }}>
                {tr(
                  "共 {count} 条持久命令授权（跨会话生效）",
                  commandGrants.length === 1
                    ? "{count} persistent command grant (across sessions)"
                    : "{count} persistent command grants (across sessions)",
                  { count: commandGrants.length },
                )}
              </span>
              <Button variant="text" size="small" disabled={busy} onClick={() => void handleClearCommandGrants()}>
                {tr("全部撤销", "Revoke All")}
              </Button>
            </div>
            {commandGrants.map((grant) => (
              <SettingsRow
                key={grant.id}
                label={`${getGrantActionKindLabel(grant.actionKind, tr)} · ${grant.label}`}
                description={tr("{prefix}{preview} · 授权于 {time}", "{prefix}{preview} · Granted {time}", {
                  prefix: grant.engine ? `${grant.engine} · ` : "",
                  preview: grant.commandPreview || grant.exactKey,
                  time: new Date(grant.createdAt).toLocaleString(intlLocale),
                })}
              >
                <Button
                  variant="capsule"
                  size="small"
                  disabled={busy}
                  onClick={() => void handleRevokeCommandGrant(grant)}
                >
                  {tr("撤销", "Revoke")}
                </Button>
              </SettingsRow>
            ))}
          </>
        )}
      </SettingsGroup>

      {summary && (
        <SettingsGroup>
          <SettingsHeading title={tr("近 30 天安全审计总览", "30-Day Security Audit Summary")} />
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 10, padding: "10px 14px" }}>
            <div>
              <div style={{ fontSize: 12, opacity: 0.65 }}>{tr("审计事件总数", "Total Audit Events")}</div>
              <div style={{ fontSize: 20, fontWeight: 600 }}>{summary.total}</div>
            </div>
            <div>
              <div style={{ fontSize: 12, opacity: 0.65 }}>{tr("高风险事件", "High-Risk Events")}</div>
              <div style={{ fontSize: 20, fontWeight: 600, color: summary.highRiskCount > 0 ? "var(--keyline-status-error, #ef4444)" : undefined }}>
                {summary.highRiskCount}
              </div>
            </div>
            <div>
              <div style={{ fontSize: 12, opacity: 0.65 }}>{tr("已拦截 / 已拒绝", "Blocked / Denied")}</div>
              <div style={{ fontSize: 20, fontWeight: 600 }}>{summary.deniedOrRejectedCount}</div>
            </div>
          </div>
        </SettingsGroup>
      )}

      <SettingsGroup>
        <SettingsHeading title={tr("统一安全审计时间线", "Unified Security Audit Timeline")} />
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, padding: "8px 14px", alignItems: "center" }}>
          <select value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)} style={{ fontSize: 12, padding: "4px 6px" }}>
            <option value="">{tr("全部分类", "All Categories")}</option>
            {AUDIT_CATEGORY_KEYS.map((k) => (
              <option key={k} value={k}>{getCategoryLabel(k, tr)}</option>
            ))}
          </select>
          <select value={riskFilter} onChange={(e) => setRiskFilter(e.target.value)} style={{ fontSize: 12, padding: "4px 6px" }}>
            <option value="">{tr("全部风险级别", "All Risk Levels")}</option>
            <option value="low">{tr("低", "Low")}</option>
            <option value="medium">{tr("中", "Medium")}</option>
            <option value="high">{tr("高", "High")}</option>
            <option value="critical">{tr("严重", "Critical")}</option>
          </select>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tr("搜索动作、目标或伙伴…", "Search actions, targets, or Partners…")}
            style={{ flex: 1, minWidth: 140, fontSize: 12, padding: "4px 8px" }}
          />
          <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleExport("json")}>{tr("导出 JSON", "Export JSON")}</Button>
          <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleExport("csv")}>{tr("导出 CSV", "Export CSV")}</Button>
          <Button variant="text" size="small" disabled={busy} onClick={() => void handleClearOld()}>{tr("清理 30 天前", "Clear > 30 Days")}</Button>
        </div>

        {events.length === 0 ? (
          <SettingsRow
            label={tr("暂无匹配的安全审计记录", "No matching security audit entries")}
            description={tr(
              "当发生审批决策、机密盲填、权限开通、外发消息或沙箱变更时会自动记录。",
              "Approval decisions, secret injections, capability grants, outbound messages, and sandbox changes are logged automatically.",
            )}
          />
        ) : (
          events.slice(0, 40).map((ev) => {
            const canTighten = (ev.action === "auto_approve_ai_review" || ev.action === "auto_approve_fallback_allow")
              && ev.outcome === "allowed"
              && Boolean(ev.target);
            return (
              <SettingsRow
                key={ev.id}
                label={`${getCategoryLabel(ev.category, tr)} · ${ev.action}`}
                description={`${new Date(ev.createdAt).toLocaleString(intlLocale)}${ev.target ? ` · ${ev.target}` : ""}${ev.actorName ? ` · ${ev.actorName}` : ""}`}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                  {canTighten && (
                    <Button
                      variant="capsule"
                      size="small"
                      disabled={busy}
                      onClick={() => void handleTightenFromAudit(ev)}
                    >
                      {tr("下次问我", "Ask Next Time")}
                    </Button>
                  )}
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
                </div>
              </SettingsRow>
            );
          })
        )}
      </SettingsGroup>

      {notice && <p className="settings-note" role="status">{notice}</p>}
      {error && <p className="settings-error keyline-error-text" role="alert">{error}</p>}
    </section>
  );
}
