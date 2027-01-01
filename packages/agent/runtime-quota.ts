import { spawnRuntime } from "./runtime-command.ts";
import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  readLocalCodeBuddySession,
  resolveCodeBuddyBillingEndpoint,
  type CodeBuddyBillingEndpoint,
  type LocalCodeBuddyAccountInfo,
} from "./codebuddy-control.ts";
import {
  formatQuotaWindowLabel,
  getCodexQuotaAccess,
  normalizeQuotaTimestampMs,
  parseStreamRateLimitObject,
} from "./execution-trace.ts";
import type {
  CodexQuotaAccess,
  RuntimeAuthStateInfo,
  RuntimeBillingMode,
  RuntimeLocalUsageSummary,
  RuntimeProviderRecord,
  RuntimeQuotaCoverage,
  RuntimeQuotaSnapshot,
  RuntimeQuotaWindow,
  RuntimeRateLimitAlert,
} from "./protocol.ts";
import {
  extendedEnv,
  extraPathsForCommand,
  resolveExecutable,
  type CliProcessConfig,
} from "./runtime-adapter.ts";
import { findRuntimeCatalogEntry, KEYLINE_RUNTIME_ID } from "./runtime-catalog.ts";

export const RUNTIME_QUOTA_CACHE_SETTING_KEY = "runtime_quota_stream_cache_v1";

const QUOTA_CACHE_TTL_MS = 60_000;
const CODEX_APP_SERVER_TIMEOUT_MS = 5_500;
const CLAUDE_AUTH_TIMEOUT_MS = 4_500;
const AGY_USAGE_TIMEOUT_MS = 12_000;
const CODEBUDDY_BILLING_TIMEOUT_MS = 5_000;
const ALERT_FALLBACK_TTL_MS = 6 * 60 * 60 * 1000;
const STREAM_WINDOW_FALLBACK_TTL_MS = 24 * 60 * 60 * 1000;
const STREAM_LIMIT_MESSAGE = "当前已触发官方周期限额，请等待额度重置或切换引擎";
const MIN_VALID_QUOTA_RESET_MS = Date.UTC(2000, 0, 1);
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export type RuntimeQuickHealthStatus = "ok" | "warning" | "rate_limited" | "unavailable";

export interface RuntimeQuickHealth {
  providerId: string;
  providerName?: string;
  preset?: RuntimeProviderRecord["preset"];
  status: RuntimeQuickHealthStatus;
  maxUsedPercent?: number;
  /** For automatic routing when a displayed window is covered by credits. */
  quotaRoutingUsedPercent?: number | null;
  resetsAt?: number;
  detail?: string;
}

export interface PersistedProviderStreamState {
  windows?: RuntimeQuotaWindow[];
  limitReached?: boolean;
  updatedAt?: number;
  codexAccess?: { access: CodexQuotaAccess; checkedAt: number; resetsAt?: number };
  rateLimitAlert?: RuntimeRateLimitAlert;
  /** Model-scoped rate-limit alerts keyed by trimmed lowercase model ID. */
  rateLimitAlertsByModel?: Record<string, RuntimeRateLimitAlert>;
}

export interface PersistedRuntimeQuotaState {
  version: 1;
  providers: Record<string, PersistedProviderStreamState>;
}

export interface RuntimeQuotaServiceOptions {
  getKeylineQuota?: () => Promise<Omit<RuntimeQuotaSnapshot, "localUsage">>;
  getLocalUsageByProvider: (now?: number) => Record<string, RuntimeLocalUsageSummary>;
  getAuthState?: (provider: RuntimeProviderRecord) => Promise<RuntimeAuthStateInfo | undefined> | RuntimeAuthStateInfo | undefined;
  onAuthFailure?: (provider: RuntimeProviderRecord, detail?: string) => void;
  /**
   * Opt-in toggle for WorkBuddy / CodeBuddy live remote billing probes.
   * Paused by default as a clean A/B baseline while isolating server-side session revocations;
   * can also be enabled via `KEYLINE_ENABLE_CODEBUDDY_LIVE_QUOTA=1`.
   */
  enableCodeBuddyQuota?: boolean;
  loadPersistedState?: () => PersistedRuntimeQuotaState | null;
  savePersistedState?: (state: PersistedRuntimeQuotaState) => void;
  codexProbeOverride?: (provider: RuntimeProviderRecord) => Promise<{ account?: unknown; rateLimits?: unknown } | null>;
  claudeProbeOverride?: (provider: RuntimeProviderRecord) => Promise<{ code: number | null; stdout: string; stderr: string } | null>;
  agyProbeOverride?: (provider: RuntimeProviderRecord) => Promise<{ code: number | null; stdout: string; stderr: string } | null>;
  codebuddyProbeOverride?: (
    provider: RuntimeProviderRecord,
    session: LocalCodeBuddyAccountInfo,
    endpoint: CodeBuddyBillingEndpoint,
  ) => Promise<CodeBuddyBillingProbeResult | null>;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  nowFn?: () => number;
}

export { parseStreamRateLimitObject };

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function emptyLocalUsageSummary(providerId: string): RuntimeLocalUsageSummary {
  return {
    providerId,
    todayRuns: 0,
    todayInputTokens: 0,
    todayOutputTokens: 0,
    todayEstimatedCostUsd: 0,
    monthRuns: 0,
    monthInputTokens: 0,
    monthOutputTokens: 0,
    monthEstimatedCostUsd: 0,
  };
}

export function maskAccountEmail(raw?: string | null): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const atIndex = trimmed.indexOf("@");
  if (atIndex > 0) {
    const local = trimmed.slice(0, atIndex);
    const domain = trimmed.slice(atIndex + 1);
    const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
    return `${visible}***@${domain}`;
  }
  return trimmed.length > 40 ? `${trimmed.slice(0, 39)}…` : trimmed;
}

export function formatCreditsBalance(balance?: string | number | null, unlimited?: boolean): string | undefined {
  if (unlimited) return "无限额";
  if (balance === null || balance === undefined) return undefined;
  const raw = typeof balance === "number" ? String(balance) : balance.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (Number.isFinite(parsed)) {
    return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(parsed);
  }
  return raw;
}

function mapCodexPlanType(planType?: string | null): { planLabel: string; billingMode: RuntimeBillingMode } | undefined {
  if (typeof planType !== "string") return undefined;
  const key = planType.trim().toLowerCase();
  if (!key || key === "unknown") return undefined;
  switch (key) {
    case "pro":
      return { planLabel: "ChatGPT Pro", billingMode: "subscription" };
    case "prolite":
      return { planLabel: "ChatGPT Pro Lite", billingMode: "subscription" };
    case "plus":
      return { planLabel: "ChatGPT Plus", billingMode: "subscription" };
    case "team":
      return { planLabel: "ChatGPT Team", billingMode: "enterprise" };
    case "business":
      return { planLabel: "ChatGPT Business", billingMode: "enterprise" };
    case "self_serve_business_usage_based":
      return { planLabel: "ChatGPT Business 按量", billingMode: "mixed" };
    case "enterprise":
    case "enterprise_cbp_usage_based":
      return { planLabel: "ChatGPT Enterprise", billingMode: "enterprise" };
    case "edu":
      return { planLabel: "ChatGPT Edu", billingMode: "subscription" };
    case "go":
      return { planLabel: "ChatGPT Go", billingMode: "subscription" };
    case "free":
      return { planLabel: "ChatGPT Free", billingMode: "free" };
    default:
      return { planLabel: `ChatGPT ${planType.trim()}`, billingMode: "subscription" };
  }
}

function parseCodexWindow(id: string, raw: unknown): RuntimeQuotaWindow | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const rawUsed = asNumber(rec.usedPercent ?? rec.used_percent);
  if (rawUsed === undefined) return undefined;
  const usedPercent = Math.max(0, Math.min(100, Math.round(rawUsed * 10) / 10));
  const remainingPercent = Math.max(0, Math.min(100, Math.round((100 - usedPercent) * 10) / 10));
  const windowMinutes = asNumber(rec.windowDurationMins ?? rec.window_duration_mins ?? rec.windowMinutes);
  const resetsAt = normalizeQuotaTimestampMs(rec.resetsAt ?? rec.resets_at);
  const status: RuntimeQuotaWindow["status"] = usedPercent >= 100
    ? "limit_reached"
    : usedPercent >= 80
      ? "warning"
      : "ok";
  return {
    id,
    label: formatQuotaWindowLabel(windowMinutes, id),
    usedPercent,
    remainingPercent,
    ...(windowMinutes !== undefined && windowMinutes > 0 ? { windowMinutes } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    status,
  };
}

export interface ParsedCodexQuota {
  coverage: RuntimeQuotaCoverage;
  source: string;
  billingMode: RuntimeBillingMode;
  planLabel?: string;
  accountLabel?: string;
  windows: RuntimeQuotaWindow[];
  creditsBalance?: string;
  codexQuotaAccess?: CodexQuotaAccess;
  limitReached?: boolean;
  note?: string;
}

export function parseCodexQuotaPayload(accountRes: unknown, rateLimitsRes: unknown): ParsedCodexQuota {
  const acctRoot = asRecord(accountRes);
  const account = asRecord(acctRoot?.account);
  const requiresOpenaiAuth = acctRoot?.requiresOpenaiAuth === true;

  const rlRoot = asRecord(rateLimitsRes);
  const byLimitId = asRecord(rlRoot?.rateLimitsByLimitId);
  const primarySnapshot = asRecord(byLimitId?.codex) ?? asRecord(rlRoot?.rateLimits);

  const accountType = typeof account?.type === "string" ? account.type : "";
  const rawPlanType = (typeof account?.planType === "string" ? account.planType : undefined)
    ?? (typeof primarySnapshot?.planType === "string" ? primarySnapshot.planType : undefined);

  let billingMode: RuntimeBillingMode = "unknown";
  let planLabel: string | undefined;
  let note: string | undefined;

  if (accountType === "apiKey") {
    billingMode = "api_key";
    planLabel = "OpenAI API 按量";
    note = "当前通过 OpenAI API Key 按量计费，剩余余额请以 OpenAI 账单页为准";
  } else if (accountType === "amazonBedrock") {
    billingMode = "enterprise";
    planLabel = "AWS Bedrock";
  } else if (accountType === "gcp") {
    billingMode = "enterprise";
    planLabel = "Google Cloud";
  } else {
    const mapped = mapCodexPlanType(rawPlanType);
    if (mapped) {
      planLabel = mapped.planLabel;
      billingMode = mapped.billingMode;
    } else if (accountType === "chatgpt") {
      planLabel = "ChatGPT 订阅";
      billingMode = "subscription";
    }
  }

  const workspaceName = typeof account?.workspaceName === "string" && account.workspaceName.trim()
    ? account.workspaceName.trim()
    : undefined;
  const accountLabel = workspaceName ?? maskAccountEmail(typeof account?.email === "string" ? account.email : undefined);

  const windows: RuntimeQuotaWindow[] = [];
  if (primarySnapshot) {
    const primaryWin = parseCodexWindow("primary", primarySnapshot.primary);
    const secondaryWin = parseCodexWindow("secondary", primarySnapshot.secondary);
    if (primaryWin) windows.push(primaryWin);
    if (secondaryWin) windows.push(secondaryWin);

    if (windows.length === 0) {
      const individual = asRecord(primarySnapshot.individualLimit);
      const remaining = asNumber(individual?.remainingPercent);
      if (remaining !== undefined) {
        const clampedRem = Math.max(0, Math.min(100, Math.round(remaining * 10) / 10));
        const usedPercent = Math.max(0, Math.min(100, Math.round((100 - clampedRem) * 10) / 10));
        const resetsAt = normalizeQuotaTimestampMs(individual?.resetsAt);
        windows.push({
          id: "individual",
          label: "个人限额",
          usedPercent,
          remainingPercent: clampedRem,
          ...(resetsAt ? { resetsAt } : {}),
          status: usedPercent >= 100 ? "limit_reached" : usedPercent >= 80 ? "warning" : "ok",
        });
      }
    }
  }

  const creditsRec = asRecord(primarySnapshot?.credits);
  const creditsBalance = creditsRec && (creditsRec.unlimited === true || creditsRec.hasCredits === true)
    ? formatCreditsBalance(
      typeof creditsRec.balance === "string" || typeof creditsRec.balance === "number" ? creditsRec.balance : undefined,
      creditsRec.unlimited === true,
    )
    : undefined;

  const codexQuotaAccess = getCodexQuotaAccess(primarySnapshot);
  const limitReached = codexQuotaAccess === "blocked" || (codexQuotaAccess !== "credits" && Boolean(
    primarySnapshot?.rateLimitReachedType
    || rlRoot?.ordinaryUsageAllowed === false
    || windows.some((w) => w.status === "limit_reached"),
  ));

  let coverage: RuntimeQuotaCoverage = "local_only";
  let source = "Keyline 本地用量统计";
  if (windows.length > 0 || creditsBalance || limitReached) {
    coverage = "live_quota";
    source = "Codex 官方实时额度";
  } else if (planLabel) {
    coverage = "official_plan";
    source = "Codex 账号状态";
  } else if (!account && requiresOpenaiAuth) {
    note = "尚未登录 Codex 账号，登录后可实时显示套餐与剩余额度";
  }

  return {
    coverage,
    source,
    billingMode,
    ...(planLabel ? { planLabel } : {}),
    ...(accountLabel ? { accountLabel } : {}),
    windows,
    ...(creditsBalance ? { creditsBalance } : {}),
    ...(codexQuotaAccess ? { codexQuotaAccess } : {}),
    ...(limitReached ? { limitReached: true } : {}),
    ...(note ? { note } : {}),
  };
}

function mapClaudeSubscriptionType(sub?: string | null): { planLabel: string; billingMode: RuntimeBillingMode } | undefined {
  if (typeof sub !== "string") return undefined;
  const raw = sub.trim();
  const key = raw.toLowerCase().replace(/[\s-]+/g, "_");
  if (!key || key === "none" || key === "unknown") return undefined;
  if (key.includes("max_20") || key.includes("max20")) return { planLabel: "Claude Max 20x", billingMode: "subscription" };
  if (key.includes("max_5") || key.includes("max5")) return { planLabel: "Claude Max 5x", billingMode: "subscription" };
  if (key.includes("max")) return { planLabel: "Claude Max", billingMode: "subscription" };
  if (key.includes("pro")) return { planLabel: "Claude Pro", billingMode: "subscription" };
  if (key.includes("team")) return { planLabel: "Claude Team", billingMode: "enterprise" };
  if (key.includes("enterprise")) return { planLabel: "Claude Enterprise", billingMode: "enterprise" };
  if (key.includes("free")) return { planLabel: "Claude Free", billingMode: "free" };
  return { planLabel: `Claude ${raw}`, billingMode: "subscription" };
}

export interface ParsedClaudeAuth {
  loggedIn: boolean;
  coverage: RuntimeQuotaCoverage;
  source: string;
  billingMode: RuntimeBillingMode;
  planLabel?: string;
  accountLabel?: string;
  note?: string;
}

export function parseClaudeAuthStatusPayload(
  stdout: string,
  env: NodeJS.ProcessEnv = process.env,
): ParsedClaudeAuth {
  const hasApiKeyEnv = Boolean(env.ANTHROPIC_API_KEY?.trim());
  const trimmed = stdout.trim();
  let parsed: Record<string, unknown> | undefined;
  if (trimmed) {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        parsed = asRecord(JSON.parse(trimmed.slice(start, end + 1)));
      } catch {
        parsed = undefined;
      }
    }
  }

  const loggedIn = parsed?.loggedIn === true;
  const authMethod = typeof parsed?.authMethod === "string" ? parsed.authMethod.trim().toLowerCase() : "";
  const apiProvider = typeof parsed?.apiProvider === "string" ? parsed.apiProvider.trim().toLowerCase() : "";
  const subType = typeof parsed?.subscriptionType === "string" ? parsed.subscriptionType : undefined;
  const orgName = typeof parsed?.orgName === "string" && parsed.orgName.trim() ? parsed.orgName.trim() : undefined;
  const email = typeof parsed?.email === "string" ? maskAccountEmail(parsed.email) : undefined;
  const accountLabel = orgName ?? email;

  if (apiProvider === "bedrock") {
    return {
      loggedIn: true,
      coverage: "official_plan",
      source: "Claude 账号状态",
      billingMode: "enterprise",
      planLabel: "AWS Bedrock",
      ...(accountLabel ? { accountLabel } : {}),
    };
  }
  if (apiProvider === "vertex") {
    return {
      loggedIn: true,
      coverage: "official_plan",
      source: "Claude 账号状态",
      billingMode: "enterprise",
      planLabel: "Google Vertex AI",
      ...(accountLabel ? { accountLabel } : {}),
    };
  }
  if (apiProvider === "foundry" || apiProvider === "azure") {
    return {
      loggedIn: true,
      coverage: "official_plan",
      source: "Claude 账号状态",
      billingMode: "enterprise",
      planLabel: "Azure AI Foundry",
      ...(accountLabel ? { accountLabel } : {}),
    };
  }

  if (hasApiKeyEnv && (!loggedIn || authMethod === "api_key" || authMethod === "apikey" || authMethod === "none")) {
    return {
      loggedIn: true,
      coverage: "official_plan",
      source: "环境变量检测",
      billingMode: "api_key",
      planLabel: "Anthropic API 按量",
      note: "当前通过 ANTHROPIC_API_KEY 按量计费，实际消耗以 Anthropic Console 为准",
    };
  }

  if (loggedIn) {
    if (authMethod === "api_key" || authMethod === "apikey" || authMethod === "console") {
      return {
        loggedIn: true,
        coverage: "official_plan",
        source: "Claude 账号状态",
        billingMode: "api_key",
        planLabel: "Anthropic API 按量",
        ...(accountLabel ? { accountLabel } : {}),
        note: "当前通过 Anthropic API 按量计费",
      };
    }
    const mapped = mapClaudeSubscriptionType(subType);
    return {
      loggedIn: true,
      coverage: "official_plan",
      source: "Claude 账号状态",
      billingMode: mapped?.billingMode ?? "subscription",
      planLabel: mapped?.planLabel ?? (hasApiKeyEnv ? "Anthropic API 按量" : "Claude 订阅账号"),
      ...(accountLabel ? { accountLabel } : {}),
      note: "完成一次 Claude 对话后自动同步 5 小时 / 7 天限额窗口",
    };
  }

  return {
    loggedIn: false,
    coverage: "local_only",
    source: "Keyline 本地用量统计",
    billingMode: "unknown",
    note: "尚未登录 Claude 账号，登录后可识别套餐并捕获限额窗口",
  };
}

export interface ParsedAgyQuota {
  coverage: RuntimeQuotaCoverage;
  source: string;
  billingMode: RuntimeBillingMode;
  planLabel?: string;
  accountLabel?: string;
  windows: RuntimeQuotaWindow[];
  limitReached?: boolean;
  note?: string;
}

const AGY_UNAUTHENTICATED_RE = /\b(?:not\s+logged\s+in|unauthenticated|sign\s+in|login\s+required|no\s+credentials|auth(?:entication)?\s+(?:required|failed|expired))\b/i;

function extractJsonObjectFromOutput(raw: string): Record<string, unknown> | undefined {
  const cleaned = raw.replace(ANSI_ESCAPE_RE, "").trim();
  if (!cleaned) return undefined;
  try {
    return asRecord(JSON.parse(cleaned));
  } catch {
    // Fall through to line/substring extraction
  }
  const lines = cleaned.split(/\r?\n/).reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
    try {
      const parsed = asRecord(JSON.parse(trimmed));
      if (parsed) return parsed;
    } catch {
      // continue
    }
  }
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return asRecord(JSON.parse(cleaned.slice(start, end + 1)));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function formatAgyGroupLabel(rawName?: string): string {
  const trimmed = (rawName ?? "").trim();
  if (!trimmed) return "";
  if (/^gemini\b/i.test(trimmed)) return "Gemini";
  if (/claude/i.test(trimmed) && /gpt/i.test(trimmed)) return "Claude/GPT";
  return trimmed.replace(/\s+models?$/i, "").trim() || trimmed;
}

function parseAgyWindowMeta(
  windowRaw?: string,
  nameRaw?: string,
  idRaw?: string,
): { windowMinutes?: number; shortLabel: string; fullLabel: string; sortRank: number } {
  const hint = `${windowRaw ?? ""} ${nameRaw ?? ""} ${idRaw ?? ""}`.toLowerCase();
  if (/\b5h\b|five[_\s-]*hour|5[_\s-]*hour/.test(hint)) {
    return { windowMinutes: 300, shortLabel: "5 小时", fullLabel: "5 小时窗口", sortRank: 1 };
  }
  if (/\b(?:daily|24h|1d)\b|one[_\s-]*day/.test(hint)) {
    return { windowMinutes: 1440, shortLabel: "24 小时", fullLabel: "24 小时窗口", sortRank: 2 };
  }
  if (/\b(?:weekly|7d)\b|seven[_\s-]*day|week/.test(hint)) {
    return { windowMinutes: 10080, shortLabel: "7 天", fullLabel: "7 天窗口", sortRank: 3 };
  }
  if (/\b(?:monthly|30d)\b|month/.test(hint)) {
    return { windowMinutes: 43200, shortLabel: "30 天", fullLabel: "30 天窗口", sortRank: 4 };
  }
  const cleanedName = (nameRaw ?? "")
    .replace(/\blimit\s+remaining\b/i, "")
    .replace(/\bremaining\b/i, "")
    .trim();
  const fallback = cleanedName || (windowRaw ?? "").trim() || (idRaw ?? "").trim() || "限额";
  return { shortLabel: fallback, fullLabel: fallback, sortRank: 9 };
}

function sanitizeAgyResetMs(rawReset: unknown, remainingPercent: number, now: number): number | undefined {
  const ts = normalizeQuotaTimestampMs(rawReset);
  if (ts === undefined || ts < MIN_VALID_QUOTA_RESET_MS) return undefined;
  if (remainingPercent >= 100 && ts <= now) return undefined;
  return ts;
}

function buildAgyWindow(
  params: {
    id: string;
    groupLabel: string;
    windowRaw?: string;
    nameRaw?: string;
    remainingPercent: number;
    rawReset?: unknown;
    now: number;
  },
): { sortRank: number; window: RuntimeQuotaWindow } {
  const remainingPercent = Math.max(0, Math.min(100, Math.round(params.remainingPercent * 10) / 10));
  const usedPercent = Math.max(0, Math.min(100, Math.round((100 - remainingPercent) * 10) / 10));
  const meta = parseAgyWindowMeta(params.windowRaw, params.nameRaw, params.id);
  const resetsAt = sanitizeAgyResetMs(params.rawReset, remainingPercent, params.now);
  const status: RuntimeQuotaWindow["status"] = remainingPercent <= 0 || usedPercent >= 100
    ? "limit_reached"
    : remainingPercent <= 20 || usedPercent >= 80
      ? "warning"
      : "ok";
  const label = params.groupLabel ? `${params.groupLabel} · ${meta.shortLabel}` : meta.fullLabel;
  return {
    sortRank: meta.sortRank,
    window: {
      id: params.id,
      ...(params.groupLabel ? { group: params.groupLabel } : {}),
      label,
      usedPercent,
      remainingPercent,
      ...(meta.windowMinutes !== undefined ? { windowMinutes: meta.windowMinutes } : {}),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      status,
    },
  };
}

function parseAgyTsvFallback(text: string, now: number): RuntimeQuotaWindow[] {
  const byGroup = new Map<string, Array<{ sortRank: number; window: RuntimeQuotaWindow }>>();
  let idx = 0;
  for (const rawLine of text.replace(ANSI_ESCAPE_RE, "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || !trimmed.includes("\t")) continue;
    const cols = trimmed.split("\t").map((col) => col.trim());
    if (cols.length < 3) continue;
    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(cols[2] ?? "");
    if (!pctMatch) continue;
    const remainingPercent = Number(pctMatch[1]);
    if (!Number.isFinite(remainingPercent)) continue;
    const groupLabel = formatAgyGroupLabel(cols[0]);
    const bucketName = cols[1] ?? "";
    const resetRaw = cols[3];
    const groupKey = groupLabel || "_default";
    const entry = buildAgyWindow({
      id: `agy-tsv-${idx++}`,
      groupLabel,
      nameRaw: bucketName,
      remainingPercent,
      rawReset: resetRaw,
      now,
    });
    const list = byGroup.get(groupKey) ?? [];
    list.push(entry);
    byGroup.set(groupKey, list);
  }
  const windows: RuntimeQuotaWindow[] = [];
  for (const list of byGroup.values()) {
    list.sort((a, b) => a.sortRank - b.sortRank);
    for (const item of list) windows.push(item.window);
  }
  return windows;
}

export function parseAgyUsagePayload(
  stdout: string,
  stderr = "",
  exitCode: number | null = 0,
  now = Date.now(),
): ParsedAgyQuota {
  const parsed = extractJsonObjectFromOutput(stdout);
  const statusStr = typeof parsed?.status === "string" ? parsed.status.trim().toUpperCase() : "";
  const explicitFailure = statusStr === "ERROR" || statusStr === "FAILED" || Boolean(parsed?.error);

  const commandRec = asRecord(parsed?.command);
  const dataRec = asRecord(commandRec?.data) ?? parsed;
  const accountRec = asRecord(dataRec?.account);
  const accountLabel = maskAccountEmail(
    typeof accountRec?.email === "string"
      ? accountRec.email
      : typeof dataRec?.email === "string"
        ? dataRec.email
        : undefined,
  );
  const rawPlan = typeof accountRec?.plan === "string"
    ? accountRec.plan.trim()
    : typeof accountRec?.tier === "string"
      ? accountRec.tier.trim()
      : typeof dataRec?.plan === "string"
        ? dataRec.plan.trim()
        : typeof dataRec?.tier === "string"
          ? dataRec.tier.trim()
          : "";
  const planLabel = rawPlan || "Antigravity 账号";

  const windows: RuntimeQuotaWindow[] = [];
  const seenIds = new Set<string>();
  let hasDisabledBucket = false;

  if (!explicitFailure && Array.isArray(dataRec?.groups)) {
    for (let gIdx = 0; gIdx < dataRec.groups.length; gIdx++) {
      const group = asRecord(dataRec.groups[gIdx]);
      if (!group || !Array.isArray(group.buckets)) continue;
      const groupLabel = formatAgyGroupLabel(typeof group.name === "string" ? group.name : undefined);
      const groupEntries: Array<{ sortRank: number; window: RuntimeQuotaWindow }> = [];
      for (let bIdx = 0; bIdx < group.buckets.length; bIdx++) {
        const bucket = asRecord(group.buckets[bIdx]);
        if (!bucket) continue;
        // The CLI still reports a positive 5h balance after the weekly cap
        // disables that bucket. It is neither usable quota nor a routing signal.
        if (bucket.disabled === true) {
          hasDisabledBucket = true;
          continue;
        }
        const frac = asNumber(bucket.remaining_fraction ?? bucket.remainingFraction);
        const remPct = asNumber(bucket.remaining_percent ?? bucket.remainingPercent);
        const usedPct = asNumber(bucket.used_percent ?? bucket.usedPercent);
        const util = asNumber(bucket.utilization);
        let remainingPercent: number | undefined;
        if (frac !== undefined) {
          remainingPercent = frac <= 1 ? frac * 100 : frac;
        } else if (remPct !== undefined) {
          remainingPercent = remPct;
        } else if (usedPct !== undefined) {
          remainingPercent = 100 - usedPct;
        } else if (util !== undefined) {
          remainingPercent = 100 - (util <= 1 ? util * 100 : util);
        }
        if (remainingPercent === undefined) continue;
        const rawId = typeof bucket.id === "string" && bucket.id.trim()
          ? bucket.id.trim()
          : `agy-${gIdx}-${bIdx}`;
        if (seenIds.has(rawId)) continue;
        seenIds.add(rawId);
        groupEntries.push(buildAgyWindow({
          id: rawId,
          groupLabel,
          windowRaw: typeof bucket.window === "string" ? bucket.window : undefined,
          nameRaw: typeof bucket.name === "string" ? bucket.name : undefined,
          remainingPercent,
          rawReset: bucket.reset_time ?? bucket.resetTime ?? bucket.resetsAt ?? bucket.resets_at,
          now,
        }));
      }
      groupEntries.sort((a, b) => a.sortRank - b.sortRank);
      for (const item of groupEntries) windows.push(item.window);
    }
  }

  if (!explicitFailure && !hasDisabledBucket && windows.length === 0) {
    const responseText = typeof parsed?.response === "string" ? parsed.response : stdout;
    windows.push(...parseAgyTsvFallback(responseText, now));
  }

  if (windows.length > 0) {
    const limitReached = windows.some((w) => w.status === "limit_reached");
    return {
      coverage: "live_quota",
      source: "Antigravity 官方实时额度",
      billingMode: "subscription",
      planLabel,
      ...(accountLabel ? { accountLabel } : {}),
      windows,
      ...(limitReached ? { limitReached: true } : {}),
    };
  }

  const combinedErr = [
    typeof parsed?.error === "string" ? parsed.error : "",
    typeof parsed?.response === "string" ? parsed.response : "",
    stderr,
    exitCode !== 0 ? stdout : "",
  ].join(" ");
  if (AGY_UNAUTHENTICATED_RE.test(combinedErr)) {
    return {
      coverage: "local_only",
      source: "Keyline 本地用量统计",
      billingMode: "unknown",
      windows: [],
      note: "尚未登录 Antigravity 账号，请先启动 Antigravity 或运行 agy 完成登录",
    };
  }

  return {
    coverage: "official_plan",
    source: "本机环境检测",
    billingMode: "subscription",
    planLabel: "Antigravity 账号",
    windows: [],
    note: "暂未能读取 Antigravity 实时额度，可稍后点击「刷新额度」重试",
  };
}

export type CodeBuddyBillingProbeResult =
  | { ok: true; kind: "personal"; summary: Record<string, unknown>; packages?: Record<string, unknown>[] }
  | { ok: true; kind: "enterprise"; usage: Record<string, unknown> }
  | { ok: false; reason: "unauthorized" | "http_error" | "network_error" | "invalid_payload"; httpStatus?: number };

export interface ParsedCodeBuddyQuota {
  coverage: RuntimeQuotaCoverage;
  source: string;
  billingMode: RuntimeBillingMode;
  planLabel?: string;
  accountLabel?: string;
  windows: RuntimeQuotaWindow[];
  creditsBalance?: string;
  limitReached?: boolean;
  usagePageUrl?: string;
  note?: string;
}

const CODEBUDDY_PAID_PACKAGE_CODES: readonly string[] = [
  "TCACA_code_002_AkiJS3ZHF5", // proMon
  "TCACA_code_005_maRGyrHhw1", // proMonPlus
  "TCACA_code_003_FAnt7lcmRT", // proYear
  "TCACA_code_023_4xbGhMrE6q", // youth
  "TCACA_code_026_BaESVICNoi", // advanced
  "TCACA_code_027_0FCGVA6vSa", // flagship
  "TCACA_code_043_6oIkxT7Z0S", // buddyOneVip
  "TCACA_code_009_0XmEQc2xOf", // extra
  "TCACA_code_038_OhvqZtiPKr", // extra38
  "TCACA_code_036_lupO5WgNdG", // extraIntl
];

const CODEBUDDY_FREE_PACKAGE_CODES: readonly string[] = [
  "TCACA_code_001_PqouKr6QWV", // free (daily)
  "TCACA_code_008_cfWoLwvjU4", // freeMon
  "TCACA_code_035_ArVxJcGDsm", // freeMonIntl
  "TCACA_code_006_DbXS0lrypC", // gift
  "TCACA_code_039_KRcQj7wUat", // proTrialMon
  "TCACA_code_040_mi9rCYg46x", // proTrialYear
  "TCACA_code_007_nzdH5h4Nl0", // activity
  "TCACA_code_028_NtpWi0jzXs", // bonus28
  "TCACA_code_037_WxOD3MpI2o", // bonusIntl
  "TCACA_code_029_6wCGEWquYy", // bonus29
  "TCACA_code_030_BjSt89qTvr", // bonus30
];

const CODEBUDDY_DAILY_FREE_CODE = "TCACA_code_001_PqouKr6QWV";

const CODEBUDDY_PLAN_BY_CODE: Readonly<Record<string, { planLabel: string; billingMode: RuntimeBillingMode; priority: number }>> = {
  TCACA_code_043_6oIkxT7Z0S: { planLabel: "BuddyOne VIP", billingMode: "subscription", priority: 1 },
  TCACA_code_027_0FCGVA6vSa: { planLabel: "旗舰版", billingMode: "subscription", priority: 2 },
  TCACA_code_026_BaESVICNoi: { planLabel: "进阶版", billingMode: "subscription", priority: 3 },
  TCACA_code_003_FAnt7lcmRT: { planLabel: "专业版 · 年付", billingMode: "subscription", priority: 4 },
  TCACA_code_005_maRGyrHhw1: { planLabel: "专业版", billingMode: "subscription", priority: 5 },
  TCACA_code_002_AkiJS3ZHF5: { planLabel: "专业版", billingMode: "subscription", priority: 5 },
  TCACA_code_023_4xbGhMrE6q: { planLabel: "青春版", billingMode: "subscription", priority: 6 },
  TCACA_code_040_mi9rCYg46x: { planLabel: "专业版 · 试用", billingMode: "subscription", priority: 7 },
  TCACA_code_039_KRcQj7wUat: { planLabel: "专业版 · 试用", billingMode: "subscription", priority: 7 },
  TCACA_code_035_ArVxJcGDsm: { planLabel: "免费版", billingMode: "free", priority: 8 },
  TCACA_code_008_cfWoLwvjU4: { planLabel: "免费版", billingMode: "free", priority: 8 },
  TCACA_code_006_DbXS0lrypC: { planLabel: "体验版", billingMode: "free", priority: 9 },
  TCACA_code_001_PqouKr6QWV: { planLabel: "免费版", billingMode: "free", priority: 10 },
};

function toFiniteNonNegative(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return Math.max(0, parsed);
  }
  return undefined;
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function maskPhoneNumber(raw?: string | null): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes("*")) return trimmed.length > 24 ? `${trimmed.slice(0, 23)}…` : trimmed;
  const digits = trimmed.replace(/[^\d+]/g, "");
  if (digits.length >= 7) {
    return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
  }
  return trimmed.length > 24 ? `${trimmed.slice(0, 23)}…` : trimmed;
}

function lookupCodeBuddyPlanByCode(code: string) {
  return Object.hasOwn(CODEBUDDY_PLAN_BY_CODE, code) ? CODEBUDDY_PLAN_BY_CODE[code] : undefined;
}

function isPhoneLikeLabel(value: string): boolean {
  if (value.includes("*")) return false;
  if (!/^\+?[\d\s\-()]+$/.test(value)) return false;
  const digits = value.replace(/\D/g, "");
  return digits.length >= 7;
}

function resolveCodeBuddyAccountLabel(session?: LocalCodeBuddyAccountInfo): string | undefined {
  if (!session) return undefined;
  if (session.enterpriseName?.trim()) return session.enterpriseName.trim();
  if (session.nickname?.trim()) {
    const nick = session.nickname.trim();
    if (nick.includes("@")) return maskAccountEmail(nick);
    if (isPhoneLikeLabel(nick) || (session.phoneNumber && nick === session.phoneNumber.trim())) {
      return maskPhoneNumber(nick);
    }
    return nick.length > 32 ? `${nick.slice(0, 31)}…` : nick;
  }
  return maskAccountEmail(session.email) ?? maskPhoneNumber(session.phoneNumber);
}

function parseCodeBuddyTimestampMs(raw: unknown, now: number, isOversea = false): number | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "number") {
    const ts = normalizeQuotaTimestampMs(raw);
    return ts !== undefined && ts >= MIN_VALID_QUOTA_RESET_MS && ts > now ? ts : undefined;
  }
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const ts = normalizeQuotaTimestampMs(Number(trimmed));
    return ts !== undefined && ts >= MIN_VALID_QUOTA_RESET_MS && ts > now ? ts : undefined;
  }
  const bareDatetime = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.exec(trimmed);
  if (bareDatetime) {
    const tz = isOversea ? "Z" : "+08:00";
    const ts = Date.parse(`${bareDatetime[1]}T${bareDatetime[2]}${tz}`);
    return Number.isFinite(ts) && ts >= MIN_VALID_QUOTA_RESET_MS && ts > now ? ts : undefined;
  }
  const ts = normalizeQuotaTimestampMs(trimmed);
  return ts !== undefined && ts >= MIN_VALID_QUOTA_RESET_MS && ts > now ? ts : undefined;
}

function formatCodeBuddyCreditsRatio(remaining: number, total: number): string {
  const fmt = (n: number) => new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(Math.round(n * 100) / 100);
  return `${fmt(Math.max(0, remaining))} / ${fmt(Math.max(0, total))}`;
}

function pickCodeBuddyResetAt(
  packages: readonly Record<string, unknown>[] | undefined,
  subscriptionPackageCode: string,
  now: number,
  isOversea: boolean,
): number | undefined {
  if (!packages?.length) return undefined;
  const candidates: Array<{ priority: number; resetsAt: number }> = [];
  for (const pkg of packages) {
    const code = typeof pkg.PackageCode === "string" ? pkg.PackageCode.trim() : "";
    const resetsAt = parseCodeBuddyTimestampMs(pkg.CycleEndTime ?? pkg.cycleEndTime, now, isOversea);
    if (resetsAt === undefined) continue;
    let priority = 50;
    const planMeta = code ? lookupCodeBuddyPlanByCode(code) : undefined;
    if (subscriptionPackageCode && code === subscriptionPackageCode) {
      priority = 0;
    } else if (code === CODEBUDDY_DAILY_FREE_CODE) {
      priority = 90;
    } else if (planMeta) {
      priority = planMeta.priority;
    }
    candidates.push({ priority, resetsAt });
  }
  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => (a.priority - b.priority) || (a.resetsAt - b.resetsAt));
  return candidates[0]?.resetsAt;
}

function resolveCodeBuddyPersonalPlan(
  summary: Record<string, unknown>,
  packages: readonly Record<string, unknown>[] | undefined,
): { planLabel: string; billingMode: RuntimeBillingMode } {
  const subCode = typeof summary.SubscriptionPackageCode === "string" ? summary.SubscriptionPackageCode.trim() : "";
  const subName = typeof summary.SubscriptionPackageName === "string" ? summary.SubscriptionPackageName.trim() : "";
  const isPaid = summary.IsPaidUser === true;

  let matchedMeta = subCode ? lookupCodeBuddyPlanByCode(subCode) : undefined;
  if (!matchedMeta) {
    const allCodes: string[] = [];
    if (Array.isArray(summary.Packages)) {
      for (const item of summary.Packages) {
        const rec = asRecord(item);
        if (typeof rec?.PackageCode === "string" && rec.PackageCode.trim()) {
          allCodes.push(rec.PackageCode.trim());
        }
      }
    }
    for (const item of packages ?? []) {
      if (typeof item.PackageCode === "string" && item.PackageCode.trim()) {
        allCodes.push(item.PackageCode.trim());
      }
    }
    for (const code of allCodes) {
      const meta = lookupCodeBuddyPlanByCode(code);
      if (meta && (!matchedMeta || meta.priority < matchedMeta.priority)) {
        matchedMeta = meta;
      }
    }
  }

  const billingMode: RuntimeBillingMode = matchedMeta?.billingMode ?? (isPaid ? "subscription" : "free");
  if (subName) {
    const cleanName = subName.length > 28 ? `${subName.slice(0, 27)}…` : subName;
    return { planLabel: cleanName, billingMode };
  }
  if (matchedMeta) {
    return { planLabel: matchedMeta.planLabel, billingMode };
  }
  return isPaid
    ? { planLabel: "专业版", billingMode: "subscription" }
    : { planLabel: "免费版", billingMode: "free" };
}

export function parseCodeBuddyQuotaPayload(
  probe: CodeBuddyBillingProbeResult,
  session?: LocalCodeBuddyAccountInfo,
  options: { now?: number; isOversea?: boolean; usagePageUrl?: string } = {},
): ParsedCodeBuddyQuota {
  const now = options.now ?? Date.now();
  const isOversea = options.isOversea ?? false;
  const accountLabel = resolveCodeBuddyAccountLabel(session);
  const isEnterprise = Boolean(session?.enterpriseId);
  const fallbackPlanLabel = isEnterprise ? "企业版" : "腾讯云 CodeBuddy";
  const fallbackBillingMode: RuntimeBillingMode = isEnterprise ? "enterprise" : "subscription";
  const baseFields = {
    ...(accountLabel ? { accountLabel } : {}),
    ...(options.usagePageUrl ? { usagePageUrl: options.usagePageUrl } : {}),
  };

  if (!probe.ok) {
    const note = probe.reason === "unauthorized"
      ? "WorkBuddy 登录会话已过期或已退出，请重新登录后重试"
      : "暂未能读取 WorkBuddy 实时 Credits，可稍后点击重试";
    return {
      coverage: "official_plan",
      source: "WorkBuddy 本地状态",
      billingMode: fallbackBillingMode,
      planLabel: fallbackPlanLabel,
      ...baseFields,
      windows: [],
      note,
    };
  }

  if (probe.kind === "enterprise") {
    const root = probe.usage;
    const nested = asRecord(root.data);
    const data = asRecord(nested?.data) ?? nested ?? root;
    const limitNum = toFiniteNumber(data.limitNum ?? data.limit_num);
    const usedRaw = toFiniteNonNegative(data.credit ?? data.used_num) ?? 0;
    const resetsAt = parseCodeBuddyTimestampMs(data.cycleResetTime ?? data.cycle_reset_time, now, isOversea);

    if (limitNum === -1) {
      return {
        coverage: "live_quota",
        source: "WorkBuddy 企业实时额度",
        billingMode: "enterprise",
        planLabel: "企业版",
        ...baseFields,
        windows: [],
        creditsBalance: formatCreditsBalance(undefined, true),
      };
    }

    if (limitNum !== undefined && limitNum > 0) {
      const used = Math.min(limitNum, Math.max(0, usedRaw));
      const remaining = Math.max(0, limitNum - used);
      const remainingPercent = Math.max(0, Math.min(100, Math.round((remaining / limitNum) * 1000) / 10));
      const usedPercent = Math.max(0, Math.min(100, Math.round((100 - remainingPercent) * 10) / 10));
      const limitReached = remaining <= 0;
      const status: RuntimeQuotaWindow["status"] = limitReached
        ? "limit_reached"
        : remainingPercent <= 20
          ? "warning"
          : "ok";
      return {
        coverage: "live_quota",
        source: "WorkBuddy 企业实时额度",
        billingMode: "enterprise",
        planLabel: "企业版",
        ...baseFields,
        windows: [{
          id: "codebuddy-credits",
          label: "周期额度",
          usedPercent,
          remainingPercent,
          limit: limitNum,
          used,
          remaining,
          ...(resetsAt !== undefined ? { resetsAt } : {}),
          status,
        }],
        creditsBalance: formatCodeBuddyCreditsRatio(remaining, limitNum),
        ...(limitReached ? { limitReached: true } : {}),
      };
    }

    return {
      coverage: "official_plan",
      source: "WorkBuddy 企业状态",
      billingMode: "enterprise",
      planLabel: "企业版",
      ...baseFields,
      windows: [],
      note: "暂未能读取 WorkBuddy 企业额度明细，可稍后点击重试",
    };
  }

  // Personal account resource summary
  const summaryRoot = probe.summary;
  const summary = asRecord(summaryRoot.data) ?? summaryRoot;
  const resolvedPlan = resolveCodeBuddyPersonalPlan(summary, probe.packages);
  const rawPackages = Array.isArray(summary.Packages) ? summary.Packages : [];

  let total = 0;
  let remainSum = 0;

  for (const item of rawPackages) {
    const rec = asRecord(item);
    if (!rec) continue;
    const pkgTotal = toFiniteNonNegative(rec.CycleTotalCapacity ?? rec.cycleTotalCapacity) ?? 0;
    if (pkgTotal <= 0) continue;
    const pkgRemainRaw = toFiniteNonNegative(rec.CycleRemainCapacity ?? rec.cycleRemainCapacity) ?? 0;
    total += pkgTotal;
    remainSum += Math.min(pkgTotal, pkgRemainRaw);
  }

  const subCode = typeof summary.SubscriptionPackageCode === "string" ? summary.SubscriptionPackageCode.trim() : "";
  const resetsAt = pickCodeBuddyResetAt(probe.packages, subCode, now, isOversea);

  if (total > 0) {
    const remaining = Math.min(total, Math.max(0, remainSum));
    const used = Math.max(0, total - remaining);
    const remainingPercent = Math.max(0, Math.min(100, Math.round((remaining / total) * 1000) / 10));
    const usedPercent = Math.max(0, Math.min(100, Math.round((100 - remainingPercent) * 10) / 10));
    const limitReached = remaining <= 0;
    const status: RuntimeQuotaWindow["status"] = limitReached
      ? "limit_reached"
      : remainingPercent <= 20
        ? "warning"
        : "ok";
    return {
      coverage: "live_quota",
      source: "WorkBuddy 官方实时额度",
      billingMode: resolvedPlan.billingMode,
      planLabel: resolvedPlan.planLabel,
      ...baseFields,
      windows: [{
        id: "codebuddy-credits",
        label: "周期额度",
        usedPercent,
        remainingPercent,
        limit: total,
        used,
        remaining,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        status,
      }],
      creditsBalance: formatCodeBuddyCreditsRatio(remaining, total),
      ...(limitReached ? { limitReached: true } : {}),
    };
  }

  return {
    coverage: "official_plan",
    source: "WorkBuddy 套餐状态",
    billingMode: resolvedPlan.billingMode,
    planLabel: resolvedPlan.planLabel,
    ...baseFields,
    windows: [],
  };
}

async function fetchJsonWithTimeout(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; data?: Record<string, unknown>; networkError?: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "manual",
      signal: controller.signal,
    });
    const text = await res.text().catch(() => "");
    let parsed: Record<string, unknown> | undefined;
    if (text) {
      try {
        parsed = asRecord(JSON.parse(text));
      } catch {
        parsed = undefined;
      }
    }
    return { status: res.status, data: parsed };
  } catch {
    return { status: 0, networkError: true };
  } finally {
    clearTimeout(timer);
  }
}

async function probeCodeBuddyBillingAtOrigin(
  origin: string,
  session: LocalCodeBuddyAccountInfo,
  isOversea: boolean,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<CodeBuddyBillingProbeResult> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
    Authorization: `Bearer ${session.accessToken}`,
    ...(session.uid ? { "X-User-Id": session.uid } : {}),
    ...(session.domain ? { "X-Domain": session.domain } : {}),
    ...(session.enterpriseId
      ? { "X-Enterprise-Id": session.enterpriseId, "X-Tenant-Id": session.enterpriseId }
      : {}),
    "Accept-Language": isOversea ? "en" : "zh",
  };

  if (session.enterpriseId) {
    const res = await fetchJsonWithTimeout(
      `${origin}/v2/billing/meter/get-enterprise-user-usage`,
      headers,
      {},
      timeoutMs,
      fetchImpl,
    );
    if (res.networkError) return { ok: false, reason: "network_error" };
    const apiCode = toFiniteNumber(res.data?.code);
    if (res.status === 401 || apiCode === 401) {
      return { ok: false, reason: "unauthorized", httpStatus: res.status || 401 };
    }
    if (res.status < 200 || res.status >= 300 || (apiCode !== undefined && apiCode !== 0)) {
      return { ok: false, reason: "http_error", httpStatus: res.status };
    }
    if (!res.data) return { ok: false, reason: "invalid_payload", httpStatus: res.status };
    return { ok: true, kind: "enterprise", usage: res.data };
  }

  const summaryRes = await fetchJsonWithTimeout(
    `${origin}/billing/meter/get-user-resource-summary`,
    headers,
    {},
    timeoutMs,
    fetchImpl,
  );
  if (summaryRes.networkError) return { ok: false, reason: "network_error" };
  const summaryApiCode = toFiniteNumber(summaryRes.data?.code);
  if (summaryRes.status === 401 || summaryApiCode === 401) {
    return { ok: false, reason: "unauthorized", httpStatus: summaryRes.status || 401 };
  }
  if (summaryRes.status < 200 || summaryRes.status >= 300 || (summaryApiCode !== undefined && summaryApiCode !== 0)) {
    return { ok: false, reason: "http_error", httpStatus: summaryRes.status };
  }
  const summaryData = asRecord(summaryRes.data?.data);
  if (!summaryData) return { ok: false, reason: "invalid_payload", httpStatus: summaryRes.status };

  // Opportunistically fetch active resource package pages to enrich exact cycle reset times.
  // Failure here is strictly non-fatal because summary already carries plan + remaining credits.
  const isPaidUser = summaryData.IsPaidUser === true;
  const detailTimeoutMs = Math.max(1_500, Math.min(3_000, timeoutMs));
  const detailTasks: Array<Promise<{ status: number; data?: Record<string, unknown> }>> = [
    fetchJsonWithTimeout(
      `${origin}/billing/meter/get-user-resource-free-packages`,
      headers,
      { PageNumber: 1, PageSize: 50, PackageCodes: CODEBUDDY_FREE_PACKAGE_CODES, Status: [0, 3] },
      detailTimeoutMs,
      fetchImpl,
    ),
  ];
  if (isPaidUser || isOversea) {
    detailTasks.push(
      fetchJsonWithTimeout(
        `${origin}/billing/meter/get-user-resource-paid-packages`,
        headers,
        { PageNumber: 1, PageSize: 50, PackageCodes: CODEBUDDY_PAID_PACKAGE_CODES, Status: [0, 3], NeedRenewInfo: true },
        detailTimeoutMs,
        fetchImpl,
      ),
    );
  }
  const detailResults = await Promise.allSettled(detailTasks);
  const packages: Record<string, unknown>[] = [];
  for (const item of detailResults) {
    if (item.status !== "fulfilled" || item.value.status < 200 || item.value.status >= 300) continue;
    const dataRec = asRecord(item.value.data?.data);
    if (!Array.isArray(dataRec?.Accounts)) continue;
    for (const acc of dataRec.Accounts) {
      const rec = asRecord(acc);
      if (rec) packages.push(rec);
    }
  }

  return {
    ok: true,
    kind: "personal",
    summary: summaryData,
    ...(packages.length > 0 ? { packages } : {}),
  };
}

export async function probeCodeBuddyBilling(
  session: LocalCodeBuddyAccountInfo,
  endpoint: CodeBuddyBillingEndpoint,
  timeoutMs = CODEBUDDY_BILLING_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
): Promise<CodeBuddyBillingProbeResult> {
  const primary = await probeCodeBuddyBillingAtOrigin(endpoint.apiOrigin, session, endpoint.isOversea, timeoutMs, fetchImpl);
  if (primary.ok || primary.reason === "unauthorized" || !endpoint.fallbackApiOrigin) {
    return primary;
  }
  const shouldFallback = primary.reason === "network_error"
    || primary.httpStatus === 404
    || (primary.httpStatus !== undefined && ((primary.httpStatus >= 300 && primary.httpStatus < 400) || primary.httpStatus >= 500));
  if (!shouldFallback) {
    return primary;
  }
  return probeCodeBuddyBillingAtOrigin(endpoint.fallbackApiOrigin, session, endpoint.isOversea, timeoutMs, fetchImpl);
}

const RATE_LIMIT_ERROR_RE = /(?:\b(?:http|status|code|error)\s*[:=]?\s*429\b|\b429\s+too\s+many\s+requests\b|resource[_\s-]*exhausted|rate[_\s-]*limit(?:ed|s|\s*exceeded)?|too\s+many\s+requests|quota[_\s-]*(?:exceeded|reached)|insufficient[_\s-]*quota|exceeded\s+your\s+current\s+quota|usage\s+limit|hit\s+your\s+(?:\d+\s*(?:hour|day)\s+)?limit|usage\s+cap|配额已用尽|额度已用完|额度不足|请求过于频繁|触发限流)/i;

const INSUFFICIENT_CREDITS_RE = /AI 积分不足|\bAI credits balance is too low to continue\b/i;

function parseResetHintFromErrorText(text: string, now: number): number | undefined {
  const isoMatch = text.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/);
  if (isoMatch?.[1]) {
    const ts = Date.parse(isoMatch[1]);
    if (Number.isFinite(ts) && ts > now) return ts;
  }
  const hmMatch = text.match(/(?:try again|retry|resets?)\s+(?:in|after)\s+(?:(\d+)\s*(?:h|hr|hrs|hour|hours)\s*)?(?:(\d+)\s*(?:m|min|mins|minute|minutes)\s*)?(?:(\d+)\s*(?:s|sec|secs|second|seconds))?/i);
  if (hmMatch) {
    const hours = Number(hmMatch[1] ?? 0);
    const mins = Number(hmMatch[2] ?? 0);
    const secs = Number(hmMatch[3] ?? 0);
    const totalMs = ((hours * 3600) + (mins * 60) + secs) * 1000;
    if (totalMs > 0 && totalMs <= 14 * 24 * 3600 * 1000) {
      return now + totalMs;
    }
  }
  return undefined;
}

export function detectRateLimitFromErrorText(
  errorText: string,
  now = Date.now(),
): RuntimeRateLimitAlert | undefined {
  const cleaned = errorText.replace(/\s+/g, " ").trim();
  if (!cleaned || (!RATE_LIMIT_ERROR_RE.test(cleaned) && !INSUFFICIENT_CREDITS_RE.test(cleaned))) return undefined;
  const resetsAt = parseResetHintFromErrorText(cleaned, now);
  const shortDetail = cleaned.length > 140 ? `${cleaned.slice(0, 139)}…` : cleaned;
  return {
    message: `最近调用触发上游限额或限流：${shortDetail}`,
    detectedAt: now,
    ...(resetsAt ? { resetsAt } : {}),
  };
}

const SILENT_QUOTA_COMPLETION_PREFIX_RE = /^(?:(?:⚠️?|❗|error[:：]?)\s*)?(?:(?:\d+\s*[- ]?\s*(?:hour|hr|day)\s+)?(?:third[- ]party\s+)?(?:usage\s+limit|rate\s+limit|quota\s+(?:exceeded|reached)|limit\s+reached)|your\s+ai\s+credits\s+balance\s+is\s+too\s+low|http\s*429\b|resource[_\s-]*exhausted)/i;

/**
 * Some CLIs (e.g. Antigravity on third-party Claude models) emit a standalone quota banner
 * such as `⚠️ 5-hour third-party usage limit reached. ... Resets in 17m51s.` as normal
 * assistant text and exit 0 (`completed`). Detect those short standalone banners so the
 * engine records the rate-limit alert and triggers mid-run failover.
 */
export function detectSilentQuotaCompletionError(
  finalText: string,
  now = Date.now(),
): RuntimeRateLimitAlert | undefined {
  const cleaned = finalText.replace(/\s+/g, " ").trim();
  if (!cleaned || cleaned.length > 320) return undefined;
  if (!SILENT_QUOTA_COMPLETION_PREFIX_RE.test(cleaned)) return undefined;
  return detectRateLimitFromErrorText(cleaned, now);
}

function readJsonFileSafe(filePath: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const raw = readFileSync(filePath, "utf8");
    return asRecord(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function readTextFileSafe(filePath: string): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    return readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function extractProviderExtraEnv(provider: RuntimeProviderRecord): Record<string, string> {
  const cfg = asRecord(provider.config) as CliProcessConfig | undefined;
  const extra = cfg?.env && typeof cfg.env === "object" ? cfg.env : undefined;
  if (!extra) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(extra)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function extractProviderEnv(provider: RuntimeProviderRecord, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const extra = extractProviderExtraEnv(provider);
  return Object.keys(extra).length > 0 ? { ...baseEnv, ...extra } : baseEnv;
}

function probeGenericRuntimePlan(
  provider: RuntimeProviderRecord,
  authInfo: RuntimeAuthStateInfo | undefined,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): {
  coverage: RuntimeQuotaCoverage;
  source: string;
  billingMode: RuntimeBillingMode;
  planLabel?: string;
  note?: string;
} {
  const preset = provider.preset ?? findRuntimeCatalogEntry(provider)?.preset;

  if (preset === "gemini") {
    if (env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim()) {
      return {
        coverage: "official_plan",
        source: "环境变量检测",
        billingMode: "api_key",
        planLabel: "Gemini API 按量",
        note: "当前通过 Gemini API Key 计费，可在 Google AI Studio 查看详细用量",
      };
    }
    const geminiBaseDir = env.GEMINI_CLI_HOME?.trim()
      ? join(env.GEMINI_CLI_HOME.trim(), ".gemini")
      : join(homeDir, ".gemini");
    const settings = readJsonFileSafe(join(geminiBaseDir, "settings.json"));
    const securityAuth = asRecord(asRecord(settings?.security)?.auth);
    const authType = String(securityAuth?.selectedType ?? settings?.selectedAuthType ?? "").toLowerCase();
    if (authType.includes("vertex")) {
      return { coverage: "official_plan", source: "本机配置检测", billingMode: "enterprise", planLabel: "Google Vertex AI" };
    }
    if (authType.includes("api-key") || authType.includes("apikey")) {
      return { coverage: "official_plan", source: "本机配置检测", billingMode: "api_key", planLabel: "Gemini API 按量" };
    }
    if (authType.includes("oauth") || existsSync(join(geminiBaseDir, "oauth_creds.json")) || existsSync(join(geminiBaseDir, "google_accounts.json"))) {
      return {
        coverage: "official_plan",
        source: "本机配置检测",
        billingMode: "subscription",
        planLabel: "Google 账号登录",
        note: "Gemini CLI 官方暂未提供剩余配额查询接口，下方展示 Keyline 本地统计",
      };
    }
  }

  if (preset === "qwen") {
    if (env.DASHSCOPE_API_KEY?.trim() || env.OPENAI_API_KEY?.trim()) {
      return {
        coverage: "official_plan",
        source: "环境变量检测",
        billingMode: "api_key",
        planLabel: "阿里云百炼 / API 按量",
      };
    }
    const settings = readJsonFileSafe(join(homeDir, ".qwen", "settings.json"));
    const security = asRecord(settings?.security);
    const authType = String(asRecord(security?.auth)?.selectedType ?? settings?.authType ?? security?.authType ?? "").toLowerCase();
    // Legacy OAuth files can remain after the free allowance was discontinued.
    if (authType === "qwen-subscription") {
      return {
        coverage: "official_plan",
        source: "本机配置检测",
        billingMode: "subscription",
        planLabel: "Qwen 订阅",
      };
    }
    if (authType.includes("openai")) {
      return {
        coverage: "official_plan",
        source: "本机配置检测",
        billingMode: "api_key",
        planLabel: "阿里云百炼 / API 按量",
      };
    }
  }

  if (preset === "copilot") {
    if (env.COPILOT_GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim()) {
      return {
        coverage: "official_plan",
        source: "环境变量检测",
        billingMode: "subscription",
        planLabel: "GitHub Token",
      };
    }
    if (authInfo?.status === "authenticated" || existsSync(join(homeDir, ".config", "github-copilot"))) {
      return {
        coverage: "official_plan",
        source: "本机配置检测",
        billingMode: "subscription",
        planLabel: "GitHub Copilot 订阅",
        note: "Premium 请求余量请点击右侧「官方用量」查看 GitHub Copilot 设置页",
      };
    }
  }

  if (preset === "dsh") {
    if (env.DEEPSEEK_API_KEY?.trim()) {
      return {
        coverage: "official_plan",
        source: "环境变量检测",
        billingMode: "api_key",
        planLabel: "DeepSeek API 按量",
      };
    }
    if (provider.available) {
      return {
        coverage: "official_plan",
        source: "本机环境检测",
        billingMode: "subscription",
        planLabel: "DeepSeek Harness",
      };
    }
  }

  if (preset === "agy" && provider.available) {
    return {
      coverage: "official_plan",
      source: "本机环境检测",
      billingMode: "subscription",
      planLabel: "Antigravity 账号",
    };
  }

  if (preset === "cursor") {
    if (env.CURSOR_API_KEY?.trim()) {
      return { coverage: "official_plan", source: "环境变量检测", billingMode: "api_key", planLabel: "Cursor API Key" };
    }
    if (authInfo?.status === "authenticated" || existsSync(join(homeDir, ".cursor"))) {
      return { coverage: "official_plan", source: "本机配置检测", billingMode: "subscription", planLabel: "Cursor 订阅" };
    }
  }

  if (preset === "kimi") {
    if (env.MOONSHOT_API_KEY?.trim() || env.KIMI_API_KEY?.trim()) {
      return { coverage: "official_plan", source: "环境变量检测", billingMode: "api_key", planLabel: "Moonshot API 按量" };
    }
    if (authInfo?.status === "authenticated") {
      return { coverage: "official_plan", source: "本机配置检测", billingMode: "subscription", planLabel: "Kimi 账号 / API" };
    }
  }

  if (preset === "droid" && env.FACTORY_API_KEY?.trim()) {
    return { coverage: "official_plan", source: "环境变量检测", billingMode: "api_key", planLabel: "Factory API Key" };
  }

  if (preset === "amp" && env.AMP_API_KEY?.trim()) {
    return { coverage: "official_plan", source: "环境变量检测", billingMode: "api_key", planLabel: "Amp API Key" };
  }

  if (preset === "codebuddy" && provider.available) {
    return {
      coverage: "official_plan",
      source: "本机环境检测",
      billingMode: "subscription",
      planLabel: "腾讯云 CodeBuddy",
    };
  }

  if (preset === "doubao") {
    if (authInfo?.status === "authenticated") {
      return {
        coverage: "official_plan",
        source: "豆包账号状态",
        billingMode: "subscription",
        planLabel: "豆包工作账号",
      };
    }
  }

  if (preset === "openclaw") {
    return {
      coverage: "official_plan",
      source: "多模型网关",
      billingMode: "mixed",
      planLabel: "多模型 / Gateway",
      note: "由 OpenClaw Gateway 配置的模型服务商分别计费，下方展示 Keyline 累计调用统计",
    };
  }

  if (
    preset === "opencode"
    || preset === "hermes"
    || preset === "goose"
    || preset === "cline"
    || preset === "aider"
    || preset === "pi"
    || preset === "crush"
  ) {
    return {
      coverage: "official_plan",
      source: "多模型模式",
      billingMode: "mixed",
      planLabel: "多模型 / BYOK",
      note: "由引擎本地配置的模型服务商分别计费，下方展示 Keyline 累计调用统计",
    };
  }

  if (authInfo?.status === "authenticated") {
    return {
      coverage: "official_plan",
      source: "账号状态检测",
      billingMode: "subscription",
      planLabel: "已登录账号",
    };
  }

  return {
    coverage: "local_only",
    source: "Keyline 本地用量统计",
    billingMode: "unknown",
  };
}

function runExecFileQuiet(
  executable: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const maxBytes = 2 * 1024 * 1024;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnRuntime(executable, [...args], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (error) {
      resolveRun({ code: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    try { child.stdin.end(); } catch { /* ignore */ }
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      killChildQuietly(child);
      finish(1);
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer | string) => {
      if (stdout.length < maxBytes) stdout += String(chunk);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      if (stderr.length < maxBytes) stderr += String(chunk);
    });
    child.on("error", (error) => {
      if (!stderr) stderr = error.message;
      finish(1);
    });
    child.on("close", (code) => {
      finish(code ?? 0);
    });
  });
}

function killChildQuietly(child: ChildProcessWithoutNullStreams): void {
  const signalTarget = (sig: NodeJS.Signals) => {
    if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch { /* fallback to direct child */ }
    }
    try {
      child.kill(sig);
    } catch { /* ignore */ }
  };
  if (child.exitCode === null && child.signalCode === null) {
    signalTarget("SIGTERM");
  }
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      signalTarget("SIGKILL");
    }
  }, 400).unref();
}

function probeCodexAppServer(
  executable: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = CODEX_APP_SERVER_TIMEOUT_MS,
): Promise<{ account?: unknown; rateLimits?: unknown } | null> {
  return new Promise((resolveProbe) => {
    let settled = false;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnRuntime(executable, ["app-server"], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch {
      resolveProbe(null);
      return;
    }

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let accountRes: unknown;
    let rateLimitsRes: unknown;
    let gotAccount = false;
    let gotRateLimits = false;

    const finish = (result: { account?: unknown; rateLimits?: unknown } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { rl.close(); } catch { /* ignore */ }
      killChildQuietly(child);
      resolveProbe(result);
    };

    const timer = setTimeout(() => {
      if (gotAccount || gotRateLimits) {
        finish({ account: accountRes, rateLimits: rateLimitsRes });
      } else {
        finish(null);
      }
    }, timeoutMs);
    timer.unref();

    const writeFrame = (payload: object) => {
      if (child.stdin.writable) {
        child.stdin.write(JSON.stringify(payload) + "\n");
      }
    };

    rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.id === 1) {
        if (msg.error) {
          finish(null);
          return;
        }
        writeFrame({ jsonrpc: "2.0", method: "initialized" });
        writeFrame({ jsonrpc: "2.0", id: 2, method: "account/read", params: { refreshToken: false } });
        writeFrame({ jsonrpc: "2.0", id: 3, method: "account/rateLimits/read", params: {} });
        return;
      }
      if (msg.id === 2) {
        gotAccount = true;
        if (!msg.error) accountRes = msg.result;
      } else if (msg.id === 3) {
        gotRateLimits = true;
        if (!msg.error) rateLimitsRes = msg.result;
      }
      if (gotAccount && gotRateLimits) {
        finish({ account: accountRes, rateLimits: rateLimitsRes });
      }
    });

    const finishWithAvailableData = () => {
      finish(gotAccount || gotRateLimits ? { account: accountRes, rateLimits: rateLimitsRes } : null);
    };
    child.once("error", () => finish(null));
    child.stdin.on("error", finishWithAvailableData);
    child.once("exit", finishWithAvailableData);

    writeFrame({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "keyline", version: "0.5.1" }, capabilities: null },
    });
  });
}

function activeStreamWindows(state: PersistedProviderStreamState | undefined, now: number): RuntimeQuotaWindow[] {
  if (!state?.windows?.length) return [];
  const updatedAt = state.updatedAt ?? 0;
  return state.windows.filter((win) => {
    if (win.resetsAt !== undefined) return win.resetsAt > now;
    return updatedAt > 0 && now - updatedAt < STREAM_WINDOW_FALLBACK_TTL_MS;
  });
}

function isAlertActive(alert: RuntimeRateLimitAlert | undefined, now: number): alert is RuntimeRateLimitAlert {
  if (!alert) return false;
  if (alert.resetsAt !== undefined) {
    return alert.resetsAt > now;
  }
  return alert.untilRefresh === true || now - alert.detectedAt < ALERT_FALLBACK_TTL_MS;
}

function normalizeModelAlertKey(model?: string | null): string {
  return typeof model === "string" ? model.trim().toLowerCase() : "";
}

function activeRateLimitAlert(state: PersistedProviderStreamState | undefined, now: number): RuntimeRateLimitAlert | undefined {
  const alert = state?.rateLimitAlert;
  return isAlertActive(alert, now) ? alert : undefined;
}

function activeModelRateLimitAlert(
  state: PersistedProviderStreamState | undefined,
  model: string | undefined,
  now: number,
): RuntimeRateLimitAlert | undefined {
  const key = normalizeModelAlertKey(model);
  if (!key || !state?.rateLimitAlertsByModel) return undefined;
  const alert = state.rateLimitAlertsByModel[key];
  return isAlertActive(alert, now) ? alert : undefined;
}

function latestActiveModelRateLimitAlert(
  state: PersistedProviderStreamState | undefined,
  now: number,
): { modelKey: string; alert: RuntimeRateLimitAlert } | undefined {
  const map = state?.rateLimitAlertsByModel;
  if (!map) return undefined;
  let latest: { modelKey: string; alert: RuntimeRateLimitAlert } | undefined;
  for (const [modelKey, alert] of Object.entries(map)) {
    if (!isAlertActive(alert, now)) continue;
    if (!latest || alert.detectedAt > latest.alert.detectedAt) {
      latest = { modelKey, alert };
    }
  }
  return latest;
}

export function matchQuotaWindowsForModel(
  model: string | undefined,
  windows: readonly RuntimeQuotaWindow[],
): RuntimeQuotaWindow[] {
  const cleanModel = model?.trim().toLowerCase();
  if (!cleanModel || windows.length === 0) return [...windows];
  if (!windows.some((win) => Boolean(win.group?.trim()))) return [...windows];
  const matched = windows.filter((win) => {
    const group = win.group?.trim().toLowerCase() ?? "";
    if (!group) return false;
    if (group.includes("gemini") && /gemini/.test(cleanModel)) return true;
    if (
      (group.includes("claude") || group.includes("gpt"))
      && /(?:claude|sonnet|opus|haiku|gpt|o1|o3|o4|openai|codex)/.test(cleanModel)
    ) {
      return true;
    }
    const tokens = group.split(/[\s/·,_-]+/).filter((token) => token.length >= 2);
    return tokens.some((token) => cleanModel.includes(token));
  });
  return matched.length > 0 ? matched : [...windows];
}

function readCodexAccess(
  snapshot: RuntimeQuotaSnapshot | undefined,
  stream: PersistedProviderStreamState | undefined,
  now: number,
): PersistedProviderStreamState["codexAccess"] {
  const access = snapshot?.codexQuotaAccess && snapshot.checkedAt >= (stream?.codexAccess?.checkedAt ?? 0)
    ? { access: snapshot.codexQuotaAccess, checkedAt: snapshot.checkedAt }
    : stream?.codexAccess;
  const ttl = access?.access === "blocked" ? QUOTA_CACHE_TTL_MS : STREAM_WINDOW_FALLBACK_TTL_MS;
  return access && (access.resetsAt ?? access.checkedAt + ttl) > now ? access : undefined;
}

function quotaAlert(
  state: PersistedProviderStreamState | undefined,
  now: number,
  creditsAvailable: boolean,
  model?: string,
): RuntimeRateLimitAlert | undefined {
  const globalAlert = activeRateLimitAlert(state, now);
  // Older Codex notifications recorded a synthetic alert for ordinary allowance exhaustion.
  const effectiveGlobal = creditsAvailable && globalAlert?.message === STREAM_LIMIT_MESSAGE ? undefined : globalAlert;
  if (effectiveGlobal) return effectiveGlobal;
  if (model?.trim()) {
    return activeModelRateLimitAlert(state, model, now);
  }
  const latest = latestActiveModelRateLimitAlert(state, now);
  return latest ? { ...latest.alert, message: `[${latest.modelKey}] ${latest.alert.message}` } : undefined;
}

export class RuntimeQuotaService {
  private readonly getLocalUsageByProvider: (now?: number) => Record<string, RuntimeLocalUsageSummary>;
  private readonly getKeylineQuota?: RuntimeQuotaServiceOptions["getKeylineQuota"];
  private readonly getAuthState?: (provider: RuntimeProviderRecord) => Promise<RuntimeAuthStateInfo | undefined> | RuntimeAuthStateInfo | undefined;
  private readonly onAuthFailure?: RuntimeQuotaServiceOptions["onAuthFailure"];
  private readonly savePersistedState?: (state: PersistedRuntimeQuotaState) => void;
  private readonly codexProbeOverride?: (provider: RuntimeProviderRecord) => Promise<{ account?: unknown; rateLimits?: unknown } | null>;
  private readonly claudeProbeOverride?: (provider: RuntimeProviderRecord) => Promise<{ code: number | null; stdout: string; stderr: string } | null>;
  private readonly agyProbeOverride?: (provider: RuntimeProviderRecord) => Promise<{ code: number | null; stdout: string; stderr: string } | null>;
  private readonly enableCodeBuddyQuota: boolean;
  private readonly codebuddyProbeOverride?: RuntimeQuotaServiceOptions["codebuddyProbeOverride"];
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly homeDir: string;
  private readonly nowFn: () => number;

  private readonly snapshotCache = new Map<string, RuntimeQuotaSnapshot>();
  private readonly inflightProbes = new Map<string, Promise<RuntimeQuotaSnapshot>>();
  private readonly streamStateByProvider = new Map<string, PersistedProviderStreamState>();

  constructor(options: RuntimeQuotaServiceOptions) {
    this.getLocalUsageByProvider = options.getLocalUsageByProvider;
    this.getAuthState = options.getAuthState;
    this.onAuthFailure = options.onAuthFailure;
    this.getKeylineQuota = options.getKeylineQuota;
    this.savePersistedState = options.savePersistedState;
    this.codexProbeOverride = options.codexProbeOverride;
    this.claudeProbeOverride = options.claudeProbeOverride;
    this.agyProbeOverride = options.agyProbeOverride;
    this.baseEnv = options.env ?? process.env;
    this.enableCodeBuddyQuota = options.enableCodeBuddyQuota
      ?? (this.baseEnv.KEYLINE_ENABLE_CODEBUDDY_LIVE_QUOTA === "1");
    this.codebuddyProbeOverride = options.codebuddyProbeOverride;
    this.homeDir = options.homeDir ?? homedir();
    this.nowFn = options.nowFn ?? (() => Date.now());

    const persisted = options.loadPersistedState?.();
    if (persisted?.providers && typeof persisted.providers === "object") {
      for (const [providerId, state] of Object.entries(persisted.providers)) {
        if (state && typeof state === "object") {
          this.streamStateByProvider.set(providerId, state);
        }
      }
    }
  }

  private persistStreamState(): void {
    if (!this.savePersistedState) return;
    const providers: Record<string, PersistedProviderStreamState> = {};
    for (const [providerId, state] of this.streamStateByProvider.entries()) {
      providers[providerId] = state;
    }
    try {
      this.savePersistedState({ version: 1, providers });
    } catch {
      // Non-fatal persistence error
    }
  }

  recordStreamQuota(
    providerId: string,
    payload: { windows?: RuntimeQuotaWindow[]; codexQuotaAccess?: CodexQuotaAccess; limitReached?: boolean; resetsAt?: number; message?: string },
  ): void {
    const now = this.nowFn();
    const existing = this.streamStateByProvider.get(providerId) ?? {};
    const codexAccess = payload.codexQuotaAccess
      ? {
        access: payload.codexQuotaAccess,
        checkedAt: now,
        ...(payload.codexQuotaAccess === "blocked" ? { resetsAt: payload.resetsAt ?? now + ALERT_FALLBACK_TTL_MS } : {}),
      }
      : readCodexAccess(this.snapshotCache.get(providerId), existing, now);
    const activeAlert = activeRateLimitAlert(existing, now);
    const canRecordStreamAlert = payload.message || (
      codexAccess?.access !== "credits" && codexAccess?.access !== "blocked"
      && (!activeAlert || activeAlert.message === STREAM_LIMIT_MESSAGE)
    );
    const mergedWindows = [...activeStreamWindows(existing, now)];
    for (const incoming of payload.windows ?? []) {
      const idx = mergedWindows.findIndex((item) => item.id === incoming.id);
      if (idx >= 0) mergedWindows[idx] = incoming;
      else mergedWindows.push(incoming);
    }
    const nextState: PersistedProviderStreamState = {
      ...existing,
      windows: mergedWindows,
      limitReached: codexAccess?.access !== "credits"
        && (payload.limitReached === true || mergedWindows.some((w) => w.status === "limit_reached")),
      updatedAt: now,
      codexAccess,
      ...(payload.limitReached && canRecordStreamAlert
        ? {
          rateLimitAlert: {
            message: payload.message ?? STREAM_LIMIT_MESSAGE,
            detectedAt: now,
            ...(payload.resetsAt ? { resetsAt: payload.resetsAt } : {}),
          },
        }
        : {}),
    };
    this.streamStateByProvider.set(providerId, nextState);
    this.snapshotCache.delete(providerId);
    this.persistStreamState();
  }

  /** Feedback from an actual subagent request, before its parent can dispatch again. */
  recordSubagentFailure(providerId: string, model: string | undefined, error: string, cooldownMs: number) {
    const now = this.nowFn();
    const hard = /额度已用尽|配额已用尽|额度已用完|insufficient[_ ]quota|credits? (?:exhausted|depleted)|余额不足|积分不足/i.test(error);
    const parsed = detectRateLimitFromErrorText(error, now);
    if (!hard && !parsed && !/\b429\b/.test(error)) return;
    const scoped = /(?:model[-_ ](?:quota|limit)|模型.{0,8}(?:限额|额度|配额))/i.test(error);
    const retry = /retry-after\s*[:=]\s*(\d{1,7})\b/i.exec(error);
    const resetsAt = parsed?.resetsAt ?? (retry ? now + Number(retry[1]) * 1000
      : hard ? undefined : now + Math.max(1000, cooldownMs));
    const key = scoped || !hard ? model : undefined;
    const state = this.streamStateByProvider.get(providerId);
    const prior = key ? activeModelRateLimitAlert(state, key, now) : activeRateLimitAlert(state, now);
    if (prior?.untilRefresh || (prior?.resetsAt && resetsAt && prior.resetsAt > resetsAt)) return;
    this.recordRateLimitAlert(providerId, {
      message: hard ? "额度已用尽，等待额度刷新或重新授权" : "请求被限流，等待恢复",
      detectedAt: now, resetsAt, ...(hard && !resetsAt ? { untilRefresh: true } : {}),
    }, undefined, { model: key });
  }

  recordRateLimitAlert(
    providerId: string,
    alert: RuntimeRateLimitAlert,
    fallbackCooldownMs?: number,
    options?: { model?: string },
  ): void {
    const existing = this.streamStateByProvider.get(providerId) ?? {};
    const normalizedAlert: RuntimeRateLimitAlert = !alert.resetsAt && typeof fallbackCooldownMs === "number" && fallbackCooldownMs > 0
      ? { ...alert, resetsAt: alert.detectedAt + fallbackCooldownMs }
      : alert;
    const modelKey = normalizeModelAlertKey(options?.model);
    if (modelKey) {
      const now = this.nowFn();
      const nextByModel: Record<string, RuntimeRateLimitAlert> = {};
      for (const [k, existingAlert] of Object.entries(existing.rateLimitAlertsByModel ?? {})) {
        if (isAlertActive(existingAlert, now)) nextByModel[k] = existingAlert;
      }
      nextByModel[modelKey] = normalizedAlert;
      this.streamStateByProvider.set(providerId, {
        ...existing,
        rateLimitAlertsByModel: nextByModel,
      });
    } else {
      this.streamStateByProvider.set(providerId, {
        ...existing,
        rateLimitAlert: normalizedAlert,
      });
    }
    this.snapshotCache.delete(providerId);
    this.persistStreamState();
  }

  clearRateLimitAlert(providerId: string, options?: { model?: string; startedAt?: number }): void {
    const existing = this.streamStateByProvider.get(providerId);
    if (!existing) return;
    const modelKey = normalizeModelAlertKey(options?.model);
    if (options?.startedAt !== undefined && Math.max(existing.rateLimitAlert?.detectedAt ?? 0,
      latestActiveModelRateLimitAlert(existing, this.nowFn())?.alert.detectedAt ?? 0) > options.startedAt) return;
    if (modelKey) {
      const hasModelAlert = Boolean(existing.rateLimitAlertsByModel?.[modelKey]);
      if (!hasModelAlert && !existing.rateLimitAlert && !existing.limitReached) return;
      const { rateLimitAlert: _removed, limitReached: _limit, rateLimitAlertsByModel, ...rest } = existing;
      const nextByModel = rateLimitAlertsByModel ? { ...rateLimitAlertsByModel } : undefined;
      if (nextByModel) delete nextByModel[modelKey];
      this.streamStateByProvider.set(providerId, {
        ...rest,
        ...(nextByModel && Object.keys(nextByModel).length > 0 ? { rateLimitAlertsByModel: nextByModel } : {}),
      });
      this.snapshotCache.delete(providerId);
      this.persistStreamState();
      return;
    }
    if (!existing.rateLimitAlert && !existing.limitReached && !existing.rateLimitAlertsByModel) return;
    const { rateLimitAlert: _removed, limitReached: _limit, rateLimitAlertsByModel: _models, ...rest } = existing;
    this.streamStateByProvider.set(providerId, rest);
    this.snapshotCache.delete(providerId);
    this.persistStreamState();
  }

  purgeProviderState(providerId: string): void {
    this.streamStateByProvider.delete(providerId);
    this.snapshotCache.delete(providerId);
    this.persistStreamState();
  }

  invalidate(providerId?: string): void {
    if (providerId) {
      this.snapshotCache.delete(providerId);
    } else {
      this.snapshotCache.clear();
    }
  }

  /**
   * Synchronous, non-blocking health read for task routing, team rosters, and
   * pre-flight failover decisions. Uses live cached snapshots + persisted stream
   * rate-limit alerts without spawning external CLI probes.
   */
  getQuickHealth(provider?: RuntimeProviderRecord | null, now = this.nowFn(), model?: string, slotOnly = false): RuntimeQuickHealth {
    if (!provider) {
      return {
        providerId: "",
        status: "unavailable",
        detail: "未绑定执行引擎",
      };
    }
    if (!provider.available) {
      return {
        providerId: provider.id,
        providerName: provider.name,
        preset: provider.preset,
        status: "unavailable",
        detail: "引擎当前不可用或未安装",
      };
    }

    const streamState = this.streamStateByProvider.get(provider.id);
    const cached = this.snapshotCache.get(provider.id);
    const codexObservation = readCodexAccess(cached, streamState, now);
    const codexAccess = codexObservation?.access;
    const creditsAvailable = codexAccess === "credits";
    const alert = quotaAlert(slotOnly ? { ...streamState, rateLimitAlertsByModel: undefined } : streamState, now, creditsAvailable, model);
    const streamWindows = activeStreamWindows(streamState, now);
    const cachedWindows = cached?.windows.filter((window) =>
      window.resetsAt !== undefined ? window.resetsAt > now : now - cached.checkedAt < QUOTA_CACHE_TTL_MS,
    ) ?? [];
    const useCodexProbeWindows = cached?.preset === "codex" && cachedWindows.length > 0
      && cached.checkedAt >= (streamState?.updatedAt ?? 0);
    const mergedWindows = useCodexProbeWindows || streamWindows.length === 0 ? cachedWindows : streamWindows;
    const scopedWindows = matchQuotaWindowsForModel(model, mergedWindows);
    const cachedLimitWithoutWindow = cached?.limitReached && !cached.windows.length && now - cached.checkedAt < QUOTA_CACHE_TTL_MS;

    let maxUsedPercent: number | undefined;
    let earliestReset = alert?.resetsAt ?? codexObservation?.resetsAt;
    let limitWindow: RuntimeQuotaWindow | undefined;
    let otherWindowUsedPercent: number | null = null;
    for (const win of scopedWindows) {
      if (typeof win.usedPercent === "number" && Number.isFinite(win.usedPercent)) {
        maxUsedPercent = maxUsedPercent === undefined ? win.usedPercent : Math.max(maxUsedPercent, win.usedPercent);
      }
      if (win.status === "limit_reached" || win.usedPercent >= 100) {
        limitWindow = win;
        if (win.resetsAt && (!earliestReset || win.resetsAt < earliestReset)) {
          earliestReset = win.resetsAt;
        }
      } else if (Number.isFinite(win.usedPercent)) {
        otherWindowUsedPercent = Math.max(otherWindowUsedPercent ?? 0, win.usedPercent);
      }
    }

    if (alert || codexAccess === "blocked" || cachedLimitWithoutWindow || (limitWindow && !creditsAvailable)) {
      return {
        providerId: provider.id,
        providerName: provider.name,
        preset: provider.preset,
        status: "rate_limited",
        ...(maxUsedPercent !== undefined ? { maxUsedPercent } : {}),
        ...(earliestReset ? { resetsAt: earliestReset } : {}),
        detail: alert?.message ?? (codexAccess === "blocked" ? "Codex 账号额度或支出已受限"
          : limitWindow ? `${limitWindow.label} 额度已用尽` : "当前引擎已触发限流"),
      };
    }

    const usingCredits = creditsAvailable && Boolean(limitWindow);
    if (usingCredits || (maxUsedPercent !== undefined && maxUsedPercent >= 85)) {
      return {
        providerId: provider.id,
        providerName: provider.name,
        preset: provider.preset,
        status: "warning",
        ...(maxUsedPercent !== undefined ? { maxUsedPercent } : {}),
        ...(usingCredits ? { quotaRoutingUsedPercent: otherWindowUsedPercent } : {}),
        detail: usingCredits ? "套餐周期额度已用尽，可使用 Codex 积分继续执行"
          : `周期额度已使用 ${Math.round(maxUsedPercent ?? 0)}%`,
      };
    }

    return {
      providerId: provider.id,
      providerName: provider.name,
      preset: provider.preset,
      status: "ok",
      ...(maxUsedPercent !== undefined ? { maxUsedPercent } : {}),
    };
  }

  private hydrateSnapshot(
    base: RuntimeQuotaSnapshot,
    localUsageMap: Record<string, RuntimeLocalUsageSummary>,
    now: number,
  ): RuntimeQuotaSnapshot {
    const localUsage = localUsageMap[base.providerId] ?? emptyLocalUsageSummary(base.providerId);
    const streamState = this.streamStateByProvider.get(base.providerId);
    const codexAccess = readCodexAccess(base, streamState, now)?.access;
    const creditsAvailable = codexAccess === "credits";
    const alert = quotaAlert(streamState, now, creditsAvailable);
    const streamWindows = activeStreamWindows(streamState, now);

    const windows = base.windows.length > 0 ? base.windows : streamWindows;
    const coverage: RuntimeQuotaCoverage = base.windows.length > 0
      ? base.coverage
      : streamWindows.length > 0
        ? "stream_quota"
        : base.coverage;
    const source = base.windows.length > 0
      ? base.source
      : streamWindows.length > 0
        ? (base.planLabel ? `${base.source} + 实时限额流` : "实时限额流")
        : base.source;
    const limitReached = codexAccess === "blocked" || (!creditsAvailable && Boolean(
      base.limitReached
      || (base.windows.length === 0 && streamState?.limitReached && streamWindows.length > 0)
      || windows.some((w) => w.status === "limit_reached" || (base.preset === "codex" && w.usedPercent >= 100)),
    ));

    return {
      ...base,
      coverage,
      source,
      windows,
      ...(limitReached ? { limitReached: true } : { limitReached: undefined }),
      ...(alert ? { rateLimitAlert: alert } : { rateLimitAlert: undefined }),
      ...(windows.length > 0 && base.note?.includes("完成一次 Claude 对话") ? { note: undefined } : {}),
      localUsage,
    };
  }

  private async probeSingleProvider(
    provider: RuntimeProviderRecord,
    localUsageMap: Record<string, RuntimeLocalUsageSummary>,
  ): Promise<RuntimeQuotaSnapshot> {
    const now = this.nowFn();
    const entry = findRuntimeCatalogEntry(provider);
    const preset = provider.preset ?? entry?.preset;
    const usagePageUrl = entry?.usagePageUrl;
    const localUsage = localUsageMap[provider.id] ?? emptyLocalUsageSummary(provider.id);
    if (provider.id === KEYLINE_RUNTIME_ID && this.getKeylineQuota) {
      return this.hydrateSnapshot({ ...await this.getKeylineQuota(), localUsage }, localUsageMap, now);
    }
    const codeBuddyQuotaPaused = preset === "codebuddy" && !this.enableCodeBuddyQuota;
    if (!provider.available || codeBuddyQuotaPaused) {
      return this.hydrateSnapshot({
        providerId: provider.id,
        ...(preset ? { preset } : {}),
        coverage: "local_only",
        source: "Keyline 本地用量统计",
        billingMode: "unknown",
        windows: [],
        ...(usagePageUrl ? { usagePageUrl } : {}),
        ...(provider.available && codeBuddyQuotaPaused ? { note: "WorkBuddy 实时额度检测已暂停" } : {}),
        localUsage,
        checkedAt: now,
      }, localUsageMap, now);
    }
    const providerExtraEnv = extractProviderExtraEnv(provider);
    const providerEnv = extractProviderEnv(provider, this.baseEnv);

    // L1: Codex CLI via official `codex app-server` JSON-RPC
    if (preset === "codex") {
      let probed: { account?: unknown; rateLimits?: unknown } | null = null;
      if (this.codexProbeOverride) {
        probed = await this.codexProbeOverride(provider).catch(() => null);
      } else if (provider.command) {
        const executable = resolveExecutable(provider.command, extraPathsForCommand(provider.command, "codex"));
        if (executable) {
          probed = await probeCodexAppServer(executable, extendedEnv(providerExtraEnv));
        }
      }

      if (probed && (probed.account !== undefined || probed.rateLimits !== undefined)) {
        const parsed = parseCodexQuotaPayload(probed.account, probed.rateLimits);
        return this.hydrateSnapshot({
          providerId: provider.id,
          preset: "codex",
          coverage: parsed.coverage,
          source: parsed.source,
          billingMode: parsed.billingMode,
          ...(parsed.planLabel ? { planLabel: parsed.planLabel } : {}),
          ...(parsed.accountLabel ? { accountLabel: parsed.accountLabel } : {}),
          windows: parsed.windows,
          ...(parsed.creditsBalance ? { creditsBalance: parsed.creditsBalance } : {}),
          ...(parsed.codexQuotaAccess ? { codexQuotaAccess: parsed.codexQuotaAccess } : {}),
          ...(parsed.limitReached ? { limitReached: true } : {}),
          ...(usagePageUrl ? { usagePageUrl } : {}),
          ...(parsed.note ? { note: parsed.note } : {}),
          localUsage,
          checkedAt: now,
        }, localUsageMap, now);
      }

      // Graceful fallback when `codex app-server` is unavailable or offline
      const hasOpenAiKey = Boolean(providerEnv.OPENAI_API_KEY?.trim());
      const codexHomeDir = providerEnv.CODEX_HOME?.trim() || join(this.homeDir, ".codex");
      const codexConfigText = readTextFileSafe(join(codexHomeDir, "config.toml")) ?? "";
      const hasCustomBaseUrl = /\bmodel_provider\s*=|\bbase_url\s*=/i.test(codexConfigText);
      const authInfo = await this.getAuthState?.(provider);
      const fallbackPlan = hasOpenAiKey
        ? { planLabel: "OpenAI API 按量", billingMode: "api_key" as const, coverage: "official_plan" as const }
        : authInfo?.status === "authenticated"
          ? { planLabel: hasCustomBaseUrl ? "Codex 自定义后端" : "ChatGPT / Codex 账号", billingMode: "subscription" as const, coverage: "official_plan" as const }
          : { planLabel: undefined, billingMode: "unknown" as const, coverage: "local_only" as const };
      return this.hydrateSnapshot({
        providerId: provider.id,
        preset: "codex",
        coverage: fallbackPlan.coverage,
        source: fallbackPlan.planLabel ? "Codex 本机状态" : "Keyline 本地用量统计",
        billingMode: fallbackPlan.billingMode,
        ...(fallbackPlan.planLabel ? { planLabel: fallbackPlan.planLabel } : {}),
        windows: [],
        ...(usagePageUrl ? { usagePageUrl } : {}),
        ...(fallbackPlan.coverage === "local_only" ? { note: "未能读取 Codex 实时额度，请确认已完成 `codex login` 并联网" } : {}),
        localUsage,
        checkedAt: now,
      }, localUsageMap, now);
    }

    // L1/L2: Claude Code CLI via `claude auth status --json` + passive stream `rate_limit_event`
    if (preset === "claude") {
      let stdout = "";
      if (this.claudeProbeOverride) {
        const res = await this.claudeProbeOverride(provider).catch(() => null);
        stdout = res?.stdout ?? "";
      } else if (provider.command) {
        const executable = resolveExecutable(provider.command, extraPathsForCommand(provider.command, "claude"));
        if (executable) {
          const res = await runExecFileQuiet(
            executable,
            ["auth", "status", "--json"],
            extendedEnv(providerExtraEnv),
            CLAUDE_AUTH_TIMEOUT_MS,
          );
          stdout = res.stdout;
        }
      }
      const parsed = parseClaudeAuthStatusPayload(stdout, providerEnv);
      return this.hydrateSnapshot({
        providerId: provider.id,
        preset: "claude",
        coverage: parsed.coverage,
        source: parsed.source,
        billingMode: parsed.billingMode,
        ...(parsed.planLabel ? { planLabel: parsed.planLabel } : {}),
        ...(parsed.accountLabel ? { accountLabel: parsed.accountLabel } : {}),
        windows: [],
        ...(usagePageUrl ? { usagePageUrl } : {}),
        ...(parsed.note ? { note: parsed.note } : {}),
        localUsage,
        checkedAt: now,
      }, localUsageMap, now);
    }

    // L1: Antigravity CLI via official `agy usage --json`
    if (preset === "agy") {
      let res: { code: number | null; stdout: string; stderr: string } | null = null;
      if (this.agyProbeOverride) {
        res = await this.agyProbeOverride(provider).catch(() => null);
      } else {
        const command = provider.command?.trim() || entry?.command || "agy";
        const executable = resolveExecutable(command, extraPathsForCommand(command, "agy"));
        if (executable) {
          res = await runExecFileQuiet(
            executable,
            ["usage", "--json"],
            extendedEnv(providerExtraEnv),
            AGY_USAGE_TIMEOUT_MS,
          );
        }
      }
      const parsed = parseAgyUsagePayload(res?.stdout ?? "", res?.stderr ?? "", res?.code ?? null, now);
      return this.hydrateSnapshot({
        providerId: provider.id,
        preset: "agy",
        coverage: parsed.coverage,
        source: parsed.source,
        billingMode: parsed.billingMode,
        ...(parsed.planLabel ? { planLabel: parsed.planLabel } : {}),
        ...(parsed.accountLabel ? { accountLabel: parsed.accountLabel } : {}),
        windows: parsed.windows,
        ...(parsed.limitReached ? { limitReached: true } : {}),
        ...(usagePageUrl ? { usagePageUrl } : {}),
        ...(parsed.note ? { note: parsed.note } : {}),
        localUsage,
        checkedAt: now,
      }, localUsageMap, now);
    }

    // L1/L2: WorkBuddy / CodeBuddy CLI via read-only local session + same-account billing endpoints
    if (preset === "codebuddy") {
      const hasProviderHome = Boolean(providerExtraEnv.HOME?.trim() || providerExtraEnv.USERPROFILE?.trim());
      const codebuddyEnv: NodeJS.ProcessEnv = hasProviderHome
        ? providerEnv
        : {
          ...providerEnv,
          HOME: this.homeDir,
          ...(process.platform === "win32" ? { USERPROFILE: this.homeDir } : {}),
        };
      const local = readLocalCodeBuddySession(codebuddyEnv, { nowMs: now });

      if (local.kind === "api_key") {
        return this.hydrateSnapshot({
          providerId: provider.id,
          preset: "codebuddy",
          coverage: "official_plan",
          source: "环境变量检测",
          billingMode: "api_key",
          planLabel: "API 按量",
          windows: [],
          ...(usagePageUrl ? { usagePageUrl } : {}),
          note: "当前通过 CodeBuddy API Key / Token 按量计费，实际用量请查看官方控制台",
          localUsage,
          checkedAt: now,
        }, localUsageMap, now);
      }

      if (local.kind === "in_memory") {
        // Never invoke `this.getAuthState` here: spawning `codebuddy` triggers background
        // single-use refresh-token rotation if a session exists.
        return this.hydrateSnapshot({
          providerId: provider.id,
          preset: "codebuddy",
          coverage: "official_plan",
          source: "本机环境检测",
          billingMode: "subscription",
          planLabel: "腾讯云 CodeBuddy",
          windows: [],
          ...(usagePageUrl ? { usagePageUrl } : {}),
          note: "当前会话凭据仅驻留内存，暂不读取本地实时 Credits",
          localUsage,
          checkedAt: now,
        }, localUsageMap, now);
      }

      if (local.kind === "logged_out" || local.kind === "missing") {
        return this.hydrateSnapshot({
          providerId: provider.id,
          preset: "codebuddy",
          coverage: "local_only",
          source: "Keyline 本地用量统计",
          billingMode: "unknown",
          windows: [],
          ...(usagePageUrl ? { usagePageUrl } : {}),
          note: "尚未登录 WorkBuddy / CodeBuddy 账号，登录后可查看套餐与 Credits 额度",
          localUsage,
          checkedAt: now,
        }, localUsageMap, now);
      }

      const { session } = local;
      const accountLabel = resolveCodeBuddyAccountLabel(session);
      const isEnterprise = Boolean(session.enterpriseId);
      const fallbackPlanLabel = isEnterprise ? "企业版" : "腾讯云 CodeBuddy";
      const fallbackBillingMode: RuntimeBillingMode = isEnterprise ? "enterprise" : "subscription";
      const billingEndpoint = resolveCodeBuddyBillingEndpoint(session.domain);
      const resolvedUsagePageUrl = billingEndpoint?.usagePageUrl ?? usagePageUrl;

      if (!session.authenticated) {
        return this.hydrateSnapshot({
          providerId: provider.id,
          preset: "codebuddy",
          coverage: "local_only",
          source: "WorkBuddy 本地状态",
          billingMode: "unknown",
          ...(accountLabel ? { accountLabel } : {}),
          windows: [],
          ...(resolvedUsagePageUrl ? { usagePageUrl: resolvedUsagePageUrl } : {}),
          note: "WorkBuddy 登录会话已过期，请重新登录后重试",
          localUsage,
          checkedAt: now,
        }, localUsageMap, now);
      }

      if (!billingEndpoint) {
        return this.hydrateSnapshot({
          providerId: provider.id,
          preset: "codebuddy",
          coverage: "official_plan",
          source: "WorkBuddy 本地状态",
          billingMode: isEnterprise ? "enterprise" : "subscription",
          planLabel: isEnterprise ? "私有部署" : fallbackPlanLabel,
          ...(accountLabel ? { accountLabel } : {}),
          windows: [],
          ...(usagePageUrl ? { usagePageUrl } : {}),
          note: "当前使用自定义企业站点，请以站点控制台显示的额度为准",
          localUsage,
          checkedAt: now,
        }, localUsageMap, now);
      }

      if (session.tokenEncrypted) {
        return this.hydrateSnapshot({
          providerId: provider.id,
          preset: "codebuddy",
          coverage: "official_plan",
          source: "WorkBuddy 本地状态",
          billingMode: fallbackBillingMode,
          planLabel: fallbackPlanLabel,
          ...(accountLabel ? { accountLabel } : {}),
          windows: [],
          ...(resolvedUsagePageUrl ? { usagePageUrl: resolvedUsagePageUrl } : {}),
          note: "当前凭据已由 WorkBuddy 客户端加密保护，请在官方用量页查看实时 Credits",
          localUsage,
          checkedAt: now,
        }, localUsageMap, now);
      }

      if (!session.accessToken || session.accessExpired) {
        return this.hydrateSnapshot({
          providerId: provider.id,
          preset: "codebuddy",
          coverage: "official_plan",
          source: "WorkBuddy 本地状态",
          billingMode: fallbackBillingMode,
          planLabel: fallbackPlanLabel,
          ...(accountLabel ? { accountLabel } : {}),
          windows: [],
          ...(resolvedUsagePageUrl ? { usagePageUrl: resolvedUsagePageUrl } : {}),
          note: "本地令牌待刷新，发起一次 WorkBuddy 对话后可重试刷新实时 Credits",
          localUsage,
          checkedAt: now,
        }, localUsageMap, now);
      }

      let probeResult: CodeBuddyBillingProbeResult | null = null;
      if (this.codebuddyProbeOverride) {
        probeResult = await this.codebuddyProbeOverride(provider, session, billingEndpoint).catch(() => null);
      } else {
        probeResult = await probeCodeBuddyBilling(session, billingEndpoint, CODEBUDDY_BILLING_TIMEOUT_MS).catch(() => null);
      }
      if (probeResult?.ok === false && probeResult.reason === "unauthorized") {
        try {
          this.onAuthFailure?.(provider, "WorkBuddy 登录会话已过期，请重新登录");
        } catch {
          // Non-fatal auth invalidation sync error
        }
      }
      const parsed = parseCodeBuddyQuotaPayload(
        probeResult ?? { ok: false, reason: "network_error" },
        session,
        { now, isOversea: billingEndpoint.isOversea, usagePageUrl: resolvedUsagePageUrl },
      );
      return this.hydrateSnapshot({
        providerId: provider.id,
        preset: "codebuddy",
        coverage: parsed.coverage,
        source: parsed.source,
        billingMode: parsed.billingMode,
        ...(parsed.planLabel ? { planLabel: parsed.planLabel } : {}),
        ...(parsed.accountLabel ? { accountLabel: parsed.accountLabel } : {}),
        windows: parsed.windows,
        ...(parsed.creditsBalance ? { creditsBalance: parsed.creditsBalance } : {}),
        ...(parsed.limitReached ? { limitReached: true } : {}),
        ...(parsed.usagePageUrl ? { usagePageUrl: parsed.usagePageUrl } : {}),
        ...(parsed.note ? { note: parsed.note } : {}),
        localUsage,
        checkedAt: now,
      }, localUsageMap, now);
    }

    // L2/L3: Other external CLI & ACP engines
    const authInfo = await this.getAuthState?.(provider);
    const generic = probeGenericRuntimePlan(provider, authInfo, providerEnv, this.homeDir);
    return this.hydrateSnapshot({
      providerId: provider.id,
      ...(preset ? { preset } : {}),
      coverage: generic.coverage,
      source: generic.source,
      billingMode: generic.billingMode,
      ...(generic.planLabel ? { planLabel: generic.planLabel } : {}),
      windows: [],
      ...(usagePageUrl ? { usagePageUrl } : {}),
      ...(generic.note ? { note: generic.note } : {}),
      localUsage,
      checkedAt: now,
    }, localUsageMap, now);
  }

  async getQuotaStatus(
    provider: RuntimeProviderRecord,
    options: { force?: boolean; localUsageMap?: Record<string, RuntimeLocalUsageSummary> } = {},
  ): Promise<RuntimeQuotaSnapshot> {
    const now = this.nowFn();
    const localUsageMap = options.localUsageMap ?? this.getLocalUsageByProvider(now);
    const cached = this.snapshotCache.get(provider.id);
    const cachedWindowExpired = Boolean(cached?.windows.some(w => w.resetsAt !== undefined && w.resetsAt <= now));
    const keylineWindowExpired = provider.id === KEYLINE_RUNTIME_ID && cachedWindowExpired;
    if (!options.force && cached && now - cached.checkedAt < QUOTA_CACHE_TTL_MS && !keylineWindowExpired) {
      return this.hydrateSnapshot(cached, localUsageMap, now);
    }

    const startProbe = () => {
      const existing = this.inflightProbes.get(provider.id);
      if (!options.force && existing) return existing;
      const hardTimeoutMs = Math.max(AGY_USAGE_TIMEOUT_MS, CODEX_APP_SERVER_TIMEOUT_MS, CODEBUDDY_BILLING_TIMEOUT_MS) + 5_000;
      let hardTimer: NodeJS.Timeout | undefined;
      const fallbackSnapshot = (): RuntimeQuotaSnapshot => {
        const entry = findRuntimeCatalogEntry(provider);
        const preset = provider.preset ?? entry?.preset;
        const localUsage = localUsageMap[provider.id] ?? emptyLocalUsageSummary(provider.id);
        return this.hydrateSnapshot(cached ?? {
          providerId: provider.id,
          ...(preset ? { preset } : {}),
          coverage: "local_only",
          source: "Keyline 本地用量统计",
          billingMode: "unknown",
          windows: [],
          ...(entry?.usagePageUrl ? { usagePageUrl: entry.usagePageUrl } : {}),
          note: "额度探测超时，已保留本地统计并稍后重试",
          localUsage,
          checkedAt: this.nowFn(),
        }, localUsageMap, this.nowFn());
      };
      const probePromise = Promise.race([
        this.probeSingleProvider(provider, localUsageMap),
        new Promise<RuntimeQuotaSnapshot>((resolve) => {
          hardTimer = setTimeout(() => resolve(fallbackSnapshot()), hardTimeoutMs);
          hardTimer.unref?.();
        }),
      ])
        .then((snapshot) => {
          const hard = this.streamStateByProvider.get(provider.id)?.rateLimitAlert;
          if (hard?.untilRefresh && snapshot.checkedAt > hard.detectedAt
            && snapshot.coverage === "live_quota" && !snapshot.limitReached && snapshot.windows.length
            && snapshot.windows.every(w => w.usedPercent >= 0 && w.usedPercent < 100 && w.status !== "limit_reached")) {
            const current = this.streamStateByProvider.get(provider.id);
            if (current) {
              this.streamStateByProvider.set(provider.id, { ...current, rateLimitAlert: undefined });
              this.persistStreamState();
              snapshot.rateLimitAlert = undefined;
            }
          }
          this.snapshotCache.set(provider.id, snapshot);
          return snapshot;
        })
        .finally(() => {
          if (hardTimer) clearTimeout(hardTimer);
          if (this.inflightProbes.get(provider.id) === probePromise) {
            this.inflightProbes.delete(provider.id);
          }
        });
      this.inflightProbes.set(provider.id, probePromise);
      return probePromise;
    };

    // Stale-while-revalidate: return cached snapshot immediately while refreshing in background
    // so UI/Dynamic Island never stall 5–12s waiting on external CLI probes (unless a reset window already expired).
    if (!options.force && cached && !cachedWindowExpired) {
      void startProbe().catch(() => {});
      return this.hydrateSnapshot(cached, localUsageMap, now);
    }

    const existingInflight = this.inflightProbes.get(provider.id);
    if (!options.force && existingInflight) {
      const resolved = await existingInflight;
      return this.hydrateSnapshot(resolved, localUsageMap, this.nowFn());
    }

    return startProbe();
  }

  async getQuotaStatuses(
    providers: readonly RuntimeProviderRecord[],
    options: { force?: boolean; providerId?: string } = {},
  ): Promise<RuntimeQuotaSnapshot[]> {
    const now = this.nowFn();
    const localUsageMap = this.getLocalUsageByProvider(now);
    const explicitTarget = Boolean(options.providerId);
    const targetProviders = options.providerId
      ? providers.filter((p) => p.id === options.providerId)
      : providers.filter((p) => p.available || p.id === KEYLINE_RUNTIME_ID);

    // Strict compliance:
    // 1. Serialize probes per vendor preset so multiple slots of the same vendor never probe concurrently.
    // 2. Skip passive background remote probes on isolated OAuth slots during bulk refreshes unless
    //    explicitly targeted via `options.providerId` (still returning cached/stream/local usage).
    const groups = new Map<string, Array<{ index: number; provider: RuntimeProviderRecord }>>();
    targetProviders.forEach((provider, index) => {
      const preset = (provider.preset ?? findRuntimeCatalogEntry(provider)?.preset ?? provider.id).toLowerCase();
      const bucket = groups.get(preset) ?? [];
      bucket.push({ index, provider });
      groups.set(preset, bucket);
    });

    const results = new Array<RuntimeQuotaSnapshot>(targetProviders.length);
    await Promise.all(
      [...groups.values()].map(async (bucket) => {
        for (const { index, provider } of bucket) {
          const cfg = asRecord(provider.config);
          const isIsolatedOAuth = cfg?.authMode === "oauth_isolated";
          if (!explicitTarget && isIsolatedOAuth) {
            const cached = this.snapshotCache.get(provider.id);
            if (cached) {
              results[index] = this.hydrateSnapshot(cached, localUsageMap, now);
              continue;
            }
            const entry = findRuntimeCatalogEntry(provider);
            const preset = provider.preset ?? entry?.preset;
            const usagePageUrl = entry?.usagePageUrl;
            const localUsage = localUsageMap[provider.id] ?? emptyLocalUsageSummary(provider.id);
            results[index] = this.hydrateSnapshot({
              providerId: provider.id,
              ...(preset ? { preset } : {}),
              coverage: "local_only",
              source: "Keyline 本地用量统计",
              billingMode: "subscription",
              windows: [],
              ...(usagePageUrl ? { usagePageUrl } : {}),
              note: "独立 OAuth 槽位已关闭后台自动探活以降低风控风险，点击「刷新额度」可按需手动查询",
              localUsage,
              checkedAt: now,
            }, localUsageMap, now);
            continue;
          }
          results[index] = await this.getQuotaStatus(provider, { force: options.force, localUsageMap });
        }
      }),
    );

    return results;
  }
}
