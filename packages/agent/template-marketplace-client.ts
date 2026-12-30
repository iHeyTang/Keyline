import { KEYLINE_APP_VERSION } from "./diagnostics-updater.ts";
import { currentOsTag } from "./plugins/plugin-registry.ts";
import { MAX_SUPPORTED_PLUGIN_SCHEMA } from "./plugins/types.ts";
import { sha256Hex } from "./ktool-zip.ts";
import { buildCloudClientHeaders, type KeylineCloudService } from "./keyline-cloud.ts";
import type {
  KpackCategory,
  KpackCounts,
  KpackManifestV1,
  KpackSecuritySummary,
  KpackTemplateKind,
} from "./template-pack.ts";

export type MarketplaceSortMode = "popular" | "latest" | "remixed" | "featured";
export type MarketplaceVisibilityMode = "public" | "unlisted" | "space";

export interface SpaceTemplateUpdateAvailable {
  templateId: string;
  spaceId: string;
  slug: string;
  title: string;
  kind: KpackTemplateKind;
  installedVersion?: string;
  installedSha256?: string;
  latestVersion: string;
  latestSha256: string;
  updatedAt: number;
  updatedByName?: string;
  authorName: string;
}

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
  appVersion?: string;
  minAppVersion?: string;
  compatibility?: {
    pluginSchema: number;
    os?: string[];
    startOnEnable?: boolean;
  };
  authorName: string;
  updatedByUserId?: string;
  updatedByName?: string;
  spaceId?: string;
  spacePinned?: boolean;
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
  acquiredByMe?: boolean;
  acquiredAt?: number;
  acquiredVersion?: string;
  isMine?: boolean;
  canManage?: boolean;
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

export type MarketplaceLibraryOriginScope = "public" | "space";
export type MarketplaceLibraryAvailability = "available" | "unlisted" | "removed" | "space_access_lost";

export interface MarketplaceLibraryItem {
  id: string;
  originScope: MarketplaceLibraryOriginScope;
  spaceId?: string;
  spaceName?: string;
  templateId?: string;
  slug: string;
  kind: KpackTemplateKind;
  title: string;
  summary: string;
  icon: string;
  authorName: string;
  acquiredVersion: string;
  acquiredAt: number;
  lastAcquiredAt: number;
  lastAcquiredDeviceId?: string;
  lastAcquiredDeviceName?: string;
  archivedAt?: number;
  availability: MarketplaceLibraryAvailability;
  latestVersion?: string;
  latestPackSha256?: string;
  compatible: boolean;
  liveTemplate?: MarketplaceCatalogItem;
}

export interface MarketplaceLibraryListResult {
  signedIn: boolean;
  supported: boolean;
  items: MarketplaceLibraryItem[];
  total: number;
  serverUrl: string;
  cloudError?: string;
}

// Query parameters keep cached variants separate even for clients with identical app versions.
function forPluginHost(path: string): string {
  const query = new URLSearchParams({
    pluginSchema: String(MAX_SUPPORTED_PLUGIN_SCHEMA),
    os: currentOsTag(),
    startOnEnable: "1",
    appVersion: KEYLINE_APP_VERSION,
  });
  return path + (path.includes("?") ? "&" : "?") + query.toString();
}

class MarketPackageChanged extends Error {}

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
    if (path.startsWith("/v1/spaces/")) {
      this.cloud.assertCapability?.("spaces.v1", "空间私有资料库");
    }
    if (authMode === "required") {
      return this.cloud.authenticatedJson<T>(path, {
        method: opts.method ?? "GET",
        ...(opts.body !== undefined ? { body: opts.body } : {}),
      });
    }
    const extraHeaders: Record<string, string> = {
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(authMode === "optional" ? await this.optionalAuthHeaders() : {}),
    };
    const headers: Record<string, string> = this.cloud.getClientHeaders
      ? this.cloud.getClientHeaders(extraHeaders)
      : buildCloudClientHeaders(extraHeaders);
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
    withAutomations?: boolean;
    pinnedOnly?: boolean;
    spaceId?: string;
    sort?: MarketplaceSortMode;
    limit?: number;
  } = {}): Promise<MarketplaceCatalogListResult> {
    const serverUrl = this.getBaseUrl();
    const qs = new URLSearchParams();
    if (params.q?.trim()) qs.set("q", params.q.trim());
    if (params.kind && params.kind !== "all") qs.set("kind", params.kind);
    if (params.category && params.category !== "all") qs.set("category", params.category);
    if (params.tag?.trim()) qs.set("tag", params.tag.trim());
    if (params.spaceId?.trim()) {
      if (params.pinnedOnly) qs.set("pinned", "1");
    } else if (params.featuredOnly || params.officialOnly) {
      qs.set("featured", "1");
    }
    if (params.sort) qs.set("sort", params.sort);
    const automationBundles = params.withAutomations && !params.spaceId?.trim();
    const limit = Math.max(1, Math.min(100, params.limit ?? 50));
    qs.set("limit", String(automationBundles ? 100 : limit));

    let cloudItems: MarketplaceCatalogItem[] = [];
    let cloudReachable = true;
    let cloudError: string | undefined;

    try {
      // The wire format stores scheduled automations in bundles. Filter before
      // applying the result limit, including older bundles beyond the first page.
      const seen = new Set<string>();
      let offset = 0;
      do {
        const endpoint = params.spaceId?.trim()
          ? `/v1/spaces/${encodeURIComponent(params.spaceId.trim())}/templates?${qs.toString()}`
          : forPluginHost(`/v1/marketplace/templates?${qs.toString()}`);
        const res = await this.fetchJson<{ items: Array<Omit<MarketplaceCatalogItem, "source">>; total?: number }>(
          endpoint,
          { auth: params.spaceId?.trim() ? "required" : "optional", timeoutMs: 8_000 },
        );
        const rows = res.items ?? [];
        if (!automationBundles) {
          cloudItems = rows.map(item => ({ ...item, source: "cloud" }));
          break;
        }
        const priorSize = seen.size;
        for (const item of rows) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          if (item.counts?.automations > 0) cloudItems.push({ ...item, source: "cloud" });
          if (cloudItems.length >= limit) break;
        }
        offset += rows.length;
        if (seen.size === priorSize || offset >= (res.total ?? offset)) break;
        qs.set("offset", String(offset));
      } while (cloudItems.length < limit);
    } catch (err) {
      cloudReachable = false;
      cloudError = err instanceof Error ? err.message : "暂无法连接云端模板广场，请稍后重试。";
    }

    const items = !params.spaceId?.trim() && params.officialOnly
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

  async getTemplateDetail(slug: string, opts?: { spaceId?: string }): Promise<MarketplaceTemplateDetail | null> {
    const clean = slug.trim().toLowerCase();
    const spaceId = opts?.spaceId?.trim();
    try {
      const endpoint = spaceId
        ? `/v1/spaces/${encodeURIComponent(spaceId)}/templates/${encodeURIComponent(clean)}`
        : forPluginHost(`/v1/marketplace/templates/${encodeURIComponent(clean)}`);
      const res = await this.fetchJson<{ ok: boolean; template: Omit<MarketplaceTemplateDetail, "source"> }>(
        endpoint,
        { auth: spaceId ? "required" : "optional", timeoutMs: 10_000 },
      );
      if (res.template) {
        return { ...res.template, source: "cloud" };
      }
    } catch {
      return null;
    }
    return null;
  }

  async downloadTemplateArchive(
    slug: string,
    opts?: { trackInstall?: boolean; spaceId?: string },
  ): Promise<{
    source: "cloud";
    archiveBuf: Buffer;
    detail?: MarketplaceTemplateDetail;
    packSha256?: string;
  }> {
    const clean = slug.trim().toLowerCase();
    const spaceId = opts?.spaceId?.trim();
    const qs = opts?.trackInstall === false ? "?track=0" : "";
    try {
      if (spaceId) {
        this.cloud.assertCapability?.("spaces.v1", "空间私有资料库");
      }
      const authHeaders = spaceId
        ? { authorization: `Bearer ${await this.cloud.getValidAccessToken()}` }
        : await this.optionalAuthHeaders();
      const headers = this.cloud.getClientHeaders
        ? this.cloud.getClientHeaders(authHeaders)
        : buildCloudClientHeaders(authHeaders);
      const url = spaceId
        ? `${this.getBaseUrl()}/v1/spaces/${encodeURIComponent(spaceId)}/templates/${encodeURIComponent(clean)}/download${qs}`
        : forPluginHost(`${this.getBaseUrl()}/v1/marketplace/templates/${encodeURIComponent(clean)}/download${qs}`);
      const res = await this.fetchImpl(url, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) {
        const archiveBuf = Buffer.from(await res.arrayBuffer());
        const shaHeader = res.headers.get("x-keyline-pack-sha256") || undefined;
        const detail = await this.getTemplateDetail(clean, { spaceId }).catch(() => null);
        const digest = sha256Hex(archiveBuf);
        if ((shaHeader && shaHeader !== digest) || (detail?.packSha256 && detail.packSha256 !== digest)) {
          throw new MarketPackageChanged("市场包与所选版本不一致，请刷新后重试。");
        }
        return {
          source: "cloud",
          archiveBuf,
          ...(detail ? { detail } : {}),
          ...(shaHeader ? { packSha256: shaHeader } : {}),
        };
      }
    } catch (error) {
      if (error instanceof MarketPackageChanged) throw error;
      // fall through to not found error
    }

    throw new Error(`未找到模板「${slug}」，请检查分享链接或网络连接。`);
  }

  async recordCloudInstall(
    slug: string,
    opts?: { spaceId?: string; version?: string; deviceId?: string; deviceName?: string },
  ): Promise<void> {
    const spaceId = opts?.spaceId?.trim();
    const payload: Record<string, string> = {};
    if (opts?.version?.trim()) payload.version = opts.version.trim();
    if (opts?.deviceId?.trim()) payload.deviceId = opts.deviceId.trim();
    if (opts?.deviceName?.trim()) payload.deviceName = opts.deviceName.trim();
    try {
      const endpoint = spaceId
        ? `/v1/spaces/${encodeURIComponent(spaceId)}/templates/${encodeURIComponent(slug.trim().toLowerCase())}/install`
        : `/v1/marketplace/templates/${encodeURIComponent(slug.trim().toLowerCase())}/install`;
      await this.fetchJson(endpoint, {
        method: "POST",
        auth: spaceId ? "required" : "optional",
        ...(Object.keys(payload).length > 0 ? { body: payload } : {}),
        timeoutMs: 6_000,
      });
    } catch {
      // telemetry is best-effort
    }
  }

  private hasLibraryCapability(): boolean {
    if (typeof this.cloud.supports === "function") {
      return this.cloud.supports("marketplace_library.v1");
    }
    return true;
  }

  async listLibrary(params: {
    scope?: "all" | "public" | "space";
    spaceId?: string;
    kind?: string;
    q?: string;
    includeArchived?: boolean;
    limit?: number;
    offset?: number;
  } = {}): Promise<MarketplaceLibraryListResult> {
    const serverUrl = this.getBaseUrl();
    if (!this.cloud.isSignedIn()) {
      return { signedIn: false, supported: true, items: [], total: 0, serverUrl };
    }
    if (!this.hasLibraryCapability()) {
      return { signedIn: true, supported: false, items: [], total: 0, serverUrl };
    }
    const qs = new URLSearchParams();
    if (params.scope && params.scope !== "all") qs.set("scope", params.scope);
    if (params.spaceId?.trim()) qs.set("spaceId", params.spaceId.trim());
    if (params.kind && params.kind !== "all") qs.set("kind", params.kind);
    if (params.q?.trim()) qs.set("q", params.q.trim());
    if (params.includeArchived) qs.set("includeArchived", "1");
    if (typeof params.limit === "number") qs.set("limit", String(params.limit));
    if (typeof params.offset === "number") qs.set("offset", String(params.offset));
    const queryStr = qs.toString();
    const endpoint = forPluginHost(`/v1/marketplace/library${queryStr ? `?${queryStr}` : ""}`);
    try {
      const res = await this.fetchJson<{
        ok: boolean;
        items?: Array<MarketplaceLibraryItem & { liveTemplate?: Omit<MarketplaceCatalogItem, "source"> }>;
        total?: number;
      }>(endpoint, { auth: "required", timeoutMs: 10_000 });
      const items: MarketplaceLibraryItem[] = (res.items ?? []).map((item) => ({
        ...item,
        ...(item.liveTemplate ? { liveTemplate: { ...item.liveTemplate, source: "cloud" as const } } : {}),
      }));
      return {
        signedIn: true,
        supported: true,
        items,
        total: typeof res.total === "number" ? res.total : items.length,
        serverUrl,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "暂无法读取云端账号持有库。";
      if (/404|not found/i.test(msg)) {
        return { signedIn: true, supported: false, items: [], total: 0, serverUrl };
      }
      return { signedIn: true, supported: true, items: [], total: 0, serverUrl, cloudError: msg };
    }
  }

  async recordLibraryItem(input: {
    originScope: MarketplaceLibraryOriginScope;
    spaceId?: string;
    slug: string;
    version?: string;
    deviceId?: string;
    deviceName?: string;
  }): Promise<{ item: MarketplaceLibraryItem; created: boolean }> {
    const res = await this.fetchJson<{
      ok: boolean;
      item: MarketplaceLibraryItem & { liveTemplate?: Omit<MarketplaceCatalogItem, "source"> };
      created: boolean;
    }>(forPluginHost("/v1/marketplace/library"), {
      method: "POST",
      auth: "required",
      body: input,
      timeoutMs: 10_000,
    });
    return {
      item: {
        ...res.item,
        ...(res.item.liveTemplate ? { liveTemplate: { ...res.item.liveTemplate, source: "cloud" as const } } : {}),
      },
      created: Boolean(res.created),
    };
  }

  async syncLibrary(
    items: Array<{
      originScope: MarketplaceLibraryOriginScope;
      spaceId?: string;
      slug: string;
      version?: string;
      acquiredAt?: number;
    }>,
    opts?: { deviceId?: string; deviceName?: string },
  ): Promise<{ syncedCount: number; skippedCount: number }> {
    if (!this.cloud.isSignedIn() || !this.hasLibraryCapability() || items.length === 0) {
      return { syncedCount: 0, skippedCount: 0 };
    }
    const res = await this.fetchJson<{ ok: boolean; syncedCount?: number; skippedCount?: number }>(
      "/v1/marketplace/library/sync",
      {
        method: "POST",
        auth: "required",
        body: {
          items: items.slice(0, 200),
          ...(opts?.deviceId ? { deviceId: opts.deviceId } : {}),
          ...(opts?.deviceName ? { deviceName: opts.deviceName } : {}),
        },
        timeoutMs: 12_000,
      },
    );
    return {
      syncedCount: Number(res.syncedCount) || 0,
      skippedCount: Number(res.skippedCount) || 0,
    };
  }

  async removeLibraryItem(libraryId: string): Promise<{ removed: boolean }> {
    const res = await this.fetchJson<{ ok: boolean; removed?: boolean }>(
      `/v1/marketplace/library/${encodeURIComponent(libraryId.trim())}`,
      {
        method: "DELETE",
        auth: "required",
        timeoutMs: 10_000,
      },
    );
    return { removed: Boolean(res.removed) };
  }

  async listMine(): Promise<MarketplaceCatalogItem[]> {
    const res = await this.fetchJson<{ ok: boolean; items: Array<Omit<MarketplaceCatalogItem, "source">> }>(
      forPluginHost("/v1/marketplace/mine"),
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
    spaceId?: string;
    spacePinned?: boolean;
    remixedFromSlug?: string;
    remixedFromTitle?: string;
    remixedFromAuthor?: string;
    counts: KpackCounts;
    security: KpackSecuritySummary;
    manifest: KpackManifestV1;
    archiveBase64: string;
  }): Promise<{ template: MarketplaceTemplateDetail; updatedExisting: boolean }> {
    const spaceId = payload.spaceId?.trim();
    const endpoint = spaceId
      ? `/v1/spaces/${encodeURIComponent(spaceId)}/templates`
      : "/v1/marketplace/templates";
    const target = payload.manifest.compatibility;
    const platformSpecific = target?.os && new Set(target.os).size < 3;
    if (!spaceId && target && (target.pluginSchema > 1 || target.startOnEnable || platformSpecific)) {
      // A legacy server would replace the only download for the slug, even for older clients.
      const capabilities = await this.fetchJson<{ compatibilityVersion?: number; maxPluginSchema?: number }>(
        forPluginHost("/v1/marketplace/templates?limit=1"), { auth: "none", timeoutMs: 8_000 },
      );
      const serverMaxSchema = capabilities.maxPluginSchema ?? 3;
      if ((capabilities.compatibilityVersion ?? 0) < 1 || target.pluginSchema > serverMaxSchema) {
        throw new Error("当前市场尚不支持按宿主能力分发此包，请先升级市场服务。已保留原版本。");
      }
    }
    const { spaceId: _unusedSpaceId, ...body } = payload;
    const res = await this.fetchJson<{
      ok: boolean;
      template: Omit<MarketplaceTemplateDetail, "source">;
      updatedExisting: boolean;
    }>(endpoint, {
      method: "POST",
      auth: "required",
      body,
    });
    return {
      template: { ...res.template, source: "cloud", isMine: res.template.isMine ?? true },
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
      spacePinned?: boolean;
    },
    opts?: { spaceId?: string },
  ): Promise<MarketplaceTemplateDetail> {
    const spaceId = opts?.spaceId?.trim();
    const endpoint = spaceId
      ? `/v1/spaces/${encodeURIComponent(spaceId)}/templates/${encodeURIComponent(slug.trim().toLowerCase())}`
      : forPluginHost(`/v1/marketplace/templates/${encodeURIComponent(slug.trim().toLowerCase())}`);
    const res = await this.fetchJson<{ ok: boolean; template: Omit<MarketplaceTemplateDetail, "source"> }>(
      endpoint,
      {
        method: "PATCH",
        auth: "required",
        body: patch,
      },
    );
    return { ...res.template, source: "cloud" };
  }

  async deleteTemplate(slug: string, opts?: { spaceId?: string }): Promise<{ deleted: boolean }> {
    const spaceId = opts?.spaceId?.trim();
    const endpoint = spaceId
      ? `/v1/spaces/${encodeURIComponent(spaceId)}/templates/${encodeURIComponent(slug.trim().toLowerCase())}`
      : `/v1/marketplace/templates/${encodeURIComponent(slug.trim().toLowerCase())}`;
    const res = await this.fetchJson<{ ok: boolean; deleted: boolean }>(endpoint, {
      method: "DELETE",
      auth: "required",
    });
    return { deleted: Boolean(res.deleted) };
  }

  async toggleStar(slug: string, opts?: { spaceId?: string }): Promise<{ starred: boolean; starCount: number }> {
    const spaceId = opts?.spaceId?.trim();
    const endpoint = spaceId
      ? `/v1/spaces/${encodeURIComponent(spaceId)}/templates/${encodeURIComponent(slug.trim().toLowerCase())}/star`
      : `/v1/marketplace/templates/${encodeURIComponent(slug.trim().toLowerCase())}/star`;
    const res = await this.fetchJson<{ ok: boolean; starred: boolean; starCount: number }>(endpoint, {
      method: "POST",
      auth: "required",
    });
    return { starred: Boolean(res.starred), starCount: Number(res.starCount) || 0 };
  }

  async checkSpaceUpdates(
    spaceId: string,
    items: Array<{ templateId?: string; slug: string; installedVersion?: string; installedSha256?: string }>,
  ): Promise<{ updates: SpaceTemplateUpdateAvailable[]; missingSlugs: string[] }> {
    if (!spaceId.trim() || items.length === 0) {
      return { updates: [], missingSlugs: [] };
    }
    const res = await this.fetchJson<{
      ok: boolean;
      updates: SpaceTemplateUpdateAvailable[];
      missingSlugs: string[];
    }>(`/v1/spaces/${encodeURIComponent(spaceId.trim())}/templates/check-updates`, {
      method: "POST",
      auth: "required",
      body: { items },
    });
    return {
      updates: res.updates ?? [],
      missingSlugs: res.missingSlugs ?? [],
    };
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
