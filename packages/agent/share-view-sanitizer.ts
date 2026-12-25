import { createHash } from "node:crypto";
import { imageSize } from "image-size";
import {
  SHARE_ASSET_URI_PREFIX,
  SHARE_VIEW_ALLOWED_ASSET_MIMES,
  SHARE_VIEW_INLINE_IMAGE_MIMES,
  SHARE_VIEW_MAX_ASSETS_BYTES,
  SHARE_VIEW_MAX_ASSETS_COUNT,
  SHARE_VIEW_MAX_PAYLOAD_BYTES,
  SHARE_VIEW_MAX_SINGLE_ASSET_BYTES,
  type ShareViewAssetRef,
  type ShareViewAssetUploadInput,
  type ShareViewPayload,
  type ShareViewRedactionCategory,
  type ShareViewRedactionSummary,
  type ShareViewSanitizationFinding,
} from "../../src/shared/share-view.ts";
import { sanitizeTextForShare, type SanitizationFinding } from "./template-pack.ts";

const DATA_IMAGE_URI_RE = /data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)/gi;
const SENSITIVE_KEY_RE = /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|bearer[_-]?token|secret|client[_-]?secret|app[_-]?secret|password|passwd|private[_-]?key|authorization|cookie|set-cookie|session[_-]?token|webhook[_-]?secret)$/i;
const MAX_WALK_DEPTH = 32;

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

export function normalizeShareAssetMime(raw: string): string {
  const base = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base === "image/jpg") return "image/jpeg";
  return base;
}

export function verifyShareAssetMagicBytes(mime: string, data: Buffer): boolean {
  if (mime === "image/png") {
    return data.length >= 8
      && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
      && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a;
  }
  if (mime === "image/jpeg") {
    return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  }
  if (mime === "image/gif") {
    return data.length >= 6
      && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38
      && (data[4] === 0x37 || data[4] === 0x39) && data[5] === 0x61;
  }
  if (mime === "image/webp") {
    return data.length >= 12
      && data.subarray(0, 4).toString("ascii") === "RIFF"
      && data.subarray(8, 12).toString("ascii") === "WEBP";
  }
  if (mime === "application/pdf") {
    return data.length >= 5 && data.subarray(0, 5).toString("ascii") === "%PDF-";
  }
  return true;
}

export interface ShareAssetCollector {
  refs: ShareViewAssetRef[];
  uploads: ShareViewAssetUploadInput[];
  warnings: string[];
  totalBytes: number;
  addBuffer: (params: {
    name: string;
    mimeType: string;
    data: Buffer;
    inlineText?: string;
  }) => ShareViewAssetRef | null;
}

export function createShareAssetCollector(): ShareAssetCollector {
  const refs: ShareViewAssetRef[] = [];
  const uploads: ShareViewAssetUploadInput[] = [];
  const warnings: string[] = [];
  const dedupeByShaMime = new Map<string, ShareViewAssetRef>();
  let totalBytes = 0;
  let seq = 0;

  return {
    refs,
    uploads,
    warnings,
    get totalBytes() {
      return totalBytes;
    },
    addBuffer({ name, mimeType, data, inlineText }) {
      const normalizedMime = normalizeShareAssetMime(mimeType);
      if (!SHARE_VIEW_ALLOWED_ASSET_MIMES.has(normalizedMime)) {
        warnings.push(`已跳过不支持的附件类型：${name} (${normalizedMime || "unknown"})`);
        return null;
      }
      if (data.byteLength === 0) {
        warnings.push(`已跳过空附件：${name}`);
        return null;
      }
      if (data.byteLength > SHARE_VIEW_MAX_SINGLE_ASSET_BYTES) {
        warnings.push(`已跳过超大附件（超过 5 MB）：${name}`);
        return null;
      }
      if (!verifyShareAssetMagicBytes(normalizedMime, data)) {
        warnings.push(`已跳过文件头校验失败的附件：${name}`);
        return null;
      }

      const sha256 = sha256Hex(data);
      const dedupeKey = `${sha256}:${normalizedMime}`;
      const existing = dedupeByShaMime.get(dedupeKey);
      if (existing) return existing;

      if (refs.length >= SHARE_VIEW_MAX_ASSETS_COUNT) {
        warnings.push(`附件数量已达上限（${SHARE_VIEW_MAX_ASSETS_COUNT} 个），已跳过：${name}`);
        return null;
      }
      if (totalBytes + data.byteLength > SHARE_VIEW_MAX_ASSETS_BYTES) {
        warnings.push(`附件总大小超出 10 MB 上限，已跳过：${name}`);
        return null;
      }

      seq += 1;
      const assetId = `ast_${String(seq).padStart(2, "0")}`;
      let width: number | undefined;
      let height: number | undefined;
      if (SHARE_VIEW_INLINE_IMAGE_MIMES.has(normalizedMime)) {
        try {
          const dims = imageSize(data);
          if (typeof dims.width === "number" && dims.width > 0) width = dims.width;
          if (typeof dims.height === "number" && dims.height > 0) height = dims.height;
        } catch {
          // Best-effort dimension sniffing
        }
      }

      const cleanName = name.replace(/[\r\n\0/\\"]/g, "_").trim().slice(0, 180) || `${assetId}.${MIME_TO_EXT[normalizedMime] ?? "bin"}`;
      const ref: ShareViewAssetRef = {
        assetId,
        name: cleanName,
        mimeType: normalizedMime,
        sizeBytes: data.byteLength,
        sha256,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(inlineText !== undefined ? { inlineText } : {}),
      };

      refs.push(ref);
      uploads.push({
        assetId,
        name: cleanName,
        mimeType: normalizedMime,
        sha256,
        dataBase64: data.toString("base64"),
      });
      dedupeByShaMime.set(dedupeKey, ref);
      totalBytes += data.byteLength;
      return ref;
    },
  };
}

function extractInlineDataImages(
  input: string,
  sourceLabel: string,
  collector: ShareAssetCollector,
): string {
  if (!input.includes("data:image/")) return input;
  DATA_IMAGE_URI_RE.lastIndex = 0;
  let imgIdx = 0;
  return input.replace(DATA_IMAGE_URI_RE, (fullMatch, rawMime: string, rawB64: string) => {
    const mime = normalizeShareAssetMime(rawMime);
    const cleanB64 = rawB64.replace(/\s+/g, "");
    if (!cleanB64) return fullMatch;
    const buf = Buffer.from(cleanB64, "base64");
    if (buf.byteLength === 0) return fullMatch;
    imgIdx += 1;
    const ext = MIME_TO_EXT[mime] ?? "png";
    const safePrefix = sourceLabel.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "image";
    const added = collector.addBuffer({
      name: `${safePrefix}-${imgIdx}.${ext}`,
      mimeType: mime,
      data: buf,
    });
    if (!added) return "";
    return `${SHARE_ASSET_URI_PREFIX}${added.assetId}`;
  });
}

function sanitizeValueDeep(
  value: unknown,
  sourceLabel: string,
  collector: ShareAssetCollector,
  findings: SanitizationFinding[],
  depth = 0,
  parentKey?: string,
): unknown {
  if (depth > MAX_WALK_DEPTH) return null;
  if (value === null || value === undefined) return value;
  if (typeof value === "boolean" || typeof value === "number") {
    return Number.isFinite(value as number) || typeof value === "boolean" ? value : null;
  }
  if (typeof value === "string") {
    if (
      parentKey
      && SENSITIVE_KEY_RE.test(parentKey)
      && value.trim().length >= 6
      && !/^\[REDACTED/.test(value.trim())
    ) {
      findings.push({
        category: "secret",
        sourceLabel: `${sourceLabel}.${parentKey}`,
        preview: `字段 ${parentKey} 已自动脱敏`,
        count: 1,
      });
      return "[REDACTED]";
    }
    const withExtractedImages = extractInlineDataImages(value, sourceLabel, collector);
    const scrubbed = sanitizeTextForShare(withExtractedImages, sourceLabel, findings);
    return scrubbed.text;
  }
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined && typeof item !== "function" && typeof item !== "symbol")
      .map((item) => sanitizeValueDeep(item, sourceLabel, collector, findings, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") continue;
      out[key] = sanitizeValueDeep(entry, sourceLabel, collector, findings, depth + 1, key);
    }
    return out;
  }
  return undefined;
}

function aggregateFindings(findings: SanitizationFinding[]): {
  summary: ShareViewRedactionSummary;
  compactFindings: ShareViewSanitizationFinding[];
} {
  const categories: Partial<Record<ShareViewRedactionCategory, number>> = {};
  let total = 0;
  const grouped = new Map<string, ShareViewSanitizationFinding>();

  for (const f of findings) {
    const count = Math.max(1, Math.floor(f.count || 1));
    total += count;
    categories[f.category] = (categories[f.category] ?? 0) + count;
    const key = `${f.category}::${f.sourceLabel}::${f.preview}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.count += count;
    } else {
      grouped.set(key, {
        category: f.category,
        sourceLabel: f.sourceLabel,
        preview: f.preview,
        count,
      });
    }
  }

  return {
    summary: {
      sanitizationApplied: true,
      redactedCount: total,
      categories,
    },
    compactFindings: Array.from(grouped.values()).slice(0, 60),
  };
}

export interface SanitizeSharePayloadResult<T extends ShareViewPayload = ShareViewPayload> {
  payload: T;
  assets: ShareViewAssetUploadInput[];
  findings: ShareViewSanitizationFinding[];
  redaction: ShareViewRedactionSummary;
  estimatedPayloadBytes: number;
  estimatedAssetsBytes: number;
  warnings: string[];
}

/**
 * Recursively sanitizes a `keyline-share-view-v1` payload:
 * - Redacts secrets, private keys, webhooks, sensitive fields, and local home paths
 * - Extracts embedded `data:image/*;base64,...` strings into deduplicated `share-asset://` entries
 * - Merges pre-collected assets (e.g. selected conversation attachments)
 * - Reports size estimates and audit findings
 */
export function sanitizeShareViewPayload<T extends ShareViewPayload>(
  rawPayload: T,
  collector: ShareAssetCollector = createShareAssetCollector(),
): SanitizeSharePayloadResult<T> {
  const findings: SanitizationFinding[] = [];
  const label = rawPayload.kind === "tool_surface" ? "tool_surface" : "conversation";

  const sanitizedBase = sanitizeValueDeep(
    {
      ...rawPayload,
      // Re-attach canonical assets & redaction after traversal
      assets: [],
      redaction: { sanitizationApplied: true, redactedCount: 0, categories: {} },
    },
    label,
    collector,
    findings,
  ) as T;

  const { summary, compactFindings } = aggregateFindings(findings);
  const finalPayload: T = {
    ...sanitizedBase,
    redaction: summary,
    assets: collector.refs,
  };

  const estimatedPayloadBytes = Buffer.byteLength(JSON.stringify(finalPayload), "utf8");
  const warnings = [...collector.warnings];
  if (estimatedPayloadBytes > SHARE_VIEW_MAX_PAYLOAD_BYTES) {
    warnings.push(
      `快照正文体积（${(estimatedPayloadBytes / (1024 * 1024)).toFixed(2)} MiB）超出 2 MiB 上限，请减少选中的对话轮次或附件文档。`,
    );
  } else if (estimatedPayloadBytes > SHARE_VIEW_MAX_PAYLOAD_BYTES * 0.85) {
    warnings.push(
      `快照正文体积较大（${(estimatedPayloadBytes / (1024 * 1024)).toFixed(2)} MiB），接近 2 MiB 上限。`,
    );
  }

  return {
    payload: finalPayload,
    assets: collector.uploads,
    findings: compactFindings,
    redaction: summary,
    estimatedPayloadBytes,
    estimatedAssetsBytes: collector.totalBytes,
    warnings,
  };
}
