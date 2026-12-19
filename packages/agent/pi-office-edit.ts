import { posix } from "node:path";
import { arr, compile, int, obj, opt, str } from "@earendil-works/pi-schema";
import { SaxesParser } from "saxes";
import { imageSize } from "image-size";
import { createZipArchiveAsync, extractZipArchiveAsync } from "./ktool-zip.ts";
import type { DataFile } from "./pi-data-documents.ts";
import type { McpToolDescriptor } from "./mcp/types.ts";

const schema = obj({
  id: str({ minLength: 1, maxLength: 256 }), name: opt(str({ maxLength: 180 })),
  replacements: arr(obj({
    find: str({ minLength: 1, maxLength: 500 }), replace: str({ maxLength: 2_000 }),
    count: opt(int({ minimum: 1, maximum: 10_000 })),
  }), { minItems: 1, maxItems: 24 }),
});
const validator = compile(schema);
export const editTool: McpToolDescriptor = {
  name: "edit_document", inputSchema: schema,
  description: "编辑附件副本，保留原件。按原文同时替换 Word 正文、PPT 幻灯片中的段内文字或 Excel 所有文本单元格。可跨文本样式，新增文字沿用首字样式。count 可指定预期次数。不支持公式、外链或宏。",
};

const extensions = {
  docx: ["word/document.xml", "wordprocessingml.document"],
  pptx: ["ppt/presentation.xml", "presentationml.presentation"],
  xlsx: ["xl/workbook.xml", "spreadsheetml.sheet"],
};
type Format = keyof typeof extensions;
const mimeBase = "application/vnd.openxmlformats-officedocument.";
const ns = "http://schemas.openxmlformats.org/";
const limits = { maxFiles: 1_500, maxSingleFileBytes: 12 * 1024 ** 2, maxTotalBytes: 32 * 1024 ** 2 };
const unsupported = () => { throw new Error("该文件含不支持的格式、公式、外链或活动内容，无法保留原格式编辑。"); };

const allowed = {
  docx: /^word\/(document|styles|stylesWithEffects|numbering|fonts?|fontTable|settings|webSettings|footnotes|endnotes|header\d+|footer\d+|theme\/theme\d+)\.xml$/,
  pptx: /^ppt\/(presentation|presProps|viewProps|tableStyles|slides\/slide\d+|slideMasters\/slideMaster\d+|slideLayouts\/slideLayout\d+|notesMasters\/notesMaster\d+|notesSlides\/notesSlide\d+|theme\/theme\d+)\.xml$/,
  xlsx: /^xl\/(workbook|styles|sharedStrings|worksheets\/sheet\d+|theme\/theme\d+)\.xml$/,
};
const links = /^(officeDocument|core-properties|extended-properties|custom-properties|customXml|customXmlProps|thumbnail|styles|stylesWithEffects|numbering|fontTable|settings|webSettings|footnotes|endnotes|header|footer|theme|image|slideMaster|slideLayout|notesMaster|notesSlide|slide|presProps|viewProps|tableStyles|worksheet|sharedStrings)$/;
const inactiveOnly = /^(f|formula|formula1|formula2|definedName|connection|externalReference|hyperlink|control|object|oleObject|altChunk|subDoc|fldSimple|dataBinding|attachedTemplate|documentProtection|sheetProtection|del|ins|moveFrom|moveTo|rPh|hlinkClick|hlinkHover)$/i;

type Run = { open: number; start: number; end: number; text: string };
type Block = { runs: Run[]; shared?: number };
type Part = { xml: string; blocks: Block[] };

// This is a small allowlist of plain Office packages, not a general OOXML importer.
// Verify every part before making an editable copy. No external targets are fetched.
async function inspect(bytes: Buffer, format: Format) {
  if (bytes.length > 16 * 1024 ** 2) throw new Error("仅可编辑 16 MiB 以内的 Office 文档");
  const entries = await extractZipArchiveAsync(bytes, limits);
  const files = new Map(entries.map(({ name, data }) => [name, data]));
  const [main, type] = extensions[format];
  const parts = new Map<string, Part>();
  const references = new Map<number, number>();
  let declared = false, linked = false, strings = 0, runCount = 0;
  for (const [name, data] of files) {
    if (/^(docProps\/thumbnail|(word|ppt)\/media\/[\w.-]+)\.(png|jpe?g)$/i.test(name)) {
      const image = imageSize(data);
      if (!["png", "jpg"].includes(image.type || "") || image.width * image.height > 24_000_000) unsupported();
      continue;
    }
    const rels = name.endsWith(".rels");
    const source = name.replace(/(^|\/)_rels\/([^/]+\.xml)\.rels$/, "$1$2");
    const bibliography = format === "docx" && /^customXml\/item(Props)?\d+\.xml$/.test(source);
    if (!bibliography && !allowed[format].test(source) && !/^docProps\/(app|core|custom)\.xml$/.test(name) &&
        name !== "[Content_Types].xml" && name !== "_rels/.rels") unsupported();
    if (source !== name && !files.has(source)) unsupported();
    const body = name === "word/document.xml" || /^ppt\/slides\/slide\d+\.xml$/.test(name);
    const shared = name === "xl/sharedStrings.xml";
    const sheet = /^xl\/worksheets\/sheet\d+\.xml$/.test(name);
    const editable = body || shared || sheet;
    const textNs = ns + (format === "docx" ? "wordprocessingml/2006/main" :
      format === "pptx" ? "drawingml/2006/main" : "spreadsheetml/2006/main");
    const xml = new TextDecoder("utf-8", { fatal: true }).decode(data);
    const parser = new SaxesParser({ xmlns: true });
    const blocks: Block[] = [];
    let p: Block | undefined, current: Run | undefined;
    let depth = 0, sharedCell = false, capture: string | undefined;
    parser.on("doctype", unsupported);
    parser.on("processinginstruction", unsupported);
    parser.on("cdata", unsupported);
    parser.on("comment", () => { if (current) unsupported(); });
    parser.on("error", unsupported);
    parser.on("xmldecl", decl => { if (decl.encoding && !/^utf-8$/i.test(decl.encoding)) unsupported(); });
    parser.on("opentag", tag => {
      const { local, attributes: a, uri } = tag;
      if (++depth > 100 || current || capture !== undefined || inactiveOnly.test(local)) unsupported();
      if ((local === "workbookProtection" && Object.keys(a).length) || a["xml:base"] || a["xlink:href"]) unsupported();
      // The default blank bibliography exists in many otherwise plain Word documents.
      if (bibliography && !rels &&
          !(local === "Sources" && depth === 1 && uri === ns + "officeDocument/2006/bibliography" && tag.isSelfClosing) &&
          !(uri === ns + "officeDocument/2006/customXml" && /^(datastoreItem|schemaRefs|schemaRef)$/.test(local))) unsupported();
      if (rels) {
        if (uri !== ns + "package/2006/relationships" || (depth === 1 ? local !== "Relationships" : local !== "Relationship")) unsupported();
        if (local === "Relationship") {
          const target = a.Target?.value || "";
          const relation = a.Type?.value || "";
          const kind = relation.split("/").at(-1) || "";
          if (!/^http:\/\/schemas\.(openxmlformats\.org|microsoft\.com)\//.test(relation)) unsupported();
          if ((a.TargetMode && a.TargetMode.value !== "Internal") || !links.test(kind) ||
              !/^[\w./-]+$/.test(target) || target.startsWith("//")) unsupported();
          const resolved = target.startsWith("/") ? target.slice(1) : posix.join(name === "_rels/.rels" ? "." : posix.dirname(source), target);
          if (!files.has(resolved)) unsupported();
          if (name === "_rels/.rels" && kind === "officeDocument" && resolved === main) linked = true;
        }
      }
      if (name === "[Content_Types].xml") {
        const content = a.ContentType?.value ?? "";
        if (/macro|activex|vba|oleObject|external|package\.digital-signature/i.test(content)) unsupported();
        if (a.PartName?.value === "/" + main && content === mimeBase + type + ".main+xml") declared = true;
      }
      if (local === "instrText") {
        if (!/^word\/(header|footer)\d+\.xml$/.test(name)) unsupported();
        capture = "";
      }
      if (!editable || uri !== textNs) return;
      if (sheet && local === "c") sharedCell = a.t?.value === "s";
      if (sheet && sharedCell && local === "v") capture = "";
      if (local === "fld") unsupported();
      if ((body && local === "p") || (shared && local === "si") || (sheet && local === "is")) {
        if (p) unsupported();
        p = { runs: [], ...(shared ? { shared: strings++ } : {}) };
      }
      if (p && /^(br|tab|cr|drawing|sym|softHyphen|noBreakHyphen)$/.test(local)) {
        if (p.runs.length) blocks.push(p);
        p = { runs: [] };
      }
      if (local === "t" && p && !tag.isSelfClosing) {
        if (++runCount > 120_000) throw new Error("文档文本片段过多，请拆分。");
        current = { open: xml.lastIndexOf("<", parser.position - 1), start: parser.position, end: 0, text: "" };
      }
    });
    parser.on("text", text => {
      if (current) current.text += text;
      if (capture !== undefined) capture += text;
    });
    parser.on("closetag", ({ local, uri }) => {
      depth--;
      if (capture !== undefined) {
        if (local === "instrText") {
          if (!/^(PAGE|NUMPAGES)$/i.test(capture.trim())) unsupported();
        } else {
          if (!/^\d{1,7}$/.test(capture)) unsupported();
          const idx = Number(capture);
          references.set(idx, (references.get(idx) ?? 0) + 1);
        }
        capture = undefined;
      }
      if (!editable || uri !== textNs) return;
      if (local === "c") sharedCell = false;
      if (current) {
        current.end = xml.lastIndexOf("<", parser.position - 1);
        if (current.text) p!.runs.push(current);
        current = undefined;
      }
      if ((body && local === "p") || (shared && local === "si") || (sheet && local === "is")) {
        if (p?.runs.length) blocks.push(p);
        p = undefined;
      }
    });
    parser.write(xml).close();
    if (blocks.length) parts.set(name, { xml, blocks });
  }
  if (!declared || !linked || !files.has(main) || [...references.keys()].some(n => n >= strings)) unsupported();
  return { parts, files, references };
}

type Match = { start: number; end: number; value: string };

// Compute matches against the unmodified paragraph. A replacement uses the
// first matching run's style; unaffected text retains its original run.
function replaceRuns(block: Block, matches: Match[], patches: Map<Run, string>) {
  let index = 0, offset = 0;
  for (const run of block.runs) {
    if (index === matches.length) return;
    const limit = offset + run.text.length;
    let cursor = 0, out = "";
    while (index < matches.length && matches[index].start < limit) {
      const m = matches[index];
      if (m.start >= offset) out += run.text.slice(cursor, m.start - offset) + m.value;
      cursor = Math.min(run.text.length, m.end - offset);
      if (m.end > limit) break;
      index++;
    }
    if (cursor) patches.set(run, out + run.text.slice(cursor));
    offset = limit;
  }
}

function rewrite(xml: string, patches: Map<Run, string>, format: Format) {
  let cursor = 0;
  const fragments: string[] = [];
  for (const [run, value] of patches) {
    let open = xml.slice(run.open, run.start);
    if (format !== "pptx" && /^\s|\s$/.test(value) && !/xml:space\s*=/.test(open))
      open = open.slice(0, -1) + ' xml:space="preserve">';
    const encoded = value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    fragments.push(xml.slice(cursor, run.open), open, encoded);
    cursor = run.end;
  }
  fragments.push(xml.slice(cursor));
  const data = Buffer.from(fragments.join(""));
  if (data.length > limits.maxSingleFileBytes) throw new Error("替换后文件过大");
  return data;
}

export async function editDocument(args: Record<string, unknown>, read: (id: string) => Promise<DataFile>) {
  const parsed = validator.validate(args);
  if (!parsed.ok) throw new Error("编辑参数无效 " + parsed.errors[0].path);
  const { id, name, replacements } = parsed.value;
  const source = await read(id);
  const format = source.name.split(".").at(-1)?.toLowerCase() as Format;
  if (!Object.hasOwn(extensions, format)) throw new Error("仅可编辑标准 docx、pptx 或 xlsx 文件");
  for (const { find, replace } of replacements) {
    if (find === replace || /[\u0000-\u001f\ud800-\udfff\ufffe\uffff]/u.test(find + replace) ||
        /_x[0-9a-f]{4}_/i.test(replace)) throw new Error("请输入不含换行或控制字符且不同于原文的替换文字");
  }
  const { parts, files, references } = await inspect(source.bytes, format);
  const counts = replacements.map(() => 0);
  const expectedText = new Map<string, string>();
  let total = 0, growth = 0;
  for (const [path, part] of parts) {
    const patches = new Map<Run, string>();
    for (const block of part.blocks) {
      const weight = block.shared === undefined ? 1 : references.get(block.shared);
      if (!weight) continue;
      const text = block.runs.map(r => r.text).join("");
      const matches: Match[] = [];
      replacements.forEach(({ find, replace }, i) => {
        for (let at = text.indexOf(find); at !== -1; at = text.indexOf(find, at + find.length)) {
          if ((total += weight) > 10_000 || (growth += replace.length) > 500_000)
            throw new Error("替换次数或内容过多，请缩小范围");
          counts[i] += weight;
          matches.push({ start: at, end: at + find.length, value: replace });
        }
      });
      if (!matches.length) continue;
      matches.sort((a, b) => a.start - b.start);
      if (matches.some((m, i) => i > 0 && matches[i - 1].end > m.start))
        throw new Error("多条替换命中重叠文字，请分步编辑");
      if (format === "xlsx" && text.length + matches.reduce((d, m) => d + m.value.length - m.end + m.start, 0) > 32767)
        throw new Error("替换后单元格长度超出 Excel 上限");
      replaceRuns(block, matches, patches);
    }
    if (patches.size) {
      expectedText.set(path, part.blocks.map(b => b.runs.map(r => patches.get(r) ?? r.text).join("")).join(""));
      files.set(path, rewrite(part.xml, patches, format));
    }
  }
  counts.forEach((n, i) => {
    const expected = replacements[i].count;
    if (!n || (expected !== undefined && expected !== n))
      throw new Error(`第 ${i + 1} 项实际匹配 ${n} 次，未生成副本。请核对原文和预期次数。`);
  });
  const bytes = await createZipArchiveAsync([...files].map(([name, data]) => ({ name, data })));
  const verified = await inspect(bytes, format);
  if (verified.files.size !== files.size || [...files].some(([name, data]) => !verified.files.get(name)?.equals(data)))
    throw new Error("编辑后的文档回读校验失败");
  for (const [path, expected] of expectedText) {
    const actual = verified.parts.get(path)?.blocks.map(b => b.runs.map(r => r.text).join("")).join("") ?? "";
    if (actual !== expected) throw new Error("副本正文与预计替换结果不符");
  }
  const base = name || source.name.replace(/\.[^.]+$/, "") + "-修订";
  const stem = base.replace(/\.(docx|pptx|xlsx)$/i, "").trim();
  if (!stem || /[<>:"/\\|?*\x00-\x1f\u202a-\u202e\u2066-\u2069]|^[.]|[. ]$/.test(stem) ||
      /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(stem) || Buffer.byteLength(stem) > 230)
    throw new Error("请提供不含路径的有效文件名");
  return {
    name: stem + "." + format, bytes, mimeType: mimeBase + extensions[format][1],
    verification: { check: "structure", format, replacements: total, counts },
  };
}
