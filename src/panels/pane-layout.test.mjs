import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  CONVERSATION_STREAM_MIN_WIDTH,
  SIDEBAR_DRAG_COLLAPSE_HYSTERESIS_PX,
  evaluateSidebarDragCollapse,
  resolveObservedBorderBoxWidth,
  resolveSidebarCollapseThreshold,
  solveSplitPaneWidths,
  windowsWorkspaceLayout,
} from "./pane-layout.ts";

test("Windows Snap switches between single-page, collapsed-navigation and wide layouts at CSS pixel boundaries", () => {
  assert.deepEqual([480, 759, 760, 1049, 1050, 1220, 640].map(windowsWorkspaceLayout),
    ["single", "single", "compact", "compact", "wide", "wide", "single"]);
});

test("protects center, left, and right minimum widths when both chat sidebars are open", () => {
  // Reproduces the screenshot scenario: ~870px chat container with wide saved left (320) & right (600) sidebars.
  const layout = solveSplitPaneWidths({
    containerWidth: 870,
    centerMin: 360,
    left: { open: true, desired: 320, min: 200, max: 420 },
    right: { open: true, desired: 600, min: 280, max: 960 },
  });

  assert.equal(layout.canFitBoth, true);
  assert.ok(layout.leftWidth >= 200, `leftWidth ${layout.leftWidth} must be >= 200`);
  assert.ok(layout.rightWidth >= 280, `rightWidth ${layout.rightWidth} must be >= 280`);
  assert.ok(layout.centerWidth >= 360, `centerWidth ${layout.centerWidth} must be >= 360`);
  assert.equal(layout.leftWidth + layout.rightWidth + layout.centerWidth, 870);
  // Dragging either handle further wider must stop cleanly before violating centerMin.
  assert.ok(layout.maxLeft + layout.rightWidth <= 870 - 360);
  assert.ok(layout.leftWidth + layout.maxRight <= 870 - 360);
});

test("preserves exact user-preferred widths when container has ample room", () => {
  const layout = solveSplitPaneWidths({
    containerWidth: 1600,
    centerMin: 360,
    left: { open: true, desired: 280, min: 200, max: 420 },
    right: { open: true, desired: 520, min: 280, max: 960 },
  });

  assert.equal(layout.leftWidth, 280);
  assert.equal(layout.rightWidth, 520);
  assert.equal(layout.centerWidth, 800);
  assert.equal(layout.maxLeft, 420);
  assert.equal(layout.maxRight, 960);
});

test("enforces minimum reading width for 2-pane Inbox and Task Detail views", () => {
  const inbox = solveSplitPaneWidths({
    containerWidth: 780,
    centerMin: 400,
    left: { open: true, desired: 420, min: 200, max: 420 },
  });
  assert.equal(inbox.leftWidth, 380);
  assert.equal(inbox.maxLeft, 380);
  assert.equal(inbox.centerWidth, 400);

  const taskDetail = solveSplitPaneWidths({
    containerWidth: 780,
    centerMin: 360,
    right: { open: true, desired: 640, min: 280, max: 760 },
  });
  assert.equal(taskDetail.rightWidth, 420);
  assert.equal(taskDetail.maxRight, 420);
  assert.equal(taskDetail.centerWidth, 360);
});

test("flags canFitBoth=false and still protects centerMin on ultra-narrow containers", () => {
  const narrow = solveSplitPaneWidths({
    containerWidth: 760,
    centerMin: 360,
    left: { open: true, desired: 256, min: 200, max: 420 },
    right: { open: true, desired: 340, min: 280, max: 960 },
  });

  assert.equal(narrow.canFitBoth, false);
  assert.ok(narrow.centerWidth >= 360);
});

test("allows unbounded right sidebar to expand to full budget while holding tight conversation stream min-width", () => {
  assert.equal(CONVERSATION_STREAM_MIN_WIDTH, 320);

  // Wide desktop task detail: sidebar is no longer artificially stopped at 960px.
  const wideTask = solveSplitPaneWidths({
    containerWidth: 1920,
    centerMin: CONVERSATION_STREAM_MIN_WIDTH,
    right: { open: true, desired: 1700, min: 280 },
  });
  assert.equal(wideTask.maxRight, 1600);
  assert.equal(wideTask.rightWidth, 1600);
  assert.equal(wideTask.centerWidth, 320);

  // 3-pane chat layout with unbounded right sidebar still protects left.min and centerMin.
  const wideChat = solveSplitPaneWidths({
    containerWidth: 1600,
    centerMin: CONVERSATION_STREAM_MIN_WIDTH,
    left: { open: true, desired: 260, min: 200, max: 420 },
    right: { open: true, desired: 1200, min: 280 },
  });
  assert.equal(wideChat.centerWidth, 320);
  assert.ok(wideChat.leftWidth >= 200);
  assert.ok(wideChat.rightWidth > 960, `expected rightWidth ${wideChat.rightWidth} > 960`);
  assert.equal(wideChat.leftWidth + wideChat.rightWidth + wideChat.centerWidth, 1600);
  assert.equal(wideChat.leftWidth + wideChat.maxRight, 1600 - 320);

  // Before first container measurement (containerWidth=0), preserves desired width without NaN/Infinity.
  const initial = solveSplitPaneWidths({
    containerWidth: 0,
    centerMin: CONVERSATION_STREAM_MIN_WIDTH,
    right: { open: true, desired: 1180, min: 280 },
  });
  assert.equal(initial.rightWidth, 1180);
  assert.equal(initial.maxRight, 1180);
});

test("conversation views remove 960px right-sidebar ceiling and wire compact narrow-stream layout", () => {
  const sidebarSrc = readFileSync(new URL("./ConversationSidebar.tsx", import.meta.url), "utf8");
  const matterSrc = readFileSync(new URL("./MatterXrayView.tsx", import.meta.url), "utf8");
  const workspaceSrc = readFileSync(new URL("./AgentWorkspaceWindow.tsx", import.meta.url), "utf8");
  const deskOrgCss = readFileSync(new URL("./styles/desk-org-and-onboarding.css", import.meta.url), "utf8");
  const deskShellCss = readFileSync(new URL("./styles/desk-shell.css", import.meta.url), "utf8");
  const deskRailCss = readFileSync(new URL("./styles/desk-workbench-and-rail.css", import.meta.url), "utf8");

  assert.doesNotMatch(sidebarSrc, /\b960\b/, "ConversationSidebar must not clamp right sidebar to 960px");
  assert.doesNotMatch(matterSrc, /maxWidth:\s*960|max:\s*960/, "MatterXrayView must not cap task sidebar at 960px");
  assert.doesNotMatch(workspaceSrc, /saved\s*<=\s*960|max:\s*960/, "AgentWorkspaceWindow must not cap workspace sidebar at 960px");

  assert.match(matterSrc, /centerMin:\s*CONVERSATION_STREAM_MIN_WIDTH/);
  assert.match(workspaceSrc, /centerMin:\s*CONVERSATION_STREAM_MIN_WIDTH/);
  assert.match(matterSrc, /data-compact-stream=\{isCompactThread \|\| undefined\}/);
  assert.match(workspaceSrc, /data-compact-stream=\{isCompactChatStream \|\| undefined\}/);

  assert.match(deskOrgCss, /\.pp-task-thread-col\[data-compact-stream="true"\]\s+\.pp-task-thread-stream/);
  assert.match(deskShellCss, /\.pp-chat-main\[data-compact-stream="true"\]/);
  assert.match(deskRailCss, /\[data-compact-stream="true"\]\s+\.pp-safety-trigger/);
});

test("resolveObservedBorderBoxWidth stays invariant to padding changes and ignores contentRect", () => {
  const mockElement = (borderBoxWidth) => ({
    getBoundingClientRect: () => ({ width: borderBoxWidth }),
  });

  // Standard array borderBoxSize: padding-right changing 10px <-> 8px alters contentRect
  // (625px <-> 627px) but border-box width stays rock-solid at 635px.
  assert.equal(
    resolveObservedBorderBoxWidth(
      { borderBoxSize: [{ inlineSize: 635.2 }], contentRect: { width: 625.2 } },
      mockElement(635.2),
    ),
    635,
  );
  assert.equal(
    resolveObservedBorderBoxWidth(
      { borderBoxSize: [{ inlineSize: 635.2 }], contentRect: { width: 627.2 } },
      mockElement(635.2),
    ),
    635,
  );

  // Legacy single-object borderBoxSize compatibility fixture (historical ResizeObserver spec form).
  assert.equal(
    resolveObservedBorderBoxWidth(
      { borderBoxSize: { inlineSize: 634.6 }, contentRect: { width: 588.6 } },
      mockElement(634.6),
    ),
    635,
  );

  // Missing or empty borderBoxSize falls back to getBoundingClientRect().width, never contentRect.width.
  assert.equal(
    resolveObservedBorderBoxWidth(
      { borderBoxSize: [], contentRect: { width: 589 } },
      mockElement(635),
    ),
    635,
  );
  assert.equal(
    resolveObservedBorderBoxWidth(
      { contentRect: { width: 589 } },
      mockElement(635),
    ),
    635,
  );

  // Hidden / collapsed container returns 0 cleanly.
  assert.equal(
    resolveObservedBorderBoxWidth(
      { borderBoxSize: [{ inlineSize: 0 }], contentRect: { width: 0 } },
      mockElement(0),
    ),
    0,
  );
});

test("useContainerWidth measures border-box width and compact header CSS does not alter padding-right", () => {
  const paneLayoutSrc = readFileSync(new URL("./pane-layout.ts", import.meta.url), "utf8");
  const deskShellCss = readFileSync(new URL("./styles/desk-shell.css", import.meta.url), "utf8");

  assert.doesNotMatch(
    paneLayoutSrc,
    /entries\[0\]\?\.contentRect/,
    "useContainerWidth must not read contentRect (excludes padding and causes padding-driven resize oscillation)",
  );
  assert.match(
    paneLayoutSrc,
    /observer\.observe\(element,\s*\{\s*box:\s*"border-box"\s*\}\)/,
    "useContainerWidth must observe border-box",
  );

  const compactBlockMatch = deskShellCss.match(/\.pp-shell-main-head\[data-compact="true"\]\s*\{([^}]*)\}/);
  assert.ok(compactBlockMatch, "expected .pp-shell-main-head[data-compact=\"true\"] rule in desk-shell.css");
  assert.doesNotMatch(
    compactBlockMatch[1],
    /\bpadding(?:-(?:right|inline(?:-end)?))?\s*:/,
    ".pp-shell-main-head[data-compact=\"true\"] must not override horizontal padding",
  );
});

test("drag-to-collapse threshold and hysteresis behave predictably across sidebar min widths", () => {
  assert.equal(resolveSidebarCollapseThreshold(280), 232);
  assert.equal(resolveSidebarCollapseThreshold(285), 237);
  assert.equal(resolveSidebarCollapseThreshold(200), 152);
  assert.equal(resolveSidebarCollapseThreshold(100), 52);
  assert.equal(resolveSidebarCollapseThreshold(80), 40);
  assert.equal(resolveSidebarCollapseThreshold(1), 0);
  assert.equal(resolveSidebarCollapseThreshold(Number.NaN), 0);
  assert.equal(resolveSidebarCollapseThreshold(280, 150), 150);
  // Explicit threshold is always clamped strictly below minWidth.
  assert.equal(resolveSidebarCollapseThreshold(280, 320), 279);
  // Hysteresis exit threshold never exceeds minWidth - 1 even with an aggressive explicit threshold.
  assert.equal(
    evaluateSidebarDragCollapse({ rawWidth: 280, minWidth: 280, currentlyPending: true, collapseThreshold: 275 }),
    false,
  );
  assert.equal(
    evaluateSidebarDragCollapse({ rawWidth: 279, minWidth: 280, currentlyPending: true, collapseThreshold: 275 }),
    true,
  );

  // Entering collapse-pending requires pulling down to or below threshold (232px for minWidth 280, 48px past minWidth).
  assert.equal(evaluateSidebarDragCollapse({ rawWidth: 280, minWidth: 280, currentlyPending: false }), false);
  assert.equal(evaluateSidebarDragCollapse({ rawWidth: 233, minWidth: 280, currentlyPending: false }), false);
  assert.equal(evaluateSidebarDragCollapse({ rawWidth: 232, minWidth: 280, currentlyPending: false }), true);
  assert.equal(evaluateSidebarDragCollapse({ rawWidth: 90, minWidth: 280, currentlyPending: false }), true);

  // Pulling back wider applies hysteresis so tiny hand jitter never flickers.
  assert.equal(
    evaluateSidebarDragCollapse({ rawWidth: 232 + SIDEBAR_DRAG_COLLAPSE_HYSTERESIS_PX, minWidth: 280, currentlyPending: true }),
    true,
  );
  assert.equal(
    evaluateSidebarDragCollapse({ rawWidth: 232 + SIDEBAR_DRAG_COLLAPSE_HYSTERESIS_PX + 1, minWidth: 280, currentlyPending: true }),
    false,
  );
});

test("all ConversationSidebar hosts wire onCollapse for drag-to-collapse", () => {
  const sidebarSrc = readFileSync(new URL("./ConversationSidebar.tsx", import.meta.url), "utf8");
  const matterSrc = readFileSync(new URL("./MatterXrayView.tsx", import.meta.url), "utf8");
  const toolsSrc = readFileSync(new URL("./ToolsWorkspaceView.tsx", import.meta.url), "utf8");
  const browserSrc = readFileSync(new URL("./BrowserWorkspaceView.tsx", import.meta.url), "utf8");

  assert.match(sidebarSrc, /evaluateSidebarDragCollapse/);
  assert.match(sidebarSrc, /data-collapse-pending=\{collapsePending \|\| undefined\}/);
  assert.match(matterSrc, /onCollapse=\{\(\) => taskSidebar\.setOpen\(false\)\}/);
  assert.match(toolsSrc, /onCollapse=\{\(\) => sidebar\.setOpen\(false\)\}/);
  assert.match(browserSrc, /onCollapse=\{\(\) => sidebar\.setOpen\(false\)\}/);
});
