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
    entryPoints: [path.join(REPO_ROOT, "src/panels/StagedActionsPanel.tsx")],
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
  const { StagedActionsPanel, shouldRenderStagedActionsCard } = await loadStagedActionsModule(t);

  assert.equal(
    shouldRenderStagedActionsCard({ actionsCount: 0, hasSignalOrigin: false, hasFeedback: false }),
    false,
  );
  assert.equal(
    shouldRenderStagedActionsCard({ actionsCount: 1, hasSignalOrigin: false, hasFeedback: false }),
    true,
  );
  assert.equal(
    shouldRenderStagedActionsCard({ actionsCount: 0, hasSignalOrigin: true, hasFeedback: false }),
    true,
  );
  assert.equal(
    shouldRenderStagedActionsCard({ actionsCount: 0, hasSignalOrigin: false, hasFeedback: true }),
    true,
  );

  // Switching to a matter without staged actions or signalOrigin must render nothing
  const emptyHtml = renderToStaticMarkup(
    React.createElement(StagedActionsPanel, {
      matterId: "matter-empty",
      className: "pp-matter-staged-panel",
    }),
  );
  assert.equal(emptyHtml, "");

  // Signal origin renders a populated card with the expected class
  const originHtml = renderToStaticMarkup(
    React.createElement(StagedActionsPanel, {
      matterId: "matter-with-origin",
      className: "pp-matter-staged-panel",
      signalOrigin: {
        sourceId: "src-1",
        entityKey: "ent-1",
        flowTitle: "飞书缺陷流",
        title: "登录超时",
      },
    }),
  );
  assert.match(originHtml, /class="pp-staged-card pp-matter-staged-panel"/);
  assert.match(originHtml, /触发来源/);
  assert.match(originHtml, /飞书缺陷流 · 登录超时/);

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

  // MatterWikiReceiptBar must share the exact same composer dock width & centering rules
  // and must only show committed revisions (never duplicate pending proposals above StagedActionsPanel).
  const wikiCss = readFileSync(path.join(REPO_ROOT, "src/panels/project-wiki.css"), "utf8");
  const receiptSrc = readFileSync(path.join(REPO_ROOT, "src/panels/MatterWikiReceiptBar.tsx"), "utf8");
  assert.match(wikiCss, /\.pw-matter-receipt\s*\{[^}]*box-sizing:\s*border-box/s);
  assert.match(
    wikiCss,
    /\.pp-task-thread-composer\s+\.pw-matter-receipt\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*820px;[^}]*margin:\s*0 auto 8px;/s,
  );
  assert.doesNotMatch(receiptSrc, /pendingProposals/);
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
