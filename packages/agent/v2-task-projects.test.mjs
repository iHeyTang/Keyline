import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { handleTeamMcpTool } from "./mcp/handlers-team.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function setupOrgAndAgents(t) {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-projects-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const org = engine.handle("organization_upsert", {
    name: "工作空间",
    mission: "高效推进研发与交付",
    color: "#2563eb",
  });
  const chief = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "幕僚长",
    slug: "chief",
    roleTitle: "Chief of Staff",
    description: "统筹全局与方案拆解",
    systemPrompt: "先结论后细节。",
  });
  const coder = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "研发工程师",
    slug: "coder",
    roleTitle: "Engineer",
    description: "代码开发与架构实现",
    systemPrompt: "编写清晰稳健的代码。",
  });
  return { dir, store, engine, org, chief, coder };
}

test("project CRUD, org scoping, archiving, and safe delete unlinking", async (t) => {
  const { dir, engine, org, chief, coder } = setupOrgAndAgents(t);
  const repoDir = join(dir, "my-keyline-repo");
  mkdirSync(repoDir, { recursive: true });

  // 1. Create two projects in active org
  const projA = engine.handle("project_upsert", {
    name: "Keyline 2.0 研发",
    description: "聚焦桌面端性能、任务分类与多伙伴编排体验",
    color: "#2563eb",
    defaultCwd: repoDir,
    defaultAgentId: coder.id,
  });
  assert.equal(projA.orgId, org.id);
  assert.equal(projA.name, "Keyline 2.0 研发");
  assert.equal(projA.defaultCwd, repoDir);
  assert.equal(projA.defaultAgentId, coder.id);
  assert.equal(projA.archived, false);

  const projB = engine.handle("project_upsert", {
    name: "客户 A 定制交付",
    description: "输出定制方案和周报",
    color: "#0f766e",
  });

  const bundle = engine.handle("channel_workspace_bundle", {});
  assert.equal(bundle.projects.length, 2);

  // 2. Create matters: one explicit in projA (should inherit defaultAgentId = coder), one unassigned
  const m1 = await engine.handle("matter_create", {
    title: "重构侧栏组件",
    text: "为任务页增加左侧可收起的项目导航栏",
    projectId: projA.id,
  });
  assert.equal(m1.task.projectId, projA.id);
  assert.equal(m1.ownerAgentId, coder.id, "should inherit project defaultAgentId when ownerAgentId is omitted");

  const m2 = await engine.handle("matter_create", {
    title: "整理会议纪要",
    text: "整理今天的例会要点",
    ownerAgentId: chief.id,
  });
  assert.equal(m2.task.projectId, undefined);

  // 3. Filter matters by projectId and __unassigned__
  const projAMatters = engine.handle("matter_list", { projectId: projA.id });
  assert.equal(projAMatters.length, 1);
  assert.equal(projAMatters[0].task.id, m1.task.id);

  const unassignedMatters = engine.handle("matter_list", { projectId: "__unassigned__" });
  assert.equal(unassignedMatters.length, 1);
  assert.equal(unassignedMatters[0].task.id, m2.task.id);

  // 4. Move matter across projects & verify subtask propagation
  const sub = engine.store.createBackgroundTask({
    orgId: org.id,
    requestId: "sub:1",
    title: "编写样式",
    text: "补齐暗黑模式 token",
    parentTaskId: m1.task.id,
    assigneeAgentId: coder.id,
  });
  assert.equal(sub.projectId, projA.id, "subtask inherits parent projectId");

  const moved = engine.handle("matter_set_project", { taskId: m1.task.id, projectId: projB.id });
  assert.equal(moved.task.projectId, projB.id);
  assert.equal(engine.store.background.task(sub.id).projectId, projB.id, "moving matter propagates to subtasks");

  // 5. Archive & unarchive project
  const archived = engine.handle("project_set_archived", { projectId: projB.id, archived: true });
  assert.equal(archived.archived, true);
  assert.equal(engine.handle("projects_list", { includeArchived: false }).length, 1);
  assert.equal(engine.handle("projects_list", { includeArchived: true }).length, 2);

  // 6. Schedule & folder watcher linked to projB, then delete projB -> tasks/automations preserved as unassigned
  const sched = engine.handle("schedule_create", {
    title: "客户周报",
    text: "汇总本周进展",
    startsAt: Date.now() + 60_000,
    timeZone: "Asia/Shanghai",
    cadence: "weekly",
    targetAgentId: chief.id,
    projectId: projB.id,
  });
  assert.equal(sched.projectId, projB.id);

  const triggered = engine.handle("schedule_run_now", { scheduleId: sched.id });
  assert.equal(triggered.projectId, projB.id, "scheduled run inherits schedule projectId");

  const watcher = engine.handle("watcher_create", {
    title: "客户合同监听",
    folderPath: repoDir,
    promptTemplate: "分析合同风险",
    targetAgentId: chief.id,
    projectId: projB.id,
  });
  assert.equal(watcher.projectId, projB.id);

  const delRes = engine.handle("project_delete", { projectId: projB.id });
  assert.equal(delRes.deleted, true);
  assert.equal(delRes.unlinkedTasks >= 2, true);
  assert.equal(delRes.unlinkedSchedules, 1);
  assert.equal(delRes.unlinkedWatchers, 1);

  assert.equal(engine.store.background.task(m1.task.id).projectId, undefined, "deleted project preserves task as unassigned");
  assert.equal(engine.store.background.schedule(sched.id).projectId, undefined);
  assert.equal(engine.store.background.watcher(watcher.id).projectId, undefined);
});

test("auto project matching, cross-org isolation, and prompt/cwd inheritance", async (t) => {
  const { dir, store, engine, org, chief, coder } = setupOrgAndAgents(t);
  const projectRepo = join(dir, "apollo-web-app");
  mkdirSync(projectRepo, { recursive: true });

  const apollo = engine.handle("project_upsert", {
    name: "Apollo 官网重构",
    description: "统一使用 Tailwind CSS，所有文案保持简洁专业",
    color: "#6d28d9",
    defaultCwd: projectRepo,
    defaultAgentId: coder.id,
  });

  // Auto-match by project name
  const autoMatchedByName = await engine.handle("matter_create", {
    title: "优化 Apollo 官网重构 的首屏加载",
    text: "减少首屏 bundle 体积并检查图片懒加载",
    projectId: "auto",
  });
  assert.equal(autoMatchedByName.task.projectId, apollo.id);
  assert.equal(autoMatchedByName.ownerAgentId, coder.id);

  // Auto-match by defaultCwd folder basename
  const autoMatchedByDir = await engine.handle("matter_create", {
    title: "修复路由跳转闪烁",
    text: "排查 apollo-web-app 中的导航切换动画问题",
    projectId: "auto",
  });
  assert.equal(autoMatchedByDir.task.projectId, apollo.id);

  // Unrelated task under auto stays unassigned
  const unrelated = await engine.handle("matter_create", {
    title: "订购下周团建餐厅",
    text: "找一家适合 10 人的川菜馆",
    projectId: "auto",
    ownerAgentId: chief.id,
  });
  assert.equal(unrelated.task.projectId, undefined);

  // Prompt context injection includes project name, description, and defaultCwd
  const bgLines = engine.v2PromptLines(coder, true, autoMatchedByName.task.id);
  const joinedBg = bgLines.join("\n");
  assert.match(joinedBg, /【所属项目\/场景】Apollo 官网重构/);
  assert.match(joinedBg, /统一使用 Tailwind CSS/);
  assert.match(joinedBg, /apollo-web-app/);

  // Workspace roots & diff targetDir inherit project defaultCwd
  const diffDirs = await engine.resolveMatterDiffDirs(autoMatchedByName.task.id);
  assert.equal(diffDirs.targetDir, projectRepo);

  // Cross-org isolation: projects from Org 1 cannot be attached to Org 2 matters
  const org2 = engine.handle("organization_upsert", {
    name: "个人空间",
    mission: "个人事务",
    color: "#18191c",
    activate: true,
  });
  const personalAgent = engine.handle("agent_upsert", {
    orgId: org2.id,
    name: "个人助手",
    slug: "helper",
    description: "处理日常事务",
  });
  assert.equal(engine.handle("projects_list", {}).length, 0);

  await assert.rejects(
    async () => engine.handle("matter_create", {
      orgId: org2.id,
      title: "跨组织非法归类",
      text: "测试隔离",
      ownerAgentId: personalAgent.id,
      projectId: apollo.id,
    }),
    /不属于当前组织/,
  );

  // Purging Org 1 removes Org 1's projects cleanly
  engine.handle("organization_delete", { id: org.id });
  assert.equal(store.workspace.findProject(apollo.id), undefined);
});

function setupProjectHandoff(t) {
  const { engine, store, org, chief, coder } = setupOrgAndAgents(t);
  engine.tickBackground = () => {};
  const createMatter = (projectId = "auto") => engine.handle("matter_create", {
    orgId: org.id,
    title: "为智能体工厂的智能体命名添加关键词过滤",
    text: "智能体工厂的名称也需要走一轮关键词过滤。",
    ownerAgentId: coder.id,
    projectId,
  }).task;
  const handoff = (root, args) => handleTeamMcpTool({
    store,
    callbacks: {
      onMatterHandoff: input => engine.orchestrator.dispatchMatterHandoff({ ...input, deferTick: true }),
    },
  }, {
    agent: coder,
    agentId: coder.id,
    taskId: root.id,
    rootTaskId: root.id,
    channelId: root.channelId,
  }, "team_handoff", {
    toAgentId: chief.id,
    subject: "补齐 Superun 智能体工厂的名称关键词校验",
    summary: "请为智能体名称补齐服务端校验。",
    intent: "revision",
    ...args,
  });
  return { engine, store, org, chief, coder, createMatter, handoff };
}

test("handoff assigns a confirmed project to the root and its subtasks", async (t) => {
  const { engine, store, org, chief, coder, createMatter, handoff } = setupProjectHandoff(t);
  const superun = engine.handle("project_upsert", { orgId: org.id, name: "superun" });
  const root = createMatter();
  const priorSubtask = store.createBackgroundTask({
    orgId: org.id,
    requestId: "check-agent-name",
    title: "检查名称校验入口",
    text: "定位保存名称的接口。",
    parentTaskId: root.id,
    rootTaskId: root.id,
    assigneeAgentId: coder.id,
    taskKind: "subtask",
  });
  assert.equal(root.projectId, undefined);
  assert.equal(priorSubtask.projectId, undefined);
  const prompt = engine.v2PromptLines(coder, true, root.id);
  assert.ok(prompt.some(line => line.includes("team_handoff") && line.includes("projectId")));
  assert.ok(prompt.some(line => line.includes(`projectId: ${superun.id}`)));

  const result = await handoff(root, { projectId: superun.id });
  const updatedRoot = store.background.task(root.id);
  const relayTask = store.background.task(result.wokenTaskId);
  assert.equal(result.assignedProjectId, superun.id);
  assert.equal(updatedRoot.projectId, superun.id);
  assert.equal(updatedRoot.ownerAgentId, coder.id);
  assert.equal(store.background.task(priorSubtask.id).projectId, superun.id);
  assert.equal(relayTask.projectId, superun.id);
  assert.equal(relayTask.assigneeAgentId, chief.id);
  assert.ok(engine.handle("matter_list", { projectId: superun.id }).some(matter => matter.task.id === root.id));
});

test("handoff preserves an existing project and leaves the project unset without a selection", async (t) => {
  const { engine, store, org, createMatter, handoff } = setupProjectHandoff(t);
  const superun = engine.handle("project_upsert", { orgId: org.id, name: "superun" });
  const other = engine.handle("project_upsert", { orgId: org.id, name: "另一个项目" });

  const assigned = createMatter(other.id);
  const assignedResult = await handoff(assigned, { projectId: superun.id });
  assert.equal(store.background.task(assigned.id).projectId, other.id);
  assert.equal(store.background.task(assignedResult.wokenTaskId).projectId, other.id);

  const unassigned = createMatter();
  const unassignedResult = await handoff(unassigned);
  assert.equal(store.background.task(unassigned.id).projectId, undefined);
  assert.equal(store.background.task(unassignedResult.wokenTaskId).projectId, undefined);
});

test("handoff leaves the task unchanged if validation or dispatch fails", async (t) => {
  const { engine, store, org, createMatter, handoff } = setupProjectHandoff(t);
  const local = engine.handle("project_upsert", { orgId: org.id, name: "superun" });
  const archived = engine.handle("project_upsert", { orgId: org.id, name: "历史项目" });
  engine.handle("project_set_archived", { projectId: archived.id, archived: true });
  const otherOrg = engine.handle("organization_upsert", { name: "另一个空间", mission: "其他业务" });
  const foreign = engine.handle("project_upsert", { orgId: otherOrg.id, name: "外部项目" });
  const root = createMatter();
  const unrelated = createMatter();

  await assert.rejects(handoff(root, { projectId: foreign.id }), /项目/);
  await assert.rejects(handoff(root, { projectId: archived.id }), /项目/);
  await assert.rejects(handoff(root, { rootTaskId: unrelated.id, taskId: unrelated.id, projectId: local.id }), /任务/);
  await assert.rejects(handoff(root, { rootTaskId: root.id, taskId: unrelated.id, projectId: local.id }), /任务/);
  await assert.rejects(handoff(root, { projectId: local.id, subject: "a".repeat(321) }), /主题/);
  for (const task of [root, unrelated]) {
    assert.equal(store.background.task(task.id).projectId, undefined);
    assert.equal(store.listSubtasksForMatter(task.id, false).length, 0);
    assert.equal(store.workspace.listMail({ rootTaskId: task.id }).some(mail => mail.kind === "handoff"), false);
  }
});
