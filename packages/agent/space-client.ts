import { buildCloudClientHeaders, type KeylineCloudService } from "./keyline-cloud.ts";
import type { CloudSpaceRole } from "./protocol.ts";

export interface CloudSpaceSummary {
  id: string;
  slug: string;
  name: string;
  mission: string;
  icon: string;
  color: string;
  ownerUserId: string;
  myRole: CloudSpaceRole;
  memberCount: number;
  templateCount: number;
  createdAt: number;
  updatedAt: number;
  joinedAt?: number;
}

export interface CloudSpaceMember {
  userId: string;
  email: string;
  displayName: string;
  role: CloudSpaceRole;
  joinedAt: number;
  isMe?: boolean;
}

export interface CloudSpaceDetail extends CloudSpaceSummary {
  members: CloudSpaceMember[];
}

export interface CloudSpaceInvite {
  id: string;
  spaceId: string;
  code: string;
  role: "admin" | "member";
  createdByUserId: string;
  createdByName: string;
  maxUses: number | null;
  usedCount: number;
  expiresAt: number | null;
  revokedAt: number | null;
  active: boolean;
  inviteUrl: string;
  deepLink: string;
  createdAt: number;
}

export interface CloudSpaceInvitePreview {
  valid: boolean;
  reason?: "not_found" | "revoked" | "expired" | "exhausted";
  code: string;
  role?: "admin" | "member";
  expiresAt?: number | null;
  inviterName?: string;
  space?: {
    id: string;
    slug: string;
    name: string;
    mission: string;
    icon: string;
    color: string;
    memberCount: number;
  };
}

export function normalizeInviteCodeInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const deep = trimmed.match(/^keyline:\/\/join-space\/([a-zA-Z0-9_-]+)/i);
  if (deep?.[1]) return deep[1].toLowerCase();
  const url = trimmed.match(/\/join\/([a-zA-Z0-9_-]+)/i);
  if (url?.[1]) return url[1].toLowerCase();
  return trimmed.replace(/^#/, "").toLowerCase();
}

export class SpaceCloudClient {
  private readonly cloud: KeylineCloudService;
  private readonly fetchImpl: typeof fetch;

  constructor(cloud: KeylineCloudService, fetchImpl?: typeof fetch) {
    this.cloud = cloud;
    this.fetchImpl = fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  getServerUrl(): string {
    return this.cloud.getServerUrl().replace(/\/+$/, "");
  }

  private async authedSpaceJson<T>(
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    this.cloud.assertCapability?.("spaces.v1", "协作空间");
    try {
      return await this.cloud.authenticatedJson<T>(path, init);
    } catch (err) {
      const status = (err as { statusCode?: number } | null)?.statusCode;
      if (status === 404 && !this.cloud.getServerCompatibility?.()?.capabilities) {
        throw new Error("当前连接的云端服务版本暂不支持「协作空间」，请升级云端服务后重试。");
      }
      throw err;
    }
  }

  async listMySpaces(): Promise<CloudSpaceSummary[]> {
    const res = await this.authedSpaceJson<{ ok: boolean; spaces: CloudSpaceSummary[] }>("/v1/spaces");
    return res.spaces ?? [];
  }

  async createSpace(input: {
    name: string;
    slug?: string;
    mission?: string;
    icon?: string;
    color?: string;
  }): Promise<CloudSpaceSummary> {
    const res = await this.authedSpaceJson<{ ok: boolean; space: CloudSpaceSummary }>("/v1/spaces", {
      method: "POST",
      body: input,
    });
    return res.space;
  }

  async getSpaceDetail(spaceId: string): Promise<CloudSpaceDetail> {
    const res = await this.authedSpaceJson<{ ok: boolean; space: CloudSpaceDetail }>(
      `/v1/spaces/${encodeURIComponent(spaceId.trim())}`,
    );
    return res.space;
  }

  async updateSpace(
    spaceId: string,
    patch: { name?: string; mission?: string; icon?: string; color?: string },
  ): Promise<CloudSpaceSummary> {
    const res = await this.authedSpaceJson<{ ok: boolean; space: CloudSpaceSummary }>(
      `/v1/spaces/${encodeURIComponent(spaceId.trim())}`,
      { method: "PATCH", body: patch },
    );
    return res.space;
  }

  async deleteSpace(spaceId: string): Promise<{ deleted: boolean }> {
    const res = await this.authedSpaceJson<{ ok: boolean; deleted: boolean }>(
      `/v1/spaces/${encodeURIComponent(spaceId.trim())}`,
      { method: "DELETE" },
    );
    return { deleted: Boolean(res.deleted) };
  }

  async listMembers(spaceId: string): Promise<CloudSpaceMember[]> {
    const res = await this.authedSpaceJson<{ ok: boolean; members: CloudSpaceMember[] }>(
      `/v1/spaces/${encodeURIComponent(spaceId.trim())}/members`,
    );
    return res.members ?? [];
  }

  async updateMemberRole(
    spaceId: string,
    userId: string,
    role: CloudSpaceRole,
  ): Promise<CloudSpaceMember[]> {
    const res = await this.authedSpaceJson<{ ok: boolean; members: CloudSpaceMember[] }>(
      `/v1/spaces/${encodeURIComponent(spaceId.trim())}/members/${encodeURIComponent(userId.trim())}`,
      { method: "PATCH", body: { role } },
    );
    return res.members ?? [];
  }

  async removeMember(spaceId: string, userId: string): Promise<{ removed: boolean }> {
    const res = await this.authedSpaceJson<{ ok: boolean; removed: boolean }>(
      `/v1/spaces/${encodeURIComponent(spaceId.trim())}/members/${encodeURIComponent(userId.trim())}`,
      { method: "DELETE" },
    );
    return { removed: Boolean(res.removed) };
  }

  async leaveSpace(spaceId: string): Promise<{ left: boolean; spaceDeleted: boolean }> {
    const res = await this.authedSpaceJson<{ ok: boolean; left: boolean; spaceDeleted: boolean }>(
      `/v1/spaces/${encodeURIComponent(spaceId.trim())}/leave`,
      { method: "POST" },
    );
    return { left: Boolean(res.left), spaceDeleted: Boolean(res.spaceDeleted) };
  }

  async listInvites(spaceId: string): Promise<CloudSpaceInvite[]> {
    const res = await this.authedSpaceJson<{ ok: boolean; invites: CloudSpaceInvite[] }>(
      `/v1/spaces/${encodeURIComponent(spaceId.trim())}/invites`,
    );
    return res.invites ?? [];
  }

  async createInvite(
    spaceId: string,
    opts?: { role?: "admin" | "member"; maxUses?: number | null; expiresInHours?: number | null },
  ): Promise<CloudSpaceInvite> {
    const res = await this.authedSpaceJson<{ ok: boolean; invite: CloudSpaceInvite }>(
      `/v1/spaces/${encodeURIComponent(spaceId.trim())}/invites`,
      { method: "POST", body: opts ?? {} },
    );
    return res.invite;
  }

  async revokeInvite(spaceId: string, inviteId: string): Promise<{ revoked: boolean }> {
    const res = await this.authedSpaceJson<{ ok: boolean; revoked: boolean }>(
      `/v1/spaces/${encodeURIComponent(spaceId.trim())}/invites/${encodeURIComponent(inviteId.trim())}`,
      { method: "DELETE" },
    );
    return { revoked: Boolean(res.revoked) };
  }

  async previewInvite(rawCode: string): Promise<CloudSpaceInvitePreview> {
    this.cloud.assertCapability?.("spaces.v1", "协作空间");
    const code = normalizeInviteCodeInput(rawCode);
    if (!code) {
      return { valid: false, reason: "not_found", code: "" };
    }
    const url = `${this.getServerUrl()}/v1/spaces/invites/${encodeURIComponent(code)}/preview`;
    const res = await this.fetchImpl(url, {
      method: "GET",
      headers: this.cloud.getClientHeaders ? this.cloud.getClientHeaders() : buildCloudClientHeaders(),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    const json = text ? (JSON.parse(text) as { ok?: boolean; invite?: CloudSpaceInvitePreview; message?: string }) : {};
    if (!res.ok || !json.invite) {
      if (res.status === 404 && !this.cloud.getServerCompatibility?.()?.capabilities) {
        throw new Error("当前连接的云端服务版本暂不支持「协作空间」，请升级云端服务后重试。");
      }
      throw new Error(json.message || `邀请预检失败（HTTP ${res.status}）`);
    }
    return json.invite;
  }

  async acceptInvite(rawCode: string): Promise<{ space: CloudSpaceSummary; alreadyMember: boolean }> {
    const code = normalizeInviteCodeInput(rawCode);
    if (!code) {
      throw new Error("请输入有效的空间邀请码或邀请链接。");
    }
    const res = await this.authedSpaceJson<{
      ok: boolean;
      space: CloudSpaceSummary;
      alreadyMember: boolean;
    }>(`/v1/spaces/invites/${encodeURIComponent(code)}/accept`, { method: "POST" });
    return {
      space: res.space,
      alreadyMember: Boolean(res.alreadyMember),
    };
  }
}
