import { progressText } from "./run-progress.ts";
import { boundText, LOCKED_RUNTIME_PAUSE_PREFIX, type RuntimeProviderRecord } from "./protocol.ts";
import { detectRateLimitFromErrorText, type RuntimeQuickHealth } from "./runtime-quota.ts";

const MODEL_OR_EXECUTOR_UNAVAILABLE_RE = /\b(?:failed to construct executor|unknown model(?:\s+(?:key|id))?|model not found)\b|模型表未就绪|执行器初始化失败|模型不可用/i;
const AUTH_OR_UNAVAILABLE_RE = /\b(?:401|403|503|529|enoent|not found|command not found|unauthorized|unauthenticated|invalid[_ ]?api[_ ]?key|authentication required|not logged in|session expired|overloaded|service unavailable|failed to construct executor|unknown model(?:\s+(?:key|id))?)\b|未登录|登录已失效|认证失败|找不到.*命令|引擎不可用|过载|模型表未就绪|执行器初始化失败|模型不可用/i;
const PROVIDER_WIDE_ERROR_RE = /\b(?:401|403|enoent|command not found|unauthorized|unauthenticated|invalid[_ ]?api[_ ]?key|authentication required|not logged in|session expired)\b|未登录|登录已失效|认证失败|找不到.*命令|引擎不可用/i;
const RUNTIME_AUTH_FAILURE_RE = /(?:(?:http(?:\/[\d.]+)?|status(?:[_ ]?code)?|error|code)\s*[:=#]?\s*401\b|^\s*401\b|\b401\s+(?:unauthorized|unauthenticated|authentication))|\b(?:unauthorized|unauthenticated|invalid[_ ]?token|invalid[_ ]?api[_ ]?key|invalid_grant|refresh_token_reused|authentication(?:[_ ]?error| required| failed)|token(?: has)? expired|session has been revoked|session expired|not logged in|login required)\b|please\s+use\s+\/login|未登录|登录已失效|登录已过期|授权已失效|会话已撤销|认证失败/i;

export function lockedRuntimePauseError(detail: string): string {
  return `${LOCKED_RUNTIME_PAUSE_PREFIX}${detail}`;
}

export interface FailoverSwitchInfo {
  fromProvider: RuntimeProviderRecord;
  fromModel?: string;
  toProvider: RuntimeProviderRecord;
  toModel?: string;
  reason: string;
  stage: "preflight" | "mid_run";
}

export interface ProviderChainResolution {
  /** Ordered providers to try (first element is the chosen initial provider). */
  chain: RuntimeProviderRecord[];
  /** Non-null when pre-flight health check skipped an unhealthy primary provider. */
  preflightSwitch?: FailoverSwitchInfo;
}

export function isFailoverEligibleError(errorText?: string | null): boolean {
  if (!errorText || !errorText.trim()) return false;
  if (detectRateLimitFromErrorText(errorText)) return true;
  return AUTH_OR_UNAVAILABLE_RE.test(errorText);
}

/** True when a failure affects the entire provider slot (auth/binary missing) rather than a single model. */
export function isProviderWideFailoverError(errorText?: string | null): boolean {
  if (!errorText || !errorText.trim()) return false;
  return PROVIDER_WIDE_ERROR_RE.test(errorText);
}

/** True when a runtime run failed specifically due to expired, revoked, or rejected authentication (e.g. HTTP 401). */
export function isRuntimeAuthFailureError(errorText?: string | null): boolean {
  if (!errorText || !errorText.trim()) return false;
  return RUNTIME_AUTH_FAILURE_RE.test(errorText);
}

export function formatFailoverTargetLabel(providerName: string, model?: string): string {
  const cleanModel = model?.trim();
  return cleanModel ? `${providerName} (${cleanModel})` : providerName;
}

export function describeFailoverReason(errorText?: string | null, health?: RuntimeQuickHealth): string {
  if (errorText && detectRateLimitFromErrorText(errorText)) {
    return "触发限流或周期额度上限";
  }
  if (health?.status === "rate_limited") {
    return health.detail || "当前引擎已限流";
  }
  if (health?.status === "unavailable") {
    return health.detail || "引擎不可用";
  }
  if (errorText && /401|403|unauth|login|未登录|认证/i.test(errorText)) {
    return "登录或认证失效";
  }
  if (errorText && MODEL_OR_EXECUTOR_UNAVAILABLE_RE.test(errorText)) {
    return "模型表未就绪或模型不可用";
  }
  if (errorText && /enoent|not found|找不到/i.test(errorText)) {
    return "引擎命令不可用";
  }
  if (errorText && /503|529|overloaded|unavailable|过载/i.test(errorText)) {
    return "上游服务过载";
  }
  return errorText ? boundText(errorText.trim(), 80) : "主引擎暂不可用";
}

/**
 * Resolves the ordered execution chain for an agent run.
 * - If `overrideProviderId` is set (e.g. explicit "换引擎重做"), that provider goes first.
 * - Otherwise starts with `primaryProviderId` followed by `fallbackProviderIds`.
 * - If the primary provider is already known to be `rate_limited` or `unavailable`
 *   and a healthy fallback exists in the chain, promotes the healthy fallback to the front.
 */
export function resolveProviderChain(params: {
  primaryProviderId: string;
  fallbackProviderIds?: readonly string[];
  overrideProviderId?: string;
  allProviders: readonly RuntimeProviderRecord[];
  getHealth?: (provider: RuntimeProviderRecord) => RuntimeQuickHealth;
}): ProviderChainResolution {
  const byId = new Map(params.allProviders.map((p) => [p.id, p]));
  const orderedIds: string[] = [];
  const pushId = (id?: string) => {
    const clean = id?.trim();
    if (!clean || orderedIds.includes(clean)) return;
    orderedIds.push(clean);
  };

  if (params.overrideProviderId?.trim()) {
    pushId(params.overrideProviderId);
  }
  pushId(params.primaryProviderId);
  for (const fb of params.fallbackProviderIds ?? []) {
    pushId(fb);
  }

  const resolved: RuntimeProviderRecord[] = [];
  for (const id of orderedIds) {
    const p = byId.get(id);
    if (p) resolved.push(p);
  }

  if (resolved.length <= 1 || params.overrideProviderId?.trim()) {
    return { chain: resolved };
  }

  const primary = resolved[0]!;
  const primaryHealth = params.getHealth?.(primary);
  const primaryUnhealthy = !primary.available
    || primaryHealth?.status === "rate_limited"
    || primaryHealth?.status === "unavailable";

  if (!primaryUnhealthy) {
    return { chain: resolved };
  }

  const healthyIdx = resolved.findIndex((p, idx) => {
    if (idx === 0 || !p.available) return false;
    const h = params.getHealth?.(p);
    return !h || h.status === "ok" || h.status === "warning";
  });

  if (healthyIdx <= 0) {
    return { chain: resolved };
  }

  const chosen = resolved[healthyIdx]!;
  const reordered = [
    chosen,
    ...resolved.filter((_, idx) => idx !== healthyIdx),
  ];
  return {
    chain: reordered,
    preflightSwitch: {
      fromProvider: primary,
      toProvider: chosen,
      reason: describeFailoverReason(undefined, primaryHealth),
      stage: "preflight",
    },
  };
}

export function buildFailoverHandoffPrompt(params: {
  originalPrompt: string;
  fromProviderName: string;
  reason: string;
  partialText?: string;
}): string {
  const parts = [
    `【引擎自动接力说明】原执行引擎「${params.fromProviderName}」因「${params.reason}」中断，现已自动切换由你继续完成，当前工作目录中的已有文件改动均已保留。`,
  ];
  const progress = progressText(params.partialText);
  if (progress) {
    parts.push(`上一引擎已输出的部分进展（供衔接参考，请检查并补全，勿重复造轮子）：\n${boundText(progress, 2_400)}`);
  }
  parts.push(`原始任务要求：\n${params.originalPrompt}`);
  return parts.join("\n\n");
}
