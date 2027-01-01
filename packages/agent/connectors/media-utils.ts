import type { ConnectorAttachmentKind, OutboundAttachment } from "./types.ts";

export const MAX_CONNECTOR_MEDIA_BYTES = 12 * 1024 * 1024;
export const MAX_CONNECTOR_ATTACHMENTS_PER_MESSAGE = 4;

const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".xml": "application/xml",
  ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".amr": "audio/amr",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
  "image/svg+xml": ".svg",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "application/json": ".json",
  "application/zip": ".zip",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/opus": ".opus",
  "audio/amr": ".amr",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
};

export function isSafeHttpUrl(raw?: string | null): boolean {
  if (!raw || typeof raw !== "string") return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function detectPlaintextMagicMime(buf: Buffer): string | null {
  if (buf.length >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (buf.length >= 6) {
    const head6 = buf.subarray(0, 6).toString("ascii");
    if (head6 === "GIF87a" || head6 === "GIF89a") return "image/gif";
  }
  if (buf.length >= 12
    && buf.subarray(0, 4).toString("ascii") === "RIFF"
    && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  if (buf.length >= 5 && buf.subarray(0, 5).toString("ascii") === "%PDF-") {
    return "application/pdf";
  }
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    return "application/zip";
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString("ascii") === "OggS") {
    return "audio/ogg";
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buf.subarray(8, 12).toString("ascii");
    return brand === "qt  " ? "video/quicktime" : "video/mp4";
  }
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return "video/webm";
  }
  return null;
}

export function inferMimeFromFilename(name?: string): string | null {
  if (!name) return null;
  const clean = name.trim().toLowerCase();
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return null;
  return EXT_TO_MIME[clean.slice(dot)] ?? null;
}

export function detectMimeFromBuffer(
  buf: Buffer,
  fallbackName?: string,
  headerContentType?: string,
  hintMime?: string,
): string {
  const extMime = inferMimeFromFilename(fallbackName);
  const magic = detectPlaintextMagicMime(buf);
  if (magic) {
    // Office documents (docx/xlsx/pptx) are ZIP containers; preserve extension MIME when known
    if (magic === "application/zip" && extMime && extMime.includes("officedocument")) {
      return extMime;
    }
    return magic;
  }
  const cleanHeader = (headerContentType ?? "").split(";")[0]?.trim().toLowerCase();
  if (cleanHeader && cleanHeader !== "application/octet-stream" && cleanHeader !== "binary/octet-stream") {
    return cleanHeader;
  }
  if (extMime) return extMime;
  if (hintMime && hintMime.trim()) return hintMime.trim().toLowerCase();
  return "application/octet-stream";
}

export function defaultAttachmentName(
  kind: ConnectorAttachmentKind,
  mime: string,
  providedName?: string,
  placeholderStem?: string,
): string {
  const trimmed = (providedName ?? "").replace(/[\\/:\u0000-\u001F\u007F]/g, "_").trim();
  const ext = MIME_TO_EXT[mime.toLowerCase()] ?? (kind === "image" ? ".png" : kind === "audio" ? ".ogg" : kind === "video" ? ".mp4" : ".bin");
  if (trimmed) {
    if (/\.[a-z0-9]{1,8}$/i.test(trimmed)) {
      // If a generic placeholder like "image.png" or "video.mp4" was provided but magic bytes say otherwise, align extension
      const stem = trimmed.slice(0, trimmed.lastIndexOf("."));
      if ((stem.toLowerCase() === "image" || stem.toLowerCase() === "video" || stem.toLowerCase() === placeholderStem?.toLowerCase()) && MIME_TO_EXT[mime.toLowerCase()]) {
        return `${stem}${ext}`;
      }
      return trimmed.slice(0, 180);
    }
    return `${trimmed.slice(0, 170)}${ext}`;
  }
  const stem = kind === "image" ? "image" : kind === "audio" ? "audio" : kind === "video" ? "video" : "attachment";
  return `${stem}${ext}`;
}

export async function readBoundedResponseBuffer(
  res: Response,
  maxBytes = MAX_CONNECTOR_MEDIA_BYTES,
): Promise<Buffer> {
  const contentLengthRaw = res.headers.get("content-length");
  if (contentLengthRaw) {
    const declared = Number(contentLengthRaw);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`附件体积超出限制 (${declared} > ${maxBytes} bytes)`);
    }
  }
  if (!res.body) {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(`附件体积超出限制 (${ab.byteLength} > ${maxBytes} bytes)`);
    }
    return Buffer.from(ab);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`附件体积超出限制 (> ${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)), total);
}

export function formatBytesReadable(sizeBytes?: number): string {
  if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes) || sizeBytes <= 0) return "";
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatOutboundAttachmentFallback(attachments: readonly OutboundAttachment[]): string {
  if (!attachments.length) return "";
  const lines = attachments.map((att) => {
    const size = formatBytesReadable(att.sizeBytes);
    const metaParts = [att.mime, size].filter(Boolean).join(", ");
    const suffix = att.url && isSafeHttpUrl(att.url) ? ` — ${att.url}` : "";
    return `- ${att.name}${metaParts ? ` (${metaParts})` : ""}${suffix}`;
  });
  return `📎 附件（可在 Keyline 桌面端查看原文件）：\n${lines.join("\n")}`;
}
