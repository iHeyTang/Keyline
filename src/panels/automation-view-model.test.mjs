import "../plugins/provider-ui-fixture.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  automationTaskHistoryRefreshKey,
  buildAutomationStarterScenarios,
  classifyShortcutCategory,
  countAutomationMattersByRule,
  countScheduleAdvancedOptions,
  countWatcherAdvancedOptions,
  deriveScheduleTitle,
  deriveWatcherTitle,
  filterAutomationTriggeredMatters,
  filterUnifiedAutomationRules,
  formatAutomationRuleKey,
  formatAutomationRuleKindLabel,
  formatAutomationRuleRailSubtitle,
  formatAutomationTriggerTime,
  formatShortcutAcceptsLabel,
  formatShortcutExtensionsChip,
  formatWatcherExtensionsLabel,
  formatWatcherFolderLabel,
  getMatterAutomationRuleKey,
  getMatterAutomationSource,
  getUnifiedAutomationRuleProjectId,
  getUnifiedAutomationRuleTitle,
  isDirectRunnableShortcut,
  isPresetWatcherExtensions,
  mergeAutomationTriggeredMatters,
  parseAutomationRuleKey,
  parseShortcutExtensions,
  partitionAutomationRulesForSidebar,
  resolveInitialAutomationStageView,
  sortUnifiedAutomationRules,
  summarizeAutomationsNavActivity,
  summarizePlaybookCopy,
} from "./automation-view-model.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

test("buildAutomationStarterScenarios returns friendly global and project-scoped scenarios without raw shell paths", () => {
  const globalScenarios = buildAutomationStarterScenarios();
  assert.equal(globalScenarios.length, 3);
  for (const s of globalScenarios) {
    assert.ok(!s.description.includes("~/"), `description should not expose raw ~/ path: ${s.description}`);
    assert.ok(!s.prompt.includes("~/"), `prompt should use friendly folder alias: ${s.prompt}`);
  }

  const projectScenarios = buildAutomationStarterScenarios("Keyline");
  assert.equal(projectScenarios.length, 3);
  assert.match(projectScenarios[0].description, /Keyline/);
  assert.match(projectScenarios[0].prompt, /Keyline/);
});

test("formatWatcherFolderLabel and formatWatcherExtensionsLabel produce readable labels", () => {
  assert.equal(formatWatcherFolderLabel("~/Downloads"), "下载文件夹");
  assert.equal(formatWatcherFolderLabel("/Users/alice/Downloads/"), "下载文件夹");
  assert.equal(formatWatcherFolderLabel("~/Desktop"), "桌面");
  assert.equal(formatWatcherFolderLabel("/Users/alice/Documents/Invoices"), "Invoices");
  assert.equal(formatWatcherExtensionsLabel([]), "全部文件");
  assert.equal(formatWatcherExtensionsLabel([".pdf"]), "PDF");
  assert.equal(formatWatcherExtensionsLabel([".pdf", ".png"]), "PDF / PNG");
  assert.equal(formatWatcherExtensionsLabel([".pdf", ".png", ".jpg"]), "PDF / PNG 等 3 类");
});

test("sortUnifiedAutomationRules prioritizes enabled rules ahead of paused rules across schedules and watchers", () => {
  const rules = sortUnifiedAutomationRules(
    [
      { id: "s1", title: "已暂停日报", enabled: false, createdAt: 100, updatedAt: 500 },
      { id: "s2", title: "早报", enabled: true, createdAt: 100, updatedAt: 200 },
    ],
    [
      { id: "w1", title: "发票监听", enabled: true, createdAt: 100, updatedAt: 300 },
    ],
  );
  assert.deepEqual(
    rules.map((r) => r.id),
    ["watcher:w1", "schedule:s2", "schedule:s1"],
  );
});

test("summarizePlaybookCopy prefers human description and strips template variable placeholders", () => {
  assert.equal(
    summarizePlaybookCopy({
      description: "将剪贴板或选中内容提炼为 3 条结论与行动项",
      promptTemplate: "请提炼：{{input}}",
    }),
    "将剪贴板或选中内容提炼为 3 条结论与行动项",
  );
  assert.equal(
    summarizePlaybookCopy({
      description: "",
      promptTemplate: "请把以下内容翻译成自然中文：{{input}}",
    }),
    "请把以下内容翻译成自然中文：",
  );
});

test("deriveScheduleTitle and deriveWatcherTitle fill sensible defaults when optional titles are blank", () => {
  assert.equal(deriveScheduleTitle("工作日晨报", "汇总昨日进展"), "工作日晨报");
  assert.equal(deriveScheduleTitle("", "汇总昨日重要消息和代码进展。补充细节"), "汇总昨日重要消息和代码进展");
  assert.equal(deriveScheduleTitle("", "", "发票提取器"), "定时运行 发票提取器");
  assert.equal(deriveWatcherTitle("发票归档", "~/Downloads"), "发票归档");
  assert.equal(deriveWatcherTitle("", "~/Downloads"), "监听 下载文件夹");
  assert.equal(deriveWatcherTitle("", "/Users/alice/Documents/Contracts"), "监听 Contracts");
  assert.equal(deriveWatcherTitle("", ""), "");
});

test("preset extension matching and advanced option counts stay accurate", () => {
  assert.equal(isPresetWatcherExtensions(""), true);
  assert.equal(isPresetWatcherExtensions(".pdf, .docx, .md, .txt"), true);
  assert.equal(isPresetWatcherExtensions("pdf docx md txt"), true);
  assert.equal(isPresetWatcherExtensions(".json, .yaml"), false);

  assert.equal(countScheduleAdvancedOptions({}), 0);
  assert.equal(
    countScheduleAdvancedOptions({
      notifyConnectorBindingId: "b1",
      onlyNotifyOnChange: true,
      playbookId: "pb1",
    }),
    3,
  );

  assert.equal(countWatcherAdvancedOptions({ extensionsText: ".pdf, .docx, .md, .txt" }), 0);
  assert.equal(
    countWatcherAdvancedOptions({
      extensionsText: ".json",
      globPattern: "invoice-*.json",
      recursive: true,
    }),
    3,
  );
});

test("unified shortcut category classification, labels, file extensions, and direct-run checks", () => {
  assert.equal(classifyShortcutCategory({ acceptsInput: "text" }), "text");
  assert.equal(classifyShortcutCategory({ acceptsInput: "image" }), "image");
  assert.equal(classifyShortcutCategory({ acceptsInput: "file" }), "file");
  assert.equal(classifyShortcutCategory({ acceptsInput: "folder" }), "folder");
  assert.equal(classifyShortcutCategory({ acceptsInput: "any" }), "text");

  assert.equal(isDirectRunnableShortcut({ acceptsInput: "text" }), true);
  assert.equal(isDirectRunnableShortcut({ acceptsInput: "any" }), true);
  assert.equal(isDirectRunnableShortcut({ acceptsInput: "image" }), false);
  assert.equal(isDirectRunnableShortcut({ acceptsInput: "file" }), false);
  assert.equal(isDirectRunnableShortcut({ acceptsInput: "folder" }), false);

  assert.equal(formatShortcutAcceptsLabel("any"), "任意内容");
  assert.equal(formatShortcutAcceptsLabel("text"), "文本");
  assert.equal(formatShortcutAcceptsLabel("image"), "图片");
  assert.equal(formatShortcutAcceptsLabel("file"), "文件");
  assert.equal(formatShortcutAcceptsLabel("folder"), "文件夹");

  assert.deepEqual(parseShortcutExtensions(".pdf, docx  *.CSV, PDF"), [".pdf", ".docx", ".csv"]);
  assert.equal(formatShortcutExtensionsChip([".pdf", ".docx", ".doc", ".md", ".txt"]), "文档");
  assert.equal(formatShortcutExtensionsChip([".pdf", ".csv"]), "PDF / CSV");
  assert.equal(formatShortcutExtensionsChip([]), "");
});

test("automation rule keys preserve colons inside watcher and GitHub watcher IDs", () => {
  assert.equal(formatAutomationRuleKey("schedule", "sched-1"), "schedule:sched-1");
  assert.equal(formatAutomationRuleKey("watcher", "watch:abcd1234"), "watcher:watch:abcd1234");
  assert.equal(formatAutomationRuleKey("github_watcher", "ghwatch:99887766"), "github_watcher:ghwatch:99887766");

  assert.deepEqual(parseAutomationRuleKey("schedule:sched-1"), { kind: "schedule", ruleId: "sched-1" });
  assert.deepEqual(parseAutomationRuleKey("watcher:watch:abcd1234"), { kind: "watcher", ruleId: "watch:abcd1234" });
  assert.deepEqual(parseAutomationRuleKey("github_watcher:ghwatch:99887766"), { kind: "github_watcher", ruleId: "ghwatch:99887766" });
  assert.deepEqual(parseAutomationRuleKey("github:ghwatch:99887766"), { kind: "github_watcher", ruleId: "ghwatch:99887766" });
  assert.equal(parseAutomationRuleKey(""), null);
  assert.equal(parseAutomationRuleKey(null), null);

  assert.equal(formatAutomationRuleKindLabel("schedule"), "定时执行");
  assert.equal(formatAutomationRuleKindLabel("watcher"), "文件夹监听");
  assert.equal(formatAutomationRuleKindLabel("github_watcher"), "GitHub 监听");
});

test("mergeAutomationTriggeredMatters, filterAutomationTriggeredMatters, and countAutomationMattersByRule operate accurately", () => {
  const mkMatter = (overrides) => ({
    task: {
      id: overrides.id,
      title: overrides.title ?? overrides.id,
      text: "",
      status: "completed",
      createdAt: overrides.createdAt ?? 1_000,
      updatedAt: overrides.updatedAt ?? 1_000,
      ...(overrides.projectId ? { projectId: overrides.projectId } : {}),
      ...(overrides.scheduleId ? { scheduleId: overrides.scheduleId } : {}),
      ...(overrides.scheduledAt !== undefined ? { scheduledAt: overrides.scheduledAt } : {}),
      ...(overrides.automationSource ? { automationSource: overrides.automationSource } : {}),
      ...(overrides.error ? { error: overrides.error } : {}),
    },
    ownerAgentId: overrides.ownerAgentId ?? "agent-1",
    collaboratorIds: overrides.collaboratorIds ?? [],
    matterPhase: overrides.matterPhase ?? "completed",
    disposition: "needs_action",
    progressDone: 1,
    progressTotal: 1,
    bossSummary: overrides.bossSummary ?? "",
    pendingDecisionCount: 0,
    subtaskCount: 0,
    artifactCount: 0,
  });

  const liveSched = mkMatter({
    id: "m-sched-1",
    title: "跟进飞书待办",
    projectId: "proj-a",
    scheduleId: "s-1",
    scheduledAt: 3_000,
    bossSummary: "最新实时摘要",
  });
  const staleFetchedSched = mkMatter({
    id: "m-sched-1",
    title: "跟进飞书待办",
    projectId: "proj-a",
    scheduleId: "s-1",
    scheduledAt: 3_000,
    bossSummary: "旧摘要",
  });
  const fetchedOlderWatcher = mkMatter({
    id: "m-watch-1",
    title: "发票提取 · inv.pdf",
    projectId: "proj-a",
    createdAt: 2_000,
    automationSource: { kind: "watcher", ruleId: "watch:w1" },
    ownerAgentId: "agent-2",
  });
  const liveManual = mkMatter({
    id: "m-manual",
    title: "手动普通任务",
    projectId: "proj-a",
    createdAt: 4_000,
  });

  assert.deepEqual(getMatterAutomationSource(liveSched), { kind: "schedule", ruleId: "s-1" });
  assert.equal(getMatterAutomationRuleKey(fetchedOlderWatcher), "watcher:watch:w1");
  assert.equal(getMatterAutomationSource(liveManual), null);

  staleFetchedSched.automationDelivery = { taskId: liveSched.task.id, status: "unknown", updatedAt: 4_001 };
  const merged = mergeAutomationTriggeredMatters([liveSched, liveManual], [staleFetchedSched, fetchedOlderWatcher]);
  assert.deepEqual(merged.map((m) => m.task.id), ["m-sched-1", "m-watch-1"]);
  assert.equal(merged[0].automationDelivery.status, "unknown");
  assert.equal(merged[0].bossSummary, "最新实时摘要", "live matter takes precedence over fetched copy");

  const counts = countAutomationMattersByRule(merged);
  assert.equal(counts.get("schedule:s-1"), 1);
  assert.equal(counts.get("watcher:watch:w1"), 1);

  const byRule = filterAutomationTriggeredMatters({
    matters: merged,
    selectedRuleKey: "watcher:watch:w1",
  });
  assert.deepEqual(byRule.map((m) => m.task.id), ["m-watch-1"]);

  const bySearch = filterAutomationTriggeredMatters({
    matters: merged,
    searchQuery: "飞书",
    ruleTitlesByKey: new Map([["schedule:s-1", "跟进 superun 飞书待办需求"]]),
  });
  assert.deepEqual(bySearch.map((m) => m.task.id), ["m-sched-1"]);

  const now = new Date(2026, 11, 15, 16, 0, 0).getTime();
  assert.equal(formatAutomationTriggerTime(new Date(2026, 11, 15, 14, 5, 0).getTime(), now), "今天 14:05");
  assert.equal(formatAutomationTriggerTime(new Date(2026, 11, 14, 9, 30, 0).getTime(), now), "昨天 09:30");
  assert.equal(formatAutomationTriggerTime(new Date(2026, 10, 8, 8, 0, 0).getTime(), now), "11月8日 08:00");
});

test("automation history refresh follows run transitions without following streamed output", () => {
  const schedule = { id: "rule", projectId: "project", nextAt: 200, updatedAt: 100 };
  const otherSchedule = { id: "elsewhere", projectId: "elsewhere", nextAt: 400, updatedAt: 100 };
  const running = { id: "run", scheduleId: schedule.id, projectId: "project", status: "running", updatedAt: 150 };
  const otherRun = { id: "other", projectId: "elsewhere", scheduleId: otherSchedule.id, status: "running" };
  const earlier = { id: "earlier", scheduleId: schedule.id, projectId: "project", status: "completed" };
  const completed = { ...running, status: "completed", disposition: "closed", finishedAt: 180 };
  const key = (tasks, schedules = [schedule, otherSchedule]) =>
    automationTaskHistoryRefreshKey(tasks, schedules, "project", "schedule:rule");
  const initial = key([running, otherRun, earlier]);

  assert.equal(key([earlier, { ...otherRun, status: "failed" }, { ...running, updatedAt: 160, text: "流式更新" }]), initial);
  assert.notEqual(key([completed, otherRun, earlier]), initial);
  assert.notEqual(key([running, otherRun, earlier], [{ ...schedule, nextAt: 300 }, otherSchedule]), initial);
  assert.notEqual(key([{ ...running, id: "newer" }, otherRun, earlier]), initial);
});

test("automation stage defaults to triggered tasks view, exposes config switcher, and supports inline task detail drill-down", () => {
  const viewsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/PaperclipViews.tsx"), "utf8");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AutomationsWorkspaceView.tsx"), "utf8");
  const windowSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const autoSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AutomationCenterView.tsx"), "utf8");
  const historySrc = fs.readFileSync(path.join(repoRoot, "src/panels/useAutomationTaskHistory.ts"), "utf8");
  const rustSrc = fs.readFileSync(path.join(repoRoot, "src-tauri/src/agent.rs"), "utf8");

  assert.match(viewsSrc, /useState<AutomationStageViewMode>\("tasks"\)/);
  assert.match(viewsSrc, /aria-label=(?:"自动化视图模式"|\{tr\("自动化视图模式",)/);
  assert.match(viewsSrc, />(?:\s*运行任务\s*|\s*\{tr\("运行任务",[^}]*\}\s*)</);
  assert.match(viewsSrc, />(?:\s*规则配置\s*|\s*\{tr\("规则配置",[^}]*\}\s*)</);
  assert.match(historySrc, /method:\s*"automation_tasks_list"/);
  assert.match(historySrc, /paginated:\s*true/);
  assert.equal(windowSrc.match(/recentBackgroundTasks=\{bundle\.allTasks \?\? \[\]\}/g)?.length, 2);
  assert.match(viewsSrc, /taskHistory=\{focusedAutomationRule \? ruleHistory\.controls : scopeHistory\.controls\}/);
  assert.match(workspaceSrc, /taskHistory=\{focusedRule \? ruleHistory\.controls : scopeHistory\.controls\}/);
  assert.match(viewsSrc, /className="pp-auto-back-btn"/);
  assert.match(viewsSrc, /automationDetailMatterId && renderMatterDetail/);
  assert.match(viewsSrc, /onBack:\s*\(\) => setAutomationDetailMatterId\(null\)/);
  assert.match(autoSrc, /if \(viewMode === "tasks"\)/);
  assert.match(autoSrc, /pp-auto-focus-card/);
  assert.match(autoSrc, /pp-auto-task-row/);
  assert.match(autoSrc, /加载更早的运行记录/);
  assert.match(rustSrc, /"automation_tasks_list",/);
});

test("resolveInitialAutomationStageView opens config when empty and tasks when rules exist", () => {
  assert.equal(resolveInitialAutomationStageView(0), "config");
  assert.equal(resolveInitialAutomationStageView(1), "tasks");
  assert.equal(resolveInitialAutomationStageView(5), "tasks");
});

test("summarizeAutomationsNavActivity tracks running and attention states only for automation matters", () => {
  const baseMatter = (overrides = {}) => ({
    task: {
      id: "m-1",
      title: "日报",
      text: "汇总日报",
      status: "completed",
      createdAt: 1000,
      updatedAt: 2000,
      ...overrides.task,
    },
    ownerAgentId: "ag-1",
    collaboratorIds: [],
    matterPhase: "completed",
    disposition: "needs_action",
    pendingDecisionCount: 0,
    bossSummary: "",
    ...overrides,
  });

  // Manual running / failing matters do not affect automation nav activity
  const manualRunning = baseMatter({
    task: { id: "m-manual", status: "running" },
    matterPhase: "running",
    disposition: "in_progress",
  });
  assert.deepEqual(summarizeAutomationsNavActivity([manualRunning]), {
    status: "idle",
    runningCount: 0,
    attentionCount: 0,
    tooltipSuffix: "",
  });

  // Routine completed automation matter stays silent (no noisy warn badge)
  const routineDone = baseMatter({
    task: { id: "m-routine", scheduleId: "s-1", status: "completed" },
    matterPhase: "completed",
    disposition: "needs_action",
  });
  assert.equal(summarizeAutomationsNavActivity([routineDone]).status, "idle");

  // Running automation shows running live dot
  const runningAuto = baseMatter({
    task: { id: "m-run", scheduleId: "s-1", status: "running" },
    matterPhase: "running",
    disposition: "in_progress",
  });
  assert.deepEqual(summarizeAutomationsNavActivity([routineDone, runningAuto]), {
    status: "running",
    runningCount: 1,
    attentionCount: 0,
    tooltipSuffix: "1 项运行中",
  });

  // Approval / failed / interrupted open automation escalates to attention badge
  const approvalAuto = baseMatter({
    task: { id: "m-approve", automationSource: { kind: "watcher", ruleId: "w-1" }, status: "running" },
    matterPhase: "needs_boss",
    pendingDecisionCount: 1,
  });
  const failedAuto = baseMatter({
    task: { id: "m-fail", automationSource: { kind: "github_watcher", ruleId: "g-1" }, status: "failed" },
    matterPhase: "interrupted",
    disposition: "needs_action",
  });
  const closedFailedAuto = baseMatter({
    task: { id: "m-closed-fail", scheduleId: "s-2", status: "failed" },
    matterPhase: "completed",
    disposition: "closed",
  });
  assert.deepEqual(summarizeAutomationsNavActivity([runningAuto, approvalAuto, failedAuto, closedFailedAuto]), {
    status: "attention",
    runningCount: 1,
    attentionCount: 2,
    tooltipSuffix: "2 项待处理 · 1 项运行中",
  });
});

test("partitionAutomationRulesForSidebar and filterUnifiedAutomationRules group global vs project rules cleanly", () => {
  const projects = [
    { id: "p-active", name: "Keyline", color: "#2563eb", archived: false },
    { id: "p-archived", name: "旧项目", color: "#64748b", archived: true },
  ];
  const rules = sortUnifiedAutomationRules(
    [
      { id: "s-global", title: "工作日早报", text: "汇总动态", enabled: true, updatedAt: 100 },
      { id: "s-proj", title: "发布巡检", text: "检查构建", cadence: "daily", hour: 9, minute: 0, projectId: "p-active", targetAgentId: "ag-coder", enabled: true, updatedAt: 200 },
      { id: "s-arch-off", title: "历史任务", text: "停用规则", projectId: "p-archived", enabled: false, updatedAt: 50 },
    ],
    [
      { id: "w-1", title: "发票归档", folderPath: "~/Downloads", promptTemplate: "提取 PDF", enabled: true, updatedAt: 150 },
    ],
    [
      { id: "g-1", title: "PR 巡检", repo: "org/keyline", events: ["pr_opened"], projectId: "p-active", promptTemplate: "审查 PR", enabled: false, updatedAt: 120 },
    ],
  );

  assert.equal(getUnifiedAutomationRuleTitle(rules[0]), "发布巡检");
  assert.equal(getUnifiedAutomationRuleProjectId(rules[0]), "p-active");
  assert.match(formatAutomationRuleRailSubtitle(rules[0]), /每天|每小时|工作日|每周|单次/);
  const paused = { ...rules[0], enabled: false };
  assert.match(formatAutomationRuleRailSubtitle(paused), /已暂停/);
  assert.match(formatAutomationRuleRailSubtitle({ ...paused, schedule: { ...paused.schedule, setupRequired: ["input"] } }), /待配置/);
  assert.match(formatAutomationRuleRailSubtitle(rules[1]), /下载文件夹/);
  assert.match(formatAutomationRuleRailSubtitle(rules[3]), /org\/keyline.*已暂停/);

  const partitioned = partitionAutomationRulesForSidebar({ rules, projects });
  assert.deepEqual(partitioned.globalRules.map((r) => r.id), ["watcher:w-1", "schedule:s-global"]);
  assert.equal(partitioned.projectGroups.length, 1, "disabled rule in archived project is hidden by default");
  assert.equal(partitioned.projectGroups[0].project.id, "p-active");
  assert.deepEqual(partitioned.projectGroups[0].rules.map((r) => r.id), ["schedule:s-proj", "github_watcher:g-1"]);

  const withArchived = partitionAutomationRulesForSidebar({ rules, projects, includeArchivedDisabled: true });
  assert.equal(withArchived.projectGroups.length, 2);

  const filtered = filterUnifiedAutomationRules({
    rules,
    query: "keyline",
    projectsById: new Map(projects.map((p) => [p.id, p])),
    agentNamesById: new Map([["ag-coder", "研发伙伴"]]),
  });
  assert.deepEqual(filtered.map((r) => r.id), ["schedule:s-proj", "github_watcher:g-1"]);
});

test("automations is promoted to primary sidebar nav (Cmd+4) with dedicated workspace rail and global task-rail footer removed", () => {
  const helpersSrc = fs.readFileSync(path.join(repoRoot, "src/panels/workspace-window-helpers.tsx"), "utf8");
  const workspaceSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AgentWorkspaceWindow.tsx"), "utf8");
  const viewsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/PaperclipViews.tsx"), "utf8");
  const autoWsSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AutomationsWorkspaceView.tsx"), "utf8");
  const paletteSrc = fs.readFileSync(path.join(repoRoot, "src/panels/CommandPaletteModal.tsx"), "utf8");
  const guideSrc = fs.readFileSync(path.join(repoRoot, "src/panels/QuickStartGuideCard.tsx"), "utf8");

  // DeskSection & NavIcon include automations (and marketplace)
  assert.match(helpersSrc, /export type DeskSection = "chat" \| "tasks" \| "tools" \| "automations" \| "marketplace" \| "settings";/);
  assert.match(helpersSrc, /raw === "automations" \|\| raw === "automation" \|\| raw === "schedules"/);
  assert.match(helpersSrc, /case "automations":/);

  // Primary nav renders 自动化 (Cmd+4) with activity badge/dot, mounts AutomationsWorkspaceView, and wires Cmd+4
  assert.match(workspaceSrc, /<NavIcon kind="automations" \/>/);
  assert.match(workspaceSrc, /<span className="pp-nav-label">(?:自动化|\{tr\("自动化",[^}]*\})<\/span>/);
  assert.match(workspaceSrc, /key === "4"/);
  assert.match(workspaceSrc, /section === "automations" && \(/);
  assert.match(workspaceSrc, /<AutomationsWorkspaceView\b/);
  assert.match(workspaceSrc, /automationsNavActivity/);

  // Dedicated AutomationsWorkspaceView uses DeskListSidebar, overview row, rule groups, and hides redundant pill bar
  assert.match(autoWsSrc, /<DeskListSidebar\b/);
  assert.match(autoWsSrc, /全部自动任务/);
  assert.match(autoWsSrc, /全局规则/);
  assert.match(autoWsSrc, /hideRuleFilterBar/);
  assert.match(autoWsSrc, /resolveInitialAutomationStageView/);

  // Command palette & shortcut guide include Cmd+4 automations entry
  assert.match(paletteSrc, /id: "cmd:automations"/);
  assert.match(paletteSrc, /shortcut: `\$\{modKey\}4`/);
  assert.match(guideSrc, /keys: \[mod, "4"\]/);

  // Global task-rail footer button is removed while project-scoped Tools & Automations dock remains
  assert.doesNotMatch(viewsSrc, /footer=\{!selectedProject \?/);
  assert.match(viewsSrc, /指令与自动化/);
  assert.match(viewsSrc, /if \(automationsActive && selectedProject\) return \{ kind: "automations" \};/);
});

test("AutomationCenterView focus header and empty state use framed horizontal layout without inheriting column pp-section-card or duplicate edit actions", () => {
  const autoSrc = fs.readFileSync(path.join(repoRoot, "src/panels/AutomationCenterView.tsx"), "utf8");
  const cssSrc = fs.readFileSync(path.join(repoRoot, "src/panels/styles/desk-workbench-and-rail.css"), "utf8");

  // Focused rule header renders explicit title and does NOT mix in column-oriented pp-section-card
  assert.doesNotMatch(autoSrc, /className="pp-section-card pp-auto-focus-card"/);
  assert.match(autoSrc, /className="pp-auto-focus-card"/);
  assert.match(autoSrc, /className="pp-auto-focus-title"/);

  // Task list and empty state use dedicated framed containers instead of transparent pp-section-card
  assert.doesNotMatch(autoSrc, /className="pp-section-card pp-auto-empty-card"/);
  assert.doesNotMatch(autoSrc, /className="pp-section-card pp-auto-task-list"/);
  assert.match(autoSrc, /className="pp-auto-empty-glyph"/);

  // Focused empty state avoids duplicating the header's Edit button and guides paused rules clearly
  assert.doesNotMatch(autoSrc, /编辑规则配置/);
  assert.match(autoSrc, /开启规则/);

  // CSS guarantees horizontal focus card and visible borders on focus card, task list, and empty card
  assert.match(cssSrc, /\.pp-auto-focus-card\s*\{[^}]*flex-direction:\s*row;[^}]*border:\s*1px solid/s);
  assert.match(cssSrc, /\.pp-auto-task-list\s*\{[^}]*border:\s*1px solid/s);
  assert.match(cssSrc, /\.pp-auto-empty-card\s*\{[^}]*border:\s*1px dashed/s);
});
