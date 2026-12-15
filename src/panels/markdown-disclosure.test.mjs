import assert from "node:assert/strict";
import test from "node:test";
import { splitMarkdownDisclosures } from "./markdown-disclosure.ts";

test("splitMarkdownDisclosures returns null when no <details> blocks exist", () => {
  assert.equal(splitMarkdownDisclosures("普通 **Markdown** 段落\n\n- 列表 1"), null);
  assert.equal(splitMarkdownDisclosures("```html\n<details><summary>代码内</summary>正文</details>\n```"), null);
});

test("splitMarkdownDisclosures splits top-level <details><summary> blocks safely outside code fences", () => {
  const input = [
    "结论：**已安装到真机**。",
    "",
    "<details>",
    "<summary><strong>手机上验收速查（2 步）</strong></summary>",
    "",
    "1. 切换到正式版或预发版",
    "2. 切换英文语言测试支付面板",
    "",
    "</details>",
    "",
    "```html",
    "<details><summary>示例代码不应被拆分</summary>raw</details>",
    "```",
    "",
    "<details open><summary>默认展开项</summary>单行内容</details>",
  ].join("\n");

  const segments = splitMarkdownDisclosures(input);
  assert.ok(segments);
  assert.equal(segments.length, 4);
  assert.deepEqual(segments[0], {
    kind: "markdown",
    text: "结论：**已安装到真机**。",
  });
  assert.deepEqual(segments[1], {
    kind: "disclosure",
    summary: "手机上验收速查（2 步）",
    body: "1. 切换到正式版或预发版\n2. 切换英文语言测试支付面板",
    defaultOpen: false,
    unclosed: false,
  });
  assert.equal(segments[2]?.kind, "markdown");
  assert.match(segments[2].text, /示例代码不应被拆分/);
  assert.deepEqual(segments[3], {
    kind: "disclosure",
    summary: "默认展开项",
    body: "单行内容",
    defaultOpen: true,
    unclosed: false,
  });
});

test("splitMarkdownDisclosures marks streaming unclosed <details> as unclosed and defaults missing summary", () => {
  const streaming = "首行结论\n\n<details>\n<summary>正在输出明细</summary>\n\n- 第 1 项";
  const segments = splitMarkdownDisclosures(streaming);
  assert.ok(segments);
  assert.equal(segments.length, 2);
  assert.equal(segments[1]?.kind, "disclosure");
  assert.equal(segments[1].summary, "正在输出明细");
  assert.equal(segments[1].unclosed, true);
  assert.equal(segments[1].body, "- 第 1 项");

  const noSummary = splitMarkdownDisclosures("<details>\n纯正文内容\n</details>");
  assert.ok(noSummary);
  assert.equal(noSummary[0]?.kind, "disclosure");
  assert.equal(noSummary[0].summary, "查看详情");
  assert.equal(noSummary[0].body, "纯正文内容");
});
