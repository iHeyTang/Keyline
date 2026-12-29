import assert from "node:assert/strict";
import test from "node:test";
import {
  formatLiveChatPhaseLabel,
  reconcileEffectiveActiveAsyncCommands,
  reconcileEffectiveActiveAsyncSubagents,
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

test("partner sidebar status and nav activity surface active wake-on-complete async commands", () => {
  const directAsync = {
    jobId: "acmd_direct_1",
    label: "监听部署状态",
    command: "node watch.mjs",
    cwd: "/tmp",
    agentId: "ag-1",
    channelId: "ch-direct-1",
    startedAt: 100,
    timeoutSec: 600,
    logPath: "/tmp/acmd_direct_1.log",
    outputBytes: 0,
    wakeOnComplete: true,
  };
  const matterAsync = {
    jobId: "acmd_matter_1",
    label: "BU1 → BU5 顺序发布",
    command: "node release.mjs",
    cwd: "/tmp",
    agentId: "ag-2",
    channelId: "channel:general",
    rootTaskId: "matter-1",
    startedAt: 200,
    timeoutSec: 1800,
    logPath: "/tmp/acmd_matter_1.log",
    outputBytes: 64,
    wakeOnComplete: true,
  };

  // Snapshot reconciliation replaces current channel commands immediately (including dropping to [])
  const merged = reconcileEffectiveActiveAsyncCommands({
    bundleCommands: [directAsync, matterAsync],
    snapshotChannelId: "ch-direct-1",
    snapshotCommands: [],
  });
  assert.deepEqual(merged.map((c) => c.jobId), ["acmd_matter_1"]);

  // Direct-chat async command keeps partner busy with async badge
  const directRow = resolvePartnerRowLiveStatus({
    agentId: "ag-1",
    directChannelId: "ch-direct-1",
    liveRuns: [],
    activeAsyncCommands: [directAsync],
  });
  assert.equal(directRow.isBusy, true);
  assert.equal(directRow.avatarScene, "tooling");
  assert.equal(directRow.badgeKind, "async");
  assert.equal(directRow.badgeLabel, "后台执行中");

  // Matter-bound async command also keeps partner busy when no active model turn is running
  const matterRow = resolvePartnerRowLiveStatus({
    agentId: "ag-2",
    directChannelId: "ch-direct-2",
    liveRuns: [],
    activeAsyncCommands: [matterAsync],
    fallbackActiveCount: 1,
  });
  assert.equal(matterRow.isBusy, true);
  assert.equal(matterRow.badgeKind, "async");
  assert.equal(matterRow.badgeLabel, "后台执行中");

  // Pending approvals still take priority over async badge
  const approvalOverAsync = resolvePartnerRowLiveStatus({
    agentId: "ag-1",
    directChannelId: "ch-direct-1",
    liveRuns: [],
    activeAsyncCommands: [directAsync],
    pendingApprovalCount: 1,
  });
  assert.equal(approvalOverAsync.badgeKind, "approval");

  // Partners nav highlights running when a direct-chat async command is active
  const nav = summarizePartnersNavActivity({
    liveRuns: [],
    activeAsyncCommands: [directAsync, matterAsync],
    pendingChatApprovalCount: 0,
  });
  assert.equal(nav.status, "running");
  assert.equal(nav.activeAsyncCount, 1);
  assert.equal(nav.tooltipSuffix, "1 项后台执行中");
});

test("task side-chat runs and async commands do not pollute Partner nav activity or partner direct-chat badges", () => {
  const sideChatRun = {
    id: "run-side-1",
    channelId: "sidechat:abc123def456",
    agentId: "ag-1",
    phase: "tool",
    kind: "chat",
    startedAt: 1000,
  };
  const sideChatAsync = {
    jobId: "acmd_side_1",
    label: "Inspect dev schema",
    command: "git show dev:src/db/schema.ts",
    cwd: "/tmp",
    status: "running",
    runId: "run-side-1",
    channelId: "sidechat:abc123def456",
    agentId: "ag-1",
    startedAt: 1000,
    timeoutSec: 180,
    wakeOnComplete: true,
    outputBytes: 128,
  };

  const nav = summarizePartnersNavActivity({
    liveRuns: [sideChatRun],
    activeAsyncCommands: [sideChatAsync],
    pendingChatApprovalCount: 0,
  });
  assert.equal(nav.status, "idle");
  assert.equal(nav.activeChatCount, 0);
  assert.equal(nav.activeAsyncCount, 0);

  const row = resolvePartnerRowLiveStatus({
    agentId: "ag-1",
    directChannelId: "ch-direct-1",
    liveRuns: [sideChatRun],
    activeAsyncCommands: [sideChatAsync],
  });
  assert.notEqual(row.badgeKind, "chat");
  assert.equal(row.chatRun, undefined);
});

test("reconcileEffectiveActiveAsyncSubagents merges snapshot and bundle subagents and surfaces direct-chat activity", () => {
  const directSub = {
    jobId: "sub_direct_1",
    engine: "codex",
    providerId: "rt:codex",
    providerName: "Codex",
    title: "审阅接口",
    readOnly: true,
    status: "running",
    agentId: "ag-1",
    channelId: "ch-direct-1",
    runId: "run-1",
    startedAt: 2000,
    timeoutSec: 300,
    stepCount: 3,
    wakeOnComplete: true,
  };
  const matterSub = {
    ...directSub,
    jobId: "sub_matter_1",
    channelId: "ch-matter-1",
    rootTaskId: "matter-1",
    startedAt: 1000,
  };
  const merged = reconcileEffectiveActiveAsyncSubagents({
    bundleSubagents: [matterSub, { ...directSub, jobId: "sub_stale_in_ch" }],
    snapshotChannelId: "ch-direct-1",
    snapshotSubagents: [directSub],
  });
  assert.deepEqual(merged.map((s) => s.jobId), ["sub_matter_1", "sub_direct_1"]);

  const nav = summarizePartnersNavActivity({
    liveRuns: [],
    activeAsyncCommands: [],
    activeAsyncSubagents: merged,
    pendingChatApprovalCount: 0,
  });
  assert.equal(nav.status, "running");
  assert.equal(nav.activeAsyncCount, 1);
  assert.equal(nav.tooltipSuffix, "1 项后台执行中");

  const directRow = resolvePartnerRowLiveStatus({
    agentId: "ag-1",
    directChannelId: "ch-direct-1",
    liveRuns: [],
    activeAsyncCommands: [],
    activeAsyncSubagents: [directSub],
  });
  assert.equal(directRow.isBusy, true);
  assert.equal(directRow.badgeKind, "async");
  assert.equal(directRow.asyncCommandCount, 1);
});
