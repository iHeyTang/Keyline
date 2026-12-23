// Account services shared by the desktop and web workbench.
type AiAllowance = { dailyTokens: number; packTokens?: never } | { packTokens: number; dailyTokens?: never };
type CloudCapacity = { storageMB?: number; retentionDays?: number; hubItems?: number | null };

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
    enabled: boolean; remainingPercent: number; resetsAt: number | null; resetPeriodDays?: number;
    packRemainingPercent: number | null;
  };
  // Servers before personal sharing omit both counters. Never infer ownership from team limits.
  cloud: {
    enabled?: boolean;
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
export const AI_ACCOUNT_LIMIT = "本次请求的 Keyline AI 额度不足，请缩短上下文或等待额度重置。";
export const AI_REQUEST_TOO_LARGE = "Keyline AI 额度不足，请缩短本次请求或切换引擎。";
export const AI_ACCOUNT_EMPTY = "Keyline AI 额度已用完，请稍后重试或手动更换引擎。";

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
    // Older servers can ignore view=usage and return offers, prices and administration metadata.
    return {
      state: "ready",
      serverUrl,
      summary: {
        ok: true,
        account: { id: account.id, email: account.email },
        grants,
        ai: {
          enabled: ai.enabled, remainingPercent: ai.remainingPercent, resetsAt: ai.resetsAt,
          resetPeriodDays: ai.resetPeriodDays, packRemainingPercent: ai.packRemainingPercent,
        },
        cloud: {
          enabled: cloud.enabled,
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
