import type { KeylineCloudService } from "./keyline-cloud.ts";
import {
  getBuiltinMarketplaceTemplate,
  listBuiltinMarketplaceTemplates,
} from "./template-builtin-catalog.ts";
import type {
  KlpackCategory,
  KlpackCounts,
  KlpackManifestV1,
  KlpackSecuritySummary,
  KlpackTemplateKind,
} from "./template-pack.ts";

export type MarketplaceSortMode = "popular" | "latest" | "remixed" | "featured";
export type MarketplaceVisibilityMode = "public" | "unlisted";

export interface MarketplaceCatalogItem {
  id: string;
  slug: string;
  source: "cloud" | "builtin";
  kind: KlpackTemplateKind;
  title: string;
  summary: string;
  description?: string;
  category: KlpackCategory;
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
  counts: KlpackCounts;
  security: KlpackSecuritySummary;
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
  manifest?: KlpackManifestV1;
  recentRemixes: Array<{
    slug: string;
    title: string;
    authorName: string;
    kind: KlpackTemplateKind;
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

  private builtinToCatalogItem(b: ReturnType<typeof listBuiltinMarketplaceTemplates>[number]): MarketplaceCatalogItem {
    return {
      id: b.id,
      slug: b.slug,
      source: "builtin",
      kind: b.kind,
      title: b.title,
      summary: b.summary,
      description: b.description,
      category: b.category,
      tags: b.tags,
      icon: b.icon,
      version: b.version,
      authorName: b.authorName,
      visibility: "public",
      moderationStatus: "approved",
      featured: b.featured,
      official: true,
      counts: b.manifest.counts,
      security: b.manifest.securitySummary,
      packSha256: b.packSha256,
      packSizeBytes: b.packSizeBytes,
      installCount: 0,
      remixCount: 0,
      starCount: 0,
      deepLink: `keyline://template/${encodeURIComponent(b.slug)}`,
      createdAt: b.manifest.createdAt,
      updatedAt: b.manifest.createdAt,
    };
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
    if (params.featuredOnly) qs.set("featured", "1");
    if (params.sort) qs.set("sort", params.sort);
    qs.set("limit", String(params.limit ?? 50));

    let cloudItems: MarketplaceCatalogItem[] = [];
    let cloudReachable = true;
    let cloudError: string | undefined;

    if (!params.officialOnly) {
      try {
        const res = await this.fetchJson<{ ok: boolean; items: Array<Omit<MarketplaceCatalogItem, "source">> }>(
          `/v1/marketplace/templates?${qs.toString()}`,
          { auth: "optional", timeoutMs: 8_000 },
        );
        cloudItems = (res.items ?? []).map((item) => ({ ...item, source: "cloud" as const }));
      } catch (err) {
        cloudReachable = false;
        cloudError = err instanceof Error ? err.message : "暂无法连接云端模板广场，已展示官方内置模板。";
      }
    }

    // Merge official built-in templates (deduped by slug; cloud version wins if published with same slug)
    const cloudSlugs = new Set(cloudItems.map((i) => i.slug.toLowerCase()));
    const q = params.q?.trim().toLowerCase() || "";
    const tag = params.tag?.trim().toLowerCase() || "";

    const builtinItems = listBuiltinMarketplaceTemplates()
      .map((b) => this.builtinToCatalogItem(b))
      .filter((item) => {
        if (cloudSlugs.has(item.slug.toLowerCase())) return false;
        if (params.kind && params.kind !== "all" && item.kind !== params.kind) return false;
        if (params.category && params.category !== "all" && item.category !== params.category) return false;
        if (params.featuredOnly && !item.featured && !item.official) return false;
        if (tag && !item.tags.includes(tag)) return false;
        if (q) {
          const hay = [item.title, item.summary, item.description ?? "", item.slug, ...item.tags].join(" ").toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

    const merged = params.officialOnly
      ? [...cloudItems.filter((i) => i.official || i.featured), ...builtinItems]
      : [...cloudItems, ...builtinItems];

    return {
      items: merged,
      total: merged.length,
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
      // fall through to built-in
    }

    const builtin = getBuiltinMarketplaceTemplate(clean);
    if (!builtin) return null;
    return {
      ...this.builtinToCatalogItem(builtin.summary),
      manifest: builtin.summary.manifest,
      recentRemixes: [],
    };
  }

  async downloadTemplateArchive(slug: string, opts?: { trackInstall?: boolean }): Promise<{
    source: "cloud" | "builtin";
    archiveBuf: Buffer;
    detail?: MarketplaceTemplateDetail;
  }> {
    const clean = slug.trim().toLowerCase();
    const builtin = getBuiltinMarketplaceTemplate(clean);

    // Try cloud first (unless it's clearly an official builtin slug not on cloud)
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
      // fall through to built-in
    }

    if (builtin) {
      return {
        source: "builtin",
        archiveBuf: builtin.archiveBuf,
        detail: {
          ...this.builtinToCatalogItem(builtin.summary),
          manifest: builtin.summary.manifest,
          recentRemixes: [],
        },
      };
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
    kind: KlpackTemplateKind;
    title: string;
    summary: string;
    description?: string;
    category: KlpackCategory;
    tags: string[];
    icon?: string;
    version: string;
    appVersion: string;
    visibility: MarketplaceVisibilityMode;
    remixedFromSlug?: string;
    remixedFromTitle?: string;
    remixedFromAuthor?: string;
    counts: KlpackCounts;
    security: KlpackSecuritySummary;
    manifest: KlpackManifestV1;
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
      category?: KlpackCategory;
      tags?: string[];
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
