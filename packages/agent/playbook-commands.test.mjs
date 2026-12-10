import test from "node:test";
import assert from "node:assert/strict";
import {
  applyPlaybookVariables,
  extractPlaybookVariables,
  matchPlaybookQuery,
  playbookSlashLabel,
} from "./composer-commands.ts";

test("extractPlaybookVariables preserves order and deduplicates placeholders", () => {
  const vars = extractPlaybookVariables("请审查 {{MR链接}}，重点关注 {{关注点}}，最后把 {{MR链接}} 结论发给我。");
  assert.deepEqual(vars, ["MR链接", "关注点"]);
});

test("applyPlaybookVariables substitutes named slots and trailing text cleanly", () => {
  const rendered = applyPlaybookVariables(
    "请审查 {{MR链接}}，重点关注 {{关注点}}。",
    { MR链接: "https://git.example.com/mr/42", 关注点: "权限回归" },
    "附带测试清单",
  );
  assert.equal(rendered, "请审查 https://git.example.com/mr/42，重点关注 权限回归。\n\n附带测试清单");

  // Single-variable shorthand fills from trailing body automatically
  const single = applyPlaybookVariables("请将以下内容翻译为地道英文：\n{{内容}}", {}, "你好世界");
  assert.equal(single, "请将以下内容翻译为地道英文：\n你好世界");
});

test("matchPlaybookQuery matches slug, title, and pinyin cleanly", () => {
  const pb = {
    id: "qa:mr",
    title: "MR 深度代码审查",
    description: "按 P0/P1/P2 分级审查变更",
    slashSlug: "mr-review",
  };
  assert.equal(playbookSlashLabel(pb), "/mr-review");
  assert.equal(matchPlaybookQuery(pb, "mr-review"), 0);
  assert.equal(matchPlaybookQuery(pb, "mr"), 1);
  assert.ok(matchPlaybookQuery(pb, "审查") < Infinity);
  assert.equal(matchPlaybookQuery(pb, "unrelatedxyz"), Infinity);
});
