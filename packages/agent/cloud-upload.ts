import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export const UPLOAD_CHUNK_PREFIX = Buffer.from("KLU1\n");
export const MAX_UPLOAD_CHUNK_BYTES = 1024 * 1024;
export const MAX_UPLOAD_TOTAL_BYTES = 16 * 1024 * 1024;
export const MAX_ACTIVE_STAGED_BYTES = 64 * 1024 * 1024;
export const STAGED_UPLOAD_TTL_MS = 10 * 60 * 1000;
const HEADER_LIMIT = 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ParsedCloudUploadFrame {
  reqId: string;
  uploadId: string;
  offset: number;
  total: number;
  filename: string;
  mimeType: string;
  bytes: Buffer;
}

export interface StagedUploadReceipt {
  stagedAttachmentId: string;
  uploadId: string;
  offset: number;
  nextOffset: number | null;
  total: number;
  complete: boolean;
}

export interface ConsumedStagedAttachment {
  localPath: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

interface StagedEntry {
  stagedAttachmentId: string;
  uploadId: string;
  localPath: string;
  filename: string;
  mimeType: string;
  total: number;
  written: number;
  complete: boolean;
  updatedAt: number;
}

function sanitizeFilename(raw: string): string {
  const cleaned = raw.replace(/[/\\:\0\r\n]/g, "_").trim().slice(0, 180);
  return cleaned || "attachment.bin";
}

export function isCloudUploadFrame(buf: Buffer): boolean {
  return buf.byteLength >= UPLOAD_CHUNK_PREFIX.byteLength
    && buf.subarray(0, UPLOAD_CHUNK_PREFIX.byteLength).equals(UPLOAD_CHUNK_PREFIX);
}

export function parseCloudUploadFrame(buf: Buffer): ParsedCloudUploadFrame | null {
  if (!isCloudUploadFrame(buf)) return null;
  const nl = buf.indexOf(10, UPLOAD_CHUNK_PREFIX.byteLength);
  if (nl < 0 || nl - UPLOAD_CHUNK_PREFIX.byteLength > HEADER_LIMIT) return null;
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(buf.subarray(UPLOAD_CHUNK_PREFIX.byteLength, nl).toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  const reqId = typeof header.reqId === "string" ? header.reqId.trim() : "";
  const uploadId = typeof header.uploadId === "string" ? header.uploadId.trim() : "";
  const offset = Number(header.offset);
  const total = Number(header.total);
  const filename = typeof header.filename === "string" ? sanitizeFilename(header.filename) : "attachment.bin";
  const mimeType = typeof header.mimeType === "string" && header.mimeType.trim()
    ? header.mimeType.trim().slice(0, 120)
    : "application/octet-stream";
  const bytes = buf.subarray(nl + 1);

  if (
    !reqId
    || reqId.length > 128
    || !UUID_RE.test(uploadId)
    || !Number.isSafeInteger(offset)
    || offset < 0
    || !Number.isSafeInteger(total)
    || total < 1
    || total > MAX_UPLOAD_TOTAL_BYTES
    || bytes.byteLength < 1
    || bytes.byteLength > MAX_UPLOAD_CHUNK_BYTES
    || offset + bytes.byteLength > total
  ) {
    return null;
  }

  return { reqId, uploadId, offset, total, filename, mimeType, bytes };
}

/**
 * Zero-retention local temporary staging for KLU1 binary attachment chunks streamed
 * from Cloud directly to the online desktop workstation.
 */
export class StagedUploadManager {
  private readonly stagingDir: string;
  private readonly byUploadId = new Map<string, StagedEntry>();
  private readonly byStagedId = new Map<string, StagedEntry>();
  private activeBytes = 0;

  constructor(dataDir: string) {
    this.stagingDir = join(dataDir, "staged-uploads");
  }

  sweepExpired(now = Date.now()): void {
    for (const entry of [...this.byUploadId.values()]) {
      if (now - entry.updatedAt > STAGED_UPLOAD_TTL_MS) {
        this.removeEntry(entry, true);
      }
    }
  }

  private removeEntry(entry: StagedEntry, unlinkFile: boolean): void {
    this.byUploadId.delete(entry.uploadId);
    this.byStagedId.delete(entry.stagedAttachmentId);
    this.activeBytes = Math.max(0, this.activeBytes - entry.written);
    if (unlinkFile) {
      try {
        if (existsSync(entry.localPath)) rmSync(entry.localPath, { force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  }

  acceptChunk(frame: ParsedCloudUploadFrame, now = Date.now()): StagedUploadReceipt {
    this.sweepExpired(now);
    let entry = this.byUploadId.get(frame.uploadId);
    if (!entry) {
      if (frame.offset !== 0) {
        throw new Error("分片上传必须从偏移 0 开始。");
      }
      if (this.activeBytes + frame.total > MAX_ACTIVE_STAGED_BYTES) {
        throw new Error("本机临时附件暂存空间已满，请稍后重试。");
      }
      mkdirSync(this.stagingDir, { recursive: true, mode: 0o700 });
      const stagedAttachmentId = `stg_${randomUUID().replace(/-/g, "")}`;
      const localPath = join(this.stagingDir, `klu1-${stagedAttachmentId}`);
      writeFileSync(localPath, frame.bytes, { mode: 0o600, flag: "wx" });
      const complete = frame.bytes.byteLength === frame.total;
      entry = {
        stagedAttachmentId,
        uploadId: frame.uploadId,
        localPath,
        filename: frame.filename,
        mimeType: frame.mimeType,
        total: frame.total,
        written: frame.bytes.byteLength,
        complete,
        updatedAt: now,
      };
      this.byUploadId.set(frame.uploadId, entry);
      this.byStagedId.set(stagedAttachmentId, entry);
      this.activeBytes += frame.bytes.byteLength;
      return {
        stagedAttachmentId,
        uploadId: frame.uploadId,
        offset: 0,
        nextOffset: complete ? null : entry.written,
        total: frame.total,
        complete,
      };
    }

    if (entry.complete) {
      throw new Error("该附件上传已完成，请勿重复写入。");
    }
    if (entry.total !== frame.total || frame.offset !== entry.written) {
      throw new Error(`分片偏移不连续（期望 ${entry.written}，收到 ${frame.offset}）。`);
    }
    if (this.activeBytes + frame.bytes.byteLength > MAX_ACTIVE_STAGED_BYTES) {
      this.removeEntry(entry, true);
      throw new Error("本机临时附件暂存空间已满，请稍后重试。");
    }

    appendFileSync(entry.localPath, frame.bytes);
    entry.written += frame.bytes.byteLength;
    entry.updatedAt = now;
    entry.complete = entry.written === entry.total;
    this.activeBytes += frame.bytes.byteLength;

    return {
      stagedAttachmentId: entry.stagedAttachmentId,
      uploadId: entry.uploadId,
      offset: frame.offset,
      nextOffset: entry.complete ? null : entry.written,
      total: entry.total,
      complete: entry.complete,
    };
  }

  consume(stagedAttachmentId: string, now = Date.now()): ConsumedStagedAttachment {
    this.sweepExpired(now);
    const id = stagedAttachmentId.trim();
    const entry = this.byStagedId.get(id);
    if (!entry || !entry.complete || !existsSync(entry.localPath)) {
      throw new Error("找不到已暂存的附件或传输未完成，请重新选择文件发送。");
    }
    // Detach from manager so the workspace store takes ownership of the staged file.
    this.removeEntry(entry, false);
    return {
      localPath: entry.localPath,
      filename: entry.filename,
      mimeType: entry.mimeType,
      sizeBytes: entry.total,
    };
  }

  dispose(): void {
    for (const entry of [...this.byUploadId.values()]) {
      this.removeEntry(entry, true);
    }
  }
}
