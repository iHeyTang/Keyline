import { randomUUID } from "node:crypto";
import type { ConnectorStore } from "../connector-store.ts";
import type { BundledConnectorContext, ConnectorEndpointStatus, PartnerBinding, PlatformEndpoint } from "../types.ts";
import {
  FEISHU_DEFAULT_DOCS_READ_SCOPES,
  FeishuUserOAuthService,
  createFeishuBitableRecord,
  createFeishuDocComment,
  getFeishuAppCredentials,
  inspectFeishuBitableSchema,
  inspectLarkCliStatus,
  isLarkDomain,
  listFeishuBitableRecords,
  listFeishuDrive,
  listFeishuWiki,
  normalizeFeishuApiDomain,
  parseStoredUserOAuthState,
  readFeishuDocument,
  inspectFeishuConnectorLarkCliSync,
  searchFeishuDocs,
  syncFeishuConnectorToLarkCli,
  updateFeishuBitableRecord,
  type FeishuAuthMode,
  type FeishuBitableCreateRecordOptions,
  type FeishuBitableInspectOptions,
  type FeishuBitableInspectResponse,
  type FeishuBitableListRecordsOptions,
  type FeishuBitableListRecordsResponse,
  type FeishuBitableUpdateRecordOptions,
  type FeishuBitableWriteRecordResponse,
  type FeishuDocCommentOptions,
  type FeishuDocCommentResponse,
  type FeishuDocReadOptions,
  type FeishuDocReadResponse,
  type FeishuDocSearchResponse,
  type FeishuDriveListResponse,
  type FeishuOAuthBeginResult,
  type FeishuOAuthPollResult,
  type FeishuPermissionGuidance,
  type FeishuResourceKind,
  type FeishuWikiListResponse,
  type LarkCliStatus,
  type LarkCliSyncCheckResult,
  type LarkCliSyncResult,
} from "./feishu-workspace.ts";

interface AccountHost {
  store: Pick<ConnectorStore,"getEndpoint"|"listBindingsForEndpoint"|"listPartnerConnectors"|"listEndpoints">;
  getAgentName(agentId:string): string;
  context(endpoint:PlatformEndpoint): Promise<BundledConnectorContext>;
  fetchImpl?: typeof fetch;
}

/** First-party account adapter. OAuth sessions belong to this manager instance.
 * No credential store or token is exposed to the renderer or third-party workers. */
export class FeishuAccounts {
  private readonly deps: AccountHost;
  private readonly feishuOAuth: FeishuUserOAuthService;

  constructor(deps:AccountHost) {
    this.deps = deps;
    this.feishuOAuth = new FeishuUserOAuthService(deps.fetchImpl);
  }

  private resolveFeishuTarget(params: {
    agentId?: string;
    endpointId?: string;
    allowFallbackToAny?: boolean;
  }): { endpoint: PlatformEndpoint; binding?: PartnerBinding; agentId?: string } | null {
    const cleanEndpointId = params.endpointId?.trim();
    if (cleanEndpointId) {
      const ep = this.deps.store.getEndpoint(cleanEndpointId);
      if (!ep || ep.platform !== "feishu") return null;
      const bindings = this.deps.store.listBindingsForEndpoint(ep.id);
      const preferredBinding = (params.agentId
        ? bindings.find((b) => b.agentId === params.agentId && b.enabled) ?? bindings.find((b) => b.agentId === params.agentId)
        : undefined) ?? bindings.find((b) => b.enabled) ?? bindings[0];
      return { endpoint: ep, binding: preferredBinding, agentId: preferredBinding?.agentId ?? params.agentId };
    }

    const cleanAgentId = params.agentId?.trim();
    if (cleanAgentId) {
      const agentConnectors = this.deps.store.listPartnerConnectors(cleanAgentId)
        .filter((rec) => rec.endpoint.platform === "feishu");
      const pick = agentConnectors.find((r) => r.binding.enabled && r.endpoint.config.userOAuthAuthorizedAt)
        ?? agentConnectors.find((r) => r.binding.enabled)
        ?? agentConnectors[0];
      if (pick) {
        return { endpoint: pick.endpoint, binding: pick.binding, agentId: pick.binding.agentId };
      }
    }

    if (params.allowFallbackToAny === false) return null;

    const allFeishu = this.deps.store.listPartnerConnectors()
      .filter((rec) => rec.endpoint.platform === "feishu");
    const pick = allFeishu.find((r) => r.binding.enabled && r.endpoint.config.userOAuthAuthorizedAt)
      ?? allFeishu.find((r) => r.binding.enabled)
      ?? allFeishu[0];
    if (pick) {
      return { endpoint: pick.endpoint, binding: pick.binding, agentId: pick.binding.agentId };
    }

    const standaloneEndpoint = this.deps.store.listEndpoints("feishu")[0];
    if (standaloneEndpoint) {
      return { endpoint: standaloneEndpoint, agentId: cleanAgentId };
    }
    return null;
  }

  private notConnectedFeishuGuidance(): FeishuPermissionGuidance {
    return {
      reason: "not_connected",
      missingScopes: [],
      recommendedScopes: [...FEISHU_DEFAULT_DOCS_READ_SCOPES],
      canStartUserOAuth: false,
      message: "当前尚未接入任何飞书机器人连接器，无法通过飞书 API 读取文档。",
      nextSteps: [
        "若伙伴拥有管理权限，可直接调用 `connector_qr_begin(platform=\"feishu\")` 在对话中出示扫码接入卡片；否则引导用户在伙伴「外部渠道」中接入飞书。",
        "如用户只想临时查看这篇页面而暂不接入飞书，可在征得用户同意后使用内置浏览器 `browser_open` 打开。",
      ],
    };
  }

  async getFeishuWorkspaceStatus(params: {
    agentId?: string;
    endpointId?: string;
    cliConfigPath?: string;
  }): Promise<{
    connected: boolean;
    connectors: Array<{
      endpointId: string;
      bindingId?: string;
      agentId?: string;
      agentName?: string;
      label: string;
      status: ConnectorEndpointStatus;
      enabled: boolean;
      externalAppId?: string;
      externalActorName?: string;
      domain: string;
      isLark: boolean;
      userOAuth: ReturnType<typeof parseStoredUserOAuthState>;
      cli: LarkCliStatus;
    }>;
    primaryEndpointId?: string;
  }> {
    const allRecords = this.deps.store.listPartnerConnectors().filter((r) => r.endpoint.platform === "feishu");
    const filtered = params.endpointId?.trim()
      ? allRecords.filter((r) => r.endpoint.id === params.endpointId!.trim())
      : allRecords;
    const sorted = [...filtered].sort((a, b) => {
      const aOwn = params.agentId && a.binding.agentId === params.agentId ? 1 : 0;
      const bOwn = params.agentId && b.binding.agentId === params.agentId ? 1 : 0;
      if (aOwn !== bOwn) return bOwn - aOwn;
      const aEnabled = a.binding.enabled ? 1 : 0;
      const bEnabled = b.binding.enabled ? 1 : 0;
      if (aEnabled !== bEnabled) return bEnabled - aEnabled;
      return b.endpoint.updatedAt - a.endpoint.updatedAt;
    });

    const seenEndpoints = new Set<string>();
    const connectors = [];
    for (const rec of sorted) {
      if (seenEndpoints.has(rec.endpoint.id)) continue;
      seenEndpoints.add(rec.endpoint.id);
      const {secrets} = await this.deps.context(rec.endpoint);
      const appId = (secrets.appId || rec.endpoint.externalAppId || "").trim() || undefined;
      const domain = normalizeFeishuApiDomain(rec.endpoint.config.domain);
      connectors.push({
        endpointId: rec.endpoint.id,
        bindingId: rec.binding.id,
        agentId: rec.binding.agentId,
        agentName: this.deps.getAgentName(rec.binding.agentId),
        label: rec.endpoint.label,
        status: rec.endpoint.status,
        enabled: rec.endpoint.enabled && rec.binding.enabled,
        ...(appId ? { externalAppId: appId } : {}),
        ...(rec.endpoint.externalActorName ? { externalActorName: rec.endpoint.externalActorName } : {}),
        domain,
        isLark: isLarkDomain(domain),
        userOAuth: parseStoredUserOAuthState(rec.endpoint, secrets),
        cli: inspectLarkCliStatus(appId, params.cliConfigPath),
      });
    }

    // Also include standalone software-level Feishu endpoints (0 partner bindings)
    const allEndpoints = this.deps.store.listEndpoints("feishu").filter((ep) =>
      !params.endpointId?.trim() || ep.id === params.endpointId.trim(),
    );
    for (const ep of allEndpoints) {
      if (seenEndpoints.has(ep.id)) continue;
      seenEndpoints.add(ep.id);
      const {secrets} = await this.deps.context(ep);
      const appId = (secrets.appId || ep.externalAppId || "").trim() || undefined;
      const domain = normalizeFeishuApiDomain(ep.config.domain);
      connectors.push({
        endpointId: ep.id,
        label: ep.label,
        status: ep.status,
        enabled: ep.enabled,
        ...(appId ? { externalAppId: appId } : {}),
        ...(ep.externalActorName ? { externalActorName: ep.externalActorName } : {}),
        domain,
        isLark: isLarkDomain(domain),
        userOAuth: parseStoredUserOAuthState(ep, secrets),
        cli: inspectLarkCliStatus(appId, params.cliConfigPath),
      });
    }

    const primary = this.resolveFeishuTarget({
      agentId: params.agentId,
      endpointId: params.endpointId,
      allowFallbackToAny: true,
    });

    return {
      connected: connectors.length > 0,
      connectors,
      ...(primary ? { primaryEndpointId: primary.endpoint.id } : {}),
    };
  }

  async readFeishuDocument(params: FeishuDocReadOptions & {
    agentId?: string;
    endpointId?: string;
    allowUserIdentity?: boolean;
  }): Promise<FeishuDocReadResponse> {
    const allowUserIdentity = params.allowUserIdentity !== false;
    const resolved = this.resolveFeishuTarget({
      agentId: params.agentId,
      endpointId: params.endpointId,
      allowFallbackToAny: allowUserIdentity,
    });
    if (!resolved) {
      return { ok: false, guidance: this.notConnectedFeishuGuidance() };
    }
    const ctx = await this.deps.context(resolved.endpoint);
    // Strict security boundary: non-owner chats MUST NEVER use the owner's user_access_token
    const effectiveAuthMode: FeishuAuthMode = allowUserIdentity ? (params.authMode ?? "auto") : "bot";
    return readFeishuDocument(ctx, {
      ...params,
      authMode: effectiveAuthMode,
    });
  }

  async searchFeishuDocs(params: {
    agentId?: string;
    endpointId?: string;
    query: string;
    docsTypes?: string[];
    count?: number;
    offset?: number;
  }): Promise<FeishuDocSearchResponse> {
    const resolved = this.resolveFeishuTarget({
      agentId: params.agentId,
      endpointId: params.endpointId,
      allowFallbackToAny: true,
    });
    if (!resolved) {
      return { ok: false, guidance: this.notConnectedFeishuGuidance() };
    }
    const ctx = await this.deps.context(resolved.endpoint);
    return searchFeishuDocs(ctx, {
      query: params.query,
      docsTypes: params.docsTypes,
      count: params.count,
      offset: params.offset,
    });
  }

  async listFeishuWiki(params: {
    agentId?: string;
    endpointId?: string;
    spaceId?: string;
    parentNodeToken?: string;
    pageSize?: number;
    authMode?: FeishuAuthMode;
  }): Promise<FeishuWikiListResponse> {
    const resolved = this.resolveFeishuTarget({
      agentId: params.agentId,
      endpointId: params.endpointId,
      allowFallbackToAny: true,
    });
    if (!resolved) {
      return { ok: false, guidance: this.notConnectedFeishuGuidance() };
    }
    const ctx = await this.deps.context(resolved.endpoint);
    return listFeishuWiki(ctx, {
      spaceId: params.spaceId,
      parentNodeToken: params.parentNodeToken,
      pageSize: params.pageSize,
      authMode: params.authMode,
    });
  }

  async listFeishuDrive(params: {
    agentId?: string;
    endpointId?: string;
    folderToken?: string;
    pageSize?: number;
    authMode?: FeishuAuthMode;
  }): Promise<FeishuDriveListResponse> {
    const resolved = this.resolveFeishuTarget({
      agentId: params.agentId,
      endpointId: params.endpointId,
      allowFallbackToAny: true,
    });
    if (!resolved) {
      return { ok: false, guidance: this.notConnectedFeishuGuidance() };
    }
    const ctx = await this.deps.context(resolved.endpoint);
    return listFeishuDrive(ctx, {
      folderToken: params.folderToken,
      pageSize: params.pageSize,
      authMode: params.authMode,
    });
  }

  async inspectFeishuBitableSchema(params: FeishuBitableInspectOptions & {
    agentId?: string;
    endpointId?: string;
    allowUserIdentity?: boolean;
  }): Promise<FeishuBitableInspectResponse> {
    const allowUserIdentity = params.allowUserIdentity !== false;
    const resolved = this.resolveFeishuTarget({
      agentId: params.agentId,
      endpointId: params.endpointId,
      allowFallbackToAny: true,
    });
    if (!resolved) {
      return { ok: false, guidance: this.notConnectedFeishuGuidance() };
    }
    const ctx = await this.deps.context(resolved.endpoint);
    const effectiveAuthMode: FeishuAuthMode = allowUserIdentity ? (params.authMode ?? "auto") : "bot";
    return inspectFeishuBitableSchema(ctx, { ...params, authMode: effectiveAuthMode });
  }

  async listFeishuBitableRecords(params: FeishuBitableListRecordsOptions & {
    agentId?: string;
    endpointId?: string;
    allowUserIdentity?: boolean;
  }): Promise<FeishuBitableListRecordsResponse> {
    const allowUserIdentity = params.allowUserIdentity !== false;
    const resolved = this.resolveFeishuTarget({
      agentId: params.agentId,
      endpointId: params.endpointId,
      allowFallbackToAny: true,
    });
    if (!resolved) {
      return { ok: false, guidance: this.notConnectedFeishuGuidance() };
    }
    const ctx = await this.deps.context(resolved.endpoint);
    const effectiveAuthMode: FeishuAuthMode = allowUserIdentity ? (params.authMode ?? "auto") : "bot";
    return listFeishuBitableRecords(ctx, { ...params, authMode: effectiveAuthMode });
  }

  async updateFeishuBitableRecord(params: FeishuBitableUpdateRecordOptions & {
    agentId?: string;
    endpointId?: string;
    allowUserIdentity?: boolean;
  }): Promise<FeishuBitableWriteRecordResponse> {
    const allowUserIdentity = params.allowUserIdentity !== false;
    const resolved = this.resolveFeishuTarget({
      agentId: params.agentId,
      endpointId: params.endpointId,
      allowFallbackToAny: true,
    });
    if (!resolved) {
      return { ok: false, guidance: this.notConnectedFeishuGuidance() };
    }
    const ctx = await this.deps.context(resolved.endpoint);
    const effectiveAuthMode: FeishuAuthMode = allowUserIdentity ? (params.authMode ?? "auto") : "bot";
    return updateFeishuBitableRecord(ctx, { ...params, authMode: effectiveAuthMode });
  }

  async createFeishuBitableRecord(params: FeishuBitableCreateRecordOptions & {
    agentId?: string;
    endpointId?: string;
    allowUserIdentity?: boolean;
  }): Promise<FeishuBitableWriteRecordResponse> {
    const allowUserIdentity = params.allowUserIdentity !== false;
    const resolved = this.resolveFeishuTarget({
      agentId: params.agentId,
      endpointId: params.endpointId,
      allowFallbackToAny: true,
    });
    if (!resolved) {
      return { ok: false, guidance: this.notConnectedFeishuGuidance() };
    }
    const ctx = await this.deps.context(resolved.endpoint);
    const effectiveAuthMode: FeishuAuthMode = allowUserIdentity ? (params.authMode ?? "auto") : "bot";
    return createFeishuBitableRecord(ctx, { ...params, authMode: effectiveAuthMode });
  }

  async createFeishuDocComment(params: FeishuDocCommentOptions & {
    agentId?: string;
    endpointId?: string;
    allowUserIdentity?: boolean;
  }): Promise<FeishuDocCommentResponse> {
    const allowUserIdentity = params.allowUserIdentity !== false;
    const resolved = this.resolveFeishuTarget({
      agentId: params.agentId,
      endpointId: params.endpointId,
      allowFallbackToAny: true,
    });
    if (!resolved) {
      return { ok: false, guidance: this.notConnectedFeishuGuidance() };
    }
    const ctx = await this.deps.context(resolved.endpoint);
    const effectiveAuthMode: FeishuAuthMode = allowUserIdentity ? (params.authMode ?? "auto") : "bot";
    return createFeishuDocComment(ctx, { ...params, authMode: effectiveAuthMode });
  }

  async beginFeishuUserOAuth(params: {
    agentId?: string;
    endpointId?: string;
    scopes?: string[];
    includeDefaultDocScopes?: boolean;
  }): Promise<FeishuOAuthBeginResult & { agentId?: string; agentName?: string; endpointLabel?: string }> {
    const resolved = this.resolveFeishuTarget({
      agentId: params.agentId,
      endpointId: params.endpointId,
      allowFallbackToAny: true,
    });
    if (!resolved) {
      return { ok: false, guidance: this.notConnectedFeishuGuidance() };
    }
    const ctx = await this.deps.context(resolved.endpoint);
    const { appId, appSecret, apiDomain, accountsBase } = getFeishuAppCredentials(ctx);
    const result = await this.feishuOAuth.begin({
      endpointId: resolved.endpoint.id,
      appId,
      appSecret,
      apiDomain,
      accountsBaseUrl: accountsBase,
      scopes: params.scopes,
      includeDefaultDocScopes: params.includeDefaultDocScopes,
      agentId: resolved.agentId,
      agentName: resolved.agentId ? this.deps.getAgentName(resolved.agentId) : undefined,
      label: resolved.endpoint.label,
    });
    return {
      ...result,
      ...(resolved.agentId ? { agentId: resolved.agentId, agentName: this.deps.getAgentName(resolved.agentId) } : {}),
      endpointLabel: resolved.endpoint.label,
    };
  }

  async pollFeishuUserOAuth(sessionId: string): Promise<FeishuOAuthPollResult> {
    return this.feishuOAuth.poll(sessionId, async (endpointId, tokens) => {
      const endpoint = this.deps.store.getEndpoint(endpointId);
      if (!endpoint || endpoint.platform !== "feishu") throw new Error("未找到对应的飞书连接端点。");
      const ctx = await this.deps.context(endpoint);
      await ctx.saveSecrets({
        userAccessToken: tokens.accessToken,
        ...(tokens.refreshToken ? { userRefreshToken: tokens.refreshToken } : {}),
        userAccessTokenExpiresAt: String(tokens.expiresAt),
        ...(tokens.refreshExpiresAt ? { userRefreshTokenExpiresAt: String(tokens.refreshExpiresAt) } : {}),
        ...(tokens.scopes.length ? { userOAuthScopes: tokens.scopes.join(" ") } : {}),
      });
      ctx.patchEndpointConfig({
        userOAuthAuthorizedAt: Date.now(),
        userOAuthGrantId: randomUUID(),
        ...(tokens.scopes.length ? { userOAuthScopes: tokens.scopes } : {}),
      });
    });
  }

  async getFeishuBridgeCredentials(params: {
    agentId?: string;
    endpointId?: string;
  }): Promise<{
    endpointId: string;
    agentId?: string;
    label: string;
    appId: string;
    appSecret: string;
    domain: string;
  } | null> {
    const resolved = this.resolveFeishuTarget({
      agentId: params.agentId,
      endpointId: params.endpointId,
      allowFallbackToAny: true,
    });
    if (!resolved) return null;
    const ctx = await this.deps.context(resolved.endpoint);
    const { appId, appSecret, apiDomain } = getFeishuAppCredentials(ctx);
    return {
      endpointId: resolved.endpoint.id,
      ...(resolved.agentId ? { agentId: resolved.agentId } : {}),
      label: resolved.endpoint.label,
      appId,
      appSecret,
      domain: apiDomain,
    };
  }

  async inspectFeishuLarkCliSync(params: {
    agentId?: string;
    endpointId?: string;
    profileName?: string;
    configPath?: string;
  }): Promise<(LarkCliSyncCheckResult & { endpointId: string }) | null> {
    const creds = await this.getFeishuBridgeCredentials({
      agentId: params.agentId,
      endpointId: params.endpointId,
    });
    if (!creds) return null;
    const check = inspectFeishuConnectorLarkCliSync({
      appId: creds.appId,
      appSecret: creds.appSecret,
      domain: creds.domain,
      profileName: params.profileName,
      configPath: params.configPath,
    });
    return {
      endpointId: creds.endpointId,
      ...check,
    };
  }

  async syncFeishuToLarkCli(params: {
    agentId?: string;
    endpointId?: string;
    profileName?: string;
    configPath?: string;
  }): Promise<LarkCliSyncResult> {
    const creds = await this.getFeishuBridgeCredentials({
      agentId: params.agentId,
      endpointId: params.endpointId,
    });
    if (!creds) {
      throw new Error("当前尚未接入任何飞书机器人连接器，请先接入飞书后再同步到 lark-cli。");
    }
    return syncFeishuConnectorToLarkCli({
      appId: creds.appId,
      appSecret: creds.appSecret,
      domain: creds.domain,
      profileName: params.profileName,
      configPath: params.configPath,
    });
  }
}
