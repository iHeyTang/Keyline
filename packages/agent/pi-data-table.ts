import { arr, bool, int, num, obj, oneOf, opt, str, union, type Static } from "@earendil-works/pi-schema";
import { parse } from "csv-parse/sync";
import { createOffice } from "./pi-office.ts";
import {
  decodeText, workbook, MAX_CELLS, MAX_COLUMNS, MAX_ROWS, type Cell, type DataFile,
} from "./pi-data-documents.ts";

const field = str({ minLength: 1, maxLength: 128 });
const columnList = arr(field, { minItems: 1, maxItems: 64, uniqueItems: true });
export const source = { id: str({ minLength: 1, maxLength: 256 }), sheet: opt(field) };
export const offset = opt(int({ minimum: 0 }));
export const analyzeSchema = obj({
  ...source, offset, limit: opt(int({ minimum: 1, maximum: 100 })),
  filter: opt(arr(obj({
    column: field, op: oneOf(["eq", "ne", "gt", "gte", "lt", "lte", "contains"]),
    value: union([str({ maxLength: 512 }), num(), bool()]),
  }), { maxItems: 16 })),
  groupBy: opt(columnList),
  metrics: opt(arr(obj({
    op: oneOf(["sum", "count", "avg", "min", "max"]), column: opt(field), as: opt(field),
  }), { minItems: 1, maxItems: 16 })),
  sortBy: opt(field), descending: opt(bool()), secondSortBy: opt(field), columns: opt(columnList),
  export: opt(oneOf(["csv", "json", "xlsx"])), name: opt(field), includeTotal: opt(bool()),
});
type Query = Static<typeof analyzeSchema>;
type Table = { headers: string[]; rows: Cell[][] };

function checkHeaders(headers: string[]) {
  if (!headers.length || headers.length > MAX_COLUMNS || headers.some(h => !h.trim() || h.length > 128)
    || new Set(headers).size !== headers.length) {
    throw new Error("列名需非空、唯一，名称最长 128 字，最多 256 列。");
  }
}

function checkSize(n: number, cols: number) {
  if (n > MAX_ROWS || cols > MAX_COLUMNS || n * cols > MAX_CELLS) {
    throw new Error("表格超过 5 万行、256 列或 25 万个单元格，请拆分。");
  }
}

function parseJson(text: string): Table {
  let records: unknown;
  try { records = JSON.parse(text); }
  catch { throw new Error("JSON 格式错误，需要非空对象数组。"); }
  if (!Array.isArray(records) || !records.length) throw new Error("JSON 需要非空的对象数组。");
  const fields = new Set<string>();
  for (const record of records) {
    if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("每行需要一个 JSON 对象。");
    for (const [field, value] of Object.entries(record)) {
      if (value !== null && !(typeof value === "string" || typeof value === "boolean" || Number.isFinite(value))) {
        throw new Error("JSON 列仅支持文本、数值、布尔值和 null。");
      }
      fields.add(field);
    }
    checkSize(records.length, fields.size);
  }
  const headers = [...fields];
  checkHeaders(headers);
  return {
    headers,
    rows: records.map(row => headers.map(h => Object.hasOwn(row, h) ? row[h] : null)),
  };
}

function csvRows(text: string, delimiter = ",") {
  let records = 0;
  return parse(text, {
    delimiter, skip_empty_lines: true, bom: true, max_record_size: 262144,
    cast(value, ctx) {
      if (ctx.index >= MAX_COLUMNS) throw new Error("表格超过 256 列，请拆分。");
      return value;
    },
    on_record(row: string[]) {
      checkSize(records++, row.length);
      return row;
    },
  });
}

async function loadTable(file: DataFile, sheet?: string): Promise<Table & {
  sheet?: string; sheets?: string[]; formulas?: number;
}> {
  if (!/\.xlsx$/i.test(file.name) && sheet !== undefined) throw new Error("只有 XLSX 支持工作表选项。");
  if (/\.json$/i.test(file.name)) {
    if (file.bytes.length > 8 * 1024 ** 2) throw new Error("JSON 超过 8 MiB，请拆分。");
    return parseJson(decodeText(file.bytes));
  }
  let all: Cell[][], meta = {};
  if (/\.xlsx$/i.test(file.name)) {
    const { rows, ...info } = await workbook(file.bytes, sheet);
    all = rows;
    meta = info;
  } else if (/\.[ct]sv$/i.test(file.name)) {
    all = csvRows(decodeText(file.bytes), /\.tsv$/i.test(file.name) ? "\t" : ",");
  } else throw new Error("数据分析支持 CSV、TSV、XLSX 和 JSON 对象数组。");
  const headers = (all.shift() ?? []).map(cell => String(cell ?? "").trim());
  checkHeaders(headers);
  checkSize(all.length, headers.length);
  for (const row of all) {
    if (row.length > headers.length) throw new Error("请将列名放在第一行，并为每列命名。");
    while (row.length < headers.length) row.push(null);
  }
  return { headers, rows: all, ...meta };
}

function number(value: Cell): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value !== "string" || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

const pinyin = new Intl.Collator("zh-Hans-CN-u-co-pinyin");
function compare(a: Cell, b: Cell) {
  const x = number(a), y = number(b);
  if (x !== undefined && y !== undefined) return x - y;
  if (x !== undefined || y !== undefined) return x === undefined ? 1 : -1;
  return pinyin.compare(String(a ?? ""), String(b ?? ""));
}

function index(headers: string[], name: string) {
  const i = headers.indexOf(name);
  if (i < 0) throw new Error("未找到列 " + name + "，可用列 " + headers.join("、").slice(0, 350));
  return i;
}

function aggregate(table: Table, q: Query): Table {
  const keys = q.groupBy ?? [];
  const columns = keys.map(h => index(table.headers, h));
  const metrics = (q.metrics ?? [{ op: "count" as const }]).map(m => {
    if (!m.column && m.op !== "count") throw new Error(m.op + " 需要指定 column。");
    const name = m.as ?? (m.column ? m.op + "_" + m.column : m.op);
    return { op: m.op, name, i: m.column ? index(table.headers, m.column) : -1 };
  });
  const headers = [...keys, ...metrics.map(m => m.name)];
  checkHeaders(headers);
  const groups = new Map<string, Cell[][]>();
  if (!keys.length) groups.set("[]", []);
  for (const row of table.rows) {
    const key = JSON.stringify(columns.map(i => row[i]));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  checkSize(groups.size, headers.length);
  const rows: Cell[][] = [];
  for (const [key, group] of groups) {
    const values = metrics.map(({ i, op }) => {
      if (i < 0) return group.length;
      let n = 0, units = 0n, scale = 0, min = Infinity, max = -Infinity;
      for (const row of group) {
        const cell = row[i];
        if (cell === null || cell === "") continue;
        n++;
        if (op === "count") continue;
        const v = number(cell);
        if (v === undefined) throw new Error(table.headers[i] + " 包含非数值，无法计算 " + op + "。");
        // Align the decimal places of monetary values before adding. Scaling
        // the normalized finite numbers also bounds the size of each bigint.
        if (op === "sum" || op === "avg") {
          const [mantissa, exp = "0"] = String(v).split("e");
          const places = (mantissa.split(".")[1]?.length ?? 0) - Number(exp);
          if (places > scale) {
            units *= 10n ** BigInt(places - scale);
            scale = places;
          }
          units += BigInt(mantissa.replace(".", "")) * 10n ** BigInt(scale - places);
        }
        min = Math.min(min, v);
        max = Math.max(max, v);
      }
      if (op === "count") return n;
      if (!n) return null;
      if (op === "min") return min;
      if (op === "max") return max;
      if (op === "avg") { units = units * 10n ** 24n / BigInt(n); scale += 24; }
      const value = Number(units + "e-" + scale);
      if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) throw new Error("统计结果超出安全数值范围。");
      return value;
    });
    rows.push([...JSON.parse(key), ...values]);
  }
  return { headers, rows };
}

function query(table: Table, q: Query) {
  const filters = (q.filter ?? []).map(f => ({ ...f, i: index(table.headers, f.column) }));
  const selected = table.rows.filter(row => filters.every(({ i, value, op }) => {
    const cell = row[i];
    const text = String(cell ?? "");
    if (op === "contains") return text.includes(String(value));
    if (op === "eq" || op === "ne") return (text === String(value)) === (op === "eq");
    if (cell === null || cell === "") return false;
    if (typeof value === "number" && number(cell) === undefined) throw new Error(table.headers[i] + " 包含非数值。");
    const cmp = compare(cell, value);
    return op === "gt" ? cmp > 0 : op === "gte" ? cmp >= 0 : op === "lt" ? cmp < 0 : cmp <= 0;
  }));
  let result: Table = { headers: table.headers, rows: selected };
  let grandTotal: Record<string, Cell> | undefined;
  if (q.groupBy || q.metrics) {
    // Recompute over matching source rows, never average group averages.
    const all = aggregate(result, { ...q, groupBy: undefined });
    grandTotal = record(all.headers, all.rows[0]);
    result = q.groupBy ? aggregate(result, q) : all;
  }
  if (q.secondSortBy && !q.sortBy) throw new Error("请同时指定主排序列 sortBy。");
  if (q.sortBy) {
    const i = index(result.headers, q.sortBy);
    const j = q.secondSortBy ? index(result.headers, q.secondSortBy) : undefined;
    result.rows.sort((a, b) => compare(a[i], b[i]) * (q.descending ? -1 : 1)
      || (j === undefined ? 0 : compare(a[j], b[j])));
  }
  if (q.columns) {
    const indices = q.columns.map(name => index(result.headers, name));
    result = { headers: q.columns, rows: result.rows.map(row => indices.map(i => row[i])) };
  }
  return { ...result, matched: selected.length, grandTotal };
}

function csvText(cell: Cell) {
  const text = String(cell ?? "");
  // Keep formulas in untrusted cells inert when the export is opened in Excel.
  return /^[\s\uFEFF]*[=+\-@＝＋－＠]/.test(text) && number(cell) === undefined ? "'" + text : text;
}

function record(headers: string[], row: Cell[]) {
  return Object.fromEntries(headers.map((h, i) => [h, row[i]]));
}

function exportTable({ headers, rows }: Table, format: "csv" | "json"): DataFile {
  if (format === "json") {
    // Bound repeated key expansion before materializing the output array.
    if (Buffer.byteLength(JSON.stringify(headers)) * rows.length > 8_000_000) throw new Error("导出过大，请缩小范围。");
    const json = JSON.stringify(rows.map(row => record(headers, row)));
    const bytes = Buffer.from(json);
    if (JSON.stringify(JSON.parse(decodeText(bytes))) !== json) throw new Error("JSON 回读校验失败。");
    return { bytes, mimeType: "application/json", name: "分析结果.json" };
  }
  const cells = [headers, ...rows].map(row => row.map(csvText));
  const text = cells.map(row => row.map(s => '"' + s.replaceAll('"', '""') + '"').join(",")).join("\r\n");
  const bytes = Buffer.from("\uFEFF" + text + "\r\n");
  const restored = csvRows(decodeText(bytes));
  if (restored.length !== cells.length || restored.some((row, i) =>
    row.length !== cells[i].length || row.some((cell, j) => cell !== cells[i][j]))) {
    throw new Error("CSV 回读校验失败。");
  }
  return { bytes, mimeType: "text/csv", name: "分析结果.csv" };
}

async function exportResult(result: ReturnType<typeof query>, q: Query) {
  if (q.includeTotal && (q.export !== "xlsx" || !q.groupBy)) {
    throw new Error("includeTotal 仅用于分组导出的 XLSX。");
  }
  if (!q.export) return;
  if (q.export !== "xlsx") {
    const file = exportTable(result, q.export);
    if (q.name) {
      const stem = Array.from(q.name.replace(/\.(xlsx|json|csv)$/i, "").replace(/[^\p{L}\p{N} _-]/gu, "_"))
        .slice(0, 56).join("").trim();
      if (stem && !/^(?:con|prn|aux|nul|com\d|lpt\d)$/i.test(stem)) file.name = stem + "." + q.export;
    }
    return file;
  }
  const { headers, rows, grandTotal } = result;
  const values = [headers, ...rows];
  if (q.includeTotal && grandTotal) {
    const label = headers.find(h => q.groupBy?.includes(h));
    if (!label || !headers.some(h => Object.hasOwn(grandTotal, h))) throw new Error("合计行需导出分组列和统计列。");
    values.push(headers.map(h => h === label ? "合计" : Object.hasOwn(grandTotal, h) ? grandTotal[h] : ""));
  }
  const output = values.map(row => row.map(v =>
    typeof v === "string" ? v.replace(/\r\n?/g, "\n").replace(/\t/g, "  ") : v ?? ""));
  const office = await createOffice({
    format: "xlsx", name: q.name, title: "分析结果", sections: [{ heading: "分析结果", rows: output }],
  });
  const restored = await workbook(office.bytes);
  if (JSON.stringify(restored.rows) !== JSON.stringify(output)) throw new Error("工作簿回读校验失败。");
  return office;
}

export async function analyze(file: DataFile, q: Query) {
  const { headers, rows, ...meta } = await loadTable(file, q.sheet);
  const result = query({ headers, rows }, q);
  const start = q.offset ?? 0;
  const preview: Record<string, Cell>[] = [];
  let bytes = 0;
  for (const row of result.rows.slice(start, start + (q.limit ?? 10))) {
    const item = record(result.headers, row);
    if ((bytes += Buffer.byteLength(JSON.stringify(item))) > 5_000) break;
    preview.push(item);
  }
  const next = start + preview.length;
  const artifact = await exportResult(result, q);
  return {
    result: {
      ...meta, inputRows: rows.length, matched: result.matched, total: result.rows.length, grandTotal: result.grandTotal,
      columns: result.headers, rows: preview, offset: start,
      ...(next < result.rows.length ? (preview.length ? { nextOffset: next } : { note: "行过宽，请用 columns 缩小预览范围。" }) : {}),
      ...(artifact ? { verified: true, exported: result.rows.length, ...(q.includeTotal ? { totalRow: true } : {}) } : {}),
    },
    artifact,
  };
}
