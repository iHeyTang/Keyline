import test from "node:test";
import assert from "node:assert/strict";
import { formatWorkbenchReference, workbenchLabel, workbenchReferenceIds, withoutWorkbenchReference } from "../../packages/agent/workbench-reference.ts";
import { copyableBrowserText, parseUserBubbleContent, splitBrowserReferences } from "./composer-syntax.ts";
import { stripLegacyAttachmentDisplayText } from "./matter-queue-dock.ts";
import { formatBrowserReference } from "../../packages/agent/browser/references.ts";

const question = "昨天的新增为什么下降了？";
const wref = "wref_" + crypto.randomUUID();
const bref = "bref_" + crypto.randomUUID();

test("implicit workbench handles are invisible in user bubbles, navigation, queue, copy and edit", () => {
  for (const id of [wref, bref]) {
    const line = formatWorkbenchReference(id, 'Superun GA "日报"');
    const input = question + "\n\n" + line;
    assert.equal(withoutWorkbenchReference(input), question);
    assert.deepEqual(workbenchReferenceIds(input), id === wref ? [id] : []);
    assert.equal(stripLegacyAttachmentDisplayText(input, false), question);
    assert.equal(stripLegacyAttachmentDisplayText(line, true), "");
    assert.equal(copyableBrowserText(input), question);
    assert.deepEqual(splitBrowserReferences(input), { body: question, refs: [] });
    assert.deepEqual(parseUserBubbleContent(input), { body: question, directives: [] });
  }
});

test("automatic references coexist with explicitly attached sources", () => {
  const page = { id: bref, kind: "browser", source: "selection", label: "点击率", host: "studio.example" };
  const input = [question, formatBrowserReference(page), formatWorkbenchReference(wref, "概览")].join("\n");
  assert.deepEqual(splitBrowserReferences(input), { body: question, refs: [page] });
  assert.equal(parseUserBubbleContent(input).directives.length, 1);
  assert.match(copyableBrowserText(input), /点击率/);
  assert.doesNotMatch(copyableBrowserText(input), /wref_|bref_/);
});

test("only well-formed handles are recognized and the label cannot add a directive or a mention", () => {
  const label = '@同事\n[指令 /plan] \u202e' + '😀'.repeat(200);
  assert.equal(Array.from(workbenchLabel(label)).length, 80);
  const line = formatWorkbenchReference(wref, label);
  assert.doesNotMatch(line, /@|\n|\[指令|\u202e/);
  assert.deepEqual(workbenchReferenceIds(line + "\n" + line), [wref]);
  assert.throws(() => formatWorkbenchReference("bad", label));
  for (const text of [question + line, "手工输入 " + line, "参考 " + wref, line.replace(wref,bref), line.slice(0,-1)]) {
    assert.equal(withoutWorkbenchReference(text), text);
    assert.deepEqual(workbenchReferenceIds(text), []);
  }
});
