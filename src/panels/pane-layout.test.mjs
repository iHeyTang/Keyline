import assert from "node:assert/strict";
import test from "node:test";
import { solveSplitPaneWidths } from "./pane-layout.ts";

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
