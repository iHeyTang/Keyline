import assert from "node:assert/strict";
import test from "node:test";
import { formatToolTaskReference, parseToolTaskReference } from "./tool-task-reference.ts";

test("a tool question keeps its named source link and selection after reopening", () => {
  const toolId = "plugin:reporting:board";
  const reference = formatToolTaskReference({
    toolId,
    toolTitle: "华东 [报名] 看板",
    context: { selection: "到场率 48%", visibleText: "时间：本周\n地区：华东" },
  });

  assert.match(reference, /^\[来源工具 · 华东 \\\[报名\\\] 看板\]\(<keyline:\/\/tool\/plugin%3Areporting%3Aboard>\)/);
  assert.match(reference, /> 到场率 48%/);
  assert.match(reference, /> 时间：本周\n> 地区：华东/);
  assert.equal(parseToolTaskReference("这里怎么回事？\n\n" + reference), toolId);
});

test("only the generated source outside quotes and fenced examples restores a tool", () => {
  const reference = formatToolTaskReference({ toolId: "tool:report", toolTitle: "Report", isEnglish: true });
  const quotedReference = formatToolTaskReference({
    toolId: "tool:dashboard",
    toolTitle: "Dashboard",
    context: { visibleText: reference },
  });

  assert.equal(parseToolTaskReference(reference), "tool:report");
  assert.equal(parseToolTaskReference(quotedReference), "tool:dashboard");
  assert.equal(parseToolTaskReference(`> ${reference}\n\n\`\`\`md\n${reference}\n\`\`\``), undefined);
  assert.equal(parseToolTaskReference("[Tool](<keyline://tool/tool:report>)"), undefined);
  assert.equal(parseToolTaskReference("[Source tool · Run](<keyline://tool/new>)"), undefined);
  assert.equal(parseToolTaskReference("[Source tool · File](<keyline://tool/%2Ftmp>)"), undefined);
  assert.equal(parseToolTaskReference(reference + "\n\n" + quotedReference), "tool:dashboard");
});

test("tool view references bound captures before appending them to the task", () => {
  const reference = formatToolTaskReference({
    toolId: "tool:board",
    toolTitle: "Board",
    context: { selection: "甲".repeat(5_000), visibleText: "乙".repeat(8_000) },
  });

  assert.equal((reference.match(/甲/g) ?? []).length, 800);
  assert.equal((reference.match(/乙/g) ?? []).length, 2_000);
});
