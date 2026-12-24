/**
 * Shared protocol & pure utilities for Keyline cloud-hosted read-only snapshots
 * (`keyline-share-view-v1`), covering A2UI tool surfaces and conversations/matters.
 *
 * Pure module (zero Node-only imports): shared across Agent runtime, Desktop UI,
 * and the standalone web Share Viewer (`share.html`).
 */

import {
  applyA2UIMessages,
  type A2UIComponent,
  type A2UIResponse,
  type A2UISurfaceState,
  type A2UIToolEmbedSpec,
} from "../../packages/agent/a2ui.ts";
import type { AgentAvatar, ToolSourceKind } from "../../packages/agent/protocol.ts";

export const SHARE_VIEW_SCHEMA_V1 = "keyline-share-view-v1" as const;
export const SHARE_ASSET_URI_PREFIX = "share-asset://" as const;

export const SHARE_VIEW_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
export const SHARE_VIEW_MAX_ASSETS_BYTES = 10 * 1024 * 1024;
export const SHARE_VIEW_MAX_SINGLE_ASSET_BYTES = 5 * 1024 * 1024;
export const SHARE_VIEW_MAX_ASSETS_COUNT = 40;
export const SHARE_VIEW_INLINE_TEXT_MAX_BYTES = 64 * 1024;

export const SHARE_VIEW_INLINE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export const SHARE_VIEW_ALLOWED_ASSET_MIMES = new Set([
  ...SHARE_VIEW_INLINE_IMAGE_MIMES,
  "text/plain",
  "text/markdown",
  "application/json",
  "text/csv",
  "application/pdf",
]);

export type ShareViewKind = "tool_surface" | "conversation";
export type ShareViewRedactionCategory = "secret" | "private_key" | "webhook" | "local_path";

export interface ShareViewAssetRef {
  assetId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  width?: number;
  height?: number;
  /** Small UTF-8 text/Markdown/JSON/CSV artifact (<= 64 KiB) inlined for instant preview. */
  inlineText?: string;
}

export interface ShareViewRedactionSummary {
  sanitizationApplied: boolean;
  redactedCount: number;
  categories: Partial<Record<ShareViewRedactionCategory, number>>;
}

export interface ShareViewSanitizationFinding {
  category: ShareViewRedactionCategory;
  sourceLabel: string;
  preview: string;
  count: number;
}

export interface ShareViewThemeHint {
  appearance?: "light" | "dark" | "system";
  presetId?: string;
}

export interface ShareViewToolOrigin {
  toolSlug: string;
  toolTitle: string;
  toolIcon?: string;
  sourceKind: ToolSourceKind;
  marketplaceSlug?: string;
  spaceTemplateSlug?: string;
}

export interface SharedToolSurfacePayload {
  schema: typeof SHARE_VIEW_SCHEMA_V1;
  kind: "tool_surface";
  capturedAt: number;
  appVersion: string;
  title: string;
  summary?: string;
  themeHint?: ShareViewThemeHint;
  redaction: ShareViewRedactionSummary;
  origin: ShareViewToolOrigin;
  surface: A2UISurfaceState;
  assets: ShareViewAssetRef[];
}

export interface SharedConversationParticipant {
  id: string;
  role: "user" | "assistant" | "system";
  name: string;
  roleTitle?: string;
  avatar?: AgentAvatar;
  monogram?: string;
  tone?: string;
}

export interface SharedInlineToolSnapshot {
  embedKey: string;
  embedId?: string;
  toolId: string;
  toolSlug: string;
  toolTitle: string;
  toolIcon?: string;
  title?: string;
  subtitle?: string;
  height?: number;
  surface?: A2UISurfaceState;
  unavailableReason?: string;
  fallbackMarkdown?: string;
}

export interface SharedConversationStepSummary {
  label: string;
  kind: "thinking" | "tool";
  status?: string;
  detail?: string;
}

export interface SharedConversationMessage {
  id: string;
  runId?: string;
  role: "user" | "assistant" | "system";
  senderId?: string;
  senderName?: string;
  createdAt: number;
  content: string;
  inlineTools?: SharedInlineToolSnapshot[];
  attachmentAssetIds?: string[];
  steps?: SharedConversationStepSummary[];
}

export interface SharedConversationDocument {
  docKey: string;
  title: string;
  kind: string;
  status?: string;
  content: string;
  updatedAt?: number;
}

export interface SharedConversationPayload {
  schema: typeof SHARE_VIEW_SCHEMA_V1;
  kind: "conversation";
  capturedAt: number;
  appVersion: string;
  title: string;
  summary?: string;
  themeHint?: ShareViewThemeHint;
  redaction: ShareViewRedactionSummary;
  conversation: {
    sourceType: "channel" | "matter";
    sourceTitle?: string;
    totalMessageCount: number;
    participants: SharedConversationParticipant[];
    messages: SharedConversationMessage[];
  };
  documents?: SharedConversationDocument[];
  assets: ShareViewAssetRef[];
}

export type ShareViewPayload = SharedToolSurfacePayload | SharedConversationPayload;

// ---------------------------------------------------------------------------
// Cloud API DTOs (aligned with Keyline-Cloud share-view.service.ts)
// ---------------------------------------------------------------------------

export interface ShareViewQuotaDto {
  used: number;
  limit: number;
  hasPersonalCloud: boolean;
}

export interface SharedViewMetaDto {
  toolSlug?: string;
  toolTitle?: string;
  toolIcon?: string;
  marketplaceSlug?: string;
  spaceTemplateSlug?: string;
  messageCount?: number;
  documentCount?: number;
  hasInlineTools?: boolean;
  assetCount?: number;
  redactedCount?: number;
  appVersion?: string;
  [key: string]: unknown;
}

export interface SharedViewSpaceGrantDto {
  spaceId: string;
  spaceName: string;
  spaceIcon: string;
  spaceColor: string;
  spacePinned: boolean;
  sharedAt: number;
  shareUrl: string;
}

export interface SharedViewSummaryDto {
  id: string;
  kind: ShareViewKind;
  title: string;
  summary: string;
  sourceKey?: string;
  authorUserId: string;
  authorName: string;
  publicEnabled: boolean;
  publicToken?: string;
  publicUrl?: string;
  spaces: SharedViewSpaceGrantDto[];
  meta: SharedViewMetaDto;
  payloadSizeBytes: number;
  totalAssetsBytes: number;
  viewCount: number;
  expiresAt: number | null;
  expired: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SpaceSharedViewSummaryDto {
  id: string;
  spaceId: string;
  kind: ShareViewKind;
  title: string;
  summary: string;
  authorUserId: string;
  authorName: string;
  spacePinned: boolean;
  sharedAt: number;
  shareUrl: string;
  meta: SharedViewMetaDto;
  payloadSizeBytes: number;
  totalAssetsBytes: number;
  viewCount: number;
  expiresAt: number | null;
  createdAt: number;
  updatedAt: number;
  isMine: boolean;
  canManage: boolean;
}

export interface SharedViewAssetMetaDto {
  assetId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  url: string;
}

export interface SharedViewReadResult {
  share: {
    id: string;
    kind: ShareViewKind;
    title: string;
    summary: string;
    authorName: string;
    spaceId?: string;
    spaceName?: string;
    meta: SharedViewMetaDto;
    viewCount: number;
    expiresAt: number | null;
    createdAt: number;
    updatedAt: number;
  };
  payload: ShareViewPayload;
  assets: SharedViewAssetMetaDto[];
}

export interface ShareViewAssetUploadInput {
  assetId: string;
  name: string;
  mimeType: string;
  dataBase64?: string;
  sha256?: string;
}

export interface ShareViewLocalBinding {
  sourceKey: string;
  shareId: string;
  serverUrl: string;
  kind: ShareViewKind;
  title: string;
  publicEnabled: boolean;
  publicUrl?: string;
  spaceIds: string[];
  updatedAt: number;
}

// ---------------------------------------------------------------------------
// Capture & Preflight RPC contracts
// ---------------------------------------------------------------------------

export interface ShareViewSchemaResultInput {
  input?: Record<string, unknown>;
  output?: unknown;
  durationMs?: number;
  a2ui?: A2UIResponse;
  viewHtml?: string;
}

export interface ShareViewToolCaptureInput {
  toolId?: string;
  toolSlug?: string;
  toolTitle?: string;
  toolIcon?: string;
  sourceKind?: ToolSourceKind;
  surface?: A2UISurfaceState;
  schemaResult?: ShareViewSchemaResultInput;
  title?: string;
  summary?: string;
  themeHint?: ShareViewThemeHint;
  includeMarketplaceOrigin?: boolean;
}

export interface ShareViewConversationCaptureInput {
  sourceType: "channel" | "matter";
  channelId?: string;
  rootTaskId?: string;
  title?: string;
  summary?: string;
  themeHint?: ShareViewThemeHint;
  selectedMessageIds?: string[];
  selectedTurnIds?: string[];
  recentTurns?: number;
  includeInlineTools?: boolean;
  includeArtifacts?: boolean;
  selectedArtifactIds?: string[];
  includeDocuments?: boolean;
  selectedDocKeys?: string[];
  includeStepSummaries?: boolean;
}

export interface ShareViewConversationTurnOption {
  turnId: string;
  runId?: string;
  preview: string;
  replyPreview?: string;
  createdAt: number;
  senderName?: string;
  hasInlineTools: boolean;
  artifactCount: number;
  stepCount: number;
}

export interface ShareViewConversationArtifactOption {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  supported: boolean;
  reason?: string;
}

export interface ShareViewConversationDocOption {
  docKey: string;
  title: string;
  kind: string;
  sizeBytes: number;
}

export interface ShareViewConversationInspectResult {
  sourceKey: string;
  sourceType: "channel" | "matter";
  defaultTitle: string;
  defaultSummary: string;
  turns: ShareViewConversationTurnOption[];
  artifacts: ShareViewConversationArtifactOption[];
  documents: ShareViewConversationDocOption[];
  existingShare?: SharedViewSummaryDto | null;
}

export interface ShareViewPreflightResult {
  sourceKey: string;
  kind: ShareViewKind;
  title: string;
  summary: string;
  payload: ShareViewPayload;
  assets: ShareViewAssetUploadInput[];
  findings: ShareViewSanitizationFinding[];
  redaction: ShareViewRedactionSummary;
  estimatedPayloadBytes: number;
  estimatedAssetsBytes: number;
  warnings: string[];
  existingShare?: SharedViewSummaryDto | null;
}

export interface ShareViewPublishInput {
  mode: "create" | "update";
  shareId?: string;
  sourceKey?: string;
  kind: ShareViewKind;
  title: string;
  summary?: string;
  publicEnabled: boolean;
  spaceIds: string[];
  expiresInDays?: number | null;
  payload: ShareViewPayload;
  assets: ShareViewAssetUploadInput[];
}

export interface ShareViewPublishResult {
  share: SharedViewSummaryDto;
  quota?: ShareViewQuotaDto;
}

// ---------------------------------------------------------------------------
// Deterministic embed key & asset URL resolution helpers
// ---------------------------------------------------------------------------

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function stableJsonForKey(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJsonForKey).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJsonForKey(v)}`).join(",")}}`;
}

/**
 * Deterministic key linking an embedded tool fence in markdown to its frozen
 * `SharedInlineToolSnapshot` inside `SharedConversationMessage.inlineTools`.
 */
export function computeInlineToolEmbedKey(spec: Pick<A2UIToolEmbedSpec, "toolId" | "embedId" | "title" | "input">): string {
  const eid = spec.embedId?.trim();
  if (eid) return `embed:${eid}`;
  const sig = stableJsonForKey({
    toolId: spec.toolId.trim(),
    title: spec.title?.trim() || "",
    input: spec.input ?? {},
  });
  return `inline:${spec.toolId.trim()}:${fnv1aHex(sig)}`;
}

/**
 * Resolve a `share-asset://<assetId>` reference to its concrete HTTP or blob URL.
 */
export function resolveShareAssetUri(
  raw: string,
  assetUrlById: ReadonlyMap<string, string>,
): string {
  if (!raw.startsWith(SHARE_ASSET_URI_PREFIX)) return raw;
  const assetId = raw.slice(SHARE_ASSET_URI_PREFIX.length).trim();
  if (!assetId) return "";
  return assetUrlById.get(assetId) ?? "";
}

function rewriteShareAssetStringsDeep(
  value: unknown,
  assetUrlById: ReadonlyMap<string, string>,
  depth = 0,
): unknown {
  if (depth > 32 || value === null || value === undefined) return value;
  if (typeof value === "string") {
    if (value.startsWith(SHARE_ASSET_URI_PREFIX)) {
      return resolveShareAssetUri(value, assetUrlById);
    }
    if (value.includes(SHARE_ASSET_URI_PREFIX)) {
      return value.replace(/share-asset:\/\/([a-zA-Z0-9_-]{1,64})/g, (match, id: string) => (
        assetUrlById.get(id) ?? match
      ));
    }
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = rewriteShareAssetStringsDeep(item, assetUrlById, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const next = rewriteShareAssetStringsDeep(v, assetUrlById, depth + 1);
      if (next !== v) changed = true;
      out[k] = next;
    }
    return changed ? out : value;
  }
  return value;
}

export function resolveSurfaceAssetUrls(
  surface: A2UISurfaceState,
  assetUrlById: ReadonlyMap<string, string>,
): A2UISurfaceState {
  if (assetUrlById.size === 0) return surface;
  return {
    ...surface,
    components: rewriteShareAssetStringsDeep(surface.components, assetUrlById) as Record<string, A2UIComponent>,
    dataModel: rewriteShareAssetStringsDeep(surface.dataModel, assetUrlById) as Record<string, unknown>,
  };
}

/**
 * Convert a Schema-form Micro-Tool's last execution into a read-only `A2UISurfaceState`
 * so users can share schema tool results with the exact same snapshot viewer.
 */
export function buildReadOnlySurfaceFromSchemaResult(opts: {
  toolSlug: string;
  toolTitle: string;
  schemaResult: ShareViewSchemaResultInput;
}): A2UISurfaceState {
  const { toolSlug, toolTitle, schemaResult } = opts;

  if (schemaResult.a2ui?.messages?.length) {
    const applied = applyA2UIMessages(null, schemaResult.a2ui.messages);
    if (applied) return applied;
  }

  const components: Record<string, A2UIComponent> = {};
  const childIds: string[] = [];

  const metaItems: Array<{ label: string; value: string; mono?: boolean }> = [
    { label: "工具", value: toolTitle },
    { label: "标识", value: toolSlug, mono: true },
  ];
  if (typeof schemaResult.durationMs === "number" && Number.isFinite(schemaResult.durationMs)) {
    metaItems.push({ label: "耗时", value: `${Math.round(schemaResult.durationMs)} ms`, mono: true });
  }
  components["meta"] = {
    id: "meta",
    type: "KeyValue",
    layout: "inline",
    items: metaItems,
  };
  childIds.push("meta");

  const hasInput = Boolean(schemaResult.input && Object.keys(schemaResult.input).length > 0);
  if (hasInput) {
    components["input_section"] = {
      id: "input_section",
      type: "Collapsible",
      title: "运行参数",
      defaultOpen: false,
      code: JSON.stringify(schemaResult.input, null, 2),
      language: "json",
      copyable: true,
    };
    childIds.push("input_section");
  }

  const output = schemaResult.output;
  if (output === null || output === undefined || output === "") {
    components["output_empty"] = {
      id: "output_empty",
      type: "EmptyState",
      title: "暂无运行结果",
      description: "先运行一次工具后再分享，可将本次参数与输出结果生成只读快照。",
    };
    childIds.push("output_empty");
  } else if (typeof output === "string") {
    components["output_text"] = {
      id: "output_text",
      type: "CodeBlock",
      title: "输出结果",
      code: output,
      language: "text",
      copyable: true,
      maxHeight: 560,
    };
    childIds.push("output_text");
  } else {
    components["output_json"] = {
      id: "output_json",
      type: "JsonTree",
      rootLabel: "output",
      data: output,
    };
    childIds.push("output_json");
    components["output_raw"] = {
      id: "output_raw",
      type: "Collapsible",
      title: "原始 JSON",
      defaultOpen: false,
      code: JSON.stringify(output, null, 2),
      language: "json",
      copyable: true,
    };
    childIds.push("output_raw");
  }

  components["root"] = {
    id: "root",
    type: "Column",
    gap: "md",
    padding: "md",
    children: childIds,
  };

  return {
    surfaceId: `schema:${toolSlug}`,
    rootId: "root",
    title: toolTitle,
    layout: "compact",
    components,
    dataModel: {},
  };
}
