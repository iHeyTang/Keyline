import test from "node:test";
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";
import { createZipArchive } from "./ktool-zip.ts";
import { readTableWorkbook, extractToolTables, pdfTableText } from "./table-workbook.ts";
import { tableText } from "./table-layout.ts";

function workbook(value) {
  const files = {
    "xl/workbook.xml": '<workbook><sheet name="说明" r:id="n"/><sheet name="隐藏" state="veryHidden" r:id="x"/><sheet name="采购" r:id="p"/></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="n" Target="worksheets/n.xml"/><Relationship Id="x" Target="worksheets/x.xml"/><Relationship Id="p" Target="worksheets/p.xml"/></Relationships>',
    "xl/worksheets/n.xml": '<worksheet><row><c t="inlineStr"><t>说明文字</t></c></row></worksheet>',
    "xl/worksheets/x.xml": '<worksheet><row><c t="inlineStr"><t>忽略隐藏列</t></c></row></worksheet>',
    "xl/worksheets/p.xml": '<worksheet><row r="3"><c t="inlineStr"><t>供应商</t></c><c t="inlineStr"><t>数量</t></c></row><row r="5"><c t="inlineStr"><t>甲"乙</t></c><c><f>2+4</f>'+value+'</c></row></worksheet>',
  };
  return createZipArchive(Object.entries(files).map(([name,xml])=>({ name, data:Buffer.from(xml) })));
}

test("Scheduled and interactive XLSX reads agree on sheets, source lines and cached formulas", async () => {
  const bytes = workbook("<v>6</v>");
  const result = await readTableWorkbook(bytes);
  assert.deepEqual(result, [
    {name:"说明",text:"说明文字"},
    {name:"采购",text:'\t\n\t\n供应商\t数量\n\t\n"甲""乙"\t6',formulas:1},
  ]);
  assert.deepEqual(await extractToolTables({format:"xlsx",base64:Buffer.from(bytes).toString("base64")}),result);
  await assert.rejects(readTableWorkbook(workbook("")),/未缓存/);
  await assert.rejects(readTableWorkbook(Buffer.from("broken")),/损坏/);
});

test("Text PDF keeps page order and leaves scanned pages for local OCR", async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage();
  for (const [text,x,y] of [["3",160,330],["SKU",30,380],["Mug",30,331],["Stock",160,380]]) {
    page.drawText(text,{x,y,size:18});
  }
  doc.addPage();
  const read = async () => extractToolTables({format:"pdf",base64:Buffer.from(await doc.save()).toString("base64")});
  assert.deepEqual(await read(),[{name:"第 1 页",text:"SKU\tStock\nMug\t3"},{name:"第 2 页",text:""}]);
  while (doc.getPageCount()<21) doc.addPage();
  await assert.rejects(read(),/20 页/);
});

test("Vision boxes are grouped by physical location, with normal spaces retained", () => {
  const box = (text,x,y,width) => ({ text,x,y,width,height:18 });
  assert.equal(tableText([box("A",47,90,10),box("24",150,91,21),box("SKU",10,90,32),
    box("商品",10,130,40),box("件数",147,130,40)]),"商品\t件数\nSKU A\t24");
});

test("macOS PDF radical glyphs map to business headers without normalizing SKU text", () => {
  assert.equal(pdfTableText([{text:"⻔店 ⻄湖 ⻢克杯 ①Ａ",x:1,y:1,width:25,height:12}]),"门店 西湖 马克杯 ①Ａ");
});
