import { formatArtifactProvenanceTag, type ArtifactMediaProvenance } from "../../packages/agent/media-provenance.ts";
import { tr } from "../shared/i18n.ts";

export type ArtifactPreviewKind =
  | "video"
  | "audio"
  | "image"
  | "pdf"
  | "docx"
  | "rtf"
  | "legacy-doc"
  | "spreadsheet"
  | "presentation"
  | "iwork"
  | "epub"
  | "email"
  | "zip"
  | "archive"
  | "font"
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

const VIDEO_EXT_RE = /\.(?:mp4|m4v|mov|webm|ogv|mkv|avi|wmv|flv|3gp)$/i;
const AUDIO_EXT_RE = /\.(?:mp3|wav|m4a|aac|ogg|oga|opus|flac|aiff?|caf|weba)$/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|jfif|gif|webp|avif|apng|bmp|ico|heic|heif|tiff?|svg)$/i;
const PDF_EXT_RE = /\.pdf$/i;
const DOCX_EXT_RE = /\.(?:docx|dotx|docm|odt)$/i;
const RTF_EXT_RE = /\.rtf$/i;
const LEGACY_DOC_EXT_RE = /\.(?:doc|webarchive)$/i;
const SPREADSHEET_EXT_RE = /\.(?:xlsx|xlsm|xltx|ods)$/i;
const PRESENTATION_EXT_RE = /\.(?:pptx|ppsx|potx|odp)$/i;
const IWORK_EXT_RE = /\.(?:pages|numbers|key)$/i;
const EPUB_EXT_RE = /\.epub$/i;
const EMAIL_EXT_RE = /\.eml$/i;
const ZIP_EXT_RE = /\.zip$/i;
const ARCHIVE_EXT_RE = /(?:\.tar\.gz|\.(?:tar|tgz|gz))$/i;
const FONT_EXT_RE = /\.(?:ttf|otf|woff2?)$/i;
const HTML_EXT_RE = /\.html?$/i;
const CSV_EXT_RE = /\.(?:csv|tsv)$/i;
const MARKDOWN_EXT_RE = /\.(?:md|markdown|mdx)$/i;
const MERMAID_EXT_RE = /\.(?:mmd|mermaid)$/i;
const VEGA_EXT_RE = /\.(?:vl|vega-lite|vegalite)\.json$/i;
const CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|pyi|rs|go|java|kt|kts|swift|rb|php|c|cc|cpp|cxx|h|hh|hpp|cs|css|scss|sass|less|sql|sh|zsh|bash|fish|ps1|bat|cmd|ya?ml|toml|json|jsonc|json5|jsonl|ndjson|geojson|webmanifest|code-workspace|xml|xhtml|plist|ini|cfg|conf|env|properties|diff|patch|vue|svelte|astro|proto|graphql|gql|dart|lua|scala|zig|nix|r|m|mm|pl|pm|ex|exs|erl|clj|cljs|hs|ml|mli|tf|tfvars|hcl|prisma|gradle|cmake|mk|xcconfig|pbxproj|tex|bib|awk|sed|lock|dockerfile|makefile)$/i;
const TEXT_EXT_RE = /\.(?:txt|log|srt|vtt|ass|ssa|lrc|ics|vcf|cue|nfo|rst|adoc|asciidoc|org|text)$/i;

const KNOWN_TEXT_BASENAMES = new Set([
  "readme",
  "license",
  "licence",
  "changelog",
  "contributing",
  "authors",
  "notice",
  "version",
  "makefile",
  "gnumakefile",
  "dockerfile",
  "containerfile",
  "procfile",
  "gemfile",
  "podfile",
  "rakefile",
  "brewfile",
  "justfile",
  "vagrantfile",
  "caddyfile",
  "cmakelists.txt",
  ".env",
  ".gitignore",
  ".gitattributes",
  ".gitmodules",
  ".dockerignore",
  ".editorconfig",
  ".prettierrc",
  ".eslintrc",
  ".npmrc",
  ".nvmrc",
  ".yarnrc",
  ".bashrc",
  ".zshrc",
  ".profile",
  ".gitconfig",
  "hosts",
]);

const KNOWN_BINARY_EXTS = new Set([
  "dmg", "pkg", "iso", "img", "exe", "msi", "dll", "so", "dylib", "app",
  "bin", "dat", "wasm", "class", "jar", "war", "o", "a", "pyc", "pyo",
  "7z", "rar", "xz", "bz2", "zst", "lz4", "cab",
  "sqlite", "sqlite3", "db", "mdb", "accdb", "parquet", "arrow", "feather",
  "psd", "psb", "ai", "eps", "indd", "sketch", "fig", "xd", "blend", "fbx", "obj", "stl", "glb", "gltf",
  "apk", "ipa", "aab", "deb", "rpm", "snap", "appimage",
  "xls", "xlsb", "ppt",
]);

const MIME_BY_EXT: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  ogv: "video/ogg",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  wmv: "video/x-ms-wmv",
  flv: "video/x-flv",
  "3gp": "video/3gpp",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/aac",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/opus",
  flac: "audio/flac",
  aif: "audio/aiff",
  aiff: "audio/aiff",
  caf: "audio/x-caf",
  weba: "audio/webm",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  apng: "image/apng",
  bmp: "image/bmp",
  ico: "image/x-icon",
  heic: "image/heic",
  heif: "image/heif",
  tif: "image/tiff",
  tiff: "image/tiff",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  dotx: "application/vnd.openxmlformats-officedocument.wordprocessingml.template",
  docm: "application/vnd.ms-word.document.macroenabled.12",
  doc: "application/msword",
  odt: "application/vnd.oasis.opendocument.text",
  rtf: "application/rtf",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xlsm: "application/vnd.ms-excel.sheet.macroenabled.12",
  xltx: "application/vnd.openxmlformats-officedocument.spreadsheetml.template",
  xls: "application/vnd.ms-excel",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppsx: "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
  potx: "application/vnd.openxmlformats-officedocument.presentationml.template",
  ppt: "application/vnd.ms-powerpoint",
  odp: "application/vnd.oasis.opendocument.presentation",
  pages: "application/vnd.apple.pages",
  numbers: "application/vnd.apple.numbers",
  key: "application/vnd.apple.keynote",
  epub: "application/epub+zip",
  eml: "message/rfc822",
  zip: "application/zip",
  tar: "application/x-tar",
  tgz: "application/gzip",
  gz: "application/gzip",
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
  html: "text/html",
  htm: "text/html",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  md: "text/markdown",
  markdown: "text/markdown",
  json: "application/json",
  jsonl: "application/x-ndjson",
  ndjson: "application/x-ndjson",
  xml: "application/xml",
  ics: "text/calendar",
  txt: "text/plain",
};

const SAFE_SYSTEM_OPEN_EXTS = new Set([
  "mp4", "m4v", "mov", "webm", "ogv", "mkv", "avi", "wmv", "flv", "3gp",
  "mp3", "wav", "m4a", "aac", "ogg", "oga", "opus", "flac", "aif", "aiff", "caf", "weba",
  "png", "jpg", "jpeg", "jfif", "gif", "webp", "avif", "apng", "bmp", "ico", "heic", "heif", "tif", "tiff", "svg",
  "pdf", "txt", "md", "markdown", "mdx", "html", "htm", "json", "csv", "tsv", "xml", "yaml", "yml", "toml", "srt", "vtt", "log",
  "css", "scss", "less", "sql",
  "doc", "docx", "dotx", "odt", "rtf",
  "xls", "xlsx", "xlsm", "xltx", "xlsb", "ods",
  "ppt", "pptx", "ppsx", "potx", "odp",
  "pages", "numbers", "key",
  "psd", "psb", "ai", "eps", "sketch", "fig", "xd", "drawio", "xmind",
  "epub", "eml", "ics", "vcf",
  "zip", "tar", "tgz", "gz",
  "ttf", "otf", "woff", "woff2",
]);

function fileBaseName(name: string): string {
  const normalized = name.trim().replaceAll("\\", "/");
  const idx = normalized.lastIndexOf("/");
  return (idx >= 0 ? normalized.slice(idx + 1) : normalized).toLowerCase();
}

export function fileExtension(name: string): string {
  const base = fileBaseName(name);
  const match = base.match(/\.([a-z0-9]{1,12})$/i);
  return match ? match[1]!.toLowerCase() : "";
}

export function canOpenArtifactExternally(name: string): boolean {
  return SAFE_SYSTEM_OPEN_EXTS.has(fileExtension(name));
}

export function canSniffAsPlainText(name: string): boolean {
  const ext = fileExtension(name);
  if (!ext) return true;
  return !KNOWN_BINARY_EXTS.has(ext);
}

export function isLikelyUtf8Text(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return true;
  const sampleLen = Math.min(bytes.byteLength, 4096);
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    const b = bytes[i]!;
    if (b === 0) return false;
    if ((b < 0x09) || (b > 0x0d && b < 0x20 && b !== 0x1b)) {
      suspicious += 1;
    }
  }
  if (suspicious / sampleLen > 0.02) return false;
  try {
    // Reject invalid UTF-8 byte streams (ignoring trailing partial multibyte char at sample boundary)
    const trimEnd = sampleLen === bytes.byteLength ? sampleLen : Math.max(0, sampleLen - 4);
    new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, trimEnd));
    return true;
  } catch {
    return false;
  }
}

export function inferPreviewMimeType({ name, mimeType }: ArtifactLike): string {
  const clean = (mimeType || "").split(";")[0]!.trim().toLowerCase();
  if (clean && clean !== "application/octet-stream") return clean;
  const ext = fileExtension(name);
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function detectArtifactPreviewKind({ name, mimeType }: ArtifactLike): ArtifactPreviewKind {
  const cleanMime = (mimeType || "").split(";")[0]!.trim().toLowerCase();
  const base = fileBaseName(name);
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
  if (
    DOCX_EXT_RE.test(name)
    || cleanMime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    || cleanMime === "application/vnd.openxmlformats-officedocument.wordprocessingml.template"
    || cleanMime === "application/vnd.ms-word.document.macroenabled.12"
    || cleanMime === "application/vnd.oasis.opendocument.text"
  ) {
    return "docx";
  }
  if (RTF_EXT_RE.test(name) || cleanMime === "application/rtf" || cleanMime === "text/rtf") {
    return "rtf";
  }
  if (LEGACY_DOC_EXT_RE.test(name) || cleanMime === "application/msword") {
    return "legacy-doc";
  }
  if (
    SPREADSHEET_EXT_RE.test(name)
    || cleanMime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    || cleanMime === "application/vnd.ms-excel.sheet.macroenabled.12"
    || cleanMime === "application/vnd.oasis.opendocument.spreadsheet"
  ) {
    return "spreadsheet";
  }
  if (
    PRESENTATION_EXT_RE.test(name)
    || cleanMime === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    || cleanMime === "application/vnd.openxmlformats-officedocument.presentationml.slideshow"
    || cleanMime === "application/vnd.oasis.opendocument.presentation"
  ) {
    return "presentation";
  }
  if (
    IWORK_EXT_RE.test(name)
    || cleanMime === "application/vnd.apple.pages"
    || cleanMime === "application/vnd.apple.numbers"
    || cleanMime === "application/vnd.apple.keynote"
  ) {
    return "iwork";
  }
  if (EPUB_EXT_RE.test(name) || cleanMime === "application/epub+zip") {
    return "epub";
  }
  if (EMAIL_EXT_RE.test(name) || cleanMime === "message/rfc822") {
    return "email";
  }
  if (cleanMime === "application/zip" || cleanMime === "application/x-zip-compressed" || ZIP_EXT_RE.test(name)) {
    return "zip";
  }
  if (
    ARCHIVE_EXT_RE.test(name)
    || cleanMime === "application/x-tar"
    || cleanMime === "application/gzip"
    || cleanMime === "application/x-gzip"
  ) {
    return "archive";
  }
  if (FONT_EXT_RE.test(name) || cleanMime.startsWith("font/")) {
    return "font";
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
    || cleanMime === "application/x-ndjson"
    || cleanMime === "application/xml"
    || cleanMime.endsWith("+xml")
    || cleanMime === "application/javascript"
    || cleanMime === "text/javascript"
    || cleanMime === "text/typescript"
    || CODE_EXT_RE.test(name)
    || base === "makefile"
    || base === "gnumakefile"
    || base === "dockerfile"
    || base === "containerfile"
    || base === ".env"
    || base.startsWith(".env.")
  ) {
    return "code";
  }
  if (
    cleanMime.startsWith("text/")
    || cleanMime === "application/x-subrip"
    || TEXT_EXT_RE.test(name)
    || KNOWN_TEXT_BASENAMES.has(base)
  ) {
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

export function formatArtifactDetails(file: {
  name: string;
  mimeType: string;
  size: number;
  mediaProvenance?: ArtifactMediaProvenance;
}): string {
  const ext = fileExtension(file.name).toUpperCase();
  const kind = detectArtifactPreviewKind(file);
  let label = "";
  switch (kind) {
    case "video":
      label = ext ? tr("{ext} 视频", "{ext} Video", { ext }) : tr("视频 视频", "Video");
      break;
    case "audio":
      label = ext ? tr("{ext} 音频", "{ext} Audio", { ext }) : tr("音频 音频", "Audio");
      break;
    case "image":
      label = ext ? tr("{ext} 图片", "{ext} Image", { ext }) : tr("图片 图片", "Image");
      break;
    case "pdf":
      label = tr("PDF 文档", "PDF Document");
      break;
    case "docx":
      label = ext === "ODT" ? tr("ODT 文档", "ODT Document") : tr("Word 文档", "Word Document");
      break;
    case "rtf":
      label = tr("RTF 富文本", "RTF Document");
      break;
    case "legacy-doc":
      label = ext === "WEBARCHIVE" ? tr("Safari 网页归档", "Safari Web Archive") : tr("Word 文档", "Word Document");
      break;
    case "spreadsheet":
      label = ext === "ODS" ? tr("ODS 表格", "ODS Spreadsheet") : tr("Excel 表格", "Excel Spreadsheet");
      break;
    case "presentation":
      label = ext === "ODP" ? tr("ODP 演示", "ODP Presentation") : tr("PowerPoint 演示", "PowerPoint Presentation");
      break;
    case "iwork":
      label = ext === "NUMBERS"
        ? tr("Numbers 表格", "Numbers Spreadsheet")
        : ext === "KEY"
          ? tr("Keynote 讲演", "Keynote Presentation")
          : tr("Pages 文稿", "Pages Document");
      break;
    case "epub":
      label = tr("EPUB 电子书", "EPUB eBook");
      break;
    case "email":
      label = tr("EML 邮件", "EML Email");
      break;
    case "zip":
      label = tr("ZIP 压缩包", "ZIP Archive");
      break;
    case "archive":
      if (/\.tar\.gz$/i.test(file.name) || ext === "TGZ") label = tr("TAR.GZ 压缩包", "TAR.GZ Archive");
      else if (ext === "TAR") label = tr("TAR 归档", "TAR Archive");
      else label = tr("GZIP 压缩文件", "GZIP Archive");
      break;
    case "font":
      label = ext ? tr("{ext} 字体", "{ext} Font", { ext }) : tr("字体文件", "Font File");
      break;
    case "html":
      label = tr("HTML 页面", "HTML Page");
      break;
    case "csv":
      label = ext === "TSV" ? tr("TSV 表格", "TSV Table") : tr("CSV 表格", "CSV Table");
      break;
    case "markdown":
      label = tr("Markdown 文档", "Markdown Document");
      break;
    case "mermaid":
      label = tr("Mermaid 图解", "Mermaid Diagram");
      break;
    case "vega-lite":
      label = tr("Vega-Lite 图表", "Vega-Lite Chart");
      break;
    case "code":
      label = ext ? tr("{ext} 代码", "{ext} Code", { ext }) : tr("代码文件", "Code File");
      break;
    case "text":
      label = ext && ext !== "TXT" ? tr("{ext} 文本", "{ext} Text", { ext }) : tr("文本文档", "Text Document");
      break;
    default:
      label = ext ? tr("{ext} 文件", "{ext} File", { ext }) : file.mimeType;
  }
  const base = `${label} · ${formatArtifactSize(file.size)}`;
  const provenanceTag = formatArtifactProvenanceTag(file.mediaProvenance, tr);
  return provenanceTag ? `${provenanceTag} · ${base}` : base;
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

export const DEFAULT_ZIP_ENTRY_EXTRACT_BYTES = 16 * 1024 * 1024;
const LEGACY_ZIP_LIST_CAP = 500;

function readUint64Le(view: DataView, offset: number): number {
  const low = view.getUint32(offset, true);
  const high = view.getUint32(offset + 4, true);
  return high * 0x1_0000_0000 + low;
}

function readZip64Extra(
  view: DataView,
  extraStart: number,
  extraLen: number,
  uncompressedSize: number,
  compressedSize: number,
  localHeaderOffset: number,
): { uncompressedSize: number; compressedSize: number; localHeaderOffset: number } {
  let u = uncompressedSize;
  let c = compressedSize;
  let o = localHeaderOffset;
  let pos = extraStart;
  const end = extraStart + extraLen;
  while (pos + 4 <= end) {
    const headerId = view.getUint16(pos, true);
    const dataSize = view.getUint16(pos + 2, true);
    pos += 4;
    if (pos + dataSize > end) break;
    if (headerId === 0x0001) {
      let fieldPos = pos;
      if (u === 0xffffffff && fieldPos + 8 <= pos + dataSize) {
        u = readUint64Le(view, fieldPos);
        fieldPos += 8;
      }
      if (c === 0xffffffff && fieldPos + 8 <= pos + dataSize) {
        c = readUint64Le(view, fieldPos);
        fieldPos += 8;
      }
      if (o === 0xffffffff && fieldPos + 8 <= pos + dataSize) {
        o = readUint64Le(view, fieldPos);
      }
      break;
    }
    pos += dataSize;
  }
  return { uncompressedSize: u, compressedSize: c, localHeaderOffset: o };
}

export function parseZipDirectory(bytes: Uint8Array, maxEntries = LEGACY_ZIP_LIST_CAP): ZipEntryInfo[] {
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

  let totalEntries = view.getUint16(eocdOffset + 10, true);
  let centralDirSize = view.getUint32(eocdOffset + 12, true);
  let centralDirOffset = view.getUint32(eocdOffset + 16, true);

  // Support ZIP64 EOCD Locator (0x07064b50) & ZIP64 EOCD Record (0x06064b50)
  if (
    (totalEntries === 0xffff || centralDirSize === 0xffffffff || centralDirOffset === 0xffffffff)
    && eocdOffset >= 20
    && view.getUint32(eocdOffset - 20, true) === 0x07064b50
  ) {
    const zip64EocdOffset = readUint64Le(view, eocdOffset - 12);
    if (zip64EocdOffset + 56 <= bytes.length && view.getUint32(zip64EocdOffset, true) === 0x06064b50) {
      totalEntries = readUint64Le(view, zip64EocdOffset + 32);
      centralDirSize = readUint64Le(view, zip64EocdOffset + 40);
      centralDirOffset = readUint64Le(view, zip64EocdOffset + 48);
    }
  }

  if (centralDirOffset + centralDirSize > bytes.length) return [];

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const entries: ZipEntryInfo[] = [];
  let cursor = centralDirOffset;
  const end = centralDirOffset + centralDirSize;

  for (let i = 0; i < totalEntries && cursor + 46 <= end && entries.length < maxEntries; i += 1) {
    if (view.getUint32(cursor, true) !== 0x02014b50) break;
    const compressionMethod = view.getUint16(cursor + 10, true);
    let compressedSize = view.getUint32(cursor + 20, true);
    let uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    let localHeaderOffset = view.getUint32(cursor + 42, true);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > bytes.length) break;
    if (
      extraLen > 0
      && nameEnd + extraLen <= bytes.length
      && (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localHeaderOffset === 0xffffffff)
    ) {
      const z64 = readZip64Extra(view, nameEnd, extraLen, uncompressedSize, compressedSize, localHeaderOffset);
      uncompressedSize = z64.uncompressedSize;
      compressedSize = z64.compressedSize;
      localHeaderOffset = z64.localHeaderOffset;
    }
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

async function decompressStreamBytes(
  payload: Uint8Array,
  format: "deflate-raw" | "gzip",
  maxBytes: number,
): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error(tr("当前运行环境不支持在线解压预览，请保存后查看。", "Online decompression preview is not supported in this environment. Please save the file to view it."));
  }
  const stream = new DecompressionStream(format);
  const writer = stream.writable.getWriter();
  const writePromise = writer.write(new Uint8Array(payload))
    .then(() => writer.close())
    .catch(() => {
      // Stream may be aborted/cancelled early when output exceeds maxBytes.
    });
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(tr("解压后体积超出 {limit} MiB 预览上限，请保存后查看。", "Decompressed size exceeds the {limit} MiB preview limit. Please save the file to view it.", { limit: Math.round(maxBytes / (1024 * 1024)) }));
      }
      chunks.push(value);
    }
  } finally {
    await writePromise;
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

export async function gunzipBytes(bytes: Uint8Array, maxBytes = 24 * 1024 * 1024): Promise<Uint8Array> {
  return decompressStreamBytes(bytes, "gzip", maxBytes);
}

export async function extractZipEntryBytes(
  zipBytes: Uint8Array,
  entry: ZipEntryInfo,
  maxBytes = DEFAULT_ZIP_ENTRY_EXTRACT_BYTES,
): Promise<Uint8Array> {
  if (entry.isDirectory) return new Uint8Array(0);
  if (entry.uncompressedSize > maxBytes) {
    throw new Error(tr("压缩包内该文件超过 {limit} MiB 预览上限，请保存压缩包后解压查看。", "This archived file exceeds the {limit} MiB preview limit. Please save and extract the archive to view it.", { limit: Math.round(maxBytes / (1024 * 1024)) }));
  }
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const offset = entry.localHeaderOffset;
  if (offset + 30 > zipBytes.length || view.getUint32(offset, true) !== 0x04034b50) {
    throw new Error(tr("压缩包条目头损坏，无法提取预览。", "Corrupted archive entry header; unable to extract preview."));
  }
  const nameLen = view.getUint16(offset + 26, true);
  const extraLen = view.getUint16(offset + 28, true);
  const dataStart = offset + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > zipBytes.length) {
    throw new Error(tr("压缩包数据不完整。", "Incomplete archive data."));
  }
  const payload = zipBytes.subarray(dataStart, dataEnd);
  if (entry.compressionMethod === 0) {
    return payload.slice();
  }
  if (entry.compressionMethod === 8) {
    return decompressStreamBytes(payload, "deflate-raw", maxBytes);
  }
  throw new Error(tr("暂不支持该压缩方式（method {method}），请保存后解压查看。", "Unsupported compression method (method {method}). Please save and extract the archive to view it.", { method: entry.compressionMethod }));
}

/* --------------------------------------------------------------------------
   Zero-dependency POSIX / USTAR / PAX TAR Parser
   -------------------------------------------------------------------------- */

export interface TarEntryInfo {
  name: string;
  isDirectory: boolean;
  size: number;
  dataOffset: number;
}

function readTarString(bytes: Uint8Array, start: number, len: number): string {
  let end = start;
  const max = Math.min(bytes.length, start + len);
  while (end < max && bytes[end] !== 0) end += 1;
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(start, end));
}

function readTarOctal(bytes: Uint8Array, start: number, len: number): number {
  const first = bytes[start];
  // GNU base-256 extension for large files
  if (first !== undefined && (first & 0x80) !== 0) {
    let val = first & 0x7f;
    for (let i = 1; i < len; i += 1) {
      val = val * 256 + (bytes[start + i] ?? 0);
    }
    return val;
  }
  const str = readTarString(bytes, start, len).trim();
  if (!str) return 0;
  const parsed = Number.parseInt(str, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export function parseTarArchive(bytes: Uint8Array, maxEntries = 1000): TarEntryInfo[] {
  const entries: TarEntryInfo[] = [];
  let offset = 0;
  let pendingLongName: string | null = null;
  let pendingPaxPath: string | null = null;

  while (offset + 512 <= bytes.length && entries.length < maxEntries) {
    // End of archive: two zero-filled 512-byte blocks
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (bytes[offset + i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readTarString(bytes, offset, 100);
    const size = readTarOctal(bytes, offset + 124, 12);
    const typeFlag = bytes[offset + 156] ?? 0;
    const prefix = readTarString(bytes, offset + 345, 155);
    const dataOffset = offset + 512;
    const paddedBlocks = Math.ceil(size / 512) * 512;

    if (dataOffset + size > bytes.length) break;

    // GNU LongLink ('L')
    if (typeFlag === 0x4c) {
      pendingLongName = readTarString(bytes, dataOffset, size).replace(/\0+$/, "");
      offset = dataOffset + paddedBlocks;
      continue;
    }
    // PAX extended header ('x')
    if (typeFlag === 0x78) {
      const paxText = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(dataOffset, dataOffset + size));
      const pathMatch = paxText.match(/\bpath=([^\n]+)/);
      if (pathMatch?.[1]) pendingPaxPath = pathMatch[1];
      offset = dataOffset + paddedBlocks;
      continue;
    }
    // Global PAX header ('g') — ignore
    if (typeFlag === 0x67) {
      offset = dataOffset + paddedBlocks;
      continue;
    }

    const combinedName = pendingPaxPath
      ?? pendingLongName
      ?? (prefix ? `${prefix}/${rawName}` : rawName);
    pendingLongName = null;
    pendingPaxPath = null;

    const cleanName = combinedName.replace(/^\.\//, "");
    const isDir = typeFlag === 0x35 || cleanName.endsWith("/"); // '5' = directory
    const isRegular = typeFlag === 0 || typeFlag === 0x30 || typeFlag === 0x37; // '\0', '0', '7'
    if (cleanName && (isRegular || isDir) && !cleanName.startsWith("PaxHeader/")) {
      entries.push({
        name: cleanName,
        isDirectory: isDir,
        size,
        dataOffset,
      });
    }

    offset = dataOffset + paddedBlocks;
  }

  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

/* --------------------------------------------------------------------------
   Media Aspect-Ratio Layout & Time Formatting
   -------------------------------------------------------------------------- */

export type MediaGalleryTileFit = "exact" | "cover-top" | "cover-center" | "contain";

export interface InlineMediaLayout {
  cardWidth: number;
  stageWidth: number;
  stageHeight: number;
  aspectRatio: string;
  exactFit: boolean;
  fit: MediaGalleryTileFit;
}

const INLINE_MEDIA_MAX_HEIGHT = 228;
const SINGLE_IMAGE_MAX_WIDTH = 480;
const GALLERY_DEFAULT_IMAGE_RATIO = 16 / 10;
const GALLERY_DEFAULT_VIDEO_RATIO = 16 / 9;
const GALLERY_MIN_IMAGE_RATIO = 0.56;
const GALLERY_MAX_IMAGE_RATIO = 3.6;
const GALLERY_MIN_VIDEO_RATIO = 0.72;
const GALLERY_MAX_VIDEO_RATIO = 2.6;
const GALLERY_MIN_IMAGE_TILE_WIDTH = 84;
const GALLERY_MIN_VIDEO_TILE_WIDTH = 120;

/**
 * Computes compact inline card & media stage dimensions from natural video/image pixels
 * so portrait (9:16), square (1:1), and landscape (16:9) media stay scannable in chat
 * without hogging vertical space. Single images share the gallery's max-height cap and
 * extreme aspect-ratio clamping so full-page captures and ultra-wide strips never collapse
 * into slivers or leave wide letterbox bars.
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

  if (kind === "image") {
    let effectiveRatio = ratio;
    let fit: MediaGalleryTileFit = "exact";
    let aspectRatio = `${Math.round(naturalWidth)} / ${Math.round(naturalHeight)}`;

    if (ratio < GALLERY_MIN_IMAGE_RATIO) {
      effectiveRatio = GALLERY_MIN_IMAGE_RATIO;
      fit = "cover-top";
      aspectRatio = `${GALLERY_MIN_IMAGE_RATIO}`;
    } else if (ratio > GALLERY_MAX_IMAGE_RATIO) {
      effectiveRatio = GALLERY_MAX_IMAGE_RATIO;
      fit = "cover-center";
      aspectRatio = `${GALLERY_MAX_IMAGE_RATIO}`;
    }

    let stageWidth: number;
    let stageHeight: number;
    if (SINGLE_IMAGE_MAX_WIDTH / effectiveRatio <= INLINE_MEDIA_MAX_HEIGHT) {
      stageWidth = SINGLE_IMAGE_MAX_WIDTH;
      stageHeight = Math.round(SINGLE_IMAGE_MAX_WIDTH / effectiveRatio);
    } else {
      stageHeight = INLINE_MEDIA_MAX_HEIGHT;
      stageWidth = Math.round(INLINE_MEDIA_MAX_HEIGHT * effectiveRatio);
    }

    return {
      cardWidth: stageWidth,
      stageWidth,
      stageHeight,
      aspectRatio,
      exactFit: true,
      fit,
    };
  }

  const minCardWidth = 156;
  let maxWidth: number;
  let maxHeight: number;
  if (ratio < 0.9) {
    maxWidth = 180;
    maxHeight = 208;
  } else if (ratio <= 1.1) {
    maxWidth = 184;
    maxHeight = 184;
  } else {
    maxWidth = 288;
    maxHeight = 168;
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
  const exactFit = cardWidth === stageWidth;
  return {
    cardWidth,
    stageWidth,
    stageHeight,
    aspectRatio: `${Math.round(naturalWidth)} / ${Math.round(naturalHeight)}`,
    exactFit,
    fit: exactFit ? "exact" : "contain",
  };
}

export interface MediaGalleryItemInput {
  id: string;
  kind: "image" | "video";
  width?: number | null;
  height?: number | null;
}

export interface MediaGalleryTileLayout {
  id: string;
  kind: "image" | "video";
  width: number;
  height: number;
  effectiveRatio: number;
  fit: MediaGalleryTileFit;
}

export interface MediaGalleryRowLayout {
  height: number;
  justified: boolean;
  items: MediaGalleryTileLayout[];
}

export interface MediaGalleryLayoutOptions {
  gap?: number;
  targetHeight?: number;
  minRowHeight?: number;
  maxRowHeight?: number;
  maxLastRowJustifyHeight?: number;
}

interface NormalizedGalleryItem {
  id: string;
  kind: "image" | "video";
  effectiveRatio: number;
  fit: MediaGalleryTileFit;
}

function normalizeGalleryItem(item: MediaGalleryItemInput): NormalizedGalleryItem {
  const hasDims = (
    typeof item.width === "number"
    && typeof item.height === "number"
    && Number.isFinite(item.width)
    && Number.isFinite(item.height)
    && item.width > 0
    && item.height > 0
  );
  if (!hasDims) {
    return {
      id: item.id,
      kind: item.kind,
      effectiveRatio: item.kind === "video" ? GALLERY_DEFAULT_VIDEO_RATIO : GALLERY_DEFAULT_IMAGE_RATIO,
      fit: "exact",
    };
  }
  const naturalRatio = item.width! / item.height!;
  if (item.kind === "video") {
    if (naturalRatio < GALLERY_MIN_VIDEO_RATIO) {
      return { id: item.id, kind: "video", effectiveRatio: GALLERY_MIN_VIDEO_RATIO, fit: "contain" };
    }
    if (naturalRatio > GALLERY_MAX_VIDEO_RATIO) {
      return { id: item.id, kind: "video", effectiveRatio: GALLERY_MAX_VIDEO_RATIO, fit: "contain" };
    }
    return { id: item.id, kind: "video", effectiveRatio: naturalRatio, fit: "exact" };
  }
  if (naturalRatio < GALLERY_MIN_IMAGE_RATIO) {
    return { id: item.id, kind: "image", effectiveRatio: GALLERY_MIN_IMAGE_RATIO, fit: "cover-top" };
  }
  if (naturalRatio > GALLERY_MAX_IMAGE_RATIO) {
    return { id: item.id, kind: "image", effectiveRatio: GALLERY_MAX_IMAGE_RATIO, fit: "cover-center" };
  }
  return { id: item.id, kind: "image", effectiveRatio: naturalRatio, fit: "exact" };
}

/**
 * Partitions multi-media visual items into equal-height rows using optimal dynamic programming,
 * keeping each image/video scaled proportionally without distortion while gently clamping only
 * extreme aspect ratios (such as full-page vertical captures or ultra-wide ribbons).
 */
export function computeMediaGalleryRows(
  items: readonly MediaGalleryItemInput[],
  containerWidth: number,
  options: MediaGalleryLayoutOptions = {},
): MediaGalleryRowLayout[] {
  const n = items.length;
  if (n === 0) return [];

  const width = Number.isFinite(containerWidth) && containerWidth > 0 ? containerWidth : 704;
  const gap = Math.max(0, options.gap ?? 8);
  const targetHeight = Math.max(80, options.targetHeight ?? 180);
  const minRowHeight = Math.max(64, options.minRowHeight ?? 124);
  const maxRowHeight = Math.max(targetHeight, options.maxRowHeight ?? INLINE_MEDIA_MAX_HEIGHT);
  const maxLastRowJustifyHeight = Math.max(targetHeight, options.maxLastRowJustifyHeight ?? INLINE_MEDIA_MAX_HEIGHT);

  const normalized = items.map(normalizeGalleryItem);

  interface RowCandidate {
    end: number;
    height: number;
    justified: boolean;
    cost: number;
  }

  const dpCost = new Array<number>(n + 1).fill(Number.POSITIVE_INFINITY);
  const dpChoice = new Array<RowCandidate | null>(n).fill(null);
  dpCost[n] = 0;

  for (let i = n - 1; i >= 0; i -= 1) {
    let ratioSum = 0;
    for (let j = i; j < n; j += 1) {
      const count = j - i + 1;
      const availableWidth = width - gap * (count - 1);
      if (count > 1 && availableWidth <= 0) break;

      ratioSum += normalized[j]!.effectiveRatio;
      const fullHeight = availableWidth > 0 ? availableWidth / ratioSum : minRowHeight;
      const isLastRow = j === n - 1;

      let height: number;
      let justified: boolean;
      let rowCost: number;

      if (isLastRow) {
        if (fullHeight <= maxLastRowJustifyHeight) {
          justified = true;
          height = fullHeight;
          const logDev = Math.log(Math.max(1, height) / targetHeight);
          rowCost = logDev * logDev;
          if (count > 1 && height < minRowHeight) {
            const under = (minRowHeight - height) / minRowHeight;
            rowCost += 2.5 + under * under * 12;
          }
        } else {
          justified = false;
          height = Math.min(targetHeight, fullHeight);
          const rowWidth = ratioSum * height + gap * (count - 1);
          const fillRatio = Math.min(1, rowWidth / width);
          const shortfall = 1 - fillRatio;
          rowCost = 0.35 * shortfall * shortfall;
        }
      } else if (fullHeight <= maxRowHeight) {
        justified = true;
        height = fullHeight;
        const logDev = Math.log(Math.max(1, height) / targetHeight);
        rowCost = logDev * logDev;
        if (count > 1 && height < minRowHeight) {
          const under = (minRowHeight - height) / minRowHeight;
          rowCost += 2.5 + under * under * 12;
        }
      } else {
        justified = false;
        height = Math.min(targetHeight, fullHeight);
        const over = Math.log(fullHeight / maxRowHeight);
        rowCost = 2.0 + over * over * 6;
      }

      if (count > 1) {
        for (let m = i; m <= j; m += 1) {
          const tile = normalized[m]!;
          const tileWidth = height * tile.effectiveRatio;
          const minTileWidth = tile.kind === "video" ? GALLERY_MIN_VIDEO_TILE_WIDTH : GALLERY_MIN_IMAGE_TILE_WIDTH;
          if (tileWidth < minTileWidth) {
            const deficit = (minTileWidth - tileWidth) / minTileWidth;
            rowCost += 1.2 + deficit * deficit * 6;
          }
        }
      }

      const totalCost = rowCost + dpCost[j + 1]!;
      if (totalCost < dpCost[i]!) {
        dpCost[i] = totalCost;
        dpChoice[i] = { end: j, height, justified, cost: rowCost };
      }

      if (count > 1 && fullHeight < minRowHeight * 0.55) {
        break;
      }
    }
  }

  const rows: MediaGalleryRowLayout[] = [];
  let cursor = 0;
  while (cursor < n) {
    const choice = dpChoice[cursor];
    const end = choice ? choice.end : cursor;
    const slice = normalized.slice(cursor, end + 1);
    const count = slice.length;
    const availableWidth = Math.max(1, Math.round(width) - gap * (count - 1));
    const ratioSum = slice.reduce((sum, item) => sum + item.effectiveRatio, 0);
    const rawHeight = choice ? choice.height : Math.min(targetHeight, availableWidth / ratioSum);
    const rowHeight = Math.max(48, Math.round(rawHeight));
    const justified = Boolean(choice?.justified && availableWidth > 0);

    const tiles: MediaGalleryTileLayout[] = [];
    if (justified) {
      let consumedRatio = 0;
      let prevEdge = 0;
      for (let idx = 0; idx < count; idx += 1) {
        const item = slice[idx]!;
        consumedRatio += item.effectiveRatio;
        const nextEdge = idx === count - 1
          ? availableWidth
          : Math.round((consumedRatio / ratioSum) * availableWidth);
        const tileWidth = Math.max(1, nextEdge - prevEdge);
        prevEdge = nextEdge;
        tiles.push({
          id: item.id,
          kind: item.kind,
          width: tileWidth,
          height: rowHeight,
          effectiveRatio: item.effectiveRatio,
          fit: item.fit,
        });
      }
    } else {
      for (const item of slice) {
        const tileWidth = Math.max(1, Math.min(Math.round(width), Math.round(rowHeight * item.effectiveRatio)));
        tiles.push({
          id: item.id,
          kind: item.kind,
          width: tileWidth,
          height: rowHeight,
          effectiveRatio: item.effectiveRatio,
          fit: item.fit,
        });
      }
    }

    rows.push({
      height: rowHeight,
      justified,
      items: tiles,
    });
    cursor = end + 1;
  }

  return rows;
}

export type ArtifactGallerySegment<T extends ArtifactLike> =
  | { type: "gallery"; items: { artifact: T; kind: "image" | "video" }[] }
  | { type: "single"; artifact: T };

/**
 * Groups consecutive inline visual media (images and videos) of length >= 2 into
 * justified gallery segments while preserving original artifact ordering for single
 * visual items, audio cards, and document file cards.
 */
export function partitionArtifactGallerySegments<T extends ArtifactLike>(
  artifacts: readonly T[],
  inlineMedia = true,
): ArtifactGallerySegment<T>[] {
  if (!inlineMedia) {
    return artifacts.map((artifact) => ({ type: "single", artifact }));
  }

  const segments: ArtifactGallerySegment<T>[] = [];
  let visualRun: { artifact: T; kind: "image" | "video" }[] = [];

  const flushVisualRun = () => {
    if (visualRun.length >= 2) {
      segments.push({ type: "gallery", items: visualRun });
    } else if (visualRun.length === 1) {
      segments.push({ type: "single", artifact: visualRun[0]!.artifact });
    }
    visualRun = [];
  };

  for (const artifact of artifacts) {
    const kind = detectArtifactPreviewKind(artifact);
    if (kind === "image" || kind === "video") {
      visualRun.push({ artifact, kind });
    } else {
      flushVisualRun();
      segments.push({ type: "single", artifact });
    }
  }
  flushVisualRun();
  return segments;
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

/* --------------------------------------------------------------------------
   Archive Explorer Split Layout Helpers
   -------------------------------------------------------------------------- */

export const ARCHIVE_VERTICAL_MIN_PX = 68;
export const ARCHIVE_HORIZONTAL_MIN_PX = 150;
export const ARCHIVE_HORIZONTAL_DEFAULT_PX = 240;

/**
 * Computes a tight initial height for the stacked archive file list so small archives
 * (e.g. 2–4 files) don't leave empty white space above the preview pane.
 */
export function computeArchiveSidebarInitialHeight(
  fileCount: number,
  containerHeight?: number,
): number {
  const safeCount = Math.max(1, Math.floor(Number.isFinite(fileCount) ? fileCount : 1));
  const summaryPx = 34;
  const listPaddingPx = 12;
  const rowPitchPx = 30;
  const ideal = summaryPx + listPaddingPx + safeCount * rowPitchPx + 4;
  const ceiling = Number.isFinite(containerHeight) && (containerHeight ?? 0) > 200
    ? Math.max(ARCHIVE_VERTICAL_MIN_PX, Math.min(260, Math.round((containerHeight as number) * 0.36)))
    : 240;
  return Math.max(ARCHIVE_VERTICAL_MIN_PX, Math.min(ideal, ceiling));
}

export function clampArchiveSplitSize(
  requestedPx: number,
  containerSizePx: number,
  orientation: "vertical" | "horizontal",
): number {
  const minPx = orientation === "vertical" ? ARCHIVE_VERTICAL_MIN_PX : ARCHIVE_HORIZONTAL_MIN_PX;
  const maxRatio = orientation === "vertical" ? 0.78 : 0.6;
  const minOtherPanePx = orientation === "vertical" ? 120 : 200;
  const validContainer = Number.isFinite(containerSizePx) && containerSizePx > 0 ? containerSizePx : 600;
  const maxPx = Math.max(
    minPx,
    Math.min(Math.round(validContainer * maxRatio), Math.round(validContainer - minOtherPanePx)),
  );
  const safeReq = Number.isFinite(requestedPx) ? requestedPx : minPx;
  return Math.round(Math.min(maxPx, Math.max(minPx, safeReq)));
}

/* --------------------------------------------------------------------------
   Plain-Text Preview Copy Helpers
   -------------------------------------------------------------------------- */

export const MAX_FULL_TEXT_COPY_BYTES = 16 * 1024 * 1024;

export interface CopyablePreviewTextInput {
  text: string;
  truncated: boolean;
  formattedJson?: string | null;
  jsonViewMode?: "formatted" | "raw";
  fileSize?: number;
  isGzipTextArchive?: boolean;
  loadFullBytes?: () => Promise<Uint8Array>;
  gunzip?: (bytes: Uint8Array, maxBytes?: number) => Promise<Uint8Array>;
}

export interface ResolvedCopyText {
  text: string;
  copiedFullFile: boolean;
}

function isAbortError(error: unknown): boolean {
  if (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError") {
    return true;
  }
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}

/**
 * Resolves the clipboard text for a plain-text preview.
 * - For non-truncated previews, copies the active formatted JSON view when selected, or the raw text.
 * - For truncated previews (> 256 KiB), loads and decodes the complete file up to 16 MiB,
 *   falling back to the previewed slice if the full file exceeds the cap or cannot be read.
 */
export async function resolvePreviewTextForCopy(
  input: CopyablePreviewTextInput,
): Promise<ResolvedCopyText> {
  const {
    text,
    truncated,
    formattedJson,
    jsonViewMode,
    fileSize,
    isGzipTextArchive = false,
    loadFullBytes,
    gunzip = gunzipBytes,
  } = input;

  if (!truncated) {
    if (formattedJson && jsonViewMode === "formatted") {
      return { text: formattedJson, copiedFullFile: true };
    }
    return { text, copiedFullFile: true };
  }

  if (loadFullBytes && (!fileSize || fileSize <= MAX_FULL_TEXT_COPY_BYTES)) {
    try {
      const rawBytes = await loadFullBytes();
      const decodedBytes = isGzipTextArchive
        ? await gunzip(rawBytes, MAX_FULL_TEXT_COPY_BYTES)
        : rawBytes;
      if (decodedBytes.byteLength <= MAX_FULL_TEXT_COPY_BYTES) {
        const fullText = new TextDecoder("utf-8", { fatal: false }).decode(decodedBytes);
        return { text: fullText, copiedFullFile: true };
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      // Fall back to copying the previewed text slice below.
    }
  }

  return { text, copiedFullFile: false };
}

/**
 * Native AVFoundation video poster extraction is macOS-only; on Windows/Linux
 * returning false lets ArtifactVideoPlayer fall back directly to smart frame
 * seeking without issuing 404 requests to the poster endpoint.
 */
export function supportsNativeVideoPoster(
  name: string,
  platform: string = typeof navigator !== "undefined" ? navigator.platform : "",
  tauriRuntime = false,
): boolean {
  return tauriRuntime && /^mac/i.test(platform) && /\.(?:mp4|m4v|mov|3gp)$/i.test(name);
}
