import type { ExecutionSafetyMode, RuntimeProviderRecord } from "../../packages/agent/protocol.ts";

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
    shortLabel: "请求批准",
    optionLabel: "请求批准（写文件与命令逐项确认）",
    description: "写文件与执行命令前逐项请求你确认，最稳妥",
    tone: "neutral",
    engineHints: {
      codex: "Codex untrusted · 人工逐项审批",
      claude: "Claude default · 人工逐项审批",
      other: "写文件与执行命令前均需审批",
    },
  },
  workspace_write: {
    id: "workspace_write",
    shortLabel: "按需批准",
    optionLabel: "按需批准（工作区内放行，高危需确认）",
    description: "工作区内读写自动放行，越界写入与高危命令需确认",
    tone: "neutral",
    engineHints: {
      codex: "Codex workspace-write · on-request",
      claude: "Claude acceptEdits · 越界/命令需确认",
      other: "工作区内编辑放行，命令与越界需审批",
    },
  },
  auto_approve: {
    id: "auto_approve",
    shortLabel: "帮我批准",
    optionLabel: "帮我批准（AI 安全审查自动评估）",
    description: "只读与工作区编辑自动放行，所有执行命令均由安全审查模型逐项语义评估",
    tone: "auto",
    engineHints: {
      codex: "Codex --approve-for-me (auto_review)",
      claude: "Claude auto · 自动安全分类器",
      other: "只读与工作区编辑放行 · 所有执行命令由系统辅助模型安全审查",
    },
  },
  full_auto: {
    id: "full_auto",
    shortLabel: "完全访问",
    optionLabel: "完全访问（解除沙箱限制，全程免确认）",
    description: "解除沙箱与审批限制，全程自动执行（请注意系统风险）",
    tone: "danger",
    engineHints: {
      codex: "Codex danger-full-access · never",
      claude: "Claude bypassPermissions",
      other: "解除沙箱与审批限制，全程免确认",
    },
  },
  readonly: {
    id: "readonly",
    shortLabel: "只读模式",
    optionLabel: "只读模式（仅分析，禁止写文件与命令）",
    description: "仅允许浏览与分析，禁止修改文件与执行写命令",
    tone: "readonly",
    engineHints: {
      codex: "Codex read-only",
      claude: "Claude plan · 只读审查",
      other: "只读沙箱，拒绝写入与写命令",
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
  fallback: ExecutionSafetyMode = "approve_high_risk",
): ExecutionSafetyMode {
  return isExecutionSafetyMode(raw) ? raw : fallback;
}

export function resolveEffectiveSafetyMode(
  partnerDefault?: ExecutionSafetyMode | null,
  sessionOverride?: ExecutionSafetyMode | null,
): {
  defaultMode: ExecutionSafetyMode;
  effectiveMode: ExecutionSafetyMode;
  isOverridden: boolean;
} {
  const defaultMode = normalizeExecutionSafetyMode(partnerDefault, "approve_high_risk");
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
