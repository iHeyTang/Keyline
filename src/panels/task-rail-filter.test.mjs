import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { readDeskCss } from "./read-desk-css.mjs";
import {
  buildTaskRailFilterChips,
  computeTaskFilterPopoverPosition,
  countActiveTaskRailFilters,
  toggleTaskRailFilterValue,
} from "./task-rail-filter-model.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

test("countActiveTaskRailFilters tracks active project and agent dimensions accurately", () => {
  assert.equal(countActiveTaskRailFilters("all", "all"), 0);
  assert.equal(countActiveTaskRailFilters("unassigned", "all"), 1);
  assert.equal(countActiveTaskRailFilters("proj-1", "all"), 1);
  assert.equal(countActiveTaskRailFilters("all", "agent-1"), 1);
  assert.equal(countActiveTaskRailFilters("proj-1", "agent-1"), 2);
});

test("toggleTaskRailFilterValue selects new option and toggles active non-all option back to all", () => {
  assert.equal(toggleTaskRailFilterValue("all", "proj-1"), "proj-1");
  assert.equal(toggleTaskRailFilterValue("proj-1", "proj-1"), "all");
  assert.equal(toggleTaskRailFilterValue("proj-1", "proj-2"), "proj-2");
  assert.equal(toggleTaskRailFilterValue("proj-1", "all"), "all");
});

test("buildTaskRailFilterChips emits removable chips only for active filters", () => {
  assert.deepEqual(
    buildTaskRailFilterChips({
      projectFilter: "all",
      agentFilter: "all",
      selectedProject: null,
      activeFilterAgent: null,
    }),
    [],
  );

  assert.deepEqual(
    buildTaskRailFilterChips({
      projectFilter: "unassigned",
      agentFilter: "all",
      selectedProject: null,
      activeFilterAgent: null,
    }),
    [{ id: "project", label: "未分类", title: "仅显示未分类任务" }],
  );

  assert.deepEqual(
    buildTaskRailFilterChips({
      projectFilter: "proj-1",
      agentFilter: "agent-1",
      selectedProject: { id: "proj-1", name: "superun", color: "#2563eb", archived: false },
      activeFilterAgent: { id: "agent-1", name: "开发工程师" },
    }),
    [
      { id: "project", label: "superun", color: "#2563eb", title: "项目 · superun" },
      { id: "agent", label: "开发工程师", title: "伙伴 · 开发工程师" },
    ],
  );
});

test("computeTaskFilterPopoverPosition keeps popover inside viewport bounds", () => {
  const normal = computeTaskFilterPopoverPosition(
    { left: 260, right: 292, top: 52, bottom: 84 },
    { width: 1200, height: 800 },
  );
  assert.equal(normal.top, 90);
  assert.equal(normal.left, 56);
  assert.equal(normal.maxHeight, 420);

  const clampedLeft = computeTaskFilterPopoverPosition(
    { left: 100, right: 132, top: 52, bottom: 84 },
    { width: 1200, height: 800 },
  );
  assert.equal(clampedLeft.left, 10);

  const shortViewport = computeTaskFilterPopoverPosition(
    { left: 260, right: 292, top: 300, bottom: 332 },
    { width: 1200, height: 600 },
  );
  assert.equal(shortViewport.maxHeight, 248);
});

test("PaperclipViews task rail uses TaskRailFilterPopover without legacy dual CapsuleSelects", () => {
  const src = fs.readFileSync(path.join(repoRoot, "src/panels/PaperclipViews.tsx"), "utf8");
  assert.match(src, /<TaskRailFilterPopover\b/);
  assert.doesNotMatch(src, /CapsuleSelect/);
  assert.doesNotMatch(src, /pp-task-rail-filters/);
  assert.doesNotMatch(src, /pp-task-rail-filter-btn/);
});

test("sidebar-scoped project hides redundant project filter badge and chip", () => {
  assert.equal(countActiveTaskRailFilters("proj-1", "all", { ignoreProject: true }), 0);
  assert.equal(countActiveTaskRailFilters("proj-1", "agent-1", { ignoreProject: true }), 1);
  assert.deepEqual(
    buildTaskRailFilterChips({
      projectFilter: "proj-1",
      agentFilter: "agent-1",
      selectedProject: { id: "proj-1", name: "superun", color: "#2563eb", archived: false },
      activeFilterAgent: { id: "agent-1", name: "开发工程师" },
      hideProjectChip: true,
    }),
    [{ id: "agent", label: "开发工程师", title: "伙伴 · 开发工程师" }],
  );
});

test("project wiki entry lives in DeskHeader right actions and rail groups share unified header grammar", () => {
  const viewsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/PaperclipViews.tsx"), "utf8");
  const toolsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ProjectToolsView.tsx"), "utf8");
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const cssSrc = readDeskCss(path.join(repoRoot, "src/panels/paperclip-desk.css"));

  // Wiki entry removed from task rail and placed in DeskHeader right actions across all project stages
  assert.doesNotMatch(viewsSrc, /pp-task-rail-project-nav/);
  assert.doesNotMatch(viewsSrc, /pp-task-rail-proj-entry/);
  assert.match(viewsSrc, /pp-topbar-wiki-btn/);
  assert.match(viewsSrc, /headerExtraActions=\{projectWikiHeaderButton\}/);
  assert.match(viewsSrc, /renderMatterDetail\(activeStage\.matterId,\s*\{\s*sidebarToggle,\s*headerActions:\s*projectWikiHeaderButton\s*\}\)/);
  assert.match(toolsSrc, /headerExtraActions\?: ReactNode/);
  assert.match(xraySrc, /headerExtraActions\?: ReactNode/);
  assert.match(workspaceSrc, /headerExtraActions=\{headerActions\}/);

  // Unified Tools & Automations and Tasks top-level headers share identical grammar with flat active tasks and a bottom Completed drawer
  assert.match(viewsSrc, /className="pp-task-rail-group pp-task-rail-tools-section"/);
  assert.match(viewsSrc, /className="pp-task-rail-tools-toggle"[\s\S]*?pp-task-rail-chevron[\s\S]*?<span className="pp-task-rail-group-title">工具与自动化<\/span>\s*<span className="pp-project-rail-count">\{totalCapabilityCount\}<\/span>[\s\S]*?pp-task-rail-tools-add-btn/);
  assert.match(viewsSrc, /className="pp-task-rail-group pp-task-rail-tasks-section"/);
  assert.match(viewsSrc, /className="pp-task-rail-tools-toggle"[\s\S]*?pp-task-rail-chevron[\s\S]*?<span className="pp-task-rail-group-title">任务<\/span>\s*<span className="pp-project-rail-count">\{totalVisibleTasks\}<\/span>[\s\S]*?pp-task-rail-tasks-add-btn/);
  assert.doesNotMatch(viewsSrc, /pp-task-rail-group-btn/);
  assert.match(viewsSrc, /pp-task-rail-closed-toggle/);
  assert.match(cssSrc, /\.pp-topbar-wiki-btn\s*\{/);
  assert.doesNotMatch(cssSrc, /\.pp-task-rail-proj-entry\b/);

  // Wiki / automations / empty DeskHeaders and ProjectWikiView doc bar do not duplicate 项目设置 or + 新建任务
  const wikiSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ProjectWikiView.tsx"), "utf8");
  assert.doesNotMatch(wikiSrc, /项目设置/);
  const wikiHeaderMatch = viewsSrc.match(/activeStage\.kind === "wiki" && \([\s\S]*?<DeskHeader[\s\S]*?\/>\s*\)/);
  assert.ok(wikiHeaderMatch, "Expected wiki DeskHeader block in PaperclipViews.tsx");
  assert.doesNotMatch(wikiHeaderMatch[0], /项目设置|\+ 新建任务/);

  // Task rail items use a single unified status glyph and never stack a separate ::before unread dot
  assert.match(viewsSrc, /<MatterStatusGlyph kind=\{resolveMatterStatusIconKind\(matter\)\} \/>/);
  assert.match(viewsSrc, /<MatterStatusGlyph kind="decision" \/>/);
  assert.doesNotMatch(cssSrc, /\.pp-task-rail-item\[data-unseen="true"\]::before/);

  // Open rail tasks render and pick default selection from unified attention-ordered partition (waiting before in_progress)
  assert.match(viewsSrc, /partitionTaskRailMatters\(agentScopedMatters\)/);
  assert.match(viewsSrc, /railPartition\.openOrdered\.map\(renderSidebarMatterItem\)/);
});
