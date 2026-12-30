import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { readDeskCss } from "./read-desk-css.mjs";
import {
  isAutomationMatterNeedsAttention,
  summarizeAutomationsNavActivity,
} from "./automation-view-model.ts";
import {
  buildTaskRailFilterChips,
  computeTaskFilterPopoverPosition,
  countActiveTaskRailFilters,
  toggleTaskRailFilterValue,
} from "./task-rail-filter-model.ts";
import {
  clampTaskRailToolsMaxHeight,
  computeBottomToolsPaneDragHeight,
  DEFAULT_TASK_RAIL_TOOLS_MAX_HEIGHT,
  MIN_TASK_RAIL_TASKS_HEIGHT,
  MIN_TASK_RAIL_TOOLS_HEIGHT,
  readTaskRailToolsMaxHeight,
  writeTaskRailToolsMaxHeight,
} from "./task-rail-split-model.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

test("countActiveTaskRailFilters tracks active project, agent, and source dimensions accurately", () => {
  assert.equal(countActiveTaskRailFilters("all", "all"), 0);
  assert.equal(countActiveTaskRailFilters("unassigned", "all"), 1);
  assert.equal(countActiveTaskRailFilters("proj-1", "all"), 1);
  assert.equal(countActiveTaskRailFilters("all", "agent-1"), 1);
  assert.equal(countActiveTaskRailFilters("proj-1", "agent-1"), 2);
  assert.equal(countActiveTaskRailFilters("all", "all", { sourceFilter: "manual" }), 1);
  assert.equal(countActiveTaskRailFilters("proj-1", "agent-1", { sourceFilter: "automated" }), 3);
  assert.equal(countActiveTaskRailFilters("proj-1", "all", { ignoreProject: true, sourceFilter: "manual" }), 1);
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

  assert.deepEqual(
    buildTaskRailFilterChips({
      projectFilter: "all",
      agentFilter: "all",
      sourceFilter: "manual",
      selectedProject: null,
      activeFilterAgent: null,
    }),
    [{ id: "source", label: "手动任务", title: "仅显示手动发起与已接管的任务" }],
  );

  assert.deepEqual(
    buildTaskRailFilterChips({
      projectFilter: "all",
      agentFilter: "all",
      sourceFilter: "automated",
      selectedProject: null,
      activeFilterAgent: null,
    }),
    [{ id: "source", label: "定时与自动化", title: "仅显示定时与自动化触发的任务" }],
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
  const xraySrc = fs.readFileSync(path.join(repoRoot, "src/panels/MatterXrayView.tsx"), "utf8");
  const headerBarSrc = fs.readFileSync(path.join(repoRoot, "src/panels/DeskHeaderActionBar.tsx"), "utf8");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const cssSrc = readDeskCss(path.join(repoRoot, "src/panels/paperclip-desk.css"));

  // Wiki entry removed from task rail: non-task project headers keep ProjectWikiHeaderButton while tasks host Wiki in the right sidebar
  assert.doesNotMatch(viewsSrc, /pp-task-rail-project-nav/);
  assert.doesNotMatch(viewsSrc, /pp-task-rail-proj-entry/);
  assert.match(headerBarSrc, /pp-topbar-wiki-btn/);
  assert.match(viewsSrc, /<ProjectWikiHeaderButton/);
  assert.match(viewsSrc, /<ShortcutsPanelView/);
  assert.doesNotMatch(viewsSrc, /工具与自动化|ProjectToolsView|onCreateMicroTool|onSelectProjectTool|projectEnabledTools/);
  assert.doesNotMatch(xraySrc, /<ProjectWikiHeaderButton/);
  assert.match(xraySrc, /useConversationWikiExtension\(/);
  assert.match(xraySrc, /<DeskHeaderActionBar/);
  assert.match(workspaceSrc, /wikiRevealRequest=\{!embedded && taskWikiRevealRequest\?\.matterId === matterId \? taskWikiRevealRequest : null\}/);

  // Tasks rail stays pure without duplicating Automations in a secondary bottom pane
  assert.match(viewsSrc, /bodyLayout="split"/);
  assert.match(viewsSrc, /className="pp-task-rail-filter-trigger pp-task-rail-create-btn"/);
  assert.match(viewsSrc, /className="pp-task-rail-tasks-pane"/);
  assert.doesNotMatch(viewsSrc, /指令与自动化/);
  assert.doesNotMatch(viewsSrc, /pp-task-rail-tools-toggle/);
  assert.doesNotMatch(viewsSrc, /pp-task-rail-tasks-section/);
  assert.doesNotMatch(viewsSrc, /projectRailAutomations\.slice\(0,\s*3\)/);
  assert.doesNotMatch(viewsSrc, /pp-task-rail-group-btn/);
  assert.match(viewsSrc, /pp-task-rail-closed-toggle/);
  assert.match(cssSrc, /\.pp-topbar-wiki-btn\s*\{/);
  assert.doesNotMatch(cssSrc, /\.pp-task-rail-proj-entry\b/);

  // Task rows swap the timestamp for one menu trigger. Tool rows keep their action mask.
  assert.doesNotMatch(viewsSrc + cssSrc, /pp-task-rail-hover-actions|pp-task-rail-icon-btn/);
  assert.doesNotMatch(cssSrc, /\.pp-task-rail-more\s*\{[^}]*pointer-events:\s*none/);
  assert.match(cssSrc, /\.pp-task-rail-more svg\s*\{[^}]*opacity:\s*0/);
  assert.match(cssSrc, /\.pp-task-rail-item:is\(:hover,[^{]*:focus-visible[^{]*\.pp-task-rail-more svg\s*\{[^}]*opacity:\s*1/);
  assert.match(viewsSrc, /onContextMenu=\{[^}]*setRailPopup\(\{ kind: "menu", matterId: matter\.task\.id, anchorPoint:/);
  assert.match(viewsSrc, /className="pp-task-rail-more"[\s\S]*?e\.stopPropagation\(\)[\s\S]*?setRailPopup\([\s\S]*?kind: "menu", matterId: matter\.task\.id, anchorEl/);
  assert.equal(viewsSrc.match(/<TaskProjectPickerPopover\b/g)?.length, 1);

  const toolMaskMatch = cssSrc.match(/^\.pp-task-rail-tool-actions\s*\{[\s\S]*?\}/m);
  assert.ok(toolMaskMatch, "Expected .pp-task-rail-tool-actions CSS block");
  const toolPad = Number(toolMaskMatch[0].match(/padding-left:\s*(\d+)px/)?.[1] ?? 0);
  const toolOpaqueStop = Number(toolMaskMatch[0].match(/var\(--pp-rail-mask-bg\)\s+(\d+)px/)?.[1] ?? 999);
  assert.ok(toolPad >= 28 && toolOpaqueStop > 0 && toolOpaqueStop < toolPad,
    `Expected tool opaque fade stop (${toolOpaqueStop}px) strictly inside padding-left (${toolPad}px)`);

  // Wiki / automations / empty DeskHeaders and ProjectWikiView doc bar do not duplicate 项目设置 or + 新建任务
  const wikiSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ProjectWikiView.tsx"), "utf8");
  assert.doesNotMatch(wikiSrc, /项目设置/);
  const wikiHeaderMatch = viewsSrc.match(/activeStage\.kind === "wiki" && \([\s\S]*?<DeskHeader[\s\S]*?\/>\s*\)/);
  assert.ok(wikiHeaderMatch, "Expected wiki DeskHeader block in PaperclipViews.tsx");
  assert.doesNotMatch(wikiHeaderMatch[0], /项目设置|\+ 新建任务/);

  // Task rail items use a single unified status glyph and never stack a separate ::before unread dot
  assert.match(viewsSrc, /const sidebarStatus = resolveMatterSidebarStatus\(matter\);/);
  assert.match(viewsSrc, /<MatterStatusGlyph kind=\{sidebarStatus\.iconKind\} \/>/);
  assert.match(viewsSrc, /<MatterStatusGlyph kind="decision" \/>/);
  assert.doesNotMatch(cssSrc, /\.pp-task-rail-item\[data-unseen="true"\]::before/);

  // Top task rail stays dedicated to manual/promoted tasks while automations live exclusively
  // in the peer top-level Automations workspace view (zero embedded automation machinery in TasksView).
  assert.match(viewsSrc, /partitionTaskRailMatters\(agentScopedMatters\)/);
  assert.match(viewsSrc, /splitTaskRailActiveMatters\(railPartition\.activeOrdered\)/);
  assert.doesNotMatch(viewsSrc, /AutomationCenterView|showAutomations|automationsActive|filteredSchedules|filteredWatchers/);
  assert.doesNotMatch(viewsSrc, /pp-task-rail-automated-group/);
  assert.doesNotMatch(viewsSrc, /railAutomations\.map\(\(rule\) =>/);
  assert.match(viewsSrc, /primaryActiveMatters\.map\(renderSidebarMatterItem\)/);
  assert.match(viewsSrc, /pp-task-rail-waiting-group/);
  assert.match(viewsSrc, /pp-task-rail-waiting-toggle/);
  assert.match(viewsSrc, /<DeskRailSectionHeader[\s\S]*?title=(?:"已搁置"|\{tr\("已搁置",)/);
  assert.match(viewsSrc, /<DeskRailSectionHeader[\s\S]*?title=(?:"已完成"|\{tr\("已完成",)/);
  assert.match(viewsSrc, /waitingMatters\.map\(renderSidebarMatterItem\)/);
  assert.match(viewsSrc, /canShelve && onSetMatterDisposition &&[\s\S]*?confirmAction\("shelve"\)/);
  assert.match(cssSrc, /\.pp-task-rail-automated-pill\[data-tone="warn"\]/);
  assert.match(cssSrc, /\.pp-task-preview-actions\s*\{/);

  const autoWorkspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AutomationsWorkspaceView.tsx"), "utf8");
  assert.match(autoWorkspaceSrc, /computeAutomationRuleActivityMap\(/);
  assert.match(autoWorkspaceSrc, /activity \? <MatterStatusGlyph kind=\{activity\.iconKind\} \/> : <RuleKindGlyph kind=\{rule\.kind\} \/>/);
  // Peer-level Automations rail renders rules flat without partitioning under Spaces
  assert.doesNotMatch(autoWorkspaceSrc, /partitionAutomationRulesForSidebar|全局规则|collapsedProjectIds/);

  const autoCenterSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AutomationCenterView.tsx"), "utf8");
  assert.match(autoCenterSrc, /pp-task-rail-automated-clear-btn/);
  assert.doesNotMatch(autoCenterSrc, /effectiveProjectFilter|selectedProject/);

  // Automation editors use peer "关联空间" (Linked Space) copy rather than legacy ownership wording
  const repoWatcherSrc = fs.readFileSync(path.join(repoRoot, "src/plugins/RepositoryWatcher.tsx"), "utf8");
  const signalFlowSrc = fs.readFileSync(path.join(repoRoot, "src/panels/SignalFlowEditorModal.tsx"), "utf8");
  const nlComposerSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AutomationNLComposer.tsx"), "utf8");
  assert.match(workspaceSrc, /htmlFor="sched-project"[\s\S]*?关联空间/);
  assert.match(workspaceSrc, /htmlFor="watch-project"[\s\S]*?关联空间/);
  assert.doesNotMatch(workspaceSrc, /htmlFor="watch-project"[\s\S]*?所属项目|不归属项目/);
  assert.match(repoWatcherSrc, /htmlFor="repo-watch-project"[\s\S]*?关联空间/);
  assert.match(signalFlowSrc, /htmlFor="auto-adv-project"[\s\S]*?关联空间/);
  assert.match(nlComposerSrc, /关联空间/);

  const popoverSrc = fs.readFileSync(path.join(repoRoot, "src/panels/TaskRailFilterPopover.tsx"), "utf8");
  assert.match(popoverSrc, /onSourceFilterChange/);
  assert.match(popoverSrc, /全部来源/);
  assert.match(popoverSrc, /手动任务/);
  assert.match(popoverSrc, /定时与自动化/);

  const previewSrc = fs.readFileSync(path.join(repoRoot, "src/panels/TaskRailPreview.tsx"), "utf8");
  assert.match(previewSrc, /pp-task-preview-actions/);
  assert.match(previewSrc, /quickAction/);
  assert.match(viewsSrc, /canResume && onSetMatterDisposition &&[\s\S]*?confirmAction\("resume"\)/);
  assert.match(viewsSrc, /<span className="pp-task-filter-label">(?:修改搁置条件|\{tr\("修改搁置条件",[^}]*\})<\/span>/);

  // Task topbar, Info tab status label, two-step confirmation for task state mutations, WaitMatterModal dropdown/input polish, and distinct shelved/completed composer borders
  const waitModalSrc = fs.readFileSync(path.join(repoRoot, "src/panels/WaitMatterModal.tsx"), "utf8");
  assert.match(xraySrc, /const showComposerShelve = !isGlobalLobby && !embedded && !composerStateTone && canShelveMatter\(interactionState\) && Boolean\(onSetDisposition\);/);
  assert.match(xraySrc, /onSetDisposition\(matter\.task\.id,\s*"waiting"\)/);
  assert.match(viewsSrc, /onConfirm=\{\(\) => runQuickDisposition\(ctxMatter\.task\.id,\s*kind === "shelve" \? "waiting"/);
  assert.match(xraySrc, /openActionConfirm\("shelve",\s*e\.currentTarget\)/);
  assert.match(viewsSrc, /<span className="pp-task-filter-label">(?:设置搁置条件…|\{tr\("设置搁置条件…",[^}]*\})<\/span>/);
  assert.match(waitModalSrc, /className="pp-wait-dep-trigger"/);
  assert.match(waitModalSrc, /role="listbox"/);
  assert.doesNotMatch(waitModalSrc, /pp-wait-dep-list/);
  assert.match(cssSrc, /\.pp-wait-datetime-input,\s*\.pp-wait-note-input\s*\{[\s\S]*?height:\s*34px;[\s\S]*?padding:\s*0 11px;/);
  assert.match(xraySrc, /const sidebarStatus = resolveMatterSidebarStatus\(matter, phaseMeta\.label, interactionCtx\);[\s\S]*?<span>\{sidebarStatus\.statusLabel\}<\/span>/);
  assert.match(xraySrc, /stateTone=\{composerStateTone\}/);
  assert.match(xraySrc, /statusBanner=\{composerStatusBanner\}/);
  assert.match(xraySrc, /pp-composer-state-strip/);
  assert.match(cssSrc, /\.pp-matter-composer \.agent-composer-box\[data-state-tone="waiting"\]/);
  assert.match(cssSrc, /\.pp-matter-composer \.agent-composer-box\[data-state-tone="closed"\]/);
  assert.match(cssSrc, /\.pp-matter-composer \.agent-composer-box\[data-state-tone="cancelled"\]/);
  assert.match(workspaceSrc, /onRequestWaitMatter=\{\(m\) => setWaitModalRequest\(\{ matter: m \}\)\}/);
  assert.match(workspaceSrc, /已自动解除搁置，继续推进/);
  assert.match(workspaceSrc, /已自动重新打开，继续推进/);
});

test("task rail vertical split model clamps heights safely, expands bottom dock on upward drag, and persists preference", () => {
  assert.equal(clampTaskRailToolsMaxHeight(10, 500), MIN_TASK_RAIL_TOOLS_HEIGHT);
  assert.equal(clampTaskRailToolsMaxHeight(450, 500), 500 - MIN_TASK_RAIL_TASKS_HEIGHT);
  assert.equal(clampTaskRailToolsMaxHeight(200, 500), 200);
  // Short container still honors minimum tools height without inverting bounds
  assert.equal(clampTaskRailToolsMaxHeight(200, 100), MIN_TASK_RAIL_TOOLS_HEIGHT);

  // Dragging splitter upward (currentY < startY) expands bottom-docked tools pane
  assert.equal(computeBottomToolsPaneDragHeight(120, 600, 540, 500), 180);
  // Dragging splitter downward (currentY > startY) shrinks bottom-docked tools pane down to header floor
  assert.equal(computeBottomToolsPaneDragHeight(120, 600, 720, 500), MIN_TASK_RAIL_TOOLS_HEIGHT);
  // Dragging upward beyond ceiling leaves at least MIN_TASK_RAIL_TASKS_HEIGHT for tasks
  assert.equal(computeBottomToolsPaneDragHeight(120, 600, 100, 500), 500 - MIN_TASK_RAIL_TASKS_HEIGHT);

  const map = new Map();
  const storage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
  };
  assert.equal(readTaskRailToolsMaxHeight(storage), DEFAULT_TASK_RAIL_TOOLS_MAX_HEIGHT);
  writeTaskRailToolsMaxHeight(240, storage);
  assert.equal(readTaskRailToolsMaxHeight(storage), 240);
  writeTaskRailToolsMaxHeight(12, storage);
  assert.equal(readTaskRailToolsMaxHeight(storage), MIN_TASK_RAIL_TOOLS_HEIGHT);
});

test("all primary workspaces share unified resizable DeskListSidebar shell and legible DeskRailItem / DeskRailSectionHeader primitives", () => {
  const sidebarSrc = fs.readFileSync(path.join(repoRoot, "src/panels/DeskListSidebar.tsx"), "utf8");
  const shellCss = fs.readFileSync(path.join(repoRoot, "src/panels/styles/desk-shell.css"), "utf8");
  const viewsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/PaperclipViews.tsx"), "utf8");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const toolsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/ToolsWorkspaceView.tsx"), "utf8");
  const autoSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AutomationsWorkspaceView.tsx"), "utf8");

  // Shared sidebar layout & primitives exported from DeskListSidebar
  assert.match(sidebarSrc, /export function DeskRailSectionHeader\b/);
  assert.match(sidebarSrc, /export function DeskRailItem\b/);

  // All 4 primary workspaces (Tasks, Partners, Tools, Automations) use DeskListSidebar + DeskListSidebarToggle + useDeskListSidebar
  for (const [name, src] of [
    ["Tasks", viewsSrc],
    ["Partners", workspaceSrc],
    ["Tools", toolsSrc],
    ["Automations", autoSrc],
  ]) {
    assert.match(src, /useDeskListSidebar\(/, `${name} must use useDeskListSidebar for synced resizable width`);
    assert.match(src, /<DeskListSidebar\b/, `${name} must use DeskListSidebar`);
    assert.match(src, /<DeskListSidebarToggle\b/, `${name} must expose DeskListSidebarToggle`);
  }

  // Tools, Automations, and Project Bottom Dock all share DeskRailItem and DeskRailSectionHeader
  assert.match(toolsSrc, /<DeskRailItem\b/);
  assert.match(toolsSrc, /<DeskRailSectionHeader\b/);
  assert.doesNotMatch(toolsSrc, /className="tools-ws-layout"/);
  assert.doesNotMatch(toolsSrc, /className="tools-ws-rail"/);

  assert.match(autoSrc, /<DeskRailItem\b/);
  assert.match(autoSrc, /<DeskRailSectionHeader\b/);
  assert.match(autoSrc, /formatAutomationRuleRailSubtitle/);
  assert.doesNotMatch(autoSrc, /pp-auto-rail-body/);

  assert.match(viewsSrc, /<DeskRailItem[\s\S]*?className="pp-task-rail-tool-row"/);

  // Unified rail item typography matches Tasks/Partners legibility (13px medium primary ink, comfortable height & gap)
  assert.match(shellCss, /\.pp-rail-item-label\s*\{[\s\S]*?font-size:\s*13px;[\s\S]*?color:\s*var\(--keyline-text-primary\);/);
  assert.match(shellCss, /\.pp-rail-item-btn\s*\{[\s\S]*?min-height:\s*36px;/);
  assert.match(shellCss, /\.pp-rail-section-head\s*\{[\s\S]*?min-height:\s*30px;[\s\S]*?font-size:\s*12px;/);
  assert.match(shellCss, /\.pp-rail-group\[data-separated="true"\]\s*\{[\s\S]*?border-top:\s*1px solid var\(--pp-hairline\);/);

  // Unified rail item hover actions fade mask reaches full opacity strictly before the first icon button
  const railMaskMatch = shellCss.match(/^\.pp-rail-item-actions\s*\{[\s\S]*?\}/m);
  assert.ok(railMaskMatch, "Expected .pp-rail-item-actions CSS block");
  const railPad = Number(railMaskMatch[0].match(/padding-left:\s*(\d+)px/)?.[1] ?? 0);
  const railOpaqueStop = Number(railMaskMatch[0].match(/var\(--pp-rail-mask-bg\)\s+(\d+)px/)?.[1] ?? 999);
  assert.ok(
    railPad >= 28 && railOpaqueStop > 0 && railOpaqueStop < railPad,
    `Expected rail item opaque fade stop (${railOpaqueStop}px) strictly inside padding-left (${railPad}px)`,
  );
});

test("summarizeAutomationsNavActivity and isAutomationMatterNeedsAttention track approvals, unseen reviews, and failures", () => {
  const autoMatter = (id, overrides = {}) => {
    const { task: taskOverrides, ...rest } = overrides;
    return {
      task: {
        id,
        title: `定时 ${id}`,
        text: "body",
        status: "completed",
        createdAt: 1000,
        updatedAt: 2000,
        finishedAt: 2000,
        scheduleId: "sched-1",
        automationSource: { kind: "schedule", ruleId: "sched-1" },
        ...(taskOverrides ?? {}),
      },
      ownerAgentId: "agent:coder",
      collaboratorIds: [],
      matterPhase: "completed",
      disposition: "needs_action",
      lastDeliveredAt: 2000,
      progressDone: 1,
      progressTotal: 1,
      bossSummary: "完成",
      pendingDecisionCount: 0,
      subtaskCount: 0,
      artifactCount: 0,
      ...rest,
    };
  };

  const unseen = autoMatter("unseen");
  const seen = autoMatter("seen", { lastViewedAt: 2500 });
  const running = autoMatter("running", { matterPhase: "running", disposition: "in_progress", task: { status: "running" } });
  const closed = autoMatter("closed", { disposition: "closed", closedAt: 3000 });
  const approval = autoMatter("approval", { pendingDecisionCount: 1, matterPhase: "running" });
  const deliveryFailed = autoMatter("delivery-failed", {
    disposition: "closed",
    closedAt: 3000,
    automationDelivery: { taskId: "delivery-failed", status: "failed", attempts: 1, updatedAt: 3000, canRetry: true },
  });

  assert.equal(isAutomationMatterNeedsAttention(unseen), true);
  assert.equal(isAutomationMatterNeedsAttention(seen), true);
  assert.equal(isAutomationMatterNeedsAttention(approval), true);
  assert.equal(isAutomationMatterNeedsAttention(deliveryFailed), true);
  assert.equal(isAutomationMatterNeedsAttention(running), false);
  assert.equal(isAutomationMatterNeedsAttention(closed), false);

  const reviewOnly = summarizeAutomationsNavActivity([unseen, seen, running, closed]);
  assert.equal(reviewOnly.status, "review");
  assert.equal(reviewOnly.attentionCount, 0);
  assert.equal(reviewOnly.reviewCount, 2);
  assert.equal(reviewOnly.unseenReviewCount, 1);
  assert.equal(reviewOnly.runningCount, 1);
  assert.match(reviewOnly.tooltipSuffix, /1 项新结果/);
  assert.match(reviewOnly.tooltipSuffix, /1 项运行中/);

  const withApproval = summarizeAutomationsNavActivity([unseen, approval, running]);
  assert.equal(withApproval.status, "attention");
  assert.equal(withApproval.attentionCount, 1);
  assert.equal(withApproval.unseenReviewCount, 1);
  assert.match(withApproval.tooltipSuffix, /1 项待确认/);
});
