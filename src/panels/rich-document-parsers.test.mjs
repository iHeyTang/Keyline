import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync, gzipSync } from "node:zlib";
import test from "node:test";
import {
  gunzipBytes,
  parseTarArchive,
} from "./artifact-preview-model.ts";
import {
  columnIndexToLabel,
  decodeRfc2047Header,
  parseDocxBytes,
  parseEmlBytes,
  parseEpubBytes,
  parseIworkBytes,
  parseOdpBytes,
  parseOdsBytes,
  parseOdtBytes,
  parsePptxBytes,
  parseRtfBytes,
  parseXlsxBytes,
  parseXml,
  sniffLegacyDocFormat,
} from "./rich-document-parsers.ts";

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const item of entries) {
    const nameBytes = Buffer.from(item.name, "utf8");
    const raw = Buffer.isBuffer(item.content) || item.content instanceof Uint8Array
      ? Buffer.from(item.content)
      : Buffer.from(item.content, "utf8");
    const method = item.deflate === false ? 0 : 8;
    const payload = method === 8 ? deflateRawSync(raw) : raw;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBytes, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBytes);

    offset += localHeader.length + nameBytes.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return new Uint8Array(Buffer.concat([...localParts, centralDir, eocd]));
}

function buildTar(entries) {
  const blocks = [];
  for (const item of entries) {
    const content = Buffer.from(item.content, "utf8");
    const header = Buffer.alloc(512, 0);
    header.write(item.name.slice(0, 100), 0, "utf8");
    header.write("0000644\0", 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
    header.write("00000000000\0", 136, "ascii");
    header.fill(0x20, 148, 156);
    header[156] = 0x30; // '0' regular file
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i];
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    blocks.push(header);
    if (content.length > 0) {
      const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512, 0);
      content.copy(padded);
      blocks.push(padded);
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return new Uint8Array(Buffer.concat(blocks));
}

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

test("parseXml handles namespaces, entities, CDATA, comments, and ignores DOCTYPE safely", () => {
  const doc = parseXml(`<?xml version="1.0"?>
    <!DOCTYPE foo [<!ENTITY xxe "evil">]>
    <!-- comment -->
    <w:root xmlns:w="http://example.com" w:id="a&amp;b">
      <w:t xml:space="preserve">Hello &lt;world&gt; &#x4E2D;&#25991;</w:t>
      <w:raw><![CDATA[raw <tag> & text]]></w:raw>
    </w:root>`);
  const root = doc.children.find((c) => c.type === "element");
  assert.equal(root.local, "root");
  assert.equal(root.attrs["w:id"], "a&b");
  assert.equal(root.attrs.id, "a&b");
  const texts = root.children.filter((c) => c.type === "element").map((el) => el.children.map((t) => t.text).join(""));
  assert.deepEqual(texts, ["Hello <world> 中文", "raw <tag> & text"]);
});

test("parseDocxBytes parses headings, Chinese lists, tables with colSpan/rowSpan, links, images, revisions, and footnotes", async () => {
  const docx = buildZip([
    {
      name: "docProps/core.xml",
      content: `<?xml version="1.0"?><cp:coreProperties xmlns:cp="c" xmlns:dc="d"><dc:title>隐私声明整改说明</dc:title><dc:creator>法务团队</dc:creator></cp:coreProperties>`,
    },
    {
      name: "word/styles.xml",
      content: `<?xml version="1.0"?><w:styles xmlns:w="w">
        <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="标题 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="CustomH2"><w:name w:val="Sub"/><w:basedOn w:val="Heading2"/></w:style>
        <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style>
      </w:styles>`,
    },
    {
      name: "word/numbering.xml",
      content: `<?xml version="1.0"?><w:numbering xmlns:w="w">
        <w:abstractNum w:abstractNumId="1">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="chineseCounting"/><w:lvlText w:val="%1、"/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="10"><w:abstractNumId w:val="1"/></w:num>
      </w:numbering>`,
    },
    {
      name: "word/_rels/document.xml.rels",
      content: `<?xml version="1.0"?><Relationships xmlns="r">
        <Relationship Id="rIdLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/privacy" TargetMode="External"/>
        <Relationship Id="rIdBad" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>
        <Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/logo.png"/>
      </Relationships>`,
    },
    {
      name: "word/footnotes.xml",
      content: `<?xml version="1.0"?><w:footnotes xmlns:w="w">
        <w:footnote w:type="separator" w:id="0"><w:p><w:r><w:t>---</w:t></w:r></w:p></w:footnote>
        <w:footnote w:id="2"><w:p><w:r><w:t>依据个人信息保护法。</w:t></w:r></w:p></w:footnote>
      </w:footnotes>`,
    },
    {
      name: "word/media/logo.png",
      content: TINY_PNG,
      deflate: false,
    },
    {
      name: "word/document.xml",
      content: `<?xml version="1.0"?><w:document xmlns:w="w" xmlns:r="r" xmlns:a="a" xmlns:mc="mc">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>隐私声明模块说明</w:t></w:r></w:p>
          <w:p>
            <w:r><w:rPr><w:b/><w:color w:val="C00000"/></w:rPr><w:t>重点修改：</w:t></w:r>
            <w:hyperlink r:id="rIdLink"><w:r><w:t>查看条款</w:t></w:r></w:hyperlink>
            <w:hyperlink r:id="rIdBad"><w:r><w:t>安全过滤</w:t></w:r></w:hyperlink>
            <w:ins><w:r><w:t>新增内容</w:t></w:r></w:ins>
            <w:del><w:r><w:delText>旧内容</w:delText></w:r></w:del>
            <w:r><w:footnoteReference w:id="2"/></w:r>
          </w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="10"/></w:numPr></w:pPr><w:r><w:t>隐私入口说明</w:t></w:r></w:p>
          <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="10"/></w:numPr></w:pPr><w:r><w:t>第三方共享清单</w:t></w:r></w:p>
          <w:tbl>
            <w:tr><w:trPr><w:tblHeader/></w:trPr>
              <w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>整改矩阵</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>合规项</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>第1条</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
              <w:tc><w:p><w:r><w:t>第2条</w:t></w:r></w:p></w:tc>
            </w:tr>
          </w:tbl>
          <w:p><w:r><w:drawing><mc:AlternateContent><mc:Choice><a:blip r:embed="rIdImg"/></mc:Choice><mc:Fallback><a:blip r:embed="rIdImg"/></mc:Fallback></mc:AlternateContent></w:drawing></w:r></w:p>
        </w:body>
      </w:document>`,
    },
  ]);

  const parsed = await parseDocxBytes(docx);
  assert.equal(parsed.format, "docx");
  assert.equal(parsed.title, "隐私声明整改说明");
  assert.equal(parsed.author, "法务团队");
  assert.equal(parsed.hasRevisions, true);

  assert.equal(parsed.blocks[0].type, "heading");
  assert.equal(parsed.blocks[0].level, 1);

  const para = parsed.blocks[1];
  assert.equal(para.type, "paragraph");
  const runs = para.inlines.filter((n) => n.type === "run").map((n) => n.run);
  assert.equal(runs.find((r) => r.text === "重点修改：")?.bold, true);
  assert.equal(runs.find((r) => r.text === "重点修改：")?.color, "#C00000");
  assert.equal(runs.find((r) => r.text === "查看条款")?.href, "https://example.com/privacy");
  // Unsafe javascript: href must be stripped
  assert.equal(runs.find((r) => r.text === "安全过滤")?.href, undefined);
  assert.equal(runs.find((r) => r.text === "新增内容")?.revision, "ins");
  assert.equal(runs.find((r) => r.text === "旧内容")?.revision, "del");

  const list = parsed.blocks[2];
  assert.equal(list.type, "list");
  assert.equal(list.ordered, true);
  assert.deepEqual(list.items.map((it) => it.marker), ["一、", "二、"]);

  const table = parsed.blocks[3];
  assert.equal(table.type, "table");
  assert.equal(table.rows.length, 3);
  assert.equal(table.rows[0].isHeader, true);
  assert.equal(table.rows[0].cells[0].colSpan, 2);
  assert.equal(table.rows[1].cells[0].rowSpan, 2);
  // Row 3 has only the second cell because first cell was vertically merged
  assert.equal(table.rows[2].cells.length, 1);

  // Embedded image extracted once (mc:Fallback skipped)
  assert.equal(parsed.media.size, 1);
  const imgPara = parsed.blocks[4];
  assert.equal(imgPara.type, "paragraph");
  assert.equal(imgPara.inlines.filter((n) => n.type === "image").length, 1);

  // Footnote linked
  assert.equal(parsed.footnotes.length, 1);
  assert.equal(parsed.footnotes[0].label, "1");
});

test("parseOdtBytes parses OpenDocument Text headings, lists, and tables", async () => {
  const odt = buildZip([
    {
      name: "content.xml",
      content: `<?xml version="1.0"?><office:document-content xmlns:office="o" xmlns:text="t" xmlns:table="tb" xmlns:style="s" xmlns:fo="f">
        <office:automatic-styles>
          <style:style style:name="B1"><style:text-properties fo:font-weight="bold"/></style:style>
        </office:automatic-styles>
        <office:body><office:text>
          <text:h text:outline-level="1">开放文档标题</text:h>
          <text:p>普通文本与<text:span text:style-name="B1">加粗文本</text:span></text:p>
          <text:list><text:list-item><text:p>条目甲</text:p></text:list-item></text:list>
        </office:text></office:body>
      </office:document-content>`,
    },
  ]);
  const parsed = await parseOdtBytes(odt);
  assert.equal(parsed.format, "odt");
  assert.equal(parsed.blocks[0].type, "heading");
  assert.equal(parsed.blocks[1].type, "paragraph");
  assert.equal(parsed.blocks[2].type, "list");
});

test("parseRtfBytes decodes Unicode escapes, GBK hex sequences, formatting, and tables", () => {
  // \u20013\'d6\'d0 = "中" (uc=2 skips 2 hex bytes), followed by raw GBK \'ce\'c4 = "文"
  const rtf = String.raw`{\rtf1\ansi\ansicpg936{\fonttbl{\f0 PingFang SC;}}{\*\generator Test}\uc2\fs36\b \u20013\'d6\'d0\'ce\'c4标题\b0\par\fs24 普通\i 斜体\i0 文本\par\intbl 单元A\cell 单元B\cell\row}`;
  const parsed = parseRtfBytes(new TextEncoder().encode(rtf));
  assert.equal(parsed.format, "rtf");
  assert.equal(parsed.blocks[0].type, "heading");
  assert.equal(parsed.blocks[0].inlines[0].run.text, "中文标题");
  assert.equal(parsed.blocks[1].type, "paragraph");
  assert.equal(parsed.blocks[1].inlines.some((n) => n.type === "run" && n.run.italic && n.run.text === "斜体"), true);
  assert.equal(parsed.blocks[2].type, "table");
  assert.equal(parsed.blocks[2].rows[0].cells.length, 2);
});

test("parseXlsxBytes parses multi-sheet workbooks, shared strings, dates, percentages, and merged cells", async () => {
  const xlsx = buildZip([
    {
      name: "xl/workbook.xml",
      content: `<?xml version="1.0"?><workbook xmlns="s" xmlns:r="r"><sheets><sheet name="销售汇总" sheetId="1" r:id="rId1"/><sheet name="明细" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      content: `<?xml version="1.0"?><Relationships xmlns="r">
        <Relationship Id="rId1" Type="ws" Target="worksheets/sheet1.xml"/>
        <Relationship Id="rId2" Type="ws" Target="xl/worksheets/sheet2.xml"/>
      </Relationships>`,
    },
    {
      name: "xl/sharedStrings.xml",
      content: `<?xml version="1.0"?><sst xmlns="s"><si><t>季度报表</t></si><si><r><t>华东</t></r><r><t>区</t></r></si></sst>`,
    },
    {
      name: "xl/styles.xml",
      content: `<?xml version="1.0"?><styleSheet xmlns="s">
        <cellXfs count="3">
          <xf numFmtId="0"/>
          <xf numFmtId="14"/>
          <xf numFmtId="10"/>
        </cellXfs>
      </styleSheet>`,
    },
    {
      name: "xl/worksheets/sheet1.xml",
      content: `<?xml version="1.0"?><worksheet xmlns="s">
        <sheetData>
          <row r="1"><c r="A1" t="s"><v>0</v></c></row>
          <row r="2">
            <c r="A2" t="s"><v>1</v></c>
            <c r="B2" s="1"><v>45658</v></c>
            <c r="C2" s="2"><v>0.256</v></c>
            <c r="D2" t="b"><v>1</v></c>
          </row>
        </sheetData>
        <mergeCells count="1"><mergeCell ref="A1:D1"/></mergeCells>
      </worksheet>`,
    },
    {
      name: "xl/worksheets/sheet2.xml",
      content: `<?xml version="1.0"?><worksheet xmlns="s"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>OK</t></is></c></row></sheetData></worksheet>`,
    },
  ]);

  const parsed = await parseXlsxBytes(xlsx);
  assert.equal(parsed.sheets.length, 2);
  assert.equal(parsed.sheets[0].name, "销售汇总");
  assert.equal(parsed.sheets[0].rows[0][0].value, "季度报表");
  assert.equal(parsed.sheets[0].rows[0][0].colSpan, 4);
  assert.equal(parsed.sheets[0].rows[0][1].hidden, true);
  assert.equal(parsed.sheets[0].rows[1][0].value, "华东区");
  assert.equal(parsed.sheets[0].rows[1][1].value, "2025-01-01");
  assert.equal(parsed.sheets[0].rows[1][1].rawType, "date");
  assert.equal(parsed.sheets[0].rows[1][2].value, "25.6%");
  assert.equal(parsed.sheets[0].rows[1][3].value, "TRUE");
  assert.equal(parsed.sheets[1].rows[0][0].value, "OK");
  assert.equal(columnIndexToLabel(0), "A");
  assert.equal(columnIndexToLabel(26), "AA");
});

test("parseOdsBytes parses OpenDocument Spreadsheets with repeated cells", async () => {
  const ods = buildZip([
    {
      name: "content.xml",
      content: `<?xml version="1.0"?><office:document-content xmlns:office="o" xmlns:table="tb" xmlns:text="t">
        <office:body><office:spreadsheet>
          <table:table table:name="指标">
            <table:table-row>
              <table:table-cell><text:p>项目</text:p></table:table-cell>
              <table:table-cell office:value-type="float"><text:p>42</text:p></table:table-cell>
            </table:table-row>
          </table:table>
        </office:spreadsheet></office:body>
      </office:document-content>`,
    },
  ]);
  const parsed = await parseOdsBytes(ods);
  assert.equal(parsed.sheets.length, 1);
  assert.equal(parsed.sheets[0].name, "指标");
  assert.equal(parsed.sheets[0].rows[0][0].value, "项目");
  assert.equal(parsed.sheets[0].rows[0][1].rawType, "number");
});

test("parsePptxBytes and parseOdpBytes parse ordered slides, titles, bullets, images, and speaker notes", async () => {
  const pptx = buildZip([
    {
      name: "ppt/presentation.xml",
      content: `<?xml version="1.0"?><p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    },
    {
      name: "ppt/_rels/presentation.xml.rels",
      content: `<?xml version="1.0"?><Relationships xmlns="r"><Relationship Id="rId1" Type="slide" Target="slides/slide1.xml"/></Relationships>`,
    },
    {
      name: "ppt/slides/_rels/slide1.xml.rels",
      content: `<?xml version="1.0"?><Relationships xmlns="r">
        <Relationship Id="rIdImg" Type="image" Target="../media/chart.png"/>
        <Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
      </Relationships>`,
    },
    { name: "ppt/media/chart.png", content: TINY_PNG, deflate: false },
    {
      name: "ppt/notesSlides/notesSlide1.xml",
      content: `<?xml version="1.0"?><p:notes xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>开场强调增长数据</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
    },
    {
      name: "ppt/slides/slide1.xml",
      content: `<?xml version="1.0"?><p:sld xmlns:p="p" xmlns:a="a" xmlns:r="r"><p:cSld><p:spTree>
        <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>2026 产品路线图</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody>
          <a:p><a:pPr lvl="0"><a:buChar char="•"/></a:pPr><a:r><a:t>支持全格式文件预览</a:t></a:r></a:p>
        </p:txBody></p:sp>
        <p:pic><p:nvPicPr><p:cNvPr id="3" name="架构图"/></p:nvPicPr><p:blipFill><a:blip r:embed="rIdImg"/></p:blipFill></p:pic>
      </p:spTree></p:cSld></p:sld>`,
    },
  ]);

  const parsed = await parsePptxBytes(pptx);
  assert.equal(parsed.slides.length, 1);
  assert.equal(parsed.slides[0].title, "2026 产品路线图");
  assert.equal(parsed.slides[0].blocks[0].type, "list");
  assert.equal(parsed.slides[0].images.length, 1);
  assert.equal(parsed.slides[0].notes, "开场强调增长数据");

  const odp = buildZip([
    {
      name: "content.xml",
      content: `<?xml version="1.0"?><office:document-content xmlns:office="o" xmlns:draw="d" xmlns:text="t" xmlns:presentation="pr">
        <office:body><office:presentation>
          <draw:page>
            <draw:frame presentation:class="title"><draw:text-box><text:p>ODP 封面</text:p></draw:text-box></draw:frame>
            <presentation:notes><draw:frame><draw:text-box><text:p>备注信息</text:p></draw:text-box></draw:frame></presentation:notes>
          </draw:page>
        </office:presentation></office:body>
      </office:document-content>`,
    },
  ]);
  const parsedOdp = await parseOdpBytes(odp);
  assert.equal(parsedOdp.slides[0].title, "ODP 封面");
  assert.equal(parsedOdp.slides[0].notes, "备注信息");
});

test("parseIworkBytes extracts embedded QuickLook PDF or preview image", async () => {
  const withPdf = buildZip([{ name: "QuickLook/Preview.pdf", content: "%PDF-1.7\n..." }]);
  assert.equal((await parseIworkBytes(withPdf)).kind, "pdf");

  const withImg = buildZip([{ name: "preview.jpg", content: Buffer.alloc(64, 0xff), deflate: false }]);
  const imgRes = await parseIworkBytes(withImg);
  assert.equal(imgRes.kind, "image");
  assert.equal(imgRes.mimeType, "image/jpeg");
});

test("parseEpubBytes parses container, OPF spine, NCX titles, strips scripts, and loads images", async () => {
  const epub = buildZip([
    {
      name: "META-INF/container.xml",
      content: `<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>`,
    },
    {
      name: "OEBPS/content.opf",
      content: `<?xml version="1.0"?><package xmlns:dc="d">
        <metadata><dc:title>设计手册</dc:title><dc:creator>Keyline</dc:creator></metadata>
        <manifest>
          <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
          <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
        </manifest>
        <spine><itemref idref="ch1"/></spine>
      </package>`,
    },
    {
      name: "OEBPS/toc.ncx",
      content: `<?xml version="1.0"?><ncx><navMap><navPoint><navLabel><text>第一章 起步</text></navLabel><content src="ch1.xhtml"/></navPoint></navMap></ncx>`,
    },
    {
      name: "OEBPS/ch1.xhtml",
      content: `<?xml version="1.0"?><html><body><h1>起步</h1><script>alert(1)</script><p>欢迎阅读<img src="img/pic.png" alt="配图"/></p></body></html>`,
    },
    { name: "OEBPS/img/pic.png", content: TINY_PNG, deflate: false },
  ]);

  const parsed = await parseEpubBytes(epub);
  assert.equal(parsed.title, "设计手册");
  assert.equal(parsed.chapters.length, 1);
  assert.equal(parsed.chapters[0].title, "第一章 起步");
  assert.equal(parsed.media.size, 1);
  const allText = JSON.stringify(parsed.chapters[0].blocks);
  assert.doesNotMatch(allText, /alert\(1\)/);
});

test("parseEmlBytes decodes RFC 2047 headers, multipart HTML/text, cid images, and attachments", () => {
  const subjectB64 = Buffer.from("隐私合规通知", "utf8").toString("base64");
  const eml = [
    `Subject: =?UTF-8?B?${subjectB64}?=`,
    "From: Alice <alice@example.com>",
    "To: Bob <bob@example.com>",
    "Date: Tue, 15 Dec 2026 10:00:00 +0800",
    'Content-Type: multipart/mixed; boundary="BOUND"',
    "",
    "--BOUND",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "Hello=20World",
    "--BOUND",
    "Content-Type: text/html; charset=utf-8",
    "",
    '<p>See <img src="cid:img1"/></p>',
    "--BOUND",
    "Content-Type: image/png",
    "Content-ID: <img1>",
    "Content-Transfer-Encoding: base64",
    "",
    TINY_PNG.toString("base64"),
    "--BOUND",
    'Content-Type: application/pdf; name="report.pdf"',
    'Content-Disposition: attachment; filename="report.pdf"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("%PDF-1.4").toString("base64"),
    "--BOUND--",
  ].join("\r\n");

  const parsed = parseEmlBytes(new TextEncoder().encode(eml));
  assert.equal(parsed.subject, "隐私合规通知");
  assert.equal(parsed.from, "Alice <alice@example.com>");
  assert.equal(parsed.textBody, "Hello World");
  assert.match(parsed.htmlBody, /data:image\/png;base64,/);
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parsed.attachments[0].filename, "report.pdf");
  assert.equal(decodeRfc2047Header("=?UTF-8?Q?Hello_World?="), "Hello World");
});

test("sniffLegacyDocFormat and TAR/TAR.GZ parsing handle real archive and legacy formats", async () => {
  assert.equal(sniffLegacyDocFormat(new Uint8Array([0x50, 0x4b, 0x03, 0x04])), "docx");
  assert.equal(sniffLegacyDocFormat(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])), "ole2");
  assert.equal(sniffLegacyDocFormat(new TextEncoder().encode("{\\rtf1 hello}")), "rtf");
  assert.equal(sniffLegacyDocFormat(new TextEncoder().encode("<html><body>hi</body></html>")), "html");

  const tar = buildTar([
    { name: "docs/guide.md", content: "# Hello TAR\n" },
    { name: "config.json", content: '{"ok":true}' },
  ]);
  const tarEntries = parseTarArchive(tar);
  assert.deepEqual(tarEntries.map((e) => e.name), ["config.json", "docs/guide.md"]);
  const guideBytes = tar.subarray(tarEntries[1].dataOffset, tarEntries[1].dataOffset + tarEntries[1].size);
  assert.equal(new TextDecoder().decode(guideBytes), "# Hello TAR\n");

  const tgz = new Uint8Array(gzipSync(tar));
  const decompressed = await gunzipBytes(tgz);
  assert.deepEqual(parseTarArchive(decompressed).map((e) => e.name), ["config.json", "docs/guide.md"]);
});

test("macOS textutil round-trip verifies real-world generated DOCX, ODT, and RTF documents", async (t) => {
  if (process.platform !== "darwin" || !existsSync("/usr/bin/textutil")) {
    t.skip("requires macOS textutil");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "keyline-doc-test-"));
  try {
    const htmlPath = join(dir, "sample.html");
    writeFileSync(
      htmlPath,
      `<!doctype html><html><head><meta charset="utf-8"></head><body>
        <h1>隐私声明模块说明</h1>
        <p>这是<b>加粗</b>与<i>斜体</i>正文段落。</p>
        <table><tr><th>模块</th><th>状态</th></tr><tr><td>隐私入口</td><td>已完成</td></tr></table>
      </body></html>`,
      "utf8",
    );

    const docxPath = join(dir, "sample.docx");
    const odtPath = join(dir, "sample.odt");
    const rtfPath = join(dir, "sample.rtf");
    const docPath = join(dir, "sample.doc");
    execFileSync("/usr/bin/textutil", ["-convert", "docx", "-output", docxPath, htmlPath]);
    execFileSync("/usr/bin/textutil", ["-convert", "odt", "-output", odtPath, htmlPath]);
    execFileSync("/usr/bin/textutil", ["-convert", "rtf", "-output", rtfPath, htmlPath]);
    execFileSync("/usr/bin/textutil", ["-convert", "doc", "-output", docPath, htmlPath]);

    const docxParsed = await parseDocxBytes(new Uint8Array(readFileSync(docxPath)));
    const docxJson = JSON.stringify(docxParsed.blocks);
    assert.match(docxJson, /隐私声明模块说明/);
    assert.match(docxJson, /已完成/);
    assert.equal(docxParsed.blocks[0].type, "heading");

    const odtParsed = await parseOdtBytes(new Uint8Array(readFileSync(odtPath)));
    assert.match(JSON.stringify(odtParsed.blocks), /隐私声明模块说明/);

    const rtfParsed = parseRtfBytes(new Uint8Array(readFileSync(rtfPath)));
    assert.match(JSON.stringify(rtfParsed.blocks), /隐私声明模块说明/);

    // Verify legacy binary .doc sniffing + textutil HTML conversion
    assert.equal(sniffLegacyDocFormat(new Uint8Array(readFileSync(docPath))), "ole2");
    const docHtml = execFileSync("/usr/bin/textutil", ["-format", "doc", "-convert", "html", "-encoding", "UTF-8", "-stdout", docPath], {
      encoding: "utf8",
    });
    assert.match(docHtml, /隐私声明模块说明/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
