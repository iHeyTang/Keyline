import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildWikiSidebarWorkbenchSource } from "./conversation-wiki-model.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");

test("buildWikiSidebarWorkbenchSource publishes distinct wiki workbench context for tree and document panes", () => {
  const project = {
    id: "proj-superun",
    orgId: "org-1",
    name: "Superun",
    color: "#2563eb",
    archived: false,
    createdAt: 1,
    updatedAt: 1,
  };

  const treeSource = buildWikiSidebarWorkbenchSource(project, null);
  assert.equal(treeSource.kind, "wiki");
  assert.equal(treeSource.label, "Superun · 资料库");
  assert.equal(treeSource.key, JSON.stringify(["proj-superun", "tree"]));
  assert.equal(treeSource.locator, JSON.stringify({ projectId: "proj-superun", view: "tree" }));

  const explicitTreeSource = buildWikiSidebarWorkbenchSource(project, {
    pane: "tree",
    rootKey: "wiki",
    relativePath: "AGENTS.md",
    title: "AGENTS.md",
    kind: "doc",
    isEditing: false,
    pendingProposalCount: 0,
    treeLoading: false,
  });
  assert.equal(explicitTreeSource.key, JSON.stringify(["proj-superun", "tree"]));

  const docRead = buildWikiSidebarWorkbenchSource(project, {
    pane: "doc",
    rootKey: "wiki",
    relativePath: "wiki/metrics.md",
    title: "指标口径",
    kind: "doc",
    revision: 4,
    isEditing: false,
    pendingProposalCount: 1,
    treeLoading: false,
  });
  assert.equal(docRead.kind, "wiki");
  assert.equal(docRead.label, "指标口径");
  assert.equal(docRead.key, JSON.stringify(["proj-superun", "wiki", "wiki/metrics.md", 4, false]));
  assert.equal(
    docRead.locator,
    JSON.stringify({ projectId: "proj-superun", rootKey: "wiki", relativePath: "wiki/metrics.md" }),
  );

  const docEdit = buildWikiSidebarWorkbenchSource(project, {
    pane: "doc",
    rootKey: "wiki",
    relativePath: "wiki/metrics.md",
    title: "指标口径",
    kind: "doc",
    revision: 4,
    isEditing: true,
    pendingProposalCount: 0,
    treeLoading: false,
  });
  assert.notEqual(docEdit.key, docRead.key);
});

test("task right sidebar hosts project Wiki with compact drill-down, fullscreen split, silent reference, and wiki deep-link routing", () => {
  const extSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ConversationWikiExtension.tsx"), "utf8");
  const wikiSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ProjectWikiView.tsx"), "utf8");
  const wikiCss = fs.readFileSync(path.join(repoRoot, "src/panels/project-wiki.css"), "utf8");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const composerSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentComposer.tsx"), "utf8");

  // ConversationWikiExtension wires lazy mounting, topbar refresh/Finder actions, reselect/escape, and workbenchSource
  assert.match(extSrc, /id:\s*"wiki"/);
  assert.match(extSrc, /label:\s*tr\("资料库",\s*"Wiki"\)/);
  assert.match(extSrc, /<WikiSidebarSession\s+key=\{project\.id\}\s+open=\{open && active\}>/);
  assert.match(extSrc, /sidebarMode=\{isSplitView \? "split" : "compact"\}/);
  assert.match(extSrc, /onReselect:\s*\(\)\s*=>\s*\{\s*controllerRef\.current\?\.backToTree\(\);/);
  assert.match(extSrc, /onEscape:\s*\(\)\s*=>\s*controllerRef\.current\?\.handleEscape\(\) \?\? false/);
  assert.match(extSrc, /<SidebarRefreshGlyph/);
  assert.match(extSrc, /<SidebarFinderGlyph/);

  // ProjectWikiView supports compact single-pane drill-down, back button, active-scoped Ctrl/Cmd+S, and context capture
  assert.match(wikiSrc, /sidebarMode\?:\s*"compact" \| "split"/);
  assert.match(wikiSrc, /<SidebarInlineBackButton/);
  assert.match(wikiSrc, /data-sidebar-mode=\{sidebarMode\}/);
  assert.match(wikiSrc, /className="pw-doc-compact-meta"/);
  assert.match(wikiSrc, /if \(!active \|\| !showStagePane\) return;/);
  assert.match(wikiSrc, /captureContext:\s*async \(\) =>/);
  assert.match(wikiCss, /\.pw-shell\[data-sidebar-mode="compact"\] \.pw-tree-pane\s*\{[\s\S]*?width:\s*100%;/);
  assert.match(wikiCss, /\.pw-shell\[data-sidebar-mode="compact"\] \.pw-history-drawer\s*\{[\s\S]*?position:\s*absolute;[\s\S]*?inset:\s*0;/);
  assert.match(wikiCss, /\.pw-shell\[data-sidebar-mode="compact"\] \[data-width-toggle="true"\]\s*\{\s*display:\s*none;\s*\}/);

  // MatterXrayView places Wiki in taskSidebarExtensions after Files, removes topbar button, and routes same-project wiki links to sidebar
  assert.match(
    xraySrc,
    /const taskSidebarExtensions:\s*ConversationSidebarExtension\[\]\s*=\s*\[\s*(?:\.\.\.\(taskSideChatExt\.extension \? \[taskSideChatExt\.extension\] : \[\]\),\s*)?taskOverviewExtension,\s*taskFilesExtension,\s*\.\.\.\(taskWikiExtension \? \[taskWikiExtension\] : \[\]\),\s*taskBrowserExt\.extension,/,
  );
  assert.doesNotMatch(xraySrc, /<ProjectWikiHeaderButton/);
  assert.match(xraySrc, /internal\?\.kind === "wiki" && matterProjectRef\.current && internal\.projectId === matterProjectRef\.current\.id/);
  assert.match(xraySrc, /taskSidebarOpenExtensionRef\.current\("wiki"\)/);
  assert.match(xraySrc, /if \(!embedded && !matterProject && taskSidebar\.activeExtensionId === "wiki"\)/);

  // AgentWorkspaceWindow routes external wiki deep links for the mounted task into its right sidebar instead of covering the conversation
  assert.match(workspaceSrc, /if \(mountedMatter\?\.task\.projectId === internal\.projectId\)/);
  assert.match(workspaceSrc, /navigate\(\{\s*type:\s*"sidebar",\s*matterId:\s*activeMountedMatterId,\s*patch:\s*\{\s*open:\s*true,\s*extensionId:\s*"wiki"\s*\}\s*\}\)/);

  // AgentComposer renders a dedicated glyph for silent wiki context
  assert.match(composerSrc, /case "wiki":\s*return <WikiBookGlyph \/>;/);
});
