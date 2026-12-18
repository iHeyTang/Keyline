import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { extractMatterQueueDockState } from "./matter-queue-dock.ts";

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

  // Queue direct-send action is an icon-only button labeled "直接发送" rather than a "插队" text pill
  assert.match(traySrc, /pp-queue-action-btn pp-queue-action-icon pp-queue-action-send/);
  assert.match(traySrc, /content=\{isBusy \? (?:"正在发送…"|tr\("正在发送…",[^)]*\)) : (?:"直接发送"|tr\("直接发送",[^)]*\))\}/);
  assert.match(traySrc, /aria-label=\{isBusy \? (?:"正在发送"|tr\("正在发送",[^)]*\)) : (?:"直接发送"|tr\("直接发送",[^)]*\))\}/);
  assert.doesNotMatch(traySrc, /插队/);
  assert.match(cssSrc, /\.pp-queue-action-send:hover:not\(:disabled\)\s*\{/);
  assert.doesNotMatch(cssSrc, /\.pp-queue-action-prioritize\b/);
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
