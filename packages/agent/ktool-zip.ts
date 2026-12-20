import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { deflateRaw, deflateRawSync, inflateRaw, inflateRawSync } from "node:zlib";

const deflateRawAsync = promisify(deflateRaw);
const inflateRawAsync = promisify(inflateRaw);

export const KTOOL_CHECKSUMS_FILE = "checksums.json";

export interface ZipWriteEntry {
  name: string;
  data: Buffer;
  /** Optional Unix permission bits (e.g. 0o644 or 0o755). */
  mode?: number;
  mtime?: Date;
}

export interface ZipReadEntry {
  name: string;
  data: Buffer;
  /** Unix permission bits (0o777 mask) if encoded by Unix ZIP creator. */
  mode: number;
  executable: boolean;
}

export interface ZipReadLimits {
  maxFiles?: number;
  maxTotalBytes?: number;
  maxSingleFileBytes?: number;
  /** Only accept contiguous, canonical Keyline entries for byte-preserving republication. */
  requireExportLayout?: boolean;
}

export interface KtoolChecksumsV1 {
  algorithm: "sha256";
  files: Record<string, string>;
}

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const GP_FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const DEFAULT_MAX_FILES = 256;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_SINGLE_FILE_BYTES = 16 * 1024 * 1024;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buffer: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC32_TABLE[(c ^ buffer[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function sha256Hex(buffer: Uint8Array): string {
  return createHash("sha256").update(buffer).digest("hex");
}

export function isZipBuffer(buffer: Uint8Array): boolean {
  if (buffer.length < 4) return false;
  return (
    buffer[0] === 0x50
    && buffer[1] === 0x4b
    && (
      (buffer[2] === 0x03 && buffer[3] === 0x04)
      || (buffer[2] === 0x05 && buffer[3] === 0x06)
    )
  );
}

function encodeDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

interface PreparedZipRecord {
  nameBuf: Buffer;
  raw: Buffer;
  checksum: number;
  method: number;
  body: Buffer;
  dosTime: number;
  dosDate: number;
  externalAttr: number;
}

function normalizeZipWriteEntry(entry: ZipWriteEntry, seen: Set<string>): {
  nameBuf: Buffer;
  raw: Buffer;
  checksum: number;
  dosTime: number;
  dosDate: number;
  externalAttr: number;
} {
  const name = entry.name.replace(/\\/g, "/");
  if (!name || name.startsWith("/") || name.includes("\0") || seen.has(name)) {
    throw new Error(`ZIP 打包失败：非法或重复文件路径 ${entry.name}`);
  }
  seen.add(name);
  const nameBuf = Buffer.from(name, "utf8");
  const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
  const checksum = crc32(raw);
  const { dosTime, dosDate } = encodeDosDateTime(entry.mtime ?? new Date());
  const perm = (entry.mode ?? 0o644) & 0o777;
  const unixMode = 0o100000 | perm;
  const externalAttr = (unixMode << 16) >>> 0;
  return { nameBuf, raw, checksum, dosTime, dosDate, externalAttr };
}

function assembleZipRecords(records: readonly PreparedZipRecord[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const record of records) {
    const { nameBuf, raw, checksum, method, body, dosTime, dosDate, externalAttr } = record;
    // Local file header (30 bytes + name)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
    localHeader.writeUInt16LE(20, 4); // version needed to extract (2.0)
    localHeader.writeUInt16LE(GP_FLAG_UTF8, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(body.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, body);

    // Central directory file header (46 bytes + name)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Unix creator, ZIP 2.0
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(GP_FLAG_UTF8, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(body.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(externalAttr, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + body.length;
  }

  const centralSize = centralParts.reduce((acc, part) => acc + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4); // disk num
  eocd.writeUInt16LE(0, 6); // disk with central dir
  eocd.writeUInt16LE(records.length, 8);
  eocd.writeUInt16LE(records.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

export function createZipArchive(entries: ZipWriteEntry[]): Buffer {
  const seen = new Set<string>();
  const records: PreparedZipRecord[] = [];

  for (const entry of entries) {
    const base = normalizeZipWriteEntry(entry, seen);
    let method = METHOD_STORE;
    let body = base.raw;
    if (base.raw.length > 64) {
      const deflated = deflateRawSync(base.raw, { level: 6 });
      if (deflated.length < base.raw.length) {
        method = METHOD_DEFLATE;
        body = deflated;
      }
    }
    records.push({ ...base, method, body });
  }

  return assembleZipRecords(records);
}

/**
 * Non-blocking ZIP archive builder that offloads zlib deflate compression to
 * Node's libuv worker pool so large workspace backups/snapshots never stall
 * the JSON-RPC event loop.
 */
export async function createZipArchiveAsync(entries: ZipWriteEntry[]): Promise<Buffer> {
  const seen = new Set<string>();
  const prepared = entries.map((entry) => normalizeZipWriteEntry(entry, seen));
  const records: PreparedZipRecord[] = new Array(prepared.length);
  const concurrency = Math.min(4, Math.max(1, prepared.length));
  let cursor = 0;

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < prepared.length) {
        const idx = cursor;
        cursor += 1;
        const base = prepared[idx]!;
        let method = METHOD_STORE;
        let body = base.raw;
        if (base.raw.length > 64) {
          const deflated = await deflateRawAsync(base.raw, { level: 6 });
          if (deflated.length < base.raw.length) {
            method = METHOD_DEFLATE;
            body = deflated;
          }
        }
        records[idx] = { ...base, method, body };
      }
    }),
  );

  return assembleZipRecords(records);
}

function findEocdOffset(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.length - 22 - 65535);
  for (let pos = buffer.length - 22; pos >= minOffset; pos -= 1) {
    if (buffer.readUInt32LE(pos) === EOCD_SIG) {
      const commentLen = buffer.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buffer.length) {
        return pos;
      }
    }
  }
  return -1;
}

interface ParsedZipDescriptor {
  normalizedName: string;
  method: number;
  expectedCrc: number;
  uncompressedSize: number;
  unixFullMode: number;
  compressedSlice: Buffer;
}

function parseZipDirectory(buffer: Buffer, limits: ZipReadLimits): {
  descriptors: ParsedZipDescriptor[];
  maxTotalBytes: number;
  maxSingleFileBytes: number;
} {
  const maxFiles = limits.maxFiles ?? DEFAULT_MAX_FILES;
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const maxSingleFileBytes = limits.maxSingleFileBytes ?? DEFAULT_MAX_SINGLE_FILE_BYTES;

  if (buffer.length < 22 || !isZipBuffer(buffer)) {
    throw new Error("不是有效的 .ktool (ZIP) 压缩包文件。");
  }
  const eocdOffset = findEocdOffset(buffer);
  if (eocdOffset < 0) {
    throw new Error(".ktool 压缩包已损坏（缺少目录结束记录）。");
  }

  const diskNum = buffer.readUInt16LE(eocdOffset + 4);
  const cdDisk = buffer.readUInt16LE(eocdOffset + 6);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (diskNum !== 0 || cdDisk !== 0) {
    throw new Error("不支持分卷 .ktool 压缩包。");
  }
  if (totalEntries === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new Error("不支持超出标准 ZIP 体积上限的 .ktool 包。");
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error(".ktool 压缩包目录偏移越界。");
  }

  const descriptors: ParsedZipDescriptor[] = [];
  const seenNames = new Set<string>();
  let declaredUncompressedBytes = 0;
  let cursor = cdOffset;
  let expectedLocalOffset = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new Error(".ktool 压缩包中央目录截断。");
    }
    if (buffer.readUInt32LE(cursor) !== CENTRAL_DIR_HEADER_SIG) {
      throw new Error(".ktool 压缩包中央目录签名无效。");
    }

    const centralHeader = cursor;
    const versionMadeBy = buffer.readUInt16LE(cursor + 4);
    const gpFlags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const expectedCrc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const externalAttr = buffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen;
    if (nextCursor > cdOffset + cdSize) {
      throw new Error(".ktool 压缩包目录项越界。");
    }

    if ((gpFlags & 0x0001) !== 0) {
      throw new Error("不支持加密的 .ktool 压缩包。");
    }

    const rawName = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor = nextCursor;

    const creatorOs = versionMadeBy >>> 8;
    const unixFullMode = creatorOs === 3 ? ((externalAttr >>> 16) & 0xffff) : 0;
    const fileTypeBits = unixFullMode & 0o170000;
    if (fileTypeBits === 0o120000) {
      throw new Error(`安全校验失败：.ktool 包不允许包含符号链接（${rawName}）。`);
    }

    // Skip explicit directory entries (still reject suspicious paths)
    if (rawName.endsWith("/")) {
      if (rawName.startsWith("/") || rawName.includes("\\") || rawName.includes("..") || rawName.includes("\0")) {
        throw new Error(`安全校验失败：.ktool 包内目录路径非法（${rawName}）。`);
      }
      continue;
    }

    // Ignore macOS Finder metadata entries commonly injected by manual zipping
    const normalizedName = rawName.replace(/^\.\//, "");
    if (
      normalizedName === ".DS_Store"
      || normalizedName.endsWith("/.DS_Store")
      || normalizedName.startsWith("__MACOSX/")
    ) {
      continue;
    }

    if (seenNames.has(normalizedName)) {
      throw new Error(`安全校验失败：.ktool 包存在重复文件条目（${normalizedName}）。`);
    }
    seenNames.add(normalizedName);

    if (descriptors.length + 1 > maxFiles) {
      throw new Error(`.ktool 包文件数量超出上限（最多 ${maxFiles} 个）。`);
    }
    if (uncompressedSize > maxSingleFileBytes) {
      throw new Error(`.ktool 包内单文件 ${normalizedName} 超出体积上限。`);
    }
    if (declaredUncompressedBytes + uncompressedSize > maxTotalBytes) {
      throw new Error(`.ktool 包解压后总大小超出 ${Math.round(maxTotalBytes / (1024 * 1024))} MiB 上限。`);
    }
    declaredUncompressedBytes += uncompressedSize;

    if (localHeaderOffset + 30 > cdOffset) {
      throw new Error(`.ktool 包文件头偏移无效（${normalizedName}）。`);
    }
    if (buffer.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw new Error(`.ktool 包本地文件头签名无效（${normalizedName}）。`);
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw new Error(`.ktool 包文件数据越界（${normalizedName}）。`);
    }

    if (limits.requireExportLayout) {
      // Prevent forwarding ignored fields, untracked bytes or an alternate local entry name.
      if (localHeaderOffset !== expectedLocalOffset || extraLen || commentLen || localExtraLen ||
          localNameLen !== nameLen || rawName !== normalizedName || gpFlags !== GP_FLAG_UTF8 ||
          rawName.split("/").some(part => !part || part === "." || part === "..") ||
          rawName.includes("\\") || rawName.includes("\0") || fileTypeBits !== 0o100000 ||
          versionMadeBy !== ((3 << 8) | 20) || buffer.readUInt16LE(centralHeader + 6) !== 20 ||
          buffer.readUInt32LE(centralHeader + 34) || (unixFullMode & 0o7000) || (externalAttr & 0xffff) ||
          !buffer.subarray(localHeaderOffset + 30, dataStart).equals(Buffer.from(rawName, "utf8")) ||
          !buffer.subarray(localHeaderOffset + 4, localHeaderOffset + 26).equals(
            buffer.subarray(centralHeader + 6, centralHeader + 28))) {
        throw new Error("只支持原始导出的 Keyline 压缩包，请重新导出。");
      }
      expectedLocalOffset = dataEnd;
    }

    descriptors.push({
      normalizedName,
      method,
      expectedCrc,
      uncompressedSize,
      unixFullMode,
      compressedSlice: buffer.subarray(dataStart, dataEnd),
    });
  }

  if (limits.requireExportLayout && (descriptors.length !== totalEntries || expectedLocalOffset !== cdOffset ||
      buffer.readUInt16LE(eocdOffset + 8) !== totalEntries || buffer.readUInt16LE(eocdOffset + 20) ||
      cursor !== eocdOffset || cdOffset + cdSize !== eocdOffset || eocdOffset + 22 !== buffer.length)) {
    throw new Error("归档包含多余内容，请重新导出。");
  }
  return { descriptors, maxTotalBytes, maxSingleFileBytes };
}

function finalizeExtractedEntry(desc: ParsedZipDescriptor, data: Buffer): ZipReadEntry {
  if (data.length !== desc.uncompressedSize) {
    throw new Error(`.ktool 包文件体积校验失败（${desc.normalizedName}）。`);
  }
  if (crc32(data) !== desc.expectedCrc) {
    throw new Error(`.ktool 包文件 CRC32 校验失败（${desc.normalizedName}）。`);
  }
  const perm = desc.unixFullMode ? (desc.unixFullMode & 0o777) : 0o644;
  return {
    name: desc.normalizedName,
    data,
    mode: perm,
    executable: (perm & 0o111) !== 0,
  };
}

export function extractZipArchive(buffer: Buffer, limits: ZipReadLimits = {}): ZipReadEntry[] {
  const { descriptors, maxTotalBytes, maxSingleFileBytes } = parseZipDirectory(buffer, limits);
  const results: ZipReadEntry[] = [];
  let totalUncompressedBytes = 0;

  for (const desc of descriptors) {
    let data: Buffer;
    if (desc.method === METHOD_STORE) {
      data = Buffer.from(desc.compressedSlice);
    } else if (desc.method === METHOD_DEFLATE) {
      try {
        data = inflateRawSync(desc.compressedSlice, {
          maxOutputLength: Math.min(maxSingleFileBytes, maxTotalBytes - totalUncompressedBytes),
        });
      } catch {
        throw new Error(`.ktool 包解压失败或疑似压缩炸弹（${desc.normalizedName}）。`);
      }
    } else {
      throw new Error(`.ktool 包使用了不支持的压缩算法（method=${desc.method}）。`);
    }

    const entry = finalizeExtractedEntry(desc, data);
    totalUncompressedBytes += entry.data.length;
    if (totalUncompressedBytes > maxTotalBytes) {
      throw new Error(`.ktool 包解压后总大小超出 ${Math.round(maxTotalBytes / (1024 * 1024))} MiB 上限。`);
    }
    results.push(entry);
  }

  return results;
}

/**
 * Non-blocking ZIP extractor that offloads zlib inflate decompression to
 * Node's libuv worker pool so large backup restores never stall the event loop.
 */
export async function extractZipArchiveAsync(buffer: Buffer, limits: ZipReadLimits = {}): Promise<ZipReadEntry[]> {
  const { descriptors, maxTotalBytes, maxSingleFileBytes } = parseZipDirectory(buffer, limits);
  const results: ZipReadEntry[] = [];
  let totalUncompressedBytes = 0;

  for (const desc of descriptors) {
    let data: Buffer;
    if (desc.method === METHOD_STORE) {
      data = Buffer.from(desc.compressedSlice);
    } else if (desc.method === METHOD_DEFLATE) {
      try {
        data = await inflateRawAsync(desc.compressedSlice, {
          maxOutputLength: Math.min(maxSingleFileBytes, maxTotalBytes - totalUncompressedBytes),
        });
      } catch {
        throw new Error(`.ktool 包解压失败或疑似压缩炸弹（${desc.normalizedName}）。`);
      }
    } else {
      throw new Error(`.ktool 包使用了不支持的压缩算法（method=${desc.method}）。`);
    }

    const entry = finalizeExtractedEntry(desc, data);
    totalUncompressedBytes += entry.data.length;
    if (totalUncompressedBytes > maxTotalBytes) {
      throw new Error(`.ktool 包解压后总大小超出 ${Math.round(maxTotalBytes / (1024 * 1024))} MiB 上限。`);
    }
    results.push(entry);
  }

  return results;
}

export function buildChecksumsDocument(entries: { name: string; data: Uint8Array }[]): KtoolChecksumsV1 {
  const files: Record<string, string> = {};
  const sorted = [...entries]
    .filter((entry) => entry.name !== KTOOL_CHECKSUMS_FILE)
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of sorted) {
    files[entry.name] = sha256Hex(entry.data);
  }
  return {
    algorithm: "sha256",
    files,
  };
}

export function verifyArchiveChecksums(entries: ZipReadEntry[]): {
  hasChecksums: boolean;
  verified: boolean;
} {
  const checksumEntry = entries.find((e) => e.name === KTOOL_CHECKSUMS_FILE);
  if (!checksumEntry) {
    return { hasChecksums: false, verified: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(checksumEntry.data.toString("utf8"));
  } catch {
    throw new Error(".ktool 包的 checksums.json 格式损坏。");
  }
  if (
    !parsed
    || typeof parsed !== "object"
    || Array.isArray(parsed)
    || (parsed as Record<string, unknown>).algorithm !== "sha256"
    || !(parsed as Record<string, unknown>).files
    || typeof (parsed as Record<string, unknown>).files !== "object"
    || Array.isArray((parsed as Record<string, unknown>).files)
  ) {
    throw new Error(".ktool 包的 checksums.json 结构无效。");
  }

  const declared = (parsed as KtoolChecksumsV1).files;
  const actualMap = new Map<string, Buffer>();
  for (const entry of entries) {
    if (entry.name === KTOOL_CHECKSUMS_FILE) continue;
    actualMap.set(entry.name, entry.data);
  }

  const declaredKeys = Object.keys(declared);
  for (const relPath of declaredKeys) {
    const expectedHex = String(declared[relPath] ?? "").trim().toLowerCase();
    const buf = actualMap.get(relPath);
    if (!buf) {
      throw new Error(`.ktool 完整性校验失败：缺少声明的文件 ${relPath}`);
    }
    const actualHex = sha256Hex(buf);
    if (actualHex !== expectedHex) {
      throw new Error(`.ktool 完整性校验失败：文件 ${relPath} 哈希不匹配，可能已被篡改或损坏。`);
    }
  }
  for (const relPath of actualMap.keys()) {
    if (!Object.prototype.hasOwnProperty.call(declared, relPath)) {
      throw new Error(`.ktool 完整性校验失败：发现未列入校验清单的文件 ${relPath}`);
    }
  }

  return { hasChecksums: true, verified: true };
}
