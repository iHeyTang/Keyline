import {
  commentGitHubIssue,
  createGitHubIssue,
  getGitHubIssue,
  getGitHubPullRequest,
  listGitHubIssues,
  listGitHubRepoComments,
  listGitHubRepos,
  normalizeGitHubApiBaseUrl,
  normalizeGitHubWebBaseUrl,
  searchGitHubIssues,
  type GitHubCommentSummary,
  type GitHubIssueSummary,
  type GitHubPullRequestDetail,
  type GitHubRepoSummary,
  type GitHubWorkspaceContext,
} from "../github-workspace.ts";
import type { ConnectorStore } from "../connector-store.ts";
import type { ConnectorSecretPayload, ConnectorEndpointStatus, PlatformEndpoint } from "../types.ts";

interface AccountDependencies {
  store: ConnectorStore;
  fetchImpl?: typeof fetch;
  loadSecrets(key:string):Promise<ConnectorSecretPayload>;
  saveSecrets(key:string,patch:ConnectorSecretPayload):Promise<void>;
  confirm(endpoint:PlatformEndpoint):void;
}

export class GitHubAccounts {
  private readonly deps:AccountDependencies;
  private readonly store:ConnectorStore;

  constructor(deps:AccountDependencies) {
    this.deps=deps;
    this.store=deps.store;
  }

  private resolveGitHubEndpoint(endpointId?: string, write = false): PlatformEndpoint | null {
    const cleanId = endpointId?.trim();
    if (cleanId) {
      const ep = this.store.getEndpoint(cleanId);
      if (ep?.enabled && ep.platform === "github") return ep;
      return null;
    }
    const all = this.store.listEndpoints("github");
    const enabled = all.filter(ep => ep.enabled);
    if (write && enabled.length > 1) throw new Error("请指定要使用的 GitHub 账号。");
    return enabled[0] ?? null;
  }

  private async buildGitHubWorkspaceContext(endpoint: PlatformEndpoint): Promise<GitHubWorkspaceContext> {
    const secrets = await this.deps.loadSecrets(endpoint.credentialKey);
    this.deps.confirm(endpoint);
    return {
      endpoint,
      secrets,
      saveSecrets: (patch) => this.deps.saveSecrets(endpoint.credentialKey, patch),
      patchEndpointConfig: (patch) => {
        this.store.patchEndpointConfig(endpoint.id, patch);
      },
      recordPostedItem: (itemId) => {
        this.store.recordPostedExternalItem(endpoint.id, itemId);
      },
      ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
    };
  }

  async getGitHubWorkspaceStatus(params: { endpointId?: string } = {}): Promise<{
    connected: boolean;
    accounts: Array<{
      endpointId: string;
      label: string;
      enabled: boolean;
      status: ConnectorEndpointStatus;
      login?: string;
      apiBaseUrl: string;
      webBaseUrl: string;
      authKind?: "pat" | "oauth" | "gh_cli";
      hasSecret: boolean;
      scopes?: string[];
    }>;
    primaryEndpointId?: string;
  }> {
    const endpoints = this.store.listEndpoints("github").filter(
      (ep) => !params.endpointId?.trim() || ep.id === params.endpointId.trim(),
    );
    const accounts = await Promise.all(endpoints.map(async (ep) => {
      const secrets = await this.deps.loadSecrets(ep.credentialKey);
      const apiBaseUrl = normalizeGitHubApiBaseUrl(ep.config.githubApiBaseUrl || ep.config.domain);
      const webBaseUrl = normalizeGitHubWebBaseUrl(apiBaseUrl, ep.config.githubWebBaseUrl);
      const scopes = (secrets.githubTokenScopes ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      return {
        endpointId: ep.id,
        label: ep.label,
        enabled: ep.enabled,
        status: ep.status,
        ...(ep.config.githubLogin || ep.externalActorName ? { login: ep.config.githubLogin || ep.externalActorName } : {}),
        apiBaseUrl,
        webBaseUrl,
        ...(ep.config.githubAuthKind ? { authKind: ep.config.githubAuthKind } : {}),
        hasSecret: Boolean(secrets.githubToken?.trim()),
        ...(scopes.length ? { scopes } : {}),
      };
    }));
    const primary = this.resolveGitHubEndpoint(params.endpointId);
    return {
      connected: accounts.some((a) => a.enabled && a.hasSecret),
      accounts,
      ...(primary ? { primaryEndpointId: primary.id } : {}),
    };
  }

  async listGitHubRepos(params: {
    endpointId?: string;
    query?: string;
    perPage?: number;
    page?: number;
  } = {}): Promise<{ endpointId: string; repos: GitHubRepoSummary[] }> {
    const ep = this.resolveGitHubEndpoint(params.endpointId);
    if (!ep) throw new Error("当前尚未在「设置 → 外部连接」接入 GitHub 账号。");
    const ctx = await this.buildGitHubWorkspaceContext(ep);
    const repos = await listGitHubRepos(ctx, {
      query: params.query,
      perPage: params.perPage,
      page: params.page,
    });
    return { endpointId: ep.id, repos };
  }

  async listGitHubIssues(params: {
    endpointId?: string;
    repo: string;
    state?: "open" | "closed" | "all";
    labels?: string[];
    since?: string;
    perPage?: number;
    includePullRequests?: boolean;
    etag?: string;
    signal?: AbortSignal;
  }): Promise<{ endpointId: string; notModified: boolean; etag?: string; items: GitHubIssueSummary[] }> {
    const ep = this.resolveGitHubEndpoint(params.endpointId);
    if (!ep) throw new Error("当前尚未在「设置 → 外部连接」接入 GitHub 账号。");
    const ctx = await this.buildGitHubWorkspaceContext(ep);
    const res = await listGitHubIssues(ctx, params);
    return { endpointId: ep.id, ...res };
  }

  async listGitHubRepoComments(params: {
    endpointId?: string;
    repo: string;
    since?: string;
    perPage?: number;
    etag?: string;
    signal?: AbortSignal;
  }): Promise<{ endpointId: string; notModified: boolean; etag?: string; items: GitHubCommentSummary[] }> {
    const ep = this.resolveGitHubEndpoint(params.endpointId);
    if (!ep) throw new Error("当前尚未在「设置 → 外部连接」接入 GitHub 账号。");
    const ctx = await this.buildGitHubWorkspaceContext(ep);
    const res = await listGitHubRepoComments(ctx, params);
    return { endpointId: ep.id, ...res };
  }

  async getGitHubIssue(params: {
    endpointId?: string;
    repo: string;
    issueNumber: number;
    includeComments?: boolean;
    maxComments?: number;
  }): Promise<{ endpointId: string; issue: GitHubIssueSummary; comments: GitHubCommentSummary[] }> {
    const ep = this.resolveGitHubEndpoint(params.endpointId);
    if (!ep) throw new Error("当前尚未在「设置 → 外部连接」接入 GitHub 账号。");
    const ctx = await this.buildGitHubWorkspaceContext(ep);
    const res = await getGitHubIssue(ctx, params);
    return { endpointId: ep.id, ...res };
  }

  async getGitHubPullRequest(params: {
    endpointId?: string;
    repo: string;
    pullNumber: number;
    includeFiles?: boolean;
    maxFiles?: number;
  }): Promise<{ endpointId: string; pullRequest: GitHubPullRequestDetail }> {
    const ep = this.resolveGitHubEndpoint(params.endpointId);
    if (!ep) throw new Error("当前尚未在「设置 → 外部连接」接入 GitHub 账号。");
    const ctx = await this.buildGitHubWorkspaceContext(ep);
    const pullRequest = await getGitHubPullRequest(ctx, params);
    return { endpointId: ep.id, pullRequest };
  }

  async searchGitHubIssues(params: {
    endpointId?: string;
    query: string;
    repo?: string;
    perPage?: number;
  }): Promise<{ endpointId: string; totalCount: number; items: GitHubIssueSummary[] }> {
    const ep = this.resolveGitHubEndpoint(params.endpointId);
    if (!ep) throw new Error("当前尚未在「设置 → 外部连接」接入 GitHub 账号。");
    const ctx = await this.buildGitHubWorkspaceContext(ep);
    const res = await searchGitHubIssues(ctx, params);
    return { endpointId: ep.id, ...res };
  }

  async commentGitHubIssue(params: {
    endpointId?: string;
    repo: string;
    issueNumber: number;
    body: string;
  }): Promise<{ endpointId: string; id: number; htmlUrl: string; body: string; authorLogin: string; createdAt: string }> {
    const ep = this.resolveGitHubEndpoint(params.endpointId,true);
    if (!ep) throw new Error("当前尚未在「设置 → 外部连接」接入 GitHub 账号。");
    const ctx = await this.buildGitHubWorkspaceContext(ep);
    this.deps.confirm(ep);
    const res = await commentGitHubIssue(ctx, params);
    return { endpointId: ep.id, ...res };
  }

  async createGitHubIssue(params: {
    endpointId?: string;
    repo: string;
    title: string;
    body?: string;
    labels?: string[];
  }): Promise<{ endpointId: string; id: number; number: number; htmlUrl: string; title: string }> {
    const ep = this.resolveGitHubEndpoint(params.endpointId,true);
    if (!ep) throw new Error("当前尚未在「设置 → 外部连接」接入 GitHub 账号。");
    const ctx = await this.buildGitHubWorkspaceContext(ep);
    this.deps.confirm(ep);
    const res = await createGitHubIssue(ctx, params);
    return { endpointId: ep.id, ...res };
  }
}
