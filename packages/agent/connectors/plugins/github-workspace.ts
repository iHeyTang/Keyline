import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import type { ConnectorSecretPayload, PlatformEndpoint, PlatformEndpointConfig } from "../types.ts";

export const DEFAULT_GITHUB_API_BASE = "https://api.github.com";
export const DEFAULT_GITHUB_WEB_BASE = "https://github.com";
const GITHUB_API_VERSION = "2022-11-28";
const GITHUB_USER_AGENT = "Keyline-Desktop/1.0";
const REQUEST_TIMEOUT_MS = 20_000;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface GitHubWorkspaceContext {
  endpoint: PlatformEndpoint;
  secrets: ConnectorSecretPayload;
  saveSecrets?: (patch: ConnectorSecretPayload) => Promise<void>;
  patchEndpointConfig?: (patch: Partial<PlatformEndpointConfig>) => void;
  recordPostedItem?: (externalItemId: string) => void;
  fetchImpl?: typeof fetch;
}

export interface GitHubVerifyResult {
  ok: boolean;
  message: string;
  id?: string;
  login?: string;
  name?: string;
  avatarUrl?: string;
  scopes?: string[];
}

export interface GitHubRepoSummary {
  fullName: string;
  owner: string;
  name: string;
  private: boolean;
  description?: string;
  htmlUrl: string;
  defaultBranch?: string;
  openIssuesCount: number;
  updatedAt?: string;
}

export interface GitHubIssueSummary {
  id: number;
  number: number;
  repo: string;
  title: string;
  state: string;
  isPullRequest: boolean;
  authorLogin: string;
  authorType?: string;
  labels: string[];
  body: string;
  htmlUrl: string;
  commentsCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface GitHubCommentSummary {
  id: number;
  issueNumber: number;
  repo: string;
  issueUrl?: string;
  htmlUrl: string;
  authorLogin: string;
  authorType?: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface GitHubPullRequestDetail {
  id: number;
  number: number;
  repo: string;
  title: string;
  state: string;
  draft: boolean;
  merged: boolean;
  authorLogin: string;
  headRef: string;
  baseRef: string;
  labels: string[];
  body: string;
  htmlUrl: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  createdAt: string;
  updatedAt: string;
  files?: Array<{
    filename: string;
    status: string;
    additions: number;
    deletions: number;
    patch?: string;
  }>;
}

export interface GhCliStatus {
  installed: boolean;
  authenticated: boolean;
  hostname?: string;
  login?: string;
  message?: string;
}

export function normalizeGitHubApiBaseUrl(raw?: string | null): string {
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return DEFAULT_GITHUB_API_BASE;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export function normalizeGitHubWebBaseUrl(apiBaseUrl?: string | null, rawWeb?: string | null): string {
  const webTrimmed = (rawWeb ?? "").trim().replace(/\/+$/, "");
  if (webTrimmed) return /^https?:\/\//i.test(webTrimmed) ? webTrimmed : `https://${webTrimmed}`;
  const api = normalizeGitHubApiBaseUrl(apiBaseUrl);
  if (api === DEFAULT_GITHUB_API_BASE) return DEFAULT_GITHUB_WEB_BASE;
  return api.replace(/\/api\/v3$/i, "");
}

export function parseGitHubRepoSlug(raw: string): string {
  const trimmed = raw.trim().replace(/\.git$/i, "").replace(/\/+$/, "");
  if (!trimmed) throw new Error("请填写 GitHub 仓库（格式如 owner/repo）。");
  if (REPO_SLUG_RE.test(trimmed)) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`无效的 GitHub 仓库地址：${raw}`);
    }
    const segs = parsed.pathname.split("/").filter(Boolean);
    if (segs.length >= 2) {
      const slug = `${segs[0]}/${segs[1]!.replace(/\.git$/i, "")}`;
      if (REPO_SLUG_RE.test(slug)) return slug;
    }
  }
  const sshMatch = trimmed.match(/^git@[^:]+:([^/]+\/[^/]+?)(?:\.git)?$/i);
  if (sshMatch && REPO_SLUG_RE.test(sshMatch[1]!)) return sshMatch[1]!;
  throw new Error(`无效的 GitHub 仓库格式：「${raw}」，请使用 owner/repo（如 octocat/hello-world）。`);
}

function getGitHubToken(ctx: GitHubWorkspaceContext): string {
  const token = (ctx.secrets.githubToken ?? "").trim();
  if (!token) {
    throw new Error("GitHub 连接缺少访问令牌（Personal Access Token），请先在「设置 → 外部连接」配置。");
  }
  return token;
}

function parseIssueNumberFromUrl(url?: string): number {
  if (!url) return 0;
  const match = url.match(/\/(?:issues|pull|pulls)\/(\d+)/);
  return match ? Number(match[1]) : 0;
}

function extractRepoFromApiUrl(url?: string): string | undefined {
  if (!url) return undefined;
  const match = url.match(/\/repos\/([^/]+\/[^/]+)/);
  return match?.[1];
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function parseLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const labels: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      labels.push(item.trim());
    } else if (item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string") {
      const name = (item as { name: string }).name.trim();
      if (name) labels.push(name);
    }
  }
  return labels;
}

function mapIssueSummary(raw: unknown, fallbackRepo: string): GitHubIssueSummary {
  const obj = asRecord(raw);
  const user = asRecord(obj.user);
  const repo = extractRepoFromApiUrl(typeof obj.repository_url === "string" ? obj.repository_url : undefined) || fallbackRepo;
  return {
    id: Number(obj.id ?? 0),
    number: Number(obj.number ?? 0),
    repo,
    title: String(obj.title ?? ""),
    state: String(obj.state ?? "open"),
    isPullRequest: Boolean(obj.pull_request),
    authorLogin: String(user.login ?? ""),
    ...(typeof user.type === "string" ? { authorType: user.type } : {}),
    labels: parseLabels(obj.labels),
    body: typeof obj.body === "string" ? obj.body : "",
    htmlUrl: String(obj.html_url ?? ""),
    commentsCount: Number(obj.comments ?? 0),
    createdAt: String(obj.created_at ?? ""),
    updatedAt: String(obj.updated_at ?? ""),
  };
}

function mapCommentSummary(raw: unknown, fallbackRepo: string, fallbackIssueNumber?: number): GitHubCommentSummary {
  const obj = asRecord(raw);
  const user = asRecord(obj.user);
  const issueUrl = typeof obj.issue_url === "string" ? obj.issue_url : undefined;
  const repo = extractRepoFromApiUrl(issueUrl) || fallbackRepo;
  const issueNumber = fallbackIssueNumber || parseIssueNumberFromUrl(issueUrl) || parseIssueNumberFromUrl(typeof obj.html_url === "string" ? obj.html_url : undefined);
  return {
    id: Number(obj.id ?? 0),
    issueNumber,
    repo,
    ...(issueUrl ? { issueUrl } : {}),
    htmlUrl: String(obj.html_url ?? ""),
    authorLogin: String(user.login ?? ""),
    ...(typeof user.type === "string" ? { authorType: user.type } : {}),
    body: typeof obj.body === "string" ? obj.body : "",
    createdAt: String(obj.created_at ?? ""),
    updatedAt: String(obj.updated_at ?? ""),
  };
}

async function githubFetch(
  ctx: GitHubWorkspaceContext,
  path: string,
  options: {
    method?: string;
    redirect?: "error";
    body?: unknown;
    etag?: string;
    signal?: AbortSignal;
  } = {},
): Promise<{
  status: number;
  notModified: boolean;
  data: unknown;
  location?: string;
  etag?: string;
  scopes: string[];
  rateLimitRemaining?: number;
}> {
  const token = getGitHubToken(ctx);
  const apiBase = normalizeGitHubApiBaseUrl(ctx.endpoint.config.githubApiBaseUrl || ctx.endpoint.config.domain);
  const url = /^https?:\/\//i.test(path) ? path : `${apiBase}${path.startsWith("/") ? path : `/${path}`}`;
  const fetchImpl = ctx.fetchImpl ?? fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const onExternalAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
    "User-Agent": GITHUB_USER_AGENT,
  };
  if (options.etag) headers["If-None-Match"] = options.etag;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";

  try {
    const res = await fetchImpl(url, {
      method: options.method ?? "GET",
      ...(options.redirect ? { redirect: options.redirect } : {}),
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: controller.signal,
    });
    const etag = res.headers.get("etag") ?? undefined;
    const rawScopes = res.headers.get("x-oauth-scopes") ?? "";
    const scopes = rawScopes.split(",").map((s) => s.trim()).filter(Boolean);
    const rateHeader = res.headers.get("x-ratelimit-remaining");
    const rateLimitRemaining = rateHeader !== null && Number.isFinite(Number(rateHeader))
      ? Number(rateHeader)
      : undefined;

    if (res.status === 304) {
      return { status: 304, notModified: true, data: null, etag, scopes, rateLimitRemaining };
    }

    const text = await res.text();
    let parsed: unknown = null;
    if (text.trim()) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }

    if (!res.ok) {
      const apiMsg = typeof asRecord(parsed).message === "string"
        ? String(asRecord(parsed).message).trim()
        : "";
      if (res.status === 401) {
        throw new Error(`GitHub 认证失败（401）：Token 无效或已过期${apiMsg ? `（${apiMsg}）` : ""}。`);
      }
      if (res.status === 403) {
        if (rateLimitRemaining === 0) {
          throw new Error("GitHub API 请求配额已用尽（403 Rate Limit），请稍后重试。");
        }
        throw new Error(`GitHub 权限不足（403）${apiMsg ? `：${apiMsg}` : "，请检查 Token 权限范围（如 repo / issues）"}。`);
      }
      if (res.status === 404) {
        throw new Error(`GitHub 目标不存在或无权访问（404）${apiMsg ? `：${apiMsg}` : ""}。`);
      }
      throw new Error(`GitHub API 请求失败（HTTP ${res.status}）${apiMsg ? `：${apiMsg}` : ""}。`);
    }

    return { status: res.status, notModified: false, data: parsed, etag, scopes, rateLimitRemaining,
      location: res.headers.get("location") ?? undefined };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("请求 GitHub API 超时，请检查网络连接后重试。");
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (options.signal) options.signal.removeEventListener("abort", onExternalAbort);
  }
}

export async function verifyGitHubToken(ctx: GitHubWorkspaceContext): Promise<GitHubVerifyResult> {
  try {
    const res = await githubFetch(ctx, "/user");
    const user = asRecord(res.data);
    const login = typeof user.login === "string" ? user.login.trim() : "";
    const id = user.id !== undefined && user.id !== null ? String(user.id) : undefined;
    const name = typeof user.name === "string" && user.name.trim() ? user.name.trim() : undefined;
    const avatarUrl = typeof user.avatar_url === "string" && user.avatar_url.trim() ? user.avatar_url.trim() : undefined;
    if (!login || !id) {
      return { ok: false, message: "GitHub 返回了无效的用户信息，请检查 API 地址和令牌。" };
    }
    ctx.patchEndpointConfig?.({
      githubLogin: login,
      ...(avatarUrl ? { githubAvatarUrl: avatarUrl } : {}),
    });
    if (res.scopes.length > 0 && ctx.saveSecrets) {
      await ctx.saveSecrets({ githubTokenScopes: res.scopes.join(",") }).catch(() => {});
    }
    return {
      ok: true,
      id,
      login,
      name,
      avatarUrl,
      scopes: res.scopes,
      message: `已连接 GitHub 账号 @${login}${name ? `（${name}）` : ""}${res.scopes.length ? ` · 权限：${res.scopes.join(", ")}` : ""}`,
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function listGitHubRepos(
  ctx: GitHubWorkspaceContext,
  options: {
    perPage?: number;
    page?: number;
    query?: string;
  } = {},
): Promise<GitHubRepoSummary[]> {
  const perPage = Math.max(1, Math.min(100, Math.floor(options.perPage ?? 60)));
  const page = Math.max(1, Math.floor(options.page ?? 1));
  const res = await githubFetch(
    ctx,
    `/user/repos?sort=updated&direction=desc&affiliation=owner,collaborator,organization_member&per_page=${perPage}&page=${page}`,
  );
  const rows = Array.isArray(res.data) ? res.data : [];
  const q = options.query?.trim().toLowerCase() ?? "";
  const out: GitHubRepoSummary[] = [];
  for (const item of rows) {
    const obj = asRecord(item);
    const fullName = String(obj.full_name ?? "").trim();
    if (!fullName) continue;
    const ownerObj = asRecord(obj.owner);
    const description = typeof obj.description === "string" && obj.description.trim()
      ? obj.description.trim()
      : undefined;
    if (q && !fullName.toLowerCase().includes(q) && !(description?.toLowerCase().includes(q))) {
      continue;
    }
    out.push({
      fullName,
      owner: String(ownerObj.login ?? fullName.split("/")[0] ?? ""),
      name: String(obj.name ?? fullName.split("/")[1] ?? ""),
      private: Boolean(obj.private),
      ...(description ? { description } : {}),
      htmlUrl: String(obj.html_url ?? ""),
      ...(typeof obj.default_branch === "string" ? { defaultBranch: obj.default_branch } : {}),
      openIssuesCount: Number(obj.open_issues_count ?? 0),
      ...(typeof obj.updated_at === "string" ? { updatedAt: obj.updated_at } : {}),
    });
  }
  return out;
}

export async function listGitHubIssues(
  ctx: GitHubWorkspaceContext,
  options: {
    repo: string;
    state?: "open" | "closed" | "all";
    labels?: string[];
    since?: string;
    perPage?: number;
    includePullRequests?: boolean;
    etag?: string;
    signal?: AbortSignal;
  },
): Promise<{ notModified: boolean; etag?: string; items: GitHubIssueSummary[] }> {
  const slug = parseGitHubRepoSlug(options.repo);
  const qs = new URLSearchParams();
  qs.set("state", options.state ?? "open");
  qs.set("sort", "updated");
  qs.set("direction", "desc");
  qs.set("per_page", String(Math.max(1, Math.min(100, Math.floor(options.perPage ?? 30)))));
  if (options.labels?.length) qs.set("labels", options.labels.join(","));
  if (options.since?.trim()) qs.set("since", options.since.trim());

  const res = await githubFetch(ctx, `/repos/${slug}/issues?${qs.toString()}`, {
    etag: options.etag,
    signal: options.signal,
  });
  if (res.notModified) return { notModified: true, etag: res.etag ?? options.etag, items: [] };
  const rows = Array.isArray(res.data) ? res.data : [];
  let items = rows.map((row) => mapIssueSummary(row, slug));
  if (options.includePullRequests === false) {
    items = items.filter((item) => !item.isPullRequest);
  }
  return { notModified: false, etag: res.etag, items };
}

export async function listGitHubRepoComments(
  ctx: GitHubWorkspaceContext,
  options: {
    repo: string;
    since?: string;
    perPage?: number;
    etag?: string;
    signal?: AbortSignal;
  },
): Promise<{ notModified: boolean; etag?: string; items: GitHubCommentSummary[] }> {
  const slug = parseGitHubRepoSlug(options.repo);
  const qs = new URLSearchParams();
  qs.set("sort", "updated");
  qs.set("direction", "desc");
  qs.set("per_page", String(Math.max(1, Math.min(100, Math.floor(options.perPage ?? 30)))));
  if (options.since?.trim()) qs.set("since", options.since.trim());

  const res = await githubFetch(ctx, `/repos/${slug}/issues/comments?${qs.toString()}`, {
    etag: options.etag,
    signal: options.signal,
  });
  if (res.notModified) return { notModified: true, etag: res.etag ?? options.etag, items: [] };
  const rows = Array.isArray(res.data) ? res.data : [];
  const items = rows.map((row) => mapCommentSummary(row, slug));
  return { notModified: false, etag: res.etag, items };
}

export async function getGitHubIssue(
  ctx: GitHubWorkspaceContext,
  options: {
    repo: string;
    issueNumber: number;
    includeComments?: boolean;
    maxComments?: number;
  },
): Promise<{ issue: GitHubIssueSummary; comments: GitHubCommentSummary[] }> {
  const slug = parseGitHubRepoSlug(options.repo);
  const num = Math.floor(options.issueNumber);
  if (!Number.isFinite(num) || num <= 0) throw new Error("请提供有效的 Issue / PR 编号。");
  const res = await githubFetch(ctx, `/repos/${slug}/issues/${num}`);
  const issue = mapIssueSummary(res.data, slug);
  let comments: GitHubCommentSummary[] = [];
  if (options.includeComments !== false && issue.commentsCount > 0) {
    const perPage = Math.max(1, Math.min(100, Math.floor(options.maxComments ?? 30)));
    const cRes = await githubFetch(ctx, `/repos/${slug}/issues/${num}/comments?per_page=${perPage}`);
    const rows = Array.isArray(cRes.data) ? cRes.data : [];
    comments = rows.map((r) => mapCommentSummary(r, slug, num));
  }
  return { issue, comments };
}

export async function getGitHubPullRequest(
  ctx: GitHubWorkspaceContext,
  options: {
    repo: string;
    pullNumber: number;
    includeFiles?: boolean;
    maxFiles?: number;
  },
): Promise<GitHubPullRequestDetail> {
  const slug = parseGitHubRepoSlug(options.repo);
  const num = Math.floor(options.pullNumber);
  if (!Number.isFinite(num) || num <= 0) throw new Error("请提供有效的 Pull Request 编号。");
  const res = await githubFetch(ctx, `/repos/${slug}/pulls/${num}`);
  const obj = asRecord(res.data);
  const user = asRecord(obj.user);
  const head = asRecord(obj.head);
  const base = asRecord(obj.base);
  const detail: GitHubPullRequestDetail = {
    id: Number(obj.id ?? 0),
    number: Number(obj.number ?? num),
    repo: slug,
    title: String(obj.title ?? ""),
    state: String(obj.state ?? "open"),
    draft: Boolean(obj.draft),
    merged: Boolean(obj.merged),
    authorLogin: String(user.login ?? ""),
    headRef: String(head.ref ?? ""),
    baseRef: String(base.ref ?? ""),
    labels: parseLabels(obj.labels),
    body: typeof obj.body === "string" ? obj.body : "",
    htmlUrl: String(obj.html_url ?? ""),
    additions: Number(obj.additions ?? 0),
    deletions: Number(obj.deletions ?? 0),
    changedFiles: Number(obj.changed_files ?? 0),
    createdAt: String(obj.created_at ?? ""),
    updatedAt: String(obj.updated_at ?? ""),
  };
  if (options.includeFiles !== false) {
    const perPage = Math.max(1, Math.min(100, Math.floor(options.maxFiles ?? 30)));
    const fRes = await githubFetch(ctx, `/repos/${slug}/pulls/${num}/files?per_page=${perPage}`);
    const rows = Array.isArray(fRes.data) ? fRes.data : [];
    detail.files = rows.map((item) => {
      const f = asRecord(item);
      const patch = typeof f.patch === "string" ? f.patch.slice(0, 4_000) : undefined;
      return {
        filename: String(f.filename ?? ""),
        status: String(f.status ?? ""),
        additions: Number(f.additions ?? 0),
        deletions: Number(f.deletions ?? 0),
        ...(patch ? { patch } : {}),
      };
    });
  }
  return detail;
}

export async function searchGitHubIssues(
  ctx: GitHubWorkspaceContext,
  options: {
    query: string;
    repo?: string;
    perPage?: number;
  },
): Promise<{ totalCount: number; items: GitHubIssueSummary[] }> {
  const cleanQuery = options.query.trim();
  if (!cleanQuery) throw new Error("请提供搜索关键词。");
  const fullQuery = options.repo?.trim()
    ? `${cleanQuery} repo:${parseGitHubRepoSlug(options.repo)}`
    : cleanQuery;
  const perPage = Math.max(1, Math.min(50, Math.floor(options.perPage ?? 20)));
  const res = await githubFetch(
    ctx,
    `/search/issues?q=${encodeURIComponent(fullQuery)}&sort=updated&order=desc&per_page=${perPage}`,
  );
  const obj = asRecord(res.data);
  const rawItems = Array.isArray(obj.items) ? obj.items : [];
  const fallbackRepo = options.repo?.trim() ? parseGitHubRepoSlug(options.repo) : "";
  return {
    totalCount: Number(obj.total_count ?? rawItems.length),
    items: rawItems.map((item) => mapIssueSummary(item, fallbackRepo)),
  };
}

function validCommentId(value: unknown): number | undefined {
  if (typeof value !== "number" && !(typeof value === "string" && /^[1-9]\d*$/.test(value))) return;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

async function recoverCreatedComment(
  ctx: GitHubWorkspaceContext, slug: string, issueNumber: number, body: string,
  receipt: Record<string, unknown>, location?: string,
): Promise<Record<string, unknown> | undefined> {
  const base = normalizeGitHubApiBaseUrl(ctx.endpoint.config.githubApiBaseUrl || ctx.endpoint.config.domain);
  const issuePath = `/repos/${slug}/issues/${issueNumber}`;
  const commentPath = `/repos/${slug}/issues/comments/`;
  // Never follow a server-supplied URL with account credentials. Derive the
  // read path locally and only use the receipt as an identity constraint.
  const expectedPrefix = new URL(base + commentPath);
  const numeric = validCommentId(location?.match(/\/(\d+)$/)?.[1]);
  const exactLocation = numeric && (location === expectedPrefix.href + numeric || location === expectedPrefix.pathname + numeric);
  const node = typeof receipt.node_id === "string" && receipt.node_id.trim() ? receipt.node_id : undefined;
  const check = await githubFetch(ctx, exactLocation ? commentPath + numeric : issuePath + "/comments?per_page=100",
    { redirect: "error" });
  // A fully empty receipt must stay unknown even if one identical comment
  // appears on the issue. The same author may post the same text twice.
  if (check.status !== 200 || (location && !exactLocation) || (!exactLocation && !node)) return;
  const rows = exactLocation ? [check.data] : Array.isArray(check.data) ? check.data : [];
  const matches = rows.map(asRecord).filter(row =>
    (!node || row.node_id === node) && (!exactLocation || validCommentId(row.id) === numeric));
  if (matches.length !== 1) return;
  const row = matches[0]!;
  const actor = validCommentId(asRecord(row.user).id);
  if (!actor || String(actor) !== ctx.endpoint.externalActorId || row.body !== body ||
      row.issue_url !== new URL(base + issuePath).href || !validCommentId(row.id)) return;
  return row;
}

export async function commentGitHubIssue(
  ctx: GitHubWorkspaceContext,
  options: {
    repo: string;
    issueNumber: number;
    body: string;
  },
): Promise<{ id: number; htmlUrl: string; body: string; authorLogin: string; createdAt: string }> {
  const slug = parseGitHubRepoSlug(options.repo);
  const num = Math.floor(options.issueNumber);
  if (!Number.isFinite(num) || num <= 0) throw new Error("请提供有效的 Issue / PR 编号。");
  const body = options.body.trim();
  if (!body) throw new Error("评论内容不能为空。");
  const res = await githubFetch(ctx, `/repos/${slug}/issues/${num}/comments`, {
    method: "POST",
    body: { body },
  });
  let obj = asRecord(res.data);
  if (res.status === 201 && !validCommentId(obj.id)) {
    try {
      obj = await recoverCreatedComment(ctx, slug, num, body, obj, res.location) ?? obj;
    } catch {
      // Readback failure does not imply that the original POST failed.
    }
  }
  const id = validCommentId(obj.id);
  if (!id) {
    throw new Error("GitHub 未返回有效评论 ID，结果未知，请先在原工单核实，避免重复提交。");
  }
  ctx.recordPostedItem?.(`comment:${id}`);
  const user = asRecord(obj.user);
  return {
    id,
    htmlUrl: String(obj.html_url ?? ""),
    body: typeof obj.body === "string" ? obj.body : body,
    authorLogin: String(user.login ?? ""),
    createdAt: String(obj.created_at ?? ""),
  };
}

export async function createGitHubIssue(
  ctx: GitHubWorkspaceContext,
  options: {
    repo: string;
    title: string;
    body?: string;
    labels?: string[];
  },
): Promise<{ id: number; number: number; htmlUrl: string; title: string }> {
  const slug = parseGitHubRepoSlug(options.repo);
  const title = options.title.trim();
  if (!title) throw new Error("Issue 标题不能为空。");
  const res = await githubFetch(ctx, `/repos/${slug}/issues`, {
    method: "POST",
    body: {
      title,
      ...(options.body?.trim() ? { body: options.body.trim() } : {}),
      ...(options.labels?.length ? { labels: options.labels } : {}),
    },
  });
  const obj = asRecord(res.data);
  const id = Number(obj.id ?? 0);
  if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(Number(obj.number)) || Number(obj.number) <= 0) {
    throw new Error("GitHub 未返回有效工单回执，请先在原仓库核实，避免重复提交。");
  }
  ctx.recordPostedItem?.(`issue:${id}`);
  return {
    id,
    number: Number(obj.number ?? 0),
    htmlUrl: String(obj.html_url ?? ""),
    title: String(obj.title ?? title),
  };
}

export async function inspectGhCliStatus(hostname = "github.com"): Promise<GhCliStatus> {
  try {
    const { stdout, stderr } = await execFileAsync("gh", ["auth", "status", "--hostname", hostname], {
      encoding: "utf8",
      timeout: 5_000,
    });
    const combined = `${stdout}\n${stderr}`;
    const loginMatch = combined.match(/Logged in to [^\s]+ account ([^\s(]+)/i)
      ?? combined.match(/account\s+([A-Za-z0-9_.-]+)/i);
    return {
      installed: true,
      authenticated: true,
      hostname,
      ...(loginMatch?.[1] ? { login: loginMatch[1].trim() } : {}),
      message: loginMatch?.[1] ? `本机 gh CLI 已登录 @${loginMatch[1].trim()}` : "本机 gh CLI 已登录",
    };
  } catch (err) {
    const errObj = err as { code?: string; stderr?: string | Buffer; stdout?: string | Buffer };
    if (errObj?.code === "ENOENT") {
      return { installed: false, authenticated: false, hostname, message: "未检测到 gh CLI" };
    }
    const combined = `${String(errObj?.stdout ?? "")}\n${String(errObj?.stderr ?? "")}`;
    // Older gh versions print auth status to stderr even on exit 0, or exit 1 when unauthenticated
    const loginMatch = combined.match(/Logged in to [^\s]+ account ([^\s(]+)/i);
    if (loginMatch?.[1]) {
      return {
        installed: true,
        authenticated: true,
        hostname,
        login: loginMatch[1].trim(),
        message: `本机 gh CLI 已登录 @${loginMatch[1].trim()}`,
      };
    }
    return {
      installed: true,
      authenticated: false,
      hostname,
      message: "已安装 gh CLI，但尚未登录（可先运行 gh auth login，或直接粘贴 PAT）",
    };
  }
}

export async function readGhCliToken(hostname = "github.com"): Promise<{ token: string; login?: string }> {
  const status = await inspectGhCliStatus(hostname);
  if (!status.installed) {
    throw new Error("未检测到本机 gh CLI，请直接粘贴 GitHub Personal Access Token。");
  }
  if (!status.authenticated) {
    throw new Error("本机 gh CLI 尚未登录，请先执行 `gh auth login`，或直接粘贴 GitHub Token。");
  }
  try {
    const { stdout } = await execFileAsync("gh", ["auth", "token", "--hostname", hostname], {
      encoding: "utf8",
      timeout: 5_000,
    });
    const token = stdout.trim();
    if (!token) {
      throw new Error("未能从 gh CLI 读取到有效 Token，请改用手动粘贴 PAT。");
    }
    return { token, ...(status.login ? { login: status.login } : {}) };
  } catch (err) {
    throw new Error(`从 gh CLI 读取令牌失败：${err instanceof Error ? err.message : String(err)}`);
  }
}
