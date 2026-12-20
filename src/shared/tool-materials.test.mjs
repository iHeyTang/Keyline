import assert from "node:assert/strict";
import test from "node:test";
import { materialDisplayNames, initialMaterialTarget, materialSelection, acceptsMaterial, matchesMaterials, materialLimitError, prepareToolMaterials } from "./tool-materials.ts";
import { MAX_TOOL_INPUT_BYTES } from "../../packages/agent/material-input.ts";

const input = { extensions: ["csv", "tsv", "txt"], maxFiles: 10, acceptsText: true };
const tool = { enabled: true, hasCustomView: true, materialInput: input };
const csv = { id: "file", name: "Case.CSV", path: "/tmp/Case.CSV", textExcerpt: "short", contextId: "context" };
const text = { id: "text", name: "selection.txt", selectedText: "  测试\n" };

test("only enabled matching tools see compatible items, proprietary extensions and selected text are distinct", () => {
  assert(matchesMaterials(tool, [csv]));
  assert(matchesMaterials(tool, [text]));
  assert(!matchesMaterials({ ...tool, enabled: false }, [csv]));
  assert(!matchesMaterials({ ...tool, materialInput: undefined }, [csv]));
  assert(!matchesMaterials({ ...tool, materialInput: { ...input, minFiles: 2 } }, [csv]));
  assert(!acceptsMaterial({ ...input, acceptsText: false }, text));
  assert(!acceptsMaterial(input, { name: "csv.jpg" }));
  assert(!acceptsMaterial(input, { name: "document.xlsx" }));
});

test("dispatch only preselects a receiver when the destination is unambiguous", () => {
  assert.equal(initialMaterialTarget(["quote", "inventory"], false), undefined);
  assert.equal(initialMaterialTarget(["quote", "inventory"], false, "inventory"), "inventory");
  assert.equal(initialMaterialTarget(["quote", "inventory"], false, "unavailable"), undefined);
  assert.equal(initialMaterialTarget(["quote"], false, "unavailable"), undefined);
  assert.equal(initialMaterialTarget(["quote"], false), "quote");
  assert.equal(initialMaterialTarget(["quote"], true), undefined);
  assert.equal(initialMaterialTarget([], true), "");
});

test("changing tools and reverting to attachments cannot widen the checked subset", () => {
  const pdf = { id: "doc", name: "private.pdf" };
  const items = [csv, text, pdf];
  const original = materialSelection(items, input);
  assert.deepEqual([...original], ["file", "text"]);
  original.delete("text");
  const attachments = materialSelection(items, undefined, original);
  assert.deepEqual([...attachments], ["file"]);
  const changed = materialSelection(items, { ...input, extensions: ["pdf"] }, attachments);
  assert.equal(changed.size, 0);
  assert.equal(materialSelection(items, input, changed).size, 0);
  assert.equal(materialSelection(items, input, new Set(["file", "doc"])).has("doc"), false);
});

test("selected materials deliver complete content and order without leaking paths, excerpts or references", async () => {
  const full = "long\n".repeat(4000);
  let reads = 0;
  const items = await prepareToolMaterials(input, [csv, text], async item => {
    assert.equal(item.id, "file");
    reads++;
    return new TextEncoder().encode(full);
  });
  assert.equal(reads, 1);
  assert.deepEqual(items, [
    { name: "Case.CSV", mime: "text/csv", text: full },
    { name: "selection.txt", mime: "text/plain", text: text.selectedText },
  ]);
  const binary = await prepareToolMaterials({ ...input, extensions: ["png"] },
    [{ name: "/tmp/x.png", mime: "image/png", id: "x" }], async () => new Uint8Array([0,255]), b => Buffer.from(b).toString("base64"));
  assert.deepEqual(binary, [{ name: "x.png", mime: "image/png", base64: "AP8=" }]);
});

test("oversize, partial, invalid, unaccepted or failed reads reject the entire batch and allow retry", async () => {
  assert(!materialLimitError(input, Array(10).fill(csv)));
  assert(materialLimitError(input, Array(11).fill(csv)));
  assert(materialLimitError(input, [{ ...csv, size: MAX_TOOL_INPUT_BYTES }, { ...csv, size: 1 }]));
  let count = 0;
  await assert.rejects(prepareToolMaterials(input, Array(11).fill(csv), () => count++));
  await assert.rejects(prepareToolMaterials(input, [{...csv, name: "xx.jpg"}], () => count++));
  assert.equal(count, 0);
  await assert.rejects(prepareToolMaterials(input, [csv], async () => new Uint8Array(MAX_TOOL_INPUT_BYTES + 1)));
  await assert.rejects(prepareToolMaterials(input, [{ ...csv, size: 50 }], async () => new Uint8Array([65])));
  await assert.rejects(prepareToolMaterials(input, [csv], async () => new Uint8Array([255])), /UTF-8/);
  await assert.rejects(prepareToolMaterials(input, [text, csv], async () => { throw new Error("read failed"); }), /Case.CSV.*read failed/);
  assert.equal((await prepareToolMaterials(input, [text, csv], async () => new Uint8Array([65]))).length, 2);
});

test("same-name materials keep unambiguous display labels without renaming the originals", () => {
  const items = ["库存.csv", "库存.csv", "库存.csv (2)", "库存.csv"].map(name => ({ name }));
  assert.deepEqual(materialDisplayNames(items), ["库存.csv", "库存.csv (2)", "库存.csv (2) (2)", "库存.csv (3)"]);
  assert.equal(items[1].name, "库存.csv");
});
