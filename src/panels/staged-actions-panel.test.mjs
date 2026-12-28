import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const requireFromRepo = createRequire(path.join(REPO_ROOT, "package.json"));

async function loadStagedActionsModule(t) {
  const externalUrlMap = new Map([
    ["react", pathToFileURL(requireFromRepo.resolve("react")).href],
    ["react/jsx-runtime", pathToFileURL(requireFromRepo.resolve("react/jsx-runtime")).href],
    ["react-dom", pathToFileURL(requireFromRepo.resolve("react-dom")).href],
  ]);

  const result = await build({
    stdin: {
      contents: `
        export * from "./StagedActionsPanel.tsx";
        export { MatterTriggerSource } from "./MatterTriggerSource.tsx";
      `,
      resolveDir: HERE,
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    plugins: [
      {
        name: "staged-actions-ssr-stubs",
        setup(buildCtx) {
          buildCtx.onResolve({ filter: /^(?:react|react\/jsx-runtime|react-dom)$/ }, (args) => ({
            path: externalUrlMap.get(args.path) ?? args.path,
            external: true,
          }));
          buildCtx.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({
            path: "tauri-core",
            namespace: "stub",
          }));
          buildCtx.onLoad({ filter: /^tauri-core$/, namespace: "stub" }, () => ({
            contents: "export const invoke = async () => [];",
            loader: "js",
          }));
        },
      },
    ],
  });

  const tempDir = mkdtempSync(path.join(tmpdir(), "keyline-staged-actions-ssr-"));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const bundlePath = path.join(tempDir, "staged-actions.mjs");
  writeFileSync(bundlePath, result.outputFiles[0].text, "utf8");
  return import(pathToFileURL(bundlePath).href);
}

test("StagedActionsPanel never renders an empty card shell before actions arrive", async (t) => {
  const { StagedActionsPanel, MatterTriggerSource } = await loadStagedActionsModule(t);

  // Switching to a matter without staged actions or signalOrigin must render nothing
  const emptyHtml = renderToStaticMarkup(
    React.createElement(StagedActionsPanel, {
      matterId: "matter-empty",
      className: "pp-matter-staged-panel",
    }),
  );
  assert.equal(emptyHtml, "");

  const originHtml = renderToStaticMarkup(
    React.createElement(MatterTriggerSource, {
      origin: {
        sourceId: "src-1",
        entityKey: "ent-1",
        flowTitle: "飞书缺陷流",
        title: "登录超时",
        sourceUrl: "https://example.test/record",
      },
      onOpenRule() {},
    }),
  );
  assert.doesNotMatch(originHtml, /pp-staged-card/);
  assert.match(originHtml, /aria-expanded="false"[^>]*>触发来源/);
  assert.match(originHtml, /飞书缺陷流 · 登录超时/);
  assert.match(originHtml, /查看原记录/);
  assert.match(originHtml, /查看规则/);
  assert.doesNotMatch(originHtml, /忽略这条记录/);

  const batchHtml = renderToStaticMarkup(React.createElement(MatterTriggerSource, {
    origin: {
      sourceId: "src-1",
      entityKey: "batch:src-1:xyz",
      flowTitle: "反馈整理",
      title: "反馈整理 · 合并处理 2 条记录",
      sourceUrl: "https://example.test/record",
    },
  }));
  assert.match(batchHtml, /反馈整理 · 合并处理 2 条记录/);
  assert.doesNotMatch(batchHtml, /反馈整理 · 反馈整理|忽略这条记录|查看原记录/);

  // Scheduled, folder watcher, and deleted automation rules share the same 触发来源 popover
  const scheduleHtml = renderToStaticMarkup(React.createElement(MatterTriggerSource, {
    automation: {
      kind: "schedule",
      ruleId: "sched-1",
      ruleTitle: "每日动态简报",
      scheduleCadence: "daily",
      scheduleStartsAt: new Date(2026, 11, 23, 9, 0, 0).getTime(),
      scheduleEnabled: true,
      triggeredAt: Date.now(),
    },
    onOpenRule() {},
    onOpenHistory() {},
  }));
  assert.match(scheduleHtml, /aria-expanded="false"[^>]*>触发来源/);
  assert.match(scheduleHtml, /定时任务 · 每日动态简报/);
  assert.match(scheduleHtml, /每天 09:00/);
  assert.match(scheduleHtml, /查看规则/);
  assert.match(scheduleHtml, /运行历史/);

  const deletedScheduleHtml = renderToStaticMarkup(React.createElement(MatterTriggerSource, {
    automation: {
      kind: "schedule",
      ruleId: "sched-gone",
      ruleDeleted: true,
      triggeredAt: Date.now(),
    },
    fallbackTitle: "历史巡检",
    onOpenRule() {},
    onOpenHistory() {},
  }));
  assert.match(deletedScheduleHtml, /定时任务 · 历史巡检/);
  assert.match(deletedScheduleHtml, /原规则已删除/);
  assert.doesNotMatch(deletedScheduleHtml, /查看规则|运行历史/);

  const watcherHtml = renderToStaticMarkup(React.createElement(MatterTriggerSource, {
    automation: {
      kind: "watcher",
      ruleId: "watch-1",
      ruleTitle: "发票提取",
      ruleTarget: "/Users/test/Downloads",
      triggeredAt: Date.now(),
    },
    onOpenRule() {},
    onOpenHistory() {},
  }));
  assert.match(watcherHtml, /文件夹监听 · 发票提取/);
  assert.match(watcherHtml, /下载文件夹/);
  assert.match(watcherHtml, /查看规则/);
  assert.match(watcherHtml, /运行历史/);

  // Standalone staged action renders the staged action card immediately
  const standaloneHtml = renderToStaticMarkup(
    React.createElement(StagedActionsPanel, {
      standaloneAction: {
        id: "act-1",
        orgId: "org-1",
        actionType: "feishu_doc_comment",
        title: "回复飞书评审意见",
        summary: "将修复结论同步至文档",
        params: { docId: "doc-1" },
        status: "staged",
        selected: true,
        createdAt: "2026-12-17T00:00:00Z",
        updatedAt: "2026-12-17T00:00:00Z",
      },
    }),
  );
  assert.match(standaloneHtml, /class="pp-staged-card"/);
  assert.match(standaloneHtml, /待确认收尾动作清单/);
  assert.match(standaloneHtml, /回复飞书评审意见/);
});

test("StagedActionsPanel aligns width and centering with other MatterXrayView composer docks", () => {
  const css = readFileSync(path.join(REPO_ROOT, "src/panels/styles/desk-workbench-and-rail.css"), "utf8");
  const xraySrc = readFileSync(path.join(REPO_ROOT, "src/panels/MatterXrayView.tsx"), "utf8");
  const panelSrc = readFileSync(path.join(REPO_ROOT, "src/panels/StagedActionsPanel.tsx"), "utf8");

  assert.doesNotMatch(panelSrc, /if\s*\(\s*!loading\s*&&\s*actions\.length\s*===\s*0/);
  assert.doesNotMatch(panelSrc, /全部执行成功后自动完结此任务|pp-staged-close-check/);
  assert.match(xraySrc, /<StagedActionsPanel[\s\S]*?className="pp-matter-staged-panel"/);
  assert.match(xraySrc, /className="pp-composer-top-rail"[^>]*>[\s\S]*?<MatterTriggerSource[\s\S]*?className="pp-composer-lifecycle-actions"/);
  assert.doesNotMatch(xraySrc, /className="sr-origin"/);
  assert.match(xraySrc, /automation=\{automationOrigin\}/);

  assert.match(css, /\.pp-staged-card\s*\{[^}]*box-sizing:\s*border-box/s);
  assert.match(
    css,
    /\.pp-task-thread-composer\s+\.pp-staged-card\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*820px;[^}]*margin:\s*0 auto 8px;/s,
  );
  assert.match(
    css,
    /\.pp-xray-embedded\s+\.pp-task-thread-composer\s+\.pp-staged-card\s*\{[^}]*max-width:\s*100%;/s,
  );
  assert.match(
    css,
    /\.pp-ws-split-preview\s+\.pp-xray-embedded\s+\.pp-task-thread-composer\s+\.pp-staged-card\s*\{[^}]*max-width:\s*820px;/s,
  );

  // Completed wiki & action receipts live chronologically inside the thread stream rather than
  // staying pinned above the composer (no duplicate MatterWikiReceiptBar or completed staged bar).
  assert.doesNotMatch(xraySrc, /<MatterWikiReceiptBar/);
  assert.match(xraySrc, /<MatterThreadReceiptRow/);
  assert.match(panelSrc, /visibleActionsCount\s*=\s*standaloneAction[\s\S]*?:\s*activeActions\.length;/);
  assert.doesNotMatch(panelSrc, /已全部处理/);
  assert.match(css, /\.pp-thread-receipt\s*\{/);
});

test("StagedActionsPanel keeps wiki proposal rows compact with per-item approve/reject and opens full diff in detail modal", async (t) => {
  const {
    StagedActionsPanel,
    StagedActionDetailModal,
    extractWikiStagedDetails,
    partitionStagedActions,
  } = await loadStagedActionsModule(t);

  const proposalAction = {
    id: "act-wiki-1",
    orgId: "org-1",
    matterId: "matter-1",
    actionType: "project_wiki_write",
    title: "资料库修订提案：wiki/decisions.md",
    summary: "补充三端原生 App 集成的旧包兼容行为与分站验收口径。",
    params: {
      projectId: "proj-1",
      relativePath: "wiki/decisions.md",
      content: "# 决策记录\n\n## 分站验收口径\n- 国内站与国际站分开回归\n- 旧包需兼容降级",
      baseSeq: 3,
      source: "wiki_trust_guard",
      conflictedHeadings: ["分站验收口径"],
      unifiedDiff: [
        "--- wiki/decisions.md (v3)",
        "+++ wiki/decisions.md (proposed)",
        "@@ -2,3 +2,4 @@",
        " ## 分站验收口径",
        "-- 原有单站口径",
        "+- 国内站与国际站分开回归",
        "+- 旧包需兼容降级",
      ].join("\n"),
    },
    status: "staged",
    selected: true,
    createdAt: "2026-12-18T00:00:00Z",
    updatedAt: "2026-12-18T00:00:00Z",
  };

  const details = extractWikiStagedDetails(proposalAction);
  assert.ok(details);
  assert.equal(details.isTrustProtected, true);
  assert.equal(details.baseSeq, 3);
  assert.equal(details.addedLines, 2);
  assert.equal(details.removedLines, 1);
  assert.deepEqual(details.conflictedHeadings, ["分站验收口径"]);
  assert.equal(details.highlights.length, 3);

  // List item must stay compact: NO inline diff preview lines, and MUST offer per-item 查看变更 / 驳回 / 同意落地
  const html = renderToStaticMarkup(
    React.createElement(StagedActionsPanel, {
      standaloneAction: proposalAction,
      onOpenLink: () => {},
    }),
  );
  assert.match(html, /写入项目资料库/);
  assert.match(html, /触及人工确认内容/);
  assert.match(html, /v3/);
  assert.match(html, /\+2/);
  assert.match(html, /-1/);
  assert.match(html, /涉及受保护章节：分站验收口径/);
  assert.match(html, /查看变更/);
  assert.match(html, /驳回/);
  assert.match(html, /同意落地/);
  assert.doesNotMatch(html, /pp-staged-diff-preview/);
  assert.doesNotMatch(html, /国内站与国际站分开回归/);

  // Clicking "查看变更" opens StagedActionDetailModal with full diff, stale base notice, edit tab, pager, and per-item decision buttons
  const modalHtml = renderToStaticMarkup(
    React.createElement(StagedActionDetailModal, {
      action: proposalAction,
      busy: false,
      mode: "view",
      draftText: proposalAction.params.content,
      hasUnsavedDraft: false,
      savingDraft: false,
      liveWikiRevision: 5,
      navIndex: 0,
      navTotal: 3,
      onStepNav: () => {},
      onModeChange: () => {},
      onDraftChange: () => {},
      onSaveDraft: () => {},
      onApprove: () => {},
      onReject: () => {},
      onOpenLink: () => {},
      onClose: () => {},
    }),
  );
  assert.match(modalHtml, /class="keyline-modal pp-staged-detail-modal"/);
  assert.match(modalHtml, /国内站与国际站分开回归/);
  assert.match(modalHtml, /旧包需兼容降级/);
  assert.match(modalHtml, /打开文档/);
  assert.match(modalHtml, /变更对比/);
  assert.match(modalHtml, /编辑正文/);
  assert.match(modalHtml, /当前文档已更新至 v5/);
  assert.match(modalHtml, /1 \/ 3/);
  assert.match(modalHtml, /驳回/);
  assert.match(modalHtml, /同意落地/);

  // Partitioning stacked actions separates pending items from approved/rejected ones
  const part = partitionStagedActions([
    proposalAction,
    { ...proposalAction, id: "act-wiki-2", status: "executed" },
    { ...proposalAction, id: "act-wiki-3", status: "cancelled" },
    { ...proposalAction, id: "act-wiki-4", status: "staged", selected: false },
  ]);
  assert.equal(part.activeActions.length, 2);
  assert.equal(part.selectedActive.length, 1);
  assert.equal(part.completedActions.length, 1);
  assert.equal(part.cancelledActions.length, 1);
  assert.equal(part.resolvedActions.length, 2);
  assert.equal(part.allActiveAreWiki, true);
  assert.equal(part.hasNonWikiActive, false);
});

test("buildMatterThreadReceipts deduplicates wiki writes, collapses bursts, omits rejected actions, and interleaves chronologically", async () => {
  const {
    buildMatterThreadReceipts,
    interleaveThreadEntriesAndReceipts,
  } = await import(pathToFileURL(path.join(REPO_ROOT, "src/shared/matter-thread-receipts.ts")).href);

  const t0 = 1_700_000_000_000;
  const revisions = [
    // Burst of 3 rapid wiki approvals at t0 + 10s..12s (no intervening chat turn)
    {
      id: "rev-3",
      projectId: "proj-1",
      seq: 3,
      actorType: "user",
      trustLevel: 3,
      matterId: "m-1",
      reason: "补充边界 1",
      createdAt: t0 + 10_000,
      changes: [{ id: "c3", relativePath: "wiki/runbook.md", linesAdded: 5, linesRemoved: 1, op: "modify", fileKind: "markdown" }],
    },
    {
      id: "rev-4",
      projectId: "proj-1",
      seq: 4,
      actorType: "user",
      trustLevel: 3,
      matterId: "m-1",
      reason: "补充边界 2",
      createdAt: t0 + 11_000,
      changes: [{ id: "c4", relativePath: "wiki/runbook.md", linesAdded: 4, linesRemoved: 1, op: "modify", fileKind: "markdown" }],
    },
    {
      id: "rev-5",
      projectId: "proj-1",
      seq: 5,
      actorType: "user",
      trustLevel: 3,
      matterId: "m-1",
      reason: "补充边界 3",
      createdAt: t0 + 12_000,
      changes: [{ id: "c5", relativePath: "wiki/runbook.md", linesAdded: 2, linesRemoved: 1, op: "modify", fileKind: "markdown" }],
    },
    // Later revision after another chat turn at t0 + 30s
    {
      id: "rev-6",
      projectId: "proj-1",
      seq: 6,
      actorType: "agent",
      trustLevel: 2,
      matterId: "m-1",
      reason: "记录验收结论",
      createdAt: t0 + 40_000,
      changes: [{ id: "c6", relativePath: "wiki/decisions.md", linesAdded: 6, linesRemoved: 0, op: "create", fileKind: "markdown" }],
    },
  ];

  const executedActions = [
    // Executed wiki write MUST be deduplicated (never create a second card alongside wiki_update)
    {
      id: "act-wiki-done",
      actionType: "project_wiki_write",
      title: "资料库修订提案：wiki/runbook.md",
      params: { projectId: "proj-1", relativePath: "wiki/runbook.md" },
      status: "executed",
      selected: true,
      orderIndex: 30,
      createdAt: t0 + 5_000,
      updatedAt: t0 + 10_000,
      executedAt: t0 + 10_000,
    },
    // Executed non-wiki action MUST render as a staged_action receipt
    {
      id: "act-pr-done",
      actionType: "git_create_pr",
      title: "提交 PR #601",
      params: { branchName: "feat/push" },
      result: { prUrl: "https://github.com/org/repo/pull/601" },
      status: "executed",
      selected: true,
      orderIndex: 20,
      createdAt: t0 + 20_000,
      updatedAt: t0 + 25_000,
      executedAt: t0 + 25_000,
    },
    // Rejected action MUST stay silent
    {
      id: "act-rejected",
      actionType: "feishu_doc_comment",
      title: "已驳回的评论",
      params: {},
      status: "cancelled",
      selected: true,
      orderIndex: 50,
      createdAt: t0 + 20_000,
      updatedAt: t0 + 26_000,
    },
  ];

  const entries = [
    { id: "turn-1", at: t0 + 5_000 },
    { id: "turn-2", at: t0 + 30_000 },
    { id: "turn-3", at: t0 + 50_000 },
  ];

  const receipts = buildMatterThreadReceipts({
    projectId: "proj-1",
    revisions,
    executedActions,
    threadEntryTimes: entries.map((e) => e.at),
  });

  // 2 wiki update groups + 1 PR receipt (wiki staged action deduped, rejected omitted)
  assert.equal(receipts.length, 3);
  assert.equal(receipts[0].kind, "wiki_update");
  assert.equal(receipts[0].revisionCount, 3);
  assert.equal(receipts[0].firstSeq, 3);
  assert.equal(receipts[0].lastSeq, 5);
  assert.equal(receipts[0].isLatestWikiGroup, false);
  assert.equal(receipts[0].files[0].added, 11);
  assert.equal(receipts[0].files[0].removed, 3);

  assert.equal(receipts[1].kind, "staged_action");
  assert.equal(receipts[1].action.id, "act-pr-done");

  assert.equal(receipts[2].kind, "wiki_update");
  assert.equal(receipts[2].lastSeq, 6);
  assert.equal(receipts[2].isLatestWikiGroup, true);

  // Interleaving puts each receipt strictly between the surrounding turns
  const merged = interleaveThreadEntriesAndReceipts(entries, receipts);
  assert.deepEqual(
    merged.map((m) => (m.kind === "entry" ? m.entry.id : m.receipt.id)),
    [
      "turn-1",
      "receipt:wiki:3-5",
      "receipt:action:act-pr-done",
      "turn-2",
      "receipt:wiki:6-6",
      "turn-3",
    ],
  );

  // A subsequent rollback clears isLatestWikiGroup on superseded updates and adds a rollback notice
  const withRollback = buildMatterThreadReceipts({
    projectId: "proj-1",
    revisions: [
      ...revisions,
      {
        id: "rev-7",
        projectId: "proj-1",
        seq: 7,
        actorType: "rollback",
        trustLevel: 3,
        matterId: "m-1",
        reason: "撤销本任务改动",
        createdAt: t0 + 60_000,
        changes: [{ id: "c7", relativePath: "wiki/decisions.md", linesAdded: 0, linesRemoved: 6, op: "delete", fileKind: "markdown" }],
      },
    ],
    executedActions: [],
    threadEntryTimes: entries.map((e) => e.at),
  });
  const latestUpdate = withRollback.filter((r) => r.kind === "wiki_update").at(-1);
  assert.equal(latestUpdate?.isLatestWikiGroup, false);
  assert.equal(withRollback.at(-1)?.kind, "wiki_rollback");
});
