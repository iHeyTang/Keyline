import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  buildPluginDeskHeaderActionDescriptors,
  formatHeaderFolderTail,
  partitionDeskHeaderActions,
  resolveMatterHeaderLayout,
  resolveSidebarTransitionOnMatterSwitch,
  resolveStageContextProject,
} from "./desk-header-actions.ts";
import { resolveObservedBorderBoxWidth } from "./pane-layout.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");

test("resolveStageContextProject drives header context from stage subject regardless of navigation entry", () => {
  const projA = { id: "proj-a", name: "Keyline" };
  const projB = { id: "proj-b", name: "Superun" };
  const projectsById = new Map([
    [projA.id, projA],
    [projB.id, projB],
  ]);

  // Task belonging to projA opened from global Tasks or Automations (no scoped project filter)
  assert.equal(
    resolveStageContextProject({
      subjectKind: "matter",
      matterProjectId: "proj-a",
      scopedProjectId: undefined,
      projectsById,
    }),
    projA,
  );

  // Same task opened from Project A nav produces the exact same resolved project
  assert.equal(
    resolveStageContextProject({
      subjectKind: "matter",
      matterProjectId: "proj-a",
      scopedProjectId: "proj-a",
      projectsById,
    }),
    projA,
  );

  // Unassigned task never leaks an unrelated scoped project once loaded
  assert.equal(
    resolveStageContextProject({
      subjectKind: "matter",
      matterProjectId: null,
      matterLoaded: true,
      scopedProjectId: "proj-a",
      projectsById,
    }),
    undefined,
  );

  // In-place Wiki override takes precedence when explicitly opened
  assert.equal(
    resolveStageContextProject({
      subjectKind: "matter",
      matterProjectId: "proj-a",
      wikiOverrideProjectId: "proj-b",
      projectsById,
    }),
    projB,
  );

  // Non-matter project stages fall back cleanly to scopedProjectId
  assert.equal(
    resolveStageContextProject({
      subjectKind: "tools",
      scopedProjectId: "proj-b",
      projectsById,
    }),
    projB,
  );
});

test("partitionDeskHeaderActions orders primary/plugin/context groups and folds compact overflow from one source of truth", () => {
  const triggered = [];
  const pluginDescriptors = buildPluginDeskHeaderActionDescriptors(
    [
      {
        pluginSlug: "terminal",
        pluginName: "Terminal",
        actionId: "open",
        label: "打开终端",
        slot: "desk.header",
        rpcMethod: "terminal.open",
        tone: "default",
      },
      {
        pluginSlug: "worktree-env",
        pluginName: "Worktree Env",
        actionId: "restart",
        label: "重启服务",
        slot: "desk.header",
        rpcMethod: "env.restart",
        tone: "default",
      },
    ],
    (act) => { triggered.push(act.actionId); },
  );

  const items = [
    {
      id: "context.project_wiki",
      group: "context",
      priority: 10,
      collapsible: false,
      label: "资料库",
      onSelect: () => {},
    },
    {
      id: "matter.rename",
      group: "primary",
      priority: 10,
      collapsible: true,
      visibility: "overflow_only",
      label: "重命名任务",
      onSelect: () => {},
    },
    {
      id: "matter.shelve",
      group: "primary",
      priority: 30,
      collapsible: true,
      label: "搁置",
      onSelect: () => {},
    },
    {
      id: "matter.project",
      group: "primary",
      priority: 20,
      collapsible: true,
      label: "Keyline",
      onSelect: () => {},
    },
    ...pluginDescriptors,
  ];

  // Expanded header: primary -> plugin (higher priority first) -> context; overflow_only omitted
  const expanded = partitionDeskHeaderActions(items, { compact: false });
  assert.deepEqual(
    expanded.inline.map((i) => i.id),
    [
      "matter.project",
      "matter.shelve",
      "plugin:terminal:open",
      "plugin:worktree-env:restart",
      "context.project_wiki",
    ],
  );
  assert.deepEqual(expanded.overflow, []);

  // Compact header: collapsible & overflow_only fold into overflow; non-collapsible context stays inline
  const compact = partitionDeskHeaderActions(items, { compact: true });
  assert.deepEqual(compact.inline.map((i) => i.id), ["context.project_wiki"]);
  assert.deepEqual(
    compact.overflow.map((i) => i.id),
    [
      "matter.rename",
      "matter.project",
      "matter.shelve",
      "plugin:terminal:open",
      "plugin:worktree-env:restart",
    ],
  );

  // Triggering a plugin action invokes callback cleanly
  expanded.inline.find((i) => i.id === "plugin:terminal:open")?.onSelect();
  assert.deepEqual(triggered, ["open"]);

  // menu_only items always appear in overflow (both expanded and compact headers)
  const withMenuOnly = [
    ...items,
    {
      id: "matter.terminate",
      group: "primary",
      priority: 90,
      collapsible: true,
      visibility: "menu_only",
      tone: "danger",
      dividerBefore: true,
      label: "终止任务",
      onSelect: () => {},
    },
  ];
  const expandedWithMenu = partitionDeskHeaderActions(withMenuOnly, { compact: false });
  assert.deepEqual(expandedWithMenu.overflow.map((i) => i.id), ["matter.terminate"]);
  const compactWithMenu = partitionDeskHeaderActions(withMenuOnly, { compact: true });
  assert.equal(compactWithMenu.overflow.at(-1)?.id, "matter.terminate");
});

test("resolveSidebarTransitionOnMatterSwitch keeps open sidebar open and follows switched task", () => {
  // Open overview stays open on overview
  const stayOverview = resolveSidebarTransitionOnMatterSwitch({
    prevProjectId: "proj-a",
    nextProjectId: "proj-b",
    sidebarOpen: true,
    activeExtensionId: "overview",
  });
  assert.deepEqual(stayOverview, {
    nextOpen: true,
    nextFullscreen: false,
    nextExtensionId: "overview",
    resetCompanionTool: true,
    resetTransientPreviews: true,
  });

  // Open files stays open on files
  const stayFiles = resolveSidebarTransitionOnMatterSwitch({
    prevProjectId: "proj-a",
    nextProjectId: null,
    sidebarOpen: true,
    activeExtensionId: "files",
  });
  assert.equal(stayFiles.nextOpen, true);
  assert.equal(stayFiles.nextExtensionId, "files");

  // Switching tasks never carries over a previously opened tool.
  const sameProjectTools = resolveSidebarTransitionOnMatterSwitch({
    prevProjectId: "proj-a",
    nextProjectId: "proj-a",
    sidebarOpen: true,
    activeExtensionId: "tools",
  });
  assert.equal(sameProjectTools.nextOpen, true);
  assert.equal(sameProjectTools.nextExtensionId, "overview");
  assert.equal(sameProjectTools.resetCompanionTool, true);

  // Open tools switching to a different project keeps sidebar open but resets stale companion tool
  const diffProjectTools = resolveSidebarTransitionOnMatterSwitch({
    prevProjectId: "proj-a",
    nextProjectId: "proj-b",
    sidebarOpen: true,
    activeExtensionId: "tools",
  });
  assert.equal(diffProjectTools.nextOpen, true);
  assert.equal(diffProjectTools.resetCompanionTool, true);

  // Closed sidebar stays closed unless explicitly requested
  const stayClosed = resolveSidebarTransitionOnMatterSwitch({
    prevProjectId: "proj-a",
    nextProjectId: "proj-b",
    sidebarOpen: false,
    activeExtensionId: "overview",
  });
  assert.equal(stayClosed.nextOpen, false);

  // Open wiki stays open across project tasks and falls back to overview on unassigned tasks
  const stayWiki = resolveSidebarTransitionOnMatterSwitch({
    prevProjectId: "proj-a",
    nextProjectId: "proj-b",
    sidebarOpen: true,
    activeExtensionId: "wiki",
  });
  assert.equal(stayWiki.nextOpen, true);
  assert.equal(stayWiki.nextExtensionId, "wiki");

  const leaveWikiForUnassigned = resolveSidebarTransitionOnMatterSwitch({
    prevProjectId: "proj-a",
    nextProjectId: null,
    sidebarOpen: true,
    activeExtensionId: "wiki",
  });
  assert.equal(leaveWikiForUnassigned.nextOpen, true);
  assert.equal(leaveWikiForUnassigned.nextExtensionId, "overview");

  // Explicit reveal request opens sidebar to requested extension even if previously closed
  const revealFiles = resolveSidebarTransitionOnMatterSwitch({
    prevProjectId: "proj-a",
    nextProjectId: "proj-b",
    sidebarOpen: false,
    activeExtensionId: "overview",
    explicitOpenExtension: "files",
  });
  assert.equal(revealFiles.nextOpen, true);
  assert.equal(revealFiles.nextExtensionId, "files");

  const revealWiki = resolveSidebarTransitionOnMatterSwitch({
    prevProjectId: "proj-a",
    nextProjectId: "proj-b",
    sidebarOpen: false,
    activeExtensionId: "overview",
    explicitOpenExtension: "wiki",
  });
  assert.equal(revealWiki.nextOpen, true);
  assert.equal(revealWiki.nextExtensionId, "wiki");
});

test("formatHeaderFolderTail formats long folder paths cleanly", () => {
  assert.equal(formatHeaderFolderTail("/Users/alice/CodeRepo/Keyline/"), "…/CodeRepo/Keyline");
  assert.equal(formatHeaderFolderTail("Keyline"), "Keyline");
});

test("all task entry points wire unified DeskHeaderActionBar, in-place Wiki, plugin desk.header, and persistent task sidebar", () => {
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const viewsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/PaperclipViews.tsx"), "utf8");
  const autoSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AutomationsWorkspaceView.tsx"), "utf8");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const drawerSrc = fs.readFileSync(path.join(repoRoot, "src/panels/WorkspaceBottomDrawer.tsx"), "utf8");

  // MatterXrayView uses DeskHeaderActionBar, renders plugin desk.header actions, and hosts project Wiki in the right sidebar
  assert.match(xraySrc, /<DeskHeaderActionBar/);
  assert.match(xraySrc, /buildPluginDeskHeaderActionDescriptors\(\s*workspacePlugins\.headerActions/);
  assert.doesNotMatch(xraySrc, /<ProjectWikiHeaderButton/);
  assert.match(xraySrc, /useConversationWikiExtension\(/);
  assert.match(xraySrc, /hasWikiButton:\s*false/);
  // Redundant Docs (N) button and task management overflow menu removed from topbar;
  // project breadcrumb sits on the left and lifecycle actions sit above the composer
  assert.doesNotMatch(xraySrc, /id:\s*"matter\.docs"/);
  assert.match(xraySrc, /className="pp-header-project-crumb"/);
  assert.match(xraySrc, /className="pp-composer-top-rail"/);
  assert.match(xraySrc, /className="pp-composer-lifecycle-actions"/);
  for (const removedId of [
    "matter.rename",
    "matter.project",
    "matter.owner",
    "matter.shelve",
    "matter.resume",
    "matter.edit_waiting",
    "matter.reopen",
    "matter.complete",
    "matter.restart",
    "matter.terminate",
    "matter.delete",
  ]) {
    assert.doesNotMatch(xraySrc, new RegExp(`id:\\s*"${removedId.replace(".", "\\.")}"`));
  }
  assert.doesNotMatch(xraySrc, /id:\s*`matter\.retry_runtime\./);
  assert.match(xraySrc, /id:\s*"matter\.share"/);

  // Switching matterId never collapses an open sidebar
  const matterSwitchMatch = xraySrc.match(
    /useEffect\(\(\) => \{\s*if \(prevMatterIdRef\.current === matterId\) return;[\s\S]*?resolveSidebarTransitionOnMatterSwitch\([\s\S]*?\}, \[matterId,/,
  );
  assert.ok(matterSwitchMatch, "Expected matterId switch effect using resolveSidebarTransitionOnMatterSwitch");
  assert.doesNotMatch(matterSwitchMatch[0], /taskSidebar\.setOpen\(false\)/);

  // Non-task Space stages in TasksView retain in-place Wiki; Automations is peer-level to Spaces and never embeds Space Wiki
  assert.match(viewsSrc, /resolveStageContextProject\(/);
  assert.match(viewsSrc, /if \(wikiActive && wikiStageProject\) return \{ kind: "wiki", project: wikiStageProject \};/);
  assert.doesNotMatch(autoSrc, /<ProjectWikiView/);
  assert.doesNotMatch(autoSrc, /<ProjectWikiHeaderButton/);

  // Each task's sidebar survives workspace and wiki switches independently.
  assert.match(workspaceSrc, /workbench\.taskSidebars\.get\(matterId\) \?\? defaultTaskSidebar/);
  assert.match(workspaceSrc, /sidebarOpen=\{!embedded && taskSidebar\.open\}/);
  assert.match(workspaceSrc, /sidebarExtensionId=\{taskSidebar\.extensionId\}/);

  // WorkspaceBottomDrawer tracks request settlement to avoid flashing stale plugin badges/panels on task switch
  assert.match(drawerSrc, /const isSettled = state\.key === contextKey;/);
  assert.match(drawerSrc, /if \(reqSeqRef\.current !== seq\) return;/);
});

test("shell header aligns leading controls with DeskListSidebar head padding while giving title-only headers breathing room", () => {
  const deskShellCss = fs.readFileSync(path.join(repoRoot, "src/panels/styles/desk-shell.css"), "utf8");
  const webShellCss = fs.readFileSync(path.join(repoRoot, "src/web/web-shell.css"), "utf8");

  assert.match(deskShellCss, /\.pp-shell-header\s*\{[\s\S]*?padding:\s*0 0 0 18px;/);
  assert.match(deskShellCss, /\.pp-shell-header:has\(\.pp-shell-header-leading\)\s*\{\s*padding-left:\s*12px;\s*\}/);
  assert.match(deskShellCss, /\.pp-list-rail-head\s*\{[\s\S]*?padding:\s*12px 12px 8px;/);
  assert.match(webShellCss, /:root\[data-web-shell="true"\] \.pp-shell-header\s*\{\s*padding-left:\s*18px;\s*\}/);
  assert.match(webShellCss, /:root\[data-web-shell="true"\] \.pp-shell-header:has\(\.pp-shell-header-leading\)\s*\{\s*padding-left:\s*12px;\s*\}/);
});

test("resolveMatterHeaderLayout degrades heavy task headers across wide, medium, narrow, and ultra-narrow widths without crushing title", () => {
  const heavyTask = {
    sideOpen: false,
    hasLeadingControl: true,
    hasProjectCrumb: true,
    hasStatusPill: true,
    memberCount: 3,
    hasLedgerChip: true,
    pluginBadgeCount: 1,
    pluginActionCount: 0,
    hasWikiButton: true,
  };

  // Wide desktop: everything expanded
  const veryWide = resolveMatterHeaderLayout({ ...heavyTask, mainHeadWidth: 960 });
  assert.equal(veryWide.density, "wide");
  assert.equal(veryWide.compact, false);
  assert.equal(veryWide.showProjectCrumb, true);
  assert.equal(veryWide.showStatusPill, true);
  assert.equal(veryWide.showMembers, true);
  assert.equal(veryWide.compactMembers, false);
  assert.equal(veryWide.showLedgerChip, true);
  assert.equal(veryWide.maxInlinePluginBadges, 1);
  assert.equal(veryWide.hasFoldedSummary, false);

  // Medium: compacts Wiki → icon, members → avatars, keeps project/status/ledger/1 capped plugin badge
  const medium = resolveMatterHeaderLayout({ ...heavyTask, mainHeadWidth: 780 });
  assert.equal(medium.density, "medium");
  assert.equal(medium.compact, true);
  assert.equal(medium.compactMembers, true);
  assert.equal(medium.showProjectCrumb, true);
  assert.equal(medium.showStatusPill, true);
  assert.equal(medium.showMembers, true);
  assert.equal(medium.showLedgerChip, true);
  assert.equal(medium.maxInlinePluginBadges, 1);

  // Narrow (512px): folds plugin badge, project crumb, and status pill into `⋮`; keeps title + avatars + alert chip
  const narrow512 = resolveMatterHeaderLayout({ ...heavyTask, mainHeadWidth: 512 });
  assert.equal(narrow512.density, "narrow");
  assert.equal(narrow512.compact, true);
  assert.equal(narrow512.maxInlinePluginBadges, 0);
  assert.equal(narrow512.showProjectCrumb, false);
  assert.equal(narrow512.showStatusPill, false);
  assert.equal(narrow512.showMembers, true);
  assert.equal(narrow512.compactMembers, true);
  assert.equal(narrow512.showLedgerChip, true);
  assert.equal(narrow512.hasFoldedSummary, true);

  // Ultra-narrow (400px): folds avatars too, still keeps high-signal ledger alert chip next to readable title
  const ultraNarrow400 = resolveMatterHeaderLayout({ ...heavyTask, mainHeadWidth: 400 });
  assert.equal(ultraNarrow400.density, "narrow");
  assert.equal(ultraNarrow400.showMembers, false);
  assert.equal(ultraNarrow400.showLedgerChip, true);

  // Extreme narrow (280px): folds final alert chip into `⋮` so title remains legible
  const extremeNarrow = resolveMatterHeaderLayout({ ...heavyTask, mainHeadWidth: 280 });
  assert.equal(extremeNarrow.density, "narrow");
  assert.equal(extremeNarrow.showLedgerChip, false);
  assert.equal(extremeNarrow.hasFoldedSummary, true);

  // Simple task with few chips does NOT unnecessarily hide status/members at 512px
  const simpleTask512 = resolveMatterHeaderLayout({
    mainHeadWidth: 512,
    sideOpen: false,
    hasLeadingControl: true,
    hasProjectCrumb: false,
    hasStatusPill: true,
    memberCount: 1,
    hasLedgerChip: false,
    pluginBadgeCount: 0,
    pluginActionCount: 0,
    hasWikiButton: false,
  });
  assert.equal(simpleTask512.density, "wide");
  assert.equal(simpleTask512.compact, false);
  assert.equal(simpleTask512.showStatusPill, true);
  assert.equal(simpleTask512.showMembers, true);
  assert.equal(simpleTask512.hasFoldedSummary, false);

  // Typical desktop task with inline Share button keeps Share inline in wide and medium without spawning `⋮`,
  // and only folds Share into narrow overflow when space is genuinely exhausted
  const desktopShareTask = {
    sideOpen: true,
    hasLeadingControl: true,
    hasProjectCrumb: true,
    hasStatusPill: true,
    memberCount: 1,
    hasLedgerChip: false,
    pluginBadgeCount: 0,
    pluginActionCount: 0,
    hasShareButton: true,
    hasWikiButton: false,
  };
  const desktopWide = resolveMatterHeaderLayout({ ...desktopShareTask, mainHeadWidth: 760 });
  assert.equal(desktopWide.density, "wide");
  assert.equal(desktopWide.showShareInline, true);
  assert.equal(desktopWide.hasFoldedSummary, false);

  const desktopMedium = resolveMatterHeaderLayout({ ...desktopShareTask, mainHeadWidth: 560 });
  assert.equal(desktopMedium.density, "medium");
  assert.equal(desktopMedium.compactMembers, true);
  assert.equal(desktopMedium.showShareInline, true);
  assert.equal(desktopMedium.hasFoldedSummary, false);

  const desktopNarrow = resolveMatterHeaderLayout({ ...desktopShareTask, mainHeadWidth: 480 });
  assert.equal(desktopNarrow.density, "narrow");
  assert.equal(desktopNarrow.showShareInline, false);
  assert.equal(desktopNarrow.showProjectCrumb, true);

  const desktopNarrowCrumb = resolveMatterHeaderLayout({ ...desktopShareTask, mainHeadWidth: 440 });
  assert.equal(desktopNarrowCrumb.density, "narrow");
  assert.equal(desktopNarrowCrumb.showShareInline, false);
  assert.equal(desktopNarrowCrumb.showProjectCrumb, false);
  assert.equal(desktopNarrowCrumb.hasFoldedSummary, true);
});

test("header overlap guardrails clip horizontal overflow safely without clipping ext-switcher menu and cap plugin badges", () => {
  const deskShellCss = fs.readFileSync(path.join(repoRoot, "src/panels/styles/desk-shell.css"), "utf8");
  const pluginCss = fs.readFileSync(path.join(repoRoot, "src/panels/plugin-surfaces.css"), "utf8");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const actionBarSrc = fs.readFileSync(path.join(repoRoot, "src/panels/DeskHeaderActionBar.tsx"), "utf8");

  assert.match(deskShellCss, /\.pp-shell-title-group:not\(:has\(\.pp-ext-switcher-menu\)\)\s*\{\s*overflow-x:\s*clip;\s*overflow-y:\s*visible;\s*\}/);
  assert.match(deskShellCss, /\.pp-shell-main-head\[data-compact="true"\] \.pp-shell-drag-spacer\s*\{\s*min-width:\s*0;\s*\}/);
  assert.match(pluginCss, /\.pp-shell-header-actions \.kl-plugin-badge\s*\{[\s\S]*?max-width:\s*132px;/);
  assert.match(pluginCss, /\.pp-shell-header-actions \.kl-plugin-badge > span[\s\S]*?text-overflow:\s*ellipsis;/);
  assert.match(xraySrc, /resolveMatterHeaderLayout\(/);
  assert.match(xraySrc, /overflowHeader=\{overflowHeaderNode\}/);
  assert.doesNotMatch(xraySrc, /handleToggleSubtasksOverview/);
  assert.equal((xraySrc.match(/subtaskProgress\.headerChipLabel/g) ?? []).length, 1);
  assert.match(actionBarSrc, /className="pp-header-menu-summary"/);
});

test("header compact mode reaches a stable fixed point across critical widths without padding-driven oscillation", () => {
  const taskHeader = {
    sideOpen: true,
    hasLeadingControl: true,
    hasProjectCrumb: true,
    hasStatusPill: true,
    memberCount: 1,
    hasLedgerChip: false,
    pluginBadgeCount: 0,
    pluginActionCount: 0,
    hasShareButton: true,
    hasWikiButton: false,
  };

  // Sweep around the wide <-> medium threshold (626px) and verify that even if padding-right
  // were to change (10px vs 8px), border-box observation keeps resolveMatterHeaderLayout invariant.
  for (let borderBoxWidth = 615; borderBoxWidth <= 645; borderBoxWidth += 1) {
    const initialWidth = resolveObservedBorderBoxWidth(
      { borderBoxSize: [{ inlineSize: borderBoxWidth }], contentRect: { width: borderBoxWidth - 10 } },
      { getBoundingClientRect: () => ({ width: borderBoxWidth }) },
    );
    const firstPlan = resolveMatterHeaderLayout({ ...taskHeader, mainHeadWidth: initialWidth });

    const nextPaddingRight = firstPlan.compact ? 8 : 10;
    const afterTransitionWidth = resolveObservedBorderBoxWidth(
      {
        borderBoxSize: [{ inlineSize: borderBoxWidth }],
        contentRect: { width: borderBoxWidth - nextPaddingRight },
      },
      { getBoundingClientRect: () => ({ width: borderBoxWidth }) },
    );
    const secondPlan = resolveMatterHeaderLayout({ ...taskHeader, mainHeadWidth: afterTransitionWidth });

    assert.equal(afterTransitionWidth, borderBoxWidth);
    assert.deepEqual(
      secondPlan,
      firstPlan,
      `header layout oscillated at borderBoxWidth=${borderBoxWidth}`,
    );
  }

  // Exact boundary check for the reproduced task header.
  assert.equal(resolveMatterHeaderLayout({ ...taskHeader, mainHeadWidth: 625 }).compact, true);
  assert.equal(resolveMatterHeaderLayout({ ...taskHeader, mainHeadWidth: 626 }).compact, false);

  // Side-closed header (padding-right: 46px) must not double-subtract rightInset via contentRect.
  const closedBorderWidth = resolveObservedBorderBoxWidth(
    { borderBoxSize: [{ inlineSize: 662 }], contentRect: { width: 616 } },
    { getBoundingClientRect: () => ({ width: 662 }) },
  );
  assert.equal(closedBorderWidth, 662);
  assert.equal(
    resolveMatterHeaderLayout({ ...taskHeader, sideOpen: false, mainHeadWidth: closedBorderWidth }).compact,
    false,
  );
});
