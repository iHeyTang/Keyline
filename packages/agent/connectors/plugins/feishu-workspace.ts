import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { BundledConnectorContext, ConnectorSecretPayload, PlatformEndpoint } from "../types.ts";

export const DEFAULT_FEISHU_API_DOMAIN = "https://open.feishu.cn";
export const DEFAULT_LARK_API_DOMAIN = "https://open.larksuite.com";
const FEISHU_ACCOUNTS_BASE = "https://accounts.feishu.cn";
const LARK_ACCOUNTS_BASE = "https://accounts.larksuite.com";
const REQUEST_TIMEOUT_MS = 15_000;
const OAUTH_MAX_SESSIONS = 32;
const COMPLETED_OAUTH_TTL_MS = 30 * 60_000;

/**
 * Default read-only scopes recommended for reading/searching Feishu docs, wikis, and drive
 * using the existing bot's App ID via User OAuth.
 */
export const FEISHU_DEFAULT_DOCS_READ_SCOPES = [
  "docx:document:readonly",
  "wiki:wiki:readonly",
  "drive:drive:readonly",
  "search:docs:read",
] as const;

export type FeishuResourceKind = "docx" | "doc" | "wiki" | "sheet" | "bitable" | "file" | "folder" | "unknown";

export interface ParsedFeishuResourceRef {
  raw: string;
  kind: FeishuResourceKind;
  token: string;
  url?: string;
  regionHint?: "feishu" | "lark";
  tableId?: string;
  viewId?: string;
  sheetId?: string;
}

export interface FeishuDocReadOptions {
  urlOrToken: string;
  kind?: FeishuResourceKind | "auto";
  authMode?: FeishuAuthMode;
  maxChars?: number;
  /** Bitable: specific table_id to read (defaults to URL `?table=` when present). */
  tableId?: string;
  /** Bitable: specific view_id to apply view filtering & sorting (defaults to URL `?view=` when present). */
  viewId?: string;
  /** Spreadsheet: specific sheet_id to read (defaults to URL `?sheet=` when present). */
  sheetId?: string;
  /** Spreadsheet: A1 cell range (e.g. `A1:AZ200`). */
  range?: string;
  /** Bitable: API page size per request (1..500, default 500). */
  pageSize?: number;
  /** Bitable: max total records to auto-paginate in one call (1..2000, default 500 for single table). */
  maxRecords?: number;
  /** Bitable: pagination cursor from previous `meta.nextPageToken` to continue fetching beyond maxRecords. */
  pageToken?: string;
  /** Bitable: optional subset of column names to return. */
  fieldNames?: string[];
  /** Bitable: optional structured Feishu filter object (`{ conjunction, conditions }`). */
  filter?: Record<string, unknown>;
  /** Bitable: optional sort rules (`[{ field_name, desc }]`). */
  sort?: Array<{ field_name: string; desc?: boolean }>;
}

export type FeishuPermissionFailureReason =
  | "not_connected"
  | "app_scope_missing"
  | "user_oauth_required"
  | "user_scope_missing"
  | "doc_permission_denied"
  | "not_found"
  | "unsupported_type"
  | "api_error";

export interface FeishuPermissionGuidance {
  reason: FeishuPermissionFailureReason;
  code?: number;
  endpointId?: string;
  appId?: string;
  identityUsed?: "user" | "bot";
  missingScopes: string[];
  recommendedScopes: string[];
  authConsoleUrl?: string;
  canStartUserOAuth: boolean;
  message: string;
  nextSteps: string[];
  cardSnippet?: string;
}

export type FeishuAuthMode = "auto" | "user" | "bot";

export type FeishuWorkspaceContext = BundledConnectorContext;

export interface FeishuOAuthBeginInput {
  endpointId: string;
  appId: string;
  appSecret: string;
  apiDomain: string;
  accountsBaseUrl?: string;
  scopes?: string[];
  includeDefaultDocScopes?: boolean;
  agentId?: string;
  agentName?: string;
  label?: string;
}

export type FeishuOAuthBeginResult =
  | {
      ok: true;
      sessionId: string;
      endpointId: string;
      appId: string;
      isLark: boolean;
      verificationUri: string;
      userCode?: string;
      scopes: string[];
      expiresInSeconds: number;
      intervalSeconds: number;
    }
  | {
      ok: false;
      guidance: FeishuPermissionGuidance;
    };

export interface FeishuAuthorizedUserTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  refreshExpiresAt?: number;
  scopes: string[];
}

export type FeishuOAuthPollResult =
  | { status: "pending"; intervalSeconds: number }
  | { status: "success"; endpointId: string; appId: string; scopes: string[]; expiresAt: number; hasRefreshToken: boolean }
  | { status: "denied"; error: string }
  | { status: "expired"; error: string }
  | { status: "failed"; error: string };

interface ActiveFeishuOAuthSession {
  sessionId: string;
  endpointId: string;
  appId: string;
  appSecret: string;
  apiDomain: string;
  accountsBase: string;
  isLark: boolean;
  deviceCode: string;
  requestedScopes: string[];
  intervalSeconds: number;
  expiresAt: number;
}

interface CompletedFeishuOAuthSession {
  result: Extract<FeishuOAuthPollResult, { status: "success" }>;
  expiresAt: number;
}

export interface FeishuDocumentReadResult {
  ok: true;
  endpointId: string;
  appId: string;
  identityUsed: "user" | "bot";
  kind: FeishuResourceKind;
  token: string;
  title?: string;
  url?: string;
  wikiNode?: {
    spaceId?: string;
    nodeToken: string;
    objType: string;
    objToken: string;
    title?: string;
  };
  content: string;
  truncated: boolean;
  totalChars: number;
  meta?: Record<string, unknown>;
}

export interface FeishuActionFailureResult {
  ok: false;
  guidance: FeishuPermissionGuidance;
}

export type FeishuDocReadResponse = FeishuDocumentReadResult | FeishuActionFailureResult;

export interface FeishuDocSearchItem {
  token: string;
  type: string;
  title: string;
  url?: string;
  ownerId?: string;
}

export type FeishuDocSearchResponse =
  | {
      ok: true;
      endpointId: string;
      appId: string;
      identityUsed: "user" | "bot";
      query: string;
      hasMore: boolean;
      total?: number;
      items: FeishuDocSearchItem[];
    }
  | FeishuActionFailureResult;

export type FeishuWikiListResponse =
  | {
      ok: true;
      endpointId: string;
      appId: string;
      identityUsed: "user" | "bot";
      mode: "spaces" | "nodes";
      spaceId?: string;
      hasMore: boolean;
      items: Array<{
        spaceId?: string;
        nodeToken?: string;
        objToken?: string;
        objType?: string;
        title: string;
        description?: string;
        hasChild?: boolean;
      }>;
    }
  | FeishuActionFailureResult;

export type FeishuDriveListResponse =
  | {
      ok: true;
      endpointId: string;
      appId: string;
      identityUsed: "user" | "bot";
      folderToken?: string;
      hasMore: boolean;
      items: Array<{
        token: string;
        name: string;
        type: string;
        url?: string;
        modifiedTime?: string;
      }>;
    }
  | FeishuActionFailureResult;

export interface FeishuBitableFieldMeta {
  fieldId: string;
  fieldName: string;
  type: number;
  uiType?: string;
  isPrimary?: boolean;
  options?: string[];
}

export interface FeishuBitableStructuredRecord {
  recordId: string;
  fields: Record<string, unknown>;
  createdTime?: number;
  lastModifiedTime?: number;
  recordUrl?: string;
}

export interface FeishuBitableInspectOptions {
  urlOrToken: string;
  tableId?: string;
  viewId?: string;
  authMode?: FeishuAuthMode;
  sampleCount?: number;
}

export type FeishuBitableInspectResponse =
  | {
      ok: true;
      endpointId: string;
      appId: string;
      identityUsed: "user" | "bot";
      appToken: string;
      title?: string;
      url?: string;
      activeTableId: string;
      activeTableName?: string;
      activeViewId?: string;
      activeViewName?: string;
      tables: Array<{ tableId: string; name: string; revision?: number }>;
      views: Array<{ viewId: string; viewName: string; viewType?: string }>;
      fields: FeishuBitableFieldMeta[];
      sampleRecords: FeishuBitableStructuredRecord[];
    }
  | FeishuActionFailureResult;

export interface FeishuBitableListRecordsOptions {
  urlOrToken: string;
  tableId?: string;
  viewId?: string;
  authMode?: FeishuAuthMode;
  pageSize?: number;
  maxRecords?: number;
  pageToken?: string;
  fieldNames?: string[];
  filter?: Record<string, unknown>;
  sort?: Array<{ field_name: string; desc?: boolean }>;
}

export type FeishuBitableListRecordsResponse =
  | {
      ok: true;
      endpointId: string;
      appId: string;
      identityUsed: "user" | "bot";
      appToken: string;
      tableId: string;
      tableName?: string;
      title?: string;
      url?: string;
      viewId?: string;
      total?: number;
      hasMore: boolean;
      nextPageToken?: string;
      records: FeishuBitableStructuredRecord[];
    }
  | FeishuActionFailureResult;

export interface FeishuBitableUpdateRecordOptions {
  urlOrToken: string;
  tableId?: string;
  recordId: string;
  fields: Record<string, unknown>;
  authMode?: FeishuAuthMode;
  /** Used only by the reviewed action path, after resource resolution and token refresh. */
  beforeDispatch?: (appToken:string, tableId:string, recordId:string) => void;
  /** Verify identifiers before converting people or attachments into display labels. */
  verifyReadback?: (fields:Record<string,unknown>) => void;
}

export type FeishuBitableWriteRecordResponse =
  | {
      ok: true;
      endpointId: string;
      appId: string;
      identityUsed: "user" | "bot";
      appToken: string;
      tableId: string;
      recordId: string;
      fields: Record<string, unknown>;
      recordUrl?: string;
    }
  | FeishuActionFailureResult;

export interface FeishuBitableCreateRecordOptions {
  urlOrToken: string;
  tableId?: string;
  fields: Record<string, unknown>;
  authMode?: FeishuAuthMode;
}

export interface FeishuDocCommentOptions {
  urlOrToken: string;
  fileType?: "doc" | "docx" | "sheet" | "file" | "slides";
  content: string;
  authMode?: FeishuAuthMode;
}

export type FeishuDocCommentResponse =
  | {
      ok: true;
      endpointId: string;
      appId: string;
      identityUsed: "user" | "bot";
      token: string;
      fileType: string;
      commentId?: string;
      replyId?: string;
    }
  | FeishuActionFailureResult;

export interface LarkCliStatus {
  installed: boolean;
  path?: string;
  configPath: string;
  configuredForThisApp: boolean;
  profileName?: string;
}

export interface LarkCliSyncResult {
  ok: true;
  alreadySynced?: boolean;
  configPath: string;
  profileName: string;
  appId: string;
  brand: "feishu" | "lark";
  domain: string;
  cliInstalled: boolean;
  cliPath?: string;
  note?: string;
  nextSteps: string[];
}

export interface LarkCliSyncCheckResult {
  alreadySynced: boolean;
  configPath: string;
  profileName: string;
  appId: string;
  brand: "feishu" | "lark";
  domain: string;
  cliInstalled: boolean;
  cliPath?: string;
}

const tenantTokenCache = new Map<string, { token: string; expiresAt: number }>();

export function normalizeFeishuApiDomain(domain?: string): string {
  const raw = (domain ?? "").trim();
  if (!raw) return DEFAULT_FEISHU_API_DOMAIN;
  if (raw.toLowerCase() === "feishu") return DEFAULT_FEISHU_API_DOMAIN;
  if (raw.toLowerCase() === "lark") return DEFAULT_LARK_API_DOMAIN;
  return raw.replace(/\/+$/, "");
}

export function isLarkDomain(domain?: string): boolean {
  const normalized = normalizeFeishuApiDomain(domain).toLowerCase();
  return normalized.includes("larksuite.com");
}

export function resolveFeishuAccountsBase(apiDomain: string, explicitBase?: string): string {
  const cleanExplicit = (explicitBase ?? "").trim().replace(/\/+$/, "");
  if (cleanExplicit) return cleanExplicit;
  return isLarkDomain(apiDomain) ? LARK_ACCOUNTS_BASE : FEISHU_ACCOUNTS_BASE;
}

export function resolveFeishuConsoleOrigin(apiDomain: string): string {
  const normalized = normalizeFeishuApiDomain(apiDomain);
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/i.test(normalized)) {
    return isLarkDomain(normalized) ? DEFAULT_LARK_API_DOMAIN : DEFAULT_FEISHU_API_DOMAIN;
  }
  return normalized;
}

export function buildFeishuAppAuthUrl(apiDomain: string, appId: string, scopes: readonly string[]): string {
  const origin = resolveFeishuConsoleOrigin(apiDomain);
  const cleanScopes = [...new Set(scopes.map((s) => s.trim()).filter(Boolean))];
  const qs = cleanScopes.length > 0
    ? `?q=${encodeURIComponent(cleanScopes.join(","))}&op_from=openapi`
    : "";
  return `${origin}/app/${encodeURIComponent(appId)}/auth${qs}`;
}

export function buildFeishuActionCardSnippet(card: {
  title: string;
  description?: string;
  badge?: string;
  actions: Array<{ label: string; href: string; tone?: "primary" | "secondary" }>;
}): string {
  return `\`\`\`keyline-card\n${JSON.stringify({ type: "action", ...card })}\n\`\`\``;
}

export function parseFeishuResourceRef(
  rawInput: string,
  explicitKind?: FeishuResourceKind | "auto",
): ParsedFeishuResourceRef | null {
  const raw = rawInput.trim();
  if (!raw) return null;

  const overrideKind = explicitKind && explicitKind !== "auto" ? explicitKind : undefined;

  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      const host = parsed.hostname.toLowerCase();
      const regionHint: "feishu" | "lark" | undefined = host.includes("larksuite.com")
        ? "lark"
        : (host.includes("feishu.cn") || host.includes("larkoffice.com") ? "feishu" : undefined);
      const tableId = parsed.searchParams.get("table")?.trim() || undefined;
      const viewId = parsed.searchParams.get("view")?.trim() || undefined;
      const sheetId = parsed.searchParams.get("sheet")?.trim() || undefined;
      const queryExtras = {
        ...(tableId ? { tableId } : {}),
        ...(viewId ? { viewId } : {}),
        ...(sheetId ? { sheetId } : {}),
      };
      const segments = parsed.pathname.split("/").filter(Boolean);
      const extractAfter = (marker: string): string | undefined => {
        const idx = segments.findIndex((s) => s.toLowerCase() === marker);
        if (idx >= 0 && segments[idx + 1]) return segments[idx + 1]!.trim();
        return undefined;
      };

      const docxToken = extractAfter("docx");
      if (docxToken) return { raw, kind: overrideKind ?? "docx", token: docxToken, url: raw, regionHint, ...queryExtras };
      const wikiToken = extractAfter("wiki");
      if (wikiToken) return { raw, kind: overrideKind ?? "wiki", token: wikiToken, url: raw, regionHint, ...queryExtras };
      const docToken = extractAfter("docs");
      if (docToken) return { raw, kind: overrideKind ?? "doc", token: docToken, url: raw, regionHint, ...queryExtras };
      const sheetToken = extractAfter("sheets");
      if (sheetToken) return { raw, kind: overrideKind ?? "sheet", token: sheetToken, url: raw, regionHint, ...queryExtras };
      const baseToken = extractAfter("base");
      if (baseToken) return { raw, kind: overrideKind ?? "bitable", token: baseToken, url: raw, regionHint, ...queryExtras };
      const fileToken = extractAfter("file");
      if (fileToken) return { raw, kind: overrideKind ?? "file", token: fileToken, url: raw, regionHint, ...queryExtras };
      const folderToken = extractAfter("folder");
      if (folderToken) return { raw, kind: overrideKind ?? "folder", token: folderToken, url: raw, regionHint, ...queryExtras };

      const lastSegment = segments[segments.length - 1]?.trim();
      if (lastSegment && /^[a-zA-Z0-9_-]{8,128}$/.test(lastSegment)) {
        return { raw, kind: overrideKind ?? inferKindFromToken(lastSegment), token: lastSegment, url: raw, regionHint, ...queryExtras };
      }
      return null;
    } catch {
      return null;
    }
  }

  const cleanToken = raw.replace(/^\/+/, "").split(/[?#]/)[0]?.trim() ?? "";
  if (!cleanToken || !/^[a-zA-Z0-9_-]{6,128}$/.test(cleanToken)) {
    return null;
  }
  return {
    raw,
    kind: overrideKind ?? inferKindFromToken(cleanToken),
    token: cleanToken,
  };
}

function inferKindFromToken(token: string): FeishuResourceKind {
  const lower = token.toLowerCase();
  if (lower.startsWith("dox")) return "docx";
  if (lower.startsWith("doc")) return "doc";
  if (lower.startsWith("wik")) return "wiki";
  if (lower.startsWith("sht")) return "sheet";
  if (lower.startsWith("bas")) return "bitable";
  if (lower.startsWith("fld")) return "folder";
  if (lower.startsWith("box")) return "file";
  return "docx";
}

function extractScopesFromErrorPayload(data: Record<string, unknown>, fallbackScopes: readonly string[]): string[] {
  const found = new Set<string>();
  const errObj = data.error && typeof data.error === "object"
    ? (data.error as Record<string, unknown>)
    : undefined;
  const violations = Array.isArray(errObj?.permission_violations)
    ? (errObj.permission_violations as Array<Record<string, unknown>>)
    : [];
  for (const item of violations) {
    if (typeof item?.subject === "string" && item.subject.trim()) {
      found.add(item.subject.trim());
    }
  }
  if (found.size === 0) {
    const msg = `${typeof data.msg === "string" ? data.msg : ""} ${typeof data.error_description === "string" ? data.error_description : ""}`;
    const bracketMatches = msg.match(/\[([a-z0-9:._,\s-]+)\]/gi) ?? [];
    for (const rawBracket of bracketMatches) {
      const inner = rawBracket.slice(1, -1);
      for (const part of inner.split(/[,\s]+/)) {
        const s = part.trim();
        if (s.includes(":") && /^[a-z0-9:._-]+$/i.test(s)) {
          found.add(s);
        }
      }
    }
  }
  if (found.size === 0) {
    for (const s of fallbackScopes) found.add(s);
  }
  return [...found];
}

function extractHelpUrlFromErrorPayload(data: Record<string, unknown>): string | undefined {
  const errObj = data.error && typeof data.error === "object"
    ? (data.error as Record<string, unknown>)
    : undefined;
  const helps = Array.isArray(errObj?.helps) ? (errObj.helps as Array<Record<string, unknown>>) : [];
  for (const h of helps) {
    if (typeof h?.url === "string" && /^https?:\/\//i.test(h.url.trim())) {
      return h.url.trim();
    }
  }
  const msg = typeof data.msg === "string" ? data.msg : "";
  const match = /https:\/\/open\.(?:feishu\.cn|larksuite\.com)\/app\/[^\s"'）)]+/i.exec(msg);
  return match?.[0];
}

export function classifyFeishuApiError(params: {
  httpStatus: number;
  data: Record<string, unknown>;
  endpointId?: string;
  appId?: string;
  apiDomain: string;
  identityUsed: "user" | "bot";
  hasUserOAuth: boolean;
  requiredScopes: readonly string[];
  actionLabel?: string;
}): FeishuPermissionGuidance {
  const code = typeof params.data.code === "number" ? params.data.code : undefined;
  const msg = typeof params.data.msg === "string" && params.data.msg.trim()
    ? params.data.msg.trim()
    : (typeof params.data.error_description === "string" && params.data.error_description.trim()
      ? params.data.error_description.trim()
      : `HTTP ${params.httpStatus}`);
  const errKey = typeof params.data.error === "string" ? params.data.error.trim().toLowerCase() : "";
  const recommendedScopes = [...new Set([...params.requiredScopes, ...FEISHU_DEFAULT_DOCS_READ_SCOPES])];
  const appId = params.appId?.trim();

  // 99991672: App itself has not enabled the required OpenAPI scope(s) in Feishu Developer Console
  // 230027: IM service-level "Lack of necessary permissions" (e.g. missing im:message.group_msg, unpublished version,
  //         bot vs user identity scope mismatch, or external group restriction — Feishu omits permission_violations)
  if (
    code === 99991672
    || code === 230027
    || errKey === "invalid_scope"
    || /access denied\.?\s*one of the following scopes is required/i.test(msg)
    || /required one of these privileges/i.test(msg)
    || /lack of necessary permissions/i.test(msg)
  ) {
    const isIm230027 = code === 230027 || /lack of necessary permissions/i.test(msg);
    const fallbackScopes = params.requiredScopes.length > 0
      ? params.requiredScopes
      : (isIm230027 ? ["im:message:readonly", "im:message.group_msg"] : []);
    const missingScopes = extractScopesFromErrorPayload(params.data, fallbackScopes);
    const consoleUrl = extractHelpUrlFromErrorPayload(params.data)
      ?? (appId ? buildFeishuAppAuthUrl(params.apiDomain, appId, missingScopes) : undefined);
    const scopeListText = missingScopes.join("、");
    const canOfferUserOAuth = isIm230027 && params.identityUsed === "bot" && !params.hasUserOAuth;
    const cardSnippet = consoleUrl
      ? buildFeishuActionCardSnippet({
          title: isIm230027 ? "检查并开通飞书群消息读取权限" : "为现有飞书机器人开通文档权限",
          description: isIm230027
            ? `复用当前已接入应用${appId ? `（${appId}）` : ""}，确认「应用身份」已开通「${scopeListText}」且新版本已发布上线（如已开通用户态权限，也可直接做个人扫码授权），无需新建机器人。`
            : `复用当前已接入应用${appId ? `（${appId}）` : ""}，开通权限「${scopeListText}」并发布新版本即可生效，无需新建机器人。`,
          badge: "权限引导",
          actions: [
            { label: "前往飞书后台一键开通权限", href: consoleUrl, tone: "primary" },
          ],
        })
      : undefined;
    return {
      reason: "app_scope_missing",
      ...(code !== undefined ? { code } : {}),
      ...(params.endpointId ? { endpointId: params.endpointId } : {}),
      ...(appId ? { appId } : {}),
      identityUsed: params.identityUsed,
      missingScopes,
      recommendedScopes,
      ...(consoleUrl ? { authConsoleUrl: consoleUrl } : {}),
      canStartUserOAuth: canOfferUserOAuth,
      message: isIm230027
        ? `飞书 IM 接口返回 230027（权限不足，未返回具体缺失项）。请核对现有应用${appId ? `（${appId}）` : ""}的「应用身份」是否已开通 ${scopeListText} 并发布新版本生效；若应用已开用户态权限（如 im:message.group_msg:get_as_user），可当轮发起个人身份授权改用用户态读取，同时确认目标群非受限外部群。`
        : `当前已接入的飞书机器人${appId ? `（${appId}）` : ""}尚未开通以下应用权限：${scopeListText}。只需在现有应用里勾选开通并发布版本即可，无需新建机器人。`,
      nextSteps: isIm230027
        ? [
            consoleUrl
              ? `点击上方卡片或打开链接，在现有应用${appId ? `（${appId}）` : ""}的「应用身份权限」确认已开通：${scopeListText}，并核查「版本管理与发布」中最新权限版本已上线（敏感权限需审批通过）。`
              : `在飞书开放平台打开现有应用${appId ? `（${appId}）` : ""}的「应用身份权限」，确认已开通 ${scopeListText} 并发布新版本。`,
            "若仅开通了用户态权限（如 im:message.group_msg:get_as_user），可当轮调用 `feishu_oauth_begin` 或 `lark-cli auth login --no-wait --json` 完成个人授权后改用用户身份读取。",
            "刚发布版本后请刷新 token 再试；若仍持续返回 230027，核查目标群是否为含外部租户成员的外部群。",
          ]
        : [
            consoleUrl
              ? `点击上方卡片或打开链接，在现有应用${appId ? `（${appId}）` : ""}的「权限管理」页开通：${scopeListText}。`
              : `在飞书开放平台打开现有应用${appId ? `（${appId}）` : ""}的「权限管理」，搜索并开通：${scopeListText}。`,
            "在「版本管理与发布」中创建并发布新版本（企业自建应用通常即时生效或由管理员审批后生效）。",
            "权限生效后，直接告诉我继续读取即可；若需读取你个人的私有文档或知识库，届时可在对话中扫码做一次个人身份授权。",
          ],
      ...(cardSnippet ? { cardSnippet } : {}),
    };
  }

  // 99991679: User identity token lacks user-consented scope; 99991668/99991677/20005: user token invalid/expired
  if (
    code === 99991679
    || code === 99991668
    || code === 99991669
    || code === 99991677
    || code === 20005
    || (params.identityUsed === "user" && params.httpStatus === 401)
  ) {
    const missingScopes = code === 99991679
      ? extractScopesFromErrorPayload(params.data, params.requiredScopes)
      : [...params.requiredScopes];
    const isScopeConsent = code === 99991679;
    return {
      reason: isScopeConsent ? "user_scope_missing" : "user_oauth_required",
      ...(code !== undefined ? { code } : {}),
      ...(params.endpointId ? { endpointId: params.endpointId } : {}),
      ...(appId ? { appId } : {}),
      identityUsed: params.identityUsed,
      missingScopes,
      recommendedScopes: [...new Set([...missingScopes, ...recommendedScopes])],
      canStartUserOAuth: true,
      message: isScopeConsent
        ? `当前飞书个人授权缺少所需权限（${missingScopes.join("、")}），复用现有机器人${appId ? `（${appId}）` : ""}重新扫码授权即可，无需新建机器人。`
        : `飞书个人身份授权（User OAuth）已失效或尚未完成，复用现有机器人${appId ? `（${appId}）` : ""}发起一次对话内扫码授权即可，无需新建机器人。`,
      nextSteps: [
        `请直接调用 \`feishu_oauth_begin\`（复用现有 endpointId${params.endpointId ? `=${params.endpointId}` : ""}），在对话中向用户展示扫码授权卡片。`,
        "用户用手机飞书扫码确认后，重新执行本次文档操作即可。",
      ],
    };
  }

  // 1770032 / 131006 / 1254040 / 99991671 / HTTP 403: No permission on the specific document/space
  if (
    code === 1770032
    || code === 131006
    || code === 1254040
    || code === 99991671
    || params.httpStatus === 403
    || /forbid|no\s+permission|permission\s+denied/i.test(msg)
  ) {
    if (params.identityUsed === "bot" && !params.hasUserOAuth) {
      return {
        reason: "doc_permission_denied",
        ...(code !== undefined ? { code } : {}),
        ...(params.endpointId ? { endpointId: params.endpointId } : {}),
        ...(appId ? { appId } : {}),
        identityUsed: "bot",
        missingScopes: [],
        recommendedScopes,
        canStartUserOAuth: true,
        message: `当前是以机器人身份读取，但这篇飞书文档未单独分享给机器人${appId ? `（${appId}）` : ""}。建议复用当前机器人做一次个人身份扫码授权（User OAuth），授权后即可直接读取你有权查看的全部飞书文档和知识库，无需新建机器人。`,
        nextSteps: [
          `推荐：调用 \`feishu_oauth_begin\`（复用现有 endpointId${params.endpointId ? `=${params.endpointId}` : ""}），让用户在对话里扫码授权个人读取权限。`,
          "备选：如果不想授权个人身份，也可以在飞书中将这篇文档单独分享给该机器人后重试。",
        ],
      };
    }
    return {
      reason: "doc_permission_denied",
      ...(code !== undefined ? { code } : {}),
      ...(params.endpointId ? { endpointId: params.endpointId } : {}),
      ...(appId ? { appId } : {}),
      identityUsed: params.identityUsed,
      missingScopes: [],
      recommendedScopes,
      canStartUserOAuth: false,
      message: params.identityUsed === "user"
        ? `已使用你的飞书账号身份访问，但仍无权查看该文档（${msg}）。可能是尚未获得该文档协作者权限，或属于未打通的外部企业文档。`
        : `机器人无权访问该文档（${msg}），请在飞书确认文档权限，或改为在个人会话中授权后访问。`,
      nextSteps: [
        "在飞书中向文档所有者申请「可阅读」权限后重试。",
        "如这是跨企业或仅浏览器登录态可见的页面，可征得用户确认后再用内置浏览器打开。",
      ],
    };
  }

  // 1770002 / 131005 / HTTP 404: Not found
  if (code === 1770002 || code === 131005 || params.httpStatus === 404 || /not\s*found|not\s*exist/i.test(msg)) {
    return {
      reason: "not_found",
      ...(code !== undefined ? { code } : {}),
      ...(params.endpointId ? { endpointId: params.endpointId } : {}),
      ...(appId ? { appId } : {}),
      identityUsed: params.identityUsed,
      missingScopes: [],
      recommendedScopes,
      canStartUserOAuth: false,
      message: `未找到对应的飞书文档或知识库节点（${msg}），请核对链接是否完整、文档是否已删除，或是否选错了国内版飞书 / 国际版 Lark。`,
      nextSteps: [
        "核对文档链接或 token 是否准确。",
        "确认该文档与当前连接器同属飞书国内版或 Lark 国际版。",
      ],
    };
  }

  return {
    reason: "api_error",
    ...(code !== undefined ? { code } : {}),
    ...(params.endpointId ? { endpointId: params.endpointId } : {}),
    ...(appId ? { appId } : {}),
    identityUsed: params.identityUsed,
    missingScopes: [],
    recommendedScopes,
    canStartUserOAuth: false,
    message: `${params.actionLabel ?? "调用飞书接口"}失败${code !== undefined ? ` (code=${code})` : ""}：${msg}`,
    nextSteps: [
      "检查飞书连接状态与应用配置，必要时可重试或查看飞书开放平台错误说明。",
    ],
  };
}

async function fetchJsonWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<{ status: number; ok: boolean; data: Record<string, unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text.trim()) {
      try {
        const raw = JSON.parse(text);
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          parsed = raw as Record<string, unknown>;
        }
      } catch {
        parsed = { msg: text.slice(0, 400) };
      }
    }
    return { status: res.status, ok: res.ok, data: parsed };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("请求飞书开放平台超时，请检查网络连接后重试。");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function getFeishuAppCredentials(ctx: Pick<FeishuWorkspaceContext, "endpoint" | "secrets">): {
  appId: string;
  appSecret: string;
  apiDomain: string;
  accountsBase: string;
} {
  const appId = (ctx.secrets.appId || ctx.endpoint.externalAppId || "").trim();
  const appSecret = (ctx.secrets.appSecret || "").trim();
  const apiDomain = normalizeFeishuApiDomain(ctx.endpoint.config.domain);
  const accountsBase = resolveFeishuAccountsBase(apiDomain, ctx.endpoint.config.oauthBaseUrl || ctx.endpoint.config.authBaseUrl);
  if (!appId || !appSecret) {
    throw new Error("当前飞书连接缺少 App ID 或 App Secret，请在伙伴外部渠道配置中检查凭证。");
  }
  return { appId, appSecret, apiDomain, accountsBase };
}

async function fetchFeishuTenantAccessToken(ctx: FeishuWorkspaceContext): Promise<string> {
  const { appId, appSecret, apiDomain } = getFeishuAppCredentials(ctx);
  const cacheKey = `${apiDomain}::${appId}`;
  const cached = tenantTokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 120_000) {
    return cached.token;
  }
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const res = await fetchJsonWithTimeout(fetchImpl, `${apiDomain}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const token = typeof res.data.tenant_access_token === "string" ? res.data.tenant_access_token.trim() : "";
  if (!res.ok || (res.data.code !== undefined && res.data.code !== 0) || !token) {
    const msg = typeof res.data.msg === "string" ? res.data.msg : `HTTP ${res.status}`;
    throw new Error(`获取飞书 tenant_access_token 失败：${msg}`);
  }
  const expireSec = typeof res.data.expire === "number" && res.data.expire > 60 ? res.data.expire : 7200;
  tenantTokenCache.set(cacheKey, {
    token,
    expiresAt: Date.now() + expireSec * 1000,
  });
  return token;
}

export function clearFeishuTenantTokenCache() {
  tenantTokenCache.clear();
}

export function parseStoredUserOAuthState(
  endpoint: PlatformEndpoint,
  secrets: ConnectorSecretPayload,
  now = Date.now(),
): {
  authorized: boolean;
  hasAccessToken: boolean;
  hasRefreshToken: boolean;
  tokenExpired: boolean;
  expiresAt?: number;
  authorizedAt?: number;
  scopes: string[];
} {
  const accessToken = (secrets.userAccessToken ?? "").trim();
  const refreshToken = (secrets.userRefreshToken ?? "").trim();
  const rawExpires = Number(secrets.userAccessTokenExpiresAt ?? "");
  const expiresAt = Number.isFinite(rawExpires) && rawExpires > 0 ? rawExpires : undefined;
  const rawRefreshExpires = Number(secrets.userRefreshTokenExpiresAt ?? "");
  const refreshExpiresAt = Number.isFinite(rawRefreshExpires) && rawRefreshExpires > 0 ? rawRefreshExpires : undefined;
  const refreshValid = Boolean(refreshToken) && (!refreshExpiresAt || refreshExpiresAt > now + 60_000);
  const accessValid = Boolean(accessToken) && (!expiresAt || expiresAt > now + 120_000);
  const tokenExpired = Boolean(accessToken) && Boolean(expiresAt) && expiresAt! <= now + 120_000;
  const scopesFromSecret = (secrets.userOAuthScopes ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const scopesFromConfig = Array.isArray(endpoint.config.userOAuthScopes)
    ? endpoint.config.userOAuthScopes.map((s) => s.trim()).filter(Boolean)
    : [];
  const scopes = [...new Set(scopesFromSecret.length > 0 ? scopesFromSecret : scopesFromConfig)];
  return {
    authorized: accessValid || refreshValid,
    hasAccessToken: Boolean(accessToken),
    hasRefreshToken: Boolean(refreshToken),
    tokenExpired,
    ...(expiresAt ? { expiresAt } : {}),
    ...(typeof endpoint.config.userOAuthAuthorizedAt === "number" ? { authorizedAt: endpoint.config.userOAuthAuthorizedAt } : {}),
    scopes,
  };
}

async function refreshFeishuUserAccessToken(ctx: FeishuWorkspaceContext): Promise<string | null> {
  const refreshToken = (ctx.secrets.userRefreshToken ?? "").trim();
  if (!refreshToken) return null;
  const { appId, appSecret, apiDomain } = getFeishuAppCredentials(ctx);
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const res = await fetchJsonWithTimeout(fetchImpl, `${apiDomain}/open-apis/authen/v2/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      client_id: appId,
      client_secret: appSecret,
      refresh_token: refreshToken,
    }),
  });
  const payload = (res.data.data && typeof res.data.data === "object"
    ? (res.data.data as Record<string, unknown>)
    : res.data);
  const nextAccess = typeof payload.access_token === "string" ? payload.access_token.trim() : "";
  if (!res.ok || (typeof res.data.code === "number" && res.data.code !== 0) || !nextAccess) {
    return null;
  }
  const nextRefresh = typeof payload.refresh_token === "string" && payload.refresh_token.trim()
    ? payload.refresh_token.trim()
    : refreshToken;
  const expiresInSec = Number(payload.expires_in ?? 7200);
  const expiresAt = Date.now() + (Number.isFinite(expiresInSec) && expiresInSec > 60 ? expiresInSec : 7200) * 1000;
  const refreshExpiresInSec = Number(payload.refresh_token_expires_in ?? payload.refresh_expires_in ?? 0);
  const refreshExpiresAt = Number.isFinite(refreshExpiresInSec) && refreshExpiresInSec > 60
    ? Date.now() + refreshExpiresInSec * 1000
    : undefined;
  const scopeStr = typeof payload.scope === "string" && payload.scope.trim()
    ? payload.scope.trim()
    : (ctx.secrets.userOAuthScopes ?? "");
  const scopes = scopeStr.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);

  await ctx.saveSecrets({
    userAccessToken: nextAccess,
    userRefreshToken: nextRefresh,
    userAccessTokenExpiresAt: String(expiresAt),
    ...(refreshExpiresAt ? { userRefreshTokenExpiresAt: String(refreshExpiresAt) } : {}),
    ...(scopes.length ? { userOAuthScopes: scopes.join(" ") } : {}),
  });
  ctx.patchEndpointConfig({
    userOAuthAuthorizedAt: Date.now(),
    ...(scopes.length ? { userOAuthScopes: scopes } : {}),
  });
  // Keep in-memory ctx.secrets fresh for subsequent calls in the same turn
  ctx.secrets.userAccessToken = nextAccess;
  ctx.secrets.userRefreshToken = nextRefresh;
  ctx.secrets.userAccessTokenExpiresAt = String(expiresAt);
  if (refreshExpiresAt) ctx.secrets.userRefreshTokenExpiresAt = String(refreshExpiresAt);
  if (scopes.length) ctx.secrets.userOAuthScopes = scopes.join(" ");
  return nextAccess;
}

async function resolveFeishuCallToken(
  ctx: FeishuWorkspaceContext,
  authMode: FeishuAuthMode,
  requiredScopes: readonly string[],
): Promise<
  | { ok: true; token: string; identity: "user" | "bot"; hasUserOAuth: boolean }
  | { ok: false; guidance: FeishuPermissionGuidance }
> {
  const { appId, apiDomain } = getFeishuAppCredentials(ctx);
  const oauthState = parseStoredUserOAuthState(ctx.endpoint, ctx.secrets);

  const tryUserToken = async (): Promise<string | null> => {
    const rawAccess = (ctx.secrets.userAccessToken ?? "").trim();
    if (rawAccess && !oauthState.tokenExpired) {
      return rawAccess;
    }
    if (oauthState.hasRefreshToken) {
      return refreshFeishuUserAccessToken(ctx);
    }
    return null;
  };

  if (authMode === "user") {
    const userToken = await tryUserToken();
    if (userToken) {
      return { ok: true, token: userToken, identity: "user", hasUserOAuth: true };
    }
    return {
      ok: false,
      guidance: {
        reason: "user_oauth_required",
        endpointId: ctx.endpoint.id,
        appId,
        identityUsed: "user",
        missingScopes: [...requiredScopes],
        recommendedScopes: [...new Set([...requiredScopes, ...FEISHU_DEFAULT_DOCS_READ_SCOPES])],
        canStartUserOAuth: true,
        message: `该操作需要你的飞书个人身份授权（User OAuth）。复用当前已接入的机器人（${appId}）在对话里扫码授权一次即可，无需新建机器人。`,
        nextSteps: [
          `请调用 \`feishu_oauth_begin\`（endpointId="${ctx.endpoint.id}"）在对话中生成飞书个人授权二维码卡片。`,
          "扫码确认完成后重试本次操作即可。",
        ],
      },
    };
  }

  if (authMode === "auto") {
    const userToken = await tryUserToken();
    if (userToken) {
      return { ok: true, token: userToken, identity: "user", hasUserOAuth: true };
    }
  }

  const botToken = await fetchFeishuTenantAccessToken(ctx);
  return { ok: true, token: botToken, identity: "bot", hasUserOAuth: oauthState.authorized };
}

export async function callFeishuOpenApi(
  ctx: FeishuWorkspaceContext,
  options: {
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    path: string;
    body?: Record<string, unknown>;
    authMode: FeishuAuthMode;
    requiredScopes: readonly string[];
    actionLabel: string;
    beforeDispatch?: () => void;
  },
): Promise<
  | { ok: true; data: Record<string, unknown>; identity: "user" | "bot" }
  | { ok: false; guidance: FeishuPermissionGuidance }
> {
  const { appId, apiDomain } = getFeishuAppCredentials(ctx);
  const fetchImpl = ctx.fetchImpl ?? fetch;

  const tokenRes = await resolveFeishuCallToken(ctx, options.authMode, options.requiredScopes);
  if (!tokenRes.ok) return tokenRes;

  const execute = async (token: string) => {
    options.beforeDispatch?.();
    return fetchJsonWithTimeout(fetchImpl, `${apiDomain}${options.path}`, {
      method: options.method ?? "GET",
      headers: {
        authorization: `Bearer ${token}`,
        ...(options.body ? { "content-type": "application/json; charset=utf-8" } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });
  };

  let res = await execute(tokenRes.token);
  let identity = tokenRes.identity;

  // If user token expired mid-flight, try one silent refresh before failing
  const errCode = typeof res.data.code === "number" ? res.data.code : undefined;
  if (
    identity === "user"
    && (res.status === 401 || errCode === 99991668 || errCode === 99991669 || errCode === 99991677 || errCode === 20005)
    && ctx.secrets.userRefreshToken?.trim()
  ) {
    const refreshed = await refreshFeishuUserAccessToken(ctx);
    if (refreshed) {
      res = await execute(refreshed);
    }
  }

  const ok = res.ok && (res.data.code === undefined || res.data.code === 0);
  if (ok) {
    return { ok: true, data: res.data, identity };
  }

  return {
    ok: false,
    guidance: classifyFeishuApiError({
      httpStatus: res.status,
      data: res.data,
      endpointId: ctx.endpoint.id,
      appId,
      apiDomain,
      identityUsed: identity,
      hasUserOAuth: tokenRes.hasUserOAuth,
      requiredScopes: options.requiredScopes,
      actionLabel: options.actionLabel,
    }),
  };
}

function formatSheetValuesAsMarkdown(values: unknown[][], maxRows = 200): string {
  const rows = values.slice(0, maxRows).map((row) =>
    (Array.isArray(row) ? row : [row]).map((cell) => {
      if (cell === null || cell === undefined) return "";
      if (typeof cell === "object") return JSON.stringify(cell);
      return String(cell).replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
    }),
  );
  if (rows.length === 0) return "";
  const colCount = Math.max(1, ...rows.map((r) => r.length));
  const padded = rows.map((r) => {
    const out = [...r];
    while (out.length < colCount) out.push("");
    return out;
  });
  const header = `| ${padded[0]!.join(" | ")} |`;
  const sep = `| ${padded[0]!.map(() => "---").join(" | ")} |`;
  const body = padded.slice(1).map((r) => `| ${r.join(" | ")} |`);
  return [header, sep, ...body].join("\n");
}

export function simplifyBitableFieldValue(value: unknown): unknown {
  if (value === null || value === undefined || value === "") return undefined;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return undefined;
    // Feishu Bitable rich-text segment array: [{ type: "text"|"url"|"mention", text: "...", link?: "..." }]
    if (value.every((el) => el && typeof el === "object" && !Array.isArray(el) && typeof (el as Record<string, unknown>).text === "string")) {
      const joined = value
        .map((el) => {
          const rec = el as Record<string, unknown>;
          const text = String(rec.text ?? "");
          const link = typeof rec.link === "string" && rec.link.trim() ? rec.link.trim() : "";
          return link && link !== text ? `${text} (${link})` : text;
        })
        .join("")
        .trim();
      return joined || undefined;
    }
    // Feishu Bitable person / group / attachment array: [{ name: "...", id?: "...", file_token?: "..." }]
    if (value.every((el) => el && typeof el === "object" && !Array.isArray(el) && typeof (el as Record<string, unknown>).name === "string")) {
      const names = value.map((el) => {
        const rec = el as Record<string, unknown>;
        const name = String(rec.name ?? "").trim();
        return rec.file_token ? `[附件: ${name}]` : name;
      }).filter(Boolean);
      if (names.length === 0) return undefined;
      return names.length === 1 ? names[0] : names;
    }
    const simplified = value.map(simplifyBitableFieldValue).filter((v) => v !== undefined);
    return simplified.length > 0 ? simplified : undefined;
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    // Link object: { text, link }
    if (typeof rec.link === "string" && rec.link.trim()) {
      const text = typeof rec.text === "string" && rec.text.trim() ? rec.text.trim() : "";
      return text && text !== rec.link.trim() ? `${text} (${rec.link.trim()})` : rec.link.trim();
    }
    // Lookup / formula wrapper: { type, value: [...] }
    if ("value" in rec && Object.keys(rec).length <= 3) {
      return simplifyBitableFieldValue(rec.value);
    }
    // Person / option object: { name }
    if (typeof rec.name === "string" && rec.name.trim()) {
      return rec.name.trim();
    }
    if (typeof rec.text === "string" && rec.text.trim()) {
      return rec.text.trim();
    }
    return rec;
  }
  return value;
}

function simplifyBitableFields(fields: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!fields || typeof fields !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(fields)) {
    const clean = simplifyBitableFieldValue(val);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}

function boundDocumentContent(raw: string, maxChars: number): { content: string; truncated: boolean; totalChars: number } {
  const totalChars = raw.length;
  const safeMax = Math.max(500, Math.min(120_000, Math.floor(maxChars)));
  if (totalChars <= safeMax) {
    return { content: raw, truncated: false, totalChars };
  }
  return {
    content: `${raw.slice(0, safeMax)}\n\n…（文档较长，已截断前 ${safeMax} 字符，总计 ${totalChars} 字符）`,
    truncated: true,
    totalChars,
  };
}

export async function readFeishuDocument(
  ctx: FeishuWorkspaceContext,
  input: FeishuDocReadOptions,
): Promise<FeishuDocReadResponse> {
  const { appId, apiDomain } = getFeishuAppCredentials(ctx);
  const parsed = parseFeishuResourceRef(input.urlOrToken, input.kind);
  if (!parsed) {
    return {
      ok: false,
      guidance: {
        reason: "not_found",
        endpointId: ctx.endpoint.id,
        appId,
        missingScopes: [],
        recommendedScopes: [...FEISHU_DEFAULT_DOCS_READ_SCOPES],
        canStartUserOAuth: false,
        message: `无法解析飞书文档链接或 token：「${input.urlOrToken}」。请提供完整的飞书文档/知识库 URL（如 https://xxx.feishu.cn/docx/... 或 /wiki/...）或文档 token。`,
        nextSteps: ["核对并重新提供飞书文档链接或 token。"],
      },
    };
  }

  const authMode: FeishuAuthMode = input.authMode ?? "auto";
  const maxChars = input.maxChars ?? 30_000;
  let targetKind: FeishuResourceKind = parsed.kind;
  let targetToken = parsed.token;
  let wikiNode: FeishuDocumentReadResult["wikiNode"] | undefined;
  let resolvedTitle: string | undefined;
  let identityUsed: "user" | "bot" = "bot";

  // Step 1: If Wiki URL/token, resolve node to underlying obj_type & obj_token
  if (targetKind === "wiki") {
    const nodeRes = await callFeishuOpenApi(ctx, {
      path: `/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(targetToken)}`,
      authMode,
      requiredScopes: ["wiki:wiki:readonly"],
      actionLabel: "读取飞书知识库节点",
    });
    if (!nodeRes.ok) return nodeRes;
    identityUsed = nodeRes.identity;
    const node = (nodeRes.data.data as { node?: Record<string, unknown> } | undefined)?.node ?? {};
    const objTypeRaw = typeof node.obj_type === "string" ? node.obj_type.trim().toLowerCase() : "";
    const objToken = typeof node.obj_token === "string" ? node.obj_token.trim() : "";
    const nodeTitle = typeof node.title === "string" && node.title.trim() ? node.title.trim() : undefined;
    const spaceId = typeof node.space_id === "string" && node.space_id.trim() ? node.space_id.trim() : undefined;
    resolvedTitle = nodeTitle;
    wikiNode = {
      ...(spaceId ? { spaceId } : {}),
      nodeToken: targetToken,
      objType: objTypeRaw || "unknown",
      objToken,
      ...(nodeTitle ? { title: nodeTitle } : {}),
    };
    if (!objToken) {
      return {
        ok: false,
        guidance: {
          reason: "not_found",
          endpointId: ctx.endpoint.id,
          appId,
          identityUsed,
          missingScopes: [],
          recommendedScopes: [...FEISHU_DEFAULT_DOCS_READ_SCOPES],
          canStartUserOAuth: false,
          message: `知识库节点 ${targetToken} 未关联可读文档对象。`,
          nextSteps: ["确认该知识库页面是否为有效文档节点。"],
        },
      };
    }
    targetToken = objToken;
    if (objTypeRaw === "docx" || objTypeRaw === "doc" || objTypeRaw === "sheet" || objTypeRaw === "bitable" || objTypeRaw === "file") {
      targetKind = objTypeRaw;
    } else {
      return {
        ok: false,
        guidance: {
          reason: "unsupported_type",
          endpointId: ctx.endpoint.id,
          appId,
          identityUsed,
          missingScopes: [],
          recommendedScopes: [...FEISHU_DEFAULT_DOCS_READ_SCOPES],
          canStartUserOAuth: false,
          message: `该知识库节点「${nodeTitle ?? targetToken}」类型为「${objTypeRaw || "未知"}」，飞书文档纯文本 API 暂不支持直接提取其内容。`,
          nextSteps: ["可向用户说明该节点类型受限，在征得确认后改用内置浏览器查看。"],
        },
      };
    }
  }

  // Step 2: Fetch content by resolved object kind
  if (targetKind === "docx") {
    const rawRes = await callFeishuOpenApi(ctx, {
      path: `/open-apis/docx/v1/documents/${encodeURIComponent(targetToken)}/raw_content`,
      authMode,
      requiredScopes: ["docx:document:readonly"],
      actionLabel: "读取飞书新版云文档",
    });
    if (!rawRes.ok) return rawRes;
    identityUsed = rawRes.identity;

    // Best-effort metadata lookup for title/revision
    const metaRes = await callFeishuOpenApi(ctx, {
      path: `/open-apis/docx/v1/documents/${encodeURIComponent(targetToken)}`,
      authMode: identityUsed,
      requiredScopes: ["docx:document:readonly"],
      actionLabel: "获取飞书文档元信息",
    });
    const docMeta = metaRes.ok
      ? ((metaRes.data.data as { document?: Record<string, unknown> } | undefined)?.document ?? {})
      : {};
    const title = (typeof docMeta.title === "string" && docMeta.title.trim())
      ? docMeta.title.trim()
      : resolvedTitle;
    const rawText = typeof (rawRes.data.data as { content?: unknown } | undefined)?.content === "string"
      ? (rawRes.data.data as { content: string }).content
      : "";
    const bounded = boundDocumentContent(rawText, maxChars);
    return {
      ok: true,
      endpointId: ctx.endpoint.id,
      appId,
      identityUsed,
      kind: "docx",
      token: targetToken,
      ...(title ? { title } : {}),
      ...(parsed.url ? { url: parsed.url } : {}),
      ...(wikiNode ? { wikiNode } : {}),
      content: bounded.content,
      truncated: bounded.truncated,
      totalChars: bounded.totalChars,
      ...(typeof docMeta.revision_id === "number" ? { meta: { revisionId: docMeta.revision_id } } : {}),
    };
  }

  if (targetKind === "doc") {
    const rawRes = await callFeishuOpenApi(ctx, {
      path: `/open-apis/doc/v2/${encodeURIComponent(targetToken)}/raw_content`,
      authMode,
      requiredScopes: ["docs:doc:readonly", "docx:document:readonly"],
      actionLabel: "读取飞书旧版云文档",
    });
    if (!rawRes.ok) return rawRes;
    identityUsed = rawRes.identity;
    const rawText = typeof (rawRes.data.data as { content?: unknown } | undefined)?.content === "string"
      ? (rawRes.data.data as { content: string }).content
      : "";
    const bounded = boundDocumentContent(rawText, maxChars);
    return {
      ok: true,
      endpointId: ctx.endpoint.id,
      appId,
      identityUsed,
      kind: "doc",
      token: targetToken,
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
      ...(parsed.url ? { url: parsed.url } : {}),
      ...(wikiNode ? { wikiNode } : {}),
      content: bounded.content,
      truncated: bounded.truncated,
      totalChars: bounded.totalChars,
    };
  }

  if (targetKind === "sheet") {
    const metaRes = await callFeishuOpenApi(ctx, {
      path: `/open-apis/sheets/v3/spreadsheets/${encodeURIComponent(targetToken)}`,
      authMode,
      requiredScopes: ["sheets:spreadsheet:readonly"],
      actionLabel: "读取飞书电子表格",
    });
    if (!metaRes.ok) return metaRes;
    identityUsed = metaRes.identity;
    const spreadsheet = (metaRes.data.data as { spreadsheet?: Record<string, unknown> } | undefined)?.spreadsheet ?? {};
    const title = (typeof spreadsheet.title === "string" && spreadsheet.title.trim())
      ? spreadsheet.title.trim()
      : resolvedTitle;

    const sheetsRes = await callFeishuOpenApi(ctx, {
      path: `/open-apis/sheets/v3/spreadsheets/${encodeURIComponent(targetToken)}/sheets/query`,
      authMode: identityUsed,
      requiredScopes: ["sheets:spreadsheet:readonly"],
      actionLabel: "列出电子表格工作表",
    });
    const sheets = sheetsRes.ok
      ? (((sheetsRes.data.data as { sheets?: Array<Record<string, unknown>> } | undefined)?.sheets) ?? [])
      : [];
    const requestedSheetId = input.sheetId?.trim() || parsed.sheetId;
    const cellRange = input.range?.trim() || "A1:Z200";
    const sheetDirectory = sheets.map((s) => {
      const grid = (s.grid_properties && typeof s.grid_properties === "object"
        ? (s.grid_properties as Record<string, unknown>)
        : undefined);
      return {
        sheetId: typeof s.sheet_id === "string" ? s.sheet_id : "",
        title: typeof s.title === "string" ? s.title : "",
        ...(typeof grid?.row_count === "number" ? { rowCount: grid.row_count } : {}),
        ...(typeof grid?.column_count === "number" ? { columnCount: grid.column_count } : {}),
      };
    }).filter((s) => Boolean(s.sheetId));

    const targetSheets = requestedSheetId
      ? sheets.filter((s) => s.sheet_id === requestedSheetId)
      : sheets.slice(0, 3);
    const effectiveSheets = targetSheets.length > 0
      ? targetSheets
      : (requestedSheetId ? [{ sheet_id: requestedSheetId, title: requestedSheetId }] : []);

    const sections: string[] = [];
    for (const sheet of effectiveSheets) {
      const sheetId = typeof sheet.sheet_id === "string" ? sheet.sheet_id : "";
      const sheetTitle = typeof sheet.title === "string" ? sheet.title : sheetId;
      if (!sheetId) continue;
      const rangeSpec = cellRange.includes("!") ? cellRange : `${sheetId}!${cellRange}`;
      const valRes = await callFeishuOpenApi(ctx, {
        path: `/open-apis/sheets/v2/spreadsheets/${encodeURIComponent(targetToken)}/values/${encodeURIComponent(rangeSpec)}?valueRenderOption=ToString`,
        authMode: identityUsed,
        requiredScopes: ["sheets:spreadsheet:readonly"],
        actionLabel: "读取工作表单元格",
      });
      if (!valRes.ok) continue;
      const valueRange = (valRes.data.data as { valueRange?: { values?: unknown[][] } } | undefined)?.valueRange;
      const rowCount = Array.isArray(valueRange?.values) ? valueRange!.values!.length : 0;
      const md = Array.isArray(valueRange?.values) ? formatSheetValuesAsMarkdown(valueRange!.values!, 250) : "";
      sections.push(`## 工作表：${sheetTitle}（sheetId: ${sheetId}，范围 ${cellRange}，返回 ${rowCount} 行）\n${md || "（空工作表）"}`);
    }
    const contentRaw = sections.length > 0
      ? sections.join("\n\n")
      : `表格包含 ${sheets.length} 个工作表：${sheets.map((s) => String(s.title ?? s.sheet_id ?? "")).filter(Boolean).join("、")}`;
    const bounded = boundDocumentContent(contentRaw, input.maxChars ?? 60_000);
    return {
      ok: true,
      endpointId: ctx.endpoint.id,
      appId,
      identityUsed,
      kind: "sheet",
      token: targetToken,
      ...(title ? { title } : {}),
      ...(parsed.url ? { url: parsed.url } : {}),
      ...(wikiNode ? { wikiNode } : {}),
      content: bounded.content,
      truncated: bounded.truncated,
      totalChars: bounded.totalChars,
      meta: {
        sheetCount: sheets.length,
        sheets: sheetDirectory,
        ...(requestedSheetId ? { activeSheetId: requestedSheetId } : {}),
        range: cellRange,
      },
    };
  }

  if (targetKind === "bitable") {
    const appRes = await callFeishuOpenApi(ctx, {
      path: `/open-apis/bitable/v1/apps/${encodeURIComponent(targetToken)}`,
      authMode,
      requiredScopes: ["bitable:app:readonly"],
      actionLabel: "读取飞书多维表格",
    });
    if (!appRes.ok) return appRes;
    identityUsed = appRes.identity;
    const appObj = (appRes.data.data as { app?: Record<string, unknown> } | undefined)?.app ?? {};
    const title = (typeof appObj.name === "string" && appObj.name.trim()) ? appObj.name.trim() : resolvedTitle;

    // Paginate table list (up to 5 pages of 100 tables)
    const tables: Array<Record<string, unknown>> = [];
    let tableListCursor = "";
    for (let page = 0; page < 5; page += 1) {
      const qs = new URLSearchParams({ page_size: "100" });
      if (tableListCursor) qs.set("page_token", tableListCursor);
      const tablesRes = await callFeishuOpenApi(ctx, {
        path: `/open-apis/bitable/v1/apps/${encodeURIComponent(targetToken)}/tables?${qs.toString()}`,
        authMode: identityUsed,
        requiredScopes: ["bitable:app:readonly"],
        actionLabel: "列出多维表格数据表",
      });
      if (!tablesRes.ok) break;
      const body = (tablesRes.data.data ?? {}) as {
        items?: Array<Record<string, unknown>>;
        has_more?: boolean;
        page_token?: string;
      };
      if (Array.isArray(body.items)) tables.push(...body.items);
      if (!body.has_more || typeof body.page_token !== "string" || !body.page_token.trim()) break;
      tableListCursor = body.page_token.trim();
    }

    const tableDirectory = tables.map((t) => ({
      tableId: typeof t.table_id === "string" ? t.table_id : "",
      name: typeof t.name === "string" ? t.name : "",
      ...(typeof t.revision === "number" ? { revision: t.revision } : {}),
    })).filter((t) => Boolean(t.tableId));

    const requestedTableId = input.tableId?.trim() || parsed.tableId;
    const requestedViewId = input.viewId?.trim() || parsed.viewId;
    const explicitSingleQuery = Boolean(
      requestedTableId
      || requestedViewId
      || input.pageToken?.trim()
      || input.filter
      || input.sort?.length
      || input.fieldNames?.length
      || tables.length <= 1,
    );

    let tablesToRead: Array<{ tableId: string; name: string }> = [];
    if (requestedTableId) {
      const matched = tableDirectory.find((t) => t.tableId === requestedTableId);
      tablesToRead = [matched ?? { tableId: requestedTableId, name: requestedTableId }];
    } else if (explicitSingleQuery && tableDirectory.length > 0) {
      tablesToRead = [tableDirectory[0]!];
    } else {
      tablesToRead = tableDirectory.slice(0, 3);
    }

    const perPageMax = Math.max(1, Math.min(500, Math.floor(input.pageSize ?? 500)));
    const recordBudget = Math.max(
      1,
      Math.min(2_000, Math.floor(input.maxRecords ?? (tablesToRead.length <= 1 ? 500 : 150))),
    );
    const hasSearchOnlyParams = Boolean(input.filter || input.sort?.length || input.fieldNames?.length);

    const fetchTableRecords = async (
      tableId: string,
      viewId: string | undefined,
      budget: number,
      initialPageToken: string | undefined,
    ): Promise<{
      records: Array<{ recordId?: string; fields: Record<string, unknown> }>;
      total?: number;
      hasMore: boolean;
      nextPageToken?: string;
      usedViewId?: string;
      error?: FeishuPermissionGuidance;
    }> => {
      const collected: Array<{ recordId?: string; fields: Record<string, unknown> }> = [];
      let cursor = initialPageToken?.trim() || "";
      let total: number | undefined;
      let hasMore = false;
      let nextPageToken: string | undefined;
      let useLegacyGet = false;

      for (let page = 0; page < 20 && collected.length < budget; page += 1) {
        const remaining = budget - collected.length;
        const thisPageSize = Math.max(1, Math.min(perPageMax, remaining));
        let recRes:
          | { ok: true; data: Record<string, unknown>; identity: "user" | "bot" }
          | { ok: false; guidance: FeishuPermissionGuidance };

        if (!useLegacyGet) {
          const searchQs = new URLSearchParams({ page_size: String(thisPageSize) });
          if (cursor) searchQs.set("page_token", cursor);
          const searchBody: Record<string, unknown> = {
            ...(viewId ? { view_id: viewId } : {}),
            ...(input.fieldNames?.length ? { field_names: input.fieldNames } : {}),
            ...(input.filter ? { filter: input.filter } : {}),
            ...(input.sort?.length ? { sort: input.sort } : {}),
          };
          recRes = await callFeishuOpenApi(ctx, {
            method: "POST",
            path: `/open-apis/bitable/v1/apps/${encodeURIComponent(targetToken)}/tables/${encodeURIComponent(tableId)}/records/search?${searchQs.toString()}`,
            body: searchBody,
            authMode: identityUsed,
            requiredScopes: ["bitable:app:readonly"],
            actionLabel: "查询多维表格记录",
          });
          // Fallback to GET /records if records/search endpoint isn't available and no POST-only filter/sort was requested
          if (!recRes.ok && !hasSearchOnlyParams && recRes.guidance.reason === "not_found") {
            useLegacyGet = true;
          }
        } else {
          recRes = { ok: false, guidance: { reason: "not_found", missingScopes: [], recommendedScopes: [], canStartUserOAuth: false, message: "", nextSteps: [] } };
        }

        if (useLegacyGet) {
          const getQs = new URLSearchParams({ page_size: String(thisPageSize) });
          if (viewId) getQs.set("view_id", viewId);
          if (cursor) getQs.set("page_token", cursor);
          recRes = await callFeishuOpenApi(ctx, {
            path: `/open-apis/bitable/v1/apps/${encodeURIComponent(targetToken)}/tables/${encodeURIComponent(tableId)}/records?${getQs.toString()}`,
            authMode: identityUsed,
            requiredScopes: ["bitable:app:readonly"],
            actionLabel: "读取多维表格记录",
          });
        }

        if (!recRes.ok) {
          if (collected.length > 0) break;
          return { records: [], hasMore: false, error: recRes.guidance };
        }

        const data = (recRes.data.data ?? {}) as {
          items?: Array<{ record_id?: string; fields?: Record<string, unknown> }>;
          total?: number;
          has_more?: boolean;
          page_token?: string;
        };
        if (typeof data.total === "number") total = data.total;
        const pageItems = Array.isArray(data.items) ? data.items : [];
        for (const item of pageItems) {
          if (collected.length >= budget) break;
          collected.push({
            ...(typeof item.record_id === "string" && item.record_id.trim() ? { recordId: item.record_id.trim() } : {}),
            fields: simplifyBitableFields(item.fields),
          });
        }
        hasMore = Boolean(data.has_more);
        nextPageToken = typeof data.page_token === "string" && data.page_token.trim()
          ? data.page_token.trim()
          : undefined;

        if (!hasMore || !nextPageToken || pageItems.length === 0) {
          break;
        }
        cursor = nextPageToken;
      }

      return {
        records: collected,
        ...(total !== undefined ? { total } : {}),
        hasMore,
        ...(hasMore && nextPageToken ? { nextPageToken } : {}),
        ...(viewId ? { usedViewId: viewId } : {}),
      };
    };

    const sections: string[] = [];
    const tableSummaries: Array<Record<string, unknown>> = [];
    let primaryViews: Array<{ viewId: string; viewName: string; viewType?: string }> | undefined;
    let activeViewName: string | undefined;

    // Best-effort view list on the primary targeted table so the model knows available views & active view name
    if (tablesToRead.length === 1 && tablesToRead[0]?.tableId) {
      const viewsRes = await callFeishuOpenApi(ctx, {
        path: `/open-apis/bitable/v1/apps/${encodeURIComponent(targetToken)}/tables/${encodeURIComponent(tablesToRead[0]!.tableId)}/views?page_size=50`,
        authMode: identityUsed,
        requiredScopes: ["bitable:app:readonly"],
        actionLabel: "列出多维表格视图",
      });
      if (viewsRes.ok) {
        const items = ((viewsRes.data.data as { items?: Array<Record<string, unknown>> } | undefined)?.items) ?? [];
        primaryViews = items
          .map((v) => ({
            viewId: typeof v.view_id === "string" ? v.view_id : "",
            viewName: typeof v.view_name === "string" ? v.view_name : "",
            ...(typeof v.view_type === "string" ? { viewType: v.view_type } : {}),
          }))
          .filter((v) => Boolean(v.viewId));
        if (requestedViewId) {
          activeViewName = primaryViews.find((v) => v.viewId === requestedViewId)?.viewName;
        }
      }
    }

    for (let i = 0; i < tablesToRead.length; i += 1) {
      const tbl = tablesToRead[i]!;
      const applyView = (requestedTableId ? tbl.tableId === requestedTableId : i === 0) ? requestedViewId : undefined;
      const applyPageToken = i === 0 ? input.pageToken : undefined;
      const fetched = await fetchTableRecords(tbl.tableId, applyView, recordBudget, applyPageToken);
      if (fetched.error && tablesToRead.length === 1) {
        return { ok: false, guidance: fetched.error };
      }
      if (fetched.error) continue;

      const lines = fetched.records.map((r, idx) => `${idx + 1}. ${JSON.stringify(r.fields)}`);
      const totalLabel = typeof fetched.total === "number" ? ` / 共 ${fetched.total} 条` : "";
      const viewLabel = fetched.usedViewId
        ? `，已应用视图筛选：${activeViewName ? `${activeViewName} (${fetched.usedViewId})` : fetched.usedViewId}`
        : "";
      const moreLabel = fetched.hasMore && fetched.nextPageToken
        ? `，还有更多记录（可传 pageToken="${fetched.nextPageToken}" 继续翻页）`
        : "，已全部读取";
      sections.push(
        `## 数据表：${tbl.name}（tableId: ${tbl.tableId}${viewLabel}，本次返回 ${fetched.records.length} 条${totalLabel}${moreLabel}）\n${lines.join("\n") || "（暂无记录）"}`,
      );
      tableSummaries.push({
        tableId: tbl.tableId,
        name: tbl.name,
        ...(fetched.usedViewId ? { viewId: fetched.usedViewId, ...(activeViewName ? { viewName: activeViewName } : {}) } : {}),
        returnedCount: fetched.records.length,
        ...(typeof fetched.total === "number" ? { total: fetched.total } : {}),
        hasMore: fetched.hasMore,
        ...(fetched.nextPageToken ? { nextPageToken: fetched.nextPageToken } : {}),
      });
    }

    if (tableDirectory.length > tablesToRead.length) {
      const unreadTables = tableDirectory
        .filter((t) => !tablesToRead.some((r) => r.tableId === t.tableId))
        .map((t) => `${t.name} (${t.tableId})`);
      if (unreadTables.length > 0) {
        sections.push(`> 其他数据表（可通过 \`tableId\` 参数指定读取）：${unreadTables.join("、")}`);
      }
    }

    const primarySummary = tableSummaries[0];
    const bounded = boundDocumentContent(
      sections.join("\n\n") || `多维表格包含 ${tableDirectory.length} 张数据表。`,
      input.maxChars ?? 60_000,
    );
    return {
      ok: true,
      endpointId: ctx.endpoint.id,
      appId,
      identityUsed,
      kind: "bitable",
      token: targetToken,
      ...(title ? { title } : {}),
      ...(parsed.url ? { url: parsed.url } : {}),
      ...(wikiNode ? { wikiNode } : {}),
      content: bounded.content,
      truncated: bounded.truncated,
      totalChars: bounded.totalChars,
      meta: {
        tableCount: tableDirectory.length,
        tables: tableDirectory,
        ...(primaryViews ? { views: primaryViews } : {}),
        ...(requestedTableId || tablesToRead[0]?.tableId ? { activeTableId: requestedTableId || tablesToRead[0]?.tableId } : {}),
        ...(requestedViewId ? { activeViewId: requestedViewId, ...(activeViewName ? { activeViewName } : {}) } : {}),
        ...(primarySummary ? {
          returnedCount: primarySummary.returnedCount,
          ...(typeof primarySummary.total === "number" ? { total: primarySummary.total } : {}),
          hasMore: Boolean(primarySummary.hasMore),
          ...(typeof primarySummary.nextPageToken === "string" ? { nextPageToken: primarySummary.nextPageToken } : {}),
        } : {}),
        tableSummaries,
      },
    };
  }

  return {
    ok: false,
    guidance: {
      reason: "unsupported_type",
      endpointId: ctx.endpoint.id,
      appId,
      missingScopes: [],
      recommendedScopes: [...FEISHU_DEFAULT_DOCS_READ_SCOPES],
      canStartUserOAuth: false,
      message: `当前飞书资源类型「${targetKind}」（${apiDomain}）暂不支持原生全文提取。`,
      nextSteps: ["可向用户说明该资源类型受限，在征得用户确认后改用内置浏览器查看，或使用已同步的 lark-cli / 官方飞书 MCP。"],
    },
  };
}

export async function searchFeishuDocs(
  ctx: FeishuWorkspaceContext,
  input: {
    query: string;
    docsTypes?: string[];
    count?: number;
    offset?: number;
  },
): Promise<FeishuDocSearchResponse> {
  const { appId } = getFeishuAppCredentials(ctx);
  const query = input.query.trim();
  if (!query) {
    return {
      ok: false,
      guidance: {
        reason: "api_error",
        endpointId: ctx.endpoint.id,
        appId,
        missingScopes: [],
        recommendedScopes: [...FEISHU_DEFAULT_DOCS_READ_SCOPES],
        canStartUserOAuth: false,
        message: "请提供非空的搜索关键词（query）。",
        nextSteps: ["补充搜索关键词后重试。"],
      },
    };
  }
  const count = Math.max(1, Math.min(50, Math.floor(input.count ?? 15)));
  const offset = Math.max(0, Math.floor(input.offset ?? 0));
  const docsTypes = Array.isArray(input.docsTypes) && input.docsTypes.length > 0
    ? input.docsTypes.map((s) => s.trim()).filter(Boolean)
    : ["docx", "doc", "wiki", "sheet", "bitable"];

  // Feishu's docs search endpoint requires user_access_token
  const res = await callFeishuOpenApi(ctx, {
    method: "POST",
    path: "/open-apis/suite/docs-api/search/object",
    body: {
      search_key: query,
      count,
      offset,
      docs_types: docsTypes,
    },
    authMode: "user",
    requiredScopes: ["search:docs:read", "drive:drive:readonly"],
    actionLabel: "搜索飞书云文档",
  });
  if (!res.ok) return res;

  const body = (res.data.data ?? {}) as {
    docs_entities?: Array<Record<string, unknown>>;
    has_more?: boolean;
    total?: number;
  };
  const items: FeishuDocSearchItem[] = (Array.isArray(body.docs_entities) ? body.docs_entities : [])
    .map((entity) => ({
      token: String(entity.docs_token ?? "").trim(),
      type: String(entity.docs_type ?? "docx").trim(),
      title: String(entity.title ?? "").trim() || "(无标题)",
      ...(typeof entity.url === "string" && entity.url.trim() ? { url: entity.url.trim() } : {}),
      ...(typeof entity.owner_id === "string" && entity.owner_id.trim() ? { ownerId: entity.owner_id.trim() } : {}),
    }))
    .filter((item) => Boolean(item.token));

  return {
    ok: true,
    endpointId: ctx.endpoint.id,
    appId,
    identityUsed: res.identity,
    query,
    hasMore: Boolean(body.has_more),
    ...(typeof body.total === "number" ? { total: body.total } : {}),
    items,
  };
}

export async function listFeishuWiki(
  ctx: FeishuWorkspaceContext,
  input: {
    spaceId?: string;
    parentNodeToken?: string;
    pageSize?: number;
    authMode?: FeishuAuthMode;
  },
): Promise<FeishuWikiListResponse> {
  const { appId } = getFeishuAppCredentials(ctx);
  const pageSize = Math.max(1, Math.min(50, Math.floor(input.pageSize ?? 25)));
  const authMode: FeishuAuthMode = input.authMode ?? "auto";
  const spaceId = input.spaceId?.trim();

  if (!spaceId) {
    const res = await callFeishuOpenApi(ctx, {
      path: `/open-apis/wiki/v2/spaces?page_size=${pageSize}`,
      authMode,
      requiredScopes: ["wiki:wiki:readonly"],
      actionLabel: "列出飞书知识空间",
    });
    if (!res.ok) return res;
    const body = (res.data.data ?? {}) as { items?: Array<Record<string, unknown>>; has_more?: boolean };
    const items = (Array.isArray(body.items) ? body.items : []).map((sp) => ({
      spaceId: String(sp.space_id ?? "").trim(),
      title: String(sp.name ?? "").trim() || "(未命名知识空间)",
      ...(typeof sp.description === "string" && sp.description.trim() ? { description: sp.description.trim() } : {}),
    })).filter((sp) => Boolean(sp.spaceId));
    return {
      ok: true,
      endpointId: ctx.endpoint.id,
      appId,
      identityUsed: res.identity,
      mode: "spaces",
      hasMore: Boolean(body.has_more),
      items,
    };
  }

  const qs = new URLSearchParams({ page_size: String(pageSize) });
  if (input.parentNodeToken?.trim()) qs.set("parent_node_token", input.parentNodeToken.trim());
  const res = await callFeishuOpenApi(ctx, {
    path: `/open-apis/wiki/v2/spaces/${encodeURIComponent(spaceId)}/nodes?${qs.toString()}`,
    authMode,
    requiredScopes: ["wiki:wiki:readonly"],
    actionLabel: "列出知识库目录节点",
  });
  if (!res.ok) return res;
  const body = (res.data.data ?? {}) as { items?: Array<Record<string, unknown>>; has_more?: boolean };
  const items = (Array.isArray(body.items) ? body.items : []).map((node) => ({
    spaceId,
    nodeToken: String(node.node_token ?? "").trim(),
    objToken: typeof node.obj_token === "string" ? node.obj_token.trim() : undefined,
    objType: typeof node.obj_type === "string" ? node.obj_type.trim() : undefined,
    title: String(node.title ?? "").trim() || "(无标题)",
    hasChild: Boolean(node.has_child),
  })).filter((node) => Boolean(node.nodeToken));

  return {
    ok: true,
    endpointId: ctx.endpoint.id,
    appId,
    identityUsed: res.identity,
    mode: "nodes",
    spaceId,
    hasMore: Boolean(body.has_more),
    items,
  };
}

export async function listFeishuDrive(
  ctx: FeishuWorkspaceContext,
  input: {
    folderToken?: string;
    pageSize?: number;
    authMode?: FeishuAuthMode;
  },
): Promise<FeishuDriveListResponse> {
  const { appId } = getFeishuAppCredentials(ctx);
  const pageSize = Math.max(1, Math.min(50, Math.floor(input.pageSize ?? 25)));
  const authMode: FeishuAuthMode = input.authMode ?? "auto";
  const qs = new URLSearchParams({ page_size: String(pageSize) });
  if (input.folderToken?.trim()) qs.set("folder_token", input.folderToken.trim());

  const res = await callFeishuOpenApi(ctx, {
    path: `/open-apis/drive/v1/files?${qs.toString()}`,
    authMode,
    requiredScopes: ["drive:drive:readonly"],
    actionLabel: "列出飞书云盘文件",
  });
  if (!res.ok) return res;
  const body = (res.data.data ?? {}) as { files?: Array<Record<string, unknown>>; has_more?: boolean };
  const items = (Array.isArray(body.files) ? body.files : []).map((file) => ({
    token: String(file.token ?? "").trim(),
    name: String(file.name ?? "").trim() || "(未命名)",
    type: String(file.type ?? "file").trim(),
    ...(typeof file.url === "string" && file.url.trim() ? { url: file.url.trim() } : {}),
    ...(typeof file.modified_time === "string" ? { modifiedTime: file.modified_time } : {}),
  })).filter((f) => Boolean(f.token));

  return {
    ok: true,
    endpointId: ctx.endpoint.id,
    appId,
    identityUsed: res.identity,
    ...(input.folderToken?.trim() ? { folderToken: input.folderToken.trim() } : {}),
    hasMore: Boolean(body.has_more),
    items,
  };
}

function buildFeishuBitableRecordUrl(baseUrl: string | undefined, tableId: string, recordId: string): string | undefined {
  if (!baseUrl) return undefined;
  try {
    const u = new URL(baseUrl);
    if (tableId) u.searchParams.set("table", tableId);
    if (recordId) u.searchParams.set("record", recordId);
    return u.toString();
  } catch {
    return baseUrl;
  }
}

async function resolveFeishuBitableRef(
  ctx: FeishuWorkspaceContext,
  input: {
    urlOrToken: string;
    tableId?: string;
    viewId?: string;
    authMode?: FeishuAuthMode;
    requiredScopes?: readonly string[];
  },
): Promise<
  | {
      ok: true;
      appToken: string;
      tableId: string;
      tableName?: string;
      viewId?: string;
      title?: string;
      url?: string;
      tables: Array<{ tableId: string; name: string; revision?: number }>;
      identityUsed: "user" | "bot";
    }
  | FeishuActionFailureResult
> {
  const { appId } = getFeishuAppCredentials(ctx);
  const parsed = parseFeishuResourceRef(input.urlOrToken, "auto");
  if (!parsed) {
    return {
      ok: false,
      guidance: {
        reason: "not_found",
        endpointId: ctx.endpoint.id,
        appId,
        missingScopes: [],
        recommendedScopes: ["bitable:app:readonly", "wiki:wiki:readonly"],
        canStartUserOAuth: false,
        message: `无法解析飞书多维表格链接或 token：「${input.urlOrToken}」。`,
        nextSteps: ["请提供完整的飞书多维表格 URL（如 https://xxx.feishu.cn/base/... 或 /wiki/...）或 app_token。"],
      },
    };
  }

  const authMode: FeishuAuthMode = input.authMode ?? "auto";
  let targetKind = parsed.kind;
  let appToken = parsed.token;
  let resolvedTitle: string | undefined;
  let identityUsed: "user" | "bot" = "bot";

  if (targetKind === "wiki") {
    const nodeRes = await callFeishuOpenApi(ctx, {
      path: `/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(appToken)}`,
      authMode,
      requiredScopes: ["wiki:wiki:readonly"],
      actionLabel: "解析飞书知识库多维表格节点",
    });
    if (!nodeRes.ok) return nodeRes;
    identityUsed = nodeRes.identity;
    const node = (nodeRes.data.data as { node?: Record<string, unknown> } | undefined)?.node ?? {};
    const objTypeRaw = typeof node.obj_type === "string" ? node.obj_type.trim().toLowerCase() : "";
    const objToken = typeof node.obj_token === "string" ? node.obj_token.trim() : "";
    if (typeof node.title === "string" && node.title.trim()) resolvedTitle = node.title.trim();
    if (objTypeRaw !== "bitable" || !objToken) {
      return {
        ok: false,
        guidance: {
          reason: "unsupported_type",
          endpointId: ctx.endpoint.id,
          appId,
          identityUsed,
          missingScopes: [],
          recommendedScopes: ["bitable:app:readonly"],
          canStartUserOAuth: false,
          message: `该知识库节点类型为「${objTypeRaw || "未知"}」，不是多维表格（bitable）。`,
          nextSteps: ["请确认链接指向的是飞书多维表格或知识库中嵌入的多维表格页面。"],
        },
      };
    }
    targetKind = "bitable";
    appToken = objToken;
  } else if (targetKind !== "bitable" && targetKind !== "unknown") {
    return {
      ok: false,
      guidance: {
        reason: "unsupported_type",
        endpointId: ctx.endpoint.id,
        appId,
        missingScopes: [],
        recommendedScopes: ["bitable:app:readonly"],
        canStartUserOAuth: false,
        message: `链接资源类型为「${targetKind}」，不是多维表格（bitable）。`,
        nextSteps: ["请提供飞书多维表格链接（/base/...）或包含多维表格的知识库链接（/wiki/...）。"],
      },
    };
  }

  const readScopes = input.requiredScopes ?? ["bitable:app:readonly"];
  const appRes = await callFeishuOpenApi(ctx, {
    path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}`,
    authMode,
    requiredScopes: readScopes,
    actionLabel: "获取多维表格元信息",
  });
  if (!appRes.ok) return appRes;
  identityUsed = appRes.identity;
  const appObj = (appRes.data.data as { app?: Record<string, unknown> } | undefined)?.app ?? {};
  const title = (typeof appObj.name === "string" && appObj.name.trim()) ? appObj.name.trim() : resolvedTitle;

  const tables: Array<{ tableId: string; name: string; revision?: number }> = [];
  let cursor = "";
  for (let page = 0; page < 5; page += 1) {
    const qs = new URLSearchParams({ page_size: "100" });
    if (cursor) qs.set("page_token", cursor);
    const tablesRes = await callFeishuOpenApi(ctx, {
      path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables?${qs.toString()}`,
      authMode: identityUsed,
      requiredScopes: readScopes,
      actionLabel: "列出多维表格数据表",
    });
    if (!tablesRes.ok) {
      if (tables.length === 0 && !input.tableId && !parsed.tableId) return tablesRes;
      break;
    }
    const body = (tablesRes.data.data ?? {}) as {
      items?: Array<Record<string, unknown>>;
      has_more?: boolean;
      page_token?: string;
    };
    if (Array.isArray(body.items)) {
      for (const t of body.items) {
        const tid = typeof t.table_id === "string" ? t.table_id.trim() : "";
        if (!tid) continue;
        tables.push({
          tableId: tid,
          name: typeof t.name === "string" && t.name.trim() ? t.name.trim() : tid,
          ...(typeof t.revision === "number" ? { revision: t.revision } : {}),
        });
      }
    }
    if (!body.has_more || typeof body.page_token !== "string" || !body.page_token.trim()) break;
    cursor = body.page_token.trim();
  }

  const requestedTableId = input.tableId?.trim() || parsed.tableId;
  const requestedViewId = input.viewId?.trim() || parsed.viewId;
  const matchedTable = requestedTableId
    ? tables.find((t) => t.tableId === requestedTableId) ?? { tableId: requestedTableId, name: requestedTableId }
    : tables[0];

  if (!matchedTable?.tableId) {
    return {
      ok: false,
      guidance: {
        reason: "not_found",
        endpointId: ctx.endpoint.id,
        appId,
        identityUsed,
        missingScopes: [],
        recommendedScopes: [...readScopes],
        canStartUserOAuth: false,
        message: "该多维表格下未找到可用数据表，请显式传入 tableId。",
        nextSteps: ["在飞书多维表格中确认存在数据表，或在 URL 中携带 ?table=tbl...。"],
      },
    };
  }

  return {
    ok: true,
    appToken,
    tableId: matchedTable.tableId,
    tableName: matchedTable.name,
    ...(requestedViewId ? { viewId: requestedViewId } : {}),
    ...(title ? { title } : {}),
    ...(parsed.url ? { url: parsed.url } : {}),
    tables,
    identityUsed,
  };
}

export async function listFeishuBitableRecords(
  ctx: FeishuWorkspaceContext,
  input: FeishuBitableListRecordsOptions,
): Promise<FeishuBitableListRecordsResponse> {
  const { appId } = getFeishuAppCredentials(ctx);
  const resolved = await resolveFeishuBitableRef(ctx, input);
  if (!resolved.ok) return resolved;

  const { appToken, tableId, tableName, viewId, title, url, identityUsed } = resolved;
  const perPageMax = Math.max(1, Math.min(500, Math.floor(input.pageSize ?? 200)));
  const recordBudget = Math.max(1, Math.min(2_000, Math.floor(input.maxRecords ?? 200)));
  const hasSearchOnlyParams = Boolean(input.filter || input.sort?.length || input.fieldNames?.length);

  const collected: FeishuBitableStructuredRecord[] = [];
  let cursor = input.pageToken?.trim() || "";
  let total: number | undefined;
  let hasMore = false;
  let nextPageToken: string | undefined;
  let useLegacyGet = false;

  for (let page = 0; page < 20 && collected.length < recordBudget; page += 1) {
    const remaining = recordBudget - collected.length;
    const thisPageSize = Math.max(1, Math.min(perPageMax, remaining));
    let recRes:
      | { ok: true; data: Record<string, unknown>; identity: "user" | "bot" }
      | { ok: false; guidance: FeishuPermissionGuidance };

    if (!useLegacyGet) {
      const searchQs = new URLSearchParams({ page_size: String(thisPageSize) });
      if (cursor) searchQs.set("page_token", cursor);
      const searchBody: Record<string, unknown> = {
        automatic_fields: true,
        ...(viewId ? { view_id: viewId } : {}),
        ...(input.fieldNames?.length ? { field_names: input.fieldNames } : {}),
        ...(input.filter ? { filter: input.filter } : {}),
        ...(input.sort?.length ? { sort: input.sort } : {}),
      };
      recRes = await callFeishuOpenApi(ctx, {
        method: "POST",
        path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/search?${searchQs.toString()}`,
        body: searchBody,
        authMode: identityUsed,
        requiredScopes: ["bitable:app:readonly"],
        actionLabel: "查询多维表格结构化记录",
      });
      if (!recRes.ok && !hasSearchOnlyParams && recRes.guidance.reason === "not_found") {
        useLegacyGet = true;
      }
    } else {
      recRes = { ok: false, guidance: { reason: "not_found", missingScopes: [], recommendedScopes: [], canStartUserOAuth: false, message: "", nextSteps: [] } };
    }

    if (useLegacyGet) {
      const getQs = new URLSearchParams({ page_size: String(thisPageSize), automatic_fields: "true" });
      if (viewId) getQs.set("view_id", viewId);
      if (cursor) getQs.set("page_token", cursor);
      recRes = await callFeishuOpenApi(ctx, {
        path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records?${getQs.toString()}`,
        authMode: identityUsed,
        requiredScopes: ["bitable:app:readonly"],
        actionLabel: "读取多维表格结构化记录",
      });
    }

    if (!recRes.ok) {
      if (collected.length > 0) break;
      return recRes;
    }

    const data = (recRes.data.data ?? {}) as {
      items?: Array<{
        record_id?: string;
        fields?: Record<string, unknown>;
        created_time?: number;
        last_modified_time?: number;
      }>;
      total?: number;
      has_more?: boolean;
      page_token?: string;
    };
    if (typeof data.total === "number") total = data.total;
    const pageItems = Array.isArray(data.items) ? data.items : [];
    for (const item of pageItems) {
      if (collected.length >= recordBudget) break;
      const recordId = typeof item.record_id === "string" ? item.record_id.trim() : "";
      if (!recordId) continue;
      collected.push({
        recordId,
        fields: simplifyBitableFields(item.fields),
        ...(typeof item.created_time === "number" ? { createdTime: item.created_time } : {}),
        ...(typeof item.last_modified_time === "number" ? { lastModifiedTime: item.last_modified_time } : {}),
        ...(url ? { recordUrl: buildFeishuBitableRecordUrl(url, tableId, recordId) } : {}),
      });
    }
    hasMore = Boolean(data.has_more);
    nextPageToken = typeof data.page_token === "string" && data.page_token.trim()
      ? data.page_token.trim()
      : undefined;
    if (!hasMore || !nextPageToken || pageItems.length === 0) break;
    cursor = nextPageToken;
  }

  return {
    ok: true,
    endpointId: ctx.endpoint.id,
    appId,
    identityUsed,
    appToken,
    tableId,
    ...(tableName ? { tableName } : {}),
    ...(title ? { title } : {}),
    ...(url ? { url } : {}),
    ...(viewId ? { viewId } : {}),
    ...(total !== undefined ? { total } : {}),
    hasMore,
    ...(hasMore && nextPageToken ? { nextPageToken } : {}),
    records: collected,
  };
}

export async function inspectFeishuBitableSchema(
  ctx: FeishuWorkspaceContext,
  input: FeishuBitableInspectOptions,
): Promise<FeishuBitableInspectResponse> {
  const { appId } = getFeishuAppCredentials(ctx);
  const resolved = await resolveFeishuBitableRef(ctx, input);
  if (!resolved.ok) return resolved;

  const { appToken, tableId, tableName, viewId, title, url, tables, identityUsed } = resolved;

  const [viewsRes, fieldsRes, sampleRes] = await Promise.all([
    callFeishuOpenApi(ctx, {
      path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/views?page_size=50`,
      authMode: identityUsed,
      requiredScopes: ["bitable:app:readonly"],
      actionLabel: "列出多维表格视图",
    }),
    callFeishuOpenApi(ctx, {
      path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/fields?page_size=100`,
      authMode: identityUsed,
      requiredScopes: ["bitable:app:readonly"],
      actionLabel: "读取多维表格字段定义",
    }),
    input.sampleCount === 0 ? undefined : listFeishuBitableRecords(ctx, {
      urlOrToken: input.urlOrToken,
      tableId,
      ...(viewId ? { viewId } : {}),
      authMode: identityUsed,
      maxRecords: Math.max(0, Math.min(10, Math.floor(input.sampleCount ?? 5))),
    }),
  ]);

  const views = viewsRes.ok
    ? (((viewsRes.data.data as { items?: Array<Record<string, unknown>> } | undefined)?.items) ?? [])
        .map((v) => ({
          viewId: typeof v.view_id === "string" ? v.view_id : "",
          viewName: typeof v.view_name === "string" ? v.view_name : "",
          ...(typeof v.view_type === "string" ? { viewType: v.view_type } : {}),
        }))
        .filter((v) => Boolean(v.viewId))
    : [];

  const fields: FeishuBitableFieldMeta[] = fieldsRes.ok
    ? (((fieldsRes.data.data as { items?: Array<Record<string, unknown>> } | undefined)?.items) ?? [])
        .map((f) => {
          const prop = f.property && typeof f.property === "object" ? (f.property as Record<string, unknown>) : undefined;
          const rawOptions = Array.isArray(prop?.options) ? (prop!.options as Array<Record<string, unknown>>) : undefined;
          const options = rawOptions
            ?.map((opt) => (typeof opt.name === "string" ? opt.name.trim() : ""))
            .filter(Boolean);
          return {
            fieldId: typeof f.field_id === "string" ? f.field_id : "",
            fieldName: typeof f.field_name === "string" ? f.field_name : "",
            type: typeof f.type === "number" ? f.type : 1,
            ...(typeof f.ui_type === "string" ? { uiType: f.ui_type } : {}),
            ...(f.is_primary === true ? { isPrimary: true } : {}),
            ...(options && options.length > 0 ? { options } : {}),
          };
        })
        .filter((f) => Boolean(f.fieldName))
    : [];

  const activeViewName = viewId ? views.find((v) => v.viewId === viewId)?.viewName : undefined;

  return {
    ok: true,
    endpointId: ctx.endpoint.id,
    appId,
    identityUsed,
    appToken,
    ...(title ? { title } : {}),
    ...(url ? { url } : {}),
    activeTableId: tableId,
    ...(tableName ? { activeTableName: tableName } : {}),
    ...(viewId ? { activeViewId: viewId } : {}),
    ...(activeViewName ? { activeViewName } : {}),
    tables,
    views,
    fields,
    sampleRecords: sampleRes?.ok ? sampleRes.records : [],
  };
}

/** Read a specific row, including rows beyond the first list page or outside a view. */
export async function readFeishuRecordById(
  ctx: FeishuWorkspaceContext,
  input: FeishuBitableUpdateRecordOptions,
): Promise<FeishuBitableWriteRecordResponse> {
  const { appId } = getFeishuAppCredentials(ctx);
  const resolved = await resolveFeishuBitableRef(ctx, {
    urlOrToken: input.urlOrToken, tableId: input.tableId, authMode: input.authMode,
    requiredScopes: ["bitable:app:readonly"],
  });
  if (!resolved.ok) return resolved;
  const { appToken, tableId, url, identityUsed } = resolved;
  const recordId = input.recordId.trim();
  const res = await callFeishuOpenApi(ctx, {
    method: "GET",
    path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
    authMode: identityUsed, requiredScopes: ["bitable:app:readonly"], actionLabel: "核对飞书多维表格记录",
  });
  if (!res.ok) return res;
  const record = (res.data.data as {record?:{record_id?:string;fields?:Record<string,unknown>}})?.record;
  if (!record?.fields || record.record_id !== recordId) throw new Error("飞书回读的记录不匹配。");
  input.verifyReadback?.(record.fields);
  return {
    ok:true, appId, endpointId:ctx.endpoint.id, identityUsed:res.identity, appToken, tableId, recordId,
    fields:simplifyBitableFields(record.fields),
    ...(url ? {recordUrl:buildFeishuBitableRecordUrl(url,tableId,recordId)} : {}),
  };
}

export async function updateFeishuBitableRecord(
  ctx: FeishuWorkspaceContext,
  input: FeishuBitableUpdateRecordOptions,
): Promise<FeishuBitableWriteRecordResponse> {
  const { appId } = getFeishuAppCredentials(ctx);
  const recordId = input.recordId.trim();
  if (!recordId) {
    return {
      ok: false,
      guidance: {
        reason: "api_error",
        endpointId: ctx.endpoint.id,
        appId,
        missingScopes: [],
        recommendedScopes: ["bitable:app"],
        canStartUserOAuth: false,
        message: "更新飞书多维表格记录时缺少 recordId。",
        nextSteps: ["请提供目标记录的 recordId。"],
      },
    };
  }
  const resolved = await resolveFeishuBitableRef(ctx, {
    urlOrToken: input.urlOrToken,
    tableId: input.tableId,
    authMode: input.authMode,
    requiredScopes: ["bitable:app"],
  });
  if (!resolved.ok) return resolved;

  const { appToken, tableId, url, identityUsed } = resolved;
  const res = await callFeishuOpenApi(ctx, {
    method: "PUT",
    path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/${encodeURIComponent(recordId)}`,
    beforeDispatch: () => input.beforeDispatch?.(appToken, tableId, recordId),
    body: { fields: input.fields },
    authMode: input.authMode ?? identityUsed,
    requiredScopes: ["bitable:app"],
    actionLabel: "更新飞书多维表格记录",
  });
  if (!res.ok) return res;

  const record = (res.data.data as { record?: { record_id?: string; fields?: Record<string, unknown> } } | undefined)?.record;
  return {
    ok: true,
    endpointId: ctx.endpoint.id,
    appId,
    identityUsed: res.identity,
    appToken,
    tableId,
    recordId: record?.record_id?.trim() || recordId,
    fields: simplifyBitableFields(record?.fields ?? input.fields),
    ...(url ? { recordUrl: buildFeishuBitableRecordUrl(url, tableId, recordId) } : {}),
  };
}

export async function createFeishuBitableRecord(
  ctx: FeishuWorkspaceContext,
  input: FeishuBitableCreateRecordOptions,
): Promise<FeishuBitableWriteRecordResponse> {
  const { appId } = getFeishuAppCredentials(ctx);
  const resolved = await resolveFeishuBitableRef(ctx, {
    urlOrToken: input.urlOrToken,
    tableId: input.tableId,
    authMode: input.authMode,
    requiredScopes: ["bitable:app"],
  });
  if (!resolved.ok) return resolved;

  const { appToken, tableId, url, identityUsed } = resolved;
  const res = await callFeishuOpenApi(ctx, {
    method: "POST",
    path: `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records`,
    body: { fields: input.fields },
    authMode: input.authMode ?? identityUsed,
    requiredScopes: ["bitable:app"],
    actionLabel: "新增飞书多维表格记录",
  });
  if (!res.ok) return res;

  const record = (res.data.data as { record?: { record_id?: string; fields?: Record<string, unknown> } } | undefined)?.record;
  const createdId = record?.record_id?.trim() || "";
  return {
    ok: true,
    endpointId: ctx.endpoint.id,
    appId,
    identityUsed: res.identity,
    appToken,
    tableId,
    recordId: createdId,
    fields: simplifyBitableFields(record?.fields ?? input.fields),
    ...(url && createdId ? { recordUrl: buildFeishuBitableRecordUrl(url, tableId, createdId) } : {}),
  };
}

export async function createFeishuDocComment(
  ctx: FeishuWorkspaceContext,
  input: FeishuDocCommentOptions,
): Promise<FeishuDocCommentResponse> {
  const { appId } = getFeishuAppCredentials(ctx);
  const content = input.content.trim();
  if (!content) {
    return {
      ok: false,
      guidance: {
        reason: "api_error",
        endpointId: ctx.endpoint.id,
        appId,
        missingScopes: [],
        recommendedScopes: ["drive:drive"],
        canStartUserOAuth: false,
        message: "评论内容不能为空。",
        nextSteps: ["请填写要发表的飞书文档评论内容。"],
      },
    };
  }
  const parsed = parseFeishuResourceRef(input.urlOrToken, "auto");
  if (!parsed) {
    return {
      ok: false,
      guidance: {
        reason: "not_found",
        endpointId: ctx.endpoint.id,
        appId,
        missingScopes: [],
        recommendedScopes: ["drive:drive"],
        canStartUserOAuth: false,
        message: `无法解析飞书文档链接或 token：「${input.urlOrToken}」。`,
        nextSteps: ["请提供完整的飞书云文档或知识库 URL。"],
      },
    };
  }

  const authMode: FeishuAuthMode = input.authMode ?? "auto";
  let token = parsed.token;
  let fileType: string = input.fileType ?? (parsed.kind === "unknown" ? "docx" : parsed.kind);

  if (parsed.kind === "wiki") {
    const nodeRes = await callFeishuOpenApi(ctx, {
      path: `/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(token)}`,
      authMode,
      requiredScopes: ["wiki:wiki:readonly"],
      actionLabel: "解析知识库文档节点",
    });
    if (!nodeRes.ok) return nodeRes;
    const node = (nodeRes.data.data as { node?: Record<string, unknown> } | undefined)?.node ?? {};
    const objToken = typeof node.obj_token === "string" ? node.obj_token.trim() : "";
    const objType = typeof node.obj_type === "string" ? node.obj_type.trim().toLowerCase() : "";
    if (!objToken) {
      return {
        ok: false,
        guidance: {
          reason: "not_found",
          endpointId: ctx.endpoint.id,
          appId,
          missingScopes: [],
          recommendedScopes: ["drive:drive"],
          canStartUserOAuth: false,
          message: `知识库节点 ${token} 未关联文档对象。`,
          nextSteps: ["请检查知识库链接是否有效。"],
        },
      };
    }
    token = objToken;
    if (!input.fileType && (objType === "doc" || objType === "docx" || objType === "sheet" || objType === "file" || objType === "slides")) {
      fileType = objType;
    }
  }

  if (!["doc", "docx", "sheet", "file", "slides"].includes(fileType)) {
    fileType = "docx";
  }

  const res = await callFeishuOpenApi(ctx, {
    method: "POST",
    path: `/open-apis/drive/v1/files/${encodeURIComponent(token)}/comments?file_type=${encodeURIComponent(fileType)}`,
    body: {
      reply_list: {
        replies: [
          {
            content: {
              elements: [
                {
                  type: "text_run",
                  text_run: { text: content },
                },
              ],
            },
          },
        ],
      },
    },
    authMode,
    requiredScopes: ["drive:drive"],
    actionLabel: "在飞书云文档发表全文评论",
  });
  if (!res.ok) return res;

  const data = (res.data.data ?? {}) as {
    comment_id?: string;
    reply_list?: { replies?: Array<{ reply_id?: string }> };
  };
  return {
    ok: true,
    endpointId: ctx.endpoint.id,
    appId,
    identityUsed: res.identity,
    token,
    fileType,
    ...(typeof data.comment_id === "string" ? { commentId: data.comment_id } : {}),
    ...(typeof data.reply_list?.replies?.[0]?.reply_id === "string"
      ? { replyId: data.reply_list.replies[0].reply_id }
      : {}),
  };
}

/**
 * Manages RFC 8628 OAuth 2.0 Device Authorization sessions for EXISTING Feishu connectors
 * so users can grant User Access Token (UAT) permissions via an inline QR card without ever creating a new bot.
 */
export class FeishuUserOAuthService {
  private readonly sessions = new Map<string, ActiveFeishuOAuthSession>();
  private readonly completed = new Map<string, CompletedFeishuOAuthSession>();
  private readonly fetchImpl: typeof fetch;

  constructor(fetchImpl: typeof fetch = fetch) {
    this.fetchImpl = fetchImpl;
  }

  private pruneExpired() {
    const now = Date.now();
    for (const [id, session] of this.sessions.entries()) {
      if (session.expiresAt <= now) this.sessions.delete(id);
    }
    for (const [id, done] of this.completed.entries()) {
      if (done.expiresAt <= now) this.completed.delete(id);
    }
    while (this.sessions.size >= OAUTH_MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (!oldest) break;
      this.sessions.delete(oldest);
    }
    while (this.completed.size >= OAUTH_MAX_SESSIONS) {
      const oldest = this.completed.keys().next().value;
      if (!oldest) break;
      this.completed.delete(oldest);
    }
  }

  async begin(input: FeishuOAuthBeginInput): Promise<FeishuOAuthBeginResult> {
    this.pruneExpired();
    const apiDomain = normalizeFeishuApiDomain(input.apiDomain);
    const accountsBase = resolveFeishuAccountsBase(apiDomain, input.accountsBaseUrl);
    const isLark = isLarkDomain(apiDomain);
    const requestedScopes = [
      ...new Set([
        ...(input.includeDefaultDocScopes !== false ? [...FEISHU_DEFAULT_DOCS_READ_SCOPES] : []),
        ...(input.scopes ?? []).map((s) => s.trim()).filter(Boolean),
        "offline_access",
      ]),
    ];

    const basicAuth = Buffer.from(`${input.appId}:${input.appSecret}`, "utf8").toString("base64");
    const deviceAuthUrl = `${accountsBase}/oauth/v1/device_authorization`;
    const formBody = new URLSearchParams({
      client_id: input.appId,
      scope: requestedScopes.join(" "),
    }).toString();

    let res = await fetchJsonWithTimeout(this.fetchImpl, deviceAuthUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${basicAuth}`,
      },
      body: formBody,
    });

    // Some Feishu gateways / proxies accept JSON body with client_secret when form fails with 415/400
    if (res.status === 415) {
      res = await fetchJsonWithTimeout(this.fetchImpl, deviceAuthUrl, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          client_id: input.appId,
          client_secret: input.appSecret,
          scope: requestedScopes.join(" "),
        }),
      });
    }

    const deviceCode = typeof res.data.device_code === "string" ? res.data.device_code.trim() : "";
    const verificationUri = typeof res.data.verification_uri_complete === "string" && res.data.verification_uri_complete.trim()
      ? res.data.verification_uri_complete.trim()
      : (typeof res.data.verification_uri === "string" ? res.data.verification_uri.trim() : "");

    if (!res.ok || !deviceCode || !verificationUri) {
      const guidance = classifyFeishuApiError({
        httpStatus: res.status,
        data: res.data,
        endpointId: input.endpointId,
        appId: input.appId,
        apiDomain,
        identityUsed: "user",
        hasUserOAuth: false,
        requiredScopes: requestedScopes.filter((s) => s !== "offline_access"),
        actionLabel: "发起飞书个人身份扫码授权",
      });
      return { ok: false, guidance };
    }

    const expiresInRaw = Number(res.data.expires_in ?? res.data.expire_in ?? 240);
    const expiresInSeconds = Number.isFinite(expiresInRaw) && expiresInRaw > 0 ? Math.min(expiresInRaw, 3600) : 240;
    const intervalRaw = Number(res.data.interval ?? 5);
    const intervalSeconds = Number.isFinite(intervalRaw) && intervalRaw >= 2 ? Math.min(intervalRaw, 30) : 5;
    const userCode = typeof res.data.user_code === "string" && res.data.user_code.trim()
      ? res.data.user_code.trim()
      : undefined;

    const sessionId = randomUUID();
    this.sessions.set(sessionId, {
      sessionId,
      endpointId: input.endpointId,
      appId: input.appId,
      appSecret: input.appSecret,
      apiDomain,
      accountsBase,
      isLark,
      deviceCode,
      requestedScopes,
      intervalSeconds,
      expiresAt: Date.now() + expiresInSeconds * 1000,
    });

    return {
      ok: true,
      sessionId,
      endpointId: input.endpointId,
      appId: input.appId,
      isLark,
      verificationUri,
      ...(userCode ? { userCode } : {}),
      scopes: requestedScopes,
      expiresInSeconds,
      intervalSeconds,
    };
  }

  async poll(
    sessionId: string,
    onAuthorized: (endpointId: string, tokens: FeishuAuthorizedUserTokens) => Promise<void>,
  ): Promise<FeishuOAuthPollResult> {
    this.pruneExpired();
    const done = this.completed.get(sessionId);
    if (done) return done.result;

    const session = this.sessions.get(sessionId);
    if (!session) {
      return { status: "expired", error: "授权二维码已失效，请重新生成。" };
    }
    if (Date.now() >= session.expiresAt) {
      this.sessions.delete(sessionId);
      return { status: "expired", error: "授权二维码已过期，请刷新重新扫码。" };
    }

    const pollTokenEndpoint = async (url: string, useForm: boolean) => {
      if (useForm) {
        const basicAuth = Buffer.from(`${session.appId}:${session.appSecret}`, "utf8").toString("base64");
        return fetchJsonWithTimeout(this.fetchImpl, url, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            authorization: `Basic ${basicAuth}`,
          },
          body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            device_code: session.deviceCode,
            client_id: session.appId,
            client_secret: session.appSecret,
          }).toString(),
        });
      }
      return fetchJsonWithTimeout(this.fetchImpl, url, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: session.deviceCode,
          client_id: session.appId,
          client_secret: session.appSecret,
        }),
      });
    };

    const primaryTokenUrl = `${session.apiDomain}/open-apis/authen/v2/oauth/token`;
    let res = await pollTokenEndpoint(primaryTokenUrl, true);
    if (res.status === 415) {
      res = await pollTokenEndpoint(primaryTokenUrl, false);
    } else if (res.status === 404) {
      res = await pollTokenEndpoint(`${session.accountsBase}/oauth/v1/token`, true);
    }

    const payload = (res.data.data && typeof res.data.data === "object"
      ? (res.data.data as Record<string, unknown>)
      : res.data);
    const accessToken = typeof payload.access_token === "string" ? payload.access_token.trim() : "";

    if (accessToken) {
      this.sessions.delete(sessionId);
      const refreshToken = typeof payload.refresh_token === "string" && payload.refresh_token.trim()
        ? payload.refresh_token.trim()
        : undefined;
      const expiresInSec = Number(payload.expires_in ?? 7200);
      const expiresAt = Date.now() + (Number.isFinite(expiresInSec) && expiresInSec > 60 ? expiresInSec : 7200) * 1000;
      const refreshExpiresInSec = Number(payload.refresh_token_expires_in ?? payload.refresh_expires_in ?? 0);
      const refreshExpiresAt = Number.isFinite(refreshExpiresInSec) && refreshExpiresInSec > 60
        ? Date.now() + refreshExpiresInSec * 1000
        : undefined;
      const scopeRaw = typeof payload.scope === "string" && payload.scope.trim()
        ? payload.scope.trim()
        : session.requestedScopes.join(" ");
      const scopes = [...new Set(scopeRaw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];

      await onAuthorized(session.endpointId, {
        accessToken,
        ...(refreshToken ? { refreshToken } : {}),
        expiresAt,
        ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
        scopes,
      });

      const success: Extract<FeishuOAuthPollResult, { status: "success" }> = {
        status: "success",
        endpointId: session.endpointId,
        appId: session.appId,
        scopes,
        expiresAt,
        hasRefreshToken: Boolean(refreshToken),
      };
      this.completed.set(sessionId, {
        result: success,
        expiresAt: Date.now() + COMPLETED_OAUTH_TTL_MS,
      });
      return success;
    }

    const errCode = typeof payload.error === "string"
      ? payload.error.trim().toLowerCase()
      : (typeof res.data.error === "string" ? res.data.error.trim().toLowerCase() : "");
    if (errCode === "authorization_pending" || (!errCode && res.status < 400)) {
      return { status: "pending", intervalSeconds: session.intervalSeconds };
    }
    if (errCode === "slow_down") {
      session.intervalSeconds = Math.min(session.intervalSeconds + 5, 30);
      return { status: "pending", intervalSeconds: session.intervalSeconds };
    }
    if (errCode === "access_denied") {
      this.sessions.delete(sessionId);
      return { status: "denied", error: "已在手机端取消授权。" };
    }
    if (errCode === "expired_token") {
      this.sessions.delete(sessionId);
      return { status: "expired", error: "授权二维码已过期，请刷新重新扫码。" };
    }

    const desc = typeof payload.error_description === "string" && payload.error_description.trim()
      ? payload.error_description.trim()
      : (typeof res.data.msg === "string" && res.data.msg.trim()
        ? res.data.msg.trim()
        : (errCode || "飞书个人身份授权未能完成，请重试。"));
    this.sessions.delete(sessionId);
    return { status: "failed", error: desc };
  }
}

function compareNodeVersionDesc(a: string, b: string): number {
  const pa = a.replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10));
  const pb = b.replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const na = Number.isFinite(pa[i]) ? pa[i]! : 0;
    const nb = Number.isFinite(pb[i]) ? pb[i]! : 0;
    if (na !== nb) return nb - na;
  }
  return b.localeCompare(a);
}

function readNodeVersionManagerBinDirs(home: string): string[] {
  const result: string[] = [];
  const nvmRoot = join(home, ".nvm", "versions", "node");
  if (existsSync(nvmRoot)) {
    try {
      const versions = readdirSync(nvmRoot)
        .filter((name) => /^v\d+/i.test(name))
        .sort(compareNodeVersionDesc);
      for (const ver of versions) {
        result.push(join(nvmRoot, ver, "bin"));
      }
    } catch {
      // ignore unreadable nvm dir
    }
  }
  for (const dir of [
    join(home, ".volta", "bin"),
    join(home, ".fnm", "aliases", "default", "bin"),
    join(home, ".local", "share", "fnm", "aliases", "default", "bin"),
    join(home, "Library", "Application Support", "fnm", "aliases", "default", "bin"),
    join(home, ".asdf", "shims"),
    join(home, ".mise", "shims"),
    join(home, ".local", "share", "mise", "shims"),
    join(home, ".nodenv", "shims"),
    join(home, ".npm-global", "bin"),
  ]) {
    result.push(dir);
  }
  return result;
}

export function findExecutableOnPath(
  cmd: string,
  opts?: { homeDir?: string; pathEnv?: string; platform?: NodeJS.Platform },
): string | undefined {
  const platform = opts?.platform ?? process.platform;
  const dirs = new Set<string>();
  const pathEnv = opts?.pathEnv !== undefined ? opts.pathEnv : (process.env.PATH ?? "");
  for (const part of pathEnv.split(platform === "win32" ? ";" : ":")) {
    if (part.trim()) dirs.add(part.trim());
  }
  const home = opts?.homeDir?.trim() || homedir();
  for (const extra of [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".local", "bin"),
    join(home, ".bun", "bin"),
    join(home, ".pnpm-global", "bin"),
    join(home, "Library", "pnpm"),
    join(home, "go", "bin"),
    ...readNodeVersionManagerBinDirs(home),
  ]) {
    dirs.add(extra);
  }
  const suffixes = platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const candidate = join(dir, `${cmd}${suffix}`);
      try {
        accessSync(candidate, platform === "win32" ? constants.F_OK : constants.X_OK);
        return candidate;
      } catch {
        // continue
      }
    }
  }
  return undefined;
}

export function defaultLarkCliConfigPath(homeDir?: string): string {
  return join(homeDir?.trim() || homedir(), ".lark-cli", "config.json");
}

export function defaultLarkCliTokenStoreDir(opts?: {
  homeDir?: string;
  platform?: NodeJS.Platform;
  xdgConfigHome?: string;
  appData?: string;
}): string {
  const home = opts?.homeDir?.trim() || homedir();
  const platform = opts?.platform ?? process.platform;
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "lark-cli");
  }
  if (platform === "win32") {
    const appData = opts?.appData?.trim() || process.env.APPDATA?.trim() || join(home, "AppData", "Roaming");
    return join(appData, "lark-cli");
  }
  const xdg = opts?.xdgConfigHome?.trim() || process.env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  return join(xdg, "lark-cli");
}

/**
 * Returns local `lark-cli` state directories (`~/.lark-cli` and the encrypted user-token
 * store directory such as `~/Library/Application Support/lark-cli` on macOS) that must be
 * writable in owner CLI sandboxes so `lark-cli --as user` token refreshes never fail with
 * EPERM and destroy a rotated refresh_token.
 */
export function resolveLarkCliWritableDirs(opts?: {
  homeDir?: string;
  platform?: NodeJS.Platform;
  xdgConfigHome?: string;
  appData?: string;
  pathEnv?: string;
  ensureTokenDir?: boolean;
}): string[] {
  const home = opts?.homeDir?.trim() || homedir();
  const configDir = join(home, ".lark-cli");
  const tokenStoreDir = defaultLarkCliTokenStoreDir(opts);
  const hasConfigDir = existsSync(configDir);
  const hasTokenDir = existsSync(tokenStoreDir);
  if (!hasConfigDir && !hasTokenDir) {
    return [];
  }
  if (opts?.ensureTokenDir !== false && hasConfigDir && !hasTokenDir) {
    try {
      mkdirSync(tokenStoreDir, { recursive: true, mode: 0o700 });
    } catch {
      // Non-fatal: sandbox policy will still include existing directories
    }
  }
  const out: string[] = [];
  if (existsSync(configDir)) out.push(configDir);
  if (existsSync(tokenStoreDir) && !out.includes(tokenStoreDir)) out.push(tokenStoreDir);
  return out;
}

export function inspectLarkCliStatus(
  appId?: string,
  configPathOverride?: string,
  opts?: { homeDir?: string; pathEnv?: string; platform?: NodeJS.Platform },
): LarkCliStatus {
  const configPath = configPathOverride?.trim() || defaultLarkCliConfigPath(opts?.homeDir);
  const cliPath = findExecutableOnPath("lark-cli", opts);
  let configuredForThisApp = false;
  let profileName: string | undefined;

  if (appId?.trim()) {
    try {
      if (existsSync(configPath)) {
        const parsed = JSON.parse(readFileSync(configPath, "utf8")) as {
          apps?: Array<{ name?: string; appId?: string }>;
        };
        if (Array.isArray(parsed?.apps)) {
          const match = parsed.apps.find((a) => typeof a?.appId === "string" && a.appId.trim() === appId.trim());
          if (match) {
            configuredForThisApp = true;
            profileName = typeof match.name === "string" && match.name.trim() ? match.name.trim() : "default";
          }
        }
      }
    } catch {
      // Ignore unreadable or malformed config file during read-only inspection
    }
  }

  return {
    installed: Boolean(cliPath),
    ...(cliPath ? { path: cliPath } : {}),
    configPath,
    configuredForThisApp,
    ...(profileName ? { profileName } : {}),
  };
}

function readLarkCliConfigDoc(configPath: string): { exists: boolean; doc: Record<string, unknown>; rawApps: Array<Record<string, unknown>> } {
  if (!existsSync(configPath)) {
    return { exists: false, doc: {}, rawApps: [] };
  }
  let doc: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      doc = parsed as Record<string, unknown>;
    }
  } catch {
    doc = {};
  }
  const rawApps = Array.isArray(doc.apps)
    ? (doc.apps as Array<Record<string, unknown>>).filter((item) => item && typeof item === "object")
    : [];
  return { exists: true, doc, rawApps };
}

/**
 * Read-only check verifying whether `~/.lark-cli/config.json` already contains the exact
 * credentials and profile name for this Feishu connector. Never returns `appSecret`.
 */
export function inspectFeishuConnectorLarkCliSync(input: {
  appId: string;
  appSecret: string;
  domain?: string;
  profileName?: string;
  configPath?: string;
  homeDir?: string;
  pathEnv?: string;
  platform?: NodeJS.Platform;
}): LarkCliSyncCheckResult {
  const appId = input.appId.trim();
  const appSecret = input.appSecret.trim();
  if (!appId || !appSecret) {
    throw new Error("现有飞书连接缺少 App ID 或 App Secret，无法同步到 lark-cli。");
  }
  const domain = normalizeFeishuApiDomain(input.domain);
  const brand: "feishu" | "lark" = isLarkDomain(domain) ? "lark" : "feishu";
  const configPath = input.configPath?.trim() || defaultLarkCliConfigPath(input.homeDir);

  const { exists, rawApps } = readLarkCliConfigDoc(configPath);
  const requestedName = input.profileName?.trim();
  const existingByAppIdIdx = rawApps.findIndex((a) => typeof a.appId === "string" && a.appId.trim() === appId);
  const existingByNameIdx = requestedName
    ? rawApps.findIndex((a) => typeof a.name === "string" && a.name.trim() === requestedName)
    : -1;
  const targetIdx = existingByAppIdIdx >= 0 ? existingByAppIdIdx : existingByNameIdx;
  const existingEntry = targetIdx >= 0 ? rawApps[targetIdx] : undefined;
  const existingName = typeof existingEntry?.name === "string" ? existingEntry.name.trim() : "";
  const resolvedProfileName = requestedName
    || existingName
    || (rawApps.length === 0 ? "default" : "keyline");

  const existingAppId = typeof existingEntry?.appId === "string" ? existingEntry.appId.trim() : "";
  const existingAppSecret = typeof existingEntry?.appSecret === "string" ? existingEntry.appSecret.trim() : "";
  const existingBrand = typeof existingEntry?.brand === "string" ? existingEntry.brand.trim().toLowerCase() : "";
  const existingDomain = typeof existingEntry?.domain === "string" && existingEntry.domain.trim()
    ? normalizeFeishuApiDomain(existingEntry.domain)
    : "";

  const alreadySynced = Boolean(
    exists
    && existingEntry
    && existingName === resolvedProfileName
    && existingAppId === appId
    && existingAppSecret === appSecret
    && existingBrand === brand
    && existingDomain === domain,
  );

  const cliPath = findExecutableOnPath("lark-cli", {
    homeDir: input.homeDir,
    pathEnv: input.pathEnv,
    platform: input.platform,
  });

  return {
    alreadySynced,
    configPath,
    profileName: resolvedProfileName,
    appId,
    brand,
    domain,
    cliInstalled: Boolean(cliPath),
    ...(cliPath ? { cliPath } : {}),
  };
}

/**
 * Syncs an EXISTING Keyline Feishu connector's credentials into `~/.lark-cli/config.json`
 * so `lark-cli` reuses the exact same bot App ID without ever creating a new bot.
 * Idempotent: skips disk writes when the matching profile already holds identical credentials.
 * Never returns `appSecret`.
 */
export function syncFeishuConnectorToLarkCli(input: {
  appId: string;
  appSecret: string;
  domain?: string;
  profileName?: string;
  configPath?: string;
  homeDir?: string;
  pathEnv?: string;
  platform?: NodeJS.Platform;
}): LarkCliSyncResult {
  const check = inspectFeishuConnectorLarkCliSync(input);
  const { appId, brand, domain, configPath, profileName: resolvedProfileName, cliInstalled, cliPath } = check;
  const appSecret = input.appSecret.trim();

  const buildNextSteps = (alreadySynced: boolean): string[] => {
    const nextSteps: string[] = [];
    if (!cliInstalled) {
      nextSteps.push("本机尚未安装 `lark-cli`，请先执行：`npm install -g @larksuite/cli`（或使用 Keyline 已内置的飞书文档工具 / 官方 lark-mcp）。");
    }
    if (alreadySynced) {
      nextSteps.push(
        `\`${configPath}\` 已包含当前机器人的配置（配置名：${resolvedProfileName}），直接执行 \`lark-cli --profile ${resolvedProfileName} ...\` 即可，无需再次调用 \`feishu_bridge_sync\`。`,
      );
    } else {
      nextSteps.push(
        resolvedProfileName === "default"
          ? "如需在终端以个人身份调用 `lark-cli`，执行一次 `lark-cli auth login --recommend` 完成用户授权即可（将直接复用当前 App ID，无需新建机器人）。"
          : `如需在终端以个人身份调用该配置，执行 \`lark-cli auth login --recommend\`（配置名：${resolvedProfileName}，已复用当前 App ID，无需新建机器人）。`,
      );
    }
    return nextSteps;
  };

  if (check.alreadySynced) {
    return {
      ok: true,
      alreadySynced: true,
      configPath,
      profileName: resolvedProfileName,
      appId,
      brand,
      domain,
      cliInstalled,
      ...(cliPath ? { cliPath } : {}),
      note: "~/.lark-cli/config.json 已配置当前飞书机器人凭证，未重复写入；后续请直接使用 lark-cli，无需再调用 feishu_bridge_sync。",
      nextSteps: buildNextSteps(true),
    };
  }

  const { doc, rawApps } = readLarkCliConfigDoc(configPath);
  const requestedName = input.profileName?.trim();
  const existingByAppIdIdx = rawApps.findIndex((a) => typeof a.appId === "string" && a.appId.trim() === appId);
  const existingByNameIdx = requestedName
    ? rawApps.findIndex((a) => typeof a.name === "string" && a.name.trim() === requestedName)
    : -1;
  const targetIdx = existingByAppIdIdx >= 0 ? existingByAppIdIdx : existingByNameIdx;

  const nextEntry: Record<string, unknown> = {
    ...(targetIdx >= 0 ? rawApps[targetIdx] : {}),
    name: resolvedProfileName,
    appId,
    appSecret,
    brand,
    domain,
  };

  if (targetIdx >= 0) {
    rawApps[targetIdx] = nextEntry;
  } else {
    rawApps.push(nextEntry);
  }

  doc.apps = rawApps;
  if (typeof doc.defaultAs !== "string" || !doc.defaultAs.trim()) {
    doc.defaultAs = "auto";
  }

  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  writeFileSync(configPath, `${JSON.stringify(doc, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

  if (!input.configPath?.trim()) {
    try {
      mkdirSync(defaultLarkCliTokenStoreDir({ homeDir: input.homeDir, platform: input.platform }), { recursive: true, mode: 0o700 });
    } catch {
      // Non-fatal
    }
  }

  return {
    ok: true,
    alreadySynced: false,
    configPath,
    profileName: resolvedProfileName,
    appId,
    brand,
    domain,
    cliInstalled,
    ...(cliPath ? { cliPath } : {}),
    nextSteps: buildNextSteps(false),
  };
}

export function buildOfficialLarkMcpConfig(input: {
  appId: string;
  appSecret: string;
  domain?: string;
  serverId?: string;
  name?: string;
}): {
  id: string;
  name: string;
  transport: "stdio";
  command: string;
  args: string[];
  env: Record<string, string>;
  enabled: boolean;
} {
  const domain = normalizeFeishuApiDomain(input.domain);
  const id = (input.serverId?.trim() || "feishu-lark-mcp").toLowerCase();
  return {
    id,
    name: input.name?.trim() || `飞书官方 MCP (${input.appId})`,
    transport: "stdio",
    command: "npx",
    args: ["-y", "@larksuiteoapi/lark-mcp", "mcp", "-d", domain],
    env: {
      APP_ID: input.appId.trim(),
      APP_SECRET: input.appSecret.trim(),
    },
    enabled: true,
  };
}
