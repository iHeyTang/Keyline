// Read-only account summary shared by the desktop and web workbench.
export type ServiceKind = "ai" | "cloud" | "team";

export interface ServicePlan {
  id: string;
  version: number;
  kind: ServiceKind;
  name: string;
  description: string;
  priceFen: number;
  durationDays: number;
  limits: {
    dailyTokens?: number;
    packTokens?: number;
    storageMB?: number;
    retentionDays?: number;
    seats?: number;
    hubItems?: number;
  };
  active: boolean;
}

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
  ai: { enabled: boolean; remainingPercent: number; resetsAt: number; packRemainingPercent: number | null };
  cloud: { storageMB: number | null; usedBytes: number; retentionDays: number };
  teams: Array<{
    id: string;
    name: string;
    role: string;
    seats: number | null;
    usedSeats: number;
    hubItems: number | null;
    usedHubItems: number;
  }>;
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
    const summary = await request("/v1/entitlements");
    const current = identity();
    if (!current.userId) return { state: "signedOut" };
    if (current.userId !== userId || current.serverUrl !== serverUrl || summary?.account?.id !== userId ||
        summary.ok !== true || !Array.isArray(summary.plans) || !Array.isArray(summary.grants) ||
        !Array.isArray(summary.teams) || !summary.ai || !summary.cloud) {
      return { state: "error" };
    }
    // Older servers may include administrator metadata. The user session only exposes personal benefits.
    const { account, ai, cloud, teams, grants, plans } = summary;
    return { state: "ready", summary: { ok: true, account, ai, cloud, teams, grants, plans, isAdmin: false }, serverUrl };
  } catch (error) {
    const failure = error as { statusCode?: number; status?: number };
    const status = failure?.statusCode ?? failure?.status;
    if (status === 401 || !identity().userId) return { state: "signedOut" };
    if (status === 404) return { state: "unsupported" };
    if (status === 426) return { state: "upgrade" };
    return { state: "error" };
  }
}
