import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { seedTestTeam } from "./test-team-fixture.mjs";
import { detectContextResources, matchContextAgents } from "../../src/shared/agent-context-routing.ts";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "keyline-paperclip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("supports Paperclip goals with task progress rollups, org hierarchy, capability grants, and activity feed", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  seedTestTeam(store.workspace);
  const engine = new AgentEngine(store, async () => ({}), () => {});
  t.after(() => {
    engine.close();
    store.close();
  });

  // Built-in Paperclip org metadata & context rules seeded cleanly
  const agents = engine.handle("agents_list", {});
  const coder = agents.find((a) => a.id === "agent:coder");
  const coordinator = agents.find((a) => a.id === "agent:coordinator");
  assert.equal(coordinator.roleTitle, "项目总控 (CEO)");
  assert.equal(coder.reportsToAgentId, "agent:coordinator");
  assert.ok(coder.contextRules?.resources.includes("code"));

  // Goal CRUD + task rollup
  const goal = engine.handle("goal_upsert", {
    title: "Q1 发布桌面版 Keyline 指挥台",
    description: "完成纯 Paperclip 多智能体控制台与规则路由",
    ownerAgentId: "agent:coordinator",
  });
  assert.equal(goal.status, "active");
  assert.equal(goal.totalTasks, 0);

  const task = store.createBackgroundTask({
    requestId: "goal-task-1",
    title: "实现规则路由单测",
    text: "为随境菜单补充资源到 Agent 路由单测",
    assigneeAgentId: "agent:coder",
    goalId: goal.id,
  });
  assert.equal(task.goalId, goal.id);

  const goalsAfterTask = engine.handle("goals_list", {});
  const updatedGoal = goalsAfterTask.find((g) => g.id === goal.id);
  assert.equal(updatedGoal.totalTasks, 1);
  assert.equal(updatedGoal.runningTasks, 1);
  assert.equal(updatedGoal.completedTasks, 0);

  // Capability grants toggle
  const granted = engine.handle("agent_set_extensions", {
    agentId: "agent:coder",
    extensionIds: ["keyline.diff", "keyline.local-files", "keyline.json-viewer"],
  });
  assert.deepEqual(granted.extensionIds, ["keyline.diff", "keyline.local-files", "keyline.json-viewer"]);

  // Activity feed & bundle
  const feed = engine.handle("activity_feed", { limit: 20 });
  assert.ok(feed.some((item) => item.kind === "task" && item.taskId === task.id));

  const bundle = engine.handle("channel_workspace_bundle", {});
  assert.ok(Array.isArray(bundle.goals) && bundle.goals.some((g) => g.id === goal.id));
  assert.ok(Array.isArray(bundle.allTasks) && bundle.allTasks.some((x) => x.id === task.id));
  assert.ok(Array.isArray(bundle.activity));

  // Delete goal unlinks task safely
  const deleted = engine.handle("goal_delete", { id: goal.id });
  assert.deepEqual(deleted, { deleted: true });
  assert.equal(store.background.findTask(task.id)?.goalId, undefined);
});

test("routes right-click context resources to matching agents by rules", (t) => {
  const dir = tempDir(t);
  const store = new AgentStore(dir);
  t.after(() => store.close());
  seedTestTeam(store.workspace);
  const agents = store.workspace.listAgents();
  const team = store.workspace.createChannel({
    kind: "team",
    title: "研发冲刺群",
    primaryAgentId: "agent:coordinator",
    members: [
      { agentId: "agent:coordinator", role: "leader" },
      { agentId: "agent:coder", role: "worker" },
      { agentId: "agent:reviewer", role: "reviewer" },
    ],
  });

  // 1) TypeScript error / stack trace -> coder ranks #1
  const codeMatch = matchContextAgents(
    { selectedText: "TypeError: Cannot read properties of undefined (reading 'id')\n  at engine.ts:42" },
    agents,
    [team],
  );
  assert.ok(codeMatch.detected.resources.includes("code"));
  assert.equal(codeMatch.matches[0]?.agent?.id, "agent:coder");
  assert.ok(codeMatch.matches.some((m) => m.kind === "channel" && m.channel?.id === team.id));

  // 2) Video file -> video producer ranks #1
  const videoMatch = matchContextAgents(
    { selectedFiles: [{ id: "f1", name: "demo-cut.mp4", type: "video/mp4" }] },
    agents,
  );
  assert.deepEqual(videoMatch.detected.fileExtensions, [".mp4"]);
  assert.equal(videoMatch.matches[0]?.agent?.id, "agent:video");

  // 3) Image screenshot -> PPT designer / video / general match, coder does NOT
  const imageMatch = matchContextAgents(
    { selectedImage: { id: "img1", name: "slide.png", type: "image/png" } },
    agents,
  );
  assert.ok(imageMatch.detected.resources.includes("image"));
  assert.equal(imageMatch.matches.some((m) => m.agent?.id === "agent:coder"), false);
  assert.ok(imageMatch.matches.some((m) => m.agent?.id === "agent:ppt"));

  // 4) Disabled rule agent is excluded
  store.workspace.upsertAgent({
    ...agents.find((a) => a.id === "agent:video"),
    contextRules: { enabled: false, resources: ["file"] },
  });
  const afterDisable = matchContextAgents(
    { selectedFiles: [{ id: "f2", name: "clip.mov" }] },
    store.workspace.listAgents(),
  );
  assert.equal(afterDisable.matches.some((m) => m.agent?.id === "agent:video"), false);
  assert.equal(detectContextResources({}).resources.length, 0);
});
