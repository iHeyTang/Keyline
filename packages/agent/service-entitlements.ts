// Read-only account summary shared by the desktop and web workbench.
type AiAllowance = { dailyTokens: number; packTokens?: never } | { packTokens: number; dailyTokens?: never };
type CloudCapacity = { storageMB: number; retentionDays: number; hubItems?: number | null };

export type ServicePlan = {
  id: string;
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
    startsAt: number;
    expiresAt: number;
    status: "active" | "expired" | "revoked";
  }>;
  ai: { enabled: boolean; remainingPercent: number; resetsAt: number | null; resetPeriodDays?: number; packRemainingPercent: number | null };
  // Servers before personal sharing omit both counters. Never infer ownership from team limits.
  cloud: { enabled?: boolean; storageMB: number | null; usedBytes: number; retentionDays: number; hubItems?: number | null; usedHubItems?: number };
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
