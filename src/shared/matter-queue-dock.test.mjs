import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  extractMatterQueueDockState,
  resolveHasActiveMatterLeadTurn,
} from "./matter-queue-dock.ts";

function makeArtifact(id, name, mimeType = "image/png") {
  return {
    id,
    name,
    mimeType,
    size: 12_345,
    kind: "file",
    createdAt: 1_000,
    path: `/tmp/${name}`,
  };
}

test("extracts waiting queued followups with paired boss_instruction mails and attachments out of visibleTimeline", () => {
  const screenshot = makeArtifact("art-shot-1", "bottom-bar.png", "image/png");
  const timeline = [
    {
      id: "mail:steer-1",
      kind: "mail",
      at: 2_000,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "实时插话",
      body: "先跑一下单测",
      metadata: { deliveryMode: "steer" },
    },
    {
      id: "mail:queued-1",
      kind: "mail",
      at: 5_001,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "补充指示",
      body: "你顺带看一下这个界面底部，感觉有点高了",
      artifactIds: ["art-shot-1"],
      metadata: {
        followupTaskId: "f-queued-1",
        deliveryMode: "queue",
        displayAt: 3_100,
        attachmentNames: ["bottom-bar.png"],
      },
    },
    {
      id: "followup:f-queued-1",
      kind: "followup",
      at: 5_001,
      taskId: "f-queued-1",
      fromAgentId: "agent:dev",
      subKind: "followup_queued",
      title: "排队跟进",
      body: "",
      metadata: { status: "queued", createdAt: 3_100, deliveryMode: "queue" },
    },
    {
      id: "mail:queued-2",
      kind: "mail",
      at: 5_002,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "补充指示",
      body: "改完后顺手检查暗黑模式",
      metadata: {
        followupTaskId: "f-queued-2",
        deliveryMode: "queue",
        displayAt: 3_400,
        interveningAgentId: "agent:qa",
      },
    },
    {
      id: "followup:f-queued-2",
      kind: "followup",
      at: 5_002,
      taskId: "f-queued-2",
      fromAgentId: "agent:qa",
      subKind: "followup_queued",
      title: "排队跟进",
      body: "",
      metadata: { status: "queued", createdAt: 3_400, deliveryMode: "queue" },
    },
  ];

  const state = extractMatterQueueDockState({
    timeline,
    inputArtifactsById: new Map([[screenshot.id, screenshot]]),
  });

  assert.deepEqual(
    state.visibleTimeline.map((item) => item.id),
    ["mail:steer-1"],
  );
  assert.equal(state.queuedItems.length, 2);

  assert.equal(state.queuedItems[0].taskId, "f-queued-1");
  assert.equal(state.queuedItems[0].text, "你顺带看一下这个界面底部，感觉有点高了");
  assert.equal(state.queuedItems[0].displaySummary, "你顺带看一下这个界面底部，感觉有点高了");
  assert.equal(state.queuedItems[0].attachments.length, 1);
  assert.equal(state.queuedItems[0].attachments[0].id, "art-shot-1");
  assert.equal(state.queuedItems[0].canRestoreToComposer, false, "items with attachments must not drop attachments on edit restore");

  assert.equal(state.queuedItems[1].taskId, "f-queued-2");
  assert.equal(state.queuedItems[1].text, "改完后顺手检查暗黑模式");
  assert.equal(state.queuedItems[1].interveningAgentId, "agent:qa");
  assert.equal(state.queuedItems[1].canRestoreToComposer, true);
});

test("keeps switching / interrupt followups and running followups in visibleTimeline", () => {
  const timeline = [
    {
      id: "mail:interrupt-1",
      kind: "mail",
      at: 2_000,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "立即插入",
      body: "先停下来修这个崩溃",
      metadata: { followupTaskId: "f-int", deliveryMode: "interrupt" },
    },
    {
      id: "followup:f-int",
      kind: "followup",
      at: 2_000,
      taskId: "f-int",
      subKind: "followup_queued",
      title: "插队",
      body: "",
      metadata: { status: "queued", deliveryMode: "interrupt" },
    },
    {
      id: "mail:switching-2",
      kind: "mail",
      at: 2_500,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "插队",
      body: "再核查一下构建产物",
      metadata: { followupTaskId: "f-sw", deliveryMode: "queue" },
    },
    {
      id: "followup:f-sw",
      kind: "followup",
      at: 2_500,
      taskId: "f-sw",
      subKind: "followup_queued",
      title: "切换中",
      body: "",
      metadata: { status: "queued", switching: true },
    },
    {
      id: "mail:run-3",
      kind: "mail",
      at: 3_000,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "运行中",
      body: "继续完善样式",
      metadata: { followupTaskId: "f-run", deliveryMode: "queue" },
    },
    {
      id: "followup:f-run",
      kind: "followup",
      at: 3_000,
      taskId: "f-run",
      subKind: "followup_running",
      title: "运行中",
      body: "",
      metadata: { status: "running" },
    },
  ];

  const state = extractMatterQueueDockState({ timeline });
  assert.equal(state.queuedItems.length, 0);
  assert.deepEqual(
    state.visibleTimeline.map((item) => item.id),
    timeline.map((item) => item.id),
  );
});

test("hides cancelled-while-queued followups cleanly while keeping followups stopped after running", () => {
  const timeline = [
    {
      id: "mail:cancelled-queue",
      kind: "mail",
      at: 2_000,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "补充指示",
      body: "这条临时取消掉",
      metadata: { followupTaskId: "f-cancelled", deliveryMode: "queue" },
    },
    {
      id: "followup:f-cancelled",
      kind: "followup",
      at: 2_000,
      taskId: "f-cancelled",
      subKind: "followup_stopped",
      title: "跟进",
      body: "",
      metadata: { status: "stopped", error: "已取消排队" },
    },
    {
      id: "mail:stopped-after-run",
      kind: "mail",
      at: 3_000,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "补充指示",
      body: "跑了一半手动停止的跟进",
      metadata: { followupTaskId: "f-stopped-live", deliveryMode: "queue" },
    },
    {
      id: "followup:f-stopped-live",
      kind: "followup",
      at: 3_000,
      taskId: "f-stopped-live",
      subKind: "followup_stopped",
      title: "跟进",
      body: "",
      metadata: { status: "stopped", error: "已停止" },
    },
  ];

  const runsByTask = {
    "f-stopped-live": {
      runId: "run-live-1",
      taskId: "f-stopped-live",
      status: "stopped",
      startedAt: 3_000,
      updatedAt: 3_500,
      cliLogCount: 1,
      tools: [],
    },
  };

  const state = extractMatterQueueDockState({ timeline, runsByTask });
  assert.equal(state.queuedItems.length, 0);
  assert.deepEqual(
    state.visibleTimeline.map((item) => item.id),
    ["mail:stopped-after-run", "followup:f-stopped-live"],
  );
});

test("handles attachment-only queued messages and legacy pairing without stealing earlier completed mails", () => {
  const img = makeArtifact("art-only-1", "ui.png", "image/png");
  const timeline = [
    {
      id: "mail:legacy-done",
      kind: "mail",
      at: 1_000,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "补充指示",
      body: "第一轮已完成的消息",
    },
    {
      id: "followup:f-done",
      kind: "followup",
      at: 1_200,
      taskId: "f-done",
      subKind: "followup_completed",
      title: "已完成跟进",
      body: "好的，已处理。",
      metadata: { status: "completed", createdAt: 1_010 },
    },
    {
      id: "mail:img-only",
      kind: "mail",
      at: 2_500,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "补充指示",
      body: "附上 ui.png，请结合这些文件继续推进。",
      artifactIds: ["art-only-1"],
      metadata: {
        followupTaskId: "f-img",
        deliveryMode: "queue",
        emptyText: true,
        attachmentNames: ["ui.png"],
      },
    },
    {
      id: "followup:f-img",
      kind: "followup",
      at: 2_500,
      taskId: "f-img",
      subKind: "followup_queued",
      title: "排队跟进",
      body: "",
      metadata: { status: "queued", createdAt: 2_500 },
    },
  ];

  const state = extractMatterQueueDockState({
    timeline,
    inputArtifactsById: new Map([[img.id, img]]),
  });

  assert.deepEqual(
    state.visibleTimeline.map((item) => item.id),
    ["mail:legacy-done", "followup:f-done"],
  );
  assert.equal(state.queuedItems.length, 1);
  assert.equal(state.queuedItems[0].text, "");
  assert.equal(state.queuedItems[0].displaySummary, "附上 1 张图片");
  assert.equal(state.queuedItems[0].attachments.length, 1);
  assert.equal(state.queuedItems[0].canRestoreToComposer, false);
});

test("MatterXrayView docks queued followups into ComposerQueueTray above composer instead of inline assistant rows", () => {
  const xraySrc = readFileSync(new URL("../panels/MatterXrayView.tsx", import.meta.url), "utf8");
  const traySrc = readFileSync(new URL("../panels/ComposerQueueTray.tsx", import.meta.url), "utf8");
  const cssSrc = readFileSync(new URL("../panels/styles/desk-workbench-and-rail.css", import.meta.url), "utf8");

  assert.match(xraySrc, /extractMatterQueueDockState\(/);
  assert.match(xraySrc, /buildMatterThreadModel\(\{\s*matter,\s*timeline:\s*visibleTimeline/);
  assert.equal((xraySrc.match(/<ComposerQueueTray\b/g) ?? []).length, 1);
  assert.doesNotMatch(xraySrc, /pp-queued-followup-row/);
  assert.match(cssSrc, /\.pp-composer-queue-tray\s*\{/);
  assert.match(cssSrc, /margin-bottom:\s*-1px/);

  // Queue direct-send action is an icon-only button labeled "直接发送" (or "立即续跑" for synthetic wakeups) rather than a "插队" text pill
  assert.match(traySrc, /pp-queue-action-btn pp-queue-action-icon pp-queue-action-send/);
  assert.match(traySrc, /tr\("直接发送", "Send now"\)/);
  assert.match(traySrc, /tr\("正在发送…", "Sending…"\)/);
  assert.match(traySrc, /tr\("立即续跑（会中断当前轮）", "Run now \(interrupts current turn\)"\)/);
  assert.match(traySrc, /tr\("取消本次续跑", "Dismiss queued wakeup"\)/);
  assert.doesNotMatch(traySrc, /插队/);
  assert.match(cssSrc, /\.pp-queue-action-send:hover:not\(:disabled\)\s*\{/);
  assert.doesNotMatch(cssSrc, /\.pp-queue-action-prioritize\b/);
  assert.match(cssSrc, /\.pp-queue-item-source\s*\{/);
  assert.match(cssSrc, /\.pp-queue-item-detail\s*\{/);
  assert.match(traySrc, /pp-queue-action-expand/);
  assert.match(traySrc, /pp-queue-item-chev/);
  assert.match(traySrc, /tr\("展开详情", "Expand details"\)/);
  assert.match(cssSrc, /\.pp-queue-item-chev\[data-expanded="true"\]\s*\{/);
});

test("subtask rows expose reliable expand/collapse controls and partner settings use streamlined single-page layout", () => {
  const xraySrc = readFileSync(new URL("../panels/MatterXrayView.tsx", import.meta.url), "utf8");
  const partnerSrc = readFileSync(new URL("../panels/PartnerSettingsView.tsx", import.meta.url), "utf8");

  assert.match(
    xraySrc,
    /className="pp-subtask-side-head"[\s\S]*?pp-trace-chev[\s\S]*?<\/button>/,
    "side subtask rows should render an explicit disclosure chevron",
  );
  assert.doesNotMatch(
    partnerSrc,
    /ADVANCED_SECTION_IDS|PARTNER_CAPABILITY_TIERS|专属提示词|工作区与记忆|协作与权限|快捷呼出/,
    "single-partner settings must not expose retired multi-partner tabs or capability tiers",
  );
  assert.match(partnerSrc, /tr\("自定义指令", "Custom Instructions"\)/);
  assert.match(partnerSrc, /tr\("长期记忆", "Long-Term Memory"\)/);
});

test("formats queued async command and wakeup notifications semantically instead of exposing raw wakeup prompts", () => {
  const cmdOkBody = [
    "【Keyline 异步后台命令完成通知】",
    "- 任务标签：Glow 正式打包与产物 MR 创建 (bus/20261224)（jobId: acmd_e92a0712ab）",
    "- 执行结果：成功完成（exitCode=0），总耗时 1m 23s",
    "- 完整日志：`/tmp/acmd_e92a0712ab.log`",
  ].join("\n\n");
  const cmdFailBody = [
    "【Keyline 异步后台命令完成通知】",
    "- 任务标签：iOS 归档构建（jobId: acmd_4b1f0311cd）",
    "- 执行结果：执行失败（exitCode=65），总耗时 48s",
  ].join("\n\n");
  const legacyCmdBody = [
    "【Keyline 异步后台命令完成通知】",
    "- 任务标签：排查 Desktop v0.2.20 构建日志与 Glow Node 环境（jobId: acmd_legacy001）",
    "- 执行结果：超时终止（超过 600s），总耗时 10m 0s",
  ].join("\n\n");
  const watchBody = [
    "【Keyline 长周期异步唤醒通知】",
    "- 监听名称：轮询双站 OPS 审批单状态（watchId: aw_12345）",
    "- 唤醒原因：监听条件已命中",
  ].join("\n\n");

  const timeline = [
    {
      id: "mail:cmd-ok",
      kind: "mail",
      at: 2_000,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "命令完成续跑：发布任务",
      body: cmdOkBody,
      metadata: {
        followupTaskId: "f-cmd-ok",
        triggerKind: "async_command_completed",
        triggerLabel: "后台命令已完成（Glow 正式打包与产物 MR 创建 (bus/20261224)，退出码 0，耗时 1m 23s），已自动续跑",
        asyncCommandJobId: "acmd_e92a0712ab",
        asyncCommandLabel: "Glow 正式打包与产物 MR 创建 (bus/20261224)",
        asyncCommandStatus: "completed",
        asyncCommandExitCode: 0,
      },
    },
    {
      id: "followup:f-cmd-ok",
      kind: "followup",
      at: 2_000,
      taskId: "f-cmd-ok",
      subKind: "followup_queued",
      title: "命令完成续跑：发布任务",
      body: "",
      metadata: { status: "queued", createdAt: 2_000 },
    },
    {
      id: "mail:cmd-fail",
      kind: "mail",
      at: 2_100,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "命令异常唤醒：发布任务",
      body: cmdFailBody,
      metadata: {
        followupTaskId: "f-cmd-fail",
        triggerKind: "async_command_completed",
        triggerLabel: "后台命令执行失败（iOS 归档构建，退出码 65，耗时 48s），已自动唤醒排查",
        asyncCommandJobId: "acmd_4b1f0311cd",
        asyncCommandLabel: "iOS 归档构建",
        asyncCommandStatus: "failed",
        asyncCommandExitCode: 65,
      },
    },
    {
      id: "followup:f-cmd-fail",
      kind: "followup",
      at: 2_100,
      taskId: "f-cmd-fail",
      subKind: "followup_queued",
      title: "命令异常唤醒：发布任务",
      body: "",
      metadata: { status: "queued", createdAt: 2_100 },
    },
    {
      id: "mail:cmd-legacy",
      kind: "mail",
      at: 2_200,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "命令异常唤醒：发布任务",
      body: legacyCmdBody,
      metadata: { followupTaskId: "f-cmd-legacy" },
    },
    {
      id: "followup:f-cmd-legacy",
      kind: "followup",
      at: 2_200,
      taskId: "f-cmd-legacy",
      subKind: "followup_queued",
      title: "命令异常唤醒：发布任务",
      body: "",
      metadata: { status: "queued", createdAt: 2_200 },
    },
    {
      id: "mail:watch-1",
      kind: "mail",
      at: 2_300,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "异步唤醒续跑：发布任务",
      body: watchBody,
      metadata: {
        followupTaskId: "f-watch-1",
        triggerKind: "async_wakeup_triggered",
        triggerLabel: "命令轮询命中（轮询双站 OPS 审批单状态），已自动唤醒续跑",
        wakeupWatchLabel: "轮询双站 OPS 审批单状态",
        wakeupTriggerReason: "matched",
      },
    },
    {
      id: "followup:f-watch-1",
      kind: "followup",
      at: 2_300,
      taskId: "f-watch-1",
      subKind: "followup_queued",
      title: "异步唤醒续跑：发布任务",
      body: "",
      metadata: { status: "queued", createdAt: 2_300 },
    },
    {
      id: "mail:dep-resume",
      kind: "mail",
      at: 2_400,
      taskId: "matter-1",
      subKind: "boss_instruction",
      title: "补充指示：发布任务",
      body: "前置等待的任务「后端接口」已完成，请结合最新结论自动继续推进本任务。",
      metadata: {
        followupTaskId: "f-dep-resume",
        triggerKind: "auto_resume_dependency",
        triggerLabel: "前置任务「后端接口」已完成，已自动续跑",
      },
    },
    {
      id: "followup:f-dep-resume",
      kind: "followup",
      at: 2_400,
      taskId: "f-dep-resume",
      subKind: "followup_queued",
      title: "跟进响应：发布任务",
      body: "",
      metadata: { status: "queued", createdAt: 2_400 },
    },
  ];

  const state = extractMatterQueueDockState({ timeline });
  assert.equal(state.visibleTimeline.length, 0);
  assert.equal(state.queuedItems.length, 5);

  // 1. Completed async command
  assert.equal(state.queuedItems[0].isSynthetic, true);
  assert.equal(state.queuedItems[0].canRestoreToComposer, false);
  assert.deepEqual(state.queuedItems[0].sourceBadge, { label: "命令完成", tone: "accent" });
  assert.equal(state.queuedItems[0].displaySummary, "Glow 正式打包与产物 MR 创建 (bus/20261224)");
  assert.equal(state.queuedItems[0].metaHint, "耗时 1m 23s");
  assert.equal(state.queuedItems[0].expandedDetail, cmdOkBody);

  // 2. Failed async command
  assert.deepEqual(state.queuedItems[1].sourceBadge, { label: "命令失败", tone: "warn" });
  assert.equal(state.queuedItems[1].displaySummary, "iOS 归档构建");
  assert.equal(state.queuedItems[1].metaHint, "退出码 65 · 耗时 48s");
  assert.equal(state.queuedItems[1].expandedDetail, cmdFailBody);

  // 3. Legacy async command without triggerKind metadata (timed out)
  assert.equal(state.queuedItems[2].isSynthetic, true);
  assert.deepEqual(state.queuedItems[2].sourceBadge, { label: "命令超时", tone: "warn" });
  assert.equal(state.queuedItems[2].displaySummary, "排查 Desktop v0.2.20 构建日志与 Glow Node 环境");
  assert.equal(state.queuedItems[2].metaHint, "超过 600s · 耗时 10m 0s");
  assert.equal(state.queuedItems[2].expandedDetail, legacyCmdBody);

  // 4. Async wakeup watch triggered
  assert.deepEqual(state.queuedItems[3].sourceBadge, { label: "异步唤醒", tone: "accent" });
  assert.equal(state.queuedItems[3].displaySummary, "轮询双站 OPS 审批单状态");
  assert.equal(state.queuedItems[3].expandedDetail, watchBody);

  // 5. Dependency auto-resume strips premature "已自动续跑" suffix while queued
  assert.deepEqual(state.queuedItems[4].sourceBadge, { label: "自动续跑", tone: "accent" });
  assert.equal(state.queuedItems[4].displaySummary, "前置任务「后端接口」已完成");
});

test("ComposerQueueTray prevents flex-shrinking rows from overlapping adjacent queued items when expanded", () => {
  const traySrc = readFileSync(new URL("../panels/ComposerQueueTray.tsx", import.meta.url), "utf8");
  const cssSrc = readFileSync(new URL("../panels/styles/desk-workbench-and-rail.css", import.meta.url), "utf8");

  assert.match(traySrc, /data-has-expanded=\{hasExpandedItem \|\| undefined\}/);

  const headBlock = cssSrc.match(/\.pp-queue-tray-head\s*\{([^}]*)\}/);
  assert.ok(headBlock, "expected .pp-queue-tray-head rule");
  assert.match(headBlock[1], /\bflex:\s*none\b|\bflex-shrink:\s*0\b/);

  const listBlock = cssSrc.match(/\.pp-queue-tray-list\s*\{([^}]*)\}/);
  assert.ok(listBlock, "expected .pp-queue-tray-list rule");
  assert.match(listBlock[1], /overscroll-behavior:\s*contain\b/);

  const itemBlock = cssSrc.match(/\.pp-queue-tray-item\s*\{([^}]*)\}/);
  assert.ok(itemBlock, "expected .pp-queue-tray-item rule");
  assert.match(itemBlock[1], /\bflex:\s*0\s+0\s+auto\b|\bflex-shrink:\s*0\b/);

  const expandedBtnBlock = cssSrc.match(/\.pp-queue-tray-item\[data-expanded="true"\]\s+\.pp-queue-item-text-btn\s*\{([^}]*)\}/);
  assert.ok(expandedBtnBlock, "expected expanded text button rule");
  assert.match(expandedBtnBlock[1], /\bdisplay:\s*block\s*;/);
  assert.match(expandedBtnBlock[1], /\bwidth:\s*100%\s*;/);
});

test("resolveHasActiveMatterLeadTurn recognizes running owner subtasks/reviews while ignoring peer subtasks", () => {
  const ownerId = "agent:owner";
  const peerId = "agent:peer";

  // 1. Same-owner running relay subtask -> active lead turn even if xray flag omitted
  assert.equal(
    resolveHasActiveMatterLeadTurn({
      rootTaskStatus: "completed",
      ownerAgentId: ownerId,
      timeline: [
        {
          id: "sub:1",
          kind: "subtask_event",
          subKind: "running",
          taskId: "sub-1",
          fromAgentId: ownerId,
          at: 1_000,
          title: "精雕重拓扑",
          body: "",
          metadata: { status: "running" },
        },
      ],
    }),
    true,
  );

  // 2. Same-owner running review resolved via runsByTask when fromAgentId missing -> active
  assert.equal(
    resolveHasActiveMatterLeadTurn({
      rootTaskStatus: "completed",
      ownerAgentId: ownerId,
      timeline: [
        {
          id: "rev:1",
          kind: "subtask_event",
          subKind: "review_running",
          taskId: "rev-1",
          at: 2_000,
          title: "独立复核",
          body: "",
        },
      ],
      runsByTask: {
        "rev-1": {
          runId: "r-rev-1",
          agentId: ownerId,
          status: "running",
          startedAt: 2_000,
        },
      },
    }),
    true,
  );

  // 3. Peer-only running subtask while owner is idle -> false (keeps peer-working placeholder)
  assert.equal(
    resolveHasActiveMatterLeadTurn({
      xrayHasActiveLeadTurn: false,
      rootTaskStatus: "completed",
      ownerAgentId: ownerId,
      timeline: [
        {
          id: "sub:peer",
          kind: "subtask_event",
          subKind: "running",
          taskId: "sub-peer",
          fromAgentId: peerId,
          at: 3_000,
          title: "协作研发步骤",
          body: "",
          metadata: { status: "running" },
        },
      ],
    }),
    false,
  );

  // 4. Backend xrayHasActiveLeadTurn=true or running root/followup -> true
  assert.equal(
    resolveHasActiveMatterLeadTurn({
      xrayHasActiveLeadTurn: true,
      rootTaskStatus: "completed",
      ownerAgentId: ownerId,
      timeline: [],
    }),
    true,
  );
  assert.equal(
    resolveHasActiveMatterLeadTurn({
      rootTaskStatus: "running",
      ownerAgentId: ownerId,
      timeline: [],
    }),
    true,
  );
});
