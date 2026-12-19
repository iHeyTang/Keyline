import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { CONVERSATION_STREAM_MIN_WIDTH, solveSplitPaneWidths, windowsWorkspaceLayout } from "./pane-layout.ts";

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
