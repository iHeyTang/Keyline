import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const repoRoot = path.resolve(import.meta.dirname, "../..");

const { outputFiles } = await build({
  stdin: {
    contents: [
      'export * from "./sidebar-layout-mode.ts";',
    ].join("\n"),
    resolveDir: import.meta.dirname,
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom"],
  loader: { ".css": "empty", ".png": "empty", ".svg": "empty", ".woff2": "empty" },
  logLevel: "silent",
  define: { "import.meta.env.DEV": "false" },
});

const mod = { exports: {} };
const require = createRequire(import.meta.url);
new Function("require", "module", "exports", outputFiles[0].text)(require, mod, mod.exports);

const {
  DEFAULT_SIDEBAR_LAYOUT_MODE,
  AUTO_SIDEBAR_DUAL_MIN_WIDTH,
  AUTO_SIDEBAR_HYSTERESIS_PX,
  UNIFIED_SIDEBAR_DEFAULT_WIDTH,
  UNIFIED_SIDEBAR_MIN_WIDTH,
  UNIFIED_SIDEBAR_MAX_WIDTH,
  parseSidebarLayoutMode,
  nextSidebarLayoutMode,
  resolveSidebarLayoutMode,
  clampUnifiedSidebarWidth,
  computeUnifiedSidebarWidthBudget,
  partitionMattersForUnifiedTree,
  resolveUnifiedSpaceExpanded,
} = mod.exports;

function fakeMatter(id, projectId = null) {
  return {
    task: {
      id,
      title: `Task ${id}`,
      text: `Body ${id}`,
      projectId,
      updatedAt: 1000,
    },
    ownerAgentId: "agent:1",
    collaboratorIds: [],
    matterPhase: "running",
    artifactCount: 0,
  };
}

function fakeProject(id, name, archived = false) {
  return { id, name, archived, color: "#3b82f6" };
}

test("sidebar layout mode defaults to auto, validates persisted values, and resolves width with hysteresis", () => {
  assert.equal(DEFAULT_SIDEBAR_LAYOUT_MODE, "auto");
  assert.equal(parseSidebarLayoutMode("auto"), "auto");
  assert.equal(parseSidebarLayoutMode("single"), "single");
  assert.equal(parseSidebarLayoutMode("dual"), "dual");
  assert.equal(parseSidebarLayoutMode("invalid"), "auto");
  assert.equal(parseSidebarLayoutMode(null), "auto");
  assert.equal(nextSidebarLayoutMode("auto"), "single");
  assert.equal(nextSidebarLayoutMode("single"), "dual");
  assert.equal(nextSidebarLayoutMode("dual"), "auto");

  // Explicit single/dual ignore container width.
  assert.equal(resolveSidebarLayoutMode("single", 1600), "single");
  assert.equal(resolveSidebarLayoutMode("dual", 800), "dual");

  // Auto resolves based on threshold and avoids boundary flicker via hysteresis.
  assert.equal(resolveSidebarLayoutMode("auto", 0), "single");
  assert.equal(resolveSidebarLayoutMode("auto", AUTO_SIDEBAR_DUAL_MIN_WIDTH - 1), "single");
  assert.equal(resolveSidebarLayoutMode("auto", AUTO_SIDEBAR_DUAL_MIN_WIDTH), "dual");
  // Narrowing within hysteresis band stays dual.
  assert.equal(
    resolveSidebarLayoutMode("auto", AUTO_SIDEBAR_DUAL_MIN_WIDTH - AUTO_SIDEBAR_HYSTERESIS_PX, "dual"),
    "dual",
  );
  // Narrowing past hysteresis band switches cleanly to single.
  assert.equal(
    resolveSidebarLayoutMode("auto", AUTO_SIDEBAR_DUAL_MIN_WIDTH - AUTO_SIDEBAR_HYSTERESIS_PX - 1, "dual"),
    "single",
  );
  // Widening from single stays single until reaching AUTO_SIDEBAR_DUAL_MIN_WIDTH.
  assert.equal(
    resolveSidebarLayoutMode("auto", AUTO_SIDEBAR_DUAL_MIN_WIDTH - 1, "single"),
    "single",
  );
  assert.equal(
    resolveSidebarLayoutMode("auto", AUTO_SIDEBAR_DUAL_MIN_WIDTH, "single"),
    "dual",
  );

  assert.equal(clampUnifiedSidebarWidth(100), UNIFIED_SIDEBAR_MIN_WIDTH);
  assert.equal(clampUnifiedSidebarWidth(999), UNIFIED_SIDEBAR_MAX_WIDTH);
  assert.equal(clampUnifiedSidebarWidth(Number.NaN), UNIFIED_SIDEBAR_DEFAULT_WIDTH);
});

test("unified sidebar width budget protects conversation stream and auto-yields on narrow split", () => {
  // Spacious 1280px window with right sidebar open fits all three cleanly.
  const wide = computeUnifiedSidebarWidthBudget({
    containerWidth: 1280,
    desiredWidth: 268,
    rightSidebarOpen: true,
  });
  assert.equal(wide.shouldAutoYield, false);
  assert.equal(wide.width, 268);

  // Small 960px window with right sidebar open clamps smoothly without yielding (220 + 320 + 280 = 820 <= 960).
  const smallWithRight = computeUnifiedSidebarWidthBudget({
    containerWidth: 960,
    desiredWidth: 380,
    rightSidebarOpen: true,
  });
  assert.equal(smallWithRight.shouldAutoYield, false);
  assert.equal(smallWithRight.width, 360);
  assert.equal(smallWithRight.maxWidth, 360);

  // Very narrow 760px window without right sidebar keeps unified sidebar comfortably visible.
  const narrowNoRight = computeUnifiedSidebarWidthBudget({
    containerWidth: 760,
    desiredWidth: 268,
    rightSidebarOpen: false,
  });
  assert.equal(narrowNoRight.shouldAutoYield, false);
  assert.equal(narrowNoRight.width, 268);

  // Very narrow 760px window WITH right sidebar open triggers temporary auto-yield (760 - 320 - 280 = 160 < 220).
  const narrowWithRight = computeUnifiedSidebarWidthBudget({
    containerWidth: 760,
    desiredWidth: 268,
    rightSidebarOpen: true,
  });
  assert.equal(narrowWithRight.shouldAutoYield, true);
});

test("partitionMattersForUnifiedTree groups active, waiting, and closed matters per space and unassigned", () => {
  const projects = [
    fakeProject("proj:a", "Keyline"),
    fakeProject("proj:b", "superun"),
    fakeProject("proj:arch", "Old", true),
  ];
  const result = partitionMattersForUnifiedTree({
    projects,
    primaryActiveMatters: [
      fakeMatter("m1", "proj:a"),
      fakeMatter("m2", null),
      fakeMatter("m3", "proj:deleted"),
    ],
    waitingMatters: [fakeMatter("m4", "proj:b")],
    closedMatters: [fakeMatter("m5", "proj:a"), fakeMatter("m6", "proj:arch")],
  });

  assert.deepEqual(result.unassigned.active.map((m) => m.task.id), ["m2", "m3"]);
  assert.deepEqual(result.byProjectId.get("proj:a").active.map((m) => m.task.id), ["m1"]);
  assert.deepEqual(result.byProjectId.get("proj:a").closed.map((m) => m.task.id), ["m5"]);
  assert.deepEqual(result.byProjectId.get("proj:b").waiting.map((m) => m.task.id), ["m4"]);
  assert.deepEqual(result.byProjectId.get("proj:arch").closed.map((m) => m.task.id), ["m6"]);
});

test("resolveUnifiedSpaceExpanded respects search, manual overrides, selected matter, and default space", () => {
  // Search auto-expands only spaces with matches regardless of overrides.
  assert.equal(resolveUnifiedSpaceExpanded({
    projectId: "proj:a",
    overrideMap: { "proj:a": false },
    isSearching: true,
    totalMatchesInSpace: 2,
    containsSelectedMatter: false,
    isSelectedSpaceStage: false,
    defaultExpandedProjectId: null,
  }), true);
  assert.equal(resolveUnifiedSpaceExpanded({
    projectId: "proj:b",
    overrideMap: { "proj:b": true },
    isSearching: true,
    totalMatchesInSpace: 0,
    containsSelectedMatter: true,
    isSelectedSpaceStage: false,
    defaultExpandedProjectId: "proj:b",
  }), false);

  // Manual override wins when not searching.
  assert.equal(resolveUnifiedSpaceExpanded({
    projectId: "proj:a",
    overrideMap: { "proj:a": false },
    isSearching: false,
    totalMatchesInSpace: 3,
    containsSelectedMatter: false,
    isSelectedSpaceStage: false,
    defaultExpandedProjectId: "proj:a",
  }), false);

  // Without override, space containing selected matter or default space expands automatically.
  assert.equal(resolveUnifiedSpaceExpanded({
    projectId: "proj:b",
    overrideMap: {},
    isSearching: false,
    totalMatchesInSpace: 1,
    containsSelectedMatter: true,
    isSelectedSpaceStage: false,
    defaultExpandedProjectId: "proj:a",
  }), true);
});

test("partitionMattersForUnifiedTree preserves all active tasks beyond 5 in both spaces and unassigned", () => {
  const projects = [fakeProject("proj:a", "Alpha")];
  const spaceActive = [1, 2, 3, 4, 5, 6, 7].map((i) => fakeMatter(`sa${i}`, "proj:a"));
  const unassignedActive = [1, 2, 3, 4, 5, 6, 7].map((i) => fakeMatter(`ua${i}`, null));
  const res = partitionMattersForUnifiedTree({
    projects,
    primaryActiveMatters: [...spaceActive, ...unassignedActive],
    waitingMatters: [fakeMatter("sw1", "proj:a"), fakeMatter("uw1", null)],
    closedMatters: [fakeMatter("sc1", "proj:a")],
  });
  const bucketA = res.byProjectId.get("proj:a");
  assert.deepEqual(bucketA.active.map((m) => m.task.id), spaceActive.map((m) => m.task.id));
  assert.deepEqual(bucketA.waiting.map((m) => m.task.id), ["sw1"]);
  assert.deepEqual(bucketA.closed.map((m) => m.task.id), ["sc1"]);
  assert.deepEqual(res.unassigned.active.map((m) => m.task.id), unassignedActive.map((m) => m.task.id));
  assert.deepEqual(res.unassigned.waiting.map((m) => m.task.id), ["uw1"]);
});

test("topbar keeps a single collapse button without duplicate layout mode toggle", () => {
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const viewsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/PaperclipViews.tsx"), "utf8");

  assert.equal(
    fs.existsSync(path.join(repoRoot, "src/panels/SidebarLayoutModeToggle.tsx")),
    false,
    "Topbar layout mode toggle component must be removed to avoid duplicate sidebar icons",
  );
  assert.doesNotMatch(workspaceSrc, /SidebarLayoutModeToggle/);
  assert.match(workspaceSrc, /className="pp-sidebar-collapse-toggle"/);
  assert.match(workspaceSrc, /\{isPrimarySidebarCollapsed && !hideSidebar && \(/);
  assert.match(viewsSrc, /const sidebarToggle = useUnifiedSidebar \? undefined :/);
});

test("single-sidebar layout integrates cleanly across shell, PaperclipViews, CommandPalette, Settings, and CSS", () => {
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const viewsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/PaperclipViews.tsx"), "utf8");
  const paletteSrc = fs.readFileSync(path.join(repoRoot, "src/panels/CommandPaletteModal.tsx"), "utf8");
  const appearanceSrc = fs.readFileSync(path.join(repoRoot, "src/settings/AppearanceSettings.tsx"), "utf8");
  const settingsNavSrc = fs.readFileSync(path.join(repoRoot, "src/settings/settings-navigation.ts"), "utf8");
  const shellCss = fs.readFileSync(path.join(repoRoot, "src/panels/styles/desk-shell.css"), "utf8");
  const railCss = fs.readFileSync(path.join(repoRoot, "src/panels/styles/desk-workbench-and-rail.css"), "utf8");

  assert.match(workspaceSrc, /useResolvedSidebarLayoutMode\(sidebarLayoutMode,\s*deskContainerWidth\)/);
  assert.match(workspaceSrc, /data-sidebar-layout=\{isUnifiedDesktopShell \? "single" : "dual"\}/);
  assert.match(workspaceSrc, /className="pp-unified-tasks-slot"/);
  assert.match(workspaceSrc, /className="pp-sidebar-resize-handle"/);

  assert.match(viewsSrc, /const useUnifiedSidebar = sidebarLayoutMode === "single"/);
  assert.match(viewsSrc, /data-unified-sidebar=\{useUnifiedSidebar \|\| undefined\}/);
  assert.match(viewsSrc, /\{!useUnifiedSidebar && \(\s*<DeskListSidebar/s);
  assert.match(viewsSrc, /className="pp-unified-space-head"\s+data-project-drop-id=\{archived \? undefined : proj\.id\}/s);
  assert.match(viewsSrc, /setInPlaceWikiProjectId\(\(curr\) => \(curr && curr === effectiveProjectFilter \? curr : null\)\)/);
  assert.doesNotMatch(viewsSrc, /pp-unified-space-caps/, "Single sidebar must not render Wiki/Skills/Actions pills inside spaces");
  assert.doesNotMatch(viewsSrc, /pp-unified-space-empty/, "Single sidebar must not render empty placeholder + New button inside empty spaces");
  assert.doesNotMatch(viewsSrc, /pp-unified-more-btn|sliceVisibleSpaceMatters|expandedAllSpaceTasks|展开其余/, "Single sidebar must list all active tasks directly without a 5-item cap or Show More button");
  assert.match(viewsSrc, /\{bucket\.active\.map\(renderUnifiedMatterItem\)\}/, "Expanded spaces must render all active tasks directly");
  assert.match(viewsSrc, /\{unassignedBucket\.active\.map\(renderUnifiedMatterItem\)\}/, "Expanded unassigned group must render all active tasks directly");
  assert.doesNotMatch(shellCss, /\.pp-unified-more-btn\b/, "Dead Show More button styles must be removed");
  const spacesListIdx = viewsSrc.indexOf("activeProjects.map((proj) => renderUnifiedSpaceNode(proj, false))");
  const unassignedNodeIdx = viewsSrc.indexOf('data-unassigned="true"');
  assert.ok(spacesListIdx > 0 && unassignedNodeIdx > spacesListIdx, "Unassigned tasks node must appear below active spaces as a peer space node");
  assert.match(viewsSrc, /onCreateTask\(activeFilterAgent\?\.id,\s*""\)/, "Unassigned quick-create button must explicitly pass empty projectId");
  assert.match(viewsSrc, /<div\s+className="pp-unified-space-trigger"\s+data-empty="true"/s, "Empty active spaces must render non-interactive heading rather than dead button");
  assert.match(viewsSrc, /const trailingSlot = isCompactTree && state !== "closed"[\s\S]*?className="pp-unified-task-status"[\s\S]*?:\s*timestamp;/, "Single sidebar must place status glyph in trailing slot for active/waiting tasks and reserve timestamp for closed tasks");
  assert.match(viewsSrc, /\{!isCompactTree && \(\s*<span className="pp-task-rail-glyph"/s, "Single sidebar task rows must omit redundant leading status glyph");
  assert.match(viewsSrc, /\{!isCompactTree && \(\s*<span className="pp-task-rail-sub">/s, "Single sidebar task rows must omit second-line description and status badge");

  assert.match(paletteSrc, /id: "cmd:sidebar-layout-auto"/);
  assert.match(paletteSrc, /id: "cmd:sidebar-layout-single"/);
  assert.match(paletteSrc, /id: "cmd:sidebar-layout-dual"/);
  assert.match(appearanceSrc, /data-settings-target="sidebar-layout"/);
  assert.match(appearanceSrc, /mode: "auto"/);
  assert.match(settingsNavSrc, /"sidebar-layout"/);

  assert.match(shellCss, /\.pp-sidebar\[data-layout-mode="single"\]\s*\{\s*width:\s*calc\(var\(--pp-unified-sidebar-width,\s*268px\)\s*-\s*8px\);/s);
  assert.match(shellCss, /\.pp-sidebar\[data-layout-mode="single"\]\[data-collapsed="true"\]/);
  assert.match(shellCss, /\.pp-sidebar\[data-unified-tasks="true"\]\s+\.pp-sidebar-nav/);
  assert.match(viewsSrc, /const compactStatusId = isCompactTree \? `\$\{previewIdPrefix\}-\$\{matter\.task\.id\}-status` : undefined;/, "Single sidebar must expose accessible status description linked to focusable title");
  assert.match(viewsSrc, /<span id=\{compactStatusId\} className="pp-sr-only">\{sidebarStatus\.statusLabel\}<\/span>/);
  assert.match(viewsSrc, /className="pp-unified-space-trailing"/, "Single sidebar spaces must group trailing count and status dot on the right rail");
  assert.match(viewsSrc, /className="pp-unified-space-status"/, "Single sidebar spaces must render active status dot on the right rail and omit idle dots");
  const spaceNodeStart = viewsSrc.indexOf("const renderUnifiedSpaceNode =");
  const spaceNodeEnd = viewsSrc.indexOf('return (\n    <div className="pp-unified-tasks-wrap"', spaceNodeStart);
  assert.ok(spaceNodeStart > 0 && spaceNodeEnd > spaceNodeStart, "renderUnifiedSpaceNode must exist before unified tree return");
  const spaceNodeSrc = viewsSrc.slice(spaceNodeStart, spaceNodeEnd);
  const spaceActionsBlock = spaceNodeSrc.match(/<div className="pp-unified-space-actions">([\s\S]*?)<\/div>/)?.[1] ?? "";
  const spaceActionButtons = Array.from(spaceActionsBlock.matchAll(/<button\b[\s\S]*?<\/button>/g), (m) => m[0]);
  assert.equal(spaceActionButtons.length, 2, "Single sidebar space row actions must contain exactly settings and add buttons");
  assert.match(spaceActionButtons[0], /onEditProject\(proj\)/, "First single-sidebar space action must be space settings");
  assert.match(spaceActionButtons[1], /onCreateTask\(activeFilterAgent\?\.id,\s*proj\.id\)/, "Last (rightmost) single-sidebar space action must be add task (+)");
  const spaceTriggerRule = shellCss.match(/^\.pp-unified-space-trigger\s*\{([^}]*)\}/m)?.[1] ?? "";
  assert.doesNotMatch(spaceTriggerRule, /padding-right/, "Space trigger must not transition padding-right, which slides trailing count/status horizontally on hover leave");
  assert.match(spaceTriggerRule, /height:\s*30px;/);
  assert.match(spaceTriggerRule, /font-size:\s*13\.5px;/);
  const unifiedTaskRowRule = shellCss.match(/^\.pp-task-rail-item\.pp-unified-tree-task\s*\{([^}]*)\}/m)?.[1] ?? "";
  assert.match(unifiedTaskRowRule, /min-height:\s*30px;/);
  const unifiedTaskTitleRule = shellCss.match(/^\.pp-task-rail-item\.pp-unified-tree-task\s+\.pp-task-rail-title\s*\{([^}]*)\}/m)?.[1] ?? "";
  assert.match(unifiedTaskTitleRule, /font-size:\s*13\.5px;/);
  const unifiedTaskRenameRule = shellCss.match(/^\.pp-task-rail-item\.pp-unified-tree-task\s+\.pp-task-rail-rename-input\s*\{([^}]*)\}/m)?.[1] ?? "";
  assert.match(unifiedTaskRenameRule, /box-sizing:\s*border-box;/);
  assert.match(unifiedTaskRenameRule, /height:\s*24px;/);
  assert.match(unifiedTaskRenameRule, /margin:\s*-3px\s+-4px;/);
  assert.match(unifiedTaskRenameRule, /font-size:\s*13\.5px;/);
  assert.match(shellCss, /^\.pp-unified-spaces-section\s+\.pp-sidebar-section-title\s*\{[^}]*font-size:\s*12px;/m);
  assert.match(shellCss, /^\.pp-unified-spaces-section\s+\.pp-sidebar-project-empty\s*\{[^}]*font-size:\s*13px;/m);
  assert.match(shellCss, /^\.pp-unified-spaces-section\s+\.pp-sidebar-project-hint\s*\{[^}]*font-size:\s*12px;/m);
  assert.match(shellCss, /^\.pp-unified-tree-scroll\s+\.pp-task-rail-empty\s*\{[^}]*font-size:\s*13\.5px;/m);
  assert.match(shellCss, /^\.pp-unified-spaces-section\s+\.pp-sidebar-archived-toggle\s*\{[^}]*font-size:\s*12\.5px;/m);
  assert.match(shellCss, /^\.pp-unified-folded-toggle\s*\{[^}]*font-size:\s*12px;/m);
  assert.match(shellCss, /^\.pp-unified-folded-count\s*\{[^}]*font-size:\s*11\.5px;/m);
  const spaceActionsRule = shellCss.match(/^\.pp-unified-space-actions\s*\{([^}]*)\}/m)?.[1] ?? "";
  assert.doesNotMatch(spaceActionsRule, /transition:/, "Space hover actions must swap cleanly without ghost-overlapping restored trailing count/status on mouse leave");
  assert.match(shellCss, /\.pp-unified-space-trailing\s*\{/);
  assert.match(shellCss, /\.pp-unified-space-status\s*\{/);
  assert.match(shellCss, /\.pp-unified-space-head:hover\s+\.pp-unified-space-trailing,\s*\.pp-unified-space-head:focus-within\s+\.pp-unified-space-trailing\s*\{\s*display:\s*none;/s);
  assert.match(shellCss, /\.pp-unified-task-status\s*\{/);
  const unifiedTaskStatusRule = shellCss.match(/^\.pp-unified-task-status\s*\{([^}]*)\}/m)?.[1] ?? "";
  assert.match(unifiedTaskStatusRule, /width:\s*16px;/);
  assert.match(unifiedTaskStatusRule, /height:\s*16px;/);
  assert.doesNotMatch(unifiedTaskStatusRule, /transition:/, "Unified task status icon must not transition opacity, which triggers WebKit compositor snap on hover leave");
  const unifiedTaskStatusSvgRule = shellCss.match(/^\.pp-unified-task-status\s+svg\s*\{([^}]*)\}/m)?.[1] ?? "";
  assert.match(unifiedTaskStatusSvgRule, /width:\s*14px;/);
  assert.match(unifiedTaskStatusSvgRule, /height:\s*14px;/);
  const unifiedTaskMoreSvgRule = shellCss.match(/^\.pp-task-rail-item\.pp-unified-tree-task\s+\.pp-task-rail-more\s*>\s*svg\s*\{([^}]*)\}/m)?.[1] ?? "";
  assert.match(unifiedTaskMoreSvgRule, /right:\s*2px;/);
  assert.match(unifiedTaskMoreSvgRule, /transition:\s*none;/);
  const unifiedTaskTimeRule = shellCss.match(/^\.pp-task-rail-item\.pp-unified-tree-task\s+\.pp-task-rail-time\s*\{([^}]*)\}/m)?.[1] ?? "";
  assert.match(unifiedTaskTimeRule, /transition:\s*none;/);
  assert.match(shellCss, /\.pp-unified-task-status\s+\.pp-subtask-status-icon\[data-tone="warn"\]\s*\{[^}]*#b45309/);
  assert.match(shellCss, /\.pp-task-rail-item\.pp-unified-tree-task:is\(:hover,\s*:has\(:focus-visible\),\s*\[data-menu-open="true"\]\)\s*\.pp-task-rail-more\s+\.pp-unified-task-status\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/s);
  assert.doesNotMatch(shellCss, /\.pp-sidebar\[data-layout-mode="single"\]\s+\.pp-sidebar-nav-primary\s*\{[^}]*grid-template-columns:\s*repeat\(6/s);
  const primaryNavItemRule = shellCss.match(/\.pp-sidebar-nav-primary\s+\.pp-nav-item\s*\{([^}]*)\}/s)?.[1] ?? "";
  assert.match(primaryNavItemRule, /font-size:\s*14px;/);
  assert.match(primaryNavItemRule, /font-weight:\s*var\(--keyline-font-weight-semibold\);/);
  assert.match(primaryNavItemRule, /color:\s*var\(--pp-nav-primary-ink\b/);
  const primaryNavSvgRule = shellCss.match(/\.pp-sidebar-nav-primary\s+\.pp-nav-item\s+svg\s*\{([^}]*)\}/s)?.[1] ?? "";
  assert.match(primaryNavSvgRule, /width:\s*16px;/);
  assert.match(primaryNavSvgRule, /height:\s*16px;/);
  assert.match(primaryNavSvgRule, /opacity:\s*1;/);
  assert.match(primaryNavSvgRule, /transition:\s*none;/);
  assert.match(
    shellCss,
    /\.pp-sidebar-nav-primary\s+\.pp-nav-item:hover\s*\{[^}]*color:\s*var\(--keyline-text-primary\);/s,
  );
  assert.match(
    shellCss,
    /\.pp-sidebar-nav-primary\s+\.pp-nav-item:hover\s+svg\s*\{[^}]*opacity:\s*1;/s,
  );
  assert.match(
    shellCss,
    /\.pp-sidebar-nav-primary\s+\.pp-nav-item\[aria-current="page"\]\s*\{[^}]*font-weight:\s*var\(--keyline-font-weight-semibold\);/s,
  );
  assert.match(railCss, /\.pp-tasks-split-layout\[data-unified-sidebar="true"\]/);
  assert.match(railCss, /\.pp-tasks-split-layout\[data-alternate-rails\]:has\(\.pp-ws-drawer\[data-open\]\)/);

  // Floating sidebar card keeps equal 8px breathing margin on all sides and
  // tightens its lift shadow so neither the right pane nor the window bottom edge clips it.
  const sidebarRule = shellCss.match(/(?:^|\n)\.pp-sidebar\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(sidebarRule, /\bmargin:\s*8px;/);
  assert.doesNotMatch(shellCss, /--pp-sidebar-shadow:\s*0\s+4px\s+20px/);
  assert.doesNotMatch(shellCss, /--pp-sidebar-shadow:\s*0\s+2px\s+14px/);
  const themeSrc = fs.readFileSync(path.join(repoRoot, "src/shared/theme-system.ts"), "utf8");
  assert.doesNotMatch(themeSrc, /0\s+4px\s+20px\s+rgb\(0\s+0\s+0\s*\/\s*34%\)/);
  assert.doesNotMatch(themeSrc, /0\s+2px\s+14px\s+rgb\(0\s+0\s+0\s*\/\s*5\.5%\)/);
});

test("single-sidebar keeps consistent width and resize handle across all sections", () => {
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const shellCss = fs.readFileSync(path.join(repoRoot, "src/panels/styles/desk-shell.css"), "utf8");

  assert.match(
    workspaceSrc,
    /style=\{isUnifiedDesktopShell \? \(\{ "--pp-unified-sidebar-width": `\$\{unifiedSidebarBudget\.width\}px` \} as CSSProperties\) : undefined\}/,
  );
  assert.match(
    workspaceSrc,
    /\{isUnifiedDesktopShell && !isPrimarySidebarCollapsed && \(\s*<div\s+className="pp-sidebar-resize-handle"/s,
  );
  assert.doesNotMatch(workspaceSrc, /\bisUnifiedWideSidebar\b|\bdata-sidebar-wide\b|\bdata-wide=\{/);
  assert.match(
    shellCss,
    /\.pp-sidebar\[data-layout-mode="single"\]\s*\{\s*width:\s*calc\(var\(--pp-unified-sidebar-width,\s*268px\)\s*-\s*8px\);/s,
  );
  assert.match(shellCss, /\.pp-sidebar\[data-layout-mode="single"\]\[data-collapsed="true"\]/);
  assert.doesNotMatch(shellCss, /\.pp-sidebar\[data-layout-mode="single"\]\[data-wide="true"\]/);
  const unifiedNavRule = shellCss.match(/\.pp-sidebar\[data-unified-tasks="true"\]\s+\.pp-sidebar-nav\s*\{([^}]*)\}/s)?.[1] ?? "";
  assert.doesNotMatch(unifiedNavRule, /\bpadding(?:-left|-right|-inline)?\s*:/, "Unified tasks nav must inherit .pp-sidebar-nav horizontal padding (10px) so nav items do not shift when switching sections");
  assert.match(
    workspaceSrc,
    /const showUnifiedSidebarTree = isUnifiedDesktopShell\s*&& !showFirstAgentOnboarding\s*&& activeAgents\.length > 0;/s,
    "Single-sidebar unified spaces+tasks tree must stay active across all navigation sections, not only section === 'tasks'",
  );
  assert.doesNotMatch(
    workspaceSrc,
    /showUnifiedTasksSlot/,
    "Single-sidebar must not gate the unified spaces+tasks tree on section === 'tasks'",
  );
  assert.match(
    workspaceSrc,
    /<UnifiedSidebarTasksTree\b/,
    "AgentWorkspaceWindow must mount UnifiedSidebarTasksTree directly inside the single sidebar",
  );
  assert.match(
    workspaceSrc,
    /activeMatterId=\{section === "tasks"[\s\S]*?\?\s*\(xrayMatterId \?\? selectedTaskId\)\s*:\s*null\}/,
    "Single-sidebar tree must clear selected task highlight when viewing non-task sections such as Tools",
  );
  assert.match(
    workspaceSrc,
    /enabled:\s*\(section === "tasks" \|\| showUnifiedSidebarTree\) && activeProjects\.length > 0/,
    "Task-to-space drag-and-drop must stay enabled across all sections in single-sidebar mode",
  );
  const launcherRs = fs.readFileSync(path.join(repoRoot, "src-tauri/src/launcher.rs"), "utf8");
  assert.match(
    launcherRs,
    /fn build_agent_workspace_window[\s\S]*?\.traffic_light_position\(tauri::LogicalPosition::new\(22\.0,\s*23\.0\)\)/,
    "macOS workspace traffic lights must align vertically with the 42px topbar center when the single sidebar is collapsed",
  );
});
