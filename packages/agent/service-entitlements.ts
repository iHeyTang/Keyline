// Account services shared by the desktop and web workbench.
type AiAllowance = { dailyTokens: number; packTokens?: never } | { packTokens: number; dailyTokens?: never };
type CloudCapacity = { storageMB?: number; retentionDays?: number; hubItems?: number | null };

export interface PrepaidSummary {
  balanceTokens: number;
  balanceCny: number;
  paidTokens: number;
  paidCny: number;
  bonusTokens: number;
  bonusCny: number;
  expiringBonusTokens: number;
  nextBonusExpiresAt: number | null;
}

export interface FreeAllowanceSummary {
  enabled: boolean;
  limitTokens: number;
  usedTokens: number;
  remainingTokens: number;
  remainingPercent: number;
  resetPeriodDays: number;
  resetsAt: number | null;
}

export interface ComputeLedgerItem {
  id: string;
  kind: "topup" | "bonus" | "adjust";
  deltaTokens: number;
  deltaCny: number;
  amountFen: number | null;
  balanceAfterTokens: number;
  balanceAfterCny: number;
  expiresAt: number | null;
  createdAt: number;
}

export type ComputeUsageCategory = "chat" | "image" | "video" | "music" | "speech";

export interface ComputeUsageItem {
  id: string;
  state: string;
  category?: ComputeUsageCategory;
  publicModel?: string;
  mediaSource?: string;
  chargedTokens: number;
  costCny: number;
  walletTokens: number;
  walletCny: number;
  packTokens: number;
  freeTokens: number;
  createdAt: number;
  finishedAt: number | null;
}

export type ServicePlan = {
  id: string;
  name: string;
} & (
  | { kind: "ai"; limits: AiAllowance }
  | { kind: "cloud"; limits: CloudCapacity }
  | { kind: "bundle"; limits: AiAllowance & CloudCapacity }
  | { kind: "team"; limits: { seats: number; hubItems?: number; teamStorageMB?: number; teamRetentionDays?: number } }
);

export interface ServiceSummary {
  ok: true;
  account: { id: string; email: string };
  grants: Array<{
    id: string;
    plan: ServicePlan;
    subjectId: string;
    gift?: boolean;
    startsAt: number;
    expiresAt: number;
    status: "active" | "expired" | "revoked";
  }>;
  ai: {
    enabled: boolean;
    billingModel?: "prepaid_payg";
    remainingPercent: number;
    resetsAt: number | null;
    resetPeriodDays?: number;
    packRemainingPercent: number | null;
    prepaid?: PrepaidSummary;
    freeAllowance?: FreeAllowanceSummary;
    recentLedger?: ComputeLedgerItem[];
    recentUsage?: ComputeUsageItem[];
  };
  // Servers before personal sharing omit both counters. Never infer ownership from team limits.
  cloud: {
    enabled?: boolean;
    freeRemoteAccess?: boolean;
    storageMB?: number | null;
    usedBytes?: number;
    retentionDays?: number;
    hubItems?: number | null;
    usedHubItems?: number;
  };
}

const personalPlanKinds = ["ai", "cloud", "bundle"] as const satisfies readonly ServicePlan["kind"][];
type PersonalPlan = Extract<ServicePlan, { kind: typeof personalPlanKinds[number] }>;

function isPersonalPlan(plan: ServicePlan): plan is PersonalPlan {
  return personalPlanKinds.some(kind => kind === plan?.kind);
}

// Older cloud servers and running desktop daemons may return retired team grants.
export function personalGrants({ account, grants }: ServiceSummary) {
  type Grant = ServiceSummary["grants"][number];
  return grants.filter((grant): grant is Grant & { plan: PersonalPlan } =>
    grant.subjectId === account.id && isPersonalPlan(grant.plan));
}

export type ServiceResult =
  | { state: "ready"; summary: ServiceSummary; serverUrl: string }
  | { state: "signedOut" | "unsupported" | "upgrade" | "error" };

// Only the gateway's account-specific response may produce this failure.
export const AI_ACCOUNT_LIMIT = "本次请求的 Keyline AI 额度或算力余额不足，请充值算力、缩短上下文或切换引擎。";
export const AI_REQUEST_TOO_LARGE = "Keyline AI 额度或算力余额不足，请缩短本次请求、充值算力或切换引擎。";
export const AI_ACCOUNT_EMPTY = "Keyline AI 额度与算力余额已用完，请充值算力或手动更换引擎。";

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function sanitizePrepaid(raw: unknown): PrepaidSummary | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (
    !finiteNumber(r.balanceTokens) || !finiteNumber(r.balanceCny)
    || !finiteNumber(r.paidTokens) || !finiteNumber(r.paidCny)
    || !finiteNumber(r.bonusTokens) || !finiteNumber(r.bonusCny)
    || !finiteNumber(r.expiringBonusTokens)
  ) {
    return undefined;
  }
  const nextBonusExpiresAt = finiteNumber(r.nextBonusExpiresAt) ? r.nextBonusExpiresAt : null;
  return {
    balanceTokens: Math.max(0, r.balanceTokens),
    balanceCny: Math.max(0, r.balanceCny),
    paidTokens: Math.max(0, r.paidTokens),
    paidCny: Math.max(0, r.paidCny),
    bonusTokens: Math.max(0, r.bonusTokens),
    bonusCny: Math.max(0, r.bonusCny),
    expiringBonusTokens: Math.max(0, r.expiringBonusTokens),
    nextBonusExpiresAt,
  };
}

function sanitizeFreeAllowance(raw: unknown): FreeAllowanceSummary | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.enabled !== "boolean"
    || !finiteNumber(r.limitTokens) || !finiteNumber(r.usedTokens)
    || !finiteNumber(r.remainingTokens) || !finiteNumber(r.remainingPercent)
    || !finiteNumber(r.resetPeriodDays)
  ) {
    return undefined;
  }
  return {
    enabled: r.enabled,
    limitTokens: Math.max(0, r.limitTokens),
    usedTokens: Math.max(0, r.usedTokens),
    remainingTokens: Math.max(0, r.remainingTokens),
    remainingPercent: Math.max(0, Math.min(100, r.remainingPercent)),
    resetPeriodDays: r.resetPeriodDays,
    resetsAt: finiteNumber(r.resetsAt) ? r.resetsAt : null,
  };
}

function sanitizeLedger(raw: unknown): ComputeLedgerItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: ComputeLedgerItem[] = [];
  for (const entry of raw.slice(0, 20)) {
    if (!entry || typeof entry !== "object") continue;
    const r = entry as Record<string, unknown>;
    if (
      typeof r.id !== "string" || !r.id
      || (r.kind !== "topup" && r.kind !== "bonus" && r.kind !== "adjust")
      || !finiteNumber(r.deltaTokens) || !finiteNumber(r.deltaCny)
      || !finiteNumber(r.balanceAfterTokens) || !finiteNumber(r.balanceAfterCny)
      || !finiteNumber(r.createdAt)
    ) {
      continue;
    }
    items.push({
      id: r.id,
      kind: r.kind,
      deltaTokens: r.deltaTokens,
      deltaCny: r.deltaCny,
      amountFen: finiteNumber(r.amountFen) ? r.amountFen : null,
      balanceAfterTokens: r.balanceAfterTokens,
      balanceAfterCny: r.balanceAfterCny,
      expiresAt: finiteNumber(r.expiresAt) ? r.expiresAt : null,
      createdAt: r.createdAt,
    });
  }
  return items;
}

const VALID_USAGE_CATEGORIES = new Set<ComputeUsageCategory>(["chat", "image", "video", "music", "speech"]);
const SAFE_PUBLIC_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SAFE_MEDIA_SOURCE_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

function sanitizeUsage(raw: unknown): ComputeUsageItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: ComputeUsageItem[] = [];
  for (const entry of raw.slice(0, 20)) {
    if (!entry || typeof entry !== "object") continue;
    const r = entry as Record<string, unknown>;
    if (
      typeof r.id !== "string" || !r.id
      || typeof r.state !== "string"
      || !finiteNumber(r.chargedTokens) || !finiteNumber(r.costCny)
      || !finiteNumber(r.walletTokens) || !finiteNumber(r.walletCny)
      || !finiteNumber(r.packTokens) || !finiteNumber(r.freeTokens)
      || !finiteNumber(r.createdAt)
    ) {
      continue;
    }
    // Intentionally omit internal upstream chat model IDs; only pass through safe public media provenance.
    const category = typeof r.category === "string" && VALID_USAGE_CATEGORIES.has(r.category as ComputeUsageCategory)
      ? r.category as ComputeUsageCategory
      : undefined;
    const publicModel = typeof r.publicModel === "string" && SAFE_PUBLIC_MODEL_RE.test(r.publicModel)
      ? r.publicModel
      : undefined;
    const mediaSource = typeof r.mediaSource === "string" && SAFE_MEDIA_SOURCE_RE.test(r.mediaSource)
      ? r.mediaSource
      : undefined;
    items.push({
      id: r.id,
      state: r.state,
      ...(category ? { category } : {}),
      ...(publicModel ? { publicModel } : {}),
      ...(mediaSource ? { mediaSource } : {}),
      chargedTokens: r.chargedTokens,
      costCny: r.costCny,
      walletTokens: r.walletTokens,
      walletCny: r.walletCny,
      packTokens: r.packTokens,
      freeTokens: r.freeTokens,
      createdAt: r.createdAt,
      finishedAt: finiteNumber(r.finishedAt) ? r.finishedAt : null,
    });
  }
  return items;
}

export async function readEntitlements(
  identity: () => { userId?: string; serverUrl: string },
  supported: boolean,
  request: (path: string) => Promise<ServiceSummary>,
): Promise<ServiceResult> {
  const { userId, serverUrl } = identity();
  if (!userId) return { state: "signedOut" };
  if (!supported) return { state: "unsupported" };
  try {
    const summary = await request("/v1/entitlements?bundles=1&view=usage");
    const current = identity();
    if (!current.userId) return { state: "signedOut" };
    if (current.userId !== userId || current.serverUrl !== serverUrl || summary?.account?.id !== userId ||
        summary.ok !== true || !Array.isArray(summary.grants) || !summary.ai || !summary.cloud) {
      return { state: "error" };
    }
    const { account, ai, cloud } = summary;
    const grants = personalGrants(summary).map(({ id, plan, subjectId, gift, startsAt, expiresAt, status }) => ({
      id, subjectId, gift, startsAt, expiresAt, status,
      plan: { id: plan.id, name: plan.name, kind: plan.kind, limits: plan.limits } as ServicePlan,
    }));
    const prepaid = sanitizePrepaid(ai.prepaid);
    const freeAllowance = sanitizeFreeAllowance(ai.freeAllowance);
    const recentLedger = sanitizeLedger(ai.recentLedger);
    const recentUsage = sanitizeUsage(ai.recentUsage);
    // Older servers can ignore view=usage and return offers, prices and administration metadata.
    return {
      state: "ready",
      serverUrl,
      summary: {
        ok: true,
        account: { id: account.id, email: account.email },
        grants,
        ai: {
          enabled: ai.enabled,
          ...(ai.billingModel === "prepaid_payg" ? { billingModel: "prepaid_payg" as const } : {}),
          remainingPercent: ai.remainingPercent,
          resetsAt: ai.resetsAt,
          resetPeriodDays: ai.resetPeriodDays,
          packRemainingPercent: ai.packRemainingPercent,
          ...(prepaid ? { prepaid } : {}),
          ...(freeAllowance ? { freeAllowance } : {}),
          ...(recentLedger ? { recentLedger } : {}),
          ...(recentUsage ? { recentUsage } : {}),
        },
        cloud: {
          enabled: cloud.enabled,
          ...(cloud.freeRemoteAccess === true ? { freeRemoteAccess: true } : {}),
          ...(cloud.storageMB !== undefined ? { storageMB: cloud.storageMB } : {}),
          ...(cloud.usedBytes !== undefined ? { usedBytes: cloud.usedBytes } : {}),
          ...(cloud.retentionDays !== undefined ? { retentionDays: cloud.retentionDays } : {}),
          hubItems: cloud.hubItems,
          usedHubItems: cloud.usedHubItems,
        },
      },
    };
  } catch (error) {
    const failure = error as { statusCode?: number; status?: number };
    const status = failure?.statusCode ?? failure?.status;
    if (status === 401 || !identity().userId) return { state: "signedOut" };
    if (status === 404) return { state: "unsupported" };
    if (status === 426) return { state: "upgrade" };
    return { state: "error" };
  }
}
