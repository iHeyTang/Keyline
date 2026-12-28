import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentEngine } from "./engine.ts";
import { AgentStore } from "./store.ts";
import {
  buildTaskSideChatPromptBlock,
  createSideChatChannelId,
  deriveSideChatTitle,
  isSideChatChannelRef,
} from "./task-side-chat.ts";

test("task side-chat helper builds bounded context block and classifies channels", () => {
  const id = createSideChatChannelId();
  assert.match(id, /^sidechat:[0-9a-f]{12}$/);
  assert.equal(isSideChatChannelRef({ id }), true);
  assert.equal(isSideChatChannelRef({ id: "channel:abc", parentTaskId: "task-1" }), true);
  assert.equal(isSideChatChannelRef({ id: "channel:general" }), false);
  assert.equal(deriveSideChatTitle("  # 为什么这里会重复渲染？  "), "为什么这里会重复渲染？");

  const block = buildTaskSideChatPromptBlock({
    parentTask: {
      id: "task-99",
      title: "排查对话滑动卡顿",
      text: "定位列表滚动掉帧并修复",
      status: "running",
      matterPhase: "running",
      workspacePath: "/tmp/repo",
      ownerAgentId: "agent-dev",
    },
    ownerAgentName: "开发工程师",
    project: { id: "proj-1", name: "superun", defaultCwd: "/tmp/repo" },
    cwd: "/tmp/repo",
    workingLedger: {
      version: 1,
      goalSummary: "让长对话滑动稳定 60fps",
      items: [
        { id: "i1", title: "移除每帧全量扫描", status: "done", updatedAt: 1 },
        { id: "i2", title: "真机验证", status: "in_progress", updatedAt: 2 },
      ],
      deliverables: [],
      decisions: [],
      turnDeltas: [],
      updatedAt: 2,
    },
    documents: [
      { title: "性能排查报告", kind: "doc", status: "active" },
    ],
  });

  assert.match(block, /任务侧边聊天（Side Chat）上下文/);
  assert.match(block, /排查对话滑动卡顿（taskId: task-99）/);
  assert.match(block, /开发工程师/);
  assert.match(block, /superun（projectId: proj-1）/);
  assert.match(block, /\/tmp\/repo/);
  assert.match(block, /\[done\] 移除每帧全量扫描/);
  assert.match(block, /「性能排查报告」/);
});

test("task side-chat channels stay isolated from global channel lists, preserve parentTaskId, and inherit task cwd", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keyline-sidechat-"));
  const store = new AgentStore(dir);
  const engine = new AgentEngine(store);
  t.after(async () => {
    await engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const org = store.workspace.upsertOrganization({ name: "Test Org" });
  const agent = store.workspace.listAgents(false, org.id)[0] ?? store.workspace.listAgents(false)[0];
  assert.ok(agent);

  const project = store.workspace.upsertProject({
    orgId: org.id,
    name: "Keyline Demo",
    defaultCwd: dir,
  });
  const matter = store.createBackgroundTask({
    requestId: "req-matter-sidechat-1",
    title: "修复侧栏渲染性能",
    text: "优化标签切换卡顿",
    attachments: [],
    channelId: "channel:general",
    assigneeAgentId: agent.id,
    projectId: project.id,
    workspacePath: dir,
  });

  const sideChat1 = await engine.handle("channel_create", {
    kind: "direct",
    parentTaskId: matter.id,
    primaryAgentId: agent.id,
    title: "为什么这里会重渲染？",
  });
  const sideChat2 = await engine.handle("channel_create", {
    kind: "direct",
    parentTaskId: matter.id,
    primaryAgentId: agent.id,
    title: "方案 B 对比分析",
  });

  assert.match(sideChat1.id, /^sidechat:/);
  assert.equal(sideChat1.parentTaskId, matter.id);
  assert.equal(sideChat1.defaultCwd, dir);
  assert.notEqual(sideChat1.id, sideChat2.id);

  // Global channel lists & canonical direct channel lookup MUST NOT include side chats
  const globalChannels = await engine.handle("channels_list", { allOrgs: true });
  assert.equal(globalChannels.some((ch) => ch.id === sideChat1.id || ch.id === sideChat2.id), false);

  const direct = store.workspace.ensureAgentDirectChannel(agent);
  assert.equal(isSideChatChannelRef(direct), false);

  // Task-scoped listing returns all active side chats for that matter
  const taskSideChats = await engine.handle("channels_list", { parentTaskId: matter.id });
  assert.equal(taskSideChats.length, 2);
  assert.deepEqual(new Set(taskSideChats.map((c) => c.id)), new Set([sideChat1.id, sideChat2.id]));

  // Archiving removes from active task side-chat list
  await engine.handle("channel_update", { id: sideChat2.id, archived: true });
  const afterArchive = await engine.handle("channels_list", { parentTaskId: matter.id });
  assert.deepEqual(afterArchive.map((c) => c.id), [sideChat1.id]);

  // Workspace bundle exposes active sideChatChannels separately without polluting global channels
  const bundle = await engine.handle("channel_workspace_bundle", { orgId: org.id });
  assert.equal(bundle.channels.some((c) => c.id === sideChat1.id), false);
  assert.equal(bundle.sideChatChannels.some((c) => c.id === sideChat1.id && c.parentTaskId === matter.id), true);

  // Approvals created on a side-chat channel carry parent-task & project provenance in detail
  // without mutating rootTaskId (so they never hijack the parent Matter's phase)
  const sideApproval = store.workspace.createApproval({
    channelId: sideChat1.id,
    agentId: agent.id,
    actionKind: "destructive_command",
    title: "允许后台执行高风险命令：Inspect schema",
    detail: { command: "git show dev:src/db/schema.ts" },
  });
  assert.equal(sideApproval.rootTaskId, undefined);
  assert.equal(sideApproval.detail.sideChatParentTaskId, matter.id);
  assert.equal(sideApproval.detail.sideChatChannelTitle, sideChat1.title);
  assert.equal(sideApproval.detail.projectId, project.id);

  // System-triggered wakeup turns persist senderType = "system" and surface it in snapshot
  const sysText = "【Keyline 异步后台命令完成通知】\n- 任务标签：Inspect schema";
  const sysSub = store.begin({
    requestId: "async-cmd-wake:test-side-1",
    channelId: sideChat1.id,
    agentId: agent.id,
    text: sysText,
    senderType: "system",
    connection: { provider: "compatible", model: "test", baseUrl: "", apiKey: null, primaryLanguage: "zh-CN" },
  }, sysText);
  const snap = store.snapshot(undefined, sideChat1.id);
  const sysMsg = snap.messages.find((m) => m.id === sysSub.userId);
  assert.ok(sysMsg);
  assert.equal(sysMsg.senderType, "system");
});
