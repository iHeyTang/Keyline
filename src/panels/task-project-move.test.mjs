import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  computeContextMenuPosition,
  computeProjectPickerPopoverPosition,
  hitTestProjectDropTarget,
  isSameTaskProject,
  normalizeTaskProjectId,
  selectMoveTargetProjects,
  shouldActivateTaskDrag,
} from "./task-project-move-model.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

test("normalizeTaskProjectId and isSameTaskProject treat empty and nullish values consistently", () => {
  assert.equal(normalizeTaskProjectId(undefined), null);
  assert.equal(normalizeTaskProjectId(null), null);
  assert.equal(normalizeTaskProjectId(""), null);
  assert.equal(normalizeTaskProjectId("   "), null);
  assert.equal(normalizeTaskProjectId(" proj:superun "), "proj:superun");

  assert.equal(isSameTaskProject(undefined, null), true);
  assert.equal(isSameTaskProject("", null), true);
  assert.equal(isSameTaskProject("proj:superun", " proj:superun "), true);
  assert.equal(isSameTaskProject("proj:superun", "proj:mofli"), false);
  assert.equal(isSameTaskProject("proj:superun", null), false);
});

test("selectMoveTargetProjects keeps active projects and includes archived project only if currently assigned", () => {
  const projects = [
    { id: "p1", name: "superun", color: "#2563eb", archived: false },
    { id: "p2", name: "legacy", color: "#64748b", archived: true },
    { id: "p3", name: "mofli sdk", color: "#7c3aed", archived: false },
  ];

  assert.deepEqual(
    selectMoveTargetProjects(projects, null).map((p) => p.id),
    ["p1", "p3"],
  );
  assert.deepEqual(
    selectMoveTargetProjects(projects, "p2").map((p) => p.id),
    ["p1", "p2", "p3"],
  );
});

test("computeProjectPickerPopoverPosition opens downward with room and flips upward near bottom edge", () => {
  const down = computeProjectPickerPopoverPosition(
    { left: 380, right: 402, top: 140, bottom: 162 },
    { width: 1200, height: 800 },
  );
  assert.equal(down.placement, "down");
  assert.equal(down.top, 168);
  assert.equal(down.bottom, undefined);
  assert.equal(down.left, 178);

  const up = computeProjectPickerPopoverPosition(
    { left: 380, right: 402, top: 720, bottom: 742 },
    { width: 1200, height: 800 },
  );
  assert.equal(up.placement, "up");
  assert.equal(up.top, undefined);
  assert.equal(up.bottom, 86);
  assert.equal(up.maxHeight, 360);

  const clampedLeft = computeProjectPickerPopoverPosition(
    { left: 40, right: 62, top: 120, bottom: 142 },
    { width: 1200, height: 800 },
  );
  assert.equal(clampedLeft.left, 10);
});

test("computeContextMenuPosition stays within viewport horizontally and vertically", () => {
  const normal = computeContextMenuPosition(
    { x: 320, y: 220 },
    { width: 1200, height: 800 },
  );
  assert.equal(normal.placement, "down");
  assert.equal(normal.left, 320);
  assert.equal(normal.top, 220);

  const nearRightBottom = computeContextMenuPosition(
    { x: 1120, y: 740 },
    { width: 1200, height: 800 },
  );
  assert.equal(nearRightBottom.placement, "up");
  assert.equal(nearRightBottom.left, 892);
  assert.equal(nearRightBottom.bottom, 60);
});

test("shouldActivateTaskDrag and hitTestProjectDropTarget behave accurately", () => {
  assert.equal(shouldActivateTaskDrag({ x: 100, y: 100 }, { x: 103, y: 104 }, 6), false);
  assert.equal(shouldActivateTaskDrag({ x: 100, y: 100 }, { x: 106, y: 100 }, 6), true);

  const targets = [
    { projectId: "proj:superun", rect: { left: 10, right: 190, top: 200, bottom: 230 } },
    { projectId: "proj:mofli", rect: { left: 10, right: 190, top: 232, bottom: 262 } },
  ];
  assert.equal(hitTestProjectDropTarget({ x: 80, y: 215 }, targets), "proj:superun");
  assert.equal(hitTestProjectDropTarget({ x: 80, y: 250 }, targets), "proj:mofli");
  assert.equal(hitTestProjectDropTarget({ x: 240, y: 215 }, targets), null);
});

test("task rail, task header, and sidebar project drop targets are wired consistently", () => {
  const paperclipSrc = fs.readFileSync(path.join(repoRoot, "src/panels/PaperclipViews.tsx"), "utf8");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");

  assert.match(paperclipSrc, /<TaskProjectPickerPopover\b/);
  assert.match(paperclipSrc, /onContextMenu=/);
  assert.match(paperclipSrc, /onTaskRowPointerDown/);
  assert.doesNotMatch(paperclipSrc, /CapsuleSelect/);

  assert.match(xraySrc, /<TaskProjectPickerPopover\b/);
  assert.match(xraySrc, /pp-header-project-btn/);

  assert.match(workspaceSrc, /useTaskProjectDrag/);
  assert.match(workspaceSrc, /data-project-drop-id=\{proj\.id\}/);
  assert.match(workspaceSrc, /onMoveMatterToProject=\{handleMoveMatterToProject\}/);
});
