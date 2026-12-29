import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  classifyMatterTimelineItem,
  collectFoldedRunApprovals,
  groupMatterDocsByThreadEntry,
  hasSubsequentConversationAfter,
  isDelegatedCrossEngineTurn,
  isQuietInTurnSystemTimelineItem,
  isSyntheticBossInstructionItem,
  resolveRootInterimBody,
} from "./matter-thread-presentation.ts";
import { buildMatterThreadModel } from "./matter-thread-order.ts";
import {
  buildRunExecutionTrace,
  classifyToolExecution,
  formatApprovalDecisionOutcome,
  summarizeExecutionTrace,
} from "../../packages/agent/execution-trace.ts";

const AGENTS = new Map([
  ["agent:secretary", { name: "总管" }],
  ["agent:dev", { name: "Mofli 开发工程师" }],
  ["agent:reviewer", { name: "代码审校官" }],
]);

function makeMatter(overrides = {}) {
  return {
    task: {
      id: "matter-1",
      title: "示例任务",
      text: "实现示例功能",
      status: "completed",
      createdAt: 1_000,
      updatedAt: 5_000,
      finishedAt: 5_000,
      result: { text: "已完成。", artifacts: [] },
      ...(overrides.task ?? {}),
    },
    ownerAgentId: "agent:dev",
    collaboratorIds: [],
    matterPhase: "completed",
    progressDone: 1,
    progressTotal: 1,
    pendingDecisionCount: 0,
    subtaskCount: 0,
    artifactCount: 0,
    ...overrides,
  };
}

function makeApproval(overrides = {}) {
  return {
    id: "ap-1",
    channelId: "channel:general",
    taskId: "matter-1",
    rootTaskId: "matter-1",
    runId: "run-1",
    agentId: "agent:dev",
    actionKind: "destructive_command",
    title: '允许 Codex 执行命令：/bin/zsh -lc "rg -n foo"',
    summary: "Codex 请求在沙箱外或以更高权限执行此命令。",
    status: "approved",
    createdAt: 2_000,
    resolvedAt: 2_200,
    ...overrides,
  };
}

test("classifies system-synthesized boss_instruction items (new metadata and legacy text) as system_notice instead of user bubbles", () => {
  const ctx = { rootTaskId: "matter-1", agentsById: AGENTS };

  // A1: Resume interrupted (new metadata + legacy text)
  const resumeNew = {
    id: "mail:resume-new",
    kind: "mail",
    at: 3_000,
    subKind: "boss_instruction",
    title: "补充指示：示例任务",
    body: "请承接上次中断前的上下文与工作区现状，直接继续完成剩余未完成步骤并输出完整交付。",
    metadata: { triggerKind: "resume_interrupted", actionId: "resume-interrupted", actionLabel: "继续运行" },
  };
  const resumeLegacy = {
    id: "mail:resume-legacy",
    kind: "mail",
    at: 3_100,
    subKind: "boss_instruction",
    title: "补充指示：示例任务",
    body: "请承接上次中断前的上下文与工作区现状，直接继续完成剩余未完成步骤并输出完整交付。",
  };
  for (const item of [resumeNew, resumeLegacy]) {
    assert.equal(isSyntheticBossInstructionItem(item), true);
    const pres = classifyMatterTimelineItem(item, ctx);
    assert.equal(pres.kind, "system_notice");
    assert.equal(pres.label, "已从中断处继续运行");
  }

  // A2: Suggested next action button
  const suggested = {
    id: "mail:suggested",
    kind: "mail",
    at: 3_200,
    subKind: "boss_instruction",
    title: "补充指示：示例任务",
    body: "请邀请「代码审校官」对照原始任务要求对当前交付成果做一次独立复核。",
    metadata: { triggerKind: "suggested_action", actionId: "auto-qa-review", actionLabel: "让 代码审校官 复核" },
  };
  const suggestedPres = classifyMatterTimelineItem(suggested, ctx);
  assert.equal(suggestedPres.kind, "system_notice");
  assert.equal(suggestedPres.label, "已触发「让 代码审校官 复核」");

  // A3: Waiting auto-resume (dependency + schedule, legacy without metadata)
  const depWake = {
    id: "mail:dep-wake",
    kind: "mail",
    at: 3_300,
    subKind: "boss_instruction",
    title: "补充指示：示例任务",
    body: "前置等待的任务「后端接口」已完成，请结合最新结论自动继续推进本任务。\n\n前置任务最新结论：\n- 「后端接口」：已发布",
  };
  const depPres = classifyMatterTimelineItem(depWake, ctx);
  assert.equal(depPres.kind, "system_notice");
  assert.match(depPres.label, /前置任务「后端接口」已完成/);

  const schedWake = {
    id: "mail:sched-wake",
    kind: "mail",
    at: 3_400,
    subKind: "boss_instruction",
    title: "补充指示：示例任务",
    body: "已到约定时间（备注：检查构建结果），请继续推进本任务。",
  };
  const schedPres = classifyMatterTimelineItem(schedWake, ctx);
  assert.equal(schedPres.kind, "system_notice");
  assert.equal(schedPres.label, "提醒到期（检查构建结果），已自动续跑");

  // A3b: Host async command completion wakeup (success + failure)
  const asyncOk = {
    id: "mail:async-ok",
    kind: "mail",
    at: 3_450,
    subKind: "boss_instruction",
    title: "命令完成续跑：示例任务",
    body: "【Keyline 异步后台命令完成通知】\n- 任务标签：生产包构建",
    metadata: {
      triggerKind: "async_command_completed",
      triggerLabel: "后台命令已完成（生产包构建，退出码 0，耗时 12s），已自动续跑",
      asyncCommandStatus: "completed",
    },
  };
  const asyncOkPres = classifyMatterTimelineItem(asyncOk, ctx);
  assert.equal(asyncOkPres.kind, "system_notice");
  assert.equal(asyncOkPres.icon, "clock");
  assert.equal(asyncOkPres.tone, "accent");
  assert.equal(asyncOkPres.label, "后台命令已完成（生产包构建，退出码 0，耗时 12s），已自动续跑");

  const asyncFail = {
    id: "mail:async-fail",
    kind: "mail",
    at: 3_460,
    subKind: "boss_instruction",
    title: "命令异常唤醒：示例任务",
    body: "【Keyline 异步后台命令完成通知】\n- 任务标签：iOS 构建",
    metadata: {
      triggerKind: "async_command_completed",
      triggerLabel: "后台命令执行失败（iOS 构建，退出码 65，耗时 48s），已自动唤醒排查",
      asyncCommandStatus: "failed",
    },
  };
  const asyncFailPres = classifyMatterTimelineItem(asyncFail, ctx);
  assert.equal(asyncFailPres.kind, "system_notice");
  assert.equal(asyncFailPres.icon, "alert");
  assert.equal(asyncFailPres.tone, "warn");
  assert.match(asyncFailPres.label, /退出码 65/);

  const asyncLegacy = {
    id: "mail:async-legacy",
    kind: "mail",
    at: 3_470,
    subKind: "boss_instruction",
    title: "命令完成续跑：示例任务",
    body: "【Keyline 异步后台命令完成通知】\n- 任务标签：历史构建\n- 执行结果：成功完成（exitCode=0）",
  };
  assert.equal(isSyntheticBossInstructionItem(asyncLegacy), true);
  const asyncLegacyPres = classifyMatterTimelineItem(asyncLegacy, ctx);
  assert.equal(asyncLegacyPres.kind, "system_notice");
  assert.equal(asyncLegacyPres.tone, "accent");

  // A5: Plan document approval / changes requested (legacy + new)
  const planLegacy = {
    id: "mail:plan-legacy",
    kind: "mail",
    at: 3_500,
    subKind: "boss_instruction",
    title: "补充指示：示例任务",
    body: "老板已批准文档「导出模块重构计划」(v2)，补充说明：优先保证流式内存可控",
  };
  const planPres = classifyMatterTimelineItem(planLegacy, ctx);
  assert.equal(planPres.kind, "system_notice");
  assert.equal(planPres.label, "已批准计划「导出模块重构计划」(v2)");
  assert.equal(planPres.note, "优先保证流式内存可控");

  // A6: Retry with another runtime provider
  const retryRuntime = {
    id: "mail:retry-rt",
    kind: "mail",
    at: 3_600,
    subKind: "boss_instruction",
    title: "换引擎重做（Claude Code）",
    body: "换用「Claude Code」基于同一上下文重新推进",
    metadata: { followupTaskId: "f2", retryRuntimeProviderId: "claude", retryRuntimeName: "Claude Code" },
  };
  const retryPres = classifyMatterTimelineItem(retryRuntime, ctx);
  assert.equal(retryPres.kind, "system_notice");
  assert.equal(retryPres.label, "已切换至「Claude Code」重新推进");

  // Real user follow-up and live steer stay user_bubble
  const realUser = {
    id: "mail:real-user",
    kind: "mail",
    at: 3_700,
    subKind: "boss_instruction",
    title: "补充指示：示例任务",
    body: "顺便帮我把单元测试也补上",
    metadata: { deliveryMode: "steer" },
  };
  assert.equal(isSyntheticBossInstructionItem(realUser), false);
  assert.equal(classifyMatterTimelineItem(realUser, ctx).kind, "user_bubble");
});

test("folds resolved in-run runtime permissions into RunExecutionTrace with accurate labels and hides pending/folded decisions from chat bubbles", () => {
  const matter = makeMatter();
  const cmdApproval = makeApproval({
    id: "ap-cmd",
    actionKind: "destructive_command",
    status: "approved",
    chosenOptionId: "accept",
    createdAt: 1_500,
    resolvedAt: 1_600,
  });
  const pendingApproval = makeApproval({
    id: "ap-pending",
    status: "pending",
    createdAt: 2_000,
    resolvedAt: undefined,
  });
  const capApproval = makeApproval({
    id: "ap-cap",
    actionKind: "capability_grant",
    title: "开通小工具管理权限",
    status: "approved",
    createdAt: 1_800,
    resolvedAt: 1_900,
  });
  const runsByTask = {
    "matter-1": {
      runId: "run-1",
      taskId: "matter-1",
      agentId: "agent:dev",
      status: "completed",
      startedAt: 1_000,
      updatedAt: 5_000,
      finishedAt: 5_000,
      durationMs: 4_000,
      tools: [
        { id: "t1", name: "command_execution", label: "rg -n foo", status: "completed", startedAt: 1_650, finishedAt: 1_700, order: 1 },
      ],
      cliLogCount: 0,
    },
  };

  const folded = collectFoldedRunApprovals({
    matter,
    decisions: [cmdApproval, pendingApproval, capApproval],
    runsByTask,
    timeline: [],
    hasRenderedRootTurn: true,
  });

  assert.equal(folded.foldedDecisionIds.has("ap-cmd"), true);
  assert.equal(folded.foldedDecisionIds.has("ap-cap"), true);
  assert.equal(folded.foldedDecisionIds.has("ap-pending"), false);
  assert.deepEqual(
    folded.approvalsByRunId.get("run-1")?.map((a) => a.id),
    ["ap-cmd", "ap-cap"],
  );

  // Pending decision and folded decisions are hidden from the standalone thread stream
  const ctx = {
    rootTaskId: "matter-1",
    decisions: [cmdApproval, pendingApproval, capApproval],
    foldedDecisionIds: folded.foldedDecisionIds,
    agentsById: AGENTS,
  };
  assert.equal(
    classifyMatterTimelineItem({
      id: "decision:ap-pending",
      kind: "decision",
      at: 2_000,
      subKind: "pending",
      title: pendingApproval.title,
      body: pendingApproval.summary,
      metadata: { approvalId: "ap-pending", actionKind: "destructive_command" },
    }, ctx).kind,
    "hidden",
  );
  assert.equal(
    classifyMatterTimelineItem({
      id: "decision:ap-cmd",
      kind: "decision",
      at: 1_600,
      subKind: "approved",
      title: cmdApproval.title,
      body: cmdApproval.summary,
      metadata: { approvalId: "ap-cmd", actionKind: "destructive_command" },
    }, ctx).kind,
    "hidden",
  );
  // Duplicate capability_grant refresh mail is hidden when the approval exists
  assert.equal(
    classifyMatterTimelineItem({
      id: "mail:cap-refresh",
      kind: "mail",
      at: 1_910,
      subKind: "status",
      title: "权限已开通：「小工具」",
      body: "主人已一键开通权限",
      metadata: { capabilityGrantRefresh: true },
    }, ctx).kind,
    "hidden",
  );

  // Trace folds approvals chronologically BEFORE the tool it authorized and uses accurate labels (never "审校通过")
  const trace = buildRunExecutionTrace(
    {
      id: "run-1",
      status: "completed",
      createdAt: 1_000,
      updatedAt: 5_000,
      tools: runsByTask["matter-1"].tools,
      artifacts: [],
    },
    undefined,
    "完成",
    { approvals: folded.approvalsByRunId.get("run-1") },
  );
  assert.deepEqual(trace.steps.map((s) => s.id), ["approval-ap-cmd", "tool-t1", "approval-ap-cap"]);
  assert.equal(trace.steps[0]?.kind, "approval");
  assert.equal(trace.steps[0]?.approvalOutcome, "已批准");
  assert.notEqual(trace.steps[0]?.approvalOutcome, "审校通过");
  assert.equal(trace.steps[2]?.approvalOutcome, "已开通权限");

  const summary = summarizeExecutionTrace(
    { status: "completed", createdAt: 1_000, updatedAt: 5_000 },
    trace,
    5_000,
    { includeDuration: false },
  );
  assert.equal(summary, "运行 1 条命令 · 含 2 次授权");

  // When the root turn is NOT rendered, approvals are NOT dropped: they fall back to system_notice
  const fallbackFolded = collectFoldedRunApprovals({
    matter,
    decisions: [cmdApproval],
    runsByTask,
    timeline: [],
    hasRenderedRootTurn: false,
  });
  assert.equal(fallbackFolded.foldedDecisionIds.has("ap-cmd"), false);
  const fallbackPres = classifyMatterTimelineItem({
    id: "decision:ap-cmd",
    kind: "decision",
    at: 1_600,
    subKind: "approved",
    title: cmdApproval.title,
    body: cmdApproval.summary,
    metadata: { approvalId: "ap-cmd", actionKind: "destructive_command" },
  }, {
    rootTaskId: "matter-1",
    decisions: [cmdApproval],
    foldedDecisionIds: fallbackFolded.foldedDecisionIds,
    agentsById: AGENTS,
  });
  assert.equal(fallbackPres.kind, "system_notice");
  assert.equal(fallbackPres.badge?.label, "已批准");
});

test("deduplicates owner_escalation (escalation mail + decision + boss_instruction echo) into a single system_notice", () => {
  const escApproval = makeApproval({
    id: "ap-esc",
    actionKind: "owner_escalation",
    title: "步骤受阻，待你拍板",
    summary: "已尝试 3 次仍失败",
    status: "approved",
    chosenOptionId: "skip",
    decisionNote: "先跳过继续",
    options: [
      { id: "retry", label: "补充要求后重试" },
      { id: "skip", label: "跳过此步骤继续" },
    ],
  });
  const ctx = {
    rootTaskId: "matter-1",
    decisions: [escApproval],
    foldedDecisionIds: new Set(),
    agentsById: AGENTS,
  };

  // 1. Escalation mail -> hidden
  assert.equal(
    classifyMatterTimelineItem({
      id: "mail:esc-1",
      kind: "mail",
      at: 2_000,
      fromAgentId: "agent:dev",
      subKind: "escalation",
      title: "呈报老板拍板：步骤受阻，待你拍板",
      body: "已尝试 3 次仍失败",
      metadata: { approvalId: "ap-esc" },
    }, ctx).kind,
    "hidden",
  );

  // 2. Boss instruction echo -> hidden
  assert.equal(
    classifyMatterTimelineItem({
      id: "mail:boss-echo",
      kind: "mail",
      at: 2_200,
      toAgentId: "agent:dev",
      subKind: "boss_instruction",
      title: "老板已拍板：跳过此步骤继续",
      body: "针对决策卡「步骤受阻，待你拍板」，老板选择了「跳过此步骤继续」(skip)。",
      metadata: { approvalId: "ap-esc", status: "approved", chosenOptionId: "skip" },
    }, ctx).kind,
    "hidden",
  );

  // 3. Decision record -> single compact system_notice with chosen label + boss note
  const decisionPres = classifyMatterTimelineItem({
    id: "decision:ap-esc",
    kind: "decision",
    at: 2_200,
    fromAgentId: "agent:dev",
    subKind: "approved",
    title: escApproval.title,
    body: "已尝试 3 次仍失败\n老板批注：先跳过继续",
    metadata: { approvalId: "ap-esc", actionKind: "owner_escalation", chosenOptionId: "skip" },
  }, ctx);
  assert.equal(decisionPres.kind, "system_notice");
  assert.equal(decisionPres.badge?.label, "已拍板：跳过此步骤继续");
  assert.equal(decisionPres.note, "先跳过继续");
});

test("downgrades internal workflow mails to system_notice, deduplicates reviews, and preserves real peer collaboration messages", () => {
  const decidedReview = {
    id: "review:rev-1",
    kind: "review",
    at: 4_000,
    taskId: "sub-1",
    fromAgentId: "agent:reviewer",
    subKind: "approved",
    title: "第 1 轮质量审校",
    body: "代码逻辑清晰，验证通过。",
  };
  const ctx = {
    rootTaskId: "matter-1",
    timeline: [decidedReview],
    agentsById: AGENTS,
  };

  // B4: Failover status -> system_notice
  const failoverPres = classifyMatterTimelineItem({
    id: "mail:failover",
    kind: "mail",
    at: 1_500,
    fromAgentId: "agent:dev",
    subKind: "status",
    title: "引擎自动接力：已切换至 Claude Code",
    body: "主引擎限流，已自动切换。",
    metadata: { failoverStage: "mid_run", toProviderName: "Claude Code" },
  }, ctx);
  assert.equal(failoverPres.kind, "system_notice");
  assert.equal(failoverPres.label, "引擎已自动切换至「Claude Code」");

  const unknown = classifyMatterTimelineItem({
    id: "mail:unverified",
    kind: "mail",
    at: 2_500,
    subKind: "status",
    title: "后台命令结果待核实",
    metadata: { systemNotice: "async_command_unknown", asyncCommandLabel: "构建", asyncCommandJobId: "acmd_123" },
  }, ctx);
  assert.equal(unknown.kind, "system_notice");
  assert.equal(unknown.tone, "warn");
  assert.match(unknown.label, /待核实.*构建/);
  assert.match(unknown.detail, /避免重复执行.*acmd_123/);

  // B6: Finalizing status -> system_notice
  const finPres = classifyMatterTimelineItem({
    id: "mail:fin",
    kind: "mail",
    at: 4_500,
    toAgentId: "agent:dev",
    subKind: "status",
    title: "进入最终汇总：示例任务",
    body: "全部子步骤已完成。",
  }, ctx);
  assert.equal(finPres.kind, "system_notice");
  assert.equal(finPres.label, "全部子步骤已完成，进入最终汇总");

  // B7: User subtask reassignment -> system_notice; peer handoff -> agent_message
  const reassignPres = classifyMatterTimelineItem({
    id: "mail:reassign",
    kind: "mail",
    at: 2_100,
    toAgentId: "agent:dev",
    subKind: "handoff",
    title: "步骤已改派给 Mofli 开发工程师：修复样式",
    body: "用户已将子步骤改派。",
  }, ctx);
  assert.equal(reassignPres.kind, "system_notice");

  const peerHandoffPres = classifyMatterTimelineItem({
    id: "mail:peer-handoff",
    kind: "mail",
    at: 2_200,
    fromAgentId: "agent:dev",
    toAgentId: "agent:reviewer",
    subKind: "handoff",
    title: "接口已完成，请接手联调",
    body: "已完成 API 调整并通过单测。",
  }, ctx);
  assert.equal(peerHandoffPres.kind, "agent_message");
  assert.equal(peerHandoffPres.badge.label, "任务交接");

  // B8: Failure report & recovery action -> system_notice (and normalize legacy "自救" copy)
  const legacyFailPres = classifyMatterTimelineItem({
    id: "mail:fail",
    kind: "mail",
    at: 2_300,
    fromAgentId: "agent:dev",
    subKind: "failure_report",
    title: "子步骤受阻（第 1/3 次自救）：编译测试",
    body: "tsc 报错",
  }, ctx);
  assert.equal(legacyFailPres.kind, "system_notice");
  assert.equal(legacyFailPres.label, "子步骤执行受阻，正在排查恢复（第 1/3 次）：编译测试");

  const legacyRecPres = classifyMatterTimelineItem({
    id: "mail:rec-legacy",
    kind: "mail",
    at: 2_350,
    fromAgentId: "agent:dev",
    subKind: "recovery_action",
    title: "负责人自救（补充思路重试）：编译测试",
    body: "补充编译参数重试",
  }, ctx);
  assert.equal(legacyRecPres.kind, "system_notice");
  assert.equal(legacyRecPres.label, "已补充思路并重试：编译测试");

  assert.equal(
    classifyMatterTimelineItem({
      id: "mail:rec",
      kind: "mail",
      at: 2_400,
      fromAgentId: "agent:dev",
      subKind: "recovery_action",
      title: "负责人跳过/关闭子步骤：旧步骤",
      body: "已被新方案替代",
    }, ctx).kind,
    "system_notice",
  );

  // B9: Root delegate with fromAgentId === toAgentId -> hidden; secretary -> dev -> concise system_notice
  assert.equal(
    classifyMatterTimelineItem({
      id: "mail:root-self",
      kind: "mail",
      at: 1_000,
      taskId: "matter-1",
      fromAgentId: "agent:dev",
      toAgentId: "agent:dev",
      subKind: "delegate",
      title: "开启任务：示例任务",
      body: "实现示例功能",
    }, ctx).kind,
    "hidden",
  );
  const rootDelegated = classifyMatterTimelineItem({
    id: "mail:root-del",
    kind: "mail",
    at: 1_000,
    taskId: "matter-1",
    fromAgentId: "agent:secretary",
    toAgentId: "agent:dev",
    subKind: "delegate",
    title: "任务指派：示例任务",
    body: "实现示例功能",
  }, ctx);
  assert.equal(rootDelegated.kind, "system_notice");
  assert.equal(rootDelegated.label, "总管 已将此任务指派给 Mofli 开发工程师");

  // B10: Auto system review_request prompt -> system_notice; short peer review_request -> agent_message
  const sysReviewReq = classifyMatterTimelineItem({
    id: "mail:sys-rev-req",
    kind: "mail",
    at: 3_800,
    fromAgentId: "agent:dev",
    toAgentId: "agent:reviewer",
    subKind: "review_request",
    title: "双引擎交叉评审（第 1 轮）：Codex → Claude",
    body: "你正在以独立审校身份执行「双引擎交叉评审」...",
    metadata: { crossEngine: true },
  }, ctx);
  assert.equal(sysReviewReq.kind, "system_notice");

  const peerReviewReq = classifyMatterTimelineItem({
    id: "mail:peer-rev-req",
    kind: "mail",
    at: 3_850,
    fromAgentId: "agent:dev",
    toAgentId: "agent:reviewer",
    subKind: "review_request",
    title: "请帮忙复核 UI 细节",
    body: "重点看深色模式对比度。",
  }, ctx);
  assert.equal(peerReviewReq.kind, "agent_message");

  // B11: Duplicate review_verdict mail hidden when decided review exists; pending review hidden
  assert.equal(
    classifyMatterTimelineItem({
      id: "mail:rev-verdict",
      kind: "mail",
      at: 4_000,
      taskId: "sub-1",
      fromAgentId: "agent:reviewer",
      subKind: "review_verdict",
      title: "审校通过：子任务",
      body: "代码逻辑清晰，验证通过。",
    }, ctx).kind,
    "hidden",
  );
  assert.equal(
    classifyMatterTimelineItem({
      id: "review:rev-pending",
      kind: "review",
      at: 3_900,
      taskId: "sub-2",
      fromAgentId: "agent:reviewer",
      subKind: "pending",
      title: "第 1 轮质量审校",
      body: "等待审校结果",
    }, ctx).kind,
    "hidden",
  );
  const decidedReviewPres = classifyMatterTimelineItem(decidedReview, ctx);
  assert.equal(decidedReviewPres.kind, "agent_message");
  assert.equal(decidedReviewPres.badge.label, "审校通过");

  // B12: Ordinary delegate still uses a system notice
  const subDelegate = classifyMatterTimelineItem({
    id: "mail:sub-del",
    kind: "mail",
    at: 1_200,
    taskId: "sub-1",
    fromAgentId: "agent:dev",
    toAgentId: "agent:reviewer",
    subKind: "delegate",
    title: "分工子任务：核对接口",
    body: "请核对接口契约。",
  }, ctx);
  assert.equal(subDelegate.kind, "system_notice");
  assert.equal(subDelegate.label, "指派子步骤「核对接口」→ 代码审校官");

  const plannedDispatch = {
    id: "mail:planned", kind: "mail", subKind: "delegate", taskId: "planned-1",
    at: 1_200, title: "分工子任务：验证构建", body: "检查构建产物。", metadata: { stepKey: "build" },
  };
  const plannedChild = {
    id: "subtask-done:planned-1", kind: "subtask_event", subKind: "queued", taskId: "planned-1",
    at: 1_300, title: "验证构建", body: "",
  };
  const plannedCtx = { ...ctx, timeline: [plannedDispatch, plannedChild] };
  assert.equal(classifyMatterTimelineItem(plannedDispatch, plannedCtx).kind, "hidden");
  assert.equal(isQuietInTurnSystemTimelineItem(plannedDispatch, ctx.rootTaskId), true);
  for (const status of ["queued", "running", "completed", "failed", "interrupted", "stopped"]) {
    const node = classifyMatterTimelineItem({ ...plannedChild, subKind: status }, plannedCtx);
    assert.equal(node.kind, "agent_message");
    assert.equal(node.taskStatus, status);
    assert.deepEqual(node.plannedSubtask, { instructions: "检查构建产物。" });
  }
  const projectedChild = { ...plannedChild, metadata: { plannedSubtask: true, subtaskInstructions: "检查构建产物。" } };
  assert.deepEqual(classifyMatterTimelineItem(projectedChild, ctx).plannedSubtask, { instructions: "检查构建产物。" });

  const dispatchTool = {
    id: "tool-dispatch", name: "mcp__keyline__task_plan_steps", status: "completed", startedAt: 1_100,
    finishedAt: 1_240, input: JSON.stringify({ steps: [{ key: "build" }] }), output: '{"created":[{"key":"build"}]}',
  };
  assert.equal(classifyToolExecution(dispatchTool, 0).title, "派发 1 个后台子任务");
  const thread = buildMatterThreadModel({
    matter: makeMatter(),
    timeline: [plannedDispatch, { ...plannedChild, subKind: "completed" }],
    rootRunSummary: {
      runId: "run-main", taskId: "matter-1", status: "completed", startedAt: 1_000,
      updatedAt: 5_000, tools: [dispatchTool, { id: "tool-after", name: "bash", status: "completed", startedAt: 2_000 }],
    },
  });
  assert.ok(!thread.entries.some((entry) => entry.kind === "run_segment"), "dispatch mail should not split the owner run");

  // Quiet in-turn runtime events never slice run segments
  assert.equal(isQuietInTurnSystemTimelineItem({
    id: "decision:ap-1",
    kind: "decision",
    at: 1_500,
    subKind: "approved",
    title: "允许 Codex 执行命令",
    body: "",
    metadata: { actionKind: "destructive_command" },
  }, "matter-1"), true);
  assert.equal(isQuietInTurnSystemTimelineItem({
    id: "mail:failover",
    kind: "mail",
    at: 1_500,
    subKind: "status",
    title: "引擎自动接力：已切换至 Claude",
    body: "",
    metadata: { failoverStage: "mid_run" },
  }, "matter-1"), true);

  // formatApprovalDecisionOutcome covers all action kinds cleanly
  assert.equal(formatApprovalDecisionOutcome({ actionKind: "destructive_command", status: "approved", chosenOptionId: "accept_session" }).label, "本会话已批准");
  assert.equal(formatApprovalDecisionOutcome({ actionKind: "system_change", status: "approved", chosenOptionId: "accept_always" }).label, "已始终允许");
  assert.equal(formatApprovalDecisionOutcome({ actionKind: "secret_input", status: "approved" }).label, "已安全配置");
  assert.equal(
    formatApprovalDecisionOutcome({
      actionKind: "secret_input",
      status: "approved",
      detail: { target: { kind: "ephemeral_secret" } },
    }).label,
    "已安全提交",
  );
  assert.equal(
    formatApprovalDecisionOutcome({
      actionKind: "secret_input",
      status: "rejected",
      detail: { target: { kind: "ephemeral_secret" } },
    }).label,
    "已取消提交",
  );
  assert.equal(formatApprovalDecisionOutcome({ actionKind: "browser_takeover", status: "approved" }).label, "已完成接管");
  assert.equal(formatApprovalDecisionOutcome({ actionKind: "destructive_command", status: "rejected" }).label, "已拒绝");
  assert.equal(formatApprovalDecisionOutcome({ actionKind: "destructive_command", status: "expired" }).label, "授权已失效");
});

test("attaches all scheduled children to their originating trace, with one compact fallback for history", () => {
  const children = ["a", "b", "c"].map((taskId, index) => ({
    kind: "subtask_event", id: "child:" + taskId, taskId, subKind: "completed",
    at: 2_400 + index * 500, title: taskId, body: "Completed", fromAgentId: "agent:dev",
    metadata: { plannedSubtask: true, createdAt: 1_400 + index },
  }));
  const dispatches = children.map((child, index) => ({
    kind: "mail", id: "dispatch:" + child.taskId, taskId: child.taskId, subKind: "delegate",
    at: 1_400 + index, title: child.title, body: "Instructions", fromAgentId: "agent:dev",
    metadata: { stepKey: child.taskId },
  }));
  const matter = makeMatter();
  const rootRunSummary = {
    runId: "r1", taskId: matter.task.id, agentId: "agent:dev",
    status: "completed", startedAt: 1_010, updatedAt: 2_000, tools: [],
  };
  const withOrigin = buildMatterThreadModel({ matter, timeline: [...dispatches, ...children], rootRunSummary });
  assert.deepEqual(withOrigin.plannedSubtasksByEntryId.get("root-report")?.children.map(({ entry }) => entry.id),
    children.map(({ id }) => id));
  assert.deepEqual([...withOrigin.foldedPlannedSubtaskEntryIds], children.map(({ id }) => id));
  assert.equal(withOrigin.plannedSubtasksByEntryId.get("root-report")?.fallback, false);
  const historyPage = buildMatterThreadModel({ matter, timeline: children, includeRoot: false });
  assert.equal(historyPage.plannedSubtasksByEntryId.size, 1);
  assert.equal(historyPage.plannedSubtasksByEntryId.get("child:a")?.fallback, true);
  assert.deepEqual([...historyPage.foldedPlannedSubtaskEntryIds], ["child:b", "child:c"]);
});

test("hasSubsequentConversationAfter detects superseded interrupted turns while preserving retry on the latest turn", () => {
  const entries = [
    {
      kind: "timeline",
      id: "followup:f1",
      item: {
        id: "followup:f1",
        kind: "followup",
        at: 1_000,
        taskId: "f1",
        subKind: "followup_interrupted",
        title: "跟进",
        body: "",
      },
    },
    {
      kind: "timeline",
      id: "mail:resume",
      item: {
        id: "mail:resume",
        kind: "mail",
        at: 2_000,
        subKind: "boss_instruction",
        title: "补充指示",
        body: "请承接上次中断前的上下文与工作区现状，直接继续完成剩余未完成步骤并输出完整交付。",
        metadata: { triggerKind: "resume_interrupted" },
      },
    },
    {
      kind: "timeline",
      id: "followup:f2",
      item: {
        id: "followup:f2",
        kind: "followup",
        at: 3_000,
        taskId: "f2",
        subKind: "followup_failed",
        title: "跟进",
        body: "",
      },
    },
    {
      kind: "timeline",
      id: "mail:decision-echo",
      item: {
        id: "mail:decision-echo",
        kind: "mail",
        at: 3_100,
        subKind: "boss_instruction",
        title: "老板已拍板",
        body: "针对决策卡...",
        metadata: { approvalId: "ap-1" },
      },
    },
  ];

  // f1 has a subsequent resume trigger & f2 follow-up -> superseded (hide retry)
  assert.equal(hasSubsequentConversationAfter(entries, 0), true);
  // f2 only has a decision echo mail after it -> still the latest turn (keep retry)
  assert.equal(hasSubsequentConversationAfter(entries, 2), false);
});

test("cross-turn browser_takeover resolved after run finished renders as system_notice with 已完成接管 instead of 审校通过", () => {
  const matter = {
    task: { id: "matter-bt", title: "工坊测试", status: "running", createdAt: 1_000, updatedAt: 15_000 },
    ownerAgentId: "agent:coder",
    collaboratorIds: [],
    matterPhase: "running",
    progressDone: 0,
    progressTotal: 1,
    bossSummary: "已完成网页接管，伙伴正在继续执行",
    pendingDecisionCount: 0,
    subtaskCount: 0,
    artifactCount: 0,
  };
  const takeover = {
    id: "ap-bt-cross",
    channelId: "ch-1",
    taskId: "f1",
    rootTaskId: "matter-bt",
    runId: "run-f1",
    agentId: "agent:coder",
    actionKind: "browser_takeover",
    title: "网页需要你接管：扫码 / 账号登录",
    summary: "请完成登录后交还",
    status: "approved",
    chosenOptionId: "resume",
    createdAt: 2_000,
    resolvedAt: 15_000,
  };
  const runsByTask = {
    f1: {
      runId: "run-f1",
      taskId: "f1",
      status: "completed",
      startedAt: 1_000,
      updatedAt: 5_000,
      finishedAt: 5_000,
      durationMs: 4_000,
      tools: [],
      cliLogCount: 0,
    },
  };
  const timeline = [
    { id: "followup:f1", kind: "followup", at: 5_000, taskId: "f1", subKind: "followup_completed", title: "跟进", body: "请先登录" },
  ];

  const folded = collectFoldedRunApprovals({
    matter,
    decisions: [takeover],
    runsByTask,
    timeline,
    hasRenderedRootTurn: false,
  });
  assert.equal(folded.foldedDecisionIds.has("ap-bt-cross"), false);

  const pres = classifyMatterTimelineItem({
    id: "decision:ap-bt-cross",
    kind: "decision",
    at: 15_000,
    taskId: "f1",
    fromAgentId: "agent:coder",
    subKind: "approved",
    title: takeover.title,
    body: takeover.summary,
    metadata: { approvalId: "ap-bt-cross", actionKind: "browser_takeover", chosenOptionId: "resume" },
  }, {
    rootTaskId: "matter-bt",
    decisions: [takeover],
    foldedDecisionIds: folded.foldedDecisionIds,
    agentsById: AGENTS,
  });
  assert.equal(pres.kind, "system_notice");
  assert.equal(pres.badge?.label, "已完成接管");
  assert.notEqual(pres.badge?.label, "审校通过");
});

test("secret_input guidance mail renders as a readable agent_message with lifecycle badge, and legacy pending decisions fall back cleanly", () => {
  const pendingApproval = {
    id: "ap-secret-1",
    channelId: "channel:general",
    rootTaskId: "matter-sec",
    agentId: "agent:dev",
    actionKind: "secret_input",
    title: "配置 Mofli 下载统计的 GitHub 只读令牌",
    summary: "在 GitHub 页面（github.com/settings/personal-access-tokens/new）创建只读令牌。",
    detail: { desktopOnly: true },
    status: "pending",
    createdAt: 1_000,
  };
  const guideMail = {
    id: "mail:guide-1",
    kind: "mail",
    at: 1_005,
    taskId: "matter-sec",
    fromAgentId: "agent:dev",
    subKind: "status",
    title: pendingApproval.title,
    body: "在 GitHub 页面（[github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new)）创建只读令牌。",
    metadata: { guidanceForApprovalId: "ap-secret-1", actionKind: "secret_input" },
  };
  const pendingDecisionItem = {
    id: "decision:ap-secret-1",
    kind: "decision",
    at: 1_000,
    taskId: "matter-sec",
    fromAgentId: "agent:dev",
    subKind: "pending",
    title: pendingApproval.title,
    body: guideMail.body,
    metadata: { approvalId: "ap-secret-1", actionKind: "secret_input", status: "pending" },
  };

  // Guidance mail is NOT treated as quiet so run trace interleaves naturally around it
  assert.equal(isQuietInTurnSystemTimelineItem(guideMail, "matter-sec"), false);

  // Paired mail renders as agent_message while pending, and duplicate pending decision stays hidden
  const pendingMailPres = classifyMatterTimelineItem(guideMail, {
    rootTaskId: "matter-sec",
    decisions: [pendingApproval],
    timeline: [pendingDecisionItem, guideMail],
    agentsById: AGENTS,
  });
  assert.equal(pendingMailPres.kind, "agent_message");
  assert.equal(pendingMailPres.badge.label, "配置指引");
  assert.equal(pendingMailPres.badge.tone, "warn");

  const pairedPendingDecisionPres = classifyMatterTimelineItem(pendingDecisionItem, {
    rootTaskId: "matter-sec",
    decisions: [pendingApproval],
    timeline: [pendingDecisionItem, guideMail],
    agentsById: AGENTS,
  });
  assert.equal(pairedPendingDecisionPres.kind, "hidden");

  // Once saved or cancelled, guidance mail remains visible in history with updated status badge
  const savedMailPres = classifyMatterTimelineItem(guideMail, {
    rootTaskId: "matter-sec",
    decisions: [{ ...pendingApproval, status: "approved", resolvedAt: 2_000 }],
    timeline: [guideMail],
    agentsById: AGENTS,
  });
  assert.equal(savedMailPres.kind, "agent_message");
  assert.equal(savedMailPres.badge.label, "配置指引 · 已配置");
  assert.equal(savedMailPres.badge.tone, "ready");

  const cancelledMailPres = classifyMatterTimelineItem(guideMail, {
    rootTaskId: "matter-sec",
    decisions: [{ ...pendingApproval, status: "rejected", resolvedAt: 2_000 }],
    timeline: [guideMail],
    agentsById: AGENTS,
  });
  assert.equal(cancelledMailPres.kind, "agent_message");
  assert.equal(cancelledMailPres.badge.label, "配置指引 · 暂未配置");
  assert.equal(cancelledMailPres.badge.tone, "muted");

  // Legacy pending secret_input decision (no paired mail) still surfaces as guidance message
  const legacyPendingPres = classifyMatterTimelineItem(pendingDecisionItem, {
    rootTaskId: "matter-sec",
    decisions: [pendingApproval],
    timeline: [pendingDecisionItem],
    agentsById: AGENTS,
  });
  assert.equal(legacyPendingPres.kind, "agent_message");
  assert.equal(legacyPendingPres.badge.label, "配置指引");
});

test("resolved legacy escalation decision strip omits redundant matter title prefix", () => {
  const resolvedApproval = {
    id: "ap-legacy-resolved",
    channelId: "ch-1",
    rootTaskId: "matter-apple",
    agentId: "agent:coder",
    actionKind: "owner_escalation",
    title: "「苹果审核被拒绝了，看下是什么情况」跟进执行受阻，待你拍板",
    summary: "ACP 执行超时。",
    status: "approved",
    chosenOptionId: "retry",
    options: [{ id: "retry", label: "补充要求后重试" }],
    createdAt: 1_000,
    resolvedAt: 2_000,
  };
  const pres = classifyMatterTimelineItem({
    id: "decision:ap-legacy-resolved",
    at: 2_000,
    kind: "decision",
    subKind: "approved",
    title: resolvedApproval.title,
    body: resolvedApproval.summary,
    metadata: { approvalId: resolvedApproval.id, actionKind: "owner_escalation", chosenOptionId: "retry" },
  }, {
    rootTaskId: "matter-apple",
    matterTitle: "苹果审核被拒绝了，看下是什么情况",
    decisions: [resolvedApproval],
    timeline: [],
    agentsById: AGENTS,
  });
  assert.equal(pres.kind, "system_notice");
  assert.equal(pres.label, "跟进执行受阻，待你拍板");
});

test("groupMatterDocsByThreadEntry attaches docs to their producing root, followup, or subtask turn and omits unmatched docs", () => {
  const makeDoc = (id, overrides = {}) => ({
    id,
    scopeKey: "matter:matter-1",
    rootTaskId: "matter-1",
    docKey: id,
    title: id,
    kind: "plan",
    format: "markdown",
    content: "# Plan",
    status: "proposed",
    authorType: "agent",
    currentRevision: 1,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  });

  const makeRun = (taskId, runId) => ({
    runId,
    taskId,
    status: "completed",
    startedAt: 1_000,
    updatedAt: 2_000,
    finishedAt: 2_000,
    durationMs: 1_000,
    tools: [],
    cliLogCount: 0,
  });

  const entries = [
    {
      kind: "run_segment",
      id: "run-seg:run-root:before:subtask-done:sub-1",
      taskId: "matter-1",
      runId: "run-root",
    },
    {
      kind: "timeline",
      id: "subtask-done:sub-1",
      item: {
        id: "subtask-done:sub-1",
        kind: "subtask_event",
        at: 1_500,
        taskId: "sub-1",
        subKind: "completed",
        title: "子任务完成",
        body: "复核完成",
      },
    },
    {
      kind: "timeline",
      id: "mail:sub2-q",
      item: {
        id: "mail:sub2-q",
        kind: "mail",
        at: 1_600,
        taskId: "sub-2",
        subKind: "question",
        title: "求助",
        body: "先确认口径",
      },
    },
    {
      kind: "timeline",
      id: "mail:sub2-handoff",
      item: {
        id: "mail:sub2-handoff",
        kind: "mail",
        at: 1_700,
        taskId: "sub-2",
        subKind: "handoff",
        title: "交接结论",
        body: "已产出规范文档",
      },
    },
    { kind: "root_report", id: "root-report" },
    {
      kind: "timeline",
      id: "followup:f-1",
      item: {
        id: "followup:f-1",
        kind: "followup",
        at: 3_000,
        taskId: "f-1",
        subKind: "followup_completed",
        title: "追问跟进",
        body: "已按要求修订方案",
      },
    },
  ];

  const runsByTask = {
    "matter-1": makeRun("matter-1", "run-root"),
    "sub-1": makeRun("sub-1", "run-sub-1"),
    "sub-2": makeRun("sub-2", "run-sub-2"),
    "f-1": makeRun("f-1", "run-f-1"),
  };

  const docs = [
    makeDoc("doc-root-plan", { docKey: "plan", sourceRunId: "run-root" }),
    makeDoc("doc-sub1-review", { docKey: "review.md", kind: "review", sourceRunId: "run-sub-1" }),
    makeDoc("doc-sub2-spec", { docKey: "spec.md", kind: "spec", sourceRunId: "run-sub-2" }),
    makeDoc("doc-followup-plan", { docKey: "plan-v2", sourceRunId: "run-f-1" }),
    makeDoc("doc-manual-sidebar", { docKey: "notes.md", kind: "doc", authorType: "user" }),
    makeDoc("doc-orphan-run", { docKey: "old.md", kind: "doc", sourceRunId: "run-deleted-999" }),
  ];

  const grouped = groupMatterDocsByThreadEntry({
    documents: docs,
    entries,
    rootTaskId: "matter-1",
    rootRunId: "run-root",
    runsByTask,
  });

  // Root doc attaches only to root-report (never duplicated on intermediate run_segment)
  assert.deepEqual((grouped.get("root-report") ?? []).map((d) => d.id), ["doc-root-plan"]);
  assert.equal(grouped.has("run-seg:run-root:before:subtask-done:sub-1"), false);
  // Follow-up doc attaches to the follow-up turn
  assert.deepEqual((grouped.get("followup:f-1") ?? []).map((d) => d.id), ["doc-followup-plan"]);
  // Subtask with subtask_event attaches to subtask_event
  assert.deepEqual((grouped.get("subtask-done:sub-1") ?? []).map((d) => d.id), ["doc-sub1-review"]);
  // Subtask without subtask_event attaches to its latest visible agent_message
  assert.deepEqual((grouped.get("mail:sub2-handoff") ?? []).map((d) => d.id), ["doc-sub2-spec"]);
  assert.equal(grouped.has("mail:sub2-q"), false);
  // Manual / orphan-run docs do not attach to any thread entry
  const totalAttached = [...grouped.values()].reduce((acc, list) => acc + list.length, 0);
  assert.equal(totalAttached, 4);
});

test("groupMatterDocsByThreadEntry works for active root_interim and interrupted root_terminal turns without hoisting docs above user prompt", () => {
  const planDoc = {
    id: "doc-live-plan",
    scopeKey: "matter:matter-2",
    rootTaskId: "matter-2",
    docKey: "plan",
    title: "标准化方案",
    kind: "plan",
    format: "markdown",
    content: "# Plan",
    status: "proposed",
    authorType: "agent",
    sourceRunId: "run-root-2",
    currentRevision: 1,
    createdAt: 1_000,
    updatedAt: 1_000,
  };

  const interimGrouped = groupMatterDocsByThreadEntry({
    documents: [planDoc],
    entries: [{ kind: "root_interim", id: "root-interim" }],
    rootTaskId: "matter-2",
    rootRunId: "run-root-2",
    runsByTask: {},
  });
  assert.deepEqual((interimGrouped.get("root-interim") ?? []).map((d) => d.id), ["doc-live-plan"]);

  const terminalGrouped = groupMatterDocsByThreadEntry({
    documents: [planDoc],
    entries: [{ kind: "root_terminal", id: "root-terminal" }],
    rootTaskId: "matter-2",
    rootRunId: "run-root-2",
    runsByTask: {},
  });
  assert.deepEqual((terminalGrouped.get("root-terminal") ?? []).map((d) => d.id), ["doc-live-plan"]);

  // Regression guard: neither MatterXrayView nor AgentWorkspaceWindow renders a doc strip above user messages
  const matterViewSrc = readFileSync(new URL("../panels/MatterXrayView.tsx", import.meta.url), "utf8");
  const threadInnerIdx = matterViewSrc.indexOf('className="pp-task-thread-inner"');
  const initialPromptIdx = matterViewSrc.indexOf("data-nav-turn={matter.task.id}");
  assert.ok(threadInnerIdx !== -1 && initialPromptIdx > threadInnerIdx);
  const betweenThreadStartAndUserPrompt = matterViewSrc.slice(threadInnerIdx, initialPromptIdx);
  assert.doesNotMatch(betweenThreadStartAndUserPrompt, /InlinePlanSidebarButton|InlineDocAttachmentCard|pp-inline-doc-stack/);

  const chatViewSrc = readFileSync(new URL("../panels/AgentWorkspaceWindow.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(chatViewSrc, /pp-chat-doc-strip|standaloneChannelDocs/);
});

test("planned restart and abnormal-exit resume notices render as unified quiet system_notice rows without duplicating bossSummary in active root_interim", () => {
  const ctx = { rootTaskId: "matter-1", agentsById: AGENTS };

  const plannedEv = {
    id: "mail:planned-resume",
    kind: "mail",
    at: 4_000,
    taskId: "matter-1",
    subKind: "status",
    title: "已更新至新版本，已自动续跑",
    body: "已更新至新版本，已自动续跑",
    metadata: {
      systemNotice: "planned_restart_resumed",
      restartReason: "update_restart",
      resumedTaskIds: ["matter-1"],
    },
  };
  const plannedPres = classifyMatterTimelineItem(plannedEv, ctx);
  assert.equal(plannedPres.kind, "system_notice");
  assert.equal(plannedPres.icon, "resume");
  assert.equal(plannedPres.tone, "accent");
  assert.equal(plannedPres.label, "已更新至新版本，已自动续跑");
  assert.equal(plannedPres.detail, undefined, "identical body should not render a redundant expandable chevron");
  assert.equal(isQuietInTurnSystemTimelineItem(plannedEv, "matter-1"), true);

  const abnormalEv = {
    id: "mail:abnormal-resume",
    kind: "mail",
    at: 4_100,
    taskId: "sub-1",
    subKind: "status",
    title: "已从异常中断恢复，已继续运行",
    body: "已从异常中断恢复，已继续运行",
    metadata: {
      systemNotice: "abnormal_exit_resumed",
      resumedTaskIds: ["sub-1"],
    },
  };
  const abnormalPres = classifyMatterTimelineItem(abnormalEv, ctx);
  assert.equal(abnormalPres.kind, "system_notice");
  assert.equal(abnormalPres.icon, "resume");
  assert.equal(abnormalPres.tone, "accent");
  assert.equal(abnormalPres.label, "已从异常中断恢复，已继续运行");
  assert.equal(abnormalPres.detail, undefined);
  assert.equal(isQuietInTurnSystemTimelineItem(abnormalEv, "matter-1"), true);

  // Active root_interim with a live RunExecutionTrace must NOT echo bossSummary as assistant reply text.
  assert.equal(
    resolveRootInterimBody({
      isRootActive: true,
      hasRootRun: true,
      taskStatus: "running",
      bossSummary: "已更新至新版本，已自动续跑",
    }),
    null,
  );
  // Active root_interim before trace starts shows a muted status note (matching followup/subtask_event).
  assert.deepEqual(
    resolveRootInterimBody({
      isRootActive: true,
      hasRootRun: false,
      taskStatus: "queued",
      bossSummary: "已更新至新版本，已自动续跑",
    }),
    { kind: "status_note", text: "排队等待开始处理…" },
  );
  // Non-active root_interim (e.g. waiting on async command/watch without report text) keeps bossSummary.
  assert.deepEqual(
    resolveRootInterimBody({
      isRootActive: false,
      hasRootRun: false,
      taskStatus: "completed",
      bossSummary: "正在后台执行命令：构建生产包（完成后自动续跑）",
    }),
    { kind: "summary", text: "正在后台执行命令：构建生产包（完成后自动续跑）" },
  );
});


test("silent_continuity_advance folds superseded intermediate followup into a single expandable system_notice hairline", () => {
  const supersededFollowup = {
    id: "followup:f-mid",
    kind: "followup",
    at: 2_000,
    taskId: "f-mid",
    subKind: "followup_completed",
    title: "跟进响应",
    body: "代码已经修好了，请问需要我跑一下本地测试吗？",
    metadata: { status: "completed" },
  };
  const continuityMail = {
    id: "mail:cont-1",
    kind: "mail",
    at: 2_050,
    taskId: "matter-1",
    subKind: "boss_instruction",
    title: "自动衔接",
    body: "【自动衔接下一步：本地端到端测试】直接运行本地测试",
    metadata: {
      triggerKind: "silent_continuity_advance",
      silentContinuity: true,
      supersededTaskId: "f-mid",
      nextStepLabel: "本地端到端测试",
      triggerLabel: "代码修改已完成，正在跑本地端到端测试",
      followupTaskId: "f-final",
    },
  };
  const finalFollowup = {
    id: "followup:f-final",
    kind: "followup",
    at: 3_000,
    taskId: "f-final",
    subKind: "followup_completed",
    title: "自动衔接",
    body: "问题已修复，本地测试与预发 E2E 均已通过，请验收。",
    metadata: { status: "completed" },
  };
  const timeline = [supersededFollowup, continuityMail, finalFollowup];
  const ctx = {
    rootTaskId: "matter-1",
    timeline,
    decisions: [],
    agentsById: AGENTS,
  };

  // Intermediate superseded followup folds into a muted expandable hairline strip with original body in detail.
  const midPres = classifyMatterTimelineItem(supersededFollowup, ctx);
  assert.equal(midPres.kind, "system_notice");
  assert.equal(midPres.label, "代码修改已完成，正在跑本地端到端测试");
  assert.equal(midPres.detail, supersededFollowup.body);

  // Paired silent_continuity_advance mail hides cleanly to avoid duplicate strips.
  const mailPres = classifyMatterTimelineItem(continuityMail, ctx);
  assert.equal(mailPres.kind, "hidden");

  // Final checkpoint delivery remains a full visible followup turn.
  const finalPres = classifyMatterTimelineItem(finalFollowup, ctx);
  assert.equal(finalPres.kind, "followup");

  // When the root turn is superseded, the continuity mail shows as a muted system_notice (never user_bubble).
  const rootContMail = {
    ...continuityMail,
    id: "mail:cont-root",
    metadata: { ...continuityMail.metadata, supersededTaskId: "matter-1" },
  };
  const rootMailPres = classifyMatterTimelineItem(rootContMail, {
    rootTaskId: "matter-1",
    timeline: [rootContMail],
    decisions: [],
    agentsById: AGENTS,
  });
  assert.equal(rootMailPres.kind, "system_notice");
  assert.equal(rootMailPres.label, "代码修改已完成，正在跑本地端到端测试");
});

test("cross-engine handoff and return mails render pure engine notices with context mode and cache status instead of partner name", () => {
  const providersById = new Map([
    ["rt:antigravity", { id: "rt:antigravity", name: "Antigravity CLI", preset: "agy", kind: "cli_process" }],
    ["rt:codex", { id: "rt:codex", name: "Codex CLI", preset: "codex", kind: "cli_process" }],
    ["rt:astra", { id: "rt:astra", name: "Astra", kind: "cli_process" }],
  ]);
  const singlePartnerAgents = new Map([
    ["agent:lead", { name: "幕僚长" }],
  ]);

  const dispatchMail = {
    id: "mail:handoff-clean-return",
    kind: "mail",
    at: 2_000,
    fromAgentId: "agent:lead",
    toAgentId: "agent:lead",
    subKind: "handoff",
    title: "交接检查缓存实现",
    body: "请检查并发写锁问题",
    metadata: {
      matterRelay: true,
      relayIntent: "collaborate",
      contextMode: "clean",
      freshContext: true,
      relayFromProviderId: "rt:antigravity",
      relayToProviderId: "rt:astra",
      returnToProviderId: "rt:antigravity",
      wokenTaskId: "sub-astra-1",
    },
  };
  const returnMail = {
    id: "mail:handoff-return-agy",
    kind: "mail",
    at: 3_000,
    fromAgentId: "agent:lead",
    toAgentId: "agent:lead",
    subKind: "handoff",
    title: "回传结果：检查缓存实现",
    body: "发现第 42 行竞态问题",
    metadata: {
      matterRelay: true,
      relayIntent: "report_back",
      contextMode: "continue",
      autoReturn: true,
      relayFromProviderId: "rt:astra",
      relayToProviderId: "rt:antigravity",
      wokenTaskId: "sub-agy-return-1",
    },
  };
  const legacySelfReviewMail = {
    id: "mail:legacy-self-review",
    kind: "mail",
    at: 4_000,
    fromAgentId: "agent:lead",
    toAgentId: "agent:lead",
    subKind: "review_request",
    title: "请核查实现",
    body: "检查逻辑",
    metadata: {
      matterRelay: true,
      contextMode: "clean",
      wokenTaskId: "sub-legacy-1",
    },
  };

  const ctx = {
    rootTaskId: "matter-1",
    timeline: [dispatchMail, returnMail, legacySelfReviewMail],
    decisions: [],
    agentsById: singlePartnerAgents,
    providersById,
  };

  const dispatchPres = classifyMatterTimelineItem(dispatchMail, ctx);
  assert.equal(dispatchPres.kind, "system_notice");
  assert.equal(dispatchPres.icon, "switch");
  assert.ok(!dispatchPres.label.includes("幕僚长"), "must never render partner name in cross-engine notice");
  assert.equal(dispatchPres.label, "Antigravity → Astra");
  assert.ok(!dispatchPres.label.includes("会话保留") && !dispatchPres.label.includes("干净上下文"));

  const returnPres = classifyMatterTimelineItem(returnMail, ctx);
  assert.equal(returnPres.kind, "system_notice");
  assert.ok(!returnPres.label.includes("幕僚长"));
  assert.equal(returnPres.label, "已切回 Antigravity");
  assert.ok(!returnPres.label.includes("续接原会话"));

  const sameEngineModelMail = {
    id: "mail:same-engine-model",
    kind: "mail",
    at: 3_500,
    fromAgentId: "agent:lead",
    toAgentId: "agent:lead",
    subKind: "handoff",
    title: "同引擎换模型",
    body: "检查逻辑",
    metadata: {
      matterRelay: true,
      relayFromProviderId: "rt:codex",
      relayToProviderId: "rt:codex",
      relayToModel: "gpt-6.3-astra",
      wokenTaskId: "sub-same-1",
    },
  };
  const sameEnginePres = classifyMatterTimelineItem(sameEngineModelMail, { ...ctx, timeline: [sameEngineModelMail] });
  assert.equal(sameEnginePres.kind, "system_notice");
  assert.equal(sameEnginePres.label, "已交由 Codex · gpt-6.3-astra 处理");
  assert.ok(!sameEnginePres.label.includes("Codex → Codex"));

  const legacySelfPres = classifyMatterTimelineItem(legacySelfReviewMail, ctx);
  assert.equal(legacySelfPres.kind, "system_notice");
  assert.ok(!legacySelfPres.label.includes("幕僚长"), "self-handoff without provider metadata must not display partner name");
  assert.equal(legacySelfPres.label, "已转交处理");

  // When the woken delegated subtask & auto-return subtask are present in the stream,
  // both split notices hide so the outbound turn renders cleanly as an inline sub-agent card
  // and the primary engine's reply resumes the main conversation without duplicate horizontal dividers.
  const wokenDelegatedSubtask = {
    id: "subtask-done:sub-astra-1",
    kind: "subtask_event",
    at: 2_001,
    taskId: "sub-astra-1",
    fromAgentId: "agent:lead",
    subKind: "completed",
    title: "检查缓存实现",
    body: "发现第 42 行竞态问题",
    metadata: {
      taskKind: "subtask",
      status: "completed",
      contextMode: "clean",
      relayToProviderId: "rt:astra",
      returnToProviderId: "rt:antigravity",
    },
  };
  const wokenReturnSubtask = {
    id: "subtask-done:sub-agy-return-1",
    kind: "subtask_event",
    at: 3_001,
    taskId: "sub-agy-return-1",
    fromAgentId: "agent:lead",
    subKind: "completed",
    title: "回传结果",
    body: "已修复第 42 行竞态并通过单测。",
    metadata: {
      taskKind: "subtask",
      status: "completed",
      relayIntent: "report_back",
      autoReturn: true,
      relayToProviderId: "rt:antigravity",
    },
  };
  const permanentHandoffMail = {
    id: "mail:handoff-permanent",
    kind: "mail",
    at: 5_000,
    fromAgentId: "agent:lead",
    toAgentId: "agent:lead",
    subKind: "handoff",
    title: "转交主大脑",
    body: "后续由 Astra 持续推进",
    metadata: {
      matterRelay: true,
      relayIntent: "collaborate",
      contextMode: "continue",
      relayFromProviderId: "rt:antigravity",
      relayToProviderId: "rt:astra",
      wokenTaskId: "sub-astra-perm",
    },
  };
  const wokenPermanentSubtask = {
    id: "subtask-done:sub-astra-perm",
    kind: "subtask_event",
    at: 5_001,
    taskId: "sub-astra-perm",
    fromAgentId: "agent:lead",
    subKind: "completed",
    title: "持续推进",
    body: "我来继续推进。",
    metadata: { taskKind: "subtask", status: "completed", relayToProviderId: "rt:astra" },
  };
  const inThreadCtx = {
    ...ctx,
    timeline: [
      dispatchMail,
      wokenDelegatedSubtask,
      returnMail,
      wokenReturnSubtask,
      permanentHandoffMail,
      wokenPermanentSubtask,
    ],
  };
  assert.equal(classifyMatterTimelineItem(dispatchMail, inThreadCtx).kind, "hidden");
  assert.equal(classifyMatterTimelineItem(returnMail, inThreadCtx).kind, "hidden");
  assert.equal(isDelegatedCrossEngineTurn(wokenDelegatedSubtask), true);
  assert.equal(isDelegatedCrossEngineTurn(wokenReturnSubtask), false);
  assert.equal(isDelegatedCrossEngineTurn(wokenPermanentSubtask), false);
  assert.equal(isDelegatedCrossEngineTurn({
    kind: "followup",
    metadata: { returnToProviderId: "rt:antigravity", contextMode: "clean" },
  }), true);
  assert.equal(isDelegatedCrossEngineTurn({
    kind: "followup",
    metadata: { contextMode: "continue" },
  }), false);
  const permPres = classifyMatterTimelineItem(permanentHandoffMail, inThreadCtx);
  assert.equal(permPres.kind, "system_notice");
  assert.equal(permPres.icon, "switch");
});
