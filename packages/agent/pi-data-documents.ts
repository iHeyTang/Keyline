import { SaxesParser } from "saxes";
import { extractZipArchiveAsync } from "./ktool-zip.ts";

export interface DataFile { name: string; mimeType: string; bytes: Buffer }
export type Cell = string | number | boolean | null;
export const MAX_CELLS = 250_000;
export const MAX_COLUMNS = 256;
export const MAX_ROWS = 50_000;
const MAX_TEXT = 4_000_000;

export function decodeText(bytes: Buffer): string {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\0")) throw new Error();
    return text;
  } catch {
    throw new Error("不是有效的 UTF-8 文本。");
  }
}

// Only parse in-memory parts of the granted attachment. Never dereference a
// URL, external relationship or system entity supplied by a document.
type Parts = Map<string, Buffer>;
async function unpack(bytes: Buffer): Promise<Parts> {
  const files = await extractZipArchiveAsync(bytes, {
    maxFiles: 1_500, maxTotalBytes: 32 * 1024 ** 2, maxSingleFileBytes: 16 * 1024 ** 2,
  }).catch(() => { throw new Error("Office 文件损坏、已加密或超过解压限制。"); });
  return new Map(files.map(file => [file.name, file.data]));
}

function xml(parts: Parts, path: string, handlers: {
  open?: (name: string, attrs: Record<string, string>) => void;
  close?: (name: string) => void;
  text?: (name: string, value: string) => void;
}) {
  const part = parts.get(path);
  if (!part) throw new Error("Office 文件缺少必要的内容。");
  const parser = new SaxesParser();
  const stack: string[] = [];
  parser.on("doctype", () => { throw new Error("不允许 Office 文档包含 DTD。"); });
  parser.on("error", () => { throw new Error("Office XML 内容损坏。"); });
  parser.on("opentag", tag => {
    const local = tag.name.slice(tag.name.indexOf(":") + 1);
    if (stack.push(local) > 128) throw new Error("Office XML 嵌套过深。");
    handlers.open?.(local, tag.attributes);
  });
  const text = (value: string) => handlers.text?.(stack.at(-1) ?? "", value);
  parser.on("text", text);
  parser.on("cdata", text);
  parser.on("closetag", () => handlers.close?.(stack.pop()!));
  parser.write(decodeText(part)).close();
}

function relationships(parts: Parts, dir: string, source: string, targetType: RegExp) {
  const paths = new Map<string, string>();
  xml(parts, dir + "/_rels/" + source + ".xml.rels", {
    open(tag, a) {
      if (tag !== "Relationship" || a.TargetMode === "External" || !a.Target) return;
      const path = a.Target.startsWith("/") ? a.Target.slice(1) : dir + "/" + a.Target;
      if (targetType.test(path)) paths.set(a.Id, path);
    },
  });
  return paths;
}

function bodyText(parts: Parts, path: string) {
  let out = "";
  xml(parts, path, {
    open(tag) {
      if (tag === "tab") out += "\t";
      if (tag === "br") out += "\n";
    },
    text(tag, text) { if (tag === "t") out += text; },
    close(tag) {
      if (tag === "p" || tag === "tr") out += "\n";
      if (tag === "tc") out += "\t";
      if (out.length > MAX_TEXT) throw new Error("文档正文过长，请拆分。");
    },
  });
  return out.replace(/\n\t/g, "\t").trim();
}

async function presentation(bytes: Buffer) {
  const parts = await unpack(bytes);
  const paths = relationships(parts, "ppt", "presentation", /^ppt\/slides\/[^/]+\.xml$/);
  const slides: string[] = [];
  const seen = new Set<string>();
  let size = 0;
  xml(parts, "ppt/presentation.xml", {
    open(tag, attrs) {
      if (tag !== "sldId") return;
      const path = paths.get(attrs["r:id"]);
      if (!path || seen.has(path)) throw new Error("演示文稿的幻灯片引用无效。");
      seen.add(path);
      const slide = bodyText(parts, path);
      if ((size += slide.length) > MAX_TEXT) throw new Error("幻灯片正文过长，请拆分。");
      slides.push("[" + (slides.length + 1) + "] " + slide);
    },
  });
  return { text: slides.join("\n\n"), pages: slides.length };
}

async function pdfText(bytes: Buffer) {
  const { getDocumentProxy, extractText } = await import("unpdf");
  // PDF.js takes ownership of its buffer, so pass a copy, never the source.
  const pdf = await getDocumentProxy(new Uint8Array(bytes), {
    useWorkerFetch: false, disableFontFace: true, useSystemFonts: false, enableXfa: false,
    useWasm: false, maxImageSize: 0, verbosity: 0,
  }).catch(() => { throw new Error("无法打开 PDF，请检查是否加密或损坏。"); });
  try {
    if (pdf.numPages > 300) throw new Error("PDF 超过 300 页，请拆分。");
    const pages: string[] = [];
    let size = 0;
    for (let page = 1; page <= pdf.numPages; page++) {
      const { text } = await extractText(pdf, { pages: [page], mergePages: true });
      if ((size += text.length) > MAX_TEXT) throw new Error("PDF 正文过长，请拆分。");
      pages.push("[" + page + "] " + text.trim());
    }
    if (!size) throw new Error("该 PDF 没有可提取的文本，扫描件请提供页面图片。");
    return { text: pages.join("\n\n"), pages: pdf.numPages };
  } finally {
    await pdf.loadingTask.destroy();
  }
}

// Dates in most spreadsheets are serial numbers, including times as fractions
// of a day. Resolve the cell style before treating a column as numeric data.
function dateStyles(parts: Parts) {
  const styles = new Set<number>();
  if (!parts.has("xl/styles.xml")) return styles;
  const dateFormats = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
  let inCells = false, i = 0;
  xml(parts, "xl/styles.xml", {
    open(tag, a) {
      if (tag === "numFmt" && /[dy]/i.test((a.formatCode ?? "").slice(0, 1024).replace(/"[^"]*"|\\.|\[[^\]]*\]/g, ""))) {
        dateFormats.add(Number(a.numFmtId));
      }
      if (tag === "cellXfs") inCells = true;
      if (inCells && tag === "xf") {
        if (dateFormats.has(Number(a.numFmtId))) styles.add(i);
        i++;
      }
    },
    close(tag) { if (tag === "cellXfs") inCells = false; },
  });
  return styles;
}

function excelDate(serial: number, epoch1904: boolean) {
  if (serial < 0 || serial > 2_958_465) throw new Error("工作表日期超出有效范围。");
  // Excel's 1900 calendar includes a fictitious leap day at serial 60.
  const epoch = epoch1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, serial < 60 ? 31 : 30);
  const iso = new Date(epoch + Math.round(serial * 86_400_000)).toISOString();
  const date = !epoch1904 && Math.floor(serial) === 60 ? "1900-02-29" : iso.slice(0, 10);
  return Number.isInteger(serial) ? date : date + " " + iso.slice(11, 23).replace(/\.000$/, "");
}

function cellValue(raw: string, type: string, shared: string[]): Cell {
  if (type === "s") {
    if (!/^\d+$/.test(raw) || shared[Number(raw)] === undefined) throw new Error("工作表字符串引用无效。");
    raw = shared[Number(raw)];
  }
  if (type === "b") return raw === "1";
  if (type === "n" && raw && Number.isFinite(Number(raw))) return Number(raw);
  return raw.replace(/_x([0-9a-f]{4})_/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

export async function openWorkbook(bytes: Buffer) {
  const parts = await unpack(bytes);
  const links = relationships(parts, "xl", "workbook", /^xl\/worksheets\/[^/]+\.xml$/);
  const dates = dateStyles(parts);
  let epoch1904 = false;
  const sheets = new Map<string, string>();
  const hidden = new Set<string>();
  xml(parts, "xl/workbook.xml", {
    open(tag, a) {
      if (tag === "workbookPr") epoch1904 = a.date1904 === "1" || a.date1904 === "true";
      const path = links.get(a["r:id"]);
      if (tag === "sheet" && a.name && path) {
        sheets.set(a.name, path);
        if (a.state === "hidden" || a.state === "veryHidden") hidden.add(a.name);
      }
    },
  });
  const names = [...sheets.keys()];
  const shared: string[] = [];
  if (parts.has("xl/sharedStrings.xml")) {
    let word = "";
    xml(parts, "xl/sharedStrings.xml", {
      open(tag) { if (tag === "si") word = ""; },
      text(tag, value) { if (tag === "t") word += value; },
      close(tag) {
        if (tag === "si" && shared.push(word) > MAX_CELLS) throw new Error("共享字符串过多。");
      },
    });
  }
  return { visible: names.filter(name => !hidden.has(name)), readSheet };
  function readSheet(sheet?: string, preserveRows = false) {
    const selected = sheet ?? names[0];
    const path = sheets.get(selected);
    if (!path) throw new Error("工作表不存在，可选 " + names.join("、").slice(0, 500));

    let col = 0, cells = 0, size = 0, raw = "", type = "", formula = false, formulas = 0, isDate = false;
    let row: Cell[] = [];
    const rows: Cell[][] = [];
    xml(parts, path, {
      open(tag, a) {
        if (tag === "row") {
          row = [];
          const rowNumber = Number(a.r);
          if (preserveRows && Number.isInteger(rowNumber) && rowNumber > 0) {
            if (rowNumber > MAX_ROWS) throw new Error("工作表行号超出限制，请减少空行。");
            while (rows.length < rowNumber - 1) rows.push([]);
          }
        }
        if (tag === "f") { formula = true; formulas++; }
        if (tag !== "c") return;
        raw = "";
        type = a.t ?? "n";
        isDate = dates.has(Number(a.s ?? 0));
        formula = false;
        col = row.length;
        if (a.r) {
          if (!/^[A-Z]{1,3}\d+$/.test(a.r)) throw new Error("工作表单元格地址无效。");
          col = 0;
          for (const ch of a.r.match(/^[A-Z]+/)![0]) col = col * 26 + ch.charCodeAt(0) - 64;
          col--;
        }
        if (col < row.length || col >= MAX_COLUMNS) throw new Error("工作表列顺序异常或超过 256 列。");
      },
      text(tag, text) { if (tag === "v" || tag === "t") raw += text; },
      close(tag) {
        if (tag === "c") {
          if (formula && !raw) throw new Error("公式未缓存结果，请先在表格软件中重新计算并保存。");
          while (row.length < col) row.push(null);
          const value = cellValue(raw, type, shared);
          if ((size += String(value).length) > MAX_TEXT) throw new Error("表格内容超过限制。");
          row.push(isDate && typeof value === "number" ? excelDate(value, epoch1904) : value);
        }
        if (tag === "row" && row.length) {
          if (rows.length > MAX_ROWS || (cells += row.length) > MAX_CELLS) throw new Error("工作表数据过多，请拆分。");
          rows.push(row);
        }
      },
    });
    return { rows, sheet: selected, sheets: names.slice(0, 40), formulas };
  }
}

export async function workbook(bytes: Buffer, sheet?: string) {
  return (await openWorkbook(bytes)).readSheet(sheet);
}

export async function extractDocument(file: DataFile, sheet?: string): Promise<{
  text: string; pages?: number; sheets?: string[]; sheet?: string; formulas?: number;
}> {
  const { name, bytes } = file;
  if (/\.xlsx$/i.test(name)) {
    const { rows, ...meta } = await workbook(bytes, sheet);
    return { text: rows.map(row => row.join("\t")).join("\n"), ...meta };
  }
  if (sheet) throw new Error("只有 XLSX 支持指定工作表。");
  if (/\.docx$/i.test(name)) return { text: bodyText(await unpack(bytes), "word/document.xml") };
  if (/\.pptx$/i.test(name)) return presentation(bytes);
  if (/\.pdf$/i.test(name) || file.mimeType === "application/pdf") return pdfText(bytes);
  return { text: decodeText(bytes) };
}
