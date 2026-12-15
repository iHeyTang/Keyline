export type ArtifactPreviewKind =
  | "video"
  | "audio"
  | "image"
  | "pdf"
  | "zip"
  | "html"
  | "csv"
  | "markdown"
  | "mermaid"
  | "vega-lite"
  | "code"
  | "text"
  | "unsupported";

export interface ArtifactLike {
  name: string;
  mimeType: string;
  size?: number;
}

const VIDEO_EXT_RE = /\.(?:mp4|m4v|mov|webm|ogv)$/i;
const AUDIO_EXT_RE = /\.(?:mp3|wav|m4a|aac|ogg|oga|opus|flac)$/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|heic|heif|tiff?|svg)$/i;
const PDF_EXT_RE = /\.pdf$/i;
const ZIP_EXT_RE = /\.zip$/i;
const HTML_EXT_RE = /\.html?$/i;
const CSV_EXT_RE = /\.(?:csv|tsv)$/i;
const MARKDOWN_EXT_RE = /\.(?:md|markdown|mdx)$/i;
const MERMAID_EXT_RE = /\.(?:mmd|mermaid)$/i;
const VEGA_EXT_RE = /\.(?:vl|vega-lite|vegalite)\.json$/i;
const CODE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|rb|php|c|cc|cpp|h|hpp|cs|css|scss|less|sql|sh|zsh|bash|yaml|yml|toml|json|xml|ini|cfg|conf|env|diff|patch)$/i;
const TEXT_EXT_RE = /\.(?:txt|log|srt|vtt|ass|ssa|rtf)$/i;

const MIME_BY_EXT: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  ogv: "video/ogg",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/opus",
  flac: "audio/flac",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  heic: "image/heic",
  heif: "image/heif",
  tif: "image/tiff",
  tiff: "image/tiff",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  zip: "application/zip",
  html: "text/html",
  htm: "text/html",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  md: "text/markdown",
  markdown: "text/markdown",
  json: "application/json",
  xml: "application/xml",
  txt: "text/plain",
};

const SAFE_SYSTEM_OPEN_EXTS = new Set([
  "mp4", "m4v", "mov", "webm", "ogv",
  "mp3", "wav", "m4a", "aac", "ogg", "oga", "opus", "flac",
  "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "heic", "heif", "tiff", "svg",
  "pdf", "txt", "md", "markdown", "json", "csv", "tsv", "xml", "yaml", "yml", "toml", "srt", "vtt", "log",
  "docx", "pptx", "xlsx", "rtf", "zip",
]);

export function fileExtension(name: string): string {
  const match = name.trim().match(/\.([a-z0-9]{1,10})$/i);
  return match ? match[1]!.toLowerCase() : "";
}

export function canOpenArtifactExternally(name: string): boolean {
  return SAFE_SYSTEM_OPEN_EXTS.has(fileExtension(name));
}

export function inferPreviewMimeType({ name, mimeType }: ArtifactLike): string {
  const clean = (mimeType || "").split(";")[0]!.trim().toLowerCase();
  if (clean && clean !== "application/octet-stream") return clean;
  const ext = fileExtension(name);
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function detectArtifactPreviewKind({ name, mimeType }: ArtifactLike): ArtifactPreviewKind {
  const cleanMime = (mimeType || "").split(";")[0]!.trim().toLowerCase();
  if (VEGA_EXT_RE.test(name) || /^application\/vnd\.vegalite(?:\.v\d+)?\+json$/i.test(cleanMime)) {
    return "vega-lite";
  }
  if (MERMAID_EXT_RE.test(name) || cleanMime === "text/vnd.mermaid") {
    return "mermaid";
  }
  if (cleanMime.startsWith("video/") || VIDEO_EXT_RE.test(name)) return "video";
  if (cleanMime.startsWith("audio/") || AUDIO_EXT_RE.test(name)) return "audio";
  if (cleanMime.startsWith("image/") || IMAGE_EXT_RE.test(name)) return "image";
  if (cleanMime === "application/pdf" || PDF_EXT_RE.test(name)) return "pdf";
  if (cleanMime === "application/zip" || cleanMime === "application/x-zip-compressed" || ZIP_EXT_RE.test(name)) {
    return "zip";
  }
  if (cleanMime === "text/html" || HTML_EXT_RE.test(name)) return "html";
  if (cleanMime === "text/csv" || cleanMime === "text/tab-separated-values" || CSV_EXT_RE.test(name)) {
    return "csv";
  }
  if (cleanMime === "text/markdown" || cleanMime === "text/x-markdown" || MARKDOWN_EXT_RE.test(name)) {
    return "markdown";
  }
  if (
    cleanMime === "application/json"
    || cleanMime.endsWith("+json")
    || cleanMime === "application/xml"
    || cleanMime.endsWith("+xml")
    || cleanMime === "application/javascript"
    || cleanMime === "text/javascript"
    || cleanMime === "text/typescript"
    || CODE_EXT_RE.test(name)
  ) {
    return "code";
  }
  if (cleanMime.startsWith("text/") || cleanMime === "application/x-subrip" || TEXT_EXT_RE.test(name)) {
    return "text";
  }
  return "unsupported";
}

export function shouldPreviewArtifactInSidebar(_file: ArtifactLike): boolean {
  return true;
}

export function formatArtifactSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Number((bytes / 1024).toFixed(1))} KiB`;
  return `${Number((bytes / (1024 * 1024)).toFixed(1))} MiB`;
}

export function formatArtifactDetails(file: { name: string; mimeType: string; size: number }): string {
  const ext = fileExtension(file.name).toUpperCase();
  const kind = detectArtifactPreviewKind(file);
  let label = "";
  switch (kind) {
    case "video":
      label = `${ext || "视频"} 视频`;
      break;
    case "audio":
      label = `${ext || "音频"} 音频`;
      break;
    case "image":
      label = `${ext || "图片"} 图片`;
      break;
    case "pdf":
      label = "PDF 文档";
      break;
    case "zip":
      label = "ZIP 压缩包";
      break;
    case "html":
      label = "HTML 页面";
      break;
    case "csv":
      label = ext === "TSV" ? "TSV 表格" : "CSV 表格";
      break;
    case "markdown":
      label = "Markdown 文档";
      break;
    case "mermaid":
      label = "Mermaid 图解";
      break;
    case "vega-lite":
      label = "Vega-Lite 图表";
      break;
    case "code":
      label = ext ? `${ext} 代码` : "代码文件";
      break;
    case "text":
      label = ext && ext !== "TXT" ? `${ext} 文本` : "文本文档";
      break;
    default:
      label = ext ? `${ext} 文件` : file.mimeType;
  }
  return `${label} · ${formatArtifactSize(file.size)}`;
}

/* --------------------------------------------------------------------------
   RFC-4180 CSV / TSV Parser
   -------------------------------------------------------------------------- */

export interface ParsedDelimitedTable {
  headers: string[];
  rows: string[][];
  truncatedRows: boolean;
}

export function parseDelimitedTable(
  text: string,
  delimiter: "," | "\t" = ",",
  maxRows = 200,
): ParsedDelimitedTable {
  const allRows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let truncatedRows = false;
  const normalized = text.replace(/^\uFEFF/, "");

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (inQuotes) {
      if (ch === "\"") {
        if (normalized[i + 1] === "\"") {
          cell += "\"";
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === "\"") {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && normalized[i + 1] === "\n") i += 1;
      row.push(cell);
      cell = "";
      if (row.some((v) => v.length > 0)) {
        allRows.push(row);
        if (allRows.length > maxRows) {
          truncatedRows = true;
          row = [];
          break;
        }
      }
      row = [];
    } else {
      cell += ch;
    }
  }
  if (!truncatedRows && (cell.length > 0 || row.length > 0)) {
    row.push(cell);
    if (row.some((v) => v.length > 0)) allRows.push(row);
  }
  const headers = allRows[0] ?? [];
  const rows = allRows.slice(1, maxRows + 1);
  return { headers, rows, truncatedRows };
}

/* --------------------------------------------------------------------------
   Zero-dependency PKZIP Central Directory Parser & Safe Entry Extractor
   -------------------------------------------------------------------------- */

export interface ZipEntryInfo {
  name: string;
  isDirectory: boolean;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const MAX_ZIP_ENTRY_EXTRACT_BYTES = 2 * 1024 * 1024;

export function parseZipDirectory(bytes: Uint8Array): ZipEntryInfo[] {
  if (bytes.length < 22) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the end (max 64 KiB comment)
  const minOffset = Math.max(0, bytes.length - 65_557);
  let eocdOffset = -1;
  for (let pos = bytes.length - 22; pos >= minOffset; pos -= 1) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) return [];

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);
  if (centralDirOffset + centralDirSize > bytes.length) return [];

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const entries: ZipEntryInfo[] = [];
  let cursor = centralDirOffset;
  const end = centralDirOffset + centralDirSize;

  for (let i = 0; i < totalEntries && cursor + 46 <= end && entries.length < 500; i += 1) {
    if (view.getUint32(cursor, true) !== 0x02014b50) break;
    const compressionMethod = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > bytes.length) break;
    const name = decoder.decode(bytes.subarray(nameStart, nameEnd));
    entries.push({
      name,
      isDirectory: name.endsWith("/"),
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor = nameEnd + extraLen + commentLen;
  }

  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

export async function extractZipEntryBytes(
  zipBytes: Uint8Array,
  entry: ZipEntryInfo,
): Promise<Uint8Array> {
  if (entry.isDirectory) return new Uint8Array(0);
  if (entry.uncompressedSize > MAX_ZIP_ENTRY_EXTRACT_BYTES) {
    throw new Error("压缩包内该文件超过 2 MiB 预览上限，请保存压缩包后解压查看。");
  }
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const offset = entry.localHeaderOffset;
  if (offset + 30 > zipBytes.length || view.getUint32(offset, true) !== 0x04034b50) {
    throw new Error("压缩包条目头损坏，无法提取预览。");
  }
  const nameLen = view.getUint16(offset + 26, true);
  const extraLen = view.getUint16(offset + 28, true);
  const dataStart = offset + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > zipBytes.length) {
    throw new Error("压缩包数据不完整。");
  }
  const payload = zipBytes.subarray(dataStart, dataEnd);
  if (entry.compressionMethod === 0) {
    return payload.slice();
  }
  if (entry.compressionMethod === 8) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("当前运行环境不支持在线解压预览，请保存后查看。");
    }
    const stream = new DecompressionStream("deflate-raw");
    const writer = stream.writable.getWriter();
    void writer.write(new Uint8Array(payload)).then(() => writer.close());
    const reader = stream.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_ZIP_ENTRY_EXTRACT_BYTES) {
        await reader.cancel();
        throw new Error("解压后体积超出 2 MiB 预览上限，请保存压缩包后查看。");
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let pos = 0;
    for (const chunk of chunks) {
      out.set(chunk, pos);
      pos += chunk.byteLength;
    }
    return out;
  }
  throw new Error(`暂不支持该压缩方式（method ${entry.compressionMethod}），请保存后解压查看。`);
}

/* --------------------------------------------------------------------------
   Media Aspect-Ratio Layout & Time Formatting
   -------------------------------------------------------------------------- */

export interface InlineMediaLayout {
  cardWidth: number;
  stageWidth: number;
  stageHeight: number;
  aspectRatio: string;
  exactFit: boolean;
}

/**
 * Computes compact inline card & media stage dimensions from natural video/image pixels
 * so portrait (9:16), square (1:1), and landscape (16:9) media stay scannable in chat
 * without hogging vertical space, while letting multi-media turns sit side by side.
 */
export function computeInlineMediaLayout(
  naturalWidth: number,
  naturalHeight: number,
  kind: "video" | "image" = "video",
): InlineMediaLayout | null {
  if (
    !Number.isFinite(naturalWidth)
    || !Number.isFinite(naturalHeight)
    || naturalWidth <= 0
    || naturalHeight <= 0
  ) {
    return null;
  }
  const ratio = naturalWidth / naturalHeight;
  const minCardWidth = kind === "video" ? 156 : 148;
  let maxWidth: number;
  let maxHeight: number;
  if (ratio < 0.9) {
    maxWidth = kind === "video" ? 180 : 176;
    maxHeight = kind === "video" ? 208 : 196;
  } else if (ratio <= 1.1) {
    maxWidth = kind === "video" ? 184 : 176;
    maxHeight = kind === "video" ? 184 : 176;
  } else {
    maxWidth = kind === "video" ? 288 : 272;
    maxHeight = kind === "video" ? 168 : 168;
  }

  let stageWidth: number;
  let stageHeight: number;
  if (maxWidth / ratio <= maxHeight) {
    stageWidth = maxWidth;
    stageHeight = Math.round(maxWidth / ratio);
  } else {
    stageHeight = maxHeight;
    stageWidth = Math.round(maxHeight * ratio);
  }

  const cardWidth = Math.max(minCardWidth, stageWidth);
  return {
    cardWidth,
    stageWidth,
    stageHeight,
    aspectRatio: `${Math.round(naturalWidth)} / ${Math.round(naturalHeight)}`,
    exactFit: cardWidth === stageWidth,
  };
}

/**
 * Picks a fallback timestamp past typical black fade-in intros when a native poster
 * image is unavailable (e.g. WebM or non-macOS runtimes).
 */
export function pickSmartVideoPreviewTime(duration: number): number {
  if (!Number.isFinite(duration) || duration <= 0.4) return 0;
  const upperBound = Math.max(0, duration - 0.1);
  if (duration >= 4) {
    return Math.min(upperBound, Math.min(1.8, duration * 0.12));
  }
  return Math.min(upperBound, Math.max(0.15, duration * 0.25));
}

export function formatMediaTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const ss = String(s).padStart(2, "0");
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${ss}`;
  }
  return `${m}:${ss}`;
}
