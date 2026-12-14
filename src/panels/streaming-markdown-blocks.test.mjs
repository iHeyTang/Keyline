import assert from "node:assert/strict";
import test from "node:test";
import { splitStreamingMarkdownBlocks } from "./streaming-markdown-blocks.ts";

test("splitStreamingMarkdownBlocks keeps short text unsplit", () => {
  assert.equal(splitStreamingMarkdownBlocks("Hello\n\nworld"), null);
});

test("splitStreamingMarkdownBlocks preserves completed blocks while tail grows", () => {
  const p1 = "第一段分析内容：".repeat(70);
  const codeBlock = "```ts\nconst a = 1;\n\nconst b = 2;\n```";
  const p2 = "第二段总结正在持续流式输出中";
  const step1 = `${p1}\n\n${codeBlock}\n\n${p2}`;
  const step2 = `${step1}，补充更多细节。`;

  const blocks1 = splitStreamingMarkdownBlocks(step1);
  const blocks2 = splitStreamingMarkdownBlocks(step2);

  assert.ok(blocks1 && blocks2);
  assert.equal(blocks1.length, 3);
  assert.equal(blocks2.length, 3);
  // Earlier blocks stay strictly identical so memoized MarkdownBlock never re-parses them
  assert.equal(blocks1[0], blocks2[0]);
  assert.equal(blocks1[1], blocks2[1]);
  assert.equal(blocks1[1], codeBlock);
  assert.notEqual(blocks1[2], blocks2[2]);
});

test("splitStreamingMarkdownBlocks falls back to single block for footnotes and reference links", () => {
  const pad = "内容填充文本。".repeat(80);
  assert.equal(splitStreamingMarkdownBlocks(`${pad}\n\n脚注[^1]\n\n[^1]: 说明`), null);
  assert.equal(splitStreamingMarkdownBlocks(`${pad}\n\n[链接][ref]\n\n[ref]: https://example.com`), null);
});

test("splitStreamingMarkdownBlocks does not break loose ordered lists across blank lines", () => {
  const pad = "前缀段落文本。".repeat(80);
  const doc = `${pad}\n\n1. 第一项\n\n2. 第二项\n\n3. 第三项`;
  const blocks = splitStreamingMarkdownBlocks(doc);
  assert.ok(blocks);
  assert.equal(blocks.length, 2);
  assert.match(blocks[1], /^1\. 第一项[\s\S]*3\. 第三项$/);
});
