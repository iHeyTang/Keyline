import test from "node:test";
import assert from "node:assert/strict";
import {
  formatReviewAnnotationsPrompt,
  parseUnifiedDiffWithLines,
  ReviewQueueStore,
} from "./review-queue.ts";

test("parseUnifiedDiffWithLines tracks real old/new line numbers across hunks", () => {
  const diff = [
    "diff --git a/src/demo.ts b/src/demo.ts",
    "index 1111111..2222222 100644",
    "--- a/src/demo.ts",
    "+++ b/src/demo.ts",
    "@@ -10,4 +10,5 @@ export function demo() {",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 20;",
    "+const c = 30;",
    " return a + b;",
  ].join("\n");

  const lines = parseUnifiedDiffWithLines(diff);
  assert.equal(lines[0].kind, "meta");
  assert.equal(lines[0].annotatable, false);
  assert.equal(lines[4].kind, "hunk");
  assert.equal(lines[4].annotatable, false);

  assert.equal(lines[5].kind, "ctx");
  assert.equal(lines[5].oldLine, 10);
  assert.equal(lines[5].newLine, 10);
  assert.equal(lines[5].annotatable, true);

  assert.equal(lines[6].kind, "del");
  assert.equal(lines[6].oldLine, 11);
  assert.equal(lines[6].newLine, undefined);

  assert.equal(lines[7].kind, "add");
  assert.equal(lines[7].newLine, 11);
  assert.equal(lines[7].oldLine, undefined);

  assert.equal(lines[8].kind, "add");
  assert.equal(lines[8].newLine, 12);

  assert.equal(lines[9].kind, "ctx");
  assert.equal(lines[9].oldLine, 12);
  assert.equal(lines[9].newLine, 13);
});

test("ReviewQueueStore unifies code_diff, document, wiki, and web_element annotations and compiles structured prompt", () => {
  const store = new ReviewQueueStore();
  let notifications = 0;
  const unsub = store.subscribe(() => {
    notifications += 1;
  });

  const a1 = store.add({
    locator: {
      kind: "code_diff",
      filePath: "src/app.ts",
      startLine: 42,
      side: "new",
      codeSnippet: "const timeout = 3000;",
    },
    comment: "抽成常量 DEFAULT_TIMEOUT_MS",
  });

  const a2 = store.add({
    locator: {
      kind: "document",
      docTitle: "Q2 推广方案",
      revision: 3,
      selectedText: "我们计划在第一周实现百万曝光",
    },
    comment: "这里数字太虚，改成具体的渠道漏斗目标",
  });

  store.add({
    locator: {
      kind: "wiki",
      wikiPath: "product/pricing.md",
      wikiTitle: "定价策略",
      selectedText: "标准版 199 元/年",
    },
    comment: "同步改成最新确认的 299 元/年",
  });

  store.add({
    locator: {
      kind: "web_element",
      url: "http://localhost:5173/checkout",
      pageTitle: "结账页",
      cssSelector: "button.pay-cta",
      tagName: "button",
      textPreview: "立即支付",
      computedStyles: { borderRadius: "4px", padding: "8px 12px" },
      rect: { x: 120, y: 400, width: 144, height: 38 },
    },
    comment: "圆角改成 10px，文字加粗一点",
  });

  assert.equal(store.getSnapshot().length, 4);
  assert.equal(notifications, 4);
  assert.equal(a1.title, "src/app.ts:42");
  assert.equal(a2.subtitle, "v3");

  store.updateComment(a1.id, "抽成常量并加注释");
  const prompt = formatReviewAnnotationsPrompt(store.getSnapshot());
  assert.match(prompt, /4 条定点批注/);
  assert.match(prompt, /\[文件改动\] `src\/app\.ts` 第 42 行/);
  assert.match(prompt, /抽成常量并加注释/);
  assert.match(prompt, /\[文档\] 《Q2 推广方案》（v3）/);
  assert.match(prompt, /\[项目 Wiki\] 定价策略（`product\/pricing\.md`）/);
  assert.match(prompt, /\[网页元素\] `button\.pay-cta`/);
  assert.match(prompt, /borderRadius: 4px/);

  store.remove(a2.id);
  assert.equal(store.getSnapshot().length, 3);
  store.clear();
  assert.equal(store.getSnapshot().length, 0);
  unsub();
});
