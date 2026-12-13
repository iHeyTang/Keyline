import type { RuntimePreset, RuntimeProviderRecord } from "./protocol.ts";

export type BudgetExceedAction = "ask_approval" | "downgrade_model" | "block";
export type TaskComplexityTier = "simple" | "standard" | "complex";

export interface BudgetRoutingPolicy {
  dailyBudgetUsd?: number;
  weeklyBudgetUsd?: number;
  monthlyBudgetUsd?: number;
  automationDailyBudgetUsd?: number;
  perProjectMonthlyBudgets: Record<string, number>;
  softWarningRatio: number;
  onExceedAction: BudgetExceedAction;
  tieredRoutingEnabled: boolean;
  economyProviderId?: string;
  economyModelByPreset: Record<string, string>;
}

export const BUDGET_ROUTING_SETTING_KEY = "budget_routing_policy";

export const DEFAULT_ECONOMY_MODELS_BY_PRESET: Readonly<Record<string, string>> = {
  codex: "gpt-5.3-codex",
  claude: "haiku",
  gemini: "gemini-2.5-flash",
  qwen: "qwen3-coder-flash",
  dsh: "deepseek-flash",
  cursor: "auto",
  kimi: "kimi-k2-turbo-preview",
};

export const DEFAULT_BUDGET_ROUTING_POLICY: BudgetRoutingPolicy = {
  perProjectMonthlyBudgets: {},
  softWarningRatio: 0.8,
  onExceedAction: "ask_approval",
  tieredRoutingEnabled: false,
  economyModelByPreset: { ...DEFAULT_ECONOMY_MODELS_BY_PRESET },
};

function sanitizeCap(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return Math.round(num * 100) / 100;
}

export function normalizeBudgetRoutingPolicy(raw?: Partial<BudgetRoutingPolicy> | null): BudgetRoutingPolicy {
  const onExceedAction: BudgetExceedAction =
    raw?.onExceedAction === "downgrade_model" || raw?.onExceedAction === "block"
      ? raw.onExceedAction
      : "ask_approval";
  const softRatioNum = Number(raw?.softWarningRatio);
  const softWarningRatio = Number.isFinite(softRatioNum) && softRatioNum >= 0.3 && softRatioNum <= 0.99
    ? Math.round(softRatioNum * 100) / 100
    : DEFAULT_BUDGET_ROUTING_POLICY.softWarningRatio;

  const perProjectMonthlyBudgets: Record<string, number> = {};
  if (raw?.perProjectMonthlyBudgets && typeof raw.perProjectMonthlyBudgets === "object") {
    for (const [k, v] of Object.entries(raw.perProjectMonthlyBudgets)) {
      const cap = sanitizeCap(v);
      if (k.trim() && cap !== undefined) {
        perProjectMonthlyBudgets[k.trim()] = cap;
      }
    }
  }

  const economyModelByPreset: Record<string, string> = { ...DEFAULT_ECONOMY_MODELS_BY_PRESET };
  if (raw?.economyModelByPreset && typeof raw.economyModelByPreset === "object") {
    for (const [k, v] of Object.entries(raw.economyModelByPreset)) {
      if (k.trim() && typeof v === "string" && v.trim()) {
        economyModelByPreset[k.trim().toLowerCase()] = v.trim();
      }
    }
  }

  const dailyBudgetUsd = sanitizeCap(raw?.dailyBudgetUsd);
  const weeklyBudgetUsd = sanitizeCap(raw?.weeklyBudgetUsd);
  const monthlyBudgetUsd = sanitizeCap(raw?.monthlyBudgetUsd);
  const automationDailyBudgetUsd = sanitizeCap(raw?.automationDailyBudgetUsd);
  const economyProviderId = typeof raw?.economyProviderId === "string" && raw.economyProviderId.trim()
    ? raw.economyProviderId.trim()
    : undefined;

  return {
    ...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {}),
    ...(weeklyBudgetUsd !== undefined ? { weeklyBudgetUsd } : {}),
    ...(monthlyBudgetUsd !== undefined ? { monthlyBudgetUsd } : {}),
    ...(automationDailyBudgetUsd !== undefined ? { automationDailyBudgetUsd } : {}),
    perProjectMonthlyBudgets,
    softWarningRatio,
    onExceedAction,
    tieredRoutingEnabled: raw?.tieredRoutingEnabled === true,
    ...(economyProviderId ? { economyProviderId } : {}),
    economyModelByPreset,
  };
}

export interface ComplexityAssessment {
  tier: TaskComplexityTier;
  score: number;
  reasons: string[];
}

const COMPLEX_PATTERN = /(架构|重构|安全审计|并发|死锁|迁移|全量|跨模块|多文件|性能优化|源码分析|design doc|architect|refactor|security audit|migration|concurrency|root cause|distributed|benchmark)/i;
const SIMPLE_PATTERN = /(翻译|润色|摘要|总结|格式化|提取|分类|改写|拼写|简报|日报|巡检|提醒|summarize|translate|format|extract|classify|proofread|triage|status check|headline)/i;

/**
 * Deterministic 0-Token heuristic complexity classifier used for tiered model routing.
 */
export function classifyTaskComplexity(
  prompt: string,
  meta: {
    attachmentCount?: number;
    isAutomation?: boolean;
    taskKind?: string;
    hasCodeBlock?: boolean;
  } = {},
): ComplexityAssessment {
  const clean = (prompt || "").trim();
  const reasons: string[] = [];
  let score = 0;

  if (clean.length <= 160) {
    score -= 2;
    reasons.push("短指令（≤160字）");
  } else if (clean.length >= 1_200) {
    score += 3;
    reasons.push("长上下文指令（≥1200字）");
  } else if (clean.length >= 450) {
    score += 1;
  }

  if (meta.taskKind === "review") {
    score += 2;
    reasons.push("评审类任务需深度推理");
  }
  if (meta.isAutomation) {
    score -= 1;
    reasons.push("定时/监控自动化任务");
  }
  if ((meta.attachmentCount ?? 0) >= 3) {
    score += 2;
    reasons.push(`多附件输入（${meta.attachmentCount}个）`);
  }
  if (meta.hasCodeBlock || clean.includes("```")) {
    score += 1;
    reasons.push("包含代码块");
  }
  if (COMPLEX_PATTERN.test(clean)) {
    score += 3;
    reasons.push("命中高复杂度关键词");
  }
  if (SIMPLE_PATTERN.test(clean)) {
    score -= 2;
    reasons.push("命中轻量处理关键词");
  }

  const tier: TaskComplexityTier = score <= -2 ? "simple" : score >= 3 ? "complex" : "standard";
  return { tier, score, reasons };
}

export interface BudgetSpendSnapshot {
  dailyUsd: number;
  weeklyUsd: number;
  monthlyUsd: number;
  automationDailyUsd: number;
  agentMonthlyUsd: number;
  projectMonthlyUsd: number;
}

export interface BudgetCheckViolation {
  scope: "daily" | "weekly" | "monthly" | "automation_daily" | "project_monthly" | "agent_monthly";
  label: string;
  spentUsd: number;
  capUsd: number;
  ratio: number;
}

export interface BudgetRoutingDecision {
  decision: "allow" | "warn" | "downgrade" | "ask_approval" | "block";
  triggeredRule?: BudgetCheckViolation;
  highestUtilization: number;
  complexity: ComplexityAssessment;
  routedModelOverride?: string;
  routedProviderId?: string;
  reasons: string[];
}

export function evaluateBudgetAndRoute(params: {
  policy: BudgetRoutingPolicy;
  spend: BudgetSpendSnapshot;
  prompt: string;
  provider?: Pick<RuntimeProviderRecord, "id" | "preset" | "name">;
  availableProviders?: readonly Pick<RuntimeProviderRecord, "id" | "preset" | "available">[];
  agentMonthlyBudgetUsd?: number;
  agentName?: string;
  projectId?: string;
  projectName?: string;
  isAutomation?: boolean;
  attachmentCount?: number;
  taskKind?: string;
}): BudgetRoutingDecision {
  const { policy, spend, provider, availableProviders = [] } = params;
  const complexity = classifyTaskComplexity(params.prompt, {
    attachmentCount: params.attachmentCount,
    isAutomation: params.isAutomation,
    taskKind: params.taskKind,
  });

  const checks: BudgetCheckViolation[] = [];
  const pushCheck = (
    scope: BudgetCheckViolation["scope"],
    label: string,
    spentUsd: number,
    capUsd?: number,
  ) => {
    if (typeof capUsd !== "number" || !Number.isFinite(capUsd) || capUsd <= 0) return;
    checks.push({
      scope,
      label,
      spentUsd: Math.max(0, spentUsd),
      capUsd,
      ratio: Math.max(0, spentUsd) / capUsd,
    });
  };

  pushCheck("daily", "全局今日预算", spend.dailyUsd, policy.dailyBudgetUsd);
  pushCheck("weekly", "全局近 7 日预算", spend.weeklyUsd, policy.weeklyBudgetUsd);
  pushCheck("monthly", "全局本月预算", spend.monthlyUsd, policy.monthlyBudgetUsd);
  if (params.isAutomation) {
    pushCheck("automation_daily", "自动化今日预算", spend.automationDailyUsd, policy.automationDailyBudgetUsd);
  }
  if (params.projectId) {
    const projectCap = policy.perProjectMonthlyBudgets[params.projectId];
    pushCheck(
      "project_monthly",
      `项目「${params.projectName || params.projectId}」本月预算`,
      spend.projectMonthlyUsd,
      projectCap,
    );
  }
  if (typeof params.agentMonthlyBudgetUsd === "number" && params.agentMonthlyBudgetUsd > 0) {
    pushCheck(
      "agent_monthly",
      `伙伴「${params.agentName || "当前伙伴"}」本月预算`,
      spend.agentMonthlyUsd,
      params.agentMonthlyBudgetUsd,
    );
  }

  checks.sort((a, b) => b.ratio - a.ratio);
  const top = checks[0];
  const highestUtilization = top?.ratio ?? 0;

  const resolveEconomyTarget = (): { model?: string; providerId?: string } => {
    if (policy.economyProviderId) {
      const candidate = availableProviders.find((p) => p.id === policy.economyProviderId && p.available);
      if (candidate && candidate.id !== provider?.id) {
        const presetModel = candidate.preset ? policy.economyModelByPreset[candidate.preset] : undefined;
        return { providerId: candidate.id, ...(presetModel ? { model: presetModel } : {}) };
      }
    }
    const preset: RuntimePreset | string | undefined = provider?.preset;
    const economyModel = preset ? policy.economyModelByPreset[preset] : undefined;
    return economyModel ? { model: economyModel } : {};
  };

  if (top && top.ratio >= 1) {
    if (policy.onExceedAction === "block") {
      return {
        decision: "block",
        triggeredRule: top,
        highestUtilization,
        complexity,
        reasons: [`已达${top.label}上限（$${top.spentUsd.toFixed(2)} / $${top.capUsd.toFixed(2)}），策略为硬拦截。`],
      };
    }
    if (policy.onExceedAction === "downgrade_model") {
      const target = resolveEconomyTarget();
      if (target.providerId || target.model) {
        return {
          decision: "downgrade",
          triggeredRule: top,
          highestUtilization,
          complexity,
          ...(target.model ? { routedModelOverride: target.model } : {}),
          ...(target.providerId ? { routedProviderId: target.providerId } : {}),
          reasons: [
            `已达${top.label}上限（$${top.spentUsd.toFixed(2)} / $${top.capUsd.toFixed(2)}），自动降级至经济档${target.model ? `（${target.model}）` : ""}继续执行。`,
          ],
        };
      }
      // Fall back to asking approval if no economy target exists
      return {
        decision: "ask_approval",
        triggeredRule: top,
        highestUtilization,
        complexity,
        reasons: [`已达${top.label}上限且未找到可用经济档引擎，需老板审批放行。`],
      };
    }
    return {
      decision: "ask_approval",
      triggeredRule: top,
      highestUtilization,
      complexity,
      reasons: [`已达${top.label}上限（$${top.spentUsd.toFixed(2)} / $${top.capUsd.toFixed(2)}），需老板审批放行。`],
    };
  }

  // Tiered routing for simple tasks when explicitly enabled
  if (policy.tieredRoutingEnabled && complexity.tier === "simple") {
    const target = resolveEconomyTarget();
    if (target.providerId || target.model) {
      return {
        decision: "downgrade",
        ...(top && top.ratio >= policy.softWarningRatio ? { triggeredRule: top } : {}),
        highestUtilization,
        complexity,
        ...(target.model ? { routedModelOverride: target.model } : {}),
        ...(target.providerId ? { routedProviderId: target.providerId } : {}),
        reasons: [
          `分层路由命中轻量任务（${complexity.reasons.join("、") || "低复杂度"}），自动使用经济档${target.model ? ` ${target.model}` : ""}节省成本。`,
        ],
      };
    }
  }

  if (top && top.ratio >= policy.softWarningRatio) {
    return {
      decision: "warn",
      triggeredRule: top,
      highestUtilization,
      complexity,
      reasons: [
        `${top.label}已消耗 ${Math.round(top.ratio * 100)}%（$${top.spentUsd.toFixed(2)} / $${top.capUsd.toFixed(2)}）。`,
      ],
    };
  }

  return {
    decision: "allow",
    highestUtilization,
    complexity,
    reasons: [],
  };
}
