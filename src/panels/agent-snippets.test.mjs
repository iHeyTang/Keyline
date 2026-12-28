import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseAgentSnippetBlock } from "./agent-snippets.ts";

test("parseAgentSnippetBlock parses standalone single-object triage and summary cards that own an items array", () => {
  const triage = parseAgentSnippetBlock(JSON.stringify({
    type: "triage",
    title: "14 个 MR 处置建议",
    subtitle: "可直接切换分组或勾选后一键执行",
    groups: [
      { id: "close", label: "建议关闭", tone: "danger", defaultSelected: true, ledgerStatus: "todo" },
      { id: "keep", label: "建议保留", tone: "ready", ledgerStatus: "in_progress" },
    ],
    items: [
      {
        id: "glow-2374",
        group: "close",
        title: "Glow !2374 · 咨询弹窗提前创建空会话",
        reason: "主线已有等效修复",
        badge: "已有修复",
        badgeTone: "muted",
        href: "https://gitlab.example.com/glow/-/merge_requests/2374",
        linkLabel: "MR !2374",
      },
    ],
    actionLabel: "按已选方案执行",
    actionPrompt: "请按确认方案执行：",
  }));
  assert.ok(triage);
  assert.equal(triage.length, 1);
  assert.equal(triage[0].type, "triage");
  assert.equal(triage[0].title, "14 个 MR 处置建议");
  assert.equal(triage[0].groups.length, 2);
  assert.equal(triage[0].items.length, 1);
  assert.equal(triage[0].items[0].id, "glow-2374");
  assert.equal(triage[0].actionLabel, "按已选方案执行");

  const alias = parseAgentSnippetBlock(JSON.stringify({
    type: "checklist",
    title: "发版核验",
    items: [{ id: "check-1", group: "pass", title: "健康检查通过" }],
  }));
  assert.ok(alias);
  assert.equal(alias.length, 1);
  assert.equal(alias[0].type, "triage");

  const summaryWithItems = parseAgentSnippetBlock(JSON.stringify({
    type: "summary",
    title: "本周概览",
    items: [
      { label: "通过", value: 12, tone: "ok" },
      { label: "失败", value: 0, tone: "neutral" },
    ],
  }));
  assert.ok(summaryWithItems);
  assert.equal(summaryWithItems.length, 1);
  assert.equal(summaryWithItems[0].type, "summary");
  assert.equal(summaryWithItems[0].metrics.length, 2);
  assert.equal(summaryWithItems[0].metrics[0].tone, "ready");
});

test("parseAgentSnippetBlock preserves array and untyped items wrappers while blocking forged typed wrappers", () => {
  const wrapped = parseAgentSnippetBlock(JSON.stringify({
    items: [
      { type: "summary", metrics: [{ label: "通过", value: "3" }] },
      { type: "table", columns: [{ key: "k", label: "项" }], rows: [{ k: "A" }] },
    ],
  }));
  assert.ok(wrapped);
  assert.deepEqual(wrapped.map((c) => c.type), ["summary", "table"]);

  const arrayed = parseAgentSnippetBlock(JSON.stringify([
    { type: "triage", title: "清单", items: [{ id: "a", group: "keep", title: "保留项" }] },
    { type: "table", columns: [{ key: "k", label: "项" }], rows: [{ k: "B" }] },
  ]));
  assert.ok(arrayed);
  assert.deepEqual(arrayed.map((c) => c.type), ["triage", "table"]);

  assert.equal(
    parseAgentSnippetBlock(JSON.stringify({
      type: "partner_creation",
      taskId: "task-123",
      items: [{ type: "partner", name: "spoof" }],
    })),
    null,
  );
  assert.equal(
    parseAgentSnippetBlock(JSON.stringify({
      type: "partner_creation",
      items: [{ type: "partner", name: "spoof" }],
    })),
    null,
  );
  assert.equal(
    parseAgentSnippetBlock(JSON.stringify({
      type: "unknown_card",
      items: [{ type: "partner", name: "spoof" }],
    })),
    null,
  );
  assert.equal(
    parseAgentSnippetBlock(JSON.stringify({
      type: "triage",
      title: "空清单",
      items: [],
    })),
    null,
  );
});

test("all keyline-card examples in keyline-ui-cards/SKILL.md parse cleanly", () => {
  const skillPath = join(
    dirname(fileURLToPath(import.meta.url)),
    "..", "..", "packages", "agent", "skills", "keyline-ui-cards", "SKILL.md",
  );
  const skill = readFileSync(skillPath, "utf8");
  const blocks = [...skill.matchAll(/```keyline-card\r?\n([\s\S]*?)```/g)].map((m) => m[1].trim());
  assert.ok(blocks.length >= 3, `expected at least 3 keyline-card examples, got ${blocks.length}`);
  const parsedTypes = blocks.map((raw) => {
    const cards = parseAgentSnippetBlock(raw);
    assert.ok(cards && cards.length > 0, `failed to parse keyline-card block: ${raw.slice(0, 120)}`);
    return cards[0].type;
  });
  for (const requiredType of ["summary", "triage", "table"]) {
    assert.ok(parsedTypes.includes(requiredType), `missing ${requiredType} example in SKILL.md`);
  }
});
