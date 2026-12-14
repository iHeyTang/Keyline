import assert from "node:assert/strict";
import test from "node:test";
import {
  formatLiveChatPhaseLabel,
  reconcileEffectiveLiveRuns,
  resolveChannelLiveChatRun,
  resolvePartnerRowLiveStatus,
  summarizePartnersNavActivity,
} from "./partner-sidebar-status.ts";

test("reconcileEffectiveLiveRuns reflects instant foreground runs, updates phase, and drops finished runs immediately", () => {
  const reconciled = reconcileEffectiveLiveRuns({
    liveRuns: [
      { id: "run-finished", channelId: "ch-1", agentId: "ag-1", phase: "answer", kind: "chat", startedAt: 10 },
      { id: "run-other", channelId: "ch-2", agentId: "ag-2", phase: "thinking", kind: "chat", startedAt: 20 },
    ],
    snapshotChannelId: "ch-1",
    snapshotRuns: [
      { id: "run-finished", status: "completed", phase: "answer", createdAt: 10, updatedAt: 30, tools: [], artifacts: [] },
      { id: "run-new", status: "running", phase: "answer", channelId: "ch-1", agentId: "ag-1", createdAt: 40, updatedAt: 45, tools: [], artifacts: [] },
    ],
    fallbackAgentId: "ag-1",
  });

  assert.equal(reconciled.length, 2);
  assert.equal(reconciled.some((r) => r.id === "run-finished"), false, "finished snapshot run must be dropped immediately");
  const activeNew = reconciled.find((r) => r.id === "run-new");
  assert.ok(activeNew);
  assert.equal(activeNew.kind, "chat");
  assert.equal(activeNew.phase, "answer");
  assert.equal(resolveChannelLiveChatRun("ch-1", reconciled)?.id, "run-new");
});

test("resolvePartnerRowLiveStatus distinguishes direct chat output, collapsed external chat, background task, and pending approval", () => {
  const liveRuns = [
    { id: "r1", channelId: "ch-direct-1", agentId: "ag-1", phase: "thinking", kind: "chat", startedAt: 1 },
    { id: "r2", channelId: "ch-ext-2", agentId: "ag-2", phase: "answer", kind: "chat", startedAt: 2 },
    { id: "r3", channelId: "ch-task-3", agentId: "ag-3", phase: "tool", kind: "task", backgroundTaskId: "t-3", startedAt: 3 },
  ];

  const direct = resolvePartnerRowLiveStatus({
    agentId: "ag-1",
    directChannelId: "ch-direct-1",
    liveRuns,
  });
  assert.equal(direct.isBusy, true);
  assert.equal(direct.badgeKind, "chat");
  assert.equal(direct.badgeLabel, "思考中");
  assert.equal(direct.avatarScene, "thinking");

  // Collapsed external channel bubbles live chat state up to the parent partner row
  const collapsedExt = resolvePartnerRowLiveStatus({
    agentId: "ag-2",
    directChannelId: "ch-direct-2",
    collapsedExternalChannelIds: ["ch-ext-2"],
    liveRuns,
  });
  assert.equal(collapsedExt.isBusy, true);
  assert.equal(collapsedExt.badgeKind, "chat");
  assert.equal(collapsedExt.badgeLabel, "输出中");
  assert.equal(collapsedExt.avatarScene, "responding");

  // Expanded external channel leaves parent partner row clean (child row renders the badge)
  const expandedExt = resolvePartnerRowLiveStatus({
    agentId: "ag-2",
    directChannelId: "ch-direct-2",
    collapsedExternalChannelIds: [],
    liveRuns,
  });
  assert.equal(expandedExt.isBusy, true);
  assert.equal(expandedExt.badgeKind, null);

  // Background task only shows task badge
  const taskOnly = resolvePartnerRowLiveStatus({
    agentId: "ag-3",
    directChannelId: "ch-direct-3",
    liveRuns,
  });
  assert.equal(taskOnly.isBusy, true);
  assert.equal(taskOnly.badgeKind, "task");
  assert.equal(taskOnly.badgeLabel, "任务中");

  // Pending approvals take top visual priority over live chat badge
  const approvalPriority = resolvePartnerRowLiveStatus({
    agentId: "ag-1",
    directChannelId: "ch-direct-1",
    liveRuns,
    pendingApprovalCount: 2,
  });
  assert.equal(approvalPriority.badgeKind, "approval");
  assert.equal(approvalPriority.badgeLabel, "2 待批");
  assert.equal(approvalPriority.avatarScene, "waiting");
});

test("summarizePartnersNavActivity and formatLiveChatPhaseLabel produce clean labels", () => {
  assert.equal(formatLiveChatPhaseLabel("thinking"), "思考中");
  assert.equal(formatLiveChatPhaseLabel("tool"), "调用中");
  assert.equal(formatLiveChatPhaseLabel("answer"), "输出中");
  assert.equal(formatLiveChatPhaseLabel(undefined), "回复中");

  const running = summarizePartnersNavActivity({
    liveRuns: [
      { id: "r1", channelId: "ch-1", agentId: "ag-1", phase: "answer", kind: "chat", startedAt: 1 },
      { id: "r2", channelId: "ch-task", agentId: "ag-2", phase: "tool", kind: "task", backgroundTaskId: "t1", startedAt: 2 },
    ],
    pendingChatApprovalCount: 0,
  });
  assert.equal(running.status, "running");
  assert.equal(running.activeChatCount, 1);
  assert.equal(running.tooltipSuffix, "1 个对话输出中");

  const pending = summarizePartnersNavActivity({
    liveRuns: [
      { id: "r1", channelId: "ch-1", agentId: "ag-1", phase: "answer", kind: "chat", startedAt: 1 },
    ],
    pendingChatApprovalCount: 1,
  });
  assert.equal(pending.status, "pending");
  assert.match(pending.tooltipSuffix, /1 项待审批/);
});
