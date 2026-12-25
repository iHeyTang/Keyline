import {
  DEFAULT_EXECUTION_SAFETY_MODE,
  type ExecutionSafetyMode,
  type RuntimeProviderRecord,
} from "../../packages/agent/protocol.ts";
import { tr } from "./i18n.ts";

export { DEFAULT_EXECUTION_SAFETY_MODE };

export interface ExecutionSafetyModeMeta {
  id: ExecutionSafetyMode;
  shortLabel: string;
  optionLabel: string;
  description: string;
  tone: "neutral" | "auto" | "danger" | "readonly";
  engineHints: {
    codex: string;
    claude: string;
    other: string;
  };
}

// Ordered strictly by autonomy from lowest (most restricted) to highest (full access).
export const EXECUTION_SAFETY_MODE_ORDER: readonly ExecutionSafetyMode[] = [
  "readonly",
  "approve_high_risk",
  "workspace_write",
  "auto_approve",
  "full_auto",
];

export const EXECUTION_SAFETY_MODE_META: Record<ExecutionSafetyMode, ExecutionSafetyModeMeta> = {
  approve_high_risk: {
    id: "approve_high_risk",
    get shortLabel() { return tr("请求批准", "Ask Approval"); },
    get optionLabel() { return tr("请求批准（写文件与命令逐项确认）", "Ask Approval (confirm each write & command)"); },
    get description() { return tr("写文件与执行命令前逐项请求你确认，最稳妥", "Ask for your confirmation before every file write or command (safest)"); },
    tone: "neutral",
    engineHints: {
      get codex() { return tr("Codex untrusted · 人工逐项审批", "Codex untrusted · Manual approval per action"); },
      get claude() { return tr("Claude default · 人工逐项审批", "Claude default · Manual approval per action"); },
      get other() { return tr("写文件与执行命令前均需审批", "Approval required before file writes and commands"); },
    },
  },
  workspace_write: {
    id: "workspace_write",
    get shortLabel() { return tr("按需批准", "On Request"); },
    get optionLabel() { return tr("按需批准（工作区内放行，高危需确认）", "On Request (allow workspace edits, confirm high-risk)"); },
    get description() { return tr("工作区内读写自动放行，越界写入与高危命令需确认", "Allow reads and writes inside the workspace; confirm out-of-bounds writes and high-risk commands"); },
    tone: "neutral",
    engineHints: {
      codex: "Codex workspace-write · on-request",
      get claude() { return tr("Claude default · 工作区内放行，越界/命令/外部MCP需确认", "Claude default · Allow workspace edits; confirm out-of-bounds, commands & external MCP"); },
      get other() { return tr("工作区内编辑放行，命令与越界需审批", "Allow workspace edits; commands & out-of-bounds need approval"); },
    },
  },
  auto_approve: {
    id: "auto_approve",
    get shortLabel() { return tr("帮我批准", "Auto Review"); },
    get optionLabel() { return tr("帮我批准（常规自动放行，仅拦截高危红线）", "Auto Review (Auto-allow routine ops, ask on hard redlines)"); },
    get description() { return tr("常规开发、测试、Git、工作区读写与联网自动放行，仅在不可逆高危操作或你设定的边界前弹窗确认", "Automatically allows routine dev, test, Git, workspace, and web ops; only asks before irreversible high-risk actions or your tightened boundaries"); },
    tone: "auto",
    engineHints: {
      get codex() { return tr("Codex workspace-write · Keyline 统一安全审查（常规自动放行）", "Codex workspace-write · Unified Keyline safety review (auto-allow routine ops)"); },
      get claude() { return tr("Claude default · Keyline 统一安全审查（常规自动放行）", "Claude default · Unified Keyline safety review (auto-allow routine ops)"); },
      get other() { return tr("Keyline 统一安全审查 · 常规操作自动放行，高危红线弹窗确认", "Unified Keyline safety review · Routine ops auto-allowed, hard redlines ask"); },
    },
  },
  full_auto: {
    id: "full_auto",
    get shortLabel() { return tr("完全访问", "Full Access"); },
    get optionLabel() { return tr("完全访问（解除沙箱限制，全程免确认）", "Full Access (no sandbox, no confirmations)"); },
    get description() { return tr("解除沙箱与审批限制，全程自动执行（请注意系统风险）", "Disable sandbox and approval checks for fully automatic execution (use with caution)"); },
    tone: "danger",
    engineHints: {
      codex: "Codex danger-full-access · never",
      claude: "Claude bypassPermissions",
      get other() { return tr("解除沙箱与审批限制，全程免确认", "No sandbox or approval checks; runs without confirmation"); },
    },
  },
  readonly: {
    id: "readonly",
    get shortLabel() { return tr("只读模式", "Read-Only"); },
    get optionLabel() { return tr("只读模式（仅分析，禁止写文件与命令）", "Read-Only (analysis only, no file writes or commands)"); },
    get description() { return tr("仅允许浏览与分析，禁止修改文件与执行写命令", "Allow browsing and analysis only; block file modifications and write commands"); },
    tone: "readonly",
    engineHints: {
      codex: "Codex read-only",
      get claude() { return tr("Claude plan · 只读审查", "Claude plan · Read-only review"); },
      get other() { return tr("只读沙箱，拒绝写入与写命令", "Read-only sandbox; blocks writes and write commands"); },
    },
  },
};

export function isExecutionSafetyMode(raw: unknown): raw is ExecutionSafetyMode {
  return (
    raw === "readonly"
    || raw === "workspace_write"
    || raw === "approve_high_risk"
    || raw === "auto_approve"
    || raw === "full_auto"
  );
}

export function normalizeExecutionSafetyMode(
  raw: unknown,
  fallback: ExecutionSafetyMode = DEFAULT_EXECUTION_SAFETY_MODE,
): ExecutionSafetyMode {
  return isExecutionSafetyMode(raw) ? raw : fallback;
}

export function resolveEffectiveSafetyMode(
  baseDefault?: ExecutionSafetyMode | null,
  sessionOverride?: ExecutionSafetyMode | null,
): {
  defaultMode: ExecutionSafetyMode;
  effectiveMode: ExecutionSafetyMode;
  isOverridden: boolean;
} {
  const defaultMode = normalizeExecutionSafetyMode(baseDefault, DEFAULT_EXECUTION_SAFETY_MODE);
  const effectiveMode = isExecutionSafetyMode(sessionOverride) ? sessionOverride : defaultMode;
  return {
    defaultMode,
    effectiveMode,
    isOverridden: isExecutionSafetyMode(sessionOverride) && sessionOverride !== defaultMode,
  };
}

export function resolveSafetyModeEngineHint(
  mode: ExecutionSafetyMode,
  provider?: Pick<RuntimeProviderRecord, "preset" | "name" | "command"> | null,
): string {
  const meta = EXECUTION_SAFETY_MODE_META[mode];
  const preset = (provider?.preset ?? "").toLowerCase();
  const name = (provider?.name ?? "").toLowerCase();
  const cmd = (provider?.command ?? "").toLowerCase();
  if (preset === "codex" || name.includes("codex") || /\bcodex(?:\.exe)?$/.test(cmd)) {
    return meta.engineHints.codex;
  }
  if (preset === "claude" || name.includes("claude") || /\bclaude(?:\.exe)?$/.test(cmd)) {
    return meta.engineHints.claude;
  }
  return meta.engineHints.other;
}
