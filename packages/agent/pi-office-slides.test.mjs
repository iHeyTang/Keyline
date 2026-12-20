import assert from "node:assert/strict";
import test from "node:test";
import { unzipSync } from "fflate";
import { extractDocument } from "./pi-data-documents.ts";
import { createOffice } from "./pi-office.ts";

function deck(...sections) {
  return createOffice({ title: "进度汇报", format: "pptx", sections });
}

test("requested slide count checks actual pagination without truncating overflow", async () => {
  const rows = [["Item"], ...Array.from({ length: 20 }, (_, i) => [i])];
  const args = { format: "pptx", title: "概览", sections: [{ text: "进展" }, { rows }] };
  const actual = (await createOffice(args)).verification.slides;
  assert.ok(actual > 2);
  await assert.rejects(createOffice({ ...args, slideCount: 2 }), /要求 2 页，未保存.*精简/);
  await assert.rejects(createOffice({ ...args, slideCount: actual + 1 }), /补齐/);
  assert.equal((await createOffice({ ...args, slideCount: actual })).verification.slides, actual);
  await assert.rejects(createOffice({ ...args, format: "docx", slideCount: 2 }), /仅用于 PPT/);
  for (const slideCount of [0, 1.5, 101, "2"])
    await assert.rejects(createOffice({ ...args, slideCount }), /整数/);
});

function tables(doc) {
  const zip = unzipSync(doc.bytes);
  return Array.from({ length: doc.verification.slides }, (_, i) => {
    const xml = Buffer.from(zip[`ppt/slides/slide${i + 1}.xml`]).toString();
    const table = xml.match(/<p:graphicFrame>.*?<\/p:graphicFrame>/s)?.[0];
    assert.ok(table, "expected an editable table");
    const y = Number(table.match(/<a:off x="\d+" y="(\d+)"/)[1]);
    const heights = Array.from(table.matchAll(/<a:tr h="(\d+)"/g), m => Number(m[1]));
    assert.ok(y + heights.reduce((a, b) => a + b, 0) <= 6.95 * 914400 + heights.length);
    return { table, heights, size: Number(table.match(/<a:rPr [^>]*sz="(\d+)"/)[1]) / 100 };
  });
}

test("short tables grow without inserting paragraphs into searchable cell text", async () => {
  const message = "签收回执暂未完成，需在下次例会前确认；有变动时按原计划通知。";
  const rows = [["类别", "事项", "备注"], ["跟进", message, "保留\n换行"], ["库存", "当天结算", 38]];
  const doc = await deck({ rows });
  const [layout] = tables(doc);
  assert.equal(doc.verification.slides, 1);
  assert.ok(layout.size > 15);
  assert.ok(layout.heights.every(h => h > 0.8 * 914400));
  assert.match(layout.table, /lang="zh-CN"/);
  assert.match(layout.table, /algn="r"/);
  const result = await extractDocument(doc);
  assert.ok(result.text.includes(message));
  assert.ok(result.text.includes("保留\n换行"));
});

test("a short Chinese label fits the column instead of leaving a single trailing glyph", async () => {
  const label = "甲".repeat(13);
  const rows = [["甲", "乙", "丙"], [label, label, label]];
  const [{ size }] = tables(await deck({ rows }));
  assert.ok(size > 15);
  assert.ok(size * label.length <= (11.88 / 3 - 0.2) * 72);
});

test("enlargement respects preceding text, repeated headers, wide tables and oversized rows", async () => {
  const rows = [["单号", "数量"], ["A", 1], ["B", 2]];
  const body = n => Array(n).fill("摘要").join("\n");
  const wide = Array.from({ length: 21 }, (_, i) => Array(8).fill(i ? String(i) : "列名"));
  const doc = await deck({ text: body(8), rows }, { text: body(9), rows }, { rows: wide });
  const layouts = tables(doc);
  assert.deepEqual(layouts.map(t => t.heights.length), [3, 2, 2, 10, 10, 3]);
  assert.deepEqual(layouts.slice(1).map(t => t.size), [15, 15, 13, 13, 13]);
  assert.match(layouts[2].table, /单号/);
  await assert.rejects(deck({ rows: [["标题"], ["字".repeat(800)]] }), /单行内容过长/);
});
