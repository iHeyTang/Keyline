import { arr, compile, int, obj, oneOf, opt, str, type Static } from "@earendil-works/pi-schema";
import { createZipArchiveAsync, extractZipArchiveAsync } from "./ktool-zip.ts";
import type { McpToolDescriptor } from "./mcp/types.ts";
import { extractDocument, type DataFile } from "./pi-data-documents.ts";
import { analyze, analyzeSchema, offset, source } from "./pi-data-table.ts";

const path = str({ minLength: 1, maxLength: 200 });
const documentSchema = obj({
  ...source, offset, limit: opt(int({ minimum: 1, maximum: 2_000 })),
  find: opt(str({ minLength: 1, maxLength: 160 })),
});
const organizeSchema = obj({
  name: opt(path),
  files: arr(obj({ ...source, path: opt(path), convert: opt(oneOf(["txt", "csv", "json"])) }),
    { minItems: 1, maxItems: 50 }),
});

export const dataTools: McpToolDescriptor[] = [
  {
    name: "read_document", inputSchema: documentSchema,
    description: "按附件或产物 id 提取 DOCX、PPTX、XLSX、PDF 文本层或 UTF-8 文本。offset 从 0 开始，find 定位原文，按 nextOffset 续读。XLSX 可指定 sheet 名。",
  },
  {
    name: "analyze_data", inputSchema: analyzeSchema,
    description: "分析 CSV/TSV、XLSX 首行表头或 JSON 对象数组。多条件交集，count 不带列统计行数。分组后排序，secondSortBy 并列按拼音升序。grandTotal 返回筛选后总计。export 导出全量结果并回读，name 文件名，分组 XLSX 可传 includeTotal 加合计行。",
  },
  {
    name: "organize_files", inputSchema: organizeSchema,
    description: "按附件 id 批量整理到新 ZIP 并回读校验。path 为包内相对路径，支持目录。convert 可提取全文 txt 或将表格转换为 csv/json，保留源文件。",
  },
];

const documents = compile(documentSchema);
const tables = compile(analyzeSchema);
const archives = compile(organizeSchema);
type Read = (id: string) => Promise<DataFile>;
type Response = { result: unknown; artifact?: DataFile };

function safePath(value: string) {
  const path = value.normalize("NFC");
  if (path.length > 200 || path.split("/").some(part => !part || part.startsWith(".")
      || /[. ]$|[\x00-\x1f\\:*?"<>|\u202a-\u202e\u2066-\u2069]/.test(part)
      || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)
      || Buffer.byteLength(part) > 240)) throw new Error("压缩包内只能使用安全的相对文件名。");
  return path;
}

async function organize(args: Static<typeof organizeSchema>, read: Read) {
  const entries: { name: string; data: Buffer }[] = [];
  const seen = new Set<string>();
  let size = 0;
  const name = safePath((args.name ?? "整理结果").replace(/\.zip$/i, "") + ".zip");
  if (name.includes("/")) throw new Error("ZIP 文件名不能含路径。");
  for (const { id, path, convert, sheet } of args.files) {
    const file = await read(id);
    let data = file.bytes;
    if (convert === "txt") data = Buffer.from((await extractDocument(file, sheet)).text);
    else if (convert) data = (await analyze(file, { id, sheet, export: convert })).artifact!.bytes;
    const out = safePath(path ?? (convert ? file.name.replace(/\.[^.]+$/, "") + "." + convert : file.name));
    const key = out.toLowerCase();
    if (convert && !key.endsWith("." + convert)) throw new Error("目标文件后缀和转换格式不一致。");
    if ([...seen].some(old => key === old || key.startsWith(old + "/") || old.startsWith(key + "/"))) {
      throw new Error("包内存在重复或冲突路径，请指定不同的 path。");
    }
    seen.add(key);
    if ((size += data.length) > 32 * 1024 ** 2) throw new Error("待打包内容超过 32 MiB，请分批。");
    entries.push({ name: out, data });
  }
  const bytes = await createZipArchiveAsync(entries);
  const reopened = await extractZipArchiveAsync(bytes);
  if (reopened.length !== entries.length || reopened.some((f, i) => f.name !== entries[i].name || !f.data.equals(entries[i].data))) {
    throw new Error("ZIP 回读校验失败。");
  }
  return {
    result: { verified: true, count: entries.length, paths: entries.map(e => e.name) },
    artifact: { bytes, name, mimeType: "application/zip" },
  };
}

// The host must enforce the grant for every read and publication. Do not accept
// a URL or filesystem path as a fallback for an unavailable artifact.
export async function runDataTool(name: string, args: Record<string, unknown>, read: Read): Promise<Response> {
  if (name === "read_document") {
    const q = documents.validate(args);
    if (!q.ok) throw new Error("文档参数无效 " + q.errors[0].path);
    const { id, offset = 0, limit = 1_200, sheet, find } = q.value;
    const { text, ...info } = await extractDocument(await read(id), sheet);
    const start = find ? text.indexOf(find, offset) : offset;
    if (start < 0) return { result: { ...info, length: text.length, found: false } };
    let end = start + limit;
    if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1])) end++;
    return { result: { ...info, length: text.length, offset: start, text: text.slice(start, end),
      ...(end < text.length ? { nextOffset: end } : {}) } };
  }
  if (name === "analyze_data") {
    const q = tables.validate(args);
    if (!q.ok) throw new Error("分析参数无效 " + q.errors[0].path);
    return analyze(await read(q.value.id), q.value);
  }
  if (name === "organize_files") {
    const q = archives.validate(args);
    if (!q.ok) throw new Error("整理参数无效 " + q.errors[0].path);
    return organize(q.value, read);
  }
  throw new Error("不支持此文件操作。");
}
