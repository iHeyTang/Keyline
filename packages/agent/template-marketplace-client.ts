import type { KeylineCloudService } from "./keyline-cloud.ts";
import type {
  KpackCategory,
  KpackCounts,
  KpackManifestV1,
  KpackSecuritySummary,
  KpackTemplateKind,
} from "./template-pack.ts";

export type MarketplaceSortMode = "popular" | "latest" | "remixed" | "featured";
export type MarketplaceVisibilityMode = "public" | "unlisted";

export interface MarketplaceCatalogItem {
  id: string;
  slug: string;
  source: "cloud";
  kind: KpackTemplateKind;
  title: string;
  summary: string;
  description?: string;
  category: KpackCategory;
  tags: string[];
  icon: string;
  version: string;
  authorName: string;
  visibility: MarketplaceVisibilityMode;
  moderationStatus: "approved" | "pending" | "rejected" | "removed";
  moderationNote?: string;
  featured: boolean;
  official: boolean;
  remixedFrom?: {
    slug: string;
    title: string;
    authorName?: string;
  };
  counts: KpackCounts;
  security: KpackSecuritySummary;
  packSha256: string;
  packSizeBytes: number;
  installCount: number;
  remixCount: number;
  starCount: number;
  starredByMe?: boolean;
  isMine?: boolean;
  shareUrl?: string;
  deepLink: string;
  downloadUrl?: string;
  createdAt: number;
  updatedAt: number;
}

export interface MarketplaceTemplateDetail extends MarketplaceCatalogItem {
  manifest?: KpackManifestV1;
  recentRemixes: Array<{
    slug: string;
    title: string;
    authorName: string;
    kind: KpackTemplateKind;
    installCount: number;
    createdAt: number;
  }>;
}

export interface MarketplaceCatalogListResult {
  items: MarketplaceCatalogItem[];
  total: number;
  cloudReachable: boolean;
  cloudError?: string;
  serverUrl: string;
}

export class TemplateMarketplaceClient {
  private readonly cloud: KeylineCloudService;
  private readonly fetchImpl: typeof fetch;

  constructor(
    cloud: KeylineCloudService,
    fetchImpl?: typeof fetch,
  ) {
    this.cloud = cloud;
    this.fetchImpl = fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  private getBaseUrl(): string {
    return this.cloud.getServerUrl().replace(/\/+$/, "");
  }

  private async optionalAuthHeaders(): Promise<Record<string, string>> {
    if (!this.cloud.isSignedIn()) return {};
    try {
      const token = await this.cloud.getValidAccessToken();
      return { authorization: `Bearer ${token}` };
    } catch {
      return {};
    }
  }

  private async fetchJson<T>(
    path: string,
    opts: { method?: string; auth?: "none" | "optional" | "required"; body?: unknown; timeoutMs?: number } = {},
  ): Promise<T> {
    const authMode = opts.auth ?? "optional";
    if (authMode === "required") {
      return this.cloud.authenticatedJson<T>(path, {
        method: opts.method ?? "GET",
        ...(opts.body !== undefined ? { body: opts.body } : {}),
      });
    }
    const headers: Record<string, string> = {
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(authMode === "optional" ? await this.optionalAuthHeaders() : {}),
    };
    const url = `${this.getBaseUrl()}${path.startsWith("/") ? path : `/${path}`}`;
    const res = await this.fetchImpl(url, {
      method: opts.method ?? "GET",
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 12_000),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      json = { message: text || `HTTP ${res.status}` };
    }
    if (!res.ok) {
      throw new Error(typeof json.message === "string" && json.message ? json.message : `请求失败（HTTP ${res.status}）`);
    }
    return json as T;
  }

  async listCatalog(params: {
    q?: string;
    kind?: string;
    category?: string;
    tag?: string;
    featuredOnly?: boolean;
    officialOnly?: boolean;
    sort?: MarketplaceSortMode;
    limit?: number;
  } = {}): Promise<MarketplaceCatalogListResult> {
    const serverUrl = this.getBaseUrl();
    const qs = new URLSearchParams();
    if (params.q?.trim()) qs.set("q", params.q.trim());
    if (params.kind && params.kind !== "all") qs.set("kind", params.kind);
    if (params.category && params.category !== "all") qs.set("category", params.category);
    if (params.tag?.trim()) qs.set("tag", params.tag.trim());
    if (params.featuredOnly || params.officialOnly) qs.set("featured", "1");
    if (params.sort) qs.set("sort", params.sort);
    qs.set("limit", String(params.limit ?? 50));

    let cloudItems: MarketplaceCatalogItem[] = [];
    let cloudReachable = true;
    let cloudError: string | undefined;

    try {
      const res = await this.fetchJson<{ ok: boolean; items: Array<Omit<MarketplaceCatalogItem, "source">> }>(
        `/v1/marketplace/templates?${qs.toString()}`,
        { auth: "optional", timeoutMs: 8_000 },
      );
      cloudItems = (res.items ?? []).map((item) => ({ ...item, source: "cloud" as const }));
    } catch (err) {
      cloudReachable = false;
      cloudError = err instanceof Error ? err.message : "暂无法连接云端模板广场，请稍后重试。";
    }

    const items = params.officialOnly
      ? cloudItems.filter((i) => i.official || i.featured)
      : cloudItems;

    return {
      items,
      total: items.length,
      cloudReachable,
      ...(cloudError ? { cloudError } : {}),
      serverUrl,
    };
  }

  async getTemplateDetail(slug: string): Promise<MarketplaceTemplateDetail | null> {
    const clean = slug.trim().toLowerCase();
    try {
      const res = await this.fetchJson<{ ok: boolean; template: Omit<MarketplaceTemplateDetail, "source"> }>(
        `/v1/marketplace/templates/${encodeURIComponent(clean)}`,
        { auth: "optional", timeoutMs: 10_000 },
      );
      if (res.template) {
        return { ...res.template, source: "cloud" };
      }
    } catch {
      return null;
    }
    return null;
  }

  async downloadTemplateArchive(slug: string, opts?: { trackInstall?: boolean }): Promise<{
    source: "cloud";
    archiveBuf: Buffer;
    detail?: MarketplaceTemplateDetail;
  }> {
    const clean = slug.trim().toLowerCase();
    const qs = opts?.trackInstall === false ? "?track=0" : "";
    try {
      const headers = await this.optionalAuthHeaders();
      const url = `${this.getBaseUrl()}/v1/marketplace/templates/${encodeURIComponent(clean)}/download${qs}`;
      const res = await this.fetchImpl(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) {
        const arrBuf = await res.arrayBuffer();
        const detail = await this.getTemplateDetail(clean).catch(() => null);
        return {
          source: "cloud",
          archiveBuf: Buffer.from(arrBuf),
          ...(detail ? { detail } : {}),
        };
      }
    } catch {
      // fall through to not found error
    }

    throw new Error(`未找到模板「${slug}」，请检查分享链接或网络连接。`);
  }

  async recordCloudInstall(slug: string): Promise<void> {
    try {
      await this.fetchJson(`/v1/marketplace/templates/${encodeURIComponent(slug.trim().toLowerCase())}/install`, {
        method: "POST",
        auth: "optional",
        timeoutMs: 6_000,
      });
    } catch {
      // telemetry is best-effort
    }
  }

  async listMine(): Promise<MarketplaceCatalogItem[]> {
    const res = await this.fetchJson<{ ok: boolean; items: Array<Omit<MarketplaceCatalogItem, "source">> }>(
      "/v1/marketplace/mine",
      { auth: "required" },
    );
    return (res.items ?? []).map((item) => ({ ...item, source: "cloud" as const, isMine: true }));
  }

  async publishTemplate(payload: {
    slug?: string;
    kind: KpackTemplateKind;
    title: string;
    summary: string;
    description?: string;
    category: KpackCategory;
    tags: string[];
    icon?: string;
    version: string;
    appVersion: string;
    visibility: MarketplaceVisibilityMode;
    remixedFromSlug?: string;
    remixedFromTitle?: string;
    remixedFromAuthor?: string;
    counts: KpackCounts;
    security: KpackSecuritySummary;
    manifest: KpackManifestV1;
    archiveBase64: string;
  }): Promise<{ template: MarketplaceTemplateDetail; updatedExisting: boolean }> {
    const res = await this.fetchJson<{
      ok: boolean;
      template: Omit<MarketplaceTemplateDetail, "source">;
      updatedExisting: boolean;
    }>("/v1/marketplace/templates", {
      method: "POST",
      auth: "required",
      body: payload,
    });
    return {
      template: { ...res.template, source: "cloud", isMine: true },
      updatedExisting: Boolean(res.updatedExisting),
    };
  }

  async updateTemplate(
    slug: string,
    patch: {
      title?: string;
      summary?: string;
      description?: string;
      category?: KpackCategory;
      tags?: string[];
      icon?: string;
      visibility?: MarketplaceVisibilityMode;
    },
  ): Promise<MarketplaceTemplateDetail> {
    const res = await this.fetchJson<{ ok: boolean; template: Omit<MarketplaceTemplateDetail, "source"> }>(
      `/v1/marketplace/templates/${encodeURIComponent(slug.trim().toLowerCase())}`,
      {
        method: "PATCH",
        auth: "required",
        body: patch,
      },
    );
    return { ...res.template, source: "cloud", isMine: true };
  }

  async deleteTemplate(slug: string): Promise<{ deleted: boolean }> {
    const res = await this.fetchJson<{ ok: boolean; deleted: boolean }>(
      `/v1/marketplace/templates/${encodeURIComponent(slug.trim().toLowerCase())}`,
      {
        method: "DELETE",
        auth: "required",
      },
    );
    return { deleted: Boolean(res.deleted) };
  }

  async toggleStar(slug: string): Promise<{ starred: boolean; starCount: number }> {
    const res = await this.fetchJson<{ ok: boolean; starred: boolean; starCount: number }>(
      `/v1/marketplace/templates/${encodeURIComponent(slug.trim().toLowerCase())}/star`,
      {
        method: "POST",
        auth: "required",
      },
    );
    return { starred: Boolean(res.starred), starCount: Number(res.starCount) || 0 };
  }

  async reportTemplate(slug: string, reason: string, detail?: string): Promise<{ reportId: string }> {
    const res = await this.fetchJson<{ ok: boolean; reportId: string }>(
      `/v1/marketplace/templates/${encodeURIComponent(slug.trim().toLowerCase())}/report`,
      {
        method: "POST",
        auth: "required",
        body: { reason, ...(detail ? { detail } : {}) },
      },
    );
    return { reportId: res.reportId };
  }
}
