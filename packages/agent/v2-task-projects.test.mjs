import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-projects-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setupOrgAndAgents(t) {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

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
