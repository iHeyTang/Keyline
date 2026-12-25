import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AgentEngine } from "./engine.ts";
import {
  applyProjectWikiCuratorOperations,
  buildProjectWikiCatalogForCurator,
  buildProjectWikiCuratorUserPrompt,
  mergeMarkdownSections,
  parseProjectWikiCurationOutput,
  removeMarkdownSections,
} from "./project-wiki-curator.ts";
import {
  applyWikiGardeningPlanToMarkdown,
  buildWikiGardeningUserPrompt,
  gardenProjectWikiWithCompleter,
  parseWikiGardeningPlan,
  selectWikiGardeningTargets,
  shouldAutoGardenProjectWiki,
} from "./project-wiki-gardener.ts";
import { findSimilarHeadingGroups } from "./project-wiki-versions.ts";
import { ensureProjectWikiScaffold, readProjectWikiFile, writeProjectWikiFile } from "./project-wiki.ts";
import { remoteWorkspaceArgs } from "./remote-workspace.ts";
import { AgentStore } from "./store.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 3_000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(intervalMs);
  }
  return predicate();
}

function setupOrgAndProject(store, name = "Keyline") {
  const org = store.workspace.upsertOrganization({ name: "Garden Test Org" });
  const agent = store.workspace.upsertAgent({
    orgId: org.id,
    name: "资料整理助手",
    description: "测试伙伴",
  });
  const project = store.workspace.upsertProject({
    orgId: org.id,
    name,
    description: "Test project",
    defaultAgentId: agent.id,
  });
  const ws = store.orgWorkspaceRoot(org.id);
  ensureProjectWikiScaffold(ws, project);
  return { org, agent, project, ws };
}

test("Curator catalog recalls sections deep past heading #8 and beyond 1150 bytes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "keyline-curator-recall-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const store = new AgentStore(root);
  t.after(() => store.close());
  const { project, ws } = setupOrgAndProject(store, "Keyline");

  // Build a large wiki doc (> 6 KB UTF-8, 15 H2 sections) where sections #13 & #14 match evidence
  const sections = [];
  for (let i = 1; i <= 12; i += 1) {
    sections.push(`## 基础模块 ${i}\n\n- 这是第 ${i} 个无关基础模块的详细说明，用来把文档体积撑大到超过早期字节截断阈值。`.repeat(3));
  }
  sections.push(
    "## macOS Seatbelt 沙箱 PTY 显式授权\n\n- 旧版方案：仅记录了 `allowPseudoTty` 草案，尚未补充进程池隔离细节。",
  );
  sections.push(
    "## macOS Seatbelt 沙箱 PTY 访问边界\n\n- 补充方案：先拒绝 `/dev/ttys[0-9]+`，再放行 `(extension \"com.apple.sandbox.pty\")`。",
  );
  sections.push("## 结尾无关小节\n\n- 一些尾部无关备注。");

  const docContent = `---\ntitle: "关键决策记录"\nupdated: 2026-12-24\n---\n\n# 关键决策记录\n\n${sections.join("\n\n")}\n`;
  writeProjectWikiFile(ws, project, "wiki/decisions.md", docContent);

  const built = buildProjectWikiCatalogForCurator({
    orgWorkspaceDir: ws,
    project,
    evidenceText: "macOS Seatbelt 沙箱 PTY 访问边界 最终方案：统一由 os-sandbox.ts 控制 allowPseudoTty",
    versionStore: store.wikiVersions,
  });

  const entry = built.catalog.find((c) => c.relativePath === "wiki/decisions.md");
  assert.ok(entry);
  assert.equal(entry.totalHeadings, 15);
  assert.ok(entry.headings.includes("macOS Seatbelt 沙箱 PTY 显式授权"), "heading #13 must be visible");
  assert.ok(entry.headings.includes("macOS Seatbelt 沙箱 PTY 访问边界"), "heading #14 must be visible");
  assert.ok(entry.relevantSections && entry.relevantSections.length >= 2, "must recall deep matching sections");
  assert.ok(
    entry.relevantSections.some((s) => s.heading === "macOS Seatbelt 沙箱 PTY 访问边界" && s.content.includes("com.apple.sandbox.pty")),
    "recalled section must include actual deep body text",
  );

  const prompt = buildProjectWikiCuratorUserPrompt({
    project,
    agentsExcerpt: built.agentsExcerpt,
    catalog: built.catalog,
    existingAssets: built.existingAssets,
    evidence: [
      {
        kind: "decision",
        matterId: "m-pty",
        matterTitle: "收紧 Seatbelt PTY",
        at: Date.now(),
        headline: "PTY 边界确认",
        body: "统一合并 Seatbelt PTY 规则",
      },
    ],
    defaultCreatePrefix: built.defaultCreatePrefix,
    dateStamp: "2026-12-25",
  });

  assert.match(prompt, /macOS Seatbelt 沙箱 PTY 显式授权/);
  assert.match(prompt, /macOS Seatbelt 沙箱 PTY 访问边界/);
  assert.match(prompt, /com\.apple\.sandbox\.pty/);
  assert.match(prompt, /merge_sections/);
});

test("mergeMarkdownSections & removeMarkdownSections fold duplicates cleanly while preserving unrelated sections", () => {
  const initial = [
    "---",
    'title: "项目总览"',
    "updated: 2026-12-21",
    "---",
    "",
    "# 项目总览",
    "",
    "## 仓库与源码入口",
    "",
    "- 保持原样 A",
    "",
    "## 托管 npm 安装与项目环境",
    "",
    "- 旧要点 1",
    "",
    "## 灵动岛定位",
    "",
    "- 保持原样 B",
    "",
    "## 托管 npm 安装与源配置",
    "",
    "- 旧要点 2",
    "",
    "## 托管 npm 源策略",
    "",
    "- 旧要点 3",
    "",
  ].join("\n");

  const merged = mergeMarkdownSections(initial, {
    pageTitle: "项目总览",
    targetHeading: "托管 npm 选源与安装策略",
    sourceHeadings: ["托管 npm 安装与项目环境", "托管 npm 安装与源配置", "托管 npm 源策略"],
    content: "- 统一策略：默认按地区优选镜像并支持回退。\n- 环境隔离：安装到应用私有目录。",
    dateStamp: "2026-12-25",
  });

  assert.equal(merged.changed, true);
  assert.equal(merged.mergedCount, 3);
  assert.match(merged.content, /updated: 2026-12-25/);
  assert.match(merged.content, /## 仓库与源码入口\n\n- 保持原样 A/);
  assert.match(merged.content, /## 灵动岛定位\n\n- 保持原样 B/);
  assert.match(merged.content, /## 托管 npm 选源与安装策略\n\n- 统一策略/);
  assert.doesNotMatch(merged.content, /## 托管 npm 安装与项目环境/);
  assert.doesNotMatch(merged.content, /## 托管 npm 安装与源配置/);
  assert.doesNotMatch(merged.content, /## 托管 npm 源策略/);
  // Merged section stays at earliest matched slot (before 灵动岛定位)
  assert.ok(merged.content.indexOf("## 托管 npm 选源与安装策略") < merged.content.indexOf("## 灵动岛定位"));

  const removed = removeMarkdownSections(merged.content, {
    sectionHeadings: ["灵动岛定位"],
    dateStamp: "2026-12-25",
  });
  assert.equal(removed.changed, true);
  assert.equal(removed.removedCount, 1);
  assert.doesNotMatch(removed.content, /## 灵动岛定位/);
  assert.match(removed.content, /## 仓库与源码入口/);
});

test("parseProjectWikiCurationOutput parses merge_sections and enforces L3 trust guard on apply", (t) => {
  const root = mkdtempSync(join(tmpdir(), "keyline-curator-merge-l3-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const store = new AgentStore(root);
  t.after(() => store.close());
  const { project, ws } = setupOrgAndProject(store, "MergeDemo");

  // User creates L3 doc with a locked section + two unlocked sections
  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: ws,
    project,
    mutations: [
      {
        op: "write_text",
        relativePath: "wiki/decisions.md",
        content: "# 决策\n\n## 人工定稿红线\n\n- 不可改动\n\n## 表格交互约定\n\n- 旧 1\n\n## 表格交互\n\n- 旧 2\n",
      },
    ],
    provenance: { actorType: "user", trustLevel: 3, reason: "人工定稿" },
  });
  // Keep only "人工定稿红线" locked
  store.wikiVersions.setFileProtection({
    orgWorkspaceDir: ws,
    project,
    relativePath: "wiki/decisions.md",
    protected: true,
    lockedHeadings: ["人工定稿红线"],
  });

  const plan = parseProjectWikiCurationOutput(
    JSON.stringify({
      skip: false,
      reason: "合并两节重复的表格交互决策",
      operations: [
        {
          op: "merge_sections",
          relativePath: "wiki/decisions.md",
          targetHeading: "Markdown 表格交互约定",
          sourceHeadings: ["表格交互约定", "表格交互"],
          content: "- 统一表格交互规范（合并版）",
        },
      ],
    }),
  );
  assert.ok(plan && !plan.skip);
  assert.equal(plan.operations.length, 1);
  assert.equal(plan.operations[0].op, "merge_sections");

  const staged = [];
  const res = applyProjectWikiCuratorOperations({
    orgWorkspaceDir: ws,
    project,
    operations: plan.operations,
    versionStore: store.wikiVersions,
    stageProposal: (p) => staged.push(p),
  });
  // Unlocked sections merged directly without triggering L3 conflict!
  assert.equal(res.changed, true);
  assert.equal(staged.length, 0);
  const after = readProjectWikiFile(ws, project, "wiki", "wiki/decisions.md").content;
  assert.match(after, /## 人工定稿红线\n\n- 不可改动/);
  assert.match(after, /## Markdown 表格交互约定\n\n- 统一表格交互规范（合并版）/);
  assert.doesNotMatch(after, /## 表格交互\n/);

  // Attempting to merge the L3 locked section diverts to staged proposal
  const lockedPlan = parseProjectWikiCurationOutput(
    JSON.stringify({
      skip: false,
      reason: "试图改写人工定稿",
      operations: [
        {
          op: "merge_sections",
          relativePath: "wiki/decisions.md",
          targetHeading: "新红线",
          sourceHeadings: ["人工定稿红线"],
          content: "- 被改写",
        },
      ],
    }),
  );
  const res2 = applyProjectWikiCuratorOperations({
    orgWorkspaceDir: ws,
    project,
    operations: lockedPlan.operations,
    versionStore: store.wikiVersions,
    stageProposal: (p) => staged.push(p),
  });
  assert.equal(res2.changed, false);
  assert.equal(staged.length, 1);
  assert.deepEqual(staged[0].conflictedHeadings, ["人工定稿红线"]);
});

test("findSimilarHeadingGroups & auditWikiHealth detect intra-file near-duplicates and bloat without false positives", (t) => {
  const groups = findSimilarHeadingGroups([
    "仓库与源码入口",
    "分支与交付",
    "托管 npm 安装与项目环境",
    "托管 npm 安装与源配置",
    "托管 npm 源策略",
    "托管 npm 安装与选源",
    "macOS Seatbelt 沙箱 PTY 显式授权",
    "macOS Seatbelt 沙箱 PTY 访问边界",
    "对话流 Markdown 表格交互约定",
    "对话流 Markdown 表格交互",
  ]);
  assert.equal(groups.length, 3);
  assert.equal(groups[0].length, 4);
  assert.equal(groups[1].length, 2);
  assert.equal(groups[2].length, 2);

  const root = mkdtempSync(join(tmpdir(), "keyline-audit-bloat-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new AgentStore(root);
  t.after(() => store.close());
  const { project, ws } = setupOrgAndProject(store, "AuditDemo");

  const bloatedContent = [
    "# 排查手册",
    "",
    "## macOS Seatbelt 沙箱 PTY 兼容",
    "- 要点 1",
    "",
    "## macOS Seatbelt 沙箱 PTY 创建失败排查",
    "- 要点 2",
    "",
    "## 常用验证",
    ...Array.from({ length: 22 }, (_, i) => `- 验证步骤 ${i + 1}：执行回归测试命令确保无破坏`),
    "",
  ].join("\n");

  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: ws,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/runbook.md", content: bloatedContent }],
    provenance: { actorType: "curator", trustLevel: 1, reason: "测试写入" },
  });

  const audit = store.wikiVersions.auditWikiHealth(ws, project);
  assert.equal(audit.needsGardening, true);
  assert.ok((audit.similarHeadingGroups?.length ?? 0) >= 1);
  assert.ok((audit.bloatedDocs?.length ?? 0) >= 1);
  assert.equal(audit.bloatedDocs?.[0]?.relativePath, "wiki/runbook.md");
  assert.ok(audit.recommendations.some((r) => r.includes("相似的重复小节")));
  assert.ok(audit.recommendations.some((r) => r.includes("体积偏大")));
});

test("applyWikiGardeningPlanToMarkdown respects L3 locks, requires superseder for deletes, and enforces anti-wipe guard", () => {
  const raw = [
    "---",
    'title: "关键决策"',
    "updated: 2026-12-20",
    "---",
    "",
    "# 关键决策",
    "",
    "## 人工锁定红线",
    "",
    "- 绝对不要改动我，这是老板拍板的关键边界说明，长度足够通过防清空检查。",
    "",
    "## 旧媒体路由草案",
    "",
    "- 早期草案：还没定方案。",
    "",
    "## 媒体来源透明化与点名路由",
    "",
    "- 最终落地：不抢默认、点名直达、来源透明。",
    "",
    "## 表格交互约定",
    "",
    "- 旧表格要点 1",
    "",
    "## 表格交互",
    "",
    "- 旧表格要点 2",
    "",
    "## 独立核心能力说明",
    "",
    "- 这里记录一套不可删除的独立核心架构说明，没有任何其他小节替代它。",
    "",
  ].join("\n");

  const plan = parseWikiGardeningPlan(
    JSON.stringify({
      skip: false,
      summary: "合并表格交互并移除已替代的旧草案",
      operations: [
        // Should be skipped because locked
        {
          op: "condense_section",
          sectionHeading: "人工锁定红线",
          content: "- 试图改写人工锁定小节的内容，必须被安全跳过。",
        },
        // Valid merge
        {
          op: "merge_sections",
          targetHeading: "对话流 Markdown 表格交互",
          sourceHeadings: ["表格交互约定", "表格交互"],
          content: "- 合并后的统一表格交互规范，包含宽表滚屏与全屏查看能力。",
        },
        // Valid remove with existing superseder
        {
          op: "remove_section",
          sectionHeading: "旧媒体路由草案",
          supersededByHeading: "媒体来源透明化与点名路由",
          reason: "已被最终落地方案替代",
        },
        // Invalid remove without superseder -> must be skipped!
        {
          op: "remove_section",
          sectionHeading: "独立核心能力说明",
          reason: "凭空删除",
        },
      ],
    }),
  );

  assert.ok(plan && !plan.skip);
  const res = applyWikiGardeningPlanToMarkdown(raw, plan, {
    pageTitle: "关键决策",
    dateStamp: "2026-12-25",
    lockedHeadings: ["人工锁定红线"],
  });

  assert.equal(res.changed, true);
  assert.equal(res.mergedSections, 2);
  assert.equal(res.removedSections, 1);
  assert.equal(res.skippedOperations, 2);
  assert.match(res.content, /## 人工锁定红线\n\n- 绝对不要改动我/);
  assert.match(res.content, /## 对话流 Markdown 表格交互\n\n- 合并后的统一表格交互规范/);
  assert.doesNotMatch(res.content, /## 旧媒体路由草案/);
  assert.match(res.content, /## 独立核心能力说明/);

  // Anti-wipe guard: shrinking a 2000B doc down to 100B must be rejected
  const hugeRaw = `# 大文档\n\n## A\n\n${"- 这是一条重要内容，用来模拟大文档。\n".repeat(45)}\n## B\n\n- 另一节内容\n`;
  const wipePlan = parseWikiGardeningPlan(
    JSON.stringify({
      skip: false,
      summary: "过度清空",
      operations: [
        { op: "condense_section", sectionHeading: "A", content: "- 只剩一句过于敷衍的简短总结，丢掉了几乎所有原本详实的重要架构说明内容。" },
      ],
    }),
  );
  const guarded = applyWikiGardeningPlanToMarkdown(hugeRaw, wipePlan, {
    pageTitle: "大文档",
    dateStamp: "2026-12-25",
  });
  assert.equal(guarded.changed, false);
  assert.equal(guarded.guardRejectedReason, "anti_wipe_excessive_shrink");
});

test("gardenProjectWikiWithCompleter commits actorType=gardening revision, resets revisionsSinceLastGardening, and supports rollback", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "keyline-garden-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new AgentStore(root);
  t.after(() => store.close());
  const { project, ws } = setupOrgAndProject(store, "GardenProj");

  const bloatedDoc = [
    "---",
    'title: "项目总览"',
    "updated: 2026-12-22",
    "---",
    "",
    "# 项目总览",
    "",
    "## 仓库入口",
    "",
    "- `Keyline/` 本体仓库与 `Keyline-Cloud/` 云端仓库。",
    "",
    "## 托管 npm 安装与项目环境",
    "",
    "- 托管 npm 默认安装到应用私有目录，避免污染全局环境。",
    "",
    "## 托管 npm 安装与源配置",
    "",
    "- 国内环境优先切换 npmmirror 镜像源，失败时自动回退官方源。",
    "",
    "## 托管 npm 源策略",
    "",
    "- 禁止写死私有镜像地址，按延迟探测动态选择源。",
    "",
  ].join("\n");

  const initCommit = store.wikiVersions.applyChangeset({
    orgWorkspaceDir: ws,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/overview.md", content: bloatedDoc }],
    provenance: { actorType: "curator", trustLevel: 1, reason: "多次增量堆积" },
  });
  const seqBefore = initCommit.revision.seq;

  const auditBefore = store.wikiVersions.auditWikiHealth(ws, project);
  assert.ok(auditBefore.revisionsSinceLastGardening >= 1);
  assert.equal(auditBefore.similarHeadingGroups?.length, 1);

  const targets = selectWikiGardeningTargets({ orgWorkspaceDir: ws, project });
  assert.equal(targets.length, 1);
  assert.equal(targets[0].relativePath, "wiki/overview.md");

  let capturedPrompt = "";
  const result = await gardenProjectWikiWithCompleter(
    async (_sys, usr) => {
      capturedPrompt = usr;
      return JSON.stringify({
        skip: false,
        summary: "合并 3 节重复的托管 npm 选源说明",
        operations: [
          {
            op: "merge_sections",
            targetHeading: "托管 npm 选源与安装策略",
            sourceHeadings: ["托管 npm 安装与项目环境", "托管 npm 安装与源配置", "托管 npm 源策略"],
            content: [
              "- **目录隔离**：托管 npm 安装在应用私有目录，避免污染全局环境。",
              "- **动态选源**：国内优先探测 npmmirror，失败回退官方源，禁止写死私有地址。",
            ].join("\n"),
          },
        ],
      });
    },
    {
      orgWorkspaceDir: ws,
      project,
      dateStamp: "2026-12-25",
      versionStore: store.wikiVersions,
    },
  );

  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.mergedSections, 3);
  assert.equal(result.revision?.actorType, "gardening");
  assert.equal(result.revision?.trustLevel, 1);
  assert.ok(result.bytesAfter < result.bytesBefore);
  assert.match(capturedPrompt, /疑似重复小节聚类/);

  const auditAfter = store.wikiVersions.auditWikiHealth(ws, project);
  assert.equal(auditAfter.revisionsSinceLastGardening, 0);
  assert.equal(auditAfter.similarHeadingGroups?.length, 0);

  // User can roll back the gardening revision cleanly
  store.wikiVersions.rollbackFile({
    orgWorkspaceDir: ws,
    project,
    relativePath: "wiki/overview.md",
    targetSeq: seqBefore,
  });
  const rolledBack = readProjectWikiFile(ws, project, "wiki", "wiki/overview.md").content;
  assert.equal(rolledBack, bloatedDoc);
});

test("shouldAutoGardenProjectWiki enforces thresholds and cooldowns", () => {
  const now = 1_000_000_000;
  const baseAudit = {
    projectId: "p1",
    latestSeq: 20,
    totalTrackedDocs: 4,
    revisionsSinceLastGardening: 2,
    lockedL3Docs: 0,
    lockedL3Headings: 0,
    brokenLinks: [],
    duplicateHeadings: [],
    staleDocs: [],
    bloatedDocs: [],
    similarHeadingGroups: [],
    needsGardening: false,
    recommendations: [],
  };

  // Healthy -> no gardening
  assert.equal(shouldAutoGardenProjectWiki({ audit: baseAudit, state: { version: 1, matters: {} }, now }).shouldGarden, false);

  // >= 15 revisions -> triggers
  assert.equal(
    shouldAutoGardenProjectWiki({
      audit: { ...baseAudit, revisionsSinceLastGardening: 15 },
      state: { version: 1, matters: {} },
      now,
    }).shouldGarden,
    true,
  );

  // Within 6h cooldown -> skips
  assert.equal(
    shouldAutoGardenProjectWiki({
      audit: { ...baseAudit, revisionsSinceLastGardening: 18 },
      state: { version: 1, matters: {}, lastGardenedAt: now - 60 * 60 * 1000 },
      now,
    }).shouldGarden,
    false,
  );

  // Urgent (>= 30 revs) after 35 minutes -> triggers despite 6h normal cooldown
  assert.equal(
    shouldAutoGardenProjectWiki({
      audit: { ...baseAudit, revisionsSinceLastGardening: 30 },
      state: { version: 1, matters: {}, lastGardenedAt: now - 35 * 60 * 1000 },
      now,
    }).shouldGarden,
    true,
  );

  // >= 2 similar heading groups with >= 3 revs -> triggers
  assert.equal(
    shouldAutoGardenProjectWiki({
      audit: {
        ...baseAudit,
        revisionsSinceLastGardening: 3,
        similarHeadingGroups: [
          { relativePath: "wiki/a.md", headings: ["A1", "A2"] },
          { relativePath: "wiki/b.md", headings: ["B1", "B2"] },
        ],
      },
      state: { version: 1, matters: {} },
      now,
    }).shouldGarden,
    true,
  );
});

test("project_wiki_garden RPC and allowlists work end-to-end in AgentEngine and auto-gardening triggers when idle", async (t) => {
  // Verify allowlists across remote-workspace.ts and src-tauri/src/agent.rs
  const forwarded = remoteWorkspaceArgs("project_wiki_garden", { projectId: "proj:test", force: true });
  assert.equal(forwarded.projectId, "proj:test");
  const agentRsSrc = readFileSync(join(REPO_ROOT, "src-tauri/src/agent.rs"), "utf8");
  assert.match(agentRsSrc, /"project_wiki_garden"/);

  const root = mkdtempSync(join(tmpdir(), "keyline-garden-rpc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new AgentStore(root);
  const engine = new AgentEngine(store, () => {}, async () => ({}), { isolatedWorkspace: true });
  t.after(async () => {
    await engine.close();
    store.close();
  });

  const { agent, project, ws } = setupOrgAndProject(store, "RpcGarden");

  // Seed duplicate sections
  const doc = [
    "# 关键决策",
    "",
    "## 固定模块",
    "",
    "- 保留不动的模块说明，用于维持文档体量。",
    "",
    "## 资料库更新回执与对话时间线",
    "",
    "- 状态：待合入 dev。异步回执不应打断对话时间线。",
    "",
    "## 资料库更新回执分流",
    "",
    "- 已合入 dev：显式写入显示单行回执，后台自动沉淀走侧栏角标与绿点。",
    "",
  ].join("\n");

  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: ws,
    project,
    mutations: [{ op: "write_text", relativePath: "wiki/decisions.md", content: doc }],
    provenance: { actorType: "curator", trustLevel: 1, reason: "重复沉淀" },
  });

  // Mock System Assistant runtime & completer on engine
  const provider = store.workspace.listProviders()[0] ?? store.workspace.upsertProvider({
    name: "TestProvider",
    preset: "codex",
    kind: "cli",
    command: "/bin/echo",
    available: true,
    config: {},
  });
  engine.resolveSystemAssistantRuntimeForEngine = () => ({ provider, agent });
  engine.completeQuickExternalText = async () =>
    JSON.stringify({
      skip: false,
      summary: "合并资料库更新回执两节为已合入终态",
      operations: [
        {
          op: "merge_sections",
          targetHeading: "资料库更新回执分流",
          sourceHeadings: ["资料库更新回执与对话时间线", "资料库更新回执分流"],
          content: "- 显式写入在对应回复末尾显示单行回执；后台自动沉淀、审批与撤销走右侧「资料库」角标与未读绿点，不打断对话时间线。",
        },
      ],
    });

  // 1. Manual RPC call
  const rpcRes = await engine.handle("project_wiki_garden", { projectId: project.id, force: true });
  assert.equal(rpcRes.ok, true);
  assert.equal(rpcRes.changed, true);
  assert.equal(rpcRes.mergedSections, 2);
  assert.equal(rpcRes.revision.actorType, "gardening");
  assert.equal(rpcRes.audit.revisionsSinceLastGardening, 0);
  assert.equal(rpcRes.audit.similarHeadingGroups.length, 0);

  // 2. Verify automatic idle gardening schedules after curator accumulates revisions
  engine.wikiGardeningTiming = { debounceMs: 30, cooldownMs: 0, urgentCooldownMs: 0, minRevisions: 1 };
  store.wikiVersions.applyChangeset({
    orgWorkspaceDir: ws,
    project,
    mutations: [
      {
        op: "write_text",
        relativePath: "wiki/decisions.md",
        content: `${readProjectWikiFile(ws, project, "wiki", "wiki/decisions.md").content}\n## 表格交互约定\n\n- 宽表支持横向滚动。\n\n## 表格交互\n\n- 宽表支持弹窗放大查看。\n`,
      },
    ],
    provenance: { actorType: "curator", trustLevel: 1, reason: "再次重复沉淀" },
  });

  engine.completeQuickExternalText = async () =>
    JSON.stringify({
      skip: false,
      summary: "自动整理合并表格交互两节",
      operations: [
        {
          op: "merge_sections",
          targetHeading: "Markdown 表格交互约定",
          sourceHeadings: ["表格交互约定", "表格交互"],
          content: "- 宽表同时支持横向滚动与弹窗放大查看。",
        },
      ],
    });

  engine.maybeScheduleProjectWikiGardening(project.id);
  const autoGardened = await waitFor(() => {
    const history = store.wikiVersions.listRevisions({ projectId: project.id, limit: 5 });
    return history.some((r) => r.actorType === "gardening" && r.reason.includes("自动整理合并表格交互两节"));
  }, 2_500);
  assert.equal(autoGardened, true, "auto-gardening should run in background and commit gardening revision");

  const finalContent = readProjectWikiFile(ws, project, "wiki", "wiki/decisions.md").content;
  assert.match(finalContent, /## Markdown 表格交互约定/);
  assert.doesNotMatch(finalContent, /## 表格交互\n/);
});
