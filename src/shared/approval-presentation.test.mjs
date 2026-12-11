import assert from "node:assert/strict";
import test from "node:test";
import {
  countPendingChatApprovalsByChannel,
  extractApprovalDetailSummary,
  formatApprovalTabLabel,
  resolveApprovalOptions,
  resolveInboxItemSource,
  selectChannelPendingApprovals,
  selectMatterPendingApprovals,
} from "./approval-presentation.ts";

function makeApproval(overrides = {}) {
  return {
    id: "ap-1",
    channelId: "channel:direct:chief",
    agentId: "agent:chief",
    actionKind: "destructive_command",
    title: '允许 Codex 执行命令：/bin/zsh -lc "ps -axo pid,ppid,etime,comm"',
    summary: "Codex 请求在沙箱外执行此命令。",
    status: "pending",
    createdAt: 1000,
    detail: {
      source: "runtime_permission",
      engine: "Codex",
      command: '/bin/zsh -lc "ps -axo pid,ppid,etime,comm"',
      cwd: "/tmp/workspace",
    },
    ...overrides,
  };
}

test("selectChannelPendingApprovals isolates channel chat approvals and excludes task approvals", () => {
  const approvals = [
    makeApproval({ id: "ap-chat-new", channelId: "ch-a", createdAt: 300 }),
    makeApproval({ id: "ap-chat-old", channelId: "ch-a", createdAt: 100 }),
    makeApproval({ id: "ap-task", channelId: "ch-a", rootTaskId: "task-1", createdAt: 200 }),
    makeApproval({ id: "ap-other-ch", channelId: "ch-b", createdAt: 50 }),
    makeApproval({ id: "ap-resolved", channelId: "ch-a", status: "approved", createdAt: 10 }),
  ];

  const scoped = selectChannelPendingApprovals(approvals, "ch-a");
  assert.deepEqual(scoped.map((a) => a.id), ["ap-chat-old", "ap-chat-new"]);

  const matterScoped = selectMatterPendingApprovals(approvals, "task-1");
  assert.deepEqual(matterScoped.map((a) => a.id), ["ap-task"]);

  const counts = countPendingChatApprovalsByChannel(approvals);
  assert.equal(counts.get("ch-a"), 2);
  assert.equal(counts.get("ch-b"), 1);
});

test("formatApprovalTabLabel strips shell wrapper for readable distinct command tabs", () => {
  const tab = formatApprovalTabLabel(makeApproval());
  assert.equal(tab.kindLabel, "命令执行确认");
  assert.equal(tab.shortKind, "命令");
  assert.match(tab.snippet, /^ps -axo/);
  assert.match(tab.tabLabel, /^命令 · ps -axo/);
});

test("resolveApprovalOptions orders destructive left and primary right and adds auto-send for external connectors", () => {
  const ap = makeApproval({
    actionKind: "external_send",
    options: [
      { id: "approve_send", label: "批准发送", tone: "primary" },
      { id: "reject", label: "取消发送", tone: "destructive" },
    ],
    detail: {
      endpointId: "ep-1",
      externalChatId: "oc_123",
      text: "你好，已处理完成。",
    },
  });

  const meta = extractApprovalDetailSummary(ap);
  assert.equal(meta.isConnectorExternalSend, true);
  assert.equal(meta.initialDraftText, "你好，已处理完成。");

  const opts = resolveApprovalOptions(ap);
  assert.deepEqual(opts.map((o) => o.id), ["reject", "approve_and_auto_send", "approve_send"]);
});

test("resolveInboxItemSource accurately resolves task, partner chat, external chat, and topic sources", () => {
  const agentsById = new Map([
    ["agent:chief", { id: "agent:chief", name: "幕僚长" }],
  ]);
  const channelsById = new Map([
    ["channel:direct:chief", { id: "channel:direct:chief", kind: "direct", title: "幕僚长", primaryAgentId: "agent:chief" }],
    ["ext:feishu:group1", { id: "ext:feishu:group1", kind: "direct", title: "[飞书] 产品研发群", primaryAgentId: "agent:chief" }],
    ["channel:topic:abc", { id: "channel:topic:abc", kind: "direct", title: "审批交互梳理", primaryAgentId: "agent:chief" }],
  ]);
  const externalChannelLinksById = new Map([
    ["ext:feishu:group1", { channelId: "ext:feishu:group1", platform: "feishu", sourceKind: "group", externalTitle: "产品研发群" }],
  ]);
  const mattersById = new Map([
    ["matter-1", { task: { id: "matter-1", title: "上线前安全巡检" }, ownerAgentId: "agent:chief" }],
  ]);
  const ctx = { channelsById, externalChannelLinksById, mattersById, agentsById };

  const taskSource = resolveInboxItemSource(
    { kind: "decision", channelId: "channel:direct:chief", rootTaskId: "matter-1", agentId: "agent:chief", approval: makeApproval({ id: "ap-t", rootTaskId: "matter-1" }) },
    ctx,
  );
  assert.equal(taskSource.kind, "task");
  assert.equal(taskSource.fullLabel, "任务 · 上线前安全巡检");
  assert.equal(taskSource.actionLabel, "前往任务");
  assert.deepEqual(taskSource.target, { type: "task", rootTaskId: "matter-1", approvalId: "ap-t" });

  const partnerSource = resolveInboxItemSource(
    { kind: "decision", channelId: "channel:direct:chief", agentId: "agent:chief", approval: makeApproval({ id: "ap-c" }) },
    ctx,
  );
  assert.equal(partnerSource.kind, "partner_chat");
  assert.equal(partnerSource.fullLabel, "伙伴对话 · 幕僚长");
  assert.equal(partnerSource.actionLabel, "前往对话");
  assert.deepEqual(partnerSource.target, { type: "channel", channelId: "channel:direct:chief", agentId: "agent:chief", approvalId: "ap-c" });

  const extSource = resolveInboxItemSource(
    { kind: "decision", channelId: "ext:feishu:group1", agentId: "agent:chief", approval: makeApproval({ id: "ap-e", channelId: "ext:feishu:group1" }) },
    ctx,
  );
  assert.equal(extSource.kind, "external_chat");
  assert.equal(extSource.fullLabel, "飞书群聊 · 产品研发群");
  assert.equal(extSource.platformKey, "feishu");
  assert.deepEqual(extSource.target, { type: "channel", channelId: "ext:feishu:group1", agentId: "agent:chief", approvalId: "ap-e" });

  const topicSource = resolveInboxItemSource(
    { kind: "plan_review", channelId: "channel:topic:abc", agentId: "agent:chief", document: { id: "doc-1" } },
    ctx,
  );
  assert.equal(topicSource.kind, "topic_chat");
  assert.equal(topicSource.fullLabel, "独立对话 · 审批交互梳理");
  assert.deepEqual(topicSource.target, { type: "channel", channelId: "channel:topic:abc", agentId: "agent:chief", documentId: "doc-1" });
});
