// Account services shared by the desktop and web workbench.
type AiAllowance = { dailyTokens: number; packTokens?: never } | { packTokens: number; dailyTokens?: never };
type CloudCapacity = { storageMB: number; retentionDays: number; hubItems?: number | null };

export type ServicePlan = {
  id: string;
  placement?: "ai-upgrade";
  version: number;
  name: string;
  description: string;
  priceFen: number;
  durationDays: number;
  active: boolean;
} & (
  | { kind: "ai"; limits: AiAllowance }
  | { kind: "cloud"; limits: CloudCapacity }
  | { kind: "bundle"; limits: AiAllowance & CloudCapacity }
  | { kind: "team"; limits: { seats: number; hubItems?: number; teamStorageMB?: number; teamRetentionDays?: number } }
);

export type ServiceKind = ServicePlan["kind"];

export interface ServiceSummary {
  ok: true;
  account: { id: string; email: string };
  isAdmin: boolean;
  plans: ServicePlan[];
  grants: Array<{
    id: string;
    plan: ServicePlan;
    subjectId: string;
    subjectName: string;
    gift?: boolean;
    startsAt: number;
    expiresAt: number;
    status: "active" | "expired" | "revoked";
  }>;
  ai: {
    enabled: boolean; remainingPercent: number; resetsAt: number | null; resetPeriodDays?: number;
    packRemainingPercent: number | null; upgradeAvailable?: boolean; requestBlockedUntil?: number;
  };
  // Servers before personal sharing omit both counters. Never infer ownership from team limits.
  cloud: {
    enabled?: boolean;
    storageMB: number | null;
    usedBytes: number;
    retentionDays: number;
    hubItems?: number | null;
    usedHubItems?: number;
    trialDaysAvailable?: number;
  };
  // Older cloud versions also send membership and team usage alongside the account.
  teams?: Array<{
    id: string;
    name: string;
    role: string;
    seats: number | null;
    usedSeats: number;
    // Legacy response fields. These no longer contribute to personal usage.
    hubItems?: number | null;
    usedHubItems?: number;
    teamStorageMB?: number;
    teamRetentionDays?: number;
    teamUsedBytes?: number;
  }>;
}

export const personalPlanKinds = ["ai", "cloud", "bundle"] as const satisfies readonly ServiceKind[];
type PersonalPlan = Extract<ServicePlan, { kind: typeof personalPlanKinds[number] }>;

function isPersonalPlan(plan: ServicePlan): plan is PersonalPlan {
  return personalPlanKinds.some(kind => kind === plan?.kind);
}

// Both an older cloud and a still-running desktop daemon can return retired team plans.
export function personalOffers({ account, plans, grants }: ServiceSummary) {
  type Grant = ServiceSummary["grants"][number];
  return {
    plans: plans.filter(isPersonalPlan),
    grants: grants.filter((grant): grant is Grant & { plan: PersonalPlan } =>
      grant.subjectId === account.id && isPersonalPlan(grant.plan)),
  };
}

export type ServiceResult =
  | { state: "ready"; summary: ServiceSummary; serverUrl: string }
  | { state: "signedOut" | "unsupported" | "upgrade" | "error" };

export async function claimCloudTrial(request: (path: string) => Promise<{ ok: true }>) {
  try {
    return await request("/v1/entitlements/cloud-trial/claim");
  } catch (error) {
    if ((error as { code?: string })?.code === "CLOUD_TRIAL_UNAVAILABLE") return { ok: false };
    throw error;
  }
}

// Only the gateway's account-specific response may produce this failure.
export const AI_ACCOUNT_LIMIT = "本次请求的 Keyline AI 额度不足，请缩短上下文或等待额度重置。";
export const AI_REQUEST_TOO_LARGE = "Keyline AI 额度不足，请缩短本次请求或切换引擎。";
export const AI_ACCOUNT_EMPTY = "Keyline AI 额度已用完，请稍后重试或手动更换引擎。";

export function isAiUpgrade(plan: ServicePlan) {
  // Older deployments didn't distinguish regular and upgrade-only offers.
  return plan.kind === "ai" && (plan.placement === "ai-upgrade" ||
    (plan.name === "AI 进阶" && plan.durationDays === 30 && (plan.limits.dailyTokens ?? 0) > 0 && plan.limits.packTokens == null));
}

export function aiUpgradeOffer(result: ServiceResult, now = Date.now()) {
  if (result.state !== "ready") return;
  const { account, ai, plans, grants } = result.summary;
  if (!ai.enabled || ai.upgradeAvailable === false || (ai.resetsAt != null && ai.resetsAt <= now)) return;
  const empty = ai.remainingPercent === 0 && (ai.packRemainingPercent ?? 0) <= 0;
  if (!empty && !(ai.upgradeAvailable === true && (ai.requestBlockedUntil ?? 0) > now)) return;
  const plan = plans.find(p => p.active && isAiUpgrade(p));
  if (!plan || plan.kind !== "ai") return;
  // The server compares the live weekly allowance including upgraded legacy grants.
  // With old responses, suppress offers if the account already has this benefit.
  if (ai.upgradeAvailable === undefined && grants.some(g =>
    g.subjectId === account.id && g.status === "active" && g.startsAt <= now && g.expiresAt > now &&
    (g.plan.kind === "ai" || g.plan.kind === "bundle") &&
    (g.plan.id === plan.id || (g.plan.limits.dailyTokens ?? 0) >= (plan.limits.dailyTokens ?? 0)))) return;
  return plan;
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
    // Older clients need a single-service projection of personal bundles.
    const summary = await request("/v1/entitlements?bundles=1");
    const current = identity();
    if (!current.userId) return { state: "signedOut" };
    if (current.userId !== userId || current.serverUrl !== serverUrl || summary?.account?.id !== userId ||
        summary.ok !== true || !Array.isArray(summary.plans) || !Array.isArray(summary.grants) ||
        (summary.teams !== undefined && !Array.isArray(summary.teams)) || !summary.ai || !summary.cloud) {
      return { state: "error" };
    }
    // Older servers may include administrator metadata. The user session only exposes personal benefits.
    const { account, ai, cloud, teams = [] } = summary;
    return { state: "ready", summary: { ok: true, account, ai, cloud, ...personalOffers(summary), teams, isAdmin: false }, serverUrl };
  } catch (error) {
    const failure = error as { statusCode?: number; status?: number };
    const status = failure?.statusCode ?? failure?.status;
    if (status === 401 || !identity().userId) return { state: "signedOut" };
    if (status === 404) return { state: "unsupported" };
    if (status === 426) return { state: "upgrade" };
    return { state: "error" };
  }
}
