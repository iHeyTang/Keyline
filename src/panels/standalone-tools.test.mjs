import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

async function loadViews() {
  const { outputFiles } = await build({
    stdin: {
      contents: [
        'export { TasksView } from "./PaperclipViews.tsx";',
        'export { TaskUsageSummary } from "./TaskRailPreview.tsx";',
        'export { ToolsWorkspaceView } from "./ToolsWorkspaceView.tsx";',
        'export { ToolSettingsModal } from "./ToolSettingsModal.tsx";',
      ].join("\n"),
      resolveDir: import.meta.dirname,
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    external: ["react", "react-dom", "vega*"],
    loader: { ".css": "empty", ".png": "dataurl", ".svg": "dataurl", ".woff2": "empty" },
    logLevel: "silent",
    define: { "import.meta.env.DEV": "false" },
  });
  const module = { exports: {} };
  const require = createRequire(import.meta.url);
  // The test has no charts. Skip Vega's native canvas loader in the Node renderer.
  const load = (id) => id.startsWith("vega") ? {} : require(id);
  new Function("require", "module", "exports", outputFiles[0].text)(load, module, module.exports);
  return module.exports;
}

const projects = [
  { id: "current", name: "三月活动", archived: false },
  { id: "archived", name: "上期活动", archived: true },
];
const tools = [
  { id: "totals", title: "独立统计", scopeMode: "project", projectId: "current" },
  { id: "results", title: "活动成果", scopeMode: "project", projectId: "archived" },
  { id: "budget", title: "独立预算表", scopeMode: "project_bound" },
].map(tool => ({ ...tool, slug: tool.id, sourceKind: "agent_authored", inputSchema: {}, permissions: [], enabled: true }));
const views = loadViews();
const render = (component, props) => renderToStaticMarkup(React.createElement(component, props));

test("project task rail only offers Quick Actions and Automations with legacy tools installed", async () => {
  const { TasksView } = await views;
  const props = {
    projects, tools, projectFilter: "current", projectScopedBySidebar: true,
    onProjectFilterChange() {}, onCreatePlaybook() {},
    playbooks: [{ id: "qa", title: "活动摘要", projectId: "current", kind: "agent_prompt", promptTemplate: "摘要" }],
    agents: [], matters: [], schedules: [], approvals: [],
  };
  const rail = render(TasksView, props);
  assert.match(rail, /指令与自动化|Quick Actions &amp; Automations/);
  assert.doesNotMatch(rail, /工具|独立统计|活动成果|独立预算表|Tools &amp; Automations/);
  assert.match(render(TasksView, { ...props, showShortcuts: true }), /活动摘要/);
});

test("task rail descriptions stay plain text for files, documents, approvals and URLs", async () => {
  const { TasksView } = await views;
  const matter = (id, overrides) => ({
    task: { id, title: id, text: "", status: "completed", updatedAt: 10 },
    matterPhase: "completed", disposition: "needs_action", lastDeliveredAt: 10,
    pendingDecisionCount: 0, ...overrides,
  });
  const rail = render(TasksView, {
    agents: [], schedules: [],
    approvals: [{ id: "request", rootTaskId: "decision", status: "pending", title: "确认发送报告" }],
    matters: [
      matter("file", { latestDeliverable: { kind: "artifact", id: "html", name: "图册.html" }, lastViewedAt: 11 }),
      matter("doc", { latestDeliverable: { kind: "document", id: "report", title: "报告", revision: 3 } }),
      matter("decision", { pendingDecisionCount: 1 }),
      matter("summary", { bossSummary: "详见 https://example.org" }),
    ],
  });
  const descriptions = [...rail.matchAll(/<span class="pp-task-rail-meta-text"[^>]*>([^<]*)<\/span>/g)];
  assert.deepEqual(descriptions.map(match => match[1]).sort(),
    ["图册.html", "报告 · v3", "确认发送报告", "详见 https://example.org"].sort());
});

test("the entire task row anchors a preview and the subtitle stays noninteractive", async () => {
  const { TasksView } = await views;
  const project = { ...projects[0], color: "#a34c87", description: "本月品牌推广", summary: "项目简介" };
  const subtitle = (overrides, projectId = project.id, projectFilter = "all") => {
    const html = render(TasksView, {
      projects: [project], projectFilter, onProjectFilterChange() {},
      agents: [{ id: "agent:chief", name: "首席搭档", slug: "chief", archived: false }],
      schedules: [],
      approvals: overrides.pendingDecisionCount
        ? [{ id: "approval", rootTaskId: "task", status: "pending", title: "确认发布" }] : [],
      matters: [{
        task: { id: "task", title: "制作图册", text: "整理并排版定帧图", status: "completed", ownerAgentId: "agent:chief", updatedAt: 10, projectId },
        ownerAgentId: "agent:chief",
        matterPhase: "completed", disposition: "needs_action", pendingDecisionCount: 0, ...overrides,
      }],
    });
    assert.match(html, /class="pp-task-rail-item keyline-tooltip-anchor"[^>]*data-placement="right"/);
    const row = html.match(/class="pp-task-rail-title"[^>]*aria-describedby="([^"]+)"[\s\S]*?<span class="pp-task-rail-sub">(.*?)<\/span><\/div><div id="\1" class="keyline-tooltip pp-task-rail-preview" role="group"[^>]*>(.*?)<\/div><\/div><\/div>/);
    assert.ok(row, "the keyboard target describes the same preview as the row");
    assert.doesNotMatch(row[2], /title=|task-project-swatch|role="tooltip"|首席搭档/);
    assert.doesNotMatch(row[3], /首席搭档/);
    return { sub: row[2], preview: row[3] };
  };
  for (const [overrides, expected] of [
    [{ bossSummary: "已校对" }, "已校对"],
    [{ latestDeliverable: { kind: "artifact", id: "file", name: "图册.html" } }, "图册.html"],
    [{ pendingDecisionCount: 1 }, "确认发布"],
    [{}, "本轮交付已完成，待你确认"],
  ]) {
    const { sub, preview } = subtitle(overrides);
    assert.match(sub, /^<span class="task-project-label"/);
    assert.ok(sub.includes(`--task-project-color:${project.color}`));
    assert.match(preview, /<strong class="task-project-heading"[^>]*>.*三月活动<\/strong>/);
    assert.doesNotMatch(preview, /本月品牌推广|项目简介/);
    assert.equal(preview.replace(/<[^>]+>/g, ""), project.name + "制作图册整理并排版定帧图" + expected);
    assert.equal(sub.replace(/<[^>]+>/g, "").match(/三月活动/g)?.length, 1);
    assert.doesNotMatch(sub, /<(?:button|a)\b|role="(?:button|link)"/);
    assert.equal(sub.match(/class="pp-task-rail-meta-text"[^>]*>([^<]*)</)?.[1], expected);
  }
  const scoped = subtitle({}, project.id, project.id);
  assert.doesNotMatch(scoped.sub, /task-project-label|三月活动/);
  assert.match(scoped.preview, /三月活动/);
  const unassigned = subtitle({}, null);
  assert.doesNotMatch(unassigned.sub + unassigned.preview, /task-project-label|三月活动/);
});

test("usage defaults to engine logos, keeps partner names in their own view and flags missing reports", async () => {
  const { TaskUsageSummary } = await views;
  const usage = { durationMs: 0, humanWaitMs: 0, totalTokens: 0, byProvider: [], byAgent: [], unreportedRuns: 0 };
  const summary = overrides => render(TaskUsageSummary, {
    usage: { ...usage, ...overrides },
    agentsById: new Map([["a", { id: "a", name: "主程" }]]),
    providersById: new Map([["p", { id: "p", name: "本地命令行", preset: "codex" }]]),
  });
  assert.match(summary({}), /实际运行.*0 秒.*等待人工.*0 秒.*Token 总计.*>0<\/span>/);
  assert.match(summary({ humanWaitMs: 450 }), /等待人工.*&lt; 1 秒/);
  assert.match(summary({ unreportedRuns: 1 }), /Token 总计.*未上报/);
  assert.doesNotMatch(summary({ unreportedRuns: 1 }), /keyline-segmented-capsule/);
  assert.doesNotMatch(summary({ humanWaitMs: undefined }), /等待人工/);
  const byAgent = [{ id: "a", tokens: 13000 }, { id: "b", name: "验收", tokens: 567 }];
  const partial = summary({
    durationMs: 151000, humanWaitMs: 750000, totalTokens: 13567, unreportedRuns: 2,
    byProvider: [{ id: "p", tokens: 13567 }], byAgent,
  });
  assert.match(partial, /2 分 31 秒.*等待人工.*12 分 30 秒.*Token 总计.*title="13,567".*>13\.6K</);
  assert.match(partial, /aria-pressed="true"[^>]*>引擎.*aria-pressed="false"[^>]*>伙伴/);
  assert.match(partial, /<svg[^>]*data-runtime-brand="codex"[^>]*><image href="data:image\/svg.*本地命令行.*>13\.6K<.*2 次运行未上报/);
  assert.doesNotMatch(partial, /主程|验收|pp-mofli-avatar/);
  const partners = summary({ totalTokens: 13567, byAgent });
  assert.match(partners, /pp-mofli-avatar.*主程.*>13K<.*验收.*>567</);
});

test("task token labels use compact K/M units and retain precise amounts on hover", async () => {
  const { TaskUsageSummary } = await views;
  for (const [totalTokens, label] of [
    [400, "400"], [25000, "25K"], [999999, "1M"], [25000000, "25M"], [200692561, "200.7M"],
  ]) {
    const html = render(TaskUsageSummary, {
      usage: { totalTokens, byAgent: [], byProvider: [{ name: "Antigravity CLI", tokens: totalTokens }] },
      agentsById: new Map(),
    });
    assert.equal(html.split(`>${label}</span>`).length - 1, 2);
    assert.equal(html.match(/class="pp-task-preview-tokens"/g)?.length, 2);
    if (totalTokens >= 1000) {
      assert.equal(html.split(`title="${totalTokens.toLocaleString("en-US")}"`).length - 1, 2);
    }
  }
});

test("each task rail row exposes only one More menu when actions are available", async () => {
  const { TasksView } = await views;
  // Render one group at a time so even the shelved and completed groups start expanded.
  for (const disposition of ["needs_action", "waiting", "closed"]) {
    const title = `图册任务-${disposition}`;
    const matter = {
      task: { id: disposition, title, text: "", status: "completed", updatedAt: 10 },
      matterPhase: "completed", disposition, lastDeliveredAt: 10, pendingDecisionCount: 0,
      latestDeliverable: { kind: "artifact", id: "html", name: "图册.html" },
    };
    const rowActions = (callbacks) => {
      const html = render(TasksView, { projects, agents: [], schedules: [], approvals: [], matters: [matter], ...callbacks });
      const row = html.match(/class="pp-task-rail-item keyline-tooltip-anchor"([\s\S]*?)<\/aside>/)?.[1];
      assert.ok(row, title);
      assert.match(row, /class="pp-task-rail-time"/);
      if (Object.keys(callbacks).length) {
        assert.match(row, /<button[^>]*class="pp-task-rail-more"[^>]*><span class="pp-task-rail-time">[^<]*<\/span><svg/);
      }
      return row.match(/<(?:button|a)\b[^>]*>/g) ?? [];
    };
    assert.deepEqual(rowActions({}), []);
    const actions = rowActions({
      onMoveMatterToProject() {}, onRenameMatter() {}, onDeleteMatter() {},
      onSetMatterDisposition() {}, onRequestWaitMatter() {},
    });
    assert.equal(actions.length, 1, title);
    assert.match(actions[0], /class="pp-task-rail-more"/);
    assert.match(actions[0], /aria-haspopup="menu"/);
    assert.match(actions[0], /aria-expanded="false"/);
    assert.ok(actions[0].match(/aria-label="([^"]+)"/)?.[1].includes(title));
  }
});

test("legacy tools are available together without a project, including after archival", async () => {
  const { ToolsWorkspaceView, ToolSettingsModal } = await views;
  for (const availableProjects of [[], projects]) {
    const html = render(ToolsWorkspaceView, { tools, projects: availableProjects });
    for (const tool of tools) assert.ok(html.includes(tool.title));
    assert.doesNotMatch(html, /按项目使用|当前项目|选择项目|新建项目|Use with Projects|Choose a project/);
  }
  const settings = render(ToolSettingsModal, { tool: tools[0], open: true });
  assert.doesNotMatch(settings, /项目|复用改造|Project|Make Reusable/);
});

test("managing a marketplace tool opens only its settings, even with a competing slug or stale list", async () => {
  const { ToolsWorkspaceView } = await views;
  const other = { ...tools[0], slug: "imported", hasCustomView: true };
  const target = { ...tools[1], id: "imported", hasCustomView: true };
  const launchRequest = { toolId: target.id, nonce: 1, intent: "manage" };
  const managed = render(ToolsWorkspaceView, { tools: [other, target], launchRequest });
  assert.match(managed, /tool-settings-modal/);
  assert.match(managed, /<h2[^>]*>[^<]*活动成果[^<]*<\/h2>/);
  assert.doesNotMatch(managed, /tools-ws-a2ui-frame|tools-ws-schema-scroll/);
  const stale = render(ToolsWorkspaceView, { tools: [other], launchRequest });
  assert.doesNotMatch(stale, /tool-settings-modal|tools-ws-a2ui-frame|tools-ws-schema-scroll/);
  const regular = render(ToolsWorkspaceView, { tools: [other, target], launchRequest: { toolId: target.id, nonce: 2 } });
  assert.match(regular, /tools-ws-a2ui-frame/);
  assert.match(regular, /class="tools-ws-stage" aria-label="活动成果"/);
  assert.doesNotMatch(regular, /tool-settings-modal/);
});

test("automated runs stay out of the top task pane and light up their bottom-rail automation rule with task status colors", async () => {
  const { TasksView } = await views;
  const matter = (id, overrides = {}) => ({
    task: { id, title: id, text: "", status: "completed", updatedAt: 100, ...(overrides.task ?? {}) },
    ownerAgentId: "agent:1",
    collaboratorIds: [],
    matterPhase: "completed",
    disposition: "needs_action",
    lastDeliveredAt: 100,
    pendingDecisionCount: 0,
    subtaskCount: 0,
    artifactCount: 0,
    progressDone: 1,
    progressTotal: 1,
    bossSummary: "",
    ...overrides,
    ...(overrides.task ? { task: { id, title: id, text: "", status: "completed", updatedAt: 100, ...overrides.task } } : {}),
  });
  const html = render(TasksView, {
    agents: [],
    approvals: [],
    recentBackgroundTasks: [],
    schedules: [
      { id: "sched-idle", title: "安静巡检", text: "巡检", enabled: true, cadence: "daily", startsAt: 1, timeZone: "Asia/Shanghai", createdAt: 1, updatedAt: 1 },
      { id: "sched-new", title: "每日简报", text: "简报", enabled: true, cadence: "daily", startsAt: 1, timeZone: "Asia/Shanghai", createdAt: 1, updatedAt: 1 },
      { id: "sched-warn", title: "发布审批流", text: "发布", enabled: true, cadence: "daily", startsAt: 1, timeZone: "Asia/Shanghai", createdAt: 1, updatedAt: 1 },
    ],
    signalFlows: [
      {
        id: "flow:keyline:issue-confirm",
        title: "Keyline · 新 Issue 公开确认",
        enabled: true,
        source: { kind: "github_repo" },
        filter: {},
        target: { kind: "create_matter" },
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    matters: [
      matter("手动任务A"),
      matter("已接管定时任务", {
        userIntervened: true,
        task: { scheduleId: "sched-new", automationSource: { kind: "schedule", ruleId: "sched-new" } },
      }),
      matter("例行简报运行", {
        task: { scheduleId: "sched-new", automationSource: { kind: "schedule", ruleId: "sched-new" } },
      }),
      matter("待审批发布运行", {
        pendingDecisionCount: 1,
        matterPhase: "running",
        task: { status: "running", scheduleId: "sched-warn", automationSource: { kind: "schedule", ruleId: "sched-warn" } },
      }),
      matter("Keyline Issue #12 等待唤醒", {
        userIntervened: true,
        matterPhase: "completed",
        activeWakeupWatches: [{ watchId: "watch-gh-12", label: "等待作者回复", status: "active" }],
        signalOrigin: { flowId: "flow:keyline:issue-confirm", sourceId: "flow:keyline:issue-confirm", entityKey: "issue:12" },
        task: { status: "completed", updatedAt: 200 },
      }),
    ],
  });

  const [tasksPane = "", toolsPane = ""] = html.split('class="pp-task-rail-tools-pane"');
  // Top task pane stays clean: contains manual + promoted tasks, NEVER untouched rule-backed automated runs
  assert.match(tasksPane, /手动任务A/);
  assert.match(tasksPane, /已接管定时任务/);
  assert.match(tasksPane, /Keyline Issue #12 等待唤醒/);
  assert.doesNotMatch(tasksPane, /例行简报运行/);
  assert.doesNotMatch(tasksPane, /待审批发布运行/);

  // Bottom automations pane renders rules sorted by task attention priority (warn -> ready -> busy -> idle) with task status glyphs,
  // including promoted signal-flow tasks in `等待唤醒中` (blue busy glyph).
  assert.ok(toolsPane.length > 0, "Expected bottom automations pane to render in global Tasks view");
  assert.match(toolsPane, /data-tone="warn"[^>]*>1 待确认/);
  const warnPos = toolsPane.indexOf("发布审批流");
  const newPos = toolsPane.indexOf("每日简报");
  const busyPos = toolsPane.indexOf("Keyline · 新 Issue 公开确认");
  const idlePos = toolsPane.indexOf("安静巡检");
  assert.ok(warnPos > 0 && newPos > warnPos && busyPos > newPos && idlePos > busyPos, "Expected rules ordered warn -> ready -> busy -> idle");
  assert.match(toolsPane, /pp-subtask-status-icon" data-tone="warn"[\s\S]*?发布审批流/);
  assert.match(toolsPane, /pp-subtask-status-icon" data-tone="ready"[\s\S]*?每日简报/);
  assert.match(toolsPane, /pp-subtask-status-icon" data-tone="busy"[\s\S]*?Keyline · 新 Issue 公开确认/);
  assert.doesNotMatch(toolsPane, /pp-task-rail-auto-dot/);
});
