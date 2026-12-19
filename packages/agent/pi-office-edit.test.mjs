import test from "node:test";
import assert from "node:assert/strict";
import { Document, Packer, Paragraph, TextRun } from "docx";
import { strToU8, unzipSync, zipSync } from "fflate";
import { createOffice } from "./pi-office.ts";
import { editDocument } from "./pi-office-edit.ts";
import { extractDocument, workbook } from "./pi-data-documents.ts";

const args = {
  id: "granted",
  replacements: [{ find: "A & B", replace: "B < C", count: 1 }, { find: "B < C", replace: "完成", count: 1 }],
};
const original = format => createOffice({ title: "工作报告", format, sections: [{ rows: [["状态", "数量"], ["A & B", 100], ["B < C", 50]] }] });

for (const format of ["docx", "pptx", "xlsx"]) {
  test("edit_document applies simultaneous literal replacements to a separate " + format + " copy", async () => {
    const input = await original(format);
    const before = Buffer.from(input.bytes);
    const out = await editDocument(args, async id => {
      assert.equal(id, args.id);
      return input;
    });
    assert.equal(out.name, "工作报告-修订." + format);
    assert.equal(out.mimeType, input.mimeType);
    assert.deepEqual(out.verification.counts, [1, 1]);
    assert.deepEqual(input.bytes, before);
    const { text } = await extractDocument(out);
    assert.match(text, /B < C/);
    assert.match(text, /完成/);
    assert.doesNotMatch(text, /A & B/);
    if (format === "xlsx") {
      assert.deepEqual((await workbook(out.bytes)).rows[1], ["B < C", 100]);
    }
    const prior = unzipSync(before), after = unzipSync(out.bytes);
    const changed = Object.keys(prior).filter(path => !path.endsWith("/") && !Buffer.from(prior[path]).equals(after[path]));
    assert.equal(changed.length, 1);
  });
}

test("edit_document spans Word text runs and retains the untouched style and suffix", async () => {
  const bytes = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph({
    children: [new TextRun("标题 A "), new TextRun({ text: "&", bold: true }),
      new TextRun({ text: " B 正文", italics: true }), new TextRun("B < C")],
  })] }] }));
  const out = await editDocument(args, async () => ({ name: "draft.docx", bytes }));
  assert.equal((await extractDocument(out)).text, "标题 B < C 正文完成");
  assert.match(Buffer.from(unzipSync(out.bytes)["word/document.xml"]).toString(), /<w:i\/>.* 正文/);
});

test("edit_document validates source permissions and occurrence counts before delivery", async () => {
  const file = await original("docx");
  await assert.rejects(editDocument(args, async () => { throw Error("outside grant"); }), /outside grant/);
  await assert.rejects(editDocument({ ...args, name: "../result.docx" }, async () => file), /文件名/);
  for (const replacements of [
    [{ find: "missing", replace: "text" }], [{ find: "状态", replace: "text", count: 2 }],
    [{ find: "状态", replace: "text" }, { find: "态", replace: "text" }],
  ]) await assert.rejects(editDocument({ ...args, replacements }, async () => file), /重叠|实际匹配/);
});

test("edit_document rejects extensions, external targets, formulas, unsafe XML and extra binaries", async () => {
  const file = await original("xlsx");
  await assert.rejects(editDocument(args, async () => ({ ...file, name: "other.xlsm" })), /仅可编辑/);
  for (const alter of [
    files => files["xl/vbaProject.bin"] = strToU8("unexpected"),
    files => files["xl/printerSettings/printerSettings1.bin"] = strToU8("unexpected"),
    files => replace(files, "_rels/.rels", "Target=", 'TargetMode="External" Target='),
    files => replace(files, "xl/worksheets/sheet1.xml", "<v>100", "<f>50+50</f><v>100"),
    files => replace(files, "xl/worksheets/sheet1.xml", "<worksheet ", "<!DOCTYPE worksheet><worksheet "),
  ]) {
    const files = unzipSync(file.bytes);
    alter(files);
    await assert.rejects(editDocument(args, async () => ({ ...file, bytes: Buffer.from(zipSync(files)) })), /不支持/);
  }
  function replace(files, path, from, to) {
    files[path] = strToU8(Buffer.from(files[path]).toString().replace(from, to));
  }
});
