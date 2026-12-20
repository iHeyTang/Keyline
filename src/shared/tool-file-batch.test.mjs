import test from "node:test";
import assert from "node:assert/strict";
import { fileDropExtensions, readTextDrop } from "./tool-file-batch.ts";
import { MAX_TOOL_FILES, MAX_TOOL_INPUT_BYTES } from "../../packages/agent/material-input.ts";

test("Batch picks preserve order, duplicate file names and UTF-8 values", async () => {
  const files = [new File(["\uFEFF甲,20"], "报价.CSV", { type: "text/csv" }), new File(["乙,30"], "报价.CSV")];
  assert.deepEqual(fileDropExtensions(["CSV", "tsv", "*", "../", null]), ["csv", "tsv"]);
  assert.deepEqual(await readTextDrop(files, { extensions: ["csv"], maxFiles: 2, maxBytes: files[0].size + files[1].size }), [
    { name: "报价.CSV", mime: "text/csv", text: "甲,20" },
    { name: "报价.CSV", mime: "text/plain", text: "乙,30" },
  ]);
});

test("Check remaining capacity, host caps and file types before reading any file", async () => {
  let reads = 0;
  const file = { name: "采购.csv", size: 3, async arrayBuffer() { reads++; return new ArrayBuffer(0); } };
  await assert.rejects(readTextDrop([file], { maxFiles: 0 }));
  await assert.rejects(readTextDrop([file, file], { maxBytes: 5 }));
  await assert.rejects(readTextDrop([file, { ...file, name: "B.xls" }], { extensions: ["csv"] }), /B.xls/);
  await assert.rejects(readTextDrop(Array(MAX_TOOL_FILES + 1).fill(file), { maxFiles: 999 }));
  await assert.rejects(readTextDrop([{ ...file, size: MAX_TOOL_INPUT_BYTES + 1 }], { maxBytes: 999_999_999 }));
  assert.equal(reads, 0);
});

test("Identify the unreadable or incorrectly encoded file instead of importing damaged rows", async () => {
  const ok = new File(["ok"], "a.csv");
  for (const bytes of [[0x80], [0x31, 0x00, 0x32]]) {
    await assert.rejects(readTextDrop([ok, new File([Uint8Array.from(bytes)], "b.txt")], {}), /b.txt.*UTF-8/);
  }
  await assert.rejects(readTextDrop([ok, { name: "c.txt", size: 1, arrayBuffer() { throw new Error(); } }], {}), /c.txt/);
});
