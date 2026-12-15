import assert from "node:assert/strict";
import test from "node:test";
import {
  computePrefillCursorOffset,
  mergePrefillIntoDraft,
} from "./composer-prefill.ts";

test("computePrefillCursorOffset lands after the first blank numbered/bulleted slot", () => {
  const appleReviewTemplate = [
    "苹果 1.0.0 (46) 审核结果出来了：",
    "1. 结果（已通过 / 有补充反馈）：",
    "2. 苹果反馈原文（如有）：",
  ].join("\n");

  const appleOffset = computePrefillCursorOffset(appleReviewTemplate);
  const expectedAppleLineEnd = "苹果 1.0.0 (46) 审核结果出来了：\n1. 结果（已通过 / 有补充反馈）：".length;
  assert.equal(appleOffset, expectedAppleLineEnd);
  assert.equal(appleReviewTemplate.slice(0, appleOffset).endsWith("1. 结果（已通过 / 有补充反馈）："), true);

  // Skips an already-populated item #1 and focuses blank item #2
  const partialFilled = "1. 版本：1.0.0 (46)\n2. 审核结果：";
  assert.equal(computePrefillCursorOffset(partialFilled), partialFilled.length);

  // Supports bulleted fill-in lists as well
  const bulletTemplate = "需要调整以下几项：\n- 标题：\n- 配色：";
  assert.equal(
    computePrefillCursorOffset(bulletTemplate),
    "需要调整以下几项：\n- 标题：".length,
  );
});

test("computePrefillCursorOffset handles plain colon-stacked fields and keeps end offset for non-form prompts", () => {
  const twoPlainFields = "结果（已通过 / 驳回）：\n反馈原文：";
  assert.equal(computePrefillCursorOffset(twoPlainFields), "结果（已通过 / 驳回）：".length);

  const introPlusPlainFields = "审核结果出来了：\n结果：\n反馈原文：";
  assert.equal(
    computePrefillCursorOffset(introPlusPlainFields),
    "审核结果出来了：\n结果：".length,
  );

  // Already-filled multi-line list (e.g. triage execution summary) stays at the very end
  const filledList = "请按以下已确认的方案执行：\n- 关闭 Glow !2374\n- 保留 Center !65649";
  assert.equal(computePrefillCursorOffset(filledList), filledList.length);

  // Intro line followed by plain body paragraphs stays at the very end
  const introAndBody = "请帮我检查以下内容：\n第一段说明\n第二段说明";
  assert.equal(computePrefillCursorOffset(introAndBody), introAndBody.length);

  // Single-line prompts always place cursor at end
  const single = "我想调整参数：";
  assert.equal(computePrefillCursorOffset(single), single.length);
  assert.equal(computePrefillCursorOffset(""), 0);
});

test("mergePrefillIntoDraft preserves user-typed drafts, swaps untouched templates, and avoids duplicates", () => {
  const tplA = "苹果 1.0.0 (46) 审核结果出来了：\n1. 结果：\n2. 反馈原文：";
  const tplB = "需要调整：\n1. 界面：\n2. 交互：";

  // Empty draft -> clean replace with smart cursor placement
  const first = mergePrefillIntoDraft("", tplA);
  assert.ok(first);
  assert.equal(first.mode, "replaced");
  assert.equal(first.text, tplA);
  assert.equal(first.nextLastPrefilledText, tplA);
  assert.equal(first.cursorOffset, "苹果 1.0.0 (46) 审核结果出来了：\n1. 结果：".length);

  // Clicking the same prefill button again does not duplicate
  const repeat = mergePrefillIntoDraft(first.text, tplA, first.nextLastPrefilledText);
  assert.ok(repeat);
  assert.equal(repeat.mode, "already_present");
  assert.equal(repeat.text, tplA);
  assert.equal(repeat.cursorOffset, first.cursorOffset);

  // Clicking another template while previous template is untouched swaps cleanly
  const swapped = mergePrefillIntoDraft(first.text, tplB, first.nextLastPrefilledText);
  assert.ok(swapped);
  assert.equal(swapped.mode, "replaced");
  assert.equal(swapped.text, tplB);
  assert.equal(swapped.nextLastPrefilledText, tplB);
  assert.equal(swapped.cursorOffset, "需要调整：\n1. 界面：".length);

  // If the user typed or edited text, preserve it and append template below
  const userDraft = "顺便帮我查一下今天的日志";
  const appended = mergePrefillIntoDraft(userDraft, tplA, swapped.nextLastPrefilledText);
  assert.ok(appended);
  assert.equal(appended.mode, "appended");
  assert.equal(appended.text, `${userDraft}\n\n${tplA}`);
  assert.equal(appended.nextLastPrefilledText, undefined);
  assert.equal(
    appended.text.slice(0, appended.cursorOffset),
    `${userDraft}\n\n苹果 1.0.0 (46) 审核结果出来了：\n1. 结果：`,
  );

  // Clicking the same button again after appending does not stack a second copy
  const repeatAppended = mergePrefillIntoDraft(appended.text, tplA, appended.nextLastPrefilledText);
  assert.ok(repeatAppended);
  assert.equal(repeatAppended.mode, "already_present");
  assert.equal(repeatAppended.text, appended.text);
  assert.equal(repeatAppended.cursorOffset, appended.cursorOffset);

  // Whitespace-only incoming prompt returns null
  assert.equal(mergePrefillIntoDraft(userDraft, "   \r\n  "), null);
});
