import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState } from "react";
import { Button, SegmentedCapsule } from "../../packages/ui/index.js";
import type { AgentProfile, WorkspacePolicy } from "../../packages/agent/protocol.ts";
import type { ExecutionBackendDescriptor } from "../../packages/agent/plugins/types.ts";
import { revealInFileManagerLabel } from "../panels/runtime-provider-picker";
import { useNotice } from "../shared/FloatingNotice";
import { getIntlLocale, tr as translate, useI18n } from "../shared/i18n";
import { isWebShellDocument } from "../shared/mobile-web";
import { osCredentialStoreShort } from "../shared/platform-copy";
import {
  SettingsGroup,
  SettingsHeading,
  SettingsInput,
  SettingsRow,
  SettingsSelect,
  SettingsSwitch,
} from "./controls";
import { resolveSecurityTab, type SecuritySubTabId } from "./settings-navigation";
import { SystemPermissionsPreferences } from "./SystemPermissionsPreferences";
import "./security-audit-settings.css";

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
  scopeKind?: "global" | "project";
  projectId?: string;
  projectName?: string;
  cwdPrefix?: string;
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

type SecurityTabId = SecuritySubTabId;
type TrFn = ReturnType<typeof useI18n>["tr"];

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
  "runtime_settings",
  "budget_guardrail",
  "review",
  "memory_governance",
] as const;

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

function getCategoryLabel(category: string, tr: TrFn): string {
  switch (category) {
    case "secret_access":
      return tr("密钥访问", "Secret Access");
    case "capability_grant":
      return tr("权限开通", "Capability Grant");
    case "approval":
      return tr("审批", "Approval");
    case "subprocess_exec":
      return tr("子进程", "Subprocess");
    case "external_send":
      return tr("外发", "Outbound");
    case "file_write":
      return tr("文件写入", "File Write");
    case "browser_takeover":
      return tr("内置浏览器", "Built-in Browser");
    case "sandbox_policy":
      return tr("沙箱策略", "Sandbox");
    case "backup_sync":
      return tr("备份同步", "Backup");
    case "runtime_settings":
      return tr("运行时设置", "Runtime Settings");
    case "budget_guardrail":
      return tr("预算护栏", "Budget");
    case "review":
      return tr("交叉评审", "Review");
    case "memory_governance":
      return tr("记忆治理", "Memory");
    default:
      return category;
  }
}

function getAuditActionLabel(action: string, tr: TrFn): string {
  switch (action) {
    case "auto_approve_fast_allow":
      return tr("帮我批准 · 自动放行", "Auto Review · Fast-Allowed");
    case "auto_approve_ai_review":
      return tr("AI 自动放行", "AI Auto-Allowed");
    case "auto_approve_fallback_allow":
      return tr("规则兜底放行", "Fallback Auto-Allowed");
    case "auto_approve_ai_escalated":
    case "auto_approve_ai_ask":
      return tr("AI 升级人工确认", "Escalated by AI");
    case "auto_approve_ai_parse_error":
      return tr("AI 审查异常转人工", "AI Parse Error -> Ask");
    case "auto_approve_ai_unavailable":
      return tr("AI 审查不可用转人工", "AI Unavailable -> Ask");
    case "auto_approve_nuclear_veto":
      return tr("L0 安全红线拦截", "L0 Hard Redline Blocked");
    case "runtime_command_grant_create":
      return tr("新增持久放行规则", "Saved Command Grant");
    case "runtime_command_grant_hit":
      return tr("命中持久放行规则", "Matched Command Grant");
    case "runtime_command_grant_revoke":
      return tr("撤销持久放行规则", "Revoked Command Grant");
    case "runtime_command_grants_clear":
      return tr("清空持久放行规则", "Cleared Command Grants");
    case "adaptive_approval_rule_tighten":
      return tr("动态策略 · 立即收敛", "Adaptive Policy Tightened");
    case "adaptive_approval_policy_curate":
      return tr("动态策略 · 后台整理", "Adaptive Policy Curated");
    case "adaptive_approval_rule_update":
      return tr("动态策略 · 更新规则", "Adaptive Policy Updated");
    case "adaptive_approval_rule_delete":
      return tr("动态策略 · 删除规则", "Adaptive Policy Deleted");
    case "adaptive_approval_policy_mode_update":
      return tr("动态策略 · 切换学习模式", "Adaptive Learning Mode Changed");
    case "adaptive_approval_policy_clear":
      return tr("动态策略 · 清空规则", "Adaptive Policies Cleared");
    case "tool_publish:approved":
      return tr("小工具发布 · 已批准", "Tool Publish Approved");
    case "tool_publish:rejected":
      return tr("小工具发布 · 已拒绝", "Tool Publish Rejected");
    case "destructive_command:approved":
      return tr("命令执行 · 已批准", "Command Approved");
    case "destructive_command:rejected":
      return tr("命令执行 · 已拒绝", "Command Rejected");
    case "external_send:approved":
      return tr("外部发送 · 已批准", "External Send Approved");
    case "external_send:rejected":
      return tr("外部发送 · 已拒绝", "External Send Rejected");
    case "outside_cwd_write:approved":
      return tr("工作区外写入 · 已批准", "Outside-Workspace Write Approved");
    case "outside_cwd_write:rejected":
      return tr("工作区外写入 · 已拒绝", "Outside-Workspace Write Rejected");
    case "system_change:approved":
      return tr("权限变更 · 已批准", "Permission Change Approved");
    case "system_change:rejected":
      return tr("权限变更 · 已拒绝", "Permission Change Rejected");
    case "os_sandbox_settings_update":
      return tr("更新沙箱策略", "Sandbox Policy Updated");
    default:
      return action;
  }
}

function getRiskLabel(risk: string, tr: TrFn): string {
  switch (risk) {
    case "low":
      return tr("低风险", "Low");
    case "medium":
      return tr("中风险", "Medium");
    case "high":
      return tr("高风险", "High");
    case "critical":
      return tr("严重", "Critical");
    default:
      return risk;
  }
}

function getOutcomeLabel(outcome: AuditEvent["outcome"], tr: TrFn): string {
  switch (outcome) {
    case "allowed":
      return tr("已放行", "Allowed");
    case "approved":
      return tr("已批准", "Approved");
    case "denied":
      return tr("已拦截", "Blocked");
    case "rejected":
      return tr("已拒绝", "Rejected");
    case "error":
      return tr("异常", "Error");
    default:
      return outcome;
  }
}

function getAuditOutcomeTone(ev: AuditEvent): "is-green" | "is-warm" | "is-danger" | "is-accent" {
  if (ev.outcome === "denied" || ev.outcome === "rejected" || ev.outcome === "error") return "is-danger";
  if (ev.riskLevel === "high" || ev.riskLevel === "critical") return "is-danger";
  if (ev.riskLevel === "medium") return "is-warm";
  if (ev.outcome === "allowed" || ev.outcome === "approved") return "is-green";
  return "is-accent";
}

function getAdaptiveModeLabel(mode: AdaptiveApprovalLearningMode, tr: TrFn): string {
  switch (mode) {
    case "tiered":
      return tr("分层自动学习（推荐）", "Tiered Auto-Learn (Recommended)");
    case "suggest_only":
      return tr("仅给建议（需确认）", "Suggestions Only");
    case "off":
      return tr("关闭学习", "Off");
  }
}

function getNetworkPolicyLabel(policy: OsSandboxSettingsView["networkPolicyForMicroTools"], tr: TrFn): string {
  switch (policy) {
    case "allow":
      return tr("按清单权限放行", "Allow per Manifest Permissions");
    case "localhost_only":
      return tr("仅允许本机回环 (localhost)", "Localhost Only (Loopback)");
    case "deny":
      return tr("完全断网 (离线隔离)", "Deny All Network (Offline)");
  }
}

function getAdaptiveRuleSourceLabel(source: AdaptiveApprovalPolicyRuleView["source"], tr: TrFn): string {
  switch (source) {
    case "user_rejection":
      return tr("拒批即时收敛", "From rejection");
    case "audit_feedback":
      return tr("审计反向收敛", "From audit");
    case "user_pinned":
      return tr("手动确认", "Confirmed");
    default:
      return tr("后台自动学习", "Auto-learned");
  }
}

function lastPathSegment(raw: string): string | undefined {
  return raw.replace(/[\\/]+$/, "").split(/[\\/]+/).filter(Boolean).pop();
}

function getAdaptiveRuleScopeLabel(rule: AdaptiveApprovalPolicyRuleView, tr: TrFn): string {
  if (rule.scopeKind === "global") return tr("全局", "Global");
  if (rule.projectName) return tr("项目：{name}", "Project: {name}", { name: rule.projectName });
  if (rule.cwdPrefix) {
    const seg = lastPathSegment(rule.cwdPrefix);
    if (seg) return tr("目录：{name}", "Dir: {name}", { name: seg });
  }
  return tr("当前项目", "Project");
}

function compactSingleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function compactDisplayPath(fullPath: string): string {
  const homePath = fullPath
    .trim()
    .replace(/^\/Users\/[^/]+(?=\/|$)/, "~")
    .replace(/^\/home\/[^/]+(?=\/|$)/, "~")
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, "~");
  if (homePath.length <= 54) return homePath;
  const sep = homePath.includes("\\") && !homePath.includes("/") ? "\\" : "/";
  const parts = homePath.split(sep).filter((part, index) => index === 0 || part.length > 0);
  if (parts.length <= 4) return homePath;
  const head = parts[0] === "" ? `${sep}${parts[1] ?? ""}` : `${parts[0]}${sep}${parts[1] ?? ""}`;
  return `${head}${sep}…${sep}${parts.slice(-2).join(sep)}`;
}

function isWebPermissionsFallback(): boolean {
  return isWebShellDocument() || (typeof window !== "undefined" && !isTauri());
}

function resolveInitialSecurityTab(target?: string): SecurityTabId {
  if (!target && isWebPermissionsFallback()) {
    return "approvals";
  }
  return resolveSecurityTab(target);
}

export function SecurityAuditSettings({
  destination,
  primaryPartner,
  onPartnerUpdated,
}: {
  destination?: { target?: string };
  primaryPartner?: AgentProfile | null;
  onPartnerUpdated?: () => void;
}) {
  const { tr, locale } = useI18n();
  const [activeTab, setActiveTab] = useState<SecurityTabId>(() => resolveInitialSecurityTab(destination?.target));
  useEffect(() => {
    if (destination?.target !== undefined) {
      setActiveTab(resolveSecurityTab(destination.target));
    }
  }, [destination]);
  const [sandbox, setSandbox] = useState<OsSandboxSettingsView | null>(null);
  const [executionBackends, setExecutionBackends] = useState<ExecutionBackendDescriptor[]>([]);
  const [partnerBackendId, setPartnerBackendId] = useState<string>("local");
  const [workspaceDirInfo, setWorkspaceDirInfo] = useState<{ workspaceDir: string; personalWorkspaceDir?: string } | null>(null);
  const [savingExecution, setSavingExecution] = useState(false);
  const [pickingCwd, setPickingCwd] = useState(false);
  const [revealingCwd, setRevealingCwd] = useState(false);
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
  const [confirmClearPolicies, setConfirmClearPolicies] = useState(false);
  const showNotice = useNotice();
  const setError = useNotice("error");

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
  }, [categoryFilter, riskFilter, query, setError]);

  useEffect(() => {
    if (activeTab === "permissions") return;
    void loadAll();
  }, [activeTab, loadAll]);

  const updateSandbox = async (patch: Partial<OsSandboxSettingsView>) => {
    setError("");
    try {
      const next = await workspaceRpc<OsSandboxSettingsView>("os_sandbox_settings_update", { settings: patch });
      setSandbox(next);
      showNotice(tr("内核级硬沙箱策略已更新并写入审计日志。", "Kernel sandbox policy updated and recorded in the audit log."));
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
      showNotice(tr("已导出审计日志 {filename}。", "Exported audit log {filename}.", { filename: res.filename }));
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("导出审计日志失败。", "Failed to export audit log."));
    } finally {
      setBusy(false);
    }
  };

  const handleClearOld = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await workspaceRpc<{ removed: number }>("audit_trail_clear", { olderThanDays: 30 });
      showNotice(
        tr(
          "已清理 30 天前的 {count} 条历史审计记录。",
          res.removed === 1
            ? "Cleared {count} audit entry older than 30 days."
            : "Cleared {count} audit entries older than 30 days.",
          { count: res.removed },
        ),
      );
      await loadAll();
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("清理审计记录失败。", "Failed to clear audit entries."));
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
      showNotice(
        tr(
          "已撤销 MCP 服务「{serverName}」的始终允许授权。",
          "Revoked Always Allow grant for MCP server \"{serverName}\".",
          { serverName: grant.serverName },
        ),
      );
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
      showNotice(
        tr(
          "已清空 {count} 条 MCP 始终允许授权（同时已重置当前会话放行缓存）。",
          res.removed === 1
            ? "Cleared {count} MCP Always Allow grant (session allow cache reset)."
            : "Cleared {count} MCP Always Allow grants (session allow cache reset).",
          { count: res.removed },
        ),
      );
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
      showNotice(
        tr(
          "已撤销「{label}」的持久放行授权。",
          "Revoked persistent grant for \"{label}\".",
          { label: grant.label },
        ),
      );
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
      showNotice(
        tr(
          "已清空 {count} 条命令/外发始终允许授权（同时已重置当前会话放行缓存）。",
          res.removed === 1
            ? "Cleared {count} command/outbound Always Allow grant (session allow cache reset)."
            : "Cleared {count} command/outbound Always Allow grants (session allow cache reset).",
          { count: res.removed },
        ),
      );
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
      showNotice(
        tr("已切换「帮我批准」动态学习模式为：{label}。", "Adaptive learning mode switched to: {label}.", {
          label: getAdaptiveModeLabel(mode, tr),
        }),
      );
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
      showNotice(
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
      showNotice(
        tr("已更新动态策略「{scenario}」。", "Updated adaptive policy \"{scenario}\".", {
          scenario: rule.scenario.replace(/[。.]+$/, ""),
        }),
      );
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
      showNotice(tr("已删除动态策略。", "Deleted adaptive policy."));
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
      setConfirmClearPolicies(false);
      showNotice(
        tr("已清空 {count} 条动态审批策略。", "Cleared {count} adaptive approval policies.", {
          count: next.removed ?? 0,
        }),
      );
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
      showNotice(
        tr(
          "已生成收敛规则：后续遇到同类操作将弹窗请确认。",
          "Created tightening policy: similar operations will require confirmation next time.",
        ),
        { action: { label: tr("查看动态策略 →", "View Policies →"), onClick: () => setActiveTab("approvals") } },
      );
    } catch (failure) {
      setError(typeof failure === "string" ? failure : tr("生成收敛规则失败。", "Failed to create tightening policy."));
    } finally {
      setBusy(false);
    }
  };

  const suggestedRules = (adaptivePolicy?.rules ?? []).filter((r) => r.status === "suggested");
  const managedRules = (adaptivePolicy?.rules ?? []).filter((r) => r.status !== "suggested");
  const intlLocale = getIntlLocale();

  const selectedCategoryLabel = categoryFilter
    ? getCategoryLabel(categoryFilter, tr)
    : tr("全部分类", "All Categories");
  const selectedRiskLabel = riskFilter
    ? getRiskLabel(riskFilter, tr)
    : tr("全部风险", "All Risks");

  useEffect(() => {
    if (!primaryPartner?.id) {
      setExecutionBackends([]);
      setPartnerBackendId("local");
      setWorkspaceDirInfo(null);
      return;
    }
    let cancelled = false;
    void Promise.all([
      workspaceRpc<ExecutionBackendDescriptor[]>("execution_backends_list").catch(() => []),
      workspaceRpc<{ backendId: string }>("execution_backend_binding_get", { agentId: primaryPartner.id }).catch(() => ({ backendId: "local" })),
      workspaceRpc<{ workspaceDir: string; personalWorkspaceDir?: string }>("agent_workspace_info", { id: primaryPartner.id }).catch(() => null),
    ]).then(([backends, binding, wsInfo]) => {
      if (cancelled) return;
      if (Array.isArray(backends)) setExecutionBackends(backends);
      setPartnerBackendId(binding?.backendId || "local");
      setWorkspaceDirInfo(wsInfo);
    });
    return () => { cancelled = true; };
  }, [primaryPartner?.id, primaryPartner?.updatedAt, locale]);

  const updatePartnerExecution = useCallback(async (patch: {
    workspacePolicy?: WorkspacePolicy;
    executionSafetyMode?: AgentProfile["executionSafetyMode"];
    defaultCwd?: string;
  }) => {
    if (!primaryPartner || savingExecution) return;
    setSavingExecution(true);
    setError("");
    try {
      await workspaceRpc("agent_upsert", {
        id: primaryPartner.id,
        slug: primaryPartner.slug,
        name: primaryPartner.name,
        description: primaryPartner.description,
        runtimeProviderId: primaryPartner.runtimeProviderId,
        ...(primaryPartner.runtimeOverride ? { runtimeOverride: primaryPartner.runtimeOverride } : {}),
        defaultCwd: patch.defaultCwd !== undefined ? patch.defaultCwd : (primaryPartner.defaultCwd ?? ""),
        workspacePolicy: patch.workspacePolicy ?? primaryPartner.workspacePolicy,
        executionSafetyMode: patch.executionSafetyMode ?? primaryPartner.executionSafetyMode ?? "auto_approve",
        memoryMode: primaryPartner.memoryMode,
        systemPrompt: primaryPartner.systemPrompt,
        skillIds: primaryPartner.skillIds,
        extensionIds: primaryPartner.extensionIds,
        mcpPolicy: primaryPartner.mcpPolicy,
        avatar: primaryPartner.avatar,
        maxConcurrency: primaryPartner.maxConcurrency,
      });
      onPartnerUpdated?.();
      showNotice(tr("执行边界设置已保存", "Execution boundary saved"));
    } catch (err) {
      setError(typeof err === "string" ? err : err instanceof Error ? err.message : tr("保存执行边界失败。", "Failed to save execution settings."));
    } finally {
      setSavingExecution(false);
    }
  }, [onPartnerUpdated, primaryPartner, savingExecution, setError, showNotice, tr]);

  const handleChangeExecutionBackend = useCallback(async (backendId: string) => {
    if (!primaryPartner) return;
    setPartnerBackendId(backendId);
    try {
      await workspaceRpc("execution_backend_binding_set", {
        scope: "partner",
        targetId: primaryPartner.id,
        backendId,
      });
      showNotice(tr("执行后端已更新", "Execution backend updated"));
    } catch (err) {
      setError(typeof err === "string" ? err : err instanceof Error ? err.message : tr("更新执行后端失败。", "Failed to update execution backend."));
    }
  }, [primaryPartner, setError, showNotice, tr]);

  const handlePickDefaultCwd = useCallback(async () => {
    if (pickingCwd) return;
    setPickingCwd(true);
    try {
      const picked = await invoke<string | null>("agent_pick_directory", {
        title: tr("选择默认兜底工作目录", "Select Fallback Working Directory"),
      });
      if (picked && picked.trim()) {
        await updatePartnerExecution({ defaultCwd: picked.trim() });
      }
    } catch (err) {
      setError(typeof err === "string" ? err : err instanceof Error ? err.message : tr("选择目录失败。", "Failed to pick folder."));
    } finally {
      setPickingCwd(false);
    }
  }, [pickingCwd, setError, tr, updatePartnerExecution]);

  const handleRevealDefaultCwd = useCallback(async () => {
    if (!primaryPartner || revealingCwd) return;
    setRevealingCwd(true);
    try {
      await invoke("agent_workspace_reveal", {
        scope: "agent",
        agentId: primaryPartner.id,
        taskId: null,
        orgId: null,
        rootKey: primaryPartner.defaultCwd?.trim() ? "agent" : "agent_personal",
        relativePath: null,
      });
    } catch (err) {
      setError(typeof err === "string" ? err : err instanceof Error ? err.message : tr("打开目录失败。", "Failed to reveal folder."));
    } finally {
      setRevealingCwd(false);
    }
  }, [primaryPartner, revealingCwd, setError, tr]);

  return (
    <section className="settings-page sec-audit-page" aria-labelledby="security-audit-settings-heading">
      <SettingsHeading
        id="security-audit-settings-heading"
        title={tr("权限与安全", "Permissions & Security")}
        description={tr(
          "检查系统权限，管理「帮我批准」动态策略、已记住的持久授权、执行与目录隔离边界、内核级硬沙箱与安全审计时间线。",
          "Review system permissions and manage adaptive approval policies, persistent grants, execution & workspace boundaries, kernel sandbox, and the unified security audit timeline.",
        )}
      />

      <div className="sec-tab-bar">
        <SegmentedCapsule role="tablist" aria-label={tr("权限与安全视图", "Permissions & Security sections")}>
          <Button
            variant="capsule"
            size="small"
            role="tab"
            data-settings-target="permissions"
            aria-selected={activeTab === "permissions"}
            onClick={() => setActiveTab("permissions")}
          >
            <span className="sec-tab-btn-inner">
              <span>{tr("系统权限", "System Permissions")}</span>
            </span>
          </Button>
          <Button
            variant="capsule"
            size="small"
            role="tab"
            data-settings-target="approvals"
            aria-selected={activeTab === "approvals"}
            onClick={() => setActiveTab("approvals")}
          >
            <span className="sec-tab-btn-inner">
              <span>{tr("审批与授权", "Approvals & Grants")}</span>
              {suggestedRules.length > 0 && (
                <span className="sec-tab-badge" aria-label={tr("{n} 条待确认建议", "{n} pending suggestions", { n: suggestedRules.length })}>
                  {suggestedRules.length}
                </span>
              )}
            </span>
          </Button>
          <Button
            variant="capsule"
            size="small"
            role="tab"
            data-settings-target="sandbox"
            aria-selected={activeTab === "sandbox"}
            onClick={() => setActiveTab("sandbox")}
          >
            <span className="sec-tab-btn-inner">
              <span className={`sec-tab-dot ${sandbox?.supported && sandbox.enabled ? "is-ok" : "is-off"}`} aria-hidden="true" />
              <span>{tr("隔离与沙箱", "Isolation & Sandbox")}</span>
            </span>
          </Button>
          <Button
            variant="capsule"
            size="small"
            role="tab"
            data-settings-target="audit"
            aria-selected={activeTab === "audit"}
            onClick={() => setActiveTab("audit")}
          >
            <span className="sec-tab-btn-inner">
              <span>{tr("审计日志", "Audit Log")}</span>
            </span>
          </Button>
        </SegmentedCapsule>

        {activeTab !== "permissions" && (
          <Button variant="text" size="small" disabled={busy || curatingPolicy} onClick={() => void loadAll()}>
            {busy ? tr("刷新中…", "Refreshing…") : tr("刷新", "Refresh")}
          </Button>
        )}
      </div>

      {/* ==================== TAB 0: SYSTEM PERMISSIONS ==================== */}
      {activeTab === "permissions" && <SystemPermissionsPreferences />}

      {/* ==================== TAB 1: APPROVALS & GRANTS ==================== */}
      {activeTab === "approvals" && (
        <>
          {adaptivePolicy && (
            <SettingsGroup
              title={tr("帮我批准 · 动态学习策略", "Adaptive \"Approve for Me\" Policies")}
              actions={(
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
              )}
            >
              <SettingsRow
                label={tr("学习模式", "Learning Mode")}
                htmlFor="sec-adaptive-mode"
                tooltip={tr(
                  "L0 硬红线（如破坏系统目录、提权、读私钥/{store}、强推远端等）永远不会因学习而放宽。",
                  "L0 hard redlines (destructive system wipes, sudo, reading SSH/{store} secrets, force-push) are never relaxed.",
                  { store: osCredentialStoreShort() },
                )}
                description={tr(
                  "低风险高频操作自动放宽，中风险边界先给建议，拒绝或在审计页点「下次问我」立即收敛。",
                  "Low-risk routines relax automatically, medium-risk boundaries surface as suggestions, and rejections or audit feedback tighten immediately.",
                )}
              >
                <SettingsSelect
                  id="sec-adaptive-mode"
                  aria-label={tr("动态学习模式", "Adaptive learning mode")}
                  value={adaptivePolicy.mode}
                  selectedLabel={getAdaptiveModeLabel(adaptivePolicy.mode, tr)}
                  disabled={busy || curatingPolicy}
                  onChange={(e) => void handleSetAdaptiveMode(e.target.value as AdaptiveApprovalLearningMode)}
                >
                  <option value="tiered">{getAdaptiveModeLabel("tiered", tr)}</option>
                  <option value="suggest_only">{getAdaptiveModeLabel("suggest_only", tr)}</option>
                  <option value="off">{getAdaptiveModeLabel("off", tr)}</option>
                </SettingsSelect>
              </SettingsRow>

              {(adaptivePolicy.rules.length > 0 || adaptivePolicy.lastCuratedSummary) && (
                <div className="sec-policy-summary-bar">
                  <div className="sec-policy-pills">
                    <span className="sync-pill is-green">
                      {tr("放宽 {n}", "{n} Relax", { n: adaptivePolicy.stats.activeAllowCount })}
                    </span>
                    <span className="sync-pill is-danger">
                      {tr("收敛 {n}", "{n} Tighten", { n: adaptivePolicy.stats.activeTightenCount })}
                    </span>
                    {adaptivePolicy.stats.suggestedCount > 0 && (
                      <span className="sync-pill is-warm">
                        {tr("待确认 {n}", "{n} Pending", { n: adaptivePolicy.stats.suggestedCount })}
                      </span>
                    )}
                    {adaptivePolicy.lastCuratedSummary && (
                      <span className="sec-policy-curated-note">{adaptivePolicy.lastCuratedSummary}</span>
                    )}
                  </div>
                  {adaptivePolicy.rules.length > 0 && (
                    confirmClearPolicies ? (
                      <div className="sec-confirm-inline">
                        <Button
                          variant="capsule"
                          size="small"
                          disabled={busy || curatingPolicy}
                          onClick={() => void handleClearAdaptivePolicies()}
                        >
                          {tr("确认清空", "Confirm Clear")}
                        </Button>
                        <Button
                          variant="text"
                          size="small"
                          disabled={busy || curatingPolicy}
                          onClick={() => setConfirmClearPolicies(false)}
                        >
                          {tr("取消", "Cancel")}
                        </Button>
                      </div>
                    ) : (
                      <Button
                        variant="text"
                        size="small"
                        disabled={busy || curatingPolicy}
                        onClick={() => setConfirmClearPolicies(true)}
                      >
                        {tr("全部清空", "Clear All")}
                      </Button>
                    )
                  )}
                </div>
              )}

              {suggestedRules.length > 0 && (
                <div className="sec-suggested-wrap">
                  <div className="sec-suggested-heading">
                    {tr("待确认放宽建议（中风险边界需你拍板）", "Pending Relax Suggestions (Medium-Risk Boundaries)")}
                  </div>
                  {suggestedRules.map((rule) => (
                    <div key={rule.id} className="sec-suggested-card">
                      <div className="sec-rule-top">
                        <span className="sync-pill is-warm">{tr("待确认建议", "Suggested")}</span>
                        <span className="sec-scope-pill">{getAdaptiveRuleScopeLabel(rule, tr)}</span>
                        <span className="sec-meta-muted">
                          {getAdaptiveRuleSourceLabel(rule.source, tr)} · {tr("依据 {n} 次决策", "{n} decisions", { n: rule.evidenceCount })}
                        </span>
                      </div>
                      <div className="sec-rule-title">{rule.scenario}</div>
                      {rule.rationale && <div className="sec-rule-rationale">{rule.rationale}</div>}
                      <div className="sec-rule-footer">
                        {rule.matchHints.length > 0 && (
                          <div className="sec-hint-list">
                            {rule.matchHints.slice(0, 3).map((hint) => (
                              <span key={hint} className="sec-hint-chip" title={hint}>{hint}</span>
                            ))}
                          </div>
                        )}
                        <div className="sec-rule-actions">
                          <Button
                            variant="filled"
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
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {managedRules.length === 0 && suggestedRules.length === 0 ? (
                <div className="sec-empty-box with-divider">
                  <div className="sec-empty-title">{tr("暂未沉淀动态审批策略", "No adaptive approval policies yet")}</div>
                  <div className="sec-empty-desc">
                    {tr(
                      "日常使用「帮我批准」时，连续批准 3 次以上的常规操作会自动沉淀，拒批或在「审计日志」点击「下次问我」会立刻生成收敛规则。",
                      "Routine actions approved 3+ times consistently are learned automatically. Rejections or clicking Ask Next Time in Audit Log create tightening rules right away.",
                    )}
                  </div>
                </div>
              ) : (
                managedRules.map((rule) => {
                  const isAllow = rule.effect === "prefer_allow";
                  const isPaused = rule.status === "paused";
                  const badgeTone = isPaused ? "sec-scope-pill" : isAllow ? "sync-pill is-green" : "sync-pill is-danger";
                  const badgeText = isPaused
                    ? tr("已暂停", "Paused")
                    : isAllow
                      ? tr("优先放行", "Prefer Allow")
                      : tr("必弹窗收敛", "Require Ask");
                  return (
                    <div key={rule.id} className={`sec-rule-row${isPaused ? " is-paused" : ""}`}>
                      <div className="sec-rule-top">
                        <span className={badgeTone}>{badgeText}</span>
                        <span className="sec-scope-pill">{getAdaptiveRuleScopeLabel(rule, tr)}</span>
                        <span className="sec-meta-muted">
                          {getAdaptiveRuleSourceLabel(rule.source, tr)} · {tr("依据 {ev} 次 · 命中 {hits} 次", "{ev} decisions · {hits} hits", {
                            ev: rule.evidenceCount,
                            hits: rule.hitCount,
                          })}
                        </span>
                      </div>
                      <div className="sec-rule-title">{rule.scenario}</div>
                      {rule.rationale && <div className="sec-rule-rationale">{rule.rationale}</div>}
                      <div className="sec-rule-footer">
                        {rule.matchHints.length > 0 && (
                          <div className="sec-hint-list">
                            {rule.matchHints.slice(0, 3).map((hint) => (
                              <span key={hint} className="sec-hint-chip" title={hint}>{hint}</span>
                            ))}
                          </div>
                        )}
                        <div className="sec-rule-actions">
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
                      </div>
                    </div>
                  );
                })
              )}
            </SettingsGroup>
          )}

          <SettingsGroup
            title={mcpGrants.length > 0
              ? tr("已记住的 MCP 服务授权（{count}）", "Remembered MCP Grants ({count})", { count: mcpGrants.length })
              : tr("已记住的 MCP 服务授权", "Remembered MCP Grants")}
            actions={mcpGrants.length > 0 ? (
              <Button variant="text" size="small" disabled={busy} onClick={() => void handleClearMcpGrants()}>
                {tr("全部撤销", "Revoke All")}
              </Button>
            ) : undefined}
          >
            {mcpGrants.length === 0 ? (
              <div className="sec-empty-box">
                <div className="sec-empty-title">{tr("暂无 MCP 始终允许规则", "No saved MCP Always Allow rules")}</div>
                <div className="sec-empty-desc">
                  {tr(
                    "在审批卡片中对 MCP 服务点击「始终允许」后，跨会话授权会显示在此处并可随时撤销。",
                    "When you click Always Allow for an MCP server in an approval card, the persistent grant appears here.",
                  )}
                </div>
              </div>
            ) : (
              mcpGrants.map((grant) => {
                const preview = compactSingleLine(grant.messagePreview || grant.exactKey);
                return (
                  <div key={grant.id} className="sec-grant-row">
                    <div className="sec-grant-copy">
                      <div className="sec-grant-head">
                        <span className="sync-pill is-accent">MCP</span>
                        <span className="sec-grant-title">
                          {grant.toolName ? `${grant.serverName} · ${grant.toolName}` : grant.serverName}
                        </span>
                      </div>
                      {preview && (
                        <code className="sec-code-preview" title={grant.messagePreview || grant.exactKey}>
                          {preview}
                        </code>
                      )}
                      <div className="sec-meta-muted">
                        {tr("跨会话生效 · 授权于 {time}", "Across sessions · Granted {time}", {
                          time: new Date(grant.createdAt).toLocaleString(intlLocale),
                        })}
                      </div>
                    </div>
                    <div className="sec-grant-action">
                      <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleRevokeMcpGrant(grant)}>
                        {tr("撤销", "Revoke")}
                      </Button>
                    </div>
                  </div>
                );
              })
            )}
          </SettingsGroup>

          <SettingsGroup
            title={commandGrants.length > 0
              ? tr("已记住的命令与外发授权（{count}）", "Remembered Command & Outbound Grants ({count})", { count: commandGrants.length })
              : tr("已记住的命令与外发授权", "Remembered Command & Outbound Grants")}
            actions={commandGrants.length > 0 ? (
              <Button variant="text" size="small" disabled={busy} onClick={() => void handleClearCommandGrants()}>
                {tr("全部撤销", "Revoke All")}
              </Button>
            ) : undefined}
          >
            {commandGrants.length === 0 ? (
              <div className="sec-empty-box">
                <div className="sec-empty-title">{tr("暂无项目级或全局持久放行规则", "No saved project or global command grants")}</div>
                <div className="sec-empty-desc">
                  {tr(
                    "在审批卡片中点击「本项目同类放行」或「始终允许」后显示在此处（跨任务、跨引擎生效）；高危破坏性命令永远不会被记住。",
                    "Commands granted via Allow in Project or Always Allow appear here (working across tasks and engines). High-risk destructive commands are never remembered.",
                  )}
                </div>
              </div>
            ) : (
              commandGrants.map((grant) => {
                const fullCmd = grant.commandPreview || grant.exactKey;
                const preview = compactSingleLine(fullCmd);
                const kindTone = grant.actionKind === "external_send" ? "sync-pill is-warm" : "sec-scope-pill";
                const scopeLabel = grant.scopeKind === "project"
                  ? (grant.projectName
                      ? tr("项目：{name}", "Project: {name}", { name: grant.projectName })
                      : grant.cwdPrefix
                        ? tr("目录：{name}", "Dir: {name}", { name: lastPathSegment(grant.cwdPrefix) || grant.cwdPrefix })
                        : tr("项目级", "Project"))
                  : tr("全局", "Global");
                return (
                  <div key={grant.id} className="sec-grant-row">
                    <div className="sec-grant-copy">
                      <div className="sec-grant-head">
                        <span className={kindTone}>{getGrantActionKindLabel(grant.actionKind, tr)}</span>
                        <span className="sync-pill is-accent">{scopeLabel}</span>
                        <span className="sec-grant-title">{grant.label}</span>
                      </div>
                      {preview && (
                        <code className="sec-code-preview" title={fullCmd}>
                          {preview}
                        </code>
                      )}
                      <div className="sec-meta-muted">
                        {grant.engine ? `${grant.engine} · ` : ""}
                        {tr("授权于 {time}", "Granted {time}", {
                          time: new Date(grant.createdAt).toLocaleString(intlLocale),
                        })}
                      </div>
                    </div>
                    <div className="sec-grant-action">
                      <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleRevokeCommandGrant(grant)}>
                        {tr("撤销", "Revoke")}
                      </Button>
                    </div>
                  </div>
                );
              })
            )}
          </SettingsGroup>
        </>
      )}

      {/* ==================== TAB 2: ISOLATION & KERNEL SANDBOX ==================== */}
      {activeTab === "sandbox" && primaryPartner && (() => {
        const effectiveWorkspacePolicy = primaryPartner.workspacePolicy === "shared" ? "shared" : "isolated_dir";
        const workspacePolicyLabel = effectiveWorkspacePolicy === "shared"
          ? tr("直接修改原目录", "Edit Original Directory Directly")
          : tr("安全隔离（自动）", "Isolated (Auto)");
        const activeBackend = executionBackends.find((b) => b.id === partnerBackendId) ?? executionBackends[0];
        const customCwd = primaryPartner.defaultCwd?.trim() ?? "";
        const personalDir = workspaceDirInfo?.personalWorkspaceDir ?? (!customCwd ? workspaceDirInfo?.workspaceDir : undefined);
        const activeDir = customCwd || personalDir || "";
        return (
          <SettingsGroup
            data-settings-target="execution"
            title={tr("执行与目录边界", "Execution & Workspace Boundaries")}
          >
            <SettingsRow
              label={tr("工作区隔离策略", "Workspace Isolation")}
              htmlFor="sec-workspace-policy"
              description={tr(
                "控制任务读写本地文件时的目录边界；安全隔离会在独立工作树或临时目录中执行变更。",
                "Controls directory isolation when tasks modify local files; Isolated mode runs changes in an isolated worktree or staging folder.",
              )}
            >
              <SettingsSelect
                id="sec-workspace-policy"
                aria-label={tr("工作区隔离策略", "Workspace isolation policy")}
                value={effectiveWorkspacePolicy}
                selectedLabel={workspacePolicyLabel}
                disabled={savingExecution}
                onChange={(e) => {
                  void updatePartnerExecution({ workspacePolicy: e.target.value as WorkspacePolicy });
                }}
              >
                <option value="isolated_dir">{tr("安全隔离（自动）", "Isolated (Auto)")}</option>
                <option value="shared">{tr("直接修改原目录", "Edit Original Directory Directly")}</option>
              </SettingsSelect>
            </SettingsRow>

            {executionBackends.length > 1 && (
              <SettingsRow
                label={tr("默认执行后端", "Default Execution Backend")}
                htmlFor="sec-exec-backend"
                description={tr(
                  "选择默认运行在本机，还是由已安装插件提供的容器或远程开发机中（空间可单独覆盖）。",
                  "Run locally by default or inside a container / remote dev backend provided by installed plugins (overridable per Space).",
                )}
              >
                <SettingsSelect
                  id="sec-exec-backend"
                  aria-label={tr("默认执行后端", "Default execution backend")}
                  value={partnerBackendId}
                  selectedLabel={activeBackend?.label || tr("本机进程（默认）", "Local Process (Default)")}
                  onChange={(e) => { void handleChangeExecutionBackend(e.target.value); }}
                >
                  {executionBackends.map((b) => (
                    <option key={b.id} value={b.id}>{b.label}</option>
                  ))}
                </SettingsSelect>
              </SettingsRow>
            )}

            <SettingsRow
              label={tr("全局严格只读限制", "Global Strict Read-Only Lock")}
              htmlFor="sec-readonly-lock"
              description={tr(
                "开启后，所有任务与外部消息通道均锁定为只读分析，禁止写文件与执行写命令（未开启时默认采用「帮我批准」，可在单次任务内切换）。",
                "Locks all tasks and external channels to strictly read-only analysis, blocking file writes and write commands (otherwise defaults to Auto Review, switchable per task).",
              )}
            >
              <SettingsSwitch
                id="sec-readonly-lock"
                aria-label={tr("全局严格只读限制", "Global strict read-only lock")}
                checked={primaryPartner.executionSafetyMode === "readonly"}
                disabled={savingExecution}
                onChange={(e) => {
                  void updatePartnerExecution({
                    executionSafetyMode: e.target.checked ? "readonly" : "auto_approve",
                  });
                }}
              />
            </SettingsRow>

            <SettingsRow
              label={tr("无空间任务默认目录", "Fallback Working Directory")}
              description={
                activeDir
                  ? tr(
                      "仅在任务未归属任何空间时作为起始目录使用（当前：{path}）。项目目录请在对应「空间设置」中配置。",
                      "Fallback starting folder only for tasks not in a Space (current: {path}). Configure project folders in Space Settings.",
                      { path: compactDisplayPath(activeDir) },
                    )
                  : tr(
                      "仅在任务未归属任何空间时作为起始目录使用，默认使用 Keyline 托管隔离目录。",
                      "Fallback starting folder only for tasks not in a Space; defaults to Keyline's managed isolated folder.",
                    )
              }
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <Button
                  type="button"
                  variant="glass"
                  size="small"
                  disabled={pickingCwd || savingExecution}
                  onClick={() => { void handlePickDefaultCwd(); }}
                >
                  {pickingCwd ? tr("选择中…", "Selecting…") : tr("选择目录…", "Choose Folder…")}
                </Button>
                {activeDir && (
                  <Button
                    type="button"
                    variant="text"
                    size="small"
                    disabled={revealingCwd}
                    onClick={() => { void handleRevealDefaultCwd(); }}
                  >
                    {revealingCwd ? tr("打开中…", "Opening…") : revealInFileManagerLabel()}
                  </Button>
                )}
                {customCwd && (
                  <Button
                    type="button"
                    variant="text"
                    size="small"
                    disabled={savingExecution}
                    onClick={() => { void updatePartnerExecution({ defaultCwd: "" }); }}
                  >
                    {tr("恢复默认隔离目录", "Reset to Isolated")}
                  </Button>
                )}
              </div>
            </SettingsRow>
          </SettingsGroup>
        );
      })()}

      {activeTab === "sandbox" && !sandbox && (
        <p className="settings-note" role="status">{tr("正在读取内核沙箱策略…", "Loading kernel sandbox settings…")}</p>
      )}
      {activeTab === "sandbox" && sandbox && !sandbox.supported && (
        <SettingsGroup title={tr("子进程隔离", "Subprocess isolation")}>
          <p className="settings-note" role="status">
            {tr(
              "Keyline 在 {platform} 上暂不提供内核沙箱。外部命令可能拥有当前用户的文件和网络访问权限。请在批准前核对命令和工作目录。",
              "Keyline does not provide a kernel sandbox on {platform}. External commands may have your file and network access. Check the command and working directory before approving.",
              { platform: sandbox.platform === "win32" ? "Windows" : sandbox.platform },
            )}
          </p>
        </SettingsGroup>
      )}
      {activeTab === "sandbox" && sandbox?.supported && (
        <>
          <SettingsGroup>
            <div className="sec-hero-card">
              <div className="sec-hero-main">
                <span className={`sec-hero-badge${sandbox.enabled ? " is-active" : ""}`} aria-hidden="true">
                  <svg width="17" height="17" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M8 1.9 13 3.9v3.8c0 3-2.1 5.3-5 6.1-2.9-.8-5-3.1-5-6.1V3.9L8 1.9Z" />
                    {sandbox.enabled && <path d="m5.8 8 1.5 1.5 3-3.1" />}
                  </svg>
                </span>
                <div className="sec-hero-copy">
                  <div className="sec-hero-title-row">
                    <span className="sec-hero-title">
                      {tr("内核级子进程沙箱（macOS Seatbelt）", "Kernel-Level Subprocess Sandbox (macOS Seatbelt)")}
                    </span>
                    <span className={`sync-pill ${sandbox.enabled ? "is-green" : "is-warm"}`}>
                      {sandbox.enabled ? tr("防护运行中", "Active") : tr("已停用", "Disabled")}
                    </span>
                  </div>
                  <div className="sec-hero-sub">
                    {tr(
                      "通过 macOS sandbox-exec 在系统内核层隔离外部 CLI 与小工具子进程，兜底阻断凭据越界访问。",
                      "Isolates external CLI and Micro-Tool subprocesses at the OS kernel level via macOS sandbox-exec.",
                    )}
                  </div>
                </div>
              </div>
              <SettingsSwitch
                id="sec-sandbox-enabled"
                aria-label={tr("启用内核级子进程沙箱", "Enable kernel-level subprocess sandbox")}
                checked={sandbox.enabled}
                onChange={(e) => void updateSandbox({ enabled: e.target.checked })}
              />
            </div>
          </SettingsGroup>

          <SettingsGroup
            title={tr("隔离范围与边界", "Isolation Scope & Boundaries")}
            className={`sec-sandbox-sub${!sandbox.enabled ? " is-disabled" : ""}`}
          >
            <SettingsRow
              label={tr("拦截高敏凭据目录", "Block Sensitive Credential Paths")}
              htmlFor="sec-sandbox-sensitive"
              description={tr(
                "强制禁止子进程读写 ~/.ssh、~/.aws、~/.gnupg、~/.kube 与浏览器 Cookie / Login Data；小工具与内置沙箱同时封禁系统钥匙串，外部 CLI/ACP 主进程则交由系统钥匙串 ACL 与 L0 审批红线防护以兼容 OAuth 登录态。",
                "Forbid subprocesses from reading or writing ~/.ssh, ~/.aws, ~/.gnupg, ~/.kube, and browser Cookies/Login Data; Keychains remain blocked for Micro-Tools & built-in sandboxes, while external CLI/ACP master processes rely on macOS Keychain ACL + L0 approval redlines so OAuth sign-in keeps working.",
              )}
            >
              <SettingsSwitch
                id="sec-sandbox-sensitive"
                aria-label={tr("拦截高敏凭据目录", "Block sensitive credential paths")}
                checked={sandbox.protectSensitivePaths}
                disabled={!sandbox.enabled}
                onChange={(e) => void updateSandbox({ protectSensitivePaths: e.target.checked })}
              />
            </SettingsRow>

            <SettingsRow
              label={tr("覆盖外部 CLI 引擎子进程", "Apply to External CLI Runtimes")}
              htmlFor="sec-sandbox-cli"
              description={tr(
                "按任务的执行安全模式（readonly / auto_approve 等）自动收紧 CLI 进程写入范围。",
                "Automatically restrict CLI write boundaries based on each task's execution security mode.",
              )}
            >
              <SettingsSwitch
                id="sec-sandbox-cli"
                aria-label={tr("覆盖外部 CLI 引擎子进程", "Apply to external CLI runtimes")}
                checked={sandbox.applyToCliRuntimes}
                disabled={!sandbox.enabled}
                onChange={(e) => void updateSandbox({ applyToCliRuntimes: e.target.checked })}
              />
            </SettingsRow>

            <SettingsRow
              label={tr("覆盖小工具 process:exec 子进程", "Apply to Micro-Tool process:exec")}
              htmlFor="sec-sandbox-microtools"
              description={tr(
                "对 Python / CLI 小工具白名单子进程施加 OS 级只读目录与出站网络策略。",
                "Enforce OS-level directory and outbound network policies on allowlisted Micro-Tool subprocesses.",
              )}
            >
              <SettingsSwitch
                id="sec-sandbox-microtools"
                aria-label={tr("覆盖小工具 process:exec 子进程", "Apply to Micro-Tool subprocesses")}
                checked={sandbox.applyToMicroTools}
                disabled={!sandbox.enabled}
                onChange={(e) => void updateSandbox({ applyToMicroTools: e.target.checked })}
              />
            </SettingsRow>

            <SettingsRow
              label={tr("小工具默认出站网络策略", "Default Micro-Tool Network Policy")}
              htmlFor="sec-sandbox-net"
              description={tr(
                "当小工具未声明 net:read / net:write 权限时的内核级出站网络约束。",
                "Kernel-level outbound network restriction when a Micro-Tool does not declare network permissions.",
              )}
            >
              <SettingsSelect
                id="sec-sandbox-net"
                aria-label={tr("小工具默认出站网络策略", "Default Micro-Tool outbound network policy")}
                value={sandbox.networkPolicyForMicroTools}
                selectedLabel={getNetworkPolicyLabel(sandbox.networkPolicyForMicroTools, tr)}
                disabled={!sandbox.enabled}
                onChange={(e) => void updateSandbox({
                  networkPolicyForMicroTools: e.target.value as OsSandboxSettingsView["networkPolicyForMicroTools"],
                })}
              >
                <option value="allow">{getNetworkPolicyLabel("allow", tr)}</option>
                <option value="localhost_only">{getNetworkPolicyLabel("localhost_only", tr)}</option>
                <option value="deny">{getNetworkPolicyLabel("deny", tr)}</option>
              </SettingsSelect>
            </SettingsRow>
          </SettingsGroup>
        </>
      )}

      {/* ==================== TAB 3: AUDIT LOG ==================== */}
      {activeTab === "audit" && (
        <>
          {summary && (
            <SettingsGroup title={tr("近 30 天安全审计总览", "30-Day Security Audit Summary")}>
              <div className="sec-kpi-grid">
                <div className="sec-kpi-item">
                  <span className="sec-kpi-label">{tr("审计事件总数", "Total Events")}</span>
                  <span className="sec-kpi-value">{summary.total.toLocaleString(intlLocale)}</span>
                  <span className="sec-kpi-sub">{tr("近 30 天记录", "Last 30 days")}</span>
                </div>
                <div className="sec-kpi-item">
                  <span className="sec-kpi-label">{tr("高风险事件", "High-Risk Events")}</span>
                  <span className={`sec-kpi-value${summary.highRiskCount > 0 ? " is-danger" : ""}`}>
                    {summary.highRiskCount.toLocaleString(intlLocale)}
                  </span>
                  <span className="sec-kpi-sub">{tr("高危与严重级别", "High & critical")}</span>
                </div>
                <div className="sec-kpi-item">
                  <span className="sec-kpi-label">{tr("已拦截 / 已拒绝", "Blocked / Denied")}</span>
                  <span className="sec-kpi-value">{summary.deniedOrRejectedCount.toLocaleString(intlLocale)}</span>
                  <span className="sec-kpi-sub">{tr("规则拦截或人工拒批", "Blocked or rejected")}</span>
                </div>
              </div>
            </SettingsGroup>
          )}

          <SettingsGroup
            title={tr("统一安全审计时间线", "Unified Security Audit Timeline")}
            actions={(
              <div className="settings-inline-controls">
                <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleExport("json")}>
                  {tr("导出 JSON", "JSON")}
                </Button>
                <Button variant="capsule" size="small" disabled={busy} onClick={() => void handleExport("csv")}>
                  {tr("导出 CSV", "CSV")}
                </Button>
                <Button variant="text" size="small" disabled={busy} onClick={() => void handleClearOld()}>
                  {tr("清理 30 天前", "Clear > 30d")}
                </Button>
              </div>
            )}
          >
            <div className="sec-audit-toolbar">
              <SettingsInput
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={tr("搜索动作、命令目标或伙伴…", "Search actions, targets, or Partners…")}
                aria-label={tr("搜索审计记录", "Search audit logs")}
              />
              <SettingsSelect
                aria-label={tr("按分类筛选", "Filter by category")}
                value={categoryFilter}
                selectedLabel={selectedCategoryLabel}
                onChange={(e) => setCategoryFilter(e.target.value)}
              >
                <option value="">{tr("全部分类", "All Categories")}</option>
                {AUDIT_CATEGORY_KEYS.map((k) => (
                  <option key={k} value={k}>{getCategoryLabel(k, tr)}</option>
                ))}
              </SettingsSelect>
              <SettingsSelect
                aria-label={tr("按风险级别筛选", "Filter by risk level")}
                value={riskFilter}
                selectedLabel={selectedRiskLabel}
                onChange={(e) => setRiskFilter(e.target.value)}
              >
                <option value="">{tr("全部风险", "All Risks")}</option>
                <option value="low">{getRiskLabel("low", tr)}</option>
                <option value="medium">{getRiskLabel("medium", tr)}</option>
                <option value="high">{getRiskLabel("high", tr)}</option>
                <option value="critical">{getRiskLabel("critical", tr)}</option>
              </SettingsSelect>
            </div>

            {events.length === 0 ? (
              <div className="sec-empty-box">
                <div className="sec-empty-title">{tr("暂无匹配的安全审计记录", "No matching security audit entries")}</div>
                <div className="sec-empty-desc">
                  {tr(
                    "当发生审批决策、AI 自动放行、机密盲填、权限开通、外发消息或沙箱变更时会自动记录。",
                    "Approval decisions, AI auto-approvals, secret injections, capability grants, outbound sends, and sandbox changes appear here.",
                  )}
                </div>
              </div>
            ) : (
              <>
                {events.slice(0, 40).map((ev) => {
                  const canTighten = (
                    ev.action === "auto_approve_fast_allow"
                    || ev.action === "auto_approve_ai_review"
                    || ev.action === "auto_approve_fallback_allow"
                    || ev.action === "runtime_command_grant_hit"
                  )
                    && ev.outcome === "allowed"
                    && Boolean(ev.target);
                  const reasonText = typeof ev.detail?.reason === "string" ? ev.detail.reason.trim() : "";
                  const targetPreview = ev.target ? compactSingleLine(ev.target) : "";
                  return (
                    <div key={ev.id} className="sec-audit-row">
                      <div className="sec-audit-row-top">
                        <div className="sec-audit-row-left">
                          <span className="sec-scope-pill">{getCategoryLabel(ev.category, tr)}</span>
                          <span className="sec-audit-action">{getAuditActionLabel(ev.action, tr)}</span>
                        </div>
                        <div className="sec-audit-row-right">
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
                          <span className={`sync-pill ${getAuditOutcomeTone(ev)}`}>
                            {getRiskLabel(ev.riskLevel, tr)} · {getOutcomeLabel(ev.outcome, tr)}
                          </span>
                        </div>
                      </div>
                      {targetPreview && (
                        <code className="sec-code-preview" title={ev.target}>
                          {targetPreview}
                        </code>
                      )}
                      {reasonText && (
                        <div className="sec-audit-reason">{reasonText}</div>
                      )}
                      <div className="sec-audit-meta">
                        <span>{new Date(ev.createdAt).toLocaleString(intlLocale)}</span>
                        {ev.actorName && <span>· {ev.actorName}</span>}
                      </div>
                    </div>
                  );
                })}
                {events.length > 40 && (
                  <div className="sec-audit-footer-note">
                    {tr("仅展示最近 40 条匹配记录，完整历史可使用右上角导出 JSON / CSV。", "Showing latest 40 matching entries. Export JSON / CSV above for full history.")}
                  </div>
                )}
              </>
            )}
          </SettingsGroup>
        </>
      )}
    </section>
  );
}
