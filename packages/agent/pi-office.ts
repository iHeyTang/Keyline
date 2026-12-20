// The only external references accepted here are artifact IDs. The caller owns
// the run grant, resolves IDs in scope, and publishes the verified result.
import { imageSize } from "image-size";
import { unzipSync } from "fflate";
import { SaxesParser } from "saxes";
import type { McpToolDescriptor } from "./mcp/types.ts";

const mime = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pdf: "application/pdf",
};
type Format = keyof typeof mime;
export type Cell = string | number | boolean;
export type OfficeImage = { bytes: Buffer; type: "jpg" | "png"; width: number; height: number };
export type Section = { heading: string; text: string; rows: Cell[][]; image?: OfficeImage };
export type DocumentData = { title: string; sections: Section[] };
type Options = { readImage?: (id: string) => Buffer | Promise<Buffer> };

export const officeTools: McpToolDescriptor[] = [{
  name: "create_document",
  description: "生成并回读校验 Word、PPT、Excel、PDF。PPT 指定页数时传 slideCount，每页一节，短正文与表格避免重复。rows 首行表头，每行等宽，数字传数值。Excel 每节一张表。其他格式可用当前任务 PNG/JPEG 产物 ID 配图。",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["format", "title", "sections"],
    properties: {
      format: { type: "string", enum: Object.keys(mime) },
      slideCount: { type: "integer", minimum: 1, maximum: 100 },
      title: { type: "string" }, name: { type: "string" },
      sections: {
        type: "array", minItems: 1, maxItems: 40, items: {
          type: "object", additionalProperties: false, properties: {
            heading: { type: "string" }, text: { type: "string" }, imageArtifactId: { type: "string" },
            rows: { type: "array", items: { type: "array", items: { type: ["string", "number", "boolean"] } } },
          },
        },
      },
    },
  },
}];

function clean(value: unknown, max: number, key: string): string {
  if (value === undefined) return "";
  if (typeof value !== "string" || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/u.test(value))
    throw new Error(`${key} 必须为不超过 ${max} 字的有效文本`);
  return value.replace(/\r\n?/g, "\n").replace(/\t/g, "  ");
}

function fileName(base: string, format: Format) {
  const stem = base.replace(/\.(docx|xlsx|pptx|pdf)$/i, "").replace(/[<>:"/\\|?*\n\u202a-\u202e\u2066-\u2069]/g, "_");
  const name = Array.from(stem).slice(0, 72).join("").replace(/^[. ]+|[. ]+$/g, "");
  return (name && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) ? name : "文档") + "." + format;
}

async function parse(args: Record<string, unknown>, options: Options) {
  if (typeof args.format !== "string" || !Object.hasOwn(mime, args.format)) throw new Error("支持 docx、pptx、xlsx、pdf");
  const format = args.format as Format;
  const { slideCount } = args;
  if (slideCount !== undefined && (format !== "pptx" || typeof slideCount !== "number"
      || !Number.isInteger(slideCount) || slideCount < 1 || slideCount > 100))
    throw new Error("slideCount 仅用于 PPT，须为 1–100 的整数");
  const title = clean(args.title, 120, "title").replace(/\n/g, " ").trim();
  const name = fileName(clean(args.name, 200, "name").trim() || title, format);
  if (!title || !Array.isArray(args.sections) || !args.sections.length || args.sections.length > 40)
    throw new Error("需要标题和 1–40 个 sections");
  const sections: Section[] = [];
  let cells = 0, chars = 0, bytes = 0, pixels = 0;
  for (const part of args.sections) {
    if (!part || typeof part !== "object" || Array.isArray(part)) throw new Error("每节应为对象");
    const heading = clean(part.heading, 120, "heading").replace(/\n/g, " ").trim();
    const text = clean(part.text, format === "xlsx" ? 180 : 24_000, "text").trim();
    chars += text.length + heading.length;
    const rows: Cell[][] = [];
    const maxCols = format === "xlsx" ? 128 : format === "pptx" ? 8 : 12;
    if (part.rows !== undefined) {
      if (!Array.isArray(part.rows)) throw new Error("rows 应为二维数组");
      for (const row of part.rows) {
        if (!Array.isArray(row) || !row.length || row.length > maxCols || (rows.length && row.length !== rows[0].length))
          throw new Error(`表格行要等宽，每行 1–${maxCols} 列`);
        cells += row.length;
        if (cells > (format === "xlsx" ? 32_000 : 2_000)) throw new Error("表格过大，请分批生成");
        rows.push(row.map((v: unknown) => {
          if (typeof v === "boolean" || typeof v === "number" && Number.isFinite(v)) return v;
          if (typeof v !== "string") throw new Error("表格单元格只支持文本、数值和布尔值");
          const s = clean(v, format === "xlsx" ? 8_000 : 800, "单元格");
          chars += s.length;
          return s;
        }));
      }
    }
    if (chars > 160_000) throw new Error("文档过长，请拆分为多个文件");
    if (format === "xlsx" && (!rows.length || part.imageArtifactId !== undefined))
      throw new Error("Excel 每个工作表须提供 rows，暂不支持图片");
    let image: OfficeImage | undefined;
    if (part.imageArtifactId !== undefined) {
      const id = clean(part.imageArtifactId, 256, "imageArtifactId").trim();
      if (!id || !options.readImage) throw new Error("无法访问图片产物");
      const body = await options.readImage(id);
      if (!Buffer.isBuffer(body) || (bytes += body.length) > 12 * 1024 * 1024) throw new Error("图片总大小不能超过 12 MiB");
      const { type, width, height } = imageSize(body);
      if ((type !== "png" && type !== "jpg") || !width || !height || Math.max(width, height) > 32_768 || (pixels += width * height) > 24_000_000)
        throw new Error("配图须为 PNG 或 JPEG，合计不超过 2400 万像素");
      image = { bytes: body, type, width, height };
    }
    if (!text && !image && !rows.length) throw new Error("每节需要正文、表格或图片");
    sections.push({ heading, text, rows, image });
  }
  return { format, title, sections, name, slideCount };
}

// Bound the space allocated to long labels so shorter columns remain legible.
export function units(s: string) {
  let n = 0;
  for (const c of s) n += /[\x20-\x7e]/.test(c) ? 1 : 2;
  return n;
}

export function widths(rows: Cell[][], width: number) {
  const weights = rows[0].map((_, i) => {
    let size = 6;
    for (const row of rows) size = Math.max(size, Math.min(24, units(String(row[i]))));
    return Math.sqrt(size);
  });
  const sum = weights.reduce((a, b) => a + b, 0);
  return weights.map(w => width * w / sum);
}

export function contain(image: OfficeImage, width: number, height: number) {
  const ratio = Math.min(width / image.width, height / image.height);
  return { width: image.width * ratio, height: image.height * ratio };
}

function checkOffice(bytes: Buffer, format: Exclude<Format, "pdf">, count: number, images: number, rows: number) {
  // Only reopen archives produced here. Never inflate user-supplied ZIPs.
  const content = unzipSync(bytes, { filter: f => /\.(xml|rels)$/.test(f.name) });
  const main = { docx: "word/document.xml", pptx: "ppt/presentation.xml", xlsx: "xl/workbook.xml" }[format];
  let parts = 0, pictures = 0, tableRows = 0;
  for (const [name, file] of Object.entries(content)) {
    const parser = new SaxesParser({ xmlns: true });
    if (/^(word\/document|xl\/worksheets\/sheet\d+|ppt\/slides\/slide\d+)\.xml$/.test(name)) {
      parts++;
      parser.on("opentag", ({ local }) => {
        if (local === "blip") pictures++;
        if (local === "tr" || local === "row") tableRows++;
      });
    }
    parser.write(Buffer.from(file).toString("utf8")).close();
  }
  // Continued slides may deliberately repeat a table header.
  if (!content["[Content_Types].xml"] || !content["_rels/.rels"] || !content[main] ||
      parts !== count || pictures !== images || tableRows < rows)
    throw new Error("Office 文件结构、图片或表格行数校验失败");
}

export async function createOffice(args: Record<string, unknown>, options: Options = {}) {
  const data = await parse(args, options);
  const { format, name, sections } = data;
  const images = sections.filter(s => s.image).length;
  let bytes: Buffer, count = 1;
  if (format === "xlsx") {
    bytes = (await import("./pi-office-excel.ts")).excel(data);
    count = sections.length;
  } else if (format === "docx") {
    bytes = await (await import("./pi-office-word.ts")).word(data);
  } else if (format === "pptx") {
    ({ bytes, count } = await (await import("./pi-office-slides.ts")).slides(data));
    // A section can span multiple slides. Reject before the workspace publishes a card.
    if (data.slideCount !== undefined && count !== data.slideCount) {
      const advice = count > data.slideCount ? "精简正文或减少表格行数" : "补齐所需页面";
      throw new Error(`实际排版 ${count} 页，要求 ${data.slideCount} 页，未保存。请${advice}，保持要求的页数重试。`);
    }
  } else {
    ({ bytes, count } = await (await import("./pi-office-pdf.ts")).pdf(data));
  }
  if (!bytes.length || bytes.length > 24 * 1024 * 1024) throw new Error("文件为空或超过 24 MiB");
  const rows = sections.reduce((n, s) => n + s.rows.length, 0);
  if (format !== "pdf") checkOffice(bytes, format, count, images, rows);
  const verification = {
    check: "structure", format, sections: sections.length, images, rows,
    ...(format === "pptx" ? { slides: count } : format === "xlsx" ? { sheets: count } : format === "pdf" ? { pages: count } : {}),
  };
  return { name, mimeType: mime[format], bytes, verification };
}
