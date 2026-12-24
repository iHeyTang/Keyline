import { gzipSync } from "node:zlib";
import type {
  ShareViewAssetUploadInput,
  ShareViewKind,
  ShareViewLocalBinding,
  ShareViewPayload,
  ShareViewQuotaDto,
  SharedViewSummaryDto,
  SpaceSharedViewSummaryDto,
} from "../../src/shared/share-view.ts";
import type { KeylineCloudService } from "./keyline-cloud.ts";
import type { AgentStore } from "./store.ts";

export const SHARE_VIEW_BINDINGS_SETTING_KEY = "share_view_bindings_v1";
const GZIP_THRESHOLD_BYTES = 4096;

interface ShareViewBindingsLedgerV1 {
  version: 1;
  bindings: ShareViewLocalBinding[];
}

function readBindingsLedger(store: AgentStore): ShareViewBindingsLedgerV1 {
  const raw = store.workspace.getWorkspaceSettingJson<ShareViewBindingsLedgerV1>(SHARE_VIEW_BINDINGS_SETTING_KEY);
  if (raw && raw.version === 1 && Array.isArray(raw.bindings)) {
    return raw;
  }
  return { version: 1, bindings: [] };
}

function writeBindingsLedger(store: AgentStore, ledger: ShareViewBindingsLedgerV1): void {
  store.workspace.setWorkspaceSettingJson(SHARE_VIEW_BINDINGS_SETTING_KEY, {
    version: 1,
    bindings: ledger.bindings.slice(0, 300),
  });
}

function normalizeServerOrigin(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

export function getLocalShareBinding(
  store: AgentStore,
  sourceKey: string,
  serverUrl: string,
): ShareViewLocalBinding | null {
  const cleanKey = sourceKey.trim();
  if (!cleanKey) return null;
  const origin = normalizeServerOrigin(serverUrl);
  const ledger = readBindingsLedger(store);
  return ledger.bindings.find(
    (b) => b.sourceKey === cleanKey && normalizeServerOrigin(b.serverUrl) === origin,
  ) ?? null;
}

export function upsertLocalShareBinding(
  store: AgentStore,
  binding: ShareViewLocalBinding,
): void {
  const cleanKey = binding.sourceKey.trim();
  if (!cleanKey || !binding.shareId.trim()) return;
  const origin = normalizeServerOrigin(binding.serverUrl);
  const ledger = readBindingsLedger(store);
  const next: ShareViewLocalBinding = {
    ...binding,
    sourceKey: cleanKey,
    serverUrl: origin,
    updatedAt: binding.updatedAt || Date.now(),
  };
  const filtered = ledger.bindings.filter(
    (b) => !(b.sourceKey === cleanKey && normalizeServerOrigin(b.serverUrl) === origin)
      && b.shareId !== binding.shareId,
  );
  writeBindingsLedger(store, {
    version: 1,
    bindings: [next, ...filtered],
  });
}

export function removeLocalShareBinding(store: AgentStore, shareId: string): void {
  const cleanId = shareId.trim();
  if (!cleanId) return;
  const ledger = readBindingsLedger(store);
  const filtered = ledger.bindings.filter((b) => b.shareId !== cleanId);
  if (filtered.length !== ledger.bindings.length) {
    writeBindingsLedger(store, { version: 1, bindings: filtered });
  }
}

export function encodePayloadForCloudTransport(payload: ShareViewPayload): {
  payload?: ShareViewPayload;
  payloadGzipBase64?: string;
} {
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  if (raw.byteLength > GZIP_THRESHOLD_BYTES) {
    const compressed = gzipSync(raw);
    if (compressed.byteLength < raw.byteLength) {
      return { payloadGzipBase64: compressed.toString("base64") };
    }
  }
  return { payload };
}

export class ShareViewCloudClient {
  private readonly cloud: KeylineCloudService;

  constructor(cloud: KeylineCloudService) {
    this.cloud = cloud;
  }

  getServerUrl(): string {
    return this.cloud.getServerUrl().replace(/\/+$/, "");
  }

  private async authedShareJson<T>(
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    this.cloud.assertCapability?.("shared_views.v1", "对话与工具界面分享");
    try {
      return await this.cloud.authenticatedJson<T>(path, init);
    } catch (err) {
      const status = (err as { statusCode?: number } | null)?.statusCode;
      if (status === 404 && !this.cloud.getServerCompatibility?.()?.capabilities) {
        throw new Error("当前连接的云端服务版本暂不支持「共享视图快照」，请升级云端服务后重试。");
      }
      throw err;
    }
  }

  async createShare(input: {
    kind: ShareViewKind;
    title: string;
    summary?: string;
    sourceKey?: string;
    publicEnabled: boolean;
    spaceIds: string[];
    expiresInDays?: number | null;
    payload: ShareViewPayload;
    assets?: ShareViewAssetUploadInput[];
  }): Promise<{ share: SharedViewSummaryDto; quota: ShareViewQuotaDto }> {
    const encoded = encodePayloadForCloudTransport(input.payload);
    const res = await this.authedShareJson<{
      ok: boolean;
      share: SharedViewSummaryDto;
      quota: ShareViewQuotaDto;
    }>("/v1/shares", {
      method: "POST",
      body: {
        kind: input.kind,
        title: input.title,
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
        ...(input.sourceKey ? { sourceKey: input.sourceKey } : {}),
        publicEnabled: input.publicEnabled,
        spaceIds: input.spaceIds,
        ...(input.expiresInDays !== undefined ? { expiresInDays: input.expiresInDays } : {}),
        ...encoded,
        ...(input.assets ? { assets: input.assets } : {}),
      },
    });
    return { share: res.share, quota: res.quota };
  }

  async listMyShares(opts: {
    kind?: ShareViewKind;
    sourceKey?: string;
    includeExpired?: boolean;
    limit?: number;
    offset?: number;
  } = {}): Promise<{ items: SharedViewSummaryDto[]; total: number; quota: ShareViewQuotaDto }> {
    const params = new URLSearchParams();
    if (opts.kind) params.set("kind", opts.kind);
    if (opts.sourceKey?.trim()) params.set("sourceKey", opts.sourceKey.trim());
    if (opts.includeExpired) params.set("includeExpired", "1");
    if (typeof opts.limit === "number") params.set("limit", String(opts.limit));
    if (typeof opts.offset === "number") params.set("offset", String(opts.offset));
    const qs = params.toString();
    const res = await this.authedShareJson<{
      ok: boolean;
      items: SharedViewSummaryDto[];
      total: number;
      quota: ShareViewQuotaDto;
    }>(`/v1/shares/mine${qs ? `?${qs}` : ""}`);
    return {
      items: res.items ?? [],
      total: Number(res.total) || 0,
      quota: res.quota,
    };
  }

  async getMyShare(shareId: string): Promise<SharedViewSummaryDto> {
    const res = await this.authedShareJson<{ ok: boolean; share: SharedViewSummaryDto }>(
      `/v1/shares/${encodeURIComponent(shareId.trim())}`,
    );
    return res.share;
  }

  async updateShare(
    shareId: string,
    input: {
      title?: string;
      summary?: string;
      publicEnabled?: boolean;
      spaceIds?: string[];
      expiresInDays?: number | null;
      payload?: ShareViewPayload;
      assets?: ShareViewAssetUploadInput[];
    },
  ): Promise<SharedViewSummaryDto> {
    const encoded = input.payload ? encodePayloadForCloudTransport(input.payload) : {};
    const res = await this.authedShareJson<{ ok: boolean; share: SharedViewSummaryDto }>(
      `/v1/shares/${encodeURIComponent(shareId.trim())}`,
      {
        method: "PATCH",
        body: {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.summary !== undefined ? { summary: input.summary } : {}),
          ...(input.publicEnabled !== undefined ? { publicEnabled: input.publicEnabled } : {}),
          ...(input.spaceIds !== undefined ? { spaceIds: input.spaceIds } : {}),
          ...(input.expiresInDays !== undefined ? { expiresInDays: input.expiresInDays } : {}),
          ...encoded,
          ...(input.assets !== undefined ? { assets: input.assets } : {}),
        },
      },
    );
    return res.share;
  }

  async rotatePublicToken(
    shareId: string,
    opts: { enablePublic?: boolean } = {},
  ): Promise<SharedViewSummaryDto> {
    const res = await this.authedShareJson<{ ok: boolean; share: SharedViewSummaryDto }>(
      `/v1/shares/${encodeURIComponent(shareId.trim())}/rotate-token`,
      {
        method: "POST",
        body: opts,
      },
    );
    return res.share;
  }

  async deleteShare(shareId: string): Promise<{ deleted: boolean }> {
    const res = await this.authedShareJson<{ ok: boolean; deleted: boolean }>(
      `/v1/shares/${encodeURIComponent(shareId.trim())}`,
      { method: "DELETE" },
    );
    return { deleted: Boolean(res.deleted) };
  }

  async listSpaceShares(
    spaceId: string,
    opts: {
      kind?: ShareViewKind;
      q?: string;
      pinnedOnly?: boolean;
      limit?: number;
      offset?: number;
    } = {},
  ): Promise<{ items: SpaceSharedViewSummaryDto[]; total: number }> {
    const params = new URLSearchParams();
    if (opts.kind) params.set("kind", opts.kind);
    if (opts.q?.trim()) params.set("q", opts.q.trim());
    if (opts.pinnedOnly) params.set("pinned", "1");
    if (typeof opts.limit === "number") params.set("limit", String(opts.limit));
    if (typeof opts.offset === "number") params.set("offset", String(opts.offset));
    const qs = params.toString();
    const res = await this.authedShareJson<{
      ok: boolean;
      items: SpaceSharedViewSummaryDto[];
      total: number;
    }>(`/v1/spaces/${encodeURIComponent(spaceId.trim())}/shares${qs ? `?${qs}` : ""}`);
    return {
      items: res.items ?? [],
      total: Number(res.total) || 0,
    };
  }

  async setSpaceSharePinned(
    spaceId: string,
    shareId: string,
    spacePinned: boolean,
  ): Promise<{ spacePinned: boolean }> {
    const res = await this.authedShareJson<{ ok: boolean; spacePinned: boolean }>(
      `/v1/spaces/${encodeURIComponent(spaceId.trim())}/shares/${encodeURIComponent(shareId.trim())}`,
      {
        method: "PATCH",
        body: { spacePinned },
      },
    );
    return { spacePinned: Boolean(res.spacePinned) };
  }

  async revokeSpaceShare(spaceId: string, shareId: string): Promise<{ revoked: boolean }> {
    const res = await this.authedShareJson<{ ok: boolean; revoked: boolean }>(
      `/v1/spaces/${encodeURIComponent(spaceId.trim())}/shares/${encodeURIComponent(shareId.trim())}`,
      { method: "DELETE" },
    );
    return { revoked: Boolean(res.revoked) };
  }
}
