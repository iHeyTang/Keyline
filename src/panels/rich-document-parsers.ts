import {
  extractZipEntryBytes,
  fileExtension,
  inferPreviewMimeType,
  parseZipDirectory,
  type ZipEntryInfo,
} from "./artifact-preview-model.ts";
import { tr } from "../shared/i18n.ts";

/* --------------------------------------------------------------------------
   Shared Types for Rich Document, Spreadsheet, Presentation, EPUB & Email
   -------------------------------------------------------------------------- */

export type RichAlign = "left" | "center" | "right" | "justify";

export interface RichTextRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
  superscript?: boolean;
  subscript?: boolean;
  color?: string;
  highlight?: string;
  href?: string;
  revision?: "ins" | "del";
}

export interface RichImageItem {
  mediaPath: string;
  mimeType: string;
  alt?: string;
  widthPx?: number;
  heightPx?: number;
}

export type RichInlineNode =
  | { type: "run"; run: RichTextRun }
  | { type: "break" }
  | { type: "tab" }
  | { type: "image"; image: RichImageItem }
  | { type: "footnoteRef"; id: string; label: string };

export interface RichTableCell {
  blocks: RichDocBlock[];
  colSpan?: number;
  rowSpan?: number;
  header?: boolean;
  shading?: string;
  align?: "left" | "center" | "right";
  vAlign?: "top" | "center" | "bottom";
}

export interface RichTableRow {
  cells: RichTableCell[];
  isHeader?: boolean;
}

export interface RichListItem {
  marker?: string;
  level: number;
  inlines: RichInlineNode[];
  children?: RichDocBlock[];
}

export type RichDocBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; align?: RichAlign; inlines: RichInlineNode[] }
  | { type: "paragraph"; align?: RichAlign; indentLevel?: number; quote?: boolean; shading?: string; inlines: RichInlineNode[] }
  | { type: "list"; ordered: boolean; start?: number; items: RichListItem[] }
  | { type: "table"; rows: RichTableRow[] }
  | { type: "divider"; pageBreak?: boolean };

export interface RichFootnote {
  id: string;
  label: string;
  blocks: RichDocBlock[];
}

export interface ParsedRichDocument {
  format: "docx" | "odt" | "rtf" | "epub";
  title?: string;
  author?: string;
  blocks: RichDocBlock[];
  footnotes: RichFootnote[];
  media: Map<string, { bytes: Uint8Array; mimeType: string }>;
  hasRevisions: boolean;
  warnings: string[];
}

export interface SpreadsheetCell {
  value: string;
  rawType: "string" | "number" | "boolean" | "date" | "error" | "empty";
  colSpan?: number;
  rowSpan?: number;
  hidden?: boolean;
}

export interface SpreadsheetSheet {
  name: string;
  rows: SpreadsheetCell[][];
  totalRows: number;
  totalCols: number;
  truncatedRows: boolean;
  truncatedCols: boolean;
}

export interface ParsedSpreadsheet {
  format: "xlsx" | "ods";
  sheets: SpreadsheetSheet[];
}

export interface PresentationSlide {
  index: number;
  title?: string;
  subtitle?: string;
  blocks: RichDocBlock[];
  images: RichImageItem[];
  notes?: string;
}

export interface ParsedPresentation {
  format: "pptx" | "odp";
  aspectRatio?: number;
  slides: PresentationSlide[];
  media: Map<string, { bytes: Uint8Array; mimeType: string }>;
}

export type ParsedIworkPreview =
  | { kind: "pdf"; bytes: Uint8Array }
  | { kind: "image"; bytes: Uint8Array; mimeType: string }
  | { kind: "empty" };

export interface EpubChapter {
  id: string;
  title: string;
  href: string;
  blocks: RichDocBlock[];
}

export interface ParsedEpub {
  title?: string;
  author?: string;
  chapters: EpubChapter[];
  media: Map<string, { bytes: Uint8Array; mimeType: string }>;
}

export interface EmailAttachmentInfo {
  filename: string;
  mimeType: string;
  size: number;
}

export interface ParsedEmail {
  subject: string;
  from: string;
  to: string;
  cc: string;
  date: string;
  htmlBody?: string;
  textBody?: string;
  attachments: EmailAttachmentInfo[];
}

export type LegacyDocSniffKind = "docx" | "rtf" | "html" | "ole2" | "text" | "unknown";

/* --------------------------------------------------------------------------
   Tiny, Zero-Dependency, XXE-Safe XML Parser (Browser & Node compatible)
   -------------------------------------------------------------------------- */

export interface XmlElement {
  type: "element";
  tag: string;
  local: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}

export interface XmlText {
  type: "text";
  text: string;
}

export type XmlNode = XmlElement | XmlText;

const XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: "\u00a0",
};

export function decodeXmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X"
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    return XML_ENTITIES[body] ?? full;
  });
}

function xmlLocalName(tag: string): string {
  const colon = tag.indexOf(":");
  return colon >= 0 ? tag.slice(colon + 1) : tag;
}

export function parseXml(source: string): XmlElement {
  const root: XmlElement = { type: "element", tag: "#root", local: "#root", attrs: {}, children: [] };
  const stack: XmlElement[] = [root];
  const len = source.length;
  let pos = 0;

  // Strip UTF-8 BOM if present
  if (source.charCodeAt(0) === 0xfeff) pos = 1;

  const MAX_DEPTH = 256;

  while (pos < len) {
    const lt = source.indexOf("<", pos);
    if (lt < 0) {
      if (pos < len) {
        stack[stack.length - 1]!.children.push({ type: "text", text: decodeXmlEntities(source.slice(pos)) });
      }
      break;
    }
    if (lt > pos) {
      stack[stack.length - 1]!.children.push({ type: "text", text: decodeXmlEntities(source.slice(pos, lt)) });
    }

    // Comment <!-- ... -->
    if (source.startsWith("<!--", lt)) {
      const end = source.indexOf("-->", lt + 4);
      pos = end >= 0 ? end + 3 : len;
      continue;
    }
    // CDATA <![CDATA[ ... ]]>
    if (source.startsWith("<![CDATA[", lt)) {
      const end = source.indexOf("]]>", lt + 9);
      const data = end >= 0 ? source.slice(lt + 9, end) : source.slice(lt + 9);
      stack[stack.length - 1]!.children.push({ type: "text", text: data });
      pos = end >= 0 ? end + 3 : len;
      continue;
    }
    // Processing instruction <? ... ?>
    if (source.startsWith("<?", lt)) {
      const end = source.indexOf("?>", lt + 2);
      pos = end >= 0 ? end + 2 : len;
      continue;
    }
    // DOCTYPE / declaration <! ... >
    if (source.startsWith("<!", lt)) {
      let i = lt + 2;
      let bracketDepth = 0;
      let quote = "";
      while (i < len) {
        const ch = source[i]!;
        if (quote) {
          if (ch === quote) quote = "";
        } else if (ch === "\"" || ch === "'") {
          quote = ch;
        } else if (ch === "[") {
          bracketDepth += 1;
        } else if (ch === "]") {
          bracketDepth = Math.max(0, bracketDepth - 1);
        } else if (ch === ">" && bracketDepth === 0) {
          i += 1;
          break;
        }
        i += 1;
      }
      pos = i;
      continue;
    }
    // Closing tag </tag>
    if (source[lt + 1] === "/") {
      const gt = source.indexOf(">", lt + 2);
      if (gt < 0) break;
      const closeName = source.slice(lt + 2, gt).trim();
      const closeLocal = xmlLocalName(closeName);
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i]!.tag === closeName || stack[i]!.local === closeLocal) {
          stack.length = i;
          break;
        }
      }
      pos = gt + 1;
      continue;
    }

    // Opening tag <tag attr="val" ...> or <tag ... />
    let i = lt + 1;
    while (i < len && !/[\s/>]/.test(source[i]!)) i += 1;
    const tag = source.slice(lt + 1, i);
    if (!tag) {
      pos = lt + 1;
      continue;
    }

    const attrs: Record<string, string> = {};
    let selfClosing = false;
    while (i < len) {
      while (i < len && /\s/.test(source[i]!)) i += 1;
      if (i >= len) break;
      if (source[i] === ">") {
        i += 1;
        break;
      }
      if (source[i] === "/" && source[i + 1] === ">") {
        selfClosing = true;
        i += 2;
        break;
      }
      const attrStart = i;
      while (i < len && !/[\s=/>]/.test(source[i]!)) i += 1;
      const attrName = source.slice(attrStart, i);
      if (!attrName) {
        i += 1;
        continue;
      }
      while (i < len && /\s/.test(source[i]!)) i += 1;
      let attrVal = "";
      if (source[i] === "=") {
        i += 1;
        while (i < len && /\s/.test(source[i]!)) i += 1;
        const q = source[i];
        if (q === "\"" || q === "'") {
          i += 1;
          const valStart = i;
          const endQ = source.indexOf(q, valStart);
          if (endQ >= 0) {
            attrVal = decodeXmlEntities(source.slice(valStart, endQ));
            i = endQ + 1;
          } else {
            attrVal = decodeXmlEntities(source.slice(valStart));
            i = len;
          }
        } else {
          const valStart = i;
          while (i < len && !/[\s/>]/.test(source[i]!)) i += 1;
          attrVal = decodeXmlEntities(source.slice(valStart, i));
        }
      }
      attrs[attrName] = attrVal;
      const localAttr = xmlLocalName(attrName);
      if (localAttr !== attrName && !(localAttr in attrs)) {
        attrs[localAttr] = attrVal;
      }
    }

    const el: XmlElement = {
      type: "element",
      tag,
      local: xmlLocalName(tag),
      attrs,
      children: [],
    };
    stack[stack.length - 1]!.children.push(el);
    if (!selfClosing && stack.length < MAX_DEPTH) {
      stack.push(el);
    }
    pos = i;
  }

  return root;
}

function xmlElements(node: XmlElement): XmlElement[] {
  const out: XmlElement[] = [];
  for (const child of node.children) {
    if (child.type === "element") out.push(child);
  }
  return out;
}

function xmlChild(node: XmlElement, local: string): XmlElement | undefined {
  for (const child of node.children) {
    if (child.type === "element" && child.local === local) return child;
  }
  return undefined;
}

function xmlChildren(node: XmlElement, local: string): XmlElement[] {
  const out: XmlElement[] = [];
  for (const child of node.children) {
    if (child.type === "element" && child.local === local) out.push(child);
  }
  return out;
}

function xmlAttr(node: XmlElement | undefined, name: string): string | undefined {
  if (!node) return undefined;
  return node.attrs[name] ?? node.attrs[xmlLocalName(name)];
}

function xmlText(node: XmlElement | undefined): string {
  if (!node) return "";
  let out = "";
  for (const child of node.children) {
    if (child.type === "text") out += child.text;
    else out += xmlText(child);
  }
  return out;
}

function xmlFindAll(node: XmlElement, local: string, skipLocals?: Set<string>): XmlElement[] {
  const out: XmlElement[] = [];
  const walk = (el: XmlElement) => {
    for (const child of el.children) {
      if (child.type !== "element") continue;
      if (skipLocals?.has(child.local)) continue;
      if (child.local === local) out.push(child);
      walk(child);
    }
  };
  walk(node);
  return out;
}

/* --------------------------------------------------------------------------
   ZIP Archive Helper for OOXML / ODF / EPUB / iWork
   -------------------------------------------------------------------------- */

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const MAX_OOXML_ENTRIES = 10_000;
const MAX_MEDIA_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_SINGLE_MEDIA_BYTES = 8 * 1024 * 1024;

interface ZipLookup {
  entries: ZipEntryInfo[];
  byLowerPath: Map<string, ZipEntryInfo>;
  readBytes(path: string, maxBytes?: number): Promise<Uint8Array | null>;
  readText(path: string, maxBytes?: number): Promise<string | null>;
}

function normalizeArchivePath(raw: string): string {
  const parts = raw.replaceAll("\\", "/").replace(/^\/+/, "").split("/");
  const resolved: string[] = [];
  for (const p of parts) {
    if (!p || p === ".") continue;
    if (p === "..") resolved.pop();
    else resolved.push(p);
  }
  return resolved.join("/");
}

function resolveRelativePath(baseDir: string, target: string): string {
  if (target.startsWith("/")) return normalizeArchivePath(target);
  return normalizeArchivePath(baseDir ? `${baseDir}/${target}` : target);
}

function resolveZipTarget(zip: ZipLookup, baseDir: string, target: string): string {
  const primary = resolveRelativePath(baseDir, target);
  if (zip.byLowerPath.has(primary.toLowerCase())) return primary;
  const fallback = normalizeArchivePath(target);
  if (zip.byLowerPath.has(fallback.toLowerCase())) return fallback;
  return primary;
}

function openZipLookup(bytes: Uint8Array): ZipLookup {
  const entries = parseZipDirectory(bytes, MAX_OOXML_ENTRIES);
  const byLowerPath = new Map<string, ZipEntryInfo>();
  for (const entry of entries) {
    if (!entry.isDirectory) {
      byLowerPath.set(normalizeArchivePath(entry.name).toLowerCase(), entry);
    }
  }
  return {
    entries,
    byLowerPath,
    async readBytes(path: string, maxBytes = 16 * 1024 * 1024): Promise<Uint8Array | null> {
      const entry = byLowerPath.get(normalizeArchivePath(path).toLowerCase());
      if (!entry) return null;
      return extractZipEntryBytes(bytes, entry, maxBytes);
    },
    async readText(path: string, maxBytes = 16 * 1024 * 1024): Promise<string | null> {
      const raw = await this.readBytes(path, maxBytes);
      return raw ? UTF8_DECODER.decode(raw) : null;
    },
  };
}

interface RelTarget {
  id: string;
  type: string;
  target: string;
  external: boolean;
}

function parseRelsXml(xml: string | null): Map<string, RelTarget> {
  const map = new Map<string, RelTarget>();
  if (!xml) return map;
  const doc = parseXml(xml);
  for (const rel of xmlFindAll(doc, "Relationship")) {
    const id = xmlAttr(rel, "Id");
    const target = xmlAttr(rel, "Target");
    if (!id || !target) continue;
    map.set(id, {
      id,
      type: xmlAttr(rel, "Type") ?? "",
      target,
      external: (xmlAttr(rel, "TargetMode") ?? "").toLowerCase() === "external",
    });
  }
  return map;
}

function sanitizeHref(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^(?:https?:|mailto:)/i.test(trimmed)) return trimmed;
  return undefined;
}

function normalizeHexColor(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const clean = raw.trim().replace(/^#/, "").toUpperCase();
  if (!/^[0-9A-F]{6}$/.test(clean)) return undefined;
  // Ignore default black / pure white ink so light & dark themes stay readable
  if (clean === "000000" || clean === "FFFFFF" || clean === "0D0D0D" || clean === "111111" || clean === "222222") {
    return undefined;
  }
  return `#${clean}`;
}

function normalizeShadingColor(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const clean = raw.trim().replace(/^#/, "").toUpperCase();
  if (!/^[0-9A-F]{6}$/.test(clean) || clean === "FFFFFF" || clean === "AUTO") return undefined;
  return `#${clean}`;
}

const WORD_HIGHLIGHT_MAP: Record<string, string> = {
  yellow: "rgba(250, 204, 21, 0.36)",
  green: "rgba(34, 197, 94, 0.28)",
  cyan: "rgba(6, 182, 212, 0.28)",
  magenta: "rgba(232, 121, 249, 0.28)",
  blue: "rgba(59, 130, 246, 0.25)",
  red: "rgba(239, 68, 68, 0.25)",
  darkblue: "rgba(37, 99, 235, 0.25)",
  darkcyan: "rgba(14, 116, 144, 0.25)",
  darkgreen: "rgba(21, 128, 61, 0.25)",
  darkmagenta: "rgba(162, 28, 175, 0.25)",
  darkred: "rgba(185, 28, 28, 0.25)",
  darkyellow: "rgba(202, 138, 4, 0.30)",
  darkgray: "rgba(115, 115, 115, 0.24)",
  lightgray: "rgba(163, 163, 163, 0.24)",
};

const MONOSPACE_FONT_RE = /(?:consolas|courier|menlo|monaco|sf mono|jetbrains|fira code|source code|cascadia|dejavu sans mono|liberation mono|ubuntu mono|inconsolata|monospace)/i;
const RENDERABLE_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|ico|tiff?|heic)$/i;

function isWordFlagOn(el: XmlElement | undefined): boolean | undefined {
  if (!el) return undefined;
  const val = xmlAttr(el, "val");
  if (val === undefined) return true;
  const low = val.toLowerCase();
  return low !== "0" && low !== "false" && low !== "none" && low !== "off";
}

/* --------------------------------------------------------------------------
   DOCX Parser (Word OpenXML)
   -------------------------------------------------------------------------- */

interface DocxStyleDef {
  id: string;
  name: string;
  basedOn?: string;
  outlineLvl?: number;
  numId?: string;
  ilvl?: number;
  align?: RichAlign;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  color?: string;
  code?: boolean;
  quote?: boolean;
}

interface DocxNumberingLevel {
  numFmt: string;
  start: number;
  lvlText: string;
}

function toRoman(num: number): string {
  if (num <= 0 || num > 3999) return String(num);
  const table: [number, string][] = [
    [1000, "M"], [900, "CM"], [500, "D"], [400, "CD"],
    [100, "C"], [90, "XC"], [50, "L"], [40, "XL"],
    [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"],
  ];
  let n = num;
  let out = "";
  for (const [v, sym] of table) {
    while (n >= v) {
      out += sym;
      n -= v;
    }
  }
  return out;
}

function toAlpha(num: number): string {
  if (num <= 0) return String(num);
  let n = num;
  let out = "";
  while (n > 0) {
    n -= 1;
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26);
  }
  return out;
}

function toChineseNumber(num: number): string {
  const digits = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
  if (num <= 0 || num > 999) return String(num);
  if (num < 10) return digits[num]!;
  if (num < 20) return num === 10 ? "十" : `十${digits[num - 10]!}`;
  if (num < 100) {
    const tens = Math.floor(num / 10);
    const ones = num % 10;
    return `${digits[tens]!}十${ones ? digits[ones]! : ""}`;
  }
  const hundreds = Math.floor(num / 100);
  const rem = num % 100;
  if (rem === 0) return `${digits[hundreds]!}百`;
  if (rem < 10) return `${digits[hundreds]!}百零${digits[rem]!}`;
  const tens = Math.floor(rem / 10);
  const ones = rem % 10;
  return `${digits[hundreds]!}百${digits[tens]!}十${ones ? digits[ones]! : ""}`;
}

function formatListCounter(value: number, numFmt: string): string {
  switch (numFmt) {
    case "lowerLetter":
      return toAlpha(value).toLowerCase();
    case "upperLetter":
      return toAlpha(value);
    case "lowerRoman":
      return toRoman(value).toLowerCase();
    case "upperRoman":
      return toRoman(value);
    case "chineseCounting":
    case "chineseCountingThousand":
    case "chineseLegalSimplified":
    case "ideographTraditional":
    case "ideographDigital":
    case "taiwaneseCounting":
      return toChineseNumber(value);
    case "decimalZero":
      return value < 10 ? `0${value}` : String(value);
    default:
      return String(value);
  }
}

function parseDocxAlign(pPr: XmlElement | undefined): RichAlign | undefined {
  const jc = xmlAttr(xmlChild(pPr ?? { type: "element", tag: "", local: "", attrs: {}, children: [] }, "jc"), "val")?.toLowerCase();
  if (jc === "center") return "center";
  if (jc === "right" || jc === "end") return "right";
  if (jc === "both" || jc === "distribute") return "justify";
  if (jc === "left" || jc === "start") return "left";
  return undefined;
}

function parseDocxRunProps(rPr: XmlElement | undefined): Partial<RichTextRun> & { fontSizeHalfPt?: number } {
  if (!rPr) return {};
  const out: Partial<RichTextRun> & { fontSizeHalfPt?: number } = {};
  const b = isWordFlagOn(xmlChild(rPr, "b"));
  if (b !== undefined) out.bold = b;
  const i = isWordFlagOn(xmlChild(rPr, "i"));
  if (i !== undefined) out.italic = i;
  const u = isWordFlagOn(xmlChild(rPr, "u"));
  if (u !== undefined) out.underline = u;
  const strike = isWordFlagOn(xmlChild(rPr, "strike")) ?? isWordFlagOn(xmlChild(rPr, "dstrike"));
  if (strike !== undefined) out.strike = strike;
  const vert = xmlAttr(xmlChild(rPr, "vertAlign"), "val")?.toLowerCase();
  if (vert === "superscript") out.superscript = true;
  else if (vert === "subscript") out.subscript = true;
  const szRaw = xmlAttr(xmlChild(rPr, "sz"), "val");
  if (szRaw && /^\d+$/.test(szRaw)) {
    const parsed = Number.parseInt(szRaw, 10);
    if (parsed > 0 && parsed < 400) out.fontSizeHalfPt = parsed;
  }
  const color = normalizeHexColor(xmlAttr(xmlChild(rPr, "color"), "val"));
  if (color) out.color = color;
  const highlightVal = xmlAttr(xmlChild(rPr, "highlight"), "val")?.toLowerCase();
  if (highlightVal && WORD_HIGHLIGHT_MAP[highlightVal]) {
    out.highlight = WORD_HIGHLIGHT_MAP[highlightVal];
  } else {
    const shdFill = normalizeShadingColor(xmlAttr(xmlChild(rPr, "shd"), "fill"));
    if (shdFill) out.highlight = `${shdFill}33`;
  }
  const rFonts = xmlChild(rPr, "rFonts");
  const fontName = xmlAttr(rFonts, "ascii") ?? xmlAttr(rFonts, "hAnsi") ?? xmlAttr(rFonts, "cs") ?? "";
  if (MONOSPACE_FONT_RE.test(fontName)) out.code = true;
  return out;
}

function parseDocxStyles(xml: string | null): Map<string, DocxStyleDef> {
  const rawMap = new Map<string, DocxStyleDef>();
  if (!xml) return rawMap;
  const doc = parseXml(xml);
  for (const styleEl of xmlFindAll(doc, "style")) {
    const id = xmlAttr(styleEl, "styleId");
    if (!id) continue;
    const name = xmlAttr(xmlChild(styleEl, "name"), "val") ?? id;
    const basedOn = xmlAttr(xmlChild(styleEl, "basedOn"), "val");
    const pPr = xmlChild(styleEl, "pPr");
    const rPr = xmlChild(styleEl, "rPr");
    const outlineRaw = xmlAttr(xmlChild(pPr ?? styleEl, "outlineLvl"), "val");
    const outlineLvl = outlineRaw !== undefined && /^\d+$/.test(outlineRaw) ? Number.parseInt(outlineRaw, 10) : undefined;
    const numPr = pPr ? xmlChild(pPr, "numPr") : undefined;
    const numId = xmlAttr(numPr ? xmlChild(numPr, "numId") : undefined, "val");
    const ilvlRaw = xmlAttr(numPr ? xmlChild(numPr, "ilvl") : undefined, "val");
    const ilvl = ilvlRaw !== undefined && /^\d+$/.test(ilvlRaw) ? Number.parseInt(ilvlRaw, 10) : undefined;
    const runProps = parseDocxRunProps(rPr);
    const quote = /(?:quote|blockquote|intense quote|引用)/i.test(id) || /(?:quote|blockquote|引用)/i.test(name);
    const code = Boolean(runProps.code) || /(?:code|verbatim|preformatted|代码)/i.test(id) || /(?:code|代码)/i.test(name);

    rawMap.set(id, {
      id,
      name,
      basedOn,
      outlineLvl,
      numId,
      ilvl,
      align: parseDocxAlign(pPr),
      bold: runProps.bold,
      italic: runProps.italic,
      underline: runProps.underline,
      strike: runProps.strike,
      color: runProps.color,
      code,
      quote,
    });
  }

  // Resolve basedOn inheritance chains with cycle protection
  const resolved = new Map<string, DocxStyleDef>();
  const resolveOne = (id: string, seen: Set<string>): DocxStyleDef | undefined => {
    const cached = resolved.get(id);
    if (cached) return cached;
    const cur = rawMap.get(id);
    if (!cur) return undefined;
    if (!cur.basedOn || seen.has(cur.basedOn)) {
      resolved.set(id, cur);
      return cur;
    }
    seen.add(id);
    const parent = resolveOne(cur.basedOn, seen);
    if (!parent) {
      resolved.set(id, cur);
      return cur;
    }
    const merged: DocxStyleDef = {
      id: cur.id,
      name: cur.name,
      basedOn: cur.basedOn,
      outlineLvl: cur.outlineLvl ?? parent.outlineLvl,
      numId: cur.numId ?? parent.numId,
      ilvl: cur.ilvl ?? parent.ilvl,
      align: cur.align ?? parent.align,
      bold: cur.bold ?? parent.bold,
      italic: cur.italic ?? parent.italic,
      underline: cur.underline ?? parent.underline,
      strike: cur.strike ?? parent.strike,
      color: cur.color ?? parent.color,
      code: cur.code || parent.code,
      quote: cur.quote || parent.quote,
    };
    resolved.set(id, merged);
    return merged;
  };

  for (const id of rawMap.keys()) {
    resolveOne(id, new Set());
  }
  return resolved;
}

function detectHeadingLevel(style: DocxStyleDef | undefined, directOutlineLvl: number | undefined): (1 | 2 | 3 | 4 | 5 | 6) | null {
  const lvl = directOutlineLvl ?? style?.outlineLvl;
  if (lvl !== undefined && lvl >= 0 && lvl <= 5) {
    return (lvl + 1) as 1 | 2 | 3 | 4 | 5 | 6;
  }
  if (!style) return null;
  for (const candidate of [style.name, style.id]) {
    const clean = candidate.trim();
    const hMatch = clean.match(/^(?:heading|标题|toc\s*heading)\s*([1-6])$/i)
      ?? clean.match(/^h([1-6])$/i);
    if (hMatch?.[1]) {
      return Number.parseInt(hMatch[1], 10) as 1 | 2 | 3 | 4 | 5 | 6;
    }
    if (/^(?:title|文档标题|标题)$/i.test(clean)) return 1;
    if (/^(?:subtitle|副标题)$/i.test(clean)) return 2;
  }
  return null;
}

function parseDocxNumbering(xml: string | null): Map<string, Map<number, DocxNumberingLevel>> {
  const numMap = new Map<string, Map<number, DocxNumberingLevel>>();
  if (!xml) return numMap;
  const doc = parseXml(xml);
  const abstractMap = new Map<string, Map<number, DocxNumberingLevel>>();

  for (const abs of xmlFindAll(doc, "abstractNum")) {
    const absId = xmlAttr(abs, "abstractNumId");
    if (!absId) continue;
    const lvls = new Map<number, DocxNumberingLevel>();
    for (const lvl of xmlChildren(abs, "lvl")) {
      const ilvl = Number.parseInt(xmlAttr(lvl, "ilvl") ?? "0", 10);
      const numFmt = xmlAttr(xmlChild(lvl, "numFmt"), "val") ?? "decimal";
      const start = Number.parseInt(xmlAttr(xmlChild(lvl, "start"), "val") ?? "1", 10);
      const lvlText = xmlAttr(xmlChild(lvl, "lvlText"), "val") ?? (numFmt === "bullet" ? "•" : "%1.");
      lvls.set(Number.isFinite(ilvl) ? ilvl : 0, {
        numFmt,
        start: Number.isFinite(start) ? start : 1,
        lvlText,
      });
    }
    abstractMap.set(absId, lvls);
  }

  for (const numEl of xmlFindAll(doc, "num")) {
    const numId = xmlAttr(numEl, "numId");
    const absId = xmlAttr(xmlChild(numEl, "abstractNumId"), "val");
    if (!numId || !absId) continue;
    const base = abstractMap.get(absId);
    const cloned = new Map<number, DocxNumberingLevel>();
    if (base) {
      for (const [k, v] of base) cloned.set(k, { ...v });
    }
    for (const ov of xmlChildren(numEl, "lvlOverride")) {
      const ilvl = Number.parseInt(xmlAttr(ov, "ilvl") ?? "0", 10);
      const startOverride = xmlAttr(xmlChild(ov, "startOverride"), "val");
      const existing = cloned.get(ilvl) ?? { numFmt: "decimal", start: 1, lvlText: "%1." };
      if (startOverride !== undefined && /^\d+$/.test(startOverride)) {
        existing.start = Number.parseInt(startOverride, 10);
      }
      cloned.set(ilvl, existing);
    }
    numMap.set(numId, cloned);
  }

  return numMap;
}

function mergeAdjacentRuns(inlines: RichInlineNode[]): RichInlineNode[] {
  const out: RichInlineNode[] = [];
  for (const item of inlines) {
    if (item.type === "run") {
      if (!item.run.text) continue;
      const prev = out[out.length - 1];
      if (
        prev?.type === "run"
        && Boolean(prev.run.bold) === Boolean(item.run.bold)
        && Boolean(prev.run.italic) === Boolean(item.run.italic)
        && Boolean(prev.run.underline) === Boolean(item.run.underline)
        && Boolean(prev.run.strike) === Boolean(item.run.strike)
        && Boolean(prev.run.code) === Boolean(item.run.code)
        && Boolean(prev.run.superscript) === Boolean(item.run.superscript)
        && Boolean(prev.run.subscript) === Boolean(item.run.subscript)
        && prev.run.color === item.run.color
        && prev.run.highlight === item.run.highlight
        && prev.run.href === item.run.href
        && prev.run.revision === item.run.revision
      ) {
        prev.run.text += item.run.text;
        continue;
      }
    }
    out.push(item);
  }
  return out;
}

function hasVisibleInlineContent(inlines: RichInlineNode[]): boolean {
  for (const item of inlines) {
    if (item.type === "image" || item.type === "footnoteRef") return true;
    if (item.type === "run" && item.run.text.trim().length > 0) return true;
  }
  return false;
}

export async function parseDocxBytes(bytes: Uint8Array): Promise<ParsedRichDocument> {
  const zip = openZipLookup(bytes);
  if (zip.entries.length === 0) {
    throw new Error(tr(
      "无法解析该 Word 文档（ZIP 结构无效或已加密）。",
      "Unable to parse this Word document (invalid ZIP structure or encrypted).",
    ));
  }

  // Locate main document path from _rels/.rels or default word/document.xml
  const rootRels = parseRelsXml(await zip.readText("_rels/.rels"));
  let docPath = "word/document.xml";
  for (const rel of rootRels.values()) {
    if (!rel.external && rel.type.endsWith("/officeDocument")) {
      docPath = normalizeArchivePath(rel.target);
      break;
    }
  }

  const docXml = await zip.readText(docPath);
  if (!docXml) {
    throw new Error(tr(
      "文档缺少正文内容（word/document.xml），可能为加密或损坏的 DOCX 文件。",
      "Document is missing body content (word/document.xml). The DOCX file may be encrypted or corrupted.",
    ));
  }

  const docDir = docPath.includes("/") ? docPath.slice(0, docPath.lastIndexOf("/")) : "";
  const docBase = docPath.includes("/") ? docPath.slice(docPath.lastIndexOf("/") + 1) : docPath;
  const relsPath = docDir ? `${docDir}/_rels/${docBase}.rels` : `_rels/${docBase}.rels`;

  const [stylesXml, numberingXml, relsXml, footnotesXml, endnotesXml, coreXml] = await Promise.all([
    zip.readText(docDir ? `${docDir}/styles.xml` : "styles.xml"),
    zip.readText(docDir ? `${docDir}/numbering.xml` : "numbering.xml"),
    zip.readText(relsPath),
    zip.readText(docDir ? `${docDir}/footnotes.xml` : "footnotes.xml"),
    zip.readText(docDir ? `${docDir}/endnotes.xml` : "endnotes.xml"),
    zip.readText("docProps/core.xml"),
  ]);

  const styles = parseDocxStyles(stylesXml);
  const numbering = parseDocxNumbering(numberingXml);
  const rels = parseRelsXml(relsXml);

  let title: string | undefined;
  let author: string | undefined;
  if (coreXml) {
    const coreDoc = parseXml(coreXml);
    const t = xmlText(xmlFindAll(coreDoc, "title")[0]).trim();
    const c = xmlText(xmlFindAll(coreDoc, "creator")[0]).trim();
    if (t) title = t;
    if (c) author = c;
  }

  const media = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  const warnings: string[] = [];
  let mediaTotalBytes = 0;
  let hasRevisions = false;

  const loadRelImage = async (relId: string, relsMap: Map<string, RelTarget>, baseDir: string, alt?: string, widthPx?: number, heightPx?: number): Promise<RichImageItem | null> => {
    const rel = relsMap.get(relId);
    if (!rel || rel.external) return null;
    const resolvedPath = resolveZipTarget(zip, baseDir, rel.target);
    if (!RENDERABLE_IMAGE_EXT_RE.test(resolvedPath)) {
      return null;
    }
    if (!media.has(resolvedPath)) {
      if (mediaTotalBytes >= MAX_MEDIA_TOTAL_BYTES) return null;
      try {
        const imgBytes = await zip.readBytes(resolvedPath, MAX_SINGLE_MEDIA_BYTES);
        if (!imgBytes || imgBytes.byteLength === 0) return null;
        mediaTotalBytes += imgBytes.byteLength;
        media.set(resolvedPath, {
          bytes: imgBytes,
          mimeType: inferPreviewMimeType({ name: resolvedPath, mimeType: "" }),
        });
      } catch {
        return null;
      }
    }
    const stored = media.get(resolvedPath);
    if (!stored) return null;
    return {
      mediaPath: resolvedPath,
      mimeType: stored.mimeType,
      alt,
      widthPx,
      heightPx,
    };
  };

  // Numbering counters per numId -> ilvl -> current count
  const listCounters = new Map<string, Map<number, number>>();
  const nextListMarker = (numId: string, ilvl: number): { ordered: boolean; marker: string } => {
    const levels = numbering.get(numId);
    const lvlDef = levels?.get(ilvl);
    if (!lvlDef || lvlDef.numFmt === "bullet" || lvlDef.numFmt === "none") {
      return { ordered: false, marker: "•" };
    }
    let counterMap = listCounters.get(numId);
    if (!counterMap) {
      counterMap = new Map();
      listCounters.set(numId, counterMap);
    }
    const prev = counterMap.get(ilvl);
    const current = prev === undefined ? lvlDef.start : prev + 1;
    counterMap.set(ilvl, current);
    // Reset deeper levels
    for (const key of [...counterMap.keys()]) {
      if (key > ilvl) counterMap.delete(key);
    }
    const marker = lvlDef.lvlText.replace(/%(\d+)/g, (_m, idxStr: string) => {
      const targetLvl = Number.parseInt(idxStr, 10) - 1;
      const val = counterMap!.get(targetLvl) ?? levels?.get(targetLvl)?.start ?? 1;
      const fmt = levels?.get(targetLvl)?.numFmt ?? "decimal";
      return formatListCounter(val, fmt);
    });
    return { ordered: true, marker: marker || `${current}.` };
  };

  const footnoteRefLabels = new Map<string, string>();
  let footnoteCounter = 0;

  const extractInlineNodes = async (
    container: XmlElement,
    activeRels: Map<string, RelTarget>,
    baseDir: string,
    inheritedRun: Partial<RichTextRun>,
    href?: string,
    revision?: "ins" | "del",
  ): Promise<{ inlines: RichInlineNode[]; hasPageBreak: boolean; textBoxParagraphs: XmlElement[]; maxFontSizeHalfPt: number }> => {
    const inlines: RichInlineNode[] = [];
    let hasPageBreak = false;
    const textBoxParagraphs: XmlElement[] = [];
    let maxFontSizeHalfPt = 0;

    for (const node of container.children) {
      if (node.type !== "element") continue;

      // AlternateContent: use Choice if present, else Fallback (prevents duplicate shapes/images)
      if (node.local === "AlternateContent") {
        const chosen = xmlChild(node, "Choice") ?? xmlChild(node, "Fallback");
        if (chosen) {
          const sub = await extractInlineNodes(chosen, activeRels, baseDir, inheritedRun, href, revision);
          inlines.push(...sub.inlines);
          if (sub.hasPageBreak) hasPageBreak = true;
          if (sub.maxFontSizeHalfPt > maxFontSizeHalfPt) maxFontSizeHalfPt = sub.maxFontSizeHalfPt;
          textBoxParagraphs.push(...sub.textBoxParagraphs);
        }
        continue;
      }

      if (node.local === "hyperlink") {
        const rid = xmlAttr(node, "r:id") ?? xmlAttr(node, "id");
        const rel = rid ? activeRels.get(rid) : undefined;
        const linkHref = sanitizeHref(rel?.target);
        const sub = await extractInlineNodes(node, activeRels, baseDir, inheritedRun, linkHref ?? href, revision);
        inlines.push(...sub.inlines);
        if (sub.hasPageBreak) hasPageBreak = true;
        if (sub.maxFontSizeHalfPt > maxFontSizeHalfPt) maxFontSizeHalfPt = sub.maxFontSizeHalfPt;
        textBoxParagraphs.push(...sub.textBoxParagraphs);
        continue;
      }

      if (node.local === "ins") {
        hasRevisions = true;
        const sub = await extractInlineNodes(node, activeRels, baseDir, inheritedRun, href, "ins");
        inlines.push(...sub.inlines);
        if (sub.hasPageBreak) hasPageBreak = true;
        if (sub.maxFontSizeHalfPt > maxFontSizeHalfPt) maxFontSizeHalfPt = sub.maxFontSizeHalfPt;
        textBoxParagraphs.push(...sub.textBoxParagraphs);
        continue;
      }

      if (node.local === "del") {
        hasRevisions = true;
        const sub = await extractInlineNodes(node, activeRels, baseDir, inheritedRun, href, "del");
        inlines.push(...sub.inlines);
        continue;
      }

      if (node.local === "sdt") {
        const sdtContent = xmlChild(node, "sdtContent");
        if (sdtContent) {
          const sub = await extractInlineNodes(sdtContent, activeRels, baseDir, inheritedRun, href, revision);
          inlines.push(...sub.inlines);
          if (sub.hasPageBreak) hasPageBreak = true;
          if (sub.maxFontSizeHalfPt > maxFontSizeHalfPt) maxFontSizeHalfPt = sub.maxFontSizeHalfPt;
          textBoxParagraphs.push(...sub.textBoxParagraphs);
        }
        continue;
      }

      if (node.local === "smartTag" || node.local === "fldSimple") {
        const sub = await extractInlineNodes(node, activeRels, baseDir, inheritedRun, href, revision);
        inlines.push(...sub.inlines);
        if (sub.hasPageBreak) hasPageBreak = true;
        if (sub.maxFontSizeHalfPt > maxFontSizeHalfPt) maxFontSizeHalfPt = sub.maxFontSizeHalfPt;
        textBoxParagraphs.push(...sub.textBoxParagraphs);
        continue;
      }

      if (node.local === "oMath" || node.local === "oMathPara") {
        const mathText = xmlFindAll(node, "t").map((t) => xmlText(t)).join("");
        if (mathText.trim()) {
          inlines.push({ type: "run", run: { text: mathText, italic: true, code: false } });
        }
        continue;
      }

      if (node.local === "r") {
        const rPr = xmlChild(node, "rPr");
        const runStyleId = xmlAttr(rPr ? xmlChild(rPr, "rStyle") : undefined, "val");
        const rStyle = runStyleId ? styles.get(runStyleId) : undefined;
        const { fontSizeHalfPt, ...ownProps } = parseDocxRunProps(rPr);
        if (fontSizeHalfPt && fontSizeHalfPt > maxFontSizeHalfPt) {
          maxFontSizeHalfPt = fontSizeHalfPt;
        }
        const mergedRun: Partial<RichTextRun> = {
          ...inheritedRun,
          ...(rStyle ? {
            bold: rStyle.bold ?? inheritedRun.bold,
            italic: rStyle.italic ?? inheritedRun.italic,
            underline: rStyle.underline ?? inheritedRun.underline,
            strike: rStyle.strike ?? inheritedRun.strike,
            color: rStyle.color ?? inheritedRun.color,
            code: rStyle.code || inheritedRun.code,
          } : {}),
          ...ownProps,
          ...(href ? { href } : {}),
          ...(revision ? { revision } : {}),
        };

        for (const rc of node.children) {
          if (rc.type !== "element") continue;
          if (rc.local === "t" || rc.local === "delText") {
            const text = xmlText(rc);
            if (text) {
              inlines.push({
                type: "run",
                run: {
                  ...mergedRun,
                  text,
                  ...(rc.local === "delText" ? { revision: "del" } : {}),
                },
              });
            }
          } else if (rc.local === "tab") {
            inlines.push({ type: "tab" });
          } else if (rc.local === "br" || rc.local === "cr") {
            if (xmlAttr(rc, "type")?.toLowerCase() === "page") {
              hasPageBreak = true;
            } else {
              inlines.push({ type: "break" });
            }
          } else if (rc.local === "noBreakHyphen") {
            inlines.push({ type: "run", run: { ...mergedRun, text: "\u2011" } });
          } else if (rc.local === "footnoteReference" || rc.local === "endnoteReference") {
            const fid = xmlAttr(rc, "id");
            if (fid && fid !== "0" && fid !== "-1") {
              const key = `${rc.local === "endnoteReference" ? "e" : "f"}:${fid}`;
              let label = footnoteRefLabels.get(key);
              if (!label) {
                footnoteCounter += 1;
                label = String(footnoteCounter);
                footnoteRefLabels.set(key, label);
              }
              inlines.push({ type: "footnoteRef", id: key, label });
            }
          } else if (rc.local === "drawing" || rc.local === "pict" || rc.local === "AlternateContent") {
            const targetRoot = rc.local === "AlternateContent"
              ? (xmlChild(rc, "Choice") ?? xmlChild(rc, "Fallback") ?? rc)
              : rc;
            const skipFallback = new Set(["Fallback"]);
            // Extract text boxes inside shapes
            for (const txbx of xmlFindAll(targetRoot, "txbxContent", skipFallback)) {
              for (const p of xmlChildren(txbx, "p")) {
                textBoxParagraphs.push(p);
              }
            }
            // Extract embedded images
            const extent = xmlFindAll(targetRoot, "extent", skipFallback)[0];
            const cx = Number.parseInt(xmlAttr(extent, "cx") ?? "", 10);
            const cy = Number.parseInt(xmlAttr(extent, "cy") ?? "", 10);
            const widthPx = Number.isFinite(cx) && cx > 0 ? Math.round(cx / 9525) : undefined;
            const heightPx = Number.isFinite(cy) && cy > 0 ? Math.round(cy / 9525) : undefined;
            const docPr = xmlFindAll(targetRoot, "docPr", skipFallback)[0];
            const alt = xmlAttr(docPr, "descr") || xmlAttr(docPr, "name") || undefined;

            const svgBlip = xmlFindAll(targetRoot, "svgBlip", skipFallback)[0];
            const blip = svgBlip ?? xmlFindAll(targetRoot, "blip", skipFallback)[0];
            const vImage = xmlFindAll(targetRoot, "imagedata", skipFallback)[0];
            const relId = xmlAttr(blip, "r:embed")
              ?? xmlAttr(blip, "embed")
              ?? xmlAttr(vImage, "r:id")
              ?? xmlAttr(vImage, "id");
            if (relId) {
              const img = await loadRelImage(relId, activeRels, baseDir, alt, widthPx, heightPx);
              if (img) inlines.push({ type: "image", image: img });
            }
          }
        }
      }
    }

    return { inlines: mergeAdjacentRuns(inlines), hasPageBreak, textBoxParagraphs, maxFontSizeHalfPt };
  };

  const parseParagraph = async (
    pEl: XmlElement,
    activeRels: Map<string, RelTarget>,
    baseDir: string,
    inTableCell = false,
  ): Promise<{ blocks: RichDocBlock[]; listInfo?: { numId: string; ilvl: number; ordered: boolean; marker: string; inlines: RichInlineNode[] } }> => {
    const pPr = xmlChild(pEl, "pPr");
    const styleId = xmlAttr(pPr ? xmlChild(pPr, "pStyle") : undefined, "val");
    const style = styleId ? styles.get(styleId) : undefined;
    const directOutlineRaw = xmlAttr(pPr ? xmlChild(pPr, "outlineLvl") : undefined, "val");
    const directOutlineLvl = directOutlineRaw !== undefined && /^\d+$/.test(directOutlineRaw)
      ? Number.parseInt(directOutlineRaw, 10)
      : undefined;
    const align = parseDocxAlign(pPr) ?? style?.align;
    const inheritedRun: Partial<RichTextRun> = {
      bold: style?.bold,
      italic: style?.italic,
      underline: style?.underline,
      strike: style?.strike,
      color: style?.color,
      code: style?.code,
    };

    const { inlines, hasPageBreak, textBoxParagraphs, maxFontSizeHalfPt } = await extractInlineNodes(
      pEl,
      activeRels,
      baseDir,
      inheritedRun,
    );

    const extraBlocks: RichDocBlock[] = [];
    for (const tbP of textBoxParagraphs) {
      const tbRes = await parseParagraph(tbP, activeRels, baseDir);
      extraBlocks.push(...tbRes.blocks);
      if (tbRes.listInfo) {
        extraBlocks.push({
          type: "list",
          ordered: tbRes.listInfo.ordered,
          items: [{ level: tbRes.listInfo.ilvl, marker: tbRes.listInfo.marker, inlines: tbRes.listInfo.inlines }],
        });
      }
    }

    // Horizontal rule detection (empty paragraph with bottom border)
    const pBdr = pPr ? xmlChild(pPr, "pBdr") : undefined;
    const bottomBdrVal = xmlAttr(pBdr ? xmlChild(pBdr, "bottom") : undefined, "val")?.toLowerCase();
    const leftBdrVal = xmlAttr(pBdr ? xmlChild(pBdr, "left") : undefined, "val")?.toLowerCase();
    const hasBottomHr = Boolean(bottomBdrVal && bottomBdrVal !== "none" && bottomBdrVal !== "nil");
    const hasLeftBar = Boolean(leftBdrVal && leftBdrVal !== "none" && leftBdrVal !== "nil");
    const shading = normalizeShadingColor(xmlAttr(pPr ? xmlChild(pPr, "shd") : undefined, "fill"));

    if (!hasVisibleInlineContent(inlines)) {
      const blocks: RichDocBlock[] = [];
      if (hasPageBreak) blocks.push({ type: "divider", pageBreak: true });
      else if (hasBottomHr) blocks.push({ type: "divider" });
      blocks.push(...extraBlocks);
      return { blocks };
    }

    const headingLevel = detectHeadingLevel(style, directOutlineLvl) ?? (() => {
      if (inTableCell || maxFontSizeHalfPt < 32) return null;
      const plainLen = inlines.reduce((acc, n) => acc + (n.type === "run" ? n.run.text.length : 0), 0);
      if (plainLen === 0 || plainLen > 120) return null;
      if (maxFontSizeHalfPt >= 40) return 1 as const;
      if (maxFontSizeHalfPt >= 32) return 2 as const;
      return null;
    })();
    if (headingLevel) {
      const blocks: RichDocBlock[] = [{ type: "heading", level: headingLevel, align, inlines }];
      if (hasPageBreak) blocks.push({ type: "divider", pageBreak: true });
      blocks.push(...extraBlocks);
      return { blocks };
    }

    // List detection (from direct numPr or style numPr)
    const numPr = pPr ? xmlChild(pPr, "numPr") : undefined;
    const numId = xmlAttr(numPr ? xmlChild(numPr, "numId") : undefined, "val") ?? style?.numId;
    const ilvlRaw = xmlAttr(numPr ? xmlChild(numPr, "ilvl") : undefined, "val");
    const ilvl = ilvlRaw !== undefined && /^\d+$/.test(ilvlRaw)
      ? Math.min(6, Number.parseInt(ilvlRaw, 10))
      : (style?.ilvl ?? 0);

    if (numId && numId !== "0") {
      const { ordered, marker } = nextListMarker(numId, ilvl);
      return {
        blocks: [...(hasPageBreak ? [{ type: "divider" as const, pageBreak: true }] : []), ...extraBlocks],
        listInfo: { numId, ilvl, ordered, marker, inlines },
      };
    }

    const indEl = pPr ? xmlChild(pPr, "ind") : undefined;
    const leftTwips = Number.parseInt(xmlAttr(indEl, "left") ?? xmlAttr(indEl, "start") ?? "0", 10);
    const indentLevel = Number.isFinite(leftTwips) && leftTwips >= 420
      ? Math.min(4, Math.floor(leftTwips / 420))
      : undefined;

    const blocks: RichDocBlock[] = [{
      type: "paragraph",
      align,
      indentLevel,
      quote: Boolean(style?.quote || hasLeftBar),
      shading,
      inlines,
    }];
    if (hasBottomHr) blocks.push({ type: "divider" });
    if (hasPageBreak) blocks.push({ type: "divider", pageBreak: true });
    blocks.push(...extraBlocks);
    return { blocks };
  };

  const parseTable = async (
    tblEl: XmlElement,
    activeRels: Map<string, RelTarget>,
    baseDir: string,
  ): Promise<RichDocBlock | null> => {
    const rows: RichTableRow[] = [];
    const activeVMerge = new Map<number, RichTableCell>();

    for (const trEl of xmlChildren(tblEl, "tr")) {
      const trPr = xmlChild(trEl, "trPr");
      const isHeader = Boolean(trPr && xmlChild(trPr, "tblHeader"));
      const rowCells: RichTableCell[] = [];
      const incrementedThisRow = new Set<RichTableCell>();
      let colCursor = 0;

      for (const tcEl of xmlChildren(trEl, "tc")) {
        const tcPr = xmlChild(tcEl, "tcPr");
        const spanRaw = xmlAttr(tcPr ? xmlChild(tcPr, "gridSpan") : undefined, "val");
        const colSpan = spanRaw && /^\d+$/.test(spanRaw) ? Math.max(1, Number.parseInt(spanRaw, 10)) : 1;
        const vMergeEl = tcPr ? xmlChild(tcPr, "vMerge") : undefined;
        const vMergeVal = vMergeEl ? (xmlAttr(vMergeEl, "val") ?? "continue").toLowerCase() : null;

        if (vMergeVal && vMergeVal !== "restart") {
          const master = activeVMerge.get(colCursor);
          if (master && !incrementedThisRow.has(master)) {
            master.rowSpan = (master.rowSpan ?? 1) + 1;
            incrementedThisRow.add(master);
          }
          colCursor += colSpan;
          continue;
        }

        const blocks = await parseContainerBlocks(tcEl, activeRels, baseDir, true);
        const shading = normalizeShadingColor(xmlAttr(tcPr ? xmlChild(tcPr, "shd") : undefined, "fill"));
        const vAlignRaw = xmlAttr(tcPr ? xmlChild(tcPr, "vAlign") : undefined, "val")?.toLowerCase();
        const vAlign = vAlignRaw === "center" || vAlignRaw === "bottom" || vAlignRaw === "top" ? vAlignRaw : undefined;

        const cell: RichTableCell = {
          blocks,
          ...(colSpan > 1 ? { colSpan } : {}),
          ...(isHeader ? { header: true } : {}),
          ...(shading ? { shading } : {}),
          ...(vAlign ? { vAlign } : {}),
        };
        rowCells.push(cell);

        if (vMergeVal === "restart") {
          cell.rowSpan = 1;
          for (let c = 0; c < colSpan; c += 1) {
            activeVMerge.set(colCursor + c, cell);
          }
        } else {
          for (let c = 0; c < colSpan; c += 1) {
            activeVMerge.delete(colCursor + c);
          }
        }
        colCursor += colSpan;
      }

      if (rowCells.length > 0) {
        rows.push({ cells: rowCells, isHeader });
      }
    }

    return rows.length > 0 ? { type: "table", rows } : null;
  };

  const parseContainerBlocks = async (
    container: XmlElement,
    activeRels: Map<string, RelTarget>,
    baseDir: string,
    inTableCell = false,
  ): Promise<RichDocBlock[]> => {
    const out: RichDocBlock[] = [];
    let currentList: { ordered: boolean; items: RichListItem[] } | null = null;

    const flushList = () => {
      if (currentList && currentList.items.length > 0) {
        out.push({ type: "list", ordered: currentList.ordered, items: currentList.items });
      }
      currentList = null;
    };

    for (const child of xmlElements(container)) {
      if (child.local === "p") {
        const res = await parseParagraph(child, activeRels, baseDir, inTableCell);
        if (res.listInfo) {
          if (!currentList || currentList.ordered !== res.listInfo.ordered) {
            flushList();
            currentList = { ordered: res.listInfo.ordered, items: [] };
          }
          currentList.items.push({
            level: res.listInfo.ilvl,
            marker: res.listInfo.marker,
            inlines: res.listInfo.inlines,
          });
          if (res.blocks.length > 0) {
            flushList();
            out.push(...res.blocks);
          }
        } else {
          flushList();
          out.push(...res.blocks);
        }
      } else if (child.local === "tbl") {
        flushList();
        const tbl = await parseTable(child, activeRels, baseDir);
        if (tbl) out.push(tbl);
      } else if (child.local === "sdt") {
        const sdtContent = xmlChild(child, "sdtContent");
        if (sdtContent) {
          flushList();
          out.push(...(await parseContainerBlocks(sdtContent, activeRels, baseDir)));
        }
      }
    }
    flushList();
    return out;
  };

  const parsedDoc = parseXml(docXml);
  const bodyEl = xmlFindAll(parsedDoc, "body")[0] ?? parsedDoc;
  const blocks = await parseContainerBlocks(bodyEl, rels, docDir);

  // Parse footnotes & endnotes referenced in the document
  const footnotes: RichFootnote[] = [];
  const collectNotes = async (xml: string | null, tagName: "footnote" | "endnote", prefix: "f" | "e") => {
    if (!xml) return;
    const notesDoc = parseXml(xml);
    const notesRelsPath = docDir ? `${docDir}/_rels/${tagName}s.xml.rels` : `_rels/${tagName}s.xml.rels`;
    const notesRels = parseRelsXml(await zip.readText(notesRelsPath));
    for (const noteEl of xmlFindAll(notesDoc, tagName)) {
      const id = xmlAttr(noteEl, "id");
      const type = xmlAttr(noteEl, "type");
      if (!id || id === "0" || id === "-1" || type === "separator" || type === "continuationSeparator") continue;
      const key = `${prefix}:${id}`;
      const label = footnoteRefLabels.get(key);
      if (!label) continue;
      const noteBlocks = await parseContainerBlocks(noteEl, notesRels.size ? notesRels : rels, docDir);
      if (noteBlocks.length > 0) {
        footnotes.push({ id: key, label, blocks: noteBlocks });
      }
    }
  };
  await collectNotes(footnotesXml, "footnote", "f");
  await collectNotes(endnotesXml, "endnote", "e");
  footnotes.sort((a, b) => Number(a.label) - Number(b.label));

  return {
    format: "docx",
    title,
    author,
    blocks,
    footnotes,
    media,
    hasRevisions,
    warnings,
  };
}

/* --------------------------------------------------------------------------
   ODT Parser (OpenDocument Text)
   -------------------------------------------------------------------------- */

interface OdfStyleProps {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  align?: RichAlign;
  color?: string;
}

function parseOdfAutoStyles(doc: XmlElement): Map<string, OdfStyleProps> {
  const map = new Map<string, OdfStyleProps>();
  for (const styleEl of xmlFindAll(doc, "style")) {
    const name = xmlAttr(styleEl, "name");
    if (!name) continue;
    const props: OdfStyleProps = {};
    const textProps = xmlChild(styleEl, "text-properties");
    if (textProps) {
      if (xmlAttr(textProps, "font-weight") === "bold") props.bold = true;
      if (xmlAttr(textProps, "font-style") === "italic") props.italic = true;
      const ul = xmlAttr(textProps, "text-underline-style");
      if (ul && ul !== "none") props.underline = true;
      const lt = xmlAttr(textProps, "text-line-through-style");
      if (lt && lt !== "none") props.strike = true;
      const color = normalizeHexColor(xmlAttr(textProps, "color"));
      if (color) props.color = color;
    }
    const paraProps = xmlChild(styleEl, "paragraph-properties");
    if (paraProps) {
      const ta = xmlAttr(paraProps, "text-align");
      if (ta === "center" || ta === "right" || ta === "left" || ta === "justify") props.align = ta;
      else if (ta === "end") props.align = "right";
      else if (ta === "start") props.align = "left";
    }
    map.set(name, props);
  }
  return map;
}

export async function parseOdtBytes(bytes: Uint8Array): Promise<ParsedRichDocument> {
  const zip = openZipLookup(bytes);
  const contentXml = await zip.readText("content.xml");
  if (!contentXml) {
    throw new Error(tr(
      "无法解析该 ODT 文档（缺少 content.xml）。",
      "Unable to parse this ODT document (missing content.xml).",
    ));
  }
  const contentDoc = parseXml(contentXml);
  const styles = parseOdfAutoStyles(contentDoc);
  const media = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  let mediaTotalBytes = 0;

  const extractInlines = async (el: XmlElement, inherited: Partial<RichTextRun>, href?: string): Promise<RichInlineNode[]> => {
    const out: RichInlineNode[] = [];
    for (const node of el.children) {
      if (node.type === "text") {
        if (node.text) out.push({ type: "run", run: { ...inherited, ...(href ? { href } : {}), text: node.text } });
        continue;
      }
      if (node.local === "s") {
        const count = Math.min(20, Math.max(1, Number.parseInt(xmlAttr(node, "c") ?? "1", 10) || 1));
        out.push({ type: "run", run: { ...inherited, text: " ".repeat(count) } });
      } else if (node.local === "tab") {
        out.push({ type: "tab" });
      } else if (node.local === "line-break") {
        out.push({ type: "break" });
      } else if (node.local === "a") {
        const link = sanitizeHref(xmlAttr(node, "href"));
        out.push(...(await extractInlines(node, inherited, link ?? href)));
      } else if (node.local === "span") {
        const st = styles.get(xmlAttr(node, "style-name") ?? "");
        out.push(...(await extractInlines(node, { ...inherited, ...st }, href)));
      } else if (node.local === "frame") {
        const imgEl = xmlChild(node, "image");
        const imgHref = xmlAttr(imgEl, "href");
        if (imgHref && RENDERABLE_IMAGE_EXT_RE.test(imgHref)) {
          const norm = normalizeArchivePath(imgHref);
          if (!media.has(norm) && mediaTotalBytes < MAX_MEDIA_TOTAL_BYTES) {
            const imgBytes = await zip.readBytes(norm, MAX_SINGLE_MEDIA_BYTES);
            if (imgBytes) {
              mediaTotalBytes += imgBytes.byteLength;
              media.set(norm, { bytes: imgBytes, mimeType: inferPreviewMimeType({ name: norm, mimeType: "" }) });
            }
          }
          const stored = media.get(norm);
          if (stored) {
            out.push({ type: "image", image: { mediaPath: norm, mimeType: stored.mimeType } });
          }
        }
      } else {
        out.push(...(await extractInlines(node, inherited, href)));
      }
    }
    return mergeAdjacentRuns(out);
  };

  const parseOdfBlocks = async (container: XmlElement, listDepth = 0): Promise<RichDocBlock[]> => {
    const out: RichDocBlock[] = [];
    for (const child of xmlElements(container)) {
      if (child.local === "h") {
        const lvl = Math.min(6, Math.max(1, Number.parseInt(xmlAttr(child, "outline-level") ?? "1", 10) || 1)) as 1 | 2 | 3 | 4 | 5 | 6;
        const st = styles.get(xmlAttr(child, "style-name") ?? "");
        const inlines = await extractInlines(child, st ?? {});
        if (hasVisibleInlineContent(inlines)) {
          out.push({ type: "heading", level: lvl, align: st?.align, inlines });
        }
      } else if (child.local === "p") {
        const st = styles.get(xmlAttr(child, "style-name") ?? "");
        const inlines = await extractInlines(child, st ?? {});
        if (hasVisibleInlineContent(inlines)) {
          out.push({ type: "paragraph", align: st?.align, inlines });
        }
      } else if (child.local === "list") {
        const items: RichListItem[] = [];
        for (const li of xmlChildren(child, "list-item")) {
          const firstP = xmlChild(li, "p");
          const inlines = firstP ? await extractInlines(firstP, {}) : [];
          const nested = await parseOdfBlocks(li, listDepth + 1);
          // Avoid duplicating firstP
          const extraChildren = nested.slice(firstP && hasVisibleInlineContent(inlines) ? 1 : 0);
          if (hasVisibleInlineContent(inlines) || extraChildren.length > 0) {
            items.push({
              level: Math.min(5, listDepth),
              inlines,
              ...(extraChildren.length > 0 ? { children: extraChildren } : {}),
            });
          }
        }
        if (items.length > 0) {
          out.push({ type: "list", ordered: false, items });
        }
      } else if (child.local === "table") {
        const rows: RichTableRow[] = [];
        const collectRows = async (parent: XmlElement, isHeader: boolean) => {
          for (const tr of xmlChildren(parent, "table-row")) {
            const cells: RichTableCell[] = [];
            for (const tc of xmlChildren(tr, "table-cell")) {
              const colSpan = Number.parseInt(xmlAttr(tc, "number-columns-spanned") ?? "1", 10) || 1;
              const rowSpan = Number.parseInt(xmlAttr(tc, "number-rows-spanned") ?? "1", 10) || 1;
              const blocks = await parseOdfBlocks(tc, 0);
              cells.push({
                blocks,
                ...(colSpan > 1 ? { colSpan } : {}),
                ...(rowSpan > 1 ? { rowSpan } : {}),
                ...(isHeader ? { header: true } : {}),
              });
            }
            if (cells.length > 0) rows.push({ cells, isHeader });
          }
        };
        const headerRows = xmlChild(child, "table-header-rows");
        if (headerRows) await collectRows(headerRows, true);
        await collectRows(child, false);
        if (rows.length > 0) out.push({ type: "table", rows });
      }
    }
    return out;
  };

  const officeText = xmlFindAll(contentDoc, "text")[0] ?? contentDoc;
  const blocks = await parseOdfBlocks(officeText);

  let title: string | undefined;
  let author: string | undefined;
  const metaXml = await zip.readText("meta.xml");
  if (metaXml) {
    const metaDoc = parseXml(metaXml);
    const t = xmlText(xmlFindAll(metaDoc, "title")[0]).trim();
    const c = xmlText(xmlFindAll(metaDoc, "creator")[0]).trim();
    if (t) title = t;
    if (c) author = c;
  }

  return {
    format: "odt",
    title,
    author,
    blocks,
    footnotes: [],
    media,
    hasRevisions: false,
    warnings: [],
  };
}

/* --------------------------------------------------------------------------
   RTF Parser (Rich Text Format with CJK Codepage + Unicode Support)
   -------------------------------------------------------------------------- */

const RTF_SKIP_DESTINATIONS = new Set([
  "fonttbl", "colortbl", "stylesheet", "info", "pict", "object",
  "header", "headerl", "headerr", "headerf", "footer", "footerl", "footerr", "footerf",
  "listtable", "listoverridetable", "revtbl", "rsidtbl", "generator",
  "themedata", "colorschememapping", "datastore", "latentstyles", "xmlnstbl",
  "fldinst", "datafield", "mmathPr", "pgdsctbl", "expandedcolortbl",
]);

const CODEPAGE_MAP: Record<number, string> = {
  65001: "utf-8",
  936: "gbk",
  54936: "gb18030",
  950: "big5",
  932: "shift_jis",
  949: "euc-kr",
  1252: "windows-1252",
  1251: "windows-1251",
  1250: "windows-1250",
  1253: "windows-1253",
  1254: "windows-1254",
  1255: "windows-1255",
  1256: "windows-1256",
  10000: "macintosh",
};

interface RtfState {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  superscript: boolean;
  subscript: boolean;
  fontSizeHalfPt: number;
  align?: RichAlign;
  uc: number;
  skip: boolean;
  inTable: boolean;
}

export function parseRtfBytes(bytes: Uint8Array): ParsedRichDocument {
  // RTF control syntax is ASCII; decode as latin1 so byte offsets stay 1:1
  let raw = "";
  for (let i = 0; i < bytes.length; i += 1) {
    raw += String.fromCharCode(bytes[i]!);
  }

  let codepage = "windows-1252";
  const cpMatch = raw.slice(0, 2048).match(/\\ansicpg(\d+)/);
  if (cpMatch?.[1]) {
    const mapped = CODEPAGE_MAP[Number.parseInt(cpMatch[1], 10)];
    if (mapped) codepage = mapped;
  } else if (/\\mac\b/.test(raw.slice(0, 512))) {
    codepage = "macintosh";
  }

  let hexDecoder: TextDecoder;
  try {
    hexDecoder = new TextDecoder(codepage, { fatal: false });
  } catch {
    hexDecoder = new TextDecoder("utf-8", { fatal: false });
  }

  const stack: RtfState[] = [{
    bold: false,
    italic: false,
    underline: false,
    strike: false,
    superscript: false,
    subscript: false,
    fontSizeHalfPt: 24,
    uc: 1,
    skip: false,
    inTable: false,
  }];

  const blocks: RichDocBlock[] = [];
  let currentInlines: RichInlineNode[] = [];
  let currentAlign: RichAlign | undefined;
  let maxFontSizeInPara = 0;
  let allBoldInPara = true;
  let hasTextInPara = false;

  let pendingTableRows: RichTableRow[] = [];
  let currentTableCells: RichTableCell[] = [];
  let currentCellBlocks: RichDocBlock[] = [];

  const hexBuf: number[] = [];
  const rawHighBuf: number[] = [];
  const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

  const cur = (): RtfState => stack[stack.length - 1]!;

  const pushText = (text: string) => {
    if (!text) return;
    const st = cur();
    if (st.skip) return;
    if (text.trim().length > 0) {
      hasTextInPara = true;
      if (!st.bold) allBoldInPara = false;
      if (st.fontSizeHalfPt > maxFontSizeInPara) maxFontSizeInPara = st.fontSizeHalfPt;
    }
    currentInlines.push({
      type: "run",
      run: {
        text,
        ...(st.bold ? { bold: true } : {}),
        ...(st.italic ? { italic: true } : {}),
        ...(st.underline ? { underline: true } : {}),
        ...(st.strike ? { strike: true } : {}),
        ...(st.superscript ? { superscript: true } : {}),
        ...(st.subscript ? { subscript: true } : {}),
      },
    });
  };

  const flushRawHigh = () => {
    if (rawHighBuf.length === 0) return;
    const chunk = new Uint8Array(rawHighBuf);
    rawHighBuf.length = 0;
    try {
      pushText(strictUtf8.decode(chunk));
    } catch {
      pushText(hexDecoder.decode(chunk));
    }
  };

  const flushHex = () => {
    flushRawHigh();
    if (hexBuf.length === 0) return;
    const decoded = hexDecoder.decode(new Uint8Array(hexBuf));
    hexBuf.length = 0;
    pushText(decoded);
  };

  const flushPendingTable = () => {
    if (pendingTableRows.length > 0) {
      blocks.push({ type: "table", rows: pendingTableRows });
      pendingTableRows = [];
    }
  };

  const buildCurrentParagraphBlock = (): RichDocBlock | null => {
    const merged = mergeAdjacentRuns(currentInlines);
    currentInlines = [];
    const align = currentAlign;
    const maxFs = maxFontSizeInPara;
    const allBold = allBoldInPara;
    const hadText = hasTextInPara;
    maxFontSizeInPara = 0;
    allBoldInPara = true;
    hasTextInPara = false;

    if (!hasVisibleInlineContent(merged)) return null;
    if (!cur().inTable && hadText && maxFs >= 36) {
      return { type: "heading", level: 1, align, inlines: merged };
    }
    if (!cur().inTable && hadText && (maxFs >= 30 || (maxFs >= 28 && allBold))) {
      return { type: "heading", level: 2, align, inlines: merged };
    }
    return { type: "paragraph", align, inlines: merged };
  };

  const flushParagraph = () => {
    flushHex();
    const blk = buildCurrentParagraphBlock();
    if (cur().inTable) {
      if (blk) currentCellBlocks.push(blk);
    } else {
      flushPendingTable();
      if (blk) blocks.push(blk);
    }
  };

  const len = raw.length;
  let i = 0;
  let skipCharsAfterUnicode = 0;

  while (i < len) {
    const ch = raw[i]!;

    if (ch === "{") {
      flushHex();
      stack.push({ ...cur() });
      i += 1;
      continue;
    }
    if (ch === "}") {
      flushHex();
      if (stack.length > 1) stack.pop();
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }

    if (ch === "\\") {
      i += 1;
      if (i >= len) break;
      const next = raw[i]!;

      // Hex escape \'xx
      if (next === "'") {
        const hex = raw.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          flushRawHigh();
          i += 3;
          if (skipCharsAfterUnicode > 0) {
            skipCharsAfterUnicode -= 1;
          } else if (!cur().skip) {
            hexBuf.push(Number.parseInt(hex, 16));
          }
          continue;
        }
      }

      flushHex();

      // Ignorable destination marker \*
      if (next === "*") {
        cur().skip = true;
        i += 1;
        continue;
      }
      // Escaped literal characters
      if (next === "\\" || next === "{" || next === "}") {
        if (skipCharsAfterUnicode > 0) skipCharsAfterUnicode -= 1;
        else pushText(next);
        i += 1;
        continue;
      }
      if (next === "~") {
        pushText("\u00a0");
        i += 1;
        continue;
      }
      if (next === "_") {
        pushText("\u2011");
        i += 1;
        continue;
      }
      if (next === "-") {
        i += 1;
        continue;
      }
      if (next === "\r" || next === "\n") {
        flushParagraph();
        i += 1;
        continue;
      }

      // Control word \[a-zA-Z]+(-?[0-9]+)?[ ]?
      if (/[a-zA-Z]/.test(next)) {
        const wordStart = i;
        while (i < len && /[a-zA-Z]/.test(raw[i]!)) i += 1;
        const word = raw.slice(wordStart, i);
        let param: number | undefined;
        const paramStart = i;
        if (raw[i] === "-") i += 1;
        while (i < len && /[0-9]/.test(raw[i]!)) i += 1;
        if (i > paramStart && !(i === paramStart + 1 && raw[paramStart] === "-")) {
          param = Number.parseInt(raw.slice(paramStart, i), 10);
        }
        // Optional single space delimiter after control word
        if (raw[i] === " ") i += 1;

        if (RTF_SKIP_DESTINATIONS.has(word)) {
          cur().skip = true;
          continue;
        }
        if (cur().skip) continue;

        if (word === "u" && param !== undefined) {
          const codePoint = param < 0 ? param + 65536 : param;
          pushText(String.fromCharCode(codePoint));
          skipCharsAfterUnicode = cur().uc;
        } else if (word === "uc" && param !== undefined) {
          cur().uc = Math.max(0, param);
        } else if (word === "b") {
          cur().bold = param !== 0;
        } else if (word === "i") {
          cur().italic = param !== 0;
        } else if (word === "ul" || word === "uld" || word === "uldb" || word === "ulw") {
          cur().underline = param !== 0;
        } else if (word === "ulnone") {
          cur().underline = false;
        } else if (word === "strike" || word === "striked") {
          cur().strike = param !== 0;
        } else if (word === "super") {
          cur().superscript = true;
          cur().subscript = false;
        } else if (word === "sub") {
          cur().subscript = true;
          cur().superscript = false;
        } else if (word === "nosupersub") {
          cur().superscript = false;
          cur().subscript = false;
        } else if (word === "fs" && param !== undefined && param > 0) {
          cur().fontSizeHalfPt = param;
        } else if (word === "plain") {
          cur().bold = false;
          cur().italic = false;
          cur().underline = false;
          cur().strike = false;
          cur().superscript = false;
          cur().subscript = false;
          cur().fontSizeHalfPt = 24;
        } else if (word === "pard") {
          cur().inTable = false;
          currentAlign = undefined;
        } else if (word === "qc") {
          currentAlign = "center";
        } else if (word === "qr") {
          currentAlign = "right";
        } else if (word === "ql") {
          currentAlign = "left";
        } else if (word === "qj") {
          currentAlign = "justify";
        } else if (word === "intbl") {
          cur().inTable = true;
        } else if (word === "cell") {
          const blk = buildCurrentParagraphBlock();
          if (blk) currentCellBlocks.push(blk);
          currentTableCells.push({ blocks: currentCellBlocks });
          currentCellBlocks = [];
        } else if (word === "row") {
          if (currentTableCells.length > 0) {
            pendingTableRows.push({ cells: currentTableCells });
            currentTableCells = [];
          }
          currentCellBlocks = [];
        } else if (word === "par") {
          flushParagraph();
        } else if (word === "line") {
          currentInlines.push({ type: "break" });
        } else if (word === "tab") {
          currentInlines.push({ type: "tab" });
        } else if (word === "page") {
          flushParagraph();
          blocks.push({ type: "divider", pageBreak: true });
        } else if (word === "emdash") {
          pushText("—");
        } else if (word === "endash") {
          pushText("–");
        } else if (word === "lquote") {
          pushText("‘");
        } else if (word === "rquote") {
          pushText("’");
        } else if (word === "ldblquote") {
          pushText("“");
        } else if (word === "rdblquote") {
          pushText("”");
        } else if (word === "bullet") {
          pushText("•");
        }
        continue;
      }

      i += 1;
      continue;
    }

    const code = raw.charCodeAt(i);
    if (code >= 0x80) {
      if (hexBuf.length > 0) {
        const decoded = hexDecoder.decode(new Uint8Array(hexBuf));
        hexBuf.length = 0;
        pushText(decoded);
      }
      if (skipCharsAfterUnicode > 0) {
        skipCharsAfterUnicode -= 1;
      } else if (!cur().skip) {
        rawHighBuf.push(code);
      }
      i += 1;
      continue;
    }

    flushHex();
    if (skipCharsAfterUnicode > 0) {
      skipCharsAfterUnicode -= 1;
    } else {
      pushText(ch);
    }
    i += 1;
  }

  flushParagraph();
  flushPendingTable();

  return {
    format: "rtf",
    blocks,
    footnotes: [],
    media: new Map(),
    hasRevisions: false,
    warnings: [],
  };
}

/* --------------------------------------------------------------------------
   XLSX / ODS Spreadsheet Parsers
   -------------------------------------------------------------------------- */

const MAX_SHEET_PREVIEW_ROWS = 500;
const MAX_SHEET_PREVIEW_COLS = 100;

export function columnIndexToLabel(colIndex: number): string {
  let n = colIndex + 1;
  let out = "";
  while (n > 0) {
    n -= 1;
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26);
  }
  return out;
}

function parseCellRef(ref: string): { row: number; col: number } | null {
  const match = ref.trim().match(/^([A-Z]+)(\d+)$/i);
  if (!match?.[1] || !match[2]) return null;
  const letters = match[1].toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  const row = Number.parseInt(match[2], 10);
  if (!Number.isFinite(row) || row <= 0) return null;
  return { row: row - 1, col: col - 1 };
}

const BUILTIN_DATE_FMT_IDS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22,
  27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58,
]);
const BUILTIN_PERCENT_FMT_IDS = new Set([9, 10]);

function isCustomDateFormat(code: string): boolean {
  const cleaned = code.replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "").replace(/\\./g, "");
  return /[ymdhis]/i.test(cleaned) && !/[#0?]/.test(cleaned.replace(/s\.0+/gi, ""));
}

function formatExcelSerialDate(serial: number, date1904: boolean): string {
  if (!Number.isFinite(serial)) return String(serial);
  if (serial >= 0 && serial < 1) {
    const totalSec = Math.round(serial * 86400);
    const hh = String(Math.floor(totalSec / 3600) % 24).padStart(2, "0");
    const mm = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
    const ss = String(totalSec % 60).padStart(2, "0");
    return `${hh}:${mm}:${ss}`;
  }
  const epochMs = date1904
    ? Date.UTC(1904, 0, 1)
    : Date.UTC(1899, 11, 30); // Handles Excel's 1900 leap-year bug for serial >= 60
  const adjustedSerial = !date1904 && serial < 60 ? serial + 1 : serial;
  const wholeDays = Math.floor(adjustedSerial);
  const frac = adjustedSerial - wholeDays;
  const date = new Date(epochMs + wholeDays * 86400_000 + Math.round(frac * 86400_000));
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  if (frac > 1e-6) {
    const hh = String(date.getUTCHours()).padStart(2, "0");
    const mm = String(date.getUTCMinutes()).padStart(2, "0");
    return `${y}-${m}-${d} ${hh}:${mm}`;
  }
  return `${y}-${m}-${d}`;
}

function formatExcelNumber(raw: string, numFmtId: number | undefined, customFmts: Map<number, string>, date1904: boolean): { value: string; rawType: "number" | "date" } {
  const num = Number(raw);
  if (!Number.isFinite(num)) return { value: raw, rawType: "number" };
  const custom = numFmtId !== undefined ? customFmts.get(numFmtId) : undefined;
  if ((numFmtId !== undefined && BUILTIN_DATE_FMT_IDS.has(numFmtId)) || (custom && isCustomDateFormat(custom))) {
    return { value: formatExcelSerialDate(num, date1904), rawType: "date" };
  }
  if ((numFmtId !== undefined && BUILTIN_PERCENT_FMT_IDS.has(numFmtId)) || (custom && custom.includes("%"))) {
    const pct = Number((num * 100).toPrecision(10));
    return { value: `${pct}%`, rawType: "number" };
  }
  const cleaned = Number.isInteger(num) ? String(num) : String(Number(num.toPrecision(12)));
  return { value: cleaned, rawType: "number" };
}

export async function parseXlsxBytes(bytes: Uint8Array): Promise<ParsedSpreadsheet> {
  const zip = openZipLookup(bytes);
  const workbookXml = await zip.readText("xl/workbook.xml");
  if (!workbookXml) {
    throw new Error(tr(
      "无法解析该 Excel 工作簿（缺少 xl/workbook.xml，文件可能已加密或损坏）。",
      "Unable to parse this Excel workbook (missing xl/workbook.xml; file may be encrypted or corrupted).",
    ));
  }

  const [relsXml, sharedStringsXml, stylesXml] = await Promise.all([
    zip.readText("xl/_rels/workbook.xml.rels"),
    zip.readText("xl/sharedStrings.xml"),
    zip.readText("xl/styles.xml"),
  ]);

  const workbookDoc = parseXml(workbookXml);
  const rels = parseRelsXml(relsXml);
  const wbPr = xmlFindAll(workbookDoc, "workbookPr")[0];
  const date1904 = xmlAttr(wbPr, "date1904") === "1" || xmlAttr(wbPr, "date1904") === "true";

  // Parse shared strings (ignoring ruby phonetic <rPh> elements)
  const sharedStrings: string[] = [];
  if (sharedStringsXml) {
    const ssDoc = parseXml(sharedStringsXml);
    const skipPh = new Set(["rPh"]);
    for (const si of xmlFindAll(ssDoc, "si")) {
      const text = xmlFindAll(si, "t", skipPh).map((t) => xmlText(t)).join("");
      sharedStrings.push(text);
    }
  }

  // Parse styles for date & percent number formatting
  const customFmts = new Map<number, string>();
  const cellXfNumFmtIds: number[] = [];
  if (stylesXml) {
    const stDoc = parseXml(stylesXml);
    for (const nf of xmlFindAll(stDoc, "numFmt")) {
      const id = Number.parseInt(xmlAttr(nf, "numFmtId") ?? "", 10);
      const code = xmlAttr(nf, "formatCode");
      if (Number.isFinite(id) && code) customFmts.set(id, code);
    }
    const cellXfs = xmlFindAll(stDoc, "cellXfs")[0];
    if (cellXfs) {
      for (const xf of xmlChildren(cellXfs, "xf")) {
        const id = Number.parseInt(xmlAttr(xf, "numFmtId") ?? "0", 10);
        cellXfNumFmtIds.push(Number.isFinite(id) ? id : 0);
      }
    }
  }

  const sheetEls = xmlFindAll(workbookDoc, "sheet");
  const sheets: SpreadsheetSheet[] = [];

  for (const sheetEl of sheetEls) {
    const name = xmlAttr(sheetEl, "name") ?? `Sheet ${sheets.length + 1}`;
    const rid = xmlAttr(sheetEl, "r:id") ?? xmlAttr(sheetEl, "id");
    const rel = rid ? rels.get(rid) : undefined;
    const sheetPath = rel ? resolveZipTarget(zip, "xl", rel.target) : `xl/worksheets/sheet${sheets.length + 1}.xml`;
    const sheetXml = await zip.readText(sheetPath);
    if (!sheetXml) continue;

    const sheetDoc = parseXml(sheetXml);
    const sheetData = xmlFindAll(sheetDoc, "sheetData")[0];

    const sparseRows = new Map<number, Map<number, SpreadsheetCell>>();
    let maxRowIdx = -1;
    let maxColIdx = -1;
    let truncatedRows = false;
    let truncatedCols = false;

    if (sheetData) {
      let autoRowIdx = 0;
      for (const rowEl of xmlChildren(sheetData, "row")) {
        const rAttr = Number.parseInt(xmlAttr(rowEl, "r") ?? "", 10);
        const rowIdx = Number.isFinite(rAttr) && rAttr > 0 ? rAttr - 1 : autoRowIdx;
        autoRowIdx = rowIdx + 1;
        if (rowIdx > maxRowIdx) maxRowIdx = rowIdx;
        if (rowIdx >= MAX_SHEET_PREVIEW_ROWS) {
          truncatedRows = true;
          continue;
        }

        let autoColIdx = 0;
        for (const cEl of xmlChildren(rowEl, "c")) {
          const refAttr = xmlAttr(cEl, "r");
          const parsedRef = refAttr ? parseCellRef(refAttr) : null;
          const colIdx = parsedRef ? parsedRef.col : autoColIdx;
          autoColIdx = colIdx + 1;

          const cellType = xmlAttr(cEl, "t") ?? "n";
          const styleIdx = Number.parseInt(xmlAttr(cEl, "s") ?? "", 10);
          const vEl = xmlChild(cEl, "v");
          const isEl = xmlChild(cEl, "is");
          const rawVal = vEl ? xmlText(vEl) : "";

          let cell: SpreadsheetCell = { value: "", rawType: "empty" };
          if (cellType === "s") {
            const idx = Number.parseInt(rawVal, 10);
            cell = { value: sharedStrings[idx] ?? "", rawType: "string" };
          } else if (cellType === "inlineStr") {
            const inlineText = isEl ? xmlFindAll(isEl, "t").map((t) => xmlText(t)).join("") : "";
            cell = { value: inlineText, rawType: "string" };
          } else if (cellType === "str") {
            cell = { value: rawVal, rawType: "string" };
          } else if (cellType === "b") {
            cell = { value: rawVal === "1" || rawVal.toLowerCase() === "true" ? "TRUE" : "FALSE", rawType: "boolean" };
          } else if (cellType === "e") {
            cell = { value: rawVal || "#ERROR", rawType: "error" };
          } else if (cellType === "d") {
            cell = { value: rawVal, rawType: "date" };
          } else if (rawVal !== "") {
            const numFmtId = Number.isFinite(styleIdx) ? cellXfNumFmtIds[styleIdx] : undefined;
            const formatted = formatExcelNumber(rawVal, numFmtId, customFmts, date1904);
            cell = { value: formatted.value, rawType: formatted.rawType };
          }

          if (cell.rawType !== "empty" || cell.value !== "") {
            if (colIdx > maxColIdx) maxColIdx = colIdx;
            if (colIdx >= MAX_SHEET_PREVIEW_COLS) {
              truncatedCols = true;
              continue;
            }
            let rowMap = sparseRows.get(rowIdx);
            if (!rowMap) {
              rowMap = new Map();
              sparseRows.set(rowIdx, rowMap);
            }
            rowMap.set(colIdx, cell);
          }
        }
      }
    }

    const totalRows = maxRowIdx + 1;
    const totalCols = maxColIdx + 1;
    const visibleRows = Math.min(totalRows, MAX_SHEET_PREVIEW_ROWS);
    const visibleCols = Math.min(totalCols, MAX_SHEET_PREVIEW_COLS);

    const grid: SpreadsheetCell[][] = [];
    for (let r = 0; r < visibleRows; r += 1) {
      const rowMap = sparseRows.get(r);
      const rowArr: SpreadsheetCell[] = [];
      for (let c = 0; c < visibleCols; c += 1) {
        rowArr.push(rowMap?.get(c) ?? { value: "", rawType: "empty" });
      }
      grid.push(rowArr);
    }

    // Apply merged cells within visible bounds
    for (const mc of xmlFindAll(sheetDoc, "mergeCell")) {
      const ref = xmlAttr(mc, "ref");
      if (!ref || !ref.includes(":")) continue;
      const [startRef, endRef] = ref.split(":");
      const start = startRef ? parseCellRef(startRef) : null;
      const end = endRef ? parseCellRef(endRef) : null;
      if (!start || !end) continue;
      if (start.row >= visibleRows || start.col >= visibleCols) continue;
      const rEnd = Math.min(end.row, visibleRows - 1);
      const cEnd = Math.min(end.col, visibleCols - 1);
      const master = grid[start.row]?.[start.col];
      if (!master) continue;
      const rSpan = rEnd - start.row + 1;
      const cSpan = cEnd - start.col + 1;
      if (rSpan > 1) master.rowSpan = rSpan;
      if (cSpan > 1) master.colSpan = cSpan;
      for (let r = start.row; r <= rEnd; r += 1) {
        for (let c = start.col; c <= cEnd; c += 1) {
          if (r === start.row && c === start.col) continue;
          const covered = grid[r]?.[c];
          if (covered) covered.hidden = true;
        }
      }
    }

    sheets.push({
      name,
      rows: grid,
      totalRows,
      totalCols,
      truncatedRows,
      truncatedCols,
    });
  }

  return { format: "xlsx", sheets };
}

export async function parseOdsBytes(bytes: Uint8Array): Promise<ParsedSpreadsheet> {
  const zip = openZipLookup(bytes);
  const contentXml = await zip.readText("content.xml");
  if (!contentXml) {
    throw new Error(tr(
      "无法解析该 ODS 表格（缺少 content.xml）。",
      "Unable to parse this ODS spreadsheet (missing content.xml).",
    ));
  }
  const doc = parseXml(contentXml);
  const sheets: SpreadsheetSheet[] = [];

  for (const tableEl of xmlFindAll(doc, "table")) {
    const name = xmlAttr(tableEl, "name") ?? `Sheet ${sheets.length + 1}`;
    const rawRows: SpreadsheetCell[][] = [];
    let maxCols = 0;
    let totalRows = 0;
    let truncatedRows = false;
    let truncatedCols = false;

    for (const tr of xmlChildren(tableEl, "table-row")) {
      const rowRepeat = Math.max(1, Number.parseInt(xmlAttr(tr, "number-rows-repeated") ?? "1", 10) || 1);
      const cells: SpreadsheetCell[] = [];
      let hasAnyValue = false;

      for (const child of xmlElements(tr)) {
        if (child.local !== "table-cell" && child.local !== "covered-table-cell") continue;
        const colRepeat = Math.max(1, Number.parseInt(xmlAttr(child, "number-columns-repeated") ?? "1", 10) || 1);
        const colSpan = Number.parseInt(xmlAttr(child, "number-columns-spanned") ?? "1", 10) || 1;
        const rowSpan = Number.parseInt(xmlAttr(child, "number-rows-spanned") ?? "1", 10) || 1;
        const valueType = xmlAttr(child, "value-type") ?? "";
        const text = xmlChildren(child, "p").map((p) => xmlText(p)).join("\n")
          || xmlAttr(child, "date-value")
          || xmlAttr(child, "value")
          || "";
        const isCovered = child.local === "covered-table-cell";
        const effectiveRepeat = (text === "" && !isCovered && colRepeat > 32) ? 0 : Math.min(colRepeat, MAX_SHEET_PREVIEW_COLS - cells.length + 1);
        if (colRepeat > MAX_SHEET_PREVIEW_COLS && text !== "") truncatedCols = true;

        for (let r = 0; r < effectiveRepeat; r += 1) {
          if (cells.length >= MAX_SHEET_PREVIEW_COLS) {
            if (text !== "") truncatedCols = true;
            break;
          }
          if (text !== "") hasAnyValue = true;
          const rawType: SpreadsheetCell["rawType"] = !text
            ? "empty"
            : valueType === "float" || valueType === "percentage" || valueType === "currency"
              ? "number"
              : valueType === "date" || valueType === "time"
                ? "date"
                : valueType === "boolean"
                  ? "boolean"
                  : "string";
          cells.push({
            value: text,
            rawType,
            ...(colSpan > 1 && r === 0 ? { colSpan } : {}),
            ...(rowSpan > 1 && r === 0 ? { rowSpan } : {}),
            ...(isCovered ? { hidden: true } : {}),
          });
        }
      }

      // Trim trailing empty cells
      while (cells.length > 0 && cells[cells.length - 1]!.rawType === "empty" && !cells[cells.length - 1]!.hidden) {
        cells.pop();
      }
      if (!hasAnyValue && rowRepeat > 20) continue;

      const reps = hasAnyValue ? Math.min(rowRepeat, MAX_SHEET_PREVIEW_ROWS - rawRows.length) : Math.min(rowRepeat, 5);
      totalRows += rowRepeat;
      for (let i = 0; i < reps; i += 1) {
        if (rawRows.length >= MAX_SHEET_PREVIEW_ROWS) {
          truncatedRows = true;
          break;
        }
        rawRows.push(cells.map((c) => ({ ...c })));
        if (cells.length > maxCols) maxCols = cells.length;
      }
      if (rawRows.length >= MAX_SHEET_PREVIEW_ROWS && rowRepeat > reps) {
        truncatedRows = true;
      }
    }

    // Pad all rows to equal column width
    for (const row of rawRows) {
      while (row.length < maxCols) row.push({ value: "", rawType: "empty" });
    }

    sheets.push({
      name,
      rows: rawRows,
      totalRows: Math.max(totalRows, rawRows.length),
      totalCols: maxCols,
      truncatedRows,
      truncatedCols,
    });
  }

  return { format: "ods", sheets };
}

/* --------------------------------------------------------------------------
   PPTX / ODP Presentation Parsers
   -------------------------------------------------------------------------- */

function parseDrawingParagraphs(
  txBody: XmlElement,
  rels: Map<string, RelTarget>,
): { blocks: RichDocBlock[]; plainText: string } {
  const blocks: RichDocBlock[] = [];
  const plainLines: string[] = [];
  let currentList: { ordered: boolean; items: RichListItem[] } | null = null;

  const flushList = () => {
    if (currentList && currentList.items.length > 0) {
      blocks.push({ type: "list", ordered: currentList.ordered, items: currentList.items });
    }
    currentList = null;
  };

  for (const p of xmlChildren(txBody, "p")) {
    const pPr = xmlChild(p, "pPr");
    const lvl = Math.min(5, Math.max(0, Number.parseInt(xmlAttr(pPr, "lvl") ?? "0", 10) || 0));
    const hasBuNone = Boolean(pPr && xmlChild(pPr, "buNone"));
    const hasBuAutoNum = Boolean(pPr && xmlChild(pPr, "buAutoNum"));
    const hasBuChar = Boolean(pPr && xmlChild(pPr, "buChar"));
    const isBullet = !hasBuNone && (hasBuChar || hasBuAutoNum || lvl > 0);
    const algn = xmlAttr(pPr, "algn")?.toLowerCase();
    const align: RichAlign | undefined = algn === "ctr" ? "center" : algn === "r" ? "right" : algn === "just" ? "justify" : undefined;

    const inlines: RichInlineNode[] = [];
    for (const child of xmlElements(p)) {
      if (child.local === "r" || child.local === "fld") {
        const rPr = xmlChild(child, "rPr");
        const tEl = xmlChild(child, "t");
        const text = xmlText(tEl);
        if (!text) continue;
        const b = xmlAttr(rPr, "b") === "1" || xmlAttr(rPr, "b") === "true";
        const i = xmlAttr(rPr, "i") === "1" || xmlAttr(rPr, "i") === "true";
        const uAttr = xmlAttr(rPr, "u");
        const underline = Boolean(uAttr && uAttr !== "none");
        const strikeAttr = xmlAttr(rPr, "strike");
        const strike = Boolean(strikeAttr && strikeAttr !== "noStrike");
        const solidFill = rPr ? xmlChild(rPr, "solidFill") : undefined;
        const srgb = solidFill ? xmlChild(solidFill, "srgbClr") : undefined;
        const color = normalizeHexColor(xmlAttr(srgb, "val"));
        const hlink = rPr ? xmlChild(rPr, "hlinkClick") : undefined;
        const hlinkId = xmlAttr(hlink, "r:id") ?? xmlAttr(hlink, "id");
        const href = hlinkId ? sanitizeHref(rels.get(hlinkId)?.target) : undefined;
        inlines.push({
          type: "run",
          run: {
            text,
            ...(b ? { bold: true } : {}),
            ...(i ? { italic: true } : {}),
            ...(underline ? { underline: true } : {}),
            ...(strike ? { strike: true } : {}),
            ...(color ? { color } : {}),
            ...(href ? { href } : {}),
          },
        });
      } else if (child.local === "br") {
        inlines.push({ type: "break" });
      }
    }

    const merged = mergeAdjacentRuns(inlines);
    if (!hasVisibleInlineContent(merged)) continue;
    const lineText = merged.map((n) => (n.type === "run" ? n.run.text : n.type === "break" ? "\n" : " ")).join("").trim();
    if (lineText) plainLines.push(lineText);

    if (isBullet) {
      if (!currentList || currentList.ordered !== hasBuAutoNum) {
        flushList();
        currentList = { ordered: hasBuAutoNum, items: [] };
      }
      currentList.items.push({ level: lvl, inlines: merged });
    } else {
      flushList();
      blocks.push({ type: "paragraph", align, inlines: merged });
    }
  }
  flushList();

  return { blocks, plainText: plainLines.join("\n") };
}

export async function parsePptxBytes(bytes: Uint8Array): Promise<ParsedPresentation> {
  const zip = openZipLookup(bytes);
  const presXml = await zip.readText("ppt/presentation.xml");
  if (!presXml) {
    throw new Error(tr(
      "无法解析该 PowerPoint 演示文稿（缺少 ppt/presentation.xml）。",
      "Unable to parse this PowerPoint presentation (missing ppt/presentation.xml).",
    ));
  }
  const presDoc = parseXml(presXml);
  const presRels = parseRelsXml(await zip.readText("ppt/_rels/presentation.xml.rels"));

  const sldSz = xmlFindAll(presDoc, "sldSz")[0];
  const cx = Number.parseInt(xmlAttr(sldSz, "cx") ?? "", 10);
  const cy = Number.parseInt(xmlAttr(sldSz, "cy") ?? "", 10);
  const aspectRatio = Number.isFinite(cx) && Number.isFinite(cy) && cx > 0 && cy > 0 ? cx / cy : 16 / 9;

  // Ordered slide paths
  const slidePaths: string[] = [];
  for (const sldId of xmlFindAll(presDoc, "sldId")) {
    const rid = xmlAttr(sldId, "r:id") ?? xmlAttr(sldId, "id");
    const rel = rid ? presRels.get(rid) : undefined;
    if (rel && !rel.external) {
      slidePaths.push(resolveZipTarget(zip, "ppt", rel.target));
    }
  }
  // Fallback: scan ppt/slides/slide*.xml in numeric order if sldIdLst is absent
  if (slidePaths.length === 0) {
    const discovered = zip.entries
      .filter((e) => !e.isDirectory && /^ppt\/slides\/slide\d+\.xml$/i.test(e.name))
      .sort((a, b) => {
        const na = Number.parseInt(a.name.match(/(\d+)\.xml$/i)?.[1] ?? "0", 10);
        const nb = Number.parseInt(b.name.match(/(\d+)\.xml$/i)?.[1] ?? "0", 10);
        return na - nb;
      });
    for (const d of discovered) slidePaths.push(d.name);
  }

  const media = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  let mediaTotalBytes = 0;
  const slides: PresentationSlide[] = [];
  const skipFallback = new Set(["Fallback"]);

  for (let sIdx = 0; sIdx < slidePaths.length; sIdx += 1) {
    const slidePath = slidePaths[sIdx]!;
    const slideXml = await zip.readText(slidePath);
    if (!slideXml) continue;

    const slideDir = slidePath.includes("/") ? slidePath.slice(0, slidePath.lastIndexOf("/")) : "";
    const slideBase = slidePath.includes("/") ? slidePath.slice(slidePath.lastIndexOf("/") + 1) : slidePath;
    const slideRels = parseRelsXml(await zip.readText(`${slideDir}/_rels/${slideBase}.rels`));

    const slideDoc = parseXml(slideXml);
    const spTree = xmlFindAll(slideDoc, "spTree", skipFallback)[0] ?? slideDoc;

    let title: string | undefined;
    let subtitle: string | undefined;
    const blocks: RichDocBlock[] = [];
    const images: RichImageItem[] = [];

    const walkShapeTree = async (container: XmlElement) => {
      for (const el of xmlElements(container)) {
        if (el.local === "AlternateContent") {
          const chosen = xmlChild(el, "Choice") ?? xmlChild(el, "Fallback");
          if (chosen) await walkShapeTree(chosen);
          continue;
        }
        if (el.local === "grpSp") {
          await walkShapeTree(el);
          continue;
        }
        if (el.local === "sp") {
          const ph = xmlFindAll(el, "ph", skipFallback)[0];
          const phType = xmlAttr(ph, "type")?.toLowerCase() ?? "";
          if (phType === "sldnum" || phType === "ftr" || phType === "dt") continue;
          const txBody = xmlChild(el, "txBody");
          if (!txBody) continue;
          const parsed = parseDrawingParagraphs(txBody, slideRels);
          if (!parsed.plainText) continue;
          if ((phType === "title" || phType === "ctrtitle") && !title) {
            title = parsed.plainText.replace(/\n+/g, " ");
          } else if (phType === "subtitle" && !subtitle) {
            subtitle = parsed.plainText.replace(/\n+/g, " ");
          } else {
            blocks.push(...parsed.blocks);
          }
          continue;
        }
        if (el.local === "graphicFrame") {
          for (const tbl of xmlFindAll(el, "tbl", skipFallback)) {
            const rows: RichTableRow[] = [];
            for (const tr of xmlChildren(tbl, "tr")) {
              const cells: RichTableCell[] = [];
              for (const tc of xmlChildren(tr, "tc")) {
                if (xmlAttr(tc, "hMerge") === "1" || xmlAttr(tc, "vMerge") === "1") continue;
                const colSpan = Number.parseInt(xmlAttr(tc, "gridSpan") ?? "1", 10) || 1;
                const rowSpan = Number.parseInt(xmlAttr(tc, "rowSpan") ?? "1", 10) || 1;
                const txBody = xmlChild(tc, "txBody");
                const cellBlocks = txBody ? parseDrawingParagraphs(txBody, slideRels).blocks : [];
                cells.push({
                  blocks: cellBlocks,
                  ...(colSpan > 1 ? { colSpan } : {}),
                  ...(rowSpan > 1 ? { rowSpan } : {}),
                  ...(rows.length === 0 ? { header: true } : {}),
                });
              }
              if (cells.length > 0) rows.push({ cells, isHeader: rows.length === 0 });
            }
            if (rows.length > 0) blocks.push({ type: "table", rows });
          }
          continue;
        }
        if (el.local === "pic") {
          const blip = xmlFindAll(el, "svgBlip", skipFallback)[0] ?? xmlFindAll(el, "blip", skipFallback)[0];
          const rid = xmlAttr(blip, "r:embed") ?? xmlAttr(blip, "embed");
          if (!rid) continue;
          const rel = slideRels.get(rid);
          if (!rel || rel.external) continue;
          const resolved = resolveZipTarget(zip, slideDir, rel.target);
          if (!RENDERABLE_IMAGE_EXT_RE.test(resolved)) continue;
          if (!media.has(resolved) && mediaTotalBytes < MAX_MEDIA_TOTAL_BYTES) {
            try {
              const imgBytes = await zip.readBytes(resolved, MAX_SINGLE_MEDIA_BYTES);
              if (imgBytes && imgBytes.byteLength > 0) {
                mediaTotalBytes += imgBytes.byteLength;
                media.set(resolved, {
                  bytes: imgBytes,
                  mimeType: inferPreviewMimeType({ name: resolved, mimeType: "" }),
                });
              }
            } catch {
              // Skip unreadable image
            }
          }
          const stored = media.get(resolved);
          if (stored) {
            const cNvPr = xmlFindAll(el, "cNvPr", skipFallback)[0];
            images.push({
              mediaPath: resolved,
              mimeType: stored.mimeType,
              alt: xmlAttr(cNvPr, "descr") || xmlAttr(cNvPr, "name") || undefined,
            });
          }
        }
      }
    };

    await walkShapeTree(spTree);

    // Speaker notes
    let notes: string | undefined;
    for (const rel of slideRels.values()) {
      if (!rel.external && rel.type.endsWith("/notesSlide")) {
        const notesPath = resolveZipTarget(zip, slideDir, rel.target);
        const notesXml = await zip.readText(notesPath);
        if (notesXml) {
          const notesDoc = parseXml(notesXml);
          const noteChunks: string[] = [];
          for (const sp of xmlFindAll(notesDoc, "sp", skipFallback)) {
            const ph = xmlFindAll(sp, "ph", skipFallback)[0];
            const phType = xmlAttr(ph, "type")?.toLowerCase() ?? "";
            if (phType === "sldnum" || phType === "sldimg") continue;
            const txBody = xmlChild(sp, "txBody");
            if (!txBody) continue;
            const text = parseDrawingParagraphs(txBody, slideRels).plainText.trim();
            if (text) noteChunks.push(text);
          }
          const joined = noteChunks.join("\n").trim();
          if (joined) notes = joined;
        }
        break;
      }
    }

    slides.push({
      index: sIdx + 1,
      title,
      subtitle,
      blocks,
      images,
      notes,
    });
  }

  return { format: "pptx", aspectRatio, slides, media };
}

export async function parseOdpBytes(bytes: Uint8Array): Promise<ParsedPresentation> {
  const zip = openZipLookup(bytes);
  const contentXml = await zip.readText("content.xml");
  if (!contentXml) {
    throw new Error(tr(
      "无法解析该 ODP 演示文稿（缺少 content.xml）。",
      "Unable to parse this ODP presentation (missing content.xml).",
    ));
  }
  const doc = parseXml(contentXml);
  const media = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  let mediaTotalBytes = 0;
  const slides: PresentationSlide[] = [];

  for (const page of xmlFindAll(doc, "page")) {
    let title: string | undefined;
    let subtitle: string | undefined;
    const blocks: RichDocBlock[] = [];
    const images: RichImageItem[] = [];
    let notes: string | undefined;

    for (const frame of xmlChildren(page, "frame")) {
      const cls = xmlAttr(frame, "class")?.toLowerCase() ?? "";
      const imgEl = xmlChild(frame, "image");
      const imgHref = xmlAttr(imgEl, "href");
      if (imgHref && RENDERABLE_IMAGE_EXT_RE.test(imgHref)) {
        const norm = normalizeArchivePath(imgHref);
        if (!media.has(norm) && mediaTotalBytes < MAX_MEDIA_TOTAL_BYTES) {
          const imgBytes = await zip.readBytes(norm, MAX_SINGLE_MEDIA_BYTES);
          if (imgBytes) {
            mediaTotalBytes += imgBytes.byteLength;
            media.set(norm, { bytes: imgBytes, mimeType: inferPreviewMimeType({ name: norm, mimeType: "" }) });
          }
        }
        const stored = media.get(norm);
        if (stored) images.push({ mediaPath: norm, mimeType: stored.mimeType });
        continue;
      }

      const tb = xmlChild(frame, "text-box");
      if (!tb) continue;
      const texts = xmlFindAll(tb, "p").map((p) => xmlText(p).trim()).filter(Boolean);
      if (texts.length === 0) continue;
      if (cls === "title" && !title) {
        title = texts.join(" ");
      } else if (cls === "subtitle" && !subtitle) {
        subtitle = texts.join(" ");
      } else {
        for (const t of texts) {
          blocks.push({ type: "paragraph", inlines: [{ type: "run", run: { text: t } }] });
        }
      }
    }

    const notesEl = xmlChild(page, "notes");
    if (notesEl) {
      const noteTexts = xmlFindAll(notesEl, "p").map((p) => xmlText(p).trim()).filter(Boolean);
      if (noteTexts.length > 0) notes = noteTexts.join("\n");
    }

    slides.push({
      index: slides.length + 1,
      title,
      subtitle,
      blocks,
      images,
      notes,
    });
  }

  return { format: "odp", aspectRatio: 16 / 9, slides, media };
}

/* --------------------------------------------------------------------------
   Apple iWork (.pages, .numbers, .key) Embedded Preview Extractor
   -------------------------------------------------------------------------- */

export async function parseIworkBytes(bytes: Uint8Array): Promise<ParsedIworkPreview> {
  const zip = openZipLookup(bytes);
  if (zip.entries.length === 0) return { kind: "empty" };

  // Prefer embedded PDF preview if available
  for (const candidate of ["QuickLook/Preview.pdf", "preview.pdf"]) {
    const pdfBytes = await zip.readBytes(candidate, 24 * 1024 * 1024);
    if (pdfBytes && pdfBytes.byteLength > 4) {
      return { kind: "pdf", bytes: pdfBytes };
    }
  }

  // Fallback to embedded high-res JPEG/PNG preview
  for (const candidate of ["preview.jpg", "preview-web.jpg", "QuickLook/Thumbnail.jpg", "preview-micro.jpg", "preview.png"]) {
    const imgBytes = await zip.readBytes(candidate, 8 * 1024 * 1024);
    if (imgBytes && imgBytes.byteLength > 16) {
      return {
        kind: "image",
        bytes: imgBytes,
        mimeType: inferPreviewMimeType({ name: candidate, mimeType: "" }),
      };
    }
  }

  return { kind: "empty" };
}

/* --------------------------------------------------------------------------
   EPUB E-Book Parser (Zero-XSS XHTML -> RichDocBlock AST)
   -------------------------------------------------------------------------- */

function parseXhtmlToBlocks(
  xhtml: string,
  chapterDir: string,
  mediaRefCollector: (resolvedPath: string) => RichImageItem | null,
): RichDocBlock[] {
  const doc = parseXml(xhtml);
  const body = xmlFindAll(doc, "body")[0] ?? doc;

  const extractInlines = (el: XmlElement, inherited: Partial<RichTextRun>, href?: string): RichInlineNode[] => {
    const out: RichInlineNode[] = [];
    for (const node of el.children) {
      if (node.type === "text") {
        const collapsed = node.text.replace(/[\r\n\t]+/g, " ");
        if (collapsed) out.push({ type: "run", run: { ...inherited, ...(href ? { href } : {}), text: collapsed } });
        continue;
      }
      const tag = node.local.toLowerCase();
      if (tag === "script" || tag === "style" || tag === "noscript") continue;
      if (tag === "br") {
        out.push({ type: "break" });
      } else if (tag === "img" || tag === "image") {
        const src = xmlAttr(node, "src") ?? xmlAttr(node, "href");
        if (src) {
          const resolved = resolveRelativePath(chapterDir, src.split("#")[0]!.split("?")[0]!);
          const item = mediaRefCollector(resolved);
          if (item) {
            out.push({ type: "image", image: { ...item, alt: xmlAttr(node, "alt") } });
          }
        }
      } else if (tag === "a") {
        const link = sanitizeHref(xmlAttr(node, "href"));
        out.push(...extractInlines(node, inherited, link ?? href));
      } else if (tag === "strong" || tag === "b") {
        out.push(...extractInlines(node, { ...inherited, bold: true }, href));
      } else if (tag === "em" || tag === "i") {
        out.push(...extractInlines(node, { ...inherited, italic: true }, href));
      } else if (tag === "u") {
        out.push(...extractInlines(node, { ...inherited, underline: true }, href));
      } else if (tag === "del" || tag === "s" || tag === "strike") {
        out.push(...extractInlines(node, { ...inherited, strike: true }, href));
      } else if (tag === "code" || tag === "kbd" || tag === "tt") {
        out.push(...extractInlines(node, { ...inherited, code: true }, href));
      } else if (tag === "sup") {
        out.push(...extractInlines(node, { ...inherited, superscript: true }, href));
      } else if (tag === "sub") {
        out.push(...extractInlines(node, { ...inherited, subscript: true }, href));
      } else {
        out.push(...extractInlines(node, inherited, href));
      }
    }
    return mergeAdjacentRuns(out);
  };

  const extractBlocks = (container: XmlElement, quote = false): RichDocBlock[] => {
    const out: RichDocBlock[] = [];
    for (const child of xmlElements(container)) {
      const tag = child.local.toLowerCase();
      if (tag === "script" || tag === "style" || tag === "head" || tag === "nav") continue;
      if (/^h[1-6]$/.test(tag)) {
        const level = Number.parseInt(tag[1]!, 10) as 1 | 2 | 3 | 4 | 5 | 6;
        const inlines = extractInlines(child, {});
        if (hasVisibleInlineContent(inlines)) out.push({ type: "heading", level, inlines });
      } else if (tag === "p" || tag === "figcaption") {
        const inlines = extractInlines(child, {});
        if (hasVisibleInlineContent(inlines)) out.push({ type: "paragraph", quote, inlines });
      } else if (tag === "pre") {
        const text = xmlText(child);
        if (text.trim()) {
          out.push({ type: "paragraph", inlines: [{ type: "run", run: { text, code: true } }] });
        }
      } else if (tag === "hr") {
        out.push({ type: "divider" });
      } else if (tag === "ul" || tag === "ol") {
        const items: RichListItem[] = [];
        for (const li of xmlChildren(child, "li")) {
          const inlines = extractInlines(li, {});
          if (hasVisibleInlineContent(inlines)) items.push({ level: 0, inlines });
        }
        if (items.length > 0) out.push({ type: "list", ordered: tag === "ol", items });
      } else if (tag === "blockquote") {
        out.push(...extractBlocks(child, true));
      } else if (tag === "table") {
        const rows: RichTableRow[] = [];
        for (const tr of xmlFindAll(child, "tr")) {
          const cells: RichTableCell[] = [];
          for (const cellEl of xmlElements(tr)) {
            const cTag = cellEl.local.toLowerCase();
            if (cTag !== "td" && cTag !== "th") continue;
            const inlines = extractInlines(cellEl, {});
            cells.push({
              blocks: hasVisibleInlineContent(inlines) ? [{ type: "paragraph", inlines }] : [],
              header: cTag === "th",
            });
          }
          if (cells.length > 0) rows.push({ cells, isHeader: cells.every((c) => c.header) });
        }
        if (rows.length > 0) out.push({ type: "table", rows });
      } else if (tag === "img") {
        const src = xmlAttr(child, "src") ?? xmlAttr(child, "href");
        if (src) {
          const resolved = resolveRelativePath(chapterDir, src.split("#")[0]!.split("?")[0]!);
          const item = mediaRefCollector(resolved);
          if (item) {
            out.push({ type: "paragraph", inlines: [{ type: "image", image: { ...item, alt: xmlAttr(child, "alt") } }] });
          }
        }
      } else if (tag === "svg") {
        const inlines = extractInlines(child, {});
        if (hasVisibleInlineContent(inlines)) out.push({ type: "paragraph", inlines });
      } else {
        // Container elements like div, section, article, figure, main
        const nested = extractBlocks(child, quote);
        if (nested.length > 0) {
          out.push(...nested);
        } else {
          const inlines = extractInlines(child, {});
          if (hasVisibleInlineContent(inlines)) out.push({ type: "paragraph", quote, inlines });
        }
      }
    }
    return out;
  };

  return extractBlocks(body);
}

export async function parseEpubBytes(bytes: Uint8Array): Promise<ParsedEpub> {
  const zip = openZipLookup(bytes);
  const containerXml = await zip.readText("META-INF/container.xml");
  if (!containerXml) {
    throw new Error(tr(
      "无法解析该 EPUB 文件（缺少 META-INF/container.xml）。",
      "Unable to parse this EPUB file (missing META-INF/container.xml).",
    ));
  }
  const containerDoc = parseXml(containerXml);
  const rootfile = xmlFindAll(containerDoc, "rootfile")[0];
  const opfPath = xmlAttr(rootfile, "full-path");
  if (!opfPath) throw new Error(tr("EPUB 目录索引（OPF）缺失。", "EPUB package manifest (OPF) is missing."));

  const opfXml = await zip.readText(opfPath);
  if (!opfXml) throw new Error(tr("无法读取 EPUB 内容清单。", "Unable to read EPUB content manifest."));

  const opfDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/")) : "";
  const opfDoc = parseXml(opfXml);

  const title = xmlText(xmlFindAll(opfDoc, "title")[0]).trim() || undefined;
  const author = xmlText(xmlFindAll(opfDoc, "creator")[0]).trim() || undefined;

  const manifest = new Map<string, { href: string; mediaType: string }>();
  for (const item of xmlFindAll(opfDoc, "item")) {
    const id = xmlAttr(item, "id");
    const href = xmlAttr(item, "href");
    const mediaType = xmlAttr(item, "media-type") ?? "";
    if (id && href) manifest.set(id, { href: decodeURIComponent(href), mediaType });
  }

  // Optional chapter titles from NCX
  const titleByHref = new Map<string, string>();
  const ncxItem = [...manifest.values()].find((m) => m.mediaType.includes("dtbncx") || m.href.endsWith(".ncx"));
  if (ncxItem) {
    const ncxPath = resolveRelativePath(opfDir, ncxItem.href);
    const ncxDir = ncxPath.includes("/") ? ncxPath.slice(0, ncxPath.lastIndexOf("/")) : "";
    const ncxXml = await zip.readText(ncxPath);
    if (ncxXml) {
      const ncxDoc = parseXml(ncxXml);
      for (const np of xmlFindAll(ncxDoc, "navPoint")) {
        const label = xmlText(xmlFindAll(np, "text")[0]).trim();
        const src = xmlAttr(xmlChild(np, "content"), "src");
        if (label && src) {
          const cleanHref = resolveRelativePath(ncxDir, decodeURIComponent(src.split("#")[0]!)).toLowerCase();
          if (!titleByHref.has(cleanHref)) titleByHref.set(cleanHref, label);
        }
      }
    }
  }

  const media = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  let mediaTotalBytes = 0;
  const pendingMediaPaths = new Set<string>();

  const chapters: EpubChapter[] = [];
  const itemrefs = xmlFindAll(opfDoc, "itemref").slice(0, 120);

  for (let idx = 0; idx < itemrefs.length; idx += 1) {
    const idref = xmlAttr(itemrefs[idx], "idref");
    if (!idref) continue;
    const item = manifest.get(idref);
    if (!item) continue;
    const chapterPath = resolveRelativePath(opfDir, item.href);
    const chapterDir = chapterPath.includes("/") ? chapterPath.slice(0, chapterPath.lastIndexOf("/")) : "";
    const xhtml = await zip.readText(chapterPath);
    if (!xhtml) continue;

    const blocks = parseXhtmlToBlocks(xhtml, chapterDir, (resolvedPath) => {
      if (!RENDERABLE_IMAGE_EXT_RE.test(resolvedPath)) return null;
      pendingMediaPaths.add(resolvedPath);
      return {
        mediaPath: resolvedPath,
        mimeType: inferPreviewMimeType({ name: resolvedPath, mimeType: "" }),
      };
    });

    if (blocks.length === 0) continue;
    const firstHeading = blocks.find((b) => b.type === "heading");
    const headingText = firstHeading && firstHeading.type === "heading"
      ? firstHeading.inlines.map((n) => (n.type === "run" ? n.run.text : "")).join("").trim()
      : "";
    const chapterTitle = titleByHref.get(chapterPath.toLowerCase())
      || headingText
      || tr("第 {n} 节", "Section {n}", { n: chapters.length + 1 });

    chapters.push({
      id: idref,
      title: chapterTitle,
      href: chapterPath,
      blocks,
    });
  }

  // Extract referenced images
  for (const mediaPath of pendingMediaPaths) {
    if (mediaTotalBytes >= MAX_MEDIA_TOTAL_BYTES) break;
    try {
      const imgBytes = await zip.readBytes(mediaPath, MAX_SINGLE_MEDIA_BYTES);
      if (imgBytes && imgBytes.byteLength > 0) {
        mediaTotalBytes += imgBytes.byteLength;
        media.set(mediaPath, {
          bytes: imgBytes,
          mimeType: inferPreviewMimeType({ name: mediaPath, mimeType: "" }),
        });
      }
    } catch {
      // Ignore unreadable media
    }
  }

  return { title, author, chapters, media };
}

/* --------------------------------------------------------------------------
   EML Email Parser (RFC 5322 + MIME Multipart + RFC 2047)
   -------------------------------------------------------------------------- */

function decodeBytesWithCharset(bytes: Uint8Array, charset?: string): string {
  const clean = (charset || "utf-8").trim().replace(/^["']|["']$/g, "").toLowerCase();
  try {
    return new TextDecoder(clean || "utf-8", { fatal: false }).decode(bytes);
  } catch {
    return UTF8_DECODER.decode(bytes);
  }
}

function decodeBase64ToBytes(raw: string): Uint8Array {
  const clean = raw.replace(/\s+/g, "");
  try {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

function decodeQuotedPrintableBytes(raw: string, underscoreAsSpace = false): Uint8Array {
  const cleaned = raw.replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (ch === "=" && /^[0-9a-fA-F]{2}$/.test(cleaned.slice(i + 1, i + 3))) {
      out.push(Number.parseInt(cleaned.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (underscoreAsSpace && ch === "_") {
      out.push(0x20);
    } else {
      out.push(cleaned.charCodeAt(i) & 0xff);
    }
  }
  return new Uint8Array(out);
}

export function decodeRfc2047Header(raw: string): string {
  if (!raw.includes("=?")) return raw.trim();
  // Remove whitespace between consecutive encoded-words per RFC 2047
  const collapsed = raw.replace(/\?=\s+=\?/g, "?==?");
  return collapsed.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_full, charset: string, enc: string, payload: string) => {
    const bytes = enc.toUpperCase() === "B"
      ? decodeBase64ToBytes(payload)
      : decodeQuotedPrintableBytes(payload, true);
    return decodeBytesWithCharset(bytes, charset);
  }).trim();
}

function parseHeaderBlock(rawHeader: string): Map<string, string> {
  const headers = new Map<string, string>();
  const unfolded = rawHeader.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (!headers.has(key)) headers.set(key, val);
  }
  return headers;
}

function parseMimeParam(headerVal: string | undefined, param: string): string | undefined {
  if (!headerVal) return undefined;
  const re = new RegExp(`(?:^|;)\\s*${param}\\s*=\\s*(?:"([^"]*)"|([^;\\s]*))`, "i");
  const m = headerVal.match(re);
  return m ? (m[1] ?? m[2]) : undefined;
}

function bytesToDataUrl(bytes: Uint8Array, mimeType: string): string {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return `data:${mimeType};base64,${btoa(bin)}`;
}

export function parseEmlBytes(bytes: Uint8Array): ParsedEmail {
  // Decode raw RFC 5322 stream as latin1 to preserve byte-exact transfer encoding
  let raw = "";
  for (let i = 0; i < bytes.length; i += 1) raw += String.fromCharCode(bytes[i]!);

  const splitHeaderBody = (entity: string): { headers: Map<string, string>; body: string } => {
    const sepMatch = entity.match(/\r?\n\r?\n/);
    if (!sepMatch || sepMatch.index === undefined) {
      return { headers: parseHeaderBlock(entity), body: "" };
    }
    return {
      headers: parseHeaderBlock(entity.slice(0, sepMatch.index)),
      body: entity.slice(sepMatch.index + sepMatch[0].length),
    };
  };

  const root = splitHeaderBody(raw);
  let htmlBody: string | undefined;
  let textBody: string | undefined;
  const attachments: EmailAttachmentInfo[] = [];
  const cidDataUrls = new Map<string, string>();

  const decodePartBytes = (body: string, transferEncoding: string): Uint8Array => {
    const enc = transferEncoding.trim().toLowerCase();
    if (enc === "base64") return decodeBase64ToBytes(body);
    if (enc === "quoted-printable") return decodeQuotedPrintableBytes(body, false);
    const out = new Uint8Array(body.length);
    for (let i = 0; i < body.length; i += 1) out[i] = body.charCodeAt(i) & 0xff;
    return out;
  };

  const walkPart = (headers: Map<string, string>, body: string, depth: number) => {
    if (depth > 12) return;
    const ctHeader = headers.get("content-type") ?? "text/plain; charset=utf-8";
    const mimeType = ctHeader.split(";")[0]!.trim().toLowerCase();
    const charset = parseMimeParam(ctHeader, "charset") ?? "utf-8";
    const transferEncoding = headers.get("content-transfer-encoding") ?? "";
    const disposition = headers.get("content-disposition") ?? "";

    if (mimeType.startsWith("multipart/")) {
      const boundary = parseMimeParam(ctHeader, "boundary");
      if (!boundary) return;
      const delimiter = `--${boundary}`;
      const segments = body.split(delimiter);
      for (let i = 1; i < segments.length; i += 1) {
        const seg = segments[i]!;
        if (seg.startsWith("--")) break;
        const trimmed = seg.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
        if (!trimmed) continue;
        const child = splitHeaderBody(trimmed);
        walkPart(child.headers, child.body, depth + 1);
      }
      return;
    }

    const decodedBytes = decodePartBytes(body, transferEncoding);
    const rawCid = headers.get("content-id")?.trim().replace(/^<|>$/g, "");
    const fileNameRaw = parseMimeParam(disposition, "filename") ?? parseMimeParam(ctHeader, "name");
    const filename = fileNameRaw ? decodeRfc2047Header(fileNameRaw) : undefined;
    const isAttachment = disposition.toLowerCase().startsWith("attachment") || Boolean(filename && !mimeType.startsWith("text/"));

    if (rawCid && mimeType.startsWith("image/") && decodedBytes.byteLength <= 2 * 1024 * 1024) {
      cidDataUrls.set(rawCid, bytesToDataUrl(decodedBytes, mimeType));
    }

    if (isAttachment && !rawCid) {
      attachments.push({
        filename: filename || `attachment.${fileExtension(mimeType) || "bin"}`,
        mimeType,
        size: decodedBytes.byteLength,
      });
      return;
    }

    if (mimeType === "text/html" && !htmlBody) {
      htmlBody = decodeBytesWithCharset(decodedBytes, charset);
    } else if (mimeType === "text/plain" && !textBody) {
      textBody = decodeBytesWithCharset(decodedBytes, charset);
    } else if (filename) {
      attachments.push({ filename, mimeType, size: decodedBytes.byteLength });
    }
  };

  walkPart(root.headers, root.body, 0);

  if (htmlBody && cidDataUrls.size > 0) {
    htmlBody = htmlBody.replace(/src=(["'])cid:([^"']+)\1/gi, (full, q: string, cid: string) => {
      const url = cidDataUrls.get(cid.trim());
      return url ? `src=${q}${url}${q}` : full;
    });
  }

  return {
    subject: decodeRfc2047Header(root.headers.get("subject") ?? "") || tr("（无主题）", "(No Subject)"),
    from: decodeRfc2047Header(root.headers.get("from") ?? ""),
    to: decodeRfc2047Header(root.headers.get("to") ?? ""),
    cc: decodeRfc2047Header(root.headers.get("cc") ?? ""),
    date: root.headers.get("date") ?? "",
    htmlBody,
    textBody,
    attachments,
  };
}

/* --------------------------------------------------------------------------
   Legacy .doc Magic-Byte Sniffer
   -------------------------------------------------------------------------- */

export function sniffLegacyDocFormat(bytes: Uint8Array): LegacyDocSniffKind {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    return "docx";
  }
  if (
    bytes.length >= 8
    && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0
    && bytes[4] === 0xa1 && bytes[5] === 0xb1 && bytes[6] === 0x1a && bytes[7] === 0xe1
  ) {
    return "ole2";
  }
  const head = UTF8_DECODER.decode(bytes.subarray(0, Math.min(bytes.length, 512))).trimStart();
  if (head.startsWith("{\\rtf")) return "rtf";
  if (/^(?:<!doctype\s+html|<html\b|<meta\b|<head\b|<body\b)/i.test(head)) return "html";
  if (head.length > 0 && !bytes.subarray(0, Math.min(bytes.length, 512)).includes(0)) {
    return "text";
  }
  return "unknown";
}
