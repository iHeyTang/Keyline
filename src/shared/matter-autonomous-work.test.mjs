import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildMatterThreadModel } from "./matter-thread-order.ts";
import { classifyMatterTimelineItem } from "./matter-thread-presentation.ts";
import {
  buildAutonomousWorkHeadline,
  buildMatterAutonomousWorkModel,
  formatAutonomousDurationLabel,
  formatAutonomousRoundPreview,
  formatAutonomousRoundTime,
  getAutonomousRecentRounds,
} from "./matter-autonomous-work.ts";
import { matterThreadRows } from "../panels/matter-thread-rows.ts";
import { buildAsyncSubagentDockSummary } from "./async-subagent-presentation.ts";

function makeMatter(overrides = {}) {
  const baseTask = {
    id: "root-1",
    title: "排查后台锁屏录音丢识别",
    text: "帮我排查后台锁屏录音丢识别的问题并修复",
    status: "completed",
    taskKind: "matter",
    ownerAgentId: "agent-dev",
    assigneeAgentId: "agent-dev",
    createdAt: 1_000,
    updatedAt: 5_000,
    finishedAt: 5_000,
    result: {
      text: "正在排查后台锁屏录音丢识别的根因，已在后台启动只读诊断任务。",
      artifacts: [],
    },
    ...(overrides.task ?? {}),
  };
  return {
    task: baseTask,
    ownerAgentId: "agent-dev",
    matterPhase: "completed",
    disposition: "in_progress",
    ...overrides,
    task: baseTask,
  };
}

function buildModel({
  matter,
  timeline = [],
  runsByTask = {},
  executionPlansByChain,
  activeAsyncCommands = [],
  activeAsyncSubagents = [],
  activeWakeupWatches = [],
  nowMs = 60_000,
}) {
  const threadModel = buildMatterThreadModel({
    matter,
    timeline,
    runsByTask,
    includeRoot: true,
  });
  const ctx = {
    rootTaskId: matter.task.id,
    matterTitle: matter.task.title,
    timeline,
  };
  const presentations = new Map();
  for (const entry of threadModel.entries) {
    if (entry.kind === "timeline") {
      presentations.set(entry.item.id, classifyMatterTimelineItem(entry.item, ctx));
    }
  }
  const autoModel = buildMatterAutonomousWorkModel({
    matter,
    entries: threadModel.entries,
    presentations,
    runsByTask,
    executionPlansByChain,
    activeAsyncCommands,
    activeAsyncSubagents,
    activeWakeupWatches,
    nowMs,
  });
  return { threadModel, presentations, autoModel };
}

test("collapses consecutive async_command_completed rounds into one delivered autonomous work group", () => {
  const matter = makeMatter();
  const timeline = [
    {
      id: "mail-cmd-1",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "命令完成续跑",
      body: "【Keyline 异步后台命令完成通知】\n- 任务标签：Inspect iPhone container",
      at: 6_000,
      metadata: {
        triggerKind: "async_command_completed",
        triggerLabel: "后台命令已完成（Inspect iPhone container，退出码 0，耗时 46s），已自动续跑",
        followupTaskId: "f-2",
        asyncSourceTaskId: "root-1",
        asyncCommandStatus: "completed",
      },
    },
    {
      id: "followup:f-2",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-2",
      fromAgentId: "agent-dev",
      title: "命令完成续跑",
      body: "正在拉取 e32068d0.pcm 并对照音频会话实现。",
      at: 12_000,
      metadata: { status: "completed", displayAt: 12_000 },
    },
    {
      id: "mail-cmd-2",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "命令完成续跑",
      body: "【Keyline 异步后台命令完成通知】\n- 任务标签：Pull e32068d0.pcm",
      at: 14_000,
      metadata: {
        triggerKind: "async_command_completed",
        triggerLabel: "后台命令已完成（Pull e32068d0.pcm，退出码 0，耗时 4.6s），已自动续跑",
        followupTaskId: "f-3",
        asyncSourceTaskId: "f-2",
        asyncCommandStatus: "completed",
      },
    },
    {
      id: "followup:f-3",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-3",
      fromAgentId: "agent-dev",
      title: "命令完成续跑",
      body: "已完成排查并修复：根因是锁屏后 AVAudioSession 被系统中断未恢复。",
      at: 20_000,
      metadata: { status: "completed", displayAt: 20_000 },
    },
  ];
  const runsByTask = {
    "root-1": { runId: "r-1", taskId: "root-1", status: "completed", startedAt: 1_000, updatedAt: 5_000, finishedAt: 5_000, durationMs: 260_000, tools: [], cliLogCount: 0, usage: { inputTokens: 600_000, outputTokens: 74_600 } },
    "f-2": { runId: "r-2", taskId: "f-2", status: "completed", startedAt: 6_000, updatedAt: 12_000, finishedAt: 12_000, durationMs: 305_000, tools: [], cliLogCount: 0, usage: { inputTokens: 600_000, outputTokens: 66_600 } },
    "f-3": { runId: "r-3", taskId: "f-3", status: "completed", startedAt: 14_000, updatedAt: 20_000, finishedAt: 20_000, durationMs: 215_000, tools: [], cliLogCount: 0, usage: { inputTokens: 700_000, outputTokens: 11_600 } },
  };

  const { autoModel } = buildModel({ matter, timeline, runsByTask });
  assert.equal(autoModel.groups.length, 1);

  const group = autoModel.groups[0];
  assert.equal(group.id, "autowork:f-3");
  assert.equal(group.tailTaskId, "f-3");
  assert.equal(group.anchorEntryId, "followup:f-3");
  assert.equal(group.phase, "delivered");
  assert.equal(group.rounds.length, 3);
  assert.equal(group.resumeCount, 2);
  assert.equal(group.totalDurationMs, 780_000);
  assert.equal(group.totalTokens, 2_052_800);

  // Per-round placement maps every round entry ID while foldedTriggerEntryIds hides only wake trigger notices
  assert.equal(autoModel.roundByEntryId.get("root-report")?.role, "head");
  assert.equal(autoModel.roundByEntryId.get("followup:f-2")?.role, "middle");
  assert.equal(autoModel.roundByEntryId.get("followup:f-3")?.role, "tail");
  assert.equal(autoModel.foldedTriggerEntryIds.has("mail-cmd-1"), true);
  assert.equal(autoModel.foldedTriggerEntryIds.has("mail-cmd-2"), true);
  assert.equal(autoModel.foldedTriggerEntryIds.has("root-report"), false);
  assert.equal(autoModel.foldedEntryIds.has("root-report"), true);
  assert.equal(autoModel.foldedEntryIds.has("followup:f-2"), true);
  assert.equal(autoModel.foldedEntryIds.has("followup:f-3"), false);

  // Causal outcome trigger linking (now surfaces real command label + duration)
  assert.equal(group.rounds[0].outcomeTrigger?.shortLabel, "Inspect iPhone container · 46s");
  assert.equal(group.rounds[1].wokenBy?.shortLabel, "Inspect iPhone container · 46s");
  assert.equal(group.rounds[1].outcomeTrigger?.shortLabel, "Pull e32068d0.pcm · 4.6s");
  assert.equal(group.rounds[2].wokenBy?.shortLabel, "Pull e32068d0.pcm · 4.6s");

  const headline = buildAutonomousWorkHeadline(group);
  assert.equal(headline.tone, "delivered");
  assert.equal(headline.primary, "推进过程");
  assert.doesNotMatch(headline.primary, /轮/);
  assert.match(headline.secondary ?? "", /13 分钟/);
  assert.match(headline.secondary ?? "", /2\.1M tok/);
});

test("exposes waiting phase with latest 1-2 recent rounds when active async command is running", () => {
  const matter = makeMatter();
  const timeline = [
    {
      id: "mail-cmd-1",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "命令完成续跑",
      body: "【Keyline 异步后台命令完成通知】",
      at: 6_000,
      metadata: { triggerKind: "async_command_completed", triggerLabel: "后台命令已完成（Step 1，退出码 0，耗时 46s），已自动续跑", followupTaskId: "f-2" },
    },
    {
      id: "followup:f-2",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-2",
      fromAgentId: "agent-dev",
      title: "命令完成续跑",
      body: "第 2 轮：拉取 PCM",
      at: 10_000,
      metadata: { status: "completed", displayAt: 10_000 },
    },
    {
      id: "mail-cmd-2",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "命令完成续跑",
      body: "【Keyline 异步后台命令完成通知】",
      at: 12_000,
      metadata: { triggerKind: "async_command_completed", triggerLabel: "后台命令已完成（Step 2，退出码 0，耗时 5s），已自动续跑", followupTaskId: "f-3" },
    },
    {
      id: "followup:f-3",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-3",
      fromAgentId: "agent-dev",
      title: "命令完成续跑",
      body: "第 3 轮：核对 VolcASRClient 并执行诊断脚本",
      at: 16_000,
      metadata: { status: "completed", displayAt: 16_000 },
    },
    {
      id: "mail-cmd-3",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "命令完成续跑",
      body: "【Keyline 异步后台命令完成通知】",
      at: 18_000,
      metadata: { triggerKind: "async_command_completed", triggerLabel: "后台命令已完成（Step 3，退出码 0，耗时 12s），已自动续跑", followupTaskId: "f-4" },
    },
    {
      id: "followup:f-4",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-4",
      fromAgentId: "agent-dev",
      title: "命令完成续跑",
      body: "第 4 轮：已启动 Phase 1 诊断脚本，后台采集实机证据。",
      at: 22_000,
      metadata: { status: "completed", displayAt: 22_000 },
    },
  ];

  const activeAsyncCommands = [
    {
      jobId: "acmd_c53729c654",
      label: "Phase 1 diag: PCM stats",
      command: "python3 diag.py",
      cwd: "/tmp",
      agentId: "agent-dev",
      channelId: "channel:general",
      taskId: "f-4",
      rootTaskId: "root-1",
      startedAt: 21_500,
      timeoutSec: 600,
      logPath: "/tmp/diag.log",
      outputBytes: 120,
      wakeOnComplete: true,
    },
  ];

  const { autoModel } = buildModel({ matter, timeline, activeAsyncCommands });
  assert.equal(autoModel.groups.length, 1);
  const group = autoModel.groups[0];
  assert.equal(group.phase, "waiting");
  assert.equal(group.rounds.length, 4);

  const recent = getAutonomousRecentRounds(group, 2);
  assert.equal(recent.hiddenEarlierCount, 2);
  assert.deepEqual(recent.visibleRounds.map((r) => r.roundNumber), [3, 4]);

  const headline = buildAutonomousWorkHeadline(group);
  assert.equal(headline.tone, "waiting");
  assert.equal(headline.primary, "自主推进中");
  assert.doesNotMatch(headline.primary, /轮/);
  assert.match(headline.secondary ?? "", /Phase 1 diag/);
});

test("formatAutonomousRoundTime uses clock start/end times and formatAutonomousDurationLabel formats hours cleanly", () => {
  const base = new Date(2026, 11, 24, 15, 12, 0).getTime();
  const endSameDay = new Date(2026, 11, 24, 15, 17, 0).getTime();
  const nowSameDay = new Date(2026, 11, 24, 15, 20, 0).getTime();

  assert.equal(
    formatAutonomousRoundTime({ startedAt: base, at: endSameDay, status: "completed" }, { nowMs: nowSameDay }),
    "15:12 – 15:17",
  );
  assert.equal(
    formatAutonomousRoundTime({ startedAt: base, at: base + 15_000, status: "completed" }, { nowMs: nowSameDay }),
    "15:12",
  );
  assert.equal(
    formatAutonomousRoundTime({ startedAt: endSameDay, at: nowSameDay, status: "running" }, { nowMs: nowSameDay }),
    "15:17",
  );
  assert.equal(formatAutonomousDurationLabel(3_709_000), "1 小时 1 分");
});

test("merges wakeup watches, dependency/schedule auto-resumes, and signal flows, while breaking at user messages or collaborator turns", () => {
  const matter = makeMatter();
  const timeline = [
    {
      id: "mail-sched-1",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "定时续跑",
      body: "已到约定时间（备注：检查构建），请继续推进本任务。",
      at: 6_000,
      metadata: { triggerKind: "auto_resume_schedule", triggerLabel: "提醒到期（检查构建），已自动续跑", followupTaskId: "f-2" },
    },
    {
      id: "followup:f-2",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-2",
      fromAgentId: "agent-dev",
      title: "定时续跑",
      body: "已挂载异步监听等待 CI。",
      at: 8_000,
      metadata: { status: "completed", displayAt: 8_000 },
    },
    {
      id: "mail-watch-1",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "监听命中",
      body: "【Keyline 长周期异步唤醒通知】CI 已通过",
      at: 10_000,
      metadata: { triggerKind: "async_wakeup_triggered", triggerLabel: "CI 监听命中，已自动续跑", followupTaskId: "f-3" },
    },
    {
      id: "followup:f-3",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-3",
      fromAgentId: "agent-dev",
      title: "异步唤醒续跑",
      body: "第一阶段交付完成。",
      at: 12_000,
      metadata: { status: "completed", displayAt: 12_000 },
    },
    // Real user message MUST break the chain
    {
      id: "mail-user-1",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "补充指示",
      body: "再帮我顺便跑一下真机回归",
      at: 20_000,
      metadata: { followupTaskId: "f-4" },
    },
    {
      id: "followup:f-4",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-4",
      fromAgentId: "agent-dev",
      title: "跟进响应",
      body: "正在启动真机回归脚本。",
      at: 22_000,
      metadata: { status: "completed", displayAt: 22_000 },
    },
    {
      id: "mail-dep-1",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "前置任务完成",
      body: "前置等待的任务「真机编译」已完成",
      at: 25_000,
      metadata: { triggerKind: "auto_resume_dependency", triggerLabel: "前置任务「真机编译」已完成，已自动续跑", followupTaskId: "f-5" },
    },
    {
      id: "followup:f-5",
      kind: "followup",
      subKind: "followup_running",
      taskId: "f-5",
      fromAgentId: "agent-dev",
      title: "自动续跑",
      body: "",
      at: 28_000,
      metadata: { status: "running", displayAt: 28_000 },
    },
  ];

  const { autoModel } = buildModel({ matter, timeline });
  assert.equal(autoModel.groups.length, 2);

  // Chain 1: root -> f-2 (schedule) -> f-3 (watch) [delivered]
  assert.equal(autoModel.groups[0].id, "autowork:f-3");
  assert.equal(autoModel.groups[0].phase, "delivered");
  assert.equal(autoModel.groups[0].rounds.length, 3);
  assert.equal(autoModel.groups[0].anchorEntryId, "followup:f-3");

  // User message is NEVER folded
  assert.equal(autoModel.foldedEntryIds.has("mail-user-1"), false);

  // Chain 2: f-4 -> f-5 (dependency) [running]
  assert.equal(autoModel.groups[1].id, "autowork:f-5");
  assert.equal(autoModel.groups[1].phase, "running");
  assert.equal(autoModel.groups[1].rounds.length, 2);
  assert.equal(autoModel.groups[1].anchorEntryId, "followup:f-5");
});

test("leaves single-round turns in standard presentation even while waiting on a background command", () => {
  const matter = makeMatter();
  const normal = buildModel({ matter, timeline: [] });
  assert.equal(normal.autoModel.groups.length, 0);

  const singleWaiting = buildModel({
    matter,
    timeline: [],
    activeAsyncCommands: [
      {
        jobId: "acmd_1",
        label: "Inspect iPhone container",
        command: "ls",
        cwd: "/tmp",
        agentId: "agent-dev",
        channelId: "channel:general",
        taskId: "root-1",
        rootTaskId: "root-1",
        startedAt: 4_500,
        timeoutSec: 300,
        logPath: "/tmp/1.log",
        outputBytes: 0,
        wakeOnComplete: true,
      },
    ],
  });
  assert.equal(singleWaiting.autoModel.groups.length, 0);
});

test("does not absorb orphan trigger notices followed by a user message without a followup", () => {
  const matter = makeMatter();
  const timeline = [
    {
      id: "mail-orphan-cmd",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "命令完成",
      body: "【Keyline 异步后台命令完成通知】",
      at: 6_000,
      metadata: { triggerKind: "async_command_completed", triggerLabel: "后台命令已完成：Build" },
    },
    {
      id: "mail-user",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "补充",
      body: "先暂停一下",
      at: 7_000,
    },
  ];
  const { autoModel } = buildModel({ matter, timeline });
  assert.equal(autoModel.groups.length, 0);
  assert.equal(autoModel.foldedEntryIds.has("mail-orphan-cmd"), false);
});

test("formatAutonomousRoundPreview strips markdown and a2ui blocks into concise readable text", () => {
  const preview = formatAutonomousRoundPreview(
    "### 当前进展\n\n已启动 **Phase 1** 诊断脚本（`acmd_123`），采集以下证据：\n- 扫描 `meetings.json`\n- 比对 [配置](https://example.com)\n\n```a2ui\n{\"type\":\"card\"}\n```",
  );
  assert.doesNotMatch(preview, /###|\*\*|`|```|a2ui/);
  assert.match(preview, /当前进展/);
  assert.match(preview, /Phase 1/);
  assert.match(preview, /meetings\.json/);
});

test("handles incomplete tail round, mid-chain continuity notices, collaborator breaks, and streaming final detection", () => {
  const matter = makeMatter();
  const timeline = [
    {
      id: "mail-restart-mid",
      kind: "mail",
      subKind: "status",
      taskId: "root-1",
      title: "已更新至新版本，已自动续跑",
      body: "已更新至新版本，已自动续跑",
      at: 5_500,
      metadata: { systemNotice: "planned_restart_resumed" },
    },
    {
      id: "mail-cmd-1",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "命令完成续跑",
      body: "【Keyline 异步后台命令完成通知】",
      at: 6_000,
      metadata: { triggerKind: "async_command_completed", triggerLabel: "后台命令已完成（Step 1，退出码 0，耗时 12s），已自动续跑", followupTaskId: "f-2" },
    },
    {
      id: "followup:f-2",
      kind: "followup",
      subKind: "followup_failed",
      taskId: "f-2",
      fromAgentId: "agent-dev",
      title: "命令完成续跑",
      body: "",
      at: 8_000,
      metadata: { status: "failed", error: "连接真机超时", displayAt: 8_000 },
    },
    // Different agent turn must stay separate
    {
      id: "subtask:qa-1",
      kind: "subtask_event",
      subKind: "review_completed",
      taskId: "qa-1",
      fromAgentId: "agent-qa",
      title: "独立审校",
      body: "审校意见",
      at: 10_000,
      metadata: { status: "completed", taskKind: "review" },
    },
  ];
  const { autoModel } = buildModel({ matter, timeline });
  assert.equal(autoModel.groups.length, 1);
  const group = autoModel.groups[0];
  assert.equal(group.phase, "incomplete");
  assert.equal(group.rounds.length, 2);
  assert.equal(group.rounds[1].continuityNotices.length, 1);
  assert.equal(autoModel.foldedEntryIds.has("mail-restart-mid"), true);
  assert.equal(autoModel.foldedEntryIds.has("subtask:qa-1"), false);

  // Tail streaming final detection: running with body text and no async tool call vs with async tool call
  const streamingMatter = makeMatter();
  const streamTimeline = [
    {
      id: "mail-cmd-a",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "命令完成",
      body: "【Keyline 异步后台命令完成通知】",
      at: 6_000,
      metadata: { triggerKind: "async_command_completed", triggerLabel: "后台命令已完成（Step 1，退出码 0，耗时 5s），已自动续跑", followupTaskId: "f-stream" },
    },
    {
      id: "followup:f-stream",
      kind: "followup",
      subKind: "followup_running",
      taskId: "f-stream",
      fromAgentId: "agent-dev",
      title: "命令完成续跑",
      body: "最终修复已完成，改动如下：",
      at: 9_000,
      metadata: { status: "running", displayAt: 9_000 },
    },
  ];
  const finalStreaming = buildModel({
    matter: streamingMatter,
    timeline: streamTimeline,
    runsByTask: {
      "f-stream": { runId: "rs-1", taskId: "f-stream", status: "running", startedAt: 6_500, updatedAt: 9_000, durationMs: 2_500, tools: [], cliLogCount: 0 },
    },
  });
  assert.equal(finalStreaming.autoModel.groups[0].tailStreamingFinal, true);

  const interimAsyncStreaming = buildModel({
    matter: streamingMatter,
    timeline: streamTimeline,
    runsByTask: {
      "f-stream": {
        runId: "rs-1",
        taskId: "f-stream",
        status: "running",
        startedAt: 6_500,
        updatedAt: 9_000,
        durationMs: 2_500,
        tools: [{ id: "t1", name: "mcp__keyline__async_command_start", status: "completed", startedAt: 7_000, finishedAt: 7_500 }],
        cliLogCount: 0,
      },
    },
  });
  assert.equal(interimAsyncStreaming.autoModel.groups[0].tailStreamingFinal, false);
});

test("absorbs leading autonomous trigger on a partial tail page when followed by a multi-round chain", () => {
  const matter = makeMatter({ task: { text: "", result: { text: "", artifacts: [] } } });
  const timeline = [
    {
      id: "mail-cmd-4",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "命令完成续跑",
      body: "【Keyline 异步后台命令完成通知】",
      at: 20_000,
      metadata: {
        triggerKind: "async_command_completed",
        triggerLabel: "后台命令已完成（Step 4，退出码 0，耗时 10s），已自动续跑",
        followupTaskId: "f-5",
      },
    },
    {
      id: "followup:f-5",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-5",
      fromAgentId: "agent-dev",
      title: "续跑",
      body: "正在执行 Step 5",
      at: 22_000,
      metadata: { status: "completed", displayAt: 22_000 },
    },
    {
      id: "mail-cmd-5",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "命令完成续跑",
      body: "【Keyline 异步后台命令完成通知】",
      at: 24_000,
      metadata: {
        triggerKind: "async_command_completed",
        triggerLabel: "后台命令已完成（Step 5，退出码 0，耗时 8s），已自动续跑",
        followupTaskId: "f-6",
      },
    },
    {
      id: "followup:f-6",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-6",
      fromAgentId: "agent-dev",
      title: "续跑",
      body: "最终交付",
      at: 26_000,
      metadata: { status: "completed", displayAt: 26_000 },
    },
  ];
  const threadModel = buildMatterThreadModel({ matter, timeline, includeRoot: false });
  const ctx = { rootTaskId: matter.task.id, matterTitle: matter.task.title, timeline };
  const presentations = new Map();
  for (const entry of threadModel.entries) {
    if (entry.kind === "timeline") presentations.set(entry.item.id, classifyMatterTimelineItem(entry.item, ctx));
  }
  const autoModel = buildMatterAutonomousWorkModel({
    matter,
    entries: threadModel.entries,
    presentations,
    runsByTask: {},
  });
  assert.equal(autoModel.groups.length, 1);
  assert.equal(autoModel.foldedTriggerEntryIds.has("mail-cmd-4"), true, "leading trigger must not dangle at rows[0] on partial tail page");
  assert.equal(autoModel.foldedTriggerEntryIds.has("mail-cmd-5"), true);
  assert.equal(autoModel.groups[0].rounds[0].wokenBy?.entryId, "mail-cmd-4");
});

test("keeps silent_continuity_advance and superseded followups inside one continuous autonomous timeline", () => {
  const matter = makeMatter();
  const timeline = [
    {
      id: "mail-cmd-1",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "后台命令完成",
      body: "【Keyline 异步后台命令完成通知】",
      at: 2_500,
      metadata: {
        triggerKind: "async_command_completed",
        triggerLabel: "后台命令已完成（Final v4 build，退出码 0，耗时 12s），已自动续跑",
        followupTaskId: "f-mid",
        asyncSourceTaskId: "root-1",
      },
    },
    {
      id: "followup:f-mid",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-mid",
      fromAgentId: "agent-dev",
      title: "续跑",
      body: "终轮构建完成，正在复核页面截图。",
      at: 3_500,
      metadata: { status: "completed", displayAt: 3_500 },
    },
    {
      id: "mail-cont-1",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "自动衔接",
      body: "【自动衔接下一步：修正黑猫视觉还原】继续修正粒子化问题",
      at: 3_600,
      metadata: {
        triggerKind: "silent_continuity_advance",
        silentContinuity: true,
        supersededTaskId: "f-mid",
        nextStepLabel: "修正黑猫视觉还原",
        triggerLabel: "正在修正黑猫视觉还原",
        followupTaskId: "f-next",
      },
    },
    {
      id: "followup:f-next",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-next",
      fromAgentId: "agent-dev",
      title: "自动衔接",
      body: "已核对原图与截图，定位到两类根因并修复完毕。",
      at: 5_000,
      metadata: { status: "completed", displayAt: 5_000 },
    },
  ];

  const { autoModel, presentations } = buildModel({
    matter,
    timeline,
    runsByTask: {
      "root-1": { runId: "r-root", status: "completed", startedAt: 1_000, updatedAt: 2_000, finishedAt: 2_000, durationMs: 30_000, tools: [] },
      "f-mid": { runId: "r-mid", status: "completed", startedAt: 2_600, updatedAt: 3_500, finishedAt: 3_500, durationMs: 25_000, tools: [] },
      "f-next": { runId: "r-next", status: "completed", startedAt: 3_700, updatedAt: 5_000, finishedAt: 5_000, durationMs: 40_000, tools: [] },
    },
  });

  // `classifyMatterTimelineItem` still classifies `f-mid` as system_notice and `mail-cont-1` as hidden,
  // yet `buildMatterAutonomousWorkModel` keeps all three rounds inside ONE continuous chain!
  assert.equal(presentations.get("followup:f-mid")?.kind, "system_notice");
  assert.equal(presentations.get("mail-cont-1")?.kind, "hidden");

  assert.equal(autoModel.groups.length, 1, "must not split into two separate autonomous chains");
  const group = autoModel.groups[0];
  assert.deepEqual(group.taskIds, ["root-1", "f-mid", "f-next"]);
  assert.equal(group.rounds.length, 3);
  assert.equal(autoModel.foldedTriggerEntryIds.has("mail-cmd-1"), true, "async command trigger must not leak outside timeline");
  assert.equal(autoModel.foldedTriggerEntryIds.has("mail-cont-1"), true);
  assert.equal(group.rounds[0].outcomeTrigger?.kind, "async_command_completed");
  assert.equal(group.rounds[1].outcomeTrigger?.kind, "silent_continuity_advance");
  assert.equal(group.rounds[1].outcomeTrigger?.shortLabel, "自动衔接 · 修正黑猫视觉还原");
  assert.equal(autoModel.roundByEntryId.get("followup:f-mid")?.role, "middle");
  assert.equal(autoModel.roundByEntryId.get("followup:f-next")?.role, "tail");
});

test("surfaces command/watch labels, command previews, and unified ExecutionPlan progress on autonomous work groups", () => {
  const matter = makeMatter({
    executionPlan: {
      revision: 3,
      chainStartTaskId: "root-1",
      updatedByTaskId: "f-2",
      taskIds: ["root-1", "f-2"],
      updatedAt: 8_000,
      steps: [
        { id: "s1", title: "核查 SC 三仓基线", status: "completed", startedAt: 1_000, finishedAt: 4_000, taskId: "root-1" },
        { id: "s2", title: "上传归档至 TestFlight", status: "in_progress", startedAt: 4_500, taskId: "f-2" },
        { id: "s3", title: "汇总构建链接与结论", status: "pending" },
      ],
    },
  });

  const timeline = [
    {
      id: "mail-cmd-1",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "后台命令执行失败",
      body: "【Keyline 异步后台命令完成通知】\n- 任务标签：上传 TestFlight 归档（jobId: acmd_70）\n- 执行结果：执行失败（exitCode=70），总耗时 47s\n- 执行命令：`xcrun altool --upload-app -f Build10.ipa`",
      at: 4_500,
      metadata: {
        triggerKind: "async_command_completed",
        triggerLabel: "后台命令执行失败（上传 TestFlight 归档，退出码 70，耗时 47s），已自动唤醒排查",
        asyncCommandLabel: "上传 TestFlight 归档",
        asyncCommandCommand: "xcrun altool --upload-app -f Build10.ipa",
        asyncCommandStatus: "failed",
        asyncCommandExitCode: 70,
        followupTaskId: "f-2",
        asyncSourceTaskId: "root-1",
      },
    },
    {
      id: "followup:f-2",
      kind: "followup",
      subKind: "followup_running",
      taskId: "f-2",
      fromAgentId: "agent-dev",
      title: "命令异常唤醒",
      body: "",
      at: 6_000,
      metadata: { status: "running", displayAt: 6_000 },
    },
  ];

  const { autoModel } = buildModel({
    matter,
    timeline,
    runsByTask: {
      "root-1": { runId: "r-1", status: "completed", startedAt: 1_000, updatedAt: 4_000, finishedAt: 4_000, durationMs: 30_000, tools: [] },
      "f-2": { runId: "r-2", status: "running", startedAt: 5_000, updatedAt: 8_000, durationMs: 12_000, tools: [] },
    },
  });

  assert.equal(autoModel.groups.length, 1);
  const group = autoModel.groups[0];
  assert.equal(group.rounds[0].outcomeTrigger?.shortLabel, "上传 TestFlight 归档 · 退出码 70");
  assert.equal(group.rounds[0].outcomeTrigger?.commandPreview, "xcrun altool --upload-app -f Build10.ipa");
  assert.equal(group.executionPlan?.steps.length, 3);

  const runningHeadline = buildAutonomousWorkHeadline(group);
  assert.equal(runningHeadline.primary, "自主推进中");
  assert.match(runningHeadline.secondary ?? "", /第 2\/3 步/);
  assert.match(runningHeadline.secondary ?? "", /上传归档至 TestFlight/);

  // Historical fallback: recovers ExecutionPlan from round.runSummary.traceDigest.latestPlan when matter.executionPlan belongs to another chain
  const histMatter = makeMatter();
  const histModel = buildModel({
    matter: histMatter,
    timeline: [
      {
        id: "mail-watch-1",
        kind: "mail",
        subKind: "boss_instruction",
        taskId: "root-1",
        title: "异步监听命中",
        body: "【Keyline 长周期异步唤醒通知】",
        at: 5_000,
        metadata: {
          triggerKind: "async_wakeup_triggered",
          triggerLabel: "异步监听命中（App Store 构建处理），已自动唤醒续跑",
          wakeupWatchLabel: "App Store 构建处理",
          wakeupWatchConfigSummary: "http_poll · 每 60s",
          followupTaskId: "f-2",
        },
      },
      {
        id: "followup:f-2",
        kind: "followup",
        subKind: "followup_completed",
        taskId: "f-2",
        fromAgentId: "agent-dev",
        title: "异步唤醒续跑",
        body: "构建已就绪。",
        at: 9_000,
        metadata: { status: "completed", displayAt: 9_000 },
      },
    ],
    runsByTask: {
      "root-1": { runId: "r-1", status: "completed", startedAt: 1_000, updatedAt: 4_000, finishedAt: 4_000, durationMs: 20_000, tools: [] },
      "f-2": {
        runId: "r-2",
        status: "completed",
        startedAt: 5_500,
        updatedAt: 9_000,
        finishedAt: 9_000,
        durationMs: 15_000,
        tools: [],
        traceDigest: {
          commandCount: 2,
          fileChangeCount: 0,
          fileReadCount: 1,
          webSearchCount: 0,
          otherToolCount: 0,
          highlights: ["核查构建状态"],
          latestPlan: [
            { text: "上传归档", status: "completed" },
            { text: "等待构建处理", status: "completed" },
          ],
        },
      },
    },
  }).autoModel;

  assert.equal(histModel.groups[0].rounds[0].outcomeTrigger?.shortLabel, "监听命中 · App Store 构建处理");
  assert.equal(histModel.groups[0].rounds[0].outcomeTrigger?.commandPreview, "http_poll · 每 60s");
  assert.equal(histModel.groups[0].executionPlan?.steps.length, 2);
  const doneHeadline = buildAutonomousWorkHeadline(histModel.groups[0]);
  assert.match(doneHeadline.secondary ?? "", /完成 2\/2 步/);
});

test("isolates executionPlansByChain across separate user turn chains and never bleeds completed plans into a new running chain", () => {
  const chain1Plan = {
    revision: 2,
    title: "第一轮计划",
    chainStartTaskId: "root-1",
    updatedByTaskId: "f-1-auto",
    taskIds: ["root-1", "f-1-auto"],
    updatedAt: 9_000,
    steps: [
      { id: "c1-s1", title: "改提示词并推 MR", status: "completed", startedAt: 1_000, finishedAt: 4_000, taskId: "root-1" },
      { id: "c1-s2", title: "核验评审结论", status: "completed", startedAt: 5_000, finishedAt: 9_000, taskId: "f-1-auto" },
    ],
  };
  const matter = makeMatter({
    executionPlan: chain1Plan,
  });
  const timeline = [
    {
      id: "mail-c1-wake",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "异步监听命中",
      body: "评审完成",
      at: 5_000,
      metadata: {
        triggerKind: "async_wakeup_triggered",
        followupTaskId: "f-1-auto",
        asyncSourceTaskId: "root-1",
      },
    },
    {
      id: "followup:f-1-auto",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-1-auto",
      fromAgentId: "agent-dev",
      title: "第一轮收尾",
      body: "第一轮已交付。",
      at: 9_000,
      metadata: { status: "completed", displayAt: 9_000 },
    },
    {
      id: "mail-user-2",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "用户补充",
      body: "再帮我查下另一个问题",
      at: 20_000,
      metadata: { followupTaskId: "f-2-user" },
    },
    {
      id: "followup:f-2-user",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-2-user",
      fromAgentId: "agent-dev",
      title: "第二轮首轮",
      body: "开始检查。",
      at: 22_000,
      metadata: { status: "completed", displayAt: 22_000 },
    },
    {
      id: "mail-c2-wake",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "异步监听命中",
      body: "后台日志就绪",
      at: 25_000,
      metadata: {
        triggerKind: "async_wakeup_triggered",
        followupTaskId: "f-2-auto",
        asyncSourceTaskId: "f-2-user",
      },
    },
    {
      id: "followup:f-2-auto",
      kind: "followup",
      subKind: "followup_running",
      taskId: "f-2-auto",
      fromAgentId: "agent-dev",
      title: "第二轮续跑",
      body: "",
      at: 26_000,
      metadata: { status: "running", displayAt: 26_000 },
    },
  ];
  const runsByTask = {
    "root-1": { runId: "r-1", status: "completed", startedAt: 1_000, updatedAt: 4_000, finishedAt: 4_000, durationMs: 3_000, tools: [] },
    "f-1-auto": { runId: "r-2", status: "completed", startedAt: 5_000, updatedAt: 9_000, finishedAt: 9_000, durationMs: 4_000, tools: [] },
    "f-2-user": { runId: "r-3", status: "completed", startedAt: 20_500, updatedAt: 22_000, finishedAt: 22_000, durationMs: 1_500, tools: [] },
    "f-2-auto": { runId: "r-4", status: "running", startedAt: 25_500, updatedAt: 30_000, durationMs: 4_500, tools: [] },
  };

  // Chain 2 is actively running without its own plan: must NOT inherit Chain 1's completed plan
  const { autoModel: isolatedModel } = buildModel({
    matter,
    timeline,
    runsByTask,
    executionPlansByChain: { "root-1": chain1Plan },
  });
  assert.equal(isolatedModel.groups.length, 2);
  assert.equal(isolatedModel.groups[0].executionPlan?.title, "第一轮计划");
  assert.equal(isolatedModel.groups[1].phase, "running");
  assert.equal(isolatedModel.groups[1].executionPlan, undefined, "new running chain must not inherit earlier chain's completed plan");

  // Once Chain 2 creates its own plan, both chains retain and display their own independent plans
  const chain2Plan = {
    revision: 1,
    title: "第二轮排查计划",
    chainStartTaskId: "f-2-user",
    updatedByTaskId: "f-2-auto",
    taskIds: ["f-2-user", "f-2-auto"],
    updatedAt: 29_000,
    steps: [
      { id: "c2-s1", title: "拉取错误日志", status: "in_progress", startedAt: 26_000, taskId: "f-2-auto" },
    ],
  };
  const { autoModel: dualModel } = buildModel({
    matter: makeMatter({ executionPlan: chain2Plan }),
    timeline,
    runsByTask,
    executionPlansByChain: {
      "root-1": chain1Plan,
      "f-2-user": chain2Plan,
    },
  });
  assert.equal(dualModel.groups[0].executionPlan?.title, "第一轮计划");
  assert.equal(dualModel.groups[1].executionPlan?.title, "第二轮排查计划");
});

test("unifies same-partner cross-engine review handoff (without autoReturn) into one vertical timeline", () => {
  const matter = makeMatter();
  const timeline = [
    {
      id: "mail-user-1",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "补充指示",
      body: "修完 P1/P2 后让 Codex 复审一下",
      at: 10_000,
      metadata: { followupTaskId: "f-fix", displayAt: 10_000 },
    },
    {
      id: "followup:f-fix",
      kind: "followup",
      subKind: "followup_completed",
      taskId: "f-fix",
      fromAgentId: "agent-dev",
      title: "修复完成",
      body: "已完成三轮复审遗留项整改，现已交由 Codex CLI（gpt-6.3-astra）进行第四轮只读复审。",
      at: 20_000,
      metadata: { status: "completed", displayAt: 20_000 },
    },
    {
      id: "mail-review-relay",
      kind: "mail",
      subKind: "review_request",
      taskId: "rev-4",
      fromAgentId: "agent-dev",
      toAgentId: "agent-dev",
      title: "Re-Review (Round 4)",
      body: "请核查三轮复审整改是否全部关闭",
      at: 20_001,
      metadata: {
        matterRelay: true,
        relayIntent: "review",
        contextMode: "clean",
        freshContext: true,
        relayFromProviderId: "rt:agy",
        relayToProviderId: "rt:codex",
        relayToModel: "gpt-6.3-astra",
        sourceTaskId: "f-fix",
        wokenTaskId: "rev-4",
        reviewTaskId: "rev-4",
        independentReview: true,
        systemReviewDispatch: true,
      },
    },
    {
      id: "review-turn:rev-4",
      kind: "subtask_event",
      subKind: "review_running",
      taskId: "rev-4",
      fromAgentId: "agent-dev",
      title: "Re-Review (Round 4)",
      body: "",
      at: 20_002,
      metadata: {
        taskKind: "review",
        status: "running",
        displayAt: 20_002,
        relayIntent: "review",
        contextMode: "clean",
        relayFromProviderId: "rt:agy",
        relayToProviderId: "rt:codex",
        relayToModel: "gpt-6.3-astra",
        independentReview: true,
      },
    },
  ];

  const { autoModel } = buildModel({
    matter,
    timeline,
    runsByTask: {
      "f-fix": { runId: "r-fix", status: "completed", startedAt: 10_500, updatedAt: 20_000, finishedAt: 20_000, durationMs: 90_000, tools: [] },
      "rev-4": {
        runId: "r-rev4",
        status: "running",
        runtimeProviderId: "rt:codex",
        runtimeModel: "gpt-6.3-astra",
        sessionMode: "clean",
        startedAt: 20_100,
        updatedAt: 25_000,
        durationMs: 4_900,
        tools: [{ id: "t1", name: "shell", status: "running", startedAt: 21_000 }],
      },
    },
  });

  assert.equal(autoModel.groups.length, 1);
  const group = autoModel.groups[0];
  assert.equal(group.id, "autowork:rev-4");
  assert.equal(group.phase, "running");
  assert.equal(group.hasEngineSwitch, true);
  assert.deepEqual(group.taskIds, ["f-fix", "rev-4"]);
  assert.equal(autoModel.foldedTriggerEntryIds.has("mail-review-relay"), true);
  assert.equal(group.rounds[0].runtimeProviderId, "rt:agy", "earlier round provider backfilled from relayFromProviderId");
  assert.equal(group.rounds[0].outcomeTrigger, undefined, "relay trigger stays on woken step rather than duplicating on prior step");
  assert.equal(group.rounds[1].runtimeProviderId, "rt:codex");
  assert.equal(group.rounds[1].runtimeModel, "gpt-6.3-astra");
  assert.equal(group.rounds[1].relay?.contextMode, "clean");
  assert.equal(group.rounds[1].wokenBy?.kind, "engine_handoff");
  assert.equal(group.rounds[1].wokenBy?.shortLabel, "检查成果");
  assert.doesNotMatch(group.rounds[1].wokenBy?.shortLabel ?? "", /独立复核|干净上下文|引擎接力/);

  const headline = buildAutonomousWorkHeadline(group);
  assert.equal(headline.primary, "自主推进中");
  assert.match(headline.secondary ?? "", /检查成果/);
  assert.doesNotMatch(headline.secondary ?? "", /独立复核|干净上下文|引擎接力/);

  // Verify matterThreadRows renders an unbroken 2-step vertical rail and omits the folded relay mail row
  const threadModel = buildMatterThreadModel({ matter, timeline, rootRunSummary: undefined, runsByTask: {} });
  const presMap = new Map();
  const presCtx = { rootTaskId: matter.task.id, matterTitle: matter.task.title, timeline };
  for (const e of threadModel.entries) {
    if (e.kind === "timeline") presMap.set(e.item.id, classifyMatterTimelineItem(e.item, presCtx));
  }
  const items = threadModel.entries.map((entry, entryIndex) => ({ kind: "entry", entry, entryIndex }));
  const rows = matterThreadRows(items, presMap, matter.task.id, true, autoModel);
  const autoRows = rows.filter((r) => r.autonomousStep);
  assert.equal(autoRows.length, 2);
  assert.equal(autoRows[0].autonomousStep.role, "head");
  assert.equal(autoRows[0].autonomousStep.hasNext, true);
  assert.equal(autoRows[1].autonomousStep.role, "tail");
  assert.equal(autoRows[1].autonomousStep.hasNext, false);
  assert.equal(autoRows[1].spaceBefore, undefined, "same-chain steps must stay vertically connected without extra gap");
  assert.equal(rows.some((r) => r.key === "mail-review-relay"), false, "absorbed relay mail must not leak as standalone row");
});

test("unifies 3-step cross-engine auto-return relay (Lead -> Codex -> Return to Lead) even when split notices are hidden", () => {
  const matter = makeMatter();
  const timeline = [
    {
      id: "mail-handoff-out",
      kind: "mail",
      subKind: "handoff",
      taskId: "root-1",
      fromAgentId: "agent-dev",
      toAgentId: "agent-dev",
      title: "请核查并发锁",
      body: "请重点检查 cache.ts 并发竞态",
      at: 3_000,
      metadata: {
        matterRelay: true,
        relayIntent: "review",
        contextMode: "clean",
        freshContext: true,
        relayFromProviderId: "rt:agy",
        relayToProviderId: "rt:codex",
        relayToModel: "gpt-5.4",
        returnToProviderId: "rt:agy",
        wokenTaskId: "sub-codex",
      },
    },
    {
      id: "review-turn:sub-codex",
      kind: "subtask_event",
      subKind: "review_completed",
      taskId: "sub-codex",
      fromAgentId: "agent-dev",
      title: "请核查并发锁",
      body: "发现第 42 行竞态问题。",
      at: 6_000,
      metadata: {
        taskKind: "review",
        status: "completed",
        contextMode: "clean",
        relayIntent: "review",
        relayFromProviderId: "rt:agy",
        relayToProviderId: "rt:codex",
        relayToModel: "gpt-5.4",
        returnToProviderId: "rt:agy",
      },
    },
    {
      id: "mail-handoff-return",
      kind: "mail",
      subKind: "handoff",
      taskId: "sub-codex",
      fromAgentId: "agent-dev",
      toAgentId: "agent-dev",
      title: "回传结果",
      body: "Codex 已完成复核，自动交回主引擎收口",
      at: 6_001,
      metadata: {
        matterRelay: true,
        relayIntent: "report_back",
        autoReturn: true,
        contextMode: "continue",
        relayFromProviderId: "rt:codex",
        relayToProviderId: "rt:agy",
        wokenTaskId: "sub-return",
      },
    },
    {
      id: "subtask-done:sub-return",
      kind: "subtask_event",
      subKind: "completed",
      taskId: "sub-return",
      fromAgentId: "agent-dev",
      title: "回传结果",
      body: "已修复第 42 行竞态并通过全部单测。",
      at: 9_000,
      metadata: {
        taskKind: "subtask",
        status: "completed",
        relayIntent: "report_back",
        autoReturn: true,
        relayFromProviderId: "rt:codex",
        relayToProviderId: "rt:agy",
      },
    },
  ];

  const { autoModel, presentations } = buildModel({
    matter,
    timeline,
    runsByTask: {
      "root-1": { runId: "r-root", status: "completed", runtimeProviderId: "rt:agy", startedAt: 1_000, updatedAt: 2_900, finishedAt: 2_900, durationMs: 1_900, tools: [] },
      "sub-codex": { runId: "r-codex", status: "completed", runtimeProviderId: "rt:codex", runtimeModel: "gpt-5.4", sessionMode: "clean", startedAt: 3_100, updatedAt: 6_000, finishedAt: 6_000, durationMs: 2_900, tools: [] },
      "sub-return": { runId: "r-return", status: "completed", runtimeProviderId: "rt:agy", sessionMode: "resumed", startedAt: 6_100, updatedAt: 9_000, finishedAt: 9_000, durationMs: 2_900, tools: [] },
    },
  });

  // Both split notices are hidden by classifyMatterTimelineItem, yet buildMatterAutonomousWorkModel
  // still chains all 3 turns into one continuous vertical timeline.
  assert.equal(presentations.get("mail-handoff-out")?.kind, "hidden");
  assert.equal(presentations.get("mail-handoff-return")?.kind, "hidden");
  assert.equal(autoModel.groups.length, 1);
  const group = autoModel.groups[0];
  assert.equal(group.phase, "delivered");
  assert.equal(group.hasEngineSwitch, true);
  assert.deepEqual(group.taskIds, ["root-1", "sub-codex", "sub-return"]);
  assert.equal(group.rounds[1].wokenBy?.kind, "engine_handoff");
  assert.equal(group.rounds[2].wokenBy?.kind, "engine_return");
  assert.equal(group.rounds[2].wokenBy?.shortLabel, "继续推进");
  assert.doesNotMatch(group.rounds[2].wokenBy?.shortLabel ?? "", /交回续跑/);
  assert.equal(autoModel.roundByEntryId.get("root-report")?.role, "head");
  assert.equal(autoModel.roundByEntryId.get("review-turn:sub-codex")?.role, "middle");
  assert.equal(autoModel.roundByEntryId.get("subtask-done:sub-return")?.role, "tail");
  const doneHeadline = buildAutonomousWorkHeadline(group);
  assert.doesNotMatch(doneHeadline.secondary ?? "", /\d+\s*步/);
  assert.match(doneHeadline.secondary ?? "", /耗时/);
});

test("keeps multi-partner review handoff (different agents) outside the lead autonomous timeline", () => {
  const matter = makeMatter();
  const timeline = [
    {
      id: "mail-peer-review",
      kind: "mail",
      subKind: "review_request",
      taskId: "qa-rev-1",
      fromAgentId: "agent-dev",
      toAgentId: "agent-qa",
      title: "邀请独立审校",
      body: "请帮我审校实现",
      at: 3_000,
      metadata: { matterRelay: true, relayIntent: "review", wokenTaskId: "qa-rev-1" },
    },
    {
      id: "review-turn:qa-rev-1",
      kind: "subtask_event",
      subKind: "review_completed",
      taskId: "qa-rev-1",
      fromAgentId: "agent-qa",
      title: "独立审校",
      body: "审校通过",
      at: 6_000,
      metadata: { taskKind: "review", status: "completed" },
    },
  ];
  const { autoModel } = buildModel({ matter, timeline });
  assert.equal(autoModel.groups.length, 0);
  assert.equal(autoModel.foldedTriggerEntryIds.has("mail-peer-review"), false);
});

test("autonomous step engine pill and trigger tag avoid descender clipping and keep uniform pill height", () => {
  const css = readFileSync(new URL("../panels/styles/desk-chat-and-matters.css", import.meta.url), "utf8");
  const getBlock = (selectorRe) => css.match(selectorRe)?.[0] ?? "";

  const enginePillBlock = getBlock(/\.pp-autowork-engine-pill\s*\{[^}]+\}/);
  assert.ok(enginePillBlock, "expected .pp-autowork-engine-pill rule");
  const engineLineHeightMatch = enginePillBlock.match(/line-height:\s*([0-9.]+)\s*;/);
  assert.ok(engineLineHeightMatch, "expected unitless line-height on .pp-autowork-engine-pill");
  const engineLineHeight = Number(engineLineHeightMatch[1]);
  assert.ok(
    engineLineHeight >= 1.35,
    `expected .pp-autowork-engine-pill unitless line-height >= 1.35 to avoid clipping descenders (got ${engineLineHeight})`,
  );
  assert.match(enginePillBlock, /max-width:\s*min\(240px,\s*100%\)/);

  const engineSvgBlock = getBlock(/\.pp-autowork-engine-pill > svg\s*\{[^}]+\}/);
  assert.match(engineSvgBlock, /flex:\s*none;/);

  const engineSpanBlock = getBlock(/\.pp-autowork-engine-pill > span\s*\{[^}]+\}/);
  assert.match(engineSpanBlock, /min-width:\s*0;/);
  assert.match(engineSpanBlock, /overflow:\s*hidden;/);
  assert.match(engineSpanBlock, /text-overflow:\s*ellipsis;/);
  assert.match(engineSpanBlock, /white-space:\s*nowrap;/);

  const stepTagBlock = getBlock(/\.pp-autowork-step-tag\s*\{[^}]+\}/);
  assert.ok(stepTagBlock, "expected .pp-autowork-step-tag rule");
  assert.match(stepTagBlock, /display:\s*inline-block;/);
  assert.match(stepTagBlock, /max-width:\s*min\(300px,\s*100%\)/);

  const stepTagBtnBlock = getBlock(/\.pp-autowork-step-tag-btn\s*\{[^}]+\}/);
  assert.ok(stepTagBtnBlock, "expected .pp-autowork-step-tag-btn rule");
  assert.match(stepTagBtnBlock, /display:\s*inline-flex;/);
  assert.match(stepTagBtnBlock, /height:\s*19px;/);

  const stepTagBtnSpanBlock = getBlock(/\.pp-autowork-step-tag-btn > span\s*\{[^}]+\}/);
  assert.match(stepTagBtnSpanBlock, /min-width:\s*0;/);
  assert.match(stepTagBtnSpanBlock, /overflow:\s*hidden;/);
  assert.match(stepTagBtnSpanBlock, /text-overflow:\s*ellipsis;/);
  assert.match(stepTagBtnSpanBlock, /white-space:\s*nowrap;/);
});

test("chains async_subagent_completed into an independent subagent timeline node without marking main model switch", () => {
  const matter = makeMatter();
  const subPayload = JSON.stringify({
    __keylineSubagent: 1,
    executionPath: "external_adapter",
    providerId: "rt:codex",
    providerName: "Codex",
    providerPreset: "codex",
    model: "gpt-6.2-sol",
    title: "深度复核主模型固定与无框细轨",
    readOnly: true,
    status: "completed",
    startedAt: 2_500,
    finishedAt: 197_500,
    durationMs: 195_000,
    steps: [
      { id: "st1", kind: "tool", name: "shell", label: "git show 986ab44f", status: "completed", startedAt: 2_600, finishedAt: 4_000 },
    ],
    output: "总体结论：通过，无 P0/P1 阻塞项。",
    jobId: "sub_abc123",
    asyncMode: "detached",
  });
  const timeline = [
    {
      id: "mail-subagent-done",
      kind: "mail",
      subKind: "boss_instruction",
      taskId: "root-1",
      title: "Codex 子代理已完成（深度复核主模型固定与无框细轨，36 步 · 3m 15s）",
      body: "【Keyline 跨引擎异步子代理完成通知】\n总体结论：通过",
      at: 197_600,
      metadata: {
        triggerKind: "async_subagent_completed",
        triggerLabel: "Codex 子代理已完成（深度复核主模型固定与无框细轨，36 步 · 3m 15s）",
        asyncSubagentJobId: "sub_abc123",
        asyncSubagentProviderId: "rt:codex",
        asyncSubagentProviderName: "Codex",
        asyncSubagentProviderPreset: "codex",
        asyncSubagentModel: "gpt-6.2-sol",
        asyncSubagentTitle: "深度复核主模型固定与无框细轨",
        asyncSubagentStatus: "completed",
        asyncSubagentStartedAt: 2_500,
        asyncSubagentFinishedAt: 197_500,
        asyncSubagentDurationMs: 195_000,
        asyncSubagentStepCount: 36,
        asyncSubagentDetached: true,
        asyncSubagentReadOnly: true,
        asyncSubagentPayload: subPayload,
        followupTaskId: "fu-after-sub",
        asyncSourceTaskId: "root-1",
      },
    },
    {
      id: "followup:fu-after-sub",
      kind: "followup",
      subKind: "completed",
      taskId: "fu-after-sub",
      fromAgentId: "agent-dev",
      title: "子代理完成续跑",
      body: "已吸收 Codex 复核结论并完成收口交付。",
      at: 205_000,
      metadata: { status: "completed" },
    },
  ];

  const { autoModel } = buildModel({
    matter,
    timeline,
    runsByTask: {
      "root-1": { runId: "r-root", status: "completed", runtimeProviderId: "rt:agy", runtimeModel: "gemini-neon", startedAt: 1_000, updatedAt: 122_000, finishedAt: 122_000, durationMs: 121_000, tools: [] },
      "fu-after-sub": { runId: "r-fu", status: "completed", runtimeProviderId: "rt:agy", runtimeModel: "gemini-neon", startedAt: 198_000, updatedAt: 205_000, finishedAt: 205_000, durationMs: 7_000, tools: [] },
    },
  });

  assert.equal(autoModel.groups.length, 1);
  const group = autoModel.groups[0];
  assert.equal(group.phase, "delivered");
  assert.equal(group.hasEngineSwitch, false, "cross-engine subagent wakeup must NOT look like a main model switch");
  assert.equal(group.rounds.length, 2);
  assert.equal(autoModel.foldedTriggerEntryIds.has("mail-subagent-done"), true);

  const trigger = group.rounds[0].outcomeTrigger;
  assert.ok(trigger);
  assert.equal(trigger.kind, "async_subagent_completed");
  assert.ok(trigger.subagent);
  assert.equal(trigger.subagent.providerName, "Codex");
  assert.equal(trigger.subagent.detached, true);
  assert.equal(trigger.subagent.stepCount, 36);
  assert.equal(trigger.subagent.payload?.steps.length, 1);
  assert.match(trigger.subagent.payload?.output ?? "", /无 P0\/P1 阻塞项/);
});

test("promotes a single completed round waiting on an active async subagent into a live waiting timeline group", () => {
  const matter = makeMatter();
  const { autoModel, threadModel, presentations } = buildModel({
    matter,
    timeline: [],
    runsByTask: {
      "root-1": { runId: "r-root", status: "completed", runtimeProviderId: "rt:agy", startedAt: 1_000, updatedAt: 121_000, finishedAt: 121_000, durationMs: 120_000, tools: [] },
    },
    activeAsyncSubagents: [
      {
        jobId: "sub_live_1",
        engine: "codex",
        providerId: "rt:codex",
        providerName: "Codex",
        providerPreset: "codex",
        title: "复核认证边界",
        readOnly: true,
        status: "running",
        agentId: "agent-dev",
        channelId: "ch-1",
        runId: "r-root",
        taskId: "root-1",
        rootTaskId: "root-1",
        startedAt: 10_000,
        timeoutSec: 600,
        stepCount: 14,
        activeLabel: "读取 subagent-runner.ts",
        detachedFromSync: true,
        wakeOnComplete: true,
      },
    ],
  });

  assert.equal(autoModel.groups.length, 1);
  const group = autoModel.groups[0];
  assert.equal(group.phase, "waiting");
  assert.equal(group.activeSubagents.length, 1);
  assert.equal(group.hasEngineSwitch, false);
  const placement = autoModel.roundByEntryId.get(group.rounds[0].entry.id);
  assert.equal(placement?.role, "single");

  const items = threadModel.entries.map((entry) => ({ kind: "entry", entry }));
  const expandedRows = matterThreadRows(items, presentations, matter.task.id, false, autoModel, new Set());
  const collapsedRows = matterThreadRows(items, presentations, matter.task.id, false, autoModel, new Set([group.tailTaskId]));
  assert.equal(expandedRows.filter((r) => r.autonomousStep).length, 1);
  assert.equal(expandedRows[0].autonomousStep?.role, "single");
  assert.equal(collapsedRows.filter((r) => r.autonomousStep).length, 1, "collapsing a single-round waiting group must never drop the row");
  assert.equal(collapsedRows[0].autonomousStep?.role, "single");
  assert.equal(collapsedRows[0].autonomousStep?.collapsed, true);

  const headline = buildAutonomousWorkHeadline(group);
  assert.match(headline.secondary ?? "", /等待 Codex 子代理：复核认证边界/);

  // Guard MatterXrayView so collapsing a single-round waiting chain never drops the row.
  const xraySrc = readFileSync(new URL("../panels/MatterXrayView.tsx", import.meta.url), "utf8");
  assert.match(xraySrc, /if \(isCollapsed && role !== "tail" && role !== "single"\) return null;/);
  assert.match(xraySrc, /<ActiveAsyncSubagentDock\b/);
});

test("buildAsyncSubagentDockSummary formats single and multi-subagent outer dock headlines cleanly", () => {
  const one = buildAsyncSubagentDockSummary([
    {
      jobId: "sub_1",
      engine: "codex",
      providerId: "rt:codex",
      providerName: "Codex",
      title: "审核鉴权改动",
      readOnly: true,
      status: "running",
      agentId: "a1",
      channelId: "ch-1",
      runId: "r1",
      startedAt: 2_000,
      timeoutSec: 300,
      stepCount: 6,
      wakeOnComplete: true,
    },
  ]);
  assert.match(one.headline, /Codex 子代理运行中 · 审核鉴权改动/);
  assert.equal(one.wakeBadge, "完成后自动续跑");
  assert.equal(one.totalSteps, 6);
  assert.equal(one.oldestStartedAt, 2_000);

  const two = buildAsyncSubagentDockSummary([
    {
      jobId: "sub_1",
      engine: "codex",
      providerId: "rt:codex",
      providerName: "Codex",
      title: "任务一",
      readOnly: true,
      status: "running",
      agentId: "a1",
      channelId: "ch-1",
      runId: "r1",
      startedAt: 5_000,
      timeoutSec: 300,
      stepCount: 3,
      wakeOnComplete: true,
    },
    {
      jobId: "sub_2",
      engine: "claude-code",
      providerId: "rt:claude",
      providerName: "Claude Code",
      title: "任务二",
      readOnly: true,
      status: "running",
      agentId: "a1",
      channelId: "ch-1",
      runId: "r1",
      startedAt: 1_500,
      timeoutSec: 300,
      stepCount: 4,
      wakeOnComplete: true,
    },
  ]);
  assert.match(two.headline, /跨引擎子代理运行中（2 项）· Codex \/ Claude Code/);
  assert.equal(two.totalSteps, 7);
  assert.equal(two.oldestStartedAt, 1_500);
});

test("async dock drawer enforces bounded vertical scrolling so multiple expanded subagents never collapse message panes", () => {
  const workbenchCss = readFileSync(new URL("../panels/styles/desk-workbench-and-rail.css", import.meta.url), "utf8");
  const sideChatCss = readFileSync(new URL("../panels/styles/task-side-chat.css", import.meta.url), "utf8");
  const sideChatTsx = readFileSync(new URL("../panels/TaskSideChatExtension.tsx", import.meta.url), "utf8");

  const drawerMatch = workbenchCss.match(/\.pp-async-cmd-drawer\s*\{([^}]*)\}/);
  assert.ok(drawerMatch, ".pp-async-cmd-drawer rule must exist");
  assert.match(drawerMatch[1], /box-sizing:\s*border-box\b/);
  assert.match(drawerMatch[1], /max-height:\s*min\(360px,\s*38vh\)/);
  assert.match(drawerMatch[1], /overflow-y:\s*auto\b/);
  assert.match(drawerMatch[1], /overscroll-behavior:\s*contain\b/);

  const itemMatch = workbenchCss.match(/\.pp-async-cmd-item\s*\{([^}]*)\}/);
  assert.ok(itemMatch, ".pp-async-cmd-item rule must exist");
  assert.match(itemMatch[1], /flex:\s*none\b/);

  const barMatch = workbenchCss.match(/\.pp-async-cmd-bar\s*\{([^}]*)\}/);
  assert.ok(barMatch, ".pp-async-cmd-bar rule must exist");
  assert.match(barMatch[1], /flex:\s*none\b/);

  const sideChatStackMatch = sideChatCss.match(/\.pp-sidechat-pane\s+\.pp-sidechat-async-docks-stack\s*\{([^}]*)\}/);
  assert.ok(sideChatStackMatch, "side chat must cap combined height of simultaneous async docks");
  assert.match(sideChatStackMatch[1], /max-height:\s*min\(400px,\s*44vh\)/);
  assert.match(sideChatStackMatch[1], /overflow-y:\s*auto\b/);
  assert.match(sideChatTsx, /className="pp-sidechat-async-docks-stack"/);

  const sideChatDrawerMatch = sideChatCss.match(/\.pp-sidechat-pane\s+\.pp-async-cmd-drawer\s*\{([^}]*)\}/);
  assert.ok(sideChatDrawerMatch, "side chat must apply a tighter vertical cap to .pp-async-cmd-drawer");
  assert.match(sideChatDrawerMatch[1], /max-height:\s*min\(320px,\s*34vh\)/);
});
