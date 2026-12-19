import assert from "node:assert/strict";
import test from "node:test";
import { compile } from "@earendil-works/pi-schema";
import { unzipSync } from "fflate";
import { PNG } from "pngjs";
import { createOffice, officeTools } from "./pi-office.ts";
import { extractDocument, workbook } from "./pi-data-documents.ts";

const rows = [["类别", "注册", "已达标"], ["搜索 & 邀请", 120, true], ["=1+2", 9.5, false]];
const chart = PNG.sync.write({ width: 2, height: 1, data: Buffer.from([4, 100, 100, 255, 99, 22, 22, 255]) });
const input = { title: "四月 <新增> & 留存", sections: [{ heading: "运营目标", rows }] };

test("create_document round-trips a typed and filtered Excel workbook without evaluating cell text", async () => {
  const args = { ...input, name: "../工作表.xlsx", format: "xlsx", sections: [...input.sections, ...input.sections] };
  const modelCall = compile(officeTools[0].inputSchema, { coerce: true }).parse(args);
  assert.deepEqual(modelCall.value, args);
  const result = await createOffice(modelCall.value);
  assert.doesNotMatch(result.name, /[/\\]/);
  assert.equal(result.verification.sheets, 2);
  const book = await workbook(result.bytes);
  assert.deepEqual(book.rows, rows);
  assert.equal(book.formulas, 0);
  assert.deepEqual(book.sheets, ["运营目标", "运营目标 2"]);
  const xml = Buffer.from(unzipSync(result.bytes)["xl/worksheets/sheet1.xml"]).toString();
  assert.match(xml, /autoFilter ref="A1:C3"/);
  assert.match(xml, /state="frozen"/);
});

for (const format of ["docx", "pptx", "pdf"]) {
  test(`create_document reopens ${format} with searchable text, a table, and a scoped image`, async () => {
    const latin = format === "pdf" && !["darwin", "win32"].includes(process.platform);
    const title = latin ? "Sales & registration" : input.title;
    const text = latin ? "Sales targets" : "注册目标";
    const data = latin ? [["Sales", "Units"], ["Test", 120]] : rows;
    const args = { title, format, sections: [{ text, rows: data }, { imageArtifactId: "shot" }] };
    const opened = [];
    const doc = await createOffice(args, { readImage: async id => { opened.push(id); return chart; } });
    assert.deepEqual(opened, ["shot"]);
    assert.equal(doc.name.endsWith("." + format), true);
    assert.equal(doc.verification.images, 1);
    assert.equal(doc.verification.rows, data.length);
    const result = await extractDocument(doc);
    assert.ok(result.text.includes(title), result.text);
    assert.ok(result.text.includes(text), result.text);
    assert.match(result.text, /120/);
    if (format === "pptx") assert.equal(result.pages, 2);
    if (format === "pdf") assert.equal(result.pages, doc.verification.pages);
  });
}

test("large tables paginate with a repeated header and preserve the last row", async () => {
  for (const format of ["pptx", "pdf"]) {
    const data = [["Name", "Amount"], ...Array.from({ length: 50 }, (_, i) => ["Item" + i, i])];
    const doc = await createOffice({ title: "Progress", format, sections: [{ rows: data }] });
    const out = await extractDocument(doc);
    assert.ok(out.pages > 1);
    assert.equal(out.text.match(/Amount/g)?.length, out.pages);
    assert.match(out.text, /Item49/);
  }
});

test("create_document rejects unreadable images, invalid tables and malformed or oversized content", async () => {
  for (const invalid of [
    { format: "html" }, { title: "bad\u0001data" }, { sections: [] },
    { sections: [{ rows: [["a"], [1, 2]] }] }, { sections: [{ rows: [[NaN]] }] },
    { sections: [{ rows: [[{ formula: "1+1" }]] }] }, { sections: [{ text: "A".repeat(24001) }] },
  ]) await assert.rejects(createOffice({ ...input, format: "docx", ...invalid }));
  const image = { title: "Scoped image", format: "docx", sections: [{ imageArtifactId: "outside" }] };
  await assert.rejects(createOffice(image), /无法访问/);
  await assert.rejects(createOffice(image, { readImage: () => { throw Error("outside scope"); } }), /outside scope/);
  await assert.rejects(createOffice(image, { readImage: () => Buffer.from("not an image") }));
  await assert.rejects(createOffice({ ...image, format: "xlsx" }), /Excel/);
});
