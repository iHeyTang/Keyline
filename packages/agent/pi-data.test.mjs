import test from "node:test";
import assert from "node:assert/strict";
import { runDataTool } from "./pi-data.ts";
import { createOffice } from "./pi-office.ts";
import { createZipArchive, extractZipArchive } from "./ktool-zip.ts";

function file(name, value) {
  return { name, mimeType: "application/octet-stream", bytes: Buffer.from(value) };
}

function from(files) {
  return (name, args) => runDataTool(name, args, async id => {
    if (!Object.hasOwn(files, id)) throw new Error("out of scope");
    return files[id];
  });
}

test("Pi data filters before grouping, sorts ties stably and exports the full result, not the preview", async () => {
  const execute = from({ orders: file("明细.csv",
    "\ufeff区域,单价,状态\r\n华东,0.1,已付\r\n华南,0.3,已付\r\n华东,0.2,已付\r\n华北,5,退款\r\n华北,0.4,已付\r\n") });
  const q = {
    id: "orders", filter: [{ column: "状态", op: "eq", value: "已付" }], groupBy: ["区域"],
    metrics: [{ op: "sum", column: "单价", as: "合计" }, { op: "avg", column: "单价", as: "均价" }, { op: "count" }],
    sortBy: "合计", descending: true, limit: 1, export: "json",
  };
  const { result, artifact } = await execute("analyze_data", q);
  assert.equal(result.matched, 4);
  assert.equal(result.total, 3);
  assert.equal(result.nextOffset, 1);
  assert.equal(result.verified, true);
  const rows = JSON.parse(artifact.bytes);
  assert.deepEqual(rows, [
    { 区域: "华北", 合计: 0.4, 均价: 0.4, count: 1 },
    { 区域: "华东", 合计: 0.3, 均价: 0.15, count: 2 },
    { 区域: "华南", 合计: 0.3, 均价: 0.3, count: 1 },
  ]);
  assert.deepEqual(result.rows, [rows[0]]);
  const next = await execute("analyze_data", { ...q, offset: result.nextOffset });
  assert.deepEqual(next.result.rows, [rows[1]]);
});

test("Pi data builds and reopens a grouped XLSX in one query with optional totals and a pinyin tie-break", async () => {
  const execute = from({ orders: file("订单.csv", "品种,金额\n绿茶,2\n绿茶,4\n红茶,6\n乌龙,10\n退款,-100\n") });
  const query = {
    id: "orders", filter: [{ column: "金额", op: "gt", value: 0 }], groupBy: ["品种"],
    metrics: [{ op: "sum", column: "金额", as: "营业额" }, { op: "avg", column: "金额", as: "均价" }, { op: "count" }],
    sortBy: "营业额", descending: true, secondSortBy: "品种", name: "茶叶月报.xlsx", export: "xlsx", limit: 1,
  };
  for (const includeTotal of [undefined, true]) {
    const { result, artifact } = await execute("analyze_data", includeTotal ? { ...query, includeTotal } : query);
    assert.equal(artifact.name, "茶叶月报.xlsx");
    assert.deepEqual(result.grandTotal, { 营业额: 22, 均价: 5.5, count: 4 });
    assert.equal(result.rows.length, 1);
    assert.equal(result.exported, 3);
    const { result: back } = await from({ report: artifact })("analyze_data", { id: "report" });
    assert.deepEqual(back.rows.map(row => row.品种), ["乌龙", "红茶", "绿茶", ...(includeTotal ? ["合计"] : [])]);
    if (includeTotal) assert.deepEqual(back.rows.at(-1), { 品种: "合计", ...result.grandTotal });
  }
});

test("Pi data exports safe quoted CSV from JSON and rejects unsupported or ambiguous tables", async () => {
  const rows = [{ code: "001", note: "甲,\"乙\"\n丙", cost: -18 }, { code: "002", note: " \t=1+1", cost: 2 }];
  const execute = from({
    json: file("notes.json", JSON.stringify(rows)), bad: file("x.csv", "a,a\n1,2"), invalid: file("y.tsv", "a\tb\n1\tbad"),
  });
  const csv = await execute("analyze_data", { id: "json", export: "csv" });
  assert.match(csv.artifact.bytes.toString(), /"甲,""乙""\n丙","-18"/);
  assert.match(csv.artifact.bytes.toString(), /"' \t=1\+1"/);
  await assert.rejects(execute("analyze_data", { id: "bad" }), /列名/);
  await assert.rejects(execute("analyze_data", { id: "invalid", metrics: [{ op: "avg", column: "b" }] }), /非数值/);
  await assert.rejects(execute("analyze_data", { id: "json", groupBy: ["不存在"] }), /未找到列/);
  await assert.rejects(execute("analyze_data", { id: "json", export: "js" }), /参数/);
});

test("Pi document extraction reads actual generated Office files and selectable PDF text; pagination preserves emoji", async () => {
  for (const format of ["docx", "pptx", "xlsx", "pdf"]) {
    const doc = await createOffice({
      title: "月度报告", format,
      sections: [{ heading: "华东", rows: [["订单", "数量"], ["春茶", 123]] },
        { heading: "华南", rows: [["订单", "数量"], ["秋茶", 43]] }],
    });
    const snapshot = Buffer.from(doc.bytes);
    const execute = from({ doc });
    const first = await execute("read_document", { id: "doc" });
    assert.match(first.result.text, /春茶/);
    if (format === "xlsx") {
      assert.deepEqual(first.result.sheets, ["华东", "华南"]);
      const data = await execute("analyze_data", { id: "doc", sheet: "华南" });
      assert.deepEqual(data.result.rows, [{ 订单: "秋茶", 数量: 43 }]);
    } else assert.match(first.result.text, /秋茶/);
    assert.deepEqual(doc.bytes, snapshot);
  }
  const execute = from({ text: file("tip.txt", "前文😀正文") });
  const first = await execute("read_document", { id: "text", find: "😀", limit: 1 });
  assert.equal(first.result.text, "😀");
  const rest = await execute("read_document", { id: "text", offset: first.result.nextOffset });
  assert.equal(rest.result.text, "正文");
});

test("Pi workbook extraction respects relationship order, rich shared strings, sparse columns and cached formulas", async () => {
  const make = formula => file("示例.xlsx", createZipArchive([
    { name: "xl/workbook.xml", data: Buffer.from('<workbook><sheet name="发货" r:id="s5"/></workbook>') },
    { name: "xl/_rels/workbook.xml.rels", data: Buffer.from('<Relationships><Relationship Id="s5" Target="/xl/worksheets/sheet6.xml"/></Relationships>') },
    { name: "xl/sharedStrings.xml", data: Buffer.from("<sst><si><r><t>产</t></r><r><t>品</t></r></si></sst>") },
    { name: "xl/worksheets/sheet6.xml", data: Buffer.from('<worksheet><row><c t="s"><v>0</v></c><c t="inlineStr"><t>备注</t></c><c t="inlineStr"><t>箱</t></c></row>' +
      '<row><c t="inlineStr"><t>样品</t></c><c r="C2"><f>2+2</f>' + formula + '</c></row></worksheet>') },
  ]));
  const execute = from({ good: make("<v>4</v>"), bad: make("") });
  const { result } = await execute("analyze_data", { id: "good" });
  assert.deepEqual(result.rows, [{ 产品: "样品", 备注: null, 箱: 4 }]);
  assert.equal(result.formulas, 1);
  await assert.rejects(execute("analyze_data", { id: "bad" }), /未缓存/);
});

test("Pi workbook returns styled dates in ISO order and leaves ordinary numbers alone", async () => {
  const days = file("订单.xlsx", createZipArchive([
    { name: "xl/workbook.xml", data: Buffer.from('<workbook><sheet name="发货" r:id="s1"/></workbook>') },
    { name: "xl/_rels/workbook.xml.rels", data: Buffer.from('<Relationships><Relationship Id="s1" Target="worksheets/a.xml"/></Relationships>') },
    { name: "xl/styles.xml", data: Buffer.from('<styleSheet><numFmt numFmtId="166" formatCode="yyyy-mm-dd"/><cellXfs><xf numFmtId="0"/><xf numFmtId="166"/></cellXfs></styleSheet>') },
    { name: "xl/worksheets/a.xml", data: Buffer.from('<worksheet><row><c t="inlineStr"><t>日期</t></c><c t="inlineStr"><t>数</t></c></row>' +
      '<row><c s="1"><v>45292.5</v></c><c><v>45292.5</v></c></row></worksheet>') },
  ]));
  const { result } = await from({ days })("analyze_data", { id: "days" });
  assert.deepEqual(result.rows, [{ 日期: "2024-01-01 12:00:00", 数: 45292.5 }]);
});

test("Pi organization verifies the reopened archive and cannot write through an untrusted path or grant", async () => {
  const execute = from({ t: file("通知.txt", "仅作测试"), d: file("订单.tsv", "品名\t数目\n苹果\t7") });
  const { result, artifact } = await execute("organize_files", {
    files: [{ id: "t", path: "通知/一.txt" }, { id: "d", convert: "json" }],
  });
  assert.equal(result.verified, true);
  const entries = extractZipArchive(artifact.bytes);
  assert.deepEqual(entries.map(e => e.name), ["通知/一.txt", "订单.json"]);
  assert.equal(entries[0].data.toString(), "仅作测试");
  assert.deepEqual(JSON.parse(entries[1].data), [{ 品名: "苹果", 数目: "7" }]);
  for (const path of ["/etc/test", "x/../file", "C:\\test", "aux.txt", "a//b", "a/\u202etxt"]) {
    await assert.rejects(execute("organize_files", { files: [{ id: "t", path }] }), /安全/);
  }
  await assert.rejects(execute("organize_files", { files: [{ id: "d" }, { id: "not-granted" }] }), /out of scope/);
  await assert.rejects(execute("organize_files", { files: [{ id: "t", path: "A.txt" }, { id: "d", path: "a.txt" }] }), /重复/);
  await assert.rejects(execute("read_document", { id: "t", path: "/etc/passwd" }), /参数/);
});

test("Pi document reader rejects DTD and oversized ZIP contents before parsing XML", async () => {
  function wrap(data) {
    return file("unsafe.docx", createZipArchive([{ name: "word/document.xml", data }]));
  }
  const archive = wrap(Buffer.from("<document/>"));
  const directory = archive.bytes.indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  archive.bytes.writeUInt32LE(128 * 1024 ** 2, directory + 24);
  const execute = from({
    archive,
    dtd: wrap(Buffer.from('<!DOCTYPE doc [<!ENTITY test "not allowed">]><doc><t>&test;</t></doc>')),
  });
  await assert.rejects(execute("read_document", { id: "archive" }), /解压/);
  await assert.rejects(execute("read_document", { id: "dtd" }), /DTD/);
});
