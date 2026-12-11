import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPartnerArchitectPrompt,
  draftPartnerLocally,
  extractLocalPathFromBrief,
  mergeArchitectAiOutput,
} from "./partner-architect.ts";
import {
  compilePartnerAppearance,
  describePartnerAppearance,
  designDistinctPartnerAppearance,
  extractMofliPaletteUsage,
} from "./mofli-appearance.ts";

const SAMPLE_SKILLS = [
  { id: "data-charts", name: "数据图表", description: "生成柱状图、折线图、饼图等数据可视化图表" },
  { id: "mermaid-diagrams", name: "架构流程图", description: "使用 Mermaid 绘制流程图、时序图与系统架构" },
  { id: "vibe-reel", name: "动效宣传视频", description: "用代码制作 1080p 动效宣传片与产品演示视频" },
  { id: "code-audit", name: "代码安全审查", description: "针对 GitLab MR 与代码提交做安全与回归审查" },
];

test("extractLocalPathFromBrief extracts tilde and absolute paths cleanly", () => {
  assert.equal(
    extractLocalPathFromBrief("帮我审查 ~/Documents/CodeRepo/superun 仓库的 MR，输出中文报告"),
    "~/Documents/CodeRepo/superun",
  );
  assert.equal(
    extractLocalPathFromBrief("目录在 /Users/alice/projects/web-app。"),
    "/Users/alice/projects/web-app",
  );
  assert.equal(
    extractLocalPathFromBrief("请帮我查看 C:\\Users\\alice\\repos\\demo 项目代码。"),
    "C:\\Users\\alice\\repos\\demo",
  );
  assert.equal(extractLocalPathFromBrief("帮我写公众号文章"), "");
});

test("draftPartnerLocally synthesizes code reviewer with repo path and matching skills", () => {
  const draft = draftPartnerLocally(
    "帮我建一个审查 ~/Documents/CodeRepo/superun 仓库 GitLab MR 的代码审查伙伴",
    SAMPLE_SKILLS,
  );
  assert.equal(draft.name, "superun 代码审查专家");
  assert.equal(draft.defaultCwd, "~/Documents/CodeRepo/superun");
  assert.ok(draft.skillIds.includes("code-audit"));
  assert.ok(draft.ruleResources.includes("code"));
  assert.ok(draft.systemPrompt.includes("~/Documents/CodeRepo/superun"));
});

test("mergeArchitectAiOutput validates skills against installed catalog and compiles AI-designed appearance", () => {
  const fallback = draftPartnerLocally("做一个数据分析与图表汇报伙伴", SAMPLE_SKILLS);
  const merged = mergeArchitectAiOutput(
    '```json\n{"name":"商业数据分析师","roleTitle":"BI Analyst","description":"拆解增长指标并出图","systemPrompt":"先给结论再附图表。","appearance":{"color":"turquoise","material":"ceramic","skin":"mofli-stone","eyes":"socket","temperament":"steady","accessories":["round-glasses","necktie","hat","beret"]},"skillIds":["data-charts","non-existent-skill"],"ruleResources":["file","invalid"],"ruleKeywords":["指标","周报"],"ruleActionLabel":"交给数据分析"}\n```',
    fallback,
    SAMPLE_SKILLS,
  );
  assert.equal(merged.name, "商业数据分析师");
  assert.deepEqual(merged.skillIds, ["data-charts"]);
  assert.deepEqual(merged.ruleResources, ["file"]);
  assert.equal(merged.usedAi, true);
  assert.equal(merged.avatarMofli.skin.id, "mofli-stone");
  assert.equal(merged.avatarMofli.skin.colors.body, "#2fbfa0");
  assert.equal(merged.avatarMofli.skin.variants?.material, "ceramic");
  assert.equal(merged.avatarMofli.skin.variants?.eyes, "socket");
  // Exclusive crown mount slot keeps hat and drops conflicting beret
  assert.ok(merged.avatarMofli.attachments.some((a) => a.type === "hat"));
  assert.ok(!merged.avatarMofli.attachments.some((a) => a.type === "beret"));
  assert.ok(merged.avatarMofli.attachments.some((a) => a.type === "round-glasses"));
});

test("partner designer assigns distinct non-monochrome colors & materials and avoids teammate collisions", () => {
  const dev = draftPartnerLocally("创建一个 superun 开发工程师", SAMPLE_SKILLS, []);
  const devUsage = extractMofliPaletteUsage(dev.avatarMofli, dev.name);
  assert.ok(devUsage);
  assert.notEqual(dev.avatarMofli.skin.colors.body, "#20231f");
  assert.ok(dev.avatarMofli.skin.variants?.material && dev.avatarMofli.skin.variants.material !== "matte");

  const ops = draftPartnerLocally("创建一个 superun 运维工程师", SAMPLE_SKILLS, [devUsage]);
  const opsUsage = extractMofliPaletteUsage(ops.avatarMofli, ops.name);
  assert.ok(opsUsage);
  assert.notEqual(ops.avatarMofli.skin.colors.body, dev.avatarMofli.skin.colors.body);
  assert.notEqual(ops.avatarMofli.skin.variants?.material, dev.avatarMofli.skin.variants?.material);

  const dev2 = designDistinctPartnerAppearance({
    name: "前端开发工程师",
    roleTitle: "Frontend Engineer",
    description: "负责前端研发",
    existingPalette: [devUsage, opsUsage],
  });
  assert.notEqual(dev2.mofli.skin.colors.body, dev.avatarMofli.skin.colors.body);
  assert.notEqual(dev2.mofli.skin.colors.body, ops.avatarMofli.skin.colors.body);

  // Prompt explicitly instructs the designer on color, material, and existing teammates
  const prompt = buildPartnerArchitectPrompt("创建一个运维工程师", SAMPLE_SKILLS, [devUsage]);
  assert.match(prompt, /"appearance"/);
  assert.match(prompt, /ceramic/);
  assert.match(prompt, new RegExp(dev.name));

  // Chinese color/material labels are also accepted cleanly
  const cnCompiled = compilePartnerAppearance({
    color: "暖橙",
    material: "毛绒",
    skin: "豆豆",
    accessories: ["贝雷帽", "圆框眼镜"],
  });
  const summary = describePartnerAppearance(cnCompiled);
  assert.equal(summary?.colorId, "orange");
  assert.equal(summary?.material, "fluffy");
  assert.equal(summary?.skinId, "mofli-bean");
  assert.ok(cnCompiled.attachments.some((a) => a.type === "beret"));
});
