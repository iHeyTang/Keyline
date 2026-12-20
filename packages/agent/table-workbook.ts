import { openWorkbook, type Cell } from "./pi-data-documents.ts";
import { MAX_TOOL_INPUT_BYTES } from "./material-input.ts";
import { tableText, type TableBox, type TableSheet } from "./table-layout.ts";

const MAX_TABLE_CHARS = 2_000_000;

function worksheetText(rows: Cell[][]) {
  // Remove wholly empty padding columns but retain holes in real columns.
  const columns = new Set<number>();
  for (const row of rows) row.forEach((v, i) => {
    if (v !== null && String(v).trim()) columns.add(i);
  });
  if (!columns.size) return "";
  if (columns.size > 120 || rows.length * columns.size > 700_000) throw new Error("表格列数或范围过大，请拆分工作表。");
  const indexes = [...columns].sort((a, b) => a - b);
  return rows.map(row => indexes.map(i => {
    const v = String(row[i] ?? "").trim();
    return /[\n\r\t"]/.test(v) ? '"' + v.replaceAll('"', '""') + '"' : v;
  }).join("\t")).join("\n");
}

/** Bounded, local-only XLSX reader shared by the interactive and scheduled import paths. */
export async function readTableWorkbook(bytes: Uint8Array): Promise<TableSheet[]> {
  if (bytes.byteLength > MAX_TOOL_INPUT_BYTES) throw new Error("请拆分超过 12 MiB 的工作簿。");
  const book = await openWorkbook(Buffer.from(bytes));
  if (book.visible.length > 40) throw new Error("一次最多读取 40 张可见工作表，请拆分工作簿。");
  let chars = 0;
  const sheets: TableSheet[] = [];
  for (const name of book.visible) {
    const { rows, formulas } = book.readSheet(name, true);
    const text = worksheetText(rows);
    if (!text) continue;
    if ((chars += text.length) > MAX_TABLE_CHARS) throw new Error("表格内容过长，请拆分工作簿。");
    sheets.push({ name, text, ...(formulas ? { formulas } : {}) });
  }
  if (!sheets.length) throw new Error("未找到有数据的可见工作表。");
  return sheets;
}

// Some macOS PDF font maps encode everyday Chinese glyphs as radicals
// (e.g. ⻔店). Fold only those glyphs, preserving SKU and numeric formatting.
const pdfRadicals: Record<string,string> = {
  "⻄":"西", "⻅":"见", "⻉":"贝", "⻋":"车", "⻓":"长", "⻔":"门", "⻚":"页", "⻛":"风",
  "⻜":"飞", "⻢":"马", "⻥":"鱼", "⻦":"鸟", "⻧":"卤", "⻨":"麦", "⻩":"黄", "⻬":"齐",
  "⻮":"齿", "⻰":"龙", "⻳":"龟",
};
export function pdfTableText(boxes: TableBox[]) {
  return tableText(boxes).replace(/[\u2e80-\u2ef3\u2f00-\u2fd5]/gu, c => pdfRadicals[c] ?? c.normalize("NFKC"));
}

async function readTablePdf(bytes: Uint8Array): Promise<TableSheet[]> {
  const { getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(bytes), {
    useWorkerFetch: false, disableFontFace: true, useSystemFonts: false, enableXfa: false,
    useWasm: false, maxImageSize: 0, verbosity: 0,
  }).catch(() => { throw new Error("无法读取 PDF，请确认文件未加密且内容完整。"); });
  try {
    if (pdf.numPages > 20) throw new Error("每份 PDF 最多 20 页，请拆分后重新导入。");
    const sheets: TableSheet[] = [];
    let chars = 0;
    for (let page = 1; page <= pdf.numPages; page++) {
      const pdfPage = await pdf.getPage(page);
      const { items } = await pdfPage.getTextContent();
      const boxes: TableBox[] = [];
      for (const item of items) {
        if (!("str" in item) || !item.str.trim()) continue;
        if ((chars += item.str.length) > MAX_TABLE_CHARS || boxes.length >= 30_000) {
          throw new Error("PDF 文本过长，请按页拆分。");
        }
        boxes.push({ text: item.str, x: item.transform[4], y: item.transform[5], width: item.width, height: item.height });
      }
      pdfPage.cleanup();
      sheets.push({ name: "第 " + page + " 页", text: pdfTableText(boxes) });
    }
    return sheets;
  } finally {
    await pdf.loadingTask.destroy();
  }
}

export async function extractToolTables(args: Record<string, unknown>) {
  const data = args.base64;
  if (typeof data !== "string" || !data || data.length > 4 * Math.ceil(MAX_TOOL_INPUT_BYTES / 3)) {
    throw new Error("材料无效或超出大小限制。");
  }
  const bytes = Buffer.from(data, "base64");
  if (args.format === "xlsx") return readTableWorkbook(bytes);
  if (args.format === "pdf") return readTablePdf(bytes);
  throw new Error("请提供 XLSX 或 PDF。");
}
