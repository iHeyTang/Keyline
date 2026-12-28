import assert from "node:assert/strict";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import { createTemporaryDirectory } from "./test-temp-directory.mjs";

function startRunForTask(store, task, agentId, channelId) {
  return store.begin({
    requestId: `test-run:${task.id}:${Date.now()}:${Math.random()}`,
    text: task.text,
    channelId,
    agentId,
    connection: { provider: "openai", model: "test", baseUrl: "", apiKey: null },
  }, task.text, task.id);
}

test("enforces strict single-flight serialization between root matter and followup turns", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-flow-fix-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const org = engine.handle("organization_upsert", { name: "测试组织", mission: "验证单飞串行" });
  const lead = engine.handle("agent_upsert", { orgId: org.id, name: "幕僚长", description: "负责人" });
  const matter = engine.handle("matter_create", {
    orgId: org.id,
    title: "接入飞书助理",
    text: "创建一个飞书智能体并接入飞书",
    ownerAgentId: lead.id,
  });

  // Simulate root task currently running
  const run1 = startRunForTask(store, matter.task, lead.id, matter.task.channelId);

  // Boss approves a plan doc / sends a follow-up while root is still running
  engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "批准计划，请继续执行",
  });

  // selectRunnableTasks MUST NOT start the followup while root matter is still running!
  const pickedWhileRootRunning = engine.orchestrator.selectRunnableTasks({ total: 1, byAgent: { [lead.id]: 1 } }, 4);
  assert.equal(pickedWhileRootRunning.length, 0, "followup must wait until root matter finishes");

  // Once root finishes, the followup becomes runnable — and only 1 followup runs at a time
  store.finish(run1.id, "completed");
  engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "顺便也检查群聊权限",
  });
  const pickedAfterRootDone = engine.orchestrator.selectRunnableTasks({ total: 0, byAgent: {} }, 4);
  assert.equal(pickedAfterRootDone.length, 1, "exactly one lead turn per Matter may start at once");
  assert.equal(pickedAfterRootDone[0].task.taskKind, "followup");
});

test("selectRunnableTasks allows unlimited parallel Matters for the same partner while still serializing within each Matter", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-flow-fix-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const org = engine.handle("organization_upsert", { name: "并发测试团队", mission: "验证跨任务并发无硬上限" });
  const dev = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "开发工程师",
    description: "主力研发",
    maxConcurrency: 2,
  });

  // Create 5 distinct Matters all owned by the SAME partner (with maxConcurrency=2)
  const matters = [];
  for (let i = 0; i < 5; i += 1) {
    matters.push(engine.handle("matter_create", {
      orgId: org.id,
      title: `独立任务 ${i + 1}`,
      text: `执行独立任务 ${i + 1}`,
      ownerAgentId: dev.id,
    }));
  }

  // Mark the first 2 Matters as actively running (would have saturated old maxConcurrency=2 and global=4)
  startRunForTask(store, matters[0].task, dev.id, matters[0].task.channelId);
  startRunForTask(store, matters[1].task, dev.id, matters[1].task.channelId);
  // Queue a same-Matter followup on Matter #0 (must stay blocked while Matter #0 is running)
  engine.handle("matter_instruct", {
    taskId: matters[0].task.id,
    instruction: "同任务追加要求",
  });

  const picked = engine.orchestrator.selectRunnableTasks({ total: 4, byAgent: { [dev.id]: 4 } }, 4);
  const pickedIds = new Set(picked.map((entry) => entry.task.id));

  assert.equal(picked.length, 3, "all 3 idle distinct Matters must start immediately regardless of partner/global counts");
  assert.equal(pickedIds.has(matters[2].task.id), true);
  assert.equal(pickedIds.has(matters[3].task.id), true);
  assert.equal(pickedIds.has(matters[4].task.id), true);
  assert.equal(
    picked.some((entry) => entry.task.rootTaskId === matters[0].task.id && entry.task.taskKind === "followup"),
    false,
    "same-Matter followup must remain serialized behind active Matter #0 turn",
  );
});

test("preserves needs_boss when escalating run finishes and auto-enqueues continuation followup on Boss decision", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-flow-fix-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const org = engine.handle("organization_upsert", { name: "飞书团队", mission: "测试决策卡闭环" });
  const lead = engine.handle("agent_upsert", { orgId: org.id, name: "幕僚长", description: "负责人" });
  const matter = engine.handle("matter_create", {
    orgId: org.id,
    title: "配置飞书群聊试用范围",
    text: "配置飞书机器人",
    ownerAgentId: lead.id,
  });

  const escRun = startRunForTask(store, matter.task, lead.id, matter.task.channelId);

  // Mid-run, lead escalates a Boss Decision Card
  const approval = engine.orchestrator.escalateMatterToBoss({
    rootTaskId: matter.task.id,
    taskId: matter.task.id,
    ownerAgentId: lead.id,
    title: "请选择飞书同事试用范围",
    summary: "私聊已验收，开放群聊前请拍板试用范围。",
    options: [
      { id: "pilot_group", label: "开放一个指定试用群", tone: "primary" },
      { id: "owner_only", label: "仅本人私聊", tone: "default" },
    ],
  });

  // Escalating run wraps up cleanly -> must STAY in needs_boss, NOT flip to completed!
  store.finish(escRun.id, "completed");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "completed", "已发出决策卡，等待老板确认。");
  const xrayWaiting = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(xrayWaiting.matter.matterPhase, "needs_boss");
  assert.equal(xrayWaiting.matter.pendingDecisionCount, 1);

  // Boss clicks "开放一个指定试用群" -> must automatically enqueue a serialized continuation followup!
  engine.handle("approval_resolve", {
    approvalId: approval.id,
    status: "approved",
    chosenOptionId: "pilot_group",
    note: "先在研发测试群试用",
  });

  const followups = store.listFollowupsForMatter(matter.task.id, false);
  assert.equal(followups.length, 1);
  assert.equal(followups[0].status, "queued");
  assert.match(followups[0].text, /开放一个指定试用群/);
  assert.match(followups[0].text, /先在研发测试群试用/);
  const xrayResumed = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(xrayResumed.matter.matterPhase, "running");
});

test("supersedes stale interrupted root status when Boss sends a follow-up instruction", (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-flow-fix-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const org = engine.handle("organization_upsert", { name: "恢复团队", mission: "测试中断接管" });
  const lead = engine.handle("agent_upsert", { orgId: org.id, name: "幕僚长", description: "负责人" });
  const matter = engine.handle("matter_create", {
    orgId: org.id,
    title: "接入飞书",
    text: "配置飞书连接",
    ownerAgentId: lead.id,
  });

  const intRun = startRunForTask(store, matter.task, lead.id, matter.task.channelId);
  store.finish(intRun.id, "interrupted", "应用重启导致中断");
  engine.orchestrator.onTaskRunFinished(matter.task.id, "interrupted", "");

  assert.equal(engine.handle("matter_xray", { taskId: matter.task.id }).matter.matterPhase, "interrupted");

  engine.handle("matter_instruct", {
    taskId: matter.task.id,
    instruction: "老板已批准计划，请继续执行",
  });

  const afterInstruct = engine.handle("matter_xray", { taskId: matter.task.id });
  assert.equal(afterInstruct.matter.matterPhase, "running");
  assert.equal(afterInstruct.matter.task.status, "completed");
});

test("exposes native connector MCP tools only to partnerAdmin agents and executes connector_list", async (t) => {
  const { dir, onCleanup } = createTemporaryDirectory(t, "keyline-flow-fix-");
  const store = new AgentStore(dir);
  onCleanup(() => store.close());
  const engine = new AgentEngine(store, async () => ({}), () => {});
  onCleanup(() => engine.close());

  const org = engine.handle("organization_upsert", { name: "MCP团队", mission: "测试连接器MCP权限" });
  const orgWorker = engine.handle("organization_upsert", { name: "MCP普通空间", mission: "测试非管理员权限" });
  const adminAgent = engine.handle("agent_upsert", {
    orgId: org.id,
    name: "幕僚长",
    description: "管理员",
    mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: true, serverIds: [] },
  });
  const workerAgent = engine.handle("agent_upsert", {
    orgId: orgWorker.id,
    name: "执行伙伴",
    description: "普通成员",
    mcpPolicy: { team: true, artifacts: true, memoryRead: true, memoryWrite: true, extensions: true, partnerAdmin: false, serverIds: [] },
  });

  const adminGrant = {
    runId: "r-admin",
    channelId: "ch-1",
    agentId: adminAgent.id,
    role: "secretary",
    agent: adminAgent,
    taskDir: dir,
    cwd: dir,
  };
  const workerGrant = {
    runId: "r-worker",
    channelId: "ch-1",
    agentId: workerAgent.id,
    role: "worker",
    agent: workerAgent,
    taskDir: dir,
    cwd: dir,
  };

  const adminCatalog = engine.mcp.catalogForGrant(adminGrant);
  const workerCatalog = engine.mcp.catalogForGrant(workerGrant);

  for (const name of ["connector_list", "connector_qr", "connector_upsert", "connector_list_chats"]) {
    assert.ok(adminCatalog.authorizedTools.has(name), `partnerAdmin should authorize ${name}`);
    assert.equal(workerCatalog.authorizedTools.has(name), false, `non-admin worker must not authorize ${name}`);
  }
  assert.ok(adminCatalog.toolsets.has("connectors"));
  assert.equal(workerCatalog.toolsets.has("connectors"), false);

  const listRes = await engine.mcp.handleRpc(adminGrant, "tools/call", { name: "connector_list", arguments: {} });
  assert.ok(listRes?.content?.[0]?.text);
  assert.deepEqual(JSON.parse(listRes.content[0].text), { connectors: [] });
});
